import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  REVIEW_CLONE_DIR_NAME,
  buildDetachCheckoutArgv,
  buildSharedCloneArgv,
  ensureReviewCloneRoot,
  reviewClonePathFor,
  reviewCloneRoot,
} from "../src/review-clone.ts";

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const absolute = (name: string) => join(tmpdir(), name);

describe("review clone path builders", () => {
  test("reviewCloneRoot accepts an absolute state directory", () => {
    const stateDir = absolute("review-clone-state");
    expect(reviewCloneRoot(stateDir)).toBe(join(stateDir, REVIEW_CLONE_DIR_NAME));
  });

  test.each(["", "relative/path", "/a/../b", "/bad\u0000path"])("reviewCloneRoot refuses invalid state path %j", (stateDir) => {
    expect(() => reviewCloneRoot(stateDir)).toThrow(/review-clone: /);
  });

  test("composes a plain project path", () => {
    expect(reviewClonePathFor("/state", "sandbox-integration", "c0123456789ab", 3, 2)).toBe(
      "/state/review-clones/sandbox-integration/c0123456789ab/stage-3.2",
    );
  });

  test("composes a virtual project path", () => {
    expect(reviewClonePathFor("/state", "root~proj~feat", "c0123456789ab", 3, 1)).toBe(
      "/state/review-clones/root~proj~feat/c0123456789ab/stage-3.1",
    );
  });

  test.each(["\n", "\r"])("refuses a project ID ending in %j but accepts it without the terminator", (terminator) => {
    expect(() => reviewClonePathFor("/state", `project${terminator}`, "c0123456789ab", 1, 1)).toThrow("projectID is invalid");
    expect(reviewClonePathFor("/state", "project", "c0123456789ab", 1, 1)).toBe(
      "/state/review-clones/project/c0123456789ab/stage-1.1",
    );
  });

  test("refuses a chain ID ending in a newline but accepts it without the terminator", () => {
    expect(() => reviewClonePathFor("/state", "project", "c0123456789ab\n", 1, 1)).toThrow("chainID is invalid");
    expect(reviewClonePathFor("/state", "project", "c0123456789ab", 1, 1)).toBe(
      "/state/review-clones/project/c0123456789ab/stage-1.1",
    );
  });

  test.each([
    ["dot-dot segment", "a~..~b", "c0123456789ab", 1, 1],
    ["dot segment", "a~.~b", "c0123456789ab", 1, 1],
    ["empty segment", "a~~b", "c0123456789ab", 1, 1],
    ["leading separator", "~a", "c0123456789ab", 1, 1],
    ["trailing separator", "a~", "c0123456789ab", 1, 1],
    ["slash in project id", "a/b", "c0123456789ab", 1, 1],
    ["wrong chain length", "a", "c0123456789", 1, 1],
    ["non-hex chain id", "a", "c0123456789g", 1, 1],
    ["zero stage", "a", "c0123456789ab", 0, 1],
    ["negative stage", "a", "c0123456789ab", -1, 1],
    ["fractional stage", "a", "c0123456789ab", 1.5, 1],
    ["zero attempt", "a", "c0123456789ab", 1, 0],
  ] as const)("refuses %s", (_label, projectID, chainID, stage, attempt) => {
    expect(() => reviewClonePathFor("/state", projectID, chainID, stage, attempt)).toThrow(/review-clone: /);
  });

  test("buildSharedCloneArgv pins the option separator and target position", () => {
    const argv = buildSharedCloneArgv({ source: "/source", target: "/-target" });
    expect(argv).toEqual(["git", "clone", "--shared", "--no-checkout", "--", "/source", "/-target"]);
    expect(argv.indexOf("--") + 1).toBe(5);
    expect(argv[5]).toBe("/source");
    expect(argv[6]).toBe("/-target");
  });

  test("refuses a relative clone source", () => {
    expect(() => buildSharedCloneArgv({ source: "relative", target: "/target" })).toThrow(/review-clone: /);
  });

  test("refuses a clone source containing a control character", () => {
    expect(() => buildSharedCloneArgv({ source: "/source\u0001", target: "/target" })).toThrow(/review-clone: /);
  });

  test("buildDetachCheckoutArgv returns the detached checkout argv", () => {
    expect(buildDetachCheckoutArgv("a".repeat(40))).toEqual(["git", "checkout", "--detach", "a".repeat(40)]);
  });

  test("refuses a full commit ID ending in a newline but accepts it without the terminator", () => {
    const sha = "a".repeat(40);
    expect(() => buildDetachCheckoutArgv(`${sha}\n`)).toThrow("sha must be a 40-character lowercase commit id");
    expect(buildDetachCheckoutArgv(sha)).toEqual(["git", "checkout", "--detach", sha]);
  });

  test.each(["abc", "A".repeat(40), "a".repeat(41)])("refuses invalid commit id %j", (sha) => {
    expect(() => buildDetachCheckoutArgv(sha)).toThrow(/review-clone: /);
  });
});

describe("ensureReviewCloneRoot", () => {
  test("creates a private root and is create-only on the second call", () => {
    const stateDir = tempDir("review-clone-state-");
    const first = ensureReviewCloneRoot(stateDir);
    expect(first).toEqual({ root: join(stateDir, REVIEW_CLONE_DIR_NAME), created: true });
    expect(statSync(first.root).mode & 0o777).toBe(0o700);
    expect(ensureReviewCloneRoot(stateDir)).toEqual({ root: first.root, created: false });
  });

  test.each([0o755, 0o777])("refuses an existing root with mode %j without changing it", (mode) => {
    const stateDir = tempDir("review-clone-mode-");
    const root = join(stateDir, REVIEW_CLONE_DIR_NAME);
    mkdirSync(root);
    chmodSync(root, mode);
    const before = statSync(root).mode & 0o777;
    expect(before).toBe(mode);
    expect(() => ensureReviewCloneRoot(stateDir)).toThrow(`observed mode 0o${mode.toString(8)}`);
    expect(statSync(root).mode & 0o777).toBe(before);
  });

  test("refuses a root whose created mode is masked by the process umask", () => {
    const stateDir = tempDir("review-clone-umask-");
    const root = join(stateDir, REVIEW_CLONE_DIR_NAME);
    const previousUmask = process.umask(0o777);
    try {
      expect(() => ensureReviewCloneRoot(stateDir)).toThrow("observed mode 0o0");
      expect(statSync(root).mode & 0o777).toBe(0o000);
    } finally {
      process.umask(previousUmask);
      if ((statSync(root).mode & 0o777) !== 0o700) chmodSync(root, 0o700);
    }
  });

  test("refuses a symbolic link at the root path", () => {
    const stateDir = tempDir("review-clone-root-link-");
    const target = tempDir("review-clone-target-");
    symlinkSync(target, join(stateDir, REVIEW_CLONE_DIR_NAME));
    expect(() => ensureReviewCloneRoot(stateDir)).toThrow("review clone root is a symbolic link");
  });

  test("refuses a symlinked ancestor under the state directory", () => {
    const base = tempDir("review-clone-ancestor-link-");
    const target = join(base, "target");
    const alias = join(base, "alias");
    mkdirSync(join(target, "state"), { recursive: true });
    symlinkSync(target, alias);
    expect(() => ensureReviewCloneRoot(join(alias, "state"))).toThrow("stateDir or one of its ancestors is a symbolic link");
  });

  test("refuses a regular file at the root path", () => {
    const stateDir = tempDir("review-clone-file-");
    writeFileSync(join(stateDir, REVIEW_CLONE_DIR_NAME), "not a directory");
    expect(() => ensureReviewCloneRoot(stateDir)).toThrow(/review-clone: /);
  });

  test("refuses a root inside a configured project root", () => {
    const projectRoot = tempDir("review-clone-project-");
    const stateDir = join(projectRoot, "state");
    mkdirSync(stateDir);
    expect(() => ensureReviewCloneRoot(stateDir, { projectRoots: [projectRoot] })).toThrow(/review-clone: /);
  });
});

describe("shared clone with real Git", () => {
  let base: string;
  let fixture: string;
  let clonePath: string;
  let noCheckoutPath: string;
  let baseCommit: string;
  let stageCommit: string;
  const git = (cwd: string, ...args: string[]): string => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "review-test",
        GIT_AUTHOR_EMAIL: "review-test@example.invalid",
        GIT_COMMITTER_NAME: "review-test",
        GIT_COMMITTER_EMAIL: "review-test@example.invalid",
      },
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };

  beforeAll(() => {
    base = tempDir("review-clone-real-");
    fixture = join(base, "fixture");
    clonePath = join(base, "clone");
    noCheckoutPath = join(base, "no-checkout");
    mkdirSync(fixture);
    git(fixture, "init", "-q", "-b", "main");
    writeFileSync(join(fixture, "file.txt"), "base\n");
    git(fixture, "add", "file.txt");
    git(fixture, "commit", "-q", "-m", "BASE");
    baseCommit = git(fixture, "rev-parse", "HEAD");
    git(fixture, "switch", "-q", "-c", "temporary-stage");
    writeFileSync(join(fixture, "file.txt"), "stage\n");
    git(fixture, "commit", "-q", "-am", "STAGE");
    stageCommit = git(fixture, "rev-parse", "HEAD");
    git(fixture, "switch", "-q", "main");
    git(fixture, "branch", "-D", "temporary-stage");
  });

  test("materializes detached stage commit through shared objects without changing source refs", () => {
    const cloneArgv = buildSharedCloneArgv({ source: fixture, target: clonePath });
    const cloneResult = Bun.spawnSync(cloneArgv, { cwd: base, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
    expect(cloneResult.exitCode).toBe(0);
    const checkoutArgv = buildDetachCheckoutArgv(stageCommit);
    const checkoutResult = Bun.spawnSync(checkoutArgv, { cwd: clonePath, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
    expect(checkoutResult.exitCode).toBe(0);

    expect(git(clonePath, "rev-parse", "HEAD")).toBe(stageCommit);
    expect(git(clonePath, "rev-parse", baseCommit)).toBe(baseCommit);
    expect(git(fixture, "branch", "--list").split("\n").filter(Boolean)).toEqual(["* main"]);
    expect(git(fixture, "worktree", "list").split("\n")).toHaveLength(1);
    expect(readFileSync(join(clonePath, ".git/objects/info/alternates"), "utf8").trim()).toBe(join(fixture, ".git/objects"));

    const noCheckoutArgv = buildSharedCloneArgv({ source: fixture, target: noCheckoutPath });
    const noCheckout = Bun.spawnSync(noCheckoutArgv, { cwd: base, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
    expect(noCheckout.exitCode).toBe(0);
    expect(git(noCheckoutPath, "rev-parse", "HEAD")).toBe(baseCommit);
    expect(git(noCheckoutPath, "rev-parse", "HEAD")).not.toBe(stageCommit);
  });
});
