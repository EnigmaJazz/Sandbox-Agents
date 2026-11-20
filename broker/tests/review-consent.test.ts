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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isExternalLensLineage, readLineageOwner } from "../src/advisor-lineages.ts";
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
  reserveReviewConsent,
  reviewConsentList,
  reviewConsentRecord,
  reviewConsentRevoke,
  type ConsentEvent,
  type ConsentRecord,
} from "../src/review-consent.ts";
import { buildReviewStartOp, type SddOpContext } from "../src/sdd-service.ts";
import type { SddRuntimeResult } from "../src/sdd-runtime.ts";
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

function harness(): Harness {
  const base = mkdtempSync(join(tmpdir(), "review-consent-"));
  roots.push(base);
  const repo = join(base, "repo");
  const stateDir = join(base, "state");
  for (const dir of [repo, stateDir]) mkdirSync(dir, { recursive: true });
  const store = new SessionStore(stateDir);
  const ctx = {
    config: defaultConfig({ stateDir, projects: [{ id: "repo", path: repo }] }),
    store,
  } as unknown as OpContext;
  // BrokerServer.start() does this before listening; a direct-handler test must too.
  ensureOwnerCredential(stateDir);
  return { base, repo, stateDir, store, ctx, secret: readOwnerCredential(stateDir) };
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
    expect(reviewConsentList(h.ctx, "repo")).toEqual({ projectID: "repo", records });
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

describe("owner-only authorization: POSITIVE proof, never absence of a record", () => {
  test("refuses a forged fresh session id with no proof, and every other non-owner shape", async () => {
    const h = harness();
    // F1: a caller that picks a session id the store has never seen passed the
    // old, absence-based check. It must now be refused exactly like a known
    // agent session, with a typed policy refusal and no store write.
    h.store.touch("agent-session", { agent: "gentle-orchestrator" });
    const payload = { projectDir: h.repo, labels: ["change-a"], note: "owner confirmed" };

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
    const valid = proofFor(h, "reviewConsentRecord", h.repo, ["change-a"], "owner confirmed");
    const stale = proofFor(h, "reviewConsentRecord", h.repo, ["change-a"], "owner confirmed", new Date(Date.now() - 600_000));
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      [
        "labels widened",
        { projectDir: h.repo, labels: ["change-a", "change-b"], note: "owner confirmed", ownerProof: valid },
        /OWNER_PROOF_INVALID/,
      ],
      [
        "note changed",
        { projectDir: h.repo, labels: ["change-a"], note: "a different statement", ownerProof: valid },
        /OWNER_PROOF_INVALID/,
      ],
      ["project changed", { projectDir: otherProject, labels: ["change-a"], note: "owner confirmed", ownerProof: valid }, /OWNER_PROOF_INVALID/],
      ["proof is garbage", { projectDir: h.repo, labels: ["change-a"], note: "owner confirmed", ownerProof: "not-a-proof" }, /OWNER_PROOF_INVALID/],
      ["proof is stale", { projectDir: h.repo, labels: ["change-a"], note: "owner confirmed", ownerProof: stale }, /OWNER_PROOF_STALE/],
    ];
    for (const [label, payload, pattern] of cases) {
      await expect(
        buildReviewConsentRecordOp(h.ctx)(req("reviewConsentRecord", `replay-${label.replaceAll(" ", "-")}`, payload)),
      ).rejects.toThrow(pattern);
    }
    // Same payload, different operation: the operation is inside the tag.
    await expect(
      buildReviewConsentRevokeOp(h.ctx)(
        req("reviewConsentRevoke", "replay-op", { projectDir: h.repo, labels: ["change-a"], note: "owner confirmed", ownerProof: valid }),
      ),
    ).rejects.toThrow(/OWNER_PROOF_INVALID/);
    // Positive control: the untouched proof does authorize its own payload.
    const recorded = (await buildReviewConsentRecordOp(h.ctx)(
      req("reviewConsentRecord", "owner", {
        projectDir: h.repo,
        labels: ["change-a"],
        note: "owner confirmed",
        ownerProof: valid,
      }),
    )) as { records: ConsentRecord[] };
    expect(recorded.records[0]!.label).toBe("change-a");
  });

  test("the owner proof authorizes record then list from a session id that never gets a record", async () => {
    const h = harness();
    const labels = ["change-a"];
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
    expect(recorded.records[0]!.label).toBe("change-a");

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
}

const OK_START: SddRuntimeResult = { status: 0, json: { lineage_id: "review-lineage1" }, stderr: "" };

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
  } as unknown as OpContext;
  store.touch("orch", { agent: "gentle-orchestrator" });
  const calls: Record<string, unknown>[] = [];
  const sddCtx = {
    ...ctx,
    sddRuntime: {
      reviewStart: async (payload: Record<string, unknown>) => {
        calls.push(payload);
        return start(payload);
      },
    },
  } as unknown as SddOpContext;
  const dispatch = (payload: Record<string, unknown>) =>
    buildReviewStartOp(sddCtx)(req("reviewStart", "orch", payload)) as Promise<SddRuntimeResult>;
  return { base, repo, other, stateDir, store, ctx, calls, dispatch };
}

const chainOf = (ctx: OpContext, label?: string) =>
  chainCreate(ctx, { projectID: "repo", lane: "feature", ...(label === undefined ? {} : { label }) });

const recordFor = (ctx: OpContext, labels: string[], now?: Date) =>
  reviewConsentRecord(ctx, "repo", {
    labels,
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
    const [record] = reviewConsentList(h.ctx, "repo").records;
    expect(record!.consumedAt).toBeDefined();
    expect(record!.events.map((event) => event.event)).toEqual(["RECORDED", "RESERVED", "CONSUMED"]);
    const [reserved, consumed] = record!.events.slice(1) as [ConsentEvent, ConsentEvent];
    expect(reserved).toMatchObject({
      event: "RESERVED",
      chainID: chain.id,
      projectID: "repo",
      label: "change-a",
      target: "reviewStart",
    });
    expect(reserved.lineage).toBeUndefined();
    expect(reserved.note).toBeUndefined();
    expect(Number.isFinite(Date.parse(reserved.at))).toBe(true);
    expect(reserved.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(consumed).toMatchObject({ event: "CONSUMED", chainID: chain.id, lineage: "review-lineage1", day: reserved.day });
    expect(consentActive(record!, new Date())).toBe(false);
  });

  test("no record: the caller's own consent is forwarded unchanged and nothing is consumed or created", async () => {
    const h = startHarness();
    const chain = chainOf(h.ctx, "change-a");
    await h.dispatch({ projectDir: h.repo, chainID: chain.id, consent: "granted" });
    // The pre-existing interactive path is neither widened nor narrowed by t3.
    expect(h.calls[0]).toMatchObject({ consent: "granted" });
    expect(existsSync(join(h.stateDir, "review-consent", "repo.json"))).toBe(false);
  });
});

describe("Q158 ownership at review start", () => {
  test("an external-lens start spends the reserved consent record AND records ownership before the marker", async () => {
    const h = startHarness();
    recordFor(h.ctx, ["change-a"]);
    const chain = chainOf(h.ctx, "change-a");
    const started = await h.dispatch({ projectDir: h.repo, chainID: chain.id, externalLenses: true });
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
    // Marker: applied from that recorded projectId, so the external-lens flow accepts the lineage.
    expect(isExternalLensLineage(h.ctx, "repo", "review-lineage1")).toBe(true);
  });

  test("positive control: an external-lens start without a reservation still records ownership and marks the lineage", async () => {
    const h = startHarness();
    const started = await h.dispatch({ projectDir: h.repo, externalLenses: true });
    expect(started.status).toBe(0);
    expect(h.calls[0]).not.toHaveProperty("consent");
    expect(readLineageOwner(h.ctx, "repo", "review-lineage1")).toMatchObject({ projectId: "repo", sessionID: "orch" });
    expect(isExternalLensLineage(h.ctx, "repo", "review-lineage1")).toBe(true);
  });
});

describe("P1e t3: the label comes from the stored chain, never from the payload", () => {
  test("a payload `label` is refused by the allowlist; the same request without it is accepted", async () => {
    const h = startHarness();
    recordFor(h.ctx, ["change-a"]);
    const chain = chainOf(h.ctx, "change-a");
    await expect(h.dispatch({ projectDir: h.repo, chainID: chain.id, label: "change-a" })).rejects.toThrow(ValidationError);
    expect(h.calls).toHaveLength(0);
    await h.dispatch({ projectDir: h.repo, chainID: chain.id });
    expect(h.calls[0]).toMatchObject({ consent: "granted" });
  });

  test("an UNLABELED chain consumes nothing even when a record for that label exists", async () => {
    const h = startHarness();
    recordFor(h.ctx, ["change-a"]);
    const chain = chainOf(h.ctx);
    expect(chain).not.toHaveProperty("label");
    expect(chainConsentBinding(h.ctx, chain.id)).toEqual({ projectID: "repo" });
    await h.dispatch({ projectDir: h.repo, chainID: chain.id, consent: "relay" });
    expect(h.calls[0]).toMatchObject({ consent: "relay" });
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events).toHaveLength(1);
  });
});

describe("P1e t3: expiry and revocation", () => {
  test("a record past validUntil is not consumed; the same clock at validUntil still reserves", async () => {
    const h = startHarness();
    recordFor(h.ctx, ["old-change"], new Date(Date.now() - 24 * 60 * 60 * 1000));
    const chain = chainOf(h.ctx, "old-change");
    await h.dispatch({ projectDir: h.repo, chainID: chain.id, consent: "relay" });
    expect(h.calls[0]).toMatchObject({ consent: "relay" });
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events).toHaveLength(1);

    // Positive control: the boundary itself (inclusive) is still active.
    const [record] = recordFor(h.ctx, ["today-change"]);
    expect(
      reserveReviewConsent(h.ctx, {
        projectID: "repo",
        chainID: "c0123456789ab",
        label: "today-change",
        now: new Date(Date.parse(record!.validUntil)),
      }),
    ).toBeDefined();
  });

  test("a revoked record is not consumed; a live one on the same call still is", async () => {
    const h = startHarness();
    recordFor(h.ctx, ["void-change", "live-change"]);
    reviewConsentRevoke(h.ctx, "repo", { labels: ["void-change"], note: "scope revised before review" });
    const voided = chainOf(h.ctx, "void-change");
    await h.dispatch({ projectDir: h.repo, chainID: voided.id, consent: "relay" });
    expect(h.calls[0]).toMatchObject({ consent: "relay" });
    const live = chainOf(h.ctx, "live-change");
    await h.dispatch({ projectDir: h.repo, chainID: live.id });
    expect(h.calls[1]).toMatchObject({ consent: "granted" });
    const events = reviewConsentList(h.ctx, "repo").records.map((record) => [record.label, record.events.map((e) => e.event)]);
    expect(events).toContainEqual(["void-change", ["RECORDED", "REVOKED"]]);
    expect(events).toContainEqual(["live-change", ["RECORDED", "RESERVED", "CONSUMED"]]);
  });
});

describe("P1e t3: single-shot consumption and revoke ordering", () => {
  test("a second chain with the same label spends nothing; an owner re-arm funds exactly one new start", async () => {
    const h = startHarness();
    recordFor(h.ctx, ["change-a"]);
    const first = chainOf(h.ctx, "change-a");
    const second = chainOf(h.ctx, "change-a");
    await h.dispatch({ projectDir: h.repo, chainID: first.id });
    await h.dispatch({ projectDir: h.repo, chainID: second.id, consent: "relay" });
    expect(h.calls[1]).toMatchObject({ consent: "relay" });
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events.filter((e) => e.event === "RESERVED")).toHaveLength(1);

    // t2 duplicate semantics unchanged: a consumed record is re-armable and the new statement clears the burn.
    const [rearmed] = recordFor(h.ctx, ["change-a"]);
    expect(rearmed!.consumedAt).toBeUndefined();
    expect(consentActive(rearmed!, new Date())).toBe(true);
    await h.dispatch({ projectDir: h.repo, chainID: second.id });
    expect(h.calls[2]).toMatchObject({ consent: "granted" });
  });

  test("revoke before the reservation wins; a revoke AFTER it cannot retract the in-flight start", async () => {
    const h = startHarness();
    recordFor(h.ctx, ["change-a"]);
    const reservation = reserveReviewConsent(h.ctx, { projectID: "repo", chainID: "c0123456789ab", label: "change-a" });
    expect(reservation).toBeDefined();
    reviewConsentRevoke(h.ctx, "repo", { labels: ["change-a"], note: "revoked while the start was in flight" });
    expect(finalizeReviewConsent(h.ctx, reservation!, "review-lineage-2")).toBe(true);
    const after = reviewConsentList(h.ctx, "repo").records[0]!;
    expect(after.events.map((e) => e.event)).toEqual(["RECORDED", "RESERVED", "REVOKED", "CONSUMED"]);
    expect(after.consumedAt).toBe(reservation!.at);

    recordFor(h.ctx, ["change-b"]);
    reviewConsentRevoke(h.ctx, "repo", { labels: ["change-b"], note: "scope revised" });
    expect(reserveReviewConsent(h.ctx, { projectID: "repo", chainID: "c0123456789ab", label: "change-b" })).toBeUndefined();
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
    await fail.dispatch({ projectDir: fail.repo, chainID: second.id, consent: "relay" });
    expect(fail.calls[1]).toMatchObject({ consent: "relay" });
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

describe("P1e t3: project namespace (cross-project, canonical key, unknown chain)", () => {
  test("only the chain's own canonical project can spend the record; the positive control still can", async () => {
    const h = startHarness();
    recordFor(h.ctx, ["change-a"]);
    const chain = chainOf(h.ctx, "change-a");
    // Another approved project: its projectID is not the chain's.
    await h.dispatch({ projectDir: h.other, chainID: chain.id, consent: "relay" });
    expect(h.calls[0]).toMatchObject({ consent: "relay" });
    // A non-canonical projectDir is a canonical refusal: no consumption AND no reviewStart error.
    const sub = join(h.repo, "sub");
    mkdirSync(sub, { recursive: true });
    await h.dispatch({ projectDir: sub, chainID: chain.id, consent: "relay" });
    expect(h.calls[1]).toMatchObject({ consent: "relay" });
    // An unknown chain resolves to nothing (interactive path), never an error.
    await h.dispatch({ projectDir: h.repo, chainID: "c000000000000", consent: "relay" });
    expect(h.calls[2]).toMatchObject({ consent: "relay" });
    expect(reviewConsentList(h.ctx, "repo").records[0]!.events).toHaveLength(1);

    // Positive control: the canonical project with the real chain still consumes.
    await h.dispatch({ projectDir: h.repo, chainID: chain.id });
    expect(h.calls[3]).toMatchObject({ consent: "granted" });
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
    label: "change-a",
    target: "reviewStart",
    lineage: "review-lineage-legacy",
  });
  const fileFor = (events: unknown[]) => ({
    records: [
      {
        projectID: "repo",
        label: "change-a",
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
      { event: "RESERVED", at, day, chainID: "c0123456789ab", projectID: "repo", label: "change-a", target: "reviewStart" },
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
