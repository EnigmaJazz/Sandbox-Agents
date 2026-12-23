/**
 * Q174 S0-a: dormant staged-START consent binding.
 *
 * These tests pin the resolver, the strict path/record readers and the new
 * optional dispatch seam. The production resolver is deliberately not wired
 * into reviewStart: the last row asserts that the unmodified START still
 * refuses and that no provider call, consent record or lineage is created.
 */
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { guardExternalLensCapture } from "../src/advisor-relay.ts";
import { CaptureBindingError, markExternalLensLineage, readLineageOwner, recordLineageOwner, type LineageCloneRecord } from "../src/advisor-lineages.ts";
import { defaultConfig } from "../src/config.ts";
import { PolicyError } from "../src/policy.ts";
import {
  materializeReviewClone,
  parseReviewClonePath,
  reviewClonePathFor,
  reviewCloneRoot,
  type ReviewCloneIdentity,
} from "../src/review-clone.ts";
import { SddRuntimeExecutor, type CheckedBinding } from "../src/sdd-runtime.ts";
import { reviewConsentRecord } from "../src/review-consent.ts";
import { buildReviewAcknowledgeApprovedOp, buildReviewCaptureCorrectionPlanOp, buildReviewCaptureRefuterOp, buildReviewCaptureResultOp, buildReviewCaptureUnachievableOp, buildReviewCaptureValidationOp, buildReviewLensContextOp, buildReviewStartOp, buildReviewStatusOp, resolveReviewStartBinding, verifiedReviewDispatch, type SddOpContext } from "../src/sdd-service.ts";
import type { OpContext } from "../src/service.ts";
import { SessionStore } from "../src/state.ts";
import { assertStageReviewEligible, chainCreate, loadChainForBinding, STAGE_NOT_REVIEW_ELIGIBLE, stagePinState, stageRef } from "../src/staging-chain.ts";
import type { BrokerRequestEnvelope } from "../src/types.ts";
import { ValidationError } from "../src/validation.ts";
import { makeFakeGitDir } from "./helpers/fake-git-dir.ts";

const CHAIN = "c0123456789ab";
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const gitEnv = () => ({
  ...process.env,
  GIT_AUTHOR_NAME: "q174-test",
  GIT_AUTHOR_EMAIL: "q174-test@example.invalid",
  GIT_COMMITTER_NAME: "q174-test",
  GIT_COMMITTER_EMAIL: "q174-test@example.invalid",
});
function gitIn(dir: string, args: string[]) {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", env: gitEnv() });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}
function gitTip(dir: string): string {
  expect(gitIn(dir, ["rev-parse", "--verify", "HEAD"]).status).toBe(0);
  return gitIn(dir, ["rev-parse", "--verify", "HEAD"]).stdout.trim();
}
function commitAll(dir: string, message: string): string {
  expect(gitIn(dir, ["add", "--all"]).status).toBe(0);
  expect(gitIn(dir, ["commit", "--quiet", "-m", message]).status).toBe(0);
  return gitTip(dir);
}
function initRepo(dir: string): string {
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "a.txt"), "one\n");
  expect(gitIn(dir, ["init", "--quiet"]).status).toBe(0);
  expect(gitIn(dir, ["checkout", "-B", "main"]).status).toBe(0);
  return commitAll(dir, "initial");
}

const gitSpawn: OpContext["git"]["spawn"] = async (argv, opts) => {
  const [binary, ...args] = argv;
  const r = spawnSync(binary!, args, {
    cwd: opts?.cwd ?? process.cwd(),
    encoding: "utf8",
    env: { ...process.env, ...(opts?.env ?? {}) },
  });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut: false };
};
const cloneSpawn = async (argv: string[], options: { cwd: string; timeoutMs: number }) => {
  const [binary, ...args] = argv;
  const r = spawnSync(binary!, args, {
    cwd: options.cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut: false };
};

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "q174-consent-"));
  roots.push(base);
  const repo = join(base, "repo");
  const other = join(base, "other");
  const stateDir = join(base, "state");
  for (const dir of [repo, other, stateDir]) mkdirSync(dir);
  const tip = initRepo(repo);
  const store = new SessionStore(stateDir);
  const config = defaultConfig({ stateDir, projects: [{ id: "repo", path: repo }, { id: "other", path: other }] });
  const ctx = { config, store, git: { spawn: gitSpawn, runnerMode: "real" as const } } as unknown as OpContext;
  store.touch("orch", { agent: "gentle-orchestrator" });
  return { base, repo, other, stateDir, tip, store, config, ctx };
}

interface StageOptions {
  cloneProjectID?: string;
  chainProjectID?: string;
  chainID?: string;
  attempt?: number;
  pin?: boolean;
  session?: boolean;
  secondSession?: boolean;
  reject?: boolean;
}
async function staged(options: StageOptions = {}) {
  const f = fixture();
  const baseline = f.tip;
  const attempt = options.attempt ?? 1;
  writeFileSync(join(f.repo, "feature.txt"), "feature\n");
  const result = commitAll(f.repo, "result");
  // The stage result is pinned on a chain ref; `main` stays at the stage baseline.
  expect(gitIn(f.repo, ["update-ref", "refs/heads/main", baseline]).status).toBe(0);
  const chain = chainCreate(f.ctx, { projectID: options.chainProjectID ?? "repo", lane: "feature", label: "q174" });
  const chainID = options.chainID ?? chain.id;
  if (options.pin !== false) {
    expect(gitIn(f.repo, ["update-ref", stageRef(chainID, 1, attempt), result]).status).toBe(0);
  }
  if (options.session !== false) {
    f.store.touch("worker1", { agent: "worker", chain: { id: chainID, n: 1, attempt, baseline } });
    if (options.secondSession) f.store.touch("worker2", { agent: "worker", chain: { id: chainID, n: 1, baseline } });
  }
  if (options.reject) {
    const path = join(f.stateDir, "chains", `${chainID}.decisions.json`);
    writeFileSync(path, JSON.stringify({ events: [{ n: 1, event: "REJECTED", result, at: new Date().toISOString(), by: { sessionID: "orch", agent: "stage-review" } }] }));
  }
  const cloneProjectID = options.cloneProjectID ?? "repo";
  const projects = cloneProjectID === "repo"
    ? f.config.projects
    : [{ id: cloneProjectID, path: f.repo }, ...f.config.projects];
  const clone = await materializeReviewClone(
    { stateDir: f.stateDir, projectID: cloneProjectID, chainID, stage: 1, attempt, baseline, result },
    { projects, spawn: cloneSpawn },
  );
  return { ...f, chain, chainID, baseline, result, attempt, clonePath: clone.path };
}
const refusal = async (fn: () => Promise<unknown>): Promise<string> => {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ValidationError);
    return (error as Error).message;
  }
  throw new Error("expected a ValidationError");
};

interface AuditEvent {
  event: string;
  stage?: { n: number; attempt: number; ref: string; commit: string; baseline: string };
}
interface StartCall { op: string; payload: Record<string, unknown>; options?: unknown }

function consentFile(s: { stateDir: string }): { records: Array<{ events: AuditEvent[] }> } {
  const path = join(s.stateDir, "review-consent", "repo.json");
  expect(existsSync(path)).toBe(true);
  return JSON.parse(readFileSync(path, "utf8")) as { records: Array<{ events: AuditEvent[] }> };
}
function request(operation: string, payload: Record<string, unknown>): BrokerRequestEnvelope {
  return {
    version: 1, id: `q174-${operation.toLowerCase()}`, operation, sessionID: "orch",
    agent: "gentle-orchestrator", payload,
  } as BrokerRequestEnvelope;
}
function stagedPayload(s: { clonePath: string; chainID: string; baseline: string }): Record<string, unknown> {
  // B5: a staged START needs a runtime agent; every staged row uses one.
  return { projectDir: s.clonePath, baseRef: s.baseline, chainID: s.chainID, projection: "staged", committedOnly: true, agent: "opencode" };
}
/** Q196: the daily label for the exact tree of this stage result. */
const treeLabel = (s: { repo: string; result: string }): string =>
  `q174:${gitIn(s.repo, ["rev-parse", "--verify", `${s.result}^{tree}`]).stdout.trim()}`;
const auditFor = (s: { chainID: string; result: string; baseline: string }, attempt: number) => ({
  n: 1, attempt, ref: stageRef(s.chainID, 1, attempt), commit: s.result, baseline: s.baseline,
});

async function startStaged(options: StageOptions = {}, lineage = "review-s0b") {
  const s = await staged(options);
  reviewConsentRecord(s.ctx, "repo", { labels: [treeLabel(s)], note: "q174 s0b" });
  const baseTree = gitIn(s.clonePath, ["rev-parse", "--verify", `${s.baseline}^{tree}`]).stdout.trim();
  const resultTree = gitIn(s.clonePath, ["rev-parse", "--verify", `${s.result}^{tree}`]).stdout.trim();
  const calls: StartCall[] = [];
  const sddCtx = {
    ...s.ctx,
    sddRuntime: {
      reviewStartCandidate: async () => ({
        target: "target-staged",
        targetEvidence: `v1:base-diff:staged:${baseTree}:${resultTree}:sha256:${"a".repeat(64)}`,
        candidateTree: resultTree,
        baseTree,
        baseSelector: "main",
      }),
      reviewStart: async (payload: Record<string, unknown>, opts?: unknown) => {
        calls.push({ op: "reviewStart", payload, options: opts });
        return { status: 0, json: { lineage_id: lineage } };
      },
      reviewStatus: async (payload: Record<string, unknown>, opts?: unknown) => {
        calls.push({ op: "reviewStatus", payload, options: opts });
        return { status: 0, json: { name: "expected-revision", value: "rev-1" } };
      },
      reviewCaptureResult: async (payload: Record<string, unknown>, opts?: unknown) => {
        calls.push({ op: "reviewCaptureResult", payload, options: opts });
        return { status: 0, json: {} };
      },
      reviewLensContext: async (payload: Record<string, unknown>, opts?: unknown) => {
        calls.push({ op: "reviewLensContext", payload, options: opts });
        return { stdout: "GENTLE_AI_REVIEW_CONTEXT\nreview-risk\nEND" };
      },
      reviewAcknowledgeApproved: async (payload: Record<string, unknown>, opts?: unknown) => {
        calls.push({ op: "reviewAcknowledgeApproved", payload, options: opts });
        return { status: 0, json: {} };
      },
    },
  } as unknown as SddOpContext;
  const started = await buildReviewStartOp(sddCtx)(request("reviewStart", stagedPayload(s)));
  return { s, sddCtx, calls, lineage, started };
}

test("Q192: an inexact staged review base ref refuses before consent is reserved", async () => {
  type Staged = Awaited<ReturnType<typeof staged>>;
  const cases: Array<[string, (s: Staged) => string]> = [
    ["a short sha", (s) => s.baseline.slice(0, 7)],
    ["a branch name", () => "main"],
    ["an uppercase full sha", (s) => s.baseline.toUpperCase()],
    ["a 40-hex tree id", (s) => gitIn(s.clonePath, ["rev-parse", "--verify", `${s.baseline}^{tree}`]).stdout.trim()],
    ["a revision suffix", () => "HEAD~1"],
  ];
  const refusalMessage = "CONSENT_START_REFUSED: the review base ref must be a full 40-hex commit id";
  for (const [name, refOf] of cases) {
    const s = await staged();
    reviewConsentRecord(s.ctx, "repo", { labels: [treeLabel(s)], note: "q192" });
    const calls: StartCall[] = [];
    const sddCtx = {
      ...s.ctx,
      sddRuntime: {
        reviewStart: async (payload: Record<string, unknown>, opts?: unknown) => {
          calls.push({ op: "reviewStart", payload, options: opts });
          return { status: 0, json: { lineage_id: "review-x" } };
        },
      },
    } as unknown as SddOpContext;
    const storeFile = join(s.stateDir, "review-consent", "repo.json");
    const before = readFileSync(storeFile, "utf8");
    const req = request("reviewStart", { ...stagedPayload(s), baseRef: refOf(s) });
    expect(await refusal(() => buildReviewStartOp(sddCtx)(req)), name).toBe(refusalMessage);
    expect(calls, name).toHaveLength(0);
    expect(readFileSync(storeFile, "utf8"), name).toBe(before);
    expect(consentFile(s).records[0]!.events.map((event) => event.event), name).toEqual(["RECORDED"]);
    expect(existsSync(join(s.stateDir, "advisor")), name).toBe(false);
  }
  // Positive control: the exact baseline still funds one staged start.
  const control = await startStaged();
  expect((control.started as { status: number }).status).toBe(0);
});

test("parseReviewClonePath returns the derived identity of a canonical leaf", () => {
  const f = fixture();
  const leaf = reviewClonePathFor(f.stateDir, "repo", CHAIN, 1, 1);
  makeFakeGitDir(leaf);
  expect(parseReviewClonePath(reviewCloneRoot(f.stateDir), leaf)).toEqual({
    root: reviewCloneRoot(f.stateDir), path: leaf, projectID: "repo", chainID: CHAIN, n: 1, attempt: 1,
  });
});

test.each([
  ["a raw '..' segment", (root: string, leaf: string) => `${root}/repo/${CHAIN}/../stage-1.1`],
  ["a doubled separator", (_root: string, leaf: string) => leaf.replace("/review-clones/", "//review-clones//")],
  ["a trailing slash", (_root: string, leaf: string) => `${leaf}/`],
  ["a symlink alias", (root: string, leaf: string) => {
    const alias = join(dirname(root), "alias");
    symlinkSync(leaf, alias);
    return alias;
  }],
  ["stage-1.0", (_root: string, leaf: string) => join(dirname(leaf), "stage-1.0")],
  ["stage-1", (_root: string, leaf: string) => join(dirname(leaf), "stage-1")],
  ["a wrong depth", (_root: string, leaf: string) => dirname(leaf)],
  ["a foreign root", (root: string, _leaf: string) => {
    const foreign = join(dirname(root), "foreign-state");
    const candidate = reviewClonePathFor(foreign, "repo", CHAIN, 1, 1);
    makeFakeGitDir(candidate);
    return candidate;
  }],
] as const)("parseReviewClonePath refuses %s", (_label, pathFor) => {
  const f = fixture();
  const leaf = reviewClonePathFor(f.stateDir, "repo", CHAIN, 1, 1);
  makeFakeGitDir(leaf);
  const root = reviewCloneRoot(f.stateDir);
  expect(parseReviewClonePath(root, pathFor(root, leaf))).toBeUndefined();
});
test("parseReviewClonePath accepts the control leaf that every negative arm shadows", () => {
  const f = fixture();
  const leaf = reviewClonePathFor(f.stateDir, "repo", CHAIN, 1, 1);
  makeFakeGitDir(leaf);
  expect(parseReviewClonePath(reviewCloneRoot(f.stateDir), leaf)).toBeDefined();
});

/** Q204: the V2 server can write a clone. Each entry makes the Git metadata of a real clone unsafe. */
const UNSAFE_METADATA: ReadonlyArray<readonly [string, (clone: string, base: string) => void]> = [
  ["a filter command in the config", (clone) => void gitIn(clone, ["config", "filter.example.clean", "touch ran; cat"])],
  ["a commondir that names another repository", (clone, base) => {
    expect(gitIn(base, ["init", "--quiet", "foreign"]).status).toBe(0);
    writeFileSync(join(clone, ".git", "commondir"), `${join(base, "foreign", ".git")}\n`);
  }],
  ["no .git", (clone) => renameSync(join(clone, ".git"), join(clone, "moved"))],
  // Git ignores a `.git` directory that is not a valid repository and uses one from a parent folder.
  ...["HEAD", "objects", "refs"].map((name) => [`a .git without ${name} below a planted repository`, (clone: string) => {
    renameSync(join(clone, ".git", name), join(clone, ".git", "moved"));
    expect(gitIn(dirname(clone), ["init", "--quiet"]).status).toBe(0);
    expect(gitIn(clone, ["rev-parse", "--git-dir"]).stdout.trim()).toBe(join(dirname(clone), ".git"));
  }] as const),
  ["a HEAD that is not a detached commit", (clone) => writeFileSync(join(clone, ".git", "HEAD"), "ref: refs/heads/main\n")],
  ["a .git link", (clone, base) => {
    renameSync(join(clone, ".git"), join(base, "moved"));
    symlinkSync(join(base, "moved"), join(clone, ".git"));
  }],
  ["a .git file", (clone, base) => {
    renameSync(join(clone, ".git"), join(base, "moved"));
    writeFileSync(join(clone, ".git"), `gitdir: ${join(base, "moved")}\n`);
  }],
];

test.each(UNSAFE_METADATA)("Q204: %s refuses parse, START, STATUS and captures before any Git or provider call", async (_label, plant) => {
  const s = await staged();
  recordLineageOwner(s.ctx, "repo", "review-q204", "orch", "gentle-orchestrator", cloneRecordFor(s, "repo"));
  const { calls, sddCtx } = recording(s.ctx);
  const cwds: string[] = [];
  const spawn = sddCtx.git.spawn;
  sddCtx.git = { ...sddCtx.git, spawn: (argv, options) => { cwds.push(options?.cwd ?? ""); return spawn(argv, options); } };
  const start = () => resolveReviewStartBinding(sddCtx, s.clonePath, "orch", s.chainID);
  await start(); // control: the same clone is accepted, and Git runs in it
  expect(cwds).toContain(s.clonePath);
  cwds.length = 0;
  plant(s.clonePath, s.base);
  expect(parseReviewClonePath(reviewCloneRoot(s.stateDir), s.clonePath)).toBeUndefined();
  expect(await refusal(start)).toContain("not a derived review clone identity");
  for (const [op, build, extra] of ROUTED) {
    for (const projectDir of [s.repo, s.clonePath]) {
      expect(await bindingError(() => build(sddCtx)(as(op, "orch", { projectDir, lineage: "review-q204", ...extra }))), `${op} ${projectDir}`).toContain("refused");
    }
  }
  expect(cwds).not.toContain(s.clonePath);
  expect(calls).toHaveLength(0);
});

test("stageRef pins attempt 1 and rebuilds, and refuses non-positive stage numbers", () => {
  expect(stageRef(CHAIN, 3, 1)).toBe(`refs/opencode-sandbox/chain/${CHAIN}/stage/3`);
  expect(stageRef(CHAIN, 3, 2)).toBe(`refs/opencode-sandbox/chain/${CHAIN}/stage/3.2`);
  expect(() => stageRef(CHAIN, 0, 1)).toThrow(ValidationError);
  expect(() => stageRef(CHAIN, 1, 0)).toThrow(ValidationError);
  expect(() => stageRef("chain", 1, 1)).toThrow(ValidationError);
});

test("loadChainForBinding returns undefined for an unknown id and the labelled record for a real chain", () => {
  const f = fixture();
  expect(loadChainForBinding(f.ctx, "c000000000000")).toBeUndefined();
  const chain = chainCreate(f.ctx, { projectID: "repo", lane: "feature", label: "q174" });
  expect(loadChainForBinding(f.ctx, chain.id)).toEqual(chain);
  expect(loadChainForBinding(f.ctx, chain.id)?.label).toBe("q174");
});

test("stagePinState reports the pinned commit and the exact attempt's decision", async () => {
  const s = await staged();
  const before = await stagePinState(s.ctx, s.chainID, 1, 1);
  expect(before.pinned).toBe(s.result);
  expect(before.decided).toBeUndefined();
  const path = join(s.stateDir, "chains", `${s.chainID}.decisions.json`);
  writeFileSync(path, JSON.stringify({ events: [{ n: 1, event: "REJECTED", result: s.result, at: new Date().toISOString(), by: { sessionID: "orch", agent: "stage-review" } }] }));
  const after = await stagePinState(s.ctx, s.chainID, 1, 1);
  expect(after.pinned).toBe(s.result);
  expect(after.decided).toBe("REJECTED");
});

test("the dormant resolver binds a fully pinned derived clone without writing consent", async () => {
  const s = await staged();
  const sddCtx = { ...s.ctx, sddRuntime: {} } as unknown as SddOpContext;
  const binding = await resolveReviewStartBinding(sddCtx, s.clonePath, "orch", s.chainID);
  expect(binding.projectID).toBe("repo");
  expect(binding.projectRoot).toBe(s.clonePath);
  expect(binding.clone).toEqual({ root: reviewCloneRoot(s.stateDir), path: s.clonePath, projectID: "repo", chainID: s.chainID, n: 1, attempt: 1 });
  expect(binding.binding).toEqual({ projectID: "repo", projectRoot: s.clonePath, clone: binding.clone });
  expect(existsSync(join(s.stateDir, "review-consent"))).toBe(false);
});

test.each([
  ["a wrong clone HEAD", { headMoved: true }, "the review clone HEAD is not the pinned stage result"],
  ["an unpinned stage ref", { pin: false }, "the review clone's stage ref does not resolve to its pinned result"],
  ["a rejected decision", { reject: true }, "the review clone's stage is not review-eligible"],
  ["no owning session", { session: false }, "the review clone has no single owning worker session for its stage"],
  ["two owning sessions", { secondSession: true }, "the review clone has no single owning worker session for its stage"],
  ["a foreign project id", { cloneProjectID: "other" }, "the review clone does not name one trusted project and chain"],
] as const)("the dormant resolver refuses %s with its own detail", async (_label, patch, detail) => {
  const s = await staged(patch as StageOptions);
  if ("headMoved" in patch) expect(gitIn(s.clonePath, ["checkout", "--detach", s.baseline]).status).toBe(0);
  const sddCtx = { ...s.ctx, sddRuntime: {} } as unknown as SddOpContext;
  const message = await refusal(() => resolveReviewStartBinding(sddCtx, s.clonePath, "orch", s.chainID));
  expect(message).toContain("CONSENT_START_REFUSED");
  expect(message).toBe(`CONSENT_START_REFUSED: ${detail}`);
});

test("the dormant resolver refuses a clone whose chain names a foreign chain", async () => {
  const f = fixture();
  const foreign = chainCreate(f.ctx, { projectID: "other", lane: "feature", label: "q174other" });
  const baseline = f.tip;
  writeFileSync(join(f.repo, "feature.txt"), "feature\n");
  const result = commitAll(f.repo, "result");
  expect(gitIn(f.repo, ["update-ref", `refs/opencode-sandbox/chain/${foreign.id}/stage/1`, result]).status).toBe(0);
  f.store.touch("worker1", { agent: "worker", chain: { id: foreign.id, n: 1, baseline } });
  const clone = await materializeReviewClone(
    { stateDir: f.stateDir, projectID: "repo", chainID: foreign.id, stage: 1, baseline, result },
    { projects: f.config.projects, spawn: cloneSpawn },
  );
  const sddCtx = { ...f.ctx, sddRuntime: {} } as unknown as SddOpContext;
  expect(await refusal(() => resolveReviewStartBinding(sddCtx, clone.path, "orch", foreign.id))).toBe(
    "CONSENT_START_REFUSED: the review clone does not name one trusted project and chain",
  );
});

test("owner records round-trip a clone, keep legacy bytes and reject malformed clones", () => {
  const f = fixture();
  const clone: LineageCloneRecord = {
    root: reviewCloneRoot(f.stateDir), path: reviewClonePathFor(f.stateDir, "repo", CHAIN, 1, 1),
    projectID: "repo", chainID: CHAIN, n: 1, attempt: 1, ref: stageRef(CHAIN, 1, 1), result: "a".repeat(40),
  };
  recordLineageOwner(f.ctx, "repo", "review-owned", "orch", undefined, clone);
  expect(readLineageOwner(f.ctx, "repo", "review-owned")?.clone).toEqual(clone);
  // B3d: a same-session replay with a different clone is a contradiction, not
  // idempotence; the original record stays byte-for-byte unchanged.
  expect(() => recordLineageOwner(f.ctx, "repo", "review-owned", "orch", undefined, { ...clone, n: 2 })).toThrow(
    new PolicyError("review lineage review-owned is already bound to a different review binding"),
  );
  expect(readLineageOwner(f.ctx, "repo", "review-owned")?.clone).toEqual(clone);
  recordLineageOwner(f.ctx, "repo", "review-legacy", "orch");
  expect(readLineageOwner(f.ctx, "repo", "review-legacy")).toEqual({ schema: "advisor-lineage-owner/v1", sessionID: "orch", agent: null, projectId: "repo" });
  const dir = join(f.stateDir, "advisor", "repo", "external-lineages");
  for (const [name, bad] of [
    ["review-zero", { ...clone, n: 0 }],
    ["review-hash", { ...clone, result: "zz" }],
    ["review-extra", { ...clone, extra: true }],
  ] as const) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.owner`), JSON.stringify({ schema: "advisor-lineage-owner/v1", sessionID: "orch", agent: null, projectId: "repo", clone: bad }));
    expect(readLineageOwner(f.ctx, "repo", name)).toBeUndefined();
  }
});

test("reviewStatus with a verified binding runs in the clone and refuses contradictions before spawn", async () => {
  const s = await staged();
  const sddCtx = { ...s.ctx, sddRuntime: {} } as unknown as SddOpContext;
  const binding = (await resolveReviewStartBinding(sddCtx, s.clonePath, "orch", s.chainID)).binding as CheckedBinding;
  const calls: Array<{ argv: string[]; cwd?: string }> = [];
  const executor = new SddRuntimeExecutor({
    binary: "gentle-ai", projects: s.config.projects, reviewCloneRoot: reviewCloneRoot(s.stateDir),
    spawn: async (argv, opts) => {
      calls.push({ argv, cwd: opts.cwd });
      return { status: 0, stdout: "{}", stderr: "", timedOut: false };
    },
  });
  const dispatch = { verifiedReviewClone: binding, reviewCloneRoot: reviewCloneRoot(s.stateDir) };
  await executor.reviewStatus({ projectDir: s.clonePath, lineage: "review-x" }, dispatch);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.cwd).toBe(s.clonePath);
  expect(calls[0]!.argv).toContain(s.clonePath);
  calls.length = 0;
  expect(await refusal(() => executor.reviewStatus({ projectDir: s.repo, lineage: "review-x" }, dispatch))).toContain("does not match the verified review binding");
  expect(calls).toHaveLength(0);
  await executor.reviewStatus({ projectDir: s.repo, lineage: "review-x" });
  expect(calls[0]!.cwd).toBe(s.repo);
  calls.length = 0;
  const alias = join(s.base, "clone-alias");
  symlinkSync(s.clonePath, alias);
  expect(await refusal(() => executor.reviewStatus(
    { projectDir: s.clonePath, lineage: "review-x" },
    { ...dispatch, verifiedReviewClone: { ...binding, clone: { ...binding.clone!, path: alias } } },
  ))).toBe("the verified review clone does not revalidate to its canonical derived identity");
  expect(calls).toHaveLength(0);
});

test("guardExternalLensCapture uses a verified project id when the path does not resolve", () => {
  const f = fixture();
  markExternalLensLineage(f.ctx, "repo", "review-ext");
  const message = "an external-lens lineage accepts reviewer results only through inputFromAdvisorResponse (no free-form input, no agent)";
  const missing = join(f.base, "missing-root");
  expect(existsSync(missing)).toBe(false);
  expect(() => guardExternalLensCapture(f.ctx, missing, { lineage: "review-ext", input: "free" }, "repo")).toThrow(PolicyError);
  expect(() => guardExternalLensCapture(f.ctx, missing, { lineage: "review-ext", input: "free" }, "repo")).toThrow(message);
  expect(() => guardExternalLensCapture(f.ctx, f.repo, { lineage: "review-ext", input: "free" }, "repo")).toThrow(message);
  expect(() => guardExternalLensCapture(f.ctx, f.repo, { lineage: "review-ext", input: "free" })).toThrow(message);
});

test("S0.8 a namespace path that is not a derived clone refuses without a store effect", async () => {
  const s = await staged();
  const calls: Record<string, unknown>[] = [];
  const sddCtx = {
    ...s.ctx,
    sddRuntime: {
      reviewStart: async (payload: Record<string, unknown>) => {
        calls.push(payload);
        return { status: 0, json: { lineage_id: "review-x" } };
      },
    },
  } as unknown as SddOpContext;
  const req = request("reviewStart", { ...stagedPayload(s), projectDir: dirname(s.clonePath) });
  const message = await refusal(() => buildReviewStartOp(sddCtx)(req));
  expect(message).toBe("CONSENT_START_REFUSED: the review start path is not a derived review clone identity");
  expect(calls).toHaveLength(0);
  expect(existsSync(join(s.stateDir, "review-consent"))).toBe(false);
  expect(existsSync(join(s.stateDir, "advisor"))).toBe(false);
});

test("the resolver refuses a request chainID that names a different chain", async () => {
  const s = await staged();
  const second = chainCreate(s.ctx, { projectID: "repo", lane: "feature", label: "q174" });
  const sddCtx = { ...s.ctx, sddRuntime: {} } as unknown as SddOpContext;
  expect(await refusal(() => resolveReviewStartBinding(sddCtx, s.clonePath, "orch", second.id))).toBe(
    "CONSENT_START_REFUSED: the review clone does not name one trusted project and chain",
  );
  const control = await resolveReviewStartBinding(sddCtx, s.clonePath, "orch", s.chainID);
  expect(control.projectID).toBe("repo");
});

test("the resolver returns the verified label, baseline, full stage ref and result", async () => {
  const s = await staged();
  const sddCtx = { ...s.ctx, sddRuntime: {} } as unknown as SddOpContext;
  const binding = await resolveReviewStartBinding(sddCtx, s.clonePath, "orch", s.chainID);
  expect(binding.label).toBe("q174");
  expect(binding.baseline).toBe(s.baseline);
  expect(binding.ref).toBe(stageRef(s.chainID, 1, 1));
  expect(binding.result).toBe(s.result);
  expect(binding.ownerSessionID).toBe("worker1");
});

test("a REJECTED decision written during the HEAD await makes the eligibility check refuse", async () => {
  const s = await staged();
  const decisionPath = join(s.stateDir, "chains", `${s.chainID}.decisions.json`);
  let wrote = false;
  const spawn: OpContext["git"]["spawn"] = async (argv, opts) => {
    if (!wrote && opts?.cwd === s.clonePath && argv.includes("HEAD^{commit}")) {
      wrote = true;
      writeFileSync(decisionPath, JSON.stringify({
        events: [{ n: 1, event: "REJECTED", result: s.result, at: new Date().toISOString(), by: { sessionID: "orch", agent: "stage-review" } }],
      }));
    }
    return gitSpawn(argv, opts);
  };
  const sddCtx = { ...s.ctx, git: { ...s.ctx.git, spawn }, sddRuntime: {} } as unknown as SddOpContext;
  expect(wrote).toBe(false);
  const message = await refusal(() => resolveReviewStartBinding(sddCtx, s.clonePath, "orch", s.chainID));
  expect(wrote).toBe(true);
  expect(message).toBe("CONSENT_START_REFUSED: the review clone's stage is not review-eligible");
});

test("assertStageReviewEligible admits no decision and APPROVED, and refuses REJECTED, STALE, APPLYING and APPLIED", async () => {
  const s = await staged();
  const decisionPath = join(s.stateDir, "chains", `${s.chainID}.decisions.json`);
  expect(STAGE_NOT_REVIEW_ELIGIBLE).toBe("the review clone's stage is not review-eligible");
  assertStageReviewEligible(s.ctx, s.chainID, 1, 1);
  for (const event of ["APPROVED", "REJECTED", "STALE", "APPLYING", "APPLIED"] as const) {
    writeFileSync(decisionPath, JSON.stringify({
      events: [{ n: 1, event, result: s.result, at: new Date().toISOString(), by: { sessionID: "orch", agent: "stage-review" } }],
    }));
    if (event === "APPROVED") {
      assertStageReviewEligible(s.ctx, s.chainID, 1, 1);
    } else {
      expect(() => assertStageReviewEligible(s.ctx, s.chainID, 1, 1)).toThrow(
        `CONSENT_START_REFUSED: ${STAGE_NOT_REVIEW_ELIGIBLE}`,
      );
    }
  }
});

test("the production executor drives a bound STATUS with no reviewCloneRoot option", async () => {
  const s = await staged();
  const sddCtx = { ...s.ctx, sddRuntime: {} } as unknown as SddOpContext;
  const binding = await resolveReviewStartBinding(sddCtx, s.clonePath, "orch", s.chainID);
  const options = verifiedReviewDispatch(sddCtx, binding);
  const calls: Array<{ argv: string[]; cwd?: string }> = [];
  const executor = new SddRuntimeExecutor({
    binary: "gentle-ai", projects: s.config.projects,
    spawn: async (argv, opts) => {
      calls.push({ argv, cwd: opts.cwd });
      return { status: 0, stdout: "{}", stderr: "", timedOut: false };
    },
  });
  await executor.reviewStatus({ projectDir: s.clonePath, lineage: "review-x" }, options);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.cwd).toBe(s.clonePath);
  expect(calls[0]!.argv).toContain(s.clonePath);
  calls.length = 0;
  expect(await refusal(() => executor.reviewStatus(
    { projectDir: s.clonePath, lineage: "review-x" },
    { verifiedReviewClone: binding.binding },
  ))).toBe("the review clone root is not configured");
  expect(calls).toHaveLength(0);
});

test("a bound reviewCaptureUnachievable also uses the checked root from the per-call options", async () => {
  const s = await staged();
  const sddCtx = { ...s.ctx, sddRuntime: {} } as unknown as SddOpContext;
  const binding = await resolveReviewStartBinding(sddCtx, s.clonePath, "orch", s.chainID);
  const options = verifiedReviewDispatch(sddCtx, binding);
  const calls: Array<{ argv: string[]; cwd?: string }> = [];
  const executor = new SddRuntimeExecutor({
    binary: "gentle-ai", projects: s.config.projects,
    spawn: async (argv, opts) => {
      calls.push({ argv, cwd: opts.cwd });
      return { status: 0, stdout: "{}", stderr: "", timedOut: false };
    },
  });
  await executor.reviewCaptureUnachievable(
    { projectDir: s.clonePath, lineage: "review-x", target: "review-x" }, options,
  );
  expect(calls).toHaveLength(1);
  expect(calls[0]!.cwd).toBe(s.clonePath);
});

test("a bound reviewStart runs the provider in the verified clone", async () => {
  const s = await staged();
  const sddCtx = { ...s.ctx, sddRuntime: {} } as unknown as SddOpContext;
  const binding = await resolveReviewStartBinding(sddCtx, s.clonePath, "orch", s.chainID);
  const options = verifiedReviewDispatch(sddCtx, binding);
  const calls: Array<{ argv: string[]; cwd?: string }> = [];
  const executor = new SddRuntimeExecutor({
    binary: "gentle-ai", projects: s.config.projects,
    spawn: async (argv, opts) => {
      calls.push({ argv, cwd: opts.cwd });
      return { status: 0, stdout: JSON.stringify({ lineage_id: "review-x" }), stderr: "", timedOut: false };
    },
  });
  await executor.reviewStart({ projectDir: s.clonePath, baseRef: "main", committedOnly: true }, options);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.cwd).toBe(s.clonePath);
  expect(calls[0]!.argv).toContain(s.clonePath);
  calls.length = 0;
  expect(await refusal(() => executor.reviewStart(
    { projectDir: s.clonePath, baseRef: "main", committedOnly: true },
    { verifiedReviewClone: binding.binding },
  ))).toBe("the review clone root is not configured");
  expect(calls).toHaveLength(0);
});

test("an unbound reviewStart still refuses a clone path", async () => {
  const s = await staged();
  const calls: Array<{ argv: string[]; cwd?: string }> = [];
  const executor = new SddRuntimeExecutor({
    binary: "gentle-ai", projects: s.config.projects,
    spawn: async (argv, opts) => {
      calls.push({ argv, cwd: opts.cwd });
      return { status: 0, stdout: JSON.stringify({ lineage_id: "review-x" }), stderr: "", timedOut: false };
    },
  });
  expect(await refusal(() => executor.reviewStart({ projectDir: s.clonePath, baseRef: "main", committedOnly: true })))
    .toContain("directory is not an approved project root");
  expect(calls).toHaveLength(0);
});

test("S0.1 a staged start records the stage audit and resolves after a broker restart", async () => {
  const { s, calls, lineage } = await startStaged();
  const starts = calls.filter((call) => call.op === "reviewStart");
  expect(starts).toHaveLength(1);
  expect(starts[0]!.payload.projectDir).toBe(s.clonePath);
  expect((starts[0]!.options as { reviewCloneRoot?: string }).reviewCloneRoot).toBe(reviewCloneRoot(s.stateDir));
  expect(readLineageOwner(s.ctx, "repo", lineage)?.clone).toEqual({
    root: reviewCloneRoot(s.stateDir), path: s.clonePath, projectID: "repo", chainID: s.chainID,
    n: 1, attempt: 1, ref: stageRef(s.chainID, 1, 1), result: s.result,
  });
  const audit = auditFor(s, 1);
  const events = consentFile(s).records[0]!.events;
  expect(events.find((e) => e.event === "RESERVED")?.stage).toEqual(audit);
  expect(events.find((e) => e.event === "CONSUMED")?.stage).toEqual(audit);
  const restartCtx = { ...s.ctx, store: new SessionStore(s.stateDir), sddRuntime: {} } as unknown as SddOpContext;
  expect(readLineageOwner(restartCtx, "repo", lineage)?.clone?.path).toBe(s.clonePath);
});

test("S0.4 an N.2 rebuild audits /stage/1.2 without adopting the N.1 reservation", async () => {
  const n1 = await startStaged({}, "review-n1");
  const n2 = await startStaged({ attempt: 2 }, "review-n2");
  expect(auditFor(n2.s, 2).ref).toContain("/stage/1.2");
  const reserved2 = consentFile(n2.s).records[0]!.events.find((e) => e.event === "RESERVED");
  expect(reserved2?.stage?.ref).toBe(auditFor(n2.s, 2).ref);
  const reserved1 = consentFile(n1.s).records[0]!.events.find((e) => e.event === "RESERVED");
  expect(reserved1?.stage?.ref).toBe(auditFor(n1.s, 1).ref);
  const consumed1 = consentFile(n1.s).records[0]!.events.find((e) => e.event === "CONSUMED");
  expect(consumed1?.stage?.ref).toBe(auditFor(n1.s, 1).ref);
});

test("S0.4b an off-baseline baseRef refuses before any reserve or provider call", async () => {
  const s = await staged();
  reviewConsentRecord(s.ctx, "repo", { labels: [treeLabel(s)], note: "q174" });
  const calls: StartCall[] = [];
  const sddCtx = {
    ...s.ctx,
    sddRuntime: {
      reviewStart: async (payload: Record<string, unknown>, opts?: unknown) => {
        calls.push({ op: "reviewStart", payload, options: opts });
        return { status: 0, json: { lineage_id: "review-x" } };
      },
    },
  } as unknown as SddOpContext;
  const req = request("reviewStart", { ...stagedPayload(s), baseRef: s.result });
  expect(await refusal(() => buildReviewStartOp(sddCtx)(req))).toBe(
    "CONSENT_START_REFUSED: the review base ref does not resolve to the staged baseline at the review clone",
  );
  expect(calls).toHaveLength(0);
  expect(consentFile(s).records[0]!.events.some((e) => e.event === "RESERVED")).toBe(false);
});

test("S0.4c bound STATUS and capture dispatch into the verified clone", async () => {
  const { s, sddCtx, calls, lineage } = await startStaged();
  await buildReviewStatusOp(sddCtx)(request("reviewStatus", { projectDir: s.clonePath, lineage }));
  await buildReviewCaptureResultOp(sddCtx)(request("reviewCaptureResult", {
    projectDir: s.clonePath, lineage, expectedRevision: "rev-1", input: "-",
  }));
  const status = calls.find((c) => c.op === "reviewStatus");
  expect(status?.payload.projectDir).toBe(s.clonePath);
  const capture = calls.find((c) => c.op === "reviewCaptureResult");
  expect(capture?.payload.projectDir).toBe(s.clonePath);
  expect((capture?.options as { verifiedReviewClone?: { projectRoot?: string } })?.verifiedReviewClone?.projectRoot).toBe(s.clonePath);
});

test("S0.7 an external-lens capture with a verified binding is refused by the guard", async () => {
  const { s, sddCtx, calls, lineage } = await startStaged();
  markExternalLensLineage(s.ctx, "repo", lineage);
  const req = request("reviewCaptureResult", { projectDir: s.clonePath, lineage, input: "free", expectedRevision: "rev-1" });
  let caught: unknown;
  try {
    await buildReviewCaptureResultOp(sddCtx)(req);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PolicyError);
  expect((caught as Error).message).toBe("an external-lens lineage accepts reviewer results only through inputFromAdvisorResponse (no free-form input, no agent)");
  expect(calls.filter((c) => c.op === "reviewCaptureResult")).toHaveLength(0);
});

test("a REJECTED event written after base negotiation refuses at the synchronous reserve", async () => {
  const s = await staged();
  reviewConsentRecord(s.ctx, "repo", { labels: [treeLabel(s)], note: "q174" });
  const decisionPath = join(s.stateDir, "chains", `${s.chainID}.decisions.json`);
  let wrote = false;
  const spawn: OpContext["git"]["spawn"] = async (argv, opts) => {
    if (!wrote && opts?.cwd === s.clonePath && argv.includes(`${s.baseline}^{commit}`)) {
      wrote = true;
      writeFileSync(decisionPath, JSON.stringify({
        events: [{ n: 1, event: "REJECTED", result: s.result, at: new Date().toISOString(), by: { sessionID: "orch", agent: "stage-review" } }],
      }));
    }
    return gitSpawn(argv, opts);
  };
  const calls: StartCall[] = [];
  const baseTree = gitIn(s.clonePath, ["rev-parse", "--verify", `${s.baseline}^{tree}`]).stdout.trim();
  const resultTree = gitIn(s.clonePath, ["rev-parse", "--verify", `${s.result}^{tree}`]).stdout.trim();
  const sddCtx = {
    ...s.ctx,
    git: { ...s.ctx.git, spawn },
    sddRuntime: {
      reviewStartCandidate: async () => candidateFor(baseTree, resultTree),
      reviewStart: async (payload: Record<string, unknown>, opts?: unknown) => {
        calls.push({ op: "reviewStart", payload, options: opts });
        return { status: 0, json: { lineage_id: "review-x" } };
      },
    },
  } as unknown as SddOpContext;
  expect(await refusal(() => buildReviewStartOp(sddCtx)(request("reviewStart", stagedPayload(s))))).toBe(
    "CONSENT_START_REFUSED: the review clone's stage is not review-eligible",
  );
  expect(wrote).toBe(true);
  expect(calls).toHaveLength(0);
  expect(consentFile(s).records[0]!.events.some((e) => e.event === "RESERVED")).toBe(false);
});

test("a staged start with no usable consent throws instead of returning an owner prompt", async () => {
  const s = await staged();
  const calls: StartCall[] = [];
  const baseTree = gitIn(s.clonePath, ["rev-parse", "--verify", `${s.baseline}^{tree}`]).stdout.trim();
  const resultTree = gitIn(s.clonePath, ["rev-parse", "--verify", `${s.result}^{tree}`]).stdout.trim();
  const sddCtx = {
    ...s.ctx,
    sddRuntime: {
      reviewStartCandidate: async () => candidateFor(baseTree, resultTree),
      reviewStart: async (payload: Record<string, unknown>, opts?: unknown) => {
        calls.push({ op: "reviewStart", payload, options: opts });
        return { status: 0, json: { lineage_id: "review-x" } };
      },
    },
  } as unknown as SddOpContext;
  let caught: unknown;
  try {
    await buildReviewStartOp(sddCtx)(request("reviewStart", stagedPayload(s)));
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ValidationError);
  expect((caught as Error).message).toBe("CONSENT_START_REFUSED: the staged review's chain consent cannot fund this start");
  expect((caught as { kind?: unknown }).kind).toBeUndefined();
  expect(calls).toHaveLength(0);
  expect(existsSync(join(s.stateDir, "advisor"))).toBe(false);
});

test("a staged START with externalLenses refuses before any resolution or reserve", async () => {
  const s = await staged();
  reviewConsentRecord(s.ctx, "repo", { labels: [treeLabel(s)], note: "q174 s0b" });
  const calls: StartCall[] = [];
  const sddCtx = {
    ...s.ctx,
    sddRuntime: {
      reviewStart: async (payload: Record<string, unknown>, opts?: unknown) => {
        calls.push({ op: "reviewStart", payload, options: opts });
        return { status: 0, json: { lineage_id: "review-ext" } };
      },
    },
  } as unknown as SddOpContext;
  // External-lens is agentless by definition; drop the staged helper's agent so
  // the staged external-lens refusal, not the global agent conflict, is tested.
  const req = request("reviewStart", { ...stagedPayload(s), agent: undefined, externalLenses: true });
  expect(await refusal(() => buildReviewStartOp(sddCtx)(req))).toBe(
    "CONSENT_START_REFUSED: a staged review start has no external-lens routing (the stored consent funds only the runtime review)",
  );
  expect(calls).toHaveLength(0);
  expect(consentFile(s).records[0]!.events.some((e) => e.event === "RESERVED")).toBe(false);
  expect(existsSync(join(s.stateDir, "advisor"))).toBe(false);
});

test("a bound lens-context read dispatches into the verified clone", async () => {
  const { s, sddCtx, calls, lineage } = await startStaged();
  await buildReviewLensContextOp(sddCtx)(request("reviewLensContext", {
    projectDir: s.clonePath, repositoryContext: "repositoryContext", lineage,
    target: "target", expectedRevision: "rev-1", lens: "review-risk",
  }));
  const call = calls.find((c) => c.op === "reviewLensContext");
  const options = call?.options as { verifiedReviewClone?: { projectRoot?: string } } | undefined;
  expect(options?.verifiedReviewClone?.projectRoot).toBe(s.clonePath);
});

test("control: an ordinary lens-context read still passes no dispatch options", async () => {
  const { s, sddCtx, calls } = await startStaged();
  // Q201 S19: a clone-bound lineage now routes, so "ordinary" needs a clone-less one.
  recordLineageOwner(s.ctx, "repo", "review-ordinary", "orch", "gentle-orchestrator");
  await buildReviewLensContextOp(sddCtx)(request("reviewLensContext", {
    projectDir: s.repo, repositoryContext: "repositoryContext", lineage: "review-ordinary",
    target: "target", expectedRevision: "rev-1", lens: "review-risk",
  }));
  const call = calls.find((c) => c.op === "reviewLensContext");
  expect(call?.options).toBeUndefined();
});

// ---------------------------------------------------------------------------
// Q174 S0-b fix 1 — one RED row per Codex blocker.
// ---------------------------------------------------------------------------

function treesAt(s: { clonePath: string; baseline: string; result: string }) {
  const baseTree = gitIn(s.clonePath, ["rev-parse", "--verify", `${s.baseline}^{tree}`]).stdout.trim();
  const resultTree = gitIn(s.clonePath, ["rev-parse", "--verify", `${s.result}^{tree}`]).stdout.trim();
  expect(baseTree).toMatch(/^[0-9a-f]{40}$/);
  expect(resultTree).toMatch(/^[0-9a-f]{40}$/);
  return { baseTree, resultTree };
}

function candidateFor(baseTree: string, candidateTree: string) {
  return {
    target: "target-fixed",
    targetEvidence: `v1:base-diff:staged:${baseTree}:${candidateTree}:sha256:${"a".repeat(64)}`,
    candidateTree,
    baseTree,
    // The provider-negotiated base-ref selector is a token, not the base tree.
    baseSelector: "main",
  };
}

const bindingError = async (fn: () => Promise<unknown>): Promise<string> => {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(CaptureBindingError);
    return (error as Error).message;
  }
  throw new Error("expected a CaptureBindingError");
};

test("B1a a staged START without caller evidence negotiates and dispatches the pinned candidate", async () => {
  const s = await staged();
  reviewConsentRecord(s.ctx, "repo", { labels: [treeLabel(s)], note: "q174 s0b" });
  const { baseTree, resultTree } = treesAt(s);
  const candidate = candidateFor(baseTree, resultTree);
  const candidateCalls: Array<{ payload: Record<string, unknown>; options?: unknown }> = [];
  const calls: StartCall[] = [];
  const sddCtx = {
    ...s.ctx,
    sddRuntime: {
      reviewStartCandidate: async (payload: Record<string, unknown>, options?: unknown) => {
        candidateCalls.push({ payload, options });
        return candidate;
      },
      reviewStart: async (payload: Record<string, unknown>, opts?: unknown) => {
        calls.push({ op: "reviewStart", payload, options: opts });
        return { status: 0, json: { lineage_id: "review-b1a" } };
      },
    },
  } as unknown as SddOpContext;
  const payload = stagedPayload(s);
  expect(payload.targetEvidence).toBeUndefined();
  await buildReviewStartOp(sddCtx)(request("reviewStart", payload));
  expect(candidateCalls).toHaveLength(1);
  expect(candidateCalls[0]!.payload.projectDir).toBe(s.clonePath);
  expect((candidateCalls[0]!.options as { reviewCloneRoot?: string } | undefined)?.reviewCloneRoot).toBe(reviewCloneRoot(s.stateDir));
  const start = calls.find((c) => c.op === "reviewStart")!;
  expect(start.payload.target).toBe(candidate.target);
  expect(start.payload.targetEvidence).toBe(candidate.targetEvidence);
  // The staged arm carries the verified pin under the broker-internal key so
  // the legacy binder is skipped; the pin value itself is unchanged.
  expect(start.payload.verifiedPinnedHead).toBe(s.result);
  expect(start.payload.pinnedHead).toBeUndefined();
  expect((start.options as { reviewCloneRoot?: string }).reviewCloneRoot).toBe(reviewCloneRoot(s.stateDir));
});

test("B1b reviewStartCandidate reaches the clone through per-call options on a production-shaped executor", async () => {
  const s = await staged();
  const sddCtx = { ...s.ctx, sddRuntime: {} } as unknown as SddOpContext;
  const binding = await resolveReviewStartBinding(sddCtx, s.clonePath, "orch", s.chainID);
  const options = verifiedReviewDispatch(sddCtx, binding);
  const { baseTree, resultTree } = treesAt(s);
  const evidence = candidateFor(baseTree, resultTree).targetEvidence;
  const calls: Array<{ argv: string[]; cwd?: string }> = [];
  // No reviewCloneRoot constructor option: the per-call options are the only route.
  const executor = new SddRuntimeExecutor({
    binary: "gentle-ai", projects: s.config.projects,
    spawn: async (argv, opts) => {
      calls.push({ argv, cwd: opts.cwd });
      return {
        status: 0,
        stderr: "",
        timedOut: false,
        stdout: JSON.stringify({
          projection: { current_candidate_tree: resultTree },
          target_identity: "target-fixed",
          next_transition: { kind: "execute", execute: { operation: "review.start", arguments: [
            { name: "target", value: "target-fixed" },
            { name: "target-evidence", value: evidence },
            { name: "base-ref", value: "main" },
          ] } },
        }),
      };
    },
  });
  const candidate = await executor.reviewStartCandidate({ projectDir: s.clonePath, projection: "staged" }, options);
  expect(candidate.candidateTree).toBe(resultTree);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.cwd).toBe(s.clonePath);
});

test("B1c a negotiated candidate tree different from the pinned result tree refuses with no provider START", async () => {
  const s = await staged();
  reviewConsentRecord(s.ctx, "repo", { labels: [treeLabel(s)], note: "q174 s0b" });
  const { baseTree } = treesAt(s);
  const wrongTree = "b".repeat(40);
  const calls: StartCall[] = [];
  const sddCtx = {
    ...s.ctx,
    sddRuntime: {
      reviewStartCandidate: async () => candidateFor(baseTree, wrongTree),
      reviewStart: async (payload: Record<string, unknown>, opts?: unknown) => {
        calls.push({ op: "reviewStart", payload, options: opts });
        return { status: 0, json: { lineage_id: "review-b1c" } };
      },
    },
  } as unknown as SddOpContext;
  expect(await refusal(() => buildReviewStartOp(sddCtx)(request("reviewStart", stagedPayload(s))))).toBe(
    "CONSENT_START_REFUSED: the pinned stage result tree does not match the negotiated candidate tree",
  );
  expect(calls).toHaveLength(0);
  expect(consentFile(s).records[0]!.events.some((e) => e.event === "RESERVED")).toBe(false);
});

test("B2 a bound STATUS authorizes the owner, passes dispatch, and refuses a stranger before any provider read", async () => {
  const { s, sddCtx, calls, lineage } = await startStaged();
  s.store.touch("stranger", { agent: "gentle-orchestrator" });
  await buildReviewStatusOp(sddCtx)(request("reviewStatus", { projectDir: s.clonePath, lineage }));
  const ok = calls.find((c) => c.op === "reviewStatus")!;
  expect((ok.options as { verifiedReviewClone?: { projectRoot?: string } } | undefined)?.verifiedReviewClone?.projectRoot).toBe(s.clonePath);
  expect((ok.options as { reviewCloneRoot?: string } | undefined)?.reviewCloneRoot).toBe(reviewCloneRoot(s.stateDir));
  const before = calls.filter((c) => c.op === "reviewStatus").length;
  const stranger = { ...request("reviewStatus", { projectDir: s.clonePath, lineage }), sessionID: "stranger" } as BrokerRequestEnvelope;
  expect(await bindingError(() => buildReviewStatusOp(sddCtx)(stranger))).toBe(
    `review reviewStatus refused for lineage ${lineage}: the requesting session is not the lineage owner`,
  );
  expect(calls.filter((c) => c.op === "reviewStatus")).toHaveLength(before);
  // Q201 S19: the owner session on the backing plain root reaches the clone.
  await buildReviewStatusOp(sddCtx)(request("reviewStatus", { projectDir: s.repo, lineage }));
  const routed = calls.filter((c) => c.op === "reviewStatus").at(-1)!;
  expect(routed.payload.projectDir).toBe(s.clonePath);
  expect((routed.options as { verifiedReviewClone?: { projectRoot?: string } }).verifiedReviewClone?.projectRoot).toBe(s.clonePath);
  // Any other session on the plain root keeps the old refusal.
  const plainBefore = calls.filter((c) => c.op === "reviewStatus").length;
  const plainStranger = { ...request("reviewStatus", { projectDir: s.repo, lineage }), sessionID: "stranger" } as BrokerRequestEnvelope;
  expect(await bindingError(() => buildReviewStatusOp(sddCtx)(plainStranger))).toBe(
    `review reviewStatus refused for lineage ${lineage}: the lineage is bound to a review clone, not to this project root`,
  );
  expect(calls.filter((c) => c.op === "reviewStatus")).toHaveLength(plainBefore);
});

test("B3a a capture naming a different clone than the owner record refuses before any provider read", async () => {
  const { s, sddCtx, calls, lineage } = await startStaged();
  const otherPath = reviewClonePathFor(s.stateDir, "repo", s.chainID, 2, 1);
  makeFakeGitDir(otherPath);
  const before = calls.filter((c) => c.op === "reviewStatus").length;
  expect(await bindingError(() => buildReviewCaptureResultOp(sddCtx)(request("reviewCaptureResult", {
    projectDir: otherPath, lineage, expectedRevision: "rev-1", input: "-",
  })))).toBe(`review reviewCaptureResult refused for lineage ${lineage}: the lineage is not bound to this review clone`);
  expect(calls.filter((c) => c.op === "reviewStatus")).toHaveLength(before);
  expect(calls.filter((c) => c.op === "reviewCaptureResult")).toHaveLength(0);
});

test("B3b an ordinary-root capture for a clone-bound lineage refuses a non-owner before any provider read", async () => {
  const { s, sddCtx, calls, lineage } = await startStaged();
  s.store.touch("stranger", { agent: "gentle-orchestrator" });
  const payload = { projectDir: s.repo, lineage, expectedRevision: "rev-1", inputJson: "{}" };
  const before = calls.filter((c) => c.op === "reviewStatus").length;
  const stranger = { ...request("reviewCaptureResult", payload), sessionID: "stranger" } as BrokerRequestEnvelope;
  expect(await bindingError(() => buildReviewCaptureResultOp(sddCtx)(stranger))).toBe(`review reviewCaptureResult refused for lineage ${lineage}: the lineage is bound to a review clone, not to this project root`);
  expect(calls.filter((c) => c.op === "reviewStatus")).toHaveLength(before);
  expect(calls.filter((c) => c.op === "reviewCaptureResult")).toHaveLength(0);
  // Control (Q201 S19): the owner session reaches the clone from the same root.
  await buildReviewCaptureResultOp(sddCtx)(request("reviewCaptureResult", payload));
  expect(calls.find((c) => c.op === "reviewCaptureResult")?.payload.projectDir).toBe(s.clonePath);
});

test("B3c a clone materialize records ownership by base project id with the clone attached", async () => {
  const { s, sddCtx, calls, lineage } = await startStaged();
  const materialized = { ...sddCtx, sddRuntime: {
    ...sddCtx.sddRuntime,
    reviewCaptureResult: async (payload: Record<string, unknown>, opts?: unknown) => {
      calls.push({ op: "reviewCaptureResult", payload, options: opts });
      return { status: 0, json: { lineage_id: "review-b3c" } };
    },
  } } as unknown as SddOpContext;
  let failure: unknown;
  try {
    await buildReviewCaptureResultOp(materialized)(request("reviewCaptureResult", {
      projectDir: s.clonePath, lineage, expectedRevision: "rev-1", materialize: true, input: "-",
    }));
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeUndefined();
  expect(readLineageOwner(s.ctx, "repo", "review-b3c")?.clone).toEqual({
    root: reviewCloneRoot(s.stateDir), path: s.clonePath, projectID: "repo", chainID: s.chainID,
    n: 1, attempt: 1, ref: stageRef(s.chainID, 1, 1), result: s.result,
  });
  expect((calls.find((c) => c.op === "reviewCaptureResult")?.options as { verifiedReviewClone?: { projectRoot?: string } } | undefined)?.verifiedReviewClone?.projectRoot).toBe(s.clonePath);
});

test("B3d a same-session record with a different clone refuses and never rewrites the record", () => {
  const f = fixture();
  const clone: LineageCloneRecord = {
    root: reviewCloneRoot(f.stateDir), path: reviewClonePathFor(f.stateDir, "repo", CHAIN, 1, 1),
    projectID: "repo", chainID: CHAIN, n: 1, attempt: 1, ref: stageRef(CHAIN, 1, 1), result: "a".repeat(40),
  };
  recordLineageOwner(f.ctx, "repo", "review-b3d", "orch", "gentle-orchestrator", clone);
  const path = join(f.stateDir, "advisor", "repo", "external-lineages", "review-b3d.owner");
  const before = readFileSync(path, "utf8");
  expect(() => recordLineageOwner(f.ctx, "repo", "review-b3d", "orch", "gentle-orchestrator", { ...clone, n: 2 })).toThrow(
    new PolicyError("review lineage review-b3d is already bound to a different review binding"),
  );
  expect(readFileSync(path, "utf8")).toBe(before);
  expect(readLineageOwner(f.ctx, "repo", "review-b3d")?.clone).toEqual(clone);
});

test("B4 a raw namespace claim that escapes to an approved root refuses, and a symlink alias refuses too", async () => {
  const s = await staged();
  reviewConsentRecord(s.ctx, "repo", { labels: [treeLabel(s)], note: "q174 s0b" });
  const calls: StartCall[] = [];
  const sddCtx = {
    ...s.ctx,
    sddRuntime: {
      reviewStart: async (payload: Record<string, unknown>, opts?: unknown) => {
        calls.push({ op: "reviewStart", payload, options: opts });
        return { status: 0, json: { lineage_id: "review-b4" } };
      },
    },
  } as unknown as SddOpContext;
  const traversal = `${reviewCloneRoot(s.stateDir)}/repo/${s.chainID}/stage-1.1/../../../../../repo`;
  expect(resolve(traversal)).toBe(s.repo);
  expect(await refusal(() => buildReviewStartOp(sddCtx)(request("reviewStart", { ...stagedPayload(s), projectDir: traversal })))).toBe(
    "CONSENT_START_REFUSED: the review start path is not a derived review clone identity",
  );
  const alias = join(s.base, "clone-alias");
  symlinkSync(s.clonePath, alias);
  expect(await refusal(() => buildReviewStartOp(sddCtx)(request("reviewStart", { ...stagedPayload(s), projectDir: alias })))).toBe(
    "CONSENT_START_REFUSED: the review start path is not a derived review clone identity",
  );
  expect(calls).toHaveLength(0);
  expect(consentFile(s).records[0]!.events.some((e) => e.event === "RESERVED")).toBe(false);
});

test("B5 an agentless staged START refuses before any reserve or provider call", async () => {
  const s = await staged();
  reviewConsentRecord(s.ctx, "repo", { labels: [treeLabel(s)], note: "q174 s0b" });
  const calls: StartCall[] = [];
  const sddCtx = {
    ...s.ctx,
    sddRuntime: {
      reviewStart: async (payload: Record<string, unknown>, opts?: unknown) => {
        calls.push({ op: "reviewStart", payload, options: opts });
        return { status: 0, json: { lineage_id: "review-b5" } };
      },
    },
  } as unknown as SddOpContext;
  const payload = stagedPayload(s);
  delete payload.agent;
  expect(await refusal(() => buildReviewStartOp(sddCtx)(request("reviewStart", payload)))).toBe(
    "CONSENT_START_REFUSED: an agentless staged review start has no internal capture path in this unit",
  );
  expect(calls).toHaveLength(0);
  expect(consentFile(s).records[0]!.events.some((e) => e.event === "RESERVED")).toBe(false);
});

test("NON-BLOCKING bound STATUS, capture-result and acknowledge still reach the clone after a restart", async () => {
  const { s, sddCtx, calls, lineage } = await startStaged();
  const restart = { ...s.ctx, store: new SessionStore(s.stateDir), sddRuntime: { ...sddCtx.sddRuntime } } as unknown as SddOpContext;
  await buildReviewStatusOp(restart)(request("reviewStatus", { projectDir: s.clonePath, lineage }));
  await buildReviewCaptureResultOp(restart)(request("reviewCaptureResult", {
    projectDir: s.clonePath, lineage, expectedRevision: "rev-1", input: "-",
  }));
  await buildReviewAcknowledgeApprovedOp(restart)(request("reviewAcknowledgeApproved", {
    projectDir: s.clonePath, lineage, expectedRevision: "rev-1", target: "target", token: "token",
  }));
  for (const op of ["reviewStatus", "reviewCaptureResult", "reviewAcknowledgeApproved"]) {
    const call = calls.find((c) => c.op === op);
    expect((call?.options as { verifiedReviewClone?: { projectRoot?: string } } | undefined)?.verifiedReviewClone?.projectRoot).toBe(s.clonePath);
  }
});

test("a staged START without committedOnly refuses before the reserve", async () => {
  const s = await staged();
  reviewConsentRecord(s.ctx, "repo", { labels: [treeLabel(s)], note: "q174 s0b" });
  const baseTree = gitIn(s.clonePath, ["rev-parse", "--verify", `${s.baseline}^{tree}`]).stdout.trim();
  const resultTree = gitIn(s.clonePath, ["rev-parse", "--verify", `${s.result}^{tree}`]).stdout.trim();
  const calls: StartCall[] = [];
  const sddCtx = {
    ...s.ctx,
    sddRuntime: {
      reviewStartCandidate: async () => candidateFor(baseTree, resultTree),
      reviewStart: async (payload: Record<string, unknown>, opts?: unknown) => {
        calls.push({ op: "reviewStart", payload, options: opts });
        return { status: 0, json: { lineage_id: "review-x" } };
      },
    },
  } as unknown as SddOpContext;
  const payload = stagedPayload(s);
  delete payload.committedOnly;
  expect(await refusal(() => buildReviewStartOp(sddCtx)(request("reviewStart", payload)))).toBe(
    "CONSENT_START_REFUSED: a staged review start requires committedOnly without a workspace overlay",
  );
  expect(calls).toHaveLength(0);
  // The decisive assertion: consent was NOT burned.
  expect(consentFile(s).records[0]!.events.some((e) => e.event === "RESERVED")).toBe(false);
});

// ---------------------------------------------------------------------------
// Q174 S0-b fix 2 — the four remaining blockers.
// ---------------------------------------------------------------------------

test("B1 a valid Q177 staged envelope runs START through the real runtime once and consumes consent once", async () => {
  const s = await staged();
  reviewConsentRecord(s.ctx, "repo", { labels: [treeLabel(s)], note: "q174 s0b" });
  const { baseTree, resultTree } = treesAt(s);
  const spawns: Array<{ argv: string[]; cwd?: string }> = [];
  const envelope = {
    target_identity: "target-q177",
    projection: { current_candidate_tree: resultTree },
    next_transition: { kind: "execute", execute: { operation: "review.start", arguments: [
      { name: "target", value: "target-q177" },
      { name: "target-evidence", value: `v1:base-diff:workspace:${baseTree}:${resultTree}:sha256:${"a".repeat(64)}` },
      // The selector is "main", deliberately NOT the base tree in field 3.
      { name: "base-ref", value: "main" },
      // gentle-ai 5.3.0 answers `workspace` for committed content and needs all three on START.
      { name: "contract", value: "gentle-ai.review-integration/v2" },
      { name: "projection", value: "workspace" },
      { name: "lineage", value: "review-0123456789abcdef" },
      { name: "committed-only", value: "true" },
    ] } },
  };
  const executor = new SddRuntimeExecutor({
    binary: "gentle-ai",
    projects: s.config.projects,
    spawn: async (argv, opts) => {
      spawns.push({ argv, cwd: opts?.cwd });
      if (argv[1] === "rev-parse") {
        const rev = argv[argv.length - 1]!;
        if (rev === "HEAD^{commit}") return { status: 0, stdout: `${s.result}\n`, stderr: "", timedOut: false };
        if (rev.endsWith("^{tree}")) return { status: 0, stdout: `${resultTree}\n`, stderr: "", timedOut: false };
        return { status: 0, stdout: `${s.baseline}\n`, stderr: "", timedOut: false };
      }
      if (argv[1] === "review" && argv[2] === "status") {
        return { status: 0, stdout: JSON.stringify(envelope), stderr: "", timedOut: false };
      }
      if (argv[1] === "review" && argv[2] === "start") {
        return { status: 0, stdout: JSON.stringify({ lineage_id: "review-q177" }), stderr: "", timedOut: false };
      }
      return { status: 0, stdout: "{}", stderr: "", timedOut: false };
    },
  });
  type RunOptions = { pinnedHead?: string; verifiedPinnedHead?: string };
  const observed: RunOptions[] = [];
  const runtime = executor as unknown as {
    runReview: (op: string, payload: Record<string, unknown>, startOptions: RunOptions, options: unknown) => Promise<unknown>;
  };
  const originalRunReview = runtime.runReview.bind(executor);
  runtime.runReview = async (op, payload, startOptions, options) => {
    observed.push({ ...startOptions });
    return originalRunReview(op, payload, startOptions, options);
  };
  const sddCtx = { ...s.ctx, sddRuntime: executor } as unknown as SddOpContext;
  const started = await buildReviewStartOp(sddCtx)(request("reviewStart", { ...stagedPayload(s), projection: undefined }));
  expect((started as { status: number }).status).toBe(0);
  expect(observed).toHaveLength(1);
  expect(observed[0]!.verifiedPinnedHead).toBe(s.result);
  expect(observed[0]!.pinnedHead).toBeUndefined();
  expect(spawns.filter((c) => c.argv[1] === "review" && c.argv[2] === "start")).toHaveLength(1);
  // The legacy binder's pinned-tree preflight never runs on the verified path.
  expect(spawns.filter((c) => c.argv[1] === "rev-parse" && (c.argv[c.argv.length - 1] ?? "").endsWith("^{tree}"))).toHaveLength(0);
  const events = consentFile(s).records[0]!.events.map((e) => e.event);
  expect(events.filter((e) => e === "RESERVED")).toHaveLength(1);
  expect(events.filter((e) => e === "CONSUMED")).toHaveLength(1);
  expect(events.some((e) => e === "CONSUME_FAILED")).toBe(false);
});

test("B2 control a clone-LESS lineage still dispatches from the plain root with no options", async () => {
  const { s, sddCtx, calls } = await startStaged();
  recordLineageOwner(s.ctx, "repo", "review-plain", "orch", "gentle-orchestrator");
  const before = calls.filter((c) => c.op === "reviewStatus").length;
  await buildReviewStatusOp(sddCtx)(request("reviewStatus", { projectDir: s.repo, lineage: "review-plain" }));
  const plain = calls.filter((c) => c.op === "reviewStatus");
  expect(plain).toHaveLength(before + 1);
  expect(plain[plain.length - 1]!.options).toBeUndefined();
});

test("B3 materialize adds no HEAD read after the provider call and keeps the verified clone", async () => {
  const { s, sddCtx, calls, lineage } = await startStaged();
  let providerCalled = false;
  const headReads: Array<{ afterProvider: boolean }> = [];
  const git = {
    ...s.ctx.git,
    spawn: async (argv: string[], opts: { cwd?: string }) => {
      if (argv.some((arg) => arg === "HEAD^{commit}")) headReads.push({ afterProvider: providerCalled });
      return gitSpawn(argv, opts as never);
    },
  };
  const materialized = {
    ...sddCtx,
    git,
    sddRuntime: {
      ...sddCtx.sddRuntime,
      reviewCaptureResult: async (payload: Record<string, unknown>, opts?: unknown) => {
        calls.push({ op: "reviewCaptureResult", payload, options: opts });
        providerCalled = true;
        return { status: 0, json: { lineage_id: "review-b3e" } };
      },
    },
  } as unknown as SddOpContext;
  await buildReviewCaptureResultOp(materialized)(request("reviewCaptureResult", {
    projectDir: s.clonePath, lineage, expectedRevision: "rev-1", materialize: true, input: "-",
  }));
  expect(headReads.filter((read) => read.afterProvider)).toHaveLength(0);
  // The gate's own HEAD read is allowed; materialize adds none.
  expect(headReads.length).toBeLessThanOrEqual(1);
  expect(readLineageOwner(s.ctx, "repo", "review-b3e")?.clone).toEqual({
    root: reviewCloneRoot(s.stateDir), path: s.clonePath, projectID: "repo", chainID: s.chainID,
    n: 1, attempt: 1, ref: stageRef(s.chainID, 1, 1), result: s.result,
  });
});

async function namespaceBypassRow(spellingOf: (s: Awaited<ReturnType<typeof staged>>) => string) {
  const s = await staged();
  reviewConsentRecord(s.ctx, "repo", { labels: [treeLabel(s)], note: "q174 s0b" });
  const spelling = spellingOf(s);
  const calls: StartCall[] = [];
  const sddCtx = {
    ...s.ctx,
    sddRuntime: {
      reviewStart: async (payload: Record<string, unknown>, opts?: unknown) => {
        calls.push({ op: "reviewStart", payload, options: opts });
        return { status: 0, json: { lineage_id: "review-b4-fix2" } };
      },
    },
  } as unknown as SddOpContext;
  // The bypass is real: the non-canonical spelling resolves onto the broker
  // state root that backs the namespace, outside the derived clone identity.
  expect(resolve(spelling)).toBe(s.stateDir);
  expect(await refusal(() => buildReviewStartOp(sddCtx)(request("reviewStart", { ...stagedPayload(s), projectDir: spelling })))).toBe(
    "CONSENT_START_REFUSED: the review start path is not a derived review clone identity",
  );
  expect(calls).toHaveLength(0);
  expect(consentFile(s).records[0]!.events.some((e) => e.event === "RESERVED")).toBe(false);
}

test("B4 fix2 an empty segment inside the namespace refuses", async () => {
  await namespaceBypassRow((s) => `${reviewCloneRoot(s.stateDir)}//x/../..`);
});

test("B4 fix2 a dot segment inside the namespace refuses", async () => {
  await namespaceBypassRow((s) => `${reviewCloneRoot(s.stateDir)}/./x/../..`);
});

test("B4 fix2 a dot segment before the namespace root refuses", async () => {
  await namespaceBypassRow((s) => `${s.stateDir}/./review-clones/repo/${s.chainID}/stage-1.1/../../../..`);
});

// ---------------------------------------------------------------------------
// Q175 U1 / S1: S0.4 repeat with N=2 budget on one arm.
// ---------------------------------------------------------------------------

test("S1 S0.4 repeat: a rebuilt N.2 needs its own tree-bound record; N.1 consent never funds it", async () => {
  const s = await staged();
  const input = { note: "q174 S1 budget", maxReviews: 2 };
  reviewConsentRecord(s.ctx, "repo", { ...input, labels: [treeLabel(s)] });
  const audit1 = auditFor(s, 1);

  let release1: () => void = () => {};
  const gate1 = new Promise<void>((resolve) => {
    release1 = resolve;
  });
  let entered1: () => void = () => {};
  const entered = new Promise<void>((resolve) => {
    entered1 = resolve;
  });

  let providerStarts = 0;
  async function runStage(
    stage: { clonePath: string; chainID: string; baseline: string; result: string },
    lineage: string,
    hold?: Promise<void>,
    signal?: () => void,
  ) {
    const { baseTree, resultTree } = treesAt(stage as Awaited<ReturnType<typeof staged>>);
    const calls: StartCall[] = [];
    const sddCtx = {
      ...s.ctx,
      sddRuntime: {
        reviewStartCandidate: async () => candidateFor(baseTree, resultTree),
        reviewStart: async (payload: Record<string, unknown>, opts?: unknown) => {
          providerStarts += 1;
          signal?.();
          if (hold !== undefined) await hold;
          calls.push({ op: "reviewStart", payload, options: opts });
          return { status: 0, json: { lineage_id: lineage } };
        },
        reviewStatus: async () => ({ status: 0, json: { name: "expected-revision", value: "rev-1" } }),
        reviewCaptureResult: async () => ({ status: 0, json: {} }),
        reviewLensContext: async () => ({ stdout: "GENTLE_AI_REVIEW_CONTEXT\nreview-risk\nEND" }),
        reviewAcknowledgeApproved: async () => ({ status: 0, json: {} }),
      },
    } as unknown as SddOpContext;
    const started = await buildReviewStartOp(sddCtx)(request("reviewStart", stagedPayload(stage)));
    return { calls, started };
  }

  const pending1 = runStage(s, "review-s1n1", gate1, entered1);
  await entered;
  expect(consentFile(s).records[0]!.events.filter((event) => event.event === "RESERVED")).toHaveLength(1);

  // Rebuild attempt 2 on the SAME chain; its tree differs from the approved one.
  writeFileSync(join(s.repo, "feature2.txt"), "feature 2\n");
  const result2 = commitAll(s.repo, "result 2");
  expect(gitIn(s.repo, ["update-ref", "refs/heads/main", s.baseline]).status).toBe(0);
  expect(gitIn(s.repo, ["update-ref", stageRef(s.chainID, 1, 2), result2]).status).toBe(0);
  s.store.touch("worker2", { agent: "worker", chain: { id: s.chainID, n: 1, attempt: 2, baseline: s.baseline } });
  const clone2 = await materializeReviewClone(
    { stateDir: s.stateDir, projectID: "repo", chainID: s.chainID, stage: 1, attempt: 2, baseline: s.baseline, result: result2 },
    { projects: s.config.projects, spawn: cloneSpawn },
  );
  const s2 = { clonePath: clone2.path, chainID: s.chainID, baseline: s.baseline, result: result2 };

  try {
    // One N.1 slot is still free, but the owner did not approve this tree.
    const before = JSON.stringify(consentFile(s));
    expect(await refusal(() => runStage(s2, "review-s1n2"))).toContain("CONSENT_CANDIDATE_TREE_MISMATCH");
    expect(JSON.stringify(consentFile(s))).toBe(before);
    expect(providerStarts).toBe(1); // N.1 only
    reviewConsentRecord(s.ctx, "repo", { ...input, labels: [treeLabel({ repo: s.repo, result: result2 })] });
    const second = await runStage(s2, "review-s1n2");
    expect(second.calls).toHaveLength(1);
    expect(second.calls[0]!.payload).toMatchObject({ consent: "granted", projectDir: clone2.path });
    expect(providerStarts).toBe(2);
  } finally {
    release1();
  }
  const first = await pending1;
  expect((first.started as { status: number }).status).toBe(0);

  // The late finalize for N.1 keeps its own record, slot and stage.
  const spent = (consentFile(s).records as Array<{ events: Array<AuditEvent & { slot?: number }> }>).map((record) =>
    record.events
      .filter((event) => event.event !== "RECORDED")
      .map((event) => [event.event, event.slot, event.stage?.ref, event.stage?.commit]),
  );
  const ref2 = stageRef(s.chainID, 1, 2);
  expect(spent).toEqual([
    [["RESERVED", 1, audit1.ref, s.result], ["CONSUMED", 1, audit1.ref, s.result]],
    [["RESERVED", 1, ref2, result2], ["CONSUMED", 1, ref2, result2]],
  ]);
});

// Q201 S11: a D36 worktree chain (virtual id) can start a staged review.
async function stagedWorktree(chainProjectID = "wt~proj~feat") {
  const f = fixture();
  const root = join(f.base, "wtroot");
  const tree = join(root, "proj", "feat");
  mkdirSync(dirname(tree), { recursive: true });
  expect(gitIn(f.repo, ["worktree", "add", "--quiet", "-b", "feat", tree]).status).toBe(0);
  expect(gitIn(f.repo, ["worktree", "add", "--quiet", "-b", "other", join(root, "proj", "other")]).status).toBe(0);
  f.config.projects.push({ id: "wt", path: root });
  const baseline = f.tip;
  writeFileSync(join(tree, "feature.txt"), "feature\n");
  const result = commitAll(tree, "result");
  const chain = chainCreate(f.ctx, { projectID: chainProjectID, lane: "feature", label: "q174" });
  expect(gitIn(f.repo, ["update-ref", stageRef(chain.id, 1, 1), result]).status).toBe(0);
  f.store.touch("worker1", { agent: "worker", chain: { id: chain.id, n: 1, attempt: 1, baseline } });
  const clone = await materializeReviewClone(
    { stateDir: f.stateDir, projectID: "wt~proj~feat", chainID: chain.id, stage: 1, attempt: 1, baseline, result },
    { projects: f.config.projects, spawn: cloneSpawn },
  );
  return { ...f, chain, chainID: chain.id, baseline, result, clonePath: clone.path };
}

test("Q201 S11: a worktree chain starts a staged review under its virtual id", async () => {
  const s = await stagedWorktree();
  reviewConsentRecord(s.ctx, "wt~proj~feat", { labels: [treeLabel(s)], note: "q201 u2" });
  const baseTree = gitIn(s.clonePath, ["rev-parse", "--verify", `${s.baseline}^{tree}`]).stdout.trim();
  const resultTree = gitIn(s.clonePath, ["rev-parse", "--verify", `${s.result}^{tree}`]).stdout.trim();
  const sddCtx = {
    ...s.ctx,
    sddRuntime: {
      reviewStartCandidate: async () => ({
        target: "target-staged",
        targetEvidence: `v1:base-diff:staged:${baseTree}:${resultTree}:sha256:${"a".repeat(64)}`,
        candidateTree: resultTree,
        baseTree,
        baseSelector: s.baseline,
      }),
      reviewStart: async () => ({ status: 0, json: { lineage_id: "review-u2" } }),
    },
  } as unknown as SddOpContext;
  await buildReviewStartOp(sddCtx)(request("reviewStart", stagedPayload(s)));
  expect(readLineageOwner(s.ctx, "wt", "review-u2")?.clone).toMatchObject({ projectID: "wt~proj~feat", path: s.clonePath });
});

test("Q201 S11: the real runtime accepts a virtual-id clone binding", async () => {
  const s = await stagedWorktree();
  const sddCtx = { ...s.ctx, sddRuntime: {} } as unknown as SddOpContext;
  const binding = (await resolveReviewStartBinding(sddCtx, s.clonePath, "orch", s.chainID)).binding as CheckedBinding;
  const cwds: Array<string | undefined> = [];
  const executor = new SddRuntimeExecutor({
    binary: "gentle-ai", projects: s.config.projects, reviewCloneRoot: reviewCloneRoot(s.stateDir),
    spawn: async (_argv, opts) => {
      cwds.push(opts.cwd);
      return { status: 0, stdout: "{}", stderr: "", timedOut: false };
    },
  });
  await executor.reviewStatus(
    { projectDir: s.clonePath, lineage: "review-x" },
    { verifiedReviewClone: binding, reviewCloneRoot: reviewCloneRoot(s.stateDir) },
  );
  expect(cwds).toEqual([s.clonePath]);
});

test.each(["repo", "wt~proj~other"])("Q201 S11: a chain of %s cannot start from another worktree's clone", async (chainProjectID) => {
  const s = await stagedWorktree(chainProjectID);
  const sddCtx = { ...s.ctx, sddRuntime: {} } as unknown as SddOpContext;
  expect(await refusal(() => resolveReviewStartBinding(sddCtx, s.clonePath, "orch", s.chainID))).toBe(
    "CONSENT_START_REFUSED: the review clone does not name one trusted project and chain",
  );
});

// ---------------------------------------------------------------------------
// Q201 U3 (S19, S20, T8): the plain project directory routes to the clone.
// ---------------------------------------------------------------------------

type Builder = (ctx: SddOpContext) => (req: BrokerRequestEnvelope) => Promise<unknown>;
const pinned = { expectedRevision: "rev-1" };
const ROUTED: Array<[string, Builder, Record<string, unknown>]> = [
  ["reviewStatus", buildReviewStatusOp, {}],
  ["reviewLensContext", buildReviewLensContextOp, { ...pinned, repositoryContext: "rctx", target: "t", lens: "review-risk" }],
  ["reviewCaptureResult", buildReviewCaptureResultOp, { ...pinned, inputJson: "{}" }],
  ["reviewCaptureUnachievable", buildReviewCaptureUnachievableOp, pinned],
  ["reviewAcknowledgeApproved", buildReviewAcknowledgeApprovedOp, { ...pinned, target: "t", token: "k" }],
  ["reviewCaptureCorrectionPlan", buildReviewCaptureCorrectionPlanOp, pinned],
  ["reviewCaptureRefuter", buildReviewCaptureRefuterOp, pinned],
  ["reviewCaptureValidation", buildReviewCaptureValidationOp, pinned],
];

/** A provider stand-in that records every call of every review operation. */
function recording(ctx: OpContext) {
  const calls: StartCall[] = [];
  const sddRuntime = Object.fromEntries(ROUTED.map(([op]) => [op, async (payload: Record<string, unknown>, options?: unknown) => {
    calls.push({ op, payload, options });
    return { status: 0, json: op === "reviewStatus" ? { name: "expected-revision", value: "rev-1" } : {} };
  }]));
  return { calls, sddCtx: { ...ctx, sddRuntime } as unknown as SddOpContext };
}
const as = (operation: string, sessionID: string, payload: Record<string, unknown>) =>
  ({ ...request(operation, payload), sessionID }) as BrokerRequestEnvelope;
const rootOf = (call: StartCall) =>
  (call.options as { verifiedReviewClone?: { projectRoot?: string } } | undefined)?.verifiedReviewClone?.projectRoot;
const PLAIN_REFUSAL = "the lineage is bound to a review clone, not to this project root";

test.each(ROUTED)("T8 %s reaches the clone from the plain root for the owner session only", async (op, build, extra) => {
  const { s, lineage } = await startStaged();
  const { calls, sddCtx } = recording(s.ctx);
  s.store.touch("stranger", { agent: "gentle-orchestrator" });
  const payload = { projectDir: s.repo, lineage, ...extra };
  expect(await bindingError(() => build(sddCtx)(as(op, "stranger", payload)))).toBe(
    `review ${op} refused for lineage ${lineage}: ${PLAIN_REFUSAL}`,
  );
  expect(calls).toHaveLength(0);
  await build(sddCtx)(as(op, "orch", payload));
  const call = calls.filter((c) => c.op === op).at(-1)!;
  expect(call.payload.projectDir).toBe(s.clonePath);
  expect(rootOf(call)).toBe(s.clonePath);
  expect(calls.every((c) => c.payload.projectDir === s.clonePath)).toBe(true);
});

/** A registered non-checkout root with two linked worktrees of the repo. */
function worktrees(s: Awaited<ReturnType<typeof staged>>) {
  const ws = join(s.base, "ws");
  mkdirSync(join(ws, "p"), { recursive: true });
  for (const name of ["one", "two"]) {
    expect(gitIn(s.repo, ["worktree", "add", "--quiet", "--detach", join(ws, "p", name)]).status).toBe(0);
  }
  s.config.projects.push({ id: "ws", path: ws });
  return { one: join(ws, "p", "one"), two: join(ws, "p", "two"), id: "ws~p~one" };
}

function cloneRecordFor(s: Awaited<ReturnType<typeof staged>>, projectID: string, n = 1): LineageCloneRecord {
  const path = reviewClonePathFor(s.stateDir, projectID, s.chainID, n, 1);
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    expect(gitIn(s.base, ["clone", "--quiet", "--shared", "--no-checkout", s.repo, path]).status).toBe(0);
    expect(gitIn(path, ["checkout", "--quiet", "--detach", s.result]).status).toBe(0);
  }
  return {
    root: reviewCloneRoot(s.stateDir), path, projectID, chainID: s.chainID, n, attempt: 1,
    ref: stageRef(s.chainID, n, 1), result: s.result,
  };
}

test("T8 a worktree lineage routes only from its own worktree directory", async () => {
  const s = await staged();
  const w = worktrees(s);
  const clone = cloneRecordFor(s, w.id);
  recordLineageOwner(s.ctx, "ws", "review-wt", "orch", "gentle-orchestrator", clone);
  const { calls, sddCtx } = recording(s.ctx);
  for (const [op, build, extra] of ROUTED) {
    for (const projectDir of [w.two, join(s.base, "ws")]) {
      expect(await bindingError(() => build(sddCtx)(as(op, "orch", { projectDir, lineage: "review-wt", ...extra })))).toContain(PLAIN_REFUSAL);
    }
  }
  expect(calls).toHaveLength(0);
  for (const [op, build, extra] of ROUTED) {
    await build(sddCtx)(as(op, "orch", { projectDir: w.one, lineage: "review-wt", ...extra }));
    expect(rootOf(calls.filter((c) => c.op === op).at(-1)!)).toBe(clone.path);
  }
});

test("T8 a changed clone record refuses before any provider call", async () => {
  const s = await staged();
  const good = cloneRecordFor(s, "repo");
  const elsewhere = cloneRecordFor(s, "repo", 2);
  const cases: Array<[string, Partial<LineageCloneRecord>, string]> = [
    ["project", { projectID: "other" }, PLAIN_REFUSAL],
    ["chain", { chainID: CHAIN }, PLAIN_REFUSAL],
    ["stage", { n: 2 }, PLAIN_REFUSAL],
    ["attempt", { attempt: 2 }, PLAIN_REFUSAL],
    ["path of another stage", { path: elsewhere.path }, PLAIN_REFUSAL],
    ["path outside the clone root", { path: s.repo }, PLAIN_REFUSAL],
    ["missing clone", { path: reviewClonePathFor(s.stateDir, "repo", s.chainID, 3, 1), n: 3 }, PLAIN_REFUSAL],
  ];
  const { calls, sddCtx } = recording(s.ctx);
  for (const [index, [name, change, reason]] of cases.entries()) {
    const lineage = `review-bad${index}`;
    recordLineageOwner(s.ctx, "repo", lineage, "orch", "gentle-orchestrator", { ...good, ...change });
    for (const [op, build, extra] of ROUTED) {
      expect(await bindingError(() => build(sddCtx)(as(op, "orch", { projectDir: s.repo, lineage, ...extra }))), `${name} ${op}`).toContain(reason);
    }
  }
  // The pinned result is checked by the clone gate. STATUS has no HEAD check, at
  // the clone path or on this route, so it is not in this row.
  recordLineageOwner(s.ctx, "repo", "review-result", "orch", "gentle-orchestrator", { ...good, result: s.baseline });
  for (const [op, build, extra] of ROUTED.filter(([name]) => name !== "reviewStatus")) {
    expect(await bindingError(() => build(sddCtx)(as(op, "orch", { projectDir: s.repo, lineage: "review-result", ...extra }))), op)
      .toContain("the lineage is not bound to this review clone");
  }
  expect(calls).toHaveLength(0);
  // Control: the unchanged record routes.
  recordLineageOwner(s.ctx, "repo", "review-good", "orch", "gentle-orchestrator", good);
  await buildReviewStatusOp(sddCtx)(as("reviewStatus", "orch", { projectDir: s.repo, lineage: "review-good" }));
  expect(rootOf(calls[0]!)).toBe(good.path);
});

test("S20 a routed capture-result refuses an input file path before any provider call", async () => {
  const { s, lineage } = await startStaged();
  const { calls, sddCtx } = recording(s.ctx);
  const payload = { projectDir: s.repo, lineage, ...pinned };
  let failure: unknown;
  try {
    await buildReviewCaptureResultOp(sddCtx)(as("reviewCaptureResult", "orch", { ...payload, input: "result.json" }));
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(CaptureBindingError);
  expect((failure as CaptureBindingError).code).toBe("capture_input_path_unsupported");
  expect((failure as Error).message).toContain("CAPTURE_INPUT_PATH_UNSUPPORTED");
  expect(calls).toHaveLength(0);
  // Controls: inline JSON and the '-' marker work on the same route.
  for (const body of [{ inputJson: "{}" }, { input: "-" }]) {
    await buildReviewCaptureResultOp(sddCtx)(as("reviewCaptureResult", "orch", { ...payload, ...body }));
  }
  expect(calls.filter((c) => c.op === "reviewCaptureResult")).toHaveLength(2);
  // Control: a clone-less lineage on the plain root keeps its file path.
  recordLineageOwner(s.ctx, "repo", "review-plain", "orch", "gentle-orchestrator");
  await buildReviewCaptureResultOp(sddCtx)(as("reviewCaptureResult", "orch", {
    projectDir: s.repo, lineage: "review-plain", ...pinned, input: "result.json",
  }));
  expect(calls.filter((c) => c.op === "reviewCaptureResult").at(-1)!.payload.input).toBe("result.json");
});

test("S19 a routed materialize records the new lineage with the same clone", async () => {
  const { s, lineage } = await startStaged();
  const { sddCtx } = recording(s.ctx);
  sddCtx.sddRuntime.reviewCaptureResult = (async () => ({ status: 0, json: { lineage_id: "review-mat" } })) as never;
  await buildReviewCaptureResultOp(sddCtx)(as("reviewCaptureResult", "orch", {
    projectDir: s.repo, lineage, ...pinned, materialize: true, inputJson: "{}",
  }));
  expect(readLineageOwner(s.ctx, "repo", "review-mat")?.clone?.path).toBe(s.clonePath);
});
