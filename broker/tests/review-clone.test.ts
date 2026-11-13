import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { SpawnFn } from "../src/msb.ts";
import { SddRuntimeError } from "../src/sdd-runtime.ts";
import type { ChainRecord, StageStatus } from "../src/staging-chain.ts";
import {
  REVIEW_CLONE_DIR_NAME,
  ReviewCloneError,
  assertReviewCloneGitAvailable,
  buildDetachCheckoutArgv,
  buildSharedCloneArgv,
  ensureReviewCloneRoot,
  materializeReviewClone,
  reviewCloneGitSpawn,
  reviewClonePathFor,
  reviewCloneRoot,
  type MaterializeReviewCloneInput,
  type ReviewClonePhase,
  type ReviewCloneSpawn,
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

const BASELINE = "a".repeat(40);
const RESULT = "b".repeat(40);
const CHAIN = "c0123456789ab";

interface FakeResult {
  status?: number | null;
  stdout?: string;
  stderr?: string;
  timedOut?: boolean;
  outputTruncated?: boolean;
  stderrTruncated?: boolean;
}

function ok(stdout = "") {
  return { status: 0 as number | null, stdout, stderr: "", timedOut: false };
}

/** Scripted Git seam: clone/checkout succeed, HEAD resolves RESULT, baseline resolves BASELINE. */
function scriptedAdapter(
  calls: Array<{ argv: string[]; cwd: string }>,
  override?: (argv: string[], index: number) => FakeResult | undefined,
): ReviewCloneSpawn {
  return async (argv, options) => {
    const index = calls.length;
    calls.push({ argv, cwd: options.cwd });
    const replacement = override?.(argv, index);
    if (replacement) return { ...ok(), ...replacement };
    if (argv[1] === "clone" || argv[1] === "checkout") return ok();
    return ok(`${argv.includes("HEAD^{commit}") ? RESULT : BASELINE}\n`);
  };
}

function materializeDirs() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "review-clone-materialize-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const source = join(base, "source");
  mkdirSync(stateDir, { mode: 0o700 });
  mkdirSync(source);
  return { stateDir, source };
}

function cloneInput(projectID = "project"): MaterializeReviewCloneInput {
  return { stateDir: "", projectID, chainID: CHAIN, stage: 1, baseline: BASELINE, result: RESULT };
}

describe("materializeReviewClone", () => {
  test("materialises attempt 1 for a virtual project id with source-root clone cwd", async () => {
    const { stateDir, source } = materializeDirs();
    const sourceReal = realpathSync(source);
    const calls: Array<{ argv: string[]; cwd: string }> = [];
    const out = await materializeReviewClone(
      { ...cloneInput("root~proj~feat"), stateDir },
      { projects: [{ id: "root~proj~feat", path: source }], spawn: scriptedAdapter(calls) },
    );
    const expected = reviewClonePathFor(stateDir, "root~proj~feat", CHAIN, 1, 1);
    expect(out).toEqual({ path: expected, source: sourceReal, baseline: BASELINE, result: RESULT });
    expect(calls.map((call) => call.cwd)).toEqual([sourceReal, expected, expected, expected]);
    expect(calls[0]!.argv).toEqual(["git", "clone", "--shared", "--no-checkout", "--", sourceReal, expected]);
    expect(calls[1]!.argv).toEqual(["git", "checkout", "--detach", RESULT]);
    expect(calls[2]!.argv).toEqual(["git", "rev-parse", "--verify", "HEAD^{commit}"]);
    expect(calls[3]!.argv).toEqual(["git", "rev-parse", "--verify", `${BASELINE}^{commit}`]);
    expect(statSync(expected).mode & 0o777).toBe(0o700);
  });

  test.each([
    ["an uppercase baseline", { baseline: BASELINE.toUpperCase() }],
    ["a zero result", { result: "0".repeat(40) }],
    ["a fractional attempt", { attempt: 1.5 }],
    ["a zero attempt", { attempt: 0 }],
  ] as const)("refuses %s before any effect", async (_label, patch) => {
    const { stateDir } = materializeDirs();
    const calls: Array<{ argv: string[]; cwd: string }> = [];
    await expect(
      materializeReviewClone({ ...cloneInput(), stateDir, ...patch }, { projects: [{ id: "project", path: stateDir }], spawn: scriptedAdapter(calls) }),
    ).rejects.toBeInstanceOf(ReviewCloneError);
    expect(calls).toHaveLength(0);
    expect(existsSync(reviewCloneRoot(stateDir))).toBe(false);
  });

  test("refuses an explicit null attempt instead of defaulting it to 1", async () => {
    const { stateDir, source } = materializeDirs();
    const calls: Array<{ argv: string[]; cwd: string }> = [];
    await expect(
      materializeReviewClone(
        { ...cloneInput(), stateDir, attempt: null as unknown as number },
        { projects: [{ id: "project", path: source }], spawn: scriptedAdapter(calls) },
      ),
    ).rejects.toBeInstanceOf(ReviewCloneError);
    expect(calls).toHaveLength(0);
    expect(existsSync(reviewCloneRoot(stateDir))).toBe(false);
  });

  test.each([0, -1, 1.5, 600_001, 86_400_000, null] as const)(
    "refuses timeoutMs %j before any filesystem or Git effect",
    async (timeoutMs) => {
      const { stateDir, source } = materializeDirs();
      const calls: Array<{ argv: string[]; cwd: string }> = [];
      const caught = await materializeReviewClone(
        { ...cloneInput(), stateDir },
        {
          projects: [{ id: "project", path: source }],
          spawn: scriptedAdapter(calls),
          timeoutMs: timeoutMs as number,
        },
      ).catch((error) => error);
      expect(caught).toBeInstanceOf(ReviewCloneError);
      expect((caught as ReviewCloneError).phase).toBe("validation");
      expect(calls).toHaveLength(0);
      expect(existsSync(reviewCloneRoot(stateDir))).toBe(false);
    },
  );

  test("revalidates the reserved leaf immediately after clone and before checkout", async () => {
    const { stateDir, source } = materializeDirs();
    const leaf = reviewClonePathFor(stateDir, "project", CHAIN, 1, 1);
    const calls: Array<{ argv: string[]; cwd: string }> = [];
    const spawn = scriptedAdapter(calls, (argv) => {
      if (argv[1] === "clone") chmodSync(leaf, 0o755);
      return undefined;
    });
    const caught = await materializeReviewClone(
      { ...cloneInput(), stateDir },
      { projects: [{ id: "project", path: source }], spawn },
    ).catch((error) => error);
    expect(caught).toBeInstanceOf(ReviewCloneError);
    expect((caught as ReviewCloneError).phase).toBe("postcondition");
    expect(calls).toHaveLength(1);
  });

  test("a concurrent loser is refused at the reserved leaf without spawning Git", async () => {
    const { stateDir, source } = materializeDirs();
    const calls: Array<{ argv: string[]; cwd: string }> = [];
    const options = { projects: [{ id: "project", path: source }], spawn: scriptedAdapter(calls) };
    const settled = await Promise.allSettled([
      materializeReviewClone({ ...cloneInput(), stateDir }, options),
      materializeReviewClone({ ...cloneInput(), stateDir }, options),
    ]);
    const rejected = settled.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    expect(settled.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(ReviewCloneError);
    expect((rejected[0]!.reason as ReviewCloneError).phase).toBe("leaf");
    expect(calls).toHaveLength(4);
  });

  test("the pinned trusted Git executable passes its availability preflight", () => {
    expect(() => assertReviewCloneGitAvailable()).not.toThrow();
  });

  test.each([
    ["a clone status", 0, { status: 1 }, 1, "clone"],
    ["a clone timeout", 0, { timedOut: true }, 1, "clone"],
    ["truncated clone output", 0, { outputTruncated: true }, 1, "clone"],
    ["a checkout status", 1, { status: 1 }, 2, "checkout"],
    ["an uppercase HEAD", 2, { stdout: `${RESULT.toUpperCase()}\n` }, 3, "head"],
    ["a HEAD mismatch", 2, { stdout: `${BASELINE}\n` }, 3, "head"],
    ["extra HEAD output", 2, { stdout: `${RESULT}\n${RESULT}\n` }, 3, "head"],
    ["a baseline mismatch", 3, { stdout: `${RESULT}\n` }, 4, "baseline"],
  ] as const)("reports %s as a typed %s failure and keeps the reserved leaf", async (_label, index, replacement, expectedCalls, phase) => {
    const { stateDir, source } = materializeDirs();
    const calls: Array<{ argv: string[]; cwd: string }> = [];
    const spawn = scriptedAdapter(calls, (_argv, i) => (i === index ? replacement : undefined));
    const caught = await materializeReviewClone({ ...cloneInput(), stateDir }, { projects: [{ id: "project", path: source }], spawn }).catch((error) => error);
    expect(caught).toBeInstanceOf(ReviewCloneError);
    expect((caught as ReviewCloneError).phase).toBe(phase);
    expect(calls).toHaveLength(expectedCalls);
    const leaf = reviewClonePathFor(stateDir, "project", CHAIN, 1, 1);
    expect(existsSync(leaf)).toBe(true);
    expect((caught as Error).message).not.toContain(RESULT);
  });

  test("refuses an existing leaf or an unsafe parent without spawning Git", async () => {
    const leafCases: Array<[(stateDir: string) => void, ReviewClonePhase]> = [
      [
        (stateDir: string) => mkdirSync(reviewClonePathFor(stateDir, "project", CHAIN, 1, 1), { recursive: true, mode: 0o700 }),
        "leaf",
      ],
      [
        (stateDir: string) => {
          const leaf = reviewClonePathFor(stateDir, "project", CHAIN, 1, 1);
          mkdirSync(dirname(leaf), { recursive: true, mode: 0o700 });
          writeFileSync(leaf, "occupied");
        },
        "leaf",
      ],
      [
        (stateDir: string) => {
          const leaf = reviewClonePathFor(stateDir, "project", CHAIN, 1, 1);
          const target = join(stateDir, "leaf-target");
          mkdirSync(dirname(leaf), { recursive: true, mode: 0o700 });
          mkdirSync(target, { mode: 0o700 });
          symlinkSync(target, leaf);
        },
        "leaf",
      ],
    ];
    for (const [prepare, phase] of leafCases) {
      const { stateDir, source } = materializeDirs();
      prepare(stateDir);
      const calls: Array<{ argv: string[]; cwd: string }> = [];
      const caught = await materializeReviewClone(
        { ...cloneInput(), stateDir },
        { projects: [{ id: "project", path: source }], spawn: scriptedAdapter(calls) },
      ).catch((error) => error);
      expect(caught).toBeInstanceOf(ReviewCloneError);
      expect((caught as ReviewCloneError).phase).toBe(phase);
      expect(calls).toHaveLength(0);
    }
    const unsafeParent = materializeDirs();
    const chainParent = join(reviewCloneRoot(unsafeParent.stateDir), "project", CHAIN);
    mkdirSync(chainParent, { recursive: true, mode: 0o700 });
    chmodSync(chainParent, 0o755);
    const unsafeCalls: Array<{ argv: string[]; cwd: string }> = [];
    const unsafeCaught = await materializeReviewClone(
      { ...cloneInput(), stateDir: unsafeParent.stateDir },
      { projects: [{ id: "project", path: unsafeParent.source }], spawn: scriptedAdapter(unsafeCalls) },
    ).catch((error) => error);
    expect(unsafeCaught).toBeInstanceOf(ReviewCloneError);
    expect((unsafeCaught as ReviewCloneError).phase).toBe("parent");
    expect(statSync(chainParent).mode & 0o777).toBe(0o755);
    expect(unsafeCalls).toHaveLength(0);

    const linkedParent = materializeDirs();
    const linkTarget = join(linkedParent.stateDir, "project-link-target");
    mkdirSync(linkTarget, { mode: 0o700 });
    const linkedRoot = ensureReviewCloneRoot(linkedParent.stateDir).root;
    symlinkSync(linkTarget, join(linkedRoot, "project"));
    const linkedCalls: Array<{ argv: string[]; cwd: string }> = [];
    const linkedCaught = await materializeReviewClone(
      { ...cloneInput(), stateDir: linkedParent.stateDir },
      { projects: [{ id: "project", path: linkedParent.source }], spawn: scriptedAdapter(linkedCalls) },
    ).catch((error) => error);
    expect(linkedCaught).toBeInstanceOf(ReviewCloneError);
    expect((linkedCaught as ReviewCloneError).phase).toBe("parent");
    expect(linkedCalls).toHaveLength(0);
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

describe("production Git adapter", () => {
  test("pins its executable and replacement environment under a poisoned ambient env", () => {
    const projectRoot = resolve(mkdtempSync(join(tmpdir(), "review-clone-adapter-")));
    dirs.push(projectRoot);
    const init = Bun.spawnSync(["/usr/bin/git", "init", "--quiet"], {
      cwd: projectRoot,
      env: { PATH: "/usr/bin", HOME: projectRoot, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
    });
    expect(init.exitCode).toBe(0);
    const modulePath = new URL("../src/review-clone.ts", import.meta.url).pathname;
    const script = `import(${JSON.stringify(modulePath)}).then((m) => m.reviewCloneGitSpawn(["git", "rev-parse", "--git-dir"], { cwd: ${JSON.stringify(projectRoot)}, timeoutMs: 20000 })).then((r) => process.stdout.write(JSON.stringify({ status: r.status, stdout: r.stdout }))).catch((e) => { process.stderr.write(String(e)); process.exit(1); });`;
    const child = Bun.spawnSync([process.execPath, "-e", script], {
      env: { PATH: "/nonexistent", GIT_DIR: "/nonexistent", GIT_CONFIG_GLOBAL: "/nonexistent", GIT_CONFIG_SYSTEM: "/nonexistent", HOME: "/nonexistent" },
    });
    expect(child.exitCode).toBe(0);
    const parsed = JSON.parse(child.stdout.toString()) as { status: number; stdout: string };
    expect(parsed.status).toBe(0);
    expect(parsed.stdout.trim()).toBe(".git");
  });
});
