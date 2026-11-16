/**
 * q150-gitfile-redirect — a worktree `.git` pointer file is trusted only
 * through git's own back-link.
 *
 * The confined process can write a worktree's `.git` pointer file, and the
 * broker runs host git against that checkout. `resolveGitDir` therefore follows
 * a `.git` FILE only when `verifiedLinkedGitDir` proves git's own mutual
 * back-link; any other pointer is refused with a typed GitGuardError before a
 * spawn.
 *
 * Non-vacuity: the positive control passes before AND after the guard change;
 * every forgery below is currently ACCEPTED (observed RED) and must be refused
 * (observed GREEN).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { GitGuardError, hardenGitArgv } from "../src/gitguard.ts";

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function runGit(
  cwd: string,
  args: string[],
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function makeRepo(prefix: string): string {
  const dir = tempDir(prefix);
  runGit(dir, ["init", "-q", "-b", "main"]);
  runGit(dir, ["config", "user.name", "probe"]);
  runGit(dir, ["config", "user.email", "probe@local"]);
  writeFileSync(join(dir, "seed.txt"), "seed\n");
  runGit(dir, ["add", "--", "seed.txt"]);
  runGit(dir, ["commit", "-q", "-m", "seed"]);
  return dir;
}

/** A real linked worktree created by git: its `.git` is a FILE. */
function linkedWorktree(prefix: string): { main: string; worktree: string } {
  const main = makeRepo(prefix);
  const worktree = join(tempDir(`${prefix}wt-`), "wt");
  const added = runGit(main, ["worktree", "add", "-q", "-b", "linked", worktree]);
  if (added.status !== 0) throw new Error(`git worktree add failed: ${added.stderr}`);
  return { main, worktree };
}

/**
 * The guard resolves `<cwd>/.git` before an execution-bearing subcommand. No
 * GIT_DIR is supplied, so this exercises the `.git`-FILE branch of
 * `resolveGitDir`.
 */
function guard(worktree: string): void {
  hardenGitArgv(["git", "add", "--", "probe.txt"], { cwd: worktree });
}

/** The `gitdir:` pointer stored in `<checkout>/.git`. */
function pointerTarget(checkout: string): string {
  const text = readFileSync(join(checkout, ".git"), "utf8");
  const match = /^gitdir: (.+)$/.exec(text.split("\n", 1)[0] ?? "");
  if (!match) throw new Error(`no gitdir: pointer in ${checkout}/.git`);
  const target = match[1]!.trim();
  // git resolves a relative pointer against the checkout that holds the file.
  return isAbsolute(target) ? target : resolve(checkout, target);
}

describe("q150 — verified linked worktree (positive control)", () => {
  test("a real git-written linked worktree is accepted", () => {
    const { main, worktree } = linkedWorktree("q150-pos-");
    // The fixture is the real shape: `<repo>/.git/worktrees/<name>` with a
    // back-link naming this worktree's `.git`.
    const entry = join(main, ".git", "worktrees", "wt");
    expect(realpathSync(pointerTarget(worktree))).toBe(realpathSync(entry));
    expect(realpathSync(readFileSync(join(entry, "gitdir"), "utf8").trim())).toBe(
      realpathSync(join(worktree, ".git")),
    );
    expect(() => guard(worktree)).not.toThrow();
  });
});

describe("q150 — forged `.git` pointers are refused fail-closed", () => {
  test("(a) a pointer at a foreign gitdir with no back-link is refused", () => {
    const { worktree } = linkedWorktree("q150-a-");
    const foreign = tempDir("q150-a-foreign-");
    writeFileSync(join(foreign, "config"), "[core]\n\trepositoryformatversion = 0\n");
    writeFileSync(join(worktree, ".git"), `gitdir: ${foreign}\n`);
    expect(() => guard(worktree)).toThrow(GitGuardError);
  });

  test("(b) a forged entry WITH a matching back-link but the wrong location is refused", () => {
    const { worktree } = linkedWorktree("q150-b-");
    // Wrong location: parent `worktrees`, but the grandparent is NOT a `.git`
    // directory, so the entry is not an allowlisted `<X>/.git/worktrees/<name>`.
    const forged = join(tempDir("q150-b-store-"), "evil", "worktrees", "linked");
    mkdirSync(forged, { recursive: true });
    writeFileSync(join(forged, "gitdir"), `${realpathSync(join(worktree, ".git"))}\n`);
    writeFileSync(join(forged, "commondir"), "../..\n");
    writeFileSync(join(worktree, ".git"), `gitdir: ${forged}\n`);
    // The back-link IS a genuine match: a back-link-only check would accept it,
    // so the refusal can only come from the location shape check.
    expect(realpathSync(readFileSync(join(forged, "gitdir"), "utf8").trim())).toBe(
      realpathSync(join(worktree, ".git")),
    );
    expect(() => guard(worktree)).toThrow(GitGuardError);
  });

  test("a submodule store pointer is refused (recorded fail-closed change)", () => {
    const source = makeRepo("q150-sub-src-");
    const superRepo = makeRepo("q150-sub-");
    const added = runGit(superRepo, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      source,
      "sub",
    ]);
    if (added.status !== 0) throw new Error(`git submodule add failed: ${added.stderr}`);
    const sub = join(superRepo, "sub");
    const entry = join(superRepo, ".git", "modules", "sub");
    // The submodule's `.git` pointer names the module store...
    expect(realpathSync(pointerTarget(sub))).toBe(realpathSync(entry));
    // ...but, empirically, git writes NO `gitdir` back-link in the module
    // store (observed on this git: `<super>/.git/modules/<name>` is a plain
    // gitdir). The back-link therefore cannot be established, so the modules
    // shape is refused fail-closed; the broker never creates submodules.
    expect(existsSync(join(entry, "gitdir"))).toBe(false);
    expect(() => guard(sub)).toThrow(GitGuardError);
  });
});
