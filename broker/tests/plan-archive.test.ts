import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { classifyOperation } from "../src/role-policy.ts";
import {
  assertPlanArchivePair,
  buildPlanArchiveOp,
  buildPlanDocWriteOp,
  rollbackPlanArchiveMove,
} from "../src/service.ts";
import type { BrokerRequestEnvelope, SessionRecord } from "../src/types.ts";
import { ValidationError } from "../src/validation.ts";

const ORCHESTRATOR = "gentle-orchestrator";
const SESSION = "session-plan-archive";
const STATE_DIR = join(tmpdir(), "plan-archive-state");

interface SpawnOptionsLike { cwd?: string; env?: Record<string, string> }
interface SpawnResultLike { status: number | null; stdout: string; stderr: string; timedOut: boolean }
type Spawn = (argv: string[], opts: SpawnOptionsLike) => Promise<SpawnResultLike>;

function spawnRealGit(): Spawn {
  return async (argv, opts) => {
    try {
      const stdout = execFileSync(argv[0]!, argv.slice(1), {
        cwd: opts.cwd, env: { ...process.env, ...(opts.env ?? {}) }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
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

function makeContext(root: string, identity = "planner", spawn: Spawn = spawnRealGit(), overrides: Record<string, unknown> = {}) {
  const config = defaultConfig({ projects: [{ id: "plan-archive-test", path: root }], readOnlyAgents: [ORCHESTRATOR], stateDir: STATE_DIR, ...overrides });
  const record: SessionRecord = {
    sessionID: SESSION, state: "HOST_READ_ONLY", agent: identity,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  };
  return {
    config, store: { get: () => record }, adapter: {}, budget: {}, resources: {}, pool: {},
    hostRead: { has: () => false }, logger: {}, git: { runnerMode: "real", spawn },
  } as never;
}

function request(root: string, payload: Record<string, unknown> = {}, agent = "planner"): BrokerRequestEnvelope {
  return {
    version: 1, id: "archive", operation: "planArchive", sessionID: SESSION, agent,
    payload: { projectDir: root, target: "tasks", name: "alpha", note: "archive", agent, ...payload },
  } as BrokerRequestEnvelope;
}

function planWriteRequest(root: string): BrokerRequestEnvelope {
  return {
    version: 1, id: "write", operation: "planDocWrite", sessionID: SESSION, agent: "planner",
    payload: { projectDir: root, target: "tasks", name: "alpha", content: "# replaced", expectedRevision: 0, note: "concurrent", agent: "planner" },
  } as BrokerRequestEnvelope;
}

function withRepo(run: (root: string) => Promise<void>) {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), "plan-archive-"));
    try {
      execFileSync("git", ["init", "-q", root]);
      execFileSync("git", ["-C", root, "config", "user.email", "test@example.invalid"]);
      execFileSync("git", ["-C", root, "config", "user.name", "Test"]);
      writeFileSync(join(root, "seed.txt"), "seed\n");
      execFileSync("git", ["-C", root, "add", "seed.txt"]);
      execFileSync("git", ["-C", root, "commit", "-qm", "seed"]);
      await run(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function seed(root: string, relative: string, text: string): string {
  const absolute = join(root, relative);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, text);
  execFileSync("git", ["-C", root, "add", "--", relative]);
  execFileSync("git", ["-C", root, "commit", "-qm", `seed ${relative}`]);
  return absolute;
}

const gitOut = (root: string, args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
const headOf = (root: string) => gitOut(root, ["rev-parse", "HEAD"]).trim();
const sideRefOf = (root: string) => `refs/odd/${gitOut(root, ["symbolic-ref", "--short", "HEAD"]).trim()}`;
const stagedOf = (root: string) => gitOut(root, ["diff", "--cached", "--name-only"]).split("\n").filter((line) => line.length > 0);

function refExists(root: string, ref: string): boolean {
  try {
    execFileSync("git", ["-C", root, "rev-parse", "--verify", "--quiet", ref], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("host plan archive", () => {
  test("records both archive moves on the branch side ref without moving HEAD", withRepo(async (root) => {
    const source = seed(root, "odd/tasks/alpha.md", "# alpha\n");
    const mini = seed(root, "odd/mini/beta.md", "# beta\n");
    writeFileSync(join(root, "seed.txt"), "seed changed\n");
    writeFileSync(join(root, "staged.txt"), "staged\n");
    execFileSync("git", ["-C", root, "add", "staged.txt"]);
    const beforeHead = headOf(root);
    const beforeStaged = stagedOf(root);

    const tasksResult = await buildPlanArchiveOp(makeContext(root))(request(root, {}, "planner"));
    const miniResult = await buildPlanArchiveOp(makeContext(root, "pm-odd"))(
      request(root, { target: "mini", name: "beta" }, "pm-odd"),
    );
    const ref = sideRefOf(root);

    expect(tasksResult).toMatchObject({ target: "tasks", path: "odd/tasks/alpha.md", archivedPath: "odd/tasks/archive/alpha.md", committed: true, ref });
    expect((tasksResult as { commit: string }).commit).toMatch(/^[0-9a-f]{40}$/);
    expect(miniResult).toMatchObject({ target: "mini", committed: true, ref });
    expect(readFileSync(join(root, "odd/tasks/archive/alpha.md"), "utf8")).toBe("# alpha\n");
    expect(readFileSync(join(root, "odd/mini/archive/beta.md"), "utf8")).toBe("# beta\n");
    expect(existsSync(source)).toBe(false);
    expect(existsSync(mini)).toBe(false);
    expect(gitOut(root, ["log", "-2", "--format=%s", ref]).trim()).toBe("docs(odd): archive mini/beta\ndocs(odd): archive tasks/alpha");
    expect(gitOut(root, ["show", "--format=", "--name-status", "-M", `${ref}^`]).trim()).toBe("A\todd/tasks/archive/alpha.md");
    expect(gitOut(root, ["show", "--format=", "--name-status", "-M", ref]).trim()).toBe("A\todd/mini/archive/beta.md");
    const tree = gitOut(root, ["ls-tree", "-r", "--name-only", ref]).trim().split("\n");
    expect(tree).toContain("odd/tasks/archive/alpha.md");
    expect(tree).toContain("odd/mini/archive/beta.md");
    expect(tree).not.toContain("odd/tasks/alpha.md");
    expect(headOf(root)).toBe(beforeHead);
    expect(stagedOf(root)).toEqual(beforeStaged);
    const status = gitOut(root, ["status", "--porcelain"]);
    expect(status).toContain("A  staged.txt");
    expect(status).toContain(" M seed.txt");
    expect(status).toContain(" D odd/tasks/alpha.md");
    expect(status).toContain(" D odd/mini/beta.md");
  }));

  test("refuses missing source, occupied destination, protected path, bad name, target, note and pair", withRepo(async (root) => {
    const source = seed(root, "odd/tasks/alpha.md", "# alpha\n");
    const head = headOf(root);
    const op = (payload: Record<string, unknown>, overrides: Record<string, unknown> = {}) =>
      buildPlanArchiveOp(makeContext(root, "planner", spawnRealGit(), overrides))(request(root, payload));

    await expect(op({ name: "missing" })).rejects.toBeInstanceOf(ValidationError);
    await expect(op({ name: "missing" })).rejects.toThrow(/PLAN_ARCHIVE_SOURCE_MISSING/);
    mkdirSync(join(root, "odd/tasks/archive"), { recursive: true });
    writeFileSync(join(root, "odd/tasks/archive/alpha.md"), "# already archived\n");
    await expect(op({})).rejects.toThrow(/PLAN_ARCHIVE_DESTINATION_EXISTS/);
    expect(existsSync(source)).toBe(true);
    rmSync(join(root, "odd/tasks/archive"), { recursive: true, force: true });
    await expect(op({}, { protectedPaths: ["odd/tasks/archive/**"] })).rejects.toThrow(/PLAN_ARCHIVE_PROTECTED_PATH/);
    await expect(op({ name: "Bad Name" })).rejects.toThrow(/PLAN_WRITE_NAME_INVALID/);
    await expect(op({ target: "docs" })).rejects.toThrow(/PLAN_ARCHIVE_TARGET_INVALID/);
    await expect(op({ note: "" })).rejects.toThrow(/PLAN_ARCHIVE_NOTE_INVALID/);
    expect(() => assertPlanArchivePair("tasks", "alpha", "odd/tasks/alpha.md", "odd/mini/archive/alpha.md"))
      .toThrow(/PLAN_ARCHIVE_PATH_ESCAPE/);
    expect(headOf(root)).toBe(head);
  }));

  test("binds the payload agent to the session identity and target allowlist", withRepo(async (root) => {
    seed(root, "odd/tasks/alpha.md", "# alpha\n");
    const call = (payload: Record<string, unknown>, bound = "planner") =>
      buildPlanArchiveOp(makeContext(root, bound))(request(root, payload, bound));

    await expect(call({ agent: "pm-odd" })).rejects.toThrow(/PLAN_ARCHIVE_AGENT_MISMATCH/);
    await expect(call({ agent: undefined })).rejects.toThrow(/PLAN_ARCHIVE_AGENT_NOT_BOUND/);
    await expect(call({}, "pm-odd")).rejects.toThrow(/PLAN_ARCHIVE_AGENT_REFUSED/);
    expect(classifyOperation("planArchive")).toBe("MUTATE_PROJECT");
    expect(classifyOperation("host_plan_archive")).toBe("HOST_APPROVED_MUTATION");
    expect(classifyOperation("host_plan_write")).toBe("HOST_APPROVED_MUTATION");
  }));

  test("serialises a concurrent plan write to the archived source", withRepo(async (root) => {
    seed(root, "odd/tasks/alpha.md", "# alpha\n");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const blocked = new Promise<void>((resolve) => { entered = resolve; });
    const real = spawnRealGit();
    const spawn: Spawn = async (argv, opts) => {
      if (argv[1] === "update-ref" && argv.some((arg) => arg.includes("docs(odd): archive tasks/alpha"))) {
        entered();
        await gate;
      }
      return real(argv, opts);
    };

    const archivePromise = buildPlanArchiveOp(makeContext(root, "planner", spawn))(request(root));
    await blocked;
    const writePromise = buildPlanDocWriteOp(makeContext(root, "planner", spawn))(planWriteRequest(root));
    let settled = false;
    writePromise.then(() => { settled = true; }, () => { settled = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    release();
    await expect(archivePromise).resolves.toMatchObject({ committed: true });
    await expect(writePromise).resolves.toMatchObject({ revision: 1, created: true });
    expect(existsSync(join(root, "odd/tasks/archive/alpha.md"))).toBe(true);
  }));

  test("rolls the move back when the side-ref record fails", withRepo(async (root) => {
    const original = "# alpha\n";
    const source = seed(root, "odd/tasks/alpha.md", original);
    const head = headOf(root);
    const real = spawnRealGit();
    const spawn: Spawn = async (argv, opts) => {
      if (argv[1] === "update-ref" && argv.some((arg) => arg.includes("archive tasks/alpha"))) {
        return { status: 1, stdout: "", stderr: "simulated commit failure\n", timedOut: false };
      }
      return real(argv, opts);
    };

    await expect(buildPlanArchiveOp(makeContext(root, "planner", spawn))(request(root)))
      .rejects.toThrow(/PLAN_ARCHIVE_COMMIT_FAILED.*simulated commit failure/);
    expect(readFileSync(source, "utf8")).toBe(original);
    expect(existsSync(join(root, "odd/tasks/archive/alpha.md"))).toBe(false);
    expect(headOf(root)).toBe(head);
    expect(gitOut(root, ["diff", "--cached", "--name-only"]).trim()).toBe("");
    expect(gitOut(root, ["status", "--porcelain"]).trim()).toBe("");
    expect(refExists(root, sideRefOf(root))).toBe(false);
  }));

  test("keeps the move and reports uncertainty when the record outcome is unreadable", withRepo(async (root) => {
    const source = seed(root, "odd/tasks/alpha.md", "# alpha\n");
    const head = headOf(root);
    const real = spawnRealGit();
    const ref = sideRefOf(root);
    let tipReads = 0;
    const spawn: Spawn = async (argv, opts) => {
      if (argv[1] === "update-ref" && argv.some((arg) => arg.includes("archive tasks/alpha"))) {
        throw Object.assign(new Error("spawn EIO"), { code: "EIO" });
      }
      if (argv[1] === "rev-parse" && argv[2] === "--verify" && argv[3] === "--quiet" && argv[4] === ref) {
        tipReads += 1;
        if (tipReads > 1) return { status: 128, stdout: "", stderr: "fatal: unreadable\n", timedOut: false };
      }
      return real(argv, opts);
    };

    const failure = await buildPlanArchiveOp(makeContext(root, "planner", spawn))(request(root))
      .then(() => undefined, (error: unknown) => error);

    expect(String(failure)).toContain("PLAN_ARCHIVE_COMMIT_UNCERTAIN");
    const cause = (failure as { cause?: { committed?: boolean; outcome?: string } }).cause;
    expect(cause?.committed).toBe(false);
    expect(cause?.outcome).toBe("uncertain");
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(join(root, "odd/tasks/archive/alpha.md"), "utf8")).toBe("# alpha\n");
    expect(headOf(root)).toBe(head);
  }));

  test("keeps an earlier ambiguous attempt uncertain when a later CAS loss is clean", withRepo(async (root) => {
    const source = seed(root, "odd/tasks/alpha.md", "# alpha\n");
    const head = headOf(root);
    const real = spawnRealGit();
    const ref = sideRefOf(root);
    let updateRefs = 0;
    const spawn: Spawn = async (argv, opts) => {
      if (argv[1] === "update-ref" && argv.some((arg) => arg.includes("archive tasks/alpha"))) {
        updateRefs += 1;
        // Every attempt moves the side ref behind the recorder's back; only the
        // first one then fails ambiguously, with no exit status at all.
        const tree = gitOut(root, ["rev-parse", "HEAD^{tree}"]).trim();
        const decoy = gitOut(root, ["commit-tree", tree, "-m", `concurrent ${updateRefs}`]).trim();
        gitOut(root, ["update-ref", ref, decoy]);
        if (updateRefs === 1) throw Object.assign(new Error("spawn ETIMEDOUT"), { code: "ETIMEDOUT" });
        return { status: 1, stdout: "", stderr: "stale info\n", timedOut: false };
      }
      return real(argv, opts);
    };

    const failure = await buildPlanArchiveOp(makeContext(root, "planner", spawn))(request(root))
      .then(() => undefined, (error: unknown) => error);

    expect(String(failure)).toContain("PLAN_ARCHIVE_COMMIT_UNCERTAIN");
    expect(String(failure)).not.toContain("PLAN_ARCHIVE_COMMIT_FAILED");
    const cause = (failure as { cause?: { committed?: boolean; outcome?: string } }).cause;
    expect(cause?.committed).toBe(false);
    expect(cause?.outcome).toBe("uncertain");
    expect(updateRefs).toBe(3);
    // Uncertainty never triggers the rollback: the move stands.
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(join(root, "odd/tasks/archive/alpha.md"), "utf8")).toBe("# alpha\n");
    expect(headOf(root)).toBe(head);
  }));

  test("keeps a signal-killed CAS attempt uncertain when later CAS losses are clean", withRepo(async (root) => {
    const source = seed(root, "odd/tasks/alpha.md", "# alpha\n");
    const head = headOf(root);
    const real = spawnRealGit();
    const ref = sideRefOf(root);
    let updateRefs = 0;
    const spawn: Spawn = async (argv, opts) => {
      if (argv[1] === "update-ref" && argv.some((arg) => arg.includes("archive tasks/alpha"))) {
        updateRefs += 1;
        // A concurrent writer moves the side ref first, so every attempt loses its
        // compare-and-swap. The first attempt is then killed by a signal and reports
        // no exit status at all, which proves nothing about publication.
        const tree = gitOut(root, ["rev-parse", "HEAD^{tree}"]).trim();
        const decoy = gitOut(root, ["commit-tree", tree, "-m", `concurrent ${updateRefs}`]).trim();
        gitOut(root, ["update-ref", ref, decoy]);
        if (updateRefs === 1) return { status: null, stdout: "", stderr: "", timedOut: false };
        return { status: 1, stdout: "", stderr: "stale info\n", timedOut: false };
      }
      return real(argv, opts);
    };

    const failure = await buildPlanArchiveOp(makeContext(root, "planner", spawn))(request(root))
      .then(() => undefined, (error: unknown) => error);

    expect(String(failure)).toContain("PLAN_ARCHIVE_COMMIT_UNCERTAIN");
    expect(String(failure)).not.toContain("PLAN_ARCHIVE_COMMIT_FAILED");
    const cause = (failure as { cause?: { committed?: boolean; outcome?: string } }).cause;
    expect(cause?.committed).toBe(false);
    expect(cause?.outcome).toBe("uncertain");
    expect(updateRefs).toBe(3);
    // Uncertainty never reverses the move: the archive stays in place.
    expect(existsSync(join(root, "odd/tasks/archive/alpha.md"))).toBe(true);
    expect(existsSync(source)).toBe(false);
    expect(headOf(root)).toBe(head);
  }));

  test("never undoes a move whose side-ref update landed under a spawn failure", withRepo(async (root) => {
    const source = seed(root, "odd/tasks/alpha.md", "# alpha\n");
    const real = spawnRealGit();
    const spawn: Spawn = async (argv, opts) => {
      if (argv[1] === "update-ref" && argv.some((arg) => arg.includes("archive tasks/alpha"))) {
        await real(argv, opts);
        throw Object.assign(new Error("spawn EBUSY"), { code: "EBUSY" });
      }
      return real(argv, opts);
    };

    const result = await buildPlanArchiveOp(makeContext(root, "planner", spawn))(request(root));

    expect(result).toMatchObject({ committed: true });
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(join(root, "odd/tasks/archive/alpha.md"), "utf8")).toBe("# alpha\n");
    expect(gitOut(root, ["rev-parse", sideRefOf(root)]).trim()).toBe((result as { commit: string }).commit);
  }));

  test("names both paths when a move-back fails", () => {
    expect(() => rollbackPlanArchiveMove(
      "/p/odd/tasks/alpha.md", "/p/odd/tasks/archive/alpha.md", "odd/tasks/alpha.md", "odd/tasks/archive/alpha.md",
      () => { throw new Error("rename denied"); },
    )).toThrow(/PLAN_ARCHIVE_ROLLBACK_FAILED: odd\/tasks\/alpha\.md -> odd\/tasks\/archive\/alpha\.md.*rename denied/);
  });
});
