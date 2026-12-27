/**
 * host-git-hardening — repository-local git execution vectors.
 *
 * The confined OpenCode process can write `<project>/.git` read-write; the
 * unconfined broker runs host `git` against that repository. These tests pin the
 * hardening applied at the single choke point (`spawnArgv` / `gitguard.ts`).
 *
 * T1 probe (executed BEFORE the fix, on git 2.47.3) — reachability with NO
 * neutralization, through `spawnArgv`:
 *
 *   | marker                                     | executed (pre-fix) |
 *   |--------------------------------------------|--------------------|
 *   | `.git/hooks/pre-commit`                    | true               |
 *   | repo-local `filter.<n>.clean`              | true               |
 *   | repo-local `core.fsmonitor` (command form) | true               |
 *
 * The tests below keep a POSITIVE CONTROL (raw git) proving each marker is
 * reachable unneutralized, then assert the hardened path suppresses it — so
 * reverting the neutralization or the guard re-creates the marker and fails.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnArgv } from "../src/msb.ts";
import {
  GIT_NEUTRALIZE_FLAGS,
  GitGuardError,
  findExecutionBearingLocalKey,
  findUnsafeRemoteKey,
  findGitSubcommand,
  gitSubcommand,
  hardenGitArgv,
  isExecutionBearingLocalKey,
  parseLocalConfigKeys,
} from "../src/gitguard.ts";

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

/** Raw git with NO broker hardening — the positive control. */
function gitInit(cwd: string): void {
  runGit(cwd, ["init", "-q", "-b", "main"]);
  runGit(cwd, ["config", "user.name", "probe"]);
  runGit(cwd, ["config", "user.email", "probe@local"]);
}

function makeRepo(prefix: string): string {
  const dir = tempDir(prefix);
  mkdirSync(dir, { recursive: true });
  gitInit(dir);
  return dir;
}

function writeScript(path: string, lines: string[]): void {
  writeFileSync(path, `#!/bin/sh\n${lines.join("\n")}\n`);
  chmodSync(path, 0o755);
}

function hookRepo(prefix: string): { dir: string; marker: string } {
  const dir = makeRepo(prefix);
  const marker = join(dir, "hook-ran");
  writeScript(join(dir, ".git", "hooks", "pre-commit"), [`touch '${marker}'`]);
  writeFileSync(join(dir, "a.txt"), "x\n");
  return { dir, marker };
}

function filterRepo(prefix: string): { dir: string; marker: string } {
  const dir = makeRepo(prefix);
  const marker = join(dir, "clean-ran");
  const script = join(dir, "clean.sh");
  writeScript(script, [`touch '${marker}'`, "cat"]);
  runGit(dir, ["config", "filter.probe.clean", script]);
  writeFileSync(join(dir, ".gitattributes"), "*.txt filter=probe\n");
  writeFileSync(join(dir, "a.txt"), "x\n");
  return { dir, marker };
}

function fsmonitorRepo(prefix: string): { dir: string; marker: string } {
  const dir = makeRepo(prefix);
  writeFileSync(join(dir, "a.txt"), "x\n");
  runGit(dir, ["add", "a.txt"]);
  runGit(dir, ["commit", "-qm", "base"]);
  const marker = join(dir, "fsmon-ran");
  const cmd = join(dir, "fsmon.sh");
  writeScript(cmd, [`touch '${marker}'`, "echo 2"]);
  runGit(dir, ["config", "core.fsmonitor", cmd]);
  return { dir, marker };
}

// ---------------------------------------------------------------------------
// gitguard — pure argv analysis
// ---------------------------------------------------------------------------

describe("gitguard — subcommand lookup skips leading options", () => {
  test("finds the subcommand at index 1 for a plain vector", () => {
    expect(findGitSubcommand(["git", "add", "--", "a"])).toEqual({
      index: 1,
      subcommand: "add",
    });
  });

  test("skips `-c`/`-C` value pairs and `--opt=value` forms", () => {
    expect(gitSubcommand(["git", "-c", "user.name=x", "-c", "user.email=y", "commit"])).toBe(
      "commit",
    );
    expect(gitSubcommand(["git", "-C", "/repo", "diff", "--stat"])).toBe("diff");
    expect(gitSubcommand(["git", "--git-dir=/repo/.git", "rev-parse"])).toBe("rev-parse");
    expect(gitSubcommand(["git", "--no-pager", "log"])).toBe("log");
  });

  test("reports no subcommand for option-only vectors", () => {
    expect(gitSubcommand(["git", "--version"])).toBe(null);
    expect(findGitSubcommand(["git", "-c", "a=b"])).toEqual({ index: -1, subcommand: null });
  });
});

describe("gitguard — hardenGitArgv neutralization splice", () => {
  test("leaves non-git binaries untouched", () => {
    expect(hardenGitArgv(["gh", "issue", "create"])).toEqual(["gh", "issue", "create"]);
    expect(hardenGitArgv(["git-lfs", "install"])).toEqual(["git-lfs", "install"]);
  });

  test("splices the neutralization flags before a git subcommand", () => {
    expect(hardenGitArgv(["git", "log", "-1"])).toEqual([
      "git",
      ...GIT_NEUTRALIZE_FLAGS,
      "log",
      "-1",
    ]);
  });

  test("keys on basename, so an absolute git path is still hardened", () => {
    const hardened = hardenGitArgv(["/usr/bin/git", "rev-parse", "HEAD"]);
    expect(hardened[0]).toBe("/usr/bin/git");
    expect(hardened.slice(1, 1 + GIT_NEUTRALIZE_FLAGS.length)).toEqual(GIT_NEUTRALIZE_FLAGS);
  });

  test("returns a new vector and never mutates its input", () => {
    const input = ["git", "log"];
    const hardened = hardenGitArgv(input);
    expect(input).toEqual(["git", "log"]);
    expect(hardened).not.toBe(input);
  });
});

describe("gitguard — dangerous repository-local keys", () => {
  test("matches execution-bearing keys and not neutralized ones", () => {
    expect(isExecutionBearingLocalKey("filter", "x", "clean")).toBe(true);
    expect(isExecutionBearingLocalKey("filter", "x", "smudge")).toBe(true);
    expect(isExecutionBearingLocalKey("filter", "x", "process")).toBe(true);
    expect(isExecutionBearingLocalKey("diff", "d", "textconv")).toBe(true);
    expect(isExecutionBearingLocalKey("diff", null, "external")).toBe(true);
    expect(isExecutionBearingLocalKey("include", null, "path")).toBe(true);
    expect(isExecutionBearingLocalKey("includeif", "gitdir:/x", "path")).toBe(true);
    expect(isExecutionBearingLocalKey("core", null, "sshcommand")).toBe(true);
    expect(isExecutionBearingLocalKey("submodule", "vendor", "command")).toBe(true);
    // Neutralized by `-c`, so NOT refused:
    expect(isExecutionBearingLocalKey("core", null, "hookspath")).toBe(false);
    expect(isExecutionBearingLocalKey("core", null, "fsmonitor")).toBe(false);
    // Plain identity is not a command:
    expect(isExecutionBearingLocalKey("user", null, "name")).toBe(false);
  });

  test("parses sections, legacy dotted subsections, comments and quotes", () => {
    expect(findExecutionBearingLocalKey('[filter "x"]\n\tclean = evil\n')).toBe(
      'filter "x".clean',
    );
    expect(findExecutionBearingLocalKey("[filter.x]\nclean = evil\n")).toBe('filter "x".clean');
    expect(findExecutionBearingLocalKey('[filter "x"]\nclean = evil ; trailing\n')).toBe(
      'filter "x".clean',
    );
    expect(findExecutionBearingLocalKey('[includeIf "gitdir:/x"]\npath = /y\n')).toBe(
      'includeif "gitdir:/x".path',
    );
    expect(findExecutionBearingLocalKey("# comment\n[user]\n\tname = x\n")).toBe(null);
    expect(findExecutionBearingLocalKey("[core]\n\thooksPath = /tmp/hooks\n")).toBe(null);
  });

  test("a key that git reads is not hidden by the layout of the file", () => {
    const layouts = [
      '[filter "x"] clean = evil\n',
      '[user][filter "x"]clean=evil\n',
      '[filter "x"] # note\n clean = evil\n',
      // An escaped backslash at the end of a line is not a continuation.
      '[filter "x"]\n smudgex = a\\\\\n clean = evil\n',
      // The quote closes on the continued line, so the comment ends that line.
      '[filter "x"]\n smudgex = "a\\\n" # b \\\n clean = evil\n',
    ];
    layouts.push(...layouts.map((text) => text.replaceAll("\n", "\r\n")));
    // Mixed line ends: CRLF continues the value, so the quote closes before the comment.
    layouts.push('[filter "x"]\n smudgex = "a\\\r\n" # b \\\n clean = evil\n');
    const dir = mkdtempSync(join(tmpdir(), "git-config-layout-"));
    try {
      for (const text of layouts) {
        const file = join(dir, "config");
        writeFileSync(file, text);
        const git = Bun.spawnSync(["git", "config", "--file", file, "--get", "filter.x.clean"]);
        expect(git.stdout.toString()).toBe("evil\n");
        expect(findExecutionBearingLocalKey(text)).toBe('filter "x".clean');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(findExecutionBearingLocalKey('[user]\n name = a \\\n[filter "x"]clean=b\n')).toBe(null);
  });

  test("a remote URL is read as git reads it: joined lines, inner quotes and escapes", () => {
    const dir = mkdtempSync(join(tmpdir(), "git-config-url-"));
    try {
      for (const value of ["ext:\\\n:sh -c x", "ext:\\\r\n:sh -c x", 'ext":":sh -c x', '"ext:":sh -c x', '"ext:"":sh -c x"']) {
        const file = join(dir, "config");
        const text = `[remote "origin"]\n\turl = ${value}\n`;
        writeFileSync(file, text);
        const git = Bun.spawnSync(["git", "config", "--file", file, "--get", "remote.origin.url"]);
        expect(git.stdout.toString()).toBe("ext::sh -c x\n");
        expect(findUnsafeRemoteKey(text)).not.toBe(null);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(findUnsafeRemoteKey('[remote "origin"]\n\turl = "https://example.com/a.git" # note\n')).toBe(null);
    expect(findUnsafeRemoteKey('[remote "origin"]\n\turl = git@example.com:a/b.git\n')).toBe(null);
  });

  test("the SSH signing key command is execution-bearing", () => {
    expect(findExecutionBearingLocalKey('[gpg "ssh"]\n\tdefaultKeyCommand = evil\n')).toBe('gpg "ssh".defaultkeycommand');
  });

  test("parseLocalConfigKeys lowercases section and key names", () => {
    expect(parseLocalConfigKeys("[Core]\n\tSSHCommand = ls\n")).toEqual([
      { section: "core", subsection: null, key: "sshcommand" },
    ]);
  });
});

// ---------------------------------------------------------------------------
// T1/T6 markers — reachable unneutralized, absent (or refused) when hardened
// ---------------------------------------------------------------------------

describe("gitguard — markers absent through the hardened spawn path", () => {
  test("pre-commit hook runs raw and is neutralized through spawnArgv", async () => {
    const raw = hookRepo("t6-hook-raw-");
    runGit(raw.dir, ["add", "--", "a.txt"]);
    runGit(raw.dir, ["commit", "-m", "raw"]);
    expect(existsSync(raw.marker)).toBe(true); // positive control

    const hardened = hookRepo("t6-hook-hard-");
    await spawnArgv(["git", "add", "--", "a.txt"], { cwd: hardened.dir });
    await spawnArgv(["git", "commit", "-m", "hardened"], { cwd: hardened.dir });
    expect(existsSync(hardened.marker)).toBe(false);
  });

  test("clean filter runs raw and is refused through spawnArgv", async () => {
    const raw = filterRepo("t6-filter-raw-");
    runGit(raw.dir, ["add", "--", "a.txt"]);
    expect(existsSync(raw.marker)).toBe(true); // positive control

    const hardened = filterRepo("t6-filter-hard-");
    await expect(
      spawnArgv(["git", "add", "--", "a.txt"], { cwd: hardened.dir }),
    ).rejects.toThrow(GitGuardError);
    expect(existsSync(hardened.marker)).toBe(false);
  });

  test("clean filter runs in a raw `git status` and is refused through spawnArgv", async () => {
    // Same size, new time: Git must read the content again, so it runs the clean filter.
    const touch = (dir: string) => {
      const text = readFileSync(join(dir, "a.txt"), "utf8");
      runGit(dir, ["-c", "filter.probe.clean=cat", "add", "--", "a.txt"]);
      writeFileSync(join(dir, "a.txt"), text.replace(/[a-z]/, "Z"));
    };
    const raw = filterRepo("t6-status-raw-");
    touch(raw.dir);
    rmSync(raw.marker, { force: true });
    runGit(raw.dir, ["status", "--porcelain"]);
    expect(existsSync(raw.marker)).toBe(true); // positive control

    const hardened = filterRepo("t6-status-hard-");
    touch(hardened.dir);
    rmSync(hardened.marker, { force: true });
    await expect(spawnArgv(["git", "status", "--porcelain"], { cwd: hardened.dir })).rejects.toThrow(GitGuardError);
    expect(existsSync(hardened.marker)).toBe(false);
  });

  test("fsmonitor command runs raw and is neutralized through spawnArgv", async () => {
    const raw = fsmonitorRepo("t6-fsmon-raw-");
    runGit(raw.dir, ["status", "--porcelain"]);
    expect(existsSync(raw.marker)).toBe(true); // positive control

    const hardened = fsmonitorRepo("t6-fsmon-hard-");
    const res = await spawnArgv(["git", "status", "--porcelain"], { cwd: hardened.dir });
    expect(res.status).toBe(0);
    expect(existsSync(hardened.marker)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// T3/T6 — fail-closed refusals
// ---------------------------------------------------------------------------

describe("gitguard — fail-closed refusals", () => {
  test("a repository-local clean filter produces a named refusal before spawning", async () => {
    const { dir, marker } = filterRepo("t6-refuse-");
    await expect(spawnArgv(["git", "add", "--", "a.txt"], { cwd: dir })).rejects.toThrow(
      /filter "probe"\.clean/,
    );
    expect(existsSync(marker)).toBe(false);
  });

  test("`git switch` is refused in a repository with an unsafe local filter, exactly like `git checkout`", async () => {
    const unsafe = filterRepo("t6-switch-unsafe-");
    for (const argv of [
      ["git", "switch", "-c", "next"],
      ["git", "checkout", "-b", "next"],
    ]) {
      await expect(spawnArgv(argv, { cwd: unsafe.dir })).rejects.toThrow(/filter "probe"\.clean/);
    }
    expect(existsSync(unsafe.marker)).toBe(false); // neither vector ran the filter

    // Positive control: the same vector is accepted once the local filter is absent,
    // so the refusal above is the guard and not a broken repository.
    const clean = makeRepo("t6-switch-clean-");
    expect(runGit(clean, ["commit", "-q", "--allow-empty", "-m", "base"]).status).toBe(0);
    const switched = await spawnArgv(["git", "switch", "-c", "next"], { cwd: clean });
    expect(switched.status).toBe(0);
  });

  test("a repository-local diff driver command is refused", async () => {
    const dir = makeRepo("t6-diffdriver-");
    runGit(dir, ["config", "diff.mine.command", "true; touch pwned"]);
    await expect(spawnArgv(["git", "diff", "--stat"], { cwd: dir })).rejects.toThrow(
      GitGuardError,
    );
  });

  test("a repository-local include.path is refused", async () => {
    const dir = makeRepo("t6-include-");
    const extra = join(dir, "extra.config");
    writeFileSync(extra, "");
    runGit(dir, ["config", "include.path", extra]);
    await expect(spawnArgv(["git", "add", "-A", "--"], { cwd: dir })).rejects.toThrow(
      GitGuardError,
    );
  });

  test("an execution-bearing subcommand with no resolvable git dir fails closed", async () => {
    const empty = tempDir("t6-empty-");
    await expect(spawnArgv(["git", "add", "-A", "--"], { cwd: empty })).rejects.toThrow(
      /could not be resolved/,
    );
  });

  test("GIT_DIR in opts.env is honoured when resolving the git dir", async () => {
    const { dir } = filterRepo("t6-gitdir-");
    const elsewhere = tempDir("t6-elsewhere-");
    await expect(
      spawnArgv(["git", "add", "-A", "--"], {
        cwd: elsewhere,
        env: { GIT_DIR: join(dir, ".git") },
      }),
    ).rejects.toThrow(GitGuardError);
  });

  test("a linked worktree resolves through the `.git` file and commondir", async () => {
    const root = tempDir("t6-worktree-");
    const main = join(root, "main");
    mkdirSync(main);
    gitInit(main);
    writeFileSync(join(main, "a.txt"), "x\n");
    runGit(main, ["add", "a.txt"]);
    runGit(main, ["commit", "-qm", "base"]);
    const extra = join(root, "extra.config");
    writeFileSync(extra, "");
    runGit(main, ["config", "include.path", extra]);
    const wt = join(root, "wt");
    expect(runGit(main, ["worktree", "add", "-q", "-b", "wt", wt]).status).toBe(0);
    expect(existsSync(join(wt, ".git"))).toBe(true);
    await expect(spawnArgv(["git", "add", "-A", "--"], { cwd: wt })).rejects.toThrow(
      GitGuardError,
    );
  });

  test("read-only plumbing is not refused by an execution-bearing local key", async () => {
    const { dir } = filterRepo("t6-readonly-");
    const config = await spawnArgv(["git", "config", "--get", "filter.probe.clean"], {
      cwd: dir,
    });
    expect(config.status).toBe(0);
    const inside = await spawnArgv(["git", "rev-parse", "--is-inside-work-tree"], { cwd: dir });
    expect(inside.stdout.trim()).toBe("true");
  });
});

// ---------------------------------------------------------------------------
// T6 — the scoped posture does not over-neutralize the trusted global config
// ---------------------------------------------------------------------------

describe("gitguard — trusted global config stays in force", () => {
  test("a globally configured value is still read through spawnArgv", async () => {
    const dir = tempDir("t6-global-");
    runGit(dir, ["init", "-q", "-b", "main"]); // no local user.name
    const globalConfig = join(dir, "global.config");
    writeFileSync(globalConfig, "[user]\n\tname = Global Probe\n");
    const res = await spawnArgv(["git", "config", "--get", "user.name"], {
      cwd: dir,
      env: { GIT_CONFIG_GLOBAL: globalConfig },
    });
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe("Global Probe");
  });
});
