import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { SpawnFn } from "../src/msb.ts";
import { assertAssessmentEnvelope, reviewStageAtClone, STAGE_ASSESS_FAILED, STAGE_REVIEW_DUE, type OpContext } from "../src/service.ts";
import { GitGuardError } from "../src/gitguard.ts";
import { StateError } from "../src/state.ts";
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
  removeCreatedReviewClone,
  reviewCloneGitSpawn,
  reviewClonePathFor,
  reviewCloneRoot,
  type MaterializeReviewCloneInput,
  type ReviewClonePhase,
  type ReviewCloneSpawn,
} from "../src/review-clone.ts";
import { makeFakeGitDir } from "./helpers/fake-git-dir.ts";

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

  test("refuses a symlinked ancestor under the state directory and names the offending path", () => {
    const base = tempDir("review-clone-ancestor-link-");
    const target = join(base, "target");
    const alias = join(base, "alias");
    mkdirSync(join(target, "state"), { recursive: true });
    symlinkSync(target, alias);
    const caught = (() => {
      try {
        ensureReviewCloneRoot(join(alias, "state"));
        return undefined;
      } catch (error) {
        return error;
      }
    })();
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    // C3 owner ruling: a symlinked broker state folder is unsupported, and the
    // refusal names the offending (symlinked) path itself, not the path after it.
    expect(message).toContain("unsupported");
    expect(message).toContain("symbolic link");
    expect(message).toContain(alias);
    expect(message).not.toContain(join(alias, "state"));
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

  test("a configured project whose folder was removed does not stop the clone root", () => {
    const stateDir = tempDir("review-clone-removed-");
    const removed = join(stateDir, "removed-worktree");
    expect(ensureReviewCloneRoot(stateDir, { projectRoots: [removed] }).created).toBe(true);
  });

  test.each(["", "/", "/."])("a dangling link to the clone root is refused (suffix '%s')", (suffix) => {
    const base = tempDir("review-clone-dangling-");
    const stateDir = join(base, "state");
    mkdirSync(stateDir);
    const alias = join(base, "alias");
    symlinkSync(join(stateDir, REVIEW_CLONE_DIR_NAME), alias);
    expect(() => ensureReviewCloneRoot(stateDir, { projectRoots: [`${alias}${suffix}`] })).toThrow();
    expect(existsSync(join(stateDir, REVIEW_CLONE_DIR_NAME))).toBe(false);
  });

  test("a removed project below a linked folder is compared by its real path", () => {
    const base = tempDir("review-clone-linked-");
    const stateDir = join(base, "state");
    mkdirSync(stateDir);
    const link = join(base, "link");
    symlinkSync(stateDir, link);
    expect(() => ensureReviewCloneRoot(stateDir, { projectRoots: [join(link, REVIEW_CLONE_DIR_NAME)] })).toThrow(
      "inside a configured project root",
    );
  });

  test("a removed project path that contains the clone root is still refused", () => {
    const stateDir = tempDir("review-clone-removed-");
    const root = join(stateDir, REVIEW_CLONE_DIR_NAME);
    expect(() => ensureReviewCloneRoot(stateDir, { projectRoots: [root] })).toThrow("inside a configured project root");
    expect(existsSync(root)).toBe(false);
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

/** The scripted clone writes no files, but a clone path is accepted only with a valid `.git` directory (Q204). */
function fakeCloneGitDir(argv: string[]): undefined {
  if (argv[1] === "clone") makeFakeGitDir(argv.at(-1)!);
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
    const { stateDir, source: root } = materializeDirs();
    const source = join(root, "proj", "feat");
    mkdirSync(join(source, ".git"), { recursive: true });
    const sourceReal = realpathSync(source);
    const calls: Array<{ argv: string[]; cwd: string }> = [];
    const out = await materializeReviewClone(
      { ...cloneInput("root~proj~feat"), stateDir },
      { projects: [{ id: "root", path: root }], spawn: scriptedAdapter(calls) },
    );
    const expected = reviewClonePathFor(stateDir, "root~proj~feat", CHAIN, 1, 1);
    expect(out).toEqual({ path: expected, source: sourceReal, baseline: BASELINE, result: RESULT, created: true });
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

  test.each([
    ["a clone timeout", 0, { timedOut: true }, "clone", "git timed out"],
    ["truncated clone stdout", 0, { outputTruncated: true }, "clone", "git output exceeded its bound"],
    ["truncated checkout stderr", 1, { stderrTruncated: true }, "checkout", "git output exceeded its bound"],
    ["a null checkout exit", 1, { status: null }, "checkout", "git exited with status null"],
    ["a non-zero HEAD exit", 2, { status: 128 }, "head", "git exited with status 128"],
  ] as const)("names %s with its exact typed message", async (_label, index, replacement, phase, message) => {
    const { stateDir, source } = materializeDirs();
    const calls: Array<{ argv: string[]; cwd: string }> = [];
    const spawn = scriptedAdapter(calls, (_argv, i) => (i === index ? replacement : undefined));
    const caught = await materializeReviewClone({ ...cloneInput(), stateDir }, { projects: [{ id: "project", path: source }], spawn }).catch((error) => error);
    expect(caught).toBeInstanceOf(ReviewCloneError);
    expect((caught as ReviewCloneError).phase).toBe(phase);
    expect((caught as Error).message).toBe(`review-clone[${phase}]: ${message}`);
    expect(calls).toHaveLength(index + 1);
  });

  test("a spawn that throws is a clone-phase spawn failure, and a GitGuardError is a distinct guard phase", async () => {
    for (const [thrown, phase, message] of [
      [new Error("ENOENT"), "clone", "git could not be spawned"],
      [new GitGuardError("refused"), "guard", "git guard refused the repository-local configuration"],
    ] as const) {
      const { stateDir, source } = materializeDirs();
      const spawn: ReviewCloneSpawn = async () => {
        throw thrown;
      };
      const caught = await materializeReviewClone({ ...cloneInput(), stateDir }, { projects: [{ id: "project", path: source }], spawn }).catch((error) => error);
      expect(caught).toBeInstanceOf(ReviewCloneError);
      expect((caught as ReviewCloneError).phase).toBe(phase);
      expect((caught as Error).message).toBe(`review-clone[${phase}]: ${message}`);
    }
  });

  test("forwards timeoutMs to every Git leg, defaulting to 120000", async () => {
    for (const [requested, expected] of [[undefined, 120000], [4321, 4321]] as const) {
      const { stateDir, source } = materializeDirs();
      const seen: number[] = [];
      const calls: Array<{ argv: string[]; cwd: string }> = [];
      const inner = scriptedAdapter(calls);
      const spawn: ReviewCloneSpawn = async (argv, options) => {
        seen.push(options.timeoutMs);
        return inner(argv, options);
      };
      await materializeReviewClone(
        { ...cloneInput(), stateDir },
        { projects: [{ id: "project", path: source }], spawn, ...(requested === undefined ? {} : { timeoutMs: requested }) },
      );
      expect(seen).toEqual([expected, expected, expected, expected]);
    }
  });

  test("a leaf that vanishes during clone is a typed postcondition refusal, not a raw filesystem error", async () => {
    const { stateDir, source } = materializeDirs();
    const leaf = reviewClonePathFor(stateDir, "project", CHAIN, 1, 1);
    const calls: Array<{ argv: string[]; cwd: string }> = [];
    const spawn = scriptedAdapter(calls, (argv) => {
      if (argv[1] === "clone") rmSync(leaf, { recursive: true, force: true });
      return undefined;
    });
    const caught = await materializeReviewClone({ ...cloneInput(), stateDir }, { projects: [{ id: "project", path: source }], spawn }).catch((error) => error);
    expect(caught).toBeInstanceOf(ReviewCloneError);
    expect((caught as ReviewCloneError).phase).toBe("postcondition");
    expect((caught as Error).message).toBe("review-clone[postcondition]: the reserved clone leaf cannot be inspected");
    expect(calls).toHaveLength(1);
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

describe("C3: a symlinked broker state folder is unsupported", () => {
  function symlinkedState() {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "review-clone-state-link-")));
    dirs.push(base);
    const realState = join(base, "real-state");
    const source = join(base, "source");
    mkdirSync(realState, { mode: 0o700 });
    mkdirSync(source);
    const linkedState = join(base, "state-link");
    symlinkSync(realState, linkedState);
    return { base, realState, source, linkedState };
  }

  test("refuses a symlinked state directory, names the cause, and creates nothing at the real location", async () => {
    const { realState, source, linkedState } = symlinkedState();
    const calls: Array<{ argv: string[]; cwd: string }> = [];
    const caught = await materializeReviewClone(
      { ...cloneInput(), stateDir: linkedState },
      { projects: [{ id: "project", path: source }], spawn: scriptedAdapter(calls) },
    ).catch((error) => error);
    expect(caught).toBeInstanceOf(ReviewCloneError);
    expect((caught as ReviewCloneError).phase).toBe("root");
    const message = (caught as Error).message;
    expect(message).toContain("unsupported");
    expect(message).toContain("symbolic link");
    expect(message).toContain(linkedState); // the offending path is observable here (the gate stays path-free)
    expect(calls).toHaveLength(0);
    // Nothing this refused call created survives under the real state location.
    expect(existsSync(join(realState, REVIEW_CLONE_DIR_NAME))).toBe(false);
    expect(existsSync(join(linkedState, REVIEW_CLONE_DIR_NAME))).toBe(false);
  });

  test("C3 PIN: a pre-existing root and leaf not created by the refused call are never removed", async () => {
    const { realState, source, linkedState } = symlinkedState();
    const root = join(realState, REVIEW_CLONE_DIR_NAME);
    const leaf = reviewClonePathFor(realState, "project", CHAIN, 1, 1);
    mkdirSync(leaf, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    const calls: Array<{ argv: string[]; cwd: string }> = [];
    const caught = await materializeReviewClone(
      { ...cloneInput(), stateDir: linkedState },
      { projects: [{ id: "project", path: source }], spawn: scriptedAdapter(calls) },
    ).catch((error) => error);
    expect(caught).toBeInstanceOf(ReviewCloneError);
    expect((caught as ReviewCloneError).phase).toBe("root");
    // The created-gate is strict: only what THIS call created may be removed.
    expect(existsSync(root)).toBe(true);
    expect(existsSync(leaf)).toBe(true);
    expect(readdirSync(leaf)).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  test("P7 PIN: a missing stateDir keeps its raw ENOENT class, never the symlink message", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "review-clone-missing-state-")));
    dirs.push(base);
    const source = join(base, "source");
    mkdirSync(source);
    const missing = join(base, "absent-state");
    const calls: Array<{ argv: string[]; cwd: string }> = [];
    const caught = await materializeReviewClone(
      { ...cloneInput(), stateDir: missing },
      { projects: [{ id: "project", path: source }], spawn: scriptedAdapter(calls) },
    ).catch((error) => error);
    expect(caught).toBeInstanceOf(ReviewCloneError);
    expect((caught as ReviewCloneError).phase).toBe("root");
    expect((caught as Error).message).toContain("ENOENT");
    expect((caught as Error).message).not.toContain("unsupported");
    expect(existsSync(join(missing, REVIEW_CLONE_DIR_NAME))).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

describe("reviewStageAtClone refusals", () => {
  const chainRecord = (patch: Partial<ChainRecord> = {}): ChainRecord => ({
    id: CHAIN,
    projectID: "fixture",
    lane: "feature",
    maxStages: 5,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...patch,
  });
  const stageRecord = (patch: Partial<StageStatus> = {}): StageStatus => ({
    n: 1,
    sessionID: "session-1",
    state: "READY",
    baseline: BASELINE,
    result: RESULT,
    ...patch,
  });

  function helperSetup() {
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "review-clone-helper-")));
    dirs.push(stateDir);
    const source = join(stateDir, "source");
    mkdirSync(source, { mode: 0o700 });
    const ctx = { config: { stateDir, projects: [{ id: "fixture", path: source }], sddRuntime: { binary: "gentle-ai" } } } as unknown as OpContext;
    return { stateDir, ctx };
  }

  function helperInput(
    chain: ChainRecord,
    stage: StageStatus,
    gitCalls: Array<{ argv: string[]; cwd: string }>,
    reviewCalls: string[][],
    reviewFlags: { outputTruncated?: boolean; stderrTruncated?: boolean } = {},
  ) {
    return {
      input: { chainID: CHAIN, n: 1, acquire: async () => ({ chain, stage }) },
      seams: {
        // Test-only injection: the decision trigger never supplies these legs.
        gitSpawn: scriptedAdapter(gitCalls, fakeCloneGitDir),
        reviewSpawn: (async (argv: string[]) => {
          reviewCalls.push(argv);
          return {
            status: 0,
            stdout: JSON.stringify({ risk: "low", review_due: false }),
            stderr: "",
            timedOut: false,
            ...reviewFlags,
          };
        }) as SpawnFn,
      },
    };
  }

  test.each([
    ["a chain identity mismatch", { id: "c0123456789ac" }, {}, "stage review chain does not match the request"],
    ["a stage identity mismatch", {}, { n: 2 }, "stage review stage does not match the request"],
    ["a BUILDING stage", {}, { state: "BUILDING" as const }, "stage 1 is BUILDING, not READY or APPROVED"],
    ["a zero baseline", {}, { baseline: "0".repeat(40) }, "stage baseline is not a full commit id"],
    ["a missing result", {}, { result: undefined }, "stage has no full result commit"],
    ["a zero result", {}, { result: "0".repeat(40) }, "stage has no full result commit"],
    ["a zero attempt", {}, { attempt: 0 }, "stage attempt is invalid"],
    ["an explicit null attempt", {}, { attempt: null as unknown as number }, "stage attempt is invalid"],
    ["an unapproved project source", { projectID: "ghost" }, {}, "project ghost not in allowlist"],
  ] as const)("the helper refuses %s before any clone or review effect", async (_label, chainPatch, stagePatch, message) => {
    const { stateDir, ctx } = helperSetup();
    const gitCalls: Array<{ argv: string[]; cwd: string }> = [];
    const reviewCalls: string[][] = [];
    const { input, seams } = helperInput(chainRecord(chainPatch), stageRecord(stagePatch), gitCalls, reviewCalls);
    // The specific message proves each row is refused by its own guard, not an earlier one.
    await expect(reviewStageAtClone(ctx, input, seams)).rejects.toThrow(message);
    expect(gitCalls).toHaveLength(0);
    expect(reviewCalls).toHaveLength(0);
    expect(existsSync(reviewCloneRoot(stateDir))).toBe(false);
  });

  test.each([
    ["truncated stdout", { outputTruncated: true }],
    ["truncated stderr", { stderrTruncated: true }],
  ] as const)("a valid JSON body with %s is refused at the helper review-spawn seam", async (_label, flags) => {
    const { stateDir, ctx } = helperSetup();
    const gitCalls: Array<{ argv: string[]; cwd: string }> = [];
    const reviewCalls: string[][] = [];
    const { input, seams } = helperInput(chainRecord(), stageRecord(), gitCalls, reviewCalls, flags);
    const caught = await reviewStageAtClone(ctx, input, seams).catch((error) => error);
    expect(caught).toBeInstanceOf(SddRuntimeError);
    expect((caught as Error).message).toBe("review assess output exceeded its bound");
    expect(gitCalls).toHaveLength(4);
    expect(reviewCalls).toHaveLength(1);
  });

  test("a post-materialise assessment failure removes the clone the broker created", async () => {
    for (const reviewSpawn of [
      (() => ({ status: 1, stdout: "", stderr: "", timedOut: false })) as unknown as SpawnFn,
      (() => { throw new Error("ENOENT"); }) as unknown as SpawnFn,
    ]) {
      const { stateDir, ctx } = helperSetup();
      const gitCalls: Array<{ argv: string[]; cwd: string }> = [];
      const leaf = reviewClonePathFor(stateDir, "fixture", CHAIN, 1, 1);
      const caught = await reviewStageAtClone(
        ctx,
        { chainID: CHAIN, n: 1, acquire: async () => ({ chain: chainRecord(), stage: stageRecord() }) },
        { gitSpawn: scriptedAdapter(gitCalls, fakeCloneGitDir), reviewSpawn },
      ).catch((error) => error);
      expect(caught).toBeInstanceOf(SddRuntimeError);
      expect(gitCalls).toHaveLength(4);
      expect(existsSync(leaf)).toBe(false);
    }
  });

  test("a status-0 envelope is returned as produced and the helper discards the clone it created (corr-R3-002)", async () => {
    for (const [json, expectedRefusal] of [
      [{ review_due: true }, STAGE_REVIEW_DUE],
      [{ risk: "medium" }, STAGE_ASSESS_FAILED],
    ] as const) {
      const { stateDir, ctx } = helperSetup();
      const leaf = reviewClonePathFor(stateDir, "fixture", CHAIN, 1, 1);
      const gitCalls: Array<{ argv: string[]; cwd: string }> = [];
      const reviewCalls: string[][] = [];
      const value = await reviewStageAtClone(
        ctx,
        { chainID: CHAIN, n: 1, acquire: async () => ({ chain: chainRecord(), stage: stageRecord() }) },
        {
          gitSpawn: scriptedAdapter(gitCalls, fakeCloneGitDir),
          reviewSpawn: (async (argv: string[]) => {
            reviewCalls.push(argv);
            return { status: 0, stdout: JSON.stringify(json), stderr: "", timedOut: false };
          }) as SpawnFn,
        },
      );
      // The helper consumed ownership by discarding the clone, so the gate must never remove this pathname again.
      expect(value).toMatchObject({ status: 0, json, result: RESULT, clonePath: leaf, cloneCreated: false });
      expect(gitCalls).toHaveLength(4);
      expect(reviewCalls).toHaveLength(1);
      // The helper never decides, but it does not leave its reserved leaf behind for a
      // gate that abandoned this call (timed out) and will never observe the envelope.
      expect(existsSync(leaf)).toBe(false);
      // The refusal stays the gate's: the shared validator still refuses the envelope
      // it received, with the one generic, path-free mapped message.
      const refusal = (() => {
        try {
          assertAssessmentEnvelope(value);
          return undefined;
        } catch (error) {
          return error;
        }
      })();
      expect(refusal).toBeInstanceOf(StateError);
      expect((refusal as Error).message).toBe(expectedRefusal);
      expect((refusal as Error).message).not.toContain(stateDir);
      expect((refusal as Error).message).not.toContain("/");
    }
  });
});

describe("removeCreatedReviewClone", () => {
  const cloneAt = (path: string, created = true) => ({ path, source: "", baseline: BASELINE, result: RESULT, created });

  test("removes only a 0700 clone it created; a foreign path, a symlink leaf and an unsafe mode refuse", () => {
    const { stateDir } = materializeDirs();
    const leaf = reviewClonePathFor(stateDir, "project", CHAIN, 1, 1);
    mkdirSync(leaf, { recursive: true, mode: 0o700 });
    expect(removeCreatedReviewClone(stateDir, cloneAt(leaf, false))).toBe(false);
    expect(existsSync(leaf)).toBe(true);
    expect(removeCreatedReviewClone(stateDir, cloneAt(leaf))).toBe(true);
    expect(existsSync(leaf)).toBe(false);
    const outside = join(stateDir, "outside");
    mkdirSync(outside, { mode: 0o700 });
    expect(() => removeCreatedReviewClone(stateDir, cloneAt(outside))).toThrow(/review clone root/);
    const linked = reviewClonePathFor(stateDir, "project", CHAIN, 2, 1);
    mkdirSync(dirname(linked), { recursive: true, mode: 0o700 });
    const target = join(stateDir, "clone-target");
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, linked);
    expect(() => removeCreatedReviewClone(stateDir, cloneAt(linked))).toThrow(/symbolic link/);
    expect(lstatSync(linked).isSymbolicLink()).toBe(true);
    const unsafe = reviewClonePathFor(stateDir, "project", CHAIN, 3, 1);
    mkdirSync(unsafe, { mode: 0o755 });
    // mkdirSync's mode is masked by the process umask (host UMask=0077 creates 0700); chmod makes the fixture explicit.
    chmodSync(unsafe, 0o755);
    expect(() => removeCreatedReviewClone(stateDir, cloneAt(unsafe))).toThrow(/unsafe mode/);
    expect([existsSync(outside), existsSync(unsafe)]).toEqual([true, true]);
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

  test("helper -> materialiser -> real reviewAssess through the production Git adapter", async () => {
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "review-clone-composition-")));
    dirs.push(stateDir);
    const gitCalls: Array<{ argv: string[]; cwd: string }> = [];
    const reviewCalls: Array<{ argv: string[]; cwd?: string }> = [];
    const ctx = { config: { stateDir, projects: [{ id: "fixture", path: fixture }], sddRuntime: { binary: "gentle-ai" } } } as unknown as OpContext;
    const stage = { n: 1, sessionID: "session-1", state: "READY" as const, baseline: baseCommit, result: stageCommit };
    const acquire = async () => ({
      chain: { id: CHAIN, projectID: "fixture", lane: "feature" as const, maxStages: 5, createdAt: "2026-01-01T00:00:00.000Z" },
      stage,
    });
    // Snapshot the source BEFORE: every ref with its object id, the worktree
    // list and the working-tree status, so any mutation (not just a new branch) shows.
    const sourceState = () => ({
      refs: git(fixture, "for-each-ref", "--format=%(refname) %(objectname)"),
      head: git(fixture, "rev-parse", "HEAD"),
      worktrees: git(fixture, "worktree", "list", "--porcelain"),
      status: git(fixture, "status", "--porcelain=v1", "--untracked-files=all"),
    });
    const before = sourceState();
    // Observed AT review time, not after: the clone must already be checked out
    // at the stage commit with all four Git legs completed when assess starts.
    const atReview: Array<{ head: string; gitLegs: number }> = [];
    let completedGitLegs = 0;
    const reviewSpawn: SpawnFn = async (argv, options) => {
      reviewCalls.push({ argv, ...(options.cwd === undefined ? {} : { cwd: options.cwd }) });
      atReview.push({ head: git(options.cwd!, "rev-parse", "--verify", "HEAD^{commit}"), gitLegs: completedGitLegs });
      return { status: 0, stdout: JSON.stringify({ risk: "medium", review_due: false }), stderr: "", timedOut: false };
    };
    const out = await reviewStageAtClone(ctx, {
      chainID: CHAIN,
      n: 1,
      acquire,
    }, {
      gitSpawn: async (argv, options) => {
        gitCalls.push({ argv, cwd: options.cwd });
        const result = await reviewCloneGitSpawn(argv, options);
        // Counted only once the leg has RESOLVED, so the at-review count proves
        // completion, not initiation; the last leg is delayed to widen any race.
        if (gitCalls.length === 4) await new Promise((settle) => setTimeout(settle, 25));
        completedGitLegs += 1;
        return result;
      },
      reviewSpawn,
    });
    expect(out.clonePath).toBe(reviewClonePathFor(stateDir, "fixture", CHAIN, 1, 1));
    expect(out.result).toBe(stageCommit);
    expect(out.json).toEqual({ risk: "medium", review_due: false });
    expect(gitCalls).toHaveLength(4);
    expect(gitCalls[0]!.cwd).toBe(realpathSync(fixture));
    expect(gitCalls[0]!.argv.at(-1)).toBe(out.clonePath);
    expect(gitCalls.slice(1).map((call) => call.cwd)).toEqual([out.clonePath, out.clonePath, out.clonePath]);
    expect(reviewCalls).toEqual([
      {
        argv: ["gentle-ai", "review", "assess", "--cwd", out.clonePath, "--base-ref", baseCommit, "--committed-only", "--json"],
        cwd: out.clonePath,
      },
    ]);
    expect(git(out.clonePath, "rev-parse", "HEAD")).toBe(stageCommit);
    expect(atReview).toEqual([{ head: stageCommit, gitLegs: 4 }]);
    // `--verify <sha>^{commit}` fails for an absent object; a raw rev-parse would echo any SHA.
    expect(git(out.clonePath, "rev-parse", "--verify", `${baseCommit}^{commit}`)).toBe(baseCommit);
    expect(git(out.clonePath, "cat-file", "-t", baseCommit)).toBe("commit");
    expect(statSync(out.clonePath).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(out.clonePath, ".git/objects/info/alternates"), "utf8").trim()).toBe(join(realpathSync(fixture), ".git/objects"));
    expect(git(fixture, "branch", "--list").split("\n").filter(Boolean)).toEqual(["* main"]);
    expect(sourceState()).toEqual(before);
  });

  test("the production adapter accepts a clean source and refuses a repository-local core.editor exec key through a distinct guard phase", async () => {
    const guarded = realpathSync(mkdtempSync(join(tmpdir(), "review-clone-guarded-")));
    const guardedState = realpathSync(mkdtempSync(join(tmpdir(), "review-clone-guarded-state-")));
    const cleanState = realpathSync(mkdtempSync(join(tmpdir(), "review-clone-clean-")));
    dirs.push(guarded, guardedState, cleanState);
    git(guarded, "init", "-q", "-b", "main");
    writeFileSync(join(guarded, "file.txt"), "guarded\n");
    git(guarded, "add", "file.txt");
    git(guarded, "commit", "-q", "-m", "GUARDED");
    git(guarded, "config", "--local", "core.editor", "true");
    const guardedCommit = git(guarded, "rev-parse", "HEAD");

    // Clean-source success control through the same production adapter.
    const clean = await materializeReviewClone(
      { ...cloneInput("fixture"), stateDir: cleanState, baseline: baseCommit, result: stageCommit },
      { projects: [{ id: "fixture", path: fixture }] },
    );
    expect(git(clean.path, "rev-parse", "HEAD")).toBe(stageCommit);

    // Guard refusal: a repository-local exec key is refused before the clone child.
    const reviewCalls: string[][] = [];
    const ctx = { config: { stateDir: guardedState, projects: [{ id: "guarded", path: guarded }], sddRuntime: { binary: "gentle-ai" } } } as unknown as OpContext;
    const caught = await reviewStageAtClone(ctx, {
      chainID: CHAIN,
      n: 1,
      acquire: async () => ({
        chain: { id: CHAIN, projectID: "guarded", lane: "feature" as const, maxStages: 5, createdAt: "2026-01-01T00:00:00.000Z" },
        stage: { n: 1, sessionID: "session-1", state: "READY" as const, baseline: guardedCommit, result: guardedCommit },
      }),
    }, {
      gitSpawn: reviewCloneGitSpawn,
      reviewSpawn: (async (argv: string[]) => {
        reviewCalls.push(argv);
        return { status: 0, stdout: "{}", stderr: "", timedOut: false };
      }) as SpawnFn,
    }).catch((error) => error);
    expect(caught).toBeInstanceOf(ReviewCloneError);
    expect((caught as ReviewCloneError).phase).toBe("guard");
    expect((caught as Error).message).toContain("guard refused");
    expect((caught as Error).message).not.toContain("could not be spawned");
    const leaf = reviewClonePathFor(guardedState, "guarded", CHAIN, 1, 1);
    expect(existsSync(leaf)).toBe(true);
    expect(readdirSync(leaf)).toEqual([]);
    expect(existsSync(join(leaf, ".git"))).toBe(false);
    expect(reviewCalls).toHaveLength(0);

    // A generic spawn failure stays a distinct clone-phase error, never a guard claim.
    const genericState = realpathSync(mkdtempSync(join(tmpdir(), "review-clone-generic-")));
    dirs.push(genericState);
    const generic = await materializeReviewClone(
      { ...cloneInput("fixture"), stateDir: genericState },
      {
        projects: [{ id: "fixture", path: fixture }],
        spawn: async () => {
          throw new Error("spawn failed");
        },
      },
    ).catch((error) => error);
    expect(generic).toBeInstanceOf(ReviewCloneError);
    expect((generic as ReviewCloneError).phase).toBe("clone");
    expect((generic as Error).message).toContain("could not be spawned");
  });

  test("a materialisation failure keeps the leaf and never calls reviewAssess", async () => {
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "review-clone-fail-")));
    dirs.push(stateDir);
    const reviewCalls: unknown[] = [];
    const ctx = { config: { stateDir, projects: [{ id: "fixture", path: fixture }], sddRuntime: { binary: "gentle-ai" } } } as unknown as OpContext;
    const acquire = async () => ({
      chain: { id: CHAIN, projectID: "fixture", lane: "feature" as const, maxStages: 5, createdAt: "2026-01-01T00:00:00.000Z" },
      stage: { n: 1, sessionID: "session-1", state: "READY" as const, baseline: baseCommit, result: stageCommit },
    });
    const reviewSpawn: SpawnFn = async () => {
      reviewCalls.push(null);
      return { status: 0, stdout: "{}", stderr: "", timedOut: false };
    };
    const caught = await reviewStageAtClone(ctx, {
      chainID: CHAIN,
      n: 1,
      acquire,
    }, {
      gitSpawn: async () => ({ status: 1, stdout: "", stderr: "", timedOut: false }),
      reviewSpawn,
    }).catch((error) => error);
    expect(caught).toBeInstanceOf(ReviewCloneError);
    expect((caught as ReviewCloneError).phase).toBe("clone");
    expect(reviewCalls).toHaveLength(0);
    expect(existsSync(reviewClonePathFor(stateDir, "fixture", CHAIN, 1, 1))).toBe(true);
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

// Q201 U2 (S8-S10): virtual worktree ids and clone reuse, with a real linked worktree.
describe("Q201 U2: worktree clone reuse", () => {
  const ID = "wt~proj~feat";
  const git = (cwd: string, ...args: string[]): string => {
    const run = Bun.spawnSync(["git", "-c", "user.name=u2", "-c", "user.email=u2@example.invalid", ...args], {
      cwd,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
    return run.stdout.toString().trim();
  };

  function worktree() {
    const base = realpathSync(tempDir("review-clone-u2-"));
    const repo = join(base, "repo");
    const root = join(base, "wtroot");
    const source = join(root, "proj", "feat");
    const stateDir = join(base, "state");
    for (const dir of [repo, dirname(source), stateDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "file.txt"), "base\n");
    writeFileSync(join(repo, ".gitignore"), "ignored.txt\n");
    git(repo, "add", "--all");
    git(repo, "commit", "-q", "-m", "BASE");
    git(repo, "worktree", "add", "-q", "-b", "feat", source);
    const baseline = git(source, "rev-parse", "HEAD");
    writeFileSync(join(source, "file.txt"), "stage\n");
    git(source, "commit", "-q", "-am", "STAGE");
    const result = git(source, "rev-parse", "HEAD");
    const projects = [{ id: "wt", path: root }];
    const input = { stateDir, projectID: ID, chainID: CHAIN, stage: 1, baseline, result };
    const make = () => materializeReviewClone(input, { projects });
    const ctx = { config: { stateDir, projects, sddRuntime: { binary: "gentle-ai" } } } as unknown as OpContext;
    const assessed: string[] = [];
    const assess = (json: unknown, status = 0) => reviewStageAtClone(
      ctx,
      {
        chainID: CHAIN,
        n: 1,
        acquire: async () => ({
          chain: { id: CHAIN, projectID: ID, lane: "feature" as const, maxStages: 5, createdAt: "2026-01-01T00:00:00.000Z" },
          stage: { n: 1, sessionID: "session-1", state: "READY" as const, baseline, result },
        }),
      },
      {
        reviewSpawn: (async (_argv, options) => {
          assessed.push(options.cwd!);
          return { status, stdout: JSON.stringify(json), stderr: "", timedOut: false };
        }) as SpawnFn,
      },
    );
    return { base, source, stateDir, baseline, result, projects, input, make, assess, assessed, leaf: reviewClonePathFor(stateDir, ID, CHAIN, 1, 1) };
  }

  const refusedLeaf = async (run: () => Promise<unknown>) => {
    const caught = await run().catch((error) => error);
    expect(caught).toBeInstanceOf(ReviewCloneError);
    expect((caught as ReviewCloneError).phase).toBe("leaf");
  };

  test("S8/S9: a virtual id clones a real linked worktree and a second call reuses it", async () => {
    const w = worktree();
    expect(await w.make()).toMatchObject({ path: w.leaf, source: w.source, created: true });
    // Provider state lives under .git and must not make the clone dirty.
    mkdirSync(join(w.leaf, ".git", "gentle-ai"));
    writeFileSync(join(w.leaf, ".git", "gentle-ai", "review-state.json"), "{}");
    expect(await w.make()).toMatchObject({ path: w.leaf, source: w.source, created: false });
    await expect(materializeReviewClone({ ...w.input, projectID: "wt~proj~gone" }, { projects: w.projects }))
      .rejects.toThrow("project is not in the trusted allowlist");
  });

  test.each([
    ["a moved HEAD", (w: ReturnType<typeof worktree>) => { git(w.leaf, "checkout", "-q", "--detach", w.baseline); }],
    ["a wrong mode", (w: ReturnType<typeof worktree>) => { chmodSync(w.leaf, 0o755); }],
    ["a symlink leaf", (w: ReturnType<typeof worktree>) => {
      renameSync(w.leaf, join(w.base, "moved"));
      symlinkSync(join(w.base, "moved"), w.leaf);
    }],
    ["a symlinked .git", (w: ReturnType<typeof worktree>) => {
      renameSync(join(w.leaf, ".git"), join(w.base, "moved-git"));
      symlinkSync(join(w.base, "moved-git"), join(w.leaf, ".git"));
    }],
    ["a missing baseline", (w: ReturnType<typeof worktree>) => { w.input.baseline = "c".repeat(40); }],
    ["a changed file", (w: ReturnType<typeof worktree>) => { writeFileSync(join(w.leaf, "file.txt"), "lie\n"); }],
    ["a staged change", (w: ReturnType<typeof worktree>) => {
      writeFileSync(join(w.leaf, "file.txt"), "lie\n");
      git(w.leaf, "add", "file.txt");
    }],
    ["an untracked file", (w: ReturnType<typeof worktree>) => { writeFileSync(join(w.leaf, "extra.txt"), "x"); }],
    ["an ignored file", (w: ReturnType<typeof worktree>) => { writeFileSync(join(w.leaf, "ignored.txt"), "x"); }],
    ["an assume-unchanged entry", (w: ReturnType<typeof worktree>) => {
      git(w.leaf, "update-index", "--assume-unchanged", "file.txt");
      writeFileSync(join(w.leaf, "file.txt"), "lie\n");
    }],
    ["a skip-worktree entry", (w: ReturnType<typeof worktree>) => {
      git(w.leaf, "update-index", "--skip-worktree", "file.txt");
      writeFileSync(join(w.leaf, "file.txt"), "lie\n");
    }],
    ["a replace ref", (w: ReturnType<typeof worktree>) => { git(w.leaf, "replace", w.result, w.baseline); }],
    ["a redirected work tree", (w: ReturnType<typeof worktree>) => { git(w.leaf, "config", "core.worktree", w.source); }],
  ] as const)("S9: refuses to reuse a clone with %s and deletes nothing", async (_label, damage) => {
    const w = worktree();
    await w.make();
    expect(await w.make()).toMatchObject({ created: false }); // positive control
    damage(w);
    await refusedLeaf(w.make);
    expect(existsSync(join(w.leaf, ".git"))).toBe(true);
  });

  test("Q204: a filter command planted in the clone's git config never runs on the host", async () => {
    const w = worktree();
    await w.make();
    const marker = join(w.base, "ran");
    git(w.leaf, "config", "filter.x.clean", `touch ${marker}; cat`);
    writeFileSync(join(w.leaf, ".git", "info", "attributes"), "* filter=x\n");
    writeFileSync(join(w.leaf, "file.txt"), "stage\n"); // same content, new stat data: status reads the file again
    await refusedLeaf(w.make);
    expect(existsSync(marker)).toBe(false);
    git(w.leaf, "status", "--porcelain"); // positive control: an unguarded status runs the command
    expect(existsSync(marker)).toBe(true);
  });

  test("S9: reuses a clone whose tracked path list is larger than the default output limit", async () => {
    const w = worktree();
    for (let i = 0; i < 2800; i++) writeFileSync(join(w.source, `${i}-${"p".repeat(200)}`), "");
    git(w.source, "add", "--all");
    git(w.source, "commit", "-q", "-m", "MANY");
    w.input.result = git(w.source, "rev-parse", "HEAD");
    expect(await w.make()).toMatchObject({ created: true });
    expect(await w.make()).toMatchObject({ created: false });
    // The larger list still finds a hidden change.
    git(w.leaf, "update-index", "--assume-unchanged", "file.txt");
    await refusedLeaf(w.make);
  });

  test("S10: a due or failed assessment deletes a new clone and keeps a reused one", async () => {
    for (const [json, status] of [[{ review_due: true }, 0], [{}, 1]] as const) {
      const w = worktree();
      await w.assess(json, status).catch(() => {});
      expect(existsSync(w.leaf)).toBe(false);
      await w.make();
      await w.assess(json, status).catch(() => {});
      expect(w.assessed).toEqual([w.leaf, w.leaf]); // both refusals came from the assessment
      expect(existsSync(w.leaf)).toBe(true);
    }
  });

  test("S10: the creator cannot delete a clone that a later call reused", async () => {
    const w = worktree();
    const alone = await w.make();
    expect(removeCreatedReviewClone(w.stateDir, alone)).toBe(true);
    const creator = await w.make();
    await w.make();
    expect(removeCreatedReviewClone(w.stateDir, creator)).toBe(false);
    expect(existsSync(w.leaf)).toBe(true);
    // The owner removes the leaf: the next creation owns it again.
    rmSync(w.leaf, { recursive: true });
    expect(removeCreatedReviewClone(w.stateDir, await w.make())).toBe(true);
  });
});
