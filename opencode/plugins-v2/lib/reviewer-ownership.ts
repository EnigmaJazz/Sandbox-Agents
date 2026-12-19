/**
 * Q178 S4-1a-2 Part A: the relay-owner lease and the gate seams.
 *
 * The lease is one owner-held inode for the main process lifetime: a regular, owner-owned 0600
 * file with one link, opened O_RDWR|O_CLOEXEC|O_NOFOLLOW and locked with flock(2). A successful
 * non-blocking exclusive lock on that descriptor is the ONLY proof of ownership. verify() re-stats
 * the path without following links and requires the same (dev, ino) and the same qualifying shape.
 * The inode is never replaced or unlinked, the descriptor is never passed to a child, and there is
 * no PID inference or TTL steal.
 *
 * Part B adds the fence (§4.4): closed schema, durable create, safe compaction and createFenceProof.
 * `admit` is a pure decision with no create or prompt side effects. Production passes only
 * UNAVAILABLE_SWEEP, so a dispatched reviewer stays closed.
 *
 * Gate 1: NOT installed. Delivery is manual (S17): the USER reviews this diff and installs the
 * exact bytes by hand.
 */
import { dlopen, FFIType } from "bun:ffi";
import { constants as fsConstants } from "fs";
import { open as fsOpen, lstat as fsLstat, rename as fsRename, unlink as fsUnlink } from "fs/promises";
import { join } from "path";
import { createHash } from "node:crypto";
import type { CreateSessionBody, ReviewerMessage, ReviewerMessagePage, ReviewerSessionItem, ReviewerSessionPage } from "./reviewer-server-client.ts";
import { messageCursorAnchor } from "./reviewer-server-client.ts";

/**
 * Q178 S4-3g: process-wide state. The pinned host loads the relay plugin more than once in ONE main process, and a
 * load may carry its own copy of this module. State that must be one per process (the slot registry, the fence
 * queue, the owner registry) therefore lives in one object on globalThis under a registered symbol, created on
 * first use and shared by every module copy. A hostile plugin in the same process is out of scope (D41).
 */
const PROCESS_STATE_KEY = Symbol.for("q178.reviewer-relay.process-state/v1");
export function processShared<T>(name: string, make: () => T): T {
  const g = globalThis as unknown as Record<symbol, unknown>;
  let state = g[PROCESS_STATE_KEY] as Record<string, unknown> | undefined;
  if (state === null || typeof state !== "object") {
    state = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(g, PROCESS_STATE_KEY, { value: state, writable: false, enumerable: false, configurable: false });
  }
  if (!Object.prototype.hasOwnProperty.call(state, name)) state[name] = make();
  return state[name] as T;
}

/** The closed set of refusal codes this slice can emit. No free strings. */
export type ClosedCode = "cleanup_blocked" | "local_reviewer_refused";

/** The ownership gate's admission decision. */
export type DispatchDecision = { ok: true } | { ok: false; code: ClosedCode };

/** The gate is a pure decision: no dispatch, no prompt and no accepted artefact is consulted. */
export interface OwnershipGate {
  admit(request: { agent: string; sessionID?: string }): Promise<DispatchDecision>;
}

/** The only sweep value production may supply: frozen and not proved. */
export const UNAVAILABLE_SWEEP: Readonly<{ proved: false }> = Object.freeze({ proved: false as const });

/** Fixed runtime paths under one home directory. No caller-supplied directory is accepted. */
export function relayOwnerPaths(home: string): Readonly<{ dir: string; lease: string; fence: string; termination: string }> {
  const dir = join(home, ".local/share/opencode-v2/state/q178-relay-owner");
  return Object.freeze({ dir, lease: join(dir, "lease"), fence: join(dir, "fence"), termination: join(dir, "owner-confirmed-termination") });
}

// ---- The ONE accepted native binding: libc flock(2) ----
const LOCK_EX = 2;
const LOCK_NB = 4;
type FlockFn = (fd: number, operation: number) => number;
let flockFn: FlockFn | undefined;
try {
  const libc = dlopen("libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });
  flockFn = libc.symbols.flock as FlockFn;
} catch {
  flockFn = undefined;
}
/** The ONLY lock primitive. No binding means no ownership: no marker, child probe or PID guess. */
export function defaultLockExclusive(fd: number): boolean {
  if (flockFn === undefined) return false;
  return flockFn(fd, LOCK_EX | LOCK_NB) === 0;
}

// ---- Filesystem seams. Every row can inject these; these defaults are the real primitives ----
const O_RDWR: number = fsConstants.O_RDWR;
const O_NOFOLLOW: number = fsConstants.O_NOFOLLOW;
// O_CLOEXEC is absent from Bun's fs.constants; 0o2000000 is the Linux ABI value.
const O_CLOEXEC: number | undefined = (fsConstants as { O_CLOEXEC?: number }).O_CLOEXEC;
export const LEASE_OPEN_FLAGS = O_RDWR | (O_CLOEXEC ?? 0o2000000) | O_NOFOLLOW;

export interface LeaseStats { dev: number; ino: number; mode: number; uid: number; nlink: number; }
export interface LeaseHandle { fd: number; stat(): Promise<LeaseStats>; close(): Promise<void>; }
type RawOpen = (path: string, flags: number) => Promise<LeaseHandle>;

/** Default seam factory; `rawOpen` is injected by tests so the exact flags are observable. */
export function createDefaultOpenLease(rawOpen: RawOpen = fsOpen as RawOpen): (path: string) => Promise<LeaseHandle> {
  return (path: string) => rawOpen(path, LEASE_OPEN_FLAGS);
}
export const defaultOpenLease = createDefaultOpenLease();
const toLeaseStats = (s: LeaseStats): LeaseStats => ({ dev: s.dev, ino: s.ino, mode: s.mode, uid: s.uid, nlink: s.nlink });
export const defaultFstat = async (handle: LeaseHandle): Promise<LeaseStats> => toLeaseStats(await handle.stat());
export const defaultStatPath = async (path: string): Promise<LeaseStats> => toLeaseStats(await fsLstat(path));
export const defaultClose = async (handle: LeaseHandle): Promise<void> => { await handle.close(); };

export interface LeaseSeams {
  openLease?: (path: string) => Promise<LeaseHandle>;
  lockExclusive?: (fd: number) => boolean | Promise<boolean>;
  fstat?: (handle: LeaseHandle) => Promise<LeaseStats>;
  statPath?: (path: string) => Promise<LeaseStats>;
  close?: (handle: LeaseHandle) => Promise<void>;
  expectedUid?: number;
}
export interface Lease {
  identity(): { dev: number; ino: number };
  verify(): Promise<boolean>;
  release(): Promise<void>;
}
const REGULAR = 0o100000;
const TYPE_MASK = 0o170000;
const qualifying = (s: LeaseStats, uid: number): boolean =>
  (s.mode & TYPE_MASK) === REGULAR && s.uid === uid && (s.mode & 0o7777) === 0o600 && s.nlink === 1;
const currentUid = (): number => (typeof process.getuid === "function" ? process.getuid() : -1);

/** A lock success on a qualifying descriptor is the only ownership grant. All failures close it. */
export async function acquireLease(path: string, deps: LeaseSeams = {}): Promise<Lease | undefined> {
  const openLease = deps.openLease ?? defaultOpenLease;
  const lockExclusive = deps.lockExclusive ?? defaultLockExclusive;
  const fstat = deps.fstat ?? defaultFstat;
  const statPath = deps.statPath ?? defaultStatPath;
  const close = deps.close ?? defaultClose;
  const expectedUid = deps.expectedUid ?? currentUid();
  let handle: LeaseHandle | undefined;
  try {
    handle = await openLease(path);
    const opened = await fstat(handle);
    if (!qualifying(opened, expectedUid) || (await lockExclusive(handle.fd)) !== true) {
      await close(handle);
      return undefined;
    }
    const id = { dev: opened.dev, ino: opened.ino };
    let held = true;
    return {
      identity: () => ({ ...id }),
      async verify(): Promise<boolean> {
        if (!held) return false;
        try {
          const atPath = await statPath(path);
          // A release during the await closed the descriptor; do not report ownership afterwards.
          return held && qualifying(atPath, expectedUid) && atPath.dev === id.dev && atPath.ino === id.ino;
        } catch {
          return false;
        }
      },
      async release(): Promise<void> { // close only: never unlink or replace the leased inode
        if (!held) return;
        held = false;
        await close(handle as LeaseHandle);
      },
    };
  } catch {
    try { if (handle !== undefined) await close(handle); } catch { /* already failed closed */ }
    return undefined;
  }
}

// ---- Gate seams, declarations only. None is implemented here; no create or prompt side effects ----
export interface LeaseProof { verify(): Promise<boolean>; }
export interface OpeningProof { permitted(): Promise<boolean>; }
export interface FenceProof { check(): Promise<boolean>; }
export interface OwnershipDependencies {
  sweep?: unknown;
  lease?: LeaseProof;
  opening?: OpeningProof;
  fence?: FenceProof;
}
const refuse = (): DispatchDecision => ({ ok: false, code: "cleanup_blocked" });

/** Consult, in order: proved sweep, lease, opening, fence. First failure or any throw refuses. */
export function createOwnershipGate(deps: OwnershipDependencies = {}): OwnershipGate {
  return {
    async admit(_request: { agent: string; sessionID?: string }): Promise<DispatchDecision> {
      try {
        const sweep = deps.sweep as { proved?: unknown } | undefined;
        if (sweep === undefined || sweep === null || sweep.proved !== true) return refuse();
        if (deps.lease === undefined || (await deps.lease.verify()) !== true) return refuse();
        if (deps.opening === undefined || (await deps.opening.permitted()) !== true) return refuse();
        if (deps.fence === undefined || (await deps.fence.check()) !== true) return refuse();
        return { ok: true };
      } catch {
        return refuse();
      }
    },
  };
}

// ---- S4-1a-2 Part B: the fence (plan r5 §4.4). Closed schema, durable create, safe compaction ----
export const FENCE_SCHEMA = "q178-relay-fence/v1";
export const TERMINATION_SCHEMA = "q178-owner-termination/v1";
export const FENCE_STATES = ["reserved", "creating", "created", "prompting", "prompted", "reading", "closed", "retired"] as const;
export type FenceState = (typeof FENCE_STATES)[number];
export interface FenceRecord {
  schema: typeof FENCE_SCHEMA; mainGeneration: string; startID: string; invocationID: string; state: FenceState; sessionID?: string;
}
const HEX32 = /^[0-9a-f]{32}$/;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const REQUIRED_KEYS = ["schema", "mainGeneration", "startID", "invocationID", "state"] as const;

/** Exact closed key set; `startID` is mandatory (r5 B). Anything else, extra keys included, is malformed. */
export function validateFenceRecord(value: unknown): FenceRecord | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;
  const keys = Object.keys(r);
  if (!REQUIRED_KEYS.every((k) => keys.includes(k))) return undefined;
  if (!keys.every((k) => (REQUIRED_KEYS as readonly string[]).includes(k) || k === "sessionID")) return undefined;
  if (r.schema !== FENCE_SCHEMA || !(FENCE_STATES as readonly unknown[]).includes(r.state)) return undefined;
  for (const k of ["mainGeneration", "startID", "invocationID"] as const) {
    if (typeof r[k] !== "string" || !HEX32.test(r[k] as string)) return undefined;
  }
  if ("sessionID" in r && (typeof r.sessionID !== "string" || !SESSION_ID.test(r.sessionID))) return undefined;
  const out: FenceRecord = { schema: FENCE_SCHEMA, mainGeneration: r.mainGeneration as string, startID: r.startID as string, invocationID: r.invocationID as string, state: r.state as FenceState };
  if (typeof r.sessionID === "string") out.sessionID = r.sessionID;
  return out;
}

/** Records serialize only through the validator, so no prompt, result or error bytes can reach the file. */
export function encodeFenceRecord(record: FenceRecord): string {
  const valid = validateFenceRecord(record);
  if (valid === undefined) throw new Error("cleanup_blocked: malformed fence record");
  return `${JSON.stringify(valid)}\n`;
}

/** Newline-framed records. A torn last frame, a bad line or a bad record makes the whole fence malformed. */
export function parseFence(text: string): { ok: true; records: FenceRecord[] } | { ok: false } {
  if (text === "") return { ok: true, records: [] };
  if (!text.endsWith("\n")) return { ok: false };
  const records: FenceRecord[] = [];
  for (const line of text.slice(0, -1).split("\n")) {
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { return { ok: false }; }
    const record = validateFenceRecord(parsed);
    if (record === undefined) return { ok: false };
    records.push(record);
  }
  return { ok: true, records };
}

const BOUND_STATES: ReadonlySet<FenceState> = new Set<FenceState>(["created", "prompting", "prompted", "reading", "closed"]);
/**
 * Records of one invocation must agree: the same mainGeneration and startID throughout, and once a session is
 * bound every later record names that same session. `created` and later states must name the session. A
 * retirement may omit the session only when the invocation never left `reserved` (no create was sent);
 * otherwise a sessionless or re-bound record could hide a live session, so the fence is malformed.
 */
export function fenceConsistent(records: readonly FenceRecord[]): boolean {
  const seen = new Map<string, { first: FenceRecord; sessionID?: string; onlyReserved: boolean }>();
  for (const r of records) {
    const prior = seen.get(r.invocationID);
    if (BOUND_STATES.has(r.state) && r.sessionID === undefined) return false;
    if (prior !== undefined) {
      if (prior.first.mainGeneration !== r.mainGeneration || prior.first.startID !== r.startID) return false;
      if (prior.sessionID !== undefined && r.sessionID !== prior.sessionID) return false;
    }
    if (r.state === "retired" && r.sessionID === undefined && prior?.onlyReserved !== true) return false;
    seen.set(r.invocationID, {
      first: prior?.first ?? r,
      sessionID: prior?.sessionID ?? r.sessionID,
      onlyReserved: (prior?.onlyReserved ?? true) && r.state === "reserved",
    });
  }
  return true;
}

/** The latest state of each invocation, in file order. */
export function latestByInvocation(records: readonly FenceRecord[]): Map<string, FenceRecord> {
  const latest = new Map<string, FenceRecord>();
  for (const r of records) latest.set(r.invocationID, r);
  return latest;
}

/** Dispatch is clear only when the records agree and every invocation is retired. A list result never clears (F3). */
export function fenceClear(records: readonly FenceRecord[]): boolean {
  return fenceConsistent(records) && [...latestByInvocation(records).values()].every((r) => r.state === "retired");
}

/** A session that a live (unretired) record names is never a mutation candidate (F5). Inconsistent: none is. */
export function isMutationCandidate(records: readonly FenceRecord[], sessionID: string): boolean {
  if (!fenceConsistent(records)) return false;
  return ![...latestByInvocation(records).values()].some((r) => r.sessionID === sessionID && r.state !== "retired");
}

/**
 * Compaction (F6): only under the lease, with no record awaiting an owner confirmation, and only when every
 * invocation is retired. An ambiguous create/prompt or any known-unretired record keeps the whole file.
 */
export function compactionPermitted(records: readonly FenceRecord[], opts: { leaseHeld: boolean; awaitingOwner: boolean }): boolean {
  return opts.leaseHeld && !opts.awaitingOwner && fenceClear(records);
}

/** F7 (part B scope): an owner termination record has exactly three keys and names the record's own generation pair. */
export function terminationMatches(record: FenceRecord, termination: unknown): boolean {
  if (termination === null || typeof termination !== "object" || Array.isArray(termination)) return false;
  const t = termination as Record<string, unknown>;
  const keys = Object.keys(t).sort();
  return keys.length === 3 && keys[0] === "mainGeneration" && keys[1] === "schema" && keys[2] === "startID"
    && t.schema === TERMINATION_SCHEMA && t.mainGeneration === record.mainGeneration && t.startID === record.startID;
}

// ---- Fence file I/O. Seams make the durable order observable; defaults are the real primitives ----
export interface FenceFile {
  write(data: Uint8Array, offset: number, length: number, position?: number | null): Promise<{ bytesWritten: number }>;
  sync(): Promise<void>;
  close(): Promise<void>;
  stat(): Promise<LeaseStats>;
  readFile(encoding: "utf8"): Promise<string>;
  truncate(length: number): Promise<void>;
}
export interface FenceIO { open(path: string, flags: number, mode?: number): Promise<FenceFile>; }
const O_DIRECTORY: number = (fsConstants as { O_DIRECTORY?: number }).O_DIRECTORY ?? 0o200000;
export const FENCE_CREATE_FLAGS = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW;
// O_NONBLOCK: a FIFO planted at the fence path cannot hang the open; the descriptor check then refuses it.
export const FENCE_APPEND_FLAGS = fsConstants.O_WRONLY | fsConstants.O_APPEND | O_NOFOLLOW | fsConstants.O_NONBLOCK;
export const FENCE_READ_FLAGS = fsConstants.O_RDONLY | O_NOFOLLOW | fsConstants.O_NONBLOCK;
export const FENCE_COMPACT_FLAGS = fsConstants.O_RDWR | O_NOFOLLOW | fsConstants.O_NONBLOCK;

/**
 * Every fence operation on one path runs in turn. The lease (flock) excludes other processes; this queue
 * excludes overlapping operations inside the owner process, so an append cannot land between compaction's
 * check and its truncate.
 */
const fenceQueues = processShared("fenceQueues/v1", () => new Map<string, Promise<unknown>>());
export function serializeFence<T>(path: string, op: () => Promise<T>): Promise<T> {
  const prior = fenceQueues.get(path) ?? Promise.resolve();
  const next = prior.then(op, op);
  const settled = next.catch(() => undefined);
  fenceQueues.set(path, settled);
  void settled.then(() => { if (fenceQueues.get(path) === settled) fenceQueues.delete(path); });
  return next;
}
export const defaultFenceIO: FenceIO = { open: (path, flags, mode) => fsOpen(path, flags, mode) as unknown as Promise<FenceFile> };

async function syncDir(dir: string, io: FenceIO): Promise<void> {
  const d = await io.open(dir, fsConstants.O_RDONLY | O_DIRECTORY);
  try { await d.sync(); } finally { await d.close(); }
}
/** Writes every byte: a short write loops, zero progress fails. `at` writes from that file offset (a rewrite). */
async function writeAll(file: FenceFile, data: string, at?: number): Promise<void> {
  const bytes = new TextEncoder().encode(data);
  let done = 0;
  while (done < bytes.length) {
    const { bytesWritten } = at === undefined
      ? await file.write(bytes, done, bytes.length - done)
      : await file.write(bytes, done, bytes.length - done, at + done);
    if (!(bytesWritten > 0)) throw new Error("cleanup_blocked: short fence write");
    done += bytesWritten;
  }
}
/** Writes every byte, then fsyncs. The descriptor is always closed. */
async function writeAllSynced(file: FenceFile, data: string): Promise<void> {
  try { await writeAll(file, data); await file.sync(); } finally { await file.close(); }
}

/** F1: exclusive create at 0600, first record, file fsync, DIRECTORY fsync. Only `true` may precede create. */
export function createFenceDurably(paths: { dir: string; fence: string }, first: FenceRecord, io: FenceIO = defaultFenceIO): Promise<boolean> {
  return serializeFence(paths.fence, async () => { try {
    const data = encodeFenceRecord(first); // validate before any open
    await writeAllSynced(await io.open(paths.fence, FENCE_CREATE_FLAGS, 0o600), data);
    await syncDir(paths.dir, io);
    return true;
  } catch {
    return false;
  } });
}

/**
 * fsyncs the fence DIRECTORY, in the fence queue. An existing fence is trusted for an append only after this
 * returns true: a file left by a failed or partial create has no proved durable directory entry until then.
 */
export function syncFenceDirectory(paths: { dir: string; fence: string }, io: FenceIO = defaultFenceIO): Promise<boolean> {
  return serializeFence(paths.fence, async () => {
    try { await syncDir(paths.dir, io); return true; } catch { return false; }
  });
}

/**
 * Appends one validated record and fsyncs the file. Encoding happens before the open; the opened descriptor
 * must be the private fence (regular, owned, 0600, one link) before any byte is written.
 */
export function appendFenceRecord(paths: { dir: string; fence: string }, record: FenceRecord, io: FenceIO = defaultFenceIO, expectedUid: number = currentUid()): Promise<boolean> {
  return serializeFence(paths.fence, async () => {
    try {
      const data = encodeFenceRecord(record);
      const file = await io.open(paths.fence, FENCE_APPEND_FLAGS);
      let fit = false;
      try { fit = qualifying(await file.stat(), expectedUid); } catch { fit = false; }
      if (!fit) { await file.close().catch(() => {}); return false; }
      await writeAllSynced(file, data);
      return true;
    } catch {
      return false;
    }
  });
}

type FenceRead = { ok: true; records: FenceRecord[] } | { ok: false };
/** Checks shape and parses through ONE descriptor: what is checked is what is read. */
async function readThrough(file: FenceFile, expectedUid: number): Promise<FenceRead> {
  if (!qualifying(await file.stat(), expectedUid)) return { ok: false };
  const parsed = parseFence(await file.readFile("utf8"));
  return parsed.ok && fenceConsistent(parsed.records) ? parsed : { ok: false };
}

/** Reads the fence. Absent is empty; a non-qualifying file, bad bytes or inconsistent records are malformed. */
export function readFence(path: string, io: FenceIO = defaultFenceIO, expectedUid: number = currentUid()): Promise<FenceRead> {
  return serializeFence(path, () => readFenceNow(path, io, expectedUid));
}
async function readFenceNow(path: string, io: FenceIO, expectedUid: number): Promise<FenceRead> {
  let file: FenceFile;
  try { file = await io.open(path, FENCE_READ_FLAGS); } catch (e) {
    return (e as { code?: string }).code === "ENOENT" ? { ok: true, records: [] } : { ok: false };
  }
  try { return await readThrough(file, expectedUid); } catch { return { ok: false }; } finally { await file.close().catch(() => {}); }
}

/**
 * F6: validate and truncate through the SAME descriptor, so a replaced path cannot be truncated unchecked.
 * The caller holds the lease (one owner process); then fsync the file and the directory.
 */
export function compactFence(paths: { dir: string; fence: string }, opts: { leaseHeld: boolean; awaitingOwner: boolean }, io: FenceIO = defaultFenceIO, expectedUid: number = currentUid()): Promise<boolean> {
  return serializeFence(paths.fence, () => compactFenceNow(paths, opts, io, expectedUid));
}
async function compactFenceNow(paths: { dir: string; fence: string }, opts: { leaseHeld: boolean; awaitingOwner: boolean }, io: FenceIO, expectedUid: number): Promise<boolean> {
  if (!opts.leaseHeld || opts.awaitingOwner) return false;
  let file: FenceFile | undefined;
  try {
    file = await io.open(paths.fence, FENCE_COMPACT_FLAGS);
    const read = await readThrough(file, expectedUid);
    if (!read.ok || !compactionPermitted(read.records, opts)) return false;
    await file.truncate(0);
    await file.sync();
  } catch {
    return false;
  } finally {
    await file?.close().catch(() => {});
  }
  try { await syncDir(paths.dir, io); return true; } catch { return false; }
}

/**
 * The FenceProof the gate consults: a malformed or uncleared fence (a crashed run's included, F2) refuses. An
 * unretired record is accounted, not an orphan, only while this process holds the live reservation of its exact
 * invocation (spec r9 :538-540; integrated review A, B3). A settled or crashed invocation has no live reservation.
 */
export function createFenceProof(path: string, io: FenceIO = defaultFenceIO, live: () => ReadonlySet<string> = () => new Set()): FenceProof {
  return {
    check: async () => {
      const read = await readFence(path, io);
      if (!read.ok || !fenceConsistent(read.records)) return false;
      const accounted = live();
      return [...latestByInvocation(read.records).values()].every((r) => r.state === "retired" || accounted.has(r.invocationID));
    },
  };
}

// ---- S4-1a-3: settlement (plan §2), terminal classification (§3), owner-confirmed termination (§4.5) ----
export type SettlementCode =
  | "local_reviewer_refused" | "permission_denied" | "capability" | "auth" | "reviewer_unavailable"
  | "model_failed" | "readback_invalid" | "deadline" | "aborted" | "cleanup_blocked";
export type SettledAs = { kind: "complete" } | { kind: "refused"; code: SettlementCode; diagnostic?: SettlementCode };

/**
 * One immutable record per invocation (plan §2). `latch` keeps the FIRST observed cause at once and never
 * settles, so cleanup can run after it without losing that cause. `settle` finalizes once, after cleanup:
 * a latched cause with proved closure settles that cause; unproved closure settles `cleanup_blocked` with the
 * latched cause as a content-free diagnostic; no cause settles COMPLETE only with proved closure. A later call
 * returns the existing result and performs no I/O (`onSettle` runs once). `claim` is latch then settle.
 */
export interface Settlement {
  latch(code: SettlementCode): SettlementCode;
  settle(closureProved: boolean): SettledAs;
  claim(code: SettlementCode, closureProved: boolean): SettledAs;
  complete(closureProved: boolean): SettledAs;
  current(): SettledAs | undefined;
  /**
   * The exclusive COMPLETE send claim (integrated review A, B4): true exactly once, and only for a COMPLETE
   * settlement. A later caller holding the same settlement gets false, so an old verdict never sends again.
   */
  claimSend(): boolean;
}
export function createSettlement(onSettle: (settled: SettledAs) => void = () => {}): Settlement {
  let cause: SettlementCode | undefined;
  let settled: SettledAs | undefined;
  let sendClaimed = false;
  const latch = (code: SettlementCode): SettlementCode => {
    if (cause === undefined && settled === undefined) cause = code;
    return cause ?? code;
  };
  const settle = (closureProved: boolean): SettledAs => {
    if (settled !== undefined) return settled;
    const next: SettledAs = cause === undefined
      ? (closureProved ? { kind: "complete" } : { kind: "refused", code: "cleanup_blocked" })
      : (closureProved || cause === "cleanup_blocked" ? { kind: "refused", code: cause } : { kind: "refused", code: "cleanup_blocked", diagnostic: cause });
    settled = Object.freeze(next);
    onSettle(settled);
    return settled;
  };
  return {
    latch,
    settle,
    claim: (code, closureProved) => { latch(code); return settle(closureProved); },
    complete: (closureProved) => settle(closureProved),
    current: () => settled,
    claimSend: () => {
      if (sendClaimed || settled?.kind !== "complete") return false;
      sendClaimed = true;
      return true;
    },
  };
}

/** One reservation: the caller session, its tool call and the reviewer agent, plus the invocation it starts. */
export interface ReservationKey { callerSessionID: string; callID: string; agent: string; invocationID: string; }
export interface Slots {
  /** A one-shot release, or undefined when four relays are live or this caller/call/agent is already reserved. */
  reserve(key: ReservationKey): (() => void) | undefined;
  /** The invocation IDs of the live reservations: the fence proof accounts for their unretired records. */
  live(): ReadonlySet<string>;
}
/**
 * The process-global four-relay cap (spec r9 :426; integrated review A, B3): one registry for every caller, call
 * and agent. A caller/call/agent is reserved once; an invocation ID is reserved once. The caller refuses with
 * `reviewer_unavailable` before any create when `reserve` returns undefined. Release only after settlement.
 */
export function createSlots(limit = 4): Slots {
  const byKey = new Map<string, string>(); // caller/call/agent -> invocation ID
  const invocations = new Set<string>();
  return {
    reserve(key) {
      const k = JSON.stringify([key.callerSessionID, key.callID, key.agent]);
      if (byKey.size >= limit || byKey.has(k) || invocations.has(key.invocationID)) return undefined;
      byKey.set(k, key.invocationID);
      invocations.add(key.invocationID);
      let released = false;
      return () => { if (released) return; released = true; byKey.delete(k); invocations.delete(key.invocationID); };
    },
    live: () => new Set(invocations),
  };
}
/** The one registry of this process (spec r9 :426). */
export const PROCESS_SLOTS: Slots = processShared("slots/v1", createSlots);

/**
 * Provider error names recognized as `model_failed`. Empty until the owner evidence pins them (spec :466):
 * an unrecognized error shape is `readback_invalid`, never guessed.
 */
export const RECOGNIZED_PROVIDER_ERRORS: readonly string[] = Object.freeze([]);
const TERMINAL_KEYS = new Set(["type", "outcome", "error"]);
/**
 * Classifies the persisted terminal record only (spec :470-481). A record both malformed and failed is
 * `readback_invalid`; only a valid explicit failure or a recognized provider error is `model_failed`.
 */
export function classifyTerminal(value: unknown, recognized: readonly string[] = RECOGNIZED_PROVIDER_ERRORS): "succeeded" | "model_failed" | "readback_invalid" {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "readback_invalid";
  const r = value as Record<string, unknown>;
  if (!Object.keys(r).every((k) => TERMINAL_KEYS.has(k)) || r.type !== "idle") return "readback_invalid";
  // A present `error` key is an error, whatever its value: an explicit null is not "absent" (unpinned shape).
  const hasError = Object.prototype.hasOwnProperty.call(r, "error");
  if (r.outcome === "succeeded") return hasError ? "readback_invalid" : "succeeded";
  if (r.outcome !== "failed") return "readback_invalid";
  if (!hasError) return "model_failed";
  const e = r.error as Record<string, unknown> | null;
  const shaped = e !== null && typeof e === "object" && !Array.isArray(e) && Object.keys(e).length === 1 && typeof e.name === "string";
  return shaped && recognized.includes(e.name as string) ? "model_failed" : "readback_invalid";
}

/** Evidence for conditions 4-5 of §4.5. Condition 6 is the lease itself, re-checked at the mutation boundary. */
export interface TerminationEvidence { attestedStartID?: string; sweepComplete: boolean; lease: LeaseProof; }
const TERMINATION_READ_FLAGS = fsConstants.O_RDONLY | O_NOFOLLOW | fsConstants.O_NONBLOCK;
const RECOVER_TMP_FLAGS = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW;

/**
 * Parses an owner termination record with no duplicate member. With no backslash, every `"` delimits a
 * string; three members with string values need exactly six strings (12 quotes). A duplicate or extra member
 * adds a key string, so JSON.parse cannot silently drop it.
 */
export function parseOwnerTermination(text: string): unknown {
  if (text.includes("\\") || (text.match(/"/g) ?? []).length !== 12) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}

export interface RecoverySeams {
  io?: FenceIO;
  expectedUid?: number;
  remove?: (path: string) => Promise<void>;
  rename?: (from: string, to: string) => Promise<void>;
  statPath?: (path: string) => Promise<LeaseStats>;
}
const randomHex = (): string => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");

/**
 * `recovered`: the pair is superseded, durably, and the validated record is consumed. `partial`: the fence
 * changed, but the record or a directory fsync did not complete; the caller refuses `cleanup_blocked` and the
 * owner checks the record. `unchanged`: a condition failed and nothing changed.
 */
export type RecoveryOutcome = "recovered" | "partial" | "unchanged";

/**
 * Owner-confirmed termination (§4.5). All six must hold, or nothing changes and the fence stays:
 * (1) the record has exactly the three keys, (2) its mainGeneration and (3) startID equal those RECORDED in an
 * unretired fenced invocation, (4) the listener attests a different startID, (5) the sweep is complete, (6) the
 * lease verifies, at the start AND as the last await before the rename: verify() re-reads `held` after its own
 * stat, and the rename is issued in the same continuation, so an in-process release cannot fall between them.
 * The records of the confirmed pair are superseded by an atomic replace: the kept records go to a new 0600
 * file, which is fsynced and renamed over the fence only when the fence path is still the inode that was
 * read. A crash leaves the old fence or the new one, never a truncated file.
 * The termination descriptor stays open until consumption, so its inode cannot be reused. The record is
 * removed only when the path is still that inode AND a fresh read gives the validated bytes; an owner edit
 * in place or a replaced file stays for the next recovery (`partial`).
 */
export function recoverWithTermination(paths: { dir: string; fence: string; termination: string }, evidence: TerminationEvidence, seams: RecoverySeams = {}): Promise<RecoveryOutcome> {
  const io = seams.io ?? defaultFenceIO;
  const expectedUid = seams.expectedUid ?? currentUid();
  const remove = seams.remove ?? fsUnlink;
  const rename = seams.rename ?? fsRename;
  const statPath = seams.statPath ?? defaultStatPath;
  const leaseHolds = async (): Promise<boolean> => { try { return (await evidence.lease.verify()) === true; } catch { return false; } };
  const sameInode = (x: { dev: number; ino: number }, y: { dev: number; ino: number }): boolean => x.dev === y.dev && x.ino === y.ino;
  return serializeFence(paths.fence, async (): Promise<RecoveryOutcome> => {
    if (!evidence.sweepComplete || typeof evidence.attestedStartID !== "string" || !HEX32.test(evidence.attestedStartID)) return "unchanged";
    if (!(await leaseHolds())) return "unchanged";
    let t: FenceFile | undefined;
    try {
      let termination: unknown;
      let termText: string;
      let termID: { dev: number; ino: number };
      try {
        t = await io.open(paths.termination, TERMINATION_READ_FLAGS);
        const ts = await t.stat();
        if (!qualifying(ts, expectedUid)) return "unchanged";
        termID = { dev: ts.dev, ino: ts.ino };
        termText = await t.readFile("utf8");
        termination = parseOwnerTermination(termText);
        if (termination === undefined) return "unchanged";
      } catch { return "unchanged"; }
      let kept: FenceRecord[];
      let fenceID: { dev: number; ino: number };
      let file: FenceFile | undefined;
      try {
        file = await io.open(paths.fence, FENCE_READ_FLAGS);
        const fs0 = await file.stat();
        fenceID = { dev: fs0.dev, ino: fs0.ino };
        const read = await readThrough(file, expectedUid);
        if (!read.ok) return "unchanged";
        const live = [...latestByInvocation(read.records).values()].filter((r) => r.state !== "retired");
        const target = live.find((r) => terminationMatches(r, termination));
        if (target === undefined || evidence.attestedStartID === target.startID) return "unchanged";
        const drop = new Set(live.filter((r) => r.mainGeneration === target.mainGeneration && r.startID === target.startID).map((r) => r.invocationID));
        kept = read.records.filter((r) => !drop.has(r.invocationID));
      } catch { return "unchanged"; } finally { await file?.close().catch(() => {}); }
      const tmp = `${paths.fence}.recover-${randomHex()}`;
      let created = false;
      try {
        const out = await io.open(tmp, RECOVER_TMP_FLAGS, 0o600);
        created = true;
        await writeAllSynced(out, kept.map(encodeFenceRecord).join(""));
        if (!sameInode(await statPath(paths.fence), fenceID)) throw new Error("cleanup_blocked: fence replaced");
        if (!(await leaseHolds())) throw new Error("cleanup_blocked: lease lost");
        const renamed = rename(tmp, paths.fence); // issued in the lease check's continuation: no await between
        await renamed;
        created = false;
      } catch {
        if (created) await remove(tmp).catch(() => {});
        return "unchanged";
      }
      try {
        await syncDir(paths.dir, io);
        const again = await io.open(paths.termination, TERMINATION_READ_FLAGS);
        let unchangedRecord = false;
        try { unchangedRecord = sameInode(await again.stat(), termID) && (await again.readFile("utf8")) === termText; } finally { await again.close().catch(() => {}); }
        if (!unchangedRecord || !sameInode(await statPath(paths.termination), termID)) return "partial";
        await remove(paths.termination);
        await syncDir(paths.dir, io);
        return "recovered";
      } catch {
        return "partial";
      }
    } finally {
      await t?.close().catch(() => {});
    }
  });
}

// ---- S4-1b-1: sweep, timeouts, interrupt and DELETE (plan §4.6, §4.7; spec r9 :546-562) ----
/**
 * The session API seam. A binding returns `absent` ONLY for an authenticated 404 that `isSessionNotFound`
 * accepts for the same id; every other refusal, timeout or bad shape is `failed`. A binding must stop its
 * request when `signal` aborts (the sweep budget expired).
 */
/**
 * `invalid`: the expected status with a body over its cap or outside the pinned shape (S4-1b-2: readback_invalid).
 * `auth`: an authenticated 401 or 403 (S4-1b-2: the `auth` cause, spec r9 :511).
 */
export type ApiAnswer<T> = { kind: "ok"; value: T } | { kind: "absent" } | { kind: "invalid"; why?: InvokeDetail } | { kind: "auth" } | { kind: "failed" };
export interface SessionApi {
  listPage(cursor: string | null, signal: AbortSignal): Promise<ApiAnswer<ReviewerSessionPage>>;
  get(sessionID: string, signal: AbortSignal): Promise<ApiAnswer<ReviewerSessionItem>>;
  active(signal: AbortSignal): Promise<ApiAnswer<ReadonlySet<string>>>;
  interrupt(sessionID: string, signal: AbortSignal): Promise<ApiAnswer<{ interrupted: boolean }>>;
  remove(sessionID: string, signal: AbortSignal): Promise<ApiAnswer<null>>;
}
export const STARTUP_SWEEP_BUDGET_MS = 30_000;
export const CLEANUP_BUDGET_MS = 5_000;
export const SWEEP_MAX_PAGES = 64;
export const RELAY_OWNER_LITERAL = "q178-reviewer-relay/v1";
const HEX64 = /^[0-9a-f]{64}$/;
const METADATA_KEYS = ["expectedSha256", "relayOwner", "relayGeneration", "invocationID"] as const;

export interface SweepContext {
  api: SessionApi;
  /** The fixed reviewer location directory. */
  location: string;
  /** The configured reviewer agent names. */
  agents: ReadonlySet<string>;
  /** This main process's ownership generation. */
  currentGeneration: string;
  /** Invocation IDs of THIS generation with a live reservation: never mutated (§4.6). */
  liveInvocations: ReadonlySet<string>;
  /** The fence records: the owner-generation records a session must correlate with. */
  fence: readonly FenceRecord[];
  budgetMs: number;
  /** A monotonic clock (default performance.now); the budget is one deadline from the start. */
  nowMs?: () => number;
  setTimer?: (ms: number, fire: () => void) => () => void;
}
/**
 * Q178 S4-3f: the fixed sweep step that blocked. A content-free token only: no session id, cursor or path.
 * list/active/recheck/interrupt/remove: that read or request did not answer `ok`. end: a pinned empty end page
 * carried a cursor. cursor: a short page, a cursor cycle or skip, or a `next` cursor that does not anchor on the
 * last item. pages: too many pages. duplicate: one id twice. unexplained: reviewer activity or a relay-marked
 * session the sweep cannot account for. running: an interrupted session still ran. absent: a removed session read
 * back present. budget: the deadline expired. unstable: a second enumeration after the activity read differs from
 * the first (no snapshot spans pages), or an item has no time.updated. thrown: an unexpected exception.
 */
export type SweepStep =
  | "list" | "end" | "cursor" | "pages" | "duplicate" | "active" | "unexplained" | "recheck" | "interrupt"
  | "running" | "remove" | "absent" | "budget" | "unstable" | "thrown";
export type SweepResult =
  | { ok: true; removed: string[]; skipped: string[]; mutations: number }
  | { ok: false; code: "cleanup_blocked"; mutations: number; step: SweepStep };

type Proof = { id: string; agent: string; expectedSha256: string; generation: string; invocationID: string };
type Ownership = { owned: true; proof: Proof } | { owned: false; relayMarked: boolean };
/**
 * Positive ownership: exact metadata, fixed location, no parent key, configured reviewer, AND a fence record with
 * the same (mainGeneration, invocationID) that accounts for this session id. Otherwise the session is not owned.
 */
export function classifyOwnership(item: ReviewerSessionItem, location: string, agents: ReadonlySet<string>, fence: readonly FenceRecord[]): Ownership {
  const m = item.metadata;
  const relayMarked = m !== null && typeof m === "object" && !Array.isArray(m) && (m as Record<string, unknown>).relayOwner === RELAY_OWNER_LITERAL;
  if (!relayMarked) return { owned: false, relayMarked: false };
  const r = m as Record<string, unknown>;
  const exact = Object.keys(r).length === METADATA_KEYS.length && METADATA_KEYS.every((k) => typeof r[k] === "string");
  if (!exact || !HEX64.test(r.expectedSha256 as string) || !HEX32.test(r.relayGeneration as string) || !HEX32.test(r.invocationID as string)
    || item.directory !== location || !item.noParent || typeof item.agent !== "string" || !agents.has(item.agent)) return { owned: false, relayMarked: true };
  const generation = r.relayGeneration as string, invocationID = r.invocationID as string;
  // The latest record of that invocation must account for THIS session: a bound record names its id; an unbound
  // one is only `creating` (create sent, acknowledgement lost: the orphan the sweep exists to close). `reserved`
  // (no create sent), `retired` (closed) or another bound id do not explain the session.
  let latest: FenceRecord | undefined;
  for (const f of fence) if (f.mainGeneration === generation && f.invocationID === invocationID) latest = f;
  const explained = latest !== undefined && latest.state !== "retired"
    && (latest.sessionID === undefined ? latest.state === "creating" : latest.sessionID === item.id);
  if (!explained) return { owned: false, relayMarked: true };
  return { owned: true, proof: { id: item.id, agent: item.agent, expectedSha256: r.expectedSha256 as string, generation, invocationID } };
}
const sameProof = (a: Proof, b: Ownership): boolean =>
  b.owned && a.id === b.proof.id && a.agent === b.proof.agent && a.expectedSha256 === b.proof.expectedSha256
  && a.generation === b.proof.generation && a.invocationID === b.proof.invocationID;

class Blocked extends Error { constructor(readonly step: SweepStep = "thrown") { super(step); } }
const defaultTimer = (ms: number, fire: () => void): (() => void) => { const t = setTimeout(fire, ms); return () => clearTimeout(t); };
const monotonic = (): number => performance.now();

/**
 * One bounded sweep. Every page of the verified cursor chain is read first: each `next` cursor must anchor on the
 * last item of its page. A failed or short page, a cursor cycle or skip, a duplicate id, too many pages,
 * unexplained reviewer activity or an expired budget refuses `cleanup_blocked` with ZERO mutations. Then each
 * positively owned stale session is re-read by id, interrupted once if running, confirmed stopped, re-read again,
 * deleted once, and confirmed absent by authenticated readback. Every `active` read must name only sessions this
 * sweep accounts for. Any doubt stops the sweep: no retry and no second mutation.
 */
export async function runSweep(ctx: SweepContext, anchorOf: (cursor: string) => { id: string; time: number } | undefined): Promise<SweepResult> {
  const now = ctx.nowMs ?? monotonic;
  const deadline = now() + ctx.budgetMs;
  const controller = new AbortController();
  let expired = false;
  let onExpire = (): void => {};
  const expiry = new Promise<"expired">((resolve) => { onExpire = () => resolve("expired"); });
  const disarm = (ctx.setTimer ?? defaultTimer)(ctx.budgetMs, () => { expired = true; controller.abort(); onExpire(); });
  let mutations = 0;
  const within = async <T>(op: (signal: AbortSignal) => Promise<ApiAnswer<T>>): Promise<ApiAnswer<T>> => {
    if (expired || now() >= deadline) throw new Blocked("budget");
    const answer = await Promise.race([op(controller.signal).catch((): ApiAnswer<T> => ({ kind: "failed" })), expiry]);
    if (answer === "expired" || expired || now() > deadline) throw new Blocked("budget");
    return answer;
  };
  const ok = <T>(a: ApiAnswer<T>, step: SweepStep): T => { if (a.kind !== "ok") throw new Blocked(step); return a.value; };
  try {
    // 1. Full enumeration. The pinned end is an empty page with both cursors null.
    const enumerate = async (): Promise<ReviewerSessionItem[]> => {
      const items: ReviewerSessionItem[] = [];
      const seenCursors = new Set<string>();
      const seenIds = new Set<string>();
      let cursor: string | null = null;
      for (let pages = 0; ; pages += 1) {
        if (pages >= SWEEP_MAX_PAGES) throw new Blocked("pages");
        const page = ok(await within((sig) => ctx.api.listPage(cursor, sig)), "list");
        if (page.items.length === 0) {
          if (page.next !== null || page.previous !== null) throw new Blocked("end");
          return items;
        }
        const last = page.items[page.items.length - 1];
        const anchor = page.next === null ? undefined : anchorOf(page.next);
        // The pinned host anchors a list cursor on the item's `time.updated` (Session.list, S4-3f), not `time.created`.
        if (page.next === null || seenCursors.has(page.next) || anchor === undefined || last.updated === undefined
          || anchor.id !== last.id || anchor.time !== last.updated) throw new Blocked("cursor"); // short, cycle or skip
        for (const item of page.items) {
          if (seenIds.has(item.id)) throw new Blocked("duplicate");
          if (item.updated === undefined) throw new Blocked("unstable"); // the stable-view proof needs every time
          seenIds.add(item.id);
          items.push(item);
        }
        seenCursors.add(page.next);
        cursor = page.next;
      }
    };
    const items = await enumerate();
    // 2. Classify. Relay-marked sessions that fail proof, and running sessions that are not owned, are unexplained.
    const running = ok(await within((sig) => ctx.api.active(sig)), "active");
    // Stable view (Codex S4-3f r1): the pinned list has no snapshot across pages, and every write moves a session to
    // a newer time.updated. A second full enumeration AFTER the activity read must name the same (id, time.updated)
    // sequence. A session that changed or appeared after the first page read, including one that stopped before the
    // activity read, changes that sequence; a session still running at the activity read is in `running`.
    const again = await enumerate();
    if (again.length !== items.length || again.some((it, i) => it.id !== items[i].id || it.updated !== items[i].updated)) throw new Blocked("unstable");
    const stale: Proof[] = [];
    const skipped: string[] = [];
    for (const item of items) {
      const own = classifyOwnership(item, ctx.location, ctx.agents, ctx.fence);
      if (!own.owned) {
        if (own.relayMarked || running.has(item.id)) throw new Blocked("unexplained");
        continue; // unrelated idle history: never touched
      }
      if (own.proof.generation === ctx.currentGeneration && ctx.liveInvocations.has(own.proof.invocationID)) { skipped.push(item.id); continue; }
      stale.push(own.proof);
    }
    const accounted = new Set([...skipped, ...stale.map((p) => p.id)]);
    const activeNow = async (): Promise<ReadonlySet<string>> => {
      const ids = ok(await within((sig) => ctx.api.active(sig)), "active");
      for (const id of ids) if (!accounted.has(id)) throw new Blocked("unexplained"); // activity this sweep does not explain
      return ids;
    };
    for (const id of running) if (!accounted.has(id)) throw new Blocked("unexplained");
    // 3. Clean up each stale owned session.
    const recheck = async (proof: Proof): Promise<void> => {
      const again = ok(await within((sig) => ctx.api.get(proof.id, sig)), "recheck");
      if (!sameProof(proof, classifyOwnership(again, ctx.location, ctx.agents, ctx.fence))) throw new Blocked("recheck");
    };
    const removed: string[] = [];
    for (const proof of stale) {
      await recheck(proof);
      if ((await activeNow()).has(proof.id)) {
        mutations += 1;
        ok(await within((sig) => ctx.api.interrupt(proof.id, sig)), "interrupt");
        if ((await activeNow()).has(proof.id)) throw new Blocked("running"); // acknowledgement is not proof
        await recheck(proof);
      }
      mutations += 1;
      ok(await within((sig) => ctx.api.remove(proof.id, sig)), "remove");
      if ((await within((sig) => ctx.api.get(proof.id, sig))).kind !== "absent") throw new Blocked("absent");
      accounted.delete(proof.id);
      removed.push(proof.id);
    }
    if (expired || now() > deadline) throw new Blocked("budget"); // local work after the last answer counts too
    return { ok: true, removed, skipped, mutations };
  } catch (e) {
    return { ok: false, code: "cleanup_blocked", mutations, step: e instanceof Blocked ? e.step : "thrown" };
  } finally {
    disarm();
    controller.abort(); // no read of this sweep outlives it
  }
}

// ---- S4-1b-2: create, prompt, wait, terminal readback and closure before COMPLETE (spec r9 :439-481; plan §4.8,
// rows C1-C4). Wire shapes pinned by the Tier 2 readback probe (opencode v2.5.1, stub provider, 10/12/26). ----
export interface InvocationApi extends SessionApi {
  create(body: CreateSessionBody, signal: AbortSignal): Promise<ApiAnswer<ReviewerSessionItem>>;
  prompt(sessionID: string, text: string, signal: AbortSignal): Promise<ApiAnswer<{ messageID: string; sessionID: string; text: string }>>;
  wait(sessionID: string, signal: AbortSignal): Promise<ApiAnswer<null>>;
  /** `maxBytes` is the remaining aggregate readback budget: a larger body is refused before it is buffered or decoded. */
  messages(sessionID: string, limit: number, cursor: string | null, signal: AbortSignal, maxBytes: number): Promise<ApiAnswer<ReviewerMessagePage & { bytes: number }>>;
}
/** Page and byte budgets cover every message request of one readback, the boundary re-read included. */
export const READBACK_MAX_PAGES = 32;
export const READBACK_PAGE_LIMIT = 64;
export const READBACK_MAX_BYTES = 32 * 1024 * 1024;
/** The Go transport's stdout frame bound (reviewer-relay-core STDOUT_FRAME_LIMIT_BYTES); the relay checks the frame too. */
export const RESULT_MAX_BYTES = 4 * 1024 * 1024;
export const REVIEWER_SESSION_TITLE = "q178-reviewer-relay";
/** The deny-only session policy: sent at create and required, exactly, in every persisted readback. */
export const DENY_ONLY_PERMISSIONS: ReadonlyArray<{ action: string; resource: string; effect: string }> = Object.freeze([Object.freeze({ action: "*", resource: "*", effect: "deny" })]);
type MarkState = "creating" | "created" | "prompting" | "prompted" | "reading" | "closed" | "retired";

/** Q178 S4-3j: the invocation step that latched the first cause. `thrown` is an exception that was not a Stop. */
export type InvokeStep =
  | "mark" | "create" | "create_proof" | "bound_read" | "bound_proof" | "ready_before" | "prompt" | "ack" | "wait"
  | "active" | "page_budget" | "page" | "page_bytes" | "chain_end" | "chain" | "boundary_read" | "boundary" | "classify"
  | "terminal" | "terminal_proof" | "ready_after" | "ready_final" | "thrown";
/**
 * Q178 S4-3j: the kind of the answer read AT the stopped step: a server answer, or a readiness answer at a `ready_*` step
 * (`mismatch` there). `none` when the step read no answer (a local check, a fence write or a page budget).
 */
export type InvokeAnswer = "none" | "ok" | "absent" | "invalid" | "auth" | "failed" | "stop" | "mismatch";
/** Q178 S4-3j: why the client answered `invalid` (see `SessionInvalidWhy`); `none` for any other answer. */
export type InvokeDetail = "none" | "unsent" | "overflow" | "decode" | "shape";
export interface InvocationContext {
  api: InvocationApi;
  agent: string;
  /** The fixed reviewer location directory. */
  location: string;
  /** The exact configured model; `variant` is omitted only when the configuration has none. */
  model: { providerID: string; id: string; variant?: string };
  /** The provider-materialized prompt text, sent byte for byte. */
  text: string;
  generation: string;
  invocationID: string;
  /** Durably appends this invocation's next fence record; false means it was not recorded. */
  mark(state: MarkState, sessionID?: string): Promise<boolean>;
  settlement: Settlement;
  /** Sends one COMPLETE frame with the exact bytes. Called at most once, and only after proved closure. */
  sendComplete(output: string): unknown;
  /**
   * Re-checks the readiness evidence bound to this invocation (its attested startID and credential) against the
   * live record (spec r9 :365-367; integrated review A, B2). `mismatch`: missing, stale, replaced or another
   * generation (`capability`). `invalid`: malformed bytes (`readback_invalid`). Never refreshed mid-invocation.
   */
  readiness(signal: AbortSignal): Promise<"ok" | "mismatch" | "invalid">;
  /** The monotonic end-to-end deadline, fixed at reservation; no stage resets it. */
  deadlineAt: number;
  signal?: AbortSignal;
  nowMs?: () => number;
  /**
   * Q178 S4-3j: the step where the invocation stopped, the first latched code and the last server answer kind. Content
   * free; a hook never changes the decision. Called when a cause is latched in the main sequence or by the readiness check before COMPLETE.
   */
  onStop?: (at: InvokeStep, code: SettlementCode, answer: InvokeAnswer, detail: InvokeDetail) => void;
  /** Q178 S4-3l: the closed reason and identifier field of a refused `classify` step. Journal only. `detail` (extra.error only): closed error name and HTTP status. */
  onClassify?: (why: ClassifyWhy, field: string, detail?: ClassifyErrorDetail) => void;
  setTimer?: (ms: number, fire: () => void) => () => void;
}
export interface InvocationResult { settled: SettledAs; completeSent: boolean; }

class Stop extends Error { constructor(readonly code: SettlementCode) { super(code); } }
const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const plain = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const keysExactly = (v: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(v).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(v, k));
// OpenCode 2.5.1 reports variant "default" for a session created without one (measured 11/12/26). Owner decision B: when
// the configured model has NO variant, an omitted key or exactly that label is absence; any other value still refuses.
const RUNTIME_ABSENT_VARIANT_LABEL = "default";
const sameModel = (value: unknown, want: InvocationContext["model"]): boolean => {
  if (!plain(value) || value.providerID !== want.providerID || value.id !== want.id) return false;
  if (want.variant !== undefined) return keysExactly(value, ["id", "providerID", "variant"]) && value.variant === want.variant;
  return keysExactly(value, ["id", "providerID"])
    || (keysExactly(value, ["id", "providerID", "variant"]) && value.variant === RUNTIME_ABSENT_VARIANT_LABEL);
};
const sameMetadata = (value: unknown, want: Record<string, string>): boolean =>
  plain(value) && keysExactly(value, METADATA_KEYS) && METADATA_KEYS.every((k) => value[k] === want[k]);
const denyOnly = (value: unknown): boolean =>
  Array.isArray(value) && value.length === 1 && plain(value[0]) && keysExactly(value[0], ["action", "resource", "effect"])
  && value[0].action === "*" && value[0].resource === "*" && value[0].effect === "deny";
const nums = (v: unknown, required: readonly string[], allowed: readonly string[]): boolean =>
  plain(v) && required.every((k) => typeof v[k] === "number") && Object.keys(v).every((k) => allowed.includes(k) && typeof v[k] === "number");
/** Q178 S4-3m: the longest provider-native finish reason accepted. */
const RAW_FINISH_MAX = 64;
/**
 * Q178 S4-3m r1: native finish reasons (lower case, `-` read as `_`) that are not a normal end of answer. OpenAI,
 * OpenAI-compatible, Anthropic, Gemini and MiniMax spellings; OpenCode's own non-stop enum values are included too.
 */
const RAW_FINISH_CONFLICT: ReadonlySet<string> = new Set([
  "length", "max_tokens", "max_output_tokens", "model_context_window_exceeded", "model_length", "token_limit",
  "content_filter", "sensitive", "safety", "recitation", "blocklist", "prohibited_content", "spii", "refusal",
  "tool_calls", "function_call", "tool_use", "malformed_function_call", "unexpected_tool_call",
  "error", "network_error", "abort", "aborted", "cancelled", "canceled", "incomplete", "pause_turn", "unknown", "other",
  "finish_reason_unspecified", "language", "image_safety",
]);
const ASSISTANT_KEYS = ["id", "time", "type", "agent", "model", "content", "finish", "rawFinish", "cost", "tokens"] as const;

/**
 * Q178 S4-3o: OpenCode 2.5.1 also sets `native` (the provider's native data, absent for providers that give none) and
 * `snapshot` ({ start?, end?, files? }) on a completed assistant record. Both are accepted only as validated opaque
 * shapes and are never read into the output, a fence record, a log line or the result.
 */
// Q178 S4-3s: `metadata` is the optional message base field (Record<string, unknown>) of the 2.5.1 schema. It is never read.
const ASSISTANT_OPTIONAL = ["native", "snapshot", "metadata"] as const;
const SNAPSHOT_KEYS = ["start", "end", "files"] as const;
const snapshotShape = (v: unknown): boolean =>
  plain(v) && Object.keys(v).every((k) => (SNAPSHOT_KEYS as readonly string[]).includes(k))
  && (v.start === undefined || typeof v.start === "string")
  && (v.end === undefined || typeof v.end === "string")
  && (v.files === undefined || (Array.isArray(v.files) && v.files.every((f) => typeof f === "string")));
/** `native` must be a plain object (as the reasoning part already requires); `snapshot` must satisfy `snapshotShape`. */
const optionalShape = (k: string, v: unknown): boolean => (k === "native" || k === "metadata" ? plain(v) : k === "snapshot" ? snapshotShape(v) : false);
/** The closed journal token for a refused extra assistant key: an optional key names itself, else the S4-3l table. */
const extraToken = (k: string): string =>
  (ASSISTANT_OPTIONAL as readonly string[]).includes(k) ? `extra.${k}` : `extra.${pick(ASSISTANT_EXTRA, k)}`;

/**
 * Chronological run check: the acknowledged user record with the submitted text, one to six assistant records, then
 * one terminal idle (at most READBACK_RUN_MAX messages total). The newest assistant is the completed answer for this
 * agent and model with `finish` "stop" (when present, a short provider `rawFinish` that is not a known conflict,
 * S4-3m; absent is allowed, S4-3r); earlier assistants are tool steps with `finish` "tool-calls". A retry, error,
 * incomplete or unknown part, an extra or missing assistant field, or an unknown record anywhere refuses even when
 * the idle record succeeded. Returns only the newest assistant's text parts joined with no separator; reasoning and
 * earlier step content are never included.
 */
/** Own keys of `o`: every `required` key present, and nothing outside `required` and `optional`. */
const keysWithin = (o: Record<string, unknown>, required: readonly string[], optional: readonly string[]): boolean =>
  required.every((k) => Object.prototype.hasOwnProperty.call(o, k)) && Object.keys(o).every((k) => required.includes(k) || optional.includes(k));

/**
 * Q178 S4-3u fix 1: the strict envelope of a tool part on an earlier tool step. The installed pinned 2.5.1 bundle
 * defines Session.Message.Assistant as a union of exactly three parts: text, reasoning and tool. A tool part has the
 * closed keys type/id/name/state/time with executed and native optional, and `state` is tagged by `status`:
 * completed or error (streaming and running are refused here). Input, metadata, native, error and every content item
 * stay opaque: only the envelope keys and primitive types are checked, and no value is read into the output.
 */
const toolStepEnvelope = (p: Record<string, unknown>): boolean => {
  if (!plain(p) || !keysWithin(p, ["type", "id", "name", "state", "time"], ["executed", "native"])) return false;
  if (typeof p.id !== "string" || typeof p.name !== "string") return false;
  if (p.executed !== undefined && typeof p.executed !== "boolean") return false;
  if (p.native !== undefined && !plain(p.native)) return false;
  if (!nums(p.time, ["created"], ["created", "ran", "completed"])) return false;
  if (!plain(p.state)) return false;
  const state = p.state;
  if (state.status === "completed") {
    return keysWithin(state, ["status", "input", "content"], ["metadata"])
      && plain(state.input) && Array.isArray(state.content) && state.content.length > 0
      && (state.metadata === undefined || plain(state.metadata));
  }
  if (state.status === "error") {
    return keysWithin(state, ["status", "input", "error"], ["content", "metadata"])
      && plain(state.input) && plain(state.error)
      && (state.content === undefined || (Array.isArray(state.content) && state.content.length > 0))
      && (state.metadata === undefined || plain(state.metadata));
  }
  return false;
};

export function classifyRun(newestFirst: readonly ReviewerMessage[], ctx: Pick<InvocationContext, "agent" | "model" | "text">, userID: string): { ok: true; output: string } | { ok: false; code: SettlementCode } {
  const r = classifyRunDetailed(newestFirst, ctx, userID);
  return r.ok ? { ok: true, output: r.output } : { ok: false, code: r.code };
}

/**
 * Q178 S4-3l: the closed reason a readback failed `classifyRun`. Journal-only diagnostics: they never change the
 * settlement code, and `field` is a member of a closed table chosen by `why` (a part type, a key name, a finish
 * value, a provider error type), else `other`. Server or provider bytes never cross: only table members do.
 */
export type ClassifyWhy =
  | "none" | "idle_time" | "terminal_shape" | "terminal_outcome" | "terminal_error" | "terminal_failed"
  | "count" | "kinds" | "user" | "assistant_keys" | "agent" | "model" | "finish" | "cost" | "tokens" | "time"
  | "content" | "part" | "output_empty" | "output_size";
const ERROR_TYPES = ["unknown", "aborted", "provider.no-route", "provider.internal", "provider.auth", "provider.unauthorized",
  "provider.rate-limit", "provider.overloaded", "provider.unavailable", "provider.timeout", "provider.invalid-request",
  "provider.context-length", "provider.content-filter", "provider.network"] as const;
const TERMINAL_SHAPES = ["retry", "attempt", "busy", "assistant", "user", "summary"] as const;
const TERMINAL_OUTCOMES = ["interrupted", "aborted", "cancelled", "running", "pending", "busy"] as const;
const FINISHES = ["stop", "length", "tool-calls", "content-filter", "error", "abort", "unknown", "other"] as const;
const PART_TYPES = ["text", "reasoning", "tool", "step-start", "step-finish", "file", "patch", "agent", "retry", "snapshot",
  "compaction", "subtask"] as const;
const ASSISTANT_EXTRA = ["error", "retry", "attempt", "summary", "parentID", "mode", "path", "system", "providerID", "modelID",
  "structured", "variant"] as const;
const KIND_NAMES = ["user", "assistant", "idle", "undefined"] as const;
const COUNTS = ["n0", "n1", "n2", "n4", "n5", "n6", "n7", "n8", "n9", "over_cap", "n_many"] as const;
/** S4-3u: total messages = user + at most six assistant records + idle. */
const READBACK_RUN_MAX = 8;
/** S4-3u: the only native finish reasons an earlier tool step may declare. */
const TOOL_STEP_FINISHES = ["tool_calls", "function_call", "tool_use"] as const;
const KINDS = KIND_NAMES.flatMap((a) => KIND_NAMES.flatMap((b) => KIND_NAMES.map((c) => `${a}.${b}.${c}`)));
/** Every value `field` can take. The transport journals only members of this set. */
export const CLASSIFY_FIELDS: ReadonlySet<string> = new Set<string>([
  "none", "other", "raw", "raw_conflict", "provider.other", "extra.other", ...ERROR_TYPES, ...TERMINAL_SHAPES, ...TERMINAL_OUTCOMES, ...FINISHES,
  ...PART_TYPES, ...COUNTS, ...KINDS, ...ASSISTANT_EXTRA.map((k) => `extra.${k}`), ...ASSISTANT_OPTIONAL.map((k) => `extra.${k}`), ...ASSISTANT_KEYS.map((k) => `missing.${k}`),
]);
const pick = (table: readonly string[], v: unknown, fallback = "other"): string =>
  v === undefined ? "none" : typeof v === "string" && table.includes(v) ? v : fallback;
const errorToken = (v: unknown): string =>
  pick(ERROR_TYPES, v, typeof v === "string" && v.startsWith("provider.") ? "provider.other" : "other");

/** Q178: the closed OpenCode assistant error names (SDK v2 `AssistantMessage.error.name`). Journaled verbatim. */
const SDK_ERROR_NAMES = ["APIError", "ProviderAuthError", "UnknownError", "MessageOutputLengthError", "MessageAbortedError",
  "StructuredOutputError", "ContextOverflowError", "ContentFilterError"] as const;
/** Every value `ClassifyErrorDetail.name` can take. The transport journals only members of this set. */
/** Q178: the other closed `provider.*` error names of the installed OpenCode V2 runtime. Journal only; the decision table is unchanged. */
const JOURNAL_PROVIDER_NAMES = ["provider.go-limit", "provider.free-limit", "provider.go-access", "provider.budget-limit",
  "provider.model-budget-limit", "provider.quota", "provider.transport", "provider.invalid-output", "provider.unknown",
  "provider.error", "provider.unsupported-operation", "provider.chatgpt-limit", "provider.chatgpt-workspace-limit"] as const;
export const CLASSIFY_ERROR_NAMES: ReadonlySet<string> = new Set<string>(["none", "other", "provider.other", ...ERROR_TYPES, ...SDK_ERROR_NAMES, ...JOURNAL_PROVIDER_NAMES]);
/** Q178: closed tokens from an assistant `error` key: a closed error name and a status `100`-`599` or `none`. */
export interface ClassifyErrorDetail { name: string; status: string }
export function classifyErrorDetail(newestFirst: readonly ReviewerMessage[]): ClassifyErrorDetail | undefined {
  for (const r of newestFirst) {
    if (r.kind !== "assistant" || !plain(r.raw) || !Object.prototype.hasOwnProperty.call(r.raw, "error")) continue;
    const e = plain(r.raw.error) ? r.raw.error : {};
    const d = plain(e.data) ? e.data : {};
    const code = d.statusCode ?? e.statusCode;
    const n = e.name ?? e.type;
    return { name: typeof n === "string" && ((SDK_ERROR_NAMES as readonly string[]).includes(n) || (JOURNAL_PROVIDER_NAMES as readonly string[]).includes(n)) ? n : errorToken(n), status: Number.isInteger(code) && (code as number) >= 100 && (code as number) <= 599 ? String(code) : "none" };
  }
  return undefined;
}

/**
 * `classifyRun` with the S4-3l reason. The decision is identical: `classifyRun` is this function without `why`.
 * S4-3u fix 1: shape is checked first (user, assistant steps, idle; then the cap), so a bad order or an over-cap run
 * refuses before any terminal cause; a well-ordered run still reports its terminal-cause tokens. Every earlier
 * assistant is validated as a tool step and the output comes only from the newest assistant.
 */
// Named residual (S4-3u): a mapped code such as `reviewer_relay_frame_refused` is returned to the in-process caller
// only. The provider-facing completion frame built by S17 opencode/plugins/lib/reviewer-relay-core.ts
// buildCompleteFrame still emits the fixed error "opencode_task_host_output_unavailable" on a refusal; this unit does
// not send the caller's code to the provider, and that token's exact provider-side interpretation is unverified
// against the installed gentle-ai 5.3.0. Changing the frame needs an S17 change and is out of scope here.
export function classifyRunDetailed(newestFirst: readonly ReviewerMessage[], ctx: Pick<InvocationContext, "agent" | "model" | "text">, userID: string):
  { ok: true; output: string } | { ok: false; code: SettlementCode; why: ClassifyWhy; field: string } {
  const no = (why: ClassifyWhy, field = "none", code: SettlementCode = "readback_invalid") => ({ ok: false as const, code, why, field });
  const run = [...newestFirst].reverse();
  const first = run[0];
  const last = run[run.length - 1];
  const idle = last;
  // S4-3u fix 1: order and cap precede the terminal cause. Optional chaining keeps short and empty runs safe.
  if (first?.kind !== "user" || idle?.kind !== "idle" || run.slice(1, -1).some((r) => r.kind !== "assistant")) {
    return no("kinds", pick(KINDS, `${first?.kind ?? "undefined"}.${run[1]?.kind ?? "undefined"}.${last?.kind ?? "undefined"}`));
  }
  if (run.length > READBACK_RUN_MAX) return no("count", "over_cap");
  if (idle?.kind === "idle") {
    if (!nums(idle.raw.time, ["created"], ["created"])) return no("idle_time"); // malformed before any cause
    const rest = Object.fromEntries(Object.entries(idle.raw).filter(([k]) => k !== "id" && k !== "time"));
    const terminal = classifyTerminal(rest);
    if (terminal !== "succeeded") {
      const extra = Object.keys(rest).find((k) => !TERMINAL_KEYS.has(k));
      const err = plain(rest.error) ? rest.error : undefined;
      if (terminal === "model_failed") return no("terminal_failed", errorToken(err?.name), terminal);
      if (extra !== undefined || rest.type !== "idle") return no("terminal_shape", pick(TERMINAL_SHAPES, extra ?? rest.type));
      if (rest.outcome !== "succeeded" && rest.outcome !== "failed") return no("terminal_outcome", pick(TERMINAL_OUTCOMES, rest.outcome));
      return no("terminal_error", errorToken(err === undefined ? undefined : (err.name ?? err.type)));
    }
  }
  if (run.length < 3) return no("count", pick(COUNTS, `n${run.length}`, "n_many"));
  // The shape check above already proved the first record is the user; the repeated guard only narrows its type.
  if (first?.kind !== "user" || first.id !== userID || first.text !== ctx.text) return no("user");
  let output = "";
  for (let i = 1; i < run.length - 1; i += 1) {
    const step = i < run.length - 2; // earlier assistant: a tool step, never the answer
    const a = run[i].raw;
    if (!plain(a)) return no("assistant_keys");
    const aExtra = Object.keys(a).filter((k) => !(ASSISTANT_KEYS as readonly string[]).includes(k));
    // S4-3o: `native` and `snapshot` are allowed in a valid shape only; every other extra key and every missing key except `rawFinish` (S4-3r) refuses.
    const aBad = aExtra.find((k) => !optionalShape(k, a[k]));
    if (aBad !== undefined) return no("assistant_keys", extraToken(aBad));
    // Q178 S4-3r: OpenCode 2.5.1 sets `rawFinish` only when the provider gives a native reason (schema: optional), so
    // its absence is allowed; when present it is checked below exactly as before.
    const aMissing = ASSISTANT_KEYS.find((k) => k !== "rawFinish" && !Object.prototype.hasOwnProperty.call(a, k));
    if (aMissing !== undefined) return no("assistant_keys", `missing.${aMissing}`);
    if (a.agent !== ctx.agent) return no("agent");
    if (!sameModel(a.model, ctx.model)) return no("model");
    // S4-3m: `finish` is OpenCode's normalised enum and decides; `rawFinish` is the provider's native reason (for an
    // OpenAI-compatible route `native_finish_reason ?? finish_reason`), so a short non-empty string is accepted unless the
    // closed conflict table (final answer) or the tool-step table (earlier step) names it.
    if (a.finish !== (step ? "tool-calls" : "stop")) return no("finish", pick(FINISHES, a.finish));
    if (Object.prototype.hasOwnProperty.call(a, "rawFinish")) {
      if (typeof a.rawFinish !== "string" || a.rawFinish.length === 0 || a.rawFinish.length > RAW_FINISH_MAX) return no("finish", "raw");
      const raw = a.rawFinish.toLowerCase().replace(/-/g, "_");
      if (step ? !(TOOL_STEP_FINISHES as readonly string[]).includes(raw) : RAW_FINISH_CONFLICT.has(raw)) return no("finish", "raw_conflict");
    }
    if (typeof a.cost !== "number") return no("cost");
    if (!plain(a.tokens)) return no("tokens");
    if (!nums(a.time, ["created", "completed"], ["created", "firstToken", "streamed", "completed"])) return no("time");
    if (!Array.isArray(a.content)) return no("content");
    const texts: string[] = [];
    for (const p of a.content as unknown[]) {
      if (!plain(p)) return no("part");
      // The installed pinned 2.5.1 bundle defines exactly three assistant part types: Text { type, text, native? },
      // Reasoning { type, text, native?, time? } (time { created, completed? }) and Tool { type, id, name, state,
      // time, executed?, native? }. There are no step parts. `native` is opaque provider data and never read; a
      // reasoning part carrying `time` must be complete, one without `time` is accepted (the record's time.completed
      // decides). On an earlier step text is validated but never output, reasoning is skipped and a tool part must
      // satisfy the closed envelope; on the last assistant only text supplies the output.
      if (p.type === "text" && keysWithin(p, ["type", "text"], ["native"]) && typeof p.text === "string"
        && (p.native === undefined || plain(p.native))) { if (!step) texts.push(p.text); }
      else if (p.type === "reasoning" && keysWithin(p, ["type", "text"], ["native", "time"]) && typeof p.text === "string"
        && (p.native === undefined || plain(p.native))
        && (p.time === undefined || nums(p.time, ["created", "completed"], ["created", "completed"]))) continue; // reasoning; never output
      else if (step && p.type === "tool" && toolStepEnvelope(p)) continue;
      else return no("part", pick(PART_TYPES, p.type));
    }
    if (step) continue; // earlier steps never check output_empty or output_size
    output = texts.join("");
    if (output.length === 0) return no("output_empty");
    if (Buffer.byteLength(output, "utf8") > RESULT_MAX_BYTES) return no("output_size");
  }
  return { ok: true, output };
}

/** Two parsed message records are the same: kind, id and every field (records are parsed JSON, so key order is the server's). */
function sameRecord(a: ReviewerMessage, b: ReviewerMessage): boolean {
  if (a.kind !== b.kind || a.id !== b.id) return false;
  if (a.kind === "user" && b.kind === "user") return a.text === b.text;
  if ((a.kind === "assistant" || a.kind === "idle") && (b.kind === "assistant" || b.kind === "idle")) return JSON.stringify(a.raw) === JSON.stringify(b.raw);
  return false;
}

/**
 * One reviewer invocation. Every server call happens at most once (no retry): create, persisted readback, prompt,
 * wait, a complete readback of the message chain (newest to oldest by `.cursor.next` only, then a boundary re-read),
 * then a terminal session readback. The fence records each step before it happens, so a crash leaves a record the
 * sweep explains. Closure (interrupt if running, DELETE, authenticated absence, fence `closed` then `retired`) runs
 * under its own 5 s budget, and only for a session positively proved ours. COMPLETE is sent once, only with no cause,
 * proved closure, no abort and an unexpired deadline.
 */
export async function runInvocation(ctx: InvocationContext): Promise<InvocationResult> {
  // A settlement is used by one invocation only: an earlier verdict grants no new send authority (B4).
  const prior = ctx.settlement.current();
  if (prior !== undefined) return { settled: prior, completeSent: false };
  const now = ctx.nowMs ?? monotonic;
  const timer = ctx.setTimer ?? defaultTimer;
  const controller = new AbortController();
  // The first of deadline and abort is the cause, also when it happens during closure (plan §2, §4.7).
  let first: "deadline" | "aborted" | undefined;
  const observe = (): "deadline" | "aborted" | undefined => {
    if (first === undefined && now() >= ctx.deadlineAt) first = "deadline";
    if (first === undefined && ctx.signal?.aborted === true) first = "aborted";
    return first;
  };
  observe();
  let wake = (): void => {};
  const stopped = new Promise<"stop">((resolve) => { wake = () => resolve("stop"); });
  const disarm = timer(Math.max(0, ctx.deadlineAt - now()), () => { if (first === undefined) first = "deadline"; controller.abort(); wake(); });
  const onAbort = (): void => { observe(); controller.abort(); wake(); };
  ctx.signal?.addEventListener("abort", onAbort, { once: true });
  const check = (): void => {
    const cause = observe();
    if (cause !== undefined) throw new Stop(cause);
  };
  const call = async <T>(op: (signal: AbortSignal) => Promise<ApiAnswer<T>>, failCode: SettlementCode): Promise<T> => {
    check();
    const answer = await Promise.race([op(controller.signal).catch((): ApiAnswer<T> => ({ kind: "failed" })), stopped]);
    lastAnswer = answer === "stop" ? "stop" : answer.kind;
    lastDetail = answer !== "stop" && answer.kind === "invalid" ? (answer.why ?? "none") : "none";
    check();
    if (answer === "stop") throw new Stop(failCode);
    if (answer.kind === "invalid") throw new Stop("readback_invalid");
    if (answer.kind === "auth") throw new Stop("auth");
    if (answer.kind !== "ok") throw new Stop(failCode);
    return answer.value;
  };
  /** A fence write is never abandoned: it starts only before the deadline, and the deadline is checked again after it. */
  const mark = async (state: MarkState, sessionID?: string): Promise<void> => {
    check();
    let ok = false;
    try { ok = await ctx.mark(state, sessionID); } catch { ok = false; }
    if (!ok) throw new Stop("cleanup_blocked");
    check();
  };
  const metadata = { expectedSha256: sha256Hex(ctx.text), relayOwner: RELAY_OWNER_LITERAL, relayGeneration: ctx.generation, invocationID: ctx.invocationID };
  /** Positive ownership: every persisted field the relay set, the deny-only policy and the no-parent state. */
  const ours = (item: ReviewerSessionItem, id: string): boolean =>
    item.id === id && item.agent === ctx.agent && item.directory === ctx.location && item.noParent
    && item.title === REVIEWER_SESSION_TITLE && sameModel(item.model, ctx.model) && sameMetadata(item.metadata, metadata) && denyOnly(item.permissions);

  /** The readiness bound to this invocation, unchanged (B2): a failed check is a cause, never a refresh. */
  const ready = async (): Promise<void> => {
    check();
    const r = await Promise.race([ctx.readiness(controller.signal).catch(() => "mismatch" as const), stopped]);
    lastAnswer = r === "stop" ? "stop" : r === "ok" ? "ok" : r === "invalid" ? "invalid" : "mismatch";
    lastDetail = "none";
    check();
    if (r === "stop") throw new Stop("capability");
    if (r === "invalid") throw new Stop("readback_invalid");
    if (r !== "ok") throw new Stop("capability");
  };

  let at: InvokeStep = "mark";
  let lastAnswer: InvokeAnswer = "none";
  let lastDetail: InvokeDetail = "none";
  /** Each step starts with no answer read, so a stop at a local check never reports an earlier step's answer. */
  const step = (next: InvokeStep): void => { at = next; lastAnswer = "none"; lastDetail = "none"; };
  let createSent = false;
  // A prompt POST without a valid acknowledgement may still wake the session (spec r9 :541-544, review A B1).
  let promptAmbiguous = false;
  let sessionID: string | undefined;
  let owned = false;
  let output: string | undefined;
  try {
    step("mark");
    await mark("creating");
    createSent = true;
    step("create");
    const body: CreateSessionBody = {
      agent: ctx.agent, title: REVIEWER_SESSION_TITLE, location: { directory: ctx.location }, model: { ...ctx.model },
      parentID: null, permissions: DENY_ONLY_PERMISSIONS, metadata,
    };
    const made = await call((sig) => ctx.api.create(body, sig), "reviewer_unavailable"); // lost ack: orphan, no retry
    sessionID = made.id;
    step("mark");
    await mark("created", sessionID); // bound BEFORE prompt
    step("create_proof");
    if (!ours(made, sessionID) || made.outcome !== undefined) throw new Stop("readback_invalid");
    step("bound_read");
    const bound = await call((sig) => ctx.api.get(sessionID as string, sig), "reviewer_unavailable");
    step("bound_proof");
    if (!ours(bound, sessionID) || bound.outcome !== undefined) throw new Stop("readback_invalid");
    owned = true; // positive proof on the create answer AND the persisted readback
    step("mark");
    await mark("prompting", sessionID);
    step("ready_before");
    await ready(); // before prompt, after the last awaited fence write: no await between this check and the send (r2)
    promptAmbiguous = true; // from the send until a valid acknowledgement
    step("prompt");
    const ack = await call((sig) => ctx.api.prompt(sessionID as string, ctx.text, sig), "reviewer_unavailable");
    step("ack");
    if (ack.sessionID !== sessionID || ack.text !== ctx.text) throw new Stop("readback_invalid");
    promptAmbiguous = false;
    step("mark");
    await mark("prompted", sessionID);
    step("wait");
    await call((sig) => ctx.api.wait(sessionID as string, sig), "reviewer_unavailable"); // a wake-up hint only
    step("active");
    if ((await call((sig) => ctx.api.active(sig), "reviewer_unavailable")).has(sessionID)) throw new Stop("readback_invalid");
    step("mark");
    await mark("reading", sessionID);
    const records: ReviewerMessage[] = [];
    const seenCursors = new Set<string>();
    const seenIds = new Set<string>();
    let pages = 0;
    let bytes = 0;
    const page = async (limit: number, cursor: string | null, read: "page" | "boundary_read"): Promise<ReviewerMessagePage> => {
      step("page_budget");
      if (pages >= READBACK_MAX_PAGES) throw new Stop("readback_invalid");
      pages += 1;
      const left = READBACK_MAX_BYTES - bytes;
      step(read);
      const p = await call((sig) => ctx.api.messages(sessionID as string, limit, cursor, sig, left), "reviewer_unavailable");
      bytes += p.bytes;
      if (bytes > READBACK_MAX_BYTES) { step("page_bytes"); throw new Stop("readback_invalid"); }
      return p;
    };
    for (let cursor: string | null = null; ;) {
      const p = await page(READBACK_PAGE_LIMIT, cursor, "page");
      if (p.records.length === 0) {
        step("chain_end");
        if (p.next !== null || p.previous !== null) throw new Stop("readback_invalid");
        break; // the pinned end: an empty page with both cursors null
      }
      step("chain");
      const last = p.records[p.records.length - 1];
      if (p.next === null || seenCursors.has(p.next) || messageCursorAnchor(p.next) !== last.id) throw new Stop("readback_invalid");
      for (const r of p.records) {
        if (seenIds.has(r.id)) throw new Stop("readback_invalid");
        seenIds.add(r.id);
        records.push(r);
      }
      seenCursors.add(p.next);
      cursor = p.next;
    }
    const head = await page(1, null, "boundary_read");
    step("boundary");
    // Moving boundary: the re-read newest record must be the same record, byte for byte in its parsed form.
    if (records.length === 0 || head.records.length !== 1 || !sameRecord(head.records[0], records[0])) throw new Stop("readback_invalid");
    step("classify");
    const run = classifyRunDetailed(records, ctx, ack.messageID);
    if (!run.ok) {
      try { ctx.onClassify?.(run.why, run.field, run.field === "extra.error" ? classifyErrorDetail(records) : undefined); } catch { /* a hook never changes the decision */ }
      throw new Stop(run.code);
    }
    step("terminal");
    const terminal = await call((sig) => ctx.api.get(sessionID as string, sig), "reviewer_unavailable");
    step("terminal_proof");
    if (!ours(terminal, sessionID) || terminal.outcome !== "succeeded") throw new Stop("readback_invalid");
    step("ready_after");
    await ready(); // after readback
    check(); // local work after the last answer counts against the deadline too
    output = run.output;
  } catch (e) {
    const code = ctx.settlement.latch(e instanceof Stop ? e.code : "readback_invalid");
    try { ctx.onStop?.(e instanceof Stop ? at : "thrown", code, lastAnswer, lastDetail); } catch { /* a hook never changes the decision */ }
  } finally {
    controller.abort();
  }
  // An ambiguous prompt is never closed in this generation: no mutation, the fence stays, cleanup_blocked (B1).
  // Recovery is owner-confirmed termination, a new attested generation and a full sweep.
  const closed = promptAmbiguous ? false : await closeInvocation(ctx, createSent, owned ? sessionID : undefined, ours);
  if (closed && output !== undefined && observe() === undefined) {
    // before COMPLETE: the same generation's readiness, still unchanged after closure (B2), inside the deadline
    const final = new AbortController();
    let expire = (): void => {};
    const expired = new Promise<"stop">((resolve) => { expire = () => resolve("stop"); });
    const off = timer(Math.max(0, ctx.deadlineAt - now()), () => { final.abort(); expire(); });
    const r = await Promise.race([ctx.readiness(final.signal).catch(() => "mismatch" as const), expired]);
    off();
    final.abort();
    if (r === "stop") first ??= "deadline"; // latched below as the first cause
    else if (r !== "ok") {
      const code = ctx.settlement.latch(r === "invalid" ? "readback_invalid" : "capability");
      // The answer is this readiness read itself, never a stale main-sequence or closure answer.
      try { ctx.onStop?.("ready_final", code, r === "invalid" ? "invalid" : "mismatch", "none"); } catch { /* a hook never changes the decision */ }
    }
  }
  const late = observe(); // the deadline timer and the abort listener stay armed through closure
  disarm();
  ctx.signal?.removeEventListener("abort", onAbort);
  if (late !== undefined) ctx.settlement.latch(late);
  const settled = ctx.settlement.settle(closed);
  let completeSent = false;
  if (settled.kind === "complete" && output !== undefined && ctx.settlement.claimSend()) {
    completeSent = true; // claimed before the send: never repeated, even on an uncertain send
    try { await ctx.sendComplete(output); } catch { /* the frame was claimed; the relay reports its own failure */ }
  }
  return { settled, completeSent };
}

/**
 * Closure proof under its own CLEANUP_BUDGET_MS, which covers every request and fence write. No create sent: nothing
 * to close. No positively owned session (a lost create answer, or a session that failed the ownership proof): no
 * mutation, the fence stays, closure is not proved. Ownership is re-read before interrupt and again before DELETE.
 */
async function closeInvocation(ctx: InvocationContext, createSent: boolean, ownedID: string | undefined, ours: (item: ReviewerSessionItem, id: string) => boolean): Promise<boolean> {
  if (!createSent) return true;
  if (ownedID === undefined) return false;
  const id = ownedID;
  const timer = ctx.setTimer ?? defaultTimer;
  const now = ctx.nowMs ?? monotonic;
  const cleanupAt = now() + CLEANUP_BUDGET_MS; // absolute and monotonic: checked before and after every operation
  const controller = new AbortController();
  let wake = (): void => {};
  const expiry = new Promise<"expired">((resolve) => { wake = () => resolve("expired"); });
  let expired = false;
  const disarm = timer(CLEANUP_BUDGET_MS, () => { expired = true; controller.abort(); wake(); });
  const over = (): boolean => expired || now() >= cleanupAt;
  const bounded = async <T>(work: () => Promise<T>): Promise<T> => {
    if (over()) throw new Blocked();
    const a = await Promise.race([work(), expiry]);
    if (a === "expired" || over()) throw new Blocked();
    return a;
  };
  const okv = async <T>(op: (signal: AbortSignal) => Promise<ApiAnswer<T>>): Promise<T> => {
    const a = await bounded(() => op(controller.signal).catch((): ApiAnswer<T> => ({ kind: "failed" })));
    if (a.kind !== "ok") throw new Blocked();
    return a.value;
  };
  const recheck = async (): Promise<void> => { if (!ours(await okv((sig) => ctx.api.get(id, sig)), id)) throw new Blocked(); };
  /** A fence write is never abandoned (no race): it starts only inside the budget, and the budget is checked after it. */
  const record = async (state: MarkState): Promise<void> => {
    if (over()) throw new Blocked();
    const ok = await ctx.mark(state, id).catch(() => false);
    if (!ok || over()) throw new Blocked();
  };
  try {
    await recheck();
    if ((await okv((sig) => ctx.api.active(sig))).has(id)) {
      await okv((sig) => ctx.api.interrupt(id, sig));
      if ((await okv((sig) => ctx.api.active(sig))).has(id)) return false; // acknowledgement is not proof
      await recheck();
    }
    await okv((sig) => ctx.api.remove(id, sig));
    const after = await bounded(() => ctx.api.get(id, controller.signal).catch((): ApiAnswer<ReviewerSessionItem> => ({ kind: "failed" })));
    if (after.kind !== "absent") return false;
    await record("closed");
    await record("retired");
    return true;
  } catch {
    return false;
  } finally {
    disarm();
    controller.abort();
  }
}
