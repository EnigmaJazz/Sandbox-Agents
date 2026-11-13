import { accessSync, constants, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawnExec } from "./msb.ts";

/** Directory name used for disposable shared review clones. */
export const REVIEW_CLONE_DIR_NAME = "review-clones";

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const COMMIT_ID = /^[0-9a-f]{40}(?![\s\S])/;
const CHAIN_ID = /^c[0-9a-f]{12}(?![\s\S])/;
const PROJECT_ID = /^[A-Za-z0-9._-]+(?:~[A-Za-z0-9._-]+)*(?![\s\S])/;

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
  const stateRealPath = realpathSync(stateDir);
  if (stateRealPath !== expectedStateDir) fail("stateDir or one of its ancestors is a symbolic link");
  assertNoSymlinkAncestors(stateDir);

  const expectedRoot = join(expectedStateDir, REVIEW_CLONE_DIR_NAME);
  if (options?.projectRoots !== undefined) {
    for (const projectRoot of options.projectRoots) {
      assertAbsolutePath(projectRoot, "project root");
      const canonicalProjectRoot = realpathSync(projectRoot);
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
  return { root, created };
}

function assertNoSymlinkAncestors(path: string): void {
  const absolutePath = resolve(path);
  const parsedRoot = resolve(sep);
  const segments = absolutePath.slice(parsedRoot.length).split(sep).filter(Boolean);
  let current = parsedRoot;
  for (const segment of segments) {
    current = join(current, segment);
    if (lstatSync(current).isSymbolicLink()) fail("stateDir or one of its ancestors is a symbolic link");
  }
}

function isWithin(parent: string, candidate: string): boolean {
  const pathFromParent = relative(parent, candidate);
  return pathFromParent === "" || (pathFromParent !== ".." && !pathFromParent.startsWith(`..${sep}`) && !isAbsolute(pathFromParent));
}

// ---------------------------------------------------------------------------
// Materialisation (P1b): broker-derived shared clone, create-only.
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
    env: { ...REVIEW_CLONE_GIT_ENV },
    envMode: "replace",
  });
};
