/**
 * Q173-A: broker-side owner-button consent (slice A).
 *
 * This file drives the REAL `buildReviewStartOp` handler over a real git
 * repository, the real consent store and a real SessionStore. Only the provider
 * runtime is a stub: the host permission prompt itself is slice B, and at the
 * broker boundary a missing internal approval is exactly what a rejected or
 * unavailable host assertion produces.
 *
 * Every negative arm carries a same-harness success control. Assertions cover
 * the typed result or refusal, provider START/grant/acknowledgement counts,
 * ownership writes and consent/audit bytes.
 */
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLineageOwner, recordLineageOwner } from "../src/advisor-lineages.ts";
import { defaultConfig } from "../src/config.ts";
import {
  ageOwnerApprovalStore,
  buildReviewAcknowledgeApprovedOp,
  buildReviewStartOp,
  buildReviewStatusOp,
  resetOwnerApprovalStore,
  type SddOpContext,
} from "../src/sdd-service.ts";
import { chainCreate } from "../src/staging-chain.ts";
import { reviewConsentList, reviewConsentRecord, reviewConsentRevoke } from "../src/review-consent.ts";
import { SddRuntimeExecutor, type SddRuntimeResult } from "../src/sdd-runtime.ts";
import type { OpContext } from "../src/service.ts";
import { SessionStore } from "../src/state.ts";
import type { BrokerRequestEnvelope } from "../src/types.ts";
import { ValidationError } from "../src/validation.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const OK_START: SddRuntimeResult = { status: 0, json: { lineage_id: "review-lineage1" }, stderr: "" };
const BASE = "main";
const DIGEST = `sha256:${"c".repeat(64)}`;

interface CandidateEvidence {
  target: string;
  targetEvidence: string;
  candidateTree: string;
  baseToken: string;
}

interface RuntimeStub {
  reviewStart?: (payload: Record<string, unknown>) => Promise<SddRuntimeResult>;
  reviewStatus?: (payload: Record<string, unknown>) => Promise<SddRuntimeResult>;
  reviewAcknowledgeApproved?: (payload: Record<string, unknown>) => Promise<SddRuntimeResult>;
  reviewStartCandidate?: (payload: Record<string, unknown>) => Promise<CandidateEvidence>;
}

interface Harness {
  base: string;
  repo: string;
  other: string;
  stateDir: string;
  /** HEAD of the throwaway repository at harness creation. */
  tip: string;
  store: SessionStore;
  ctx: OpContext;
  sddCtx: SddOpContext;
  calls: Record<string, unknown>[];
  ackCalls: Record<string, unknown>[];
  dispatch: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  dispatchAs: (sessionID: string, payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  dispatchRaw: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** Replace the provider-negotiation stand-in after the harness exists. */
  setReviewStartCandidate: (fn: RuntimeStub["reviewStartCandidate"]) => void;
}

/** Real git seam: executes the broker's argv vectors against the fixture repo. */
const spawnRealGit: OpContext["git"]["spawn"] = async (argv, opts) => {
  const [binary, ...args] = argv;
  const result = spawnSync(binary!, args, {
    cwd: opts?.cwd ?? process.cwd(),
    encoding: "utf8",
    env: { ...process.env, ...(opts?.env ?? {}) },
  });
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "", timedOut: false };
};

function gitIn(dir: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "q173-test",
      GIT_AUTHOR_EMAIL: "q173-test@example.invalid",
      GIT_COMMITTER_NAME: "q173-test",
      GIT_COMMITTER_EMAIL: "q173-test@example.invalid",
    },
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function gitTip(dir: string): string {
  const head = gitIn(dir, ["rev-parse", "--verify", "HEAD"]);
  expect(head.status).toBe(0);
  return head.stdout.trim();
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

const req = (operation: string, sessionID: string, payload: Record<string, unknown>): BrokerRequestEnvelope =>
  ({ version: 1, id: `${operation}-${sessionID}`, operation, sessionID, payload }) as BrokerRequestEnvelope;

function harness(overrides: RuntimeStub = {}): Harness {
  const base = mkdtempSync(join(tmpdir(), "q173-owner-consent-"));
  roots.push(base);
  const repo = join(base, "repo");
  const other = join(base, "other");
  const stateDir = join(base, "state");
  for (const dir of [repo, other, stateDir]) mkdirSync(dir, { recursive: true });
  const tip = initRepo(repo);
  const store = new SessionStore(stateDir);
  const ctx = {
    config: defaultConfig({ stateDir, projects: [{ id: "repo", path: repo }, { id: "other", path: other }] }),
    store,
    git: { spawn: spawnRealGit, runnerMode: "real" as const },
  } as unknown as OpContext;
  store.touch("orch", { agent: "gentle-orchestrator" });
  const calls: Record<string, unknown>[] = [];
  const ackCalls: Record<string, unknown>[] = [];
  /**
   * Stand-in for the provider's read-only STATUS/next-transition negotiation:
   * the evidence digests the exact bytes git reports for the requested
   * projection, so mutating the workspace or the index changes it while HEAD
   * stays put. The real broker code reads the same shape from the provider.
   */
  const candidateFor = (payload: Record<string, unknown>): CandidateEvidence => {
    const projection = payload.projection === "staged" ? "staged" : "workspace";
    const head = gitTip(repo);
    const tree = gitIn(repo, ["rev-parse", "--verify", "HEAD^{tree}"]).stdout.trim();
    const baseRef = typeof payload.baseRef === "string" ? payload.baseRef : "HEAD";
    const base = gitIn(repo, ["rev-parse", "--verify", `${baseRef}^{commit}`]).stdout.trim();
    const diff =
      payload.committedOnly === true
        ? gitIn(repo, ["diff", "--binary", base, head])
        : projection === "staged"
          ? gitIn(repo, ["diff", "--cached", "--binary", base])
          : gitIn(repo, ["diff", "--binary", base]);
    const digest = createHash("sha256").update(diff.stdout).digest("hex");
    return {
      target: typeof payload.target === "string" ? payload.target : `target-${tree}`,
      targetEvidence:
        typeof payload.targetEvidence === "string"
          ? payload.targetEvidence
          : `v1:base-diff:${projection}:${baseRef}:${tree}:sha256:${digest}`,
      candidateTree: tree,
      baseToken: baseRef,
    };
  };
  const sddCtx = {
    ...ctx,
    sddRuntime: {
      reviewStart: async (payload: Record<string, unknown>) => {
        calls.push(payload);
        return (overrides.reviewStart ?? (async () => OK_START))(payload);
      },
      reviewStatus: overrides.reviewStatus ?? (async () => ({ status: 0, json: {}, stderr: "" })),
      reviewAcknowledgeApproved: async (payload: Record<string, unknown>) => {
        ackCalls.push(payload);
        return (overrides.reviewAcknowledgeApproved ?? (async () => OK_START))(payload);
      },
      reviewStartCandidate: async (payload: Record<string, unknown>) =>
        (overrides.reviewStartCandidate ?? (async (value: Record<string, unknown>) => candidateFor(value)))(payload),
    },
  } as unknown as SddOpContext;
  const dispatchAs = (sessionID: string, payload: Record<string, unknown>) =>
    buildReviewStartOp(sddCtx)(req("reviewStart", sessionID, { baseRef: BASE, ...payload })) as Promise<
      Record<string, unknown>
    >;
  return {
    base,
    repo,
    other,
    stateDir,
    tip,
    store,
    ctx,
    sddCtx,
    calls,
    ackCalls,
    dispatch: (payload) => dispatchAs("orch", payload),
    dispatchAs,
    dispatchRaw: (payload) =>
      buildReviewStartOp(sddCtx)(req("reviewStart", "orch", payload)) as Promise<Record<string, unknown>>,
    setReviewStartCandidate: (fn) => {
      (sddCtx.sddRuntime as unknown as Record<string, unknown>).reviewStartCandidate = fn;
    },
  };
}

const consentFile = (h: Harness) => join(h.stateDir, "review-consent", "repo.json");
const startPayload = (h: Harness, extra: Record<string, unknown> = {}) => ({ projectDir: h.repo, ...extra });
const recordLabel = (h: Harness, labels: string[], now?: Date) =>
  reviewConsentRecord(h.ctx, "repo", {
    labels,
    note: "owner confirmed the day's review",
    ...(now === undefined ? {} : { now }),
  });
const recordCommit = (h: Harness, sha: string, labels: string[] = ["change-a"]) =>
  reviewConsentRecord(h.ctx, "repo", {
    labels,
    note: "owner confirmed the direct commit",
    candidate: { kind: "commit", sha },
  });
const chainWith = (h: Harness, projectID: string, label?: string) =>
  chainCreate(h.ctx, { projectID, lane: "feature", ...(label === undefined ? {} : { label }) });

async function refusalOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the review start to be refused");
}

// ---------------------------------------------------------------------------
// R1 — raw model consent has no authority
// ---------------------------------------------------------------------------

test("R1: raw model consent without internal approval returns owner_consent_required and never starts", async () => {
  const h = harness();
  const result = await h.dispatch(startPayload(h, { consent: "granted" }));
  expect(result.kind).toBe("owner_consent_required");
  expect(result.code).toBe("CONSENT_OWNER_REQUIRED");
  expect(typeof result.approvalID).toBe("string");
  expect(result.approvalContext).toMatchObject({
    projectID: "repo",
    projectRoot: h.repo,
    baseRef: BASE,
    baseCommit: h.tip,
    candidate: { kind: "commit", sha: h.tip },
    committedOnly: false,
    workspaceOverlay: false,
    sessionID: "orch",
    agent: "gentle-orchestrator",
  });
  // No provider START/grant/acknowledgement, no consent audit, no ownership.
  expect(h.calls).toHaveLength(0);
  expect(h.ackCalls).toHaveLength(0);
  expect(existsSync(consentFile(h))).toBe(false);
  expect(readLineageOwnerAbsent(h)).toBe(true);
});

function readLineageOwnerAbsent(h: Harness): boolean {
  return !existsSync(join(h.stateDir, "advisor", "repo", "external-lineages"));
}

test("R1: forged, extra or malformed internal approval fields cannot mint evidence", async () => {
  const h = harness();
  const forged = "0".repeat(32);
  await expect(h.dispatch(startPayload(h, { hostApproval: { approvalID: forged } }))).rejects.toThrow(
    /CONSENT_APPROVAL_INVALID/,
  );
  await expect(
    h.dispatch(startPayload(h, { hostApproval: { approvalID: forged, extra: "granted" } })),
  ).rejects.toThrow(/CONSENT_APPROVAL_INVALID/);
  await expect(h.dispatch(startPayload(h, { hostApproval: "granted" }))).rejects.toThrow(/CONSENT_APPROVAL_INVALID/);
  await expect(h.dispatch(startPayload(h, { hostApproval: { approvalID: "" } }))).rejects.toThrow(
    /CONSENT_APPROVAL_INVALID/,
  );
  // Direct execution bypasses the model schema, not the broker payload allowlist.
  await expect(h.dispatch(startPayload(h, { approvalID: forged }))).rejects.toThrow(ValidationError);
  expect(h.calls).toHaveLength(0);
  expect(existsSync(consentFile(h))).toBe(false);
});

test("R1 positive control: resubmitting the returned approvalID starts exactly once with broker-selected granted", async () => {
  const h = harness();
  const pending = await h.dispatch(
    startPayload(h, {
      consent: "declined",
      target: "target-1",
      targetEvidence: "provider-issued-token",
      projection: "workspace",
      lenses: "risk,reliability",
      lensesReason: "one review",
    }),
  );
  expect(pending.kind).toBe("owner_consent_required");
  expect(h.calls).toHaveLength(0);

  const started = await h.dispatch(
    startPayload(h, {
      consent: "granted",
      target: "target-1",
      targetEvidence: "provider-issued-token",
      projection: "workspace",
      lenses: "risk,reliability",
      lensesReason: "one review",
      hostApproval: { approvalID: pending.approvalID },
    }),
  );
  expect(started.status).toBe(0);
  expect(h.calls).toHaveLength(1);
  expect(h.calls[0]).toMatchObject({
    consent: "granted",
    target: "target-1",
    targetEvidence: "provider-issued-token",
    projection: "workspace",
    baseRef: BASE,
  });
  expect(h.calls[0]).not.toHaveProperty("hostApproval");
});

// ---------------------------------------------------------------------------
// R4 — a valid Q162 pre-approval still funds the start with no owner prompt
// ---------------------------------------------------------------------------

test("R4: a valid direct commit record starts once with RESERVED + CONSUMED and no owner prompt", async () => {
  const h = harness();
  recordCommit(h, h.tip);
  const started = await h.dispatch(startPayload(h, { committedOnly: true }));
  expect(started.status).toBe(0);
  expect(h.calls).toHaveLength(1);
  expect(h.calls[0]).toMatchObject({ consent: "granted", committedOnly: true, pinnedHead: h.tip });
  const [record] = reviewConsentList(h.ctx, "repo").records;
  expect(record!.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUMED"]);
  expect(record!.candidate).toEqual({ kind: "commit", sha: h.tip });

  // The same fixture with no remaining pre-approval now needs the owner button:
  // the proof that the funded arm never created or consulted a prompt.
  const next = await h.dispatch(startPayload(h, { committedOnly: true }));
  expect(next.kind).toBe("owner_consent_required");
});

test("R4: a labelled chain record starts once with broker-selected granted", async () => {
  const h = harness();
  recordLabel(h, ["change-a"]);
  const chain = chainWith(h, "repo", "change-a");
  const started = await h.dispatch(startPayload(h, { chainID: chain.id }));
  expect(started.status).toBe(0);
  expect(h.calls).toHaveLength(1);
  expect(h.calls[0]).toMatchObject({ consent: "granted" });
  expect(h.calls[0]).not.toHaveProperty("chainID");
  expect(reviewConsentList(h.ctx, "repo").records[0]!.events.map((event) => event.event)).toEqual([
    "RECORDED",
    "RESERVED",
    "CONSUMED",
  ]);
});

// ---------------------------------------------------------------------------
// R5 — one-call approval evidence: no reuse, exact binding, at-most-once
// ---------------------------------------------------------------------------

test("R5: a provider failure ends the approval's utility; a fresh approval is required", async () => {
  let fail = true;
  const h = harness({
    reviewStart: async () => {
      if (fail) throw new Error("provider down");
      return OK_START;
    },
  });
  const pending = await h.dispatch(startPayload(h, { target: "target-1" }));
  expect(pending.kind).toBe("owner_consent_required");
  const approved = startPayload(h, { target: "target-1", hostApproval: { approvalID: pending.approvalID } });

  await expect(h.dispatch(approved)).rejects.toThrow(/provider down/);
  expect(h.calls).toHaveLength(1);

  // The consumed ID is never restored by the failure: no auto-resend, no retry.
  await expect(h.dispatch(approved)).rejects.toThrow(/CONSENT_APPROVAL_INVALID|CONSENT_APPROVAL_STALE/);
  expect(h.calls).toHaveLength(1);

  // A later invocation starts over with a fresh ID and a fresh owner assertion.
  const fresh = await h.dispatch(startPayload(h, { target: "target-1" }));
  expect(fresh.kind).toBe("owner_consent_required");
  expect(fresh.approvalID).not.toBe(pending.approvalID);
  fail = false;
  const started = await h.dispatch(
    startPayload(h, { target: "target-1", hostApproval: { approvalID: fresh.approvalID } }),
  );
  expect(started.status).toBe(0);
  expect(h.calls).toHaveLength(2);
});

test("R5: a deferred concurrent duplicate dispatches at most once", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered: () => void = () => {};
  const insideProvider = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const h = harness({
    reviewStart: async () => {
      entered();
      await gate;
      return OK_START;
    },
  });
  const pending = await h.dispatch(startPayload(h));
  const approved = startPayload(h, { hostApproval: { approvalID: pending.approvalID } });

  const first = h.dispatch(approved);
  await insideProvider;
  const duplicate = await h.dispatch(approved).then(
    () => null,
    (error: unknown) => error,
  );
  expect(duplicate).toBeInstanceOf(ValidationError);
  expect((duplicate as Error).message).toMatch(/CONSENT_APPROVAL_INVALID|CONSENT_APPROVAL_STALE/);
  expect(h.calls).toHaveLength(1);

  release();
  await first;
  expect(h.calls).toHaveLength(1);
});

test("R5: wrong session refuses without spending the owner's approval", async () => {
  const h = harness();
  h.store.touch("other-orch", { agent: "gentle-orchestrator" });
  const pending = await h.dispatch(startPayload(h));
  const error = await refusalOf(
    h.dispatchAs("other-orch", startPayload(h, { hostApproval: { approvalID: pending.approvalID } })),
  );
  expect(error).toBeInstanceOf(ValidationError);
  expect((error as Error).message).toMatch(/CONSENT_APPROVAL_INVALID/);
  expect(h.calls).toHaveLength(0);

  // Positive control: the originating session can still use it.
  const started = await h.dispatch(startPayload(h, { hostApproval: { approvalID: pending.approvalID } }));
  expect(started.status).toBe(0);
  expect(h.calls).toHaveLength(1);
});

test("R5: changed arguments or a moved candidate make the ID stale", async () => {
  const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ["target", {}, { target: "target-1" }],
    ["targetEvidence", {}, { targetEvidence: "provider-issued-token" }],
    ["projection", {}, { projection: "staged" }],
    ["untracked scope", {}, { untrackedScope: "exclude", expectedUntrackedInventory: DIGEST }],
    ["base", {}, { baseRef: "HEAD" }],
    ["committedOnly", {}, { committedOnly: true }],
  ];
  for (const [name, initial, changed] of cases) {
    const h = harness();
    const pending = await h.dispatch(startPayload(h, initial));
    expect(pending.kind, name).toBe("owner_consent_required");
    const error = await refusalOf(
      h.dispatch(startPayload(h, { ...changed, hostApproval: { approvalID: pending.approvalID } })),
    );
    expect((error as Error).message, name).toMatch(/CONSENT_APPROVAL_STALE/);
    expect(h.calls, name).toHaveLength(0);
  }

  // Candidate movement is its own identity axis.
  const moved = harness();
  const pending = await moved.dispatch(startPayload(moved));
  writeFileSync(join(moved.repo, "src", "a.txt"), "moved after the owner prompt\n");
  commitAll(moved.repo, "moved after the owner prompt");
  const error = await refusalOf(
    moved.dispatch(startPayload(moved, { hostApproval: { approvalID: pending.approvalID } })),
  );
  expect((error as Error).message).toMatch(/CONSENT_APPROVAL_STALE/);
  expect(moved.calls).toHaveLength(0);
});

test("R5: refusal-side consent audit is unchanged", async () => {
  const h = harness();
  recordLabel(h, ["change-a"]);
  const chain = chainWith(h, "repo");
  const before = readFileSync(consentFile(h), "utf8");
  const error = await refusalOf(h.dispatch(startPayload(h, { chainID: chain.id })));
  expect((error as Error).message).toMatch(/CONSENT_START_REFUSED/);
  expect(readFileSync(consentFile(h), "utf8")).toBe(before);
  expect(h.calls).toHaveLength(0);
});

test("R5: expired and restart-invalidated approvals refuse without a provider call", async () => {
  const expired = harness();
  const expiredPending = await expired.dispatch(startPayload(expired));
  ageOwnerApprovalStore(10 * 60 * 1000 + 1);
  const stale = await refusalOf(
    expired.dispatch(startPayload(expired, { hostApproval: { approvalID: expiredPending.approvalID } })),
  );
  expect((stale as Error).message).toMatch(/CONSENT_APPROVAL_STALE/);
  expect(expired.calls).toHaveLength(0);

  const restarted = harness();
  const restartPending = await restarted.dispatch(startPayload(restarted));
  resetOwnerApprovalStore();
  const invalid = await refusalOf(
    restarted.dispatch(startPayload(restarted, { hostApproval: { approvalID: restartPending.approvalID } })),
  );
  expect((invalid as Error).message).toMatch(/CONSENT_APPROVAL_INVALID/);
  expect(restarted.calls).toHaveLength(0);
});

// ---------------------------------------------------------------------------
// R6 — chain and candidate hard refusals never become an owner prompt
// ---------------------------------------------------------------------------

test("R6: unlabelled, foreign and unknown chains are typed refusals with zero provider calls", async () => {
  for (const make of [
    (h: Harness) => chainWith(h, "repo"),
    (h: Harness) => chainWith(h, "other", "change-a"),
    () => ({ id: "c000000000000" }),
  ]) {
    const h = harness();
    recordLabel(h, ["change-a"]);
    const chain = make(h);
    const error = await refusalOf(h.dispatch(startPayload(h, { chainID: chain.id, consent: "granted" })));
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as Error).message).toMatch(/CONSENT_START_REFUSED/);
    expect(h.calls).toHaveLength(0);
    expect(existsSync(consentFile(h)) ? reviewConsentList(h.ctx, "repo").records[0]!.events : []).toHaveLength(
      existsSync(consentFile(h)) ? 1 : 0,
    );
  }
});

test("R6: revoked and expired chain records refuse with zero provider calls", async () => {
  const revoked = harness();
  recordLabel(revoked, ["change-a"]);
  const revokedChain = chainWith(revoked, "repo", "change-a");
  reviewConsentRevoke(revoked.ctx, "repo", { labels: ["change-a"], note: "scope revised" });
  let error = await refusalOf(revoked.dispatch(startPayload(revoked, { chainID: revokedChain.id })));
  expect((error as Error).message).toMatch(/CONSENT_START_REFUSED/);
  expect(revoked.calls).toHaveLength(0);

  const expired = harness();
  recordLabel(expired, ["change-a"], new Date(Date.now() - 24 * 60 * 60 * 1000));
  const expiredChain = chainWith(expired, "repo", "change-a");
  error = await refusalOf(expired.dispatch(startPayload(expired, { chainID: expiredChain.id })));
  expect((error as Error).message).toMatch(/CONSENT_START_REFUSED/);
  expect(expired.calls).toHaveLength(0);

  // Positive control: an active record on the same fixture starts once.
  const live = harness();
  recordLabel(live, ["change-a"]);
  const liveChain = chainWith(live, "repo", "change-a");
  await live.dispatch(startPayload(live, { chainID: liveChain.id }));
  expect(live.calls).toHaveLength(1);
});

test("R6: a moved pinned HEAD burns the reservation and refuses; it never prompts or starts", async () => {
  const h = harness();
  recordCommit(h, h.tip);
  const original = h.ctx.git.spawn;
  let heads = 0;
  h.ctx.git.spawn = async (argv, opts) => {
    if (argv[0] === "git" && argv.includes("HEAD^{commit}")) {
      heads += 1;
      if (heads === 2) {
        writeFileSync(join(h.repo, "src", "a.txt"), "moved before dispatch\n");
        commitAll(h.repo, "moved before dispatch");
      }
    }
    return original(argv, opts);
  };
  const error = await refusalOf(h.dispatch(startPayload(h, { committedOnly: true })));
  expect((error as Error).message).toMatch(/CONSENT_START_REFUSED/);
  expect(h.calls).toHaveLength(0);
  const [record] = reviewConsentList(h.ctx, "repo").records;
  expect(record!.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUME_FAILED"]);
  expect(record!.consumedAt).toBeDefined();

  // Positive control: the same seam that does not move the tip starts once.
  const steady = harness();
  recordCommit(steady, steady.tip);
  const started = await steady.dispatch(startPayload(steady, { committedOnly: true }));
  expect(started.status).toBe(0);
  expect(steady.calls).toHaveLength(1);
});

// ---------------------------------------------------------------------------
// R8 — read-only STATUS and bound acknowledgement are not grant channels
// ---------------------------------------------------------------------------

test("R8: read-only STATUS and a bound acknowledgement never create owner consent", async () => {
  const h = harness({
    reviewStatus: async () => ({
      status: 0,
      json: { next_transition: { collect: { arguments: [{ name: "expected-revision", value: "sha256:" + "a".repeat(64) }] } } },
      stderr: "",
    }),
    reviewAcknowledgeApproved: async () => ({ status: 0, json: { action: "acknowledged" }, stderr: "" }),
  });
  recordLineageOwner(h.ctx, "repo", "review-lineage1", "orch", "gentle-orchestrator");

  const status = (await buildReviewStatusOp(h.sddCtx)(req("reviewStatus", "orch", { projectDir: h.repo }))) as SddRuntimeResult;
  expect(status.status).toBe(0);

  const acknowledged = (await buildReviewAcknowledgeApprovedOp(h.sddCtx)(
    req("reviewAcknowledgeApproved", "orch", {
      projectDir: h.repo,
      lineage: "review-lineage1",
      target: "target-1",
      expectedRevision: "sha256:" + "a".repeat(64),
      token: "auth-token",
    }),
  )) as SddRuntimeResult;
  expect(acknowledged.status).toBe(0);
  expect(h.ackCalls).toHaveLength(1);
  expect(existsSync(consentFile(h))).toBe(false);

  // Neither call becomes a start: the same fixture still needs the owner button.
  const pending = await h.dispatch(startPayload(h));
  expect(pending.kind).toBe("owner_consent_required");
  expect(h.calls).toHaveLength(0);
});

// ---------------------------------------------------------------------------
// R9 — cycle-1 hardening: start-kind binding, terminal audit, consume-regardless
// ---------------------------------------------------------------------------

test("F01: an approval for one start kind cannot fund the other (externalLenses is bound)", async () => {
  const h = harness();
  const pending = await h.dispatch(startPayload(h, { lenses: "risk", lensesReason: "one review" }));
  expect(pending.kind).toBe("owner_consent_required");
  const context = pending.approvalContext as {
    externalLenses: boolean;
    startArgs: Record<string, unknown>;
  };
  expect(context.externalLenses).toBe(false);
  expect(context.startArgs.externalLenses).toBeUndefined();

  // Adding the broker-side start kind AFTER the owner answered is a scope change.
  const widened = await refusalOf(
    h.dispatch(
      startPayload(h, {
        lenses: "risk",
        lensesReason: "one review",
        externalLenses: true,
        hostApproval: { approvalID: pending.approvalID },
      }),
    ),
  );
  expect(widened).toBeInstanceOf(ValidationError);
  expect((widened as Error).message).toMatch(/CONSENT_APPROVAL_STALE/);
  expect(h.calls).toHaveLength(0);

  // The burn stands: the same ID cannot be replayed without the flag either.
  const replay = await refusalOf(
    h.dispatch(
      startPayload(h, {
        lenses: "risk",
        lensesReason: "one review",
        hostApproval: { approvalID: pending.approvalID },
      }),
    ),
  );
  expect((replay as Error).message).toMatch(/CONSENT_APPROVAL_INVALID|CONSENT_APPROVAL_STALE/);
  expect(h.calls).toHaveLength(0);

  // An agentless external-lens start is never prompted and never funded: the
  // refusal does not depend on whether an approval was consumed.
  const noChannel = await refusalOf(h.dispatch(startPayload(h, { externalLenses: true, consent: "relay" })));
  expect(noChannel).toBeInstanceOf(ValidationError);
  expect((noChannel as Error).message).toMatch(/CONSENT_START_REFUSED/);
  expect(h.calls).toHaveLength(0);

  // Success control on the same harness: a no-lens approval still starts once,
  // with broker-selected consent, and the broker-side flag never reaches argv.
  const fresh = await h.dispatch(startPayload(h, { lenses: "risk", lensesReason: "one review" }));
  expect(fresh.kind).toBe("owner_consent_required");
  const started = await h.dispatch(
    startPayload(h, {
      lenses: "risk",
      lensesReason: "one review",
      hostApproval: { approvalID: fresh.approvalID },
    }),
  );
  expect(started.status).toBe(0);
  expect(h.calls).toHaveLength(1);
  expect(h.calls[0]).toMatchObject({ consent: "granted", lenses: "risk", lensesReason: "one review" });
  expect(h.calls[0]).not.toHaveProperty("externalLenses");
});

test("F2: an unrecognized ID is refused before a funded reservation is made", async () => {
  const h = harness();
  recordCommit(h, h.tip);
  const error = await refusalOf(
    h.dispatch(startPayload(h, { committedOnly: true, hostApproval: { approvalID: "0".repeat(32) } })),
  );
  expect(error).toBeInstanceOf(ValidationError);
  expect((error as Error).message).toMatch(/CONSENT_APPROVAL_INVALID/);
  expect(h.calls).toHaveLength(0);
  const [record] = reviewConsentList(h.ctx, "repo").records;
  // No reservation existed for the refused attempt, so there is nothing to burn.
  expect(record!.events.map((event) => event.event)).toEqual(["RECORDED"]);

  // Success control on the same fixture: the untouched record still funds one start.
  const started = await h.dispatch(startPayload(h, { committedOnly: true }));
  expect(started.status).toBe(0);
  expect(h.calls).toHaveLength(1);
  expect(reviewConsentList(h.ctx, "repo").records[0]!.events.map((event) => event.event)).toEqual([
    "RECORDED",
    "RESERVED",
    "CONSUMED",
  ]);
});

test("F02: a burned reservation whose approval no longer matches still leaves one terminal audit event", async () => {
  const h = harness();
  // The prompt is minted while no record funds this committed-only candidate.
  const pending = await h.dispatch(startPayload(h, { committedOnly: true, target: "target-1" }));
  expect(pending.kind).toBe("owner_consent_required");
  // Fund the candidate AFTER the prompt so the dispatch really reserves first.
  recordCommit(h, h.tip);
  const error = await refusalOf(
    h.dispatch(
      startPayload(h, { committedOnly: true, target: "target-2", hostApproval: { approvalID: pending.approvalID } }),
    ),
  );
  expect(error).toBeInstanceOf(ValidationError);
  expect((error as Error).message).toMatch(/CONSENT_APPROVAL_STALE/);
  expect(h.calls).toHaveLength(0);
  const [record] = reviewConsentList(h.ctx, "repo").records;
  // RESERVED is never left dangling: the arm has one terminal event, no refund.
  expect(record!.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUME_FAILED"]);
  expect(record!.events[2]!.reason).toMatch(/owner approval/);
  expect(record!.consumedAt).toBeDefined();

  // Success control on an untouched fixture: the same start without an approval
  // consumes a record once and dispatches.
  const steady = harness();
  recordCommit(steady, steady.tip);
  const started = await steady.dispatch(startPayload(steady, { committedOnly: true }));
  expect(started.status).toBe(0);
  expect(steady.calls).toHaveLength(1);
});

test("F03: a failed identity resolution burns the single-use approval ID", async () => {
  const h = harness();
  const pending = await h.dispatch(startPayload(h));
  expect(pending.kind).toBe("owner_consent_required");
  const approved = startPayload(h, { hostApproval: { approvalID: pending.approvalID } });

  const original = h.ctx.git.spawn;
  h.ctx.git.spawn = async () => {
    throw new Error("git unavailable");
  };
  const failed = await refusalOf(h.dispatch(approved));
  expect(failed).toBeInstanceOf(ValidationError);
  expect((failed as Error).message).toMatch(/CONSENT_START_REFUSED/);
  expect(h.calls).toHaveLength(0);

  // The ID was burned BEFORE the awaited resolution: it is not reusable.
  h.ctx.git.spawn = original;
  const replay = await refusalOf(h.dispatch(approved));
  expect(replay).toBeInstanceOf(ValidationError);
  expect((replay as Error).message).toMatch(/CONSENT_APPROVAL_INVALID/);
  expect(h.calls).toHaveLength(0);

  // Success control: a fresh approval on the restored seam starts exactly once.
  const fresh = await h.dispatch(startPayload(h));
  expect(fresh.kind).toBe("owner_consent_required");
  const started = await h.dispatch(startPayload(h, { hostApproval: { approvalID: fresh.approvalID } }));
  expect(started.status).toBe(0);
  expect(h.calls).toHaveLength(1);
});

test("R6: a malformed chainID is a typed CONSENT_START_REFUSED, never a bare validator error", async () => {
  for (const chainID of ["", 42, ["chain-1"], { id: "c000000000000" }]) {
    const h = harness();
    recordLabel(h, ["change-a"]);
    const error = await refusalOf(h.dispatch(startPayload(h, { chainID })));
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as Error).message).toMatch(/CONSENT_START_REFUSED/);
    expect(h.calls).toHaveLength(0);
  }

  // Success control: a well-formed, funded chain still starts once.
  const live = harness();
  recordLabel(live, ["change-a"]);
  const chain = chainWith(live, "repo", "change-a");
  const started = await live.dispatch(startPayload(live, { chainID: chain.id }));
  expect(started.status).toBe(0);
  expect(live.calls).toHaveLength(1);
});

// ---------------------------------------------------------------------------
// F1 (Tier 4 r1) — a pending approval binds the exact candidate CONTENT
// ---------------------------------------------------------------------------

test("F1: workspace bytes mutated while the owner prompt is open refuse typed, with zero START/ownership/audit", async () => {
  const h = harness();
  const args = { projection: "workspace" as const };
  const pending = await h.dispatch(startPayload(h, args));
  expect(pending.kind).toBe("owner_consent_required");
  const context = pending.approvalContext as {
    target?: string;
    targetEvidence?: string;
    candidateTree?: string;
  };
  // The prompt names the provider-negotiated candidate, not just HEAD.
  expect(context.target).toBeDefined();
  expect(context.targetEvidence).toMatch(/^v1:base-diff:workspace:/);
  expect(context.candidateTree).toBe(gitIn(h.repo, ["rev-parse", "--verify", "HEAD^{tree}"]).stdout.trim());
  const head = h.tip;

  writeFileSync(join(h.repo, "src", "a.txt"), "uncommitted workspace work\n");
  expect(gitTip(h.repo)).toBe(head); // premise: HEAD and the saved arguments did not move

  const error = await refusalOf(
    h.dispatch(startPayload(h, { ...args, hostApproval: { approvalID: pending.approvalID } })),
  );
  expect(error).toBeInstanceOf(ValidationError);
  expect((error as Error).message).toMatch(/CONSENT_APPROVAL_STALE/);
  expect(h.calls).toHaveLength(0);
  expect(h.ackCalls).toHaveLength(0);
  expect(existsSync(consentFile(h))).toBe(false);
  expect(readLineageOwnerAbsent(h)).toBe(true);

  // The stale candidate burned the ID; the unchanged original arguments are not a fresh attempt.
  const replay = await refusalOf(
    h.dispatch(startPayload(h, { ...args, hostApproval: { approvalID: pending.approvalID } })),
  );
  expect((replay as Error).message).toMatch(/CONSENT_APPROVAL_INVALID/);
  expect(h.calls).toHaveLength(0);

  // Same-harness success control: unchanged content approves, dispatches once and
  // forwards the exact provider-negotiated candidate evidence.
  const steady = harness();
  const steadyPending = await steady.dispatch(startPayload(steady, { projection: "workspace" }));
  const steadyContext = steadyPending.approvalContext as { target?: string; targetEvidence?: string };
  const started = await steady.dispatch(
    startPayload(steady, { projection: "workspace", hostApproval: { approvalID: steadyPending.approvalID } }),
  );
  expect(started.status).toBe(0);
  expect(steady.calls).toHaveLength(1);
  expect(steady.calls[0]).toMatchObject({
    consent: "granted",
    projection: "workspace",
    target: steadyContext.target,
    targetEvidence: steadyContext.targetEvidence,
  });
  expect(readLineageOwner(steady.ctx, "repo", "review-lineage1")).toBeDefined();
});

test("F1: index bytes mutated while the owner prompt is open refuse typed; unchanged index succeeds", async () => {
  const h = harness();
  const args = { projection: "staged" as const };
  const pending = await h.dispatch(startPayload(h, args));
  expect(pending.kind).toBe("owner_consent_required");
  const head = h.tip;

  writeFileSync(join(h.repo, "src", "a.txt"), "indexed work\n");
  expect(gitIn(h.repo, ["add", "src/a.txt"]).status).toBe(0);
  expect(gitTip(h.repo)).toBe(head); // premise: only the index moved

  const error = await refusalOf(
    h.dispatch(startPayload(h, { ...args, hostApproval: { approvalID: pending.approvalID } })),
  );
  expect(error).toBeInstanceOf(ValidationError);
  expect((error as Error).message).toMatch(/CONSENT_APPROVAL_STALE/);
  expect(h.calls).toHaveLength(0);
  expect(h.ackCalls).toHaveLength(0);
  expect(existsSync(consentFile(h))).toBe(false);
  expect(readLineageOwnerAbsent(h)).toBe(true);

  // Success control: the same staged candidate, unchanged, starts exactly once.
  const steady = harness();
  const steadyPending = await steady.dispatch(startPayload(steady, { projection: "staged" }));
  const started = await steady.dispatch(
    startPayload(steady, { projection: "staged", hostApproval: { approvalID: steadyPending.approvalID } }),
  );
  expect(started.status).toBe(0);
  expect(steady.calls).toHaveLength(1);
  expect(steady.calls[0]).toMatchObject({ consent: "granted", projection: "staged" });
  expect(firstLineageOwner(steady)).toBe(true);
});

function firstLineageOwner(h: Harness): boolean {
  return readLineageOwner(h.ctx, "repo", "review-lineage1") !== undefined;
}

test("F1: a scope with no exact provider-negotiated candidate refuses instead of prompting for HEAD", async () => {
  const h = harness({
    reviewStartCandidate: async () => {
      throw new Error("the provider negotiated no review.start transition");
    },
  });
  const error = await refusalOf(h.dispatch(startPayload(h, { projection: "workspace" })));
  expect(error).toBeInstanceOf(ValidationError);
  expect((error as Error).message).toMatch(/CONSENT_START_REFUSED/);
  expect(h.calls).toHaveLength(0);
  expect(existsSync(consentFile(h))).toBe(false);
  expect(readLineageOwnerAbsent(h)).toBe(true);

  // Same-harness control: the default negotiation prompts for the exact candidate.
  const control = harness();
  const pending = await control.dispatch(startPayload(control, { projection: "workspace" }));
  expect(pending.kind).toBe("owner_consent_required");
});

test("F1: provider evidence naming another base is refused, never bound to the approved base", async () => {
  const h = harness();
  const first = h.tip;
  writeFileSync(join(h.repo, "src", "b.txt"), "second\n");
  const second = commitAll(h.repo, "second");
  expect(second).not.toBe(first);
  h.setReviewStartCandidate(async () => ({
    target: "target-other",
    targetEvidence: `v1:base-diff:workspace:${first}:${"a".repeat(40)}:sha256:${"b".repeat(64)}`,
    candidateTree: "a".repeat(40),
    baseToken: first,
  }));
  const error = await refusalOf(h.dispatch(startPayload(h, { projection: "workspace" })));
  expect(error).toBeInstanceOf(ValidationError);
  expect((error as Error).message).toMatch(/CONSENT_START_REFUSED/);
  expect(h.calls).toHaveLength(0);
  expect(existsSync(consentFile(h))).toBe(false);
});

test("F1: a workspace-overlay start has no exact negotiated candidate and is refused, not prompted", async () => {
  const h = harness();
  const error = await refusalOf(h.dispatch(startPayload(h, { workspaceOverlay: true })));
  expect(error).toBeInstanceOf(ValidationError);
  expect((error as Error).message).toMatch(/CONSENT_START_REFUSED/);
  expect(h.calls).toHaveLength(0);
  expect(existsSync(consentFile(h))).toBe(false);
  expect(readLineageOwnerAbsent(h)).toBe(true);

  // Same-harness control: the same scope without the overlay negotiates and prompts.
  const control = harness();
  const pending = await control.dispatch(startPayload(control));
  expect(pending.kind).toBe("owner_consent_required");
});

test("F1: the real candidate preflight reads exactly the negotiated tokens and refuses a non-start transition", async () => {
  const tree = "a".repeat(40);
  const evidence = `v1:base-diff:workspace:origin/main:${tree}:sha256:${"b".repeat(64)}`;
  const calls: string[][] = [];
  const envelope = {
    schema: "gentle-ai.review-integration.status/v1",
    target_identity: "Target-TOKEN",
    projection: { current_candidate_tree: tree },
    next_transition: {
      kind: "execute",
      execute: {
        operation: "review.start",
        arguments: [
          { name: "target", value: "Target-TOKEN" },
          { name: "target-evidence", value: evidence },
          { name: "base-ref", value: "origin/main" },
        ],
      },
    },
  };
  const executor = new SddRuntimeExecutor({
    binary: "gentle-ai",
    projects: [{ id: "repo", path: process.cwd() }],
    spawn: async (argv) => {
      calls.push(argv);
      return { status: 0, stdout: JSON.stringify(envelope), stderr: "", timedOut: false };
    },
  });
  const candidate = await executor.reviewStartCandidate({
    projectDir: process.cwd(),
    baseRef: "origin/main",
    projection: "workspace",
  });
  expect(candidate).toEqual({
    target: "Target-TOKEN",
    targetEvidence: evidence,
    candidateTree: tree,
    baseToken: "origin/main",
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain("--next-transition");

  // A transition that is not a matching review.start is a typed refusal; HEAD is never substituted.
  const collect = new SddRuntimeExecutor({
    binary: "gentle-ai",
    projects: [{ id: "repo", path: process.cwd() }],
    spawn: async () => ({
      status: 0,
      stdout: JSON.stringify({ ...envelope, next_transition: { kind: "collect" } }),
      stderr: "",
      timedOut: false,
    }),
  });
  await expect(
    collect.reviewStartCandidate({ projectDir: process.cwd(), baseRef: "origin/main", projection: "workspace" }),
  ).rejects.toThrow(/no negotiated review.start/);
});

// ---------------------------------------------------------------------------
// F2 (Tier 4 r1) — a pending ID is burned before any early refusal path
// ---------------------------------------------------------------------------

test("F2: an unknown chainID burns the pending ID before refusing; the original arguments then refuse", async () => {
  const h = harness();
  const original = { projection: "workspace" as const };
  const pending = await h.dispatch(startPayload(h, original));
  expect(pending.kind).toBe("owner_consent_required");

  const unknown = await refusalOf(
    h.dispatch(
      startPayload(h, {
        ...original,
        chainID: "c000000000000",
        hostApproval: { approvalID: pending.approvalID },
      }),
    ),
  );
  expect(unknown).toBeInstanceOf(ValidationError);
  expect((unknown as Error).message).toMatch(/CONSENT_START_REFUSED/);
  expect(h.calls).toHaveLength(0);
  expect(h.ackCalls).toHaveLength(0);
  expect(existsSync(consentFile(h))).toBe(false);

  const replay = await refusalOf(
    h.dispatch(startPayload(h, { ...original, hostApproval: { approvalID: pending.approvalID } })),
  );
  expect((replay as Error).message).toMatch(/CONSENT_APPROVAL_INVALID/);
  expect(h.calls).toHaveLength(0);
  expect(readLineageOwnerAbsent(h)).toBe(true);

  // Fresh-ID positive control on the same harness.
  const fresh = await h.dispatch(startPayload(h, original));
  expect(fresh.approvalID).not.toBe(pending.approvalID);
  const started = await h.dispatch(
    startPayload(h, { ...original, hostApproval: { approvalID: fresh.approvalID } }),
  );
  expect(started.status).toBe(0);
  expect(h.calls).toHaveLength(1);
});

test("F2: direct-scope, missing-base and invalid-trace refusals all burn the pending ID", async () => {
  const cases: Array<{ name: string; replay: (h: Harness, approvalID: string) => Promise<unknown> }> = [
    {
      name: "direct scope",
      replay: (h, approvalID) =>
        h.dispatch(
          startPayload(h, { committedOnly: true, workspaceOverlay: true, hostApproval: { approvalID } }),
        ),
    },
    {
      name: "missing base",
      replay: (h, approvalID) => h.dispatchRaw({ projectDir: h.repo, hostApproval: { approvalID } }),
    },
    {
      name: "invalid trace",
      replay: (h, approvalID) =>
        h.dispatch(startPayload(h, { trace: join(h.repo, "trace.json"), hostApproval: { approvalID } })),
    },
  ];
  for (const { name, replay } of cases) {
    const h = harness();
    const original = { projection: "workspace" as const };
    const pending = await h.dispatch(startPayload(h, original));
    expect(pending.kind, name).toBe("owner_consent_required");

    const error = await refusalOf(replay(h, pending.approvalID));
    expect(error, name).toBeInstanceOf(ValidationError);
    expect(h.calls, name).toHaveLength(0);

    const replaySame = await refusalOf(
      h.dispatch(startPayload(h, { ...original, hostApproval: { approvalID: pending.approvalID } })),
    );
    expect((replaySame as Error).message, name).toMatch(/CONSENT_APPROVAL_INVALID/);
    expect(h.calls, name).toHaveLength(0);
    expect(readLineageOwnerAbsent(h), name).toBe(true);

    // Fresh-ID positive control per path.
    const fresh = await h.dispatch(startPayload(h, original));
    const started = await h.dispatch(
      startPayload(h, { ...original, hostApproval: { approvalID: fresh.approvalID } }),
    );
    expect(started.status, name).toBe(0);
    expect(h.calls, name).toHaveLength(1);
  }
});

// ---------------------------------------------------------------------------
// F2 residual (r3) — a malformed shape still burns a recognizable same-origin ID
// ---------------------------------------------------------------------------

test("F2 residual: a malformed hostApproval burns a recognizable same-origin ID before the shape refusal", async () => {
  const h = harness();
  const args = { projection: "workspace" as const };
  const pending = await h.dispatch(startPayload(h, args));
  expect(pending.kind).toBe("owner_consent_required");

  // A LIVE, genuinely minted ID (never the all-zero sentinel). The extra key is a
  // shape violation, but the ID itself is recognizable and same-origin.
  const malformed = await refusalOf(
    h.dispatch(
      startPayload(h, { ...args, hostApproval: { approvalID: pending.approvalID, extra: "invalid" } }),
    ),
  );
  expect(malformed).toBeInstanceOf(ValidationError);
  expect((malformed as Error).message).toMatch(/CONSENT_APPROVAL_INVALID/);
  expect(h.calls).toHaveLength(0);
  expect(h.ackCalls).toHaveLength(0);
  expect(existsSync(consentFile(h))).toBe(false);
  expect(readLineageOwnerAbsent(h)).toBe(true);

  // The malformed submission ended the ID's utility: the ORIGINAL exact request is
  // not replayable. (Before the fix this replay dispatched.)
  const replay = await refusalOf(
    h.dispatch(startPayload(h, { ...args, hostApproval: { approvalID: pending.approvalID } })),
  );
  expect(replay).toBeInstanceOf(ValidationError);
  expect((replay as Error).message).toMatch(/CONSENT_APPROVAL_INVALID|CONSENT_APPROVAL_STALE/);
  expect(h.calls).toHaveLength(0);
  expect(h.ackCalls).toHaveLength(0);
  expect(readLineageOwnerAbsent(h)).toBe(true);

  // Fresh-ID success control on the same harness.
  const fresh = await h.dispatch(startPayload(h, args));
  expect(fresh.kind).toBe("owner_consent_required");
  expect(fresh.approvalID).not.toBe(pending.approvalID);
  const started = await h.dispatch(
    startPayload(h, { ...args, hostApproval: { approvalID: fresh.approvalID } }),
  );
  expect(started.status).toBe(0);
  expect(h.calls).toHaveLength(1);
});

test("F2 residual: a foreign malformed hostApproval never consumes the owner's entry", async () => {
  const h = harness();
  h.store.touch("other-orch", { agent: "gentle-orchestrator" });
  const args = { projection: "workspace" as const };
  const pending = await h.dispatch(startPayload(h, args));
  expect(pending.kind).toBe("owner_consent_required");

  const foreign = await refusalOf(
    h.dispatchAs(
      "other-orch",
      startPayload(h, { ...args, hostApproval: { approvalID: pending.approvalID, extra: "invalid" } }),
    ),
  );
  expect(foreign).toBeInstanceOf(ValidationError);
  expect((foreign as Error).message).toMatch(/CONSENT_APPROVAL_INVALID/);
  expect(h.calls).toHaveLength(0);

  // Non-consumption control: the owner's entry is intact and still starts once.
  const started = await h.dispatch(
    startPayload(h, { ...args, hostApproval: { approvalID: pending.approvalID } }),
  );
  expect(started.status).toBe(0);
  expect(h.calls).toHaveLength(1);
});

test("F2 residual: the same session with a different agent refuses without consuming the entry", async () => {
  const h = harness();
  const args = { projection: "workspace" as const };
  const pending = await h.dispatch(startPayload(h, args));
  expect(pending.kind).toBe("owner_consent_required");

  // A different AUTHORIZED orchestrator identity: authorization passes, the
  // approval's own agent binding is what refuses.
  h.store.touch("orch", { agent: "pm-odd" });
  const wrongAgent = await refusalOf(
    h.dispatch(startPayload(h, { ...args, hostApproval: { approvalID: pending.approvalID } })),
  );
  expect(wrongAgent).toBeInstanceOf(ValidationError);
  expect((wrongAgent as Error).message).toMatch(/CONSENT_APPROVAL_INVALID/);
  expect(h.calls).toHaveLength(0);

  // Restoring the approving agent makes the untouched entry usable exactly once.
  h.store.touch("orch", { agent: "gentle-orchestrator" });
  const started = await h.dispatch(
    startPayload(h, { ...args, hostApproval: { approvalID: pending.approvalID } }),
  );
  expect(started.status).toBe(0);
  expect(h.calls).toHaveLength(1);
});

test("F2 residual: the 256-entry cap is a typed refusal, never an eviction", async () => {
  resetOwnerApprovalStore();
  const h = harness({
    reviewStartCandidate: async () => ({
      target: "target-cap",
      targetEvidence: `v1:base-diff:workspace:${BASE}:${"a".repeat(40)}:sha256:${"b".repeat(64)}`,
      candidateTree: "a".repeat(40),
      baseToken: BASE,
    }),
  });
  // Cheap, stable identity seam: the cap is about process memory, not git.
  h.ctx.git.spawn = async () => ({ status: 0, stdout: h.tip, stderr: "", timedOut: false });
  const args = { projection: "workspace" as const };

  const first = await h.dispatch(startPayload(h, args));
  expect(first.kind).toBe("owner_consent_required");
  for (let index = 1; index < 256; index += 1) {
    const minted = await h.dispatch(startPayload(h, args));
    expect(minted.kind).toBe("owner_consent_required");
  }
  const overflow = await refusalOf(h.dispatch(startPayload(h, args)));
  expect(overflow).toBeInstanceOf(ValidationError);
  expect((overflow as Error).message).toMatch(/CONSENT_APPROVAL_OVERFLOW/);
  expect(h.calls).toHaveLength(0);

  // The cap refused the new mint; the oldest entry was NOT evicted and still starts.
  const started = await h.dispatch(
    startPayload(h, { ...args, hostApproval: { approvalID: first.approvalID } }),
  );
  expect(started.status).toBe(0);
  expect(h.calls).toHaveLength(1);
  resetOwnerApprovalStore();
});
