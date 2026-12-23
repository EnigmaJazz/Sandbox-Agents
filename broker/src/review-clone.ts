import { accessSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { GitGuardError, assertRepositoryLocalConfigSafe } from "./gitguard.ts";
import { spawnExec } from "./msb.ts";
import { findProject } from "./validation.ts";

/** Directory name used for disposable shared review clones. */
export const REVIEW_CLONE_DIR_NAME = "review-clones";

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const COMMIT_ID = /^[0-9a-f]{40}(?![\s\S])/;
const DETACHED_HEAD = /^[0-9a-f]{40}\n?(?![\s\S])/;
const CHAIN_ID = /^c[0-9a-f]{12}(?![\s\S])/;
const PROJECT_ID = /^[A-Za-z0-9._-]+(?:~[A-Za-z0-9._-]+)*(?![\s\S])/;
/** Default and hard upper bound for one Git leg's timeout (SPEC-POST-N1). */
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;

function fail(message: string): never {
  throw new Error(`review-clone: ${message}`);
}

function assertAbsolutePath(path: string, name: string, rejectParentSegments = false): void {
  if (typeof path !== "string" || path.length === 0 || !isAbsolute(path) || CONTROL_CHARACTERS.test(path)) {
    fail(`${name} must be a non-empty absolute path without control characters`);
  }
  if (rejectParentSegments && path.split(sep).includes("..")) {
    fail(`${name} must not contain a '..' segment`);
  }
}

/** Build the review-clone root below an existing broker state directory. */
export function reviewCloneRoot(stateDir: string): string {
  assertAbsolutePath(stateDir, "stateDir", true);
  return join(stateDir, REVIEW_CLONE_DIR_NAME);
}

/** Build a contained path for one project, chain stage, and attempt. */
export function reviewClonePathFor(
  stateDir: string,
  projectID: string,
  chainID: string,
  stage: number,
  attempt: number,
): string {
  const root = reviewCloneRoot(stateDir);
  if (!PROJECT_ID.test(projectID) || projectID.split("~").some((part) => part === "." || part === "..")) {
    fail("projectID is invalid");
  }
  if (!CHAIN_ID.test(chainID)) fail("chainID is invalid");
  if (!Number.isSafeInteger(stage) || stage <= 0) fail("stage must be a positive safe integer");
  if (!Number.isSafeInteger(attempt) || attempt <= 0) fail("attempt must be a positive safe integer");

  const result = join(root, projectID, chainID, `stage-${stage}.${attempt}`);
  const canonicalRoot = resolve(root);
  const canonicalResult = resolve(result);
  const relativePath = relative(canonicalRoot, canonicalResult);
  if (relativePath === "" || relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    fail("composed path escapes review clone root");
  }
  return result;
}

/** The parsed identity of one canonical review clone path. */
export interface ReviewCloneIdentity {
  /** Absolute review-clone root the path was derived under. */
  root: string;
  /** Absolute canonical clone path. */
  path: string;
  projectID: string;
  chainID: string;
  n: number;
  attempt: number;
}

/**
 * Q204: the V2 server can write a clone, so the broker checks its Git metadata before each use. False when:
 * - `.git` is not a real directory, or not a repository that Git accepts (Git would read a parent or another repository).
 *   Git needs `objects`, `refs` and a valid `HEAD`; the broker makes each clone with a detached `HEAD`;
 * - `.git/commondir` exists (Git would read the config and refs of another repository; a clone never has one);
 * - the local config has a key that can start a command, or cannot be read.
 */
export function hasSafeCloneMetadata(clonePath: string): boolean {
  try {
    const gitDir = join(clonePath, ".git");
    if (!lstatSync(gitDir).isDirectory()) return false;
    if (lstatSync(join(gitDir, "commondir"), { throwIfNoEntry: false }) !== undefined) return false;
    for (const name of ["objects", "refs"]) {
      if (!lstatSync(join(gitDir, name)).isDirectory()) return false;
      accessSync(join(gitDir, name), constants.X_OK); // the same test as Git
    }
    if (!lstatSync(join(gitDir, "HEAD")).isFile() || !DETACHED_HEAD.test(readFileSync(join(gitDir, "HEAD"), "utf8"))) return false;
    assertRepositoryLocalConfigSafe(clonePath, REVIEW_CLONE_GIT_ENV);
    return true;
  } catch {
    return false;
  }
}

/**
 * Parse a canonical clone path back into its derived identity. Returns
 * `undefined` for ANY path that is not exactly the canonical
 * `reviewClonePathFor` result of its own components (non-canonical spelling,
 * symlink, `.`/`..`/`//`/trailing slash, wrong depth, malformed stage
 * component, foreign project or chain shape), and for a clone whose Git
 * metadata is not safe to use on the host (Q204). Callers MUST treat `undefined`
 * as a refusal: this function never falls back to an ordinary project root.
 *
 * Dormant until S0-b wires the staged-START resolver into the START op.
 */
export function parseReviewClonePath(cloneRoot: string, candidate: string): ReviewCloneIdentity | undefined {
  if (typeof candidate !== "string" || candidate.length === 0 || !isAbsolute(candidate) || CONTROL_CHARACTERS.test(candidate)) return undefined;
  if (candidate.split(sep).includes("..")) return undefined;
  let root: string;
  try {
    root = resolve(cloneRoot);
  } catch {
    return undefined;
  }
  if (basename(root) !== REVIEW_CLONE_DIR_NAME) return undefined;
  let canonical: string;
  try {
    canonical = realpathSync(candidate);
  } catch {
    return undefined;
  }
  if (canonical !== candidate || !isWithin(root, canonical)) return undefined;
  const parts = relative(root, canonical).split(sep);
  if (parts.length !== 3) return undefined;
  const stage = /^stage-([1-9][0-9]*)\.([1-9][0-9]*)$/.exec(parts[2]!);
  if (!stage) return undefined;
  const n = Number(stage[1]);
  const attempt = Number(stage[2]);
  let expected: string;
  try {
    expected = reviewClonePathFor(dirname(root), parts[0]!, parts[1]!, n, attempt);
  } catch {
    return undefined;
  }
  if (expected !== candidate || !hasSafeCloneMetadata(canonical)) return undefined;
  return { root, path: candidate, projectID: parts[0]!, chainID: parts[1]!, n, attempt };
}

/** Build argv for a shared clone without checking out its default branch. */
export function buildSharedCloneArgv(input: { source: string; target: string }): string[] {
  assertAbsolutePath(input.source, "source");
  assertAbsolutePath(input.target, "target");
  return ["git", "clone", "--shared", "--no-checkout", "--", input.source, input.target];
}

/** Build argv for checking out a full commit id in detached mode. */
export function buildDetachCheckoutArgv(sha: string): string[] {
  if (!isFullCommitId(sha)) fail("sha must be a 40-character lowercase commit id");
  return ["git", "checkout", "--detach", sha];
}

/** Return whether a value is a full lowercase Git commit id. */
export function isFullCommitId(value: unknown): value is string {
  return typeof value === "string" && COMMIT_ID.test(value);
}

/** Create and verify the private clone root without modifying an existing directory. */
export function ensureReviewCloneRoot(
  stateDir: string,
  options?: { projectRoots?: readonly string[] },
): { root: string; created: boolean } {
  const root = reviewCloneRoot(stateDir);
  const expectedStateDir = resolve(stateDir);
  // C3 owner ruling: a symlinked broker state folder is UNSUPPORTED (kept as a
  // refusal, never silently followed). The ancestry walk runs FIRST so the refusal
  // always names the offending path; a missing stateDir therefore keeps its raw
  // ENOENT class, because the walk's lstat fails before any synthetic message.
  // Refuse-before-create is an invariant: no ancestry check may move after a mkdir.
  assertNoSymlinkAncestors(stateDir);
  const stateRealPath = realpathSync(stateDir);
  if (stateRealPath !== expectedStateDir) {
    // The walk above already ruled out a symlinked ancestor, so this branch is a
    // canonical-path mismatch (alias/bind mount). It still names the path and keeps
    // the "symbolic link" phrase so existing matchers stay valid.
    fail(`a symlinked broker state folder is unsupported: ${stateDir} does not resolve to its own canonical path (symbolic link)`);
  }

  const expectedRoot = join(expectedStateDir, REVIEW_CLONE_DIR_NAME);
  if (options?.projectRoots !== undefined) {
    for (const projectRoot of options.projectRoots) {
      assertAbsolutePath(projectRoot, "project root");
      const canonicalProjectRoot = existingRealPath(resolve(projectRoot));
      if (isWithin(canonicalProjectRoot, expectedRoot)) fail("review clone root is inside a configured project root");
    }
  }

  let created = false;
  try {
    const existing = lstatSync(root);
    if (existing.isSymbolicLink()) fail("review clone root is a symbolic link");
    if (!existing.isDirectory()) fail("review clone root exists and is not a directory");
    if ((existing.mode & 0o777) !== 0o700) {
      fail(`review clone root has unsafe mode: observed mode 0o${(existing.mode & 0o777).toString(8)}`);
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      mkdirSync(root, { mode: 0o700, recursive: false });
      created = true;
    } else {
      throw error;
    }
  }

  // The whole post-mkdir window is guarded: this is the only place inside one call
  // where a refusal can fire AFTER a creation (C3 leak path). The `created` flag is
  // therefore not discarded: a root THIS call created is removed best-effort before
  // the original refusal is rethrown, while a pre-existing root is never touched and
  // a cleanup failure never masks the refusal (P2).
  try {
    const actualRoot = realpathSync(root);
    if (actualRoot !== expectedRoot) fail("review clone root does not resolve to its expected canonical path");
    assertNoSymlinkAncestors(stateDir);
    const rootInfo = lstatSync(root);
    if (rootInfo.isSymbolicLink()) fail("review clone root is a symbolic link");
    if (!rootInfo.isDirectory()) fail("review clone root is not a directory");
    // Check the created directory itself; its ancestors are already covered by assertNoSymlinkAncestors.
    if ((rootInfo.mode & 0o777) !== 0o700) {
      fail(`review clone root has unsafe mode: observed mode 0o${(rootInfo.mode & 0o777).toString(8)}`);
    }
  } catch (error) {
    if (created) removeCreatedReviewCloneRoot(stateDir, root);
    throw error;
  }
  return { root, created };
}

/**
 * A configured project whose folder was removed (for example a deleted worktree) must not stop the reviews of
 * all other projects. Its nearest folder that exists gives the real path. A dangling link is refused, because a
 * later creation can make it resolve to the clone root. `path` is normalized: with a trailing slash, lstat follows a link.
 */
function existingRealPath(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) throw error;
    return join(existingRealPath(dirname(path)), basename(path));
  }
}

function assertNoSymlinkAncestors(path: string): void {
  const absolutePath = resolve(path);
  const parsedRoot = resolve(sep);
  const segments = absolutePath.slice(parsedRoot.length).split(sep).filter(Boolean);
  let current = parsedRoot;
  for (const segment of segments) {
    current = join(current, segment);
    if (lstatSync(current).isSymbolicLink()) {
      // C3 owner ruling: a symlinked broker state folder is unsupported, and the
      // offending path is always named (never a path-less refusal).
      fail(`a symlinked broker state folder is unsupported: ${current} is a symbolic link`);
    }
  }
}

/**
 * C3: best-effort removal of a review clone ROOT this call created before a
 * post-creation refusal. NON-RECURSIVE by construction (`rmdirSync`, never
 * `rmSync(recursive: true)`): the root is shared infrastructure, so recursive
 * removal could destroy a concurrent same-user attempt's reserved leaf. The
 * checks mirror `removeCreatedReviewClone` (recomputed containment against the
 * state-derived root, directory-not-symlink, exact 0700, canonical realpath);
 * any failure — including ENOTEMPTY — retains the root, and the original
 * refusal still wins because the caller swallows cleanup errors.
 */
function removeCreatedReviewCloneRoot(stateDir: string, root: string): void {
  try {
    const target = resolve(root);
    const expected = join(resolve(stateDir), REVIEW_CLONE_DIR_NAME);
    if (target !== expected) return;
    const info = lstatSync(target);
    if (info.isSymbolicLink() || !info.isDirectory()) return;
    if ((info.mode & 0o777) !== 0o700) return;
    if (realpathSync(target) !== target) return;
    rmdirSync(target);
  } catch {
    // Retain on any failure: this is best-effort cleanup behind a refusal.
  }
}

function isWithin(parent: string, candidate: string): boolean {
  const pathFromParent = relative(parent, candidate);
  return pathFromParent === "" || (pathFromParent !== ".." && !pathFromParent.startsWith(`..${sep}`) && !isAbsolute(pathFromParent));
}

// ---------------------------------------------------------------------------
// Materialisation (P1b): broker-derived shared clone; reused only when verified (S9).
// ---------------------------------------------------------------------------

/** The stage a shared review clone must be materialised for. */
export interface MaterializeReviewCloneInput {
  stateDir: string;
  projectID: string;
  chainID: string;
  stage: number;
  /** Omitted means exactly 1; any other absent/invalid value is refused. */
  attempt?: number;
  baseline: string;
  result: string;
}

/** A materialised clone: absolute path derived only through reviewClonePathFor. */
export interface MaterializedReviewClone {
  path: string;
  source: string;
  baseline: string;
  result: string;
  created: boolean;
}

export type ReviewClonePhase =
  | "validation"
  | "git-unavailable"
  | "guard"
  | "root"
  | "parent"
  | "leaf"
  | "clone"
  | "checkout"
  | "head"
  | "baseline"
  | "postcondition";

/** Typed, output-free failure for one materialisation phase. */
export class ReviewCloneError extends Error {
  readonly code = "review-clone" as const;
  constructor(
    readonly phase: ReviewClonePhase,
    message: string,
  ) {
    super(`review-clone[${phase}]: ${message}`);
    this.name = "ReviewCloneError";
  }
}

export interface ReviewCloneSpawnResult {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  outputTruncated?: boolean;
  stderrTruncated?: boolean;
}

export interface ReviewCloneSpawnOptions {
  cwd: string;
  timeoutMs: number;
  /** The output limit of this call; the default of the spawn applies when it is absent. */
  maxOutputBytes?: number;
}

/** The Git seam used by materialisation (never `ctx.git.spawn`). */
export type ReviewCloneSpawn = (
  argv: string[],
  options: ReviewCloneSpawnOptions,
) => Promise<ReviewCloneSpawnResult>;

export interface MaterializeReviewCloneOptions {
  projects: readonly { id: string; path: string }[];
  spawn?: ReviewCloneSpawn;
  timeoutMs?: number;
}

/** Pinned location of the trusted Git executable (never a caller override). */
export const REVIEW_CLONE_GIT_BINARY = "/usr/bin/git";

/** Replacement environment for every Git leg (no inheritance, no config).
 *
 * INT-POST-7 follow-up (P1c): the ambient launch environment that could still
 * inject HOME/XDG/GIT_* into a future production trigger is P1c's boundary, so
 * no behaviour is added here; this replacement env excludes them today.
 */
export const REVIEW_CLONE_GIT_ENV: Readonly<Record<string, string>> = {
  PATH: "/usr/bin",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

/** Preflight: the pinned executable must exist and be executable. */
export function assertReviewCloneGitAvailable(): void {
  try {
    accessSync(REVIEW_CLONE_GIT_BINARY, constants.X_OK);
  } catch {
    throw new ReviewCloneError("git-unavailable", `trusted git executable is unavailable at ${REVIEW_CLONE_GIT_BINARY}`);
  }
}

/** Production adapter: fixed absolute executable, replacement environment. */
export const reviewCloneGitSpawn: ReviewCloneSpawn = async (argv, options) => {
  if (argv[0] !== "git") {
    throw new ReviewCloneError("validation", "git argv must start with the trusted git executable");
  }
  return spawnExec([REVIEW_CLONE_GIT_BINARY, ...argv.slice(1)], {
    cwd: options.cwd,
    timeoutMs: options.timeoutMs,
    ...(options.maxOutputBytes === undefined ? {} : { maxOutputBytes: options.maxOutputBytes }),
    env: { ...REVIEW_CLONE_GIT_ENV },
    envMode: "replace",
  });
};

/** Materialise a shared clone for a pinned stage. Creates nothing before validation. */
export async function materializeReviewClone(
  input: MaterializeReviewCloneInput,
  options: MaterializeReviewCloneOptions,
): Promise<MaterializedReviewClone> {
  const { stateDir, projectID, chainID, stage, baseline, result } = input;
  // Only an OMITTED attempt means exactly 1 (SPEC-POST-B1): `?? 1` would also
  // default an explicit null to 1, so the distinction is made before validation.
  const attempt = input.attempt === undefined ? 1 : input.attempt;

  // BEFORE effects: pinned identity and the approved source binding.
  if (!Number.isSafeInteger(attempt) || attempt <= 0) {
    throw new ReviewCloneError("validation", "attempt must be a positive safe integer");
  }
  if (!isFullCommitId(baseline) || baseline === ZERO_COMMIT) {
    throw new ReviewCloneError("validation", "baseline must be a full lowercase commit id");
  }
  if (!isFullCommitId(result) || result === ZERO_COMMIT) {
    throw new ReviewCloneError("validation", "result must be a full lowercase commit id");
  }
  const project = findProject(options.projects, projectID);
  if (!project) throw new ReviewCloneError("validation", "project is not in the trusted allowlist");
  let clonePath: string;
  try {
    clonePath = reviewClonePathFor(stateDir, projectID, chainID, stage, attempt);
  } catch {
    throw new ReviewCloneError("validation", "project, chain or stage identity is invalid");
  }
  let source: string;
  try {
    source = realpathSync(project.path);
  } catch {
    throw new ReviewCloneError("validation", "approved source repository does not resolve");
  }
  if (resolve(project.path) !== source || !isAbsolute(source)) {
    throw new ReviewCloneError("validation", "approved source repository is not canonical");
  }
  // INT-POST-6 follow-up (P1c, no behaviour change here): a RELATIVE trusted
  // project path would be made absolute by `realpathSync`/`resolve` above; the
  // trusted config rejects relative paths, so only a malformed trusted config
  // could reach this point, and that input boundary belongs to P1c.

  const spawn = options.spawn ?? reviewCloneGitSpawn;
  if (options.spawn === undefined) assertReviewCloneGitAvailable();
  // BEFORE effects (SPEC-POST-N1): an explicit null must not be defaulted, and a
  // fractional, non-positive or unbounded timeout is refused.
  const timeoutMs = options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new ReviewCloneError(
      "validation",
      `timeoutMs must be a positive integer no greater than ${MAX_TIMEOUT_MS}`,
    );
  }

  // Every failure below keeps the leaf for P1c cleanup/retention; nothing is
  // deleted or retried here. An existing leaf is reused only when it verifies. The clone
  // shares the source object store (--shared), so those source objects must
  // outlive it: retention and alternates lifetime are P1c's decision. Treating
  // the broker-owned 0700 ancestry as trusted is an assumption; the repeated
  // lstat/realpath checks are defence in depth, not race elimination.
  let root: string;
  try {
    // A symlink refusal here is closed at the source: `ensureReviewCloneRoot` removes
    // only a root THAT call created (non-recursively) before rethrowing, and every
    // ancestry check runs before the leaf mkdir, so no reserved leaf of this call can
    // exist yet. Only the shared root is in that window.
    root = ensureReviewCloneRoot(stateDir, { projectRoots: options.projects.map((candidate) => candidate.path) }).root;
  } catch (error) {
    throw new ReviewCloneError("root", error instanceof Error ? error.message : "cannot create the review clone root");
  }
  ensurePrivateDirectory(join(root, projectID), "project");
  ensurePrivateDirectory(join(root, projectID, chainID), "chain");
  try {
    mkdirSync(clonePath, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw new ReviewCloneError("leaf", "cannot reserve the clone path");
    }
    try {
      await verifyReusableClone(clonePath, baseline, result, spawn, timeoutMs);
      verifyReservedLeaf(clonePath); // no async boundary between this check and the adoption
    } catch {
      throw new ReviewCloneError("leaf", "the reserved clone path already exists");
    }
    adoptedClones.add(clonePath);
    return { path: clonePath, source, baseline, result, created: false };
  }
  adoptedClones.delete(clonePath);
  verifyReservedLeaf(clonePath);

  await runGit("clone", buildSharedCloneArgv({ source, target: clonePath }), source, spawn, timeoutMs);
  // Re-label check immediately after clone and BEFORE checkout (SPEC-POST-A1):
  // the winning reservation must still be the canonical 0700 leaf the clone wrote.
  verifyReservedLeaf(clonePath);
  await runGit("checkout", buildDetachCheckoutArgv(result), clonePath, spawn, timeoutMs);
  verifyReservedLeaf(clonePath);

  await verifyPinnedCommits(clonePath, baseline, result, spawn, timeoutMs);
  verifyReservedLeaf(clonePath);
  return { path: clonePath, source, baseline, result, created: true };
}

/**
 * S10: leaves that a later call reused. Their creator must not delete them,
 * also when it settles late. A fresh creation of the leaf clears the entry.
 */
const adoptedClones = new Set<string>();

async function verifyPinnedCommits(
  clonePath: string,
  baseline: string,
  result: string,
  spawn: ReviewCloneSpawn,
  timeoutMs: number,
): Promise<void> {
  const head = await runGit("head", ["git", "rev-parse", "--verify", "HEAD^{commit}"], clonePath, spawn, timeoutMs);
  if (parseVerifiedCommit(head.stdout, "head") !== result) {
    throw new ReviewCloneError("head", "HEAD is not the pinned stage result");
  }
  const resolved = await runGit("baseline", ["git", "rev-parse", "--verify", `${baseline}^{commit}`], clonePath, spawn, timeoutMs);
  if (parseVerifiedCommit(resolved.stdout, "baseline") !== baseline) {
    throw new ReviewCloneError("baseline", "the baseline commit does not resolve to the pinned baseline");
  }
}

/** `ls-files` names each tracked path, so a large project needs more than the default limit. */
const TRACKED_LIST_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/**
 * S9: throw unless an existing leaf is still a faithful clone of the pinned
 * result. Provider state under `.git` is not part of the work tree. Reads only.
 */
async function verifyReusableClone(
  clonePath: string,
  baseline: string,
  result: string,
  spawn: ReviewCloneSpawn,
  timeoutMs: number,
): Promise<void> {
  verifyReservedLeaf(clonePath);
  // Before any Git leg: `status` runs a local clean filter, and the Git guard does not check `status`.
  if (!hasSafeCloneMetadata(clonePath)) throw new ReviewCloneError("leaf", "the clone's git metadata is not safe");
  await verifyPinnedCommits(clonePath, baseline, result, spawn, timeoutMs);
  const read = async (args: string[], maxOutputBytes?: number): Promise<string> =>
    (await runGit("postcondition", ["git", ...args], clonePath, spawn, timeoutMs, maxOutputBytes)).stdout;
  const clean =
    (await read(["rev-parse", "--show-toplevel"])) === `${clonePath}\n` &&
    (await read(["-c", "core.fileMode=true", "status", "--porcelain", "--untracked-files=all", "--ignored", "--ignore-submodules=none"])) === "" &&
    // Any tag but `H` (assume-unchanged, skip-worktree) hides changes from status.
    (await read(["ls-files", "-v", "-z"], TRACKED_LIST_MAX_OUTPUT_BYTES)).split("\0").every((entry) => entry === "" || entry.startsWith("H ")) &&
    // A replace ref makes a pinned commit show other content.
    (await read(["for-each-ref", "refs/replace"])) === "";
  if (!clean) throw new ReviewCloneError("postcondition", "the clone does not match the pinned result");
}

/**
 * P1c-A: delete a clone this broker created after a post-materialisation
 * assessment failure. A path outside the root, a symlink leaf, an unsafe
 * mode or an unset ownership flag refuses and deletes nothing.
 */
export function removeCreatedReviewClone(stateDir: string, clone: { path: string; created: boolean }): boolean {
  if (clone.created !== true || adoptedClones.has(resolve(clone.path))) return false;
  const root = resolve(reviewCloneRoot(stateDir));
  const target = resolve(clone.path);
  const relativePath = relative(root, target);
  const escapes = relativePath === "" || relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath);
  if (escapes) throw new ReviewCloneError("postcondition", "the clone path is outside the review clone root");
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(target);
  } catch {
    return false;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new ReviewCloneError("postcondition", "the clone leaf is a symbolic link or not a directory");
  }
  if ((info.mode & 0o777) !== 0o700) {
    throw new ReviewCloneError("postcondition", "the clone leaf has unsafe mode");
  }
  let canonical: string;
  try {
    canonical = realpathSync(target);
  } catch {
    throw new ReviewCloneError("postcondition", "the clone leaf cannot be inspected");
  }
  if (canonical !== target) throw new ReviewCloneError("postcondition", "the clone leaf does not resolve to its canonical path");
  rmSync(target, { recursive: true, force: false });
  return true;
}

const ZERO_COMMIT = "0".repeat(40);

/** Create or revalidate one private ancestor without changing an existing mode. */
function ensurePrivateDirectory(path: string, label: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw new ReviewCloneError("parent", `cannot create the ${label} directory`);
    }
  }
  assertPrivateDirectory(path, "parent", `the ${label} directory`);
}

/** Re-lstat/realpath demand: directory, no symlink, exact 0700, canonical path. */
function assertPrivateDirectory(path: string, phase: ReviewClonePhase, label: string): void {
  // A vanished or unreadable path is a typed refusal in this phase, never a raw
  // filesystem error escaping without a ReviewCloneError phase.
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(path);
  } catch {
    throw new ReviewCloneError(phase, `${label} cannot be inspected`);
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new ReviewCloneError(phase, `${label} is not a directory`);
  }
  if ((info.mode & 0o777) !== 0o700) {
    throw new ReviewCloneError(phase, `${label} has unsafe mode`);
  }
  let canonical: string;
  try {
    canonical = realpathSync(path);
  } catch {
    throw new ReviewCloneError(phase, `${label} cannot be inspected`);
  }
  if (canonical !== path) {
    throw new ReviewCloneError(phase, `${label} does not resolve to its canonical path`);
  }
}

function verifyReservedLeaf(path: string): void {
  assertPrivateDirectory(path, "postcondition", "the reserved clone leaf");
}

/** Run one hardened Git leg; no raw output ever reaches a caller-facing error. */
async function runGit(
  phase: ReviewClonePhase,
  argv: string[],
  cwd: string,
  spawn: ReviewCloneSpawn,
  timeoutMs: number,
  maxOutputBytes?: number,
): Promise<ReviewCloneSpawnResult> {
  let outcome: ReviewCloneSpawnResult;
  try {
    outcome = await spawn(argv, { cwd, timeoutMs, ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }) });
  } catch (error) {
    // SPEC-POST-B3: a guard refusal is a distinct, typed outcome. The generic
    // catch below must not relabel it as an unspawnable Git binary.
    if (error instanceof GitGuardError) {
      throw new ReviewCloneError("guard", "git guard refused the repository-local configuration");
    }
    throw new ReviewCloneError(phase, "git could not be spawned");
  }
  if (outcome.timedOut) throw new ReviewCloneError(phase, "git timed out");
  if (outcome.outputTruncated === true || outcome.stderrTruncated === true) {
    throw new ReviewCloneError(phase, "git output exceeded its bound");
  }
  if (outcome.status !== 0) {
    throw new ReviewCloneError(phase, `git exited with status ${outcome.status === null ? "null" : String(outcome.status)}`);
  }
  return outcome;
}

/** One optional trailing LF, then a strict full lowercase commit id. */
function parseVerifiedCommit(stdout: string, phase: ReviewClonePhase): string {
  const value = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
  if (!isFullCommitId(value)) throw new ReviewCloneError(phase, "git returned a malformed commit id");
  return value;
}
