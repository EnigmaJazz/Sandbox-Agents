/**
 * Q178 S4-3b: the host-context seams for the reviewer opening.
 *
 * THE HOST SHAPES BELOW ARE THE S4-3b PIN PRECONDITIONS (plan §0 B4, Q7). They are UNPROVED on the
 * installed host; an absent shape refuses, it never guesses. The call id is NOT read here: it comes
 * from the `tool.execute.before` event (Tier 2), which the host supplies ahead of the owned executor.
 *
 * `ctx` is ALWAYS the plugin setup context passed to `setup(ctx)`. It is NEVER the per-call tool
 * execute context: that one carries neither `permission.assert` nor `session.get`. The per-call
 * value is the binding (caller session id and agent), so the seams close once over the immutable
 * setup context and take only the binding on every call.
 *
 * This module is pure and dependency-free. It writes no log line and carries no path, prompt,
 * session id, credential or provider text into a result: a refusal is only `false` or `undefined`.
 */
export interface ReviewerHostBinding {
  readonly callerSessionID: string;
  /** The host-built `subagent` assert: `agent` names the CALLER; `resources[0]` names the reviewer. */
  readonly callerAgent: string;
  readonly agent: string;
}

/**
 * The original `subagent` permission ask, read from the plugin setup context (never a tool execute
 * context). OpenCode V2 resolves `void` on allow and rejects on deny (v2-adapter.ts:105). A
 * non-function, a rejection or any other fallible call is a refusal. Only the pinned fields are
 * sent: `save`, `source` and `message` are optional on the host and must be omitted. An `ask` rule
 * that waits for a user reply is correct behaviour; there is no timeout here.
 */
export async function hostPermission(ctx: any, binding: ReviewerHostBinding): Promise<boolean> {
  const assertFn = ctx?.permission?.assert;
  if (typeof assertFn !== "function") return false;
  try {
    await assertFn({
      sessionID: binding.callerSessionID,
      agent: binding.callerAgent,
      action: "subagent",
      resources: [binding.agent],
      metadata: {},
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Walk the host session parent chain from the bound caller to its root through the plugin setup
 * context's `session.get` (never a tool execute context). Only `location.directory` and `parentID`
 * are read; both are closed shapes. `parentID === null` ends the walk. A missing or non-string
 * directory refuses, as does an unreadable link, a non-string value or a chain longer than 16 hops.
 * No partial root is ever guessed.
 */
export async function hostRootDirectory(ctx: any, binding: ReviewerHostBinding): Promise<string | undefined> {
  const get = ctx?.session?.get;
  if (typeof get !== "function") return undefined;
  let sessionID: unknown = binding.callerSessionID;
  for (let hop = 0; hop < 16; hop += 1) {
    if (typeof sessionID !== "string" || sessionID.length === 0) return undefined;
    let record: unknown;
    try {
      record = await get.call(ctx.session, { sessionID });
    } catch {
      return undefined;
    }
    if (record === null || typeof record !== "object") return undefined;
    const location = (record as { location?: unknown }).location;
    if (location === null || typeof location !== "object") return undefined;
    const directory = (location as { directory?: unknown }).directory;
    if (typeof directory !== "string" || directory.length === 0) return undefined;
    const parentID = (record as { parentID?: unknown }).parentID;
    if (parentID === undefined || parentID === null) return directory;
    if (typeof parentID !== "string" || parentID.length === 0) return undefined;
    sessionID = parentID;
  }
  return undefined;
}
