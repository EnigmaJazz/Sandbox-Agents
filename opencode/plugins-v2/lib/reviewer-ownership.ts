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
import { open as fsOpen, lstat as fsLstat } from "fs/promises";
import { join } from "path";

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
  write(data: Uint8Array, offset: number, length: number): Promise<{ bytesWritten: number }>;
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
const fenceQueues = new Map<string, Promise<unknown>>();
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
/** Writes every byte (a short write loops; zero progress fails), then fsyncs. The descriptor is always closed. */
async function writeAllSynced(file: FenceFile, data: string): Promise<void> {
  try {
    const bytes = new TextEncoder().encode(data);
    let done = 0;
    while (done < bytes.length) {
      const { bytesWritten } = await file.write(bytes, done, bytes.length - done);
      if (!(bytesWritten > 0)) throw new Error("cleanup_blocked: short fence write");
      done += bytesWritten;
    }
    await file.sync();
  } finally { await file.close(); }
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

/** The FenceProof the gate consults: a malformed or uncleared fence (a crashed run's included, F2) refuses. */
export function createFenceProof(path: string, io: FenceIO = defaultFenceIO): FenceProof {
  return { check: async () => { const read = await readFence(path, io); return read.ok && fenceClear(read.records); } };
}
