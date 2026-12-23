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
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { StateError } from "./state.ts";
import type { SpawnFn, SpawnResult } from "./msb.ts";
import {
  CodexReviewError,
  ORCA_DISPATCH_ID_RE,
  ORCA_OUTCOMES,
  ORCA_TASK_ID_RE,
  ORCA_TERMINAL_RE,
  type OrcaOutcome,
} from "./validation.ts";
import {
  assertOrcaBody,
  assertOrcaDispatchId,
  assertOrcaMessageId,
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

/** Q111: `--resume` always waits this long, so a read_reply keeps it short. */
export const ORCA_READ_REPLY_TIMEOUT_MS = 1_000;

/** Q111: how many of the newest Run messages the question lookup reads. */
export const ORCA_QUESTION_LOOKUP_LIMIT = 300;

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
 * worker and its terminal and mutates nothing. `--full` is required: since Orca
 * CLI 1.4.273 the default reply is a concise view without `result.dispatch`.
 */
export function buildOrcaDispatchProbeArgv(binary: string, dispatchId: string): string[] {
  return [binary, "orchestration", "worker-show", "--dispatch", dispatchId, "--full", "--json"];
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
  messageId?: unknown;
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
  if (type !== "read_reply" && input.messageId !== undefined) refuseField("messageId", type);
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
        // Q171: broker-owned literals — the caller can never add or choose a flag.
        // Q111: since Orca CLI 1.4.273 the default reply is a concise view
        // without `id`, `_meta` and `mutation`; `--full` prints the envelope.
        "--full",
        "--json",
      ];
    }
    case "read_reply": {
      if (input.subject !== undefined) refuseField("subject", type);
      if (input.body !== undefined) refuseField("body", type);
      if (input.outcome !== undefined) refuseField("outcome", type);
      if (input.options !== undefined) refuseField("options", type);
      if (input.phase !== undefined) refuseField("phase", type);
      const messageId = input.messageId;
      assertOrcaMessageId(messageId);
      return [
        binary,
        "orchestration",
        "ask",
        "--from",
        input.terminal,
        "--resume",
        messageId,
        "--timeout-ms",
        String(ORCA_READ_REPLY_TIMEOUT_MS),
        "--full",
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
 * <ctx_…> --full --json`):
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
): { status: "dispatched"; runId?: unknown } {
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
  // Not checked here: only read_reply needs the run id, and its builder checks it.
  return { status: "dispatched", runId: dispatch.runId };
}

/**
 * Q111: the read-only lookup of the question before a resume. Orca proves only
 * that the question belongs to the terminal, and a terminal can be reused, so
 * an answer to a settled dispatch could be read for the live one.
 */
export function buildOrcaQuestionLookupArgv(binary: string, runId: unknown): string[] {
  if (typeof runId !== "string" || !ORCA_RUN_ID_RE.test(runId)) {
    throw new StateError("orcaReport refused: the dispatch liveness probe reported no valid run id");
  }
  return [
    binary, "orchestration", "inbox", "--run", runId,
    "--limit", String(ORCA_QUESTION_LOOKUP_LIMIT), "--json",
  ];
}

/** Q111: refuse unless `messageId` is one question that `dispatchId` itself asked. */
export function assertOrcaQuestionOwner(
  stdout: string,
  expected: { messageId: string; dispatchId: string },
): void {
  let reply: unknown;
  try {
    reply = JSON.parse(stdout);
  } catch {
    reply = undefined;
  }
  const result = isRecord(reply) && reply.ok === true ? reply.result : undefined;
  const messages = isRecord(result) ? result.messages : undefined;
  if (!Array.isArray(messages)) {
    throw new StateError("orcaReport refused: the question lookup did not return a message list");
  }
  const found = messages.filter((row) => isRecord(row) && row.id === expected.messageId);
  if (found.length !== 1) {
    throw new StateError(
      `orcaReport refused: the question lookup found ${found.length} messages with id ${expected.messageId} in the newest ${ORCA_QUESTION_LOOKUP_LIMIT} of the Run`,
    );
  }
  const row = found[0] as Record<string, unknown>;
  if (
    row.type !== "question" ||
    row.from !== expected.dispatchId ||
    !isRecord(row.payload) ||
    row.payload.dispatchId !== expected.dispatchId
  ) {
    throw new StateError(
      `orcaReport refused: message ${expected.messageId} is not a question of dispatch ${expected.dispatchId}`,
    );
  }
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
/**
 * Q111: a new question returns at once (captured live 2026-12-22, Orca CLI
 * 1.4.273). EXACT: no deadline, no answer id, no compatibility object.
 */
const ASK_RESULT_AT_ONCE_KEYS = [
  "answer",
  "cancelled",
  "connectionLost",
  "messageId",
  "mutation",
  "next",
  "pending",
  "threadId",
  "timedOut",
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
 * Q111: a new question returns at once with `pending: true`, `next` and no
 * `timeoutMs` (`timedOut: false`, `answer: null`); that key set is exact.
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
  const atOnce = Object.hasOwn(result, "pending");
  if (atOnce) {
    assertExactKeys(result, ASK_RESULT_AT_ONCE_KEYS, "result");
    if (result.pending !== true) {
      throw new OrcaAskResultRefusal("pending is not true");
    }
    // Inert text for a CLI user: bounded here, never returned as an instruction.
    if (!isBoundedWireString(result.next, ASK_INERT_STRING_MAX)) {
      throw new OrcaAskResultRefusal("invalid next");
    }
  } else {
    assertAllowedKeys(result, ASK_RESULT_ALLOWED_KEYS, "result");
    assertPresentKeys(result, ASK_RESULT_BASE_KEYS, "result");
  }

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
    !atOnce &&
    (typeof timeoutMs !== "number" ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs < 0 ||
      timeoutMs > ASK_TIMEOUT_MS_MAX)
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

  if (atOnce) {
    if (timedOut) {
      throw new OrcaAskResultRefusal("at-once receipt carrying a deadline");
    }
    if (answer !== null) {
      throw new OrcaAskResultRefusal("pending receipt carrying an answer");
    }
    return { messageId, timedOut, answer: null, outcome: "pending" };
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

// ---------------------------------------------------------------------------
// Q195 U4 (S12/S13/S14/S19): Run-bound Codex review helpers.
//
// Everything below is additive. The report bridge above is unchanged. Every
// refusal is a CodexReviewError whose message is the fixed code alone, except
// `codex_review_verdict_invalid`, which also carries the broker-observed
// dispatch id. No raw stdout, stderr, path or record content is ever echoed.
// ---------------------------------------------------------------------------

/** `run_` plus exactly 12 lowercase hex characters (U0 capture). */
export const ORCA_RUN_ID_RE = /^run_[0-9a-f]{12}$/;

export const ORCA_CODEX_START_TIMEOUT_MS = 120_000;
export const ORCA_CODEX_START_MAX_OUTPUT_BYTES = 64 * 1024;

const CODEX_WORKSPACE_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODEX_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,127}$/;
const CODEX_HEAD_RE = /^[0-9a-f]{40}$/;
const CODEX_BRIEF_MAX_BYTES = 65_536;
const CODEX_CURSOR_MAX_BYTES = 4096;
const CODEX_CURSOR_RE = /^[^\u0000-\u001F\u007F-\u009F\u2028\u2029]+$/;

export const ORCA_CODEX_WORKER_LIST_MAX_PAGES = 20;

type CodexReviewCode =
  | "codex_review_run_refused"
  | "codex_review_launch_failed"
  | "codex_review_verdict_invalid"
  | "codex_review_timed_out";

function refuseCode(code: CodexReviewCode, dispatchId?: string): never {
  const error = new CodexReviewError(code);
  if (code === "codex_review_verdict_invalid" && dispatchId !== undefined) {
    error.message = `${code}: ${dispatchId}`;
  }
  throw error;
}

function assertCodeRunId(
  value: unknown,
  code: CodexReviewCode = "codex_review_launch_failed",
): string {
  if (typeof value !== "string" || !ORCA_RUN_ID_RE.test(value)) refuseCode(code);
  return value;
}

function assertCodeRoot(
  value: unknown,
  code: CodexReviewCode = "codex_review_launch_failed",
  canonical = false,
): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    !isAbsolute(value) ||
    value.includes("\u0000")
  ) {
    refuseCode(code);
  }
  if (!canonical) return value;
  try {
    return realpathSync(value);
  } catch {
    refuseCode(code);
  }
}

function assertCodeHead(value: unknown, code: CodexReviewCode): string {
  if (typeof value !== "string" || !CODEX_HEAD_RE.test(value)) refuseCode(code);
  return value;
}

function assertCodeBrief(value: unknown, code: CodexReviewCode): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.includes("\u0000") ||
    Buffer.byteLength(value, "utf8") > CODEX_BRIEF_MAX_BYTES
  ) {
    refuseCode(code);
  }
  return value;
}

function assertCodeEffortFlags(value: unknown, code: CodexReviewCode): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length === 0) {
    if (!Array.isArray(value)) refuseCode(code);
    return [];
  }
  if (value.length !== 4 || value[0] !== "--model" || value[2] !== "--effort") refuseCode(code);
  const model = value[1];
  const effort = value[3];
  if (typeof model !== "string" || !CODEX_MODEL_RE.test(model)) refuseCode(code);
  if (effort !== "low" && effort !== "high") refuseCode(code);
  return ["--model", model, "--effort", effort];
}

/** Every spawn integrity flag must be clean before stdout can be evidence. */
function codeStdout(
  result: SpawnResult,
  code: CodexReviewCode,
  dispatchId?: string,
): string {
  if (
    result.status !== 0 ||
    result.timedOut ||
    result.outputTruncated === true ||
    result.stderrTruncated === true ||
    result.stdoutLossy === true
  ) {
    refuseCode(code, dispatchId);
  }
  return result.stdout;
}

// -- S12: read-only Run and worktree probes ----------------------------------

export function buildOrcaCodexReviewRunShowArgv(binary: string, runId: string): string[] {
  return [binary, "orchestration", "run-show", "--id", runId, "--json"];
}

export function buildOrcaCodexReviewWorkerListArgv(
  binary: string,
  runId: string,
  cursor?: string,
): string[] {
  return [
    binary,
    "orchestration",
    "worker-list",
    "--run",
    runId,
    ...(cursor === undefined ? [] : ["--cursor", cursor]),
    "--json",
  ];
}

export function parseOrcaCodexReviewRunShow(stdout: string, runId: string): { runId: string } {
  const code: CodexReviewCode = "codex_review_run_refused";
  let reply: unknown = undefined;
  try {
    reply = JSON.parse(stdout);
  } catch {
    refuseCode(code);
  }
  if (!isRecord(reply) || reply.ok !== true || !isRecord(reply.result)) refuseCode(code);
  if (!ORCA_RUN_ID_RE.test(runId)) refuseCode(code);
  const result = reply.result;
  let found: string | undefined = undefined;
  if (Object.hasOwn(result, "runId")) {
    const id = result.runId;
    if (typeof id !== "string" || !ORCA_RUN_ID_RE.test(id) || id !== runId) refuseCode(code);
    found = id;
  }
  if (Object.hasOwn(result, "run")) {
    const run = result.run;
    if (!isRecord(run)) refuseCode(code);
    const id = run.id;
    if (typeof id !== "string" || !ORCA_RUN_ID_RE.test(id) || id !== runId) refuseCode(code);
    if (found !== undefined && found !== id) refuseCode(code);
    found = id;
  }
  if (found === undefined) refuseCode(code);
  return { runId };
}

function parseCodexWorkspacePath(value: unknown, code: CodexReviewCode): string {
  if (typeof value !== "string") refuseCode(code);
  const marker = value.indexOf("::");
  if (marker < 0) refuseCode(code);
  const uuid = value.slice(0, marker);
  const path = value.slice(marker + 2);
  if (!CODEX_WORKSPACE_UUID_RE.test(uuid) || !isAbsolute(path) || path.includes("\u0000")) {
    refuseCode(code);
  }
  return path;
}

export interface OrcaCodexReviewLiveDispatch {
  dispatchId: string;
  taskId: string;
  terminal: string;
}

export interface OrcaCodexReviewWorkerListPage {
  dispatch?: OrcaCodexReviewLiveDispatch;
  nextCursor?: string;
}

/**
 * Every worker entry must keep the captured shape and stay inside this Run.
 * Only an entry that is not live can have no workspace.
 * One live OpenCode entry with an open dispatch must use this worktree: Orca lets
 * only such a worker (or the coordinator) start another worker (Q207). The
 * cursor is validated before the page is returned so no later page is driven by
 * a malformed value.
 */
export function parseOrcaCodexReviewWorkerList(
  stdout: string,
  projectRoot: string,
  runId: string,
): OrcaCodexReviewWorkerListPage {
  const code: CodexReviewCode = "codex_review_run_refused";
  let reply: unknown = undefined;
  try {
    reply = JSON.parse(stdout);
  } catch {
    refuseCode(code);
  }
  if (!isRecord(reply) || reply.ok !== true || !isRecord(reply.result)) refuseCode(code);
  const scope = reply.result.scope;
  if (!isRecord(scope) || scope.run !== runId) refuseCode(code);
  const workers = reply.result.workers;
  if (!Array.isArray(workers)) refuseCode(code);
  let dispatch: OrcaCodexReviewLiveDispatch | undefined = undefined;
  for (const worker of workers) {
    if (!isRecord(worker)) refuseCode(code);
    for (const field of ["dispatchId", "taskId", "state", "liveness"]) {
      if (typeof worker[field] !== "string") refuseCode(code);
    }
    const dispatchId = worker.dispatchId as string;
    const taskId = worker.taskId as string;
    if (!ORCA_DISPATCH_ID_RE.test(dispatchId) || !ORCA_TASK_ID_RE.test(taskId)) {
      refuseCode(code);
    }
    for (const field of ["runId", "run_id"]) {
      if (Object.hasOwn(worker, field)) {
        const named = worker[field];
        if (typeof named !== "string" || named !== runId) refuseCode(code);
      }
    }
    // Q206: a dispatch abandoned before its launch has no workspace. It is never the live dispatch.
    if (!Object.hasOwn(worker, "workspace") && worker.liveness !== "live") continue;
    const path = parseCodexWorkspacePath(worker.workspace, code);
    if (
      dispatch === undefined &&
      worker.liveness === "live" &&
      worker.outcome === "in_progress" &&
      path === projectRoot &&
      typeof worker.agent === "string" &&
      worker.agent.split("/")[0] === "opencode2" &&
      typeof worker.terminal === "string" &&
      ORCA_TERMINAL_RE.test(worker.terminal)
    ) {
      dispatch = { dispatchId, taskId, terminal: worker.terminal };
    }
  }
  const rawCursor = reply.result.nextCursor;
  let nextCursor: string | undefined = undefined;
  if (rawCursor !== undefined) {
    if (
      typeof rawCursor !== "string" ||
      rawCursor.length === 0 ||
      Buffer.byteLength(rawCursor, "utf8") > CODEX_CURSOR_MAX_BYTES ||
      !CODEX_CURSOR_RE.test(rawCursor)
    ) {
      refuseCode(code);
    }
    nextCursor = rawCursor;
  }
  return { dispatch, nextCursor };
}

export async function verifyOrcaCodexReviewRun(
  spawn: SpawnFn,
  input: { runId: unknown; projectRoot: unknown },
  binary: string = ORCA_BINARY,
): Promise<{ runId: string; terminal: string }> {
  const code: CodexReviewCode = "codex_review_run_refused";
  const runId = assertCodeRunId(input.runId, code);
  const projectRoot = assertCodeRoot(input.projectRoot, code, true);
  // S19: a missing binary is a launch failure, not a Run-probe refusal.
  if (!existsSync(binary)) refuseCode("codex_review_launch_failed");
  const probeOpts = {
    timeoutMs: ORCA_PROBE_TIMEOUT_MS,
    maxOutputBytes: ORCA_PROBE_MAX_OUTPUT_BYTES,
  };
  let show!: SpawnResult;
  try {
    show = await spawn(buildOrcaCodexReviewRunShowArgv(binary, runId), probeOpts);
  } catch {
    refuseCode(code);
  }
  parseOrcaCodexReviewRunShow(codeStdout(show, code), runId);
  let cursor: string | undefined = undefined;
  for (let page = 0; page < ORCA_CODEX_WORKER_LIST_MAX_PAGES; page++) {
    let list!: SpawnResult;
    try {
      list = await spawn(buildOrcaCodexReviewWorkerListArgv(binary, runId, cursor), probeOpts);
    } catch {
      refuseCode(code);
    }
    const parsed = parseOrcaCodexReviewWorkerList(codeStdout(list, code), projectRoot, runId);
    if (parsed.dispatch !== undefined) return { runId, terminal: parsed.dispatch.terminal };
    if (parsed.nextCursor === undefined) refuseCode(code);
    cursor = parsed.nextCursor;
  }
  refuseCode(code);
}

// -- S13: one fixed worker-start, one strict receipt -------------------------

export interface OrcaCodexReviewStartInput {
  runId: unknown;
  projectRoot: unknown;
  headCommit: unknown;
  /** Terminal of the live master, only from the verified Run list. Never a caller value. */
  fromTerminal: unknown;
  brief: unknown;
  effortFlags?: unknown;
}

export interface OrcaCodexReviewReceipt {
  dispatchId: string;
  taskId: string;
  runId: string;
}

export function buildOrcaCodexReviewStartArgv(
  binary: string,
  input: OrcaCodexReviewStartInput,
): string[] {
  const code: CodexReviewCode = "codex_review_launch_failed";
  const runId = assertCodeRunId(input.runId, code);
  const projectRoot = assertCodeRoot(input.projectRoot, code);
  const headCommit = assertCodeHead(input.headCommit, code);
  const brief = assertCodeBrief(input.brief, code);
  const effortFlags = assertCodeEffortFlags(input.effortFlags, code);
  const fromTerminal = input.fromTerminal;
  if (typeof fromTerminal !== "string" || !ORCA_TERMINAL_RE.test(fromTerminal)) refuseCode(code);
  return [
    binary,
    "orchestration",
    "worker-start",
    "--worktree",
    `path:${projectRoot}`,
    "--agent",
    "codex",
    "--run",
    runId,
    "--from",
    fromTerminal,
    "--task-title",
    `Q195 Codex review ${headCommit.slice(0, 7)}`,
    "--spec",
    brief,
    ...effortFlags,
    "--json",
  ];
}

export function parseOrcaCodexReviewStartReceipt(
  stdout: string,
  runId: string,
  projectRoot: string,
): OrcaCodexReviewReceipt {
  const code: CodexReviewCode = "codex_review_launch_failed";
  let reply: unknown = undefined;
  try {
    reply = JSON.parse(stdout);
  } catch {
    refuseCode(code);
  }
  if (!isRecord(reply) || reply.ok !== true || !isRecord(reply.result)) refuseCode(code);
  const result = reply.result;
  if (
    typeof result.runId !== "string" ||
    !ORCA_RUN_ID_RE.test(result.runId) ||
    result.runId !== runId ||
    typeof result.dispatchId !== "string" ||
    !ORCA_DISPATCH_ID_RE.test(result.dispatchId) ||
    typeof result.taskId !== "string" ||
    !ORCA_TASK_ID_RE.test(result.taskId) ||
    result.state !== "ready" ||
    result.agent !== "codex"
  ) {
    refuseCode(code);
  }
  if (parseCodexWorkspacePath(result.workspace, code) !== projectRoot) refuseCode(code);
  return {
    dispatchId: result.dispatchId as string,
    taskId: result.taskId as string,
    runId: result.runId as string,
  };
}

export async function startOrcaCodexReview(
  spawn: SpawnFn,
  input: OrcaCodexReviewStartInput,
  binary: string = ORCA_BINARY,
): Promise<OrcaCodexReviewReceipt> {
  const code: CodexReviewCode = "codex_review_launch_failed";
  const argv = buildOrcaCodexReviewStartArgv(binary, input);
  if (!existsSync(binary)) refuseCode(code);
  let result!: SpawnResult;
  try {
    result = await spawn(argv, {
      timeoutMs: ORCA_CODEX_START_TIMEOUT_MS,
      maxOutputBytes: ORCA_CODEX_START_MAX_OUTPUT_BYTES,
    });
  } catch {
    refuseCode(code);
  }
  if (result.timedOut === true) refuseCode("codex_review_timed_out");
  return parseOrcaCodexReviewStartReceipt(
    codeStdout(result, code),
    String(input.runId),
    String(input.projectRoot),
  );
}

// -- S14: settled dispatch and its one bound read path -----------------------

/**
 * No `--full` here, unlike the S4 liveness probe: the settlement parser reads
 * the concise view (`result.dispatchId`, `result.state`, `result.stage`).
 */
export function buildOrcaCodexReviewSettleArgv(binary: string, dispatchId: string): string[] {
  return [binary, "orchestration", "worker-show", "--dispatch", dispatchId, "--json"];
}

export function buildOrcaCodexReviewInboxArgv(binary: string, runId: string): string[] {
  return [binary, "orchestration", "inbox", "--run", runId, "--full", "--json"];
}

export interface OrcaCodexReviewSettlement extends OrcaCodexReviewReceipt {
  state: "succeeded";
}

export function parseOrcaCodexReviewSettlement(
  stdout: string,
  expected: OrcaCodexReviewReceipt,
): OrcaCodexReviewSettlement {
  const code: CodexReviewCode = "codex_review_verdict_invalid";
  const id = expected.dispatchId;
  let reply: unknown = undefined;
  try {
    reply = JSON.parse(stdout);
  } catch {
    refuseCode(code, id);
  }
  if (!isRecord(reply) || reply.ok !== true || !isRecord(reply.result)) refuseCode(code, id);
  const result = reply.result;
  if (
    typeof result.dispatchId !== "string" ||
    !ORCA_DISPATCH_ID_RE.test(result.dispatchId) ||
    result.dispatchId !== expected.dispatchId ||
    typeof result.taskId !== "string" ||
    !ORCA_TASK_ID_RE.test(result.taskId) ||
    result.taskId !== expected.taskId ||
    typeof result.runId !== "string" ||
    !ORCA_RUN_ID_RE.test(result.runId) ||
    result.runId !== expected.runId ||
    result.state !== "succeeded" ||
    result.stage !== "settled"
  ) {
    refuseCode(code, id);
  }
  return {
    dispatchId: result.dispatchId as string,
    taskId: result.taskId as string,
    runId: result.runId as string,
    state: "succeeded",
  };
}

export interface OrcaCodexReviewBoundReport {
  messageId: string;
  body: string;
  outcome: OrcaOutcome;
}

/**
 * Parse the captured Run-inbox envelope. Every message keeps the known shape;
 * messages outside this dispatch/task/Run are ignored, never promoted. The
 * body is returned raw, before any display cap or redaction.
 */
export function parseOrcaCodexReviewInbox(
  stdout: string,
  expected: OrcaCodexReviewReceipt,
  settledState: "succeeded",
): OrcaCodexReviewBoundReport[] {
  const code: CodexReviewCode = "codex_review_verdict_invalid";
  const id = expected.dispatchId;
  let reply: unknown = undefined;
  try {
    reply = JSON.parse(stdout);
  } catch {
    refuseCode(code, id);
  }
  if (
    !isRecord(reply) ||
    typeof reply.id !== "string" ||
    reply.ok !== true ||
    !isRecord(reply.result) ||
    !isRecord(reply._meta)
  ) {
    refuseCode(code, id);
  }
  const messages = reply.result.messages;
  if (
    !Array.isArray(messages) ||
    typeof reply.result.count !== "number" ||
    reply.result.count !== messages.length
  ) {
    refuseCode(code, id);
  }
  const reports: OrcaCodexReviewBoundReport[] = [];
  for (const message of messages) {
    if (!isRecord(message)) refuseCode(code, id);
    for (const field of ["id", "run_id", "from_handle", "to_handle", "subject", "body", "type", "payload"]) {
      if (typeof message[field] !== "string") refuseCode(code, id);
    }
    if (
      message.type !== "worker_done" ||
      message.run_id !== expected.runId ||
      message.to_handle !== `run:${expected.runId}`
    ) {
      continue;
    }
    let payload: unknown = undefined;
    try {
      payload = JSON.parse(message.payload as string);
    } catch {
      refuseCode(code, id);
    }
    if (
      !isRecord(payload) ||
      typeof payload.taskId !== "string" ||
      typeof payload.dispatchId !== "string"
    ) {
      refuseCode(code, id);
    }
    if (payload.dispatchId !== expected.dispatchId || payload.taskId !== expected.taskId) {
      continue;
    }
    if (!(ORCA_OUTCOMES as readonly unknown[]).includes(payload.outcome)) refuseCode(code, id);
    if (payload.outcome !== settledState) refuseCode(code, id);
    reports.push({
      messageId: message.id as string,
      body: message.body as string,
      outcome: payload.outcome as OrcaOutcome,
    });
  }
  return reports;
}

export async function readOrcaCodexReviewSettlement(
  spawn: SpawnFn,
  expected: OrcaCodexReviewReceipt,
  binary: string = ORCA_BINARY,
): Promise<{
  settlement: OrcaCodexReviewSettlement;
  reports: OrcaCodexReviewBoundReport[];
}> {
  const code: CodexReviewCode = "codex_review_verdict_invalid";
  const runId = assertCodeRunId(expected.runId, code);
  const dispatchId =
    typeof expected.dispatchId === "string" && ORCA_DISPATCH_ID_RE.test(expected.dispatchId)
      ? expected.dispatchId
      : refuseCode(code);
  const taskId =
    typeof expected.taskId === "string" && ORCA_TASK_ID_RE.test(expected.taskId)
      ? expected.taskId
      : refuseCode(code);
  if (!existsSync(binary)) refuseCode(code, dispatchId);
  const probeOpts = {
    timeoutMs: ORCA_PROBE_TIMEOUT_MS,
    maxOutputBytes: ORCA_PROBE_MAX_OUTPUT_BYTES,
  };
  let settleResult!: SpawnResult;
  try {
    settleResult = await spawn(buildOrcaCodexReviewSettleArgv(binary, dispatchId), probeOpts);
  } catch {
    refuseCode(code, dispatchId);
  }
  const bound: OrcaCodexReviewReceipt = { runId, dispatchId, taskId };
  const settlement = parseOrcaCodexReviewSettlement(codeStdout(settleResult, code, dispatchId), bound);
  let inboxResult!: SpawnResult;
  try {
    inboxResult = await spawn(buildOrcaCodexReviewInboxArgv(binary, runId), probeOpts);
  } catch {
    refuseCode(code, dispatchId);
  }
  const reports = parseOrcaCodexReviewInbox(
    codeStdout(inboxResult, code, dispatchId),
    bound,
    settlement.state,
  );
  if (reports.length !== 1) refuseCode(code, dispatchId);
  return { settlement, reports };
}
