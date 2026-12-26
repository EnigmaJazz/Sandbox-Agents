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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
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
import {
  REVIEW_OWNER_CONSENT_HEADLINE,
  REVIEW_OWNER_CONSENT_TEXT,
} from "../../opencode/plugins/lib/host-tool-approval.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const OK_START: SddRuntimeResult = { status: 0, json: { lineage_id: "review-lineage1" }, stderr: "" };
const DIGEST = `sha256:${"c".repeat(64)}`;

interface CandidateEvidence {
  target: string;
  targetEvidence: string;
  candidateTree: string;
  baseTree: string;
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

/**
 * Q177: the evidence base field is the 40-hex TREE of the approved base commit,
 * never the ref name. Every producer derives it from real git.
 */
function baseTreeOf(dir: string, baseCommit: string): string {
  const tree = gitIn(dir, ["rev-parse", "--verify", `${baseCommit}^{tree}`]).stdout.trim();
  expect(tree).toMatch(/^[0-9a-f]{40}$/);
  return tree;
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
    const baseTree = baseTreeOf(repo, base);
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
          : `v1:base-diff:${projection}:${baseTree}:${tree}:sha256:${digest}`,
      candidateTree: tree,
      baseTree,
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
    buildReviewStartOp(sddCtx)(req("reviewStart", sessionID, { agent: "opencode", baseRef: tip, ...payload })) as Promise<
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
      buildReviewStartOp(sddCtx)(req("reviewStart", "orch", { agent: "opencode", ...payload })) as Promise<Record<string, unknown>>,
    setReviewStartCandidate: (fn) => {
      (sddCtx.sddRuntime as unknown as Record<string, unknown>).reviewStartCandidate = fn;
    },
  };
}

const consentFile = (h: Harness) => join(h.stateDir, "review-consent", "repo.json");
const startPayload = (h: Harness, extra: Record<string, unknown> = {}) => ({ projectDir: h.repo, ...extra });
/** Q196: a daily label names the exact tree that the stub provider negotiates. */
const treeLabel = (h: Harness, label: string) =>
  `${label}:${gitIn(h.repo, ["rev-parse", "--verify", "HEAD^{tree}"]).stdout.trim()}`;
const recordLabel = (h: Harness, labels: string[], now?: Date) =>
  reviewConsentRecord(h.ctx, "repo", {
    labels: labels.map((label) => treeLabel(h, label)),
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

test("Q192: an inexact review base ref refuses before review consent is reserved", async () => {
  const cases: Array<[string, (h: Harness) => string]> = [
    ["a short sha", (h) => h.tip.slice(0, 7)],
    ["a branch name", () => "main"],
    ["an uppercase full sha", (h) => h.tip.toUpperCase()],
    ["a 40-hex tree id", (h) => gitIn(h.repo, ["rev-parse", "--verify", `${h.tip}^{tree}`]).stdout.trim()],
    ["a revision suffix", () => "HEAD~1"],
  ];
  const refusalMessage = "CONSENT_START_REFUSED: the review base ref must be a full 40-hex commit id";
  for (const [name, refOf] of cases) {
    const h = harness();
    recordCommit(h, h.tip);
    const before = readFileSync(consentFile(h), "utf8");
    const error = await refusalOf(
      h.dispatch(startPayload(h, { committedOnly: true, baseRef: refOf(h) })),
    );
    expect(error, name).toBeInstanceOf(ValidationError);
    expect((error as Error).message, name).toBe(refusalMessage);
    expect(h.calls, name).toHaveLength(0);
    expect(h.ackCalls, name).toHaveLength(0);
    expect(readFileSync(consentFile(h), "utf8"), name).toBe(before);
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events.map((event) => event.event), name).toEqual([
      "RECORDED",
    ]);
    expect(readLineageOwnerAbsent(h), name).toBe(true);
  }
  // Positive control: the exact full commit id still dispatches once.
  const control = harness();
  recordCommit(control, control.tip);
  const started = await control.dispatch(startPayload(control, { committedOnly: true }));
  expect(started.status).toBe(0);
  expect(control.calls).toHaveLength(1);
});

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
    baseRef: h.tip,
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
    baseRef: h.tip,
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
  // Real store bytes written by the broker, not a helper-shaped success.
  const record = storedConsent(h).records[0]!;
  expect(record.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUMED"]);
  expect(record.candidate).toEqual({ kind: "commit", sha: h.tip });
  expect(record.consumedAt).toBeDefined();
  expect(record.events[2]!.lineage).toBe("review-lineage1");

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
  const record = storedConsent(h).records[0]!;
  expect(record.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUMED"]);
  expect(record.consumedAt).toBeDefined();
  expect(record.events[2]!.lineage).toBe("review-lineage1");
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
  const cases: Array<[string, Record<string, unknown>, (h: Harness) => Record<string, unknown>]> = [
    ["target", {}, () => ({ target: "target-1" })],
    ["targetEvidence", {}, () => ({ targetEvidence: "provider-issued-token" })],
    ["projection", {}, () => ({ projection: "staged" })],
    ["untracked scope", {}, () => ({ untrackedScope: "exclude", expectedUntrackedInventory: DIGEST })],
    ["base", {}, (h) => {
      writeFileSync(join(h.repo, "src", "base-second.txt"), "second\n");
      const second = commitAll(h.repo, "second base commit");
      expect(gitIn(h.repo, ["reset", "--hard", "--quiet", h.tip]).status).toBe(0);
      return { baseRef: second };
    }],
    ["committedOnly", {}, () => ({ committedOnly: true })],
  ];
  for (const [name, initial, changedOf] of cases) {
    const h = harness();
    const pending = await h.dispatch(startPayload(h, initial));
    expect(pending.kind, name).toBe("owner_consent_required");
    const error = await refusalOf(
      h.dispatch(startPayload(h, { ...changedOf(h), hostApproval: { approvalID: pending.approvalID } })),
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

test("R6: revoked and expired chain records refuse with zero provider STARTs", async () => {
  const revoked = harness();
  recordLabel(revoked, ["change-a"]);
  const revokedChain = chainWith(revoked, "repo", "change-a");
  reviewConsentRevoke(revoked.ctx, "repo", { labels: [treeLabel(revoked, "change-a")], note: "scope revised" });
  const revokedStore = readFileSync(consentFile(revoked), "utf8");
  let error = await refusalOf(revoked.dispatch(startPayload(revoked, { chainID: revokedChain.id })));
  expect((error as Error).message).toMatch(/^CONSENT_START_REFUSED: the chain's stored consent cannot fund this start/);
  expect(revoked.calls).toHaveLength(0);
  expect(readFileSync(consentFile(revoked), "utf8")).toBe(revokedStore);

  const expired = harness();
  recordLabel(expired, ["change-a"], new Date(Date.now() - 24 * 60 * 60 * 1000));
  const expiredChain = chainWith(expired, "repo", "change-a");
  const expiredStore = readFileSync(consentFile(expired), "utf8");
  error = await refusalOf(expired.dispatch(startPayload(expired, { chainID: expiredChain.id })));
  expect((error as Error).message).toMatch(/^CONSENT_START_REFUSED: the chain's stored consent cannot fund this start/);
  expect(expired.calls).toHaveLength(0);
  expect(readFileSync(consentFile(expired), "utf8")).toBe(expiredStore);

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
  const otherTree = baseTreeOf(h.repo, second);
  h.setReviewStartCandidate(async () => ({
    target: "target-other",
    targetEvidence: `v1:base-diff:workspace:${otherTree}:${"a".repeat(40)}:sha256:${"b".repeat(64)}`,
    candidateTree: "a".repeat(40),
    baseTree: otherTree,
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

// ---------------------------------------------------------------------------
// Q177 — the evidence base field is the approved base COMMIT's tree
// ---------------------------------------------------------------------------

/** One evidence string with an arbitrary base field (deliberate refusals). */
function evidenceWithBase(baseField: string): string {
  return `v1:base-diff:workspace:${baseField}:${"a".repeat(40)}:sha256:${"b".repeat(64)}`;
}

function candidateWithBase(baseField: string): CandidateEvidence {
  return {
    target: "target-q177",
    targetEvidence: evidenceWithBase(baseField),
    candidateTree: "a".repeat(40),
    baseTree: baseField,
  };
}

test("Q177: the default negotiation binds the real base-commit tree and prompts", async () => {
  const h = harness();
  const pending = await h.dispatch(startPayload(h));
  expect(pending.kind).toBe("owner_consent_required");
  const context = pending.approvalContext as Record<string, unknown>;
  expect(context.baseCommit).toBe(h.tip);
  // Field 3 is the tree of the approved base commit, not the ref name.
  expect((context.targetEvidence as string).split(":")[3]).toBe(baseTreeOf(h.repo, h.tip));
  expect(h.calls).toHaveLength(0);
});

test("Q177: evidence naming another tree, a commit id or a ref is refused with a distinct message", async () => {
  const arms: Array<[string, (h: Harness) => string, RegExp, RegExp]> = [
    ["another 40-hex tree", () => "e".repeat(40), /does not bind the approved base tree/, /names no exact/],
    ["a commit id in the base field", (h) => h.tip, /does not bind the approved base tree/, /names no exact/],
    ["a ref name in the base field", () => "main", /names no exact 40-hex base tree/, /does not bind/],
  ];
  for (const [name, field, expected, other] of arms) {
    const h = harness();
    const baseField = field(h);
    h.setReviewStartCandidate(async () => candidateWithBase(baseField));
    const error = await refusalOf(h.dispatch(startPayload(h)));
    expect(error, name).toBeInstanceOf(ValidationError);
    expect((error as Error).message, name).toMatch(/CONSENT_START_REFUSED/);
    expect((error as Error).message, name).toMatch(expected);
    // Three DISTINCT static messages: this arm never borrows the other one, and
    // no message echoes the offending value.
    expect((error as Error).message, name).not.toMatch(other);
    expect((error as Error).message, name).not.toContain(baseField);
    expect(h.calls, name).toHaveLength(0);
    expect(h.ackCalls, name).toHaveLength(0);
    expect(existsSync(consentFile(h)), name).toBe(false);
    expect(readLineageOwnerAbsent(h), name).toBe(true);
  }

  // Same-harness controls: the default negotiation prompts for the exact tree.
  const control = harness();
  expect((await control.dispatch(startPayload(control))).kind).toBe("owner_consent_required");
});

test("Q177: an unresolvable base-commit tree refuses with its own message and mutates nothing", async () => {
  for (const mode of ["unresolved", "throws", "timedOut"] as const) {
    const h = harness();
    const original = h.ctx.git.spawn;
    h.ctx.git.spawn = async (argv, opts) => {
      const last = argv[argv.length - 1] ?? "";
      if (last.endsWith("^{tree}")) {
        if (mode === "throws") throw new Error("git seam failed");
        if (mode === "timedOut") return { status: 0, stdout: "", stderr: "", timedOut: true };
        return { status: 1, stdout: "", stderr: "cannot peel", timedOut: false };
      }
      return original(argv, opts);
    };
    const error = await refusalOf(h.dispatch(startPayload(h)));
    expect(error, mode).toBeInstanceOf(ValidationError);
    expect((error as Error).message, mode).toMatch(/CONSENT_START_REFUSED/);
    expect((error as Error).message, mode).toMatch(/the approved base-commit tree cannot be established/);
    expect((error as Error).message, mode).not.toMatch(/does not bind|names no exact/);
    expect(h.calls, mode).toHaveLength(0);
    expect(h.ackCalls, mode).toHaveLength(0);
    expect(existsSync(consentFile(h)), mode).toBe(false);
    expect(readLineageOwnerAbsent(h), mode).toBe(true);
  }

  // Same-shape control: the untouched git seam prompts.
  const control = harness();
  expect((await control.dispatch(startPayload(control))).kind).toBe("owner_consent_required");
});

test("Q177: an approved start whose base tree no longer binds burns the ID and records CONSUME_FAILED", async () => {
  const h = harness();
  const pending = await h.dispatch(startPayload(h, { committedOnly: true }));
  expect(pending.kind).toBe("owner_consent_required");
  // A reservation exists at dispatch time, so the failure has an audit arm.
  recordCommit(h, h.tip);
  h.setReviewStartCandidate(async () => candidateWithBase("e".repeat(40)));
  const approved = startPayload(h, { committedOnly: true, hostApproval: { approvalID: pending.approvalID } });

  const error = await refusalOf(h.dispatch(approved));
  expect(error).toBeInstanceOf(ValidationError);
  expect((error as Error).message).toMatch(/CONSENT_START_REFUSED/);
  expect((error as Error).message).toMatch(/does not bind the approved base tree/);
  expect(h.calls).toHaveLength(0);
  expect(h.ackCalls).toHaveLength(0);
  expect(readLineageOwnerAbsent(h)).toBe(true);
  const [record] = reviewConsentList(h.ctx, "repo").records;
  expect(record!.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUME_FAILED"]);
  expect(record!.consumedAt).toBeDefined();

  // The burned ID is never reusable: no refund, no retry, no dispatch.
  const replay = await refusalOf(h.dispatch(approved));
  expect((replay as Error).message).toMatch(/CONSENT_APPROVAL_INVALID|CONSENT_APPROVAL_STALE/);
  expect(h.calls).toHaveLength(0);
});

test("F1: the real candidate preflight reads exactly the negotiated tokens and refuses a non-start transition", async () => {
  const tree = "a".repeat(40);
  const baseTree = baseTreeOf(process.cwd(), gitTip(process.cwd()));
  const evidence = `v1:base-diff:workspace:${baseTree}:${tree}:sha256:${"b".repeat(64)}`;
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
    baseTree,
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

test("OpenChamber guard: no owner prompt, and no START after an answer, while OpenChamber can answer for the session", async () => {
  resetOwnerApprovalStore();
  const h = harness();
  const settings = join(h.base, "settings.json");
  const setMode = (mode: string) =>
    writeFileSync(settings, JSON.stringify({ permissionAutoAccept: { sessions: { orch: mode } }, permissionDefaultMode: "ask" }));
  h.ctx.config.openChamberSettingsPath = settings;

  setMode("auto");
  expect(((await refusalOf(h.dispatch(startPayload(h)))) as Error).message).toMatch(/CONSENT_START_REFUSED: OpenChamber can answer/);

  // The mode changes while the request is pending: OpenChamber then answers it. The START is refused and the ID is spent.
  setMode("ask");
  const first = await h.dispatch(startPayload(h));
  expect(first.kind).toBe("owner_consent_required");
  setMode("safety");
  const granted = startPayload(h, { hostApproval: { approvalID: first.approvalID } });
  expect(((await refusalOf(h.dispatch(granted))) as Error).message).toMatch(/CONSENT_START_REFUSED: OpenChamber can answer/);
  setMode("ask");
  expect(((await refusalOf(h.dispatch(granted))) as Error).message).toMatch(/CONSENT_APPROVAL_INVALID/);
  expect(h.calls).toHaveLength(0);

  // The consent that the owner recorded before does not use a prompt, so the mode has no effect on it.
  setMode("auto");
  recordLabel(h, ["change-a"]);
  const chain = chainWith(h, "repo", "change-a");
  expect((await h.dispatch(startPayload(h, { chainID: chain.id }))).status).toBe(0);
  expect(h.calls).toHaveLength(1);
});

test("OpenChamber guard: no acknowledgement while OpenChamber can answer for the session", async () => {
  const h = harness({
    reviewStatus: async () => ({
      status: 0,
      json: { next_transition: { collect: { arguments: [{ name: "expected-revision", value: "sha256:" + "a".repeat(64) }] } } },
      stderr: "",
    }),
  });
  recordLineageOwner(h.ctx, "repo", "review-lineage1", "orch", "gentle-orchestrator");
  const settings = join(h.base, "settings.json");
  h.ctx.config.openChamberSettingsPath = settings;
  const acknowledge = (mode: string) => {
    writeFileSync(settings, JSON.stringify({ permissionAutoAccept: { sessions: { orch: mode } }, permissionDefaultMode: "ask" }));
    return buildReviewAcknowledgeApprovedOp(h.sddCtx)(
      req("reviewAcknowledgeApproved", "orch", {
        projectDir: h.repo,
        lineage: "review-lineage1",
        target: "target-1",
        expectedRevision: "sha256:" + "a".repeat(64),
        token: "auth-token",
      }),
    ) as Promise<SddRuntimeResult>;
  };
  for (const mode of ["auto", "safety"]) {
    await expect(acknowledge(mode)).rejects.toThrow(/the acknowledgement is refused: OpenChamber can answer/);
  }
  expect(h.ackCalls).toHaveLength(0);
  expect((await acknowledge("ask")).status).toBe(0);
  expect(h.ackCalls).toHaveLength(1);
});

test("OpenChamber guard: no acknowledgement when OpenChamber starts to answer during the provider status read", async () => {
  const setMode = (mode: string) =>
    writeFileSync(settings, JSON.stringify({ permissionAutoAccept: { sessions: { orch: mode } }, permissionDefaultMode: "ask" }));
  const h = harness({
    reviewStatus: async () => {
      setMode("auto");
      return {
        status: 0,
        json: { next_transition: { collect: { arguments: [{ name: "expected-revision", value: "sha256:" + "a".repeat(64) }] } } },
        stderr: "",
      };
    },
  });
  const settings = join(h.base, "settings.json");
  recordLineageOwner(h.ctx, "repo", "review-lineage1", "orch", "gentle-orchestrator");
  h.ctx.config.openChamberSettingsPath = settings;
  setMode("ask");
  await expect(
    buildReviewAcknowledgeApprovedOp(h.sddCtx)(
      req("reviewAcknowledgeApproved", "orch", {
        projectDir: h.repo,
        lineage: "review-lineage1",
        target: "target-1",
        expectedRevision: "sha256:" + "a".repeat(64),
        token: "auth-token",
      }),
    ) as Promise<SddRuntimeResult>,
  ).rejects.toThrow(/the acknowledgement is refused: OpenChamber can answer/);
  expect(h.ackCalls).toHaveLength(0);
});

test("F2 residual: the 256-entry cap is a typed refusal, never an eviction", async () => {
  resetOwnerApprovalStore();
  const h = harness();
  const capTree = baseTreeOf(h.repo, h.tip);
  h.setReviewStartCandidate(async () => ({
    target: "target-cap",
    targetEvidence: `v1:base-diff:workspace:${capTree}:${"a".repeat(40)}:sha256:${"b".repeat(64)}`,
    candidateTree: "a".repeat(40),
    baseTree: capTree,
  }));
  // Cheap, stable identity seam: the cap is about process memory, not git. The
  // base-tree resolution still answers the tree of the commit it is asked for.
  h.ctx.git.spawn = async (argv) => {
    const last = argv[argv.length - 1] ?? "";
    const stdout = last.endsWith("^{tree}") ? baseTreeOf(h.repo, last.slice(0, -"^{tree}".length)) : h.tip;
    return { status: 0, stdout, stderr: "", timedOut: false };
  };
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

// ---------------------------------------------------------------------------
// Q173-B (slice B) — the trusted host handler's bounded two-phase consent flow.
//
// The real `host_review_start` body runs in a child (zod is not a broker
// dependency) through BOTH adapters against a real recording Unix socket. Only
// the host prompt (`ask` / `assertPermission`) and the provider result are
// scripted. Every negative arm has a same-harness success control.
// ---------------------------------------------------------------------------

const Q173B_START: SddRuntimeResult = { status: 0, json: { lineage_id: "review-lineage1" }, stderr: "" };

function q173bContext(sessionID: string): Record<string, unknown> {
  return {
    projectID: "repo",
    projectRoot: "/work/project",
    baseRef: "origin/main",
    baseCommit: "a".repeat(40),
    candidate: { kind: "commit", sha: "a".repeat(40) },
    candidateTree: "b".repeat(40),
    target: "target-1",
    targetEvidence: "evidence-1",
    projection: "staged",
    committedOnly: true,
    workspaceOverlay: false,
    untrackedScope: "exclude",
    expectedUntrackedInventory: `sha256:${"c".repeat(64)}`,
    lenses: "risk,reliability",
    lensesReason: "one review",
    sessionID,
    agent: "pm-odd",
    startArgs: { projectDir: "/work/project", baseRef: "origin/main" },
  };
}

const Q173B_CHILD = `
import { mock } from "bun:test";
const node = new Proxy({}, { get: () => () => node });
mock.module("zod", () => ({ z: new Proxy({}, { get: () => () => node }) }));
mock.module("@opencode-ai/plugin", () => ({ tool: (d) => d }));
const { reviewCaptureToolSpecs } = await import("./opencode/plugins/lib/tool-specs-review-capture.ts");
const { adaptToolSpec } = await import("./opencode/plugins-v2/lib/v2-adapter.ts");
const { default: sandboxToolsPlugin } = await import("./opencode/plugins/sandbox-tools.ts");
const fs = await import("node:fs");
const arm = process.env.ARM;
const realSide = process.env.SIDE;
const projectDir = process.env.PROJECT_DIR || "/work/project";
const baseRef = process.env.BASE_REF || "origin/main";
const inject = process.env.INJECT || "none";
const askMode = process.env.ASK || "approve";
const recordFile = process.env.RECORD_FILE;
const spec = reviewCaptureToolSpecs.host_review_start;
const baseArgs = { agent: "opencode", baseRef, target: "target-1", targetEvidence: "evidence-1", projection: "staged", committedOnly: true, lenses: "risk,reliability", lensesReason: "one review" };
function wire(sessionID) {
  if (!fs.existsSync(recordFile)) return [];
  return fs.readFileSync(recordFile, "utf8").trim().split("\\n").filter(Boolean).map((line) => JSON.parse(line)).filter((r) => r.sessionID === sessionID);
}
function makeAsk(sessionID, captured) {
  return async (request) => {
    captured.push(request);
    if (askMode === "reject") throw Object.assign(new Error("permission.rejected"), { code: "permission.rejected" });
    if (arm === "deferred") {
      const before = wire(sessionID).length;
      await new Promise((resolve) => setTimeout(resolve, 80));
      captured.push({ pendingBefore: before, pendingAfter: wire(sessionID).length });
      return undefined;
    }
    if (arm === "reject-throw") throw Object.assign(new Error("permission.rejected"), { code: "permission.rejected" });
    if (arm === "reject-false") return false;
    if (arm === "unexpected") return { approved: true };
    if (arm === "unavailable") throw new Error("no responder");
    if (arm === "cancel") throw Object.assign(new Error("cancelled"), { name: "AbortError" });
    return undefined;
  };
}
function v1(sessionID, captured) {
  return async (args) => {
    const tool = sandboxToolsPlugin().tool.host_review_start;
    return tool.execute(args, { sessionID, agent: "pm-odd", directory: projectDir, ask: makeAsk(sessionID, captured) });
  };
}
function v2(sessionID, captured) {
  const tool = adaptToolSpec("host_review_start", spec, {
    toInputSchema: (args) => args,
    bindSessionAgent: async () => {},
    assertPermission: (request) => makeAsk(sessionID, captured)(request),
    sessionDirectory: async () => projectDir,
    isRootSession: async () => true,
  });
  return async (args) => tool.execute(args, { sessionID, agent: "pm-odd" });
}
async function attempt(execute, args) {
  try { return { result: await execute(args) }; }
  catch (error) { return { error: { message: String(error && error.message), code: error && error.code ? error.code : null } }; }
}
const out = {
  arm,
  side: realSide || null,
  declaresHostApproval: Object.keys(spec.args).indexOf("hostApproval") !== -1,
  declaresConsent: Object.keys(spec.args).indexOf("consent") !== -1,
  declaresChainID: Object.keys(spec.args).indexOf("chainID") !== -1,
};
if (realSide) {
  const session = arm + "-" + realSide;
  const captured = [];
  const forged = Object.assign({}, baseArgs);
  if (inject === "consent" || inject === "both") forged.consent = "granted";
  if (inject === "hostApproval" || inject === "both") forged.hostApproval = { approvalID: "0".repeat(32) };
  out.result = await attempt(realSide === "v1" ? v1(session, captured) : v2(session, captured), forged);
  out.asked = captured.filter((c) => !c || c.pendingBefore === undefined).length;
  out.wire = wire(session);
} else if (arm === "r5") {
  const session = "r5";
  const ask1 = []; const ask2 = []; const ask3 = [];
  out.exec1 = await attempt(v1(session, ask1), baseArgs);
  const tool2 = sandboxToolsPlugin().tool.host_review_start;
  try {
    out.exec2 = { result: await tool2.execute(baseArgs, { sessionID: session, agent: "pm-odd", directory: "/work/project", ask: async (request) => { ask2.push(request); throw Object.assign(new Error("permission.rejected"), { code: "permission.rejected" }); } }) };
  } catch (error) { out.exec2 = { error: { message: String(error && error.message) } }; }
  out.exec3 = await attempt(v1(session, ask3), baseArgs);
  out.asks = [ask1.length, ask2.length, ask3.length];
  out.wire = wire(session);
} else {
  const v1Session = arm + "-v1";
  const v1Captured = [];
  const forged = Object.assign({}, baseArgs, { consent: "granted", hostApproval: { approvalID: "0".repeat(32) } });
  out.v1 = await attempt(v1(v1Session, v1Captured), arm === "forged" ? forged : baseArgs);
  out.v1Asked = v1Captured.filter((c) => !c || c.pendingBefore === undefined).length;
  out.v1Capture = v1Captured;
  out.v1Wire = wire(v1Session);
  const v2Session = arm + "-v2";
  const v2Captured = [];
  out.v2 = await attempt(v2(v2Session, v2Captured), baseArgs);
  out.v2Asked = v2Captured.filter((c) => !c || c.pendingBefore === undefined).length;
  out.v2Capture = v2Captured;
  out.v2Wire = wire(v2Session);
}
console.log(JSON.stringify(out));
const { client } = await import("./opencode/plugins/lib/tool-runtime.ts");
(await client()).close();
`;

interface Q173BWire {
  sessionID: string;
  grant: boolean;
  responded: "start" | "continuation" | "error";
  approvalID?: string;
  payload: Record<string, unknown>;
}

async function runQ173BArm(arm: string): Promise<{ facts: any; records: Q173BWire[] }> {
  const dir = mkdtempSync(join(tmpdir(), `q173b-${arm}-`));
  const recordFile = join(dir, "wire.ndjson");
  const socketPath = join(dir, "broker.sock");
  writeFileSync(recordFile, "");
  let sequence = 0;
  const grantCounts = new Map<string, number>();
  const buffers = new WeakMap<object, Buffer>();
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      data(sock, chunk) {
        let rx = Buffer.concat([buffers.get(sock) ?? Buffer.alloc(0), Buffer.from(chunk)]);
        let newline: number;
        while ((newline = rx.indexOf(0x0a)) !== -1) {
          const line = rx.subarray(0, newline).toString("utf8");
          rx = rx.subarray(newline + 1);
          if (line.trim().length === 0) continue;
          const request = JSON.parse(line) as { id: string; sessionID: string; payload?: Record<string, unknown> };
          const payload = request.payload ?? {};
          const grant = payload.hostApproval !== undefined;
          let response: Record<string, unknown>;
          let responded: Q173BWire["responded"];
          let approvalID: string | undefined;
          if (!grant) {
            sequence += 1;
            approvalID = sequence.toString(16).padStart(32, "0");
            response = {
              version: 1,
              id: request.id,
              ok: true,
              result: {
                kind: "owner_consent_required",
                code: "CONSENT_OWNER_REQUIRED",
                approvalID,
                approvalContext: q173bContext(request.sessionID),
              },
            };
            responded = "continuation";
          } else {
            const count = (grantCounts.get(request.sessionID) ?? 0) + 1;
            grantCounts.set(request.sessionID, count);
            if (request.sessionID === "r5" && count === 1) {
              response = {
                version: 1,
                id: request.id,
                ok: false,
                error: { code: "CONSENT_APPROVAL_STALE", message: "the owner approval expired" },
              };
              responded = "error";
            } else {
              response = { version: 1, id: request.id, ok: true, result: Q173B_START };
              responded = "start";
            }
          }
          appendFileSync(
            recordFile,
            `${JSON.stringify({ sessionID: request.sessionID, payload, grant, responded, ...(approvalID ? { approvalID } : {}) })}\n`,
          );
          sock.write(`${JSON.stringify(response)}\n`);
        }
        buffers.set(sock, rx);
      },
    },
  });
  let child: ReturnType<typeof Bun.spawn> | null = null;
  try {
    child = Bun.spawn(["bun", "-e", Q173B_CHILD], {
      cwd: `${import.meta.dir}/../..`,
      env: { ...process.env, ARM: arm, BROKER_SOCKET: socketPath, RECORD_FILE: recordFile },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (exitCode !== 0) throw new Error(`q173b ${arm} child failed: ${stderr}`);
    const line = stdout.trim().split("\n").pop();
    if (line === undefined) throw new Error("q173b child produced no output");
    const records = readFileSync(recordFile, "utf8").trim().split("\n").filter(Boolean).map((entry) => JSON.parse(entry) as Q173BWire);
    return { facts: JSON.parse(line), records };
  } finally {
    child?.kill();
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}

interface Q173BRealRun {
  facts: any;
  records: Q173BWire[];
  h: Harness;
}

/**
 * Drives the REAL broker `buildReviewStartOp` fixture from the plugin child over
 * a real recording Unix socket. Only the host prompt (ask/assertPermission) and
 * the provider runtime are stand-ins; the consent store, owner-approval store,
 * git identity, ownership writes and audit bytes are the real broker's.
 */
async function runQ173BRealSide(opts: {
  arm: string;
  side: "v1" | "v2";
  inject?: "none" | "consent" | "hostApproval" | "both";
  ask?: "approve" | "reject";
  prepare?: (h: Harness) => void;
  existing?: Harness;
}): Promise<Q173BRealRun> {
  const h = opts.existing ?? harness();
  const session = `${opts.arm}-${opts.side}`;
  h.store.touch(session, { agent: "gentle-orchestrator" });
  opts.prepare?.(h);
  const dir = mkdtempSync(join(h.base, "wire-"));
  const recordFile = join(dir, "wire.ndjson");
  const socketPath = join(dir, "broker.sock");
  writeFileSync(recordFile, "");
  const op = buildReviewStartOp(h.sddCtx);
  const buffers = new WeakMap<object, Buffer>();
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      data(sock, chunk) {
        let rx = Buffer.concat([buffers.get(sock) ?? Buffer.alloc(0), Buffer.from(chunk)]);
        let newline: number;
        while ((newline = rx.indexOf(0x0a)) !== -1) {
          const line = rx.subarray(0, newline).toString("utf8");
          rx = rx.subarray(newline + 1);
          if (line.trim().length === 0) continue;
          const request = JSON.parse(line) as {
            id: string;
            sessionID: string;
            agent?: string;
            payload?: Record<string, unknown>;
          };
          const payload = request.payload ?? {};
          const grant = payload.hostApproval !== undefined;
          void (async () => {
            let response: Record<string, unknown>;
            let responded: Q173BWire["responded"];
            let approvalID: string | undefined;
            try {
              const result = (await op({
                version: 1,
                id: request.id,
                operation: "reviewStart",
                sessionID: request.sessionID,
                ...(request.agent === undefined ? {} : { agent: request.agent }),
                payload,
              } as BrokerRequestEnvelope)) as unknown as Record<string, unknown>;
              approvalID = result.kind === "owner_consent_required" ? (result.approvalID as string) : undefined;
              responded = approvalID === undefined ? "start" : "continuation";
              response = { version: 1, id: request.id, ok: true, result };
            } catch (error) {
              responded = "error";
              response = {
                version: 1,
                id: request.id,
                ok: false,
                error: {
                  code: (error as { code?: string }).code ?? "internal",
                  message: error instanceof Error ? error.message : String(error),
                },
              };
            }
            appendFileSync(
              recordFile,
              `${JSON.stringify({ sessionID: request.sessionID, payload, grant, responded, ...(approvalID ? { approvalID } : {}) })}\n`,
            );
            sock.write(`${JSON.stringify(response)}\n`);
          })();
        }
        buffers.set(sock, rx);
      },
    },
  });
  let child: ReturnType<typeof Bun.spawn> | null = null;
  try {
    child = Bun.spawn(["bun", "-e", Q173B_CHILD], {
      cwd: `${import.meta.dir}/../..`,
      env: {
        ...process.env,
        ARM: opts.arm,
        SIDE: opts.side,
        PROJECT_DIR: h.repo,
        BASE_REF: h.tip,
        INJECT: opts.inject ?? "none",
        ASK: opts.ask ?? "approve",
        BROKER_SOCKET: socketPath,
        RECORD_FILE: recordFile,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (exitCode !== 0) throw new Error(`q173b real ${opts.arm}/${opts.side} child failed: ${stderr}`);
    const line = stdout.trim().split("\n").pop();
    if (line === undefined) throw new Error("q173b real child produced no output");
    const records = readFileSync(recordFile, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((entry) => JSON.parse(entry) as Q173BWire);
    return { facts: JSON.parse(line), records, h };
  } finally {
    child?.kill();
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}

interface StoredConsent {
  records: Array<{
    label: string;
    candidate?: { kind: string; sha?: string; name?: string };
    consumedAt?: string;
    events: Array<{ event: string; lineage?: string; reason?: string; candidate?: unknown }>;
  }>;
}

/** The consent audit exactly as the REAL broker wrote it, read from raw bytes. */
function storedConsent(h: Harness): StoredConsent {
  return JSON.parse(readFileSync(consentFile(h), "utf8")) as StoredConsent;
}

function q173bPrompt(facts: any, side: "v1" | "v2"): Record<string, any> {
  const capture = (side === "v1" ? facts.v1Capture : facts.v2Capture)[0];
  return capture.metadata;
}

function q173bResult(value: unknown): any {
  if (typeof value === "string") return JSON.parse(value);
  if (value !== null && typeof value === "object" && typeof (value as { content?: unknown }).content === "string") {
    return JSON.parse((value as { content: string }).content);
  }
  throw new Error(`unexpected tool result shape: ${JSON.stringify(value)}`);
}

test("R1/R2: a real owner approval sends exactly one grant with the broker ID; tokens/base/evidence unchanged (V1+V2)", async () => {
  const { facts } = await runQ173BArm("approve");
  expect(facts.declaresHostApproval).toBe(false);
  expect(facts.declaresConsent).toBe(true);
  for (const side of ["v1", "v2"] as const) {
    const outcome = facts[side];
    expect(outcome.error).toBeUndefined();
    expect(q173bResult(outcome.result).json.lineage_id).toBe("review-lineage1");
    expect(facts[`${side}Asked`]).toBe(1);
    const wire = facts[`${side}Wire`] as Q173BWire[];
    expect(wire).toHaveLength(2);
    const [first, grant] = wire;
    expect(first!.grant).toBe(false);
    expect(first!.responded).toBe("continuation");
    expect(first!.payload).not.toHaveProperty("consent");
    expect(first!.payload).not.toHaveProperty("hostApproval");
    expect(grant!.grant).toBe(true);
    expect(grant!.responded).toBe("start");
    expect(grant!.payload.consent).toBe("granted");
    expect(grant!.payload.hostApproval).toEqual({ approvalID: first!.approvalID });
    for (const key of ["agent", "baseRef", "target", "targetEvidence", "projection", "committedOnly", "lenses", "lensesReason"]) {
      expect(grant!.payload[key]).toEqual(first!.payload[key]);
    }
    const prompt = q173bPrompt(facts, side);
    expect(prompt.headline).toBe(REVIEW_OWNER_CONSENT_HEADLINE);
    expect(prompt.consentText).toBe(REVIEW_OWNER_CONSENT_TEXT);
    expect(prompt.projectRoot).toBe("/work/project");
    expect(prompt.baseCommit).toBe("a".repeat(40));
    expect(prompt.target).toBe("target-1");
    expect(prompt.targetEvidence).toBe("evidence-1");
    expect(prompt.sessionID).toBe(side === "v1" ? "approve-v1" : "approve-v2");
    expect(prompt.agent).toBe("pm-odd");
    expect(prompt.oneCall).toContain("exactly one START call");
    expect(prompt).not.toHaveProperty("tokenDigest");
  }
});

test("R2: a deferred owner assertion makes zero second calls while pending, then exactly one (V1+V2)", async () => {
  const { facts } = await runQ173BArm("deferred");
  for (const side of ["v1", "v2"] as const) {
    expect(facts[side].error).toBeUndefined();
    const captures = facts[`${side}Capture`] as any[];
    const pending = captures.find((entry) => entry && entry.pendingBefore !== undefined);
    expect(pending).toBeDefined();
    expect(pending.pendingBefore).toBe(1);
    expect(pending.pendingAfter).toBe(1);
    const wire = facts[`${side}Wire`] as Q173BWire[];
    expect(wire).toHaveLength(2);
    expect(wire[1]!.payload.hostApproval).toEqual({ approvalID: wire[0]!.approvalID });
  }
});

test("R1: a model-supplied consent/hostApproval is dropped before the first call and cannot mint", async () => {
  const { facts } = await runQ173BArm("forged");
  for (const side of ["v1", "v2"] as const) {
    const wire = facts[`${side}Wire`] as Q173BWire[];
    expect(wire[0]!.payload).not.toHaveProperty("consent");
    expect(wire[0]!.payload).not.toHaveProperty("hostApproval");
    expect(wire[1]!.payload.consent).toBe("granted");
    expect(wire[1]!.payload.hostApproval).toEqual({ approvalID: wire[0]!.approvalID });
    expect((wire[1]!.payload.hostApproval as { approvalID: string }).approvalID).not.toBe("0".repeat(32));
  }
});

test("R4: a REAL Q162 direct record funds one START with zero prompts and real audit bytes (V1+V2)", async () => {
  for (const side of ["v1", "v2"] as const) {
    const { facts, h } = await runQ173BRealSide({
      arm: "r4-direct",
      side,
      prepare: (fixture) => {
        // REAL Q162 direct record, written by the real consent store.
        recordCommit(fixture, fixture.tip);
        // A REAL labelled-chain record coexists in the same store. The public
        // START schema takes chainID only with a stage (Q201), so the plugin can
        // never name this chain start; the broker-side R4 test covers that arm.
        recordLabel(fixture, ["change-a"]);
        chainWith(fixture, "repo", "change-a");
      },
    });
    expect(facts.declaresHostApproval).toBe(false);
    expect(facts.declaresChainID).toBe(true);
    expect(facts.result.error).toBeUndefined();
    expect(q173bResult(facts.result.result).json.lineage_id).toBe("review-lineage1");
    // The assertion spy is the host prompt: a pre-approved start never asks.
    expect(facts.asked).toBe(0);
    const wire = facts.wire as Q173BWire[];
    expect(wire).toHaveLength(1);
    expect(wire[0]!.responded).toBe("start");
    expect(wire[0]!.grant).toBe(false);
    expect(wire[0]!.payload).not.toHaveProperty("consent");
    expect(wire[0]!.payload).not.toHaveProperty("hostApproval");
    // The REAL provider runtime starts exactly once, on broker-selected consent.
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({ consent: "granted", committedOnly: true, pinnedHead: h.tip });
    // Read the audit from the store BYTES the broker wrote, never a success shape
    // synthesized by the test.
    const stored = storedConsent(h);
    const direct = stored.records.find(
      (record) => record.candidate?.kind === "commit" && record.candidate.sha === h.tip,
    );
    expect(direct).toBeDefined();
    expect(direct!.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUMED"]);
    expect(direct!.consumedAt).toBeDefined();
    expect(direct!.events[2]!.lineage).toBe("review-lineage1");
    const chain = stored.records.find((record) => record.candidate === undefined);
    expect(chain!.events.map((event) => event.event)).toEqual(["RECORDED"]);
    expect(readLineageOwner(h.ctx, "repo", "review-lineage1")).toBeDefined();
  }
});

test("R4: a moved pinned HEAD through the REAL fixture refuses with zero START and real CONSUME_FAILED bytes", async () => {
  const h = harness();
  recordCommit(h, h.tip);
  const original = h.ctx.git.spawn;
  let headCalls = 0;
  h.ctx.git.spawn = async (argv, opts) => {
    if (argv[0] === "git" && argv.includes("HEAD^{commit}")) {
      headCalls += 1;
      // The direct path reads HEAD to reserve, then re-reads it at the pin
      // re-verify immediately before dispatch. Move it on that second read.
      if (headCalls === 2) {
        writeFileSync(join(h.repo, "src", "a.txt"), "moved before dispatch\n");
        commitAll(h.repo, "moved before dispatch");
      }
    }
    return original(argv, opts);
  };
  const { facts } = await runQ173BRealSide({ arm: "r4-pin", side: "v1", existing: h, ask: "approve" });
  expect(facts.result.error).toBeDefined();
  expect(String(facts.result.error.message)).toMatch(/moved before dispatch|no longer the repository HEAD/);
  expect(h.calls).toHaveLength(0);
  const wire = facts.wire as Q173BWire[];
  expect(wire).toHaveLength(1);
  expect(wire[0]!.responded).toBe("error");
  // The pin failure is completed in the real store, not left dangling.
  const record = storedConsent(h).records[0]!;
  expect(record.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUME_FAILED"]);
  expect(record.consumedAt).toBeDefined();
});

/**
 * F1: a plugin-local refusal must not disclose the pending correlation ID. Deep
 * scan every key and string plus the serialized form, so neither a renamed key
 * nor a nested value can smuggle it to the model.
 */
function assertNoApprovalID(value: unknown, continuationIDs: readonly string[]): void {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  for (const id of continuationIDs) expect(serialized, "serialized refusal").not.toContain(id);
  expect(serialized, "serialized refusal").not.toMatch(/[0-9a-f]{32}/);
  const walk = (node: unknown, path: string): void => {
    if (Array.isArray(node)) {
      node.forEach((entry, index) => walk(entry, `${path}[${index}]`));
      return;
    }
    if (node !== null && typeof node === "object") {
      for (const [key, entry] of Object.entries(node)) {
        expect(key, `${path} key`).not.toMatch(/approval/i);
        walk(entry, `${path}.${key}`);
      }
      return;
    }
    if (typeof node === "string") expect(node, path).not.toMatch(/[0-9a-f]{32}/);
  };
  walk(value, "$");
}

const Q173B_REJECTIONS: Array<[string, string]> = [
  ["reject-throw", "CONSENT_OWNER_DECLINED"],
  ["reject-false", "CONSENT_OWNER_DECLINED"],
  ["cancel", "CONSENT_OWNER_DECLINED"],
  ["unexpected", "CONSENT_OWNER_UNAVAILABLE"],
  ["unavailable", "CONSENT_OWNER_UNAVAILABLE"],
];

for (const [arm, code] of Q173B_REJECTIONS) {
  test(`R3 ${arm}: a non-void owner answer is a typed local refusal with zero grants (V1+V2)`, async () => {
    const { facts, records } = await runQ173BArm(arm);
    for (const side of ["v1", "v2"] as const) {
      expect(facts[side].error).toBeUndefined();
      const refusal = q173bResult(facts[side].result);
      expect(refusal.kind).toBe("owner_consent_local");
      expect(refusal.code).toBe(code);
      expect(refusal.source).toBe("plugin");
      // F1: the live pending ID must NOT reach the model. The same session can
      // resend reviewStart with a disclosed ID as hostApproval, and the broker
      // would dispatch the declined start. Assert absence structurally and in
      // the serialized result, against the continuation ID the broker minted.
      const continuationIDs = records
        .filter((entry) => entry.responded === "continuation" && entry.sessionID === `${arm}-${side}`)
        .map((entry) => entry.approvalID!)
        .filter((id): id is string => typeof id === "string");
      expect(continuationIDs.length).toBeGreaterThan(0);
      assertNoApprovalID(refusal, continuationIDs);
      expect(facts[`${side}Asked`]).toBe(1);
      const wire = facts[`${side}Wire`] as Q173BWire[];
      expect(wire).toHaveLength(1);
      expect(wire[0]!.responded).toBe("continuation");
      expect(wire[0]!.grant).toBe(false);
    }
    // No START, grant, acknowledgement, ownership or audit write occurred: the
    // wire only carries the non-granting continuation.
    expect(records.filter((entry) => entry.responded === "start")).toHaveLength(0);
    expect(records.filter((entry) => entry.grant)).toHaveLength(0);
  });
}

// ---------------------------------------------------------------------------
// F3 (Tier 4 r1) — forged model authority through BOTH adapters, with the host
// rejecting. `consent` is not in the model allowlist and `hostApproval` is
// assembled only AFTER the owner assertion, so neither forged field may reach
// the broker, and a rejected assertion sends no granting request.
// ---------------------------------------------------------------------------

for (const injected of ["consent", "hostApproval", "both"] as const) {
  test(`F3 ${injected}: a forged model field never reaches the broker and a host rejection sends no grant (V1+V2)`, async () => {
    for (const side of ["v1", "v2"] as const) {
      const h = harness();
      // A REAL labelled-chain record gives the fixture non-empty audit bytes.
      recordLabel(h, ["change-a"]);
      chainWith(h, "repo", "change-a");
      const before = readFileSync(consentFile(h), "utf8");
      const { facts } = await runQ173BRealSide({
        arm: `f3-${injected}`,
        side,
        existing: h,
        inject: injected,
        ask: "reject",
      });
      const refusal = q173bResult(facts.result.result);
      expect(refusal.kind).toBe("owner_consent_local");
      expect(refusal.source).toBe("plugin");
      expect(facts.declaresHostApproval).toBe(false);
      expect(facts.asked).toBe(1);
      const wire = facts.wire as Q173BWire[];
      expect(wire).toHaveLength(1);
      expect(wire[0]!.grant).toBe(false);
      expect(wire[0]!.responded).toBe("continuation");
      expect(wire[0]!.payload).not.toHaveProperty("consent");
      expect(wire[0]!.payload).not.toHaveProperty("hostApproval");
      // No START, grant, acknowledgement, ownership or audit write.
      expect(h.calls).toHaveLength(0);
      expect(h.ackCalls).toHaveLength(0);
      expect(readLineageOwnerAbsent(h)).toBe(true);
      expect(readFileSync(consentFile(h), "utf8")).toBe(before);

      // Same-harness control: a real owner approval still starts exactly once,
      // and the handler assembles the grant's hostApproval post-filter.
      const control = await runQ173BRealSide({
        arm: `f3-${injected}-control`,
        side,
        existing: h,
        inject: "none",
        ask: "approve",
      });
      expect(q173bResult(control.facts.result.result).json.lineage_id).toBe("review-lineage1");
      expect(control.facts.asked).toBe(1);
      const controlWire = control.facts.wire as Q173BWire[];
      expect(controlWire).toHaveLength(2);
      expect(controlWire[1]!.grant).toBe(true);
      expect((controlWire[1]!.payload.hostApproval as { approvalID: string }).approvalID).not.toBe("0".repeat(32));
      expect(h.calls).toHaveLength(1);
      expect(h.ackCalls).toHaveLength(0);
      // Neither arm spent the labelled-chain record: its bytes are unchanged.
      expect(readFileSync(consentFile(h), "utf8")).toBe(before);
      expect(readLineageOwner(h.ctx, "repo", "review-lineage1")).toBeDefined();
    }
  });
}

test("R5: a second-call refusal is terminal; a no-approval retry cannot START; a fresh approval starts once", async () => {
  const { facts } = await runQ173BArm("r5");
  expect(facts.exec1.error.code).toBe("CONSENT_APPROVAL_STALE");
  const refused = q173bResult(facts.exec2.result);
  expect(refused.kind).toBe("owner_consent_local");
  expect(refused.code).toBe("CONSENT_OWNER_DECLINED");
  expect(q173bResult(facts.exec3.result).json.lineage_id).toBe("review-lineage1");
  expect(facts.asks).toEqual([1, 1, 1]);
  const wire = facts.wire as Q173BWire[];
  expect(wire).toHaveLength(5);
  const grants = wire.filter((entry) => entry.grant);
  expect(grants).toHaveLength(2);
  expect(grants[0]!.responded).toBe("error");
  expect(grants[1]!.responded).toBe("start");
  const continuations = wire.filter((entry) => entry.responded === "continuation");
  expect(new Set(continuations.map((entry) => entry.approvalID)).size).toBe(3);
  // The failed approval ID is never retried: every grant carries a distinct,
  // fresh broker ID minted by the preceding continuation.
  expect(grants[0]!.payload.hostApproval).toEqual({ approvalID: continuations[0]!.approvalID });
  expect(grants[1]!.payload.hostApproval).toEqual({ approvalID: continuations[2]!.approvalID });
});
