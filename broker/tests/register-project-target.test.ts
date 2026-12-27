/**
 * Direct registration (the CLI, not the broker route) applies its bans to the real directory. Only `--dry-run` runs here,
 * so no profile, launcher conf or project is written.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveWorktreeTarget } from "../../scripts/register-project.ts";

const SCRIPT = resolve(import.meta.dir, "../../scripts/register-project.ts");

describe("register-project target", () => {
  let home: string;
  beforeAll(() => { home = realpathSync(mkdtempSync("/dev/shm/register-target-")); });
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  const dryRun = (path: string) => {
    const r = Bun.spawnSync(["bun", SCRIPT, "--dry-run", path], { env: { ...process.env, HOME: home } });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };

  test("a link to a banned directory is refused", () => {
    const real = join(home, ".config/editor/project");
    mkdirSync(real, { recursive: true });
    const alias = join(home, "alias");
    symlinkSync(real, alias);
    const r = dryRun(alias);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("refusing to register a path under");
    expect(readdirSync(real)).toEqual([]);
  });

  test("the real place of a banned directory that was moved behind a link is refused", () => {
    const moved = join(home, "data/keys");
    mkdirSync(join(moved, "project"), { recursive: true });
    symlinkSync(moved, join(home, ".gnupg"));
    const r = dryRun(join(moved, "project"));
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("refusing to register a path under");
    expect(resolveWorktreeTarget(join(moved, "roots/project"), home)).toEqual({ error: expect.stringContaining("refusing to register") });
  });

  test("a link to an allowed directory registers the real directory", () => {
    const real = join(home, "work/project");
    mkdirSync(real, { recursive: true });
    const alias = join(home, "allowed-alias");
    symlinkSync(real, alias);
    const r = dryRun(alias);
    expect(r.err).not.toContain("error:");
    expect(r.out).toContain(real);
    expect(r.out).not.toContain(alias);
  });

  test("a shell-active character in the name is refused, for a project and for a worktree root", () => {
    const real = join(home, "price$HOME_x");
    mkdirSync(real);
    const r = dryRun(real);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("shell-active characters");
    expect(resolveWorktreeTarget(join(real, "project"), home)).toEqual({ error: expect.stringContaining("shell-active characters") });
  });
});
