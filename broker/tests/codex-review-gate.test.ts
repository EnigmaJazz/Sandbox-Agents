/**
 * Q195 U2 (S6/S8/S19): repository, spec and candidate gate tests, the full
 * entry integration and the no-write snapshot. S7 is covered directly in
 * codex-review-approval.test.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { defaultConfig, type BrokerConfig } from "../src/config.ts";
import type { SpawnFn, SpawnResult } from "../src/msb.ts";
import { CodexReviewError } from "../src/validation.ts";
import {
  type CodexReviewGateContext,
  type CodexReviewGateInput,
  checkCodexReviewGate,
} from "../src/codex-review-gate.ts";

interface Call {
  argv: string[];
  options: Record<string, unknown>;
}
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};
const SESSION = "gate-session";
const LINEAGE = "review-a1b2c3d4e5f6";
const SPEC_REL = "docs/specs/q195.md";

let tmp: string;
let main: string;
let wtRoot: string;
let wt: string;
let stateDir: string;
let baseCommit: string;
let headCommit: string;
let baseTree: string;
let headTree: string;
let blob: string;
let unrelated: string;
let emptyHead: string;
let config: BrokerConfig;
let gitCalls: Call[];
let statusCalls: Call[];
let statusFn: SpawnFn;

function gitRaw(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: GIT_ENV });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
}
const gitSpawn: SpawnFn = async (argv, options) => {
  gitCalls.push({ argv: [...argv], options: { ...options } });
  const r = Bun.spawnSync(argv, {
    cwd: options.cwd,
    env: GIT_ENV,
    maxBuffer: options.maxOutputBytes,
  });
  return {
    status: r.exitCode,
    stdout: r.stdout.toString(),
    stderr: r.stderr.toString(),
    timedOut: false,
    outputTruncated: false,
  };
};
const countingStatusSpawn: SpawnFn = async (argv, options) => {
  statusCalls.push({ argv: [...argv], options: { ...options } });
  return statusFn(argv, options);
};
function ctxFor(projects?: BrokerConfig["projects"]): CodexReviewGateContext {
  return {
    config: { ...config, ...(projects === undefined ? {} : { projects }) },
    git: { spawn: gitSpawn, runnerMode: "real" },
  } as unknown as CodexReviewGateContext;
}
function input(patch: Partial<CodexReviewGateInput> = {}, projectDir = main): CodexReviewGateInput {
  return {
    projectDir,
    baseCommit,
    headCommit,
    specPath: SPEC_REL,
    sessionID: SESSION,
    ...patch,
  };
}
async function refuse(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(CodexReviewError);
    expect((error as { code?: unknown }).code).toBe(code);
    expect((error as Error).message).toBe(code);
    return;
  }
  throw new Error(`expected refusal ${code}`);
}
function statusResult(value: unknown, patch: Partial<SpawnResult> = {}): SpawnResult {
  return {
    status: 0,
    stdout: typeof value === "string" ? value : JSON.stringify(value),
    stderr: "",
    timedOut: false,
    ...patch,
  };
}
function approved(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: "gentle-ai.review-integration.status/v2",
    authority: { state: "approved" },
    projection: { base_tree: baseTree, current_candidate_tree: headTree },
    ...patch,
  };
}
function lineageDir(project = "proj"): string {
  return join(stateDir, "advisor", project, "external-lineages");
}
function writeOwner(
  lineage: string,
  patch: Record<string, unknown> = {},
  project = "proj",
): string {
  const dir = lineageDir(project);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${lineage}.owner`);
  writeFileSync(
    path,
    JSON.stringify({
      schema: "advisor-lineage-owner/v1",
      sessionID: SESSION,
      agent: null,
      projectId: project,
      ...patch,
    }),
  );
  return path;
}
/** Snapshot every path's type and, for regular files, its exact bytes. */
function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (at: string): void => {
    for (const name of readdirSync(at).sort()) {
      const path = join(at, name);
      const stat = lstatSync(path);
      const rel = relative(dir, path);
      if (stat.isDirectory()) {
        out.push(`${rel}:dir`);
        walk(path);
      } else if (stat.isFile()) {
        const bytes = readFileSync(path);
        out.push(`${rel}:file:${bytes.length}:${createHash("sha256").update(bytes).digest("hex")}`);
      } else {
        out.push(`${rel}:other`);
      }
    }
  };
  walk(dir);
  return out;
}

beforeAll(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "q195-gate-")));
  main = join(tmp, "main");
  wtRoot = join(tmp, "wt-root");
  stateDir = join(tmp, "state");
  mkdirSync(main, { recursive: true });
  gitRaw(main, "init", "-q", "-b", "main");
  mkdirSync(join(main, "docs", "specs"), { recursive: true });
  writeFileSync(
    join(main, SPEC_REL),
    "Threat model: In scope: accidental inputs. Out of scope: hostile models.\nRisk class: high\n",
  );
  gitRaw(main, "add", ".");
  gitRaw(main, "commit", "-q", "-m", "base");
  baseCommit = gitRaw(main, "rev-parse", "HEAD");
  blob = gitRaw(main, "hash-object", "-w", SPEC_REL);
  unrelated = gitRaw(
    main,
    "commit-tree",
    gitRaw(main, "rev-parse", `${baseCommit}^{tree}`),
    "-m",
    "unrelated",
  );
  writeFileSync(join(main, "note.txt"), "changed\n");
  gitRaw(main, "add", ".");
  gitRaw(main, "commit", "-q", "-m", "head");
  headCommit = gitRaw(main, "rev-parse", "HEAD");
  baseTree = gitRaw(main, "rev-parse", `${baseCommit}^{tree}`);
  headTree = gitRaw(main, "rev-parse", `${headCommit}^{tree}`);
  emptyHead = gitRaw(main, "commit-tree", baseTree, "-p", baseCommit, "-m", "empty");
  mkdirSync(join(wtRoot, "proj"), { recursive: true });
  wt = join(wtRoot, "proj", "feat");
  gitRaw(main, "worktree", "add", "-q", "-b", "feat", wt);
  config = defaultConfig({ stateDir, projects: [{ id: "proj", path: main }] });
  // S8 fixture: a consent record that must stay byte-identical across a pass
  // and a refusal. The gate must never read, create or change it.
  mkdirSync(join(stateDir, "review-consent"), { recursive: true });
  writeFileSync(
    join(stateDir, "review-consent", "proj.json"),
    JSON.stringify({ owner: "owner-1", state: "approved", note: "do not touch" }),
  );
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
beforeEach(() => {
  rmSync(join(stateDir, "advisor"), { recursive: true, force: true });
  gitCalls = [];
  statusCalls = [];
  statusFn = async () => {
    throw new Error("unexpected STATUS call");
  };
});

describe("Q195 U2 S6/S8 gate", () => {
  test("entry passes with a direct approved lineage and binds the exact candidate", async () => {
    writeOwner(LINEAGE);
    statusFn = async () => statusResult(approved());
    const result = await checkCodexReviewGate(ctxFor(), input(), { statusSpawn: countingStatusSpawn });
    expect(result.projectID).toBe("proj");
    expect(result.projectRoot).toBe(realpathSync(main));
    expect(result.baseTree).toBe(baseTree);
    expect(result.headTree).toBe(headTree);
    expect(result.lineage).toBe(LINEAGE);
    expect(result.authorityState).toBe("approved");
    expect(result.specSha256).toBe(
      createHash("sha256").update(readFileSync(join(main, SPEC_REL))).digest("hex"),
    );
    expect(result.specBytes.length).toBe(statSync(join(main, SPEC_REL)).size);
    expect(statusCalls.length).toBe(1);
    const call = statusCalls[0]!;
    expect(Array.isArray(call.argv)).toBe(true);
    expect(call.argv.slice(1, 3)).toEqual(["review", "status"]);
    expect(call.argv).toContain("--lineage");
    expect(call.argv[call.argv.indexOf("--lineage") + 1]).toBe(LINEAGE);
    expect(call.argv).toContain("--base-ref");
    expect(call.argv[call.argv.indexOf("--base-ref") + 1]).toBe(baseCommit);
    expect(call.argv).toContain("--committed-only");
    expect(call.options.cwd).toBe(realpathSync(main));
    expect(call.options.timeoutMs).toBe(120000);
    expect((call.options.env as Record<string, string>).NO_COLOR).toBe("1");
    for (const call of gitCalls) {
      expect(Array.isArray(call.argv)).toBe(true);
      expect(call.argv[0]).toBe("git");
    }
  });

  test("approved D36 worktree root passes with a direct lineage", async () => {
    writeOwner(LINEAGE, {}, "wt-root");
    statusFn = async () => statusResult(approved());
    const result = await checkCodexReviewGate(
      ctxFor([{ id: "wt-root", path: wtRoot }]),
      input({}, wt),
      { statusSpawn: countingStatusSpawn },
    );
    expect(result.projectID).toBe("wt-root~proj~feat");
    expect(result.projectRoot).toBe(realpathSync(wt));
    expect(statusCalls[0]!.options.cwd).toBe(realpathSync(wt));
  });

  test("unregistered root, missing path and symlink alias are refused before any spawn", async () => {
    for (const dir of [join(tmp, "elsewhere"), join(tmp, "absent"), join(tmp, "alias")]) {
      if (dir.endsWith("alias")) symlinkSync(main, dir);
      gitCalls = [];
      statusCalls = [];
      await refuse(checkCodexReviewGate(ctxFor(), input({}, dir), { statusSpawn: countingStatusSpawn }), "codex_review_project_refused");
      expect(gitCalls.length).toBe(0);
      expect(statusCalls.length).toBe(0);
    }
  });

  test("spec containment, file, size and threat-model failures are refused without STATUS", async () => {
    const cases: Array<[Partial<CodexReviewGateInput>, string]> = [
      [{ specPath: "docs/specs/absent.md" }, "absent"],
      [{ specPath: "../outside.md" }, "traversal"],
      [{ specPath: "docs/specs/escape.md" }, "symlink escape"],
      [{ specPath: "docs/specs" }, "directory"],
      [{ specPath: "docs/specs/none.md" }, "no threat model"],
      [{ specPath: "docs/specs/twice.md" }, "two threat models"],
      [{ specPath: "docs/specs/long.md" }, "oversized line"],
      [{ specPath: "docs/specs/big.md" }, "oversized file"],
    ];
    writeFileSync(join(tmp, "outside.md"), "Threat model: outside\n");
    symlinkSync(join(tmp, "outside.md"), join(main, "docs", "specs", "escape.md"));
    writeFileSync(join(main, "docs", "specs", "none.md"), "Risk class: high\n");
    writeFileSync(join(main, "docs", "specs", "twice.md"), "Threat model: one\nThreat model: two\n");
    writeFileSync(join(main, "docs", "specs", "long.md"), `Threat model: ${"x".repeat(1024)}\n`);
    writeFileSync(join(main, "docs", "specs", "big.md"), `Threat model: ok\n${"y".repeat(262144)}`);
    for (const [patch, label] of cases) {
      gitCalls = [];
      statusCalls = [];
      await refuse(
        checkCodexReviewGate(ctxFor(), input(patch), { statusSpawn: countingStatusSpawn }),
        "codex_review_spec_refused",
      );
      expect(`${label}:${gitCalls.length}:${statusCalls.length}`).toBe(`${label}:0:0`);
    }
  });

  test("a spec of exactly 256 KiB with a short threat model line passes", async () => {
    writeOwner(LINEAGE);
    const path = join(main, "docs", "specs", "boundary.md");
    const head = "Threat model: short\n";
    writeFileSync(path, head + "z".repeat(262144 - Buffer.byteLength(head)));
    statusFn = async () => statusResult(approved());
    const result = await checkCodexReviewGate(
      ctxFor(),
      input({ specPath: "docs/specs/boundary.md" }),
      { statusSpawn: countingStatusSpawn },
    );
    expect(result.specBytes.length).toBe(262144);
  });

  test("candidate object, tree, ancestry and diff failures are refused without STATUS", async () => {
    const cases: Array<Partial<CodexReviewGateInput>> = [
      { baseCommit: "d".repeat(40) },
      { baseCommit: baseTree },
      { baseCommit: blob },
      { baseCommit: baseCommit.slice(0, 39) },
      { baseCommit: "0".repeat(40) },
      { headCommit: baseCommit },
      { headCommit: unrelated },
      { headCommit: emptyHead },
    ];
    for (const patch of cases) {
      gitCalls = [];
      statusCalls = [];
      await refuse(
        checkCodexReviewGate(ctxFor(), input(patch), { statusSpawn: countingStatusSpawn }),
        "codex_review_candidate_refused",
      );
      expect(statusCalls.length).toBe(0);
    }
  });

  test("malformed tree output and git spawn failure are candidate refusals without STATUS", async () => {
    for (const spawn of [
      async () => statusResult("", { status: 0 }),
      async () => {
        throw new Error("git unavailable");
      },
    ]) {
      statusCalls = [];
      await refuse(
        checkCodexReviewGate(
          { config, git: { spawn: spawn as SpawnFn, runnerMode: "real" } } as unknown as CodexReviewGateContext,
          input(),
          { statusSpawn: countingStatusSpawn },
        ),
        "codex_review_candidate_refused",
      );
      expect(statusCalls.length).toBe(0);
    }
  });

  test("entry refuses with no approved lineage and calls no STATUS", async () => {
    await refuse(
      checkCodexReviewGate(ctxFor(), input(), { statusSpawn: countingStatusSpawn }),
      "codex_review_native_not_approved",
    );
    expect(statusCalls.length).toBe(0);
  });

  test("S8: pass and refusal keep every file byte identical and spawn only fixed argv", async () => {
    writeOwner(LINEAGE);
    statusFn = async () => statusResult(approved());
    const before = snapshot(stateDir);
    expect(before.some((entry) => entry.startsWith("review-consent/proj.json:file:"))).toBe(true);
    expect(before.some((entry) => entry.startsWith("advisor/proj/external-lineages/") && entry.includes(".owner:file:"))).toBe(true);
    await checkCodexReviewGate(ctxFor(), input(), { statusSpawn: countingStatusSpawn });
    expect(snapshot(stateDir)).toEqual(before);
    expect(statusCalls.length).toBe(1);
    expect(gitCalls.map((call) => call.argv[1])).toEqual([
      "rev-parse", "rev-parse", "rev-parse", "rev-parse", "merge-base", "diff",
    ]);
    statusFn = async () => statusResult({ schema: "unknown" });
    await refuse(
      checkCodexReviewGate(ctxFor(), input(), { statusSpawn: countingStatusSpawn }),
      "codex_review_native_unavailable",
    );
    expect(snapshot(stateDir)).toEqual(before);
    expect(statusCalls.length).toBe(2);
    expect(statusCalls.every((call) => call.argv[0] === config.sddRuntime.binary)).toBe(true);
    expect(gitCalls.every((call) => !call.argv.some((part) => typeof part === "string" && part.includes(";")))).toBe(true);
    expect(isAbsolute(stateDir)).toBe(true);
    expect(relative(stateDir, join(stateDir, "advisor", "proj")).startsWith("..")).toBe(false);
    expect(sep).toBe("/");
  });
});
