/**
 * P1e t2 correction (F1): positive owner authorization for the owner-only
 * advance-consent operations (reviewConsentRecord/List/Revoke).
 *
 * The previous enforcement refused a caller only when a session RECORD existed,
 * so any socket client that chose a session id the store had never seen passed.
 * Absence of a record is not proof of ownership. This module replaces it with a
 * broker-provisioned credential:
 *
 * - The broker creates <stateDir>/owner-credential at startup: 32 random bytes,
 *   file mode exactly 0600, one literal file name directly under the state
 *   directory, so the path can never land under <stateDir>/review-clones. That
 *   clone directory is the ONLY state-dir path the installed nono profile grants
 *   to the confined OpenCode process, and the confined process uses that same
 *   allowlist, so an agent process cannot read the secret. Sandbox workers have
 *   no host mount at all. A symlink, a non-regular file, or any mode other than
 *   0600 is refused rather than repaired (mirrors the review-clone mode checks).
 * - F4: the location is checked against every root the confined agent can
 *   ALREADY read, not just review-clones. A RELOCATED stateDir could otherwise
 *   place the credential in a project root, an S6 external read root or the
 *   review-clone root, and mode 0600 does not exclude a same-UID agent. The
 *   broker therefore refuses to provision OR read the credential when the
 *   canonical stateDir equals or lies inside any of those roots
 *   (OWNER_CREDENTIAL_EXPOSED, naming the offending root). The roots come from
 *   the broker's own BrokerConfig — the S6 external read roots, every registered
 *   project root and reviewCloneRoot(stateDir) — which config.ts registers when
 *   it builds the trusted configuration.
 * - A request proves ownership with `timestamp.hmac`, where the HMAC-SHA256 tag
 *   covers the operation, its authorizing fields (project directory, label list
 *   in request order, note) AND the timestamp itself. A captured proof therefore
 *   cannot authorize a different operation, project, label set or note, and it
 *   cannot be renewed by swapping in a current timestamp (F3: the timestamp is
 *   inside the signed preimage, so signer and verifier cannot drift).
 * - The timestamp must be within OWNER_PROOF_WINDOW_MS of the broker clock and
 *   the tag comparison is constant time (timingSafeEqual).
 * - The binding prefix carries the version of the signed preimage. v1 signed the
 *   timestamp OUTSIDE the HMAC; v2 authenticates it. A v1 proof is therefore
 *   never accepted by a v2 broker, and vice versa.
 * - The secret and the proof are never logged, never returned to a caller and
 *   never included in an error message.
 *
 * Parked follow-up (recorded, deliberately NOT fixed here):
 * - Replay (MEDIUM): a captured proof for the same payload replays inside the
 *   120 s window; replaying a reviewConsentRecord after a revoke re-arms consent
 *   for that window. The bounded window is the accepted mitigation for now.
 *
 * The three consent operations authorize ONLY by this proof: they never read the
 * session store, so a stale sandboxctl session record is irrelevant, and the
 * transport keeps them out of the session-touch path (server.ts).
 *
 * Q145 precedent, recorded and deliberately NOT changed here:
 * `buildForceReleaseUnexportedOp` (service.ts) still relies on the same
 * absence-based shape — the target session must exist, the operation is absent
 * from every agent tool inventory and sandboxctl demands a TTY plus a typed
 * session id. That remains a known gap outside this correction's scope.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { PolicyError } from "./policy.ts";
import type { ConsentCandidate } from "./types.ts";

/** Literal single-component name; it is not — and cannot be — under review-clones. */
export const OWNER_CREDENTIAL_FILE_NAME = "owner-credential";
/** Raw secret length in bytes (never hex-encoded on disk). */
export const OWNER_CREDENTIAL_BYTES = 32;
/** Bounded freshness window for one request proof. */
export const OWNER_PROOF_WINDOW_MS = 120_000;
/**
 * Signed-preimage version. v2 keeps the wire format `timestamp.tag` but
 * authenticates the timestamp, so a v1 proof can never be renewed (F3).
 *
 * v3 (Q162) appends the optional host candidate as a 7th preimage element, so a
 * proof issued for one candidate cannot authorize another — including the same
 * 40 characters under the other kind, or the candidate-less legacy shape. A
 * 6-element preimage can never be confused with a 7-element one, and the kind
 * lives INSIDE the serialized object, so no field boundary shifts. The bump is
 * unconditional and accepted: broker and CLI ship as one artifact in this repo,
 * and a pre-bump proof fails closed (the 120 s window makes that harmless).
 */
const OWNER_PROOF_PREFIX = "opencode-sandbox-owner-proof-v3";
const OWNER_CREDENTIAL_MODE = 0o600;
const PROOF_RE = /^([0-9]{1,15})\.([0-9a-f]{64})$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Roots the confined agent can read; the broker's BrokerConfig is their only authority. */
export interface OwnerCredentialAgentRoots {
  /** S6 explicit external read roots (BrokerConfig.approvedExternalReadRoots). */
  approvedExternalReadRoots: readonly string[];
  /** Registered project roots (BrokerConfig.projects[].path). */
  projectRoots: readonly string[];
  /** The review-clone root the installed nono profile grants (reviewCloneRoot(stateDir)). */
  reviewCloneRoot: string;
}

/**
 * The roots each configured state directory may not sit inside, registered by
 * config.ts when it builds the trusted BrokerConfig. Keyed by canonical state
 * directory so several configurations in one process cannot shadow each other.
 * A state directory no configuration names carries no broker credential, so it
 * has no roots to compare against; the owner's `sandboxctl` signing path builds
 * no BrokerConfig, and the broker refuses to provision an exposed location in
 * the first place.
 */
const agentReadableRootsByStateDir = new Map<string, readonly string[]>();

/** Register the roots of one configuration; called by config.ts, never by a caller. */
export function registerOwnerCredentialAgentRoots(
  stateDir: string,
  roots: OwnerCredentialAgentRoots,
): void {
  agentReadableRootsByStateDir.set(canonicalPath(stateDir), [
    roots.reviewCloneRoot,
    ...roots.projectRoots,
    ...roots.approvedExternalReadRoots,
  ]);
}

/** The fields a proof is bound to; the broker rebuilds them from the request payload. */
export interface OwnerProofFields {
  projectDir: string;
  /** Label list in request order: a different set or order changes the tag. */
  labels: readonly string[];
  note: string;
  /**
   * Q162: the canonical VALIDATED candidate object (commit or branch selector),
   * bound into the preimage as the 7th element ONLY when present — see
   * ownerProofBinding below. The broker builds it from the validated payload and
   * never from the raw request bytes. It is never normalized: the whole array is
   * JSON-serialized, so the key order INSIDE this object is part of the signed
   * bytes.
   */
  candidate?: ConsentCandidate;
  /**
   * S1: the owner's explicit per-label budget. Appended to the preimage as the
   * LAST element, as a string, ONLY when supplied. Absent means no element is
   * added, so legacy six- and candidate seven-element vectors stay identical.
   */
  maxReviews?: number;
  /** Q201: the permitted paths. Appended LAST as `{paths}`, only when supplied. */
  paths?: readonly string[];
}

/** The broker state directory sandboxctl must read the credential from (mirrors config.ts). */
export function resolveBrokerStateDir(): string {
  return resolve(
    process.env.BROKER_STATE_DIR ?? join(homedir(), ".local", "state", "opencode-sandbox"),
  );
}

/** Canonical credential path: exactly one file-name component under the state dir. */
export function ownerCredentialPath(stateDir: string): string {
  if (
    typeof stateDir !== "string" ||
    stateDir.length === 0 ||
    !isAbsolute(stateDir) ||
    CONTROL_CHARS.test(stateDir)
  ) {
    throw new PolicyError(
      "owner credential state directory must be a non-empty absolute path (OWNER_CREDENTIAL_STATE_DIR)",
    );
  }
  return join(resolve(stateDir), OWNER_CREDENTIAL_FILE_NAME);
}

/**
 * Canonicalize a path for containment comparison: realpath resolves every
 * symlinked ancestor, and a not-yet-created tail is appended lexically, so a
 * state directory about to be created is compared at its final location.
 */
function canonicalPath(path: string): string {
  const absolute = resolve(path);
  const missing: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const existing = realpathSync(current);
      return missing.length === 0 ? existing : join(existing, ...missing);
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

/** True when `candidate` is `root` or lies inside it, on path-segment boundaries. */
function isAtOrBelow(root: string, candidate: string): boolean {
  const relativePath = relative(root, candidate);
  return (
    relativePath === "" ||
    (relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath))
  );
}

/**
 * F4: the credential may only live where the confined agent cannot read it. A
 * state directory that IS or LIES INSIDE an agent-readable root is refused; both
 * sides are canonicalized (realpath) and compared on path-segment boundaries,
 * never as a bare string prefix. The refusal names the offending root, never the
 * secret.
 */
function assertStateDirOutsideAgentRoots(stateRoot: string): void {
  const canonicalState = canonicalPath(stateRoot);
  const roots = agentReadableRootsByStateDir.get(canonicalState);
  if (roots === undefined) return;
  for (const root of roots) {
    const canonicalRoot = canonicalPath(root);
    if (isAtOrBelow(canonicalRoot, canonicalState)) {
      throw new PolicyError(
        `broker state directory ${canonicalState} is inside an agent-readable root ${canonicalRoot} (OWNER_CREDENTIAL_EXPOSED)`,
      );
    }
  }
}

/**
 * Read and validate the broker's owner credential, or refuse with a typed
 * PolicyError. An agent-readable state directory is refused before the file is
 * inspected (F4); a symlink, a non-regular file, a mode other than 0600 and an
 * unexpected length all fail closed; nothing is repaired. R3: the credential
 * path is compared canonical-to-canonical (F4's canonicalPath contract), so a
 * state directory behind a symlinked ANCESTOR is supported, while the credential
 * FILE itself must still be a regular, non-symlinked file.
 */
export function readOwnerCredential(stateDir: string): Buffer {
  const path = ownerCredentialPath(stateDir);
  const stateRoot = resolve(stateDir);
  assertStateDirOutsideAgentRoots(stateRoot);
  // The C3 ruling stands at the state directory ITSELF; only ANCESTORS may be links.
  assertStateDirNotSymlink(stateRoot);
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(path);
  } catch {
    throw new PolicyError(
      "owner credential is not provisioned; start the broker once so it provisions it (OWNER_CREDENTIAL_MISSING)",
    );
  }
  if (info.isSymbolicLink()) {
    throw new PolicyError("owner credential is a symbolic link; refusing (OWNER_CREDENTIAL_SYMLINK)");
  }
  if (!info.isFile()) {
    throw new PolicyError("owner credential is not a regular file; refusing (OWNER_CREDENTIAL_NOT_FILE)");
  }
  if ((info.mode & 0o777) !== OWNER_CREDENTIAL_MODE) {
    throw new PolicyError(
      `owner credential has an unsafe mode: observed mode 0o${(info.mode & 0o777).toString(8)}; expected 0o600; run 'chmod 600 ${path}' or remove it and restart the broker to re-provision (OWNER_CREDENTIAL_MODE)`,
    );
  }
  // R3: canonical-to-canonical comparison. realpath resolves every symlinked
  // ANCESTOR (a supported layout), so requiring it to equal the lexical path
  // wrongly aborted startup; the canonical credential must instead sit at its
  // canonical state-dir location. A symlinked FILE was refused above.
  const canonicalState = canonicalPath(stateRoot);
  let canonical: string;
  try {
    canonical = realpathSync(path);
  } catch {
    throw new PolicyError("owner credential cannot be inspected (OWNER_CREDENTIAL_UNREADABLE)");
  }
  if (canonical !== join(canonicalState, OWNER_CREDENTIAL_FILE_NAME)) {
    throw new PolicyError("owner credential does not resolve to its canonical path (OWNER_CREDENTIAL_CANONICAL)");
  }
  let secret: Buffer;
  try {
    secret = readFileSync(path);
  } catch {
    throw new PolicyError("owner credential cannot be read (OWNER_CREDENTIAL_UNREADABLE)");
  }
  if (secret.length !== OWNER_CREDENTIAL_BYTES) {
    throw new PolicyError(
      `owner credential has an unexpected length; remove ${path} and restart the broker to re-provision it (OWNER_CREDENTIAL_INVALID)`,
    );
  }
  return secret;
}

/**
 * Best-effort directory fsync so a published credential survives a crash. This
 * is durability only, never a policy decision: the credential is already linked.
 */
function fsyncDirectory(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Some filesystems refuse directory fsync; the link itself already holds.
  }
}

/**
 * Broker startup provisioning: create the credential crash-safely when it is
 * ABSENT, then always re-validate it. An existing entry is never re-provisioned:
 * a healthy restart creates no temp file, so a full disk or exhausted inodes
 * cannot turn a valid restart into OWNER_CREDENTIAL_WRITE. R4: when the entry is
 * absent, the secret goes to a 0600 temp file in the SAME directory, is fsync'd,
 * then published with an EXCLUSIVE hard link, so an interrupted run leaves
 * either the complete credential or a temp file the read path never accepts —
 * never a short or wrongly-moded credential in place. A pre-existing unsafe
 * credential is refused with a typed repair error naming the file, never trusted
 * and never silently rotated. A state directory inside an agent-readable root is
 * refused (F4) before anything is created.
 */
export function ensureOwnerCredential(stateDir: string): { path: string; created: boolean } {
  const path = ownerCredentialPath(stateDir);
  const stateRoot = resolve(stateDir);
  // F4: refuse BEFORE creating anything. A not-yet-existing state directory is
  // canonicalized through its existing ancestors, so a relocated or symlinked
  // location inside an agent-readable root is refused up front.
  assertStateDirOutsideAgentRoots(stateRoot);
  try {
    mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  } catch {
    throw new PolicyError("cannot create the broker state directory (OWNER_CREDENTIAL_STATE_DIR)");
  }
  assertStateDirNotSymlink(stateRoot);
  // F4: re-check now that the directory exists and realpath resolves it fully.
  assertStateDirOutsideAgentRoots(stateRoot);
  // Owner-authorized 2026-11-17 (verbatim "Yes"): probe the credential BEFORE any
  // temp-file work. An entry that already exists is validated below and never
  // re-provisioned, so a healthy restart needs no new file. Only a genuine ENOENT
  // provisions; an entry we could not inspect is left to validation (which refuses
  // a symlink, a non-regular file or an unsafe mode with its typed error) rather
  // than being created over.
  let credentialAbsent = false;
  try {
    lstatSync(path);
  } catch (error) {
    credentialAbsent = (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  if (!credentialAbsent) {
    readOwnerCredential(stateRoot);
    return { path, created: false };
  }
  // The temp name can never be mistaken for the credential: the read path only
  // ever opens the exact `${OWNER_CREDENTIAL_FILE_NAME}` entry.
  const tempPath = join(
    stateRoot,
    `${OWNER_CREDENTIAL_FILE_NAME}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  let created = false;
  try {
    const fd = openSync(tempPath, "wx", OWNER_CREDENTIAL_MODE);
    try {
      writeFileSync(fd, randomBytes(OWNER_CREDENTIAL_BYTES));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Umask can only narrow the mode; make exactly 0600 explicit before publishing.
    chmodSync(tempPath, OWNER_CREDENTIAL_MODE);
    try {
      // link(2) is atomic and EXCLUSIVE: EEXIST means a credential already exists,
      // which is then validated below instead of being overwritten.
      linkSync(tempPath, path);
      created = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw new PolicyError("cannot provision the owner credential (OWNER_CREDENTIAL_WRITE)");
      }
    }
  } catch (error) {
    if (error instanceof PolicyError) throw error;
    throw new PolicyError("cannot provision the owner credential (OWNER_CREDENTIAL_WRITE)");
  } finally {
    try {
      unlinkSync(tempPath);
    } catch {
      // Already linked under the credential name, or never created at all.
    }
  }
  if (created) fsyncDirectory(stateRoot);
  readOwnerCredential(stateRoot);
  return { path, created };
}

/** A symlinked broker state directory is unsupported (the review-clone C3 ruling). */
function assertStateDirNotSymlink(stateRoot: string): void {
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(stateRoot);
  } catch {
    throw new PolicyError("owner credential state directory cannot be inspected (OWNER_CREDENTIAL_STATE_DIR)");
  }
  if (info.isSymbolicLink()) {
    throw new PolicyError(
      `a symlinked broker state directory is unsupported: ${stateRoot} (OWNER_CREDENTIAL_STATE_DIR)`,
    );
  }
  if (!info.isDirectory()) {
    throw new PolicyError("owner credential state directory is not a directory (OWNER_CREDENTIAL_STATE_DIR)");
  }
}

/**
 * Unambiguous binding string: JSON escaping makes field boundaries explicit. The
 * issued-at timestamp is part of the signed message (F3), and both the signer and
 * the verifier build this string from the SAME timestamp value in the proof.
 *
 * Q162: the candidate is appended as a 7th element ONLY when the statement names
 * one, so a legacy 6-element preimage keeps verifying and can never collide with
 * a candidate-bearing one. S1: an explicit budget is appended LAST, after the
 * candidate, ONLY when supplied, so absent-budget vectors keep their exact bytes.
 */
function ownerProofBinding(operation: string, fields: OwnerProofFields, issuedAt: number): string {
  const bound = [OWNER_PROOF_PREFIX, operation, fields.projectDir, fields.labels, fields.note, issuedAt];
  if (fields.candidate !== undefined) bound.push(fields.candidate);
  if (fields.maxReviews !== undefined) bound.push(String(fields.maxReviews));
  if (fields.paths !== undefined) bound.push({ paths: fields.paths });
  return JSON.stringify(bound);
}

/** Build a proof (`timestamp.hmac`) for one operation and payload. */
export function buildOwnerProof(
  secret: Buffer,
  operation: string,
  fields: OwnerProofFields,
  now: Date = new Date(),
): string {
  const issuedAt = now.getTime();
  const tag = createHmac("sha256", secret)
    .update(ownerProofBinding(operation, fields, issuedAt))
    .digest("hex");
  return `${issuedAt}.${tag}`;
}

/**
 * Verify a request proof for one operation and payload. Every refusal is a typed
 * PolicyError whose message carries a stable code, never the secret or the proof.
 * The parsed timestamp is fed back into the binding, so renewing it invalidates
 * the tag instead of extending the proof's life (F3).
 */
export function assertOwnerProof(
  stateDir: string,
  operation: string,
  fields: OwnerProofFields,
  proof: unknown,
  now: Date = new Date(),
): void {
  if (typeof proof !== "string" || proof.length === 0) {
    throw new PolicyError(
      "review consent requires the owner proof issued by sandboxctl (OWNER_PROOF_REQUIRED)",
    );
  }
  const match = PROOF_RE.exec(proof);
  if (!match) {
    throw new PolicyError("owner proof is malformed (OWNER_PROOF_INVALID)");
  }
  const issuedAt = Number(match[1]);
  if (!Number.isFinite(issuedAt) || Math.abs(now.getTime() - issuedAt) > OWNER_PROOF_WINDOW_MS) {
    throw new PolicyError(
      `owner proof is outside the ${OWNER_PROOF_WINDOW_MS} ms window (OWNER_PROOF_STALE)`,
    );
  }
  const secret = readOwnerCredential(stateDir);
  const expected = createHmac("sha256", secret)
    .update(ownerProofBinding(operation, fields, issuedAt))
    .digest();
  const provided = Buffer.from(match[2] as string, "hex");
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    throw new PolicyError(
      "owner proof does not authorize this operation and payload (OWNER_PROOF_INVALID)",
    );
  }
}
