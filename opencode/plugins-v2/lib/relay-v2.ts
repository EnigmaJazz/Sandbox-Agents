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
 *  - `session.created` carries data {sessionID, parentID, agent, title}, `session.deleted` data {sessionID};
 *  - a thrown before-hook error reaches the model with its text intact (V1 swallowed it, so V1 returned refusals).
 *
 * Gate 1: NOT installed. Delivery is manual (S17): the USER reviews this diff and installs the exact bytes by hand.
 */
import { RELAY_AGENTS, RelayRefusal, localReviewerRefused, type ReviewerRelayHooks } from "../../plugins/lib/reviewer-relay-core.ts";
import type { ClosedCode, DispatchDecision } from "./reviewer-ownership.ts";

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
 * Q178 S4: one fixed, content-free message per closed code. No path, agent name, session id or
 * upstream text may enter a refusal message.
 */
const FIXED_REASON: Record<ClosedCode, string> = {
  cleanup_blocked: "reviewer ownership or cleanup is not proved",
  local_reviewer_refused: CLOSED_GATE_REASON,
};
// Emit the closed code itself so a caller can tell which latch fired; the reason stays fixed and
// content-free. For `local_reviewer_refused` this is exactly `localReviewerRefused(CLOSED_GATE_REASON)`.
const refusalFor = (code: ClosedCode) => new RelayRefusal(code, FIXED_REASON[code]);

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
 * Q178 S4: the ownership gate seam. `admit` reports whether the dedicated reviewer dispatch owns
 * one reviewer agent call. NO PRODUCTION INSTANCE ADMITS in this slice: `createOwnershipGate`
 * always refuses, and no caller field, environment variable or config key can supply one.
 */
export interface ReviewerDispatch {
  admit(request: { agent: string; sessionID?: string }): Promise<DispatchDecision>;
}

/**
 * Q178 S4: the owned `subagent` definition. Pure: it reads nothing, logs nothing and keeps no
 * state. A reviewer name takes this order — refused caller fields, the no-I/O executor-identity
 * check, the host-derived caller, then the asynchronous gate — and then still refuses, because the
 * owned invocation path is not present in this slice.
 */
export function createOwnedSubagent({ original, dispatch, currentExecutor, expectsExecute, callerFromContext }: {
  original: any;
  dispatch?: ReviewerDispatch;
  currentExecutor?: () => any;
  expectsExecute?: () => any;
  /** Q178 S4: derives the caller from the host context. Defaults to `hostCallerSessionID`. */
  callerFromContext?: (ctx: any) => string | undefined;
}): any {
  const deriveCaller = callerFromContext ?? hostCallerSessionID;
  const execute = async (input: any, ...rest: any[]): Promise<any> => {
    if (isRelayAgent(input?.agent)) {
      // Spec r9:424 — REJECT a caller-supplied session or identity override FIRST, before any
      // latch: the caller identity comes only from the host below, never from tool input.
      if (callerFieldRefusal(input)) throw closedRefusal();
      // Latch 1 next, with no I/O: the currently registered executor MUST be the exact function
      // this plugin installed, compared by reference. A missing or different function fails.
      const expected = expectsExecute?.();
      const current = currentExecutor?.();
      if (typeof expected !== "function" || typeof current !== "function" || current !== expected) {
        throw closedRefusal();
      }
      // Spec r9:422 — derive the caller from the HOST execution context (the first extra positional
      // argument), never from `input`. The exact host field is confirmed by the installed-host proof
      // (spec r9:425); an unknown shape refuses rather than guesses.
      const sessionID = deriveCaller(rest[0]);
      if (sessionID === undefined) throw closedRefusal();
      // Latch 2 last, because it is asynchronous: the ownership gate must admit.
      if (dispatch === undefined) throw closedRefusal();
      const decision = await dispatch.admit({ agent: input.agent, sessionID });
      if (!decision.ok) throw refusalFor(decision.code);
      // THE GOVERNING RULE FOR THIS SLICE: no owned reviewer execution exists. The owned
      // invocation (HTTP create, prompt, readback) is S4-1b-2, so a granted decision still
      // refuses. A later slice replaces EXACTLY this throw.
      throw closedRefusal();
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
 * Latch 1 binds to the OWNED executor, never to "not the original": the re-read must return
 * `owned.execute` by reference, and only then does the `expectsExecute` box learn that value. A
 * foreign writer that races the install is therefore never adopted. The function is total: it
 * returns a content-free outcome and never throws.
 */
export interface InstalledOwnedSubagent {
  installed: boolean;
  foundBy: string | null;
  reason?: string;
  /** The `owned.execute` the plugin installed; present only when `installed` is true. */
  installedExecute?: (...args: any[]) => Promise<any>;
}

export function installOwnedSubagent({ editor, dispatch }: { editor: any; dispatch?: ReviewerDispatch }): InstalledOwnedSubagent {
  let original: any;
  try {
    original = editor?.get?.("subagent");
  } catch {
    return { installed: false, foundBy: null, reason: 'editor.get("subagent") threw' };
  }
  if (original === null || typeof original !== "object" || typeof original.execute !== "function") {
    return { installed: false, foundBy: null, reason: 'editor.get("subagent") returned no owned definition' };
  }
  // Filled ONLY after the re-read confirms the owned executor.
  const box: { execute?: (...args: any[]) => Promise<any> } = {};
  const currentExecutor = () => {
    try {
      return editor?.get?.("subagent")?.execute;
    } catch {
      return undefined;
    }
  };
  const expectsExecute = () => box.execute;
  const owned = createOwnedSubagent({ original, dispatch, currentExecutor, expectsExecute });
  try {
    editor.add(owned);
  } catch {
    return { installed: false, foundBy: null, reason: "editor.add threw" };
  }
  let replacement: any;
  try {
    replacement = editor.get("subagent");
  } catch {
    return { installed: false, foundBy: null, reason: 'the re-read of "subagent" threw' };
  }
  if (replacement === null || typeof replacement !== "object" || replacement.execute !== owned.execute) {
    return { installed: false, foundBy: null, reason: "the replacement is not the owned executor on re-read" };
  }
  box.execute = owned.execute;
  return { installed: true, foundBy: 'editor.get("subagent")', installedExecute: owned.execute };
}

export interface RelayV2Options {
  /** How long a child's context hook waits for its session.created event before binding without the parent id. */
  childBindWaitMs?: number;
  /**
   * Q178 S4: the ownership gate the `before` hook must consult. Absent means the gate is closed.
   */
  dispatch?: ReviewerDispatch;
  /** Q178 S4: reads the currently registered `subagent` executor on every check. */
  currentExecutor?: () => any;
  /** Q178 S4: the executor this plugin installed, or `undefined` until the install is verified. */
  expectsExecute?: () => any;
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
  const { dispatch, currentExecutor, expectsExecute } = options;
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
    async before(event: { tool: string; id: string; sessionID: string; input?: any }): Promise<void> {
      if (event.tool !== "subagent") return;
      const input = event.input;
      if (input === null || typeof input !== "object") return;
      // Closed gate (Q178 S3b-1, latched in Q178 S4). A dedicated reviewer name takes this order:
      // refused caller fields -> executor-identity latch -> host caller -> ownership gate -> closed
      // refusal. No reviewer call reaches the core, a broker request, a permission assert, a spawn,
      // a fetch or a file open. Only the throw stops the call: the host forwards a returned
      // `Promise<void>` unchanged.
      if (isRelayAgent(input.agent)) {
        // Spec r9:424 — REJECT a caller-supplied session or identity override FIRST, before any
        // latch, any await and any `dispatch` call. Ignoring the field is not rejecting it.
        if (callerFieldRefusal(input)) throw closedRefusal();
        // Latch 1 (no I/O): the registered executor must be the exact function this plugin installed.
        const expected = expectsExecute?.();
        const current = currentExecutor?.();
        if (typeof expected !== "function" || typeof current !== "function" || current !== expected) {
          throw closedRefusal();
        }
        // Spec r9:422 — the caller comes from the HOST event, never from tool input.
        const sessionID = typeof event.sessionID === "string" && event.sessionID.length > 0 ? event.sessionID : undefined;
        if (sessionID === undefined) throw closedRefusal();
        // Latch 2 (asynchronous) LAST: the ownership gate must admit.
        if (dispatch === undefined) throw closedRefusal();
        const decision = await dispatch.admit({ agent: input.agent, sessionID });
        if (!decision.ok) throw refusalFor(decision.code);
        // THE GOVERNING RULE FOR THIS SLICE: the owned reviewer invocation (HTTP create, prompt,
        // readback) is S4-1b-2, so a granted decision still refuses. A later slice replaces this.
        throw closedRefusal();
      }
    },

    async after(event: { tool: string; id: string; sessionID: string; input?: any; status: string; result?: any; error?: unknown }): Promise<void> {
      if (event.tool !== "subagent") return;
      const agent = event.input?.agent;
      if (!isRelayAgent(agent)) return;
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
