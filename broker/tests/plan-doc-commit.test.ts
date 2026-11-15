import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import {
  assertPlanDocCommitPath,
  buildGateVerdictOp,
  buildPlanDocWriteOp,
  buildTaskMarkOp,
  commitPlanDocRevision,
} from "../src/service.ts";
import type { BrokerRequestEnvelope, SessionRecord } from "../src/types.ts";

const ORCHESTRATOR = "gentle-orchestrator";
const SESSION = "session-plan-commit";
const STATE_DIR = join(tmpdir(), "plan-doc-commit-state");

interface SpawnOptionsLike {
  cwd?: string;
  env?: Record<string, string>;
}

interface SpawnResultLike {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * Real git spawn used by the operation contexts. `sanitizeIdentity` removes
 * inherited author/committer/email variables so the "no user.email" case fails
 * for the reason the test names, not because of the host environment.
 */
function spawnRealGit(options: { sanitizeIdentity?: boolean } = {}) {
  const baseEnv = (): NodeJS.ProcessEnv => {
    const env = { ...process.env };
    if (!options.sanitizeIdentity) return env;
    for (const key of Object.keys(env)) {
      if (/^(?:GIT_AUTHOR_|GIT_COMMITTER_|EMAIL|GIT_CONFIG|GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE)/.test(key)) {
        delete env[key];
      }
    }
    return env;
  };
  return async (argv: string[], opts: SpawnOptionsLike): Promise<SpawnResultLike> => {
    try {
      const stdout = execFileSync(argv[0]!, argv.slice(1), {
        cwd: opts.cwd,
        env: { ...baseEnv(), ...(opts.env ?? {}) },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { status: 0, stdout: String(stdout), stderr: "", timedOut: false };
    } catch (error) {
      const failure = error as { status?: number | null; stdout?: string | Buffer; stderr?: string | Buffer };
      return {
        status: typeof failure.status === "number" ? failure.status : 1,
        stdout: failure.stdout === undefined ? "" : String(failure.stdout),
        stderr: failure.stderr === undefined ? "" : String(failure.stderr),
        timedOut: false,
      };
    }
  };
}

function withProject(run: (root: string, seed: string) => Promise<void>) {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), "plan-doc-commit-"));
    try {
      execFileSync("git", ["init", "-q", root]);
      execFileSync("git", ["-C", root, "config", "user.email", "test@example.invalid"]);
      execFileSync("git", ["-C", root, "config", "user.name", "Test"]);
      writeFileSync(join(root, "seed.txt"), "seed\n");
      execFileSync("git", ["-C", root, "add", "seed.txt"]);
      execFileSync("git", ["-C", root, "commit", "-qm", "seed"]);
      const seed = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      await run(root, seed);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

/** Repo with no local or global identity: only the broker-supplied identity can record. */
function withBareRepo(run: (root: string) => Promise<void>) {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), "plan-doc-commit-noid-"));
    try {
      execFileSync("git", ["init", "-q", root]);
      await run(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function makeContext(root: string, identity = "planner", spawn = spawnRealGit()) {
  const config = defaultConfig({
    projects: [{ id: "plan-doc-commit-test", path: root }],
    readOnlyAgents: [ORCHESTRATOR],
    stateDir: STATE_DIR,
  });
  const record: SessionRecord = {
    sessionID: SESSION,
    state: "HOST_READ_ONLY",
    agent: identity,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  return {
    config,
    store: { get: () => record },
    adapter: {}, budget: {}, resources: {}, pool: {}, hostRead: { has: () => false },
    logger: {},
    git: { runnerMode: "real", spawn },
    reviewAssess: async () => ({ status: 0, json: { tier: "medium" } }),
  } as never;
}

function planWriteRequest(root: string, payload: Record<string, unknown> = {}): BrokerRequestEnvelope {
  const agent = "planner";
  return {
    version: 1, id: "plan-write", operation: "planDocWrite", sessionID: SESSION, agent,
    payload: {
      projectDir: root, target: "tasks", name: "phase-commit", content: "# Phase commit",
      expectedRevision: 0, note: "initial", agent, ...payload,
    },
  } as BrokerRequestEnvelope;
}

function gateRequest(root: string, name: string, taskId: string, verdict: string): BrokerRequestEnvelope {
  return {
    version: 1, id: "gate", operation: "gateVerdict", sessionID: SESSION, agent: "planner",
    payload: { projectDir: root, name, taskId, verdict, agent: "planner" },
  } as BrokerRequestEnvelope;
}

function taskMarkRequest(root: string, name: string, evidenceCommit: string, payload: Record<string, unknown> = {}): BrokerRequestEnvelope {
  return {
    version: 1, id: "task-mark", operation: "taskMark", sessionID: SESSION, agent: "pm-odd",
    payload: {
      projectDir: root, target: "tasks", name, taskId: "T5", status: "passed",
      evidenceCommit, note: "done", ...payload,
    },
  } as BrokerRequestEnvelope;
}

function seedPlan(root: string, relative: string, text: string): string {
  const absolute = join(root, relative);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, text);
  execFileSync("git", ["-C", root, "add", "--", relative]);
  execFileSync("git", ["-C", root, "commit", "-qm", "seed plan"]);
  return absolute;
}

function headOf(root: string): string {
  return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** Any git query; assertions must scope commit lookups to the side ref, never HEAD. */
function gitOut(root: string, args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
}

function sideRefOf(root: string): string {
  return `refs/odd/${gitOut(root, ["symbolic-ref", "--short", "HEAD"]).trim()}`;
}

function stagedOf(root: string): string[] {
  return gitOut(root, ["diff", "--cached", "--name-only"]).split("\n").filter((line) => line.length > 0);
}

function refExists(root: string, ref: string): boolean {
  try {
    execFileSync("git", ["-C", root, "rev-parse", "--verify", "--quiet", ref], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function lastMessage(root: string, ref: string): string {
  return execFileSync("git", ["-C", root, "log", "-1", "--format=%s", ref], { encoding: "utf8" }).trim();
}

function lastAuthorName(root: string, ref: string): string {
  return execFileSync("git", ["-C", root, "log", "-1", "--format=%an", ref], { encoding: "utf8" }).trim();
}

function lastCommitPaths(root: string, ref: string): string[] {
  return execFileSync("git", ["-C", root, "log", "-1", "--name-only", "--format=", ref], { encoding: "utf8" })
    .trim()
    .split("\n")
    .filter((line) => line.length > 0);
}

describe("plan document side-ref records", () => {
  test("records a fresh revision on the branch side ref and reports a 40-char id", withProject(async (root) => {
    const beforeHead = headOf(root);
    const result = await buildPlanDocWriteOp(makeContext(root))(planWriteRequest(root)) as Record<string, unknown>;
    const ref = sideRefOf(root);
    expect(result).toMatchObject({ revision: 1, created: true, committed: true, ref });
    expect(String(result.commit)).toMatch(/^[0-9a-f]{40}$/);
    expect(gitOut(root, ["rev-parse", "--verify", ref]).trim()).toBe(String(result.commit));
    expect(lastCommitPaths(root, ref)).toEqual(["odd/tasks/phase-commit.md"]);
    expect(lastMessage(root, ref)).toBe("docs(odd): phase-commit r1 plan revision");
    // Scoped identity control: recording stages nothing and touches no tracked
    // path; only the new plan doc appears, untracked.
    expect(headOf(root)).toBe(beforeHead);
    expect(stagedOf(root)).toEqual([]);
    expect(gitOut(root, ["status", "--porcelain", "--untracked-files=no"])).toBe("");
    expect(gitOut(root, ["status", "--porcelain", "--", "odd/tasks/phase-commit.md"]).trim())
      .toBe("?? odd/tasks/phase-commit.md");
  }));

  test("advances the side ref and parents the new record on the previous tip", withProject(async (root) => {
    const first = await buildPlanDocWriteOp(makeContext(root))(planWriteRequest(root)) as { commit: string };
    const second = await buildPlanDocWriteOp(makeContext(root))(
      planWriteRequest(root, { content: "# Phase commit r2", expectedRevision: 1, note: "revise" }),
    ) as { commit: string };
    const ref = sideRefOf(root);
    expect(second).toMatchObject({ committed: true, revision: 2, ref });
    expect(second.commit).not.toBe(first.commit);
    expect(gitOut(root, ["rev-parse", `${ref}^`]).trim()).toBe(first.commit);
  }));

  test("keeps an unrelated modified file modified and out of the record", withProject(async (root) => {
    writeFileSync(join(root, "unrelated.txt"), "unrelated\n");
    execFileSync("git", ["-C", root, "add", "unrelated.txt"]);
    execFileSync("git", ["-C", root, "commit", "-qm", "unrelated"]);
    writeFileSync(join(root, "unrelated.txt"), "unrelated modified\n");
    const beforeHead = headOf(root);

    const result = await buildPlanDocWriteOp(makeContext(root))(planWriteRequest(root)) as Record<string, unknown>;
    expect(result).toMatchObject({ committed: true });
    expect(lastCommitPaths(root, sideRefOf(root))).toEqual(["odd/tasks/phase-commit.md"]);
    const status = execFileSync("git", ["-C", root, "status", "--porcelain", "--", "unrelated.txt"], { encoding: "utf8" });
    expect(status.trimEnd()).toBe(" M unrelated.txt");
    expect(headOf(root)).toBe(beforeHead);
  }));

  test("leaves an unrelated STAGED file staged and out of the record", withProject(async (root) => {
    writeFileSync(join(root, "staged.txt"), "staged\n");
    execFileSync("git", ["-C", root, "add", "staged.txt"]);
    execFileSync("git", ["-C", root, "commit", "-qm", "staged"]);
    writeFileSync(join(root, "staged.txt"), "staged modified\n");
    execFileSync("git", ["-C", root, "add", "staged.txt"]);
    const beforeStaged = stagedOf(root);

    const result = await buildPlanDocWriteOp(makeContext(root))(planWriteRequest(root)) as Record<string, unknown>;
    expect(result).toMatchObject({ committed: true });
    expect(lastCommitPaths(root, sideRefOf(root))).toEqual(["odd/tasks/phase-commit.md"]);
    const status = execFileSync("git", ["-C", root, "status", "--porcelain", "--", "staged.txt"], { encoding: "utf8" });
    expect(status.trimEnd()).toBe("M  staged.txt");
    expect(stagedOf(root)).toEqual(beforeStaged);
  }));

  test("records a gate verdict with the gate message on the side ref", withProject(async (root) => {
    seedPlan(root, "odd/tasks/phase-gate.md", "# Phase gate\n\n## Revisions\n- r1 2026-01-01T00:00:00Z planner: initial\n");
    const result = await buildGateVerdictOp(makeContext(root, "planner"))(
      gateRequest(root, "phase-gate", "unit-a", "PASS"),
    ) as Record<string, unknown>;
    const ref = sideRefOf(root);
    expect(result).toMatchObject({ committed: true, gates: 1, ref });
    expect(lastMessage(root, ref)).toBe("docs(odd): phase-gate gate unit-a PASS");
    expect(lastCommitPaths(root, ref)).toEqual(["odd/tasks/phase-gate.md"]);
  }));

  test("records a task tick with the tick message naming the same task", withProject(async (root, seed) => {
    const path = seedPlan(root, "odd/tasks/phase-tick.md", "# Phase tick\n\n## Revisions\n- r1 2026-01-01T00:00:00Z pm-odd: initial\n");
    const result = await buildTaskMarkOp(makeContext(root, "pm-odd"))(
      taskMarkRequest(root, "phase-tick", seed),
    ) as Record<string, unknown>;
    const ref = sideRefOf(root);
    expect(result).toMatchObject({ committed: true, revision: 2, ref });
    expect(lastMessage(root, ref)).toBe("docs(odd): phase-tick tick T5 passed");
    expect(lastCommitPaths(root, ref)).toEqual(["odd/tasks/phase-tick.md"]);
    expect(readFileSync(path, "utf8")).toContain(`T5 passed evidence=${seed}`);
  }));

  test("records a gated task tick with the verdict hash in the message", withProject(async (root, seed) => {
    const path = seedPlan(root, "odd/tasks/phase-gated.md", "# Phase gated\n\n## Revisions\n- r1 2026-01-01T00:00:00Z pm-odd: initial\n");
    const gate = await buildGateVerdictOp(makeContext(root, "planner"))(
      gateRequest(root, "phase-gated", "T5", "PASS"),
    ) as { verdictHash: string };
    const result = await buildTaskMarkOp(makeContext(root, "pm-odd"))(
      taskMarkRequest(root, "phase-gated", seed, { gateRef: gate.verdictHash }),
    ) as Record<string, unknown>;
    const ref = sideRefOf(root);
    expect(result).toMatchObject({ committed: true });
    const shortHash = gate.verdictHash.slice("sha256:".length, "sha256:".length + 12);
    expect(shortHash).toMatch(/^[0-9a-f]{12}$/);
    expect(lastMessage(root, ref)).toBe(`docs(odd): phase-gated tick T5 passed gate ${shortHash}`);
    expect(readFileSync(path, "utf8")).toContain(`T5 passed evidence=${seed} gate=${gate.verdictHash}`);
    expect(lastCommitPaths(root, ref)).toEqual(["odd/tasks/phase-gated.md"]);
  }));

  test("refuses a tick without PASS: no record and no revision bump", withProject(async (root, seed) => {
    const path = seedPlan(
      root,
      "odd/tasks/phase-refused.md",
      "# Phase refused\n\n## Gates\n- T5 REFINE 2026-01-01T00:00:00Z planner\n\n## Revisions\n- r1 2026-01-01T00:00:00Z pm-odd: initial\n",
    );
    const beforeHead = headOf(root);
    const beforeText = readFileSync(path, "utf8");

    await expect(buildTaskMarkOp(makeContext(root, "pm-odd"))(taskMarkRequest(root, "phase-refused", seed)))
      .rejects.toThrow("TASK_MARK_GATE_NOT_PASSED");

    expect(headOf(root)).toBe(beforeHead);
    expect(readFileSync(path, "utf8")).toBe(beforeText);
    expect(refExists(root, sideRefOf(root))).toBe(false);
  }));

  test("records with the fixed sandbox identity when no repo or global identity is configured", withBareRepo(async (root) => {
    const result = await buildPlanDocWriteOp(makeContext(root, "planner", spawnRealGit({ sanitizeIdentity: true })))(
      planWriteRequest(root),
    ) as Record<string, unknown>;

    expect(result).toMatchObject({ revision: 1, created: true, committed: true });
    expect(String(result.commit)).toMatch(/^[0-9a-f]{40}$/);
    expect(lastAuthorName(root, sideRefOf(root))).toBe("opencode-sandbox");

    const text = readFileSync(join(root, "odd/tasks/phase-commit.md"), "utf8");
    expect(text).toContain("## Revisions");
    expect(text).toContain("- r1 ");
  }));

  test("leaves an unchanged plan document unrecorded once the side-ref tip exists", withProject(async (root) => {
    seedPlan(root, "odd/tasks/phase-noop.md", "# Phase noop\n\n## Revisions\n- r1 2026-01-01T00:00:00Z planner: initial\n");
    const message = "docs(odd): phase-noop r1 plan revision";
    const first = await commitPlanDocRevision(makeContext(root), root, "odd/tasks/phase-noop.md", message);
    const ref = sideRefOf(root);
    const tip = gitOut(root, ["rev-parse", "--verify", ref]).trim();
    const beforeHead = headOf(root);

    const second = await commitPlanDocRevision(makeContext(root), root, "odd/tasks/phase-noop.md", message);

    expect(first).toMatchObject({ committed: true, ref });
    expect(second).toEqual({ committed: false });
    expect(gitOut(root, ["rev-parse", "--verify", ref]).trim()).toBe(tip);
    expect(headOf(root)).toBe(beforeHead);
  }));

  test("reports a recorder failure without throwing and leaves file and HEAD intact", withProject(async (root) => {
    const real = spawnRealGit();
    const spawn = async (argv: string[], opts: SpawnOptionsLike) =>
      argv[1] === "hash-object"
        ? { status: 1, stdout: "", stderr: "simulated hash failure\n", timedOut: false }
        : real(argv, opts);
    const beforeHead = headOf(root);

    const result = await buildPlanDocWriteOp(makeContext(root, "planner", spawn))(planWriteRequest(root)) as Record<string, unknown>;

    expect(result).toMatchObject({ revision: 1, created: true, committed: false });
    expect(String(result.commitError)).toContain("simulated hash failure");
    expect(readFileSync(join(root, "odd/tasks/phase-commit.md"), "utf8")).toContain("# Phase commit");
    expect(headOf(root)).toBe(beforeHead);
    expect(refExists(root, sideRefOf(root))).toBe(false);
  }));

  test("turns an unsafe branch name into a bounded recording failure", withProject(async (root) => {
    const real = spawnRealGit();
    const spawn = async (argv: string[], opts: SpawnOptionsLike) =>
      argv[1] === "symbolic-ref"
        ? { status: 0, stdout: "refs/heads/bad..branch\n", stderr: "", timedOut: false }
        : real(argv, opts);
    const beforeHead = headOf(root);

    const result = await buildPlanDocWriteOp(makeContext(root, "planner", spawn))(planWriteRequest(root)) as Record<string, unknown>;

    expect(result).toMatchObject({ committed: false });
    expect(String(result.commitError)).toContain("PLAN_DOC_SIDE_REF_BRANCH_INVALID");
    expect(headOf(root)).toBe(beforeHead);
  }));

  test("refuses a symbolic side ref without following or overwriting it", withProject(async (root) => {
    const branch = gitOut(root, ["symbolic-ref", "--short", "HEAD"]).trim();
    const ref = `refs/odd/${branch}`;
    execFileSync("git", ["-C", root, "symbolic-ref", ref, `refs/heads/${branch}`]);
    const beforeHead = headOf(root);
    const beforeTarget = gitOut(root, ["rev-parse", `refs/heads/${branch}`]).trim();
    const beforeSymbolic = gitOut(root, ["symbolic-ref", ref]).trim();

    const result = await buildPlanDocWriteOp(makeContext(root))(planWriteRequest(root)) as Record<string, unknown>;

    expect(result).toMatchObject({ committed: false });
    expect(String(result.commitError)).toContain("PLAN_DOC_SIDE_REF_SYMBOLIC");
    expect(headOf(root)).toBe(beforeHead);
    expect(gitOut(root, ["symbolic-ref", ref]).trim()).toBe(beforeSymbolic);
    expect(gitOut(root, ["rev-parse", `refs/heads/${branch}`]).trim()).toBe(beforeTarget);
    expect(readFileSync(join(root, "odd/tasks/phase-commit.md"), "utf8")).toContain("# Phase commit");
  }));

  test("records on a plain side ref the symbolic guard permits (positive control)", withProject(async (root) => {
    const ref = sideRefOf(root);
    const beforeHead = headOf(root);

    const result = await buildPlanDocWriteOp(makeContext(root))(planWriteRequest(root)) as Record<string, unknown>;

    expect(result).toMatchObject({ committed: true, ref });
    expect(gitOut(root, ["rev-parse", "--verify", ref]).trim()).toBe(String(result.commit));
    expect(headOf(root)).toBe(beforeHead);
  }));

  test("classifies pre-write failures as plain and unreadable post-write reconciliation as uncertain", async () => {
    // (a) pre-write failure: the blob hash fails before any update-ref.
    await withProject(async (root) => {
      const real = spawnRealGit();
      const spawn = async (argv: string[], opts: SpawnOptionsLike) =>
        argv[1] === "hash-object"
          ? { status: 1, stdout: "", stderr: "simulated hash failure\n", timedOut: false }
          : real(argv, opts);
      const result = await commitPlanDocRevision(
        makeContext(root, "planner", spawn), root, "odd/tasks/phase-commit.md", "docs(odd): phase-commit r1 plan revision",
      );
      expect(result.committed).toBe(false);
      expect("outcome" in result).toBe(false);
    })();

    // (b) update-ref throws and only the POST-write reconciliation is unreadable.
    await withProject(async (root) => {
      mkdirSync(join(root, "odd/tasks"), { recursive: true });
      writeFileSync(join(root, "odd/tasks/phase-commit.md"), "# Phase commit\n");
      const real = spawnRealGit();
      const ref = sideRefOf(root);
      let tipReads = 0;
      const spawn = async (argv: string[], opts: SpawnOptionsLike) => {
        if (argv[1] === "update-ref" && argv.includes("--no-deref")) {
          throw Object.assign(new Error("spawn EIO"), { code: "EIO" });
        }
        if (argv[1] === "rev-parse" && argv[2] === "--verify" && argv[3] === "--quiet" && argv[4] === ref) {
          tipReads += 1;
          if (tipReads > 1) return { status: 128, stdout: "", stderr: "fatal: unreadable\n", timedOut: false };
        }
        return real(argv, opts);
      };
      const result = await commitPlanDocRevision(
        makeContext(root, "planner", spawn), root, "odd/tasks/phase-commit.md", "docs(odd): phase-commit r1 plan revision",
      );
      expect(result.committed).toBe(false);
      expect(result.outcome).toBe("uncertain");
      expect(String(result.commitError)).toContain("PLAN_DOC_SIDE_REF_UNREADABLE");
    })();

    // (c) the target-ref guard cannot classify: a pre-attempt exit is plain.
    await withProject(async (root) => {
      const real = spawnRealGit();
      const spawn = async (argv: string[], opts: SpawnOptionsLike) => {
        if (argv[1] === "symbolic-ref" && typeof argv[3] === "string" && argv[3].startsWith("refs/odd/")) {
          return { status: 2, stdout: "", stderr: "fatal: unreadable\n", timedOut: false };
        }
        return real(argv, opts);
      };
      const result = await commitPlanDocRevision(
        makeContext(root, "planner", spawn), root, "odd/tasks/phase-commit.md", "docs(odd): phase-commit r1 plan revision",
      );
      expect(result.committed).toBe(false);
      expect("outcome" in result).toBe(false);
      expect(String(result.commitError)).toContain("PLAN_DOC_SIDE_REF_UNREADABLE");
    })();
  });

  test("rebuilds on a concurrent side-ref tip when the compare-and-swap loses once", withProject(async (root) => {
    const real = spawnRealGit();
    let updateRefs = 0;
    let decoy = "";
    const spawn = async (argv: string[], opts: SpawnOptionsLike) => {
      if (argv[1] === "update-ref" && argv.includes("-m")) {
        updateRefs += 1;
        if (updateRefs === 1) {
          const tree = gitOut(root, ["rev-parse", "HEAD^{tree}"]).trim();
          decoy = gitOut(root, ["commit-tree", tree, "-m", "concurrent"]).trim();
          gitOut(root, ["update-ref", argv.find((arg) => arg.startsWith("refs/odd/"))!, decoy]);
          return { status: 1, stdout: "", stderr: "stale info\n", timedOut: false };
        }
      }
      return real(argv, opts);
    };

    const result = await buildPlanDocWriteOp(makeContext(root, "planner", spawn))(planWriteRequest(root)) as Record<string, unknown>;
    const ref = sideRefOf(root);

    expect(result).toMatchObject({ committed: true, ref });
    expect(updateRefs).toBe(2);
    expect(gitOut(root, ["rev-parse", `${ref}^`]).trim()).toBe(decoy);
  }));

  test("stops after three compare-and-swap attempts when the tip keeps changing", withProject(async (root) => {
    const real = spawnRealGit();
    let updateRefs = 0;
    const spawn = async (argv: string[], opts: SpawnOptionsLike) => {
      if (argv[1] === "update-ref" && argv.includes("-m")) {
        updateRefs += 1;
        const tree = gitOut(root, ["rev-parse", "HEAD^{tree}"]).trim();
        const decoy = gitOut(root, ["commit-tree", tree, "-m", `concurrent ${updateRefs}`]).trim();
        gitOut(root, ["update-ref", argv.find((arg) => arg.startsWith("refs/odd/"))!, decoy]);
        return { status: 1, stdout: "", stderr: "stale info\n", timedOut: false };
      }
      return real(argv, opts);
    };
    const beforeHead = headOf(root);

    const result = await buildPlanDocWriteOp(makeContext(root, "planner", spawn))(planWriteRequest(root)) as Record<string, unknown>;

    expect(result).toMatchObject({ committed: false });
    expect(String(result.commitError)).toContain("stale info");
    expect(updateRefs).toBe(3);
    expect(headOf(root)).toBe(beforeHead);
  }));

  test("asserts the plan-root guard instead of assuming it", () => {
    expect(() => assertPlanDocCommitPath("broker/src/service.ts")).toThrow("PLAN_DOC_COMMIT_PATH_OUTSIDE_PLAN_ROOT");
    expect(() => assertPlanDocCommitPath("odd/tasks/../tasks/escape.md")).toThrow("PLAN_DOC_COMMIT_PATH_OUTSIDE_PLAN_ROOT");
    expect(assertPlanDocCommitPath("odd/mini/mini-plan.md")).toBe("odd/mini/mini-plan.md");
  });
});
