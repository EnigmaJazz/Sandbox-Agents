import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_PROTECTED_PATHS } from "../src/config.ts";
import { GIT_READ_MAX_PATCH_BYTES, GIT_READ_MAX_PATHS, readGitView } from "../src/git-read.ts";
import { GitGuardError } from "../src/gitguard.ts";
import { spawnExec, type SpawnFn } from "../src/msb.ts";
import { StateError } from "../src/state.ts";
import { ValidationError } from "../src/validation.ts";

// Real git in scratch repositories: the content rules depend on git's own pathspec and config behaviour.
let root: string;
let repo: string;

function git(...args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}
function put(path: string, content: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
}
function commit(message: string): string {
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", message);
  return git("rev-parse", "HEAD");
}
let calls: string[][];
const spawn: SpawnFn = (argv, opts) => {
  calls.push(argv);
  return spawnExec(argv, opts);
};
// biome-ignore lint: the views return different shapes
const read = (payload: Record<string, unknown>, projectRoot = repo): Promise<any> =>
  readGitView({ projectDir: projectRoot, ...payload }, { projectRoot, protectedPatterns: DEFAULT_PROTECTED_PATHS, spawn });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "git-read-")));
  repo = join(root, "repo");
  mkdirSync(repo);
  calls = [];
  git("init", "-q", "-b", "main");
  put("a.txt", "one\n");
  put("dir/b.txt", "two\n");
  commit("first");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("gitRead views", () => {
  test("status lists staged, unstaged and untracked paths with the branch", async () => {
    put("a.txt", "changed\n");
    put("dir/b.txt", "changed\n");
    git("add", "dir/b.txt");
    put("new file\n.txt", "x\n");
    const result = await read({ view: "status" });
    expect(result).toMatchObject({ view: "status", branch: "main", clean: false, entryCount: 3, entriesTruncated: false });
    expect(result.entries).toEqual([
      { index: " ", worktree: "M", path: "a.txt" },
      { index: "M", worktree: " ", path: "dir/b.txt" },
      { index: "?", worktree: "?", path: "new file\n.txt" },
    ]);
  });

  test("status reports a clean tree and cuts a long list with a flag", async () => {
    expect(await read({ view: "status" })).toMatchObject({ clean: true, entryCount: 0, entries: [] });
    for (let i = 0; i <= GIT_READ_MAX_PATHS; i++) put(`n${i}`, "");
    const result = await read({ view: "status" });
    expect(result.entries.length).toBe(GIT_READ_MAX_PATHS);
    expect(result).toMatchObject({ entryCount: GIT_READ_MAX_PATHS + 1, entriesTruncated: true });
  });

  test("diff separates all uncommitted, staged and committed changes", async () => {
    const first = git("rev-parse", "HEAD");
    put("a.txt", "staged\n");
    git("add", "a.txt");
    put("dir/b.txt", "unstaged\n");
    const all = await read({ view: "diff" });
    expect(all).toMatchObject({ base: first, target: "worktree", fileCount: 2, patchTruncated: false });
    expect(all.patch).toContain("+unstaged");
    expect(all.files[0]).toEqual({ path: "a.txt", added: 1, deleted: 1 });
    const staged = await read({ view: "diff", staged: true });
    expect(staged.files.map((f: { path: string }) => f.path)).toEqual(["a.txt"]);
    expect(staged.target).toBe("index");
    const second = commit("second");
    const range = await read({ view: "diff", base: "HEAD~1", head: "main", paths: ["dir"] });
    expect(range).toMatchObject({ base: first, target: second, fileCount: 1 });
    expect(range.patch).not.toContain("a.txt");
  });

  test("diff cuts a large patch with a flag and keeps the file list", async () => {
    put("big.txt", "0123456789\n".repeat(20_000));
    git("add", "-A");
    const result = await read({ view: "diff" });
    expect(result.files).toEqual([{ path: "big.txt", added: 20_000, deleted: 0 }]);
    expect(result.patchTruncated).toBe(true);
    expect(Buffer.byteLength(result.patch)).toBeLessThanOrEqual(GIT_READ_MAX_PATCH_BYTES);
  });

  test("log is bounded and filters by path", async () => {
    put("a.txt", "2\n");
    const second = commit("second\n\nbody");
    put("dir/b.txt", "3\n");
    commit("third");
    const cut = await read({ view: "log", limit: 2 });
    expect(cut.commits.map((c: { subject: string }) => c.subject)).toEqual(["third", "second"]);
    expect(cut.commitsTruncated).toBe(true);
    const filtered = await read({ view: "log", paths: ["a.txt"], limit: 1, rev: second });
    expect(filtered.commits).toEqual([{ commit: second, author: "Test", date: expect.any(String), subject: "second" }]);
    expect((await read({ view: "log" })).commitsTruncated).toBe(false);
  });

  test("show returns the message and patch, also for the root commit and a merge", async () => {
    const rootCommit = await read({ view: "show" });
    expect(rootCommit).toMatchObject({ parents: [], message: "first", fileCount: 2 });
    expect(rootCommit.patch).toContain("+one");
    git("switch", "-q", "-c", "side");
    put("side.txt", "side\n");
    const side = commit("side\n\nbody line");
    git("switch", "-q", "main");
    git("merge", "-q", "--no-ff", "-m", "merge", "side");
    expect((await read({ view: "show", rev: side })).message).toBe("side\n\nbody line");
    const merge = await read({ view: "show" });
    expect(merge.parents.length).toBe(2);
    expect(merge.files.map((f: { path: string }) => f.path)).toEqual(["side.txt"]);
  });

  test("branches marks the current branch, also in a linked worktree", async () => {
    git("branch", "other");
    const linked = join(root, "linked");
    git("worktree", "add", "-q", linked, "other");
    const current = (r: { branches: { name: string; current: boolean }[] }) => r.branches.filter((b) => b.current).map((b) => b.name);
    expect(current(await read({ view: "branches" }))).toEqual(["main"]);
    const result = await read({ view: "branches" }, linked);
    expect(current(result)).toEqual(["other"]);
    expect(result.branches.length).toBe(2);
    expect(result.branches[0].upstream).toBeNull();
  });
});

describe("gitRead protection", () => {
  test("a secret file keeps its name but never its content, now and in history", async () => {
    put(".env", "CANARY1\n");
    put("deploy/.env.local", "CANARY2\n");
    put("keys/id.pem", "CANARY3\n");
    put(".ssh/id", "CANARY4\n");
    put("ok.txt", "visible\n");
    commit("secrets");
    put(".env", "CANARY5\n");
    for (const payload of [{ view: "show" }, { view: "diff" }, { view: "diff", base: "HEAD~1" }, { view: "diff", paths: [".env"] }, { view: "show", paths: ["deploy", ".ssh/id"] }]) {
      const result = await read(payload);
      expect(JSON.stringify(result)).not.toContain("CANARY");
      expect(result.files.some((f: { contentOmitted?: boolean }) => f.contentOmitted === true)).toBe(true);
    }
    const shown = await read({ view: "show" });
    expect(shown.patch).toContain("+visible");
    expect(shown.files.find((f: { path: string }) => f.path === "ok.txt").contentOmitted).toBeUndefined();
  });

  test("a file that became a folder does not expose a secret below it", async () => {
    rmSync(join(repo, "a.txt"));
    put("a.txt/.env", "CANARY\n");
    commit("folder");
    const result = await read({ view: "show", paths: ["a.txt"] });
    expect(result.fileCount).toBe(2);
    expect(JSON.stringify(result)).not.toContain("CANARY");
  });

  test("secret-shaped text is redacted in patches and messages", async () => {
    put("conf.txt", "password=hunter2secret\n");
    commit("use token=abcdef123456");
    const text = JSON.stringify([await read({ view: "show" }), await read({ view: "log" })]);
    expect(text).not.toContain("hunter2secret");
    expect(text).not.toContain("abcdef123456");
    put("conf.json", `{\n  "password": "canary one",\n  "apiKey" : "canary \\"two",\n  'db_secret': 'canary3', "name": "kept"\n}\n`);
    commit("json");
    const { patch } = await read({ view: "show" });
    expect(patch).not.toContain("canary");
    expect(patch).toContain('"password": "REDACTED",');
    expect(patch).toContain('"name": "kept"');
  });

  test("a long subject is cut with a flag", async () => {
    commit("s".repeat(5000));
    const { commits } = await read({ view: "log" });
    expect(commits[0].subject.length).toBe(1024);
    expect(commits[0].subjectTruncated).toBe(true);
    expect(commits[1].subjectTruncated).toBeUndefined();
    commit(`x${"é".repeat(1000)}`);
    expect((await read({ view: "log" })).commits[0].subject).toBe(`x${"é".repeat(511)}`);
  });

  test("a local diff.orderFile is not read", async () => {
    git("config", "diff.orderFile", join(root, "missing-order-file"));
    put("a.txt", "changed\n");
    expect((await read({ view: "diff" })).fileCount).toBe(1);
  });

  test("local core.worktree cannot move the read to another folder", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "a.txt"), "OUTSIDE\n");
    git("config", "core.worktree", outside);
    for (const view of ["status", "diff", "log", "show", "branches"]) await expect(read({ view })).rejects.toBeInstanceOf(GitGuardError);
    expect(calls).toEqual([]);
  });

  test("an execution-bearing local config is refused before git starts, for every view", async () => {
    git("config", "filter.x.clean", "touch ran");
    for (const view of ["status", "diff", "log", "show", "branches"]) await expect(read({ view })).rejects.toBeInstanceOf(GitGuardError);
    git("config", "--unset", "filter.x.clean");
    writeFileSync(join(repo, ".git", "config"), `${readFileSync(join(repo, ".git", "config"), "utf-8")}[filter "y"] clean = touch ran\n`);
    await expect(read({ view: "status" })).rejects.toBeInstanceOf(GitGuardError);
    expect(calls).toEqual([]);
  });

  test("a local external diff, signature program or submodule filter does not run", async () => {
    const marker = join(root, "ran");
    const program = join(root, "program");
    writeFileSync(program, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    git("config", "log.showSignature", "true");
    git("config", "gpg.ssh.program", program);
    await expect(read({ view: "log" })).rejects.toBeInstanceOf(GitGuardError);
    git("config", "--unset", "gpg.ssh.program");
    git("config", "gpg.ssh.allowedSignersFile", "/dev/null");
    git("config", "color.ui", "always");
    mkdirSync(join(repo, "sub"));
    const sub = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd: join(repo, "sub") });
    sub("init", "-q");
    put("sub/.gitattributes", "* filter=x\n");
    put("sub/f", "1\n");
    sub("add", "-A");
    sub("commit", "-q", "-m", "sub");
    git("add", "sub");
    git("commit", "-q", "-m", "sub");
    sub("config", "filter.x.clean", `sh -c 'touch ${marker}; cat'`);
    put("sub/f", "2\n");
    const signed = git("cat-file", "commit", "HEAD").replace(/\n\n/, "\ngpgsig -----BEGIN SSH SIGNATURE-----\n AAAA\n -----END SSH SIGNATURE-----\n\n");
    const object = Bun.spawnSync(["git", "hash-object", "-t", "commit", "-w", "--stdin"], { cwd: repo, stdin: Buffer.from(`${signed}\n`) });
    git("update-ref", "HEAD", object.stdout.toString().trim());
    put("a.txt", "changed\n");
    expect((await read({ view: "diff" })).patch).toContain("+changed");
    for (const view of ["status", "diff", "log", "show"]) {
      const result = await read({ view });
      expect(JSON.stringify(result)).not.toContain("\\u001b");
    }
    expect(existsSync(marker)).toBe(false);
  });

  test("no view changes a file in the git directory or the working tree", async () => {
    put("a.txt", "changed\n");
    put("new.txt", "new\n");
    const snapshot = () => (readdirSync(repo, { recursive: true }) as string[]).sort().map((path) => {
      const stat = statSync(join(repo, path));
      return `${path} ${stat.ino} ${stat.size} ${stat.mtimeMs}`;
    });
    const before = snapshot();
    for (const view of ["status", "diff", "log", "show", "branches"]) await read({ view });
    expect(snapshot()).toEqual(before);
  });

  test("a read does not write the index", async () => {
    const index = join(repo, ".git", "index");
    const before = readFileSync(index);
    const inode = statSync(index).ino;
    put("a.txt", "one\n"); // same content, new timestamps: a normal status would refresh the index
    await read({ view: "status" });
    await read({ view: "diff" });
    expect(readFileSync(index).equals(before)).toBe(true);
    expect(statSync(index).ino).toBe(inode);
  });

  test("bad arguments are refused before git starts", async () => {
    const bad: Record<string, unknown>[] = [
      { view: "blame" }, {}, { view: "status", rev: "HEAD" }, { view: "log", staged: true }, { view: "show", base: "HEAD" }, { view: "branches", paths: ["a"] },
      { view: "log", rev: "--output=x" }, { view: "show", rev: "HEAD:.env" }, { view: "show", rev: "" }, { view: "diff", base: "a\nb" }, { view: "diff", head: 1 },
      { view: "diff", staged: "yes" }, { view: "diff", staged: true, head: "HEAD" },
      { view: "log", limit: 0 }, { view: "log", limit: 51 }, { view: "log", limit: 1.5 },
      { view: "diff", paths: [] }, { view: "diff", paths: ["../x"] }, { view: "diff", paths: ["/etc"] }, { view: "diff", paths: [":(glob)**"] }, { view: "diff", paths: Array(101).fill("a") },
    ];
    for (const payload of bad) await expect(read(payload)).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toEqual([]);
  });

  test("an unknown revision, a range and a failed or cut git step are refused", async () => {
    await expect(read({ view: "show", rev: "missing" })).rejects.toBeInstanceOf(StateError);
    await expect(read({ view: "log", rev: "main..main" })).rejects.toBeInstanceOf(StateError);
    const withResult = (patch: object) => readGitView({ view: "status" }, {
      projectRoot: repo, protectedPatterns: [], spawn: async () => ({ status: 0, stdout: "## main\0", stderr: "", timedOut: false, ...patch }),
    });
    await expect(withResult({ timedOut: true })).rejects.toBeInstanceOf(StateError);
    await expect(withResult({ outputTruncated: true })).rejects.toBeInstanceOf(StateError);
    await expect(withResult({ stdout: "x\0" })).rejects.toBeInstanceOf(StateError);
  });
});
