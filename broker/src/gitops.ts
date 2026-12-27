/**
 * Git snapshot / result boundary (SYSTEM_PROMPT.md §17-§20, S15/S16).
 *
 * The snapshot represents HEAD + staged + unstaged + untracked non-ignored
 * files WITHOUT changing the host working tree or the user's real index:
 * a temporary GIT_INDEX_FILE drives `git add -A` / `write-tree` /
 * `commit-tree`, producing a synthetic baseline commit B stored under
 * refs/opencode-sandbox/baseline/<sessionID>. The user's branch is never
 * moved, the real index is never touched, and ignored files (incl. secrets)
 * are never included.
 *
 * Results return as a bundle imported under
 * refs/opencode-sandbox/result/<sessionID>; only the B->C delta is applied,
 * and only after the S16 divergence check plus §19 path/symlink/submodule
 * checks.
 *
 * Gate 1: the PURE parts (ref naming, raw-diff classification, protected-path
 * checks, divergence comparison, argv planning) are unit-tested here. Actual
 * git execution is only wired through the broker at Gate 5+.
 */
import { join } from "node:path";
import {
  assertGhBody,
  assertGhRepo,
  assertGhTitle,
  assertGitBranch,
  assertGitCommitMessage,
  assertGitPathList,
  assertGitRemote,
  assertRefComponent,
  ValidationError,
} from "./validation.ts";

import { redact } from "./logging.ts";
export const BASELINE_REF_PREFIX = "refs/opencode-sandbox/baseline";
export const RESULT_REF_PREFIX = "refs/opencode-sandbox/result";

export function baselineRef(sessionID: string): string {
  assertRefComponent(sessionID);
  return `${BASELINE_REF_PREFIX}/${sessionID}`;
}

export function resultRef(sessionID: string): string {
  assertRefComponent(sessionID);
  return `${RESULT_REF_PREFIX}/${sessionID}`;
}

// ---------------------------------------------------------------------------
// Snapshot plan (argv vectors; NOT executed in unit tests)
// ---------------------------------------------------------------------------

export interface GitPlan {
  /** Env for every command in `argvSteps` (temp index, explicit git dir). */
  env: Record<string, string>;
  argvSteps: string[][];
}

/**
 * Build the snapshot command plan. `gitEnvDir` is the repository's .git dir;
 * `tmpIndex` is a broker-owned temp file. No command in the plan touches the
 * real index or any user branch.
 */
export function buildSnapshotPlan(
  gitDir: string,
  tmpIndex: string,
  sessionID: string,
  author: string,
): GitPlan {
  const ref = baselineRef(sessionID);
  const env = {
    GIT_DIR: gitDir,
    GIT_INDEX_FILE: tmpIndex,
  };
  return {
    env,
    argvSteps: [
      // Stage working tree (HEAD + staged + unstaged + untracked non-ignored)
      // into the TEMPORARY index only.
      ["git", "add", "-A", "--"],
      ["git", "write-tree"],
      // Synthetic baseline commit B whose parent is real HEAD.
      ["git", "commit-tree", "<TREE>", "-p", "HEAD", "-m", `opencode-sandbox baseline for ${sessionID}`, `--author=${author}`],
      // Publish B under the sandbox ref namespace (not a user branch).
      ["git", "update-ref", ref, "<COMMIT>"],
      // Transfer bundle for the worker.
      ["git", "bundle", "create", "<BUNDLE>", ref],
    ],
  };
}

export function buildResultImportPlan(gitDir: string, bundlePath: string, sessionID: string): GitPlan {
  const ref = resultRef(sessionID);
  return {
    env: { GIT_DIR: gitDir },
    argvSteps: [
      // Import the worker bundle; the ref is fetched into the sandbox
      // namespace so the worker's result branch is never a host branch.
      ["git", "bundle", "verify", bundlePath],
      ["git", "fetch", "--no-tags", bundlePath, `+${ref}:${ref}`],
    ],
  };
}

export function buildDiffArgv(baseline: string, result: string): string[][] {
  return [
    ["git", "diff", "--stat", baseline, result],
    ["git", "diff", "--raw", "-z", baseline, result],
    buildChangedPathsArgv(baseline, result),
  ];
}

export function buildChangedPathsArgv(baseline: string, result: string): string[] {
  return ["git", "diff", "--name-only", "--no-renames", "-z", baseline, result, "--", "."];
}

/**
 * Q201 S16: the changed paths that a signed path consent is checked against.
 * `--ignore-submodules=none` lists a submodule change that `.gitmodules` hides.
 */
export function buildStagedChangedPathsArgv(baseline: string, result: string): string[] {
  return ["git", "diff", "--name-only", "--no-renames", "--ignore-submodules=none", "-z", baseline, result, "--", "."];
}

export interface NulDelimitedPaths {
  paths: string[];
  complete: boolean;
}

/** Parse `git diff --name-only -z` output without treating path bytes as lines. */
export function parseNulDelimitedPaths(output: string): NulDelimitedPaths {
  if (output.length === 0) return { paths: [], complete: true };
  if (!output.endsWith("\u0000")) return { paths: [], complete: false };
  const paths = output.slice(0, -1).split("\u0000");
  if (paths.some((path) => path.length === 0)) return { paths: [], complete: false };
  return { paths, complete: true };
}

/**
 * Apply plan: produce the B->C patch and apply it to the HOST working tree
 * with `git apply` (working tree only — never touches index or branch).
 */
export function buildApplyArgv(
  baseline: string,
  result: string,
  patchFile: string,
): string[][] {
  return [
    buildPatchArgv(baseline, result),
    buildCheckArgv(patchFile),
    buildApplyPatchArgv(patchFile),
  ];
}

/** The patch that the host write applies. A text conversion or an external diff driver would put other bytes in it. */
export function buildPatchArgv(baseline: string, result: string): string[] {
  return ["git", "diff", "--no-ext-diff", "--no-textconv", baseline, result, "--", "."];
}

/** The host write. It pins the whitespace action: `apply.whitespace=fix` of the repository would change approved bytes. */
export function buildApplyPatchArgv(patchFile: string): string[] {
  return ["git", "apply", "--whitespace=nowarn", patchFile];
}

// ---------------------------------------------------------------------------
// Raw diff classification (§19 checks 2-5)
// ---------------------------------------------------------------------------

export type ChangeKind = "added" | "modified" | "deleted" | "symlink" | "submodule" | "mode";

export interface FileChange {
  path: string;
  kind: ChangeKind;
  oldMode?: string;
  newMode?: string;
}

const RAW_DIFF_RE = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([ACDMRTUX])\d{0,3}\t(.+)$/;

const C_ESCAPES: Record<string, string> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" };

/** The real name of a path in line output: git puts a name with a quote, a backslash or a control character in C quotes. */
function unquotePath(path: string): string {
  if (!path.startsWith('"')) return path;
  return path.slice(1, -1).replace(/\\([0-7]{3}|.)/g, (_match, code: string) =>
    code.length === 3 ? String.fromCharCode(parseInt(code, 8)) : (C_ESCAPES[code] ?? code),
  );
}

/**
 * Classify `git diff --raw` lines into FileChange records. Pure, parseable
 * with no git binary. Lines that do not parse are ignored (callers may
 * count them to detect a malformed diff — fail closed).
 */
export function classifyRawDiff(lines: readonly string[]): FileChange[] {
  const out: FileChange[] = [];
  for (const raw of lines) {
    const m = RAW_DIFF_RE.exec(raw);
    if (!m) continue;
    const oldMode = m[1];
    const newMode = m[2];
    const status = m[3];
    const path = unquotePath(m[4]!);
    const isSymlink = oldMode === "120000" || newMode === "120000";
    const isSubmodule = oldMode === "160000" || newMode === "160000";
    let kind: ChangeKind;
    if (isSymlink) kind = "symlink";
    else if (isSubmodule) kind = "submodule";
    else if (status === "A") kind = "added";
    else if (status === "D") kind = "deleted";
    else if (status === "M" && oldMode !== newMode) kind = "mode";
    else kind = "modified";
    out.push({ path, kind, oldMode, newMode });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Protected-path checks (§19.3, S7, S17)
// ---------------------------------------------------------------------------

/** Minimal glob matcher supporting `*` (within a segment) and `**` (any depth). */
export function globMatch(pattern: string, path: string): boolean {
  const regex = globToRegex(pattern);
  return regex.test(path);
}

export function globToRegex(pattern: string): RegExp {
  let out = "^";
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        // `**/` matches zero or more path segments; a trailing `**` matches
        // the remainder of the path (including nothing).
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
        } else {
          out += ".*";
          i += 2;
        }
        continue;
      }
      out += "[^/]*";
      i += 1;
      continue;
    }
    if (c === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    if ("\\.+(){}[]^$|".includes(c)) {
      out += `\\${c}`;
      i += 1;
      continue;
    }
    out += c;
    i += 1;
  }
  out += "$";
  // "s": a file name can contain a line break, and "." must match it.
  return new RegExp(out, "s");
}

/**
 * Return the subset of `changed` paths that match any protected pattern.
 * Empty result = safe to proceed.
 */
export function checkProtectedPaths(
  changed: readonly string[],
  protectedPatterns: readonly string[],
): string[] {
  const rejected: string[] = [];
  for (const path of changed) {
    for (const pattern of protectedPatterns) {
      if (globMatch(pattern, path)) {
        rejected.push(path);
        break;
      }
    }
  }
  return rejected;
}

// ---------------------------------------------------------------------------
// Divergence (S16, §19.1)
// ---------------------------------------------------------------------------

/** path -> "<mode> <OID>", so a changed executable permission is a divergence too. */
export type TreeEntries = ReadonlyMap<string, string>;

export function parseLsTreeLines(lines: readonly string[]): TreeEntries {
  const map = new Map<string, string>();
  // Format: <mode> SP <type> SP <oid> TAB <path>
  for (const line of lines) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const meta = line.slice(0, tab);
    const path = line.slice(tab + 1);
    const parts = meta.split(" ");
    if (parts.length >= 3) {
      map.set(path, `${parts[0]} ${parts[2]}`);
    }
  }
  return map;
}

export function parseLsFilesLines(lines: readonly string[]): TreeEntries {
  const map = new Map<string, string>();
  // Format: <mode> SP <oid> SP <stage> TAB <path>
  for (const line of lines) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const meta = line.slice(0, tab);
    const path = line.slice(tab + 1);
    const parts = meta.split(" ");
    if (parts.length >= 2) {
      map.set(path, `${parts[0]} ${parts[1]}`);
    }
  }
  return map;
}

/**
 * S16 host divergence: compare the host's current tree with the baseline
 * tree the worker was created from. Returns paths whose OID differs or that
 * exist in only one side. Empty result = host still matches baseline.
 */
export function computeDivergence(baseline: TreeEntries, current: TreeEntries): string[] {
  const diverged: string[] = [];
  const allPaths = new Set([...baseline.keys(), ...current.keys()]);
  for (const path of allPaths) {
    if ((baseline.get(path) ?? "") !== (current.get(path) ?? "")) {
      diverged.push(path);
    }
  }
  return diverged.sort();
}

/** The exemption channel's scope: every set is REQUIRED (a caller cannot silently widen the exemption). */
export interface UntrackedExemptionScope {
  /**
   * Paths the baseline tree holds. A path here is TRACKED: a `git rm --cached`
   * plus a worktree edit leaves it absent from the real index (so `ls-files -o`
   * calls it untracked) while its OID still diverges. Tracked change ⇒ divergence.
   */
  baseline: ReadonlySet<string>;
  /** Paths `git ls-files -o --exclude-standard` reports: present in the worktree, absent from the real index, not ignored. */
  untracked: ReadonlySet<string>;
  /** The B->C delta the apply will actually touch. A path here is never exempt. */
  delta: ReadonlySet<string>;
}

/**
 * S16 exemption (Q163): an untracked, non-ignored host file that the apply never
 * touches is NOT divergence. `computeDivergence` materialises the host tree
 * through `git add -A`, which stages such files, so they show up only on the
 * current side with no baseline entry.
 *
 * Fail closed: every path is reported unless it is absent from the baseline,
 * untracked, AND outside the delta. Baseline absence is what excludes tracked
 * changes: `git rm --cached f.txt` followed by a worktree edit removes f.txt from
 * the real index (so the listing reports it as untracked) while the baseline
 * still tracks it — that is divergence, never an exemption. An untracked file
 * the delta writes is never exempt either, because `git apply` would land on top
 * of it. `scope` is mandatory at runtime as well as in the types: a missing or
 * malformed scope is a ValidationError, never a silent empty exemption.
 */
export function exemptUntrackedOutsideDelta(
  diverged: readonly string[],
  scope: UntrackedExemptionScope,
): string[] {
  if (scope === null || typeof scope !== "object") {
    throw new ValidationError("divergence exemption scope is required");
  }
  if (
    !(scope.baseline instanceof Set) ||
    !(scope.untracked instanceof Set) ||
    !(scope.delta instanceof Set)
  ) {
    throw new ValidationError(
      "divergence exemption scope requires baseline, untracked and delta path sets",
    );
  }
  const kept: string[] = [];
  for (const path of diverged) {
    if (!scope.baseline.has(path) && scope.untracked.has(path) && !scope.delta.has(path)) continue;
    kept.push(path);
  }
  return kept;
}

/**
 * §19.6: verify the B->C delta applies to the host with `git apply --check`.
 * The argv is constructed here (pure); execution is broker-gated.
 */
export function buildCheckArgv(patchFile: string): string[] {
  if (patchFile.includes("\u0000")) {
    throw new ValidationError("patchFile must not contain NUL");
  }
  return ["git", "apply", "--check", "--whitespace=nowarn", patchFile];
}

export function patchPathFor(stateDir: string, sessionID: string): string {
  return join(stateDir, "patches", `${sessionID}.patch`);
}

/**
 * R4: stable, host-side apply-preview artifacts. Both live under
 * <stateDir>/apply-preview/, outside any worktree, so git status never sees
 * them and reviewers get the same paths for a session on every diff.
 */
export function applyPreviewPathFor(stateDir: string, sessionID: string): string {
  return join(stateDir, "apply-preview", `${sessionID}.diff`);
}

export function applyPreviewAnsiPathFor(
  stateDir: string,
  sessionID: string,
): string {
  return join(stateDir, "apply-preview", `${sessionID}.ansi.diff`);
}

/**
 * Colour-code a unified diff for human review in a terminal pager. This is the
 * single implementation, colocated with the writer (the broker); the plugin no
 * longer carries a divergent copy. The plain artifact is the same text with no
 * escape sequences.
 */
export function coloriseDiff(diff: string): string {
  const reset = "\u001b[0m";
  return diff
    .split("\n")
    .map((line) => {
      if (
        line.startsWith("diff --git") ||
        line.startsWith("---") ||
        line.startsWith("+++")
      ) {
        return `\u001b[1m${line}${reset}`;
      }
      if (line.startsWith("@@")) return `\u001b[36m${line}${reset}`;
      if (line.startsWith("+")) return `\u001b[32m${line}${reset}`;
      if (line.startsWith("-")) return `\u001b[31m${line}${reset}`;
      return line;
    })
    .join("\n");
}

// ---------------------------------------------------------------------------
// Host git commit / push and GitHub issue creation (fixed-argv host tools, §31)
// ---------------------------------------------------------------------------

/** Host git/gh stdout/stderr cap (512 KiB). */
export const GIT_OUTPUT_MAX_BYTES = 512 * 1024;

export interface CapAndRedactResult {
  text: string;
  /** True when the byte cap actually dropped a tail (exactly-at-cap is not). */
  truncated: boolean;
}

/**
 * Redact secret-shaped data FIRST, then truncate to the byte cap, reporting
 * whether the cap dropped a tail. Callers use this flag instead of re-measuring
 * UTF-8 bytes (Tier 4 item 56: exactly-at-cap is not truncated).
 */
export function capAndRedactWithFlag(
  text: string,
  maxBytes = GIT_OUTPUT_MAX_BYTES,
): CapAndRedactResult {
  const redacted = redact(text);
  if (Buffer.byteLength(redacted, "utf8") <= maxBytes) return { text: redacted, truncated: false };
  return {
    // `stream` drops a character that the cap splits; a replacement character could exceed the cap.
    text: new TextDecoder("utf-8", { ignoreBOM: true }).decode(Buffer.from(redacted, "utf8").subarray(0, maxBytes), { stream: true }),
    truncated: true,
  };
}

/** Redact secret-shaped data FIRST, then truncate to the byte cap. */
export function capAndRedact(text: string, maxBytes = GIT_OUTPUT_MAX_BYTES): string {
  return capAndRedactWithFlag(text, maxBytes).text;
}

export interface GitCommitArgvInput {
  paths: readonly string[];
  /** The members of `paths` that the result deletes; never given to `git add`. */
  deleted?: readonly string[];
  message: string;
}

/**
 * Broker-owned deterministic commit identity. The snapshot path passes the same
 * values through `GIT_AUTHOR_*`/`GIT_COMMITTER_*` (`service.ts`); the commit
 * argv supplies them as command-line `-c` so a repository without a local
 * `user.name` still commits, and command-line precedence keeps a
 * repository-local identity from overriding the broker's own.
 */
const GIT_COMMIT_IDENTITY: readonly string[] = [
  "-c",
  "user.name=opencode-sandbox",
  "-c",
  "user.email=sandbox@local",
];

/**
 * One path as a git pathspec that matches only itself. Without this, a result file
 * named `a[1].ts` or `*.ts` would also select other files. Plain paths stay as they are.
 */
export function literalPathspec(path: string): string {
  return /[*?[\\]|^:/.test(path) ? `:(literal)${path}` : path;
}

/**
 * The ONLY permitted commit argv: stage exactly the B→C paths, then commit
 * exactly those paths. Never `git add -A`, never `-a`, and never a bare
 * `git commit` that could sweep unrelated staged work.
 */
export function buildGitCommitArgv(input: GitCommitArgvInput): string[][] {
  assertGitCommitMessage(input.message);
  assertGitPathList(input.paths);
  // `git add` stops on a path whose deletion is already staged, so a retry after a
  // failed commit could never succeed. `git commit -- <paths>` records the deletion.
  const deleted = new Set(input.deleted);
  const presentPaths = input.paths.filter((path) => !deleted.has(path));
  const present = presentPaths.map(literalPathspec);
  // A deleted file that is now a directory: `git commit` stops on its path, and the
  // new paths below it already record the deletion.
  const paths = input.paths
    .filter((path) => !(deleted.has(path) && presentPaths.some((other) => other.startsWith(`${path}/`))))
    .map(literalPathspec);
  return [
    ...(present.length > 0 ? [["git", "add", "--", ...present]] : []),
    ["git", ...GIT_COMMIT_IDENTITY, "commit", "-m", input.message, "--", ...paths],
  ];
}

export interface GitPushArgvInput {
  /** Broker-resolved branch; null means detached HEAD (refused). */
  branch: string | null;
  /** Broker-resolved upstream; null means none configured. */
  upstream: string | null;
  /** Broker-resolved commits ahead of the upstream (or HEAD when none). */
  ahead: number;
  remote: string;
  setUpstream: boolean;
  allowProtectedBranch: boolean;
  /** The approved commit. Git resolves a branch name only after it connects, so a name could send a later commit. */
  commit?: string;
}

/**
 * What a failed `git apply` left on the host. Git writes the files one after the other, so a write error (a full
 * disk, a read-only directory, a timeout) can leave some of them changed. If the whole patch still passes
 * `git apply --check` with no warning, no file changed; in every other case the host is reported as possibly changed.
 * The warning counts because git accepts a file whose executable bit is already changed and only warns about it.
 */
export async function hostUnchangedAfterFailedApply(recheck: () => Promise<{ status: number | null; stderr: string }>): Promise<boolean> {
  try {
    const { status, stderr } = await recheck();
    return status === 0 && stderr.trim() === "";
  } catch {
    return false;
  }
}

/** The owner's next step when {@link hostUnchangedAfterFailedApply} is false. */
export const APPLY_PARTLY_WRITTEN = "the host project may be PARTLY changed; compare it with `git status` and `git diff` before you try again";

/**
 * Only `git push [--set-upstream] <remote> <branch>`, or `git push <remote> <commit>^{commit}:refs/heads/<branch>` for an
 * approved commit (the caller then sets the upstream, which git cannot do for a commit source). Refuses detached HEAD,
 * a missing upstream without `setUpstream`, direct `main`/`master` without
 * `allowProtectedBranch`, and any flag/refspec-shaped remote or branch
 * (force, force-with-lease, delete, `+refspec`).
 */
export function buildGitPushArgv(input: GitPushArgvInput): string[] {
  if (input.branch === null) {
    throw new ValidationError("cannot push: detached HEAD");
  }
  assertGitBranch(input.branch);
  assertGitRemote(input.remote);
  if (input.upstream !== null) assertGitBranch(input.upstream);
  if (!input.setUpstream && input.upstream === null) {
    throw new ValidationError("cannot push: no upstream without setUpstream");
  }
  if (
    (input.branch === "main" || input.branch === "master") &&
    !input.allowProtectedBranch
  ) {
    throw new ValidationError(
      `refusing direct push to protected branch '${input.branch}' without allowProtectedBranch`,
    );
  }
  if (!Number.isInteger(input.ahead) || input.ahead < 0) {
    throw new ValidationError("ahead count must be a non-negative integer");
  }
  if (input.commit !== undefined) {
    if (!/^[0-9a-f]{40}$/.test(input.commit)) throw new ValidationError("the approved commit must be a full commit id");
    // `^{commit}` cannot be a ref name, so a local ref that is spelled like the commit id is never the source.
    return ["git", "push", input.remote, `${input.commit}^{commit}:refs/heads/${input.branch}`];
  }
  const argv = ["git", "push"];
  if (input.setUpstream) argv.push("--set-upstream");
  argv.push(input.remote, input.branch);
  return argv;
}

export interface GitBranchArgvInput {
  name: string;
  /** Broker-resolved commit SHA (never a caller-supplied raw revision). */
  base: string;
  /** When true, create and check out with `git switch -c` in one step. */
  switchBranch: boolean;
}

/**
 * The ONLY permitted branch-creation argv: create `name` at the resolved base
 * commit, or `git switch -c` to create and check it out in one step. Never
 * `--force`, `-f`, a delete, a rename, a remote, or a tracking setup.
 */
export function buildGitBranchArgv(input: GitBranchArgvInput): string[] {
  assertGitBranch(input.name);
  assertGitBranch(input.base);
  return input.switchBranch
    ? ["git", "switch", "-c", input.name, input.base]
    : ["git", "branch", input.name, input.base];
}

export interface GitWorktreeArgvInput {
  branch: string;
  target: string;
  sha: string;
}

/** The only permitted worktree creation vector. */
export function buildGitWorktreeArgv(input: GitWorktreeArgvInput): string[] {
  assertGitBranch(input.branch);
  if (!/^[0-9a-f]{40}$/.test(input.sha)) throw new ValidationError("invalid resolved worktree commit");
  if (!input.target.startsWith("/")) throw new ValidationError("worktree target must be absolute");
  return ["git", "worktree", "add", "-b", input.branch, input.target, input.sha];
}

export interface GitHeadArgv {
  /** `git symbolic-ref --short -q HEAD`: exit 0 prints the branch, exit 1 means detached. */
  branch: string[];
  /** `git rev-parse --verify HEAD`: the commit HEAD resolves to. */
  head: string[];
}

/**
 * The ONLY permitted HEAD-read argv vectors: no caller-controlled revision and
 * no repository mutation. `-q` turns a detached HEAD into an ordinary exit 1
 * instead of an error message.
 */
export function buildGitHeadArgv(): GitHeadArgv {
  return {
    branch: ["git", "symbolic-ref", "--short", "-q", "HEAD"],
    head: ["git", "rev-parse", "--verify", "HEAD"],
  };
}

/** Upper bound for a branch line read from git; a ref is far shorter than this. */
export const GIT_HEAD_BRANCH_MAX_BYTES = 1024;

/**
 * True when `value` is acceptable branch text READ from `git symbolic-ref`.
 * This is deliberately NOT `assertGitBranch`: that is a creation policy that
 * admits ASCII only and refuses '+', so reusing it here rejects branches git
 * itself accepted (for example 'release+hotfix' or a Unicode name). The read
 * path only requires non-empty, bounded, single-line, NUL-free and
 * control-character-free text.
 */
export function isGitHeadBranchOutput(value: string): boolean {
  if (value.length === 0) return false;
  if (Buffer.byteLength(value, "utf8") > GIT_HEAD_BRANCH_MAX_BYTES) return false;
  if (value.includes("\u0000")) return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  return true;
}

export interface GhIssueCreateArgvInput {
  repo: string;
  title: string;
  body: string;
}

/** Only `gh issue create --repo <repo> --title <title> --body <body>`. */
export function buildGhIssueCreateArgv(input: GhIssueCreateArgvInput): string[] {
  assertGhRepo(input.repo);
  assertGhTitle(input.title);
  assertGhBody(input.body);
  return [
    "gh",
    "issue",
    "create",
    "--repo",
    input.repo,
    "--title",
    input.title,
    "--body",
    input.body,
  ];
}

export function bundlePathFor(stateDir: string, sessionID: string): string {
  return join(stateDir, "bundles", `${sessionID}.bundle`);
}
