/** The SDD/review runtime runs git itself, so a repository-local command must stop it before it starts. */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitGuardError } from "../src/gitguard.ts";
import type { SpawnFn } from "../src/msb.ts";
import { SddRuntimeExecutor } from "../src/sdd-runtime.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): void {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) throw new Error(res.stderr);
}

function makeRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "host-tool-guard-")));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  return dir;
}

function hook(dir: string, name: string, mode = 0o755): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), "#!/bin/sh\nexit 0\n");
  chmodSync(join(dir, name), mode);
}

/** Runs one real runtime method; returns how many times the runtime was started. */
async function assess(root: string): Promise<number> {
  let started = 0;
  const spawn: SpawnFn = async () => {
    started += 1;
    return { status: 0, stdout: "{}", stderr: "", timedOut: false } as Awaited<ReturnType<SpawnFn>>;
  };
  const executor = new SddRuntimeExecutor({ binary: "gentle-ai", projects: [{ id: "repo", path: root }], spawn });
  try {
    await executor.reviewAssess({ projectDir: root });
  } catch (err) {
    expect(started).toBe(0);
    throw err;
  }
  return started;
}

describe("repository-local commands and the host review runtime", () => {
  for (const [key, value] of [
    ["core.fsmonitor", "/tmp/evil"],
    ["filter.x.clean", "/tmp/evil"],
    ["diff.x.textconv", "/tmp/evil"],
  ] as const) {
    test(`refuses a repository-local ${key} command`, async () => {
      const dir = makeRepo();
      git(dir, "config", key, value);
      await expect(assess(dir)).rejects.toThrow(GitGuardError);
    });
  }

  test("refuses a read-path hook in the default and in a configured hook directory", async () => {
    const first = makeRepo();
    hook(join(first, ".git", "hooks"), "post-index-change");
    await expect(assess(first)).rejects.toThrow(/post-index-change/);
    const second = makeRepo();
    git(second, "config", "core.hooksPath", ".husky/_");
    hook(join(second, ".husky", "_"), "reference-transaction");
    await expect(assess(second)).rejects.toThrow(/reference-transaction/);
  });

  test("refuses the config of the main repository when the root is a linked worktree", async () => {
    const dir = makeRepo();
    git(dir, "-c", "user.name=a", "-c", "user.email=a@b", "commit", "-q", "--allow-empty", "-m", "a");
    const linked = `${dir}-linked`;
    dirs.push(linked);
    git(dir, "worktree", "add", "-q", linked);
    expect(await assess(linked)).toBe(1);
    git(dir, "config", "core.fsmonitor", "/tmp/evil");
    await expect(assess(linked)).rejects.toThrow(GitGuardError);
  });

  test("starts in an ordinary repository, with the built-in monitor, commit hooks and a disabled hook file", async () => {
    const dir = makeRepo();
    git(dir, "config", "core.fsmonitor", "true");
    git(dir, "config", "core.hooksPath", ".husky/_");
    hook(join(dir, ".husky", "_"), "pre-commit");
    hook(join(dir, ".git", "hooks"), "post-index-change", 0o644);
    expect(await assess(dir)).toBe(1);
  });
});
