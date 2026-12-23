/**
 * Pure helper for the host-authoritative session→agent binding.
 *
 * The binding value MUST come from the host-resolved `chat.params` hook input
 * (`{ sessionID, agent }`), never from a model tool argument. This module is
 * dependency-free so the broker test suite can exercise it without loading the
 * opencode plugin runtime.
 *
 * Gate 1: NOT installed. Delivery is manual (S17): the USER reviews this diff
 * and installs the exact bytes by hand. Agents never apply or certify it.
 */

/**
 * True only for the broker's answer that it has no record of this session, which therefore never had a worker.
 * A corrupt record has the same code, so the message decides; a broker test checks it against the real operation.
 */
export function isUnknownSessionError(error: unknown, sessionID: string): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === "state" && error.message === `unknown session ${sessionID}`;
}

/** Why a host read stops when the broker cannot say if this session has a worker. */
export function unknownWorkerStateMessage(tool: string, error: unknown): string {
  const cause = String(error instanceof Error ? error.message : error).replace(/[\r\n]+/g, " ");
  return (
    `Tool "${tool}" is refused: the broker did not report the sandbox state of this session (${cause}). ` +
    "If a worker is active, host files are old. Try again; if it fails again, tell the user."
  );
}

/** Broker operation the host plugin uses to record a session's identity. */
export const BIND_SESSION_AGENT_OPERATION = "bindSessionAgent";

/** Mirrors the broker server's session-id allowlist (`SESSION_ID_RE`). */
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface HostSessionBinding {
  sessionID: string;
  agent: string;
}

/**
 * Extract a bindable `{ sessionID, agent }` from a host chat-hook input.
 *
 * Returns null unless both values are present and well-formed AND the agent is
 * one of the configured orchestrator identities. The model never supplies this
 * shape: `sessionID` and `agent` are resolved by the host before the LLM call,
 * so a sandbox-worker session (whose host-resolved agent is its own worker
 * identity) can never produce an orchestrator binding through this helper.
 */
export function hostSessionBinding(
  input: unknown,
  orchestratorAgents: readonly string[],
): HostSessionBinding | null {
  if (typeof input !== "object" || input === null) return null;
  const value = input as { sessionID?: unknown; agent?: unknown };
  if (typeof value.sessionID !== "string" || !SESSION_ID_RE.test(value.sessionID)) {
    return null;
  }
  if (
    typeof value.agent !== "string" ||
    value.agent.length === 0 ||
    value.agent.length > 128
  ) {
    return null;
  }
  if (!orchestratorAgents.includes(value.agent)) return null;
  return { sessionID: value.sessionID, agent: value.agent };
}

/** True only for the broker's answer that this agent name is not one it can bind. A broker test checks it against the real operation. */
function isUnknownAgentRefusal(error: unknown, agent: string): boolean {
  return (
    error instanceof Error && (error as { code?: unknown }).code === "policy" &&
    error.message === `session agent binding refused: "${agent}" is neither a host-authoritative identity nor a known role`
  );
}

/**
 * Sends a binding to the broker, but sends a refused agent name only once for each session: the broker logs each refusal, and
 * its answer depends only on the name and on its configuration. Later calls fail with the same error, so the session stays
 * unbound. Each other failure can end, so it is not remembered. If the broker configuration later admits the name, a new
 * session (or a host restart) is necessary.
 */
export function createSessionBinder() {
  const refusals = new Map<string, unknown>();
  return async (
    broker: { request(operation: string, sessionID: string, payload?: unknown): Promise<unknown> },
    binding: HostSessionBinding,
  ): Promise<void> => {
    const key = `${binding.sessionID}\u0000${binding.agent}`;
    if (refusals.has(key)) throw refusals.get(key);
    try {
      await broker.request(BIND_SESSION_AGENT_OPERATION, binding.sessionID, { agent: binding.agent });
    } catch (error) {
      if (isUnknownAgentRefusal(error, binding.agent)) refusals.set(key, error);
      throw error;
    }
  };
}
