/**
 * OpenCode V2 entry for the reviewer relay transport (docs/upgrades/opencode-v2.md, workstream V4).
 *
 * Sandboxed agents have no shell by design, so the host-side plugin runs the provider transport child for the
 * `asi-review-*` reviewer Tasks. The relay logic is the host-neutral ./../plugins/lib/reviewer-relay-core.ts (shared
 * with V1); ./lib/relay-v2.ts maps the V2 hooks onto it (tested in broker/tests/v2-reviewer-relay.test.ts). This file
 * wires the V2 context: the per-session directory comes from `ctx.session.get`, broker access from the shared client,
 * and session events from `ctx.event.subscribe`.
 *
 * Sorts after `00-routing-guard.ts`, so the guard refuses first. Setup runs once per directory, so several instances
 * can exist; the core's process-global registry already deduplicates them.
 *
 * Gate 1: NOT installed. Delivery is manual (S17): the USER reviews this diff and installs the exact bytes by hand.
 */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { brokerSocketPath, createBrokerClient, type BrokerClient } from "../plugins/lib/broker-client.ts";
import {
  RELAY_AGENTS, createAllowlistedRootLoader, createReviewerRelayHooks, selectCanonicalSessionRoot,
  type SessionLookupClient, type TransportSpawn,
} from "../plugins/lib/reviewer-relay-core.ts";
import { createRelayV2Handlers, createOwnedRecords, installOwnedSubagent, type ReviewerDispatch } from "./lib/relay-v2.ts";
import {
  acquireOwnerReference, createInvoker, RELAY_HOME_ENV,
  type AdmitReason, type SweepBlockStep, type AttestOutcome, type Attested, type InvocationBinding, type InvokeReason, type Invoker, type OwnerReference,
  type ClassifyWhy, type InvokeAnswer, type InvokeDetail, type InvokeStep, type SettlementCode,
} from "./lib/reviewer-production.ts";
import { CLASSIFY_ERROR_NAMES, CLASSIFY_FIELDS } from "./lib/reviewer-ownership.ts";
import {
  ANCHOR_RELATIVE, AcceptedAttestation, REVIEWER_ORIGIN, createReviewerSessionHttp, makeSeams,
  readAttestation, recheckAttestation, reviewerTree,
} from "./lib/reviewer-server-client.ts";
import { readAnchorBytesAtUse, validateAnchorBytes, type ReviewerClientCause } from "./lib/reviewer-server-client.ts";
import { hostPermission, hostRootDirectory } from "./lib/reviewer-host.ts";

/** The provider admits a 2.x OpenCode runtime only under this declaration (gentle-ai 4 managed V2 relay). */
export const V2_RELAY_CONTRACT = "gentle-ai.opencode-relay/v2-staged";

/** Q178 S4-3d: the fixed post-dispatch stages; one invocation refusal maps to exactly one stage. */
export type TransportRefusalStage = "permission" | "root" | "invoke";
export function transportRefusalStage(reason: string): TransportRefusalStage {
  return reason === "permission" ? "permission" : reason === "root_depth" ? "root" : "invoke";
}

/**
 * Q178 S4-3e: content-free diagnostic tokens for a refused owned invocation. Each table is total over its closed
 * union (a new member fails the type check), and a value outside the table journals as `other`, so no path,
 * session id, prompt, agent text or credential can reach a line. None of these lines carries `stage=`.
 */
const INVOKE_TOKENS: Readonly<Record<InvokeReason, true>> = Object.freeze({
  binding: true, no_home: true, permission: true, root_depth: true, closing: true, slots: true, admit: true, bind: true,
  model: true, aborted: true, deadline: true, relay: true, invocation: true, delivery: true, exit: true,
});
const ADMIT_TOKENS: Readonly<Record<AdmitReason, true>> = Object.freeze({
  no_home: true, closing: true, lease: true, opening: true, attest: true, lease_changed: true, start_id_changed: true,
  sweep: true, slots: true, fence: true, retire: true, termination_latch: true, fence_not_clear: true, internal: true,
});
const CAUSE_TOKENS: Readonly<Record<ReviewerClientCause, true>> = Object.freeze({
  "anchor-hash": true, "anchor-shape": true, "record-unsafe": true, "record-bytes": true, "record-shape": true,
  "record-digest": true, "record-measured-mismatch": true, "seed-unsafe": true, "record-changed": true,
  "record-absent": true, "anonymous-accepted": true, "origin-unpinned": true, "anonymous-other": true, transport: true,
  "authenticated-401": true, "authenticated-403": true, "version-mismatch": true, "redirect-refused": true,
  deadline: true, "stream-overflow": true, capability: true,
});
const SWEEP_TOKENS: Readonly<Record<SweepBlockStep, true>> = Object.freeze({
  list: true, end: true, cursor: true, pages: true, duplicate: true, active: true, unexplained: true, recheck: true,
  interrupt: true, running: true, remove: true, absent: true, budget: true, unstable: true, thrown: true, fence_read: true, lease: true,
});
export function sweepBlockedLine(step: unknown): string {
  return `[reviewer-relay] owned sweep blocked at=${token(SWEEP_TOKENS, step)}`;
}
/** Q178 S4-3j: closed token tables for the reviewer step line. A value outside a table journals as `other`. */
const STEP_TOKENS: Readonly<Record<InvokeStep, true>> = Object.freeze({
  mark: true, create: true, create_proof: true, bound_read: true, bound_proof: true, ready_before: true, prompt: true,
  ack: true, wait: true, active: true, page_budget: true, page: true, page_bytes: true, chain_end: true, chain: true,
  boundary_read: true, boundary: true, classify: true, terminal: true, terminal_proof: true, ready_after: true,
  ready_final: true, thrown: true,
});
const CODE_TOKENS: Readonly<Record<SettlementCode, true>> = Object.freeze({
  local_reviewer_refused: true, permission_denied: true, capability: true, auth: true, reviewer_unavailable: true,
  model_failed: true, readback_invalid: true, deadline: true, aborted: true, cleanup_blocked: true,
});
const ANSWER_TOKENS: Readonly<Record<InvokeAnswer, true>> = Object.freeze({
  none: true, ok: true, absent: true, invalid: true, auth: true, failed: true, stop: true, mismatch: true,
});
const DETAIL_TOKENS: Readonly<Record<InvokeDetail, true>> = Object.freeze({
  none: true, unsent: true, overflow: true, decode: true, shape: true,
});
/** Q178 S4-3k: the closed `RelayRefusal` codes of the relay core, plus `thrown`. Anything else journals as `other`. */
const RELAY_CODE_TOKENS: Readonly<Record<string, true>> = Object.freeze({
  reviewer_relay_root_refused: true, reviewer_relay_policy_refused: true, reviewer_relay_session_lookup_failed: true,
  reviewer_relay_environment_refused: true, reviewer_relay_frame_malformed: true, reviewer_relay_frame_oversized: true,
  reviewer_relay_frame_refused: true, reviewer_relay_stderr_oversized: true, reviewer_relay_deadline_expired: true,
  reviewer_relay_child_exited: true, reviewer_relay_spawn_failed: true, reviewer_relay_aborted: true,
  reviewer_relay_disposed: true, reviewer_relay_completion_duplicate: true, reviewer_relay_concurrency_refused: true,
  reviewer_relay_task_refused: true, local_reviewer_refused: true, thrown: true,
});
export function relayRefusedLine(code: unknown): string {
  return `[reviewer-relay] owned relay refused code=${token(RELAY_CODE_TOKENS, code)}`;
}
/** Q178 S4-3l: closed `classify` reasons; `field` is re-checked here against the closed `CLASSIFY_FIELDS`, else `other`. */
const CLASSIFY_TOKENS: Readonly<Record<ClassifyWhy, true>> = Object.freeze({
  none: true, idle_time: true, terminal_shape: true, terminal_outcome: true, terminal_error: true, terminal_failed: true,
  count: true, kinds: true, user: true, assistant_keys: true, agent: true, model: true, finish: true, cost: true,
  tokens: true, time: true, content: true, part: true, output_empty: true, output_size: true,
});
export function classifyRefusedLine(why: unknown, field: unknown): string {
  const f = typeof field === "string" && CLASSIFY_FIELDS.has(field) ? field : "other";
  return `[reviewer-relay] owned classify refused why=${token(CLASSIFY_TOKENS, why)} field=${f}`;
}
/** Q178: the provider error name and HTTP status of an `extra.error` refusal. Both are re-checked against closed shapes, else `other` / `none`. */
export function classifyErrorLine(detail: unknown): string {
  const d = (typeof detail === "object" && detail !== null ? detail : {}) as { name?: unknown; status?: unknown };
  const name = typeof d.name === "string" && CLASSIFY_ERROR_NAMES.has(d.name) ? d.name : "other";
  const status = typeof d.status === "string" && /^[1-5]\d\d$/.test(d.status) ? d.status : "none";
  return `[reviewer-relay] owned classify error name=${name} status=${status}`;
}
/** Q178 S4-3l: the lens release after a post-prompt refusal: `sent`, `timeout`, a relay core code, or `thrown`. */
export function lensReleaseLine(outcome: unknown): string {
  const known = outcome === "sent" || outcome === "timeout";
  return `[reviewer-relay] owned lens release outcome=${known ? outcome : token(RELAY_CODE_TOKENS, outcome)}`;
}
export function invokeStopLine(at: unknown, code: unknown, answer: unknown, detail: unknown): string {
  return `[reviewer-relay] owned invoke stopped at=${token(STEP_TOKENS, at)} code=${token(CODE_TOKENS, code)}`
    + ` answer=${token(ANSWER_TOKENS, answer)} detail=${token(DETAIL_TOKENS, detail)}`;
}
export type AttestStep = "override" | "anchor" | "roots" | "attestation" | "location" | "thrown";
const ATTEST_STEPS: ReadonlySet<string> = new Set<AttestStep>(["override", "anchor", "roots", "attestation", "location", "thrown"]);
const token = (table: Readonly<Record<string, true>>, value: unknown): string =>
  typeof value === "string" && Object.prototype.hasOwnProperty.call(table, value) ? value : "other";
export function invokeRefusalLine(reason: unknown): string {
  return `[reviewer-relay] owned refusal reason=${token(INVOKE_TOKENS, reason)}`;
}
export function admitRefusalLine(reason: unknown): string {
  return `[reviewer-relay] owned admission refused reason=${token(ADMIT_TOKENS, reason)}`;
}
export function attestRefusalLine(step: unknown, cause: unknown): string {
  const at = typeof step === "string" && ATTEST_STEPS.has(step) ? step : "other";
  return `[reviewer-relay] owned attest refused at=${at} cause=${token(CAUSE_TOKENS, cause)}`;
}

let brokerClientPromise: Promise<BrokerClient> | null = null;

/** Lazy, fail-closed broker client. Never connected at module load. */
function brokerClient(): Promise<BrokerClient> {
  if (!brokerClientPromise) {
    brokerClientPromise = createBrokerClient({ socketPath: brokerSocketPath() }).catch((err) => {
      brokerClientPromise = null; // allow a retry on the next call (fail closed)
      throw err;
    });
  }
  return brokerClientPromise;
}

/** The one broker request function: shared by the core hooks and the owned root authorization. */
const brokerRequest = async (operation: string, sessionID: string, payload?: unknown): Promise<unknown> =>
  (await brokerClient()).request(operation, sessionID, payload);

interface V2Context {
  location: { directory: string };
  /** The setup-context permission ask; it is absent from the per-call tool execute context. */
  permission: { assert(request: any): Promise<unknown> };
  session: {
    get(input: { sessionID: string }): Promise<{ location?: { directory?: string }; parentID?: string | null } | undefined>;
    hook(name: "context", fn: (event: any) => Promise<void>): Promise<unknown>;
  };
  tool: {
    hook(name: "execute.before" | "execute.after", fn: (event: any) => Promise<void>): Promise<unknown>;
    transform(fn: (editor: any) => void | Promise<void>): Promise<unknown>;
  };
  event: { subscribe(): AsyncIterable<{ type: string; data?: unknown }> };
}

/**
 * Production defaults only. Each seam replaces exactly one external boundary so the entry can be driven
 * without module mocking; no default changes behaviour. `env` defaults to `process.env`.
 */
export interface TransportSeams {
  brokerRequest?: (operation: string, sessionID: string, payload: unknown) => Promise<any>;
  fetchImpl?: (url: string, init: any) => Promise<any>;
  spawn?: TransportSpawn;
  env?: Record<string, string | undefined>;
}

export function createReviewerRelayTransport(seams: TransportSeams = {}) {
  const env = seams.env ?? process.env;
  const request = seams.brokerRequest ?? brokerRequest;
  return {
  id: "reviewer-relay-transport",
  async setup(ctx: V2Context) {
    console.log("[reviewer-relay] plugin loaded; reason=setup");
    // The core reads a session's directory through a V1-shaped client; answer it from the V2 session record.
    const client: SessionLookupClient = {
      session: {
        get: async ({ path }) => ({ data: { directory: (await ctx.session.get({ sessionID: path.id }))?.location?.directory } }),
      },
    };
    const core = createReviewerRelayHooks({
      client,
      directory: ctx.location.directory,
      relayContract: V2_RELAY_CONTRACT,
      // The launcher exports the directory holding the V2 `opencode`; the running binary's own directory has only opencode.exe.
      // The server's HOME is an overlay; the provider keeps review authority under the caller's real home.
      ...(env.OPENCODE_V2_RELAY_HOME ? { home: env.OPENCODE_V2_RELAY_HOME } : {}),
      ...(env.OPENCODE_V2_RUNTIME_BIN_DIR ? { runtimeDirectory: env.OPENCODE_V2_RUNTIME_BIN_DIR } : {}),
      worktree: ctx.location.directory,
      // The boot workspace is the process cwd, which is stable for the process lifetime.
      serverRoot: process.cwd(),
      brokerRequest: request,
    });
    // Q178 S4-3b: ONE composition per plugin instance. No fallback to process HOME: an absent
    // relay home composes nothing, and the owned executor refuses before any permission, spawn or
    // HTTP. Dispatch opens only when the owner admits inside `invoker.invoke`.
    const home = env[RELAY_HOME_ENV];
    const owned = createOwnedRecords();
    let owner: OwnerReference | undefined;
    let invoker: Invoker | undefined;
    if (typeof home === "string" && home.length > 0) {
      const tree = reviewerTree(home);
      // The launcher serves V2R_LOCATION from V2R_ROOT, which OPENCODE_V2_REVIEWER_ROOT may override.
      // This is the measured-anchor-location check: an override that disagrees with the home-derived
      // reviewer tree root refuses before any anchor or record read, so location and anchor cannot diverge.
      const override = env.OPENCODE_V2_REVIEWER_ROOT;
      const launcherRoot = typeof override === "string" && override.length > 0
        ? override : join(home, ".local/share/opencode-v2-reviewer");
      const location = join(launcherRoot, "location");
      const agents = new Set(RELAY_AGENTS);
      // One fetch seam reaches both attestation (probe/info) and session HTTP; default stays the real pinned transport.
      const clientSeams = makeSeams(
        seams.fetchImpl === undefined ? {} : { fetch: seams.fetchImpl as never, fetchImpl: seams.fetchImpl as never },
      );
      // Q178 S4-3e: one content-free line per refused attestation: a fixed step token and the closed cause token.
      const attestRefused = (step: AttestStep, cause: ReviewerClientCause): AttestOutcome => {
        console.log(attestRefusalLine(step, cause));
        return { ok: false, cause };
      };
      const attest = async (): Promise<AttestOutcome> => {
        try {
          if (override !== undefined && launcherRoot !== tree.root) return attestRefused("override", "capability");
          const anchor = readAnchorBytesAtUse(tree.anchorRoot, clientSeams);
          if (!anchor.ok) return attestRefused("anchor", anchor.cause);
          const digest = createHash("sha256").update(anchor.value).digest("hex");
          // Strict roots validation on the very bytes whose digest readAttestation checks; never a second read.
          const parsedAnchor = validateAnchorBytes(anchor.value, digest, true);
          if (!parsedAnchor.ok) return attestRefused("roots", "capability");
          const answer = await readAttestation(tree.anchorRoot, tree.root, digest, REVIEWER_ORIGIN, clientSeams);
          if (!answer.ok) return attestRefused("attestation", answer.cause); // detail never crosses
          const accepted = answer.value;
          // The invocation location must be the one anchored by the measured bytes, not a derived guess.
          if (accepted.anchor.roots.location !== location) return attestRefused("location", "capability");
          const readiness = async (): Promise<"ok" | "mismatch" | "invalid"> => {
            const again = recheckAttestation(accepted, tree.root, clientSeams);
            return again.ok ? "ok" : again.cause === "record-changed" ? "mismatch" : "invalid";
          };
          return {
            ok: true,
            value: {
              startID: accepted.startID,
              api: createReviewerSessionHttp(accepted.authorization, clientSeams),
              agents: accepted.record.agents,
              readiness,
            },
          };
        } catch {
          return attestRefused("thrown", "transport");
        }
      };
      // Re-read the record at sweep entry through the shared attested readiness; no instance state.
      const currentStartID = async (attested: Attested): Promise<string | undefined> => {
        const status = await attested.readiness(new AbortController().signal);
        return status === "ok" ? attested.startID : undefined;
      };
      owner = await acquireOwnerReference({
        home, attest, currentStartID, location, agents,
        // Q178 S4-3e: the admission check that refused, as one fixed token. Only the first reference's deps
        // reach the process-wide owner, and every reference passes this same hook.
        onRefuse: (reason) => { console.log(admitRefusalLine(reason)); },
        onSweepBlocked: (step) => { console.log(sweepBlockedLine(step)); },
      });
      // The owner is process-wide: bind only repackages the shared attested value; it holds no accepted record.
      const bind = (attested: Attested): InvocationBinding | undefined => ({
        api: attested.api, agents: attested.agents, readiness: attested.readiness,
      });
      invoker = createInvoker({
        owner, home, location, bind,
        // The refusal journal lines: a fixed stage token, then (S4-3e) the fixed invoke reason token. No path, session id, prompt,
        // agent text or credential can reach it. Every other InvokeReason maps to `invoke`.
        onRefuse: (reason) => {
          console.log(`[reviewer-relay] owned refusal stage=${transportRefusalStage(reason)}`);
          console.log(invokeRefusalLine(reason));
        },
        onInvokeStop: (at, code, answer, detail) => { console.log(invokeStopLine(at, code, answer, detail)); },
        onRelayRefused: (code) => { console.log(relayRefusedLine(code)); },
        onClassify: (why, field, detail) => {
          console.log(classifyRefusedLine(why, field));
          if (detail !== undefined) console.log(classifyErrorLine(detail));
        },
        onLensRelease: (outcome) => { console.log(lensReleaseLine(outcome)); },
        host: {
          // Both seams close over the ONE immutable plugin setup context. The per-call tool execute
          // context carries neither permission.assert nor session.get, so it is never forwarded.
          permission: (b) => hostPermission(ctx, b),
          rootDepth: async (b) => {
            try {
              const root = await hostRootDirectory(ctx, b);
              if (typeof root !== "string" || root.length === 0) return undefined;
              const projectPaths = await createAllowlistedRootLoader(request)();
              return selectCanonicalSessionRoot({
                sessionDirectory: root,
                projectPaths,
                realpath: (path: string) => realpathSync.native(path) as string,
                serverRoot: process.cwd(),
              });
            } catch {
              return undefined;
            }
          },
        },
        ...(seams.spawn === undefined ? {} : { spawn: seams.spawn }),
        ...(env.OPENCODE_V2_RUNTIME_BIN_DIR ? { runtimeDirectory: env.OPENCODE_V2_RUNTIME_BIN_DIR } : {}),
      });
    } else {
      console.warn("[reviewer-relay] no relay home; reviewer dispatch stays closed");
    }
    const gate: ReviewerDispatch | undefined = invoker === undefined ? undefined : {
      invoke: (request) => invoker!.invoke({
        binding: { callerSessionID: request.callerSessionID, callerAgent: request.callerAgent, callID: request.callID, agent: request.agent },
        prompt: request.prompt,
      }),
    };
    // Latch 1 input. The install fills it only after its re-read confirms the owned marker, so a
    // hook can never latch onto a writer that raced the install. The check reads the registered
    // definition live on every call; the transport never duplicates that read.
    const latches: { isOwned?: () => boolean } = {};
    const handlers = createRelayV2Handlers(core, {
      dispatch: gate,
      isOwned: () => latches.isOwned?.() === true,
      owned,
    });

    // Q178 S4-3b: the `before` hook latches and remembers the pending call; it never admits. The
    // `context` hook stays an unconditional refusal. Reviewer work reaches the core only through
    // the owned executor, whose invoker admits via the owner. `handlers.context` is forwarded
    // unchanged, so its throw propagates here and stops a direct reviewer context.
    await ctx.tool.hook("execute.before", (event) => handlers.before(event));
    await ctx.tool.hook("execute.after", (event) => handlers.after(event));
    await ctx.session.hook("context", (event) => handlers.context(event));

    // Q178 S4-3b: replace the built-in `subagent` executor with the owned definition, so a reviewer
    // name is refused before the built-in executor can run it locally. PP-1 is PROVEN: `editor.get`
    // is the reader (`sandbox-tools.ts:64-66` is the same transform shape). Latch 1 binds only to
    // the verified owned marker. A missing transform or a failed install throws nothing and
    // registers nothing: the hooks still refuse. The log names only fixed outcome fields.
    if (typeof ctx.tool.transform === "function") {
      try {
        await ctx.tool.transform((editor) => {
          const outcome = installOwnedSubagent({ editor, dispatch: gate, owned });
          if (outcome.installed && typeof outcome.installedExecute === "function") {
            latches.isOwned = outcome.isOwned;
          }
          console.log(
            `[reviewer-relay] owned subagent installed=${outcome.installed} foundBy=${outcome.foundBy ?? "none"} reason=${outcome.reason ?? "none"}`,
          );
        });
      } catch {
        // Content-free on purpose: an error message could carry a path, so only the fact is logged.
        console.warn("[reviewer-relay] owned subagent transform failed; dispatch stays closed through the hooks");
      }
    } else {
      console.log("[reviewer-relay] owned subagent transform unavailable; dispatch stays closed through the hooks");
    }

    let stopped = false;
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe()) {
          if (stopped) break;
          if (event.type === "session.created" || event.type === "session.deleted") await handlers.event(event as any);
        }
      } catch {
        console.warn("[reviewer-relay] event stream ended; reason=stream");
      }
    })();

    return async () => {
      stopped = true;
      await owner?.dispose();
      await handlers.dispose();
    };
  },
  };
}

export default createReviewerRelayTransport();
