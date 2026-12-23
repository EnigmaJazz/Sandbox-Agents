/**
 * External-lens lineage registry (odd/tasks/external-advisors.md A3b/A4;
 * odd/tasks/q158-capture-binding.md).
 *
 * A review lineage started WITHOUT a runtime agent asks gentle-ai for reviewer
 * results as files, which is how external advisors take part. The broker
 * records such lineages here (A4's reviewStart with externalLenses), and only
 * a recorded lineage may carry review-lens advisory requests or, later,
 * stored-response relays. Markers are private files under
 * <stateDir>/advisor/<projectId>/external-lineages/, created exclusively.
 *
 * Q158 adds a sibling ownership record beside the marker: the exact broker
 * session (envelope `sessionID`, resolved through the broker session store)
 * that started the lineage, plus the session-store agent string as an AUDIT
 * field only. Ownership is never inferred from the caller payload. The record
 * is created first, and it is written for EVERY supported start/materialize
 * route, so an unmarked (internal) lineage is gated exactly like an
 * external-lens one; a marker without a record is refused fail-closed.
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, realpathSync, readFileSync, unlinkSync, writeFileSync,
  type Stats,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { PolicyError } from "./policy.ts";
import type { OpContext } from "./service.ts";
import { ValidationError } from "./validation.ts";
import { redact } from "./logging.ts";

const LINEAGE_RE = /^review-[A-Za-z0-9]{1,64}$/;
const PROJECT_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const OWNER_SCHEMA = "advisor-lineage-owner/v1";
const OWNER_SUFFIX = ".owner";
const OWNER_MAX_BYTES = 4096;
const SESSION_MAX_BYTES = 512;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const CLONE_REF_RE = /^refs\/opencode-sandbox\/chain\/c[0-9a-f]{12}\/stage\/[1-9][0-9]*(\.[1-9][0-9]*)?$/;
const CLONE_RESULT_RE = /^[0-9a-f]{40}$/;
const CLONE_KEYS = ["root", "path", "projectID", "chainID", "n", "attempt", "ref", "result"] as const;

/** Stable capture-binding refusal codes (tested by name, never by message). */
export const CAPTURE_LINEAGE_UNKNOWN = "capture_lineage_unknown";
export const CAPTURE_LINEAGE_NON_OWNER = "capture_lineage_non_owner";
export const CAPTURE_LINEAGE_MISSING = "capture_lineage_missing";
export const CAPTURE_REVISION_MISSING = "capture_revision_missing";
export const CAPTURE_REVISION_MISMATCH = "capture_revision_mismatch";
/** Q201 S20: a file path would resolve in the review clone, not in the worktree. */
export const CAPTURE_INPUT_PATH_UNSUPPORTED = "capture_input_path_unsupported";

export type CaptureBindingCode =
  | typeof CAPTURE_LINEAGE_UNKNOWN
  | typeof CAPTURE_LINEAGE_NON_OWNER
  | typeof CAPTURE_LINEAGE_MISSING
  | typeof CAPTURE_REVISION_MISSING
  | typeof CAPTURE_REVISION_MISMATCH
  | typeof CAPTURE_INPUT_PATH_UNSUPPORTED;

/** Typed capture refusal; `code` is stable, `name` is the concrete class. */
export class CaptureBindingError extends Error {
  constructor(
    readonly code: CaptureBindingCode,
    message: string,
  ) {
    super(message);
    this.name = "CaptureBindingError";
  }
}

/** The immutable staged-clone identity stored once with an owner record (D8). */
export interface LineageCloneRecord {
  root: string;
  path: string;
  projectID: string;
  chainID: string;
  n: number;
  attempt: number;
  ref: string;
  result: string;
}

/** Broker-written owner record; contents are never echoed to a caller. */
export interface LineageOwnerRecord {
  schema: typeof OWNER_SCHEMA;
  sessionID: string;
  agent: string | null;
  projectId: string;
  clone?: LineageCloneRecord;
}

/** Strict reader for the optional clone: any deviation makes the whole record unreadable. */
function validCloneRecord(value: unknown): value is LineageCloneRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const c = value as Record<string, unknown>;
  if (Object.keys(c).length !== CLONE_KEYS.length || !CLONE_KEYS.every((key) => Object.hasOwn(c, key))) return false;
  const absolute = (v: unknown): boolean =>
    typeof v === "string" && v.length > 0 && isAbsolute(v) && !CONTROL_CHARACTERS.test(v);
  return (
    absolute(c.root) && absolute(c.path) &&
    typeof c.projectID === "string" && c.projectID.length > 0 &&
    typeof c.chainID === "string" && c.chainID.length > 0 &&
    Number.isSafeInteger(c.n) && (c.n as number) > 0 &&
    Number.isSafeInteger(c.attempt) && (c.attempt as number) > 0 &&
    typeof c.ref === "string" && CLONE_REF_RE.test(c.ref) &&
    typeof c.result === "string" && CLONE_RESULT_RE.test(c.result)
  );
}

/** Deep equality over the eight immutable clone fields; absence counts too. */
function sameLineageClone(a: LineageCloneRecord | undefined, b: LineageCloneRecord | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return CLONE_KEYS.every((key) => a[key] === b[key]);
}

function lineagesDir(ctx: Pick<OpContext, "config">, projectId: string): string {
  if (!PROJECT_ID_RE.test(projectId)) throw new ValidationError("invalid project id");
  const dir = join(ctx.config.stateDir, "advisor", projectId, "external-lineages");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const p of [join(ctx.config.stateDir, "advisor"), join(ctx.config.stateDir, "advisor", projectId), dir]) {
    chmodSync(p, 0o700);
  }
  return dir;
}

function assertLineage(lineage: unknown): string {
  if (typeof lineage !== "string" || !LINEAGE_RE.test(lineage)) {
    throw new ValidationError(`review lineage must match ${LINEAGE_RE}`);
  }
  return lineage;
}

function assertOwnerSession(sessionID: unknown): string {
  if (
    typeof sessionID !== "string" ||
    sessionID.length === 0 ||
    Buffer.byteLength(sessionID) > SESSION_MAX_BYTES ||
    /[\u0000-\u001f\u007f]/.test(sessionID)
  ) {
    throw new ValidationError("owning session id is invalid");
  }
  return sessionID;
}

/**
 * Read one owner record. Missing, non-regular, oversized, corrupt or
 * schema-mismatched records are all `undefined`: the caller refuses them as
 * an unknown lineage. Never throws on unreadable content.
 */
function readOwnerRecord(path: string): LineageOwnerRecord | undefined {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > OWNER_MAX_BYTES) return undefined;
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<LineageOwnerRecord> | null;
    if (
      !parsed ||
      parsed.schema !== OWNER_SCHEMA ||
      typeof parsed.sessionID !== "string" ||
      parsed.sessionID.length === 0 ||
      typeof parsed.projectId !== "string" ||
      !(parsed.agent === null || typeof parsed.agent === "string")
    ) {
      return undefined;
    }
    if (parsed.clone !== undefined && !validCloneRecord(parsed.clone)) return undefined;
    return {
      schema: OWNER_SCHEMA,
      sessionID: parsed.sessionID,
      agent: parsed.agent,
      projectId: parsed.projectId,
      ...(parsed.clone === undefined ? {} : { clone: parsed.clone }),
    };
  } catch {
    return undefined;
  }
}

/**
 * Three-way owner lookup for the recover guard. `absent` is the legacy case
 * (no record at all); `record` is a readable record for `projectId`; every
 * other stat, read, shape or project mismatch is `unreadable` and must fail
 * closed. Unlike `readLineageOwner`, absence is never confused with corruption.
 */
export type LineageOwnerLookup =
  | { state: "absent" }
  | { state: "record"; record: LineageOwnerRecord }
  | { state: "unreadable" };

export function inspectLineageOwner(
  ctx: Pick<OpContext, "config">,
  projectId: string,
  lineage: string,
): LineageOwnerLookup {
  const path = join(lineagesDir(ctx, projectId), assertLineage(lineage) + OWNER_SUFFIX);
  try {
    lstatSync(path);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { state: "absent" } : { state: "unreadable" };
  }
  const record = readOwnerRecord(path);
  if (!record || record.projectId !== projectId) return { state: "unreadable" };
  return { state: "record", record };
}

/**
 * Record the owning session for a lineage the broker established. It covers
 * EVERY supported start/materialize route that yields a lineage id, not only
 * external-lens starts: the marker is an advisor-flow selector, never an
 * ownership bypass. The write is the single create-only primitive
 * (O_CREAT|O_EXCL) on the FINAL path — never a temp file plus rename, which
 * would clobber an existing record. Same-session re-start is idempotent; a
 * different session is refused as a takeover.
 *
 * `agent` is audit-only (the session store's value); it never authorizes.
 */
export function recordLineageOwner(
  ctx: Pick<OpContext, "config">,
  projectId: string,
  lineage: string,
  sessionID: string,
  agent?: string,
  clone?: LineageCloneRecord,
): void {
  const ownerSession = assertOwnerSession(sessionID);
  const path = join(lineagesDir(ctx, projectId), assertLineage(lineage) + OWNER_SUFFIX);
  const body = JSON.stringify({
    schema: OWNER_SCHEMA,
    sessionID: ownerSession,
    agent: agent ?? null,
    projectId,
    ...(clone === undefined ? {} : { clone }),
  } satisfies LineageOwnerRecord);
  try {
    writeFileSync(path, body, { mode: 0o600, flag: "wx" });
    chmodSync(path, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const existing = readOwnerRecord(path);
    if (!existing) {
      throw new CaptureBindingError(
        CAPTURE_LINEAGE_UNKNOWN,
        `review lineage ${lineage} has no readable ownership record`,
      );
    }
    if (existing.sessionID !== ownerSession) {
      throw new PolicyError(`review lineage ${lineage} is already bound to another session`);
    }
    // Same-session replay is idempotent ONLY for the exact same binding. A
    // different clone, or a clone present on just one side, is a contradiction:
    // refuse it and never rewrite the existing immutable record.
    if (!sameLineageClone(existing.clone, clone)) {
      throw new PolicyError(`review lineage ${lineage} is already bound to a different review binding`);
    }
  }
}

/** Read the broker-owned owner record (undefined ⇒ no usable record). */
export function readLineageOwner(
  ctx: Pick<OpContext, "config">,
  projectId: string,
  lineage: string,
): LineageOwnerRecord | undefined {
  return readOwnerRecord(join(lineagesDir(ctx, projectId), assertLineage(lineage) + OWNER_SUFFIX));
}

/** Record a lineage as external-lens. Idempotent. */
export function markExternalLensLineage(ctx: Pick<OpContext, "config">, projectId: string, lineage: string): void {
  const path = join(lineagesDir(ctx, projectId), assertLineage(lineage));
  try {
    writeFileSync(path, "", { mode: 0o600, flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
}

export function isExternalLensLineage(ctx: Pick<OpContext, "config">, projectId: string, lineage: string): boolean {
  return existsSync(join(lineagesDir(ctx, projectId), assertLineage(lineage)));
}

// ---------------------------------------------------------------------------
// Owner release (lineage-owner-release S4/S5). This walk never calls
// lineagesDir(): that helper creates directories and follows symlinks.
// ---------------------------------------------------------------------------
const RELEASE_LENSES = ["review-risk", "review-resilience", "review-readability", "review-reliability"] as const;
const RELEASED_DIR = "external-lineages-released";
const RELEASED_MODE = 0o700;

export interface LineageReleaseResult {
  released: true;
  lineage: string;
  /** Basename stem of the quarantine entries, never a path. */
  quarantine: string;
}

function releaseRefuse(token: string): never {
  throw new PolicyError(token);
}

/** `<lineage>.<YYYYMMDDTHHMMSSZ>-<8 hex>`: one stem for the whole release. */
function releaseStem(lineage: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return `${lineage}.${stamp}-${randomBytes(4).toString("hex")}`;
}

function assertRealDirectory(path: string): void {
  let info: Stats;
  try {
    info = lstatSync(path);
  } catch {
    releaseRefuse("lineage_release_path_refused");
  }
  if (!info.isDirectory() || info.isSymbolicLink()) releaseRefuse("lineage_release_path_refused");
}

function ownerTargetStat(path: string): Stats {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") releaseRefuse("lineage_release_absent");
    releaseRefuse("lineage_release_path_refused");
  }
}

function realPathOrRefuse(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    releaseRefuse("lineage_release_path_refused");
  }
}

interface ReleaseMove {
  source: string;
  destination: string;
}

/** An optional marker: absent is fine, anything but a regular file is refused. */
function presentRegular(path: string, destination: string, moves: ReleaseMove[]): void {
  let info: Stats;
  try {
    info = lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") releaseRefuse("lineage_release_path_refused");
    return;
  }
  if (!info.isFile() || info.isSymbolicLink()) releaseRefuse("lineage_release_path_refused");
  moves.push({ source: path, destination });
}

/**
 * Move one owner record and its optional external/relay markers into the
 * sibling quarantine. Every path and present file is checked before the first
 * link; links are exclusive (EEXIST refuses) and the owner is unlinked LAST,
 * so any failure before that final unlink leaves the owner record intact.
 * `stem` is a test seam; production callers get a fresh random stem.
 */
export function releaseLineageOwner(
  ctx: Pick<OpContext, "config" | "logger">,
  projectId: string,
  lineage: string,
  reason: string,
  stem: string = releaseStem(lineage),
): LineageReleaseResult {
  const state = ctx.config.stateDir;
  const project = join(state, "advisor", projectId);
  const external = join(project, "external-lineages");
  assertRealDirectory(state);
  assertRealDirectory(join(state, "advisor"));
  assertRealDirectory(project);
  assertRealDirectory(external);

  const owner = join(external, lineage + OWNER_SUFFIX);
  const ownerInfo = ownerTargetStat(owner);
  if (!ownerInfo.isFile() || ownerInfo.isSymbolicLink()) releaseRefuse("lineage_release_path_refused");
  if (realPathOrRefuse(owner) !== join(realPathOrRefuse(external), lineage + OWNER_SUFFIX)) {
    releaseRefuse("lineage_release_path_refused");
  }

  const record = readOwnerRecord(owner);
  if (!record || record.projectId !== projectId) releaseRefuse("lineage_release_unreadable");
  if (record.clone !== undefined) releaseRefuse("lineage_release_clone_bound");

  const released = join(project, RELEASED_DIR);
  let releasedExists = true;
  try {
    const info = lstatSync(released);
    if (!info.isDirectory() || info.isSymbolicLink()) releaseRefuse("lineage_release_path_refused");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") releaseRefuse("lineage_release_path_refused");
    releasedExists = false;
  }
  if (!releasedExists) {
    // The parent is already validated as a real directory, so creation is
    // non-recursive. Wrap both operations: a raw fs error would expose the
    // state path through the socket's internal-error fallback.
    try {
      mkdirSync(released, { mode: RELEASED_MODE });
      chmodSync(released, RELEASED_MODE);
    } catch {
      releaseRefuse("lineage_release_path_refused");
    }
  }

  const moves: ReleaseMove[] = [];
  presentRegular(join(external, lineage), join(released, stem + ".external"), moves);
  const relayed = join(project, "relayed");
  let relayReal = false;
  try {
    const info = lstatSync(relayed);
    if (!info.isDirectory() || info.isSymbolicLink()) releaseRefuse("lineage_release_path_refused");
    relayReal = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") releaseRefuse("lineage_release_path_refused");
  }
  if (relayReal) {
    for (const lens of RELEASE_LENSES) {
      presentRegular(join(relayed, `${lineage}.${lens}`), join(released, `${stem}.relayed.${lens}`), moves);
    }
  }
  // The owner is appended last so its unlink is the final state change.
  moves.push({ source: owner, destination: join(released, stem + OWNER_SUFFIX) });

  for (const move of moves) {
    try {
      linkSync(move.source, move.destination);
    } catch {
      releaseRefuse("lineage_release_path_refused");
    }
  }
  for (const move of moves) {
    try {
      unlinkSync(move.source);
    } catch {
      releaseRefuse("lineage_release_path_refused");
    }
  }

  ctx.logger.log({
    operation: "reviewLineageRelease",
    projectID: projectId,
    result: "ok",
    detail: `${lineage} ${redact(reason)}`,
  });
  return { released: true, lineage, quarantine: stem };
}
