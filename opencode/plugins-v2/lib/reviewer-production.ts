/**
 * Q178 S4-3a-1: the process-wide reviewer owner state (opening plan r4 §0, §0a, §3.1, §3.2 steps 4-9).
 *
 * One state per process, reference counted: the lease, one random 128-bit `mainGeneration`, one admission
 * mutex, the in-flight registry and the sweep proof bound to the attested `startID`. NOT wired into production:
 * nothing in the production entry imports this module, and production still passes UNAVAILABLE_SWEEP (row G2).
 *
 * Refusals carry a closed code and a fixed reason only. No path, id, cursor or upstream text crosses into a
 * refusal, and this module writes no log line. Gate 1: NOT installed. Delivery is manual (S17).
 */
import { lstat as fsLstat, stat as fsStat, readFile as fsReadFile } from "fs/promises";
import { join } from "path";
import {
  CLEANUP_BUDGET_MS, PROCESS_SLOTS, STARTUP_SWEEP_BUDGET_MS, acquireLease, appendFenceRecord, createFenceProof, latestByInvocation,
  readFence, recoverWithTermination, relayOwnerPaths, runSweep,
} from "./reviewer-ownership.ts";
import type { FenceIO, FenceRecord, Lease, LeaseSeams, RecoverySeams, SessionApi } from "./reviewer-ownership.ts";
import { refusalCodeFor, reviewerTree, sessionCursorAnchor } from "./reviewer-server-client.ts";
import type { Q178RefusalCode, ReviewerClientCause } from "./reviewer-server-client.ts";

/** The only home source. There is no fallback: the process HOME is an overlay (start-secure-opencode-v2:101-105). */
export const RELAY_HOME_ENV = "OPENCODE_V2_RELAY_HOME";

/** The fixed reasons. A reason names the failed step and nothing else. */
export type AdmitReason =
  | "no_home" | "closing" | "lease" | "opening" | "attest" | "lease_changed" | "start_id_changed" | "sweep"
  | "fence" | "retire" | "termination_latch" | "fence_not_clear" | "internal";
export type AdmitResult =
  | { ok: true; attested: Attested; mainGeneration: string }
  | { ok: false; code: Q178RefusalCode; reason: AdmitReason };

/** The listener as attested by the injected seam: its generation and a session API bound to it. */
export interface Attested { readonly startID: string; readonly api: SessionApi; }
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
}

/** One in-flight invocation: S4-3a-2 fills the registry. `settled` resolves after the Go child has closed. */
export interface InFlight { abort(): void; settled: Promise<unknown>; }

export interface OwnerState {
  readonly mainGeneration: string;
  admit(request: { agent: string }): Promise<AdmitResult>;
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

  admit = (_request: { agent: string }): Promise<AdmitResult> => {
    if (this.home === undefined) return Promise.resolve(this.refused("no_home"));
    if (this.closing) return Promise.resolve(this.refused("closing"));
    return this.mutex.run(async () => {
      try { return await this.admitLocked(); } catch { return this.refused("internal"); }
    });
  };

  private refused(reason: AdmitReason, code: Q178RefusalCode = "cleanup_blocked"): AdmitResult {
    try { this.deps.onRefuse?.(reason); } catch { /* a hook never changes the decision */ }
    return refuse(reason, code);
  }

  /** Steps 4-9 of plan §3.2 under the one mutex (§0 B2). The mutex is released before inference. */
  private async admitLocked(): Promise<AdmitResult> {
    if (this.closing) return this.refused("closing");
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

  private async runSweepOnce(attested: Attested, lease: Lease): Promise<boolean> {
    try {
      const paths = this.paths();
      const read = await readFence(paths.fence, this.deps.fenceIO, this.deps.expectedUid);
      if (!read.ok) return false;
      // Codex S4-3a-1 r2 B2: the LAST lease proof sits after the awaited fence read, with no await between it and
      // the sweep start, so a lease replaced during the fence read refuses before any sweep request or mutation.
      if ((await lease.verify()) !== true) return false;
      const result = await runSweep({
        api: attested.api, location: this.deps.location, agents: this.deps.agents, currentGeneration: this.mainGeneration,
        liveInvocations: this.live(), fence: read.records, budgetMs: this.deps.sweepBudgetMs ?? STARTUP_SWEEP_BUDGET_MS,
        ...(this.deps.nowMs === undefined ? {} : { nowMs: this.deps.nowMs }),
        ...(this.deps.setTimer === undefined ? {} : { setTimer: this.deps.setTimer }),
      }, sessionCursorAnchor);
      return result.ok;
    } catch {
      return false;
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
let current: ProductionOwner | undefined;
/** The ONE pending first-reference initialisation, published before its first await (Codex S4-3a-1 r1 B1). */
let pending: Promise<ProductionOwner> | undefined;

/**
 * Takes one reference. The first reference acquires the lease and draws the generation; later references share
 * both (their `deps` are ignored). With no home the reference refuses every admission and takes no lease. A
 * missing or non-qualifying lease leaves an owner that refuses every admission.
 */
export async function acquireOwnerReference(deps: ProductionDeps): Promise<OwnerReference> {
  for (;;) {
    while (current?.isDisposing()) await current.disposed(); // a reload waits for the old owner to release the lease
    if (current !== undefined) break;
    // Concurrent first references share ONE acquisition: the promise is published synchronously, before any await.
    pending ??= (async () => {
      const raw = deps.home ?? process.env[RELAY_HOME_ENV];
      const home = typeof raw === "string" && raw.length > 0 ? raw : undefined;
      let lease: Lease | undefined;
      if (home !== undefined) {
        try { lease = await (deps.acquireLease ?? acquireLease)(relayOwnerPaths(home).lease, deps.leaseSeams); } catch { lease = undefined; }
      }
      const owner = new ProductionOwner(deps, home, lease);
      current = owner;
      return owner;
    })().finally(() => { pending = undefined; });
    await pending;
  }
  const owner = current;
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
        if (current === owner) current = undefined;
      })();
      return done;
    },
  };
}
