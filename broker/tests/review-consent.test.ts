/**
 * P1e t2: owner-only advance-consent store (reviewConsentRecord/List/Revoke).
 *
 * Contract for the broker-side store: day-stamped records keyed
 * (projectID, owner-declared change label), append-only audit events, atomic
 * whole-file writes, and the owner-only boundary. The ENFORCING layer is the
 * broker and it uses POSITIVE proof (F1 correction): every request must carry an
 * ownerProof HMAC over the operation and payload, verified against the
 * broker-provisioned credential (owner-auth.ts). A fresh session id the store
 * has never seen is therefore refused exactly like a known agent session, and the
 * store is never consulted for authorization. The plugin surface is a
 * DOCUMENTING layer: the three operation names never appear in an agent tool
 * inventory (pinned below with a known agent tool as the positive control).
 *
 * Transport behavior (no session record for the fixed sandboxctl identity) is
 * pinned by review-consent-transport.test.ts through the real Unix socket.
 *
 * Expiry is RECORDED here (validUntil = end of the confirming local day) but is
 * NOT enforced at review start: consumption is q102-p1e-t3.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPTURE_LINEAGE_UNKNOWN, CaptureBindingError, readLineageOwner } from "../src/advisor-lineages.ts";
import { defaultConfig } from "../src/config.ts";
import {
  assertOwnerProof,
  buildOwnerProof,
  ensureOwnerCredential,
  ownerCredentialPath,
  readOwnerCredential,
} from "../src/owner-auth.ts";
import { PolicyError } from "../src/policy.ts";
import { ROLES, classifyOperation, decide } from "../src/role-policy.ts";
import {
  buildReviewConsentListOp,
  buildReviewConsentRecordOp,
  buildReviewConsentRevokeOp,
  consentActive,
  endOfLocalDay,
  finalizeReviewConsent,
  recordConsentConsumptionFailure,
  reserveDirectReviewConsent,
  reserveReviewConsent,
  reviewConsentList,
  reviewConsentRecord,
  reviewConsentRevoke,
  type ConsentEvent,
  type ConsentRecord,
} from "../src/review-consent.ts";
import {
  buildReviewAcknowledgeApprovedOp,
  buildReviewCaptureRefuterOp,
  buildReviewCaptureResultOp,
  buildReviewStartOp,
  type SddOpContext,
} from "../src/sdd-service.ts";
import { SddRuntimeError, SddRuntimeExecutor, type SddRuntimeResult } from "../src/sdd-runtime.ts";
import type { SpawnFn } from "../src/msb.ts";
import { chainConsentBinding, chainCreate } from "../src/staging-chain.ts";
import type { OpContext } from "../src/service.ts";
import { SessionStore, StateError } from "../src/state.ts";
import { OPERATIONS, type BrokerRequestEnvelope } from "../src/types.ts";
import { assertPayloadKeys, ValidationError } from "../src/validation.ts";

const CONSENT_OPS = ["reviewConsentRecord", "reviewConsentList", "reviewConsentRevoke"] as const;
const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface Harness {
  base: string;
  repo: string;
  stateDir: string;
  store: SessionStore;
  ctx: OpContext;
  /** The broker-provisioned credential the owner proof is signed with. */
  secret: Buffer;
}

function harness(projectSubdir = "repo"): Harness {
  const base = mkdtempSync(join(tmpdir(), "review-consent-"));
  roots.push(base);
  const repo = join(base, projectSubdir);
  const stateDir = join(base, "state");
  for (const dir of [repo, stateDir]) mkdirSync(dir, { recursive: true });
  const store = new SessionStore(stateDir);
  const ctx = {
    config: defaultConfig({ stateDir, projects: [{ id: "repo", path: repo }] }),
    store,
    // Q162 AC1 fix cycle: recording-time branch resolution goes through the
    // broker's own git seam (ctx.git.spawn). The harness executes it for real
    // against the throwaway repository; nothing here builds a shell string.
    git: { spawn: spawnRealGit, runnerMode: "real" as const },
  } as unknown as OpContext;
  // BrokerServer.start() does this before listening; a direct-handler test must too.
  ensureOwnerCredential(stateDir);
  return { base, repo, stateDir, store, ctx, secret: readOwnerCredential(stateDir) };
}

/** A git spawn result from a real `git` process (argv vector, exact cwd/env). */
const spawnRealGit: OpContext["git"]["spawn"] = async (argv, opts) => {
  const [binary, ...args] = argv;
  const result = spawnSync(binary!, args, {
    cwd: opts?.cwd ?? process.cwd(),
    encoding: "utf8",
    env: { ...process.env, ...(opts?.env ?? {}) },
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    timedOut: false,
  };
};

/** Positive control for every git-failure refusal: a git that always fails. */
const failingGit: OpContext["git"]["spawn"] = async () => ({
  status: 1,
  stdout: "",
  stderr: "git failed",
  timedOut: false,
});

/** Run git for the test fixture itself (never the broker seam). */
function gitIn(dir: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "consent-test",
      GIT_AUTHOR_EMAIL: "consent-test@example.invalid",
      GIT_COMMITTER_NAME: "consent-test",
      GIT_COMMITTER_EMAIL: "consent-test@example.invalid",
    },
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** The repository's current HEAD commit, as git reports it. */
function gitTip(dir: string): string {
  const head = gitIn(dir, ["rev-parse", "--verify", "HEAD"]);
  expect(head.status).toBe(0);
  return head.stdout.trim();
}

/** Stage everything and commit; returns the new tip. */
function commitAll(dir: string, message: string): string {
  expect(gitIn(dir, ["add", "--all"]).status).toBe(0);
  expect(gitIn(dir, ["commit", "--quiet", "-m", message]).status).toBe(0);
  return gitTip(dir);
}

/** Turn the harness project root into a real repository with one commit on `main`. */
function initRepo(dir: string): string {
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "a.txt"), "one\n");
  expect(gitIn(dir, ["init", "--quiet"]).status).toBe(0);
  // An explicit unborn branch name, so the fixture never depends on the host's
  // init.defaultBranch setting.
  expect(gitIn(dir, ["checkout", "-B", "main"]).status).toBe(0);
  return commitAll(dir, "initial");
}

/** A proof exactly as sandboxctl builds it for one operation and payload. */
const proofFor = (
  h: Harness,
  operation: string,
  projectDir: string,
  labels: string[],
  note: string,
  now: Date = new Date(),
): string => buildOwnerProof(h.secret, operation, { projectDir, labels, note }, now);

const req = (operation: string, sessionID: string, payload: Record<string, unknown>): BrokerRequestEnvelope =>
  ({ version: 1, id: `${operation}-${sessionID}`, operation, sessionID, payload }) as BrokerRequestEnvelope;

/** Local 2026-11-16 10:30; dates are local on purpose (validUntil is a local day). */
const DAY = new Date(2026, 10, 16, 10, 30, 0, 0);
const NEXT_DAY = new Date(2026, 10, 17, 9, 0, 0, 0);
const storePath = (h: Harness) => join(h.stateDir, "review-consent", "repo.json");

describe("store: day-stamped records and append-only audit events", () => {
  test("one call records a list of labels; validUntil is the end of the confirming LOCAL day", () => {
    const h = harness();
    const records = reviewConsentRecord(h.ctx, "repo", {
      labels: ["change-a", "change-b"],
      note: "owner confirmed the 2026-11-16 schedule",
      now: DAY,
    });
    expect(records).toHaveLength(2);
    const [a, b] = records as [ConsentRecord, ConsentRecord];
    expect(a.label).toBe("change-a");
    expect(b.label).toBe("change-b");
    expect(a.projectID).toBe("repo");
    expect(a.validUntil).toBe(endOfLocalDay(DAY));
    expect(a.createdAt).toBe(DAY.toISOString());
    expect(a.note).toBe("owner confirmed the 2026-11-16 schedule");
    expect(a.revokedAt).toBeUndefined();
    expect(a.events).toEqual([
      { event: "RECORDED", at: DAY.toISOString(), note: "owner confirmed the 2026-11-16 schedule", day: "2026-11-16" },
    ]);

    const end = new Date(a.validUntil);
    expect([end.getFullYear(), end.getMonth(), end.getDate()]).toEqual([2026, 10, 16]);
    expect([end.getHours(), end.getMinutes(), end.getSeconds(), end.getMilliseconds()]).toEqual([23, 59, 59, 999]);
    expect(end.getTime()).toBeGreaterThan(DAY.getTime());
  });

  test("the whole-file write is atomic: no temp file survives, and list reads the same bytes", () => {
    const h = harness();
    const records = reviewConsentRecord(h.ctx, "repo", { labels: ["change-a"], note: "owner note", now: DAY });
    expect(readdirSync(join(h.stateDir, "review-consent"))).toEqual(["repo.json"]);
    const raw = JSON.parse(readFileSync(storePath(h), "utf8")) as { records: ConsentRecord[] };
    expect(raw.records.map((record) => record.label)).toEqual(["change-a"]);
    expect(reviewConsentList(h.ctx, "repo").records).toEqual(records);
  });

  test("a duplicate active label is refused; the next day re-arms it and keeps the audit trail", () => {
    const h = harness();
    reviewConsentRecord(h.ctx, "repo", { labels: ["same-change"], note: "first", now: DAY });
    // R3-002: the legacy (candidate-less) refusal keeps its baseline wording exactly.
    expect(() => reviewConsentRecord(h.ctx, "repo", { labels: ["same-change"], note: "second", now: DAY })).toThrow(
      `consent for "same-change" is already active until ${endOfLocalDay(DAY)} (CONSENT_DUPLICATE_ACTIVE)`,
    );

    const [rearmed] = reviewConsentRecord(h.ctx, "repo", { labels: ["same-change"], note: "next day", now: NEXT_DAY });
    expect(rearmed!.validUntil).toBe(endOfLocalDay(NEXT_DAY));
    expect(rearmed!.createdAt).toBe(DAY.toISOString()); // creation is never rewritten
    expect(rearmed!.note).toBe("next day");
    expect(rearmed!.events.map((event) => event.event)).toEqual(["RECORDED", "RECORDED"]);
    expect(rearmed!.events.map((event) => event.day)).toEqual(["2026-11-16", "2026-11-17"]);
  });

  test("consentActive is true through validUntil and false after it or once revoked", () => {
    const h = harness();
    const [record] = reviewConsentRecord(h.ctx, "repo", { labels: ["change-a"], note: "owner note", now: DAY });
    const until = Date.parse(record!.validUntil);
    expect(consentActive(record!, DAY)).toBe(true);
    expect(consentActive(record!, new Date(until))).toBe(true);
    expect(consentActive(record!, new Date(until + 1))).toBe(false);
    expect(consentActive({ ...record!, revokedAt: DAY.toISOString() }, DAY)).toBe(false);
  });
});

describe("store: typed refusals", () => {
  test("refuses empty, over-long, malformed or repeated labels before writing anything", () => {
    const h = harness();
    const cases: Array<[unknown, RegExp]> = [
      [[], /CONSENT_LABELS_REQUIRED/],
      ["change-a", /CONSENT_LABELS_REQUIRED/],
      [["ok", "ok"], /CONSENT_LABEL_DUPLICATE_REQUEST/],
      [[""], /CHAIN_LABEL_REQUIRED/],
      [[" padded"], /CHAIN_LABEL_REQUIRED/],
      [["-flag"], /CHAIN_LABEL_INVALID/],
      [["a/b"], /CHAIN_LABEL_INVALID/],
      [["x".repeat(121)], /CHAIN_LABEL_TOO_LONG/],
      [Array.from({ length: 33 }, (_, i) => `label-${i}`), /CONSENT_LABELS_TOO_MANY/],
    ];
    for (const [labels, pattern] of cases) {
      expect(() => reviewConsentRecord(h.ctx, "repo", { labels, note: "owner note", now: DAY })).toThrow(pattern);
    }
    expect(existsSync(storePath(h))).toBe(false);
  });

  test("refuses an empty, over-long or control-carrying owner note before writing anything", () => {
    const h = harness();
    for (const note of ["", "   ", "n".repeat(4001), "bad\u0000note"]) {
      expect(() => reviewConsentRecord(h.ctx, "repo", { labels: ["change-a"], note, now: DAY })).toThrow(ValidationError);
    }
    expect(existsSync(storePath(h))).toBe(false);
  });

  test("refuses an unknown label and an already revoked label", () => {
    const h = harness();
    reviewConsentRecord(h.ctx, "repo", { labels: ["change-a"], note: "owner note", now: DAY });
    expect(() => reviewConsentRevoke(h.ctx, "repo", { labels: ["missing"], note: "revoke", now: DAY })).toThrow(
      /CONSENT_UNKNOWN_LABEL/,
    );
    reviewConsentRevoke(h.ctx, "repo", { labels: ["change-a"], note: "scope revised", now: DAY });
    expect(() => reviewConsentRevoke(h.ctx, "repo", { labels: ["change-a"], note: "again", now: DAY })).toThrow(
      /CONSENT_ALREADY_REVOKED/,
    );
  });

  test("refuses a corrupt store instead of guessing", () => {
    const h = harness();
    mkdirSync(join(h.stateDir, "review-consent"), { recursive: true });
    writeFileSync(storePath(h), "{not json");
    expect(() => reviewConsentList(h.ctx, "repo")).toThrow(StateError);
    writeFileSync(storePath(h), JSON.stringify({ records: [{ label: 7 }] }));
    expect(() => reviewConsentList(h.ctx, "repo")).toThrow(/corrupt review-consent record/);
  });
});

describe("revoke: explicit owner revocation", () => {
  test("appends a REVOKED event, voids the record, and a later explicit record re-arms it", () => {
    const h = harness();
    reviewConsentRecord(h.ctx, "repo", { labels: ["change-a"], note: "owner note", now: DAY });
    const [revoked] = reviewConsentRevoke(h.ctx, "repo", { labels: ["change-a"], note: "scope revised before review", now: DAY });
    expect(revoked!.revokedAt).toBe(DAY.toISOString());
    expect(revoked!.events.at(-1)).toMatchObject({ event: "REVOKED", note: "scope revised before review", day: "2026-11-16" });
    expect(consentActive(revoked!, DAY)).toBe(false);

    const [again] = reviewConsentRecord(h.ctx, "repo", { labels: ["change-a"], note: "re-confirmed", now: DAY });
    expect(again!.revokedAt).toBeUndefined();
    expect(again!.events.map((event) => event.event)).toEqual(["RECORDED", "REVOKED", "RECORDED"]);
  });
});

/** Q196: the candidate tree the stub provider negotiates, and the label bound to it. */
const START_TREE = "b".repeat(40);
const bound = (label: string, tree = START_TREE) => `${label}:${tree}`;

describe("owner-only authorization: POSITIVE proof, never absence of a record", () => {
  test("refuses a forged fresh session id with no proof, and every other non-owner shape", async () => {
    const h = harness();
    // F1: a caller that picks a session id the store has never seen passed the
    // old, absence-based check. It must now be refused exactly like a known
    // agent session, with a typed policy refusal and no store write.
    h.store.touch("agent-session", { agent: "gentle-orchestrator" });
    const payload = { projectDir: h.repo, labels: [bound("change-a")], note: "owner confirmed" };

    for (const sessionID of ["forged-fresh-id", "agent-session"]) {
      await expect(
        buildReviewConsentRecordOp(h.ctx)(req("reviewConsentRecord", sessionID, payload)),
      ).rejects.toBeInstanceOf(PolicyError);
      await expect(
        buildReviewConsentRecordOp(h.ctx)(req("reviewConsentRecord", sessionID, payload)),
      ).rejects.toThrow(/OWNER_PROOF_REQUIRED/);
      await expect(
        buildReviewConsentRevokeOp(h.ctx)(req("reviewConsentRevoke", sessionID, payload)),
      ).rejects.toThrow(/OWNER_PROOF_REQUIRED/);
      await expect(
        buildReviewConsentListOp(h.ctx)(req("reviewConsentList", sessionID, { projectDir: h.repo })),
      ).rejects.toThrow(/OWNER_PROOF_REQUIRED/);
    }
    expect(existsSync(storePath(h))).toBe(false);
  });

  test("a captured proof cannot authorize a different operation, project, label set or note", async () => {
    const h = harness();
    const otherProject = join(h.base, "other-repo");
    mkdirSync(otherProject, { recursive: true });
    const valid = proofFor(h, "reviewConsentRecord", h.repo, [bound("change-a")], "owner confirmed");
    const stale = proofFor(h, "reviewConsentRecord", h.repo, [bound("change-a")], "owner confirmed", new Date(Date.now() - 600_000));
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      [
        "labels widened",
        { projectDir: h.repo, labels: [bound("change-a"), bound("change-b")], note: "owner confirmed", ownerProof: valid },
        /OWNER_PROOF_INVALID/,
      ],
      [
        "note changed",
        { projectDir: h.repo, labels: [bound("change-a")], note: "a different statement", ownerProof: valid },
        /OWNER_PROOF_INVALID/,
      ],
      ["project changed", { projectDir: otherProject, labels: [bound("change-a")], note: "owner confirmed", ownerProof: valid }, /OWNER_PROOF_INVALID/],
      ["proof is garbage", { projectDir: h.repo, labels: [bound("change-a")], note: "owner confirmed", ownerProof: "not-a-proof" }, /OWNER_PROOF_INVALID/],
      ["proof is stale", { projectDir: h.repo, labels: [bound("change-a")], note: "owner confirmed", ownerProof: stale }, /OWNER_PROOF_STALE/],
    ];
    for (const [label, payload, pattern] of cases) {
      await expect(
        buildReviewConsentRecordOp(h.ctx)(req("reviewConsentRecord", `replay-${label.replaceAll(" ", "-")}`, payload)),
      ).rejects.toThrow(pattern);
    }
    // Same payload, different operation: the operation is inside the tag.
    await expect(
      buildReviewConsentRevokeOp(h.ctx)(
        req("reviewConsentRevoke", "replay-op", { projectDir: h.repo, labels: [bound("change-a")], note: "owner confirmed", ownerProof: valid }),
      ),
    ).rejects.toThrow(/OWNER_PROOF_INVALID/);
    // Positive control: the untouched proof does authorize its own payload.
    const recorded = (await buildReviewConsentRecordOp(h.ctx)(
      req("reviewConsentRecord", "owner", {
        projectDir: h.repo,
        labels: [bound("change-a")],
        note: "owner confirmed",
        ownerProof: valid,
      }),
    )) as { records: ConsentRecord[] };
    expect(recorded.records[0]!.label).toBe(bound("change-a"));
  });

  test("the owner proof authorizes record then list from a session id that never gets a record", async () => {
    const h = harness();
    const labels = [bound("change-a")];
    const note = "owner confirmed";
    const recorded = (await buildReviewConsentRecordOp(h.ctx)(
      req("reviewConsentRecord", "sandboxctl", {
        projectDir: h.repo,
        labels,
        note,
        ownerProof: proofFor(h, "reviewConsentRecord", h.repo, labels, note),
      }),
    )) as { projectID: string; records: ConsentRecord[] };
    expect(recorded.projectID).toBe("repo");
    expect(recorded.records[0]!.label).toBe(bound("change-a"));

    const listed = (await buildReviewConsentListOp(h.ctx)(
      req("reviewConsentList", "sandboxctl", {
        projectDir: h.repo,
        ownerProof: proofFor(h, "reviewConsentList", h.repo, [], ""),
      }),
    )) as { records: ConsentRecord[] };
    expect(listed.records).toHaveLength(1);
    // Authorization never consulted the store, so no record exists for the caller.
    expect(h.store.get("sandboxctl")).toBeUndefined();
  });

  test("the op resolves only the exact approved project root", async () => {
    const h = harness();
    const sub = join(h.repo, "sub");
    mkdirSync(sub, { recursive: true });
    await expect(
      buildReviewConsentListOp(h.ctx)(
        req("reviewConsentList", "sandboxctl", { projectDir: sub, ownerProof: proofFor(h, "reviewConsentList", sub, [], "") }),
      ),
    ).rejects.toThrow(/exact approved project root/);
    const exact = (await buildReviewConsentListOp(h.ctx)(
      req("reviewConsentList", "sandboxctl", {
        projectDir: h.repo,
        ownerProof: proofFor(h, "reviewConsentList", h.repo, [], ""),
      }),
    )) as { records: ConsentRecord[] };
    expect(exact.records).toEqual([]);
  });
});

describe("protocol pinning", () => {
  test("the three fixed ops exist, are owner-admin, and no agent role can reach them", () => {
    for (const operation of CONSENT_OPS) {
      expect(OPERATIONS).toContain(operation);
      expect(classifyOperation(operation)).toBe("HOST_ADMIN_STRUCTURED");
      for (const role of ROLES) {
        expect(
          decide({ role, capability: "HOST_ADMIN_STRUCTURED", sessionState: "RESULT_READY", authoritativeLocation: "repo" }).decision,
          `${operation} ${role}`,
        ).toBe("deny");
      }
      expect(
        decide({
          role: "general",
          capability: "HOST_ADMIN_STRUCTURED",
          sessionState: "RESULT_READY",
          authoritativeLocation: "repo",
          isReadOnlyOrchestrator: true,
        }).decision,
      ).toBe("deny");
    }
    // Positive control: a read capability is allowed for the general role.
    expect(decide({ role: "general", capability: "READ_PROJECT", sessionState: "SANDBOX_ACTIVE", authoritativeLocation: "repo" }).decision).toBe(
      "allow",
    );
  });

  test("payload allowlists accept exactly the broker fields, including the owner proof", () => {
    expect(() =>
      assertPayloadKeys("reviewConsentRecord", { projectDir: "/p", labels: ["change-a"], note: "n", ownerProof: "1.a" }),
    ).not.toThrow();
    expect(() => assertPayloadKeys("reviewConsentList", { projectDir: "/p", ownerProof: "1.a" })).not.toThrow();
    expect(() =>
      assertPayloadKeys("reviewConsentRevoke", { projectDir: "/p", labels: ["change-a"], note: "n", ownerProof: "1.a" }),
    ).not.toThrow();
    expect(() =>
      assertPayloadKeys("reviewConsentRecord", {
        projectDir: "/p",
        labels: ["change-a"],
        note: "n",
        ownerProof: "1.a",
        extra: 1,
      }),
    ).toThrow(ValidationError);
  });

  test("the three op names are absent from every OpenCode plugin source; a known agent tool is present", () => {
    const root = join(import.meta.dir, "..", "..", "opencode", "plugins");
    const sources: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.name.endsWith(".ts")) sources.push(readFileSync(path, "utf8"));
      }
    };
    walk(root);
    const all = sources.join("\n");
    // Positive control: the walk really saw the agent-visible host-tool inventory.
    expect(all).toContain("host_review_start");
    expect(all).toContain("host_review_status");
    for (const operation of CONSENT_OPS) expect(all).not.toContain(operation);
  });
});

/**
 * F4: the read path is enforced at the credential itself, so every consent
 * operation inherits the location check through assertOwnerProof.
 */
describe("F4: an exposed credential is refused on the consent read path", () => {
  test("assertOwnerProof refuses when the state dir lies inside a project root", () => {
    const base = mkdtempSync(join(tmpdir(), "owner-credential-read-"));
    roots.push(base);
    const repo = join(base, "repo");
    const exposed = join(repo, "state");
    mkdirSync(exposed, { recursive: true });
    // The broker's configuration names that project root as agent-readable.
    defaultConfig({ stateDir: exposed, projects: [{ id: "repo", path: repo }] });
    const secret = Buffer.alloc(32, 9);
    writeFileSync(ownerCredentialPath(exposed), secret, { mode: 0o600 });
    const fields = { projectDir: repo, labels: [] as string[], note: "" };
    const proof = buildOwnerProof(secret, "reviewConsentList", fields);
    // Even a well-formed, in-window proof is refused: the credential is exposed.
    expect(() => assertOwnerProof(exposed, "reviewConsentList", fields, proof)).toThrow(
      /OWNER_CREDENTIAL_EXPOSED/,
    );
  });
});

// ---------------------------------------------------------------------------
// P1e t3: consuming advance consent at review start
// ---------------------------------------------------------------------------

interface StartHarness {
  base: string;
  repo: string;
  other: string;
  stateDir: string;
  store: SessionStore;
  ctx: OpContext;
  calls: Record<string, unknown>[];
  dispatch: (payload: Record<string, unknown>) => Promise<SddRuntimeResult>;
  /** Q172: the same handler without the harness's default `baseRef`. */
  dispatchRaw: (payload: Record<string, unknown>) => Promise<SddRuntimeResult>;
}

const OK_START: SddRuntimeResult = { status: 0, json: { lineage_id: "review-lineage1" }, stderr: "" };

/**
 * Q172: an explicit review base. Every start that must reach the runtime names
 * one; omission is refused before consent, spawn, or lineage.
 */
const START_BASE = "a".repeat(40);

/** A review-start handler wired to a stub runtime, over two approved projects. */
function startHarness(
  start: (payload: Record<string, unknown>) => Promise<SddRuntimeResult> = async () => OK_START,
): StartHarness {
  const base = mkdtempSync(join(tmpdir(), "review-consent-start-"));
  roots.push(base);
  const repo = join(base, "repo");
  const other = join(base, "other");
  const stateDir = join(base, "state");
  for (const dir of [repo, other, stateDir]) mkdirSync(dir, { recursive: true });
  const store = new SessionStore(stateDir);
  const ctx = {
    config: defaultConfig({ stateDir, projects: [{ id: "repo", path: repo }, { id: "other", path: other }] }),
    store,
    // No real git here: resolve the dummy 40-hex base for the Q192 commit check.
    git: {
      runnerMode: "planned" as const,
      spawn: async (argv: string[]) => ({
        status: 0,
        stdout: argv.includes("rev-parse") ? `${START_BASE}\n` : "",
        stderr: "",
        timedOut: false,
      }),
    },
  } as unknown as OpContext;
  store.touch("orch", { agent: "gentle-orchestrator" });
  const calls: Record<string, unknown>[] = [];
  const sddCtx = {
    ...ctx,
    sddRuntime: {
      reviewStartCandidate: async () => ({
        target: "target-root",
        targetEvidence: `v1:base-diff:workspace:${START_BASE}:${START_TREE}:sha256:${"c".repeat(64)}`,
        candidateTree: START_TREE,
        baseTree: START_BASE,
      }),
      reviewStart: async (payload: Record<string, unknown>) => {
        calls.push(payload);
        return start(payload);
      },
    },
  } as unknown as SddOpContext;
  const dispatch = (payload: Record<string, unknown>) =>
    buildReviewStartOp(sddCtx)(
      req("reviewStart", "orch", { agent: "opencode", baseRef: START_BASE, ...payload }),
    ) as Promise<SddRuntimeResult>;
  /** Q172: the same handler with NO default base, so omission can be exercised. */
  const dispatchRaw = (payload: Record<string, unknown>) =>
    buildReviewStartOp(sddCtx)(req("reviewStart", "orch", { agent: "opencode", ...payload })) as Promise<SddRuntimeResult>;
  return { base, repo, other, stateDir, store, ctx, calls, dispatch, dispatchRaw };
}

const chainOf = (ctx: OpContext, label?: string) =>
  chainCreate(ctx, { projectID: "repo", lane: "feature", ...(label === undefined ? {} : { label }) });

const recordFor = (ctx: OpContext, labels: string[], now?: Date) =>
  reviewConsentRecord(ctx, "repo", {
    labels: labels.map((label) => bound(label)),
    note: "owner confirmed the day's scheduled work",
    ...(now === undefined ? {} : { now }),
  });

describe("P1e t3: an active record supplies granted at review start", () => {
  test("the chain's stored label grants once and records RESERVED + CONSUMED; caller consent is overridden", async () => {
    const h = startHarness();
    recordFor(h.ctx, ["change-a"]);
    const chain = chainOf(h.ctx, "change-a");
    const started = await h.dispatch({ projectDir: h.repo, chainID: chain.id, consent: "declined" });
    expect(started.status).toBe(0);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({ projectDir: h.repo, consent: "granted" });
    expect(h.calls[0]).not.toHaveProperty("chainID"); // broker-side only, never forwarded
    // Chain consent never pins a commit, so Q167's post-START check cannot run.
    expect(h.calls[0]).not.toHaveProperty("pinnedHead");
    const [record] = reviewConsentList(h.ctx, "repo").records;
    expect(record!.consumedAt).toBeDefined();
    expect(record!.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUMED"]);
    const [reserved, consumed] = record!.events.slice(1) as [ConsentEvent, ConsentEvent];
    expect(reserved).toMatchObject({
      event: "RESERVED",
      chainID: chain.id,
      projectID: "repo",
      label: bound("change-a"),
      target: "reviewStart",
    });
    expect(reserved.lineage).toBeUndefined();
    expect(reserved.note).toBeUndefined();
    expect(Number.isFinite(Date.parse(reserved.at))).toBe(true);
    expect(reserved.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(consumed).toMatchObject({ event: "CONSUMED", chainID: chain.id, lineage: "review-lineage1", day: reserved.day });
    expect(consentActive(record!, new Date())).toBe(false);
  });

  // Q172: START must name its base. The refusal happens at the broker operation,
  // after projectDir validation and BEFORE the trace assert, the consent
  // reservation, any git work, the runtime dispatch, or a lineage write.
  test("a start without agent is refused before an owner prompt and before the armed record is burned", async () => {
    const h = startHarness();
    const unfunded = await refusalOf(h.dispatch({ projectDir: h.repo, agent: undefined }));
    expect((unfunded as Error).message).toMatch(/CONSENT_START_REFUSED.*requires agent/);
    recordFor(h.ctx, ["change-a"]);
    const chain = chainOf(h.ctx, "change-a");
    const funded = await refusalOf(h.dispatch({ projectDir: h.repo, agent: undefined, chainID: chain.id }));
    expect((funded as Error).message).toMatch(/CONSENT_START_REFUSED.*requires agent/);
    expect(h.calls).toHaveLength(0);
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events.map((event) => event.event)).toEqual(["RECORDED"]);
    // Positive control: the same record funds the start when the agent is present.
    await h.dispatch({ projectDir: h.repo, chainID: chain.id });
    expect(h.calls[0]).toMatchObject({ agent: "opencode", consent: "granted" });
  });

  test("Q172: an omitted baseRef is refused before the armed record is burned", async () => {
    const h = startHarness();
    recordFor(h.ctx, ["change-a"]);
    const chain = chainOf(h.ctx, "change-a");
    const storeFile = join(h.stateDir, "review-consent", "repo.json");
    const before = readFileSync(storeFile, "utf8");

    const error = await refusalOf(h.dispatchRaw({ projectDir: h.repo, chainID: chain.id }));
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).code).toBe("validation");
    expect((error as Error).message).toBe("baseRef must be a non-empty string");

    // Fail closed BEFORE anything observable happened.
    expect(h.calls).toHaveLength(0);
    expect(readFileSync(storeFile, "utf8")).toBe(before);
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events.map((event) => event.event)).toEqual(["RECORDED"]);
    expect(readLineageOwner(h.ctx, "repo", "review-lineage1")).toBeUndefined();

    // Positive control on the same fixture: an explicit base still starts and burns once.
    await h.dispatchRaw({ projectDir: h.repo, chainID: chain.id, baseRef: START_BASE });
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({ consent: "granted", baseRef: START_BASE });
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events.map((event) => event.event)).toEqual([
      "RECORDED",
      "RESERVED",
      "CONSUMED",
    ]);
  });

  test("no record: the caller's own consent is a typed refusal and nothing is dispatched or created", async () => {
    const h = startHarness();
    const chain = chainOf(h.ctx, "change-a");
    const error = await refusalOf(h.dispatch({ projectDir: h.repo, chainID: chain.id, consent: "granted" }));
    // Q173: raw caller consent has no authority; a chain that cannot be funded
    // by its stored label is a terminal refusal, never an owner prompt.
    expect((error as Error).message).toMatch(/CONSENT_START_REFUSED/);
    expect(h.calls).toHaveLength(0);
    expect(existsSync(join(h.stateDir, "review-consent", "repo.json"))).toBe(false);
  });
});

describe("Q158 ownership at review start", () => {
  test("a start spends the reserved consent record AND records ownership", async () => {
    const h = startHarness();
    recordFor(h.ctx, ["change-a"]);
    const chain = chainOf(h.ctx, "change-a");
    const started = await h.dispatch({ projectDir: h.repo, chainID: chain.id });
    expect(started.status).toBe(0);
    // Consent: the reservation is spent with the lineage this start established.
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({ consent: "granted" });
    expect(h.calls[0]).not.toHaveProperty("chainID"); // broker-side only, never forwarded
    const [record] = reviewConsentList(h.ctx, "repo").records;
    expect(record!.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUMED"]);
    expect(record!.events[2]).toMatchObject({ event: "CONSUMED", lineage: "review-lineage1" });
    // Ownership: recorded for this start under the project the broker resolved.
    expect(readLineageOwner(h.ctx, "repo", "review-lineage1")).toMatchObject({ projectId: "repo", sessionID: "orch" });
  });
});

describe("P1e t3: the label comes from the stored chain, never from the payload", () => {
  test("the removed external advisor fields are refused as unknown", async () => {
    const h = startHarness();
    recordFor(h.ctx, ["change-a"]);
    const chain = chainOf(h.ctx, "change-a");
    await expect(h.dispatch({ projectDir: h.repo, chainID: chain.id, externalLenses: true })).rejects.toThrow("unexpected field 'externalLenses'");
    await expect(buildReviewCaptureResultOp(h.ctx as SddOpContext)(
      req("reviewCaptureResult", "orch", { projectDir: h.repo, inputFromAdvisorResponse: "adv-0123456789abcdef" }),
    )).rejects.toThrow("unexpected field 'inputFromAdvisorResponse'");
    expect(h.calls).toHaveLength(0);
  });

  test("a payload `label` is refused by the allowlist; the same request without it is accepted", async () => {
    const h = startHarness();
    recordFor(h.ctx, ["change-a"]);
    const chain = chainOf(h.ctx, "change-a");
    await expect(h.dispatch({ projectDir: h.repo, chainID: chain.id, label: "change-a" })).rejects.toThrow(ValidationError);
    expect(h.calls).toHaveLength(0);
    await h.dispatch({ projectDir: h.repo, chainID: chain.id });
    expect(h.calls[0]).toMatchObject({ consent: "granted" });
  });

  test("an UNLABELED chain is a typed refusal even when a record for that label exists", async () => {
    const h = startHarness();
    recordFor(h.ctx, ["change-a"]);
    const chain = chainOf(h.ctx);
    expect(chain).not.toHaveProperty("label");
    expect(chainConsentBinding(h.ctx, chain.id)).toEqual({ projectID: "repo" });
    const error = await refusalOf(h.dispatch({ projectDir: h.repo, chainID: chain.id, consent: "relay" }));
    expect((error as Error).message).toMatch(/CONSENT_START_REFUSED/);
    expect(h.calls).toHaveLength(0);
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events).toHaveLength(1);
  });
});

describe("P1e t3: expiry and revocation", () => {
  test("a record past validUntil is a typed refusal; the same clock at validUntil still reserves", async () => {
    const h = startHarness();
    recordFor(h.ctx, ["old-change"], new Date(Date.now() - 24 * 60 * 60 * 1000));
    const chain = chainOf(h.ctx, "old-change");
    const error = await refusalOf(h.dispatch({ projectDir: h.repo, chainID: chain.id, consent: "relay" }));
    expect((error as Error).message).toMatch(/CONSENT_START_REFUSED/);
    expect(h.calls).toHaveLength(0);
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events).toHaveLength(1);

    // Positive control: the boundary itself (inclusive) is still active.
    const [record] = recordFor(h.ctx, ["today-change"]);
    expect(
      reserveReviewConsent(h.ctx, {
        projectID: "repo",
        chainID: "c0123456789ab",
        label: bound("today-change"),
        now: new Date(Date.parse(record!.validUntil)),
      }),
    ).toBeDefined();
  });

  test("a revoked record is a typed refusal; a live one on the same call still is", async () => {
    const h = startHarness();
    recordFor(h.ctx, ["void-change", "live-change"]);
    reviewConsentRevoke(h.ctx, "repo", { labels: [bound("void-change")], note: "scope revised before review" });
    const voided = chainOf(h.ctx, "void-change");
    const error = await refusalOf(h.dispatch({ projectDir: h.repo, chainID: voided.id, consent: "relay" }));
    expect((error as Error).message).toMatch(/CONSENT_START_REFUSED/);
    expect(h.calls).toHaveLength(0);
    const live = chainOf(h.ctx, "live-change");
    await h.dispatch({ projectDir: h.repo, chainID: live.id });
    expect(h.calls[0]).toMatchObject({ consent: "granted" });
    const events = reviewConsentList(h.ctx, "repo").records.map((record) => [record.label, record.events.map((e) => e.event)]);
    expect(events).toContainEqual([bound("void-change"), ["RECORDED", "REVOKED"]]);
    expect(events).toContainEqual([bound("live-change"), ["RECORDED", "RESERVED", "CONSUMED"]]);
  });
});

describe("P1e t3: single-shot consumption and revoke ordering", () => {
  test("a second chain with the same label is a typed refusal; an owner re-arm funds exactly one new start", async () => {
    const h = startHarness();
    recordFor(h.ctx, ["change-a"]);
    const first = chainOf(h.ctx, "change-a");
    const second = chainOf(h.ctx, "change-a");
    await h.dispatch({ projectDir: h.repo, chainID: first.id });
    const error = await refusalOf(h.dispatch({ projectDir: h.repo, chainID: second.id, consent: "relay" }));
    expect((error as Error).message).toMatch(/CONSENT_START_REFUSED/);
    expect(h.calls).toHaveLength(1);
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events.filter((e) => e.event === "RESERVED")).toHaveLength(1);

    // t2 duplicate semantics unchanged: a consumed record is re-armable and the new statement clears the burn.
    const [rearmed] = recordFor(h.ctx, ["change-a"]);
    expect(rearmed!.consumedAt).toBeUndefined();
    expect(consentActive(rearmed!, new Date())).toBe(true);
    await h.dispatch({ projectDir: h.repo, chainID: second.id });
    expect(h.calls[1]).toMatchObject({ consent: "granted" });
  });

  test("revoke before the reservation wins; a revoke AFTER it cannot retract the in-flight start", async () => {
    const h = startHarness();
    recordFor(h.ctx, ["change-a"]);
    const reservation = reserveReviewConsent(h.ctx, { projectID: "repo", chainID: "c0123456789ab", label: bound("change-a") });
    expect(reservation).toBeDefined();
    reviewConsentRevoke(h.ctx, "repo", { labels: [bound("change-a")], note: "revoked while the start was in flight" });
    expect(finalizeReviewConsent(h.ctx, reservation!, "review-lineage-2")).toBe(true);
    const after = reviewConsentList(h.ctx, "repo").records[0]!;
    expect(after.events.map((e) => e.event)).toEqual(["RECORDED", "RESERVED", "REVOKED", "CONSUMED"]);
    expect(after.consumedAt).toBe(reservation!.at);

    recordFor(h.ctx, ["change-b"]);
    reviewConsentRevoke(h.ctx, "repo", { labels: [bound("change-b")], note: "scope revised" });
    expect(reserveReviewConsent(h.ctx, { projectID: "repo", chainID: "c0123456789ab", label: bound("change-b") })).toBeUndefined();
  });
});

describe("P1e t3: every consumed arm records its own lineage", () => {
  test("a re-armed record funds one more start and appends a SECOND CONSUMED with that start's lineage", async () => {
    let starts = 0;
    const h = startHarness(async () => {
      starts += 1;
      return { status: 0, json: { lineage_id: `review-lineage${starts}` }, stderr: "" };
    });
    recordFor(h.ctx, ["change-a"]);
    const first = chainOf(h.ctx, "change-a");
    await h.dispatch({ projectDir: h.repo, chainID: first.id });

    const afterFirst = reviewConsentList(h.ctx, "repo").records[0]!;
    expect(afterFirst.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUMED"]);
    expect(afterFirst.events.find((event) => event.event === "CONSUMED")!.lineage).toBe("review-lineage1");

    // t2 re-arm semantics are unchanged: a new owner statement clears the burn and
    // keeps the audit trail, so the new arm can be consumed exactly once more.
    const [rearmed] = recordFor(h.ctx, ["change-a"]);
    expect(rearmed!.consumedAt).toBeUndefined();
    expect(rearmed!.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUMED", "RECORDED"]);

    const second = chainOf(h.ctx, "change-a");
    await h.dispatch({ projectDir: h.repo, chainID: second.id });
    expect(h.calls[1]).toMatchObject({ consent: "granted" });

    // Positive control: the first arm's CONSUMED is still there, byte for byte,
    // and the second arm recorded the lineage of ITS OWN start.
    const afterSecond = reviewConsentList(h.ctx, "repo").records[0]!;
    expect(afterSecond.events.map((event) => event.event)).toEqual([
      "RECORDED",
      "RESERVED",
      "CONSUMED",
      "RECORDED",
      "RESERVED",
      "CONSUMED",
    ]);
    expect(afterSecond.events.filter((event) => event.event === "CONSUMED").map((event) => event.lineage)).toEqual([
      "review-lineage1",
      "review-lineage2",
    ]);
    expect(afterSecond.consumedAt).toBeDefined();
    expect(consentActive(afterSecond, new Date())).toBe(false);
  });
});

describe("P1e t3 F1: an in-flight arm keeps its terminal audit across a re-arm", () => {
  test("A is still pending when the owner re-arms and B consumes; A's CONSUMED still lands on A's arm", async () => {
    let releaseA: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let starts = 0;
    const h = startHarness(async () => {
      starts += 1;
      if (starts === 1) {
        await gate;
        return { status: 0, json: { lineage_id: "review-lineageA" }, stderr: "" };
      }
      return { status: 0, json: { lineage_id: "review-lineageB" }, stderr: "" };
    });
    recordFor(h.ctx, ["change-a"]);
    const chainA = chainOf(h.ctx, "change-a");
    const chainB = chainOf(h.ctx, "change-a");

    // A reserves synchronously, then its start is still awaiting the runtime.
    const pendingA = h.dispatch({ projectDir: h.repo, chainID: chainA.id });
    // The Q192 git check adds one await before the reserve; drain it.
    await new Promise<void>((resolve) => setImmediate(resolve));
    // Premise, not decoration: A is RESERVED with no terminal event yet.
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events.map((event) => event.event)).toEqual([
      "RECORDED",
      "RESERVED",
    ]);

    // Owner re-arms the label while A is in flight; a newer arm B reserves and
    // completes FIRST, so B's terminal event lands before A's.
    recordFor(h.ctx, ["change-a"]);
    await h.dispatch({ projectDir: h.repo, chainID: chainB.id });
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events.map((event) => event.event)).toEqual([
      "RECORDED",
      "RESERVED",
      "RECORDED",
      "RESERVED",
      "CONSUMED",
    ]);

    releaseA();
    const started = await pendingA;
    expect(started.status).toBe(0);
    expect(h.calls[1]).toMatchObject({ consent: "granted" });

    // A's finalization resolves its OWN arm, not the current burn: the late
    // terminal event is appended with arm 1 and A's lineage.
    const record = reviewConsentList(h.ctx, "repo").records[0]!;
    expect(record.events.map((event) => event.event)).toEqual([
      "RECORDED",
      "RESERVED",
      "RECORDED",
      "RESERVED",
      "CONSUMED",
      "CONSUMED",
    ]);
    const terminals = record.events.filter((event) => event.event === "CONSUMED");
    expect(terminals.map((event) => [event.arm, event.chainID, event.lineage])).toEqual([
      [2, chainB.id, "review-lineageB"],
      [1, chainA.id, "review-lineageA"],
    ]);

    // Positive control: the SAME arm still refuses a second consumption. A has a
    // terminal event now, so finalizing arm A again is refused, never merged.
    const reservedA = record.events[1]!;
    expect(
      finalizeReviewConsent(
        h.ctx,
        {
          projectID: "repo",
          chainID: chainA.id,
          label: "change-a",
          at: reservedA.at,
          day: reservedA.day,
          arm: 1,
        },
        "review-lineage-A2",
      ),
    ).toBe(false);
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events.filter((event) => event.event === "CONSUMED")).toHaveLength(2);
  });
});

describe("P1e t3: the reservation is written before dispatch, and a failed start stays burned", () => {
  test("the store already carries RESERVED when the runtime is invoked", async () => {
    let seen: ConsentRecord | undefined;
    const h = startHarness(async () => {
      seen = reviewConsentList(h.ctx, "repo").records[0];
      return OK_START;
    });
    recordFor(h.ctx, ["change-a"]);
    const chain = chainOf(h.ctx, "change-a");
    await h.dispatch({ projectDir: h.repo, chainID: chain.id });
    expect(seen!.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED"]);
    expect(seen!.consumedAt).toBeDefined();
  });

  test("a failed start records CONSUME_FAILED, keeps the burn, and never funds a second chain", async () => {
    const fail = startHarness(async () => ({ status: 1, json: null, stderr: "provider refused" }));
    recordFor(fail.ctx, ["change-a"]);
    const chain = chainOf(fail.ctx, "change-a");
    const started = await fail.dispatch({ projectDir: fail.repo, chainID: chain.id });
    expect(started.status).toBe(1);
    const [record] = reviewConsentList(fail.ctx, "repo").records;
    expect(record!.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUME_FAILED"]);
    expect(record!.events[2]!.reason).toMatch(/exited 1/);
    expect(consentActive(record!, new Date())).toBe(false);
    const second = chainOf(fail.ctx, "change-a");
    const error = await refusalOf(fail.dispatch({ projectDir: fail.repo, chainID: second.id, consent: "relay" }));
    expect((error as Error).message).toMatch(/CONSENT_START_REFUSED/);
    expect(fail.calls).toHaveLength(1);
  });

  test("a start that throws still leaves the burn and the compensating event", async () => {
    const boom = startHarness(async () => {
      throw new Error("spawn failed");
    });
    recordFor(boom.ctx, ["change-a"]);
    const chain = chainOf(boom.ctx, "change-a");
    await expect(boom.dispatch({ projectDir: boom.repo, chainID: chain.id })).rejects.toThrow(/spawn failed/);
    const [record] = reviewConsentList(boom.ctx, "repo").records;
    expect(record!.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUME_FAILED"]);
    expect(record!.events[2]!.reason).toMatch(/did not run/);
    expect(record!.consumedAt).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Q160: the ownership record is attempted BEFORE the consent's terminal outcome
// ---------------------------------------------------------------------------

/** The owner-record directory the broker writes for `repo` (advisor-lineages.ts). */
const ownerDirOf = (stateDir: string) => join(stateDir, "advisor", "repo", "external-lineages");

/** Plant an unreadable owner record for the lineage the stub start establishes. */
function corruptOwnerRecord(stateDir: string, lineage = "review-lineage1"): string {
  mkdirSync(ownerDirOf(stateDir), { recursive: true, mode: 0o700 });
  const path = join(ownerDirOf(stateDir), `${lineage}.owner`);
  writeFileSync(path, "{corrupt", { mode: 0o600 });
  return path;
}

/** Await a refusal and return it; a resolved start is a test failure. */
async function refusalOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the review start to be refused");
}

describe("Q160: ownership is recorded before the consent's terminal outcome", () => {
  test("an UNWRITABLE owner directory: CONSUME_FAILED once, a typed refusal, no re-funding; positive control consumes", async () => {
    const h = startHarness();
    recordFor(h.ctx, ["change-a"]);
    const chain = chainOf(h.ctx, "change-a");
    // A regular file where the advisor state root belongs: every owner write fails.
    writeFileSync(join(h.stateDir, "advisor"), "not a directory");

    const error = await refusalOf(h.dispatch({ projectDir: h.repo, chainID: chain.id }));
    expect(error).toBeInstanceOf(CaptureBindingError);
    expect((error as CaptureBindingError).code).toBe("capture_lineage_unknown");
    // Premise: the start itself ran under the reservation.
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({ consent: "granted" });
    const [record] = reviewConsentList(h.ctx, "repo").records;
    expect(record!.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUME_FAILED"]);
    expect(record!.events[2]!.reason).toMatch(/ownership/);
    expect(record!.events[2]!.lineage).toBeUndefined();
    expect(consentActive(record!, new Date())).toBe(false);

    // Replay: the burned arm never funds the same chain again, and gains no event.
    const replay = await refusalOf(
      h.dispatch({ projectDir: h.repo, chainID: chain.id, consent: "relay" }),
    );
    expect((replay as Error).message).toMatch(/CONSENT_START_REFUSED/);
    expect(h.calls).toHaveLength(1);
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events).toHaveLength(3);

    // Nothing half-recorded: with the block lifted, no owner record exists.
    rmSync(join(h.stateDir, "advisor"));
    expect(readLineageOwner(h.ctx, "repo", "review-lineage1")).toBeUndefined();

    // Positive control on the same fixture: an owner re-arm consumes and records ownership.
    recordFor(h.ctx, ["change-a"]);
    const started = await h.dispatch({ projectDir: h.repo, chainID: chain.id });
    expect(started.status).toBe(0);
    expect(h.calls[1]).toMatchObject({ consent: "granted" });
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events.map((event) => event.event)).toEqual([
      "RECORDED",
      "RESERVED",
      "CONSUME_FAILED",
      "RECORDED",
      "RESERVED",
      "CONSUMED",
    ]);
    expect(readLineageOwner(h.ctx, "repo", "review-lineage1")).toMatchObject({ projectId: "repo", sessionID: "orch" });
  });

  test("an UNREADABLE owner record: CONSUME_FAILED once, the record is left as found", async () => {
    const h = startHarness();
    recordFor(h.ctx, ["change-a"]);
    const chain = chainOf(h.ctx, "change-a");
    const ownerPath = corruptOwnerRecord(h.stateDir);

    const error = await refusalOf(h.dispatch({ projectDir: h.repo, chainID: chain.id }));
    expect(error).toBeInstanceOf(CaptureBindingError);
    expect((error as CaptureBindingError).code).toBe("capture_lineage_unknown");
    const [record] = reviewConsentList(h.ctx, "repo").records;
    expect(record!.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUME_FAILED"]);
    expect(consentActive(record!, new Date())).toBe(false);
    expect(readFileSync(ownerPath, "utf8")).toBe("{corrupt");
  });
});

describe("P1e t3: project namespace (cross-project, canonical key, unknown chain)", () => {
  test("only the chain's own canonical project can spend the record; the positive control still can", async () => {
    const h = startHarness();
    recordFor(h.ctx, ["change-a"]);
    const chain = chainOf(h.ctx, "change-a");
    // Another approved project: its projectID is not the chain's.
    let error = await refusalOf(h.dispatch({ projectDir: h.other, chainID: chain.id, consent: "relay" }));
    expect((error as Error).message).toMatch(/CONSENT_START_REFUSED/);
    // A non-canonical projectDir is a canonical refusal: no consumption, no prompt, no START.
    const sub = join(h.repo, "sub");
    mkdirSync(sub, { recursive: true });
    error = await refusalOf(h.dispatch({ projectDir: sub, chainID: chain.id, consent: "relay" }));
    expect((error as Error).message).toMatch(/CONSENT_START_REFUSED/);
    // An unknown chain is a typed refusal, never an interactive fallback.
    error = await refusalOf(h.dispatch({ projectDir: h.repo, chainID: "c000000000000", consent: "relay" }));
    expect((error as Error).message).toMatch(/CONSENT_START_REFUSED/);
    expect(h.calls).toHaveLength(0);
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events).toHaveLength(1);

    // Positive control: the canonical project with the real chain still consumes.
    await h.dispatch({ projectDir: h.repo, chainID: chain.id });
    expect(h.calls[0]).toMatchObject({ consent: "granted" });
    expect(reviewConsentList(h.ctx, "repo").records[0]!.consumedAt).toBeDefined();
  });
});

describe("P1e t3: reload gate for the consumption events", () => {
  const at = new Date().toISOString();
  const day = "2026-11-16";
  const recorded = { event: "RECORDED", at, note: "owner note", day };
  const revoked = { event: "REVOKED", at, note: "scope revised", day };
  const consumed = (overrides: Record<string, unknown> = {}) => ({
    event: "CONSUMED",
    at,
    day,
    chainID: "c0123456789ab",
    projectID: "repo",
    label: "change-a",
    target: "reviewStart",
    lineage: "review-lineage1",
    ...overrides,
  });
  const fileFor = (events: unknown[]) => ({
    records: [
      {
        projectID: "repo",
        label: "change-a",
        validUntil: new Date(Date.now() + 3_600_000).toISOString(),
        createdAt: at,
        note: "owner note",
        consumedAt: at,
        events,
      },
    ],
  });

  test("old RECORDED/REVOKED stores still load; malformed or doubled CONSUMED events are refused", () => {
    const h = startHarness();
    const path = join(h.stateDir, "review-consent", "repo.json");
    mkdirSync(join(h.stateDir, "review-consent"), { recursive: true });
    writeFileSync(path, JSON.stringify(fileFor([recorded, revoked])));
    // Positive control: t2-era bytes (and a consumption-free record) still load.
    expect(reviewConsentList(h.ctx, "repo").records).toHaveLength(1);

    for (const events of [
      [recorded, consumed({ lineage: undefined })],
      [recorded, consumed({ target: undefined })],
      [recorded, consumed({ chainID: undefined })],
      [recorded, consumed({ label: "bad label" })],
      [recorded, consumed(), consumed()],
    ]) {
      writeFileSync(path, JSON.stringify(fileFor(events)));
      expect(() => reviewConsentList(h.ctx, "repo")).toThrow(StateError);
    }
  });

  test("a re-armed record loads with one CONSUMED per arm; a second CONSUMED in the SAME arm stays corruption", () => {
    const h = startHarness();
    const path = join(h.stateDir, "review-consent", "repo.json");
    mkdirSync(join(h.stateDir, "review-consent"), { recursive: true });
    const secondRecorded = { ...recorded, day: "2026-11-17" };
    const secondConsumed = { ...consumed(), lineage: "review-lineage-2" };

    // Positive control: two arms, one consumption each, is the legitimate re-arm shape.
    writeFileSync(path, JSON.stringify(fileFor([recorded, consumed(), secondRecorded, secondConsumed])));
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events.map((event) => event.event)).toEqual([
      "RECORDED",
      "CONSUMED",
      "RECORDED",
      "CONSUMED",
    ]);

    // Negative control: the SAME arm may never be consumed twice.
    writeFileSync(path, JSON.stringify(fileFor([recorded, consumed(), secondConsumed])));
    expect(() => reviewConsentList(h.ctx, "repo")).toThrow(StateError);
  });

  test("a CONSUMED names its arm on reload: an older arm's late event is not counted into the open arm", () => {
    const h = startHarness();
    const path = join(h.stateDir, "review-consent", "repo.json");
    mkdirSync(join(h.stateDir, "review-consent"), { recursive: true });
    const secondRecorded = { ...recorded, day: "2026-11-17" };
    const later = new Date(Date.parse(at) + 5000).toISOString();

    // The overlap shape: A's terminal event lands AFTER the re-arm and after B's,
    // but names arm 1, so each arm holds exactly its own consumption.
    writeFileSync(
      path,
      JSON.stringify(
        fileFor([
          recorded,
          secondRecorded,
          { ...consumed(), lineage: "review-lineage-2", arm: 2 },
          { ...consumed(), lineage: "review-lineage-A", at: later, arm: 1 },
        ]),
      ),
    );
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events).toHaveLength(4);

    // Positive control: positional counting would call this legitimate; the
    // explicit arm makes it the SAME arm's second CONSUMED — corruption.
    writeFileSync(
      path,
      JSON.stringify(fileFor([recorded, { ...consumed(), arm: 1 }, secondRecorded, { ...consumed(), arm: 1 }])),
    );
    expect(() => reviewConsentList(h.ctx, "repo")).toThrow(StateError);

    // An arm the record has not opened yet is corruption, never a forward grant.
    writeFileSync(path, JSON.stringify(fileFor([recorded, { ...consumed(), arm: 3 }])));
    expect(() => reviewConsentList(h.ctx, "repo")).toThrow(StateError);

    // Positive control: a malformed arm field is refused, and the t2-era bytes
    // (no arm at all) still load.
    writeFileSync(path, JSON.stringify(fileFor([recorded, { ...consumed(), arm: "1" }])));
    expect(() => reviewConsentList(h.ctx, "repo")).toThrow(StateError);
    writeFileSync(path, JSON.stringify(fileFor([recorded, consumed()])));
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events).toHaveLength(2);
  });

  test("no operation accepts a consumption event or the burn from a payload", () => {
    for (const operation of ["reviewConsentRecord", "reviewConsentRevoke"]) {
      expect(() =>
        assertPayloadKeys(operation, {
          projectDir: "/p",
          labels: ["change-a"],
          note: "n",
          ownerProof: "1.a",
          events: [],
          consumedAt: "2026-11-16T00:00:00.000Z",
          lineage: "review-lineage1",
        }),
      ).toThrow(ValidationError);
    }
    // Positive control: exactly the broker fields are accepted.
    expect(() =>
      assertPayloadKeys("reviewConsentRecord", { projectDir: "/p", labels: ["change-a"], note: "n", ownerProof: "1.a" }),
    ).not.toThrow();
  });
});

describe("P1e t3 F2: one arm numbering for legacy and explicit events", () => {
  const at = new Date().toISOString();
  const day = "2026-11-16";
  const recorded = { event: "RECORDED", at, note: "owner note", day };
  /** Cycle-1 bytes: a consumption written before the arm field existed. */
  const legacyConsumed = () => ({
    event: "CONSUMED",
    at,
    day,
    chainID: "c0123456789ab",
    projectID: "repo",
    label: bound("change-a"),
    target: "reviewStart",
    lineage: "review-lineage-legacy",
  });
  const fileFor = (events: unknown[]) => ({
    records: [
      {
        projectID: "repo",
        label: bound("change-a"),
        validUntil: "2026-11-01T00:00:00.000Z",
        createdAt: at,
        note: "owner note",
        consumedAt: at,
        events,
      },
    ],
  });
  const writeStore = (h: StartHarness, events: unknown[]) => {
    mkdirSync(join(h.stateDir, "review-consent"), { recursive: true });
    writeFileSync(join(h.stateDir, "review-consent", "repo.json"), JSON.stringify(fileFor(events)));
  };

  test("a legacy CONSUMED, an owner re-arm and a new start load together, each arm keeping its lineage", async () => {
    const h = startHarness();
    // Cycle-1 first arm: RESERVED and CONSUMED carry no arm number.
    writeStore(h, [
      recorded,
      { event: "RESERVED", at, day, chainID: "c0123456789ab", projectID: "repo", label: bound("change-a"), target: "reviewStart" },
      legacyConsumed(),
    ]);
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events).toHaveLength(3);

    // Owner re-arm, then a real review start: the new arm is number 2.
    recordFor(h.ctx, ["change-a"]);
    const chain = chainOf(h.ctx, "change-a");
    await h.dispatch({ projectDir: h.repo, chainID: chain.id });
    expect(h.calls[0]).toMatchObject({ consent: "granted" });

    // Previously a StateError: the armless legacy CONSUMED and the explicit arm 2
    // landed in the same slot. One numbering keeps them apart.
    const record = reviewConsentList(h.ctx, "repo").records[0]!;
    expect(record.events.map((event) => event.event)).toEqual([
      "RECORDED",
      "RESERVED",
      "CONSUMED",
      "RECORDED",
      "RESERVED",
      "CONSUMED",
    ]);
    // Positive control: the legacy arm's bytes are untouched — still no arm field.
    expect(record.events[1]!).not.toHaveProperty("arm");
    expect(record.events[2]!).toEqual(legacyConsumed());
    const [legacyTerminal, , newReserved, newTerminal] = record.events.slice(2) as [
      ConsentEvent,
      ConsentEvent,
      ConsentEvent,
      ConsentEvent,
    ];
    expect(legacyTerminal.lineage).toBe("review-lineage-legacy");
    expect(newReserved).toMatchObject({ event: "RESERVED", arm: 2, chainID: chain.id });
    expect(newTerminal).toMatchObject({ event: "CONSUMED", arm: 2, lineage: "review-lineage1" });
  });

  test("a duplicate CONSUMED for one arm is refused across formats; two distinct arms load", () => {
    const h = startHarness();
    // Legacy first, then the same arm named explicitly: the SAME arm twice.
    writeStore(h, [recorded, legacyConsumed(), { ...legacyConsumed(), arm: 1, lineage: "review-lineage1" }]);
    expect(() => reviewConsentList(h.ctx, "repo")).toThrow(StateError);
    // Reverse order is the same arm too, never two arms.
    writeStore(h, [recorded, { ...legacyConsumed(), arm: 1, lineage: "review-lineage1" }, legacyConsumed()]);
    expect(() => reviewConsentList(h.ctx, "repo")).toThrow(StateError);
    // Positive control: the legacy first arm plus an explicit SECOND arm load.
    writeStore(h, [
      recorded,
      legacyConsumed(),
      { ...recorded, day: "2026-11-17" },
      { ...legacyConsumed(), arm: 2, lineage: "review-lineage-2" },
    ]);
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events).toHaveLength(4);
  });

  test("an arm not yet opened by a RECORDED is refused; arm 1 after one RECORDED still loads", () => {
    const h = startHarness();
    // One RECORDED opens arm 1 only; arm 2 needs a second statement.
    writeStore(h, [recorded, { ...legacyConsumed(), arm: 2 }]);
    expect(() => reviewConsentList(h.ctx, "repo")).toThrow(StateError);
    // Positive control: the one arm the record has opened loads.
    writeStore(h, [recorded, { ...legacyConsumed(), arm: 1 }]);
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events).toHaveLength(2);
  });
});

describe("P1e t3: chain label — optional, validated once, immutable", () => {
  test("chainCreate binds the label into the stored record", () => {
    const h = startHarness();
    const chain = chainOf(h.ctx, "change-a");
    expect(chain.label).toBe("change-a");
    const stored = JSON.parse(readFileSync(join(h.stateDir, "chains", `${chain.id}.json`), "utf8")) as { label?: string };
    expect(stored.label).toBe("change-a");
    expect(chainConsentBinding(h.ctx, chain.id)).toEqual({ projectID: "repo", label: "change-a" });
  });

  test("an absent label leaves the chain unlabeled; malformed labels are typed refusals", () => {
    const h = startHarness();
    expect(chainOf(h.ctx)).not.toHaveProperty("label");
    const cases: Array<[unknown, RegExp]> = [
      ["", /CHAIN_LABEL_REQUIRED/],
      [" padded", /CHAIN_LABEL_REQUIRED/],
      ["-flag", /CHAIN_LABEL_INVALID/],
      ["a/b", /CHAIN_LABEL_INVALID/],
      ["x".repeat(121), /CHAIN_LABEL_TOO_LONG/],
      [7, /CHAIN_LABEL_REQUIRED/],
    ];
    for (const [label, pattern] of cases) {
      expect(() => chainCreate(h.ctx, { projectID: "repo", lane: "feature", label })).toThrow(pattern);
    }
    // Positive control: the shape the consent store accepts is accepted here too.
    expect(chainOf(h.ctx, "a.b_c-1").label).toBe("a.b_c-1");
  });

  test("a corrupt stored label is refused on read, and the record has exactly one writer", () => {
    const h = startHarness();
    const chain = chainOf(h.ctx, "change-a");
    writeFileSync(join(h.stateDir, "chains", `${chain.id}.json`), JSON.stringify({ ...chain, label: "bad label" }));
    expect(() => chainConsentBinding(h.ctx, chain.id)).toThrow(StateError);
    const source = readFileSync(join(import.meta.dir, "..", "src", "staging-chain.ts"), "utf8");
    expect(source.match(/writeFileAtomic\(chainPath\(/g) ?? []).toHaveLength(1);
    expect(source).toContain("// written once"); // positive control over the same source text
  });
});

// ---------------------------------------------------------------------------
// Q162: candidate-bound (direct-commit) consent records
// ---------------------------------------------------------------------------

/**
 * The candidate axis of the store (Q162 Q1/Q2/Q3): one record per
 * (projectID, label, candidate identity), where a legacy record's identity is
 * "no candidate". Every comparison is kind-aware, so a BRANCH literally named
 * with 40 hex characters is never the same identity as a COMMIT of that string.
 * Consumption itself (server-resolved against HEAD) is q162-2; this unit owns
 * the schema, the reload gate, the record/revoke ops and the proof binding.
 */
describe("Q162: candidate-bound records, events and the reload gate", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const OTHER_SHA = "89abcdef0123456789abcdef0123456789abcdef";
  const commit = (sha: string) => ({ kind: "commit", sha });
  const branch = (name: string) => ({ kind: "branch", name });
  const ownerNote = "owner confirmed the direct commit";
  const at = new Date().toISOString();
  const day = "2026-11-16";

  const writeRecords = (h: Harness, records: unknown[]) => {
    mkdirSync(join(h.stateDir, "review-consent"), { recursive: true });
    writeFileSync(storePath(h), JSON.stringify({ records }));
  };
  const writeEvents = (h: Harness, record: Record<string, unknown>) => writeRecords(h, [record]);
  const recordShell = (events: unknown[], candidate?: unknown) => ({
    projectID: "repo",
    label: "change-a",
    validUntil: new Date(Date.now() + 3_600_000).toISOString(),
    createdAt: at,
    note: "owner note",
    ...(candidate === undefined ? {} : { candidate }),
    events,
  });
  /** A proof exactly as sandboxctl builds it, with or without the candidate axis. */
  const candidateProofFor = (
    h: Harness,
    operation: string,
    labels: string[],
    note: string,
    candidate?: { kind: string; sha?: string; name?: string },
  ): string =>
    buildOwnerProof(
      h.secret,
      operation,
      candidate === undefined ? { projectDir: h.repo, labels, note } : { projectDir: h.repo, labels, note, candidate },
    );

  test("a statement records its candidate immutably; a legacy statement carries none", () => {
    const h = harness();
    const [record] = reviewConsentRecord(h.ctx, "repo", {
      labels: ["change-a"],
      note: ownerNote,
      candidate: commit(SHA),
      now: DAY,
    });
    expect(record!.candidate).toEqual(commit(SHA));
    // The stored bytes carry exactly the two-key canonical object.
    const stored = JSON.parse(readFileSync(storePath(h), "utf8")) as { records: ConsentRecord[] };
    expect(stored.records[0]!.candidate).toEqual({ kind: "commit", sha: SHA });

    // Positive control: the legacy shape is unchanged — no candidate key at all.
    const [legacy] = reviewConsentRecord(h.ctx, "repo", { labels: ["change-b"], note: ownerNote, now: DAY });
    expect(legacy).not.toHaveProperty("candidate");
    expect(reviewConsentList(h.ctx, "repo").records).toHaveLength(2);
  });

  test("the candidate is validated strictly and never normalized", () => {
    const h = harness();
    const cases: Array<[unknown, RegExp]> = [
      [{ kind: "commit", sha: SHA.toUpperCase() }, /CONSENT_CANDIDATE_COMMIT_INVALID/],
      [{ kind: "commit", sha: SHA.slice(0, 39) }, /CONSENT_CANDIDATE_COMMIT_INVALID/],
      [{ kind: "commit", sha: ` ${SHA}` }, /CONSENT_CANDIDATE_COMMIT_INVALID/],
      [{ kind: "commit", sha: SHA, extra: 1 }, /CONSENT_CANDIDATE_SHAPE/],
      [{ kind: "tag", sha: SHA }, /CONSENT_CANDIDATE_KIND/],
      [{ kind: "branch" }, /CONSENT_CANDIDATE_BRANCH_REQUIRED/],
      [{ kind: "branch", name: "" }, /CONSENT_CANDIDATE_BRANCH_REQUIRED/],
      [{ kind: "branch", name: "a..b" }, /CONSENT_CANDIDATE_BRANCH_DOTDOT/],
      [{ kind: "branch", name: "feat/" }, /CONSENT_CANDIDATE_BRANCH_TRAILING_SLASH/],
      [{ kind: "branch", name: "feat.lock" }, /CONSENT_CANDIDATE_BRANCH_LOCK/],
      [{ kind: "branch", name: "feat." }, /CONSENT_CANDIDATE_BRANCH_TRAILING_DOT/],
      [{ kind: "branch", name: "-feat" }, /CONSENT_CANDIDATE_BRANCH_INVALID/],
      [{ kind: "branch", name: "x".repeat(256) }, /CONSENT_CANDIDATE_BRANCH_INVALID/],
      ["0123456789abcdef0123456789abcdef01234567", /CONSENT_CANDIDATE_REQUIRED/],
    ];
    for (const [candidate, pattern] of cases) {
      expect(() => reviewConsentRecord(h.ctx, "repo", { labels: ["change-a"], note: ownerNote, candidate, now: DAY })).toThrow(
        pattern,
      );
    }
    expect(existsSync(storePath(h))).toBe(false);
    // Positive controls: both accepted forms, differing only by legal punctuation.
    expect(
      reviewConsentRecord(h.ctx, "repo", { labels: ["change-a"], note: ownerNote, candidate: branch("feat/q162-1"), now: DAY }),
    ).toHaveLength(1);
    expect(
      reviewConsentRecord(h.ctx, "repo", { labels: ["change-a"], note: ownerNote, candidate: commit(SHA), now: DAY }),
    ).toHaveLength(1);
  });

  test("duplicates are per (label, candidate): the same candidate twice is refused, another candidate is a separate record", () => {
    const h = harness();
    reviewConsentRecord(h.ctx, "repo", { labels: ["change-a"], note: ownerNote, candidate: commit(SHA), now: DAY });
    const duplicate = () =>
      reviewConsentRecord(h.ctx, "repo", { labels: ["change-a"], note: "again", candidate: commit(SHA), now: DAY });
    expect(duplicate).toThrow(/CONSENT_DUPLICATE_ACTIVE/);
    // The refusal names the candidate so the owner knows WHICH record blocks it.
    expect(duplicate).toThrow(new RegExp(SHA));

    // Positive controls: same label, different identity — a branch name and a
    // different commit are separate records, and the legacy shape still works.
    const [byBranch] = reviewConsentRecord(h.ctx, "repo", {
      labels: ["change-a"],
      note: ownerNote,
      candidate: branch("main"),
      now: DAY,
    });
    expect(byBranch!.candidate).toEqual(branch("main"));
    reviewConsentRecord(h.ctx, "repo", { labels: ["change-a"], note: ownerNote, candidate: commit(OTHER_SHA), now: DAY });
    reviewConsentRecord(h.ctx, "repo", { labels: ["change-a"], note: ownerNote, now: DAY });
    expect(reviewConsentList(h.ctx, "repo").records).toHaveLength(4);
  });

  test("a branch that moved after the owner's confirmation refuses CONSENT_TIP_CHANGED and persists nothing", async () => {
    const h = harness();
    const tip = initRepo(h.repo);
    expect(gitIn(h.repo, ["branch", "feat"]).status).toBe(0);
    const recordWithTip = (expectedTip: string) =>
      buildReviewConsentRecordOp(h.ctx)(
        req("reviewConsentRecord", "owner", {
          projectDir: h.repo,
          labels: ["change-a"],
          note: ownerNote,
          candidate: branch("feat"),
          expectedTip,
          ownerProof: candidateProofFor(h, "reviewConsentRecord", ["change-a"], ownerNote, branch("feat")),
        }),
      ) as Promise<{ records: ConsentRecord[] }>;
    await expect(recordWithTip(OTHER_SHA)).rejects.toThrow(/CONSENT_TIP_CHANGED/);
    expect(reviewConsentList(h.ctx, "repo").records).toHaveLength(0);
    // Positive control: the confirmed tip records.
    expect((await recordWithTip(tip)).records[0]!.candidate).toEqual(commit(tip));
  });

  test("a 40-hex BRANCH NAME is resolved to its tip at recording, never stored as a branch candidate of that string (AC1 fix cycle)", async () => {
    const h = harness();
    const tip = initRepo(h.repo);
    // A real branch whose NAME is 40 hex characters, at the current tip.
    expect(gitIn(h.repo, ["branch", SHA]).status).toBe(0);

    // AC1: recording the branch selector resolves the name to its tip and stores
    // the COMMIT form, so no branch candidate of that string is ever created —
    // this is exactly what the pre-fix test pinned as admissible, and why it is
    // restated here: the store may hold legacy branch bytes (below), but the
    // recording path can no longer mint them.
    const recorded = (await buildReviewConsentRecordOp(h.ctx)(
      req("reviewConsentRecord", "owner", {
        projectDir: h.repo,
        labels: ["change-a"],
        note: ownerNote,
        candidate: branch(SHA),
        ownerProof: candidateProofFor(h, "reviewConsentRecord", ["change-a"], ownerNote, branch(SHA)),
      }),
    )) as { records: ConsentRecord[] };
    expect(recorded.records[0]!.candidate).toEqual(commit(tip));
    expect(recorded.records[0]!.candidate).not.toEqual(branch(SHA));

    // A commit record of the same 40-character string is a DIFFERENT identity,
    // so both coexist under one label: the kind-aware identity is intact.
    reviewConsentRecord(h.ctx, "repo", { labels: ["change-a"], note: ownerNote, candidate: commit(SHA), now: DAY });
    expect(reviewConsentList(h.ctx, "repo").records).toHaveLength(2);

    // A commit selector revokes ONLY the commit record of that string ...
    reviewConsentRevoke(h.ctx, "repo", { labels: ["change-a"], note: "scope revised", candidate: commit(SHA), now: DAY });
    const bySha = (sha: string) =>
      reviewConsentList(h.ctx, "repo").records.find(
        (record) => record.candidate?.kind === "commit" && record.candidate.sha === sha,
      )!;
    expect(bySha(SHA).revokedAt).toBe(DAY.toISOString());
    expect(bySha(tip).revokedAt).toBeUndefined();
    // ... and the pinned-tip record revokes by its own sha (the exposed identity).
    reviewConsentRevoke(h.ctx, "repo", { labels: ["change-a"], note: "revoked too", candidate: commit(tip), now: DAY });
    expect(bySha(tip).revokedAt).toBe(DAY.toISOString());

    // BYTE COMPATIBILITY: the reload gate still admits a branch candidate that
    // the previous schema stored (written here directly, as a legacy store), and
    // lists it unmodified — the gate is unchanged, only the recording path pins.
    writeRecords(h, [
      recordShell([{ event: "RECORDED", at, note: ownerNote, day, candidate: branch(SHA) }], branch(SHA)),
    ]);
    const loaded = reviewConsentList(h.ctx, "repo");
    expect(loaded.records).toHaveLength(1);
    expect(loaded.records[0]!.candidate).toEqual(branch(SHA));
  });

  test("a branch selector is resolved to its tip AT RECORDING and the tip is never re-resolved later (AC1 fix cycle)", async () => {
    const h = harness();
    const tipA = initRepo(h.repo);
    expect(gitIn(h.repo, ["branch", "feat/q162-pin"]).status).toBe(0);
    const recordViaOp = async (candidate: Record<string, unknown>) =>
      (await buildReviewConsentRecordOp(h.ctx)(
        req("reviewConsentRecord", "owner", {
          projectDir: h.repo,
          labels: ["change-a"],
          note: ownerNote,
          candidate,
          ownerProof: candidateProofFor(h, "reviewConsentRecord", ["change-a"], ownerNote, candidate),
        }),
      )) as { records: ConsentRecord[] };

    const recorded = await recordViaOp(branch("feat/q162-pin"));
    // POSITIVE CONTROL: the stored candidate IS the tip captured at recording.
    expect(recorded.records[0]!.candidate).toEqual(commit(tipA));
    // The branch name survives as a NON-IDENTITY annotation, so consent-list can
    // still tell the owner which branch the statement was made about.
    expect(recorded.records[0]!.branchName).toBe("feat/q162-pin");
    const listed = reviewConsentList(h.ctx, "repo").records[0]!;
    expect(listed.candidate).toEqual({ kind: "commit", sha: tipA });
    expect(listed.branchName).toBe("feat/q162-pin");

    // The branch MOVES to a new tip.
    writeFileSync(join(h.repo, "src", "a.txt"), "two\n");
    const tipB = commitAll(h.repo, "second");
    expect(tipB).not.toBe(tipA);
    expect(gitIn(h.repo, ["branch", "-f", "feat/q162-pin", tipB]).status).toBe(0);
    expect(gitIn(h.repo, ["rev-parse", "refs/heads/feat/q162-pin"]).stdout.trim()).toBe(tipB);

    // NEGATIVE: the recorded consent still pins A and never becomes B — the tip
    // is captured at recording and no later read re-resolves the branch name.
    expect(reviewConsentList(h.ctx, "repo").records[0]!.candidate).toEqual(commit(tipA));
    // A revoke naming the MOVED tip finds no record (typed unknown) ...
    expect(() =>
      reviewConsentRevoke(h.ctx, "repo", { labels: ["change-a"], note: "revoke", candidate: commit(tipB), now: DAY }),
    ).toThrow(/CONSENT_UNKNOWN_LABEL/);
    // ... while the pinned tip still selects exactly that record (positive control).
    const [revoked] = reviewConsentRevoke(h.ctx, "repo", {
      labels: ["change-a"],
      note: "revoke",
      candidate: commit(tipA),
      now: DAY,
    });
    expect(revoked!.candidate).toEqual(commit(tipA));
    expect(revoked!.revokedAt).toBe(DAY.toISOString());
  });

  test("revoke by branch name re-resolves the name, so a moved tip refuses instead of revoking the wrong record", async () => {
    const h = harness();
    initRepo(h.repo);
    expect(gitIn(h.repo, ["branch", "feat/q162-revoke"]).status).toBe(0);
    const viaOp = (operation: string, candidate: Record<string, unknown>, note: string) =>
      buildReviewConsentRecordOp(h.ctx)(
        req("reviewConsentRecord", "owner", {
          projectDir: h.repo,
          labels: ["change-a"],
          note,
          candidate,
          ownerProof: candidateProofFor(h, operation, ["change-a"], note, candidate),
        }),
      );
    const revokeViaOp = (candidate: Record<string, unknown>, note: string) =>
      buildReviewConsentRevokeOp(h.ctx)(
        req("reviewConsentRevoke", "owner", {
          projectDir: h.repo,
          labels: ["change-a"],
          note,
          candidate,
          ownerProof: candidateProofFor(h, "reviewConsentRevoke", ["change-a"], note, candidate),
        }),
      );
    await viaOp("reviewConsentRecord", branch("feat/q162-revoke"), ownerNote);

    // The branch moves. A revoke that names the branch now resolves to a tip no
    // record carries: it must refuse (typed) rather than revoke the pinned record
    // the owner did not name.
    writeFileSync(join(h.repo, "src", "a.txt"), "two\n");
    const moved = commitAll(h.repo, "second");
    expect(gitIn(h.repo, ["branch", "-f", "feat/q162-revoke", moved]).status).toBe(0);
    await expect(revokeViaOp(branch("feat/q162-revoke"), "revoke")).rejects.toThrow(/CONSENT_UNKNOWN_LABEL/);
    // Fail closed: nothing was revoked.
    expect(reviewConsentList(h.ctx, "repo").records[0]!.revokedAt).toBeUndefined();

    // POSITIVE CONTROL: the name still revokes while the tip is unmoved.
    const other = harness();
    initRepo(other.repo);
    expect(gitIn(other.repo, ["branch", "feat/q162-revoke"]).status).toBe(0);
    const recordOther = (await buildReviewConsentRecordOp(other.ctx)(
      req("reviewConsentRecord", "owner", {
        projectDir: other.repo,
        labels: ["change-a"],
        note: ownerNote,
        candidate: branch("feat/q162-revoke"),
        ownerProof: candidateProofFor(other, "reviewConsentRecord", ["change-a"], ownerNote, branch("feat/q162-revoke")),
      }),
    )) as { records: ConsentRecord[] };
    const revokedByName = (await buildReviewConsentRevokeOp(other.ctx)(
      req("reviewConsentRevoke", "owner", {
        projectDir: other.repo,
        labels: ["change-a"],
        note: "revoke",
        candidate: branch("feat/q162-revoke"),
        ownerProof: candidateProofFor(other, "reviewConsentRevoke", ["change-a"], "revoke", branch("feat/q162-revoke")),
      }),
    )) as { records: ConsentRecord[] };
    expect(revokedByName.records[0]!.candidate).toEqual(recordOther.records[0]!.candidate);
    expect(revokedByName.records[0]!.revokedAt).toBeDefined();
  });

  test("an unresolvable branch is a TYPED refusal at recording, never a stored guess or an empty record", async () => {
    const recordViaOp = async (h: Harness, name: string) =>
      (await buildReviewConsentRecordOp(h.ctx)(
        req("reviewConsentRecord", "owner", {
          projectDir: h.repo,
          labels: ["change-a"],
          note: ownerNote,
          candidate: branch(name),
          ownerProof: candidateProofFor(h, "reviewConsentRecord", ["change-a"], ownerNote, branch(name)),
        }),
      )) as { records: ConsentRecord[] };

    const h = harness();
    const recordedTip = initRepo(h.repo);
    // Unknown branch.
    await expect(recordViaOp(h, "feat/nope")).rejects.toThrow(/CONSENT_BRANCH_UNRESOLVED/);
    expect(existsSync(storePath(h))).toBe(false);

    // A project root that is not a repository at all.
    const notARepo = harness();
    await expect(recordViaOp(notARepo, "main")).rejects.toThrow(/CONSENT_BRANCH_UNRESOLVED/);
    expect(existsSync(storePath(notARepo))).toBe(false);

    // A git failure (spawn error / non-zero) is the same typed refusal.
    const broken = harness();
    initRepo(broken.repo);
    (broken.ctx as unknown as { git: { spawn: OpContext["git"]["spawn"] } }).git = { ...broken.ctx.git, spawn: failingGit };
    await expect(recordViaOp(broken, "main")).rejects.toThrow(/CONSENT_BRANCH_UNRESOLVED/);
    expect(existsSync(storePath(broken))).toBe(false);

    // A DETACHED HEAD cannot confirm which branch the owner is asserting about.
    const detached = harness();
    const tip = initRepo(detached.repo);
    expect(gitIn(detached.repo, ["checkout", "--quiet", "--detach", tip]).status).toBe(0);
    await expect(recordViaOp(detached, "main")).rejects.toThrow(/CONSENT_BRANCH_UNRESOLVED/);
    expect(existsSync(storePath(detached))).toBe(false);

    // A project root that is a SUBDIRECTORY of a larger repository cannot pin a
    // branch: the ref would belong to the enclosing repo (F5 toplevel rule).
    const nested = harness("repo/sub");
    initRepo(join(nested.base, "repo"));
    await expect(recordViaOp(nested, "main")).rejects.toThrow(/CONSENT_BRANCH_UNRESOLVED/);
    expect(existsSync(storePath(nested))).toBe(false);

    // POSITIVE CONTROL: the same op, a branch that DOES resolve, records.
    const recorded = await recordViaOp(h, "main");
    expect(recorded.records[0]!.candidate).toEqual(commit(recordedTip));
    expect(recorded.records[0]!.branchName).toBe("main");
  });

  test("an expired or revoked candidate record re-arms in place and keeps its candidate", () => {
    const h = harness();
    reviewConsentRecord(h.ctx, "repo", { labels: ["change-a"], note: "first", candidate: commit(SHA), now: DAY });
    reviewConsentRevoke(h.ctx, "repo", { labels: ["change-a"], note: "scope revised", candidate: commit(SHA), now: DAY });
    const [rearmed] = reviewConsentRecord(h.ctx, "repo", {
      labels: ["change-a"],
      note: "re-confirmed",
      candidate: commit(SHA),
      now: NEXT_DAY,
    });
    expect(rearmed!.candidate).toEqual(commit(SHA)); // never rewritten
    expect(rearmed!.createdAt).toBe(DAY.toISOString());
    expect(rearmed!.events.map((event) => event.event)).toEqual(["RECORDED", "REVOKED", "RECORDED"]);
    // The candidate is echoed on the owner's statements of a candidate record.
    expect(rearmed!.events.filter((event) => event.event !== "REVOKED").map((event) => event.candidate)).toEqual([
      commit(SHA),
      commit(SHA),
    ]);
    expect(reviewConsentList(h.ctx, "repo").records).toHaveLength(1);
  });

  test("revoke without a selector refuses a label with more than one record; one record revokes as before", () => {
    const h = harness();
    reviewConsentRecord(h.ctx, "repo", { labels: ["change-a"], note: ownerNote, candidate: commit(SHA), now: DAY });
    reviewConsentRecord(h.ctx, "repo", { labels: ["change-a"], note: ownerNote, candidate: branch("main"), now: DAY });

    const ambiguous = () => reviewConsentRevoke(h.ctx, "repo", { labels: ["change-a"], note: "revoke", now: DAY });
    expect(ambiguous).toThrow(/CONSENT_REVOKE_AMBIGUOUS/);
    // Fail closed: the refusal revoked nothing.
    expect(reviewConsentList(h.ctx, "repo").records.every((record) => record.revokedAt === undefined)).toBe(true);

    // Positive control 1: a label with exactly one record still revokes without a selector.
    reviewConsentRecord(h.ctx, "repo", { labels: ["change-b"], note: ownerNote, now: DAY });
    const [revokedLegacy] = reviewConsentRevoke(h.ctx, "repo", { labels: ["change-b"], note: "revoke", now: DAY });
    expect(revokedLegacy!.revokedAt).toBe(DAY.toISOString());

    // Positive control 2: a selector revokes exactly the record it names.
    reviewConsentRevoke(h.ctx, "repo", { labels: ["change-a"], note: "revoke", candidate: branch("main"), now: DAY });
    const records = reviewConsentList(h.ctx, "repo").records.filter((record) => record.label === "change-a");
    expect(records.find((record) => record.candidate?.kind === "branch")!.revokedAt).toBe(DAY.toISOString());
    expect(records.find((record) => record.candidate?.kind === "commit")!.revokedAt).toBeUndefined();
  });

  test("revoke without a selector reaches the chain record beside a commit record, and leaves the commit record", () => {
    const h = harness();
    reviewConsentRecord(h.ctx, "repo", { labels: ["change-a"], note: ownerNote, candidate: commit(SHA), now: DAY });
    reviewConsentRecord(h.ctx, "repo", { labels: ["change-a"], note: ownerNote, now: DAY });
    const revoked = reviewConsentRevoke(h.ctx, "repo", { labels: ["change-a"], note: "revoke", now: DAY });
    expect(revoked).toHaveLength(1);
    expect(revoked[0]!.candidate).toBeUndefined();
    const records = reviewConsentList(h.ctx, "repo").records;
    expect(records.find((record) => record.candidate === undefined)!.revokedAt).toBe(DAY.toISOString());
    expect(records.find((record) => record.candidate !== undefined)!.revokedAt).toBeUndefined();
  });

  test("a mixed legacy + candidate store loads; every other identity shape is corruption", () => {
    const h = harness();
    const recorded = { event: "RECORDED", at, note: "owner note", day };
    const chainReserved = { event: "RESERVED", at, day, chainID: "c0123456789ab", projectID: "repo", label: "change-a", target: "reviewStart", arm: 1 };
    const chainConsumed = { event: "CONSUMED", at, day, chainID: "c0123456789ab", projectID: "repo", label: "change-a", target: "reviewStart", lineage: "review-lineage1", arm: 1 };
    const candidateRecorded = { event: "RECORDED", at, note: "owner note", day, candidate: commit(SHA) };
    const candidateReserved = { event: "RESERVED", at, day, candidate: commit(SHA), projectID: "repo", label: "change-a", target: "reviewStart", arm: 1 };
    const candidateConsumed = { event: "CONSUMED", at, day, candidate: commit(SHA), projectID: "repo", label: "change-a", target: "reviewStart", lineage: "review-lineage2", arm: 1 };

    // Positive control: both eras of bytes load side by side.
    writeRecords(h, [
      recordShell([recorded, chainReserved, chainConsumed]),
      recordShell([candidateRecorded, candidateReserved, candidateConsumed], commit(SHA)),
    ]);
    expect(reviewConsentList(h.ctx, "repo").records).toHaveLength(2);

    // Each case is [description, record candidate, events]: the RECORD's own
    // candidate matters, so a candidate event inside a record with no candidate
    // is exercised as such rather than as a candidate record.
    const corrupt: Array<[string, { kind: "commit"; sha: string } | undefined, unknown[]]> = [
      // Neither identity on a consumption event.
      ["neither identity", commit(SHA), [candidateRecorded, { ...candidateConsumed, candidate: undefined }]],
      // Both identities on a consumption event.
      ["both identities", commit(SHA), [candidateRecorded, { ...candidateConsumed, chainID: "c0123456789ab" }]],
      // A consumption event whose candidate is not the record's candidate.
      ["record/event candidate mismatch", commit(SHA), [candidateRecorded, { ...candidateConsumed, candidate: commit(OTHER_SHA) }]],
      // A candidate consumption event inside a LEGACY record.
      ["candidate event in a legacy record", undefined, [recorded, { ...candidateConsumed }]],
      // A legacy consumption event inside a CANDIDATE record.
      ["chain event in a candidate record", commit(SHA), [candidateRecorded, chainConsumed]],
      // A RECORDED echo that is not the record's candidate.
      ["recorded echo mismatch", commit(SHA), [{ ...recorded, candidate: branch("main") }, candidateConsumed]],
      // A terminal event that does not echo its OWN arm's RESERVED identity. For
      // a CANDIDATE record the record-level pin already forbids two identities,
      // so the reachable leaf is the legacy chain identity: arm 1 reserved chain
      // c012…, arm 1 consumed under a DIFFERENT chain.
      [
        "terminal echoes another arm identity",
        undefined,
        [
          recorded,
          { ...chainReserved, arm: 1 },
          { ...chainConsumed, arm: 1, chainID: "c99999999999" },
        ],
      ],
      // An invalid candidate shape is corruption, never a silent drop.
      [
        "invalid candidate",
        commit(SHA),
        [candidateRecorded, { ...candidateConsumed, candidate: { kind: "commit", sha: SHA.toUpperCase() } }],
      ],
    ];
    for (const [label, recordCandidate, events] of corrupt) {
      writeEvents(h, recordShell(events, recordCandidate));
      expect(() => reviewConsentList(h.ctx, "repo"), label).toThrow(StateError);
    }
  });

  test("a candidate reservation's terminal event echoes its candidate and no chainID", () => {
    const h = harness();
    writeEvents(
      h,
      recordShell(
        [
          { event: "RECORDED", at, note: "owner note", day, candidate: commit(SHA) },
          { event: "RESERVED", at, day, candidate: commit(SHA), projectID: "repo", label: "change-a", target: "reviewStart", arm: 1 },
        ],
        commit(SHA),
      ),
    );
    expect(
      finalizeReviewConsent(
        h.ctx,
        { projectID: "repo", label: "change-a", at, day, arm: 1, candidate: commit(SHA) },
        "review-lineage9",
      ),
    ).toBe(true);
    const record = reviewConsentList(h.ctx, "repo").records[0]!;
    const terminal = record.events.at(-1)!;
    expect(terminal).toMatchObject({ event: "CONSUMED", candidate: commit(SHA), lineage: "review-lineage9", arm: 1 });
    expect(terminal).not.toHaveProperty("chainID");
    // A different candidate is not this arm: the identity is kind-aware and exact.
    expect(
      finalizeReviewConsent(
        h.ctx,
        { projectID: "repo", label: "change-a", at, day, arm: 1, candidate: branch(SHA) },
        "review-lineage10",
      ),
    ).toBe(false);
  });

  test("the owner proof is bound to the candidate: X never authorizes Y, another kind, or the legacy shape", async () => {
    const h = harness();
    const labels = [bound("change-a")];
    const boundToX = candidateProofFor(h, "reviewConsentRecord", labels, ownerNote, commit(SHA));
    const dispatch = (payload: Record<string, unknown>) =>
      buildReviewConsentRecordOp(h.ctx)(req("reviewConsentRecord", "owner", { projectDir: h.repo, labels, note: ownerNote, ...payload }));

    // Bound to commit X, presented for a different commit.
    await expect(dispatch({ candidate: commit(OTHER_SHA), ownerProof: boundToX })).rejects.toThrow(/OWNER_PROOF_INVALID/);
    // Bound to commit X, presented for a BRANCH of the same 40 characters (kind confusion).
    await expect(dispatch({ candidate: branch(SHA), ownerProof: boundToX })).rejects.toThrow(/OWNER_PROOF_INVALID/);
    // Bound to commit X, presented for the legacy (candidate-less) shape.
    await expect(dispatch({ ownerProof: boundToX })).rejects.toThrow(/OWNER_PROOF_INVALID/);

    // Positive control 1: the exact candidate-bearing payload is accepted.
    const accepted = (await dispatch({ candidate: commit(SHA), ownerProof: boundToX })) as { records: ConsentRecord[] };
    expect(accepted.records[0]!.candidate).toEqual(commit(SHA));

    // Positive control 2: a legacy 6-element proof still verifies under v3.
    const legacyProof = candidateProofFor(h, "reviewConsentRecord", [bound("change-b")], ownerNote);
    const legacy = (await buildReviewConsentRecordOp(h.ctx)(
      req("reviewConsentRecord", "owner", {
        projectDir: h.repo,
        labels: [bound("change-b")],
        note: ownerNote,
        ownerProof: legacyProof,
      }),
    )) as { records: ConsentRecord[] };
    expect(legacy.records[0]!.label).toBe(bound("change-b"));

    // ... and a legacy proof does NOT authorize a candidate-bound statement.
    await expect(
      buildReviewConsentRecordOp(h.ctx)(
        req("reviewConsentRecord", "owner", {
          projectDir: h.repo,
          labels: [bound("change-b")],
          note: ownerNote,
          candidate: commit(SHA),
          ownerProof: legacyProof,
        }),
      ),
    ).rejects.toThrow(/OWNER_PROOF_INVALID/);
  });

  test("the revoke proof binds the candidate too, and list stays candidate-free", async () => {
    const h = harness();
    reviewConsentRecord(h.ctx, "repo", { labels: ["change-a"], note: ownerNote, candidate: commit(SHA), now: DAY });
    const boundToX = candidateProofFor(h, "reviewConsentRevoke", ["change-a"], "scope revised", commit(SHA));
    // A selector the proof did not name is refused.
    await expect(
      buildReviewConsentRevokeOp(h.ctx)(
        req("reviewConsentRevoke", "owner", {
          projectDir: h.repo,
          labels: ["change-a"],
          note: "scope revised",
          candidate: commit(OTHER_SHA),
          ownerProof: boundToX,
        }),
      ),
    ).rejects.toThrow(/OWNER_PROOF_INVALID/);
    // Positive control: the named selector is accepted.
    const revoked = (await buildReviewConsentRevokeOp(h.ctx)(
      req("reviewConsentRevoke", "owner", {
        projectDir: h.repo,
        labels: ["change-a"],
        note: "scope revised",
        candidate: commit(SHA),
        ownerProof: boundToX,
      }),
    )) as { records: ConsentRecord[] };
    expect(revoked.records[0]!.revokedAt).toBeDefined();
  });

  test("the payload allowlists admit the candidate on record/revoke and refuse it on list", () => {
    expect(() =>
      assertPayloadKeys("reviewConsentRecord", {
        projectDir: "/p",
        labels: ["change-a"],
        note: "n",
        ownerProof: "1.a",
        candidate: commit(SHA),
      }),
    ).not.toThrow();
    expect(() =>
      assertPayloadKeys("reviewConsentRevoke", {
        projectDir: "/p",
        labels: ["change-a"],
        note: "n",
        ownerProof: "1.a",
        candidate: branch("main"),
      }),
    ).not.toThrow();
    expect(() =>
      assertPayloadKeys("reviewConsentList", { projectDir: "/p", ownerProof: "1.a", candidate: commit(SHA) }),
    ).toThrow(ValidationError);
    // Positive control: the unchanged list payload is still accepted.
    expect(() => assertPayloadKeys("reviewConsentList", { projectDir: "/p", ownerProof: "1.a" })).not.toThrow();
  });

  test("legacy records still record, list and revoke exactly as before", () => {
    const h = harness();
    const records = reviewConsentRecord(h.ctx, "repo", { labels: ["change-a", "change-b"], note: ownerNote, now: DAY });
    expect(records.map((record) => record.label)).toEqual(["change-a", "change-b"]);
    expect(records.every((record) => !Object.hasOwn(record, "candidate"))).toBe(true);
    expect(records[0]!.events).toEqual([{ event: "RECORDED", at: DAY.toISOString(), note: ownerNote, day: "2026-11-16" }]);
    expect(reviewConsentRevoke(h.ctx, "repo", { labels: ["change-a"], note: "revoke", now: DAY })[0]!.revokedAt).toBe(
      DAY.toISOString(),
    );
    // The store bytes are the legacy shape: no candidate key anywhere.
    const raw = readFileSync(storePath(h), "utf8");
    expect(raw.includes("candidate")).toBe(false);
    expect(reviewConsentList(h.ctx, "repo").records).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Q162 AC3/AC5: consuming a candidate-bound record at the review-start boundary
// ---------------------------------------------------------------------------

/**
 * The direct-commit path (D40 commits have no staging chain). A `reviewStart`
 * with no `chainID` and `committedOnly: true` resolves its candidate SERVER-SIDE
 * from the SAME canonical root that yields the projectID: HEAD, the current
 * branch and tracked-tree cleanliness. The provider `target` token is opaque and
 * is never compared — the identity comes from git, never from the request.
 *
 * Every negative here carries its own positive control over the same fixture.
 */
describe("Q162 AC3: a direct commit consumes its day-scoped consent", () => {
  const OTHER_SHA = "89abcdef0123456789abcdef0123456789abcdef";
  const NOTE = "owner confirmed the direct commit";
  const commitOf = (sha: string) => ({ kind: "commit" as const, sha });
  const branchOf = (name: string) => ({ kind: "branch" as const, name });

  interface DirectHarness {
    base: string;
    repo: string;
    other: string;
    stateDir: string;
    ctx: OpContext;
    calls: Record<string, unknown>[];
    /** Q172: the same handler without the harness's default `baseRef`. */
    dispatchRaw: (payload: Record<string, unknown>) => Promise<SddRuntimeResult>;
    /** HEAD of the throwaway repository at harness creation. */
    tip: string;
    dispatch: (payload: Record<string, unknown>) => Promise<SddRuntimeResult>;
  }

  /**
   * A review-start handler over a REAL git repository (`repo`) and a second
   * approved project (`other`). The git seam is the broker's own `ctx.git.spawn`,
   * so the resolution under test runs the argv vectors it really would.
   */
  function directHarness(
    start: (payload: Record<string, unknown>) => Promise<SddRuntimeResult> = async () => OK_START,
  ): DirectHarness {
    const base = mkdtempSync(join(tmpdir(), "review-consent-direct-"));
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
    // Q173 F1: the pending prompt binds a provider-negotiated candidate. This
    // harness only answers that read-only preflight; it never dispatches the
    // approval, so a stable candidate derived from git is enough here.
    const candidateEvidence = async () => {
      const tree = gitIn(repo, ["rev-parse", "--verify", "HEAD^{tree}"]).stdout.trim();
      const baseTree = gitIn(repo, ["rev-parse", "--verify", `${tip}^{tree}`]).stdout.trim();
      return {
        target: `target-${tree}`,
        targetEvidence: `v1:base-diff:workspace:${baseTree}:${tree}:sha256:${"d".repeat(64)}`,
        candidateTree: tree,
        baseTree,
      };
    };
    const sddCtx = {
      ...ctx,
      sddRuntime: {
        reviewStart: async (payload: Record<string, unknown>) => {
          calls.push(payload);
          return start(payload);
        },
        reviewStartCandidate: candidateEvidence,
      },
    } as unknown as SddOpContext;
    const dispatch = (payload: Record<string, unknown>) =>
      buildReviewStartOp(sddCtx)(
        req("reviewStart", "orch", { agent: "opencode", baseRef: tip, ...payload }),
      ) as Promise<SddRuntimeResult>;
    /** Q172: the same handler with NO default base, so omission can be exercised. */
    const dispatchRaw = (payload: Record<string, unknown>) =>
      buildReviewStartOp(sddCtx)(req("reviewStart", "orch", { agent: "opencode", ...payload })) as Promise<SddRuntimeResult>;
    return { base, repo, other, stateDir, ctx, calls, tip, dispatch, dispatchRaw };
  }

  /** Record the day's consent for one commit under the project's own namespace. */
  const directRecord = (ctx: OpContext, sha: string, now?: Date, labels: string[] = ["change-a"]) =>
    reviewConsentRecord(ctx, "repo", {
      labels,
      note: NOTE,
      candidate: commitOf(sha),
      ...(now === undefined ? {} : { now }),
    });

  test("POSITIVE CONTROL: the recorded commit grants once, with RESERVED + CONSUMED and no chainID", async () => {
    const h = directHarness();
    directRecord(h.ctx, h.tip);
    const started = await h.dispatch({ projectDir: h.repo, committedOnly: true });
    expect(started.status).toBe(0);
    expect(h.calls).toHaveLength(1);
    // Store-over-caller precedence, exactly as the chain path: consent is granted
    // by the reservation, and the resolved candidate is threaded broker-internally.
    expect(h.calls[0]).toMatchObject({
      projectDir: h.repo,
      committedOnly: true,
      consent: "granted",
      pinnedHead: h.tip,
    });
    expect(h.calls[0]).not.toHaveProperty("chainID");

    const [record] = reviewConsentList(h.ctx, "repo").records;
    expect(record!.candidate).toEqual(commitOf(h.tip));
    expect(record!.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUMED"]);
    const [reserved, consumed] = record!.events.slice(1) as [ConsentEvent, ConsentEvent];
    expect(reserved).toMatchObject({
      event: "RESERVED",
      candidate: commitOf(h.tip),
      projectID: "repo",
      label: "change-a",
      target: "reviewStart",
      arm: 1,
    });
    expect(reserved).not.toHaveProperty("chainID");
    expect(consumed).toMatchObject({ event: "CONSUMED", candidate: commitOf(h.tip), lineage: "review-lineage1", arm: 1 });
    expect(consumed).not.toHaveProperty("chainID");
    expect(record!.consumedAt).toBeDefined();
    expect(consentActive(record!, new Date())).toBe(false);
  });

  // Q172: the DIRECT (chainless, committed-only) reservation path is the second
  // funder of START. Omission must be refused before git candidate work, the
  // reservation, the pinning re-verify, the dispatch, or any lineage write.
  test("Q172: a direct start omitting baseRef is refused before the commit record is spent", async () => {
    const h = directHarness();
    directRecord(h.ctx, h.tip);
    const storeFile = join(h.stateDir, "review-consent", "repo.json");
    const before = readFileSync(storeFile, "utf8");

    const error = await refusalOf(h.dispatchRaw({ projectDir: h.repo, committedOnly: true }));
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).code).toBe("validation");
    expect((error as Error).message).toBe("baseRef must be a non-empty string");

    // Fail closed: no runtime call, no consent event, no lineage ownership.
    expect(h.calls).toHaveLength(0);
    expect(readFileSync(storeFile, "utf8")).toBe(before);
    const [record] = reviewConsentList(h.ctx, "repo").records;
    expect(record!.events.map((event) => event.event)).toEqual(["RECORDED"]);
    expect(record!.consumedAt).toBeUndefined();
    expect(readLineageOwner(h.ctx, "repo", "review-lineage1")).toBeUndefined();

    // Positive control on the same fixture: an explicit base consumes it once.
    await h.dispatchRaw({ projectDir: h.repo, committedOnly: true, baseRef: h.tip });
    expect(h.calls[0]).toMatchObject({ consent: "granted", pinnedHead: h.tip, baseRef: h.tip });
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events.map((event) => event.event)).toEqual([
      "RECORDED",
      "RESERVED",
      "CONSUMED",
    ]);
  });

  test("a DIFFERENT commit does not fund the request, and the positive control on the same fixture is", async () => {
    const h = directHarness();
    directRecord(h.ctx, OTHER_SHA);
    const first = await h.dispatch({ projectDir: h.repo, committedOnly: true });
    // Q173: no matching pre-approval returns the owner continuation, never a START.
    expect(first.kind).toBe("owner_consent_required");
    expect(h.calls).toHaveLength(0);
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events).toHaveLength(1);

    // Positive control: the same request, one record added for the commit git
    // actually reports, consumes exactly that record (the other stays untouched).
    directRecord(h.ctx, h.tip, undefined, ["change-b"]);
    await h.dispatch({ projectDir: h.repo, committedOnly: true });
    expect(h.calls[0]).toMatchObject({ consent: "granted", pinnedHead: h.tip });
    const records = reviewConsentList(h.ctx, "repo").records;
    expect(records.find((record) => record.label === "change-b")!.consumedAt).toBeDefined();
    expect(records.find((record) => record.label === "change-a")!.consumedAt).toBeUndefined();
  });

  test("a record in ANOTHER project never funds this start, and the same record in this one does", async () => {
    const h = directHarness();
    reviewConsentRecord(h.ctx, "other", { labels: ["change-a"], note: NOTE, candidate: commitOf(h.tip) });
    const first = await h.dispatch({ projectDir: h.repo, committedOnly: true });
    expect(first.kind).toBe("owner_consent_required");
    expect(h.calls).toHaveLength(0);
    expect(reviewConsentList(h.ctx, "other").records[0]!.events).toHaveLength(1);

    // Positive control: the identical statement under this project's namespace.
    directRecord(h.ctx, h.tip);
    await h.dispatch({ projectDir: h.repo, committedOnly: true });
    expect(h.calls[0]).toMatchObject({ consent: "granted" });
  });

  test("a REVOKED record does not fund the request; an active one on the same fixture does", async () => {
    const revoked = directHarness();
    directRecord(revoked.ctx, revoked.tip);
    reviewConsentRevoke(revoked.ctx, "repo", { labels: ["change-a"], note: "scope revised", candidate: commitOf(revoked.tip) });
    const first = await revoked.dispatch({ projectDir: revoked.repo, committedOnly: true });
    expect(first.kind).toBe("owner_consent_required");
    expect(revoked.calls).toHaveLength(0);
    expect(reviewConsentList(revoked.ctx, "repo").records[0]!.events.map((event) => event.event)).toEqual([
      "RECORDED",
      "REVOKED",
    ]);

    // Positive control: the same fixture without the revocation.
    const live = directHarness();
    directRecord(live.ctx, live.tip);
    await live.dispatch({ projectDir: live.repo, committedOnly: true });
    expect(live.calls[0]).toMatchObject({ consent: "granted" });
  });

  test("an EXPIRED day does not fund the request; a record made today does", async () => {
    const expired = directHarness();
    directRecord(expired.ctx, expired.tip, new Date(Date.now() - 24 * 60 * 60 * 1000));
    const first = await expired.dispatch({ projectDir: expired.repo, committedOnly: true });
    expect(first.kind).toBe("owner_consent_required");
    expect(expired.calls).toHaveLength(0);

    // Positive control: today's statement for the same commit consumes.
    const today = directHarness();
    directRecord(today.ctx, today.tip);
    await today.dispatch({ projectDir: today.repo, committedOnly: true });
    expect(today.calls[0]).toMatchObject({ consent: "granted" });
  });

  test("REPLAY: a second start spends nothing, including across a broker restart", async () => {
    const h = directHarness();
    directRecord(h.ctx, h.tip);
    await h.dispatch({ projectDir: h.repo, committedOnly: true });
    expect(h.calls[0]).toMatchObject({ consent: "granted" });
    // Positive control for the replay negative: the first start really did spend it.
    expect(reviewConsentList(h.ctx, "repo").records[0]!.consumedAt).toBeDefined();

    const replay = await h.dispatch({ projectDir: h.repo, committedOnly: true });
    expect(replay.kind).toBe("owner_consent_required");
    expect(h.calls).toHaveLength(1);
    expect(
      reviewConsentList(h.ctx, "repo").records[0]!.events.filter((event) => event.event === "RESERVED"),
    ).toHaveLength(1);

    // A restart re-reads the store from disk: the burn is durable, so a fresh
    // handler over the same state directory still cannot spend it, and a fresh
    // process has no pending owner approval either.
    const restartCalls: Record<string, unknown>[] = [];
    const restarted = {
      ...h.ctx,
      sddRuntime: {
        reviewStart: async (payload: Record<string, unknown>) => {
          restartCalls.push(payload);
          return OK_START;
        },
        reviewStartCandidate: async () => {
          const tree = gitIn(h.repo, ["rev-parse", "--verify", "HEAD^{tree}"]).stdout.trim();
          const baseTree = gitIn(h.repo, ["rev-parse", "--verify", `${h.tip}^{tree}`]).stdout.trim();
          return {
            target: `target-${tree}`,
            targetEvidence: `v1:base-diff:workspace:${baseTree}:${tree}:sha256:${"d".repeat(64)}`,
            candidateTree: tree,
            baseTree,
          };
        },
      },
    } as unknown as SddOpContext;
    const restartedResult = (await buildReviewStartOp(restarted)(
      req("reviewStart", "orch", { projectDir: h.repo, agent: "opencode", committedOnly: true, baseRef: h.tip }),
    )) as { kind?: string };
    expect(restartedResult.kind).toBe("owner_consent_required");
    expect(restartCalls).toHaveLength(0);
    expect(
      reviewConsentList(h.ctx, "repo").records[0]!.events.filter((event) => event.event === "RESERVED"),
    ).toHaveLength(1);
  });

  test("a DIRTY tracked tree has no matching record; the same tree when clean consumes", async () => {
    const h = directHarness();
    directRecord(h.ctx, h.tip);
    writeFileSync(join(h.repo, "src", "a.txt"), "uncommitted work\n");
    const dirty = await h.dispatch({ projectDir: h.repo, committedOnly: true });
    expect(dirty.kind).toBe("owner_consent_required");
    expect(h.calls).toHaveLength(0);
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events).toHaveLength(1);

    // Positive control: the identical request once the tracked tree is clean again.
    expect(gitIn(h.repo, ["checkout", "--", "src/a.txt"]).status).toBe(0);
    await h.dispatch({ projectDir: h.repo, committedOnly: true });
    expect(h.calls[0]).toMatchObject({ consent: "granted" });
  });

  test("safe explicit committed-only scope declarations succeed and consume consent", async () => {
    for (const flags of [
      { workspaceOverlay: false },
      { untrackedScope: "exclude", expectedUntrackedInventory: `sha256:${"c".repeat(64)}` },
    ]) {
      const h = directHarness();
      directRecord(h.ctx, h.tip);
      const started = await h.dispatch({ projectDir: h.repo, committedOnly: true, ...flags });
      expect(started.status).toBe(0);
      expect(h.calls[0]).toMatchObject({ ...flags, consent: "granted", pinnedHead: h.tip });
      expect(reviewConsentList(h.ctx, "repo").records[0]!.events.map((event) => event.event))
        .toEqual(["RECORDED", "RESERVED", "CONSUMED"]);
    }
  });

  test("SCOPE-FLAG FORCING: unsafe workspace/untracked declarations are typed refusals", async () => {
    const h = directHarness();
    directRecord(h.ctx, h.tip);
    const digest = `sha256:${"c".repeat(64)}`;
    const cases: Array<[string, Record<string, unknown>]> = [
      ["workspaceOverlay", { workspaceOverlay: true }],
      ["untrackedScope", { untrackedScope: "select", expectedUntrackedInventory: digest, intendedUntracked: ["src/a.txt"] }],
      ["expectedUntrackedInventory", { untrackedScope: "exclude", expectedUntrackedInventory: "invalid" }],
      ["expectedUntrackedInventory", { expectedUntrackedInventory: digest }],
      ["intendedUntracked", { intendedUntracked: ["src/a.txt"] }],
    ];
    for (const [key, flags] of cases) {
      await expect(h.dispatch({ projectDir: h.repo, committedOnly: true, ...flags }), key).rejects.toThrow(ValidationError);
      await expect(h.dispatch({ projectDir: h.repo, committedOnly: true, ...flags }), key).rejects.toThrow(
        new RegExp(key),
      );
    }
    // Input validation, not a consent fallback: nothing was reserved or spent.
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events).toHaveLength(1);
    expect(reviewConsentList(h.ctx, "repo").records[0]!.consumedAt).toBeUndefined();

    // Positive control: the same request with no workspace/untracked declaration.
    await h.dispatch({ projectDir: h.repo, committedOnly: true });
    expect(h.calls[0]).toMatchObject({ consent: "granted" });
  });

  test("PINNING: a head that moves between the reserve and the dispatch is CONSUME_FAILED, never granted", async () => {
    const h = directHarness();
    directRecord(h.ctx, h.tip);
    const original = h.ctx.git.spawn;
    let heads = 0;
    // The resolution reads HEAD once; the pre-dispatch re-verify reads it again.
    // Move the tip just before that second read, exactly the race F1 describes.
    h.ctx.git.spawn = async (argv, opts) => {
      if (argv[0] === "git" && argv.includes("HEAD^{commit}")) {
        heads += 1;
        if (heads === 2) commitAll(h.repo, "moved after the reserve");
      }
      return original(argv, opts);
    };
    const error = await refusalOf(h.dispatch({ projectDir: h.repo, committedOnly: true }));
    expect((error as Error).message).toMatch(/CONSENT_START_REFUSED/);
    expect(h.calls).toHaveLength(0);
    const [record] = reviewConsentList(h.ctx, "repo").records;
    expect(record!.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUME_FAILED"]);
    expect(record!.events[2]!.reason).toMatch(/HEAD/);
    // The burn stands: a failed/moved candidate never hands the consent back and
    // never turns into an owner prompt.
    expect(record!.consumedAt).toBeDefined();

    // Positive control: the same seam that does NOT move the tip grants.
    const steady = directHarness();
    directRecord(steady.ctx, steady.tip);
    const steadyOriginal = steady.ctx.git.spawn;
    let steadyHeads = 0;
    steady.ctx.git.spawn = async (argv, opts) => {
      if (argv[0] === "git" && argv.includes("HEAD^{commit}")) steadyHeads += 1;
      return steadyOriginal(argv, opts);
    };
    await steady.dispatch({ projectDir: steady.repo, committedOnly: true });
    expect(steadyHeads).toBe(2); // premise: the pin really was re-verified
    expect(steady.calls[0]).toMatchObject({ consent: "granted", pinnedHead: steady.tip });
  });

  test("MULTI-MATCH: a commit record and a matching branch record fail closed; one record consumes", async () => {
    const ambiguous = directHarness();
    directRecord(ambiguous.ctx, ambiguous.tip);
    // A legacy branch-form record whose name IS the current branch (q162-1 only
    // stops the RECORDING path minting these; stored bytes still load and match).
    reviewConsentRecord(ambiguous.ctx, "repo", {
      labels: ["change-b"],
      note: NOTE,
      candidate: branchOf("main"),
    });
    const ambiguousResult = await ambiguous.dispatch({ projectDir: ambiguous.repo, committedOnly: true });
    expect(ambiguousResult.kind).toBe("owner_consent_required");
    expect(ambiguous.calls).toHaveLength(0);
    const untouched = reviewConsentList(ambiguous.ctx, "repo").records;
    expect(untouched).toHaveLength(2);
    expect(untouched.every((record) => record.consumedAt === undefined)).toBe(true);

    // Positive control: drop the ambiguity and the commit record consumes.
    const single = directHarness();
    directRecord(single.ctx, single.tip);
    await single.dispatch({ projectDir: single.repo, committedOnly: true });
    expect(single.calls[0]).toMatchObject({ consent: "granted" });
  });

  test("a DETACHED head still matches the commit and can never match a branch", async () => {
    const h = directHarness();
    expect(gitIn(h.repo, ["checkout", "--quiet", "--detach", h.tip]).status).toBe(0);
    // Negative: no branch can qualify while detached ...
    reviewConsentRecord(h.ctx, "repo", { labels: ["change-b"], note: NOTE, candidate: branchOf("main") });
    const branchOnly = await h.dispatch({ projectDir: h.repo, committedOnly: true });
    expect(branchOnly.kind).toBe("owner_consent_required");
    expect(h.calls).toHaveLength(0);
    // ... positive control: the commit identity still does.
    directRecord(h.ctx, h.tip);
    await h.dispatch({ projectDir: h.repo, committedOnly: true });
    expect(h.calls[0]).toMatchObject({ consent: "granted", pinnedHead: h.tip });
  });

  test("the reviewStart wire allowlist is unchanged: no candidate, commit or label key exists", () => {
    // D3 is a wire invariant, not just an implementation detail: a caller can
    // never NAME the candidate it wants funded, so identity stays server-resolved.
    for (const key of ["candidate", "commit", "sha", "label", "pinnedHead", "consentCandidate"]) {
      expect(
        () => assertPayloadKeys("reviewStart", { projectDir: "/p", committedOnly: true, [key]: "x" }),
        key,
      ).toThrow(ValidationError);
    }
    // Positive control: the real direct-path payload is accepted as-is.
    expect(() =>
      assertPayloadKeys("reviewStart", { projectDir: "/p", committedOnly: true, consent: "granted" }),
    ).not.toThrow();
  });

  test("AC5: overlapping starts spend one arm, and a re-arm funds exactly one more", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => {};
    const insideRuntime = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let starts = 0;
    const h = directHarness(async () => {
      starts += 1;
      if (starts === 1) {
        entered();
        await gate;
        return { status: 0, json: { lineage_id: "review-lineageA" }, stderr: "" };
      }
      return { status: 0, json: { lineage_id: "review-lineageB" }, stderr: "" };
    });
    directRecord(h.ctx, h.tip);

    // A resolves, reserves and is inside the runtime when the second starts.
    const pendingA = h.dispatch({ projectDir: h.repo, committedOnly: true });
    await insideRuntime;
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events.map((event) => event.event)).toEqual([
      "RECORDED",
      "RESERVED",
    ]);

    // B overlaps A: the arm is already burned, so B is a typed owner continuation.
    const overlapping = await h.dispatch({ projectDir: h.repo, committedOnly: true });
    expect(overlapping.kind).toBe("owner_consent_required");
    expect(h.calls).toHaveLength(1);
    expect(
      reviewConsentList(h.ctx, "repo").records[0]!.events.filter((event) => event.event === "RESERVED"),
    ).toHaveLength(1);

    // The owner re-arms while A is still in flight; the next start spends arm 2.
    directRecord(h.ctx, h.tip);
    await h.dispatch({ projectDir: h.repo, committedOnly: true });
    expect(h.calls[1]).toMatchObject({ consent: "granted" });

    // A's late completion lands on ITS OWN arm, never the newer one.
    release();
    await pendingA;
    const record = reviewConsentList(h.ctx, "repo").records[0]!;
    expect(record.events.map((event) => event.event)).toEqual([
      "RECORDED",
      "RESERVED",
      "RECORDED",
      "RESERVED",
      "CONSUMED",
      "CONSUMED",
    ]);
    expect(
      record.events.filter((event) => event.event === "CONSUMED").map((event) => [event.arm, event.lineage]),
    ).toEqual([
      [2, "review-lineageB"],
      [1, "review-lineageA"],
    ]);
  });

  test("Q160: an ownership failure is CONSUME_FAILED once and a typed refusal; the commit is never re-funded", async () => {
    const h = directHarness();
    directRecord(h.ctx, h.tip);
    const ownerPath = corruptOwnerRecord(h.stateDir);

    const error = await refusalOf(h.dispatch({ projectDir: h.repo, committedOnly: true }));
    expect(error).toBeInstanceOf(CaptureBindingError);
    expect((error as CaptureBindingError).code).toBe("capture_lineage_unknown");
    expect(h.calls[0]).toMatchObject({ consent: "granted", pinnedHead: h.tip });
    const [record] = reviewConsentList(h.ctx, "repo").records;
    expect(record!.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUME_FAILED"]);
    expect(record!.events[2]).toMatchObject({ candidate: commitOf(h.tip), arm: 1 });
    expect(record!.events[2]!.lineage).toBeUndefined();
    expect(consentActive(record!, new Date())).toBe(false);
    expect(readFileSync(ownerPath, "utf8")).toBe("{corrupt");

    // Replay: the same commit is not granted again and the record gains no event.
    const replay = await h.dispatch({ projectDir: h.repo, committedOnly: true });
    expect(replay.kind).toBe("owner_consent_required");
    expect(h.calls).toHaveLength(1);
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events).toHaveLength(3);

    // Positive control on the same fixture: with the record removed, a re-arm consumes and records ownership.
    rmSync(ownerPath);
    directRecord(h.ctx, h.tip);
    const started = await h.dispatch({ projectDir: h.repo, committedOnly: true });
    expect(started.status).toBe(0);
    expect(h.calls[1]).toMatchObject({ consent: "granted", pinnedHead: h.tip });
    const after = reviewConsentList(h.ctx, "repo").records[0]!;
    expect(after.events.map((event) => event.event)).toEqual([
      "RECORDED",
      "RESERVED",
      "CONSUME_FAILED",
      "RECORDED",
      "RESERVED",
      "CONSUMED",
    ]);
    expect(after.events[5]).toMatchObject({ lineage: "review-lineage1", arm: 2 });
    expect(readLineageOwner(h.ctx, "repo", "review-lineage1")).toMatchObject({ projectId: "repo", sessionID: "orch" });
  });
});

// ---------------------------------------------------------------------------
// Q167: the provider must freeze the consented commit, not only its tree
// ---------------------------------------------------------------------------

/**
 * The runtime seam for Q167. A is reported by every pre-START HEAD read; the
 * provider START then exits 0 (freezing whatever it froze), and the post-START
 * read reports B for the mismatch or A for the control. `^{tree}` is the real
 * tree shared by A and B, so the preflight/evidence checks pass either way.
 */
describe("Q167: the consented commit must survive the provider START", () => {
  const NOTE = "owner confirmed the direct commit";
  const BASE_COMMIT = "a".repeat(40);
  const TARGET_ID = `sha256:${"1".repeat(64)}`;
  const TREE_NAME = "3".repeat(64);

  interface FrozenHarness {
    repo: string;
    stateDir: string;
    ctx: OpContext;
    sddCtx: SddOpContext;
    calls: Record<string, unknown>[];
    tip: string;
    dispatch: (payload: Record<string, unknown>) => Promise<SddRuntimeResult>;
  }

  interface Frozen {
    h: FrozenHarness;
    commitB: string;
    tree: string;
    evidence: string;
    runtimeCalls: Array<{ argv: string[] }>;
    candidateCalls: Array<Record<string, unknown>>;
  }

  /**
   * Build A, an amended B with the SAME tree, restore HEAD to A, and wire a real
   * SddRuntimeExecutor over the scripted provider seam. `post` is what the
   * provider-frozen post-START read reports; `postRead` can make that read fail.
   */
  function frozenFixture(
    post: (state: { commitA: string; commitB: string }) => string,
    postRead: "ok" | "throw" = "ok",
    startStatus = 0,
  ): Frozen {
    const base = mkdtempSync(join(tmpdir(), "review-consent-q167-"));
    roots.push(base);
    const repo = join(base, "repo");
    const stateDir = join(base, "state");
    for (const dir of [repo, stateDir]) mkdirSync(dir, { recursive: true });
    const commitA = initRepo(repo);
    const store = new SessionStore(stateDir);
    const ctx = {
      config: defaultConfig({ stateDir, projects: [{ id: "repo", path: repo }] }),
      store,
      git: {
        runnerMode: "real" as const,
        spawn: async (argv: string[], opts: Parameters<typeof spawnRealGit>[1]) => {
          if (argv.at(-1) === `${BASE_COMMIT}^{commit}`) {
            return { status: 0, stdout: `${BASE_COMMIT}\n`, stderr: "", timedOut: false };
          }
          return spawnRealGit(argv, opts);
        },
      },
    } as unknown as OpContext;
    store.touch("orch", { agent: "gentle-orchestrator" });

    // B is an amended commit: distinct object, identical tree.
    expect(gitIn(repo, ["commit", "--amend", "--quiet", "-m", "amended message"]).status).toBe(0);
    const commitB = gitTip(repo);
    const tree = gitIn(repo, ["rev-parse", "--verify", `${commitA}^{tree}`]).stdout.trim();
    expect(gitIn(repo, ["rev-parse", "--verify", `${commitB}^{tree}`]).stdout.trim()).toBe(tree);
    expect(commitB).not.toBe(commitA);
    expect(gitIn(repo, ["reset", "--hard", "--quiet", commitA]).status).toBe(0);

    // S4-3h: gentle-ai 5.2.0 evidence carries the base TREE in field 3.
    const baseTree = "f".repeat(40);
    const evidence = `v1:base-diff:workspace:${baseTree}:${tree}:sha256:${TREE_NAME}`;
    const preflight = {
      target_identity: TARGET_ID,
      projection: { current_candidate_tree: tree },
      next_transition: {
        kind: "execute",
        execute: {
          operation: "review.start",
          arguments: [
            { name: "cwd", value: "/negotiated/cwd" },
            { name: "target", value: TARGET_ID },
            { name: "target-evidence", value: evidence },
            { name: "base-ref", value: BASE_COMMIT },
            { name: "contract", value: "gentle-ai.review-integration/v2" },
            { name: "projection", value: "workspace" },
            { name: "lineage", value: "review-0123456789abcdef" },
            { name: "committed-only", value: "true" },
            { name: "agent", value: "opencode" },
            { name: "consent", value: "relay" },
          ],
        },
      },
    };
    const runtimeCalls: Array<{ argv: string[] }> = [];
    let started = false;
    const spawn: SpawnFn = async (argv) => {
      runtimeCalls.push({ argv });
      if (argv[0] === "git") {
        const rev = argv.at(-1)!;
        if (rev === "HEAD^{commit}") {
          if (started && postRead === "throw") throw new Error("git unavailable");
          const frozen = started ? post({ commitA, commitB }) : commitA;
          return { status: 0, stdout: `${frozen}\n`, stderr: "", timedOut: false };
        }
        if (rev === `${commitA}^{tree}`) {
          return { status: 0, stdout: `${tree}\n`, stderr: "", timedOut: false };
        }
        if (rev === `${BASE_COMMIT}^{commit}`) {
          return { status: 0, stdout: `${BASE_COMMIT}\n`, stderr: "", timedOut: false };
        }
        if (rev === `${BASE_COMMIT}^{tree}`) {
          return { status: 0, stdout: `${baseTree}\n`, stderr: "", timedOut: false };
        }
        return { status: 128, stdout: "", stderr: "unexpected git call", timedOut: false };
      }
      if (argv[2] === "status") {
        return { status: 0, stdout: JSON.stringify(preflight), stderr: "", timedOut: false };
      }
      started = true;
      return startStatus === 0
        ? { status: 0, stdout: JSON.stringify({ lineage_id: "review-lineage1" }), stderr: "", timedOut: false }
        : { status: startStatus, stdout: JSON.stringify({ action: "refused" }), stderr: "", timedOut: false };
    };
    const runtime = new SddRuntimeExecutor({
      binary: "gentle-ai",
      projects: [{ id: "repo", path: repo }],
      spawn,
    });
    const calls: Record<string, unknown>[] = [];
    const candidateCalls: Record<string, unknown>[] = [];
    const sddCtx = {
      ...ctx,
      sddRuntime: {
        reviewStart: async (payload: Record<string, unknown>) => {
          calls.push(payload);
          return runtime.reviewStart(payload);
        },
        reviewStatus: (payload: Record<string, unknown>) => runtime.reviewStatus(payload),
        // Q167 replay premise: the second START re-negotiates the candidate.
        // Delegate to the real scripted executor so a missing method cannot be
        // mistaken for a typed provider-negotiation refusal.
        reviewStartCandidate: (payload: Record<string, unknown>) => {
          candidateCalls.push(payload);
          return runtime.reviewStartCandidate(payload);
        },
      },
    } as unknown as SddOpContext;
    const dispatch = (payload: Record<string, unknown>) =>
      buildReviewStartOp(sddCtx)(req("reviewStart", "orch", { agent: "opencode", baseRef: BASE_COMMIT, ...payload })) as Promise<SddRuntimeResult>;
    return { h: { repo, stateDir, ctx, sddCtx, calls, tip: commitA, dispatch }, commitB, tree, evidence, runtimeCalls, candidateCalls };
  }

  /** Record the day's consent for the frozen fixture's candidate A. */
  function recordCandidate(f: Frozen): void {
    reviewConsentRecord(f.h.ctx, "repo", {
      labels: ["change-a"],
      note: NOTE,
      candidate: { kind: "commit", sha: f.h.tip },
    });
  }

  const directStart = (h: FrozenHarness, extra: Record<string, unknown> = {}) =>
    h.dispatch({ projectDir: h.repo, committedOnly: true, baseRef: BASE_COMMIT, ...extra });
  const revision = `sha256:${"a".repeat(64)}`;

  test("Q167 Test 1: a persistent A to B freeze refuses after exactly one START and one CONSUME_FAILED", async () => {
    const f = frozenFixture(({ commitB }) => commitB);
    const treeOfB = gitIn(f.h.repo, ["rev-parse", "--verify", `${f.commitB}^{tree}`]).stdout.trim();
    expect(f.commitB).not.toBe(f.h.tip); // distinct commits
    expect(f.tree).toBe(treeOfB); // identical trees
    recordCandidate(f);

    const error = await refusalOf(directStart(f.h));
    expect(error).toBeInstanceOf(SddRuntimeError);
    expect((error as Error).message).toBe("frozen review commit does not match the consented commit");

    // The provider ran once and exited 0; the broker stopped before ownership.
    expect(f.h.calls).toHaveLength(1);
    expect(f.runtimeCalls.filter((call) => call.argv[2] === "start")).toHaveLength(1);
    expect(readLineageOwner(f.h.ctx, "repo", "review-lineage1")).toBeUndefined();

    const [record] = reviewConsentList(f.h.ctx, "repo").records;
    expect(record!.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUME_FAILED"]);
    expect(record!.consumedAt).toBeDefined();
    expect(record!.events[1]).toMatchObject({ candidate: { kind: "commit", sha: f.h.tip }, arm: 1 });

    // No second spend and no CONSUMED: the arm stays burned and uncredited. The
    // next invocation has no pre-approval and cannot start; the unresolvable base
    // is a typed Q173 refusal, never an interactive fallback.
    expect(f.candidateCalls, "first start uses the recorded candidate").toHaveLength(0);
    const replay = await refusalOf(directStart(f.h));
    // With the real reviewStartCandidate mock the replay re-negotiates through
    // the scripted runtime. Its base tree cannot be established at the broker
    // root, so the exact typed refusal is this message. A missing-method
    // TypeError would instead yield the generic "no exact candidate" message.
    expect((replay as Error).message).toBe(
      "CONSENT_START_REFUSED: the approved base-commit tree cannot be established",
    );
    expect(f.candidateCalls, "the replay re-negotiated the candidate").toHaveLength(1);
    expect(f.h.calls).toHaveLength(1);
    const after = reviewConsentList(f.h.ctx, "repo").records[0]!;
    expect(after.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUME_FAILED"]);
    expect(after.events.filter((event) => event.event === "RESERVED")).toHaveLength(1);
    expect(after.events.filter((event) => event.event === "CONSUMED")).toHaveLength(0);
  });

  test("Q167 Test 2: freezing the consented commit starts once, records ownership and one CONSUMED", async () => {
    const f = frozenFixture(({ commitA }) => commitA);
    recordCandidate(f);

    const started = await directStart(f.h);
    expect(started.status).toBe(0);
    expect(f.h.calls).toHaveLength(1);
    expect(f.h.calls[0]).toMatchObject({
      consent: "granted",
      pinnedHead: f.h.tip,
      baseRef: BASE_COMMIT,
    });
    const starts = f.runtimeCalls.filter((call) => call.argv[2] === "start");
    expect(starts).toHaveLength(1);
    const argv = starts[0]!.argv;
    expect(argv.filter((arg) => arg === "--target")).toHaveLength(1);
    expect(argv[argv.indexOf("--target") + 1]).toBe(TARGET_ID);
    expect(argv[argv.indexOf("--target-evidence") + 1]).toBe(f.evidence);
    expect(argv[argv.indexOf("--base-ref") + 1]).toBe(BASE_COMMIT);

    const [record] = reviewConsentList(f.h.ctx, "repo").records;
    expect(record!.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUMED"]);
    expect(record!.events[2]).toMatchObject({
      event: "CONSUMED",
      lineage: "review-lineage1",
      candidate: { kind: "commit", sha: f.h.tip },
      arm: 1,
    });
    expect(readLineageOwner(f.h.ctx, "repo", "review-lineage1")).toMatchObject({
      projectId: "repo",
      sessionID: "orch",
    });
  });

  test("Q167 Test 4: a failing post-START HEAD read is fail-closed with one terminal event", async () => {
    const f = frozenFixture(({ commitA }) => commitA, "throw");
    recordCandidate(f);

    const error = await refusalOf(directStart(f.h));
    expect(error).toBeInstanceOf(SddRuntimeError);
    expect((error as Error).message).toBe("cannot establish frozen review commit identity");
    expect(f.runtimeCalls.filter((call) => call.argv[2] === "start")).toHaveLength(1);
    expect(readLineageOwner(f.h.ctx, "repo", "review-lineage1")).toBeUndefined();

    const [record] = reviewConsentList(f.h.ctx, "repo").records;
    expect(record!.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUME_FAILED"]);
    expect(record!.events.filter((event) => event.event === "CONSUME_FAILED")).toHaveLength(1);
    expect(record!.consumedAt).toBeDefined();
  });

  test("Q167 Test 6: a refused start leaves no owner and captures stay refused", async () => {
    const f = frozenFixture(({ commitB }) => commitB);
    recordCandidate(f);

    const error = await refusalOf(directStart(f.h));
    expect((error as Error).message).toBe("frozen review commit does not match the consented commit");
    expect(f.h.calls[0]).toMatchObject({ consent: "granted", pinnedHead: f.h.tip });
    expect(readLineageOwner(f.h.ctx, "repo", "review-lineage1")).toBeUndefined();

    const lineageDir = join(f.h.stateDir, "advisor", "repo", "external-lineages");
    const listing = () => (existsSync(lineageDir) ? readdirSync(lineageDir) : []);
    expect(listing()).toEqual([]);

    const capture = (operation: string, payload: Record<string, unknown>) =>
      req(operation, "orch", { projectDir: f.h.repo, lineage: "review-lineage1", ...payload });
    const attempts = [
      buildReviewCaptureResultOp(f.h.sddCtx)(
        capture("reviewCaptureResult", { expectedRevision: revision, inputJson: '{"findings":[]}' }),
      ),
      buildReviewCaptureResultOp(f.h.sddCtx)(
        capture("reviewCaptureResult", { expectedRevision: revision, inputJson: '{"findings":[]}', materialize: true }),
      ),
      buildReviewCaptureRefuterOp(f.h.sddCtx)(
        capture("reviewCaptureRefuter", { expectedRevision: revision, materialize: true }),
      ),
      buildReviewAcknowledgeApprovedOp(f.h.sddCtx)(
        req("reviewAcknowledgeApproved", "orch", {
          projectDir: f.h.repo,
          lineage: "review-lineage1",
          target: TARGET_ID,
          expectedRevision: revision,
          token: "Approved-TOKEN",
        }),
      ),
    ];
    for (const attempt of attempts) {
      const refused = await refusalOf(attempt);
      expect(refused).toBeInstanceOf(CaptureBindingError);
      expect((refused as CaptureBindingError).code).toBe(CAPTURE_LINEAGE_UNKNOWN);
    }

    expect(listing()).toEqual([]);
    expect(readLineageOwner(f.h.ctx, "repo", "review-lineage1")).toBeUndefined();
  });
});

describe("Q169: a D36 worktree virtual id keys its own consent file", () => {
  const WT = "worktrees~agent-sandbox-integration~reaper-churn";
  const COMMIT = { kind: "commit" as const, sha: "a".repeat(40) };

  test("record, list, reserve (review start) and finalize accept the worktree id", () => {
    const h = harness();
    reviewConsentRecord(h.ctx, WT, { labels: ["change-a"], note: "owner note", candidate: COMMIT, now: DAY });
    expect(readdirSync(join(h.stateDir, "review-consent"))).toEqual([`${WT}.json`]);
    expect(reviewConsentList(h.ctx, WT).records.map((r) => r.label)).toEqual(["change-a"]);
    const reservation = reserveDirectReviewConsent(h.ctx, { projectID: WT, identities: [COMMIT], now: DAY });
    expect(reservation?.projectID).toBe(WT);
    expect(finalizeReviewConsent(h.ctx, reservation!, "review-lineage", DAY)).toBe(true);
    expect(reviewConsentList(h.ctx, WT).records[0]!.events.map((e) => e.event)).toEqual([
      "RECORDED",
      "RESERVED",
      "CONSUMED",
    ]);
    expect(reviewConsentRevoke(h.ctx, WT, { labels: ["change-a"], note: "done", candidate: COMMIT }).length).toBe(1);
  });

  test("control: a plain project id keeps its exact current path", () => {
    const h = harness();
    reviewConsentRecord(h.ctx, "repo", { labels: ["change-a"], note: "owner note", now: DAY });
    expect(existsSync(storePath(h))).toBe(true);
  });

  test("malformed virtual ids still throw the typed projectID error", () => {
    const h = harness();
    for (const bad of [
      "worktrees~..~x",
      "worktrees~a~b~c",
      "worktrees~a/b~c",
      "Worktrees~a~b",
      "worktrees~~b",
      "worktrees~a~",
      "~a~b",
      "worktrees~a~b\u0000",
    ]) {
      expect(() => reviewConsentList(h.ctx, bad)).toThrow(/invalid projectID/);
      expect(() => reviewConsentList(h.ctx, bad)).toThrow(ValidationError);
    }
    expect(existsSync(join(h.stateDir, "review-consent"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// S1: per-label consent budget (Q108 S1 / Q175 U1).
// ---------------------------------------------------------------------------

describe("S1 per-label consent budget", () => {
  type BudgetEvent = ConsentEvent & { slot?: number; maxReviews?: number };
  const slotOf = (event: ConsentEvent): number | undefined => (event as BudgetEvent).slot;
  const eventsOf = (record: ConsentRecord): BudgetEvent[] => record.events as BudgetEvent[];
  /** Assign to a variable: this unit adds `maxReviews` to ConsentRecordInput. */
  const budgetRecord = (ctx: OpContext, labels: string[], maxReviews: number, now?: Date) =>
    reviewConsentRecord(ctx, "repo", {
      labels: labels.map((label) => bound(label)),
      note: "owner confirmed the day's scheduled work",
      maxReviews,
      ...(now === undefined ? {} : { now }),
    });
  const budgetRecordFor = (h: StartHarness, label: string) =>
    reviewConsentList(h.ctx, "repo").records.find((record) => record.label === bound(label))!;

  test("S1.1 N=2 funds two chains per label, refuses the third, and leaves q173 independent", async () => {
    const h = startHarness();
    budgetRecord(h.ctx, ["q108", "q173"], 2);
    const a = chainOf(h.ctx, "q108");
    const b = chainOf(h.ctx, "q108");
    const over = chainOf(h.ctx, "q108");
    const other = chainOf(h.ctx, "q173");

    expect((await h.dispatch({ projectDir: h.repo, chainID: a.id })).status).toBe(0);
    let q108 = budgetRecordFor(h, "q108");
    expect(q108.consumedAt).toBeUndefined();
    expect(eventsOf(q108).filter((event) => event.event === "RESERVED").map((event) => event.slot)).toEqual([1]);

    expect((await h.dispatch({ projectDir: h.repo, chainID: b.id })).status).toBe(0);
    q108 = budgetRecordFor(h, "q108");
    expect(q108.consumedAt).toBeDefined();
    expect(eventsOf(q108).filter((event) => event.event === "RESERVED").map((event) => event.slot)).toEqual([1, 2]);

    const callsBefore = h.calls.length;
    const bytesBefore = readFileSync(storePath(h), "utf8");
    const refused = await refusalOf(h.dispatch({ projectDir: h.repo, chainID: over.id, consent: "relay" }));
    expect((refused as Error).message).toMatch(/CONSENT_START_REFUSED/);
    expect(h.calls).toHaveLength(callsBefore);
    expect(readFileSync(storePath(h), "utf8")).toBe(bytesBefore);

    expect((await h.dispatch({ projectDir: h.repo, chainID: other.id })).status).toBe(0);
    let q173 = budgetRecordFor(h, "q173");
    expect(eventsOf(q173).filter((event) => event.event === "RESERVED").map((event) => event.slot)).toEqual([1]);
    // Same-chain same-lineage re-review spends a fresh slot, not a free continuation.
    expect((await h.dispatch({ projectDir: h.repo, chainID: other.id })).status).toBe(0);
    q173 = budgetRecordFor(h, "q173");
    expect(eventsOf(q173).filter((event) => event.event === "RESERVED").map((event) => event.slot)).toEqual([1, 2]);
    expect(eventsOf(q173).filter((event) => event.event === "CONSUMED")).toHaveLength(2);
  });

  test("S1.2 positive control: two concurrent starts both succeed at N=2", async () => {
    const h = startHarness();
    budgetRecord(h.ctx, ["q108"], 2);
    const a = chainOf(h.ctx, "q108");
    const b = chainOf(h.ctx, "q108");
    const [ra, rb] = await Promise.all([
      h.dispatch({ projectDir: h.repo, chainID: a.id }),
      h.dispatch({ projectDir: h.repo, chainID: b.id }),
    ]);
    expect(ra.status).toBe(0);
    expect(rb.status).toBe(0);
    expect(h.calls).toHaveLength(2);
    const rec = budgetRecordFor(h, "q108");
    expect(eventsOf(rec).filter((event) => event.event === "RESERVED").map((event) => event.slot)).toEqual([1, 2]);
  });

  test("S1.2 with one slot left exactly one concurrent start dispatches; the other is typed-refused", async () => {
    const h = startHarness();
    budgetRecord(h.ctx, ["q108"], 2);
    const used = chainOf(h.ctx, "q108");
    expect((await h.dispatch({ projectDir: h.repo, chainID: used.id })).status).toBe(0);
    const a = chainOf(h.ctx, "q108");
    const b = chainOf(h.ctx, "q108");
    const outcomes = await Promise.allSettled([
      h.dispatch({ projectDir: h.repo, chainID: a.id }),
      h.dispatch({ projectDir: h.repo, chainID: b.id }),
    ]);
    const ok = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const refused = outcomes.filter((outcome) => outcome.status === "rejected") as PromiseRejectedResult[];
    expect(ok).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect((refused[0]!.reason as Error).message).toMatch(/CONSENT_START_REFUSED/);
    expect(h.calls).toHaveLength(2);
    const rec = budgetRecordFor(h, "q108");
    expect(eventsOf(rec).filter((event) => event.event === "RESERVED").map((event) => event.slot)).toEqual([1, 2]);
    expect(eventsOf(rec).filter((event) => event.event === "CONSUMED" || event.event === "CONSUME_FAILED")).toHaveLength(2);
  });

  test("S1.2 the winning provider call stays pending while the losing start is submitted", async () => {
    let releaseWin: () => void = () => {};
    const winGate = new Promise<void>((resolve) => {
      releaseWin = resolve;
    });
    let calls = 0;
    const h = startHarness(async () => {
      calls += 1;
      if (calls === 2) {
        // Hold the LAST-slot dispatch open until the second start is submitted.
        await winGate;
      }
      return { status: 0, json: { lineage_id: `review-lineage${calls}` }, stderr: "" };
    });
    budgetRecord(h.ctx, ["q108"], 2);
    const used = chainOf(h.ctx, "q108");
    expect((await h.dispatch({ projectDir: h.repo, chainID: used.id })).status).toBe(0);

    const winner = chainOf(h.ctx, "q108");
    const loser = chainOf(h.ctx, "q108");
    const pendingWin = h.dispatch({ projectDir: h.repo, chainID: winner.id });
    // Premise: slot 2 is RESERVED and its provider call is still in flight.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.calls).toHaveLength(2);
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events.filter((event) => event.event === "RESERVED")).toHaveLength(2);

    const refused = await refusalOf(h.dispatch({ projectDir: h.repo, chainID: loser.id }));
    expect((refused as Error).message).toMatch(/CONSENT_START_REFUSED/);
    expect(h.calls).toHaveLength(2); // exactly one dispatch for the one remaining slot

    releaseWin();
    expect((await pendingWin).status).toBe(0);
    const rec = budgetRecordFor(h, "q108");
    expect(eventsOf(rec).filter((event) => event.event === "RESERVED").map((event) => event.slot)).toEqual([1, 2]);
    expect(eventsOf(rec).filter((event) => event.event === "CONSUMED" || event.event === "CONSUME_FAILED")).toHaveLength(2);
  });

  test("S1.2 positive control: two held-pending starts both fund their own slot at N=2", async () => {
    let releaseBoth: () => void = () => {};
    const bothGate = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });
    const h = startHarness(async () => {
      await bothGate;
      return { status: 0, json: { lineage_id: "review-lineageheld" }, stderr: "" };
    });
    budgetRecord(h.ctx, ["q108"], 2);
    const a = chainOf(h.ctx, "q108");
    const b = chainOf(h.ctx, "q108");
    const pendingA = h.dispatch({ projectDir: h.repo, chainID: a.id });
    const pendingB = h.dispatch({ projectDir: h.repo, chainID: b.id });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.calls).toHaveLength(2);
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events.filter((event) => event.event === "RESERVED").map((event) => event.slot)).toEqual([1, 2]);
    releaseBoth();
    expect((await pendingA).status).toBe(0);
    expect((await pendingB).status).toBe(0);
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events.filter((event) => event.event === "CONSUMED")).toHaveLength(2);
  });

  test("S1.3 a failed slot keeps one RESERVED + CONSUME_FAILED and the next slot still funds", async () => {
    let n = 0;
    const h = startHarness(async () => {
      n += 1;
      return n === 1
        ? { status: 1, json: null, stderr: "provider refused" }
        : { status: 0, json: { lineage_id: `review-budget${n}` }, stderr: "" };
    });
    budgetRecord(h.ctx, ["q108"], 2);
    const a = chainOf(h.ctx, "q108");
    expect((await h.dispatch({ projectDir: h.repo, chainID: a.id })).status).toBe(1);
    let rec = budgetRecordFor(h, "q108");
    expect(rec.consumedAt).toBeUndefined();
    expect(rec.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUME_FAILED"]);
    const b = chainOf(h.ctx, "q108");
    expect((await h.dispatch({ projectDir: h.repo, chainID: b.id })).status).toBe(0);
    rec = budgetRecordFor(h, "q108");
    expect(eventsOf(rec).filter((event) => event.event === "CONSUME_FAILED").map((event) => event.slot)).toEqual([1]);
    expect(eventsOf(rec).filter((event) => event.event === "CONSUMED").map((event) => event.slot)).toEqual([2]);
    expect(rec.consumedAt).toBeDefined();
  });

  test("S1.3 typed refusals grant no START and leave funded bytes unchanged", async () => {
    const h = startHarness();
    budgetRecord(h.ctx, ["q108", "revoked"], 2);
    budgetRecord(h.ctx, ["old"], 2, new Date(Date.now() - 86_400_000));
    reviewConsentRevoke(h.ctx, "repo", { labels: [bound("revoked")], note: "scope revised" });
    const valid = chainOf(h.ctx, "q108");
    const cases: Array<[string, Record<string, unknown>]> = [
      ["unknown chain", { projectDir: h.repo, chainID: "c000000000000", consent: "relay" }],
      ["unlabelled chain", { projectDir: h.repo, chainID: chainOf(h.ctx).id, consent: "relay" }],
      ["foreign project", { projectDir: h.other, chainID: valid.id, consent: "relay" }],
      ["revoked", { projectDir: h.repo, chainID: chainOf(h.ctx, "revoked").id, consent: "relay" }],
      ["expired", { projectDir: h.repo, chainID: chainOf(h.ctx, "old").id, consent: "relay" }],
    ];
    for (const [label, payload] of cases) {
      const before = readFileSync(storePath(h), "utf8");
      const error = await refusalOf(h.dispatch(payload));
      expect((error as Error).message).toMatch(/CONSENT_START_REFUSED/);
      expect(h.calls).toHaveLength(0);
      expect(readFileSync(storePath(h), "utf8")).toBe(before);
    }
    expect((await h.dispatch({ projectDir: h.repo, chainID: valid.id })).status).toBe(0);
    expect(h.calls).toHaveLength(1);
    expect(budgetRecordFor(h, "q108").consumedAt).toBeUndefined();
  });

  test("S1.3 failure table: throw, unusable lineage and an unwritable owner record each burn one slot", async () => {
    const cases: Array<{
      name: string;
      start: (n: number) => Promise<SddRuntimeResult>;
      reason: RegExp;
      throws: boolean;
      setup?: (h: StartHarness) => void;
      cleanup?: (h: StartHarness) => void;
    }> = [
      {
        name: "runtime throw",
        start: async (n) => {
          if (n === 1) throw new Error("spawn exploded");
          return OK_START;
        },
        reason: /did not run/,
        throws: true,
      },
      {
        name: "unusable lineage",
        start: async (n) => (n === 1 ? { status: 0, json: {}, stderr: "" } : OK_START),
        reason: /usable lineage_id/,
        throws: false,
      },
      {
        name: "ownership-write failure",
        start: async (n) =>
          n === 1 ? { status: 0, json: { lineage_id: "review-lineage1" }, stderr: "" } : OK_START,
        reason: /ownership/,
        throws: true,
        setup: (h) => {
          writeFileSync(join(h.stateDir, "advisor"), "not a directory");
        },
        cleanup: (h) => {
          rmSync(join(h.stateDir, "advisor"));
        },
      },
    ];
    for (const c of cases) {
      let n = 0;
      const h = startHarness(async () => {
        n += 1;
        return c.start(n);
      });
      c.setup?.(h);
      budgetRecord(h.ctx, ["q108"], 2);
      const first = chainOf(h.ctx, "q108");
      let error: unknown;
      try {
        await h.dispatch({ projectDir: h.repo, chainID: first.id });
      } catch (thrown) {
        error = thrown;
      }
      expect(error !== undefined, c.name).toBe(c.throws);
      const failed = budgetRecordFor(h, "q108");
      expect(failed.events.map((event) => event.event), c.name).toEqual(["RECORDED", "RESERVED", "CONSUME_FAILED"]);
      expect(eventsOf(failed).filter((event) => event.event === "CONSUME_FAILED").map((event) => event.slot), c.name).toEqual([1]);
      expect(eventsOf(failed).find((event) => event.event === "CONSUME_FAILED")!.reason, c.name).toMatch(c.reason);
      expect(failed.consumedAt, c.name).toBeUndefined(); // capacity reduced once; slot 2 still open
      expect(h.calls, c.name).toHaveLength(1);

      c.cleanup?.(h);
      const second = chainOf(h.ctx, "q108");
      expect((await h.dispatch({ projectDir: h.repo, chainID: second.id })).status, c.name).toBe(0);
      const after = budgetRecordFor(h, "q108");
      expect(eventsOf(after).filter((event) => event.event === "CONSUMED").map((event) => event.slot), c.name).toEqual([2]);
      expect(after.consumedAt, c.name).toBeDefined();
    }
  });

  test("S1.3 a moved HEAD burns the reserved slot once; a steady re-record still funds a start", async () => {
    const base = mkdtempSync(join(tmpdir(), "s1-moved-head-"));
    roots.push(base);
    const repo = join(base, "repo");
    const stateDir = join(base, "state");
    mkdirSync(repo);
    mkdirSync(stateDir);
    const tip = initRepo(repo);
    const store = new SessionStore(stateDir);
    const ctx = {
      config: defaultConfig({ stateDir, projects: [{ id: "repo", path: repo }] }),
      store,
      git: { spawn: spawnRealGit, runnerMode: "real" as const },
    } as unknown as OpContext;
    store.touch("orch", { agent: "gentle-orchestrator" });
    const calls: Record<string, unknown>[] = [];
    const tree = gitIn(repo, ["rev-parse", "--verify", "HEAD^{tree}"]).stdout.trim();
    const sddCtx = {
      ...ctx,
      sddRuntime: {
        reviewStart: async (payload: Record<string, unknown>) => {
          calls.push(payload);
          return OK_START;
        },
        reviewStartCandidate: async () => ({
          target: `target-${tree}`,
          targetEvidence: `v1:base-diff:workspace:${tree}:${tree}:sha256:${"d".repeat(64)}`,
          candidateTree: tree,
          baseTree: tree,
        }),
      },
    } as unknown as SddOpContext;
    const dispatch = (payload: Record<string, unknown>) =>
      buildReviewStartOp(sddCtx)(
        req("reviewStart", "orch", { agent: "opencode", baseRef: tip, ...payload }),
      ) as Promise<SddRuntimeResult>;
    reviewConsentRecord(ctx, "repo", {
      labels: ["change-a"],
      note: "s1 moved head",
      candidate: { kind: "commit", sha: tip },
    });
    let heads = 0;
    const originalGit = ctx.git.spawn;
    ctx.git.spawn = async (argv, opts) => {
      if (argv[0] === "git" && argv.includes("HEAD^{commit}")) {
        heads += 1;
        if (heads === 2) {
          writeFileSync(join(repo, "src", "moved.txt"), "moved\n");
          commitAll(repo, "moved after the reserve");
        }
      }
      return originalGit(argv, opts);
    };
    const error = await refusalOf(dispatch({ projectDir: repo, committedOnly: true }));
    expect((error as Error).message).toMatch(/CONSENT_START_REFUSED/);
    expect(calls).toHaveLength(0);
    const moved = reviewConsentList(ctx, "repo").records[0]!;
    expect(moved.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUME_FAILED"]);
    // A direct candidate record is single-shot: neither event carries a slot.
    expect(slotOf(moved.events[1]!)).toBeUndefined();
    expect(slotOf(moved.events[2]!)).toBeUndefined();
    expect(moved.events[2]!.reason).toMatch(/HEAD/);
    expect(moved.consumedAt).toBeDefined(); // no refund

    // Positive control: a fresh owner statement with a steady HEAD funds a start.
    ctx.git.spawn = originalGit;
    writeFileSync(join(repo, "src", "steady.txt"), "steady\n");
    const steadyTip = commitAll(repo, "steady");
    reviewConsentRecord(ctx, "repo", {
      labels: ["change-a"],
      note: "s1 steady head",
      candidate: { kind: "commit", sha: steadyTip },
    });
    expect((await dispatch({ projectDir: repo, committedOnly: true })).status).toBe(0);
    expect(calls).toHaveLength(1);
    const records = reviewConsentList(ctx, "repo").records;
    expect(records[0]!.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUME_FAILED"]);
    expect(records[1]!.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUMED"]);
  });

  test("S1.4 two reservations on one arm finish in reverse order, each on its own slot", () => {
    const h = harness();
    budgetRecord(h.ctx, ["change-a"], 2);
    // Both reservations on the SAME chain and lineage: each slot must still be
    // its own spend, resolved by (arm, slot), not by (arm, chainID).
    const chain = chainOf(h.ctx, "change-a");
    const first = reserveReviewConsent(h.ctx, { projectID: "repo", chainID: chain.id, label: bound("change-a") })!;
    const second = reserveReviewConsent(h.ctx, { projectID: "repo", chainID: chain.id, label: bound("change-a") })!;
    expect(slotOf(first)).toBe(1);
    expect(slotOf(second)).toBe(2);
    expect(finalizeReviewConsent(h.ctx, second, "lineage-2")).toBe(true);
    expect(finalizeReviewConsent(h.ctx, first, "lineage-1")).toBe(true);
    const bytesBefore = readFileSync(storePath(h), "utf8");
    expect(finalizeReviewConsent(h.ctx, first, "lineage-again")).toBe(false);
    expect(readFileSync(storePath(h), "utf8")).toBe(bytesBefore);
    expect(finalizeReviewConsent(h.ctx, second, "lineage-again")).toBe(false);
    expect(readFileSync(storePath(h), "utf8")).toBe(bytesBefore);
    const record = reviewConsentList(h.ctx, "repo").records[0]!;
    expect(eventsOf(record).filter((event) => event.event === "CONSUMED").map((event) => [event.arm, event.slot, event.chainID, event.lineage])).toEqual([
      [1, 2, chain.id, "lineage-2"],
      [1, 1, chain.id, "lineage-1"],
    ]);
  });

  test("S1.4 duplicate finalize and finalize-after-failure append nothing", () => {
    const h = harness();
    budgetRecord(h.ctx, ["change-a"], 2);
    const chain = chainOf(h.ctx, "change-a");
    const failed = reserveReviewConsent(h.ctx, { projectID: "repo", chainID: chain.id, label: bound("change-a") })!;
    expect(recordConsentConsumptionFailure(h.ctx, failed, "provider refused")).toBe(true);
    const bytes = readFileSync(storePath(h), "utf8");
    expect(finalizeReviewConsent(h.ctx, failed, "late-lineage")).toBe(false);
    expect(recordConsentConsumptionFailure(h.ctx, failed, "again")).toBe(false);
    expect(readFileSync(storePath(h), "utf8")).toBe(bytes);
    // The second slot is independent and still funds its own terminal.
    const next = reserveReviewConsent(h.ctx, { projectID: "repo", chainID: chain.id, label: bound("change-a") })!;
    expect(slotOf(next)).toBe(2);
    expect(finalizeReviewConsent(h.ctx, next, "lineage-2")).toBe(true);
    const record = reviewConsentList(h.ctx, "repo").records[0]!;
    expect(eventsOf(record).filter((event) => event.event === "CONSUMED" || event.event === "CONSUME_FAILED").map((event) => [event.event, event.slot])).toEqual([
      ["CONSUME_FAILED", 1],
      ["CONSUMED", 2],
    ]);
  });

  test("S1.4 revoke and re-record during pending slots keep old slots in the old arm", () => {
    const h = harness();
    budgetRecord(h.ctx, ["change-a"], 2);
    const oldChain = chainOf(h.ctx, "change-a");
    const old = reserveReviewConsent(h.ctx, { projectID: "repo", chainID: oldChain.id, label: bound("change-a") })!;
    reviewConsentRevoke(h.ctx, "repo", { labels: [bound("change-a")], note: "scope revised" });
    budgetRecord(h.ctx, ["change-a"], 2);
    const newChain = chainOf(h.ctx, "change-a");
    const next = reserveReviewConsent(h.ctx, { projectID: "repo", chainID: newChain.id, label: bound("change-a") })!;
    expect(next.arm).toBe(2);
    expect(slotOf(next)).toBe(1);
    expect(finalizeReviewConsent(h.ctx, old, "old-lineage")).toBe(true);
    expect(finalizeReviewConsent(h.ctx, next, "new-lineage")).toBe(true);
    const record = reviewConsentList(h.ctx, "repo").records[0]!;
    expect(eventsOf(record).filter((event) => event.event === "CONSUMED").map((event) => [event.arm, event.slot])).toEqual([
      [1, 1],
      [2, 1],
    ]);
  });

  test("S1.5 a slot-2 finalize after local midnight keeps its reservation day; a new arm funds the next morning", () => {
    const h = harness();
    const [record] = budgetRecord(h.ctx, ["change-a"], 2, DAY);
    const boundary = new Date(Date.parse(record!.validUntil));
    // The budget day is the broker's LOCAL calendar day, never a UTC slice.
    expect([boundary.getDate(), boundary.getHours(), boundary.getMinutes(), boundary.getSeconds(), boundary.getMilliseconds()]).toEqual([16, 23, 59, 59, 999]);
    const dstDay = new Date(2026, 2, 8, 12, 0, 0, 0);
    const dstEnd = new Date(endOfLocalDay(dstDay));
    expect([dstEnd.getDate(), dstEnd.getHours(), dstEnd.getMinutes(), dstEnd.getSeconds()]).toEqual([8, 23, 59, 59]);

    const chain = chainOf(h.ctx, "change-a");
    const first = reserveReviewConsent(h.ctx, { projectID: "repo", chainID: chain.id, label: bound("change-a"), now: DAY })!;
    expect(slotOf(first)).toBe(1);
    // The LAST slot is reserved just before local midnight and finalized after it.
    const reserved = reserveReviewConsent(h.ctx, { projectID: "repo", chainID: chain.id, label: bound("change-a"), now: boundary })!;
    expect(reserved.day).toBe("2026-11-16");
    expect(slotOf(reserved)).toBe(2);
    expect(finalizeReviewConsent(h.ctx, reserved, "late-lineage", NEXT_DAY)).toBe(true);
    const terminal = reviewConsentList(h.ctx, "repo").records[0]!.events.find(
      (event) => event.event === "CONSUMED" && slotOf(event) === 2,
    )!;
    expect(terminal.day).toBe("2026-11-16");
    expect(slotOf(terminal)).toBe(2);
    expect(terminal.lineage).toBe("late-lineage");

    // Expiry refuses a NEW reservation without appending an event: use another
    // label whose second slot is still open, so the refusal is about the day.
    budgetRecord(h.ctx, ["change-b"], 2, DAY);
    const other = chainOf(h.ctx, "change-b");
    expect(reserveReviewConsent(h.ctx, { projectID: "repo", chainID: other.id, label: bound("change-b"), now: DAY })).toBeDefined();
    const openBytes = readFileSync(storePath(h), "utf8");
    expect(reserveReviewConsent(h.ctx, { projectID: "repo", chainID: other.id, label: bound("change-b"), now: NEXT_DAY })).toBeUndefined();
    expect(readFileSync(storePath(h), "utf8")).toBe(openBytes);

    const [newArm] = budgetRecord(h.ctx, ["change-a"], 2, NEXT_DAY);
    expect(newArm!.events.filter((event) => event.event === "RECORDED")).toHaveLength(2);
    const next = reserveReviewConsent(h.ctx, { projectID: "repo", chainID: chain.id, label: bound("change-a"), now: NEXT_DAY })!;
    expect(next.arm).toBe(2);
    expect(slotOf(next)).toBe(1);
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events.filter((event) => event.event === "CONSUMED").map((event) => [event.arm, event.slot])).toEqual([[1, 2]]);
  });

  test("S1.5 the broker day is the LOCAL calendar day even when the UTC date differs", () => {
    const modulePath = join(import.meta.dir, "..", "src", "review-consent.ts");
    const script = [
      `import { endOfLocalDay } from ${JSON.stringify(modulePath)};`,
      "const d = new Date(Date.UTC(2026, 10, 16, 2, 0, 0));",
      "process.stdout.write(JSON.stringify({ utc: d.toISOString().slice(0, 10), local: d.getDate(), end: endOfLocalDay(d) }));",
    ].join("\n");
    const inZone = (tz: string) => {
      const result = spawnSync(process.execPath, ["-e", script], {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, TZ: tz },
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout) as { utc: string; local: number; end: string };
    };
    const eastern = inZone("America/New_York");
    // The UTC slice is 2026-11-16, but the broker's LOCAL day is 2026-11-15.
    expect(eastern.utc).toBe("2026-11-16");
    expect(eastern.local).toBe(15);
    expect(eastern.end).toBe(new Date("2026-11-16T04:59:59.999Z").toISOString());
  });

  test("S1.6 legacy fixtures load unchanged; an N=2 record loads; corrupt slot copies fail closed", () => {
    const h = harness();
    const path = storePath(h);
    mkdirSync(join(h.stateDir, "review-consent"), { recursive: true });
    const at = new Date().toISOString();
    const day = "2026-11-16";
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const recorded = { event: "RECORDED", at, note: "owner note", day };
    const identity = { at, day, chainID: "c0123456789ab", projectID: "repo", label: "change-a", target: "reviewStart" };
    const legacyConsumed = { ...identity, event: "CONSUMED", lineage: "legacy-lineage" };
    const shell = (events: unknown[], extra: Record<string, unknown> = {}) => ({
      projectID: "repo", label: "change-a", validUntil: future, createdAt: at, note: "owner note", events, ...extra,
    });
    const write = (events: unknown[], extra: Record<string, unknown> = {}) =>
      writeFileSync(path, JSON.stringify({ records: [shell(events, extra)] }));

    write([recorded, legacyConsumed], { consumedAt: at });
    expect(reviewConsentList(h.ctx, "repo").records).toHaveLength(1);

    const budgetRecorded = { ...recorded, maxReviews: 2 };
    const reserved = (slot: number) => ({ ...identity, event: "RESERVED", arm: 1, slot });
    const consumed = (slot: number, lineage: string) => ({ ...identity, event: "CONSUMED", arm: 1, slot, lineage });
    const valid = [budgetRecorded, reserved(1), consumed(1, "L1"), reserved(2), consumed(2, "L2")];
    write(valid, { consumedAt: at });
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events).toHaveLength(5);

    const stageFor = (chainID: string, commit: string) => ({
      n: 1,
      attempt: 1,
      ref: `refs/opencode-sandbox/chain/${chainID}/stage/1`,
      commit,
      baseline: "b".repeat(40),
    });
    const corrupt: Array<[string, unknown[]]> = [
      ["wrong chain identity", [budgetRecorded, reserved(1), { ...consumed(1, "L1"), chainID: "c000000000001" }]],
      [
        "wrong stage identity",
        [
          budgetRecorded,
          { ...reserved(1), stage: stageFor("c0123456789ab", "a".repeat(40)) },
          { ...consumed(1, "L1"), stage: stageFor("c0123456789ab", "c".repeat(40)) },
        ],
      ],
      ["duplicate RESERVED slot", [budgetRecorded, reserved(1), reserved(1), consumed(1, "L1")]],
      ["slot above capacity", [budgetRecorded, reserved(1), reserved(3), consumed(1, "L1")]],
      ["terminal on a slot with no RESERVED", [budgetRecorded, reserved(1), consumed(2, "L2")]],
      ["conflicting terminals", [budgetRecorded, reserved(1), consumed(1, "L1"), consumed(1, "L2")]],
      ["unopened arm", [budgetRecorded, reserved(1), { ...consumed(1, "L1"), arm: 2 }]],
      [
        "candidate statement carrying a budget",
        [{ ...budgetRecorded, candidate: { kind: "commit", sha: "a".repeat(40) } }, reserved(1), consumed(1, "L1")],
      ],
    ];
    for (const [label, events] of corrupt) {
      write(events, { candidate: label.startsWith("candidate") ? { kind: "commit", sha: "a".repeat(40) } : undefined, consumedAt: at });
      expect(() => reviewConsentList(h.ctx, "repo")).toThrow(StateError);
    }
  });

  test("S1.6 legacy terminal-only history still loads after the owner opens a later budget arm", () => {
    const h = harness();
    const path = storePath(h);
    mkdirSync(join(h.stateDir, "review-consent"), { recursive: true });
    const at = new Date().toISOString();
    const day = "2026-11-16";
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const recorded = { event: "RECORDED", at, note: "owner note", day };
    const identity = { at, day, chainID: "c0123456789ab", projectID: "repo", label: "change-a", target: "reviewStart" };
    const later = "c111111111111";
    const events = [
      recorded,
      // Arm 1 has NO RESERVED at all: legacy single-shot terminal.
      { ...identity, event: "CONSUMED", lineage: "legacy-lineage" },
      { ...recorded, note: "budgeted re-arm", maxReviews: 2 },
      { ...identity, event: "RESERVED", arm: 2, slot: 1, chainID: later },
      { ...identity, event: "CONSUMED", arm: 2, slot: 1, chainID: later, lineage: "budget-lineage" },
    ];
    writeFileSync(path, JSON.stringify({
      records: [{ projectID: "repo", label: "change-a", validUntil: future, createdAt: at, note: "owner note", events, consumedAt: at }],
    }));
    const record = reviewConsentList(h.ctx, "repo").records[0]!;
    expect(record.events).toHaveLength(5);
    expect(record.events.filter((event) => event.event === "CONSUMED").map((event) => event.day)).toEqual([day, day]);
  });

  test("S1.6 an orphan budgeted terminal fails reload", () => {
    const h = harness();
    const path = storePath(h);
    mkdirSync(join(h.stateDir, "review-consent"), { recursive: true });
    const at = new Date().toISOString();
    const day = "2026-11-16";
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const events = [
      { event: "RECORDED", at, note: "budgeted day", day, maxReviews: 2 },
      // Slot 2 was consumed, but no RESERVED ever opened it: orphan budget spend.
      { at, day, event: "CONSUMED", arm: 1, slot: 2, chainID: "c0123456789ab", projectID: "repo", label: "change-a", target: "reviewStart", lineage: "orphan-lineage" },
    ];
    writeFileSync(path, JSON.stringify({
      records: [{ projectID: "repo", label: "change-a", validUntil: future, createdAt: at, note: "owner note", events, consumedAt: at }],
    }));
    expect(() => reviewConsentList(h.ctx, "repo")).toThrow(StateError);
  });

  test("S1.6 a re-arm does not legalize an orphan terminal on the earlier budgeted arm", () => {
    const h = harness();
    const path = storePath(h);
    mkdirSync(join(h.stateDir, "review-consent"), { recursive: true });
    const at = new Date().toISOString();
    const day = "2026-11-16";
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const recorded = (note: string) => ({ event: "RECORDED", at, note, day, maxReviews: 2 });
    const identity = (chainID: string) => ({ at, day, chainID, projectID: "repo", label: "change-a", target: "reviewStart" });
    const events = [
      recorded("budgeted arm 1"),
      // No RESERVED ever opened arm 1 slot 1: this terminal is an orphan, and a
      // later re-arm must not turn it into a legacy single-shot spend.
      { ...identity("c0123456789ab"), event: "CONSUMED", arm: 1, slot: 1, lineage: "orphan-lineage" },
      recorded("budgeted re-arm"),
      { ...identity("c111111111111"), event: "RESERVED", arm: 2, slot: 1 },
      { ...identity("c111111111111"), event: "CONSUMED", arm: 2, slot: 1, lineage: "new-arm-lineage" },
    ];
    writeFileSync(path, JSON.stringify({
      records: [{ projectID: "repo", label: "change-a", validUntil: future, createdAt: at, note: "owner note", events, consumedAt: at }],
    }));
    expect(() => reviewConsentList(h.ctx, "repo")).toThrow(StateError);
  });

  test("S1.6 an explicit maxReviews:1 arm with a terminal and no RESERVED fails reload", () => {
    const h = harness();
    const path = storePath(h);
    mkdirSync(join(h.stateDir, "review-consent"), { recursive: true });
    const at = new Date().toISOString();
    const day = "2026-11-16";
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const events = [
      // An explicit budget of 1 is NOT an absent budget: the terminal needs a RESERVED.
      { event: "RECORDED", at, note: "explicit single slot", day, maxReviews: 1 },
      { at, day, chainID: "c0123456789ab", projectID: "repo", label: "change-a", target: "reviewStart", event: "CONSUMED", arm: 1, lineage: "orphan-lineage" },
    ];
    writeFileSync(path, JSON.stringify({
      records: [{ projectID: "repo", label: "change-a", validUntil: future, createdAt: at, note: "owner note", events, consumedAt: at }],
    }));
    expect(() => reviewConsentList(h.ctx, "repo")).toThrow(StateError);
  });

  test("S1.6 an armless terminal must echo the stage of its inferred reservation", () => {
    const h = harness();
    const path = storePath(h);
    mkdirSync(join(h.stateDir, "review-consent"), { recursive: true });
    const at = new Date().toISOString();
    const day = "2026-11-16";
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const chainID = "c0123456789ab";
    const stage = (commit: string) => ({
      n: 1,
      attempt: 1,
      ref: `refs/opencode-sandbox/chain/${chainID}/stage/1`,
      commit,
      baseline: "b".repeat(40),
    });
    const identity = { at, day, chainID, projectID: "repo", label: "change-a", target: "reviewStart" };
    const events = [
      { event: "RECORDED", at, note: "budgeted arm", day, maxReviews: 1 },
      { ...identity, event: "RESERVED", arm: 1, slot: 1, stage: stage("a".repeat(40)) },
      // Armless terminal: its (arm, slot) resolve to (1, 1), so the stage check
      // against that RESERVED must still run — not be skipped as in the legacy path.
      { ...identity, event: "CONSUMED", lineage: "armless-lineage", stage: stage("c".repeat(40)) },
    ];
    writeFileSync(path, JSON.stringify({
      records: [{ projectID: "repo", label: "change-a", validUntil: future, createdAt: at, note: "owner note", events, consumedAt: at }],
    }));
    expect(() => reviewConsentList(h.ctx, "repo")).toThrow(StateError);
  });

  test("S1.3/S1.6 finalize refuses a terminal whose stage differs from its stored reservation", () => {
    const h = harness();
    budgetRecord(h.ctx, ["change-a"], 2);
    const chain = chainOf(h.ctx, "change-a");
    const stage = {
      n: 1,
      attempt: 1,
      ref: `refs/opencode-sandbox/chain/${chain.id}/stage/1`,
      commit: "a".repeat(40),
      baseline: "b".repeat(40),
    };
    const reservation = reserveReviewConsent(h.ctx, { projectID: "repo", chainID: chain.id, label: bound("change-a"), stage })!;
    const tampered = { ...reservation, stage: { ...stage, commit: "c".repeat(40) } };
    const bytes = readFileSync(storePath(h), "utf8");
    expect(finalizeReviewConsent(h.ctx, tampered, "wrong-stage-lineage")).toBe(false);
    expect(readFileSync(storePath(h), "utf8")).toBe(bytes);
    // Positive control: the exact stored stage still finalizes.
    expect(finalizeReviewConsent(h.ctx, reservation, "right-stage-lineage")).toBe(true);
    const terminal = reviewConsentList(h.ctx, "repo").records[0]!.events.find((event) => event.event === "CONSUMED")!;
    expect(terminal.stage).toEqual(stage);
  });
});

describe("S1 fix2: the broker owns the confirming day (expectedDay)", () => {
  const dayKey = (date: Date): string =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  const NOW = new Date("2026-12-13T10:00:00.000Z");
  const recordWithDay = (ctx: OpContext, expectedDay: unknown, now: Date = NOW) =>
    reviewConsentRecord(ctx, "repo", {
      labels: ["q108"],
      note: "owner confirmed the banner day",
      ...(expectedDay === undefined ? {} : { expectedDay }),
      now,
    });

  test("a matching expectedDay records the broker's own local day", () => {
    const h = harness();
    const records = recordWithDay(h.ctx, dayKey(NOW));
    expect(records).toHaveLength(1);
    expect(records[0]!.events[0]!.event).toBe("RECORDED");
    expect(records[0]!.events[0]!.day).toBe(dayKey(NOW));
  });

  test("a different expectedDay refuses CONSENT_DAY_CHANGED and persists nothing", () => {
    const h = harness();
    expect(existsSync(storePath(h))).toBe(false);
    expect(() => recordWithDay(h.ctx, "1999-01-01")).toThrow(/CONSENT_DAY_CHANGED/);
    expect(existsSync(storePath(h))).toBe(false);
    expect(reviewConsentList(h.ctx, "repo").records).toHaveLength(0);
  });

  test("a malformed expectedDay is a day refusal and persists nothing", () => {
    const h = harness();
    expect(() => recordWithDay(h.ctx, "13/12/2026")).toThrow(/CONSENT_DAY_CHANGED/);
    expect(reviewConsentList(h.ctx, "repo").records).toHaveLength(0);
  });

  test("an absent expectedDay keeps the legacy day behaviour", () => {
    const h = harness();
    const records = recordWithDay(h.ctx, undefined);
    expect(records[0]!.events[0]!.day).toBe(dayKey(NOW));
    expect(records[0]!.events[0]!.maxReviews).toBeUndefined();
  });

  test("the record operation admits expectedDay without binding the day into the proof", async () => {
    const h = harness();
    const labels = [bound("q108")];
    const note = "owner confirmed the banner day";
    // The proof covers only the legacy fields: the day is the broker's own
    // computation, never a signed element.
    const ownerProof = buildOwnerProof(h.secret, "reviewConsentRecord", { projectDir: h.repo, labels, note });
    await expect(
      buildReviewConsentRecordOp(h.ctx)(req("reviewConsentRecord", "owner", {
        projectDir: h.repo,
        labels,
        note,
        expectedDay: "1999-01-01",
        ownerProof,
      })),
    ).rejects.toThrow(/CONSENT_DAY_CHANGED/);
    expect(existsSync(storePath(h))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Q196: chain consent names one exact candidate tree.
// ---------------------------------------------------------------------------

describe("Q196 candidate-tree consent labels", () => {
  const OTHER_TREE = "d".repeat(40);
  const record = (ctx: OpContext, label: string) =>
    reviewConsentRecord(ctx, "repo", { labels: [label], note: "owner approved one tree", maxReviews: 2 });
  const start = (h: StartHarness, label: string, extra: Record<string, unknown> = {}) =>
    h.dispatch({ projectDir: h.repo, chainID: chainOf(h.ctx, label).id, ...extra });

  test("the record operation refuses chain consent without an exact tree and writes nothing", async () => {
    const h = harness();
    const dispatch = (label: string, candidate?: Record<string, unknown>) => {
      const fields = { projectDir: h.repo, labels: [label], note: "owner note", ...(candidate === undefined ? {} : { candidate }) };
      return buildReviewConsentRecordOp(h.ctx)(
        req("reviewConsentRecord", "owner", { ...fields, ownerProof: buildOwnerProof(h.secret, "reviewConsentRecord", fields as never) }),
      );
    };
    await expect(dispatch("q196")).rejects.toThrow(/CONSENT_LABEL_TREE_REQUIRED/);
    for (const bad of ["b".repeat(39), "b".repeat(41), "B".repeat(40), "g".repeat(40), "", "b".repeat(64)]) {
      await expect(dispatch(`q196:${bad}`), bad).rejects.toThrow(/CHAIN_LABEL_INVALID/);
    }
    await expect(dispatch(`:${START_TREE}`)).rejects.toThrow(/CHAIN_LABEL_REQUIRED/);
    await expect(dispatch(`q196:${START_TREE}:${START_TREE}`)).rejects.toThrow(/CHAIN_LABEL_INVALID/);
    expect(existsSync(storePath(h))).toBe(false);

    // Positive controls: the exact form, the longest chain label, and direct consent, which pins a commit.
    await dispatch(bound("q196"));
    await dispatch(bound("q".repeat(120)));
    await dispatch("q196", { kind: "commit", sha: "a".repeat(40) });
    expect(reviewConsentList(h.ctx, "repo").records).toHaveLength(3);
  });

  test("a chain label cannot carry a tree", () => {
    const h = startHarness();
    expect(() => chainOf(h.ctx, bound("q196"))).toThrow(/CHAIN_LABEL_INVALID/);
    expect(chainOf(h.ctx, "q196").label).toBe("q196");
  });

  test("a start on another tree, or on a stored record without a tree, spends nothing and starts nothing", async () => {
    for (const label of [bound("q196", OTHER_TREE), "q196"]) {
      const h = startHarness();
      record(h.ctx, label);
      const before = readFileSync(storePath(h), "utf8");
      const error = await refusalOf(start(h, "q196"));
      expect(error, label).toBeInstanceOf(ValidationError);
      expect((error as Error).message, label).toMatch(/^CONSENT_CANDIDATE_TREE_MISMATCH: /);
      expect(h.calls, label).toHaveLength(0);
      expect(readFileSync(storePath(h), "utf8"), label).toBe(before);

      // Positive control: the owner approves the real tree; only that record is spent.
      record(h.ctx, bound("q196"));
      expect((await start(h, "q196")).status, label).toBe(0);
      const spent = reviewConsentList(h.ctx, "repo").records.map((r) => [r.label, r.events.map((e) => e.event)]);
      expect(spent, label).toEqual([
        [label, ["RECORDED"]],
        [bound("q196"), ["RECORDED", "RESERVED", "CONSUMED"]],
      ]);
    }
  });

  test("a revoked, expired or used exact record does not hide the mismatch of active consent for another tree", async () => {
    const inactive: Array<[string, (h: StartHarness) => Promise<void>]> = [
      ["revoked", async (h) => {
        recordFor(h.ctx, ["q196"]);
        reviewConsentRevoke(h.ctx, "repo", { labels: [bound("q196")], note: "scope revised" });
      }],
      ["expired", async (h) => {
        recordFor(h.ctx, ["q196"], new Date(Date.now() - 86_400_000));
      }],
      ["used", async (h) => {
        recordFor(h.ctx, ["q196"]);
        expect((await start(h, "q196")).status).toBe(0);
      }],
    ];
    for (const [name, arrange] of inactive) {
      const h = startHarness();
      await arrange(h);
      const calls = h.calls.length;
      // Control: with no other active consent this is the general refusal.
      expect(((await refusalOf(start(h, "q196"))) as Error).message, name).toMatch(/^CONSENT_START_REFUSED: /);
      record(h.ctx, bound("q196", OTHER_TREE));
      const before = readFileSync(storePath(h), "utf8");
      expect(((await refusalOf(start(h, "q196"))) as Error).message, name).toMatch(/^CONSENT_CANDIDATE_TREE_MISMATCH: /);
      expect(h.calls, name).toHaveLength(calls);
      expect(readFileSync(storePath(h), "utf8"), name).toBe(before);
    }
  });

  test("consent of a different label with the same tree never funds the start", async () => {
    const h = startHarness();
    record(h.ctx, bound("q196x"));
    expect(((await refusalOf(start(h, "q196"))) as Error).message).toMatch(/^CONSENT_START_REFUSED: /);
    expect(h.calls).toHaveLength(0);
    expect((await start(h, "q196x")).status).toBe(0);
  });

  test("the provider starts on the exact evidence that names the approved tree", async () => {
    const h = startHarness();
    record(h.ctx, bound("q196"));
    await start(h, "q196");
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({
      consent: "granted",
      target: "target-root",
      targetEvidence: `v1:base-diff:workspace:${START_BASE}:${START_TREE}:sha256:${"c".repeat(64)}`,
    });
  });

  test("Q201 U1: a chain start cannot spend a path record, and the refusal is not a tree mismatch", async () => {
    const h = startHarness();
    reviewConsentRecord(h.ctx, "repo", { labels: ["q196"], note: "paths", paths: ["src/**"], maxReviews: 2 });
    const before = readFileSync(storePath(h), "utf8");
    expect(((await refusalOf(start(h, "q196"))) as Error).message).toMatch(/^CONSENT_START_REFUSED: /);
    expect(h.calls).toHaveLength(0);
    expect(readFileSync(storePath(h), "utf8")).toBe(before);
    // Positive control: an exact-tree record next to it funds the start.
    record(h.ctx, bound("q196"));
    expect((await start(h, "q196")).status).toBe(0);
  });

  test("a workspace overlay cannot use chain consent", async () => {
    const h = startHarness();
    record(h.ctx, bound("q196"));
    const before = readFileSync(storePath(h), "utf8");
    expect(((await refusalOf(start(h, "q196", { workspaceOverlay: true }))) as Error).message).toMatch(/CONSENT_START_REFUSED/);
    expect(h.calls).toHaveLength(0);
    expect(readFileSync(storePath(h), "utf8")).toBe(before);
  });
});
