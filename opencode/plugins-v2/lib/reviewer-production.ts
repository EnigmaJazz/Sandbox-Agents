/**
 * Q178 S4-3a-1: the process-wide reviewer owner state (opening plan r4 §0, §0a, §3.1, §3.2 steps 4-9).
 *
 * One state per process, reference counted: the lease, one random 128-bit `mainGeneration`, one admission
 * mutex, the in-flight registry and the sweep proof bound to the attested `startID`. NOT wired into production:
 * nothing in the production entry imports this module, and production still passes UNAVAILABLE_SWEEP (row G2).
 *
 * Q178 S4-3a-2 (same file, below the owner state): the invocation runner, `createInvoker`. Also NOT wired.
 *
 * Refusals carry a closed code and a fixed reason only. No path, id, cursor or upstream text crosses into a
 * refusal, and this module writes no log line. Gate 1: NOT installed. Delivery is manual (S17).
 */
import { lstat as fsLstat, stat as fsStat, readFile as fsReadFile } from "fs/promises";
import { join } from "path";
import {
  CLEANUP_BUDGET_MS, FENCE_SCHEMA, PROCESS_SLOTS, STARTUP_SWEEP_BUDGET_MS, processShared, acquireLease, appendFenceRecord, createFenceDurably, syncFenceDirectory,
  createFenceProof, createSettlement, latestByInvocation, readFence, recoverWithTermination, relayOwnerPaths, runInvocation, runSweep,
} from "./reviewer-ownership.ts";
import type {
  ClassifyWhy, FenceIO, FenceRecord, FenceState, InvocationApi, InvokeAnswer, InvokeDetail, InvokeStep, Lease, LeaseSeams, RecoverySeams, SessionApi,
  SettlementCode, Slots, SweepStep,
} from "./reviewer-ownership.ts";
export type { ClassifyWhy, InvokeAnswer, InvokeDetail, InvokeStep, SettlementCode } from "./reviewer-ownership.ts";
import { RELAY_DEADLINE_MS, RelayRefusal, createNodeTransportSpawn, startRelay } from "../../plugins/lib/reviewer-relay-core.ts";
import type { Relay, TransportSpawn } from "../../plugins/lib/reviewer-relay-core.ts";
/** Q178 S4-3l: how long a refused invocation waits for the provider to settle the lens slot. */
export const LENS_RELEASE_MS = 10_000;
import { refusalCodeFor, reviewerTree, sessionCursorAnchor } from "./reviewer-server-client.ts";
import type { Q178RefusalCode, ReviewerClientCause } from "./reviewer-server-client.ts";

/**
 * Q178 S2: the closed relay-core refusal codes. Only this code is an input to the caller mapping; a provider
 * reason, cause, detail, refusal text or child stderr is never projected into a caller code.
 */
type RelayCoreCode =
  | "reviewer_relay_root_refused" | "reviewer_relay_policy_refused" | "reviewer_relay_environment_refused"
  | "reviewer_relay_session_lookup_failed" | "reviewer_relay_frame_refused" | "reviewer_relay_frame_malformed"
  | "reviewer_relay_frame_oversized" | "reviewer_relay_stderr_oversized" | "reviewer_relay_deadline_expired"
  | "reviewer_relay_aborted" | "reviewer_relay_disposed" | "reviewer_relay_completion_duplicate"
  | "reviewer_relay_concurrency_refused" | "reviewer_relay_child_exited" | "reviewer_relay_spawn_failed"
  | "reviewer_relay_task_refused" | "local_reviewer_refused";
/** Total over every core literal and the untyped `thrown` case; every other value takes the fallback. */
const RELAY_REFUSAL_CODE: Readonly<Record<RelayCoreCode | "thrown", Q178RefusalCode>> = Object.freeze({
  reviewer_relay_root_refused: "permission_denied",
  reviewer_relay_policy_refused: "permission_denied",
  reviewer_relay_environment_refused: "capability",
  reviewer_relay_session_lookup_failed: "reviewer_unavailable",
  reviewer_relay_frame_refused: "reviewer_relay_frame_refused",
  reviewer_relay_frame_malformed: "reviewer_relay_frame_refused",
  reviewer_relay_frame_oversized: "reviewer_relay_frame_refused",
  reviewer_relay_stderr_oversized: "reviewer_unavailable",
  reviewer_relay_deadline_expired: "deadline",
  reviewer_relay_aborted: "aborted",
  reviewer_relay_disposed: "reviewer_unavailable",
  reviewer_relay_completion_duplicate: "local_reviewer_refused",
  reviewer_relay_concurrency_refused: "reviewer_unavailable",
  reviewer_relay_child_exited: "reviewer_unavailable",
  reviewer_relay_spawn_failed: "reviewer_unavailable",
  reviewer_relay_task_refused: "local_reviewer_refused",
  local_reviewer_refused: "local_reviewer_refused",
  thrown: "reviewer_unavailable",
});
/** Own-property membership only: an inherited key or an unknown string is `reviewer_unavailable`. */
export function mapRelayRefusalCode(code: string | undefined): Q178RefusalCode {
  if (code === undefined || !Object.prototype.hasOwnProperty.call(RELAY_REFUSAL_CODE, code)) return "reviewer_unavailable";
  return RELAY_REFUSAL_CODE[code as RelayCoreCode | "thrown"];
}

/** The only home source. There is no fallback: the process HOME is an overlay (start-secure-opencode-v2:101-105). */
export const RELAY_HOME_ENV = "OPENCODE_V2_RELAY_HOME";

/** The fixed reasons. A reason names the failed step and nothing else. */
export type AdmitReason =
  | "no_home" | "closing" | "lease" | "opening" | "attest" | "lease_changed" | "start_id_changed" | "sweep"
  | "slots" | "fence" | "retire" | "termination_latch" | "fence_not_clear" | "internal";
/** Q178 S4-3f: a sweep step, or the fence read or lease proof that runs before it. */
export type SweepBlockStep = SweepStep | "fence_read" | "lease";
export type AdmitResult =
  | { ok: true; attested: Attested; mainGeneration: string }
  | { ok: false; code: Q178RefusalCode; reason: AdmitReason };

/**
 * The one process-wide attested value. It carries everything `bind` needs, so every plugin instance binds from
 * the FIRST reference's attestation instead of keeping its own accepted record (which may never have attested).
 */
export interface Attested {
  readonly startID: string;
  readonly api: InvocationApi;
  readonly agents: InvocationBinding["agents"];
  readonly readiness: InvocationBinding["readiness"];
}
export type AttestOutcome = { ok: true; value: Attested } | { ok: false; cause: ReviewerClientCause };

export interface OpeningStat { key: string; regular: boolean; }
export interface ProductionDeps {
  /** Default: process.env[RELAY_HOME_ENV]. Absent or empty refuses every admission. */
  home?: string;
  /** Injected: the real client wiring (anchor, manifest digest, HTTP) is built by a later slice. */
  attest: () => Promise<AttestOutcome>;
  /** Injected: the startID that the record now names, read again at sweep entry. Undefined means unreadable. */
  currentStartID: (attested: Attested) => Promise<string | undefined>;
  /** The fixed reviewer location directory and the configured reviewer agents (sweep inputs). */
  location: string;
  agents: ReadonlySet<string>;
  /** Default: PROCESS_SLOTS.live (invocations of this process with a live reservation). */
  live?: () => ReadonlySet<string>;
  acquireLease?: (path: string, seams?: LeaseSeams) => Promise<Lease | undefined>;
  leaseSeams?: LeaseSeams;
  fenceIO?: FenceIO;
  expectedUid?: number;
  recovery?: RecoverySeams;
  lstatPath?: (path: string) => Promise<unknown>;
  openingStat?: (path: string) => Promise<OpeningStat>;
  openingRead?: (path: string) => Promise<string>;
  sweepBudgetMs?: number;
  /** Default CLEANUP_BUDGET_MS: one deadline for the whole known-id retirement pass (Codex S4-3a-1 r1 B3). */
  retireBudgetMs?: number;
  nowMs?: () => number;
  setTimer?: (ms: number, fire: () => void) => () => void;
  /** Called with the fixed reason of each refusal (tests only). Never carries a path or id. */
  onRefuse?: (reason: AdmitReason) => void;
  /** Q178 S4-3f: the fixed step that failed the startup sweep. Content-free; a hook never changes the decision. */
  onSweepBlocked?: (step: SweepBlockStep) => void;
}

/** One in-flight invocation: S4-3a-2 fills the registry. `settled` resolves after the Go child has closed. */
export interface InFlight { abort(): void; settled: Promise<unknown>; }

export interface OwnerState {
  readonly mainGeneration: string;
  /**
   * `reserve` (plan §3.2 step 3) runs INSIDE the admission mutex, before the lease check (B2): false refuses `slots`
   * (`reviewer_unavailable`) with no further step. A reservation it made is released by the caller.
   */
  admit(request: { agent: string; reserve?: () => boolean }): Promise<AdmitResult>;
  /** Undefined when the owner is closing: the caller must refuse. The returned function unregisters. */
  registerInFlight(entry: InFlight): (() => void) | undefined;
}
export interface OwnerReference extends OwnerState {
  /** Idempotent. The last reference runs the dispose order of plan §0 B2. */
  dispose(): Promise<void>;
}

// Relay-owner deny patterns (opencode.json `permission.read`), spelled as in the staged fragment.
const OWNER_DIR = "/.local/share/opencode-v2/state/q178-relay-owner";
const DENY_PATTERNS: readonly string[] = [`**${OWNER_DIR}`, `**${OWNER_DIR}/**`];

const hex128 = (): string => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
const refuse = (reason: AdmitReason, code: Q178RefusalCode = "cleanup_blocked"): AdmitResult => ({ ok: false, code, reason });

class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(op: () => Promise<T>): Promise<T> {
    const next = this.tail.then(op, op);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

type SweepOutcome = { startID: string; promise: Promise<boolean> };

class ProductionOwner {
  readonly mainGeneration = hex128();
  refs = 0;
  closing = false;
  private readonly mutex = new Mutex();
  private readonly inFlight = new Set<InFlight>();
  /** Fence appends started by retirement. Dispose waits for them before the lease is released (Codex r2 N1). */
  private readonly writes = new Set<Promise<unknown>>();
  private sweep: SweepOutcome | undefined;
  private openingCache: { key: string; ok: boolean } | undefined;
  private disposing: Promise<void> | undefined;

  constructor(private readonly deps: ProductionDeps, private readonly home: string | undefined, private lease: Lease | undefined) {}

  private paths() { return relayOwnerPaths(this.home as string); }
  private live(): ReadonlySet<string> { return (this.deps.live ?? (() => PROCESS_SLOTS.live()))(); }

  registerInFlight = (entry: InFlight): (() => void) | undefined => {
    if (this.closing) return undefined;
    this.inFlight.add(entry);
    return () => { this.inFlight.delete(entry); };
  };

  admit = (request: { agent: string; reserve?: () => boolean }): Promise<AdmitResult> => {
    if (this.home === undefined) return Promise.resolve(this.refused("no_home"));
    if (this.closing) return Promise.resolve(this.refused("closing"));
    return this.mutex.run(async () => {
      try { return await this.admitLocked(request.reserve); } catch { return this.refused("internal"); }
    });
  };

  private refused(reason: AdmitReason, code: Q178RefusalCode = "cleanup_blocked"): AdmitResult {
    try { this.deps.onRefuse?.(reason); } catch { /* a hook never changes the decision */ }
    return refuse(reason, code);
  }

  /** Steps 4-9 of plan §3.2 under the one mutex (§0 B2). The mutex is released before inference. */
  private async admitLocked(reserve?: () => boolean): Promise<AdmitResult> {
    if (this.closing) return this.refused("closing");
    if (reserve !== undefined && reserve() !== true) return this.refused("slots", "reviewer_unavailable"); // step 3
    const { lease } = this;
    if (lease === undefined || (await lease.verify()) !== true) return this.refused("lease"); // step 4
    if (!(await this.openingOk())) return this.refused("opening"); // step 5: before any sweep mutation
    const attest = await this.deps.attest(); // step 6: a failure mutates nothing
    if (!attest.ok) return this.refused("attest", refusalCodeFor(attest.cause, "authenticated"));
    const attested = attest.value;
    if (!/^[0-9a-f]{32}$/.test(attested.startID)) return this.refused("attest");
    // Step 7: recheck the attested startID, then the lease inode LAST, at sweep entry (Codex S4-3a-1 r1 B2): no
    // await sits between this lease proof and the sweep start, so a lease replaced during the startID read refuses.
    if ((await this.deps.currentStartID(attested)) !== attested.startID) return this.refused("start_id_changed");
    if ((await lease.verify()) !== true) return this.refused("lease_changed");
    if (!(await this.sweepProved(attested, lease))) return this.refused("sweep");
    if (this.closing) return this.refused("closing");
    const paths = this.paths();
    const io = this.deps.fenceIO;
    const uid = this.deps.expectedUid;
    // Known-id retirement (§0 B1): only after authenticated absence of that exact id.
    const read = await readFence(paths.fence, io, uid);
    if (!read.ok) return this.refused("fence");
    const retire = await this.retireKnown(read.records, attested, lease, paths, io, uid);
    if (retire !== "ok") return this.refused(retire);
    // Step 8 and the §0a latch: any object at the termination path refuses unless this admission recovered.
    if (await this.terminationExists(paths.termination)) {
      const outcome = await recoverWithTermination(paths, { attestedStartID: attested.startID, sweepComplete: true, lease }, { ...this.deps.recovery, ...(io === undefined ? {} : { io }), ...(uid === undefined ? {} : { expectedUid: uid }) });
      if (outcome !== "recovered") return this.refused("termination_latch");
    }
    // Step 9: the fence must read clear, or account only for live reservations of this process.
    if (!(await createFenceProof(paths.fence, io, () => this.live()).check())) return this.refused("fence_not_clear");
    return { ok: true, attested, mainGeneration: this.mainGeneration };
  }

  /**
   * Known-id retirement (§0 B1) under ONE bounded cleanup deadline (Codex S4-3a-1 r1 B3): the deadline aborts the
   * signal AND settles the pass as a refusal, so a stalled GET can neither hold the admission mutex nor block
   * dispose past the budget. A late answer after the deadline writes nothing.
   */
  private retireKnown(records: readonly FenceRecord[], attested: Attested, lease: Lease, paths: ReturnType<typeof relayOwnerPaths>, io: FenceIO | undefined, uid: number | undefined): Promise<"ok" | "retire" | "lease_changed"> {
    const controller = new AbortController();
    let expired = false;
    const setTimer = this.deps.setTimer ?? ((ms: number, fire: () => void) => { const h = setTimeout(fire, ms); return () => clearTimeout(h); });
    const work = (async (): Promise<"ok" | "retire" | "lease_changed"> => {
      const live = this.live();
      for (const rec of latestByInvocation(records).values()) {
        if (rec.state === "retired" || live.has(rec.invocationID) || rec.sessionID === undefined) continue;
        if (rec.state === "creating" || rec.state === "prompting" || rec.state === "reserved") continue; // ambiguous: owner path only
        if ((await attested.api.get(rec.sessionID, controller.signal)).kind !== "absent" || expired) return "retire";
        if ((await lease.verify()) !== true || expired) return expired ? "retire" : "lease_changed";
        const retired: FenceRecord = { schema: rec.schema, mainGeneration: rec.mainGeneration, startID: rec.startID, invocationID: rec.invocationID, state: "retired", sessionID: rec.sessionID };
        const write = appendFenceRecord(paths, retired, io, uid);
        this.writes.add(write);
        void write.finally(() => this.writes.delete(write)).catch(() => {});
        if (!(await write)) return "retire";
      }
      return "ok";
    })().catch(() => "retire" as const);
    return new Promise((resolve) => {
      const cancel = setTimer(this.deps.retireBudgetMs ?? CLEANUP_BUDGET_MS, () => { expired = true; controller.abort(); resolve("retire"); });
      void work.then((r) => { cancel(); resolve(expired ? "retire" : r); });
    });
  }

  /** Single flight, bound to the attested startID. A failed sweep is not retried on the same startID. */
  private async sweepProved(attested: Attested, lease: Lease): Promise<boolean> {
    if (this.sweep === undefined || this.sweep.startID !== attested.startID) {
      this.sweep = { startID: attested.startID, promise: this.runSweepOnce(attested, lease) };
    }
    return this.sweep.promise;
  }

  private sweepBlocked(step: SweepBlockStep): false {
    try { this.deps.onSweepBlocked?.(step); } catch { /* a hook never changes the decision */ }
    return false;
  }

  private async runSweepOnce(attested: Attested, lease: Lease): Promise<boolean> {
    try {
      const paths = this.paths();
      const read = await readFence(paths.fence, this.deps.fenceIO, this.deps.expectedUid);
      if (!read.ok) return this.sweepBlocked("fence_read");
      // Codex S4-3a-1 r2 B2: the LAST lease proof sits after the awaited fence read, with no await between it and
      // the sweep start, so a lease replaced during the fence read refuses before any sweep request or mutation.
      if ((await lease.verify()) !== true) return this.sweepBlocked("lease");
      const result = await runSweep({
        api: attested.api, location: this.deps.location, agents: this.deps.agents, currentGeneration: this.mainGeneration,
        liveInvocations: this.live(), fence: read.records, budgetMs: this.deps.sweepBudgetMs ?? STARTUP_SWEEP_BUDGET_MS,
        ...(this.deps.nowMs === undefined ? {} : { nowMs: this.deps.nowMs }),
        ...(this.deps.setTimer === undefined ? {} : { setTimer: this.deps.setTimer }),
      }, sessionCursorAnchor);
      return result.ok ? true : this.sweepBlocked(result.step);
    } catch {
      return this.sweepBlocked("thrown");
    }
  }

  private async terminationExists(path: string): Promise<boolean> {
    try { await (this.deps.lstatPath ?? fsLstat)(path); return true; } catch (e) {
      return (e as { code?: string }).code !== "ENOENT"; // anything but a clean absence counts as present
    }
  }

  /** Supporting B1e check (§0 B3): both deny patterns in the main V2 opencode.json. Cached by inode and mtime. */
  private async openingOk(): Promise<boolean> {
    try {
      const path = join(reviewerTree(this.home as string).anchorRoot, "opencode.json");
      const stat = await (this.deps.openingStat ?? defaultOpeningStat)(path);
      if (!stat.regular) return false;
      if (this.openingCache?.key === stat.key) return this.openingCache.ok;
      const text = await (this.deps.openingRead ?? ((p: string) => fsReadFile(p, "utf8")))(path);
      const ok = denyPresent(text);
      this.openingCache = { key: stat.key, ok };
      return ok;
    } catch {
      return false;
    }
  }

  /** Plan §0 B2 order: closing, drain admissions under the mutex, abort in-flight, settle, release the lease last. */
  dispose(): Promise<void> {
    this.closing = true;
    this.disposing ??= (async () => {
      await this.mutex.run(async () => undefined);
      const entries = [...this.inFlight];
      for (const e of entries) { try { e.abort(); } catch { /* keep aborting the rest */ } }
      await Promise.allSettled(entries.map((e) => e.settled));
      this.inFlight.clear();
      // A retirement append that outlived its admission deadline still finishes under the lease (Codex r2 N1).
      await Promise.allSettled([...this.writes]);
      try { await this.lease?.release(); } catch { /* released as far as possible */ }
      this.lease = undefined;
    })();
    return this.disposing;
  }
  isDisposing(): boolean { return this.disposing !== undefined; }
  disposed(): Promise<void> { return this.disposing ?? Promise.resolve(); }
}

const defaultOpeningStat = async (path: string): Promise<OpeningStat> => {
  const s = await fsStat(path);
  return { key: `${s.dev}:${s.ino}:${s.mtimeMs}`, regular: s.isFile() };
};

function denyPresent(text: string): boolean {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return false; }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const permission = (parsed as Record<string, unknown>).permission;
  if (permission === null || typeof permission !== "object" || Array.isArray(permission)) return false;
  const read = (permission as Record<string, unknown>).read;
  if (read === null || typeof read !== "object" || Array.isArray(read)) return false;
  return DENY_PATTERNS.every((p) => Object.prototype.hasOwnProperty.call(read, p) && (read as Record<string, unknown>)[p] === "deny");
}

// ---- The process singleton ----
/**
 * Q178 S4-3g: the pinned host loads this plugin more than once in ONE main process (one module copy per load; the
 * live journal shows two `plugin loaded` lines per start). A module-level singleton then gives each copy its own
 * owner, and only the first copy wins the flock: run 5 of Gate 14 check 1 refused `reason=lease` from the other
 * copy. The registry therefore lives in the process-wide state (processShared), so every copy of this module in the
 * process shares ONE owner and ONE lease, with the slot registry and fence queue it reads.
 */
interface OwnerRegistry {
  current: ProductionOwner | undefined;
  /** The ONE pending first-reference initialisation, published before its first await (Codex S4-3a-1 r1 B1). */
  pending: Promise<ProductionOwner> | undefined;
}
const registry: OwnerRegistry = processShared<OwnerRegistry>("ownerRegistry/v1", () => ({ current: undefined, pending: undefined }));

/**
 * Takes one reference. The first reference acquires the lease and draws the generation; later references share
 * both (their `deps` are ignored). With no home the reference refuses every admission and takes no lease. A
 * missing or non-qualifying lease leaves an owner that refuses every admission.
 */
export async function acquireOwnerReference(deps: ProductionDeps): Promise<OwnerReference> {
  for (;;) {
    while (registry.current?.isDisposing()) await registry.current.disposed(); // a reload waits for the old owner to release the lease
    if (registry.current !== undefined) break;
    // Concurrent first references share ONE acquisition: the promise is published synchronously, before any await.
    registry.pending ??= (async () => {
      const raw = deps.home ?? process.env[RELAY_HOME_ENV];
      const home = typeof raw === "string" && raw.length > 0 ? raw : undefined;
      let lease: Lease | undefined;
      if (home !== undefined) {
        try { lease = await (deps.acquireLease ?? acquireLease)(relayOwnerPaths(home).lease, deps.leaseSeams); } catch { lease = undefined; }
      }
      const owner = new ProductionOwner(deps, home, lease);
      registry.current = owner;
      return owner;
    })().finally(() => { registry.pending = undefined; });
    await registry.pending;
  }
  const owner = registry.current as ProductionOwner; // set by the loop above before its break
  owner.refs += 1;
  let done: Promise<void> | undefined;
  return {
    mainGeneration: owner.mainGeneration,
    admit: (request) => (done === undefined ? owner.admit(request) : Promise.resolve(refuse("closing"))),
    registerInFlight: (entry) => (done === undefined ? owner.registerInFlight(entry) : undefined),
    dispose: () => {
      done ??= (async () => {
        owner.refs -= 1;
        if (owner.refs > 0) return;
        const finish = owner.dispose();
        await finish;
        if (registry.current === owner) registry.current = undefined;
      })();
      return done;
    },
  };
}

// ======================================================================================================
// Q178 S4-3a-2: the invocation runner (opening plan r4 §0 B2/B4/B5, §3.2 steps 1-3, §3.4). NOT wired.
// ======================================================================================================

/** The relay contract the V2 host declares to the provider. Pinned equal to the transport plugin's constant by a test. */
export const INVOKER_RELAY_CONTRACT = "gentle-ai.opencode-relay/v2-staged";

/** The validated host binding (B4): the caller session, the tool call id and the reviewer agent, all from the host. */
export interface HostBinding { callerSessionID: string; callerAgent: string; callID: string; agent: string; }
/** The host seams. Each closes once over the immutable plugin setup context; only the binding is per call. */
export interface HostSeams {
  /** The `subagent` permission ask from the plugin setup context, never a tool execute context. Only `true` allows. */
  permission(binding: HostBinding): Promise<boolean>;
  /** Root and depth check over the setup context's session parent chain: the canonical root directory, or undefined to refuse. */
  rootDepth(binding: HostBinding): Promise<string | undefined>;
}
/** What the attested listener supplies for one invocation: the HTTP API, the readiness `agents` map and its re-check. */
export interface InvocationBinding {
  api: InvocationApi;
  agents: Readonly<Record<string, { providerID: string; id: string; variant: string | null }>>;
  readiness(signal: AbortSignal): Promise<"ok" | "mismatch" | "invalid">;
}

export type InvokeReason =
  | "binding" | "no_home" | "permission" | "root_depth" | "closing" | "slots" | "admit" | "bind" | "model" | "aborted"
  | "deadline" | "relay" | "invocation" | "delivery" | "exit";
export type InvokeResult =
  | { ok: true; output: string }
  | { ok: false; code: Q178RefusalCode; reason: InvokeReason };

export interface InvokerDeps {
  owner: OwnerState;
  /** Default: process.env[RELAY_HOME_ENV]. Absent or empty refuses (no fallback). */
  home?: string;
  host: HostSeams;
  /** Injected: builds the invocation API and readiness re-check for the attested listener. Undefined refuses. */
  bind: (attested: Attested) => InvocationBinding | undefined;
  /** The fixed reviewer location directory. */
  location: string;
  /** Default: PROCESS_SLOTS (the registry the owner's fence proof reads through `live`). */
  slots?: Slots;
  spawn?: TransportSpawn;
  realpath?: (path: string) => string;
  env?: Record<string, string | undefined>;
  runtimeDirectory?: string;
  fenceIO?: FenceIO;
  expectedUid?: number;
  lstatPath?: (path: string) => Promise<unknown>;
  deadlineMs?: number;
  nowMs?: () => number;
  setTimer?: (ms: number, fire: () => void) => () => void;
  newInvocationID?: () => string;
  /** Called with the fixed reason of each refusal; the transport journals one content-free stage line from it. Never carries a path, id or prompt. */
  onRefuse?: (reason: InvokeReason) => void;
  /** Q178 S4-3j: the reviewer step that latched the first cause, with its code and last answer kind. Content free. */
  onInvokeStop?: (at: InvokeStep, code: SettlementCode, answer: InvokeAnswer, detail: InvokeDetail) => void;
  /**
   * Q178 S4-3k/S7: the closed relay core code on BOTH refusal paths — when `startRelay` refuses before
   * materialisation, and when `live.complete` refuses during delivery after COMPLETE — or `thrown` for an
   * exception that is not a `RelayRefusal`. Only the code is passed: never the refusal text, provider reason or
   * cause, frame field, child stderr, candidate, prompt, path, session id or credential. Never changes the decision.
   */
  onRelayRefused?: (code: string) => void;
  /** Q178 S4-3l: the closed reason of a refused `classify` step and its identifier field. Journal only. */
  onClassify?: (why: ClassifyWhy, field: string, detail?: { name: string; status: string }) => void;
  /**
   * Q178 S4-3l: after the provider held the prompt and the invocation refused before any completion, the relay sends
   * the explicit "output unavailable" completion so the provider can settle the lens slot. Called with `sent` when
   * the provider answered, or with the closed relay core code (or `thrown`) when it refused. Never changes the result.
   */
  onLensRelease?: (outcome: string) => void;
  /** Q178 S4-3l: test seam for the lens release bound; default `LENS_RELEASE_MS`. */
  lensReleaseMs?: number;
}
export interface InvokeRequest {
  /** Fields come from the host only. A missing call id refuses; there is no `invocationID` substitute (Q7). */
  binding: { callerSessionID?: unknown; callerAgent?: unknown; callID?: unknown; agent?: unknown };
  /** The host-authored Task prompt (the start frame). The materialised prompt comes back from Go. */
  prompt: string;
  signal?: AbortSignal;
}
export interface Invoker { invoke(request: InvokeRequest): Promise<InvokeResult>; }

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;

export function createInvoker(deps: InvokerDeps): Invoker {
  const slots = deps.slots ?? PROCESS_SLOTS;
  const now = deps.nowMs ?? (() => performance.now());
  const deny = (reason: InvokeReason, code: Q178RefusalCode): InvokeResult => {
    try { deps.onRefuse?.(reason); } catch { /* a hook never changes the decision */ }
    return { ok: false, code, reason };
  };

  const invoke = async (request: InvokeRequest): Promise<InvokeResult> => {
    // Step 1, no I/O: the host binding (B4/Q7). Before reserve, spawn or HTTP.
    const b = request.binding;
    if (!nonEmpty(b?.callerSessionID) || !nonEmpty(b?.callerAgent) || !nonEmpty(b?.callID) || !nonEmpty(b?.agent) || !nonEmpty(request.prompt)) return deny("binding", "local_reviewer_refused");
    const binding: HostBinding = { callerSessionID: b.callerSessionID, callerAgent: b.callerAgent, callID: b.callID, agent: b.agent };
    const rawHome = deps.home ?? process.env[RELAY_HOME_ENV];
    if (!nonEmpty(rawHome)) return deny("no_home", "cleanup_blocked");
    const home = rawHome;
    // Step 2: the host permission, then root and depth. No slot, no spawn, no HTTP before both pass.
    let permitted = false;
    try { permitted = (await deps.host.permission(binding)) === true; } catch { permitted = false; }
    if (!permitted) return deny("permission", "permission_denied");
    let cwd: string | undefined;
    try { cwd = await deps.host.rootDepth(binding); } catch { cwd = undefined; }
    if (!nonEmpty(cwd)) return deny("root_depth", "permission_denied"); // s4-plan.md:145-146
    // Step 3: reserve, INSIDE the owner's admission mutex (B2). The deadline is fixed at the reservation and never reset.
    // The fifth live call refuses before any create or spawn.
    const invocationID = (deps.newInvocationID ?? hex128)();
    let deadlineAt = Number.NEGATIVE_INFINITY;
    let release: (() => void) | undefined;
    const reserve = (): boolean => {
      release = slots.reserve({ callerSessionID: binding.callerSessionID, callID: binding.callID, agent: binding.agent, invocationID });
      if (release !== undefined) deadlineAt = now() + (deps.deadlineMs ?? RELAY_DEADLINE_MS);
      return release !== undefined;
    };

    const controller = new AbortController();
    const forward = (): void => controller.abort();
    request.signal?.addEventListener("abort", forward, { once: true });
    if (request.signal?.aborted === true) controller.abort();
    // Child closure (B5): resolves on the transport child's `close` event. Nothing waits on it before a child exists.
    let childClosed: Promise<void> = Promise.resolve();
    const exit: { code: number | null; signal: string | null; seen: boolean } = { code: null, signal: null, seen: false };
    let relay: Relay | undefined;
    let finish!: () => void;
    const settled = new Promise<void>((resolve) => { finish = resolve; });
    const unregister = deps.owner.registerInFlight({ abort: () => controller.abort(), settled });
    let result: InvokeResult;
    try {
      if (unregister === undefined) result = deny("closing", "cleanup_blocked");
      else result = await run();
      if (!result.ok || !exit.seen) relay?.close(); // kill the child; closure is awaited below
    } catch {
      relay?.close();
      result = deny("invocation", "reviewer_unavailable");
    }
    // Every refusal waits for the child to close before the slot is released (B5).
    await childClosed.catch(() => {});
    request.signal?.removeEventListener("abort", forward);
    unregister?.();
    finish();
    release?.();
    return result;

    async function run(): Promise<InvokeResult> {
      // Steps 4-9 run under the S4-3a-1 mutex inside `admit`; the mutex is released before inference (B2).
      const admitted = await deps.owner.admit({ agent: binding.agent, reserve });
      if (!admitted.ok) return admitted.reason === "slots" ? deny("slots", "reviewer_unavailable") : deny("admit", admitted.code);
      if (controller.signal.aborted) return deny("aborted", "aborted");
      if (deadlineAt - now() <= 0) return deny("deadline", "deadline"); // before any spawn
      const { attested, mainGeneration } = admitted;
      let bound: InvocationBinding | undefined;
      try { bound = deps.bind(attested); } catch { bound = undefined; }
      if (bound === undefined) return deny("bind", "capability");
      const agents = bound.agents;
      const entry = agents !== null && typeof agents === "object" && Object.prototype.hasOwnProperty.call(agents, binding.agent) ? agents[binding.agent] : undefined;
      if (entry === undefined || !nonEmpty(entry.providerID) || !nonEmpty(entry.id) || !(entry.variant === null || nonEmpty(entry.variant))) return deny("model", "capability");
      // Model from the attested readiness record; `variant` is omitted when the record has null.
      const model = { providerID: entry.providerID, id: entry.id, ...(entry.variant === null ? {} : { variant: entry.variant }) };

      // Go transport child: core startRelay (fixed argv, shell:false, allowlist env), remaining deadline only.
      const baseSpawn = deps.spawn ?? createNodeTransportSpawn();
      let late: "aborted" | "deadline" | undefined;
      const spawn: TransportSpawn = (spec, handlers) => {
        let done!: () => void;
        const closed = new Promise<void>((resolve) => { done = resolve; });
        // R3: the deadline and abort are checked again at the spawn itself, after core preflight (root realpath).
        if (controller.signal.aborted) { late = "aborted"; throw new Error("late spawn"); }
        if (deadlineAt - now() <= 0) { late = "deadline"; throw new Error("late spawn"); }
        const child = baseSpawn(spec, {
          ...handlers,
          close: (code, signal) => { exit.code = code; exit.signal = signal; exit.seen = true; done(); handlers.close(code, signal); },
        });
        childClosed = closed; // only a real child can close: a synchronous spawn throw never reaches this line
        return child;
      };
      let materialised: string;
      // S4-3l: the release grace applies only to a refusal after the prompt and before the normal completion.
      // - The core relay gets its own abort. The invocation abort reaches it before the prompt is held and after the
      //   normal completion was sent, exactly as before; between those points runInvocation settles the abort and
      //   the release frame is written before the kill.
      // - The core deadline is the invocation deadline plus the release bound, so the core timer cannot kill the child
      //   before the release. A production timer at the invocation deadline keeps the old behaviour outside the
      //   grace window: before the prompt it refuses `deadline`; after the normal completion it kills the child.
      const releaseMs = deps.lensReleaseMs ?? LENS_RELEASE_MS;
      const relayAbort = new AbortController();
      let promptHeld = false;
      let normalSent = false;
      const forwardRelay = (): void => { if (!promptHeld || normalSent) relayAbort.abort(); };
      controller.signal.addEventListener("abort", forwardRelay);
      if (controller.signal.aborted) relayAbort.abort();
      const armTimer = deps.setTimer ?? ((ms: number, fire: () => void) => { const h = setTimeout(fire, ms); return () => clearTimeout(h); });
      let cancelDeadline: () => void = () => {};
      try {
        relay = startRelay({
          cwd, prompt: request.prompt, agent: binding.agent, relayContract: INVOKER_RELAY_CONTRACT, home, spawn,
          signal: relayAbort.signal, deadlineMs: Math.max(1, deadlineAt - now()) + releaseMs,
          ...(deps.env === undefined ? {} : { env: deps.env }),
          ...(deps.realpath === undefined ? {} : { realpath: deps.realpath }),
          ...(deps.runtimeDirectory === undefined ? {} : { runtimeDirectory: deps.runtimeDirectory }),
        });
        // Armed after startRelay: on an equal delay (no release bound) the core timer fires first, as before.
        const started = relay;
        cancelDeadline = armTimer(Math.max(0, deadlineAt - now()), () => {
          if (!promptHeld) { late = "deadline"; relayAbort.abort(); } else if (normalSent) started.close();
        });
        materialised = (await relay.prompt).prompt; // the provider-materialised bytes: `text`, byte for byte
        promptHeld = true;
      } catch (e) {
        cancelDeadline();
        // Only the closed core code is read; core text and child stderr never cross into the refusal.
        if (late === "aborted") return deny("aborted", "aborted");
        if (late === "deadline") return deny("deadline", "deadline");
        const code = e instanceof RelayRefusal ? e.code : undefined;
        try { deps.onRelayRefused?.(code ?? "thrown"); } catch { /* a hook never changes the decision */ }
        const mapped = mapRelayRefusalCode(code);
        if (code === "reviewer_relay_root_refused") return deny("root_depth", mapped); // s4-plan.md:145-146
        if (code === "reviewer_relay_deadline_expired") return deny("deadline", mapped);
        if (code === "reviewer_relay_aborted") return deny("aborted", mapped);
        return deny("relay", mapped);
      }
      const live = relay;
      try {
        // A prompt that arrives after the invocation deadline is the old core deadline refusal, with no release.
        if (deadlineAt - now() <= 0) return deny("deadline", "deadline");
        return await afterPrompt();
      } finally {
        cancelDeadline();
        controller.signal.removeEventListener("abort", forwardRelay);
      }

      async function afterPrompt(): Promise<InvokeResult> {

      const paths = relayOwnerPaths(home);
      const fenceExists = async (): Promise<boolean> => {
        try { await (deps.lstatPath ?? fsLstat)(paths.fence); return true; } catch (e) { return (e as { code?: string }).code !== "ENOENT"; }
      };
      // Fence mark: createFenceDurably when absent, else appendFenceRecord after a directory fsync. A failed create
      // always refuses (no fallback): a file it left behind is not proved durable. An existing fence is trusted only
      // after its directory entry is fsynced, so an empty or partial file from an earlier failed create cannot
      // authorize a reviewer create on its own.
      // S4-3n: the reviewer session bound before the prompt; the owned executor returns it to the host.
      let reviewerSessionID: string | undefined;
      const mark = async (state: FenceState, sessionID?: string): Promise<boolean> => {
        if (state === "created" && sessionID !== undefined) reviewerSessionID = sessionID;
        const record: FenceRecord = { schema: FENCE_SCHEMA, mainGeneration, startID: attested.startID, invocationID, state, ...(sessionID === undefined ? {} : { sessionID }) };
        if (!(await fenceExists())) return createFenceDurably(paths, record, deps.fenceIO);
        if (!(await syncFenceDirectory(paths, deps.fenceIO))) return false;
        return appendFenceRecord(paths, record, deps.fenceIO, deps.expectedUid);
      };
      // B5: the Go-admitted value counts only if the send returned it; a throw or a non-string is a failed send.
      const sent: { ok: boolean; output?: string; attempted: boolean } = { ok: false, attempted: false };
      // Q178 S4: only the closed core code of a `RelayRefusal` is retained from a failed COMPLETE.
      let deliveryCode: string | undefined;
      // S4-3l: a refusal after the prompt still completes the provider dispatch, with no output, exactly once.
      const releaseLens = async (): Promise<void> => {
        if (sent.attempted) return;
        sent.attempted = true;
        let outcome = "sent";
        // Bounded: the provider gets LENS_RELEASE_MS to answer; the child is killed after this either way.
        let cancel: (() => void) | undefined;
        const bound = new Promise<"timeout">((resolve) => {
          cancel = deps.setTimer !== undefined ? deps.setTimer(releaseMs, () => resolve("timeout"))
            : ((t) => () => clearTimeout(t))(setTimeout(() => resolve("timeout"), releaseMs));
        });
        try { if ((await Promise.race([live.complete(undefined), bound])) === "timeout") outcome = "timeout"; }
        catch (e) { outcome = e instanceof RelayRefusal ? e.code : "thrown"; }
        finally { cancel?.(); }
        try { deps.onLensRelease?.(outcome); } catch { /* a hook never changes the decision */ }
      };
      const settlement = createSettlement();
      const outcome = await runInvocation({
        api: bound.api, agent: binding.agent, location: deps.location, model, text: materialised, generation: mainGeneration, invocationID,
        mark, settlement, deadlineAt, signal: controller.signal, readiness: (signal) => (bound as InvocationBinding).readiness(signal),
        sendComplete: async (output: string) => {
          sent.attempted = true;
          normalSent = true;
          if (controller.signal.aborted) relayAbort.abort();
          try {
            const admittedOutput = await live.complete(output);
            sent.ok = typeof admittedOutput === "string" && admittedOutput.length > 0;
            if (sent.ok) sent.output = admittedOutput;
          } catch (e) {
            sent.ok = false;
            deliveryCode = e instanceof RelayRefusal ? e.code : undefined;
            try { deps.onRelayRefused?.(deliveryCode ?? "thrown"); } catch { /* a hook never changes the decision */ }
          }
          return sent.ok;
        },
        ...(deps.nowMs === undefined ? {} : { nowMs: deps.nowMs }),
        ...(deps.setTimer === undefined ? {} : { setTimer: deps.setTimer }),
        ...(deps.onInvokeStop === undefined ? {} : { onStop: deps.onInvokeStop }),
        ...(deps.onClassify === undefined ? {} : { onClassify: deps.onClassify }),
      });
      if (outcome.settled.kind !== "complete") { await releaseLens(); return deny("invocation", outcome.settled.code); }
      if (!outcome.completeSent || !sent.ok || sent.output === undefined) {
        // Q178 S4: abort wins, then expiry, then the mapped relay code. The reason stays `delivery`; a failed
        // delivery never returns ok, sends a second COMPLETE, or frees the slot before the child closes.
        if (controller.signal.aborted) return deny("delivery", "aborted");
        if (deadlineAt - now() <= 0) return deny("delivery", "deadline");
        return deny("delivery", mapRelayRefusalCode(deliveryCode));
      }
      // The result counts only after the child exited with status 0 and stdout reached EOF (the `close` event).
      await childClosed;
      // An aborted or expired call is a refusal even if Go sent a result before EOF.
      if (controller.signal.aborted) return deny("aborted", "aborted");
      if (deadlineAt - now() <= 0) return deny("deadline", "deadline");
      if (!exit.seen || exit.code !== 0 || exit.signal !== null) return deny("exit", "reviewer_unavailable");
      if (reviewerSessionID === undefined) return deny("delivery", "reviewer_unavailable");
      return { ok: true, output: sent.output, sessionID: reviewerSessionID };
      }
    }
  };
  return { invoke };
}
