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
  reviewConsentList,
  reviewConsentRecord,
  reviewConsentRevoke,
  type ConsentRecord,
} from "../src/review-consent.ts";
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
    expect(() => reviewConsentRecord(h.ctx, "repo", { labels: ["same-change"], note: "second", now: DAY })).toThrow(
      /CONSENT_DUPLICATE_ACTIVE/,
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
