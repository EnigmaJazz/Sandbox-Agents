/**
 * Q195 U2 (S7/S8/S19): owned lineage selection, canonical clone binding,
 * STATUS proof and tree binding. No git and no writes: STATUS is stubbed.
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
import { join, relative } from "node:path";
import { defaultConfig, type BrokerConfig } from "../src/config.ts";
import type { SpawnFn, SpawnResult } from "../src/msb.ts";
import { reviewClonePathFor, reviewCloneRoot } from "../src/review-clone.ts";
import { CodexReviewError } from "../src/validation.ts";
import {
  type CodexReviewApprovalContext,
  type CodexReviewApprovalDeps,
  type CodexReviewApprovalParams,
  checkCodexReviewApproval,
} from "../src/codex-review-approval.ts";
import { makeFakeGitDir } from "./helpers/fake-git-dir.ts";

interface Call {
  argv: string[];
  options: Record<string, unknown>;
}
const SESSION = "approval-session";
const LINEAGE = "review-a1b2c3d4e5f6";
const OTHER = "review-111111111111";
const PROJECT = "proj";
const CHAIN = "c0123456789ab";
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const BASE_TREE = "c".repeat(40);
const HEAD_TREE = "d".repeat(40);
const STATUS_V1 = "gentle-ai.review-integration.status/v1";
const STATUS_V2 = "gentle-ai.review-integration.status/v2";
const STATUS_V9 = "gentle-ai.review-integration.status/v9";
const CAPTURED_STATUS_PATH = join(import.meta.dir, "fixtures/q195-status-pre-ack-approved.json");

let tmp: string;
let stateDir: string;
let projectRoot: string;
let clonePath: string;
let config: BrokerConfig;
let statusCalls: Call[];
let statusFn: SpawnFn;

const gitNever: SpawnFn = async () => {
  throw new Error("unexpected git spawn in approval");
};
const countingStatusSpawn: SpawnFn = async (argv, options) => {
  statusCalls.push({ argv: [...argv], options: { ...options } });
  return statusFn(argv, options);
};
function ctx(): CodexReviewApprovalContext {
  return { config, git: { spawn: gitNever, runnerMode: "real" } } as unknown as CodexReviewApprovalContext;
}
function params(patch: Partial<CodexReviewApprovalParams> = {}): CodexReviewApprovalParams {
  return {
    projectID: PROJECT,
    projectRoot,
    baseCommit: BASE,
    headCommit: HEAD,
    baseTree: BASE_TREE,
    headTree: HEAD_TREE,
    sessionID: SESSION,
    ...patch,
  };
}
async function run(patch: Partial<CodexReviewApprovalParams> = {}, deps?: CodexReviewApprovalDeps) {
  return checkCodexReviewApproval(ctx(), params(patch), deps ?? { statusSpawn: countingStatusSpawn });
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
    schema: STATUS_V2,
    authority: { state: "approved" },
    projection: { base_tree: BASE_TREE, current_candidate_tree: HEAD_TREE },
    ...patch,
  };
}
interface CapturedStatus {
  output: {
    json: {
      schema: string;
      authority: { state: string };
      projection: { base_tree: string; current_candidate_tree: string };
    };
  };
}

/** The real pre-ack envelope; the gitignored u0 source is replaced by a tracked fixture. */
function capturedStatus(): CapturedStatus {
  return JSON.parse(readFileSync(CAPTURED_STATUS_PATH, "utf8")) as CapturedStatus;
}

function lineageDir(project = PROJECT): string {
  return join(stateDir, "advisor", project, "external-lineages");
}
function writeOwner(
  lineage: string,
  patch: Record<string, unknown> = {},
  project = PROJECT,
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
function cloneOf(result: string, patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    root: reviewCloneRoot(stateDir),
    path: clonePath,
    projectID: PROJECT,
    chainID: CHAIN,
    n: 1,
    attempt: 1,
    ref: `refs/opencode-sandbox/chain/${CHAIN}/stage/1`,
    result,
    ...patch,
  };
}
function makeDerivedPath(project = PROJECT, chain = CHAIN, n = 1, attempt = 1): string {
  const path = reviewClonePathFor(stateDir, project, chain, n, attempt);
  makeFakeGitDir(path);
  return path;
}
function makeOrdinaryPath(name: string): string {
  const path = join(tmp, name);
  mkdirSync(path, { recursive: true });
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
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "q195-approval-")));
  stateDir = join(tmp, "state");
  projectRoot = join(tmp, "main");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  clonePath = makeDerivedPath();
  config = defaultConfig({ stateDir, projects: [{ id: PROJECT, path: projectRoot }] });
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
beforeEach(() => {
  rmSync(join(stateDir, "advisor"), { recursive: true, force: true });
  statusCalls = [];
  statusFn = async () => {
    throw new Error("unexpected STATUS call");
  };
});

describe("Q195 U2 S7 approval", () => {
  test("a repository-local command refuses before STATUS starts gentle-ai", async () => {
    writeOwner("review-0123456789abcdef");
    statusFn = async () => statusResult(approved());
    const gitDir = join(projectRoot, ".git");
    mkdirSync(gitDir);
    try {
      writeFileSync(join(gitDir, "config"), "[core]\n\tfsmonitor = /tmp/evil\n");
      await refuse(run(), "codex_review_native_unavailable");
      expect(statusCalls).toEqual([]);
      writeFileSync(join(gitDir, "config"), "[core]\n\tfsmonitor = false\n");
      await run();
      expect(statusCalls).toHaveLength(1);
    } finally {
      rmSync(gitDir, { recursive: true, force: true });
    }
  });

  test("direct owned lineage passes with exact trees and STATUS at the project root", async () => {
    writeOwner(LINEAGE);
    statusFn = async () => statusResult(approved());
    expect(await run()).toEqual({ lineage: LINEAGE, authorityState: "approved" });
    expect(statusCalls.length).toBe(1);
    const call = statusCalls[0]!;
    expect(call.argv.slice(1, 3)).toEqual(["review", "status"]);
    expect(call.argv).toContain("--lineage");
    expect(call.argv[call.argv.indexOf("--lineage") + 1]).toBe(LINEAGE);
    expect(call.argv).toContain("--base-ref");
    expect(call.argv[call.argv.indexOf("--base-ref") + 1]).toBe(BASE);
    expect(call.argv).toContain("--committed-only");
    expect(call.options.cwd).toBe(projectRoot);
    expect(call.options.timeoutMs).toBe(120000);
    expect((call.options.env as Record<string, string>).NO_COLOR).toBe("1");
  });

  test("accepts the captured pre-acknowledgement STATUS v9 envelope", async () => {
    const captured = capturedStatus();
    expect(captured.output.json.schema).toBe(STATUS_V9);
    writeOwner(LINEAGE);
    statusFn = async () => statusResult(captured.output.json);
    expect(await run({
      baseTree: captured.output.json.projection.base_tree,
      headTree: captured.output.json.projection.current_candidate_tree,
    })).toEqual({ lineage: LINEAGE, authorityState: "approved" });
    expect(statusCalls.length).toBe(1);
  });

  test("an unknown STATUS schema such as v10 is refused", async () => {
    writeOwner(LINEAGE);
    statusFn = async () => statusResult(approved({ schema: "gentle-ai.review-integration.status/v10" }));
    await refuse(run(), "codex_review_native_unavailable");
  });

  test("staged owned lineage passes at the derived clone path with STATUS there", async () => {
    writeOwner(LINEAGE, { clone: cloneOf(HEAD) });
    statusFn = async () => statusResult({ ...approved(), schema: STATUS_V1 });
    expect(await run()).toEqual({ lineage: LINEAGE, authorityState: "approved" });
    expect(statusCalls.length).toBe(1);
    expect(statusCalls[0]!.options.cwd).toBe(clonePath);
    expect(statusCalls[0]!.argv[statusCalls[0]!.argv.indexOf("--base-ref") + 1]).toBe(BASE);
  });

  test("a staged lineage whose clone has a command in its git config runs no STATUS there (Q204)", async () => {
    writeOwner(LINEAGE, { clone: cloneOf(HEAD) });
    statusFn = async () => statusResult({ ...approved(), schema: STATUS_V1 });
    writeFileSync(join(clonePath, ".git", "config"), '[filter "example"]\n\tclean = cat\n');
    await refuse(run(), "codex_review_native_not_approved");
    expect(statusCalls.length).toBe(0);
  });

  test("records for another session, another project or another staged result cannot authorize", async () => {
    writeOwner("review-other-session", { sessionID: "someone-else" });
    writeOwner("review-other-project", {}, "other-project");
    writeOwner("review-wrong-result", { clone: cloneOf("f".repeat(40)) });
    await refuse(run(), "codex_review_native_not_approved");
    expect(statusCalls.length).toBe(0);
  });

  test("corrupt, wrong-schema, oversized, symlinked and non-owner records are ignored", async () => {
    writeOwner("review-broken", { schema: "advisor-lineage-owner/v9" });
    writeOwner("review-oversized", { agent: "x".repeat(5000) });
    writeOwner("review-no-clone-schema", { clone: cloneOf(HEAD, { result: 5 }) });
    symlinkSync(join(tmp, "outside.md"), join(lineageDir(), "review-symlink.owner"));
    writeFileSync(join(lineageDir(), "review-plain.txt"), "not an owner record");
    await refuse(run(), "codex_review_native_not_approved");
    expect(statusCalls.length).toBe(0);
  });

  test("a missing lineage directory is a refusal, not a write", async () => {
    rmSync(lineageDir(), { recursive: true, force: true });
    await refuse(run(), "codex_review_native_not_approved");
    expect(statSync(stateDir).isDirectory()).toBe(true);
    expect(statusCalls.length).toBe(0);
  });

  test("a staged clone path outside the derived namespace is ignored without STATUS", async () => {
    const ordinary = makeOrdinaryPath("ordinary-clone");
    writeOwner(LINEAGE, { clone: cloneOf(HEAD, { path: ordinary }) });
    await refuse(run(), "codex_review_native_not_approved");
    expect(statusCalls.length).toBe(0);
  });

  test("a staged clone path derived for another stage is ignored without STATUS", async () => {
    const stage2 = makeDerivedPath(PROJECT, CHAIN, 2, 1);
    writeOwner(LINEAGE, { clone: cloneOf(HEAD, { path: stage2 }) });
    await refuse(run(), "codex_review_native_not_approved");
    expect(statusCalls.length).toBe(0);
  });

  test("clone identity mismatches in chain, project path, root and attempt are ignored", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["chain", { chainID: "c111111111111" }],
      ["project path", { path: makeDerivedPath("other", CHAIN, 1, 1) }],
      ["root", { root: join(tmp, "foreign-root", "review-clones") }],
      ["attempt", { attempt: 2 }],
    ];
    for (const [label, patch] of cases) {
      statusCalls = [];
      writeOwner(LINEAGE, { clone: cloneOf(HEAD, patch) });
      await refuse(run(), "codex_review_native_not_approved");
      expect(`${label}:${statusCalls.length}`).toBe(`${label}:0`);
    }
  });

  test("reviewing, burned and multiple approved lineages are refused", async () => {
    writeOwner(LINEAGE);
    writeOwner(OTHER);
    for (const state of ["reviewing", "burned"]) {
      statusFn = async () => statusResult(approved({ authority: { state } }));
      await refuse(run(), "codex_review_native_not_approved");
    }
    statusFn = async () => statusResult(approved());
    await refuse(run(), "codex_review_native_not_approved");
    expect(statusCalls.length).toBe(6);
  });

  test("one approved plus one non-approved lineage passes", async () => {
    writeOwner(LINEAGE);
    writeOwner(OTHER);
    statusFn = async (argv) =>
      statusResult(argv.includes(LINEAGE) ? approved() : approved({ authority: { state: "reviewing" } }));
    expect(await run()).toEqual({ lineage: LINEAGE, authorityState: "approved" });
  });

  test("approved trees must bind the base and head trees exactly", async () => {
    writeOwner(LINEAGE);
    const patches: Record<string, unknown>[] = [
      { projection: { base_tree: HEAD_TREE, current_candidate_tree: HEAD_TREE } },
      { projection: { base_tree: BASE_TREE, current_candidate_tree: BASE_TREE } },
      { projection: { base_tree: "BAD", current_candidate_tree: HEAD_TREE } },
      { projection: { base_tree: BASE_TREE } },
      { projection: { base_tree: BASE_TREE, current_candidate_tree: "BAD" } },
    ];
    for (const patch of patches) {
      statusFn = async () => statusResult(approved(patch));
      await refuse(run(), "codex_review_candidate_mismatch");
    }
  });

  test("every unavailable STATUS outcome maps to one closed code", async () => {
    writeOwner(LINEAGE);
    const replies: SpawnFn[] = [
      async () => {
        throw new Error("spawn failed");
      },
      async () => statusResult("not json"),
      async () => statusResult([]),
      async () => statusResult({ schema: "unknown", authority: { state: "approved" } }),
      async () => statusResult({ schema: STATUS_V2 }),
      async () => statusResult(approved(), { status: 1 }),
      async () => statusResult(approved(), { timedOut: true }),
      async () => statusResult(approved(), { outputTruncated: true }),
      async () => statusResult(approved(), { stdoutLossy: true }),
      async () => statusResult(approved(), { stderrTruncated: true }),
    ];
    for (const reply of replies) {
      statusFn = reply;
      await refuse(run(), "codex_review_native_unavailable");
    }
  });

  test("schema must be a string and exactly one of the three known values", async () => {
    writeOwner(LINEAGE);
    const bad: unknown[] = [123, {}, [STATUS_V2], "unknown", undefined];
    for (const schema of bad) {
      statusFn = async () => statusResult({ ...approved(), schema });
      await refuse(run(), "codex_review_native_unavailable");
    }
  });

  test("S8: a pass and a refusal write no state bytes", async () => {
    writeOwner(LINEAGE);
    statusFn = async () => statusResult(approved());
    const before = snapshot(stateDir);
    expect(before.some((entry) => entry.startsWith("advisor/proj/external-lineages/") && entry.includes(".owner:file:"))).toBe(true);
    expect(before.some((entry) => entry.startsWith("review-clones/proj/c0123456789ab/stage-1.1:dir"))).toBe(true);
    await run();
    expect(snapshot(stateDir)).toEqual(before);
    statusFn = async () => statusResult({ schema: "unknown" });
    await refuse(run(), "codex_review_native_unavailable");
    expect(snapshot(stateDir)).toEqual(before);
  });
});
