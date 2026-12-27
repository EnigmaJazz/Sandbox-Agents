/**
 * register-project.ts — register a project with the agentic sandbox system.
 *
 * NOT INSTALLED — this is a manual operator tool (delivered at Gate 2 review,
 * runs on the host only). Registration takes effect when the operator runs this
 * script; the script prints the restart commands but performs no service
 * restarts itself.
 *
 * Updates THREE locations idempotently (dedupe by path; skip when present). Every nono profile grant (read, allow_file,
 * .atl, .codegraph, .git) is written to BOTH profiles, opencode-secure.json (V1) and opencode-v2-secure.json (V2):
 *   1. nono/profile/opencode-secure.json         -> filesystem.read entry
 *      plus a filesystem.allow_file entry granting each project's parent-dir
 *      .auto-update-history.json (the auto-update history grant; the file is
 *      seeded when absent — nono grants are inode-bound at sandbox start)
 *   2. $HOME/.config/opencode-sandbox/broker.env -> BROKER_PROJECTS entry
 *   3. scripts/secure-launcher.conf              -> PROJECT_ROOTS entry
 *
 * Per project it also performs idempotent git/gh setup (all steps local-only
 * except --create-remote, which is an explicit opt-in network mutation):
 *   - git init -b main when the directory is not yet a repository
 *   - local git identity (user.name / user.email) derived from gh, only when
 *     no identity is configured; an existing identity is never overridden
 *   - origin remote (git@github.com:<owner>/<basename>.git) when the GitHub
 *     repo already exists
 *   - gh repo create (private by default, --public overrides) followed by
 *     git push -u origin main when the repo has commits
 *
 * Dependency-free (node stdlib only: node:fs, node:os, node:path, node:child_process, node:crypto),
 * so it runs offline with bun; git and gh must exist at runtime for the git
 * steps. Credentials are never printed: gh is used only to derive the login
 * and numeric id, and only the login appears in the summary line.
 *
 * Usage: bun scripts/register-project.ts [--dry-run] [--create-remote] [--public] [--worktree-root] <path> [path...]
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { assertRegisterableProjectPath, realOrSame, REGISTER_PROJECT_SHELL_UNSAFE_RE } from "../broker/src/validation.ts";

const HOME = process.env.HOME ?? "";
const PROFILE_PATH = join(
  import.meta.dir,
  "..",
  "nono",
  "profile",
  "opencode-secure.json",
);
const V2_PROFILE_PATH = join(
  import.meta.dir,
  "..",
  "nono",
  "profile",
  "opencode-v2-secure.json",
);
const LAUNCHER_PATH = join(
  import.meta.dir,
  "..",
  "scripts",
  "secure-launcher.conf",
);
const BROKER_ENV_PATH = join(HOME, ".config", "opencode-sandbox", "broker.env");
const REPO_ROOT = join(import.meta.dir, "..");
/** S4-3q: the tracked repository files a registration writes, relative to REPO_ROOT. */
export const REGISTRATION_TRACKED_FILES = [
  "nono/profile/opencode-secure.json",
  "nono/profile/opencode-v2-secure.json",
  "scripts/secure-launcher.conf",
] as const;

export interface RecordedWrite {
  readonly sha256: string;
  readonly bytes: Buffer;
}
export type RecordedWrites = ReadonlyMap<string, RecordedWrite>;

/** S4-3q r4: the exact bytes of each tracked file at the moment this process wrote it. */
const writtenTracked = new Map<string, RecordedWrite>();

/** Record the bytes a tracked write is about to put on disk. The last write of a shared file wins. */
function noteTrackedWrite(file: string, content: string): void {
  const absolute = resolve(file);
  for (const f of REGISTRATION_TRACKED_FILES) {
    if (absolute === join(REPO_ROOT, f)) {
      const bytes = Buffer.from(content, "utf8");
      writtenTracked.set(f, {
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes,
      });
      return;
    }
  }
}

const FLAGS = new Set(["--dry-run", "--create-remote", "--public", "--worktree-root"]);
const DRY_RUN = process.argv.includes("--dry-run");
const WORKTREE_ROOT = process.argv.includes("--worktree-root");
const CREATE_REMOTE = process.argv.includes("--create-remote");
const PUBLIC_REPO = process.argv.includes("--public");
const TARGETS = [
  ...new Set(process.argv.slice(2).filter((a) => !FLAGS.has(a))),
];

// Broker PROJECT_ID_RE: /^[a-z][a-z0-9._-]{0,63}$/
const PROJECT_ID_RE = /^[a-z][a-z0-9._-]{0,63}$/;

type LocationStatus = "added" | "already registered" | "skipped";

type GitStatus = "ok" | "init" | "failed" | "would init" | "n/a (worktree root)";
type IdentityStatus =
  | "existing"
  | "skipped"
  | `set ${string}`
  | `would set ${string}`;
type OriginStatus = "exists" | "added" | "none" | "would add";
type GhRemoteStatus = "exists" | "created" | "skipped" | "would create";

interface Report {
  path: string;
  id: string;
  profile: LocationStatus | string;
  autoUpdate: LocationStatus | string;
  skillRegistry: LocationStatus | string;
  projectGit: string;
  codegraph: LocationStatus | string;
  brokerEnv: LocationStatus | string;
  launcher: LocationStatus | string;
  git: GitStatus;
  identity: IdentityStatus;
  origin: OriginStatus;
  ghRemote: GhRemoteStatus;
  warnings: string[];
}

function isUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(root + "/");
}

/** Why `path` may not be registered (filesystem root, $HOME itself, credential or system roots), or null. */
function bannedReason(path: string, home: string): string | null {
  if (path === "/" || path === home) {
    return `refusing to register the filesystem root or $HOME itself: ${path}`;
  }
  const banned = [
    join(home, ".ssh"),
    join(home, ".config"),
    join(home, ".local"),
    join(home, ".cache"),
    join(home, ".gnupg"),
    join(home, ".aws"),
    join(home, ".kube"),
    "/etc",
    "/usr",
    "/var",
    "/tmp",
  ];
  for (const root of banned) {
    if (isUnder(path, root) || isUnder(path, realOrSame(root))) {
      return `refusing to register a path under ${root}: ${path}`;
    }
  }
  return null;
}

function validateProject(path: string): string | null {
  if (!isAbsolute(path)) return `not an absolute path: ${path}`;
  if (!existsSync(path)) return `does not exist: ${path}`;
  if (!statSync(path).isDirectory()) return `not a directory: ${path}`;
  // /mnt is not in the banned list, so any existing directory there is
  // accepted (e.g. /mnt/ai_storage/kinver-hub/proxy). A directory without a
  // .git is fine too: git init runs during registration.
  return bannedReason(path, HOME);
}

// --- worktree-root mode (D36) -------------------------------------------------

export interface WorktreeTarget {
  root: string;
  project: string;
}

/** Split `<root>/<project>` into the root that is registered and the project folder that is created.
 *  The project name follows the broker's project-id rule; the root obeys the same bans as any project. */
export function planWorktreeTarget(
  target: string,
  home: string = HOME,
): WorktreeTarget | { error: string } {
  if (!isAbsolute(target)) return { error: `not an absolute path: ${target}` };
  const project = basename(target);
  const root = dirname(target);
  if (!PROJECT_ID_RE.test(project)) {
    return { error: `project folder name must match ${PROJECT_ID_RE}: ${project}` };
  }
  const banned = bannedReason(root, home) ?? bannedReason(target, home);
  if (banned !== null) return { error: banned };
  return { root, project };
}

/** Resolve a root through its nearest existing directory without creating missing path segments. */
export function canonicalRootForRegistration(root: string): string {
  let ancestor = resolve(root);
  const missingSegments: string[] = [];
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) {
      throw new Error(`no existing ancestor for worktree root: ${root}`);
    }
    missingSegments.unshift(basename(ancestor));
    ancestor = parent;
  }
  const canonicalAncestor = realpathSync(ancestor);
  if (!statSync(canonicalAncestor).isDirectory()) {
    throw new Error(`worktree root ancestor is not a directory: ${canonicalAncestor}`);
  }
  return join(canonicalAncestor, ...missingSegments);
}

export type ResolvedWorktreeTarget = WorktreeTarget & { canonicalRoot: string };

/** Validate the canonical worktree root and project path before any directory is created. */
export function resolveWorktreeTarget(
  target: string,
  home: string = HOME,
): ResolvedWorktreeTarget | { error: string } {
  const plan = planWorktreeTarget(target, home);
  if ("error" in plan) return plan;

  let canonicalRoot: string;
  try {
    canonicalRoot = canonicalRootForRegistration(plan.root);
  } catch (error) {
    return { error: (error as Error).message };
  }
  const canonicalTarget = join(canonicalRoot, plan.project);
  if (REGISTER_PROJECT_SHELL_UNSAFE_RE.test(canonicalRoot)) {
    return { error: `the worktree root must not contain shell-active characters: ${canonicalRoot}` };
  }
  const banned = bannedReason(canonicalRoot, home) ?? bannedReason(canonicalTarget, home);
  if (banned !== null) return { error: banned };

  let targetIsSymlink = false;
  try {
    targetIsSymlink = lstatSync(target).isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return { error: (error as Error).message };
    }
  }
  if (targetIsSymlink) {
    let resolvedTarget: string;
    try {
      resolvedTarget = realpathSync(target);
    } catch (error) {
      return { error: (error as Error).message };
    }
    const symlinkBan = bannedReason(resolvedTarget, home);
    if (symlinkBan !== null) return { error: symlinkBan };
    if (!isUnder(resolvedTarget, canonicalRoot) || resolvedTarget === canonicalRoot) {
      return { error: `${target} resolves outside the worktree root (symlink): ${resolvedTarget}` };
    }
  }

  return { ...plan, canonicalRoot };
}

export function worktreeFlagConflict(
  worktreeRoot: boolean,
  createRemote: boolean,
  publicRepo: boolean,
): string | null {
  if (worktreeRoot && (createRemote || publicRepo)) {
    return "--worktree-root cannot be combined with --create-remote or --public";
  }
  return null;
}

/** Create `<root>/<project>`; never creates anything inside the root besides the project folder. */
export function ensureWorktreeProjectDir(
  plan: WorktreeTarget,
  dryRun: boolean,
): "created" | "exists" | "would create" {
  const dir = join(plan.root, plan.project);
  if (existsSync(dir)) {
    const canonicalRoot = realpathSync(plan.root);
    const canonicalDir = realpathSync(dir);
    if (!isUnder(canonicalDir, canonicalRoot) || canonicalDir === canonicalRoot) {
      throw new Error(`${dir} resolves outside the worktree root (symlink): ${canonicalDir}`);
    }
    return "exists";
  }
  if (dryRun) return "would create";
  mkdirSync(dir, { recursive: true });
  return "created";
}

function deriveProjectId(path: string, used: Set<string>): string {
  const base = basename(path)
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "");
  if (PROJECT_ID_RE.test(base) && !used.has(base)) {
    used.add(base);
    return base;
  }
  let n = 1;
  while (used.has(`project-${n}`)) n++;
  used.add(`project-${n}`);
  return `project-${n}`;
}

function atomicWrite(file: string, content: string, mode?: number): void {
  noteTrackedWrite(file, content);
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, content, mode === undefined ? undefined : { mode });
  if (mode !== undefined) chmodSync(tmp, mode);
  renameSync(tmp, file);
}

// --- location 1: nono profile -------------------------------------------------

interface Profile {
  filesystem?: { read?: string[]; allow_file?: string[]; allow?: string[] };
}

export function updateProfile(
  path: string,
  profilePath: string = PROFILE_PATH,
  dryRun: boolean = DRY_RUN,
): LocationStatus | string {
  let profile: Profile;
  try {
    profile = JSON.parse(readFileSync(profilePath, "utf8")) as Profile;
  } catch {
    return "skipped (profile is not valid JSON)";
  }
  const read = profile.filesystem?.read;
  if (!Array.isArray(read)) return "skipped (profile has no filesystem.read)";
  if (read.includes(path)) return "already registered";
  if (!dryRun) {
    read.push(path);
    atomicWrite(profilePath, JSON.stringify(profile, null, 2) + "\n");
  }
  return "added";
}

// --- location 1b: nono profile allow_file (auto-update history grant) ---------

/** Grant the auto-update history file that lives in each project's parent
 *  directory: parent = dirname(path), historyFile = parent/.auto-update-history.json.
 *  The array is created when absent; entries are deduped by path.
 *
 *  nono file grants are inode-bound at sandbox start: a grant for a file that
 *  does not exist yet cannot bind, so the auto-update plugin's first write
 *  would still fail with EACCES. The history file is therefore also created
 *  (seed content {"entries":[]}) when absent, except in --dry-run. */
export function updateAutoUpdateGrant(
  path: string,
  profilePath: string = PROFILE_PATH,
  dryRun: boolean = DRY_RUN,
): LocationStatus | string {
  let profile: Profile;
  try {
    profile = JSON.parse(readFileSync(profilePath, "utf8")) as Profile;
  } catch {
    return "skipped (profile is not valid JSON)";
  }
  const historyFile = join(dirname(path), ".auto-update-history.json");
  let filesystem = profile.filesystem;
  if (filesystem === undefined) {
    filesystem = {};
    profile.filesystem = filesystem;
  }
  const allowFile = filesystem.allow_file;
  let grantStatus: string;
  if (!Array.isArray(allowFile)) {
    if (dryRun) {
      grantStatus = `would add ${historyFile}`;
    } else {
      filesystem.allow_file = [historyFile];
      atomicWrite(profilePath, JSON.stringify(profile, null, 2) + "\n");
      grantStatus = "added";
    }
  } else if (allowFile.includes(historyFile)) {
    grantStatus = "skipped";
  } else if (dryRun) {
    grantStatus = `would add ${historyFile}`;
  } else {
    allowFile.push(historyFile);
    atomicWrite(profilePath, JSON.stringify(profile, null, 2) + "\n");
    grantStatus = "added";
  }
  // nono file grants are inode-bound at sandbox start: a grant for a file
  // that does not exist yet cannot bind, so the auto-update plugin's first
  // write would still fail with EACCES. The file must physically exist.
  if (existsSync(historyFile)) {
    return `${grantStatus}; exists`;
  }
  if (dryRun) {
    return `${grantStatus}; would create ${historyFile}`;
  }
  mkdirSync(dirname(historyFile), { recursive: true });
  writeFileSync(historyFile, '{"entries":[]}\n', { mode: 0o644 });
  return `${grantStatus}; created`;
}
export function updateSkillRegistryGrant(
  path: string,
  profilePath: string = PROFILE_PATH,
  dryRun: boolean = DRY_RUN,
): LocationStatus | string {
  const atlDir = join(path, ".atl");
  const result = appendAllowGrant(profilePath, toProfilePath(atlDir), dryRun);
  if (!result.ok) return result.status;
  if (existsSync(atlDir)) return result.status;
  if (dryRun) return `${result.status}; would create ${atlDir}`;
  mkdirSync(atlDir, { recursive: true });
  return `${result.status}; created`;
}
// --- location 1c: nono profile allow (.codegraph + .git grants) ---------------

/** `$HOME`-relative form used by the nono profile; absolute elsewhere. */
function toProfilePath(path: string): string {
  return path.startsWith(HOME + "/") ? `$HOME${path.slice(HOME.length)}` : path;
}

interface AppendResult {
  ok: boolean;
  status: string;
}

/** Append `dirAllow` to `filesystem.allow` idempotently, mirroring the
 *  `.atl` grant writer. `ok` is false when the profile is unreadable, so
 *  callers must not create directories. */
function appendAllowGrant(
  profilePath: string,
  dirAllow: string,
  dryRun: boolean,
): AppendResult {
  let profile: Profile;
  try {
    profile = JSON.parse(readFileSync(profilePath, "utf8")) as Profile;
  } catch {
    return { ok: false, status: "skipped (profile is not valid JSON)" };
  }
  let filesystem = profile.filesystem;
  if (filesystem === undefined) {
    filesystem = {};
    profile.filesystem = filesystem;
  }
  const allow = filesystem.allow;
  let grantStatus: string;
  if (!Array.isArray(allow)) {
    if (dryRun) {
      grantStatus = `would add ${dirAllow}`;
    } else {
      filesystem.allow = [dirAllow];
      atomicWrite(profilePath, JSON.stringify(profile, null, 2) + "\n");
      grantStatus = "added";
    }
  } else if (allow.includes(dirAllow)) {
    grantStatus = "already registered";
  } else if (dryRun) {
    grantStatus = `would add ${dirAllow}`;
  } else {
    allow.push(dirAllow);
    atomicWrite(profilePath, JSON.stringify(profile, null, 2) + "\n");
    grantStatus = "added";
  }
  return { ok: true, status: grantStatus };
}

/** T2 / docs/TODO.md item 27: create + grant `<project>/.codegraph` read-write,
 *  mirroring the `.atl` helper. Directory creation is required because nono
 *  binds grants to paths that exist at sandbox start and cannot create
 *  `.codegraph` itself. Idempotent. */
export function updateCodegraphGrant(
  path: string,
  profilePath: string = PROFILE_PATH,
  dryRun: boolean = DRY_RUN,
): LocationStatus | string {
  const codegraphDir = join(path, ".codegraph");
  const result = appendAllowGrant(
    profilePath,
    toProfilePath(codegraphDir),
    dryRun,
  );
  if (!result.ok) return result.status;
  if (existsSync(codegraphDir)) return result.status;
  if (dryRun) return `${result.status}; would create ${codegraphDir}`;
  mkdirSync(codegraphDir, { recursive: true });
  return `${result.status}; created`;
}

export interface GitGrantResult {
  status: string;
  warning: string | null;
}

/** T1: grant `<project>/.git` read-write in `filesystem.allow`, idempotently.
 *
 *  This grant is deliberately broader than the `.atl`/`.codegraph` metadata
 *  grants: `.git` is refs, index, and history, not a tool cache. The native
 *  reviewer transport resolves the opaque repository-context binding only
 *  through Git's registered sibling worktrees and keeps all authority,
 *  materialization, and capture operations on that root
 *  (`review_opencode_transport.go:328-334`).
 *
 *  `.git` is NEVER created here: a synthesized `.git` would be a broken Git
 *  directory. `setupGit` runs `git init -b main` before the profile writers, so
 *  it normally exists; when it does not, the grant is skipped with a warning
 *  because nono binds grants to paths that exist at sandbox start. */
export function updateProjectGitGrant(
  path: string,
  profilePath: string = PROFILE_PATH,
  dryRun: boolean = DRY_RUN,
): GitGrantResult {
  const gitDir = join(path, ".git");
  if (!existsSync(gitDir)) {
    return {
      status: "skipped (no .git directory)",
      warning:
        `no .git directory at ${gitDir}; the .git grant was skipped ` +
        `(nono binds grants to paths that exist at sandbox start)`,
    };
  }
  const result = appendAllowGrant(profilePath, toProfilePath(gitDir), dryRun);
  return { status: result.status, warning: null };
}
// --- location 2: live broker env ----------------------------------------------

function existingBrokerEnvEntries(): { id: string; path: string }[] {
  const entries: { id: string; path: string }[] = [];
  if (!HOME || !existsSync(BROKER_ENV_PATH)) return entries;
  try {
    const match = readFileSync(BROKER_ENV_PATH, "utf8").match(
      /^BROKER_PROJECTS=(.*)$/m,
    );
    if (!match) return entries;
    let body = match[1].trim();
    if (body.length >= 2 && body.startsWith("'") && body.endsWith("'"))
      body = body.slice(1, -1);
    else if (body.length >= 2 && body.startsWith('"') && body.endsWith('"'))
      body = body.slice(1, -1);
    const parsed = JSON.parse(body);
    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        if (typeof entry?.id === "string")
          entries.push({ id: entry.id, path: entry.path });
      }
    }
  } catch {
    // unreadable/unparseable env: entries stay empty, derivation falls back safely
  }
  return entries;
}

function updateBrokerEnv(path: string, id: string): LocationStatus | string {
  if (!HOME) return "skipped (HOME unset)";
  if (!existsSync(BROKER_ENV_PATH))
    return "skipped (broker.env missing; not created)";
  const raw = readFileSync(BROKER_ENV_PATH, "utf8");
  const match = raw.match(/^BROKER_PROJECTS=(.*)$/m);
  if (!match) return "skipped (no BROKER_PROJECTS line found)";
  let quote: string | null = null;
  let body = match[1].trim();
  if (body.length >= 2 && body.startsWith("'") && body.endsWith("'")) {
    quote = "'";
    body = body.slice(1, -1);
  } else if (body.length >= 2 && body.startsWith('"') && body.endsWith('"')) {
    quote = '"';
    body = body.slice(1, -1);
  }
  let projects: { id: string; path: string }[];
  try {
    const parsed = JSON.parse(body);
    if (!Array.isArray(parsed))
      return "skipped (BROKER_PROJECTS is not a JSON array)";
    projects = parsed;
  } catch {
    return "skipped (BROKER_PROJECTS is not valid JSON)";
  }
  if (projects.some((p) => p.path === path)) return "already registered";
  if (!DRY_RUN) {
    projects.push({ id, path });
    const json = JSON.stringify(projects);
    const line =
      quote === null
        ? `BROKER_PROJECTS=${json}`
        : `BROKER_PROJECTS=${quote}${json}${quote}`;
    const next = raw.replace(/^BROKER_PROJECTS=.*$/m, line);
    const mode = statSync(BROKER_ENV_PATH).mode & 0o777;
    atomicWrite(BROKER_ENV_PATH, next, mode);
  }
  return "added";
}

// --- location 3: launcher conf -------------------------------------------------

function updateLauncher(path: string): LocationStatus | string {
  const lines = readFileSync(LAUNCHER_PATH, "utf8").split("\n");
  const start = lines.findIndex((l) => /^PROJECT_ROOTS=\(/.test(l.trim()));
  if (start === -1) return "skipped (no PROJECT_ROOTS=( array found)";
  let end = -1;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].trim() === ")") {
      end = i;
      break;
    }
  }
  if (end === -1) return "skipped (unterminated PROJECT_ROOTS array)";
  const tokens = lines
    .slice(start + 1, end)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"))
    .map((l) => l.replace(/^['"]|['"]$/g, ""));
  if (tokens.includes(path)) return "already registered";
  if (!DRY_RUN) {
    lines.splice(end, 0, `  "${path}"`);
    atomicWrite(LAUNCHER_PATH, lines.join("\n"));
  }
  return "added";
}

// --- git/gh setup -------------------------------------------------------------

interface ExecResult {
  ok: boolean;
  stdout: string;
}

/** Run a command as an argv vector (never a shell string). Non-zero exit or a
 *  missing binary is a soft failure; stderr is captured and never echoed, so
 *  credentials can never leak into the terminal. */
/** S4-3q r1: the lock that serializes a whole registration, from the pre-state read through the commit. */
export const REGISTRATION_LOCK_PATH = join(HOME, ".local", "state", "opencode-sandbox", "register-project.lock");

/**
 * Take the registration lock with O_EXCL; never wait. Returns a release function, or an error string when another
 * registration holds it (or a crashed one left it: the owner removes the file after checking no registration runs).
 */
export function acquireRegistrationLock(lockPath: string = REGISTRATION_LOCK_PATH): (() => void) | string {
  try {
    mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
    const fd = openSync(lockPath, "wx", 0o600);
    closeSync(fd);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "EEXIST"
      ? `another registration holds ${lockPath}; if none is running, remove that file and run again`
      : `cannot create the registration lock ${lockPath} (${code ?? "error"})`;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try { unlinkSync(lockPath); } catch { /* already gone */ }
  };
}

/** S4-3q: the tracked registration files that differ from HEAD (porcelain status), or null when git fails. */
export function dirtyRegistrationFiles(repo: string, files: readonly string[] = REGISTRATION_TRACKED_FILES): string[] | null {
  const r = execOk("git", ["-C", repo, "status", "--porcelain", "--", ...files], repo);
  if (!r.ok) return null;
  return r.stdout.split("\n").filter((l) => l.length > 3).map((l) => l.slice(3));
}

/** S4-3q r4: snapshot each tracked file's current bytes. For tests only; production records bytes at write time. */
export function recordTrackedContent(
  repo: string,
  files: readonly string[] = REGISTRATION_TRACKED_FILES,
): Map<string, RecordedWrite> {
  const recorded = new Map<string, RecordedWrite>();
  for (const file of files) {
    try {
      const bytes = readFileSync(join(repo, file));
      recorded.set(file, {
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes,
      });
    } catch {
      // An unreadable file has no record, so commitRegistration will refuse to commit it.
    }
  }
  return recorded;
}

/**
 * S4-3q r4: build the commit from recorded bytes with git plumbing only. No working-tree
 * content is read for a blob, so a later owner edit cannot enter this commit.
 */
export function commitRecordedWrites(
  repo: string,
  recorded: RecordedWrites,
  names: readonly string[],
  files: readonly string[] = REGISTRATION_TRACKED_FILES,
): string {
  const changed = dirtyRegistrationFiles(repo, files);
  if (changed === null) return "not committed (git status failed after registration)";
  if (changed.length === 0) return "nothing to commit";

  const old = execOk("git", ["-C", repo, "rev-parse", "HEAD"], repo);
  if (!old.ok) return "not committed (git rev-parse HEAD failed)";
  const oldOid = old.stdout.trim();

  const blobs = new Map<string, string>();
  for (const path of changed) {
    const entry = recorded.get(path);
    if (entry === undefined) return `not committed (no recorded content for ${path})`;
    const blob = execOk(
      "git",
      ["-C", repo, "hash-object", "-w", "--stdin", "--no-filters"],
      repo,
      60_000,
      { input: entry.bytes },
    );
    if (!blob.ok) return `not committed (git hash-object failed for ${path})`;
    blobs.set(path, blob.stdout.trim());
  }

  const tmp = mkdtempSync(join(tmpdir(), "s43q-index-"));
  try {
    const indexFile = join(tmp, "index");
    const env = { ...process.env, GIT_INDEX_FILE: indexFile };

    const readTree = execOk("git", ["-C", repo, "read-tree", oldOid], repo, 60_000, { env });
    if (!readTree.ok) return "not committed (git read-tree failed)";

    for (const [path, oid] of blobs) {
      const updated = execOk(
        "git",
        ["-C", repo, "update-index", "--add", "--cacheinfo", "100644", oid, path],
        repo,
        60_000,
        { env },
      );
      if (!updated.ok) return `not committed (git update-index failed for ${path})`;
    }

    const written = execOk("git", ["-C", repo, "write-tree"], repo, 60_000, { env });
    if (!written.ok) return "not committed (git write-tree failed)";
    const treeOid = written.stdout.trim();

    const message = `chore(nono): register ${names.join(", ")}`;
    const created = execOk(
      "git",
      ["-C", repo, "commit-tree", treeOid, "-p", oldOid, "-m", message],
      repo,
    );
    if (!created.ok) return "not committed (git commit-tree failed)";
    const newOid = created.stdout.trim();

    // Compare-and-swap: refuse when another writer moved HEAD since the read.
    const moved = execOk("git", ["-C", repo, "update-ref", "HEAD", newOid, oldOid], repo);
    if (!moved.ok) return "not committed (HEAD moved during the commit)";

    // Bring only the committed paths in line in the owner's real index. The commit has
    // already landed, so a failed index sync is reported, not treated as a refusal.
    const reset = execOk("git", ["-C", repo, "reset", "-q", "HEAD", "--", ...changed], repo);
    const head = execOk("git", ["-C", repo, "rev-parse", "--short", "HEAD"], repo);
    return `committed ${head.ok ? head.stdout.trim() : "?"}: ${changed.join(", ")}${reset.ok ? "" : " (index not synced)"}`;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * S4-3q (owner decision 13/12/26): commit the tracked registration files, so a registration never leaves the
 * repository dirty and the reviewer manifest drift is visible in history. Only these files are committed,
 * never other staged work. A file that was already dirty before the registration is not committed.
 */
export function commitRegistration(
  repo: string,
  preDirty: readonly string[] | null,
  recorded: RecordedWrites,
  names: readonly string[],
  files: readonly string[] = REGISTRATION_TRACKED_FILES,
): string {
  if (preDirty === null) return "not committed (git status failed before registration)";
  if (preDirty.length > 0) return `not committed (already uncommitted before registration: ${preDirty.join(", ")})`;
  const changed = dirtyRegistrationFiles(repo, files);
  if (changed === null) return "not committed (git status failed after registration)";
  if (changed.length === 0) return "nothing to commit";
  const drifted: string[] = [];
  for (const [file, entry] of recorded) {
    try {
      const now = createHash("sha256").update(readFileSync(join(repo, file))).digest("hex");
      if (now !== entry.sha256) drifted.push(file);
    } catch {
      drifted.push(file);
    }
  }
  if (drifted.length > 0)
    return `not committed (changed by another writer during registration: ${drifted.join(", ")})`;
  return commitRecordedWrites(repo, recorded, names, files);
}

/** S4-3q r2: quote a path for a POSIX shell copy/paste line. This text is never executed by this script. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** S4-3q r4: operator-facing line that rebuilds the reviewer manifest after a launcher change. */
export function reviewerInstallStep(repoRoot: string): string {
  const installer = shellQuote(join(resolve(repoRoot), "scripts", "install-user-files-v2"));
  const notice =
    "reviewer installer failed; the reviewer manifest is stale, so " +
    "secure-opencode-v2-reviewer.service stays stopped; fix the cause above, " +
    "then rerun the install command on this line before the || echo fallback, " +
    "then run the reviewer start command printed below";
  return `systemctl --user stop secure-opencode-v2-reviewer.service; ${installer} --mode reviewer --apply || echo "${notice}"`;
}

function execOk(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs = 60_000,
  options: { input?: Buffer; env?: NodeJS.ProcessEnv } = {},
): ExecResult {
  try {
    const stdout = execFileSync(cmd, args, {
      cwd,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: timeoutMs,
      input: options.input,
      env: options.env,
    });
    return { ok: true, stdout };
  } catch {
    return { ok: false, stdout: "" };
  }
}

/** Read-only gh identity lookup; null when gh is not authed or the lookup
 *  fails (the caller skips silently with a warning). */
function ghUser(project: string): { login: string; id: string } | null {
  const login = execOk("gh", ["api", "user", "--jq", ".login"], project);
  if (!login.ok) return null;
  const id = execOk("gh", ["api", "user", "--jq", ".id"], project);
  if (!id.ok) return null;
  const l = login.stdout.trim();
  const i = id.stdout.trim();
  if (l === "" || i === "") return null;
  return { login: l, id: i };
}

interface GitPlan {
  git: GitStatus;
  identity: IdentityStatus;
  origin: OriginStatus;
  ghRemote: GhRemoteStatus;
  warnings: string[];
  ghError: string | null;
}

function setupGit(
  project: string,
  createRemote: boolean,
  publicRepo: boolean,
): GitPlan {
  const plan: GitPlan = {
    git: "ok",
    identity: "existing",
    origin: "exists",
    ghRemote: "skipped",
    warnings: [],
    ghError: null,
  };
  const base = basename(project);
  const user = ghUser(project);

  // 1. init when the directory is not yet a repository
  if (!existsSync(join(project, ".git"))) {
    if (DRY_RUN) {
      plan.git = "would init";
    } else {
      const init = execOk("git", ["init", "-b", "main"], project);
      plan.git = init.ok ? "init" : "failed";
      if (!init.ok) plan.warnings.push(`git init failed for ${base}`);
    }
  }

  // 2. local identity from gh, only when none is configured
  const hasName = execOk("git", ["config", "--get", "user.name"], project);
  if (hasName.ok) {
    plan.identity = "existing";
  } else if (user === null) {
    plan.identity = "skipped";
    plan.warnings.push("skipped identity (gh not authed)");
  } else if (DRY_RUN) {
    plan.identity = `would set ${user.login}`;
  } else {
    const setName = execOk(
      "git",
      ["config", "--local", "user.name", user.login],
      project,
    );
    const setEmail = execOk(
      "git",
      [
        "config",
        "--local",
        "user.email",
        `${user.id}+${user.login}@users.noreply.github.com`,
      ],
      project,
    );
    if (setName.ok && setEmail.ok) plan.identity = `set ${user.login}`;
    else {
      plan.identity = "skipped";
      plan.warnings.push(`failed to set git identity for ${base}`);
    }
  }

  // 3. origin remote when the GitHub repo already exists
  const hasOrigin = execOk("git", ["remote", "get-url", "origin"], project);
  if (hasOrigin.ok) {
    plan.origin = "exists";
  } else if (user === null) {
    plan.origin = "none";
    plan.warnings.push("skipped origin check (gh not authed)");
  } else {
    const repoExists = execOk(
      "gh",
      ["repo", "view", `${user.login}/${base}`, "--json", "urlWithOwner"],
      project,
    );
    if (!repoExists.ok) {
      plan.origin = "none";
    } else if (DRY_RUN) {
      plan.origin = "would add";
    } else {
      const add = execOk(
        "git",
        ["remote", "add", "origin", `git@github.com:${user.login}/${base}.git`],
        project,
      );
      plan.origin = add.ok ? "added" : "none";
      if (!add.ok) plan.warnings.push(`failed to add origin for ${base}`);
    }
  }

  // 4. gh remote creation — explicit opt-in, network mutation
  if (!createRemote) return plan;
  const authed = execOk("gh", ["auth", "status"], project);
  if (!authed.ok) {
    plan.ghRemote = "skipped";
    plan.ghError =
      "--create-remote requires gh authentication (run gh auth login)";
    return plan;
  }
  if (user === null) {
    plan.ghRemote = "skipped";
    plan.ghError = `could not determine gh login for ${base}; --create-remote skipped`;
    return plan;
  }
  const repoExists = execOk(
    "gh",
    ["repo", "view", `${user.login}/${base}`, "--json", "urlWithOwner"],
    project,
  );
  if (repoExists.ok) {
    plan.ghRemote = "exists";
    return plan;
  }
  if (DRY_RUN) {
    plan.ghRemote = "would create";
    return plan;
  }
  const visibility = publicRepo ? "--public" : "--private";
  const created = execOk(
    "gh",
    [
      "repo",
      "create",
      base,
      visibility,
      `--source=${project}`,
      "--remote=origin",
    ],
    project,
    120_000,
  );
  if (!created.ok) {
    plan.ghRemote = "skipped";
    plan.warnings.push(`gh repo create failed for ${base}`);
    return plan;
  }
  plan.ghRemote = "created";
  const hasHead = execOk("git", ["rev-parse", "--verify", "HEAD"], project);
  if (hasHead.ok) {
    const pushed = execOk(
      "git",
      ["push", "-u", "origin", "main"],
      project,
      300_000,
    );
    if (!pushed.ok)
      plan.warnings.push(
        `git push -u origin main failed for ${base} (remote was created)`,
      );
  }
  return plan;
}

// --- main ---------------------------------------------------------------------

// The CLI entry point is guarded by `import.meta.main` so importing this
// module (for the exported profile-grant helpers) never registers a project,
// prints a usage error, or exits the host process.
if (import.meta.main) {
  if (TARGETS.length === 0) {
    console.error(
      "usage: bun scripts/register-project.ts [--dry-run] [--create-remote] [--public] [--worktree-root] <path> [path...]",
    );
    process.exit(2);
  }

  const flagConflict = worktreeFlagConflict(WORKTREE_ROOT, CREATE_REMOTE, PUBLIC_REPO);
  if (flagConflict !== null) {
    console.error(`error: ${flagConflict}`);
    process.exit(2);
  }

  if (PUBLIC_REPO && !CREATE_REMOTE) {
    console.error("warning: --public has no effect without --create-remote");
  }

  const brokerEntries = existingBrokerEnvEntries();
  const usedIds = new Set(brokerEntries.map((e) => e.id));
  const reports: Report[] = [];
  let failed = false;

  // S4-3q r1: serialize the whole registration through the commit, so a concurrent registration can never write
  // into, or commit, files that this run owns. A dry run writes nothing and takes no lock.
  let releaseLock: () => void = () => {};
  if (!DRY_RUN) {
    const lock = acquireRegistrationLock();
    if (typeof lock === "string") {
      console.error(`error: ${lock}`);
      process.exit(1);
    }
    releaseLock = lock;
    process.on("exit", releaseLock);
  }
  const preDirty = DRY_RUN ? [] : dirtyRegistrationFiles(REPO_ROOT);
  const registeredRoots = new Set<string>();
  for (const target of TARGETS) {
    let path = target;
    if (WORKTREE_ROOT) {
      // D36: create <root>/<project>/ and register the ROOT once. No git init, .atl, .codegraph or remote.
      const plan = resolveWorktreeTarget(target);
      if ("error" in plan) {
        console.error(`error: ${plan.error}`);
        failed = true;
        continue;
      }
      // The parent of the root must already exist; only the root and the project folder are created.
      if (!existsSync(dirname(plan.canonicalRoot))) {
        console.error(`error: the parent of the worktree root does not exist: ${dirname(plan.canonicalRoot)}`);
        failed = true;
        continue;
      }
      let created: string;
      try {
        created = ensureWorktreeProjectDir(
          { root: plan.canonicalRoot, project: plan.project },
          DRY_RUN,
        );
      } catch (e) {
        console.error(`error: ${(e as Error).message}`);
        failed = true;
        continue;
      }
      console.log(`\nworktree folder ${join(plan.canonicalRoot, plan.project)}: ${created}`);
      if (registeredRoots.has(plan.canonicalRoot)) continue;
      registeredRoots.add(plan.canonicalRoot);
      path = plan.canonicalRoot;
    }
    const invalid = DRY_RUN && WORKTREE_ROOT && !existsSync(path) ? null : validateProject(path);
    if (invalid !== null) {
      console.error(`error: ${invalid}`);
      failed = true;
      continue;
    }
    if (!WORKTREE_ROOT) {
      // The same rule as the broker route: the bans apply to the real directory, never only to a link to it, and
      // the launcher conf (sourced shell text) never gets a shell-active character. The real path is registered.
      try {
        path = assertRegisterableProjectPath(path, HOME);
      } catch (e) {
        console.error(`error: ${(e as Error).message}: ${target}`);
        failed = true;
        continue;
      }
    }
    // Reuse the id of an already-registered broker entry (matched by path) so the
    // summary shows the real id instead of a project-N collision fallback.
    const existingEntry = brokerEntries.find((e) => e.path === path);
    const id =
      existingEntry !== undefined
        ? existingEntry.id
        : deriveProjectId(path, usedIds);
    if (WORKTREE_ROOT) {
      reports.push({
        path,
        id,
        git: "n/a (worktree root)",
        identity: "skipped",
        origin: "none",
        ghRemote: "skipped",
        warnings: [],
        profile: `${updateProfile(path)}; V2: ${updateProfile(path, V2_PROFILE_PATH)}`,
        autoUpdate: "skipped (worktree root)",
        skillRegistry: "skipped (worktree root)",
        projectGit: "skipped (worktree root)",
        codegraph: "skipped (worktree root)",
        brokerEnv: updateBrokerEnv(path, id),
        launcher: updateLauncher(path),
      });
      continue;
    }
    const gitPlan = setupGit(path, CREATE_REMOTE, PUBLIC_REPO);
    if (gitPlan.ghError !== null) {
      console.error(`error: ${path}: ${gitPlan.ghError}`);
      failed = true;
    }
    const projectGitGrant = updateProjectGitGrant(path);
    // The V2 profile needs the same grant: the review transport writes a temp dir under .git.
    const projectGitGrantV2 = updateProjectGitGrant(path, V2_PROFILE_PATH);
    const warnings = [...gitPlan.warnings];
    if (projectGitGrant.warning !== null)
      warnings.push(projectGitGrant.warning);
    reports.push({
      path,
      id,
      git: gitPlan.git,
      identity: gitPlan.identity,
      origin: gitPlan.origin,
      ghRemote: gitPlan.ghRemote,
      warnings,
      profile: `${updateProfile(path)}; V2: ${updateProfile(path, V2_PROFILE_PATH)}`,
      autoUpdate: `${updateAutoUpdateGrant(path)}; V2: ${updateAutoUpdateGrant(path, V2_PROFILE_PATH)}`,
      skillRegistry: `${updateSkillRegistryGrant(path)}; V2: ${updateSkillRegistryGrant(path, V2_PROFILE_PATH)}`,
      projectGit: `${projectGitGrant.status}; V2: ${projectGitGrantV2.status}`,
      codegraph: `${updateCodegraphGrant(path)}; V2: ${updateCodegraphGrant(path, V2_PROFILE_PATH)}`,
      brokerEnv: updateBrokerEnv(path, id),
      launcher: updateLauncher(path),
    });
  }

  for (const r of reports) {
    console.log(`\n${r.path}`);
    console.log(`  id: ${r.id}`);
    console.log(`  git:           ${r.git}`);
    console.log(`  identity:      ${r.identity}`);
    console.log(`  origin:        ${r.origin}`);
    console.log(`  gh remote:     ${r.ghRemote}`);
    console.log(`  profile read:  ${r.profile}`);
    console.log(`  auto-update grant: ${r.autoUpdate}`);
    console.log(`  skill registry:    ${r.skillRegistry}`);
    console.log(`  .git grant:        ${r.projectGit}`);
    console.log(`  .codegraph:        ${r.codegraph}`);
    console.log(`  broker env:    ${r.brokerEnv}`);
    console.log(`  launcher root: ${r.launcher}`);
    for (const w of r.warnings) {
      console.error(`  warning: ${w}`);
    }
  }

  const launcherChanged = reports.some((r) => r.launcher === "added");
  if (!DRY_RUN) {
    // The record is taken as the files are written, so the commit uses the exact bytes this run wrote.
    const recorded = new Map(writtenTracked);
    console.log(`\nrepository commit: ${commitRegistration(REPO_ROOT, preDirty, recorded, reports.map((r) => basename(r.path)))}`);
  }
  releaseLock();

  console.log("\nNext steps:");
  if (launcherChanged) {
    // The reviewer manifest pins the digest of scripts/secure-launcher.conf, so the reviewer refuses to start until
    // the manifest is rebuilt. The running reviewer holds the apply lock, so it is stopped first.
    console.log(`  ${reviewerInstallStep(REPO_ROOT)}`);
  }
  console.log(
    "  systemctl --user daemon-reload && systemctl --user restart sandbox-broker.service secure-opencode.service secure-opencode-v2.service",
  );
  if (launcherChanged) {
    // Start after the broker/opencode restart above, and unconditionally: this also restarts the
    // reviewer when the installer failed (the `|| echo` in the install step does not stop this line).
    console.log("  systemctl --user reset-failed secure-opencode-v2-reviewer.service; systemctl --user start secure-opencode-v2-reviewer.service");
  }
  console.log(
    "  Note: openchamber-secure.service needs no restart for project registration.",
  );

  process.exit(failed ? 1 : 0);
}
