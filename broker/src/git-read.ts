/**
 * Read-only host git views (`gitRead`: status, diff, log, show, branches).
 *
 * - Every step is a fixed argv vector; a caller revision is resolved to a commit
 *   id first and never reaches another git command.
 * - `GIT_WORK_TREE` is bound together with `GIT_DIR`: with `GIT_DIR` alone, a
 *   repository-local `core.worktree` makes status and diff read another folder.
 *   A local ignore or attributes file can still be outside the project: it can
 *   change which paths git lists, but its content is never returned.
 * - The content of a secret path (S7 `protectedPaths`) is excluded by git itself,
 *   for the working tree and for old commits. Its name stays visible.
 * - Submodules are ignored: git would otherwise run inside them with their own
 *   configuration, which the repository-local guard does not inspect.
 */
import { assertRepositoryLocalConfigSafe } from "./gitguard.ts";
import { capAndRedactWithFlag, isGitHeadBranchOutput } from "./gitops.ts";
import type { SpawnFn } from "./msb.ts";
import { StateError } from "./state.ts";
import { assertGitPathList, assertMaxBytes, assertNoControlChars, gitDirFor, ValidationError } from "./validation.ts";

export const GIT_READ_VIEWS = ["status", "diff", "log", "show", "branches"] as const;
export type GitReadView = (typeof GIT_READ_VIEWS)[number];

export const GIT_READ_MAX_PATHS = 500;
export const GIT_READ_MAX_COMMITS = 50;
export const GIT_READ_DEFAULT_COMMITS = 20;
export const GIT_READ_MAX_BRANCHES = 200;
export const GIT_READ_MAX_PATCH_BYTES = 64 * 1024;
export const GIT_READ_MAX_MESSAGE_BYTES = 16 * 1024;
export const GIT_READ_MAX_SUBJECT_BYTES = 1024;
const MAX_LIST_BYTES = 8 * 1024 * 1024;
const MAX_PATH_FILTERS = 100;
const SHA_RE = /^[0-9a-f]{40}$/;
/** The empty tree is built into git; it is the base of a root commit. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** Arguments that each view accepts, besides `projectDir` and `view`. */
const VIEW_ARGS: Record<GitReadView, readonly string[]> = {
  status: [],
  diff: ["base", "head", "staged", "paths"],
  log: ["rev", "paths", "limit"],
  show: ["rev", "paths"],
  branches: [],
};

const DIFF_FLAGS: readonly string[] = [
  "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--ignore-submodules=all",
  // `-O/dev/null` cancels a local `diff.orderFile`, which can name a file outside the project.
  "--src-prefix=a/", "--dst-prefix=b/", "-O/dev/null",
];

export interface GitReadOptions {
  projectRoot: string;
  /** S7 secret path patterns; their content is never returned. */
  protectedPatterns: readonly string[];
  spawn: SpawnFn;
}

export interface GitReadFile {
  path: string;
  /** Null for a binary file. */
  added: number | null;
  deleted: number | null;
  /** True when the path is protected, so the patch does not contain it. */
  contentOmitted?: true;
}

type Git = (args: string[], what: string, maxOutputBytes?: number) => Promise<{ stdout: string; truncated: boolean }>;

/** A quoted secret key, as in JSON. The shared redactor sees only `key=value` and `key: value`. */
const QUOTED_SECRET_RE = /((["'])[^"'\n]*(?:token|secret|password|credential|api[_-]?key|authorization)\2\s*:\s*)(["'])(?:\\.|(?!\3)[^\\\n])*\3/gi;

function redactAndCap(text: string, maxBytes?: number) {
  return capAndRedactWithFlag(text.replace(QUOTED_SECRET_RE, "$1$3REDACTED$3"), maxBytes);
}

/** Redact one short value. A value that is too long is refused, not cut silently. */
function clean(text: string): string {
  const result = redactAndCap(text, GIT_READ_MAX_MESSAGE_BYTES);
  if (result.truncated) throw new StateError("cannot read git output: one value is too long");
  return result.text;
}

function assertRevision(value: unknown, name: string): asserts value is string {
  if (typeof value !== "string" || value.length === 0) throw new ValidationError(`${name} must be a non-empty string`);
  assertMaxBytes(value, 255, name);
  assertNoControlChars(value, name);
  if (value.startsWith("-") || value.includes(":")) throw new ValidationError(`${name} must be a commit revision`);
}

function gitRunner(options: GitReadOptions): Git {
  const { projectRoot, spawn } = options;
  const env = {
    GIT_DIR: gitDirFor(projectRoot),
    GIT_WORK_TREE: projectRoot,
    // A read must not write the index or fetch missing objects.
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
  };
  // `status`, `log` and `show` steps are not in the spawn guard's execution set.
  assertRepositoryLocalConfigSafe(projectRoot, env);
  return async (args, what, maxOutputBytes = MAX_LIST_BYTES) => {
    const result = await spawn(["git", ...args], { cwd: projectRoot, env, timeoutMs: 60_000, maxOutputBytes });
    if (result.timedOut) throw new StateError(`${what}: git timed out`);
    if (result.status !== 0) throw new StateError(`${what}: ${redactAndCap(result.stderr).text.trim().slice(0, 500)}`);
    return { stdout: result.stdout, truncated: result.outputTruncated === true };
  };
}

/** A list that git output cut is refused: a partial list would look complete. */
async function gitList(git: Git, args: string[], what: string): Promise<string> {
  const { stdout, truncated } = await git(args, what);
  if (truncated) throw new StateError(`${what}: too much output; use the paths argument`);
  return stdout;
}

async function resolveCommit(git: Git, rev: string): Promise<string> {
  const { stdout } = await git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`], `revision '${clean(rev)}' does not resolve to a commit`);
  const sha = stdout.trim();
  if (!SHA_RE.test(sha)) throw new StateError(`revision '${clean(rev)}' does not resolve to a commit`);
  return sha;
}

const literal = (paths: readonly string[]): string[] => paths.length === 0 ? [":(top)"] : paths.map((path) => `:(top,literal)${path}`);

function parseNumstat(text: string): GitReadFile[] {
  return text.split("\0").filter(Boolean).map((record) => {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(record);
    if (!match) throw new StateError("cannot read git diff: unexpected file list");
    const count = (value: string) => (value === "-" ? null : Number(value));
    return { path: match[3]!, added: count(match[1]!), deleted: count(match[2]!) };
  });
}

/** Changed files plus a bounded patch. `range` holds broker-resolved ids and fixed flags only. */
async function readDiff(git: Git, range: readonly string[], paths: readonly string[], protectedPatterns: readonly string[]) {
  const wanted = literal(paths);
  const allowed = [...wanted, ...protectedPatterns.map((pattern) => `:(top,exclude,glob)${pattern}`)];
  const base = ["diff", ...DIFF_FLAGS];
  const numstat = [...base, "--numstat", "-z", ...range, "--"];
  const all = parseNumstat(await gitList(git, [...numstat, ...wanted], "cannot read git diff"));
  const readable = new Set(parseNumstat(await gitList(git, [...numstat, ...allowed], "cannot read git diff")).map((file) => file.path));
  const raw = await git([...base, "--patch", ...range, "--", ...allowed], "cannot read git diff", 512 * 1024);
  const patch = redactAndCap(raw.stdout, GIT_READ_MAX_PATCH_BYTES);
  return {
    fileCount: all.length,
    files: all.slice(0, GIT_READ_MAX_PATHS).map((file) => ({
      ...file,
      path: clean(file.path),
      ...(readable.has(file.path) ? {} : { contentOmitted: true as const }),
    })),
    filesTruncated: all.length > GIT_READ_MAX_PATHS,
    patch: patch.text,
    patchTruncated: raw.truncated || patch.truncated,
  };
}

async function readStatus(git: Git) {
  const text = await gitList(git, ["status", "--porcelain=v1", "-z", "--branch", "--untracked-files=normal", "--no-renames", "--ignore-submodules=all"], "cannot read git status");
  const [header = "", ...entries] = text.split("\0").filter(Boolean);
  if (!header.startsWith("## ") || entries.some((entry) => !/^.. [\s\S]/.test(entry))) throw new StateError("cannot read git status: unexpected output");
  return {
    // For example `main...origin/main [ahead 1, behind 2]`.
    branch: clean(header.slice(3)),
    clean: entries.length === 0,
    entryCount: entries.length,
    entries: entries.slice(0, GIT_READ_MAX_PATHS).map((entry) => ({ index: entry[0]!, worktree: entry[1]!, path: clean(entry.slice(3)) })),
    entriesTruncated: entries.length > GIT_READ_MAX_PATHS,
  };
}

async function readLog(git: Git, rev: string, paths: readonly string[], limit: number) {
  const commit = await resolveCommit(git, rev);
  const text = await gitList(git, [
    "log", "-z", "--no-patch", "--no-color", "--no-show-signature", `--max-count=${limit + 1}`,
    "--format=tformat:%H%x00%an%x00%aI%x00%s", commit, "--", ...(paths.length === 0 ? [] : literal(paths)),
  ], "cannot read git log");
  const fields = text.split("\0");
  if (fields.pop() !== "" || fields.length % 4 !== 0) throw new StateError("cannot read git log: unexpected output");
  const commits = [];
  for (let i = 0; i < fields.length; i += 4) {
    if (!SHA_RE.test(fields[i]!)) throw new StateError("cannot read git log: unexpected output");
    const subject = redactAndCap(fields[i + 3]!, GIT_READ_MAX_SUBJECT_BYTES);
    commits.push({
      commit: fields[i]!, author: clean(fields[i + 1]!), date: fields[i + 2]!, subject: subject.text,
      ...(subject.truncated ? { subjectTruncated: true as const } : {}),
    });
  }
  return { rev: commit, commits: commits.slice(0, limit), commitsTruncated: commits.length > limit };
}

async function readShow(git: Git, rev: string, paths: readonly string[], protectedPatterns: readonly string[]) {
  const commit = await resolveCommit(git, rev);
  const text = await gitList(git, ["log", "--max-count=1", "--no-patch", "--no-color", "--no-show-signature", "--format=tformat:%P%x00%an%x00%aI%x00%B", commit, "--"], "cannot read git commit");
  const [parentText, author, date, ...message] = text.split("\0");
  if (message.length !== 1) throw new StateError("cannot read git commit: unexpected output");
  const parents = parentText!.split(" ").filter(Boolean);
  if (!parents.every((parent) => SHA_RE.test(parent))) throw new StateError("cannot read git commit: unexpected parents");
  const body = redactAndCap(message[0]!.trim(), GIT_READ_MAX_MESSAGE_BYTES);
  return {
    commit, parents, author: clean(author!), date, message: body.text, messageTruncated: body.truncated,
    ...(await readDiff(git, [parents[0] ?? EMPTY_TREE, commit], paths, protectedPatterns)),
  };
}

async function readBranches(git: Git) {
  const text = await gitList(git, [
    "for-each-ref", "--sort=-committerdate", `--count=${GIT_READ_MAX_BRANCHES + 1}`,
    "--format=%(HEAD)%00%(refname:lstrip=2)%00%(objectname)%00%(committerdate:iso-strict)%00%(upstream:short)", "refs/heads",
  ], "cannot read git branches");
  const branches = text.split("\n").filter(Boolean).map((line) => {
    const [head, name, commit, date, upstream, ...rest] = line.split("\0");
    if (rest.length > 0 || upstream === undefined || !isGitHeadBranchOutput(name!) || !SHA_RE.test(commit!)) throw new StateError("cannot read git branches: unexpected output");
    return { name: clean(name!), commit: commit!, date: date!, upstream: upstream === "" ? null : clean(upstream), current: head === "*" };
  });
  return { branches: branches.slice(0, GIT_READ_MAX_BRANCHES), branchesTruncated: branches.length > GIT_READ_MAX_BRANCHES };
}

/** Validate the whole request before the first git process starts. */
export async function readGitView(payload: Record<string, unknown>, options: GitReadOptions): Promise<Record<string, unknown>> {
  const view = payload.view as GitReadView;
  if (!GIT_READ_VIEWS.includes(view)) throw new ValidationError(`view must be one of: ${GIT_READ_VIEWS.join(", ")}`);
  for (const key of Object.keys(payload)) {
    if (key !== "projectDir" && key !== "view" && payload[key] !== undefined && !VIEW_ARGS[view].includes(key)) {
      throw new ValidationError(`view '${view}' does not accept '${key}'`);
    }
  }
  const { rev = "HEAD", base = "HEAD", head, staged = false, limit = GIT_READ_DEFAULT_COMMITS } = payload;
  assertRevision(rev, "rev");
  assertRevision(base, "base");
  if (head !== undefined) assertRevision(head, "head");
  if (typeof staged !== "boolean") throw new ValidationError("staged must be a boolean");
  if (staged && head !== undefined) throw new ValidationError("staged and head cannot be used together");
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > GIT_READ_MAX_COMMITS) {
    throw new ValidationError(`limit must be an integer from 1 through ${GIT_READ_MAX_COMMITS}`);
  }
  const paths = payload.paths ?? [];
  if (payload.paths !== undefined) {
    assertGitPathList(paths);
    if (paths.length > MAX_PATH_FILTERS) throw new ValidationError(`paths accepts at most ${MAX_PATH_FILTERS} entries`);
  }
  const filters = paths as string[];

  const git = gitRunner(options);
  switch (view) {
    case "status":
      return { view, ...(await readStatus(git)) };
    case "log":
      return { view, ...(await readLog(git, rev, filters, limit)) };
    case "show":
      return { view, ...(await readShow(git, rev, filters, options.protectedPatterns)) };
    case "branches":
      return { view, ...(await readBranches(git)) };
    case "diff": {
      const from = await resolveCommit(git, base);
      const to = head === undefined ? undefined : await resolveCommit(git, head);
      const range = [...(staged ? ["--cached"] : []), from, ...(to === undefined ? [] : [to])];
      return {
        view, base: from, target: to ?? (staged ? "index" : "worktree"),
        ...(await readDiff(git, range, filters, options.protectedPatterns)),
      };
    }
  }
}
