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
 * labels; there is no project-, lane- or wildcard-level blanket form. t2 RECORDS
 * the day-stamped statement and its audit events; t3 CONSUMES one record at
 * review start (`reviewStart`) and enforces expiry and revocation there.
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
 *
 * Consumption (t3) is append-only and two-phase. RESERVED is written
 * synchronously BEFORE the review start is dispatched and burns `consumedAt`, so
 * one statement can never fund a second chain; CONSUMED carries the provider
 * lineage once the start returned; CONSUME_FAILED is the fail-closed compensation
 * when the start failed or returned no usable lineage. A failed start never hands
 * the consent back: the reservation and the burn stand.
 *
 * Single-shot is PER ARM, not per record. An explicit owner re-arm appends a new
 * RECORDED statement and clears the burn, and that new arm may be consumed once
 * more. Each RESERVED/CONSUMED/CONSUME_FAILED carries the ARM it belongs to (the
 * nth RECORDED statement, 1-based), and a finalize resolves that explicit arm
 * instead of the current burn: an arm whose start was still in flight when the
 * owner re-armed — even one a newer arm has already outrun — still records its
 * own terminal event. The reload gate admits at most one CONSUMED per arm; a
 * second CONSUMED inside the SAME arm is still corruption, and earlier lineages
 * are never rewritten.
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
/** Upper bound on a stored CONSUME_FAILED reason (broker text, never a payload). */
export const CONSUME_REASON_MAX = 400;
/** The chain id shape a consumption event is bound to (canonical form: staging-chain.ts CHAIN_ID_RE). */
const CHAIN_ID_EVENT_RE = /^c[0-9a-f]{12}$/;
/** A local day key, as `localDayKey` writes it. */
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Control characters make an audit string read differently from its bytes. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
/** Global twin for replacement (a /g regex is stateful under `test`). */
const CONTROL_CHARS_ALL = /[\u0000-\u001f\u007f]/g;

/** The operation advance consent is consumed at (the only one t3 consumes for). */
export type ConsentConsumptionTarget = "reviewStart";

/**
 * Audit event names. `RECORDED`/`REVOKED` are the owner's statements; the three
 * consumption names are BROKER-WRITTEN ONLY and no operation accepts them from a
 * payload.
 */
export type ConsentEventName = "RECORDED" | "REVOKED" | "RESERVED" | "CONSUMED" | "CONSUME_FAILED";

/** One append-only audit event: what was stated, when, and on which local day. */
export interface ConsentEvent {
  event: ConsentEventName;
  at: string;
  day: string;
  /** RECORDED/REVOKED only: the owner's statement or revocation note. */
  note?: string;
  /** Consumption events only: the chain whose stored label authorized the spend. */
  chainID?: string;
  /** Consumption events only: the consent namespace the record lives in. */
  projectID?: string;
  /** Consumption events only: the owner-declared label that was spent. */
  label?: string;
  /** Consumption events only: the operation the consent was consumed at. */
  target?: ConsentConsumptionTarget;
  /** CONSUMED only: the provider-issued lineage the started review returned. */
  lineage?: string;
  /** CONSUME_FAILED only: why the spend could not be finalized (bounded broker text). */
  reason?: string;
  /**
   * RESERVED and its terminal events: the arm this event belongs to (the nth
   * RECORDED statement, 1-based). The reservation id a terminal event echoes, so
   * a finalize resolves ITS arm, never whichever arm is current at that moment.
   */
  arm?: number;
}

/** One advance-consent record, keyed by (projectID, label). */
export interface ConsentRecord {
  projectID: string;
  label: string;
  /** ISO instant at the end of the confirming local day; enforced at consumption. */
  validUntil: string;
  createdAt: string;
  note: string;
  revokedAt?: string;
  /**
   * P1e t3: the instant the record was spent. Its presence makes `consentActive`
   * false, which is the single-shot guarantee; only an owner re-arm clears it.
   */
  consumedAt?: string;
  events: ConsentEvent[];
}

/** One pre-start reservation: the record it burned plus the identity its audit events carry. */
export interface ConsentReservation {
  projectID: string;
  chainID: string;
  label: string;
  /** ISO instant the consent was spent on. */
  at: string;
  /** The confirming local day of the record (`YYYY-MM-DD`). */
  day: string;
  /**
   * The arm this reservation burned: the number of RECORDED statements on the
   * record at reserve time (the first statement is arm 1). It is written onto the
   * RESERVED event and echoed by the terminal event, so a finalize lands on its own
   * arm even after a re-arm or a newer arm.
   */
  arm: number;
}

export interface ConsentConsumeInput {
  projectID: string;
  chainID: string;
  /** The label read from the STORED chain record, never from a request. */
  label: string;
  /** Test seam only; a request can never supply it. */
  now?: Date;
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

/**
 * True while the record covers `now`: not revoked, not spent by an earlier
 * review start, and not past `validUntil` (that boundary is inclusive).
 */
export function consentActive(
  record: Pick<ConsentRecord, "revokedAt" | "validUntil" | "consumedAt">,
  now: Date = new Date(),
): boolean {
  if (record.revokedAt !== undefined || record.consumedAt !== undefined) return false;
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

/** Per-kind discrimination: the reload gate is what keeps the consumption names broker-only. */
function isConsentEvent(value: unknown): value is ConsentEvent {
  if (typeof value !== "object" || value === null) return false;
  const event = value as Partial<ConsentEvent>;
  if (typeof event.at !== "string" || !Number.isFinite(Date.parse(event.at))) return false;
  if (typeof event.day !== "string" || !DAY_KEY_RE.test(event.day)) return false;
  if (event.event === "RECORDED" || event.event === "REVOKED") {
    return (
      typeof event.note === "string" &&
      event.chainID === undefined &&
      event.projectID === undefined &&
      event.label === undefined &&
      event.target === undefined &&
      event.lineage === undefined &&
      event.reason === undefined &&
      event.arm === undefined
    );
  }
  if (event.event !== "RESERVED" && event.event !== "CONSUMED" && event.event !== "CONSUME_FAILED") return false;
  if (typeof event.chainID !== "string" || !CHAIN_ID_EVENT_RE.test(event.chainID)) return false;
  if (typeof event.projectID !== "string" || event.projectID.length === 0) return false;
  if (typeof event.label !== "string") return false;
  try {
    assertChainLabel(event.label);
  } catch {
    return false;
  }
  if (event.target !== "reviewStart" || event.note !== undefined) return false;
  // The arm is optional for cycle-1 bytes and strictly positive when present.
  if (event.arm !== undefined && (!Number.isSafeInteger(event.arm) || event.arm < 1)) return false;
  if (event.event === "CONSUMED") {
    return (
      typeof event.lineage === "string" &&
      event.lineage.length > 0 &&
      event.lineage.length <= 512 &&
      !CONTROL_CHARS.test(event.lineage) &&
      event.reason === undefined
    );
  }
  return event.lineage === undefined && (event.event === "RESERVED" ? event.reason === undefined : typeof event.reason === "string");
}

/** One RECORDED statement opens a consumption arm; the count is that arm's number. */
function recordedArmCount(events: readonly ConsentEvent[]): number {
  let count = 0;
  for (const event of events) if (event.event === "RECORDED") count += 1;
  return count;
}

/**
 * CONSUMED counts per arm, oldest first; arms[0] is an unused sentinel, so
 * arms[n] is arm n. ONE 1-based numbering serves both formats: a CONSUMED that
 * names its arm counts into THAT arm, and a cycle-1 (armless) CONSUMED counts
 * into the arm open at its position — the number of RECORDED statements so far,
 * which is the same arm number. A LATE finalize after a re-arm is therefore
 * still the older arm's single consumption, and a duplicate across formats is
 * still a second CONSUMED inside one arm.
 */
function consumedPerArm(events: readonly ConsentEvent[]): number[] {
  const arms: number[] = [0];
  for (const event of events) {
    if (event.event === "RECORDED") {
      arms.push(0);
      continue;
    }
    if (event.event !== "CONSUMED") continue;
    const arm = event.arm === undefined ? arms.length - 1 : event.arm;
    arms[arm] = (arms[arm] ?? 0) + 1;
  }
  return arms;
}

/**
 * Every event that names an arm must name an arm the record has already opened:
 * a terminal event may belong to an OLDER arm after a re-arm, but never to one
 * the record has not recorded yet. Arm n is opened by the nth RECORDED, so no
 * arm is open before the first statement.
 */
function armReferencesValid(events: readonly ConsentEvent[]): boolean {
  let opened = 0;
  for (const event of events) {
    if (event.event === "RECORDED") opened += 1;
    else if (event.arm !== undefined && event.arm > opened) return false;
  }
  return true;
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
    (record.consumedAt === undefined ||
      (typeof record.consumedAt === "string" && Number.isFinite(Date.parse(record.consumedAt)))) &&
    Array.isArray(record.events) &&
    record.events.every(isConsentEvent) &&
    // An event may only name an arm the record has already opened, and every
    // event that names one is counted under that same 1-based number. Cardinality:
    // at most one CONSUMED per arm. A RECORDED statement opens a new arm, so a
    // re-armed record keeps each arm's own lineage; a second CONSUMED inside the
    // SAME arm is corruption, never a merge — whatever format recorded it.
    armReferencesValid(record.events) &&
    consumedPerArm(record.events).every((count) => count <= 1)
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
      // t3: an explicit owner re-arm also clears the consumption burn (single-shot is
      // per statement, not a permanent tombstone); the consumption events stay.
      delete existing.consumedAt;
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

// ---------------------------------------------------------------------------
// Consumption at review start (t3). The reserve step is ONE synchronous section
// (fresh read -> active check -> not-spent check -> append -> atomic write) so
// two review starts cannot both spend the same record. Only the broker calls
// these; no operation accepts a consumption from a payload.
// ---------------------------------------------------------------------------

/**
 * Phase 1: burn one active, unspent, unrevoked, unexpired record for the stored
 * chain label and append RESERVED before any start is dispatched. Returns
 * undefined when the record cannot fund this start — the caller then keeps
 * today's interactive consent path. The clock is the same `now` seam as
 * `reviewConsentRecord`, and it is read INSIDE the section (never cached).
 */
export function reserveReviewConsent(ctx: OpContext, input: ConsentConsumeInput): ConsentReservation | undefined {
  const now = input.now ?? new Date();
  const records = loadConsent(ctx, input.projectID);
  const record = records.find((candidate) => candidate.label === input.label);
  if (!record) return undefined;
  // Spent-before check first: a burned record never funds a second chain.
  if (record.consumedAt !== undefined) return undefined;
  if (!consentActive(record, now)) return undefined;
  const at = now.toISOString();
  const day = localDayKey(now);
  const arm = recordedArmCount(record.events);
  const reservation: ConsentReservation = {
    projectID: input.projectID,
    chainID: input.chainID,
    label: record.label,
    at,
    day,
    arm,
  };
  record.consumedAt = at;
  record.events.push({
    event: "RESERVED",
    at,
    day,
    chainID: input.chainID,
    projectID: input.projectID,
    label: record.label,
    target: "reviewStart",
    arm,
  });
  writeConsent(ctx, input.projectID, records);
  return reservation;
}

/**
 * Append one phase-2 event to the SAME record, resolving the reservation's
 * RESERVED event rather than the record's current burn.
 */
function appendConsumptionEvent(
  ctx: OpContext,
  reservation: ConsentReservation,
  event: Pick<ConsentEvent, "event"> & { lineage?: string; reason?: string },
  now: Date,
): boolean {
  const records = loadConsent(ctx, reservation.projectID);
  const record = records.find((candidate) => candidate.label === reservation.label);
  if (!record) return false;
  // Resolve the ORIGINATING arm, never the current burn. The RESERVED event is the
  // durable identity of this spend, so an owner re-arm (or a newer reservation on
  // a later arm) can no longer strip this arm's terminal event; both `consumedAt`
  // and the recorded arm count may have moved on since reserve.
  const reserved = record.events.some(
    (event) =>
      event.event === "RESERVED" && event.arm === reservation.arm && event.chainID === reservation.chainID,
  );
  if (!reserved) return false;
  // Fail closed: exactly one terminal event per arm, and only after its RESERVED.
  const terminal = record.events.some(
    (event) =>
      event.arm === reservation.arm && (event.event === "CONSUMED" || event.event === "CONSUME_FAILED"),
  );
  if (terminal) return false;
  record.events.push({
    ...event,
    at: now.toISOString(),
    day: reservation.day,
    chainID: reservation.chainID,
    projectID: reservation.projectID,
    label: reservation.label,
    target: "reviewStart",
    arm: reservation.arm,
  });
  writeConsent(ctx, reservation.projectID, records);
  return true;
}

/**
 * Phase 2 (post-start): finalize the spend with the provider-issued lineage.
 * Best effort by contract: the start already happened and its result is returned
 * verbatim, so a finalize failure is logged by the caller, never allowed to
 * rewrite that outcome. The burn stands either way.
 */
export function finalizeReviewConsent(ctx: OpContext, reservation: ConsentReservation, lineage: string, now: Date = new Date()): boolean {
  if (lineage.length === 0 || lineage.length > 512 || CONTROL_CHARS.test(lineage)) {
    throw new ValidationError("lineage must be a provider-issued token (1-512 characters, no control characters)");
  }
  return appendConsumptionEvent(ctx, reservation, { event: "CONSUMED", lineage }, now);
}

/**
 * Fail-closed compensation: the reservation stands and the consent stays burned,
 * and this event records why the spend could not be finalized. `reason` is broker
 * text, so control characters are flattened and the length is capped.
 */
export function recordConsentConsumptionFailure(
  ctx: OpContext,
  reservation: ConsentReservation,
  reason: string,
  now: Date = new Date(),
): boolean {
  const bounded = reason.replace(CONTROL_CHARS_ALL, " ").trim().slice(0, CONSUME_REASON_MAX) || "review start failed";
  return appendConsumptionEvent(ctx, reservation, { event: "CONSUME_FAILED", reason: bounded }, now);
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
