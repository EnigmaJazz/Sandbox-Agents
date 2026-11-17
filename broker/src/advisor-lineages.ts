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
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PolicyError } from "./policy.ts";
import type { OpContext } from "./service.ts";
import { ValidationError } from "./validation.ts";

const LINEAGE_RE = /^review-[A-Za-z0-9]{1,64}$/;
const PROJECT_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const OWNER_SCHEMA = "advisor-lineage-owner/v1";
const OWNER_SUFFIX = ".owner";
const OWNER_MAX_BYTES = 4096;
const SESSION_MAX_BYTES = 512;

/** Stable capture-binding refusal codes (tested by name, never by message). */
export const CAPTURE_LINEAGE_UNKNOWN = "capture_lineage_unknown";
export const CAPTURE_LINEAGE_NON_OWNER = "capture_lineage_non_owner";
export const CAPTURE_LINEAGE_MISSING = "capture_lineage_missing";
export const CAPTURE_REVISION_MISSING = "capture_revision_missing";
export const CAPTURE_REVISION_MISMATCH = "capture_revision_mismatch";

export type CaptureBindingCode =
  | typeof CAPTURE_LINEAGE_UNKNOWN
  | typeof CAPTURE_LINEAGE_NON_OWNER
  | typeof CAPTURE_LINEAGE_MISSING
  | typeof CAPTURE_REVISION_MISSING
  | typeof CAPTURE_REVISION_MISMATCH;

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

/** Broker-written owner record; contents are never echoed to a caller. */
export interface LineageOwnerRecord {
  schema: typeof OWNER_SCHEMA;
  sessionID: string;
  agent: string | null;
  projectId: string;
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
    return { schema: OWNER_SCHEMA, sessionID: parsed.sessionID, agent: parsed.agent, projectId: parsed.projectId };
  } catch {
    return undefined;
  }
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
): void {
  const ownerSession = assertOwnerSession(sessionID);
  const path = join(lineagesDir(ctx, projectId), assertLineage(lineage) + OWNER_SUFFIX);
  const body = JSON.stringify({
    schema: OWNER_SCHEMA,
    sessionID: ownerSession,
    agent: agent ?? null,
    projectId,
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
