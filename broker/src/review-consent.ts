/**
 * Advance-consent records for native review, P1e t2
 * (odd/tasks/q102-p1e-advance-consent.md), extended by Q162
 * (odd/tasks/q162-direct-commit-consent.md) with day-scoped consent for D40
 * DIRECT commits.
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
 * Q162 CANDIDATE AXIS: a statement may additionally name ONE host candidate —
 * `{kind:"commit",sha}` (full lowercase 40-hex) or `{kind:"branch",name}`. The
 * label stays required; uniqueness and every match are keyed by
 * `(projectID, label, candidate identity)`, where a legacy record's identity is
 * "no candidate". Comparisons are KIND-AWARE deep equality, so a branch literally
 * named with 40 hex characters is never a commit record of that string. The
 * candidate is IMMUTABLE: a re-arm restates the day and preserves it. Chain-path
 * consumption matches LEGACY records only, so a candidate record can never fund a
 * chain spend and vice versa. Consumption for candidate records is resolved
 * server-side against HEAD and lands in a later unit; this module owns the
 * schema, the reload gate, the record/revoke/list operations and the proof.
 *
 * Q196 CANDIDATE TREE: a chain record's label is `<chain label>:<candidate tree>`.
 * `reviewStart` adds the broker-verified tree of the candidate to the stored chain
 * label and spends only that exact record, so other content cannot use the consent.
 * Q201: a path record's label is the chain label alone. Only a staged START spends
 * it, after every changed path of the pinned stage is inside the signed list.
 *
 * Q162 BRANCH PINNING RULE (AC1 fix cycle — ONE coherent rule, stated here):
 *   - `{kind:"branch",name}` is a SELECTOR, never a stored identity. The
 *     owner-facing `reviewConsentRecord` op resolves the name to its tip commit
 *     AT RECORDING, inside the existing op (which already holds the canonical
 *     project root), and stores the EXISTING commit form `{kind:"commit",sha}`.
 *     A branch record therefore authorizes exactly the commit the owner saw when
 *     they confirmed, and a tip that moves afterwards cannot match: the stored
 *     sha is frozen, and nothing in this module ever re-resolves a stored
 *     record's identity.
 *   - The branch NAME is retained on the record as the `branchName` annotation:
 *     display/audit text only, never part of the identity, never bound into the
 *     proof, never compared for a match. `reviewConsentList` prints it so the
 *     owner can still tell which branch a statement was made about.
 *   - Revoke: the recorded identity is the pinned sha, and that is what
 *     `reviewConsentList` exposes. `reviewConsentRevoke` ALSO accepts a branch
 *     selector: it re-resolves the name and revokes the record pinned at the
 *     CURRENT tip. If the branch has moved, the resolved tip matches no record
 *     and the revoke fails closed into the existing typed `CONSENT_UNKNOWN_LABEL`
 *     refusal — a moved tip can never revoke a record the owner did not name.
 *   - An unresolvable selector (unknown branch, detached HEAD, a project root
 *     that is not the repository toplevel, or any git failure) is a TYPED
 *     `CONSENT_BRANCH_UNRESOLVED` refusal at recording/revoke: never a stored
 *     guess, never a silently empty record.
 *   - BYTE COMPATIBILITY: the reload gate still accepts a `{kind:"branch",name}`
 *     candidate and its `branchName` annotation, so stores written before this
 *     rule load unchanged; only the recording path can no longer MINT a branch
 *     identity. The store-level writers keep storing what a caller hands them,
 *     which is what makes those old bytes round-trip; every owner-facing path
 *     goes through the resolving ops.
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
 * (projectID, owner-declared label, candidate identity) with append-only audit
 * events. Writes are whole-file temp+rename (`writeFileAtomic`, the
 * chain-decision-log pattern) and the read-check-write below is synchronous, so
 * two calls cannot interleave.
 *
 * GIT SEAM (Q162 AC1): recording-time branch resolution uses `ctx.git.spawn`
 * with an ARGV VECTOR and `cwd` = the canonical project root the op already
 * resolved, so the projectID axis and the git cwd come from ONE canonical root.
 * It never builds a shell string, never mutates the host worktree, and any
 * failure is the typed `CONSENT_BRANCH_UNRESOLVED` refusal, never a stored guess.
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
 *
 * ROLLBACK (Q162, documented, accepted): an OLDER broker cannot load a store
 * containing candidate consumption events, because its gate requires `chainID`.
 * This repo ships broker and CLI as ONE artifact, so the only exposure is an
 * explicit rollback, and the same precedent already applies to the t3 gate.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { checkScope, checkSurfaces } from "./gate-checks.ts";
import { assertOwnerProof, type OwnerProofFields } from "./owner-auth.ts";
import { resolveCanonicalProjectRoot, writeFileAtomic, type OpContext, type OpHandler } from "./service.ts";
import { StateError } from "./state.ts";
import type { ConsentCandidate } from "./types.ts";
import {
  assertConsentLabel,
  consentLabelNamesTree,
  assertNoControlChars,
  assertPayloadKeys,
  assertProjectID,
  isWorktreeProjectID,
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
/** Q162: a commit candidate is the FULL lowercase object id; case is never normalized. */
const COMMIT_CANDIDATE_RE = /^[0-9a-f]{40}$/;
/**
 * Q162: a branch candidate is a conservative branch name. Narrower than git's
 * full refname alphabet on purpose: every mismatch direction is fail-closed.
 */
const BRANCH_CANDIDATE_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/;
/** Q162 AC1: the typed refusal every unresolvable branch selector raises at recording/revoke. */
export const CONSENT_BRANCH_UNRESOLVED = "CONSENT_BRANCH_UNRESOLVED";
/** A local day key, as `localDayKey` writes it. */
const DAY_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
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

/**
 * D7: staged-start audit. Broker-derived from the verified clone binding and
 * echo-only in the terminal events; never read from a payload.
 */
export interface ConsentStageAudit {
  n: number;
  attempt: number;
  ref: string;
  commit: string;
  baseline: string;
}

/** One append-only audit event: what was stated, when, and on which local day. */
export interface ConsentEvent {
  event: ConsentEventName;
  at: string;
  day: string;
  /** RECORDED/REVOKED only: the owner's statement or revocation note. */
  note?: string;
  /**
   * S1: RECORDED only. The owner's capacity for THIS arm (1..20); a RECORDED
   * event with no maxReviews has the legacy capacity of 1. It is never defaulted
   * into an event, and it is mutually exclusive with `candidate`.
   */
  maxReviews?: number;
  /** Q201: RECORDED only. The permitted paths of THIS arm; never carried to another arm. */
  paths?: string[];
  /**
   * Consumption events only (legacy shape): the chain whose stored label
   * authorized the spend. Q162: a candidate-bound consumption event carries
   * `candidate` INSTEAD of `chainID`, never both and never neither.
   */
  chainID?: string;
  /**
   * Q162: the host candidate this event belongs to. On RESERVED/CONSUMED/
   * CONSUME_FAILED it replaces `chainID`; on RECORDED/REVOKED of a
   * candidate-bound record it is the record's candidate echoed, so the owner's
   * statements and the spend read the same identity. Legacy bytes carry none.
   */
  candidate?: ConsentCandidate;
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
  /**
   * Consumption events only: the 1-based slot on that arm (RESERVED and its
   * terminal). Absent means slot 1 for legacy and direct single-shot bytes.
   */
  slot?: number;
  /** D7: staged-start audit echoed from the verified binding; legacy events carry none. */
  stage?: ConsentStageAudit;
}

/**
 * One advance-consent record, keyed by (projectID, label, candidate identity).
 *
 * Q162: `candidate` is the optional host candidate the statement covers; a
 * record without one is a legacy chain record, and its identity is "chain".
 * IMMUTABLE once written — a re-arm updates validUntil/note/flags and appends a
 * RECORDED event, and must never rewrite the candidate. Two records may share a
 * label as long as their candidate identities differ.
 */
export interface ConsentRecord {
  projectID: string;
  label: string;
  /** Q162: the host candidate this record is bound to; absent for the legacy chain record. */
  candidate?: ConsentCandidate;
  /**
   * Q162 AC1: the branch NAME a commit candidate was pinned FROM, when the owner
   * stated the consent as `--branch <name>`. DISPLAY/AUDIT TEXT ONLY: it is not
   * part of the identity, is never compared for a match or a duplicate, and is
   * never bound into the owner proof. Absent for a commit selector and for the
   * legacy chain record; stores written before this rule carry none and load
   * unchanged.
   */
  branchName?: string;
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

/**
 * One pre-start reservation: the record it burned plus the identity its audit
 * events carry. Q162: exactly one of `chainID` (legacy chain reservation) or
 * `candidate` (direct-candidate reservation) is present.
 */
export interface ConsentReservation {
  projectID: string;
  /** Legacy chain reservations only. */
  chainID?: string;
  /** Q162: direct-candidate reservations only. */
  candidate?: ConsentCandidate;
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
  /**
   * S1: the 1-based slot burned on this arm. Absent on legacy and direct
   * single-shot reservations; a missing slot reads as slot 1. New chain
   * reservations carry it, and terminal events resolve their reservation by
   * (arm, slot), never by arm alone.
   */
  slot?: number;
  /** D7: broker-derived staged audit; echo-only, never read from a payload. */
  stage?: ConsentStageAudit;
}

export interface ConsentConsumeInput {
  projectID: string;
  chainID: string;
  /**
   * Q196: the full record label, `<chain label>:<candidate tree>`. The chain part
   * is read from the STORED chain record and the tree is broker-verified; neither
   * comes from a request. For a path record (Q201) it is the chain label alone.
   */
  label: string;
  /** D7: broker-derived staged audit; echo-only, never read from a payload. */
  stage?: ConsentStageAudit;
  /**
   * Q201 S16: the paths that git lists for a staged START. Only that route sets
   * it, and only it can spend a path record. Never read from a payload.
   */
  changedPaths?: readonly string[];
  /** Test seam only; a request can never supply it. */
  now?: Date;
}

/**
 * Q162 AC3: what the broker resolved from GIT at review start for a direct
 * (chainless) start. `identities` are SERVER-RESOLVED — the HEAD commit and, when
 * HEAD is attached and the project root is the repository toplevel, the current
 * branch. They are never read from the request: the provider `target` token is
 * opaque and is not an identity (D3).
 */
export interface DirectConsentReserveInput {
  projectID: string;
  /** Server-resolved identities, most specific first (HEAD commit, then branch). */
  identities: readonly ConsentCandidate[];
  /** Test seam only; a request can never supply it. */
  now?: Date;
}

export interface ConsentRecordInput {
  labels: unknown;
  note: unknown;
  /**
   * Q162: the optional host candidate the statement is bound to. Absent keeps
   * the legacy chain record. A request can never supply this bypassing
   * validation: the operation validates it into the canonical two-key object.
   */
  candidate?: unknown;
  /**
   * S1: the owner's per-label budget for this statement (1..20). Absent means
   * the legacy capacity of 1. The op validates it before owner proof and write.
   */
  maxReviews?: unknown;
  /** Q201: the permitted paths of this statement; needs maxReviews and plain chain labels. */
  paths?: unknown;
  /**
   * Fix 2: the day the CLI showed in the owner's confirmation banner. The
   * broker computes its OWN local day in this same write and refuses with
   * CONSENT_DAY_CHANGED when they differ. Absent keeps today's behaviour. It is
   * never bound into the owner proof: the day is a broker computation, not a
   * signed caller claim.
   */
  expectedDay?: unknown;
  /**
   * Q162 AC1: the branch name a commit candidate was pinned FROM, recorded as
   * display/audit text. Supplied ONLY by the resolving op (it is derived from the
   * selector the owner named), never from a payload, and never part of identity.
   */
  branchName?: string;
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
    assertConsentLabel(entry);
    if (labels.includes(entry)) {
      throw new ValidationError(`duplicate label "${entry}" in one call (CONSENT_LABEL_DUPLICATE_REQUEST)`);
    }
    labels.push(entry);
  }
  return labels;
}

/**
 * S1: the per-arm review budget is an integer from 1 to 20. The check is done
 * both at the CLI and here, before the owner proof and before any store write,
 * so a malformed or out-of-range budget can never be signed or persisted.
 */
export function assertMaxReviews(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 20) {
    throw new ValidationError("maxReviews must be an integer from 1 to 20 (CONSENT_MAX_REVIEWS_INVALID)");
  }
  return value;
}

function isValidMaxReviews(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 20;
}

const CONSENT_PATHS_MAX = 64;
const CONSENT_PATH_MAX_BYTES = 256;
const CONSENT_PATH_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f,?[\]{}!\\]/;

/** Q201 S5: the path grammar. A bad pattern is refused, never repaired. */
function assertConsentPaths(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  const refuse = (why: string) => new ValidationError(`paths ${why} (CONSENT_PATHS_INVALID)`);
  if (!Array.isArray(value) || value.length === 0 || value.length > CONSENT_PATHS_MAX) {
    throw refuse(`must be a list of 1 to ${CONSENT_PATHS_MAX} patterns`);
  }
  for (const pattern of value) {
    if (
      typeof pattern !== "string" ||
      Buffer.byteLength(pattern, "utf8") > CONSENT_PATH_MAX_BYTES ||
      CONSENT_PATH_FORBIDDEN.test(pattern) ||
      pattern.startsWith("./") ||
      pattern.endsWith("/") ||
      pattern.includes("//") ||
      pattern.split("/")[0]!.includes("*") ||
      !checkSurfaces([pattern], []).passed
    ) {
      throw refuse(`has a bad pattern ${JSON.stringify(pattern)}`);
    }
  }
  if (new Set(value).size !== value.length) throw refuse("has a duplicate pattern");
  return [...(value as string[])];
}

/** Q201 S3/S4: what a statement with paths must and must not carry. */
function assertPathStatement(
  labels: readonly string[],
  maxReviews: number | undefined,
  candidate: ConsentCandidate | undefined,
): void {
  if (labels.some(consentLabelNamesTree)) {
    throw new ValidationError("a label with paths must be a chain label without a tree (CONSENT_PATHS_TREE_LABEL)");
  }
  if (candidate !== undefined) {
    throw new ValidationError("paths cannot fund a candidate-bound statement (CONSENT_PATHS_CANDIDATE_UNSUPPORTED)");
  }
  if (maxReviews === undefined) {
    throw new ValidationError("paths require an explicit maxReviews (CONSENT_PATHS_BUDGET_REQUIRED)");
  }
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

// ---------------------------------------------------------------------------
// Q162: candidate validation and the kind-aware identity used everywhere.
// ---------------------------------------------------------------------------

/**
 * The conservative branch-name shape, with typed refusals first so the message
 * says WHAT is wrong with a name that would otherwise only fail the allowlist.
 * Shared by the selector validator and the `branchName` annotation validator, so
 * a retained name can never be looser than the selector it came from.
 */
function assertBranchNameShape(name: string): void {
  if (name.includes("..")) {
    throw new ValidationError(`branch candidate must not contain '..' (CONSENT_CANDIDATE_BRANCH_DOTDOT)`);
  }
  if (name.endsWith("/")) {
    throw new ValidationError(`branch candidate must not end with '/' (CONSENT_CANDIDATE_BRANCH_TRAILING_SLASH)`);
  }
  if (name.endsWith(".lock")) {
    throw new ValidationError(`branch candidate must not end with '.lock' (CONSENT_CANDIDATE_BRANCH_LOCK)`);
  }
  if (name.endsWith(".")) {
    throw new ValidationError(`branch candidate must not end with '.' (CONSENT_CANDIDATE_BRANCH_TRAILING_DOT)`);
  }
  if (!BRANCH_CANDIDATE_RE.test(name)) {
    throw new ValidationError(
      `branch candidate must match ${String(BRANCH_CANDIDATE_RE)} (CONSENT_CANDIDATE_BRANCH_INVALID)`,
    );
  }
}

/**
 * Validate the optional host candidate of a statement and return the CANONICAL
 * two-key object the broker stores, echoes and binds into the proof. Refusal is
 * strict and never normalizes: an uppercase or short commit id and a branch name
 * outside the conservative allowlist are refused, not repaired.
 *
 * Q162 AC1: a `branch` value here is a SELECTOR the owner named, not a stored
 * identity — the recording/revoke ops resolve it to a tip. The reload gate uses
 * {@link isConsentCandidate} for stored bytes, which still admits the legacy
 * branch form.
 */
export function assertConsentCandidate(value: unknown): ConsentCandidate | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError(
      "candidate must be an object with kind 'commit' (sha) or 'branch' (name) (CONSENT_CANDIDATE_REQUIRED)",
    );
  }
  const kind = (value as { kind?: unknown }).kind;
  if (kind === "commit") {
    // The VALUE is checked before the key set so a missing field reports the
    // useful refusal ("sha required"), and an EXTRA field reports the shape one.
    const sha = (value as { sha?: unknown }).sha;
    if (sha === undefined) {
      throw new ValidationError("a commit candidate requires the commit id (CONSENT_CANDIDATE_COMMIT_REQUIRED)");
    }
    const keys = Object.keys(value as Record<string, unknown>).sort();
    if (keys.join(",") !== "kind,sha") {
      throw new ValidationError(
        "candidate of kind 'commit' must carry exactly the keys kind and sha (CONSENT_CANDIDATE_SHAPE)",
      );
    }
    if (typeof sha !== "string" || !COMMIT_CANDIDATE_RE.test(sha)) {
      throw new ValidationError(
        "a commit candidate must be the full lowercase 40-hex commit id; case is never normalized (CONSENT_CANDIDATE_COMMIT_INVALID)",
      );
    }
    return { kind: "commit", sha };
  }
  if (kind === "branch") {
    const name = (value as { name?: unknown }).name;
    if (name === undefined) {
      throw new ValidationError("a branch candidate requires a non-empty branch name (CONSENT_CANDIDATE_BRANCH_REQUIRED)");
    }
    const keys = Object.keys(value as Record<string, unknown>).sort();
    if (keys.join(",") !== "kind,name") {
      throw new ValidationError(
        "candidate of kind 'branch' must carry exactly the keys kind and name (CONSENT_CANDIDATE_SHAPE)",
      );
    }
    if (typeof name !== "string" || name.length === 0) {
      throw new ValidationError("a branch candidate requires a non-empty branch name (CONSENT_CANDIDATE_BRANCH_REQUIRED)");
    }
    assertBranchNameShape(name);
    return { kind: "branch", name };
  }
  throw new ValidationError(`candidate kind must be 'commit' or 'branch' (CONSENT_CANDIDATE_KIND)`);
}

/** True for a valid candidate of either kind (the reload gate's shape check). */
function isConsentCandidate(value: unknown): value is ConsentCandidate {
  try {
    return assertConsentCandidate(value) !== undefined;
  } catch {
    return false;
  }
}

/** True for a well-formed retained branch annotation (display text only). */
function isBranchNameAnnotation(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  try {
    assertBranchNameShape(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * KIND-AWARE identity equality: two candidates match only when their kinds and
 * their value match. A branch named with 40 hex characters is therefore NEVER
 * the same identity as a commit of that string, in any direction (lookup,
 * duplicate, re-arm, terminal echo).
 */
export function sameConsentCandidate(
  left: ConsentCandidate | undefined,
  right: ConsentCandidate | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  if (left.kind !== right.kind) return false;
  if (left.kind === "commit" && right.kind === "commit") return left.sha === right.sha;
  if (left.kind === "branch" && right.kind === "branch") return left.name === right.name;
  return false;
}

/** A short, stable, non-secret rendering of a candidate for refusal messages. */
function describeCandidate(candidate: ConsentCandidate | undefined): string {
  if (candidate === undefined) return "the staging chain (no candidate)";
  return candidate.kind === "commit" ? `commit ${candidate.sha}` : `branch ${candidate.name}`;
}

// ---------------------------------------------------------------------------
// Q162 AC1: branch SELECTOR -> pinned tip, resolved at recording/revoke time.
// ---------------------------------------------------------------------------

/** Bound on the git output one resolution may retain (a ref name, never a diff). */
const BRANCH_RESOLVE_MAX_OUTPUT_BYTES = 64 * 1024;
/** Bound on one resolution spawn: two `rev-parse` calls, no history walk. */
const BRANCH_RESOLVE_TIMEOUT_MS = 30_000;

/** The typed refusal for every unresolvable branch selector, with bounded detail. */
function branchUnresolved(name: string, why: string): ValidationError {
  return new ValidationError(
    `${CONSENT_BRANCH_UNRESOLVED}: branch "${name}" cannot be pinned to a commit at the approved project root (${why})`,
  );
}

/**
 * Run ONE git argv vector against the canonical project root through the broker's
 * own git seam. Returns null on any failure (spawn rejection, timeout, truncation,
 * non-zero status) so every caller turns it into the same typed refusal; it never
 * guesses a value and never falls back to a different directory.
 *
 * The inherited environment is not overridden: `ctx.git.spawn` hardens every git
 * vector at the single choke point (hardenGitArgv), and an inherited `GIT_DIR`
 * can only make the toplevel check below FAIL CLOSED — a repository that is not
 * the canonical project root is a typed refusal, never a different answer.
 */
async function gitStdout(
  ctx: OpContext,
  projectRoot: string,
  args: readonly string[],
): Promise<string | null> {
  let result: Awaited<ReturnType<OpContext["git"]["spawn"]>>;
  try {
    result = await ctx.git.spawn(["git", ...args], {
      cwd: projectRoot,
      timeoutMs: BRANCH_RESOLVE_TIMEOUT_MS,
      maxOutputBytes: BRANCH_RESOLVE_MAX_OUTPUT_BYTES,
    });
  } catch {
    return null;
  }
  if (result.status !== 0 || result.timedOut || result.outputTruncated) return null;
  return result.stdout.trim();
}

/**
 * Resolve a branch SELECTOR to the tip commit it points at RIGHT NOW (Q162 AC1).
 *
 * This is the only place a branch name turns into an identity, and it runs at
 * RECORDING/REVOKE time, never at consumption: the stored record carries the
 * pinned `{kind:"commit",sha}`, so a later tip move cannot re-authorize anything.
 *
 * Fail-closed clauses, each a typed `CONSENT_BRANCH_UNRESOLVED`:
 * - the approved project root must BE the repository toplevel (F5): for a
 *   registered subdirectory of a larger repo the ref belongs to the enclosing
 *   repository, so pinning a "branch of this project" would be a lie;
 * - HEAD must be on a branch: with a detached HEAD there is no branch the owner's
 *   statement can be anchored to, so the statement cannot be confirmed;
 * - `refs/heads/<name>` must resolve to a commit — the explicit `refs/heads/`
 *   prefix means a 40-hex branch name is never read as a raw object id, and a tag
 *   or remote-tracking ref of the same name can never satisfy a branch selector;
 * - any git failure resolves to the same refusal.
 */
async function resolveBranchTip(ctx: OpContext, projectRoot: string, name: string): Promise<string> {
  if (ctx.git === undefined || typeof ctx.git.spawn !== "function") {
    throw branchUnresolved(name, "no git seam is configured");
  }
  const toplevel = await gitStdout(ctx, projectRoot, ["rev-parse", "--show-toplevel"]);
  if (toplevel === null || toplevel.length === 0) throw branchUnresolved(name, "the project root is not a git repository");
  let canonicalToplevel: string;
  let canonicalRoot: string;
  try {
    canonicalToplevel = realpathSync(toplevel);
    canonicalRoot = realpathSync(projectRoot);
  } catch {
    throw branchUnresolved(name, "the repository toplevel does not resolve on the host");
  }
  if (canonicalToplevel !== canonicalRoot) {
    throw branchUnresolved(name, "the project root is not the repository toplevel");
  }
  const head = await gitStdout(ctx, projectRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (head === null || head.length === 0) throw branchUnresolved(name, "HEAD is detached");
  // `refs/heads/` is explicit so the name is never interpreted as a rev expression.
  const sha = await gitStdout(ctx, projectRoot, ["rev-parse", "--verify", "--end-of-options", `refs/heads/${name}^{commit}`]);
  if (sha === null || !COMMIT_CANDIDATE_RE.test(sha)) {
    throw branchUnresolved(name, "no such local branch");
  }
  return sha;
}

/**
 * Turn an owner-supplied candidate SELECTOR into the identity a record stores.
 * A commit selector is already an identity and passes through verbatim; a branch
 * selector is resolved to its tip and becomes the existing commit form, with the
 * name retained only as `branchName` display text.
 */
async function pinCandidateSelector(
  ctx: OpContext,
  projectRoot: string,
  candidate: ConsentCandidate | undefined,
): Promise<{ candidate: ConsentCandidate | undefined; branchName: string | undefined }> {
  if (candidate === undefined || candidate.kind === "commit") {
    return { candidate, branchName: undefined };
  }
  const sha = await resolveBranchTip(ctx, projectRoot, candidate.name);
  return { candidate: { kind: "commit", sha }, branchName: candidate.name };
}

/**
 * ONE lookup helper for the candidate-aware paths (record, re-arm, duplicate,
 * revoke): the record whose label matches AND whose candidate identity matches,
 * with `undefined` meaning the legacy chain record. Chain-path consumption keeps
 * its own legacy-only lookup (a chain spend must never find a candidate record).
 */
function findConsentRecord(
  records: readonly ConsentRecord[],
  label: string,
  candidate: ConsentCandidate | undefined,
): ConsentRecord | undefined {
  return records.find((record) => record.label === label && sameConsentCandidate(record.candidate, candidate));
}

function consentPath(ctx: OpContext, projectID: string): string {
  // Q169: a D36 worktree keys its own file by its virtual id. Plain ids cannot
  // contain `~`, so the two namespaces never collide and plain paths are unchanged.
  if (!isWorktreeProjectID(projectID)) assertProjectID(projectID);
  return join(ctx.config.stateDir, "review-consent", `${projectID}.json`);
}

/** The exact full stage ref shape a staged audit may echo. */
const STAGE_REF_EVENT_RE = /^refs\/opencode-sandbox\/chain\/c[0-9a-f]{12}\/stage\/[1-9][0-9]*(\.[1-9][0-9]*)?$/;
/** Permissive for absence, strict for a present staged audit. */
function isStageAudit(value: unknown): value is ConsentStageAudit {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const stage = value as Record<string, unknown>;
  if (Object.keys(stage).length !== 5) return false;
  return (
    Number.isSafeInteger(stage.n) && (stage.n as number) > 0 &&
    Number.isSafeInteger(stage.attempt) && (stage.attempt as number) > 0 &&
    typeof stage.ref === "string" && STAGE_REF_EVENT_RE.test(stage.ref) &&
    typeof stage.commit === "string" && COMMIT_CANDIDATE_RE.test(stage.commit) &&
    typeof stage.baseline === "string" && COMMIT_CANDIDATE_RE.test(stage.baseline)
  );
}

/** Exact stage identity: both absent match; one absent never matches a present stage. */
function sameStageAudit(a: ConsentStageAudit | undefined, b: ConsentStageAudit | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return (
    a.n === b.n &&
    a.attempt === b.attempt &&
    a.ref === b.ref &&
    a.commit === b.commit &&
    a.baseline === b.baseline
  );
}

/** Per-kind discrimination: the reload gate is what keeps the consumption names broker-only. */
function isConsentEvent(value: unknown): value is ConsentEvent {
  if (typeof value !== "object" || value === null) return false;
  const event = value as Partial<ConsentEvent>;
  if (typeof event.at !== "string" || !Number.isFinite(Date.parse(event.at))) return false;
  if (typeof event.day !== "string" || !DAY_KEY_RE.test(event.day)) return false;
  if (event.candidate !== undefined && !isConsentCandidate(event.candidate)) return false;
  if (event.stage !== undefined && !isStageAudit(event.stage)) return false;
  if (event.paths !== undefined) {
    if (event.event !== "RECORDED" || event.maxReviews === undefined || event.candidate !== undefined) return false;
    try {
      assertConsentPaths(event.paths);
    } catch {
      return false;
    }
  }
  if (event.event === "RECORDED" || event.event === "REVOKED") {
    // Q162: `candidate` is the ONE identity field a statement event may add
    // (the echo of its record's candidate). S1: RECORDED may also add
    // `maxReviews`, its arm's capacity; REVOKED may not, and a budget never
    // pairs with a candidate. `slot` belongs to consumption events only.
    if (event.slot !== undefined) return false;
    if (event.event === "REVOKED" && event.maxReviews !== undefined) return false;
    if (event.maxReviews !== undefined && !isValidMaxReviews(event.maxReviews)) return false;
    if (event.maxReviews !== undefined && event.candidate !== undefined) return false;
    return (
      typeof event.note === "string" &&
      event.chainID === undefined &&
      event.projectID === undefined &&
      event.label === undefined &&
      event.target === undefined &&
      event.lineage === undefined &&
      event.reason === undefined &&
      event.arm === undefined &&
      event.stage === undefined
    );
  }
  if (event.event !== "RESERVED" && event.event !== "CONSUMED" && event.event !== "CONSUME_FAILED") return false;
  // Q162: a consumption event carries EXACTLY ONE identity — the legacy chainID
  // or a candidate. Both or neither is corruption, never a guess.
  const hasChainID = event.chainID !== undefined;
  const hasCandidate = event.candidate !== undefined;
  if (hasChainID === hasCandidate) return false;
  if (hasChainID && (typeof event.chainID !== "string" || !CHAIN_ID_EVENT_RE.test(event.chainID))) return false;
  if (typeof event.projectID !== "string" || event.projectID.length === 0) return false;
  if (typeof event.label !== "string") return false;
  try {
    assertConsentLabel(event.label);
  } catch {
    return false;
  }
  if (event.target !== "reviewStart" || event.note !== undefined) return false;
  // The arm is optional for cycle-1 bytes and strictly positive when present.
  if (event.arm !== undefined && (!Number.isSafeInteger(event.arm) || event.arm < 1)) return false;
  // S1: a slot is optional (legacy bytes and direct single-shot events carry
  // none, meaning slot 1) and strictly positive when present. A budget belongs
  // to a RECORDED statement only, never to a consumption event.
  if (event.slot !== undefined && (!Number.isSafeInteger(event.slot) || event.slot < 1)) return false;
  if (event.maxReviews !== undefined) return false;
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

/**
 * Q162 record-level identity invariant (the per-event gate above is not enough):
 * a candidate-bound record's every consumption event carries EXACTLY that
 * candidate and no chainID; a legacy record's every consumption event carries a
 * chainID and no candidate. A statement echo, when present, must equal the
 * record's candidate. Each terminal event must echo the identity of its OWN
 * arm's RESERVED event, so a re-arm can never mix two candidates' audits.
 */
function identityInvariantHolds(record: ConsentRecord): boolean {
  const recordCandidate = record.candidate;
  if (recordCandidate !== undefined && !isConsentCandidate(recordCandidate)) return false;
  for (const event of record.events) {
    if (event.event === "RECORDED" || event.event === "REVOKED") {
      if (event.candidate !== undefined && !sameConsentCandidate(event.candidate, recordCandidate)) return false;
      continue;
    }
    if (recordCandidate === undefined) {
      // Legacy record: a chain identity and no candidate.
      if (event.candidate !== undefined || event.chainID === undefined) return false;
    } else {
      // Candidate record: exactly this candidate and no chain identity.
      if (event.chainID !== undefined) return false;
      if (!sameConsentCandidate(event.candidate, recordCandidate)) return false;
    }
    if (event.event === "CONSUMED" || event.event === "CONSUME_FAILED") {
      // B3: resolve the terminal's (arm, slot) ONCE and do not skip armless
      // terminals. A missing arm is inferred from the event's position; the
      // same resolution finds its reservation in BOTH the identity and the
      // budget gate, so an armless terminal still gets its stage check.
      const { arm, slot } = resolvedArmSlot(record.events, event);
      const reserved = record.events.find(
        (other) =>
          other.event === "RESERVED" &&
          resolvedArmSlot(record.events, other).arm === arm &&
          (other.slot ?? 1) === slot,
      );
      if (reserved === undefined) continue;
      if (!sameConsentCandidate(reserved.candidate, event.candidate)) return false;
      if (reserved.chainID !== event.chainID) return false;
      // Stage identity is frozen in the reservation. A terminal that changes any
      // field (or drops/adds the audit) is not the spend that was reserved.
      if (!sameStageAudit(reserved.stage, event.stage)) return false;
    }
  }
  return true;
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

/** The RECORDED statement that opened arm n (the nth one), if the record opened it. */
function armOpeningRecorded(events: readonly ConsentEvent[], arm: number): ConsentEvent | undefined {
  let opened = 0;
  for (const event of events) {
    if (event.event !== "RECORDED") continue;
    opened += 1;
    if (opened === arm) return event;
  }
  return undefined;
}

/**
 * S1: the arm's OWN RECORDED statement carries its capacity; an absent budget
 * means the legacy single-shot capacity of 1. A re-arm appends a new RECORDED
 * with that arm's new capacity, so older arms keep theirs.
 */
function armCapacity(events: readonly ConsentEvent[], arm: number): number {
  return armOpeningRecorded(events, arm)?.maxReviews ?? 1;
}

/** The arm open at an armless event's position — the consumedPerArm rule. */
function armOpenAtPosition(events: readonly ConsentEvent[], target: ConsentEvent): number {
  let opened = 0;
  for (const event of events) {
    if (event.event === "RECORDED") opened += 1;
    if (event === target) return Math.max(1, opened);
  }
  return Math.max(1, opened);
}

/** The single (arm, slot) resolution both reload gates use for a consume event. */
function resolvedArmSlot(
  events: readonly ConsentEvent[],
  event: ConsentEvent,
): { arm: number; slot: number } {
  return {
    arm: event.arm ?? armOpenAtPosition(events, event),
    slot: event.slot ?? 1,
  };
}

/** RESERVED slots already burned on one arm, including armless legacy bytes. */
function reservedInArm(events: readonly ConsentEvent[], arm: number): number {
  let count = 0;
  for (const event of events) {
    if (event.event !== "RESERVED") continue;
    if ((event.arm ?? armOpenAtPosition(events, event)) === arm) count += 1;
  }
  return count;
}

/**
 * S1 reload gate: each (arm, slot) holds at most one RESERVED and one terminal,
 * every slot lies inside THAT arm's capacity, and once an arm has any RESERVED
 * event a terminal cannot name a slot no RESERVED opened. A pure legacy record
 * with no RESERVED at all (cycle-1 CONSUMED bytes) keeps loading unchanged.
 */
function budgetInvariantHolds(events: readonly ConsentEvent[]): boolean {
  const opened = recordedArmCount(events);
  const firstReservedIndex = events.findIndex((event) => event.event === "RESERVED");
  const firstReserved = firstReservedIndex === -1 ? undefined : events[firstReservedIndex]!;
  const armAtFirstReserved =
    firstReserved === undefined ? undefined : (firstReserved.arm ?? armOpenAtPosition(events, firstReserved));
  const cells = new Map<string, { reserved: number; terminal: number }>();
  for (const event of events) {
    if (event.event !== "RESERVED" && event.event !== "CONSUMED" && event.event !== "CONSUME_FAILED") continue;
    const { arm, slot } = resolvedArmSlot(events, event);
    if (!Number.isSafeInteger(arm) || arm < 1 || arm > opened) return false;
    const capacity = armCapacity(events, arm);
    if (!Number.isSafeInteger(slot) || slot < 1 || slot > capacity) return false;
    const key = `${arm}:${slot}`;
    const cell = cells.get(key) ?? { reserved: 0, terminal: 0 };
    if (event.event === "RESERVED") cell.reserved += 1;
    else cell.terminal += 1;
    if (cell.reserved > 1 || cell.terminal > 1) return false;
    cells.set(key, cell);
  }
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!;
    if (event.event !== "CONSUMED" && event.event !== "CONSUME_FAILED") continue;
    const { arm, slot } = resolvedArmSlot(events, event);
    // B2: legacy means ALL three hold — the arm's RECORDED has no maxReviews
    // property at all (an explicit 1 is a budget), the terminal has no explicit
    // slot, and either there is no RESERVED or this arm predates the first one.
    // Every other terminal needs a PRIOR RESERVED at its exact (arm, slot), so a
    // re-arm cannot legalize an orphan on an earlier budgeted arm.
    const opening = armOpeningRecorded(events, arm);
    const legacy =
      opening !== undefined &&
      !Object.hasOwn(opening, "maxReviews") &&
      event.slot === undefined &&
      (armAtFirstReserved === undefined || arm < armAtFirstReserved);
    if (legacy) continue;
    const funded = events.some(
      (stored, storedIndex) =>
        storedIndex < index &&
        stored.event === "RESERVED" &&
        resolvedArmSlot(events, stored).arm === arm &&
        (stored.slot ?? 1) === slot,
    );
    if (!funded) return false;
  }
  return true;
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
    (record.candidate === undefined || isConsentCandidate(record.candidate)) &&
    // Q162 AC1: the retained branch name is display text only. When present it
    // must be a well-formed branch name; it never affects identity or matching.
    (record.branchName === undefined || isBranchNameAnnotation(record.branchName)) &&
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
    // Q201: paths never sit on a candidate record or a tree label.
    ((record.candidate === undefined && !consentLabelNamesTree(record.label)) ||
      record.events.every((event) => event.paths === undefined)) &&
    // Q162: the record's candidate and its consumption events must agree — the
    // per-event gate admits either identity, this clause pins WHICH one.
    identityInvariantHolds(record as ConsentRecord) &&
    // An event may only name an arm the record has already opened. S1 replaces
    // the single-shot cardinality with a per-(arm, slot) budget check: at most
    // one RESERVED and one terminal per slot, every slot inside that arm's own
    // RECORDED capacity. Legacy armless bytes still mean slot 1, capacity 1.
    armReferencesValid(record.events) &&
    budgetInvariantHolds(record.events)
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
 * Record one owner statement for a list of labels.
 *
 * Q162: the statement may be bound to a host candidate. Uniqueness is per
 * `(projectID, label, candidate identity)` — the legacy record's identity is
 * "no candidate" — so the duplicate refusal, the in-place re-arm and the append
 * all resolve through ONE kind-aware lookup. A second ACTIVE record for the same
 * identity is refused; an expired, revoked or consumed one is re-armed in place
 * with a new RECORDED event and its candidate preserved, never rewritten.
 */
export function reviewConsentRecord(ctx: OpContext, projectID: string, input: ConsentRecordInput): ConsentRecord[] {
  const labels = assertConsentLabels(input.labels);
  const note = assertConsentNote(input.note);
  const candidate = assertConsentCandidate(input.candidate);
  const maxReviews = assertMaxReviews(input.maxReviews);
  const paths = assertConsentPaths(input.paths);
  if (paths !== undefined) assertPathStatement(labels, maxReviews, candidate);
  if (maxReviews !== undefined && candidate !== undefined) {
    throw new ValidationError(
      "maxReviews cannot fund a candidate-bound statement (CONSENT_MAX_REVIEWS_CANDIDATE_UNSUPPORTED)",
    );
  }
  const branchName = input.branchName;
  if (branchName !== undefined) {
    // The annotation is display text derived from a branch the caller named, so
    // it is validated with the same conservative allowlist as the selector.
    assertBranchNameShape(branchName);
  }
  const now = input.now ?? new Date();
  const at = now.toISOString();
  const day = localDayKey(now);
  // Fix 2: the broker owns the day it records. The CLI's shown day must agree
  // with the broker's own local day, computed from THIS instant. A mismatch
  // refuses before the store is loaded or mutated, so nothing is written.
  if (input.expectedDay !== undefined && input.expectedDay !== day) {
    throw new StateError(
      `the owner confirmed day ${String(input.expectedDay)} but the broker records day ${day} (CONSENT_DAY_CHANGED); record again`,
    );
  }
  const validUntil = endOfLocalDay(now);
  const records = loadConsent(ctx, projectID);
  const touched: ConsentRecord[] = [];
  for (const label of labels) {
    const existing = findConsentRecord(records, label, candidate);
    if (existing && consentActive(existing, now)) {
      throw new StateError(
        `consent for "${label}" is already active until ${existing.validUntil}${candidate === undefined ? "" : ` for ${describeCandidate(candidate)}`} (CONSENT_DUPLICATE_ACTIVE)`,
      );
    }
    if (existing) {
      existing.validUntil = validUntil;
      existing.note = note;
      delete existing.revokedAt;
      // t3: an explicit owner re-arm also clears the consumption burn (single-shot is
      // per statement, not a permanent tombstone); the consumption events stay.
      delete existing.consumedAt;
      // Q162: the candidate is IMMUTABLE — re-arm only restates the day. The
      // branch annotation describes the SAME pinned commit, so a re-arm re-states
      // it (or keeps the stored one when the owner named the sha directly).
      if (branchName !== undefined) existing.branchName = branchName;
      existing.events.push({
        event: "RECORDED",
        at,
        note,
        day,
        ...(candidate === undefined ? {} : { candidate }),
        ...(maxReviews === undefined ? {} : { maxReviews }),
        ...(paths === undefined ? {} : { paths }),
      });
      touched.push(existing);
      continue;
    }
    const created: ConsentRecord = {
      projectID,
      label,
      ...(candidate === undefined ? {} : { candidate }),
      ...(branchName === undefined ? {} : { branchName }),
      validUntil,
      createdAt: at,
      note,
      events: [
        {
          event: "RECORDED",
          at,
          note,
          day,
          ...(candidate === undefined ? {} : { candidate }),
          ...(maxReviews === undefined ? {} : { maxReviews }),
          ...(paths === undefined ? {} : { paths }),
        },
      ],
    };
    records.push(created);
    touched.push(created);
  }
  writeConsent(ctx, projectID, records);
  return touched;
}

/**
 * Owner/Tier-2 revocation on a re-plan (P1e-F1): append REVOKED and void the record.
 *
 * Q162: with a candidate selector it targets that exact record; without one it
 * targets the legacy chain record, which no selector can name. When there is no
 * chain record and the label matches MORE THAN ONE candidate record it refuses
 * with a typed ambiguity error, so an owner can never revoke a candidate they
 * did not name.
 */
export function reviewConsentRevoke(ctx: OpContext, projectID: string, input: ConsentRecordInput): ConsentRecord[] {
  const labels = assertConsentLabels(input.labels);
  const note = assertConsentNote(input.note);
  const candidate = assertConsentCandidate(input.candidate);
  const now = input.now ?? new Date();
  const at = now.toISOString();
  const day = localDayKey(now);
  const records = loadConsent(ctx, projectID);
  const touched: ConsentRecord[] = [];
  for (const label of labels) {
    const sameLabel = records.filter((record) => record.label === label);
    if (sameLabel.length === 0) throw new StateError(`no consent record for "${label}" (CONSENT_UNKNOWN_LABEL)`);
    if (candidate === undefined && sameLabel.length > 1 && !sameLabel.some((record) => record.candidate === undefined)) {
      throw new StateError(
        `consent label "${label}" matches ${sameLabel.length} records; name the candidate (--commit/--branch) to revoke exactly one (CONSENT_REVOKE_AMBIGUOUS)`,
      );
    }
    const existing = findConsentRecord(records, label, candidate);
    if (!existing) {
      throw new StateError(
        `no consent record for "${label}" for ${describeCandidate(candidate)} (CONSENT_UNKNOWN_LABEL)`,
      );
    }
    if (existing.revokedAt !== undefined) {
      throw new StateError(`consent for "${label}" is already revoked (CONSENT_ALREADY_REVOKED)`);
    }
    existing.revokedAt = at;
    existing.note = note;
    existing.events.push({ event: "REVOKED", at, note, day, ...(candidate === undefined ? {} : { candidate }) });
    touched.push(existing);
  }
  writeConsent(ctx, projectID, records);
  return touched;
}

/**
 * Fix 2: the broker-computed view of one arm that the owner list renders.
 * Status, expiry and the spendable count come from the BROKER's clock and time
 * zone; the CLI never re-derives them from its own. An unused slot on a revoked
 * or expired arm is still counted, but its spendable count is zero.
 */
export interface ConsentArmStatus {
  arm: number;
  capacity: number;
  /** RESERVED slots on this arm, including pending and failed spends. */
  used: number;
  /** Unused slots that are actually spendable; zero once revoked or expired. */
  remaining: number;
  spendable: boolean;
  status: "active" | "revoked" | "expired";
  /** ISO instant of this arm's OWN end-of-day. */
  until: string;
  revokedAt?: string;
}

/** End of the LOCAL day named by a RECORDED event, as an ISO instant. */
function endOfLocalDayKey(day: string): string | undefined {
  const match = DAY_KEY_RE.exec(day);
  if (match === null) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  const ms = new Date(year, month - 1, date + 1).getTime() - 1;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/**
 * Fix 2: compute the status, expiry and spendable count of every arm of one
 * record. A historical arm keeps its own RECORDED day and capacity; the latest
 * uses the record's validUntil. Top-level state the re-record cleared never
 * makes an older arm look spendable.
 */
export function consentArmStatus(record: ConsentRecord, now: Date = new Date()): ConsentArmStatus[] {
  const openings = record.events.filter((event) => event.event === "RECORDED");
  if (openings.length === 0) return [];
  return openings.map((opening, index) => {
    const arm = index + 1;
    const latest = arm === openings.length;
    const until = latest ? record.validUntil : (endOfLocalDayKey(opening.day ?? "") ?? record.validUntil);
    const openingIndex = record.events.indexOf(opening);
    const nextOpening = record.events.findIndex(
      (event, position) => position > openingIndex && event.event === "RECORDED",
    );
    const segment = record.events.slice(openingIndex, nextOpening === -1 ? record.events.length : nextOpening);
    const revoke = segment.find((event) => event.event === "REVOKED");
    const revoked = revoke !== undefined || (latest && record.revokedAt !== undefined);
    const expiry = Date.parse(until);
    const expired = !revoked && Number.isFinite(expiry) && now.getTime() > expiry;
    const status: ConsentArmStatus["status"] = revoked ? "revoked" : expired ? "expired" : "active";
    const capacity = opening.maxReviews ?? 1;
    const used = reservedInArm(record.events, arm);
    const unused = Math.max(0, capacity - used);
    return {
      arm,
      capacity,
      used,
      remaining: revoked || expired ? 0 : unused,
      spendable: !revoked && !expired,
      status,
      until,
      ...(revoked ? { revokedAt: revoke?.at ?? record.revokedAt } : {}),
    };
  });
}

/** Read the project's consent records and the broker-computed arm status, including audit events. */
export function reviewConsentList(
  ctx: OpContext,
  projectID: string,
  now: Date = new Date(),
): { projectID: string; records: ConsentRecord[]; armStatus: ConsentArmStatus[][] } {
  const records = loadConsent(ctx, projectID);
  return { projectID, records, armStatus: records.map((record) => consentArmStatus(record, now)) };
}

// ---------------------------------------------------------------------------
// Consumption at review start (t3). The reserve step is ONE synchronous section
// (fresh read -> active check -> not-spent check -> append -> atomic write) so
// two review starts cannot both spend the same record. Only the broker calls
// these; no operation accepts a consumption from a payload.
// ---------------------------------------------------------------------------

/** Q196: the one record label that can fund a chain start of this exact candidate tree. */
export function treeBoundConsentLabel(chainLabel: string, candidateTree: string): string {
  return `${chainLabel}:${candidateTree}`;
}

/** Q201: the permitted paths of the record's current arm, if it has them. */
function currentArmPaths(record: ConsentRecord): string[] | undefined {
  return armOpeningRecorded(record.events, recordedArmCount(record.events))?.paths;
}

/** Q201 S17: refuse a stage that changes a path outside the signed list. */
function assertChangedPathsInScope(changed: readonly string[], permitted: readonly string[]): void {
  if (changed.length === 0) {
    throw new ValidationError("CONSENT_PATHS_UNVERIFIED: the changed path list is empty");
  }
  if (checkScope(changed, permitted).passed) return;
  const escaped = changed.filter((path) => !checkScope([path], permitted).passed);
  throw new ValidationError(
    `CONSENT_PATHS_OUT_OF_SCOPE: ${escaped.length} changed path(s) are outside the consent, for example: ${escaped.slice(0, 10).map((path) => JSON.stringify(path)).join(", ")}`,
  );
}

/**
 * Q196: true when the owner has active chain consent for this label, but none of it
 * names `candidateTree` (another tree, or a record without a tree). It only selects
 * the refusal code; it never funds a start.
 */
export function consentNamesOtherTree(
  ctx: OpContext,
  input: { projectID: string; chainLabel: string; candidateTree: string; now?: Date },
): boolean {
  const now = input.now ?? new Date();
  const active = loadConsent(ctx, input.projectID).filter(
    // Q201: a path record names no tree, so it is not consent for "another tree".
    (record) => record.candidate === undefined && consentActive(record, now) && currentArmPaths(record) === undefined,
  );
  const exact = treeBoundConsentLabel(input.chainLabel, input.candidateTree);
  if (active.some((record) => record.label === exact)) return false;
  return active.some(
    (record) => record.label === input.chainLabel || record.label.startsWith(`${input.chainLabel}:`),
  );
}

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
  // Q162: the chain path is LEGACY-ONLY. A candidate record must never fund a
  // chain spend, however its label reads (findConsentRecord with `undefined`
  // matches exactly the records that carry no candidate).
  const record = findConsentRecord(records, input.label, undefined);
  if (!record) return undefined;
  // Spent-before check first: a burned record never funds a second chain.
  if (record.consumedAt !== undefined) return undefined;
  if (!consentActive(record, now)) return undefined;
  // Q201: a path record needs the changed paths of a staged START, and a record
  // without paths never takes them.
  const permitted = currentArmPaths(record);
  if ((permitted === undefined) !== (input.changedPaths === undefined)) return undefined;
  const at = now.toISOString();
  const day = localDayKey(now);
  const arm = recordedArmCount(record.events);
  const capacity = armCapacity(record.events, arm);
  const used = reservedInArm(record.events, arm);
  if (used >= capacity) return undefined;
  // Q201 S17: throws before any write, so a refusal spends nothing.
  if (permitted !== undefined) assertChangedPathsInScope(input.changedPaths!, permitted);
  const slot = used + 1;
  const stage = input.stage;
  const reservation: ConsentReservation = {
    projectID: input.projectID,
    chainID: input.chainID,
    label: record.label,
    at,
    day,
    arm,
    slot,
    ...(stage === undefined ? {} : { stage }),
  };
  record.events.push({
    event: "RESERVED",
    at,
    day,
    chainID: input.chainID,
    projectID: input.projectID,
    label: record.label,
    target: "reviewStart",
    arm,
    slot,
    ...(stage === undefined ? {} : { stage }),
  });
  // S1: only the LAST slot burns the arm. consumedAt is set BEFORE the single
  // write, never after it, so the durable state is internally consistent.
  if (slot === capacity) record.consumedAt = at;
  writeConsent(ctx, input.projectID, records);
  return reservation;
}

/**
 * Q162 AC3 phase 1 for the DIRECT path: burn ONE active, unspent, unrevoked,
 * unexpired CANDIDATE record matching a server-resolved identity, and append
 * RESERVED before any start is dispatched.
 *
 * This is one synchronous, await-free read-check-write, exactly like the chain
 * path, so two overlapping starts cannot both spend one arm. Identity is
 * KIND-AWARE equality against `input.identities` — the broker's own git
 * resolution, never a request field — so a commit record can only be funded by
 * the commit HEAD resolves to, and a stored branch record only by the branch
 * HEAD is on.
 *
 * FAIL-CLOSED, never an error (D5): no match, a spent record, an expired or
 * revoked record, and MORE THAN ONE match all return undefined so the caller
 * keeps today's interactive consent path. The multi-match rule is the "one
 * statement, one start" reading of DONE MEANS: an ambiguous set is never spent
 * by guessing which record the owner meant.
 */
export function reserveDirectReviewConsent(
  ctx: OpContext,
  input: DirectConsentReserveInput,
): ConsentReservation | undefined {
  if (input.identities.length === 0) return undefined;
  const now = input.now ?? new Date();
  const records = loadConsent(ctx, input.projectID);
  // Candidate records only: a legacy chain record has no candidate identity, so
  // it can never be reached from the direct path (and vice versa).
  const matches = records.filter(
    (record) =>
      record.candidate !== undefined &&
      input.identities.some((identity) => sameConsentCandidate(record.candidate, identity)) &&
      record.consumedAt === undefined &&
      consentActive(record, now),
  );
  if (matches.length !== 1) return undefined;
  const record = matches[0]!;
  const at = now.toISOString();
  const day = localDayKey(now);
  const arm = recordedArmCount(record.events);
  const reservation: ConsentReservation = {
    projectID: input.projectID,
    candidate: record.candidate,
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
    ...(record.candidate === undefined ? {} : { candidate: record.candidate }),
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
  if ((reservation.chainID === undefined) === (reservation.candidate === undefined)) return false;
  const records = loadConsent(ctx, reservation.projectID);
  // Q162: resolve the record by its FULL identity, never the label alone: a
  // candidate reservation's terminal event must land on the candidate record.
  const record = findConsentRecord(records, reservation.label, reservation.candidate);
  if (!record) return false;
  // Resolve the ORIGINATING arm, never the current burn. The RESERVED event is the
  // durable identity of this spend, so an owner re-arm (or a newer reservation on
  // a later arm) can no longer strip this arm's terminal event; both `consumedAt`
  // and the recorded arm count may have moved on since reserve.
  // S1: a terminal belongs to ONE slot, not to a whole arm. A missing slot
  // (legacy and direct single-shot bytes) reads as slot 1.
  const slot = reservation.slot ?? 1;
  const reserved = record.events.find(
    (stored) =>
      stored.event === "RESERVED" &&
      stored.arm === reservation.arm &&
      (stored.slot ?? 1) === slot &&
      sameConsentCandidate(stored.candidate, reservation.candidate) &&
      stored.chainID === reservation.chainID,
  );
  if (reserved === undefined) return false;
  // The terminal must match the STORED reservation's stage identity exactly;
  // a later correction to ref, commit or any other field cannot finalize it.
  if (!sameStageAudit(reserved.stage, reservation.stage)) return false;
  // Fail closed: exactly one terminal event per (arm, slot), and only after its
  // RESERVED. Another slot on the same arm is independent.
  const terminal = record.events.some(
    (event) =>
      event.arm === reservation.arm &&
      (event.slot ?? 1) === slot &&
      (event.event === "CONSUMED" || event.event === "CONSUME_FAILED"),
  );
  if (terminal) return false;
  record.events.push({
    ...event,
    at: now.toISOString(),
    day: reservation.day,
    ...(reservation.chainID === undefined ? {} : { chainID: reservation.chainID }),
    ...(reservation.candidate === undefined ? {} : { candidate: reservation.candidate }),
    projectID: reservation.projectID,
    label: reservation.label,
    target: "reviewStart",
    arm: reservation.arm,
    ...(reservation.slot === undefined ? {} : { slot: reservation.slot }),
    // D7: only terminal events echo the staged audit; legacy reservations carry none.
    ...(reservation.stage === undefined ? {} : { stage: reservation.stage }),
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
 *
 * Q162: the CANONICAL candidate object is bound in when the statement names one
 * (owner-auth.ts appends it as the 7th preimage element). The broker builds it
 * from the validated payload — never from the raw request bytes and never by
 * normalizing the sha — so a proof issued for one candidate cannot authorize
 * another, a different kind, or the candidate-less legacy shape.
 */
function consentProofFields(
  projectDir: unknown,
  labels: readonly string[],
  note: string,
  candidate?: ConsentCandidate,
  maxReviews?: number,
  paths?: readonly string[],
): OwnerProofFields {
  if (typeof projectDir !== "string" || projectDir.length === 0) {
    throw new ValidationError("projectDir must be a non-empty string (PROJECT_DIR_REQUIRED)");
  }
  // The budget is carried only when the owner supplied it, so an absent-budget
  // proof keeps the exact legacy preimage. owner-auth.ts appends it last.
  return {
    projectDir,
    labels,
    note,
    ...(candidate === undefined ? {} : { candidate }),
    ...(maxReviews === undefined ? {} : { maxReviews }),
    ...(paths === undefined ? {} : { paths }),
  };
}

function payloadFor(operation: string, payload: unknown): Record<string, unknown> {
  assertPayloadKeys(operation, payload);
  return (payload ?? {}) as Record<string, unknown>;
}

/**
 * Record: validate the statement, PROVE ownership against the credential, resolve
 * the project root, and only then pin a branch selector to its tip. The session
 * store is never consulted.
 *
 * Q162 AC1 order matters: the proof is verified against the OWNER-NAMED selector
 * (the branch name the owner typed), so a proof issued for `--branch main` cannot
 * be replayed as `--commit <sha>`; the tip is resolved AFTER authorization, from
 * the one canonical root that also yields the projectID. Nothing is written when
 * the selector cannot be pinned.
 */
export function buildReviewConsentRecordOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadFor("reviewConsentRecord", req.payload);
    const labels = assertConsentLabels(payload.labels);
    const note = assertConsentNote(payload.note);
    const maxReviews = assertMaxReviews(payload.maxReviews);
    const selector = assertConsentCandidate(payload.candidate);
    const paths = assertConsentPaths(payload.paths);
    if (paths !== undefined) assertPathStatement(labels, maxReviews, selector);
    // Q196: chain consent must name one exact tree or (Q201) the permitted paths.
    const unbound =
      selector === undefined && paths === undefined ? labels.find((label) => !consentLabelNamesTree(label)) : undefined;
    if (unbound !== undefined) {
      throw new ValidationError(
        `label "${unbound}" must be <label>:<40-hex candidate tree id> (CONSENT_LABEL_TREE_REQUIRED)`,
      );
    }
    // S1: validate the budget and refuse a budget/candidate pair BEFORE the
    // owner proof and before any store write.
    if (maxReviews !== undefined && selector !== undefined) {
      throw new ValidationError(
        "maxReviews cannot fund a candidate-bound statement (CONSENT_MAX_REVIEWS_CANDIDATE_UNSUPPORTED)",
      );
    }
    assertOwnerProof(
      ctx.config.stateDir,
      "reviewConsentRecord",
      consentProofFields(payload.projectDir, labels, note, selector, maxReviews, paths),
      payload.ownerProof,
    );
    const { projectID, projectRoot } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    const { candidate, branchName } = await pinCandidateSelector(ctx, projectRoot, selector);
    // The owner confirmed one exact commit: a branch that moved since then is a different candidate.
    if (payload.expectedTip !== undefined && (candidate?.kind !== "commit" || candidate.sha !== payload.expectedTip)) {
      throw new StateError("the branch tip is not the commit the owner confirmed (CONSENT_TIP_CHANGED); record again");
    }
    return {
      projectID,
      records: reviewConsentRecord(ctx, projectID, {
        labels,
        note,
        candidate,
        ...(branchName === undefined ? {} : { branchName }),
        ...(maxReviews === undefined ? {} : { maxReviews }),
        ...(paths === undefined ? {} : { paths }),
        ...(payload.expectedDay === undefined ? {} : { expectedDay: payload.expectedDay }),
      }),
    };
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

/**
 * Revoke: same authorization order as record. A branch selector is re-resolved to
 * the CURRENT tip, so a branch that moved since recording resolves to a sha no
 * record carries and the revoke fails closed into the typed unknown-label refusal
 * rather than revoking a record the owner did not name. The pinned sha (as
 * `reviewConsentList` exposes it) always targets its exact record.
 */
export function buildReviewConsentRevokeOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadFor("reviewConsentRevoke", req.payload);
    const labels = assertConsentLabels(payload.labels);
    const note = assertConsentNote(payload.note);
    const selector = assertConsentCandidate(payload.candidate);
    assertOwnerProof(
      ctx.config.stateDir,
      "reviewConsentRevoke",
      consentProofFields(payload.projectDir, labels, note, selector),
      payload.ownerProof,
    );
    const { projectID, projectRoot } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    const { candidate } = await pinCandidateSelector(ctx, projectRoot, selector);
    return { projectID, records: reviewConsentRevoke(ctx, projectID, { labels, note, candidate }) };
  };
}
