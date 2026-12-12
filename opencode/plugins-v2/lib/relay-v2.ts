/**
 * OpenCode V2 mapping for the reviewer relay (docs/upgrades/opencode-v2.md, workstream V4).
 *
 * The relay stays: sandboxed agents have no shell by design, so the host-side plugin is what runs the provider
 * transport child (`gentle-ai review opencode-transport`) for the `asi-review-*` reviewer Tasks. All relay logic
 * (session-root selection, framing, spawn discipline, registry, refusals) is the host-neutral
 * opencode/plugins/lib/reviewer-relay-core.ts, shared with V1 and untouched. This module only translates V2 hook
 * shapes to the V1-shaped hooks that core exposes. Each V2 fact below was verified on OpenCode V2 2.2.0
 * (opencode-v2-probe, probe-relay fixture):
 *  - the Task tool is `subagent` with input {agent, description, prompt}; a before-hook may rewrite `input.prompt`
 *    and the child receives it, but V2 prepends "You are a subagent spawned by another session." to it;
 *  - the child's `context` hook event carries {sessionID, agent, system, messages}: system entries are
 *    {type:"text", text}, messages are {role, content:[{type:"text", text}]}; both can be rewritten in place, which
 *    replaces V1's two transform hooks and removes that prefix, so the reviewer sees the provider bytes only;
 *  - the after-hook gets `result` = {output:{sessionID,status,output}, content, metadata}; writing `result.content`
 *    replaces what the parent model sees;
 *  - S4-3n (pinned 2.5.1): an execute result must be an object; the host evaluates `"output" in result` and decodes
 *    `output` against the subagent schema {sessionID: "ses…", status: "running", output: string}. The built-in
 *    returns {output, content: output.output, metadata: {sessionID, status}}, so the owned executor does the same;
 *  - `session.created` carries data {sessionID, parentID, agent, title}, `session.deleted` data {sessionID};
 *  - a thrown before-hook error reaches the model with its text intact (V1 swallowed it, so V1 returned refusals).
 *
 * Gate 1: NOT installed. Delivery is manual (S17): the USER reviews this diff and installs the exact bytes by hand.
 */
import { RELAY_AGENTS, RelayRefusal, localReviewerRefused, type ReviewerRelayHooks } from "../../plugins/lib/reviewer-relay-core.ts";
import { refusalMessage, type Q178RefusalCode } from "./reviewer-server-client.ts";

export type RelayCore = Pick<
  ReviewerRelayHooks,
  | "dispose"
  | "event"
  | "experimental.chat.system.transform"
  | "experimental.chat.messages.transform"
  | "tool.execute.before"
  | "tool.execute.after"
>;

const RELAY_AGENT_SET = new Set<string>(RELAY_AGENTS);
const isRelayAgent = (value: unknown): value is string => typeof value === "string" && RELAY_AGENT_SET.has(value);

/**
 * Q178 S3b-1: the dedicated reviewer dispatch is CLOSED. No ownership gate admits in this slice, so a
 * reviewer Task must never reach the relay, the built-in executor or the child session. The reason
 * is fixed and content-free: it names no caller, path, prompt or provider value.
 */
const CLOSED_GATE_REASON = "the dedicated reviewer dispatch is closed until the ownership gate exists";
const closedRefusal = () => localReviewerRefused(CLOSED_GATE_REASON);

/**
 * Q178 S4-3d: the ONE content-free journal line for a pre-dispatch owned refusal. Every stage token
 * is fixed and names no caller, path, session, prompt, agent text, reviewer name or credential.
 * Pre-dispatch refusals log here; post-dispatch refusals log in the transport's `onRefuse`, so no
 * refusal passes through both layers. The ordinary-agent branch keeps `closedRefusal` and logs nothing.
 */
export type OwnedRefusalStage = "latch" | "caller" | "pending" | "invoker" | "completion";
const journalOwnedRefusal = (stage: OwnedRefusalStage): void => {
  console.log(`[reviewer-relay] owned refusal stage=${stage}`);
};
const ownedRefusal = (stage: OwnedRefusalStage): never => {
  journalOwnedRefusal(stage);
  throw closedRefusal();
};

/**
 * Q178 S4-3c: a process-unique, ENUMERABLE marker on the owned `subagent` definition. The host
 * facade copies enumerable own properties on every `get` and `add` while wrapping `execute`, so a
 * function reference cannot survive the round trip. A spread copies an enumerable symbol key;
 * `Symbol.for` would let another module forge the token, so this is a private `Symbol(...)`.
 */
const OWNED_TAG: unique symbol = Symbol("q178-owned-subagent");
const OWNED_TOKEN = Object.freeze({});

/** True only for a definition stamped by this process; never throws. */
export function isOwnedDefinition(def: unknown): boolean {
  try {
    return (def as any)?.[OWNED_TAG] === OWNED_TOKEN;
  } catch {
    return false;
  }
}

/**
 * Spec r9:424 — a reviewer Task must not supply its own caller session or override the reviewer's
 * configured identity. `agent` is excluded because it names the reviewer; `description`/`prompt`
 * are the Task's own fields. Any OTHER listed field, present with a non-undefined value, is
 * refused. The list is closed: an unlisted key is never treated as a refusal, and no arbitrary
 * field name can widen it. Exported only so the failure-path tests iterate this same closed list.
 */
export const REFUSED_INPUT_FIELDS = ["sessionID", "model", "providerID", "variant", "system", "tools", "permission"] as const;

/**
 * Spec r9:424 — pure predicate: `true` when a reviewer call supplies a caller session or an
 * identity override. It reads only `REFUSED_INPUT_FIELDS` and never throws.
 */
export function callerFieldRefusal(input: any): boolean {
  if (input === null || typeof input !== "object") return false;
  for (const field of REFUSED_INPUT_FIELDS) {
    if (input[field] !== undefined) return true;
  }
  return false;
}

/**
 * Spec r9:422 and :425 — derive the caller from the HOST execution context only, never from tool
 * input. The host passes the context as the first extra positional argument to `execute(input, ctx)`.
 * The exact host field is confirmed by the installed-host proof (spec r9:425), so only a CLOSED set
 * of shapes is accepted: `ctx.sessionID` and `ctx.session.id`. Any other shape returns `undefined`,
 * and the caller then refuses instead of guessing.
 */
export function hostCallerSessionID(ctx: any): string | undefined {
  const direct = ctx?.sessionID;
  if (typeof direct === "string" && direct.length > 0) return direct;
  const nested = ctx?.session?.id;
  if (typeof nested === "string" && nested.length > 0) return nested;
  return undefined;
}

/**
 * Q178 S4-3b: the dedicated dispatch is the invoker, never an `admit` decision. `admit` was removed
 * with the closing gate; only the invoker can open a reviewer call, and it does so inside the owner.
 */
export interface ReviewerInvocationRequest {
  agent: string;
  callerSessionID: string;
  callerAgent: string;
  callID: string;
  prompt: string;
}
/** S4-3n: `sessionID` is the reviewer session that produced `output`; the host result schema requires one. */
export type ReviewerInvocationResult = { ok: true; output: string; sessionID: string } | { ok: false; code: Q178RefusalCode };

/** S4-3n: the host SessionID check is a "ses" prefix; this is the stricter shape the reviewer server issues. */
export const OWNED_RESULT_SESSION = /^ses_[A-Za-z0-9]{1,64}$/;

/**
 * S4-3n: the result object the pinned host accepts from a `subagent` execute (same shape as the built-in). The
 * status is the schema literal "running"; the reviewer text is already final, so `content` carries it in full.
 */
export function ownedSubagentResult(sessionID: string, text: string) {
  return { output: { sessionID, status: "running" as const, output: text }, content: text, metadata: { sessionID, status: "running" as const } };
}
export interface ReviewerDispatch {
  invoke(request: ReviewerInvocationRequest): Promise<ReviewerInvocationResult>;
}

/**
 * The short-lived pending-call registry shared by the `before` hook and the owned executor. The host
 * supplies the call id in the before event; no context field or `invocationID` can replace it. An
 * ambiguous pair is dropped in full rather than paired arbitrarily.
 */
export interface PendingCall {
  sessionID: string;
  agent: string;
  /** The caller agent from the host before event; never read from tool input. */
  callerAgent: string;
  callID: string;
  atMs: number;
  /** Optional per-entry TTL supplied by the before hook when one is configured. */
  ttlMs?: number;
}
/** The whole pending match: both the call id and the host-supplied caller agent travel together. */
export interface ConsumedCall { callID: string; callerAgent: string; }
export interface OwnedRecords {
  add(key: string): void;
  has(key: string): boolean;
  rememberPending(entry: PendingCall): void;
  consumePending(sessionID: string, agent: string, atMs: number, ttlMs?: number): ConsumedCall | undefined;
  /** Record that OUR execute ran for this call id. Only the owned reviewer branch may call it. */
  witnessRan(callID: string): void;
  /** True once, for the first completion after OUR execute delivered an admitted result for this call id; it consumes the witness. */
  witnessPresent(callID: string): boolean;
}
export const DEFAULT_PENDING_TTL_MS = 30_000;

export function ownedKey(callerSessionID: string, callID: string, agent: string): string {
  return `${callerSessionID}\u0000${callID}\u0000${agent}`;
}

export function createOwnedRecords(ttlMs: number = DEFAULT_PENDING_TTL_MS): OwnedRecords {
  const owned = new Set<string>();
  const pending: PendingCall[] = [];
  // Module-private witness state: keyed by call id alone, because the host's after event carries
  // the same `id`. The set is captured here and never exported; only the two methods reach it.
  const witnessed = new Set<string>();
  return {
    add: (key) => { owned.add(key); },
    has: (key) => owned.has(key),
    witnessRan: (callID) => { witnessed.add(callID); },
    // One completion consumes the witness, so the set does not grow and a call id never authorizes twice.
    witnessPresent: (callID) => witnessed.delete(callID),
    rememberPending: (entry) => { pending.push(entry); },
    consumePending: (sessionID, agent, atMs, limitMs = ttlMs) => {
      const matched: ConsumedCall[] = [];
      const kept: PendingCall[] = [];
      for (const entry of pending) {
        if (atMs - entry.atMs > (entry.ttlMs ?? limitMs)) continue;
        if (entry.sessionID === sessionID && entry.agent === agent) matched.push({ callID: entry.callID, callerAgent: entry.callerAgent });
        else kept.push(entry);
      }
      pending.length = 0;
      pending.push(...kept);
      return matched.length === 1 ? matched[0]! : undefined;
    },
  };
}

/**
 * Q178 S4: the owned `subagent` definition. Pure: it reads nothing, logs nothing and keeps no
 * state. A reviewer name takes this order — refused caller fields, the no-I/O ownership-marker
 * check, the host-derived caller, then the asynchronous gate — and then still refuses, because the
 * owned invocation path is not present in this slice.
 */
export function createOwnedSubagent({ original, dispatch, isOwned, owned, now, ttlMs }: {
  original: any;
  dispatch?: ReviewerDispatch;
  /** Live ownership check: true only while the registered definition still carries this process's marker. */
  isOwned?: () => boolean;
  /** The shared owned/pending records. Absent means no pending call can be consumed. */
  owned?: OwnedRecords;
  now?: () => number;
  ttlMs?: number;
}): any {
  const deriveCaller = hostCallerSessionID;
  const currentMs = now ?? (() => Date.now());
  const execute = async (input: any, ...rest: any[]): Promise<any> => {
    if (isRelayAgent(input?.agent)) {
      // Spec r9:424 — REJECT a caller-supplied session or identity override FIRST, before any
      // latch: the caller identity comes only from the host below, never from tool input.
      if (callerFieldRefusal(input)) throw ownedRefusal("caller");
      // Latch 1 next, with no I/O: identity across the host facade is impossible because it wraps
      // `execute` on every get and add. The enumerable marker is what survives those spreads, so
      // this compares ownership, not a function reference. A missing or false check fails closed.
      if (isOwned?.() !== true) throw ownedRefusal("latch");
      // Spec r9:422 — derive the caller from the HOST execution context (the first extra positional
      // argument), never from `input`. An unknown shape refuses rather than guesses.
      const sessionID = deriveCaller(rest[0]);
      if (sessionID === undefined) throw ownedRefusal("caller");
      // Tier 2: the call id and the caller agent come from the before event's pending registry,
      // never from a context field or tool input. Zero or several live matches refuse; there is no
      // `invocationID` substitute (Q7).
      const consumed = owned?.consumePending(sessionID, input.agent, currentMs(), ttlMs);
      if (consumed === undefined) throw ownedRefusal("pending");
      if (dispatch === undefined) throw ownedRefusal("invoker");
      // The tool execute context supplies the caller id above; its permission and session shapes
      // are not host seams and are never forwarded to the dispatch.
      const result = await dispatch.invoke({
        agent: input.agent, callerSessionID: sessionID, callerAgent: consumed.callerAgent,
        callID: consumed.callID, prompt: input.prompt,
      });
      if (!result.ok) throw new RelayRefusal(result.code, refusalMessage(result.code));
      // S4-3n: without a well-formed reviewer session id the host cannot accept the result; refuse before witnessing.
      if (typeof result.sessionID !== "string" || !OWNED_RESULT_SESSION.test(result.sessionID)) {
        throw new RelayRefusal("reviewer_unavailable", refusalMessage("reviewer_unavailable"));
      }
      // This witness proves OUR execute produced an admitted result for this call id. It is written
      // only here, after a successful invoke, so a refused or failed owned call never witnesses. It
      // proves nothing about which definition the host resolved; only that this code path delivered.
      owned?.witnessRan(consumed.callID);
      owned?.add(ownedKey(sessionID, consumed.callID, input.agent));
      return ownedSubagentResult(result.sessionID, result.output);
    }
    if (original === null || typeof original !== "object" || typeof original.execute !== "function") {
      // A missing or failed `editor.get` must never select the built-in executor: with no original
      // there is nothing to call, so an ordinary agent is refused rather than reaching undefined.
      throw closedRefusal();
    }
    return original.execute(input, ...rest);
  };
  // Keep every other field of the original definition by identity; only `execute` is replaced.
  return { ...(original ?? {}), execute };
}

/**
 * Q178 S4: replace the built-in `subagent` definition with the owned one. The reader is the
 * proven `editor.get("subagent")` path (PP-1); there is no `editor.add` fallback that builds a
 * partial definition.
 *
 * Latch 1 binds to the OWNED definition, never to "not the original": the re-read must still carry
 * the private marker, and only then does the outcome expose a live ownership check. A foreign
 * writer that races the install is therefore never adopted. The function is total: it returns a
 * content-free outcome and never throws.
 */
export interface InstalledOwnedSubagent {
  installed: boolean;
  foundBy: string | null;
  reason?: string;
  /** The `owned.execute` the plugin installed; present only when `installed` is true. */
  installedExecute?: (...args: any[]) => Promise<any>;
  /** Live ownership check over the same editor; reads the registered definition on every call. */
  isOwned?: () => boolean;
}

export function installOwnedSubagent({ editor, dispatch, owned, now, ttlMs }: {
  editor: any;
  dispatch?: ReviewerDispatch;
  owned?: OwnedRecords;
  now?: () => number;
  ttlMs?: number;
}): InstalledOwnedSubagent {
  let original: any;
  try {
    original = editor?.get?.("subagent");
  } catch {
    return { installed: false, foundBy: null, reason: 'editor.get("subagent") threw' };
  }
  if (original === null || typeof original !== "object" || typeof original.execute !== "function") {
    return { installed: false, foundBy: null, reason: 'editor.get("subagent") returned no owned definition' };
  }
  const isOwned = () => {
    try {
      return isOwnedDefinition(editor?.get?.("subagent"));
    } catch {
      return false;
    }
  };
  const ownedExec = createOwnedSubagent({ original, dispatch, isOwned, owned, now, ttlMs });
  // Enumerable on purpose: the host facade copies own enumerable keys (symbol keys included) on
  // every get and add, but replaces `execute`. The marker must survive both spreads.
  ownedExec[OWNED_TAG] = OWNED_TOKEN;
  try {
    editor.add(ownedExec);
  } catch {
    return { installed: false, foundBy: null, reason: "editor.add threw" };
  }
  let replacement: any;
  try {
    replacement = editor.get("subagent");
  } catch {
    return { installed: false, foundBy: null, reason: 'the re-read of "subagent" threw' };
  }
  if (replacement === null || typeof replacement !== "object" || !isOwnedDefinition(replacement)) {
    return { installed: false, foundBy: null, reason: "the re-read of subagent carries no owned marker" };
  }
  return { installed: true, foundBy: 'editor.get("subagent")', installedExecute: ownedExec.execute, isOwned };
}

export interface RelayV2Options {
  /** How long a child's context hook waits for its session.created event before binding without the parent id. */
  childBindWaitMs?: number;
  /** Q178 S4-3b: the invoker. The before hook never consults it; only the owned executor does. */
  dispatch?: ReviewerDispatch;
  /** Q178 S4-3c: reads the registered `subagent` definition on every check and compares its marker. */
  isOwned?: () => boolean;
  /** The owned/pending records shared with the owned executor. */
  owned?: OwnedRecords;
  now?: () => number;
  pendingTtlMs?: number;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function reviewerText(result: any): string | undefined {
  const structured = result?.output?.output;
  if (typeof structured === "string") return structured;
  const content = result?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const text = content.filter((part: any) => part?.type === "text" && typeof part.text === "string").map((part: any) => part.text).join("");
    return text.length > 0 ? text : undefined;
  }
  return undefined;
}

export function createRelayV2Handlers(core: RelayCore, options: RelayV2Options = {}) {
  const waitMs = options.childBindWaitMs ?? 1000;
  const { dispatch, owned } = options;
  const currentMs = options.now ?? (() => Date.now());
  const pendingTtlMs = options.pendingTtlMs;
  const known = new Set<string>();

  async function created(sessionID: string, agent: unknown, parentID: unknown, title: unknown) {
    if (isRelayAgent(agent)) known.add(sessionID);
    await core.event({
      event: {
        type: "session.created",
        properties: { info: { id: sessionID, agent, title, ...(typeof parentID === "string" ? { parentID } : {}) } },
      },
    });
  }

  return {
    async before(event: { tool: string; id: string; sessionID: string; agent?: unknown; info?: any; input?: any }): Promise<void> {
      if (event.tool !== "subagent") return;
      const input = event.input;
      if (input === null || typeof input !== "object") return;
      // Q178 S4-3b: the before hook LATCHES AND REMEMBERS ONLY. The executor holds the sole
      // authoritative admission; no gate, permission, fetch, spawn or file open happens here.
      if (isRelayAgent(input.agent)) {
        // Spec r9:424 — REJECT a caller-supplied session or identity override FIRST, before any
        // latch, any await and any `dispatch` call. Ignoring the field is not rejecting it.
        if (callerFieldRefusal(input)) throw ownedRefusal("caller");
        // Tier 2: the host resolves the tool definition before this hook and passes it as `info`.
        // The marker on that resolved definition proves definition origin only, never executor
        // identity; re-asserting ownership here could not change the call already being run.
        if (!isOwnedDefinition(event.info)) throw ownedRefusal("latch");
        // Latch 1 (no I/O): an early refusal when the registered definition lost the marker. It is
        // not proof of executor identity (S4-3c S1): that proof is the witness checked in `after`.
        if (options.isOwned?.() !== true) throw ownedRefusal("latch");
        // Spec r9:422 — the caller comes from the HOST event, never from tool input.
        const sessionID = typeof event.sessionID === "string" && event.sessionID.length > 0 ? event.sessionID : undefined;
        if (sessionID === undefined) throw ownedRefusal("caller");
        // Tier 2: the built-in `subagent` assert passes the CALLER agent as the event's top-level
        // `agent`. A missing, empty or non-string value refuses: the reviewer name in tool input is
        // never a caller identity.
        const callerAgent = typeof event.agent === "string" && event.agent.length > 0 ? event.agent : undefined;
        if (callerAgent === undefined) throw ownedRefusal("caller");
        // Tier 2: the host supplies the call id as `event.id`, ahead of the owned execute. An
        // absent id refuses here; there is no context field or `invocationID` substitute (Q7).
        if (typeof event.id !== "string" || event.id.length === 0) throw ownedRefusal("pending");
        owned?.rememberPending({
          sessionID, agent: input.agent, callerAgent, callID: event.id, atMs: currentMs(),
          ...(pendingTtlMs === undefined ? {} : { ttlMs: pendingTtlMs }),
        });
        return;
      }
    },

    async after(event: { tool: string; id: string; sessionID: string; input?: any; status: string; result?: any; error?: unknown }): Promise<void> {
      if (event.tool !== "subagent") return;
      const agent = event.input?.agent;
      if (!isRelayAgent(agent)) return;
      // The boundary protecting the model is this completion check, not the admission: the marker
      // proves a definition's origin and `isOwned` proves a latch, but only the witness proves OUR
      // execute ran for this call id. A completion without it is refused with fixed text and never
      // reaches core, whatever result the host carries.
      // The witness is consumed here for every reviewer completion, failed or not, so no witness
      // outlives its call and a retried call id never inherits an earlier approval.
      const witnessed = owned?.witnessPresent(event.id) === true;
      if (event.status === "completed" && !witnessed) {
        // The completion boundary is an owned refusal too: one fixed stage line, nothing else.
        journalOwnedRefusal("completion");
        const text = refusalMessage("local_reviewer_refused");
        event.result.content = text;
        if (event.result.output && typeof event.result.output === "object") event.result.output.output = text;
        return;
      }
      // The owned executor already delivered and recorded this result: the host result must come
      // back unchanged (P14). An unmatched reviewer completion still reaches core and fails closed.
      if (owned?.has(ownedKey(event.sessionID, event.id, agent))) return;
      const args = { subagent_type: agent };
      const hookInput = { tool: "task", sessionID: event.sessionID, callID: event.id, args };
      if (event.status !== "completed") {
        // The Task failed: let the core close its relay child. The failure itself stays what the host reported.
        await core["tool.execute.after"](hookInput, { args, output: undefined }).catch(() => undefined);
        return;
      }
      const output: { args: typeof args; output: unknown } = { args, output: reviewerText(event.result) };
      await core["tool.execute.after"](hookInput, output);
      const text = typeof output.output === "string" ? output.output : JSON.stringify(output.output ?? "");
      event.result.content = text;
      if (event.result.output && typeof event.result.output === "object") event.result.output.output = text;
    },

    async context(event: { sessionID: string; agent?: string; system: any[]; messages: any[] }): Promise<void> {
      const { sessionID } = event;
      // Closed gate (Q178 S3b-1; deliberate and UNCONDITIONAL in r5). Selected by the host event's
      // TOP-LEVEL `agent`, never by tool input, because a direct reviewer context can arrive with no
      // before call. In option 3 the owned reviewer path is an isolated server reached over HTTP, so
      // no legitimate main-process reviewer context event exists: this hook never consults the gate
      // and never opens. It runs before the bind loop and both transform calls below, so a reviewer
      // child never receives a rewritten system or provider payload.
      if (isRelayAgent(event.agent)) throw closedRefusal();
      // Retained for the S3b-2 owned path: the bind loop is reviewer-only, so it is unreachable
      // while the gate above throws. It stays because the owned definition (installOwnedSubagent)
      // now supplies the reviewer definition, so the check below is the still-closed dispatch's
      // bookkeeping rather than a re-derivation; the transform calls below still run for ordinary
      // sessions (D11).
      if (isRelayAgent(event.agent) && !known.has(sessionID)) {
        for (let waited = 0; waited < waitMs && !known.has(sessionID); waited += 25) await sleep(25);
        if (!known.has(sessionID)) await created(sessionID, event.agent, undefined, undefined);
      }

      const before = event.system.map((entry) => (typeof entry === "string" ? entry : String(entry?.text ?? "")));
      const system = { system: [...before] };
      await core["experimental.chat.system.transform"]({ sessionID }, system);
      if (system.system.length !== before.length || system.system.some((text, index) => text !== before[index])) {
        event.system.splice(0, event.system.length, ...system.system.map((text) => ({ type: "text", text })));
      }

      // The core replaces text parts in place, so hand it the live part objects.
      const entries = event.messages.map((message) => ({
        info: { sessionID, role: message?.role },
        parts: Array.isArray(message?.content) ? message.content : [],
      }));
      await core["experimental.chat.messages.transform"]({ sessionID }, { messages: entries });
    },

    async event(event: { type: string; data?: any }): Promise<void> {
      const data = event?.data;
      if (data === null || typeof data !== "object" || typeof data.sessionID !== "string") return;
      if (event.type === "session.created") {
        await created(data.sessionID, data.agent, data.parentID, data.title);
      } else if (event.type === "session.deleted") {
        known.delete(data.sessionID);
        await core.event({ event: { type: "session.deleted", properties: { info: { id: data.sessionID } } } });
      }
    },

    dispose: () => core.dispose(),
  };
}
