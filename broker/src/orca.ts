/**
 * Orca report bridge (S1–S6): the broker's only contact with the Orca
 * orchestration CLI.
 *
 * A sandboxed worker has no shell, so it cannot run `orca orchestration`
 * itself. This module gives it exactly one narrow path back to the coordinator
 * that dispatched it:
 *
 * - ONE fixed absolute binary. The caller never names a program, a path, an
 *   environment, or a working directory.
 * - A fixed argv vector per message type. The caller cannot choose the
 *   recipient (`--from` is the terminal handle it already holds) and cannot add
 *   a flag: a field the type's argv does not carry is REJECTED, never dropped.
 * - A read-only liveness probe runs BEFORE the send. Only a dispatch the CLI
 *   reports as live for the supplied terminal handle may be reported for; when
 *   the probe cannot be made, the report is refused (S4).
 *
 * §30: argv vectors only. No shell string is ever built here.
 */
import { existsSync } from "node:fs";
import { StateError } from "./state.ts";
import {
  assertOrcaBody,
  assertOrcaDispatchId,
  assertOrcaOptions,
  assertOrcaOutcome,
  assertOrcaPhase,
  assertOrcaSubject,
  assertOrcaTaskId,
  assertOrcaTerminal,
  assertOrcaType,
  ValidationError,
  type OrcaReportType,
} from "./validation.ts";

/** The one Orca CLI this broker will ever run. Fixed; never caller-supplied. */
export const ORCA_BINARY = "/home/james/.config/orca/linux-orca-cli-shim/orca";

/** The caller cannot raise the blocking-ask wait: the broker fixes it. */
export const ORCA_ASK_TIMEOUT_MS = 60_000;

export const ORCA_PROBE_TIMEOUT_MS = 15_000;
export const ORCA_SEND_TIMEOUT_MS = 30_000;
export const ORCA_ASK_SPAWN_TIMEOUT_MS = ORCA_ASK_TIMEOUT_MS + 30_000;

export const ORCA_PROBE_MAX_OUTPUT_BYTES = 256 * 1024;
export const ORCA_SEND_MAX_OUTPUT_BYTES = 64 * 1024;

/** S1: only run the CLI when the fixed binary actually exists (fail closed). */
export function assertOrcaAvailable(binary: string = ORCA_BINARY): void {
  if (!existsSync(binary)) {
    throw new StateError(
      `orcaReport is unavailable: the fixed Orca CLI '${binary}' does not exist on this host`,
    );
  }
}

/**
 * Read-only dispatch liveness probe (S4). Fixed argv; the caller supplies only
 * the dispatch id it already holds. `worker-show` reads the dispatch, its
 * worker and its terminal and mutates nothing.
 */
export function buildOrcaDispatchProbeArgv(binary: string, dispatchId: string): string[] {
  return [binary, "orchestration", "worker-show", "--dispatch", dispatchId, "--json"];
}

export interface OrcaReportArgvInput {
  terminal: string;
  taskId: string;
  dispatchId: string;
  type: OrcaReportType;
  subject?: unknown;
  body?: unknown;
  outcome?: unknown;
  options?: unknown;
  phase?: unknown;
}

function refuseField(field: string, type: OrcaReportType): never {
  throw new ValidationError(`orcaReport type '${type}' does not accept '${field}'`);
}

/**
 * Build the exact send argv for one message type. Every field is validated here
 * (S3) and a field the type cannot carry is refused (S2), so a caller can never
 * turn a value into a flag, reach another recipient, or smuggle an extra flag.
 */
export function buildOrcaReportArgv(binary: string, input: OrcaReportArgvInput): string[] {
  assertOrcaTerminal(input.terminal);
  assertOrcaTaskId(input.taskId);
  assertOrcaDispatchId(input.dispatchId);
  const type = input.type;
  assertOrcaType(type);
  switch (type) {
    case "worker_done": {
      if (input.phase !== undefined) refuseField("phase", type);
      if (input.options !== undefined) refuseField("options", type);
      const subject = input.subject;
      const body = input.body;
      const outcome = input.outcome;
      assertOrcaSubject(subject);
      assertOrcaBody(body);
      assertOrcaOutcome(outcome);
      return [
        binary,
        "orchestration",
        "send",
        "--from",
        input.terminal,
        "--type",
        "worker_done",
        "--subject",
        subject,
        "--body",
        body,
        "--outcome",
        outcome,
        "--task-id",
        input.taskId,
        "--dispatch-id",
        input.dispatchId,
      ];
    }
    case "heartbeat": {
      if (input.outcome !== undefined) refuseField("outcome", type);
      if (input.options !== undefined) refuseField("options", type);
      if (input.body !== undefined) refuseField("body", type);
      const subject = input.subject;
      const phase = input.phase;
      assertOrcaSubject(subject);
      assertOrcaPhase(phase);
      return [
        binary,
        "orchestration",
        "send",
        "--from",
        input.terminal,
        "--type",
        "heartbeat",
        "--subject",
        subject,
        "--phase",
        phase,
        "--task-id",
        input.taskId,
        "--dispatch-id",
        input.dispatchId,
      ];
    }
    case "ask": {
      if (input.subject !== undefined) refuseField("subject", type);
      if (input.outcome !== undefined) refuseField("outcome", type);
      if (input.phase !== undefined) refuseField("phase", type);
      const question = input.body;
      assertOrcaBody(question);
      const options = assertOrcaOptions(input.options);
      return [
        binary,
        "orchestration",
        "ask",
        "--from",
        input.terminal,
        "--question",
        question,
        "--timeout-ms",
        String(ORCA_ASK_TIMEOUT_MS),
        ...(options.length > 0 ? ["--options", options.join(",")] : []),
        // Q171: broker-owned literal — the caller can never add or choose a flag.
        "--json",
      ];
    }
    default: {
      // Exhaustive over OrcaReportType; assertOrcaType already refused anything else.
      const unreachable: never = type;
      throw new ValidationError(`unsupported orcaReport type '${String(unreachable)}'`);
    }
  }
}

export interface OrcaExpectedDispatch {
  terminal: string;
  taskId: string;
  dispatchId: string;
}

/** Settlement fields a live dispatch must still carry, all present and null. */
const DISPATCH_SETTLEMENT_FIELDS = [
  "completedAt",
  "terminationReason",
  "capabilityRevokedAt",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Read one dispatch out of the `worker-show` probe reply (S4).
 *
 * Verified contract (installed Orca CLI, `orchestration worker-show --dispatch
 * <ctx_…> --json`):
 *
 *   { "ok": true,
 *     "result": { "dispatch": { "id": "ctx_…", "taskId": "task_…",
 *       "assigneeHandle": "term_…", "status": "dispatched",
 *       "completedAt": null, "terminationReason": null,
 *       "capabilityRevokedAt": null, … },
 *       "worker": …, "terminal": …, … } }
 *
 * A dispatch is accepted only when `ok` is true, `result.dispatch` is a plain
 * object naming the expected dispatch id, task id and terminal handle, its
 * status is exactly "dispatched", and all three settlement fields are present
 * and null. Everything else throws StateError naming the reason, so a report is
 * refused rather than sent on a guess.
 */
export function parseOrcaDispatchProbe(
  stdout: string,
  expected: OrcaExpectedDispatch,
): { status: "dispatched" } {
  let reply: unknown;
  try {
    reply = JSON.parse(stdout);
  } catch {
    throw new StateError("orcaReport refused: the dispatch liveness probe did not return JSON");
  }
  if (!isRecord(reply)) {
    throw new StateError(
      "orcaReport refused: the dispatch liveness probe did not return a JSON object",
    );
  }
  if (reply.ok !== true) {
    throw new StateError(
      "orcaReport refused: the dispatch liveness probe did not succeed (ok is not true)",
    );
  }
  const result = reply.result;
  if (!isRecord(result)) {
    throw new StateError(
      "orcaReport refused: the dispatch liveness probe returned no result object",
    );
  }
  const dispatch = result.dispatch;
  if (!isRecord(dispatch)) {
    throw new StateError(
      "orcaReport refused: the dispatch liveness probe returned no dispatch object",
    );
  }
  if (dispatch.id !== expected.dispatchId) {
    throw new StateError(
      `orcaReport refused: the dispatch liveness probe reported dispatch ${String(dispatch.id)} instead of ${expected.dispatchId}`,
    );
  }
  if (dispatch.taskId !== expected.taskId) {
    throw new StateError(
      `orcaReport refused: the dispatch liveness probe reported task ${String(dispatch.taskId)} instead of ${expected.taskId}`,
    );
  }
  if (dispatch.assigneeHandle !== expected.terminal) {
    throw new StateError(
      `orcaReport refused: the dispatch liveness probe reported assignee ${String(dispatch.assigneeHandle)} instead of terminal ${expected.terminal}`,
    );
  }
  if (dispatch.status === undefined) {
    throw new StateError(
      "orcaReport refused: the dispatch liveness probe did not report a status",
    );
  }
  if (dispatch.status !== "dispatched") {
    throw new StateError(
      `orcaReport refused: dispatch ${expected.dispatchId} is not live (status ${String(dispatch.status)})`,
    );
  }
  for (const field of DISPATCH_SETTLEMENT_FIELDS) {
    if (!(field in dispatch)) {
      throw new StateError(
        `orcaReport refused: the dispatch liveness probe did not report ${field}`,
      );
    }
    if (dispatch[field] !== null) {
      throw new StateError(
        `orcaReport refused: dispatch ${expected.dispatchId} is not live (${field} is ${JSON.stringify(dispatch[field])})`,
      );
    }
  }
  return { status: "dispatched" };
}

// ---------------------------------------------------------------------------
// Q171: typed `ask --json` receipt
// ---------------------------------------------------------------------------

/** The only two ask outcomes the typed receipt may carry. */
const ORCA_ASK_OUTCOMES = ["pending", "answered"] as const;

export type OrcaAskOutcome = (typeof ORCA_ASK_OUTCOMES)[number];

/** A strictly validated `ask --json` receipt. */
export interface OrcaAskReceipt {
  messageId: string;
  timedOut: boolean;
  answer: string | null;
  outcome: OrcaAskOutcome;
}

/**
 * Named refusal for an ask receipt the broker cannot trust. `buildOrcaReportOp`
 * maps it to an `unconfirmed` ask report; it never becomes an answer, and an
 * unexpected (non-named) throw still propagates as a bug.
 */
export class OrcaAskResultRefusal extends StateError {
  readonly reason: string;
  constructor(reason: string) {
    super(`orcaReport ask receipt refused: ${reason}`);
    this.name = "OrcaAskResultRefusal";
    this.reason = reason;
  }
}

/**
 * The real `ask --json` envelope. The shape comes from the Tier 2 producer
 * extraction because the sandbox worker cannot read `/opt/Orca` (the tree is
 * absent from its namespace) and the host path is outside the worker's
 * allowlist:
 *
 * - envelope `{ id, ok, result, _meta }`, printed as-is:
 *   `/opt/Orca/resources/app.asar.unpacked/out/cli/format.js:64-69` (called
 *   with `json` true by `/opt/Orca/resources/app.asar.unpacked/out/cli/handlers/orchestration/question-handler.js:46-48`);
 * - `_meta.runtimeId` is the only read `_meta` key:
 *   `/opt/Orca/resources/app.asar.unpacked/out/cli/runtime/client.js:111,184`;
 * - result base keys plus the `mutation` receipt and the answered
 *   `answerMessageId`: `/opt/Orca/resources/app.asar.unpacked/out/main/chunks/orcad-migration-source-retention-CC5d8zdU.js:2677` (`CX` adds
 *   `mutation`), `:2698` (pending/cancel shapes), `:2712`
 *   (`mutation { requestId, replayed }` applied; `answerAcknowledgement`
 *   validated), `:2715` (answered shape and compatibility construction);
 * - legacy compatibility fields consumed by the CLI:
 *   `/opt/Orca/resources/app.asar.unpacked/out/cli/handlers/orchestration/question-handler.js:49-68`;
 * - cancellation / connection-loss / legacy exit handling:
 *   `/opt/Orca/resources/app.asar.unpacked/out/cli/handlers/orchestration/question-handler.js:56-59,69-101`.
 *
 * The producer NEVER emits a wire `outcome`; the broker derives it.
 */
const ASK_ENVELOPE_KEYS = ["id", "ok", "result", "_meta"] as const;
/** `_meta` carries exactly one verified key; there is no inert metadata escape. */
const ASK_META_KEYS = ["runtimeId"] as const;
/** Keys every producer `result` carries (pending and answered). */
const ASK_RESULT_BASE_KEYS = [
  "answer",
  "cancelled",
  "connectionLost",
  "messageId",
  "mutation",
  "threadId",
  "timeoutMs",
  "timedOut",
] as const;
/** The mutation receipt `CX` adds to every ask result (chunk :2677, :2712). */
const ASK_MUTATION_KEYS = ["requestId", "replayed"] as const;
/** The answered shape adds exactly this key. */
const ASK_RESULT_ANSWERED_KEYS = ["answerMessageId"] as const;
/** Optional compatibility object; only the exact ask variant is accepted. */
const ASK_RESULT_LEGACY_KEY = "legacyCompatibility";
/** The ask `legacyCompatibility` variant is EXACT (chunk :2715). */
const ASK_LEGACY_KEYS = [
  "answerAcknowledgement",
  "replayed",
  "resumeCommand",
  "resumeRequired",
] as const;
/** The acknowledgement object is EXACT (chunk :2712; question-handler.js:61-68). */
const ASK_ANSWER_ACK_KEYS = ["answerMessageId", "questionId"] as const;
const ASK_RESULT_ALLOWED_KEYS = [
  ...ASK_RESULT_BASE_KEYS,
  ...ASK_RESULT_ANSWERED_KEYS,
  ASK_RESULT_LEGACY_KEY,
] as const;
const ASK_ENVELOPE_ID_MAX = 256;
const ASK_INERT_STRING_MAX = 512;
const ASK_TIMEOUT_MS_MAX = 86_400_000;
/** Bounded identity: no control characters or log-injection material. */
const ASK_MESSAGE_ID_RE = /^[A-Za-z0-9._-]+$/;
/** `$` also matches before a trailing line terminator; reject those explicitly. */
const ASK_LINE_TERMINATOR_RE = /[\r\n\u2028\u2029]/;

function isAskMessageId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    ASK_MESSAGE_ID_RE.test(value) &&
    !ASK_LINE_TERMINATOR_RE.test(value)
  );
}

/** The RPC envelope id alphabet is not verified read-only; bound it instead. */
function isBoundedEnvelopeId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= ASK_ENVELOPE_ID_MAX &&
    /^[\x21-\x7e]+$/.test(value)
  );
}

/** Exact, explicit key-set allowlist (default deny; prototype-pollution safe). */
function assertExactKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new OrcaAskResultRefusal(`unexpected ${where} key '${key}'`);
    }
  }
  for (const key of allowed) {
    if (!Object.hasOwn(record, key)) {
      throw new OrcaAskResultRefusal(`missing ${where} key '${key}'`);
    }
  }
}

function assertAllowedKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new OrcaAskResultRefusal(`unexpected ${where} key '${key}'`);
    }
  }
}

function assertPresentKeys(
  record: Record<string, unknown>,
  required: readonly string[],
  where: string,
): void {
  for (const key of required) {
    if (!Object.hasOwn(record, key)) {
      throw new OrcaAskResultRefusal(`missing ${where} key '${key}'`);
    }
  }
}

/** A bounded printable-ASCII wire string: identity or command text, never prose. */
function isBoundedWireString(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    /^[\x20-\x7e]+$/.test(value) &&
    !ASK_LINE_TERMINATOR_RE.test(value)
  );
}

/**
 * `_meta` is EXACT: `{ runtimeId }` and nothing else. The producer extraction
 * verifies `runtimeId` (`cli/runtime/client.js:111,184`); any additional key is
 * an unverified shape, so it is refused rather than treated as inert metadata.
 */
function assertAskMeta(meta: unknown): void {
  if (!isRecord(meta)) {
    throw new OrcaAskResultRefusal("_meta is not a JSON object");
  }
  assertExactKeys(meta, ASK_META_KEYS, "_meta");
  if (!isBoundedEnvelopeId(meta.runtimeId)) {
    throw new OrcaAskResultRefusal("invalid _meta.runtimeId");
  }
}

/**
 * The mutation receipt every ask result carries: exactly
 * `{ requestId, replayed }` (chunk :2677 adds it, :2712 applies it).
 */
function parseMutation(value: unknown): void {
  if (!isRecord(value)) {
    throw new OrcaAskResultRefusal("result.mutation is not a JSON object");
  }
  assertExactKeys(value, ASK_MUTATION_KEYS, "result.mutation");
  if (!isBoundedWireString(value.requestId, ASK_INERT_STRING_MAX)) {
    throw new OrcaAskResultRefusal("invalid result.mutation.requestId");
  }
  if (typeof value.replayed !== "boolean") {
    throw new OrcaAskResultRefusal("result.mutation.replayed is not a boolean");
  }
}

/** The acknowledgement echoed on `orchestration.check` (chunk :2712). */
function parseAnswerAcknowledgement(value: unknown): void {
  if (!isRecord(value)) {
    throw new OrcaAskResultRefusal("answerAcknowledgement is not a JSON object");
  }
  assertExactKeys(value, ASK_ANSWER_ACK_KEYS, "answerAcknowledgement");
  if (!isBoundedWireString(value.questionId, ASK_INERT_STRING_MAX)) {
    throw new OrcaAskResultRefusal("invalid answerAcknowledgement.questionId");
  }
  if (!isBoundedWireString(value.answerMessageId, ASK_INERT_STRING_MAX)) {
    throw new OrcaAskResultRefusal("invalid answerAcknowledgement.answerMessageId");
  }
}

/**
 * The ask `legacyCompatibility` variant is EXACT:
 * `{ resumeRequired, resumeCommand, replayed, answerAcknowledgement }`
 * (chunk :2715; read by `question-handler.js:49-52,61-68`). Any other key, a
 * missing key, or a check-only variant (`recovery`, `readOnly`,
 * `ackMessageIds`, `currentDelivery`) is an unverified shape and is refused.
 */
function parseLegacyCompatibility(value: unknown): { resumeRequired: boolean } {
  if (!isRecord(value)) {
    throw new OrcaAskResultRefusal("legacyCompatibility is not a JSON object");
  }
  assertExactKeys(value, ASK_LEGACY_KEYS, "legacyCompatibility");
  const resumeRequired = value.resumeRequired;
  if (typeof resumeRequired !== "boolean") {
    throw new OrcaAskResultRefusal("legacyCompatibility.resumeRequired is not a boolean");
  }
  if (!isBoundedWireString(value.resumeCommand, ASK_INERT_STRING_MAX)) {
    throw new OrcaAskResultRefusal("invalid legacyCompatibility.resumeCommand");
  }
  if (typeof value.replayed !== "boolean") {
    throw new OrcaAskResultRefusal("legacyCompatibility.replayed is not a boolean");
  }
  parseAnswerAcknowledgement(value.answerAcknowledgement);
  return { resumeRequired };
}

/**
 * Parse one bounded, COMPLETE `orca orchestration ask --json` stdout into a
 * typed receipt (Q171). The caller passes the RAW captured stdout (bounded by
 * the spawn capture cap) BEFORE any presentation truncation/redaction, and
 * only stdout: stderr prose is never evidence and an embedded resume command
 * is never executed.
 *
 * Accepted shape is the REAL producer envelope (see the key-set comment above):
 *
 *   { "id": "…", "ok": true,
 *     "result": { "answer": <string|null>, "messageId": "msg_…",
 *                 "threadId": "thr_…", "timedOut": <bool>,
 *                 "cancelled": <bool>, "connectionLost": <bool>,
 *                 "timeoutMs": <int>,
 *                 "mutation": { "requestId": "…", "replayed": <bool> } },
 *     "_meta": { "runtimeId": "…" } }
 *
 * An answered result additionally carries `answerMessageId` (a string answer,
 * `""` included, and `timedOut: false`); `pending` is `timedOut: true` with
 * `answer: null`. The optional `legacyCompatibility` object is the exact ask
 * variant `{ resumeRequired, resumeCommand, replayed, answerAcknowledgement }`
 * with `answerAcknowledgement` exactly `{ questionId, answerMessageId }`.
 * There is NO wire `outcome`: the broker derives `outcome` from those fields.
 * `cancelled: true`, `connectionLost: true`,
 * `legacyCompatibility.resumeRequired: true`, any unknown/missing key at any
 * level, an unknown value type, an incoherent deadline/answer, or a
 * non-object envelope/result/_meta/mutation is a named `OrcaAskResultRefusal`.
 * `JSON.parse` is last-wins on duplicate keys; the producer is the
 * broker-owned CLI, and duplicates are not a caller channel.
 */
export function parseOrcaAskResult(stdout: string): OrcaAskReceipt {
  let reply: unknown;
  try {
    reply = JSON.parse(stdout);
  } catch {
    throw new OrcaAskResultRefusal("non-JSON stdout");
  }
  if (!isRecord(reply)) {
    throw new OrcaAskResultRefusal("stdout is not a JSON object");
  }
  assertExactKeys(reply, ASK_ENVELOPE_KEYS, "top-level");
  if (!isBoundedEnvelopeId(reply.id)) {
    throw new OrcaAskResultRefusal("invalid envelope id");
  }
  if (reply.ok !== true) {
    throw new OrcaAskResultRefusal("ok is not true");
  }
  const result = reply.result;
  if (!isRecord(result)) {
    throw new OrcaAskResultRefusal("result is not a JSON object");
  }
  assertAskMeta(reply._meta);
  assertAllowedKeys(result, ASK_RESULT_ALLOWED_KEYS, "result");
  assertPresentKeys(result, ASK_RESULT_BASE_KEYS, "result");

  const messageId = result.messageId;
  if (!isAskMessageId(messageId)) {
    throw new OrcaAskResultRefusal("invalid messageId");
  }
  const threadId = result.threadId;
  if (!isAskMessageId(threadId)) {
    throw new OrcaAskResultRefusal("invalid threadId");
  }
  parseMutation(result.mutation);
  const timedOut = result.timedOut;
  if (typeof timedOut !== "boolean") {
    throw new OrcaAskResultRefusal("timedOut is not a boolean");
  }
  const cancelled = result.cancelled;
  if (typeof cancelled !== "boolean") {
    throw new OrcaAskResultRefusal("cancelled is not a boolean");
  }
  const connectionLost = result.connectionLost;
  if (typeof connectionLost !== "boolean") {
    throw new OrcaAskResultRefusal("connectionLost is not a boolean");
  }
  const timeoutMs = result.timeoutMs;
  if (
    typeof timeoutMs !== "number" ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 0 ||
    timeoutMs > ASK_TIMEOUT_MS_MAX
  ) {
    throw new OrcaAskResultRefusal("invalid timeoutMs");
  }
  const answer = result.answer;
  if (answer !== null && typeof answer !== "string") {
    throw new OrcaAskResultRefusal("answer is neither a string nor null");
  }
  if (Object.hasOwn(result, "answerMessageId") && !isAskMessageId(result.answerMessageId)) {
    throw new OrcaAskResultRefusal("invalid answerMessageId");
  }
  const legacy = Object.hasOwn(result, ASK_RESULT_LEGACY_KEY)
    ? parseLegacyCompatibility(result[ASK_RESULT_LEGACY_KEY])
    : { resumeRequired: false };

  // Terminal shapes can never be `awaiting_reply` or `answered`.
  if (cancelled) {
    throw new OrcaAskResultRefusal("the ask was cancelled");
  }
  if (connectionLost) {
    throw new OrcaAskResultRefusal("the ask connection was lost");
  }
  if (legacy.resumeRequired) {
    throw new OrcaAskResultRefusal("legacy resume is required");
  }

  // Derive the internal outcome from the deadline/answer, never from the wire.
  if (timedOut) {
    if (answer !== null) {
      throw new OrcaAskResultRefusal("pending receipt carrying an answer");
    }
    if (Object.hasOwn(result, "answerMessageId")) {
      throw new OrcaAskResultRefusal("pending receipt carrying answerMessageId");
    }
    return { messageId, timedOut, answer: null, outcome: "pending" };
  }
  if (typeof answer !== "string") {
    throw new OrcaAskResultRefusal("receipt without an answer");
  }
  if (!Object.hasOwn(result, "answerMessageId")) {
    throw new OrcaAskResultRefusal("answered receipt without answerMessageId");
  }
  return { messageId, timedOut, answer, outcome: "answered" };
}
