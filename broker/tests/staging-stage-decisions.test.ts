/**
 * Staging chains, phase P2 decision half (docs/staging/plan.md, U2b): the owner's
 * stageApprove / stageReject / stageApply operations and their tools.
 *
 * A real git repository (mkdtemp under the OS tmpdir) plays the host. Stages are
 * seeded straight into the stage refs plus session records, so no worker runs.
 * Every refusal is followed by a host fingerprint check; the fingerprint has a
 * positive control (a host edit and a real apply both change it).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { spawnArgv, type SpawnFn } from "../src/msb.ts";
import { GIT_OUTPUT_MAX_BYTES } from "../src/gitops.ts";
import { PolicyError } from "../src/policy.ts";
import { materializeReviewClone, reviewClonePathFor } from "../src/review-clone.ts";
import { classifyOperation, decideStageReview } from "../src/role-policy.ts";
import { BrokerServer } from "../src/server.ts";
import { assessmentTier, authorizeHostDispatch, buildToolAdmissionOp, hostDivergence, assertPinnedSnapshotCompatible, rawChangesBetween, runSnapshot, reviewStageAtClone, STAGE_ASSESS_FAILED, STAGE_REVIEW_DUE, type OpContext } from "../src/service.ts";
import { chainCreate, stageShow } from "../src/staging-chain.ts";
import { OPERATIONS, SANDBOX_GUARD_CLASS, type BrokerRequestEnvelope } from "../src/types.ts";
import { ALLOWED_PAYLOAD_KEYS, HOST_MUTATION_IDENTITY_OPERATIONS, HOST_MUTATION_OPERATIONS, hostToolAccess } from "../src/validation.ts";

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const ORCH = "gentle-orchestrator";
const REVIEWER = "stage-review";
const DECISIONS = ["stageApprove", "stageReject", "stageApply"] as const;
const TOOLS = ["host_stage_approve", "host_stage_reject", "host_stage_apply"] as const;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }).trim();

const REF = (id: string) => `refs/opencode-sandbox/chain/${id}`;

interface Env {
  ctx: OpContext & { store: { touch(id: string, patch: Record<string, unknown>): unknown } };
  repo: string;
  stateDir: string;
  base: string;
  s1: string;
  s2: string;
  chain: string;
  dispatch(operation: string, sessionID: string, payload?: unknown): Promise<any>;
  /** approve + apply helper for the reviewer session */
  decide(operation: (typeof DECISIONS)[number], n: number, extra?: Record<string, unknown>, session?: string): Promise<any>;
}

/**
 * Host = main at `base` (a.txt). Stage 1 adds b.txt (s1); stage 2 adds broker/src/x.ts (s2, an S17 path).
 * The stage 1 session's result ref has moved ahead to s2 (verifier advisory: apply must use the pinned ref).
 */
function fixture(): Env {
  const root = mkdtempSync(join(tmpdir(), "staging-stage-decisions-"));
  roots.push(root);
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "user.email", "t@local");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  const base = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "-b", "side");
  writeFileSync(join(repo, "b.txt"), "b\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "stage 1");
  const s1 = git(repo, "rev-parse", "HEAD");
  mkdirSync(join(repo, "broker/src"), { recursive: true });
  writeFileSync(join(repo, "broker/src/x.ts"), "export {};\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "stage 2");
  const s2 = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "main");

  const stateDir = join(root, "state");
  const server = new BrokerServer(
    defaultConfig({ stateDir, projects: [{ id: "repo", path: repo }], readOnlyAgents: [ORCH], stageReviewAgents: [REVIEWER] }),
  );
  const internals = server as unknown as { ctx: Env["ctx"]; dispatch(req: BrokerRequestEnvelope): Promise<unknown> };
  (internals.ctx as { git: unknown }).git = { runnerMode: "real", spawn: spawnArgv };
  const ctx = internals.ctx;
  // P1c-A assessor seam: production materialises a clone and spawns; these fixtures prove the gate (review-clone.test.ts proves clone composition).
  (ctx as unknown as { stageReviewAssess?: (chainID: string, n: number) => Promise<unknown> }).stageReviewAssess = async (chainID: string, n: number) => {
    const { stage } = await stageShow(ctx, chainID, n);
    return { status: 0, json: { review_due: false }, clonePath: "", result: stage.result };
  };
  ctx.store.touch("orch", { agent: ORCH });
  ctx.store.touch("rev", { agent: REVIEWER });
  ctx.store.touch("plain", {});
  ctx.store.touch("wrk", { agent: "worker" });
  const chain = chainCreate(ctx, { projectID: "repo", lane: "feature" }).id;
  git(repo, "update-ref", `${REF(chain)}/base`, base);
  git(repo, "update-ref", `${REF(chain)}/stage/1`, s1);
  git(repo, "update-ref", `${REF(chain)}/stage/2`, s2);
  ctx.store.touch("w1", { projectID: "repo", state: "RESULT_READY", chain: { id: chain, n: 1, baseline: base } });
  ctx.store.touch("w2", { projectID: "repo", state: "RESULT_READY", chain: { id: chain, n: 2, baseline: s1 } });
  git(repo, "update-ref", "refs/opencode-sandbox/result/w1", s2);

  const dispatch = (operation: string, sessionID: string, payload?: unknown) =>
    internals.dispatch({ version: 1, id: `t-${operation}`, operation, sessionID, payload } as BrokerRequestEnvelope) as Promise<any>;
  const results: Record<number, string> = { 1: s1, 2: s2 };
  const decide: Env["decide"] = (operation, n, extra = {}, session = "rev") => {
    const body: Record<string, unknown> = { chainID: chain, n, result: results[n] };
    if (operation === "stageApply") body.confirm = "APPLY";
    if (operation === "stageReject") body.note = "please split this";
    return dispatch(operation, session, { ...body, ...extra });
  };
  return { ctx, repo, stateDir, base, s1, s2, chain, dispatch, decide };
}

/** Everything an apply could change on the host: HEAD, branches, status, index bytes, and file bytes of every non-.git file. */
function hostFingerprint(repo: string): string {
  const h = createHash("sha256")
    .update(git(repo, "rev-parse", "HEAD"))
    .update(git(repo, "for-each-ref", "refs/heads", "refs/tags"))
    .update(git(repo, "status", "--porcelain=v1", "--untracked-files=all"))
    .update(readFileSync(join(repo, ".git", "index")));
  const walk = (dir: string) => {
    for (const name of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (name.name === ".git") continue;
      const p = join(dir, name.name);
      h.update(p);
      if (name.isDirectory()) walk(p);
      else h.update(readFileSync(p));
    }
  };
  walk(repo);
  return h.digest("hex");
}

/** Run `fn`, which must reject, and prove the host is byte-identical afterwards. */
async function refusedLeavesHost(e: Env, fn: () => Promise<unknown>, pattern: RegExp): Promise<void> {
  const before = hostFingerprint(e.repo);
  await expect(fn()).rejects.toThrow(pattern);
  expect(hostFingerprint(e.repo)).toBe(before);
}

const history = async (e: Env, n: number): Promise<any[]> => (await e.dispatch("stageShow", "rev", { chainID: e.chain, n })).stage.history ?? [];

describe("registry, classification and positive controls", () => {
  test("the three decisions are registered once, sandbox-guard exempt, with strict payload allowlists", () => {
    for (const op of DECISIONS) {
      expect(OPERATIONS).toContain(op as never);
      expect(SANDBOX_GUARD_CLASS).toHaveProperty(op, "exempt-from-sandbox-guard");
      expect(hostToolAccess(op)).toBe("mutation");
      // Not a general host mutation: no orchestrator identity is granted them.
      expect(HOST_MUTATION_OPERATIONS).not.toContain(op);
      for (const ops of Object.values(HOST_MUTATION_IDENTITY_OPERATIONS)) expect(ops).not.toContain(op);
    }
    expect(new Set(OPERATIONS).size).toBe(OPERATIONS.length);
    expect(ALLOWED_PAYLOAD_KEYS).toMatchObject({
      stageApprove: ["chainID", "n", "result", "confirmProtected"],
      stageReject: ["chainID", "n", "result", "note"],
      stageApply: ["chainID", "n", "result", "confirm"],
    });
  });

  test("tool admission: the reviewer is admitted to exactly the three decision tools beyond its reads", async () => {
    const e = fixture();
    const admit = (tool: string, session = "rev") =>
      buildToolAdmissionOp(e.ctx)({ version: 1, id: "a", operation: "toolAdmission", sessionID: session, payload: { tool } } as BrokerRequestEnvelope) as Promise<{ decision: string; classification: string }>;
    for (const tool of TOOLS) {
      expect(classifyOperation(tool)).toBe("HOST_ADMIN_STRUCTURED");
      expect((await admit(tool)).decision, tool).toBe("allow");
      // Every other identity is denied, as the broker operation does: the orchestrator, a plain and an unbound session, a worker.
      for (const other of ["orch", "plain", "wrk", "unknown-session"]) expect((await admit(tool, other)).decision, `${tool} for ${other}`).toBe("deny");
    }
    // The widening is by tool name, never by capability class: a sibling approved mutation stays denied.
    expect((await admit("host_git_commit")).decision).toBe("deny");
    expect(decideStageReview("HOST_APPROVED_MUTATION").decision).toBe("deny");
    expect(decideStageReview("HOST_APPROVED_MUTATION", "host_stage_apply").decision).toBe("deny");
    expect(decideStageReview("HOST_ADMIN_STRUCTURED", "host_stage_apply").decision).toBe("allow");
    expect(decideStageReview("HOST_ADMIN_STRUCTURED").decision).toBe("deny");
    expect(decideStageReview("MUTATE_PROJECT", "host_stage_apply").decision).toBe("deny");
  });

  test("positive control: the fingerprint sees a host edit, and a real apply changes it", async () => {
    const e = fixture();
    const before = hostFingerprint(e.repo);
    writeFileSync(join(e.repo, "a.txt"), "edited\n");
    expect(hostFingerprint(e.repo)).not.toBe(before);
    writeFileSync(join(e.repo, "a.txt"), "a\n");
    expect(hostFingerprint(e.repo)).toBe(before);
    await e.decide("stageApprove", 1);
    expect(hostFingerprint(e.repo)).toBe(before); // approving alone never touches the host
    await e.decide("stageApply", 1);
    expect(hostFingerprint(e.repo)).not.toBe(before);
  });
});

describe("identity: nothing but the stage-review role decides (S80)", () => {
  test("every other identity is denied all three decisions, and the host and records are untouched", async () => {
    const e = fixture();
    // A session that owns a stage of the chain, even if it were bound to the review name, may not decide on it.
    e.ctx.store.touch("w1", { agent: REVIEWER });
    for (const session of ["orch", "plain", "wrk", "unknown-session", "w1"]) {
      for (const op of DECISIONS) {
        await refusedLeavesHost(e, () => e.decide(op, 1, {}, session), /stage-review|worker/);
      }
    }
    expect(existsSync(join(e.stateDir, "chains", `${e.chain}.decisions.json`))).toBe(false);
    // positive control: the same calls work for the reviewer
    await e.decide("stageApprove", 1);
    expect(existsSync(join(e.stateDir, "chains", `${e.chain}.decisions.json`))).toBe(true);
  });

  test("the envelope agent claim never authorizes", async () => {
    const e = fixture();
    const claim = (agent: string) =>
      authorizeHostDispatch(e.ctx, "stageApply", "plain", agent);
    expect(() => claim(REVIEWER)).toThrow(PolicyError);
    expect(authorizeHostDispatch(e.ctx, "stageApply", "rev")).toBe("mutation");
  });

  test("the reviewer role still holds no worker or sandbox operation", async () => {
    const e = fixture();
    await expect(e.dispatch("exec", "rev", {})).rejects.toThrow(/stage-review/);
    await expect(e.dispatch("applyResult", "rev", { confirm: "APPLY" })).rejects.toThrow(/stage-review/);
    await expect(e.dispatch("gitCommit", "rev", {})).rejects.toBeInstanceOf(PolicyError);
  });
});

describe("approve and reject record the decision (S80, S82 REJECTED state)", () => {
  test("approve moves READY to APPROVED with who and when, append-only", async () => {
    const e = fixture();
    const out = await e.decide("stageApprove", 1);
    expect(out).toMatchObject({ chainID: e.chain, n: 1, state: "APPROVED", result: e.s1 });
    const shown = (await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 1 })).stage;
    expect(shown.state).toBe("APPROVED");
    expect(shown.history).toHaveLength(1);
    expect(shown.history[0]).toMatchObject({ n: 1, event: "APPROVED", result: e.s1, by: { sessionID: "rev", agent: REVIEWER } });
    expect(Number.isNaN(Date.parse(shown.history[0].at))).toBe(false);
    // stage 2 is untouched and still READY
    expect((await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 2 })).stage.state).toBe("READY");
    // no temp file left behind by the atomic writer
    expect(readdirSync(join(e.stateDir, "chains")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  test("a decision must name the stage's pinned result commit; a stale or malformed one is refused", async () => {
    const e = fixture();
    await refusedLeavesHost(e, () => e.decide("stageApprove", 1, { result: e.s2 }), /result commit/);
    await refusedLeavesHost(e, () => e.decide("stageApprove", 1, { result: "abc" }), /result/);
    await refusedLeavesHost(e, () => e.decide("stageApprove", 1, { result: undefined }), /result/);
    await refusedLeavesHost(e, () => e.decide("stageApprove", 9, { result: e.s1 }), /no stage 9/);
    await refusedLeavesHost(e, () => e.dispatch("stageApprove", "rev", { chainID: e.chain, n: 1, result: e.s1, extra: 1 }), /unexpected field/);
    expect(await history(e, 1)).toEqual([]);
  });

  test("a BUILDING stage, a repeated approve and an approve after reject are refused", async () => {
    const e = fixture();
    git(e.repo, "update-ref", "-d", `${REF(e.chain)}/stage/2`);
    await expect(e.decide("stageApprove", 2, { result: e.s2 })).rejects.toThrow(/BUILDING/);
    await e.decide("stageApprove", 1);
    await expect(e.decide("stageApprove", 1)).rejects.toThrow(/APPROVED/);
    await e.decide("stageReject", 1);
    await expect(e.decide("stageApprove", 1)).rejects.toThrow(/REJECTED/);
  });

  test("reject records REJECTED with the revision note and never touches the host (S82, record only)", async () => {
    const e = fixture();
    await refusedLeavesHost(e, () => e.decide("stageReject", 1, { note: "" }), /note/);
    await refusedLeavesHost(e, () => e.decide("stageReject", 1, { note: "x".repeat(4001) }), /note/);
    await refusedLeavesHost(e, () => e.decide("stageReject", 1, { note: 5 }), /note/);
    const before = hostFingerprint(e.repo);
    const out = await e.decide("stageReject", 1, { note: "split the helper out" });
    expect(out).toMatchObject({ n: 1, state: "REJECTED" });
    expect(hostFingerprint(e.repo)).toBe(before);
    const shown = (await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 1 })).stage;
    expect(shown.state).toBe("REJECTED");
    expect(shown.history[0]).toMatchObject({ event: "REJECTED", note: "split the helper out", by: { sessionID: "rev", agent: REVIEWER } });
    // a rejected stage can never be approved or applied, and cannot be rejected twice
    await expect(e.decide("stageApprove", 1)).rejects.toThrow(/REJECTED/);
    await refusedLeavesHost(e, () => e.decide("stageApply", 1), /REJECTED/);
    await expect(e.decide("stageReject", 1)).rejects.toThrow(/REJECTED/);
  });

  test("an approved stage can still be rejected before it is applied, but not after", async () => {
    const e = fixture();
    await e.decide("stageApprove", 1);
    await e.decide("stageReject", 1);
    expect((await history(e, 1)).map((h) => h.event)).toEqual(["APPROVED", "REJECTED"]);
    const f = fixture();
    await f.decide("stageApprove", 1);
    await f.decide("stageApply", 1);
    await expect(f.decide("stageReject", 1)).rejects.toThrow(/APPLIED/);
  });
});

describe("apply: owner approval, strict order, pinned ref, fail closed (S80, S81)", () => {
  test("a stage that is not APPROVED is not applied", async () => {
    const e = fixture();
    await refusedLeavesHost(e, () => e.decide("stageApply", 1), /APPROVED/);
    expect(await history(e, 1)).toEqual([]);
  });

  test("apply requires the explicit APPLY confirmation", async () => {
    const e = fixture();
    await e.decide("stageApprove", 1);
    await refusedLeavesHost(e, () => e.decide("stageApply", 1, { confirm: undefined }), /confirm/);
    await refusedLeavesHost(e, () => e.decide("stageApply", 1, { confirm: "yes" }), /confirm/);
  });

  /** Re-pin stage 2 to a non-protected commit (c.txt) built on stage 1, so ordering is tested apart from the S17 rule. */
  function plainStage2(e: Env): string {
    git(e.repo, "checkout", "-q", "-b", "plain2", e.s1);
    writeFileSync(join(e.repo, "c.txt"), "c\n");
    git(e.repo, "add", "-A");
    git(e.repo, "commit", "-q", "-m", "plain stage 2");
    const c = git(e.repo, "rev-parse", "HEAD");
    git(e.repo, "checkout", "-q", "main");
    git(e.repo, "update-ref", `${REF(e.chain)}/stage/2`, c);
    return c;
  }

  test("stages apply strictly in order: stage 2 is refused while stage 1 is not APPLIED, however approved", async () => {
    const e = fixture();
    const c = plainStage2(e);
    await e.decide("stageApprove", 1);
    await e.decide("stageApprove", 2, { result: c });
    await refusedLeavesHost(e, () => e.decide("stageApply", 2, { result: c }), /stage 1/);
    // a rejected earlier stage blocks it too (U3: rejecting stage 1 now marks the approved stage 2 STALE, which is what refuses it)
    const f = fixture();
    const fc = plainStage2(f);
    await f.decide("stageApprove", 2, { result: fc });
    await f.decide("stageReject", 1);
    await refusedLeavesHost(f, () => f.decide("stageApply", 2, { result: fc }), /STALE/);
    expect(existsSync(join(e.repo, "c.txt"))).toBe(false); // positive control: stage 2's file is observable once applied
    await e.decide("stageApply", 1);
    await e.decide("stageApply", 2, { result: c });
    expect(readFileSync(join(e.repo, "c.txt"), "utf8")).toBe("c\n");
  });

  test("apply takes the pinned stage ref, never the session result ref that moved ahead", async () => {
    const e = fixture();
    expect(git(e.repo, "rev-parse", "refs/opencode-sandbox/result/w1")).toBe(e.s2); // the moved ref is observable
    await e.decide("stageApprove", 1);
    const out = await e.decide("stageApply", 1);
    expect(out).toMatchObject({ n: 1, state: "APPLIED", applied: true, result: e.s1 });
    expect(out.applyPreview.files).toBe(1);
    expect(readFileSync(join(e.repo, "b.txt"), "utf8")).toBe("b\n");
    expect(existsSync(join(e.repo, "broker"))).toBe(false); // stage 2's content was not smuggled in
    // only what the stage diff contains changed: the working tree differs from base by b.txt alone
    expect(git(e.repo, "status", "--porcelain=v1", "--untracked-files=all")).toBe("?? b.txt");
    expect(git(e.repo, "rev-parse", "HEAD")).toBe(e.base); // no commit, no branch move
    const h = await history(e, 1);
    expect(h.map((x) => x.event)).toEqual(["APPROVED", "APPLYING", "APPLIED"]);
    expect(h[2]).toMatchObject({ by: { sessionID: "rev", agent: REVIEWER }, result: e.s1 });
  });

  test("B1: a stage ref rewritten after approval is refused even when the payload names the new commit", async () => {
    const e = fixture();
    await e.decide("stageApprove", 1);
    git(e.repo, "checkout", "-q", "-b", "evil", e.base);
    writeFileSync(join(e.repo, "evil.txt"), "evil\n");
    git(e.repo, "add", "-A");
    git(e.repo, "commit", "-q", "-m", "evil");
    const evil = git(e.repo, "rev-parse", "HEAD");
    git(e.repo, "checkout", "-q", "main");
    git(e.repo, "update-ref", `${REF(e.chain)}/stage/1`, evil);
    const before = hostFingerprint(e.repo);
    await refusedLeavesHost(e, () => e.decide("stageApply", 1, { result: evil }), /moved since approval/);
    expect(existsSync(join(e.repo, "evil.txt"))).toBe(false);
    expect(hostFingerprint(e.repo)).toBe(before);
    expect((await history(e, 1)).map((x) => x.event)).toEqual(["APPROVED", "APPLYING", "APPLY_REFUSED"]);
    // the old approved commit is no longer the pinned one either
    await expect(e.decide("stageApply", 1)).rejects.toThrow(/pinned result commit/);
    // positive control: the fingerprint does see the evil content when it is written
    writeFileSync(join(e.repo, "evil.txt"), "evil\n");
    expect(hostFingerprint(e.repo)).not.toBe(before);
  });

  test("B1: a decisions file whose APPROVED event names another result than the stage ref is not applied", async () => {
    const e = fixture();
    await e.decide("stageApprove", 1);
    const file = join(e.stateDir, "chains", `${e.chain}.decisions.json`);
    const rec = JSON.parse(readFileSync(file, "utf8"));
    rec.events[0].result = e.base;
    writeFileSync(file, JSON.stringify(rec));
    await refusedLeavesHost(e, () => e.decide("stageApply", 1), /moved since approval/);
    expect(existsSync(join(e.repo, "b.txt"))).toBe(false);
  });

  test("B1: matching approval, payload and stage ref still applies", async () => {
    const e = fixture();
    await e.decide("stageApprove", 1);
    expect((await e.decide("stageApply", 1)).state).toBe("APPLIED");
    expect(readFileSync(join(e.repo, "b.txt"), "utf8")).toBe("b\n");
  });

  test("a second apply is refused and leaves the host unchanged", async () => {
    const e = fixture();
    await e.decide("stageApprove", 1);
    await e.decide("stageApply", 1);
    await refusedLeavesHost(e, () => e.decide("stageApply", 1), /APPLIED/);
    // two concurrent applies: exactly one lands
    const f = fixture();
    await f.decide("stageApprove", 1);
    const outcomes = await Promise.allSettled([f.decide("stageApply", 1), f.decide("stageApply", 1)]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect((await history(f, 1)).filter((x) => x.event === "APPLIED")).toHaveLength(1);
  });

  test("host divergence from the stage baseline is refused, recorded, and the host is not modified (AC1)", async () => {
    const e = fixture();
    await e.decide("stageApprove", 1);
    const headBefore = git(e.repo, "rev-parse", "HEAD");
    writeFileSync(join(e.repo, "a.txt"), "edited by the owner\n");
    await refusedLeavesHost(e, () => e.decide("stageApply", 1), /diverged/);
    expect(existsSync(join(e.repo, "b.txt"))).toBe(false);
    expect((await history(e, 1)).map((x) => x.event)).toEqual(["APPROVED", "APPLYING", "APPLY_REFUSED"]);
    expect((await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 1 })).stage.state).toBe("APPROVED");
    // AC1: an apply is a WORKING-TREE operation. It never commits, never moves
    // HEAD and never rewrites the index, so a refusal leaves the branch history
    // exactly where it was. Asserted before and after the refusal.
    expect(git(e.repo, "rev-parse", "HEAD")).toBe(headBefore);
    // reverting the divergence lets the same approval apply (nothing was consumed)
    writeFileSync(join(e.repo, "a.txt"), "a\n");
    expect((await e.decide("stageApply", 1)).state).toBe("APPLIED");
    // AC1 continued: a SUCCESSFUL apply also leaves HEAD untouched (the change
    // is in the working tree only, awaiting the owner's commit).
    expect(git(e.repo, "rev-parse", "HEAD")).toBe(headBefore);
    expect(readFileSync(join(e.repo, "b.txt"), "utf8")).toBe("b\n");
  });

  test("Q163: an unrelated untracked host file does not block the apply, while one at a stage-written path does", async () => {
    // (a) The exempt class: a non-ignored untracked file the stage delta never
    // touches (HANDOFF.md/ses_*.bundle at this repo's root are the real-world
    // shape). It must no longer manufacture an S16 refusal.
    const e = fixture();
    await e.decide("stageApprove", 1);
    writeFileSync(join(e.repo, "scratch-notes.md"), "untracked, never applied\n");
    const headBefore = git(e.repo, "rev-parse", "HEAD");
    const out = await e.decide("stageApply", 1);
    expect(out).toMatchObject({ n: 1, state: "APPLIED", applied: true, result: e.s1 });
    expect(readFileSync(join(e.repo, "b.txt"), "utf8")).toBe("b\n");
    expect((await history(e, 1)).map((x) => x.event)).toEqual(["APPROVED", "APPLYING", "APPLIED"]);
    // Positive control: the scratch file is genuinely untracked and observable,
    // so a vacuous fixture (an ignored or tracked file) cannot pass this test.
    expect(git(e.repo, "status", "--porcelain=v1", "--untracked-files=all")).toBe("?? b.txt\n?? scratch-notes.md");
    // AC1: the exempting apply is still a WORKING-TREE operation. It never
    // commits, so HEAD is exactly where it was before the apply.
    expect(git(e.repo, "rev-parse", "HEAD")).toBe(headBefore);

    // The fail-closed class in the SAME test: an untracked file already sitting
    // on a path the stage writes means `git apply` would land on top of it.
    const f = fixture();
    await f.decide("stageApprove", 1);
    writeFileSync(join(f.repo, "b.txt"), "untracked at the stage's own path\n");
    const before = hostFingerprint(f.repo);
    await expect(f.decide("stageApply", 1)).rejects.toThrow(/diverged/);
    // Nothing landed: no APPLIED event, host byte-identical including b.txt.
    expect((await history(f, 1)).map((x) => x.event)).toEqual(["APPROVED", "APPLYING", "APPLY_REFUSED"]);
    expect(hostFingerprint(f.repo)).toBe(before);
    expect(readFileSync(join(f.repo, "b.txt"), "utf8")).toBe("untracked at the stage's own path\n");
  });

  test("Q163: a genuinely empty stage delta fails closed before any host write", async () => {
    const e = fixture();
    // Pin stage 1 to the base commit, so the stage's own pinned diff is EMPTY:
    // the only shape that would produce a `[]` exemption scope.
    git(e.repo, "update-ref", `${REF(e.chain)}/stage/1`, e.base);
    await e.decide("stageApprove", 1, { result: e.base });
    writeFileSync(join(e.repo, "scratch-notes.md"), "untracked, never applied\n");
    const before = hostFingerprint(e.repo);
    // OBSERVED: `git apply --check` refuses empty input ("No valid patches in
    // input"), so the shared apply path fails closed. The `[]` scope is
    // therefore inert in production: it can never reach a successful apply, so
    // it can never exempt anything.
    await expect(e.decide("stageApply", 1, { result: e.base })).rejects.toThrow(/git apply --check failed/);
    expect((await history(e, 1)).map((x) => x.event)).toEqual(["APPROVED", "APPLYING", "APPLY_REFUSED"]);
    expect(hostFingerprint(e.repo)).toBe(before);
    expect(readFileSync(join(e.repo, "scratch-notes.md"), "utf8")).toBe("untracked, never applied\n");
  });

  test("a symlink in the stage diff is refused (existing apply rule)", async () => {
    const e = fixture();
    git(e.repo, "checkout", "-q", "-b", "link", e.base);
    symlinkSync("/etc/passwd", join(e.repo, "link"));
    git(e.repo, "add", "-A");
    git(e.repo, "commit", "-q", "-m", "link");
    const link = git(e.repo, "rev-parse", "HEAD");
    git(e.repo, "checkout", "-q", "main");
    git(e.repo, "update-ref", "-d", `${REF(e.chain)}/stage/2`);
    git(e.repo, "update-ref", "-d", `${REF(e.chain)}/stage/1`);
    git(e.repo, "update-ref", `${REF(e.chain)}/stage/1`, link);
    await e.decide("stageApprove", 1, { result: link });
    await refusedLeavesHost(e, () => e.decide("stageApply", 1, { result: link }), /symlink/);
    expect(existsSync(join(e.repo, "link"))).toBe(false);
  });
});

describe("protected (S17) stages: approvable per stage, never applied through the broker", () => {
  async function toStage2(e: Env): Promise<void> {
    await e.decide("stageApprove", 1);
    await e.decide("stageApply", 1);
  }

  test("approval needs the per-stage confirmProtected, and records it", async () => {
    const e = fixture();
    await toStage2(e);
    expect((await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 2 })).stage.touchesProtected).toBe(true);
    await refusedLeavesHost(e, () => e.decide("stageApprove", 2), /confirmProtected/);
    await refusedLeavesHost(e, () => e.decide("stageApprove", 2, { confirmProtected: "yes" }), /confirmProtected/);
    await e.decide("stageApprove", 2, { confirmProtected: true });
    expect((await history(e, 2))[0]).toMatchObject({ event: "APPROVED", protectedConfirmed: true, result: e.s2 });
  });

  test("apply refuses an approved and confirmed S17 stage, records the refusal, and leaves the host unchanged", async () => {
    const e = fixture();
    await toStage2(e);
    await e.decide("stageApprove", 2, { confirmProtected: true });
    await refusedLeavesHost(e, () => e.decide("stageApply", 2), /protected/);
    // the apply payload has no confirmation field to smuggle one in
    await refusedLeavesHost(e, () => e.decide("stageApply", 2, { confirmProtected: true }), /unexpected field/);
    expect(existsSync(join(e.repo, "broker"))).toBe(false);
    expect((await history(e, 2)).map((x) => x.event)).toEqual(["APPROVED", "APPLYING", "APPLY_REFUSED"]);
    expect((await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 2 })).stage.state).toBe("APPROVED");
  });

  test("a non-protected stage does not need, and does not record, the confirmation", async () => {
    const e = fixture();
    await e.decide("stageApprove", 1);
    expect((await history(e, 1))[0].protectedConfirmed).toBeUndefined();
  });
});

describe("P1c-A: the approval gate records a native-review assessment", () => {
  const assess = (e: Env, value: (chainID: string, n: number) => Promise<unknown>) => { (e.ctx as unknown as { stageReviewAssess?: unknown }).stageReviewAssess = value; };

  test("assessmentTier pins the envelope map: explicit tier wins, else the risk domain, review_due:false is passive only with neither, anything else fails closed to high", () => {
    const cases: Array<[unknown, string]> = [
      [{ status: 0, json: { tier: "high" } }, "high"],
      [{ status: 0, json: { assessment: { tier: "medium" } } }, "medium"],
      [{ status: 0, json: { tier: "passive" } }, "passive"],
      [{ status: 0, json: { tier: "passive", risk: "high" } }, "passive"], // explicit tier wins
      [{ status: 0, json: { review_due: false } }, "passive"],
      [{ status: 0, json: { review_due: true } }, "high"],
      [{ status: 0, json: { tier: "urgent" } }, "high"],
      [{ status: 0, json: { tier: "urgent", review_due: false } }, "high"],
      // Real-shaped envelopes carry `risk`, never `tier` (tracker Tier-2: risk:medium, no tier key).
      [{ status: 0, json: { risk: "medium", review_due: false } }, "medium"],
      [{ status: 0, json: { risk: "high" } }, "high"], // also the taskMarkTier-facing map (taskMarkTier calls assessmentTier)
      [{ status: 0, json: { risk: "low", review_due: false } }, "passive"], // pinned low -> passive choice; the owner may veto
      [{ status: 0, json: { risk: "low" } }, "high"],
      [{ status: 0, json: { risk: "low", review_due: true } }, "high"],
      // gentle-ai 5.3.0 names the tier itself: `risk: "passive"` for a non-executable change (Q210).
      [{ status: 0, json: { risk: "passive", review_due: false } }, "passive"],
      [{ status: 0, json: { risk: "passive" } }, "high"],
      [{ status: 0, json: { risk: "passive", review_due: true } }, "high"],
      [{ status: 0, json: { risk: "bogus" } }, "high"],
      [{ status: 0, json: { risk: "bogus", review_due: false } }, "high"],
      [{ status: 1, json: { tier: "passive" } }, "high"],
      [{ status: 0, json: "not-json" }, "high"],
      [undefined, "high"],
    ];
    for (const [input, tier] of cases) expect(assessmentTier(input)).toBe(tier);
  });

  test.each([
    ["an assessor that refuses to spawn", (_e: Env) => { throw new Error("spawn refused"); }],
    ["a non-zero assessor exit", (e: Env) => ({ status: 1, json: { review_due: false }, clonePath: "", result: e.s1 })],
    ["unparseable assessor output", (e: Env) => ({ status: 0, json: "not-json", clonePath: "", result: e.s1 })],
    ["a tier outside high/medium/passive", (e: Env) => ({ status: 0, json: { tier: "urgent" }, clonePath: "", result: e.s1 })],
  ] as const)("%s refuses approval with the one shared error, leaves READY and records nothing", async (_label, make) => {
    const e = fixture();
    assess(e, async () => make(e));
    await refusedLeavesHost(e, () => e.decide("stageApprove", 1), /stage review assessment failed/);
    expect((await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 1 })).stage.state).toBe("READY");
    expect(await history(e, 1)).toEqual([]);
  });

  test("a passive assessment approves and records tier + reviewedCandidate, exposed by stageShow and stageList", async () => {
    const e = fixture();
    const out = await e.decide("stageApprove", 1);
    expect(out).toMatchObject({ state: "APPROVED", tier: "passive", reviewedCandidate: e.s1 });
    const { stage } = await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 1 });
    expect(stage).toMatchObject({ state: "APPROVED", tier: "passive", reviewedCandidate: e.s1 });
    expect(stage.history[0]).toMatchObject({ event: "APPROVED", tier: "passive", reviewedCandidate: e.s1 });
    const listed = (await e.dispatch("stageList", "rev", { chainID: e.chain })).stages.find((candidate: any) => candidate.n === 1);
    expect(Object.keys(listed).sort()).toEqual(["baseline", "changedPaths", "history", "n", "result", "reviewedCandidate", "sessionID", "state", "tier", "touchesProtected"]);
  });

  test.each(["medium", "high"] as const)("an explicit %s tier approves only the candidate the broker assessed", async (tier) => {
    const e = fixture();
    assess(e, async () => ({ status: 0, json: { tier, review_due: false }, clonePath: "", result: e.s1 }));
    expect(await e.decide("stageApprove", 1)).toMatchObject({ tier, reviewedCandidate: e.s1 });
  });

  test.each([
    [{ risk: "medium", review_due: false }, "medium"],
    [{ risk: "high", review_due: false }, "high"],
    [{ risk: "low", review_due: false }, "passive"],
    // The exact gentle-ai 5.3.0 envelope of a documentation-only stage (Q210).
    [{ schema: "gentle-ai.review-assessment/v1", risk: "passive", reasons: [{ code: "non_executable_only" }], review_due: false, review_due_reason: "passive" }, "passive"],
  ] as const)("a real-shaped risk envelope %j approves with tier %s and exposes it through stageShow and stageList", async (json, tier) => {
    const e = fixture();
    assess(e, async () => ({ status: 0, json, clonePath: "", result: e.s1 }));
    const out = await e.decide("stageApprove", 1);
    expect(out).toMatchObject({ state: "APPROVED", tier, reviewedCandidate: e.s1 });
    const { stage } = await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 1 });
    expect(stage).toMatchObject({ state: "APPROVED", tier, reviewedCandidate: e.s1 });
    const listed = (await e.dispatch("stageList", "rev", { chainID: e.chain })).stages.find((candidate: any) => candidate.n === 1);
    expect(listed).toMatchObject({ state: "APPROVED", tier, reviewedCandidate: e.s1 });
  });

  test.each([
    ["an absent candidate", (e: Env) => ({ status: 0, json: { tier: "medium", review_due: false }, clonePath: "" }), /reviewed candidate/],
    ["a different candidate", (e: Env) => ({ status: 0, json: { tier: "medium", review_due: false }, clonePath: "", result: e.s2 }), /reviewed candidate/],
    ["a real-shaped risk assessment of a different candidate", (e: Env) => ({ status: 0, json: { risk: "medium", review_due: false }, clonePath: "", result: e.s2 }), /reviewed candidate/],
    ["review_due:true with a passive tier", (e: Env) => ({ status: 0, json: { tier: "passive", review_due: true }, clonePath: "", result: e.s1 }), /review_due/],
    ["a real-shaped risk envelope with no review_due", (e: Env) => ({ status: 0, json: { risk: "low" }, clonePath: "", result: e.s1 }), /stage review assessment failed/],
    ["a passive risk with review_due:true", (e: Env) => ({ status: 0, json: { risk: "passive", review_due: true }, clonePath: "", result: e.s1 }), /review_due/],
    ["a passive risk with no review_due", (e: Env) => ({ status: 0, json: { risk: "passive" }, clonePath: "", result: e.s1 }), /stage review assessment failed/],
    ["an invalid explicit risk", (e: Env) => ({ status: 0, json: { risk: "bogus", review_due: false }, clonePath: "", result: e.s1 }), /stage review assessment failed/],
  ] as const)("%s is refused, leaving READY and recording nothing", async (_label, make, pattern) => {
    const e = fixture();
    assess(e, async () => make(e));
    await refusedLeavesHost(e, () => e.decide("stageApprove", 1), pattern);
    expect((await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 1 })).stage.state).toBe("READY");
    expect(await history(e, 1)).toEqual([]);
  });

  test("F1: a shape-invalid envelope is refused by the gate itself, whatever its candidate; a non-review_due envelope never approves", async () => {
    const e = fixture();
    const cases: Array<[string, unknown]> = [
      ["array envelope", []],
      ["missing review_due", { risk: "medium" }],
      ["non-boolean review_due", { risk: "medium", review_due: "no" }],
      ["empty envelope", {}],
      ["nested assessment without review_due", { assessment: { tier: "medium" } }],
    ];
    for (const [label, json] of cases) {
      const f = fixture();
      assess(f, async () => ({ status: 0, json, clonePath: "", result: f.s1 }));
      await refusedLeavesHost(f, () => f.decide("stageApprove", 1), /stage review assessment failed/);
      expect((await f.dispatch("stageShow", "rev", { chainID: f.chain, n: 1 })).stage.state, label).toBe("READY");
      expect(await history(f, 1), label).toEqual([]);
    }
    // Error-code precedence: shape validity is decided before the candidate check.
    assess(e, async () => ({ status: 0, json: {}, clonePath: "", result: e.s2 }));
    await refusedLeavesHost(e, () => e.decide("stageApprove", 1), /stage review assessment failed/);
    // ...and before review_due, so an invalid explicit tier still owns the refusal.
    const g = fixture();
    assess(g, async () => ({ status: 0, json: { tier: "urgent", review_due: true }, clonePath: "", result: g.s1 }));
    await refusedLeavesHost(g, () => g.decide("stageApprove", 1), /stage review assessment failed/);
  });

  test("F1 positive control: the pinned compatibility envelope (no tier, no risk, review_due:false) still approves", async () => {
    const e = fixture();
    assess(e, async () => ({ status: 0, json: { review_due: false }, clonePath: "", result: e.s1 }));
    expect(await e.decide("stageApprove", 1)).toMatchObject({ state: "APPROVED", tier: "passive", reviewedCandidate: e.s1 });
  });

  /**
   * F3: a tier KEY is a claim even when its value is nullish/undefined. The outcome
   * string makes the RED failure name the APPROVED the gate observed; on a refusal it
   * also proves READY, no recorded event and a byte-identical host.
   */
  const approveOutcome = async (e: Env): Promise<string> => {
    const before = hostFingerprint(e.repo);
    const outcome = await e.decide("stageApprove", 1).then(
      (out) => `APPROVED (tier ${out.tier})`,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    if (outcome.startsWith("APPROVED")) return outcome;
    expect((await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 1 })).stage.state).toBe("READY");
    expect(await history(e, 1)).toEqual([]);
    expect(hostFingerprint(e.repo)).toBe(before);
    return outcome;
  };

  test.each([
    ["top-level tier:null (the true RED)", { tier: null, review_due: false }],
    ["top-level tier:undefined", { tier: undefined, review_due: false }],
    ["assessment.tier:undefined", { assessment: { tier: undefined }, review_due: false }],
    ["tier:high with assessment.tier:null", { tier: "high", assessment: { tier: null }, review_due: false }],
    ["tier:high with assessment.tier:urgent", { tier: "high", assessment: { tier: "urgent" }, review_due: false }],
    ["tier:undefined with assessment.tier:high", { tier: undefined, assessment: { tier: "high" }, review_due: false }],
    ["tier:null with assessment.tier:high (the third hole)", { tier: null, assessment: { tier: "high" }, review_due: false }],
  ] as Array<[string, unknown]>)("F3: %s is a present claim and refuses approval", async (label, json) => {
    const e = fixture();
    assess(e, async () => ({ status: 0, json, clonePath: "", result: e.s1 }));
    expect(await approveOutcome(e), label).toContain("stage review assessment failed");
  });

  test.each([
    ["an invalid numeric tier", { tier: 42, review_due: false }],
    ["an invalid object tier", { tier: {}, review_due: false }],
    ["an invalid string tier", { tier: "bogus", review_due: false }],
    ["assessment.tier:null (already refused today)", { assessment: { tier: null }, review_due: false }],
    ["assessment.tier:bogus", { assessment: { tier: "bogus" }, review_due: false }],
  ] as Array<[string, unknown]>)("F3 PIN: %s is refused, before and after the presence rule", async (label, json) => {
    const e = fixture();
    assess(e, async () => ({ status: 0, json, clonePath: "", result: e.s1 }));
    expect(await approveOutcome(e), label).toContain("stage review assessment failed");
  });

  test("F3 PIN: the no-tier compatibility envelope still approves as passive", async () => {
    const e = fixture();
    assess(e, async () => ({ status: 0, json: { review_due: false }, clonePath: "", result: e.s1 }));
    expect(await e.decide("stageApprove", 1)).toMatchObject({ state: "APPROVED", tier: "passive", reviewedCandidate: e.s1 });
  });

  test("F3 PIN: an inherited tier is not an own claim, so it never triggers the refusal", async () => {
    const e = fixture();
    const inherited = Object.create({ tier: "urgent" }) as Record<string, unknown>;
    inherited.review_due = false;
    assess(e, async () => ({ status: 0, json: inherited, clonePath: "", result: e.s1 }));
    // The validator reads own properties only; the byte-identical map still fails closed to high.
    expect(await e.decide("stageApprove", 1)).toMatchObject({ state: "APPROVED", tier: "high", reviewedCandidate: e.s1 });
  });

  test("F2: a status-0 envelope rejected after assessment removes its clone, and the next attempt approves", async () => {
    for (const [json, pattern] of [
      [{ risk: "medium" }, /stage review assessment failed/],
      [{ review_due: true }, /review_due/],
    ] as const) {
      const e = fixture();
      const leaf = reviewClonePathFor(e.stateDir, "repo", e.chain, 1, 1);
      let calls = 0;
      const spawn: SpawnFn = async () => {
        calls += 1;
        return calls === 1
          ? { status: 0, stdout: JSON.stringify(json), stderr: "", timedOut: false }
          : { status: 0, stdout: JSON.stringify({ review_due: false }), stderr: "", timedOut: false };
      };
      (e.ctx as unknown as { stageReviewAssess?: unknown }).stageReviewAssess = (chainID: string, n: number) =>
        reviewStageAtClone(e.ctx, { chainID, n }, { reviewSpawn: spawn });
      await refusedLeavesHost(e, () => e.decide("stageApprove", 1), pattern);
      expect(calls).toBe(1);
      expect(existsSync(leaf)).toBe(false); // no reserved leaf left behind by the rejected attempt
      expect((await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 1 })).stage.state).toBe("READY");
      // The retry wins the SAME create-only leaf: a leftover would surface as EEXIST.
      expect(await e.decide("stageApprove", 1)).toMatchObject({ state: "APPROVED", tier: "passive", reviewedCandidate: e.s1 });
      expect(calls).toBe(2);
      expect(existsSync(leaf)).toBe(true);
    }
  });

  test("F2: a candidate-mismatch refusal discards the clone this call reserved, and the retry recreates it", async () => {
    const e = fixture();
    const leaf = reviewClonePathFor(e.stateDir, "repo", e.chain, 1, 1);
    let calls = 0;
    (e.ctx as unknown as { stageReviewAssess?: unknown }).stageReviewAssess = async () => {
      calls += 1;
      mkdirSync(leaf, { recursive: true, mode: 0o700 });
      return { status: 0, json: { review_due: false }, clonePath: leaf, result: calls === 1 ? e.s2 : e.s1, cloneCreated: true };
    };
    await refusedLeavesHost(e, () => e.decide("stageApprove", 1), /did not cover the reviewed candidate/);
    expect(existsSync(leaf)).toBe(false);
    expect(await e.decide("stageApprove", 1)).toMatchObject({ state: "APPROVED", reviewedCandidate: e.s1 });
    expect(calls).toBe(2);
    expect(existsSync(leaf)).toBe(true);
  });

  test("F2/corr-R3-002: an invalid envelope from a timed-out gate's abandoned helper discards its leaf, and the retry approves", async () => {
    const e = fixture();
    const leaf = reviewClonePathFor(e.stateDir, "repo", e.chain, 1, 1);
    type ReviewResult = { status: number; stdout: string; stderr: string; timedOut: boolean };
    let release: (value: ReviewResult) => void = () => {};
    const hung = new Promise<ReviewResult>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const spawn: SpawnFn = async () => {
      calls += 1;
      if (calls === 1) return hung;
      return { status: 0, stdout: JSON.stringify({ review_due: false }), stderr: "", timedOut: false };
    };
    let kept: Promise<unknown> | undefined;
    (e.ctx as unknown as { stageReviewAssess?: unknown }).stageReviewAssess = (chainID: string, n: number) => {
      kept = reviewStageAtClone(e.ctx, { chainID, n }, { reviewSpawn: spawn });
      return kept;
    };
    (e.ctx as unknown as { stageReviewAssessTimeoutMs?: number }).stageReviewAssessTimeoutMs = 25;
    await expect(e.decide("stageApprove", 1)).rejects.toThrow(/stage review assessment failed/);
    // The gate abandoned the helper as the race loser: it is still running and the gate
    // will never observe its envelope, so the gate's own discard never runs.
    release({ status: 0, stdout: JSON.stringify({ risk: "medium" }), stderr: "", timedOut: false });
    // Settle the abandoned race loser DETERMINISTICALLY through the test-owned kept promise.
    await kept!.catch(() => {});
    const leafAfterSettling = existsSync(leaf);
    // The short limit is only for the first call: a loaded computer can need more than 25 ms for the retry.
    (e.ctx as unknown as { stageReviewAssessTimeoutMs?: number }).stageReviewAssessTimeoutMs = undefined;
    // The retry wins the SAME create-only leaf: a leftover surfaces as the EEXIST leaf
    // refusal, mapped by the gate to the one shared error.
    const retry = await e.decide("stageApprove", 1).then((out) => out as unknown, (error) => error as unknown);
    if ((retry as { state?: string }).state === undefined) {
      // RED: the abandoned call kept its leaf (the cause), and the retry is refused.
      expect(leafAfterSettling).toBe(true);
      expect((retry as Error).message).toBe(STAGE_ASSESS_FAILED);
    }
    expect(retry).toMatchObject({ state: "APPROVED", tier: "passive", reviewedCandidate: e.s1 });
    // corr-R3-002: the abandoned helper discarded the leaf for the gate that never observes it.
    expect(leafAfterSettling).toBe(false);
    expect(calls).toBe(2);
  });

  test("Q201 S10: a timed-out gate's late failure keeps a leaf that a later call reused", async () => {
    const e = fixture();
    const leaf = reviewClonePathFor(e.stateDir, "repo", e.chain, 1, 1);
    type ReviewResult = { status: number; stdout: string; stderr: string; timedOut: boolean };
    let release: (value: ReviewResult) => void = () => {};
    let spawned: () => void = () => {};
    const hung = new Promise<ReviewResult>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { spawned = resolve; });
    let kept: Promise<unknown> | undefined;
    (e.ctx as unknown as { stageReviewAssess?: unknown }).stageReviewAssess = (chainID: string, n: number) => {
      kept = reviewStageAtClone(e.ctx, { chainID, n }, { reviewSpawn: async () => { spawned(); return hung; } });
      return kept;
    };
    (e.ctx as unknown as { stageReviewAssessTimeoutMs?: number }).stageReviewAssessTimeoutMs = 25;
    await expect(e.decide("stageApprove", 1)).rejects.toThrow(STAGE_ASSESS_FAILED);
    await reached; // the clone is complete
    const reuse = await materializeReviewClone(
      { stateDir: e.stateDir, projectID: "repo", chainID: e.chain, stage: 1, baseline: e.base, result: e.s1 },
      { projects: e.ctx.config.projects },
    );
    expect(reuse.created).toBe(false);
    release({ status: 0, stdout: JSON.stringify({ review_due: true }), stderr: "", timedOut: false });
    await kept!.catch(() => {});
    expect(existsSync(leaf)).toBe(true);
  });

  test("F2/corr-R3-002: a gate refusal cannot remove a new reservation after the helper discarded its clone", async () => {
    const e = fixture();
    const leaf = reviewClonePathFor(e.stateDir, "repo", e.chain, 1, 1);
    const spawn: SpawnFn = async () => ({ status: 0, stdout: JSON.stringify({ risk: "medium" }), stderr: "", timedOut: false });
    let helperCloneCreated: boolean | undefined;
    (e.ctx as unknown as { stageReviewAssess?: unknown }).stageReviewAssess = async (chainID: string, n: number) => {
      const envelope = await reviewStageAtClone(e.ctx, { chainID, n }, { reviewSpawn: spawn });
      helperCloneCreated = envelope.cloneCreated;
      mkdirSync(leaf, { recursive: false, mode: 0o700 });
      return envelope;
    };

    await expect(e.decide("stageApprove", 1)).rejects.toThrow(STAGE_ASSESS_FAILED);
    expect(existsSync(leaf)).toBe(true);
    expect(helperCloneCreated).not.toBe(true);
  });

  test("an assessor that never settles is bounded and refused, never approved", async () => {
    const e = fixture();
    assess(e, () => new Promise(() => {}));
    (e.ctx as unknown as { stageReviewAssessTimeoutMs?: number }).stageReviewAssessTimeoutMs = 25;
    await expect(e.decide("stageApprove", 1)).rejects.toThrow(/stage review assessment failed/);
    expect((await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 1 })).stage.state).toBe("READY");
    expect(await history(e, 1)).toEqual([]);
  });

  test("stageApply refuses a legacy APPROVED event with no reviewed candidate and never touches the host", async () => {
    const e = fixture();
    const file = join(e.stateDir, "chains", `${e.chain}.decisions.json`);
    writeFileSync(file, JSON.stringify({
      events: [{ n: 1, event: "APPROVED", result: e.s1, at: new Date().toISOString(), by: { sessionID: "rev", agent: REVIEWER } }],
    }));
    await refusedLeavesHost(e, () => e.decide("stageApply", 1), /reviewed candidate/);
    expect((await history(e, 1)).map((event) => event.event)).toEqual(["APPROVED", "APPLYING", "APPLY_REFUSED"]);
    expect(existsSync(join(e.repo, "b.txt"))).toBe(false);
  });
});

describe("Q163: S16 untracked exemption against a real repository", () => {
  /** The divergence of the fixture's host against its base commit, SCOPED to `delta`. */
  const divergence = (e: Env, delta: string[]): Promise<string[]> =>
    hostDivergence(e.ctx, "w1", "repo", e.base, delta);
  /** The divergence on the STRICT path (no delta argument): nothing is exempt. */
  const strictDivergence = (e: Env): Promise<string[]> =>
    hostDivergence(e.ctx, "w1", "repo", e.base);
  /** The raw listing the exemption is built from (the fixture's own git, not the broker's). */
  const untracked = (e: Env): string[] =>
    git(e.repo, "ls-files", "-o", "--exclude-standard").split("\n").filter((line) => line.length > 0);
  /** Record every spawn the broker issues, so "which listing ran" is asserted structurally. */
  const spySpawns = (e: Env): string[][] => {
    const calls: string[][] = [];
    const original = e.ctx.git.spawn;
    e.ctx.git.spawn = async (argv: string[], opts?: Parameters<typeof original>[1]) => {
      calls.push(argv);
      return original(argv, opts);
    };
    return calls;
  };
  /** Wrap the real spawn so the untracked listing fails closed in one of three ways. */
  const breakListing = (e: Env, mode: "status" | "truncated" | "incomplete"): void => {
    const original = e.ctx.git.spawn;
    e.ctx.git.spawn = async (argv: string[], opts?: Parameters<typeof original>[1]) => {
      if (argv.includes("-o") && argv.includes("--exclude-standard")) {
        if (mode === "status") return { status: 128, stdout: "", stderr: "fatal: listing failed", timedOut: false };
        if (mode === "truncated") return { status: 0, stdout: "scratch.md\u0000", stderr: "", timedOut: false, outputTruncated: true };
        // Non-empty and unterminated: parseNulDelimitedPaths reports complete:false.
        return { status: 0, stdout: "scratch.md", stderr: "", timedOut: false };
      }
      return original(argv, opts);
    };
  };

  test("STRICT path (:369): the same untracked file IS divergence and no listing is read", async () => {
    const e = fixture();
    writeFileSync(join(e.repo, "scratch-notes.md"), "untracked\n");
    // Positive control for the exemption below: the file is genuinely untracked.
    expect(untracked(e)).toEqual(["scratch-notes.md"]);

    const strictCalls = spySpawns(e);
    // applyResult's path passes no delta, so nothing is exempt: pre-Q163
    // semantics exactly. This is the assertion that the feature did not widen
    // the free apply path.
    expect(await strictDivergence(e)).toEqual(["scratch-notes.md"]);
    // STRUCTURAL: the strict call issues no untracked listing at all. These three
    // spawns are the whole strict surface (`add -A`, `ls-files -s`, `ls-tree`),
    // so nothing could have produced an exemption decision.
    expect(strictCalls.map((argv) => argv.slice(argv[1] === "-c" ? 3 : 1).slice(0, 2).join(" "))).toEqual([
      "add -A",
      "ls-files -s",
      "ls-tree -r",
    ]);
    expect(strictCalls[2]).toEqual(["git", "ls-tree", "-r", "-z", e.base]);
    expect(strictCalls.some((argv) => argv.includes("-o"))).toBe(false);

    // Positive control for the vector being asserted: the SCOPED path on the
    // same host DOES spawn it, and exempts the same file.
    const scopedCalls = spySpawns(e);
    expect(await divergence(e, [])).toEqual([]);
    expect(scopedCalls.some((argv) => argv.includes("-o") && argv.includes("--exclude-standard"))).toBe(true);
  });

  test("AC2: a bit-identical untracked copy at a stage-written path still refuses", async () => {
    const e = fixture();
    await e.decide("stageApprove", 1);
    // EXACTLY the bytes the stage writes, so no content comparison could ever
    // excuse it: the refusal must come from the path, not from the diff.
    writeFileSync(join(e.repo, "b.txt"), "b\n");
    const before = hostFingerprint(e.repo);
    await expect(e.decide("stageApply", 1)).rejects.toThrow(/diverged/);
    expect((await history(e, 1)).map((x) => x.event)).toEqual(["APPROVED", "APPLYING", "APPLY_REFUSED"]);
    expect(hostFingerprint(e.repo)).toBe(before);
    // The error NAMES the path, so the owner can act on it.
    const shown = (await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 1 })).stage;
    expect(shown.history.at(-1).reason).toMatch(/b\.txt/);
    // Removing ONLY the obstruction lets the same approval apply.
    rmSync(join(e.repo, "b.txt"));
    expect((await e.decide("stageApply", 1)).state).toBe("APPLIED");
    expect(readFileSync(join(e.repo, "b.txt"), "utf8")).toBe("b\n");
  });

  test("AC3: a tracked edit, a tracked deletion and a staged addition outside the delta all refuse", async () => {
    // Each case: refuse, then restore, then apply — so the refusal is the
    // obstruction and not a broken fixture.
    const edit = fixture();
    await edit.decide("stageApprove", 1);
    writeFileSync(join(edit.repo, "a.txt"), "edited\n");
    await expect(edit.decide("stageApply", 1)).rejects.toThrow(/diverged/);
    writeFileSync(join(edit.repo, "a.txt"), "a\n");
    expect((await edit.decide("stageApply", 1)).state).toBe("APPLIED");

    const deletion = fixture();
    await deletion.decide("stageApprove", 1);
    rmSync(join(deletion.repo, "a.txt"));
    await expect(deletion.decide("stageApply", 1)).rejects.toThrow(/diverged/);
    // A tracked path the host no longer has is divergence, never an exemption.
    expect((await history(deletion, 1)).map((x) => x.event)).toEqual(["APPROVED", "APPLYING", "APPLY_REFUSED"]);
    writeFileSync(join(deletion.repo, "a.txt"), "a\n");
    expect((await deletion.decide("stageApply", 1)).state).toBe("APPLIED");

    // SPEC-PRE FINDING (the exemption's sharpest edge): a STAGED addition outside
    // the delta. `git add scratch.md` puts the path in the REAL index, so the
    // untracked listing never names it — it must be divergence, not exempt.
    const staged = fixture();
    await staged.decide("stageApprove", 1);
    writeFileSync(join(staged.repo, "scratch.md"), "staged, outside the delta\n");
    git(staged.repo, "add", "scratch.md");
    expect(untracked(staged)).toEqual([]); // the positive control: it is NOT in `-o`
    await expect(staged.decide("stageApply", 1)).rejects.toThrow(/diverged/);
    expect((await history(staged, 1)).map((x) => x.event)).toEqual(["APPROVED", "APPLYING", "APPLY_REFUSED"]);
    expect(existsSync(join(staged.repo, "b.txt"))).toBe(false);
    // Restore = unstage; the file stays untracked and is then genuinely exempt.
    git(staged.repo, "rm", "--cached", "-q", "scratch.md");
    expect((await staged.decide("stageApply", 1)).state).toBe("APPLIED");
    expect(readFileSync(join(staged.repo, "b.txt"), "utf8")).toBe("b\n");
  });

  test("AC4: two real stages — the applied file is untracked, and the next stage is scoped to its own delta", async () => {
    const e = fixture();
    await e.decide("stageApprove", 1);
    expect((await e.decide("stageApply", 1)).state).toBe("APPLIED");
    // POSITIVE CONTROL for the whole test: the apply wrote the working tree only.
    // b.txt is NOT in the real index (no `git add`, no commit), so `ls-files`
    // reports nothing for it and status calls it untracked. If apply had touched
    // the index this precondition would be false and the test vacuous.
    expect(git(e.repo, "ls-files", "b.txt")).toBe("");
    expect(git(e.repo, "status", "--porcelain=v1", "--untracked-files=all")).toBe("?? b.txt");

    // Stage 2 adds c.txt on top of stage 1 (a plain, non-S17 path). The commit is
    // built on a branch, which needs the working tree clear of the untracked
    // b.txt the apply just wrote: the file is restored byte-identical afterwards,
    // so the divergence checks below see exactly the post-apply host.
    rmSync(join(e.repo, "b.txt"));
    git(e.repo, "checkout", "-q", "-b", "plain2", e.s1);
    writeFileSync(join(e.repo, "c.txt"), "c\n");
    git(e.repo, "add", "-A");
    git(e.repo, "commit", "-q", "-m", "plain stage 2");
    const c = git(e.repo, "rev-parse", "HEAD");
    git(e.repo, "checkout", "-q", "main");
    writeFileSync(join(e.repo, "b.txt"), "b\n");
    git(e.repo, "update-ref", `${REF(e.chain)}/stage/2`, c);
    await e.decide("stageApprove", 2, { result: c });

    // (1) b.txt modified: still untracked, and it is NOT in stage 2's delta, so
    // the only reason it can refuse is stage 2's baseline (s1) holding it as a
    // tracked path — the exemption must not reach a tracked-at-baseline file.
    writeFileSync(join(e.repo, "b.txt"), "modified after stage 1\n");
    const before = hostFingerprint(e.repo);
    await expect(e.decide("stageApply", 2, { result: c })).rejects.toThrow(/diverged/);
    expect((await history(e, 2)).map((x) => x.event)).toContain("APPLY_REFUSED");
    expect(hostFingerprint(e.repo)).toBe(before);
    expect(existsSync(join(e.repo, "c.txt"))).toBe(false);

    // (2) b.txt deleted: a tracked path missing from the host is divergence too.
    rmSync(join(e.repo, "b.txt"));
    await expect(e.decide("stageApply", 2, { result: c })).rejects.toThrow(/diverged/);
    expect(existsSync(join(e.repo, "c.txt"))).toBe(false);

    // (3) restore the exact "b\n" the stage pinned, PLUS an unrelated untracked
    // scratch file. Both are outside stage 2's delta, so the exemption MACHINERY
    // must be active — mere containment ("nothing untracked at all") would not
    // prove it, because the scratch file has to be seen and excused.
    writeFileSync(join(e.repo, "b.txt"), "b\n");
    writeFileSync(join(e.repo, "scratch-notes.md"), "unrelated untracked\n");
    expect(untracked(e)).toEqual(["b.txt", "scratch-notes.md"]);
    expect((await e.decide("stageApply", 2, { result: c })).state).toBe("APPLIED");
    expect(readFileSync(join(e.repo, "c.txt"), "utf8")).toBe("c\n");
    // Still working-tree only after the second apply.
    expect(git(e.repo, "ls-files", "c.txt")).toBe("");
  });

  test("AC5-exemption: the listing reads the REAL index, pins the exclude rules and is byte-capped", async () => {
    const e = fixture();
    const seen: { argv: string[]; opts?: Parameters<Parameters<typeof hostDivergence>[0]["git"]["spawn"]>[1] }[] = [];
    const original = e.ctx.git.spawn;
    e.ctx.git.spawn = async (argv, opts) => {
      seen.push({ argv, opts });
      return original(argv, opts);
    };
    expect(await divergence(e, ["b.txt"])).toEqual([]);
    const listing = seen.find((s) => s.argv.includes("-o") && s.argv.includes("--exclude-standard"));
    expect(listing).toBeDefined();
    // POST-4 (pin-both-or-neither): the listing must NOT inherit the snapshot's
    // temp index, or it would report the just-staged files as "untracked" and
    // exempt precisely what the snapshot call staged.
    expect(listing?.opts?.env?.GIT_INDEX_FILE).toBeUndefined();
    expect(listing?.opts?.env?.GIT_DIR).toBe(join(e.repo, ".git"));
    // The cap is load-bearing: without it the spawn's default bound applies and an
    // over-cap listing is silently truncated instead of refused by outputTruncated.
    expect(listing?.opts?.maxOutputBytes).toBe(GIT_OUTPUT_MAX_BYTES);
    // The exclude-rule pins are on the listing AND on every snapshot spawn, so the
    // three can never resolve `.git/info/exclude` differently.
    expect(listing?.opts?.env?.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(listing?.opts?.env?.GIT_TERMINAL_PROMPT).toBe("0");
    for (const token of ["add", "-s", "ls-tree"]) {
      const spawn = seen.find((s) => s.argv.includes(token) && !s.argv.includes("-o"));
      expect(spawn, token).toBeDefined();
      expect(spawn?.opts?.env?.GIT_CONFIG_NOSYSTEM, token).toBe("1");
      expect(spawn?.opts?.env?.GIT_TERMINAL_PROMPT, token).toBe("0");
      expect(spawn?.opts?.env?.GIT_INDEX_FILE, token).toBeDefined();
    }
  });

  test("AC5-exemption: every untracked-listing read failure refuses the stage and keeps the host", async () => {
    for (const mode of ["status", "truncated", "incomplete"] as const) {
      const e = fixture();
      await e.decide("stageApprove", 1);
      breakListing(e, mode);
      const before = hostFingerprint(e.repo);
      // The listing is the ONLY exemption channel, so a partial answer must
      // never be read as "nothing is untracked": refuse instead.
      await expect(e.decide("stageApply", 1)).rejects.toThrow(/cannot list untracked host files/);
      expect(hostFingerprint(e.repo)).toBe(before);
      expect(existsSync(join(e.repo, "b.txt"))).toBe(false);
      // Recorded as a clean refusal, and the stage stays APPROVED so the owner
      // can retry once the host is fit to read.
      expect((await history(e, 1)).map((x) => x.event)).toEqual(["APPROVED", "APPLYING", "APPLY_REFUSED"]);
      expect((await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 1 })).stage.state).toBe("APPROVED");
    }
  });

  test("an ignored scratch file is neither untracked nor divergence", async () => {
    const e = fixture();
    mkdirSync(join(e.repo, ".git/info"), { recursive: true });
    writeFileSync(join(e.repo, ".git/info/exclude"), "ignored-scratch.log\n");
    writeFileSync(join(e.repo, "ignored-scratch.log"), "ignored\n");
    // The exclude rule is what removes it from the listing: with it the file is
    // invisible to `-o --exclude-standard`, so the exemption is not even needed.
    expect(untracked(e)).toEqual([]);
    expect(await divergence(e, [])).toEqual([]);
    // Positive control: the same file without the exclusion IS listed, so the
    // empty listing above is a property of the rule, not of the fixture.
    rmSync(join(e.repo, ".git/info/exclude"));
    expect(untracked(e)).toEqual(["ignored-scratch.log"]);
  });

  test("a tracked edit is divergence", async () => {
    const e = fixture();
    writeFileSync(join(e.repo, "a.txt"), "edited by the owner\n");
    // Not in `-o` (it is tracked), so no exemption can apply.
    expect(untracked(e)).toEqual([]);
    expect(await divergence(e, [])).toEqual(["a.txt"]);
  });

  test("an untracked file inside the delta is divergence, and the same file outside it is excused", async () => {
    const e = fixture();
    writeFileSync(join(e.repo, "b.txt"), "untracked at a stage-written path\n");
    expect(untracked(e)).toEqual(["b.txt"]);
    // The delta writes b.txt: `git apply` would land on top of an untracked file.
    expect(await divergence(e, ["b.txt"])).toEqual(["b.txt"]);
    // A delta that does not write it (the fix's normal case): excused.
    expect(await divergence(e, ["a.txt"])).toEqual([]);
    expect(await divergence(e, [])).toEqual([]);
  });

  /** Q166: pin Git's default C-quoting so the test does not depend on the machine's global config. */
  const quotePaths = (e: Env): void => {
    git(e.repo, "config", "core.quotePath", "true");
  };

  test("Q166: an unrelated untracked non-ASCII scratch file applies and is preserved byte-for-byte", async () => {
    const e = fixture();
    quotePaths(e);
    const scratch = "café.md";
    const bytes = Buffer.from("owner notes é\n", "utf8");
    writeFileSync(join(e.repo, scratch), bytes);
    // Positive control for the condition under test: line-oriented Git output
    // C-quotes this name, while the NUL-delimited listing keeps it raw.
    expect(git(e.repo, "ls-files", "-o", "--exclude-standard")).toBe('"caf\\303\\251.md"');
    expect(git(e.repo, "ls-files", "-o", "--exclude-standard", "-z")).toBe(`${scratch}\u0000`);
    await e.decide("stageApprove", 1);
    expect((await e.decide("stageApply", 1)).state).toBe("APPLIED");
    expect(readFileSync(join(e.repo, "b.txt"), "utf8")).toBe("b\n");
    expect(readFileSync(join(e.repo, scratch)).equals(bytes)).toBe(true);
  });

  test("Q166: a non-ASCII path the stage's delta writes still refuses (S16)", async () => {
    const e = fixture();
    quotePaths(e);
    const target = "ñandú.txt";
    // A stage whose B->C delta writes the non-ASCII path.
    git(e.repo, "checkout", "-q", "-b", "nonascii", e.base);
    writeFileSync(join(e.repo, target), "n\n");
    git(e.repo, "add", "-A");
    git(e.repo, "commit", "-q", "-m", "non-ASCII stage");
    const c = git(e.repo, "rev-parse", "HEAD");
    git(e.repo, "checkout", "-q", "main");
    git(e.repo, "update-ref", `${REF(e.chain)}/stage/1`, c);
    await e.decide("stageApprove", 1, { result: c });
    // The identical bytes the stage writes, untracked at that path.
    writeFileSync(join(e.repo, target), "n\n");
    expect(await divergence(e, [target])).toEqual([target]);
    const before = hostFingerprint(e.repo);
    await expect(e.decide("stageApply", 1, { result: c })).rejects.toThrow(/diverged/);
    expect((await history(e, 1)).map((x) => x.event)).toEqual(["APPROVED", "APPLYING", "APPLY_REFUSED"]);
    expect(hostFingerprint(e.repo)).toBe(before);
    // Removing ONLY the obstruction lets the same approval apply.
    rmSync(join(e.repo, target));
    expect((await e.decide("stageApply", 1, { result: c })).state).toBe("APPLIED");
    expect(readFileSync(join(e.repo, target), "utf8")).toBe("n\n");
  });

  test("a real `git rm --cached` plus a worktree edit is divergence, never exempt", async () => {
    const e = fixture();
    // The binding: a tracked change IS divergence. `rm --cached` removes the path
    // from the real index (so the listing calls it untracked) while the baseline
    // still tracks it: only baseline presence can tell them apart.
    git(e.repo, "rm", "--cached", "-q", "a.txt");
    writeFileSync(join(e.repo, "a.txt"), "edited after rm --cached\n");
    expect(untracked(e)).toEqual(["a.txt"]);
    // Positive control: a genuinely new file alongside it IS excused, so this
    // test cannot pass by exempting nothing at all.
    writeFileSync(join(e.repo, "scratch-notes.md"), "untracked\n");
    expect(await divergence(e, [])).toEqual(["a.txt"]);
    // Same result when the stage's own delta names a.txt: tracked presence, not
    // the delta, is what reports it.
    expect(await divergence(e, ["a.txt"])).toEqual(["a.txt"]);
  });

  test("a malformed or missing delta scope fails closed before any listing", async () => {
    const e = fixture();
    writeFileSync(join(e.repo, "scratch-notes.md"), "untracked\n");
    for (const bad of [["../escape.md"], ["/abs.md"], ["a\\b.md"], ["a\u0000b.md"], [""], [5 as unknown as string]]) {
      await expect(divergence(e, bad)).rejects.toThrow(/delta path/);
    }
    // Positive control: the safe delta does read the host and finds nothing.
    expect(await divergence(e, ["a.txt"])).toEqual([]);
  });

  test("a null delta scope fails closed as a StateError, never as a TypeError", async () => {
    const e = fixture();
    // `null` can only arrive through an untyped seam, but it must be refused by
    // the same guard as a malformed entry rather than crash on iteration.
    await expect(hostDivergence(e.ctx, "w1", "repo", e.base, null as unknown as string[])).rejects.toThrow(
      /delta path list is not an array/,
    );
    expect(await divergence(e, ["a.txt"])).toEqual([]); // positive control: the fixture still works
  });

  test("an operator-exported GIT_INDEX_FILE fails closed instead of exempting host-index files", async () => {
    const e = fixture();
    writeFileSync(join(e.repo, "scratch-notes.md"), "untracked\n");
    const saved = process.env.GIT_INDEX_FILE;
    process.env.GIT_INDEX_FILE = join(e.repo, ".git", "index");
    try {
      // Merge-mode child env cannot UNSET a key, so the guard must refuse
      // before the listing: an inherited real index would make every
      // host-index-tracked file look untracked and exempt.
      await expect(divergence(e, [])).rejects.toThrow(/GIT_INDEX_FILE is set in the broker environment/);
    } finally {
      if (saved === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = saved;
    }
    // Positive control: with the variable gone the same call succeeds.
    expect(await divergence(e, [])).toEqual([]);
  });

  test("stageApply refuses through the exported-GIT_INDEX_FILE guard and records the refusal", async () => {
    const e = fixture();
    await e.decide("stageApprove", 1);
    const before = hostFingerprint(e.repo);
    const saved = process.env.GIT_INDEX_FILE;
    process.env.GIT_INDEX_FILE = join(e.repo, ".git", "index");
    try {
      // Stage level, not just the helper: the refusal must come from the
      // exported variable (never a silent exemption) and must be recorded as a
      // clean APPLY_REFUSED, leaving the host untouched and the record
      // inspectable back at APPROVED.
      await expect(e.decide("stageApply", 1)).rejects.toThrow(/GIT_INDEX_FILE is set in the broker environment/);
    } finally {
      if (saved === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = saved;
    }
    expect(hostFingerprint(e.repo)).toBe(before);
    expect(existsSync(join(e.repo, "b.txt"))).toBe(false);
    expect((await history(e, 1)).map((x) => x.event)).toEqual(["APPROVED", "APPLYING", "APPLY_REFUSED"]);
    expect((await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 1 })).stage.state).toBe("APPROVED");
    // Positive control: with the variable restored, the same approval applies,
    // so the refusal above was the guard and not a broken fixture.
    expect((await e.decide("stageApply", 1)).state).toBe("APPLIED");
    expect(readFileSync(join(e.repo, "b.txt"), "utf8")).toBe("b\n");
  });
});

describe("existing behaviour is unchanged", () => {
  test("stageList and stageShow of an undecided stage report exactly what P2a reported", async () => {
    const e = fixture();
    const listed = await e.dispatch("stageList", "rev", { chainID: e.chain });
    expect(listed.stages).toEqual([
      { n: 1, sessionID: "w1", state: "READY", baseline: e.base, result: e.s1, changedPaths: ["b.txt"], touchesProtected: false },
      { n: 2, sessionID: "w2", state: "READY", baseline: e.s1, result: e.s2, changedPaths: ["broker/src/x.ts"], touchesProtected: true },
    ]);
    // O4: the two reads are admitted for the read-only orchestrator; its decision is still refused.
    expect((await e.dispatch("stageList", "orch", { chainID: e.chain })).stages).toHaveLength(2);
    expect((await e.dispatch("stageShow", "orch", { chainID: e.chain, n: 1 })).stage.n).toBe(1);
    await expect(e.dispatch("stageApprove", "orch", { chainID: e.chain, n: 1, result: e.s1 })).rejects.toThrow(/STAGE_REVIEW_ONLY/);
    // a comparable existing host mutation keeps its policy
    expect(authorizeHostDispatch(e.ctx, "gitCommit", "orch")).toBe("mutation");
    expect(() => authorizeHostDispatch(e.ctx, "gitCommit", "rev")).toThrow(PolicyError);
  });
});

describe("tools and permission fragments", () => {
  const ROOT = join(import.meta.dir, "../..");
  const specs = readFileSync(join(ROOT, "opencode/plugins/lib/tool-specs-host-ops.ts"), "utf8");
  const block = (tool: string) => specs.split(new RegExp(`\\n {2}${tool}: defineTool\\(\\{`))[1]?.split(/\n {2}host_[a-z_]+: defineTool/)[0] ?? "";
  const rule = (file: string, tool: string) => new RegExp(`^\\s*"${tool}":\\s*"(\\w+)"`, "m").exec(readFileSync(join(ROOT, file), "utf8"))?.[1];

  test("each decision tool asks the owner in code and calls only its own broker operation", () => {
    const calls = { host_stage_approve: "stageApprove", host_stage_reject: "stageReject", host_stage_apply: "stageApply" } as const;
    for (const tool of TOOLS) {
      const body = block(tool);
      expect(body, tool).toContain("ctx.ask(");
      expect(body).toContain(`"${calls[tool]}"`);
    }
    expect(block("host_stage_list")).not.toContain("ctx.ask("); // positive control: the scan tells ask from no-ask
  });

  test("both permission fragments deny the decision tools globally; the stage-review agent block enables them as ask", () => {
    for (const file of ["opencode/config-fragments/sandbox-permissions.jsonc", "opencode/plugins-v2/config-fragments/sandbox-permissions.jsonc"]) {
      for (const tool of TOOLS) expect([file, tool, rule(file, tool)]).toEqual([file, tool, "deny"]);
      expect(rule(file, "host_stage_list")).toBe("deny"); // positive control: the reader regex finds rules
    }
  });
});

describe("R3-001: a legacy approval is re-approved, never silently applied", () => {
  const decisionsFile = (e: Env) => join(e.stateDir, "chains", `${e.chain}.decisions.json`);
  /** Seed history exactly as an older broker left it: a legacy APPROVED carries no `reviewedCandidate` (never backfilled). */
  const seed = (e: Env, events: Array<Record<string, unknown>>) =>
    writeFileSync(decisionsFile(e), JSON.stringify({ events: events.map((event) => ({ at: new Date().toISOString(), by: { sessionID: "rev", agent: REVIEWER }, ...event })) }));
  const state = async (e: Env, n: number) => (await e.dispatch("stageShow", "rev", { chainID: e.chain, n })).stage.state;

  test("a legacy APPROVED is refused by apply, re-approved with a NEW assessed event, and then applies", async () => {
    const e = fixture();
    seed(e, [{ n: 1, event: "APPROVED", result: e.s1 }]);
    await refusedLeavesHost(e, () => e.decide("stageApply", 1), /reviewed candidate/);
    // the clean refusal is recorded and APPLY_REFUSED still decides as APPROVED
    expect((await history(e, 1)).map((x) => x.event)).toEqual(["APPROVED", "APPLYING", "APPLY_REFUSED"]);
    expect(await state(e, 1)).toBe("APPROVED");
    const out = await e.decide("stageApprove", 1);
    expect(out).toMatchObject({ state: "APPROVED", tier: "passive", reviewedCandidate: e.s1 });
    const events = await history(e, 1);
    expect(events.map((x) => x.event)).toEqual(["APPROVED", "APPLYING", "APPLY_REFUSED", "APPROVED"]);
    expect(events[0].reviewedCandidate).toBeUndefined(); // the legacy event is kept, never rewritten
    // the new event's byte-shape is a fresh approval's: exactly tier + reviewedCandidate added
    expect(Object.keys(events[3]).sort()).toEqual(["at", "by", "event", "n", "result", "reviewedCandidate", "tier"]);
    expect(events[3]).toMatchObject({ n: 1, result: e.s1, tier: "passive", reviewedCandidate: e.s1 });
    // the remedy is real: the same apply now proceeds
    expect((await e.decide("stageApply", 1)).state).toBe("APPLIED");
    expect(readFileSync(join(e.repo, "b.txt"), "utf8")).toBe("b\n");
  });

  test.each([
    ["a candidate-carrying APPROVED", (e: Env) => [{ n: 1, event: "APPROVED", result: e.s1, tier: "passive", reviewedCandidate: e.s1 }], /stage 1 is already APPROVED; only a READY stage can be approved/],
    ["a defined-but-different reviewedCandidate", (e: Env) => [{ n: 1, event: "APPROVED", result: e.s1, reviewedCandidate: e.s2 }], /stage 1 is already APPROVED/],
    ["an APPLY_REFUSED-only history (mints nothing)", (e: Env) => [{ n: 1, event: "APPLY_REFUSED", result: e.s1, reason: "refused" }], /stage 1 is already APPROVED/],
    ["REJECTED", (e: Env) => [{ n: 1, event: "REJECTED", result: e.s1, note: "split" }], /stage 1 is already REJECTED/],
    ["STALE", (e: Env) => [{ n: 1, event: "STALE", result: e.s1, reason: "later stage was rejected" }], /stage 1 is already STALE/],
    ["APPLIED", (e: Env) => [{ n: 1, event: "APPROVED", result: e.s1 }, { n: 1, event: "APPLIED", result: e.s1 }], /stage 1 is already APPLIED/],
    ["APPLYING", (e: Env) => [{ n: 1, event: "APPLYING", result: e.s1 }], /stage 1 is already APPLYING/],
  ] as const)("%s is refused with the unchanged error and appends nothing", async (_label, events, pattern) => {
    const e = fixture();
    seed(e, events(e));
    const before = readFileSync(decisionsFile(e));
    await refusedLeavesHost(e, () => e.decide("stageApprove", 1), pattern);
    expect(readFileSync(decisionsFile(e)).equals(before)).toBe(true);
  });

  test("a second approve after a fresh approval is refused: the newest APPROVED already bears the candidate", async () => {
    const e = fixture();
    expect((await e.decide("stageApprove", 1)).reviewedCandidate).toBe(e.s1);
    await refusedLeavesHost(e, () => e.decide("stageApprove", 1), /stage 1 is already APPROVED/);
    expect((await history(e, 1)).map((x) => x.event)).toEqual(["APPROVED"]);
  });

  test("the scan is (n, attempt)-scoped: attempt 1's legacy approval neither blocks nor re-opens attempt 2", async () => {
    const e = fixture();
    git(e.repo, "checkout", "-q", "-b", "again", e.base);
    writeFileSync(join(e.repo, "b2.txt"), "b2\n");
    git(e.repo, "add", "-A");
    git(e.repo, "commit", "-q", "-m", "stage 1 attempt 2");
    const s1b = git(e.repo, "rev-parse", "HEAD");
    git(e.repo, "checkout", "-q", "main");
    git(e.repo, "update-ref", `${REF(e.chain)}/stage/1.2`, s1b);
    e.ctx.store.touch("w1b", { projectID: "repo", state: "RESULT_READY", chain: { id: e.chain, n: 1, baseline: e.base, attempt: 2 } });
    seed(e, [{ n: 1, event: "APPROVED", result: e.s1 }]);
    // attempt 2 is READY: attempt 1's legacy approval does not block a fresh approval
    expect(await e.decide("stageApprove", 1, { result: s1b })).toMatchObject({ state: "APPROVED", reviewedCandidate: s1b });
    const events = await history(e, 1);
    expect(events.map((x) => x.event)).toEqual(["APPROVED", "APPROVED"]);
    expect(events[1]).toMatchObject({ attempt: 2, result: s1b, reviewedCandidate: s1b });
    // ...and attempt 1's legacy approval does not re-open attempt 2's candidate-carrying APPROVED
    await refusedLeavesHost(e, () => e.decide("stageApprove", 1, { result: s1b }), /stage 1 is already APPROVED/);
  });

  test("the append-time guard refuses a decision that landed during the assessment", async () => {
    const e = fixture();
    (e.ctx as unknown as { stageReviewAssess?: unknown }).stageReviewAssess = async (_chainID: string, n: number) => {
      seed(e, [{ n, event: "REJECTED", result: e.s1, note: "raced the approve" }]);
      return { status: 0, json: { review_due: false }, clonePath: "", result: e.s1 };
    };
    await expect(e.decide("stageApprove", 1)).rejects.toThrow(/stage 1 is already REJECTED; only a READY stage can be approved/);
    expect((await history(e, 1)).map((x) => x.event)).toEqual(["REJECTED"]);
  });

  test("a failed assessment during re-approval writes nothing: history stays byte-identical and APPROVED", async () => {
    const e = fixture();
    seed(e, [{ n: 1, event: "APPROVED", result: e.s1 }]);
    const before = readFileSync(decisionsFile(e));
    const host = hostFingerprint(e.repo);
    (e.ctx as unknown as { stageReviewAssess?: unknown }).stageReviewAssess = () => { throw new Error("assessor refused"); };
    await expect(e.decide("stageApprove", 1)).rejects.toThrow(/stage review assessment failed/);
    expect(readFileSync(decisionsFile(e)).equals(before)).toBe(true);
    expect(hostFingerprint(e.repo)).toBe(host);
    expect(await state(e, 1)).toBe("APPROVED");
  });
});

describe("Q201 S21: owner approval after a staged native review", () => {
  test("refused before the review, approved on the reviewed clone, refused on a new clone", async () => {
    const e = fixture();
    const leaf = reviewClonePathFor(e.stateDir, "repo", e.chain, 1, 1);
    const evidence = join(leaf, ".git", "gentle-ai", "acknowledged");
    // Provider stand-in: it knows a review only by the state in the repository it runs in.
    const reviewSpawn: SpawnFn = async (_argv, options) => {
      const reviewed = existsSync(join(options.cwd!, ".git", "gentle-ai", "acknowledged"));
      const json = { review_due: !reviewed, reason: reviewed ? "already_reviewed" : "high_risk" };
      return { status: 0, stdout: JSON.stringify(json), stderr: "", timedOut: false };
    };
    (e.ctx as unknown as { stageReviewAssess?: unknown }).stageReviewAssess = (chainID: string, n: number) =>
      reviewStageAtClone(e.ctx, { chainID, n }, { reviewSpawn });
    const review = async () => {
      await materializeReviewClone(
        { stateDir: e.stateDir, projectID: "repo", chainID: e.chain, stage: 1, baseline: e.base, result: e.s1 },
        { projects: e.ctx.config.projects },
      );
      mkdirSync(join(leaf, ".git", "gentle-ai"));
      writeFileSync(evidence, "");
    };

    await expect(e.decide("stageApprove", 1)).rejects.toThrow(STAGE_REVIEW_DUE);
    expect(STAGE_REVIEW_DUE).toContain("host_review_start with chainID and stage");
    await review();
    rmSync(leaf, { recursive: true });
    await expect(e.decide("stageApprove", 1)).rejects.toThrow(STAGE_REVIEW_DUE);
    await review();
    expect(await e.decide("stageApprove", 1)).toMatchObject({ state: "APPROVED", reviewedCandidate: e.s1 });
    expect(existsSync(evidence)).toBe(true);
  });
});

describe("stage apply writes the approved bytes", () => {
  const isPatch = (argv: readonly string[]) =>
    argv[1] === "diff" && argv.at(-1) === "." && !argv.some((a) => ["--raw", "--name-only", "--numstat", "--stat", "--binary"].includes(a));

  test.each([
    ["is not valid UTF-8", { stdoutLossy: true }],
    ["is truncated", { outputTruncated: true }],
  ])("refuses a patch that %s before a host write", async (_name, flags) => {
    const e = fixture();
    await e.decide("stageApprove", 1);
    const spawn = e.ctx.git.spawn;
    const calls: string[][] = [];
    e.ctx.git.spawn = async (argv, opts) => {
      calls.push([...argv]);
      const result = await spawn(argv, opts);
      return isPatch(argv) ? { ...result, ...flags } : result;
    };
    await refusedLeavesHost(e, () => e.decide("stageApply", 1), /diff generation failed for stage 1/);
    expect(calls.filter(isPatch)).toHaveLength(1);
    expect(calls.some((argv) => argv[1] === "apply")).toBe(false);
  });

  test("the patch ignores text conversion and external diff drivers", async () => {
    const e = fixture();
    await e.decide("stageApprove", 1);
    const spawn = e.ctx.git.spawn;
    const calls: string[][] = [];
    e.ctx.git.spawn = async (argv, opts) => {
      calls.push([...argv]);
      return spawn(argv, opts);
    };
    await e.decide("stageApply", 1);
    const [patch] = calls.filter(isPatch);
    expect(patch).toContain("--no-textconv");
    expect(patch).toContain("--no-ext-diff");
    expect(readFileSync(join(e.repo, "b.txt"), "utf8")).toBe("b\n");
  });
});

test("rawChangesBetween reads a name with a letter that is not ASCII", async () => {
  const e = fixture();
  git(e.repo, "checkout", "-q", "side");
  writeFileSync(join(e.repo, "café.md"), "x\n");
  git(e.repo, "add", "-A");
  git(e.repo, "commit", "-q", "-m", "name");
  const next = git(e.repo, "rev-parse", "HEAD");
  git(e.repo, "checkout", "-q", "main");
  expect(await rawChangesBetween(e.ctx, "repo", e.s2, next)).toMatchObject([{ path: "café.md", kind: "added" }]);
});

test("rawChangesBetween reads a name that git quotes", async () => {
  const e = fixture();
  const name = 'café "draft"\\\t\n\u0001.md';
  git(e.repo, "checkout", "-q", "side");
  writeFileSync(join(e.repo, name), "x\n");
  git(e.repo, "add", "-A");
  git(e.repo, "commit", "-q", "-m", "name");
  const next = git(e.repo, "rev-parse", "HEAD");
  git(e.repo, "checkout", "-q", "main");
  expect(await rawChangesBetween(e.ctx, "repo", e.s2, next)).toMatchObject([{ path: name, kind: "added" }]);
});

test("the divergence check reads the executable permission also with core.fileMode=false", async () => {
  const e = fixture();
  writeFileSync(join(e.repo, "run.sh"), "x\n");
  chmodSync(join(e.repo, "run.sh"), 0o755);
  git(e.repo, "add", "-A");
  git(e.repo, "commit", "-q", "-m", "executable");
  git(e.repo, "config", "core.fileMode", "false");
  expect(await hostDivergence(e.ctx, "w1", "repo", "HEAD")).toEqual([]);
  chmodSync(join(e.repo, "run.sh"), 0o644);
  expect(await hostDivergence(e.ctx, "w1", "repo", "HEAD")).toEqual(["run.sh"]);
});

test("the worktree snapshot and its reuse check read the executable permission and keep inherited settings", async () => {
  const e = fixture();
  const file = join(e.repo, "run.sh");
  writeFileSync(file, "x\n");
  chmodSync(file, 0o755);
  writeFileSync(join(e.repo, "private.txt"), "x\n");
  const excludes = join(e.repo, ".git", "inherited-excludes");
  writeFileSync(excludes, "private.txt\n");
  git(e.repo, "config", "core.fileMode", "false");
  const inherited = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.excludesFile", GIT_CONFIG_VALUE_0: excludes };
  const saved = Object.fromEntries(Object.keys(inherited).map((key) => [key, process.env[key]]));
  Object.assign(process.env, inherited);
  try {
    await runSnapshot(e.ctx, e.repo, "snap", join(e.repo, "..", "snap.bundle"), { worktree: true });
    const ref = "refs/opencode-sandbox/baseline/snap";
    expect(git(e.repo, "ls-tree", ref, "run.sh")).toStartWith("100755 ");
    expect(git(e.repo, "ls-tree", ref, "private.txt")).toBe("");
    const record = { sessionID: "snap", baselineRef: ref } as Parameters<typeof assertPinnedSnapshotCompatible>[2];
    await assertPinnedSnapshotCompatible(e.ctx, "repo", record, { worktree: true });
    chmodSync(file, 0o644);
    await expect(assertPinnedSnapshotCompatible(e.ctx, "repo", record, { worktree: true })).rejects.toThrow(/snapshot/);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("a snapshot refuses a tracked sign-in file by its content, and accepts an ignored one or a plain auth.json", async () => {
  const e = fixture();
  const snap = (id: string, selection: Parameters<typeof runSnapshot>[4]) =>
    runSnapshot(e.ctx, e.repo, id, join(e.repo, "..", `${id}.bundle`), selection);
  mkdirSync(join(e.repo, "locales"), { recursive: true });
  writeFileSync(join(e.repo, "locales", "auth.json"), '{"access": "Access denied", "type": "Type"}\n');
  await snap("plain", { worktree: true });
  mkdirSync(join(e.repo, "data", "opencode"), { recursive: true });
  writeFileSync(join(e.repo, "data", "opencode", "auth.json"), '{"p": {"type": "api", "key": "not-a-real-key"}}\n');
  await expect(snap("live", { worktree: true })).rejects.toThrow(/sign-in files.*data\/opencode\/auth\.json/);
  expect(existsSync(join(e.repo, "..", "live.bundle"))).toBe(false);
  git(e.repo, "add", "-A");
  git(e.repo, "commit", "-q", "-m", "tracked");
  await expect(snap("commit", { commit: git(e.repo, "rev-parse", "HEAD") })).rejects.toThrow(/sign-in files/);
  git(e.repo, "rm", "-q", "--cached", "data/opencode/auth.json");
  writeFileSync(join(e.repo, ".gitignore"), "/data/\n");
  await snap("ignored", { worktree: true });
});

test.each([
  ["writes nothing", false, /host unchanged/, "APPLY_REFUSED"],
  ["stops part-way", true, /PARTLY changed/, "APPLYING"],
])("a stage apply that %s says so, and only an unchanged host is a recorded refusal", async (_name, partial, says, last) => {
  const e = fixture();
  await e.decide("stageApprove", 1);
  const spawn = e.ctx.git.spawn;
  e.ctx.git.spawn = async (argv, opts) => {
    if (argv[1] !== "apply" || argv.includes("--check")) return spawn(argv, opts);
    if (partial) writeFileSync(join(e.repo, "b.txt"), "b\n");
    return { ...(await spawn(["git", "rev-parse", "HEAD"], opts)), status: 1, stderr: "error: unable to write file" };
  };
  await expect(e.decide("stageApply", 1)).rejects.toThrow(says);
  const { events } = JSON.parse(readFileSync(join(e.stateDir, "chains", `${e.chain}.decisions.json`), "utf8"));
  expect(events.at(-1).event).toBe(last);
});
