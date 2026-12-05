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
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { guardExternalLensCapture } from "../src/advisor-relay.ts";
import { markExternalLensLineage, readLineageOwner, recordLineageOwner, type LineageCloneRecord } from "../src/advisor-lineages.ts";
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
import { buildReviewStartOp, resolveReviewStartBinding, verifiedReviewDispatch, type SddOpContext } from "../src/sdd-service.ts";
import type { OpContext } from "../src/service.ts";
import { SessionStore } from "../src/state.ts";
import { assertStageReviewEligible, chainCreate, loadChainForBinding, STAGE_NOT_REVIEW_ELIGIBLE, stagePinState, stageRef } from "../src/staging-chain.ts";
import type { BrokerRequestEnvelope } from "../src/types.ts";
import { ValidationError } from "../src/validation.ts";

/** Exact base-commit (da9936d) refusal: the last row keeps START dormant byte-for-byte. */
const BASE_DORMANCY_REFUSAL = "CONSENT_START_REFUSED: the chain's stored consent cannot fund this start (unknown, unlabelled, foreign, expired, revoked, or exhausted)";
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
  pin?: boolean;
  session?: boolean;
  secondSession?: boolean;
  reject?: boolean;
}
async function staged(options: StageOptions = {}) {
  const f = fixture();
  const baseline = f.tip;
  writeFileSync(join(f.repo, "feature.txt"), "feature\n");
  const result = commitAll(f.repo, "result");
  const chain = chainCreate(f.ctx, { projectID: options.chainProjectID ?? "repo", lane: "feature", label: "q174" });
  const chainID = options.chainID ?? chain.id;
  if (options.pin !== false) {
    expect(gitIn(f.repo, ["update-ref", `refs/opencode-sandbox/chain/${chainID}/stage/1`, result]).status).toBe(0);
  }
  if (options.session !== false) {
    f.store.touch("worker1", { agent: "worker", chain: { id: chainID, n: 1, baseline } });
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
    { stateDir: f.stateDir, projectID: cloneProjectID, chainID, stage: 1, baseline, result },
    { projects, spawn: cloneSpawn },
  );
  return { ...f, chain, chainID, baseline, result, clonePath: clone.path };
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

test("parseReviewClonePath returns the derived identity of a canonical leaf", () => {
  const f = fixture();
  const leaf = reviewClonePathFor(f.stateDir, "repo", CHAIN, 1, 1);
  mkdirSync(leaf, { recursive: true });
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
    mkdirSync(candidate, { recursive: true });
    return candidate;
  }],
] as const)("parseReviewClonePath refuses %s", (_label, pathFor) => {
  const f = fixture();
  const leaf = reviewClonePathFor(f.stateDir, "repo", CHAIN, 1, 1);
  mkdirSync(leaf, { recursive: true });
  const root = reviewCloneRoot(f.stateDir);
  expect(parseReviewClonePath(root, pathFor(root, leaf))).toBeUndefined();
});
test("parseReviewClonePath accepts the control leaf that every negative arm shadows", () => {
  const f = fixture();
  const leaf = reviewClonePathFor(f.stateDir, "repo", CHAIN, 1, 1);
  mkdirSync(leaf, { recursive: true });
  expect(parseReviewClonePath(reviewCloneRoot(f.stateDir), leaf)).toBeDefined();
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
  recordLineageOwner(f.ctx, "repo", "review-owned", "orch", undefined, { ...clone, n: 2 });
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

test("S0.8 stays dormant: real reviewStart refuses a derived clone without any provider or store effect", async () => {
  const s = await staged();
  const calls: Record<string, unknown>[] = [];
  const sddCtx = {
    ...s.ctx,
    sddRuntime: {
      reviewStart: async (payload: Record<string, unknown>) => {
        calls.push(payload);
        return { status: 0, json: { lineage_id: "review-x" }, stderr: "" };
      },
      reviewStatus: async (payload: Record<string, unknown>) => {
        calls.push(payload);
        return { status: 0, json: {}, stderr: "" };
      },
      reviewStartCandidate: async () => {
        calls.push({ op: "reviewStartCandidate" });
        return { target: "t", targetEvidence: "e", candidateTree: "a".repeat(40), baseTree: "b".repeat(40) };
      },
    },
  } as unknown as SddOpContext;
  const req = {
    version: 1, id: "q174-dormant", operation: "reviewStart", sessionID: "orch", agent: "gentle-orchestrator",
    payload: { projectDir: s.clonePath, baseRef: "main", chainID: s.chainID, projection: "staged", committedOnly: true },
  } as BrokerRequestEnvelope;
  let caught: unknown;
  try {
    await buildReviewStartOp(sddCtx)(req);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ValidationError);
  expect((caught as Error).message).toBe(BASE_DORMANCY_REFUSAL);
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
