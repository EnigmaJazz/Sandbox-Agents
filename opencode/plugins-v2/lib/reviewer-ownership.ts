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
import type { ReviewerSessionItem, ReviewerSessionPage } from "./reviewer-server-client.ts";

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
}
export function createSettlement(onSettle: (settled: SettledAs) => void = () => {}): Settlement {
  let cause: SettlementCode | undefined;
  let settled: SettledAs | undefined;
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
  };
}

/**
 * Concurrency slots per reviewer agent (spec: four already reserved ⇒ reviewer_unavailable). `reserve` returns a
 * one-shot release, or undefined when the cap is reached; the caller then refuses before any create.
 */
export function createSlots(limit = 4): { reserve(agent: string): (() => void) | undefined } {
  const used = new Map<string, number>();
  return {
    reserve(agent) {
      const n = used.get(agent) ?? 0;
      if (n >= limit) return undefined;
      used.set(agent, n + 1);
      let released = false;
      return () => { if (released) return; released = true; used.set(agent, (used.get(agent) ?? 1) - 1); };
    },
  };
}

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
export type ApiAnswer<T> = { kind: "ok"; value: T } | { kind: "absent" } | { kind: "failed" };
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
export type SweepResult =
  | { ok: true; removed: string[]; skipped: string[]; mutations: number }
  | { ok: false; code: "cleanup_blocked"; mutations: number };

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

class Blocked extends Error {}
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
    if (expired || now() >= deadline) throw new Blocked();
    const answer = await Promise.race([op(controller.signal).catch((): ApiAnswer<T> => ({ kind: "failed" })), expiry]);
    if (answer === "expired" || expired || now() > deadline) throw new Blocked();
    return answer;
  };
  const ok = <T>(a: ApiAnswer<T>): T => { if (a.kind !== "ok") throw new Blocked(); return a.value; };
  try {
    // 1. Full enumeration. The pinned end is an empty page with both cursors null.
    const items: ReviewerSessionItem[] = [];
    const seenCursors = new Set<string>();
    const seenIds = new Set<string>();
    let cursor: string | null = null;
    for (let pages = 0; ; pages += 1) {
      if (pages >= SWEEP_MAX_PAGES) throw new Blocked();
      const page = ok(await within((sig) => ctx.api.listPage(cursor, sig)));
      if (page.items.length === 0) {
        if (page.next !== null || page.previous !== null) throw new Blocked();
        break;
      }
      const last = page.items[page.items.length - 1];
      const anchor = page.next === null ? undefined : anchorOf(page.next);
      if (page.next === null || seenCursors.has(page.next) || anchor === undefined || last.created === undefined
        || anchor.id !== last.id || anchor.time !== last.created) throw new Blocked(); // short, cycle or skip
      for (const item of page.items) {
        if (seenIds.has(item.id)) throw new Blocked();
        seenIds.add(item.id);
        items.push(item);
      }
      seenCursors.add(page.next);
      cursor = page.next;
    }
    // 2. Classify. Relay-marked sessions that fail proof, and running sessions that are not owned, are unexplained.
    const running = ok(await within((sig) => ctx.api.active(sig)));
    const stale: Proof[] = [];
    const skipped: string[] = [];
    for (const item of items) {
      const own = classifyOwnership(item, ctx.location, ctx.agents, ctx.fence);
      if (!own.owned) {
        if (own.relayMarked || running.has(item.id)) throw new Blocked();
        continue; // unrelated idle history: never touched
      }
      if (own.proof.generation === ctx.currentGeneration && ctx.liveInvocations.has(own.proof.invocationID)) { skipped.push(item.id); continue; }
      stale.push(own.proof);
    }
    const accounted = new Set([...skipped, ...stale.map((p) => p.id)]);
    const activeNow = async (): Promise<ReadonlySet<string>> => {
      const ids = ok(await within((sig) => ctx.api.active(sig)));
      for (const id of ids) if (!accounted.has(id)) throw new Blocked(); // activity this sweep does not explain
      return ids;
    };
    for (const id of running) if (!accounted.has(id)) throw new Blocked();
    // 3. Clean up each stale owned session.
    const recheck = async (proof: Proof): Promise<void> => {
      const again = ok(await within((sig) => ctx.api.get(proof.id, sig)));
      if (!sameProof(proof, classifyOwnership(again, ctx.location, ctx.agents, ctx.fence))) throw new Blocked();
    };
    const removed: string[] = [];
    for (const proof of stale) {
      await recheck(proof);
      if ((await activeNow()).has(proof.id)) {
        mutations += 1;
        ok(await within((sig) => ctx.api.interrupt(proof.id, sig)));
        if ((await activeNow()).has(proof.id)) throw new Blocked(); // acknowledgement is not proof
        await recheck(proof);
      }
      mutations += 1;
      ok(await within((sig) => ctx.api.remove(proof.id, sig)));
      if ((await within((sig) => ctx.api.get(proof.id, sig))).kind !== "absent") throw new Blocked();
      accounted.delete(proof.id);
      removed.push(proof.id);
    }
    if (expired || now() > deadline) throw new Blocked(); // local work after the last answer counts too
    return { ok: true, removed, skipped, mutations };
  } catch {
    return { ok: false, code: "cleanup_blocked", mutations };
  } finally {
    disarm();
    controller.abort(); // no read of this sweep outlives it
  }
}
