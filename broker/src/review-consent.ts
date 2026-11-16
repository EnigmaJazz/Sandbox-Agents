/**
 * Advance-consent records for native review, P1e t2
 * (odd/tasks/q102-p1e-advance-consent.md).
 *
 * NOT INSTALLED: S17 security component (broker/src/**). The OWNER reviews the
 * diff and installs it by hand. Nothing here starts a review, runs a process or
 * touches the host.
 *
 * Consent is per owner-declared change label and expires at the end of the
 * confirming LOCAL day (`validUntil`). One owner statement may name a LIST of
 * labels; there is no project-, lane- or wildcard-level blanket form. t2 only
 * RECORDS the day-stamped statement and its audit events; consuming it at
 * review start (and enforcing expiry/void) is q102-p1e-t3.
 *
 * Owner-only, through sandboxctl. The ENFORCING layer is the broker, and it now
 * demands POSITIVE proof of ownership (F1 correction): every request must carry
 * an `ownerProof` HMAC bound to the operation and its payload, verified against
 * the broker-provisioned credential under <stateDir> that no agent process can
 * read (see owner-auth.ts). These three operations authorize ONLY by that proof:
 * the session store is never consulted, so a caller that invents a fresh session
 * id is refused exactly like a caller with an existing record, and a stale
 * sandboxctl session record is irrelevant. The plugin surface is a DOCUMENTING
 * layer only: these operation names never appear in an agent tool inventory
 * (pinned by test).
 *
 * Transport: server.ts keeps these three operations out of the session-touch
 * path (F2), so the fixed `sandboxctl` identity can record, list and revoke in
 * sequence — and across a broker restart — without a state record ever being
 * created for it.
 *
 * State: <stateDir>/review-consent/<projectID>.json, holding one record per
 * (projectID, owner-declared label) with append-only audit events. Writes are
 * whole-file temp+rename (`writeFileAtomic`, the chain-decision-log pattern) and
 * the read-check-write below is synchronous, so two calls cannot interleave.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assertOwnerProof, type OwnerProofFields } from "./owner-auth.ts";
import { resolveCanonicalProjectRoot, writeFileAtomic, type OpContext, type OpHandler } from "./service.ts";
import { StateError } from "./state.ts";
import {
  assertChainLabel,
  assertNoControlChars,
  assertPayloadKeys,
  assertProjectID,
  ValidationError,
} from "./validation.ts";

/** Upper bound on labels named by one owner statement (a named day's work, never a wildcard). */
export const CONSENT_LABELS_MAX = 32;
/** Upper bound on the owner note recorded with a statement or revocation. */
export const CONSENT_NOTE_MAX_BYTES = 4000;

export type ConsentEventName = "RECORDED" | "REVOKED";

/** One append-only audit event: what the owner stated, when, and on which local day. */
export interface ConsentEvent {
  event: ConsentEventName;
  at: string;
  note: string;
  day: string;
}

/** One advance-consent record, keyed by (projectID, label). */
export interface ConsentRecord {
  projectID: string;
  label: string;
  /** ISO instant at the end of the confirming local day; t3 enforces it. */
  validUntil: string;
  createdAt: string;
  note: string;
  revokedAt?: string;
  events: ConsentEvent[];
}

export interface ConsentRecordInput {
  labels: unknown;
  note: unknown;
  /** Test seam only; a request can never supply it. */
  now?: Date;
}

/** End of the confirming LOCAL calendar day, as an ISO instant. */
export function endOfLocalDay(now: Date): string {
  const startOfNextDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return new Date(startOfNextDay.getTime() - 1).toISOString();
}

/** Local calendar day key, so "duplicate active" is scoped to the confirming day. */
function localDayKey(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/** True while the record covers `now`: not revoked and not past `validUntil`. */
export function consentActive(record: Pick<ConsentRecord, "revokedAt" | "validUntil">, now: Date = new Date()): boolean {
  if (record.revokedAt !== undefined) return false;
  const until = Date.parse(record.validUntil);
  return Number.isFinite(until) && now.getTime() <= until;
}

export function assertConsentLabels(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ValidationError(
      "labels must be a non-empty array of owner-declared change labels (CONSENT_LABELS_REQUIRED)",
    );
  }
  if (value.length > CONSENT_LABELS_MAX) {
    throw new ValidationError(`labels exceeds ${CONSENT_LABELS_MAX} entries (CONSENT_LABELS_TOO_MANY)`);
  }
  const labels: string[] = [];
  for (const entry of value) {
    assertChainLabel(entry);
    if (labels.includes(entry)) {
      throw new ValidationError(`duplicate label "${entry}" in one call (CONSENT_LABEL_DUPLICATE_REQUEST)`);
    }
    labels.push(entry);
  }
  return labels;
}

export function assertConsentNote(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ValidationError("note must be a non-empty owner note (CONSENT_NOTE_REQUIRED)");
  }
  if (Buffer.byteLength(value, "utf8") > CONSENT_NOTE_MAX_BYTES) {
    throw new ValidationError(`note exceeds ${CONSENT_NOTE_MAX_BYTES} bytes (CONSENT_NOTE_TOO_LONG)`);
  }
  assertNoControlChars(value, "note");
  return value;
}

function consentPath(ctx: OpContext, projectID: string): string {
  assertProjectID(projectID);
  return join(ctx.config.stateDir, "review-consent", `${projectID}.json`);
}

function isConsentEvent(value: unknown): value is ConsentEvent {
  if (typeof value !== "object" || value === null) return false;
  const event = value as Partial<ConsentEvent>;
  return (
    (event.event === "RECORDED" || event.event === "REVOKED") &&
    typeof event.at === "string" &&
    Number.isFinite(Date.parse(event.at)) &&
    typeof event.note === "string" &&
    typeof event.day === "string"
  );
}

function isConsentRecord(value: unknown): value is ConsentRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Partial<ConsentRecord>;
  return (
    typeof record.projectID === "string" &&
    typeof record.label === "string" &&
    typeof record.validUntil === "string" &&
    Number.isFinite(Date.parse(record.validUntil)) &&
    typeof record.createdAt === "string" &&
    Number.isFinite(Date.parse(record.createdAt)) &&
    typeof record.note === "string" &&
    (record.revokedAt === undefined ||
      (typeof record.revokedAt === "string" && Number.isFinite(Date.parse(record.revokedAt)))) &&
    Array.isArray(record.events) &&
    record.events.every(isConsentEvent)
  );
}

function loadConsent(ctx: OpContext, projectID: string): ConsentRecord[] {
  const path = consentPath(ctx, projectID);
  if (!existsSync(path)) return [];
  let parsed: { records?: unknown };
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as { records?: unknown };
  } catch (error) {
    throw new StateError(
      `corrupt review-consent record ${projectID}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!Array.isArray(parsed.records) || !parsed.records.every(isConsentRecord)) {
    throw new StateError(`corrupt review-consent record ${projectID}: shape validation failed`);
  }
  return parsed.records;
}

function writeConsent(ctx: OpContext, projectID: string, records: ConsentRecord[]): void {
  mkdirSync(join(ctx.config.stateDir, "review-consent"), { recursive: true, mode: 0o700 });
  writeFileAtomic(consentPath(ctx, projectID), JSON.stringify({ records }, null, 2));
}

/**
 * Record one owner statement for a list of labels. A label already active is a
 * duplicate and is refused; an expired or revoked label is re-armed in place,
 * appending a new RECORDED event so the audit trail is never rewritten.
 */
export function reviewConsentRecord(ctx: OpContext, projectID: string, input: ConsentRecordInput): ConsentRecord[] {
  const labels = assertConsentLabels(input.labels);
  const note = assertConsentNote(input.note);
  const now = input.now ?? new Date();
  const at = now.toISOString();
  const day = localDayKey(now);
  const validUntil = endOfLocalDay(now);
  const records = loadConsent(ctx, projectID);
  const touched: ConsentRecord[] = [];
  for (const label of labels) {
    const existing = records.find((record) => record.label === label);
    if (existing && consentActive(existing, now)) {
      throw new StateError(
        `consent for "${label}" is already active until ${existing.validUntil} (CONSENT_DUPLICATE_ACTIVE)`,
      );
    }
    if (existing) {
      existing.validUntil = validUntil;
      existing.note = note;
      delete existing.revokedAt;
      existing.events.push({ event: "RECORDED", at, note, day });
      touched.push(existing);
      continue;
    }
    const created: ConsentRecord = {
      projectID,
      label,
      validUntil,
      createdAt: at,
      note,
      events: [{ event: "RECORDED", at, note, day }],
    };
    records.push(created);
    touched.push(created);
  }
  writeConsent(ctx, projectID, records);
  return touched;
}

/** Owner/Tier-2 revocation on a re-plan (P1e-F1): append REVOKED and void the record. */
export function reviewConsentRevoke(ctx: OpContext, projectID: string, input: ConsentRecordInput): ConsentRecord[] {
  const labels = assertConsentLabels(input.labels);
  const note = assertConsentNote(input.note);
  const now = input.now ?? new Date();
  const at = now.toISOString();
  const day = localDayKey(now);
  const records = loadConsent(ctx, projectID);
  const touched: ConsentRecord[] = [];
  for (const label of labels) {
    const existing = records.find((record) => record.label === label);
    if (!existing) throw new StateError(`no consent record for "${label}" (CONSENT_UNKNOWN_LABEL)`);
    if (existing.revokedAt !== undefined) {
      throw new StateError(`consent for "${label}" is already revoked (CONSENT_ALREADY_REVOKED)`);
    }
    existing.revokedAt = at;
    existing.note = note;
    existing.events.push({ event: "REVOKED", at, note, day });
    touched.push(existing);
  }
  writeConsent(ctx, projectID, records);
  return touched;
}

/** Read the project's consent records, including their audit events. */
export function reviewConsentList(ctx: OpContext, projectID: string): { projectID: string; records: ConsentRecord[] } {
  return { projectID, records: loadConsent(ctx, projectID) };
}

/**
 * The proof payload for one request: the operation is bound separately, and the
 * project directory stays the caller's exact approved root string (the broker
 * re-checks it against the allowlist after the proof is verified).
 */
function consentProofFields(projectDir: unknown, labels: readonly string[], note: string): OwnerProofFields {
  if (typeof projectDir !== "string" || projectDir.length === 0) {
    throw new ValidationError("projectDir must be a non-empty string (PROJECT_DIR_REQUIRED)");
  }
  return { projectDir, labels, note };
}

function payloadFor(operation: string, payload: unknown): Record<string, unknown> {
  assertPayloadKeys(operation, payload);
  return (payload ?? {}) as Record<string, unknown>;
}

/**
 * Record: validate the statement, PROVE ownership against the credential, and
 * only then resolve the project root. The session store is never consulted.
 */
export function buildReviewConsentRecordOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadFor("reviewConsentRecord", req.payload);
    const labels = assertConsentLabels(payload.labels);
    const note = assertConsentNote(payload.note);
    assertOwnerProof(
      ctx.config.stateDir,
      "reviewConsentRecord",
      consentProofFields(payload.projectDir, labels, note),
      payload.ownerProof,
    );
    const { projectID } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    return { projectID, records: reviewConsentRecord(ctx, projectID, { labels, note }) };
  };
}

export function buildReviewConsentListOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadFor("reviewConsentList", req.payload);
    assertOwnerProof(
      ctx.config.stateDir,
      "reviewConsentList",
      consentProofFields(payload.projectDir, [], ""),
      payload.ownerProof,
    );
    const { projectID } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    return reviewConsentList(ctx, projectID);
  };
}

export function buildReviewConsentRevokeOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadFor("reviewConsentRevoke", req.payload);
    const labels = assertConsentLabels(payload.labels);
    const note = assertConsentNote(payload.note);
    assertOwnerProof(
      ctx.config.stateDir,
      "reviewConsentRevoke",
      consentProofFields(payload.projectDir, labels, note),
      payload.ownerProof,
    );
    const { projectID } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    return { projectID, records: reviewConsentRevoke(ctx, projectID, { labels, note }) };
  };
}
