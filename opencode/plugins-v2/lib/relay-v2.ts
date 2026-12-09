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
import { RELAY_AGENTS, localReviewerRefused, type ReviewerRelayHooks } from "../../plugins/lib/reviewer-relay-core.ts";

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
 * Q178 S3b-1: the dedicated reviewer dispatch is CLOSED. There is no ownership gate yet, so a
 * reviewer Task must never reach the relay, the built-in executor or the child session. The reason
 * is fixed and content-free: it names no caller, path, prompt or provider value.
 */
const CLOSED_GATE_REASON = "the dedicated reviewer dispatch is closed until the ownership gate exists";
const closedRefusal = () => localReviewerRefused(CLOSED_GATE_REASON);

/**
 * Q178 S3b-2: the shape of S4's ownership gate, and only its shape. It reports whether the
 * dedicated reviewer dispatch owns one reviewer agent call. NO INSTANCE EXISTS in this slice:
 * nothing here builds one, and no caller field, environment variable or config key can supply one.
 */
export interface ReviewerDispatch {
  /** True when the dedicated reviewer dispatch owns this reviewer agent call. */
  owns(agent: string): boolean;
}

/**
 * Q178 S3b-2: the owned `subagent` definition. Pure: it reads nothing, logs nothing and keeps no
 * state. A reviewer name is refused here exactly as the two hooks refuse it, so the owned path never
 * hands a reviewer call to `original.execute`. `absent dispatch = refused, never pass-through`.
 */
export function createOwnedSubagent({ original, dispatch }: { original: any; dispatch?: ReviewerDispatch }): any {
  // `dispatch` is accepted for S4 and intentionally unused: this slice builds no owned executor.
  void dispatch;
  const execute = async (input: any, ...rest: any[]): Promise<any> => {
    if (isRelayAgent(input?.agent)) {
      // `absent dispatch = refused, never pass-through`. S4's ownership gate is the only thing that
      // may ever run a reviewer, and it has no owned executor in this slice, so a call with no
      // dispatch and a call the gate would claim are both refused here. S4 replaces this throw with
      // its owned execution path; nothing here reaches `original.execute`.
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
 * Q178 S3b-2: replace the built-in `subagent` definition with the owned one. The reader is the
 * proven `editor.get("subagent")` path (PP-1); there is no `editor.add` fallback that builds a
 * partial definition. Dispatch stays closed, because the installed definition receives none.
 */
export function installOwnedSubagent(editor: any): { installed: boolean; foundBy: string | null; reason?: string } {
  let original: any;
  try {
    original = editor?.get?.("subagent");
  } catch {
    return { installed: false, foundBy: null, reason: 'editor.get("subagent") threw' };
  }
  if (original === null || typeof original !== "object" || typeof original.execute !== "function") {
    return { installed: false, foundBy: null, reason: 'editor.get("subagent") returned no owned definition' };
  }
  const owned = createOwnedSubagent({ original, dispatch: undefined });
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
  if (replacement === null || typeof replacement !== "object" || replacement.execute === original.execute) {
    return { installed: false, foundBy: null, reason: "the replacement is not visible on re-read" };
  }
  return { installed: true, foundBy: 'editor.get("subagent")' };
}

export interface RelayV2Options {
  /** How long a child's context hook waits for its session.created event before binding without the parent id. */
  childBindWaitMs?: number;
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
      // Closed gate (Q178 S3b-1): a dedicated reviewer name throws here, after the tool and
      // input-object guards and before any core call, so a reviewer Task performs no session lookup,
      // broker request, permission assert, spawn, fetch or file open. Only the throw stops the call:
      // the host forwards a returned `Promise<void>` unchanged. The materialize path this replaced
      // returns with the S3b-2 owned definition.
      if (isRelayAgent(input.agent)) throw closedRefusal();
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
      // Closed gate (Q178 S3b-1): selected by the host event's TOP-LEVEL `agent`, never by tool input,
      // because a direct reviewer context can arrive with no before call. This runs before the bind
      // loop and both transform calls below, so a reviewer child never receives a rewritten system or
      // provider payload.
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
