import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guestProcessReply } from "./helpers/guest-processes.ts";
import { divergenceIndexPathFor } from "../src/artifacts.ts";
import { defaultConfig } from "../src/config.ts";
import { GIT_OUTPUT_MAX_BYTES } from "../src/gitops.ts";
import { buildApplyResultOp, buildKeepResultOp, buildPrepareResultOp, type OpContext } from "../src/service.ts";
import type { BrokerRequestEnvelope, SessionRecord, SessionState } from "../src/types.ts";

/** One recorded spawn: the argv vector plus the options the broker passed. */
interface RecordedSpawn {
  argv: string[];
  opts?: { env?: Record<string, string>; maxOutputBytes?: number; cwd?: string };
}

interface ApplyFixtureOptions {
  /** `git ls-files -s -z` (the snapshot index) output. */
  indexStdout?: string;
  /** `git ls-tree -r -z <baseline>` output. */
  baselineStdout?: string;
  /** The B->C delta (`git diff --name-only -z`). */
  deltaStdout?: string;
  /** Make the delta listing fail closed on a byte-capped (truncated) read. */
  deltaFailure?: "truncated";
  /** Make the `git add -A` snapshot fail (the strict divergence read's own throw). */
  addFailure?: boolean;
  /** Make one divergence listing incomplete. */
  listingFailure?: { listing: "ls-files" | "ls-tree"; result: { status?: number; outputTruncated?: true } };
  /** Records every spawn with its options, so env pinning can be asserted. */
  callOpts?: RecordedSpawn[];
}

function makeApplyContext(
  rawDiff: string,
  calls: string[][],
  patchStdout = "",
  stateDir = "/tmp/opencode-sandbox-apply-test",
  onGitAdd?: () => void,
  options: ApplyFixtureOptions = {},
): OpContext {
  const indexStdout = options.indexStdout ?? "100644 base 0\topenspec/link\u0000";
  const baselineStdout = options.baselineStdout ?? "100644 blob base\topenspec/link\u0000";
  const deltaStdout = options.deltaStdout ?? "openspec/link\u0000";
  let record: SessionRecord = {
    sessionID: "apply-session",
    projectID: "repo",
    state: "RESULT_READY",
    workerName: "worker-apply-session",
    workerState: "ACTIVE",
    baselineRef: "refs/opencode-sandbox/baseline/apply-session",
    resultRef: "refs/opencode-sandbox/result/apply-session",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  const store = {
    get: () => record,
    // applyResult clears workerName + sets DESTROYED only after a CONFIRMED
    // release (Tier 2 item 15); the fake store needs the same mutation seam.
    touch: (_sessionID: string, patch: Partial<SessionRecord> = {}) => {
      record = { ...record, ...patch };
      return record;
    },
    transition: (_sessionID: string, from: SessionState, to: SessionState, patch: Partial<SessionRecord> = {}) => {
      if (record.state !== from) throw new Error(`unexpected state ${record.state}, expected ${from}`);
      record = { ...record, ...patch, state: to };
      return record;
    },
  };

  // Model the byte cap and overflow flag the REAL spawn boundary emits so an
  // over-cap output is refused rather than silently completed (Tier 4 item 58).
  const ok = (stdout = "", opts?: { maxOutputBytes?: number }) => {
    const cap = opts?.maxOutputBytes ?? Number.POSITIVE_INFINITY;
    const bytes = Buffer.byteLength(stdout, "utf8");
    return {
      status: 0,
      stdout: bytes > cap ? Buffer.from(stdout, "utf8").subarray(0, cap).toString("utf8") : stdout,
      stderr: "",
      timedOut: false,
      outputTruncated: bytes > cap,
      stderrTruncated: false,
    };
  };

  return {
    config: defaultConfig({
      stateDir,
      projects: [{ id: "repo", path: "/repo" }],
    }),
    store,
    adapter: {
      stop: async () => undefined,
      remove: async () => undefined,
    },
    pool: { allocations: [] },
    hostRead: { has: () => false },
    logger: {},
    resources: {},
    budget: {},
    git: {
      runnerMode: "real",
      spawn: async (argv: string[], opts?: { env?: Record<string, string>; maxOutputBytes?: number; cwd?: string }) => {
        calls.push(argv);
        options.callOpts?.push({ argv, opts });
        if (argv.includes("add")) {
          onGitAdd?.();
          if (options.addFailure === true) {
            return { status: 128, stdout: "", stderr: "fatal: cannot stage", timedOut: false };
          }
          return ok("", opts);
        }
        // Q163 BINDING: applyResult is the STRICT path. It must never consult
        // the untracked host listing, and its snapshot spawns must all carry the
        // pinned exclude rules. An `-o` vector reaching here fails the test.
        if (argv.includes("ls-files") && argv.includes("-o")) {
          throw new Error(`strict apply spawns no untracked listing: ${argv.join(" ")}`);
        }
        const listing = options.listingFailure;
        if (listing !== undefined && argv.includes(listing.listing)) {
          return { ...ok(listing.listing === "ls-files" ? indexStdout : baselineStdout, opts), stderr: "listing failed", ...listing.result };
        }
        if (argv.includes("ls-files") && argv.includes("-s")) return ok(indexStdout, opts);
        if (argv.includes("ls-tree")) return ok(baselineStdout, opts);
        if (argv.includes("--name-only")) {
          if (options.deltaFailure === "truncated") {
            // A byte-capped delta whose retained prefix happens to end EXACTLY
            // on a NUL boundary: parseNulDelimitedPaths sees a well-formed,
            // complete-looking SUBSET, so only the truncation flag can refuse it.
            const subset = "openspec/link\u0000";
            return { ...ok(subset, opts), outputTruncated: true };
          }
          return ok(deltaStdout, opts);
        }
        if (argv.includes("--raw")) return ok(rawDiff, opts);
        if (argv.includes("diff")) return ok(patchStdout, opts);
        // Fixture-vacuity guard: an ls-files vector this fixture does not model
        // is a bug, never an empty success.
        if (argv.includes("ls-files")) throw new Error(`unmocked ls-files argv: ${argv.join(" ")}`);
        return ok("", opts);
      },
    },
  } as unknown as OpContext;
}

/**
 * Capture the plain preview artifact's bytes at the moment the real
 * `git apply` runs (not the `--check` dry run), before any GC can remove it.
 */
function capturePreviewAtApply(
  ctx: OpContext,
  stateDir: string,
): { get: () => string | undefined } {
  const original = ctx.git.spawn;
  let captured: string | undefined;
  let called = false;
  ctx.git.spawn = async (argv: string[]) => {
    if (argv.includes("apply") && !argv.includes("--check")) {
      called = true;
      captured = readFileSync(
        join(stateDir, "apply-preview", "apply-session.diff"),
        "utf8",
      );
    }
    return original(argv);
  };
  return { get: () => (called ? captured : undefined) };
}

/** The delta listing the fixture actually served to the B->C read. */
function captureDeltaListing(ctx: OpContext): { get: () => string[] } {
  const original = ctx.git.spawn;
  let listing: string[] = [];
  ctx.git.spawn = async (argv, opts) => {
    const r = await original(argv, opts);
    if (argv.includes("--name-only")) listing = r.stdout.split("\u0000").filter(Boolean);
    return r;
  };
  return { get: () => listing };
}

const applyRequest: BrokerRequestEnvelope = {
  version: 1,
  id: "apply-request",
  operation: "applyResult",
  sessionID: "apply-session",
  payload: { confirm: "APPLY" },
};

describe("broker apply raw-diff safety checks", () => {
  test("rejects symlink and submodule changes before patch validation", async () => {
    const calls: string[][] = [];
    const ctx = makeApplyContext(
      [
        ":000000 120000 0000000000000000000000000000000000000000 111111111111 A\topenspec/link",
        ":000000 160000 0000000000000000000000000000000000000000 222222222222 A\topenspec/submodule",
      ].join("\n") + "\n",
      calls,
    );

    await expect(buildApplyResultOp(ctx)(applyRequest)).rejects.toThrow(/unsafe symlink\/submodule/);
    expect(calls.some((argv) => argv.includes("--raw"))).toBe(true);
    expect(calls.some((argv) => argv.includes("apply"))).toBe(false);
  });

  test.each([
    ["is not valid UTF-8", { stdoutLossy: true }],
    ["is truncated", { outputTruncated: true }],
  ])("refuses a patch that %s before it writes the patch, and keeps the result", async (_name, flags) => {
    const stateDir = mkdtempSync(join(tmpdir(), "apply-lossy-"));
    try {
      const calls: string[][] = [];
      const ctx = makeApplyContext("", calls, "+line\n", stateDir);
      const original = ctx.git.spawn;
      ctx.git.spawn = async (argv, opts) => {
        const result = await original(argv, opts);
        const isPatch = argv[1] === "diff" && !argv.includes("--raw") && !argv.includes("--name-only");
        return isPatch ? { ...result, ...flags } : result;
      };
      await expect(buildApplyResultOp(ctx)(applyRequest)).rejects.toThrow(/the patch cannot be read without loss/);
      expect(calls.some((argv) => argv.includes("apply"))).toBe(false);
      expect(ctx.store.get("apply-session")?.state).toBe("RESULT_READY");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("the patch and the write ignore the whitespace and diff driver settings of the repository", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "apply-whitespace-"));
    try {
      const calls: string[][] = [];
      await buildApplyResultOp(makeApplyContext("", calls, "+line  \n", stateDir))(applyRequest);
      const applies = calls.filter((argv) => argv[1] === "apply");
      expect(applies).toHaveLength(2);
      for (const argv of applies) expect(argv).toContain("--whitespace=nowarn");
      // A text conversion or an external diff driver would put other bytes in the patch.
      const patch = calls.find((argv) => argv[1] === "diff" && !argv.includes("--raw") && !argv.includes("--name-only"));
      expect(patch).toContain("--no-textconv");
      expect(patch).toContain("--no-ext-diff");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("rejects malformed raw metadata before patch validation", async () => {
    const calls: string[][] = [];
    const ctx = makeApplyContext("not a raw diff\n", calls);

    await expect(buildApplyResultOp(ctx)(applyRequest)).rejects.toThrow(/raw metadata malformed/);
    expect(calls.some((argv) => argv.includes("apply"))).toBe(false);
  });

  test("applies deltas larger than the configured review cap when the complete artifact exists", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "apply-over-limit-"));
    try {
      const calls: string[][] = [];
      const largePatch = Array.from({ length: 1000 }, (_, i) => `+line ${i}`).join("\n") + "\n";
      const ctx = makeApplyContext("", calls, largePatch, stateDir);
      const atApply = capturePreviewAtApply(ctx, stateDir);
      const result = (await buildApplyResultOp(ctx)(applyRequest)) as {
        applied?: boolean;
        applyPreview?: { previewTruncated?: boolean; preview?: string; totalLines?: number };
        applyPreviewFiles?: { plain?: string; ansi?: string };
      };
      expect(result).toMatchObject({ applied: true });
      expect(calls.some((argv) => argv.includes("apply"))).toBe(true);
      // The approval metadata must be bounded even when the applied delta is not:
      // exact counts, a truncation marker, and a capped preview.
      expect(result.applyPreview?.previewTruncated).toBe(true);
      expect(result.applyPreview?.totalLines).toBe(1001);
      expect(result.applyPreview?.preview?.split("\n").length).toBe(401);
      // Both stable artifact paths are surfaced in the apply result, and the
      // complete diff (not the bounded preview) was on disk when `git apply`
      // ran — the approval was never blind.
      expect(result.applyPreviewFiles?.plain).toBe(
        join(stateDir, "apply-preview", "apply-session.diff"),
      );
      expect(result.applyPreviewFiles?.ansi).toBe(
        join(stateDir, "apply-preview", "apply-session.ansi.diff"),
      );
      expect(atApply.get()).toBe(largePatch);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test.each([
    ["the patch still applies: the host is unchanged", 0, "", /host unchanged/, /PARTLY/],
    ["the patch no longer applies: some files were written", 1, "", /PARTLY changed/, /host unchanged/],
    ["the patch applies with a mode warning: a mode was written", 0, "warning: run.sh has type 100755, expected 100644", /PARTLY changed/, /host unchanged/],
  ])("a failed git apply reports what it left behind; %s", async (_name, recheck, warning, says, neverSays) => {
    const stateDir = mkdtempSync(join(tmpdir(), "apply-partial-"));
    try {
      const ctx = makeApplyContext("", [], "+line\n", stateDir);
      const original = ctx.git.spawn;
      let failed = false;
      ctx.git.spawn = async (argv, opts) => {
        if (!argv.includes("apply")) return original(argv, opts);
        if (argv.includes("--check")) return { status: failed ? recheck : 0, stdout: "", stderr: failed ? warning : "", timedOut: false };
        failed = true;
        return { status: 1, stdout: "", stderr: "error: unable to write file", timedOut: false };
      };
      const error = (await buildApplyResultOp(ctx)(applyRequest).catch((err) => err)) as Error;
      expect(error.message).toMatch(says);
      expect(error.message).not.toMatch(neverSays);
      const kept = ctx.store.get("apply-session")!;
      expect(kept.state).toBe("RESULT_READY");
      expect(kept.error).toMatch(says);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("applies a delta at or under the preview cap unchanged", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "apply-under-limit-"));
    try {
      const calls: string[][] = [];
      const smallPatch = "+added line\n";
      const ctx = makeApplyContext("", calls, smallPatch, stateDir);
      const atApply = capturePreviewAtApply(ctx, stateDir);
      const result = (await buildApplyResultOp(ctx)(applyRequest)) as {
        applied?: boolean;
        applyPreview?: { previewTruncated?: boolean; totalLines?: number };
        applyPreviewFiles?: { plain?: string };
      };
      expect(result).toMatchObject({ applied: true });
      expect(calls.some((argv) => argv.includes("apply"))).toBe(true);
      expect(result.applyPreview?.previewTruncated).toBe(false);
      expect(atApply.get()).toBe(smallPatch);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("refuses when the complete preview artifact cannot be written", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "apply-no-preview-"));
    try {
      // A regular file where the apply-preview DIRECTORY must be makes the
      // artifact write fail closed. The complete delta is then unavailable to
      // the reviewer, so the apply must be refused before any mutation.
      writeFileSync(join(stateDir, "apply-preview"), "not a directory");
      const calls: string[][] = [];
      const ctx = makeApplyContext("", calls, "+added line\n", stateDir);

      await expect(buildApplyResultOp(ctx)(applyRequest)).rejects.toThrow(
        /apply-preview artifact unavailable/,
      );
      // No apply ran, the result ref is retained, and the state is back to
      // RESULT_READY so the reviewer can re-inspect and retry.
      expect(calls.some((argv) => argv.includes("apply"))).toBe(false);
      expect(ctx.store.get("apply-session")?.state).toBe("RESULT_READY");
      expect(ctx.store.get("apply-session")?.resultRef).toBe(
        "refs/opencode-sandbox/result/apply-session",
      );
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// S16 divergence temp index hygiene
// ---------------------------------------------------------------------------

describe("hostDivergence stale temp index", () => {
  test("a stale divergence index is unlinked before staging and apply still succeeds", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "apply-stale-index-"));
    try {
      const stale = divergenceIndexPathFor(stateDir, "apply-session");
      mkdirSync(join(stateDir, "tmp"), { recursive: true });
      writeFileSync(stale, "stale-index-bytes");
      let staleAtAdd: boolean | undefined;
      const calls: string[][] = [];
      const ctx = makeApplyContext("", calls, "", stateDir, () => {
        staleAtAdd = existsSync(stale);
      });

      const result = (await buildApplyResultOp(ctx)(applyRequest)) as {
        applied?: boolean;
      };

      expect(result).toMatchObject({ applied: true });
      // The stale file must be gone BEFORE `git add -A`, not merely cleaned up
      // afterwards by the finally block, so it can never be reused as the
      // staging index.
      expect(staleAtAdd).toBe(false);
      expect(existsSync(stale)).toBe(false);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Q163: applyResult is the STRICT S16 path. It exempts nothing, reads no
// untracked listing, and keeps pre-Q163 refusal semantics; the exemption is
// scoped to the chained apply only (staging-stage-decisions.test.ts).
// ---------------------------------------------------------------------------

describe("S16 strict scope in applyResult (Q163)", () => {
  test("AC5: a real-index-untracked host file STILL refuses, and no untracked listing is read", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "apply-untracked-outside-"));
    try {
      const calls: string[][] = [];
      const ctx = makeApplyContext("", calls, "+added line\n", stateDir, undefined, {
        // The fixture models the REAL snapshot shape, not a `-o` listing: `git
        // add -A` stages the untracked file into the throwaway index, so the
        // snapshot side reports it while the baseline does not. A
        // genuinely-untracked (`-o`) listing is never read on this path — the
        // fixture throws if one is spawned. On the STRICT path (applyResult)
        // that is plain divergence: nothing exempts it.
        indexStdout: "100644 base 0\topenspec/link\u0000100644 fresh 0\tAGENTS.md\u0000",
      });

      await expect(buildApplyResultOp(ctx)(applyRequest)).rejects.toThrow(/diverged/);
      // Refused, not applied; the record is back at RESULT_READY with the reason
      // and the result ref intact, so the reviewer can still inspect it.
      expect(ctx.store.get("apply-session")?.state).toBe("RESULT_READY");
      expect(ctx.store.get("apply-session")?.error).toMatch(/host diverged from baseline/);
      expect(ctx.store.get("apply-session")?.resultRef).toBe(
        "refs/opencode-sandbox/result/apply-session",
      );
      expect(calls.some((argv) => argv.includes("apply"))).toBe(false);
      // STRUCTURAL PROOF, not a value check: the fixture THROWS if any spawn
      // carries the `-o` vector, so reaching this line proves the strict path
      // never reads an untracked listing at all (the exemption is not merely
      // inactive here — it is not consulted).
      expect(calls.some((argv) => argv.includes("-o"))).toBe(false);
      // Positive control: divergence really was compared (the snapshot ran), so
      // the refusal above is not a fixture that failed earlier for another reason.
      expect(calls.some((argv) => argv.includes("-s"))).toBe(true);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("AC5 clean-apply control: a clean host still applies through the strict path", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "apply-strict-clean-"));
    try {
      const calls: string[][] = [];
      const ctx = makeApplyContext("", calls, "+added line\n", stateDir);

      const result = (await buildApplyResultOp(ctx)(applyRequest)) as { applied?: boolean };
      expect(result.applied).toBe(true);
      expect(calls.some((argv) => argv.includes("apply"))).toBe(true);
      expect(calls.some((argv) => argv.includes("-o"))).toBe(false);
      expect(ctx.store.get("apply-session")?.state).toBe("APPLIED");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("AC7: a tracked edit or deletion outside any delta still refuses, and restoring the baseline applies", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "apply-strict-tracked-"));
    try {
      // The exercised delta is DISJOINT from the path under test: it names only
      // `other/path`, so `openspec/link` is genuinely OUTSIDE it — proven below
      // against the listing each run was served, not by this comment.
      const outsideDelta = "other/path\u0000";
      // (a) a TRACKED path whose snapshot blob differs from the baseline's. The
      // strict path has no delta at all, so no exemption can reach it.
      const edited = makeApplyContext("", [], "+added line\n", stateDir, undefined, {
        indexStdout: "100644 edited 0\topenspec/link\u0000",
        deltaStdout: outsideDelta,
      });
      const editedDelta = captureDeltaListing(edited);
      await expect(buildApplyResultOp(edited)(applyRequest)).rejects.toThrow(/diverged/);
      expect(edited.store.get("apply-session")?.state).toBe("RESULT_READY");
      expect(editedDelta.get()).toEqual(["other/path"]);
      expect(editedDelta.get()).not.toContain("openspec/link");
      // Restoring the baseline bytes lets the same session apply.
      const restored = makeApplyContext("", [], "+added line\n", stateDir);
      expect(await buildApplyResultOp(restored)(applyRequest)).toMatchObject({ applied: true });

      // (b) a TRACKED path deleted from the snapshot: baseline presence alone
      // reports it, so again there is no delta that could exempt it.
      const deleted = makeApplyContext("", [], "+added line\n", stateDir, undefined, {
        indexStdout: "",
        deltaStdout: outsideDelta,
      });
      const deletedDelta = captureDeltaListing(deleted);
      await expect(buildApplyResultOp(deleted)(applyRequest)).rejects.toThrow(/diverged/);
      expect(deleted.store.get("apply-session")?.state).toBe("RESULT_READY");
      expect(deletedDelta.get()).toEqual(["other/path"]);
      expect(deletedDelta.get()).not.toContain("openspec/link");
      expect(await buildApplyResultOp(makeApplyContext("", [], "+added line\n", stateDir))(applyRequest)).toMatchObject({
        applied: true,
      });
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("D6: an operator-exported GIT_INDEX_FILE does not perturb the strict path", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "apply-strict-git-index-"));
    const saved = process.env.GIT_INDEX_FILE;
    process.env.GIT_INDEX_FILE = "/tmp/host-index";
    try {
      const calls: string[][] = [];
      const ctx = makeApplyContext("", calls, "+added line\n", stateDir);
      // The guard lives in the EXEMPTION branch only: the strict path reads no
      // untracked listing, so an inherited GIT_INDEX_FILE cannot scope anything
      // and the pre-Q163 behaviour is preserved exactly.
      const result = (await buildApplyResultOp(ctx)(applyRequest)) as { applied?: boolean };
      expect(result.applied).toBe(true);
      expect(calls.some((argv) => argv.includes("-o"))).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = saved;
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("D6: every strict-mode spawn carries GIT_INDEX_FILE, so none reads the real index", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "apply-strict-env-pin-"));
    try {
      const calls: string[][] = [];
      const callOpts: RecordedSpawn[] = [];
      // The untracked file would be exempt on the SCOPED path; on the strict path
      // it is divergence. This test asserts the ENV of the snapshot spawns, and
      // the refusal is the proof they ran.
      const ctx = makeApplyContext("", calls, "+added line\n", stateDir, undefined, {
        indexStdout: "100644 base 0\topenspec/link\u0000100644 fresh 0\tAGENTS.md\u0000",
        callOpts,
      });

      await expect(buildApplyResultOp(ctx)(applyRequest)).rejects.toThrow(/diverged/);

      const snapshotSpawns = callOpts.filter((c) =>
        ["add", "-s", "ls-tree"].some((token) => c.argv.includes(token)) &&
        !c.argv.includes("-o"),
      );
      expect(snapshotSpawns.length).toBeGreaterThanOrEqual(3);
      for (const spawn of snapshotSpawns) {
        // The temp index is pinned on EVERY strict spawn: a spawn that dropped it
        // would consult the host's real index and change what divergence means.
        expect(spawn.opts?.env?.GIT_INDEX_FILE, spawn.argv.join(" ")).toBe(
          divergenceIndexPathFor(stateDir, "apply-session"),
        );
        expect(spawn.opts?.env?.GIT_DIR, spawn.argv.join(" ")).toBe("/repo/.git");
        // D7: the exclude-rule pins are UNCONDITIONAL on snapshot spawns.
        expect(spawn.opts?.env?.GIT_CONFIG_NOSYSTEM, spawn.argv.join(" ")).toBe("1");
        expect(spawn.opts?.env?.GIT_TERMINAL_PROMPT, spawn.argv.join(" ")).toBe("0");
      }
      // Positive control: outside `hostDivergence`, the only spawns without the
      // temp index are the diff-family reads (whose env is pinned separately), so
      // an un-pinned SNAPSHOT spawn cannot hide among them.
      const unindexed = callOpts.filter((c) => c.opts?.env?.GIT_INDEX_FILE === undefined);
      expect(unindexed.length).toBeGreaterThan(0);
      for (const spawn of unindexed) {
        expect(spawn.argv.slice(1, 2), spawn.argv.join(" ")).toEqual(["diff"]);
      }
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("D5: a strict hostDivergence throw rolls the record back to RESULT_READY and retains it", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "apply-strict-throw-"));
    try {
      const calls: string[][] = [];
      // The snapshot's own `git add -A` fails: hostDivergence throws from the
      // divergence call itself (not from the delta call), which is the wrap's
      // OTHER arm — the one the delta-failure tests above do not reach.
      const ctx = makeApplyContext("", calls, "+added line\n", stateDir, undefined, {
        addFailure: true,
      });

      await expect(buildApplyResultOp(ctx)(applyRequest)).rejects.toThrow(
        /cannot read host working tree/,
      );
      // The record is back at RESULT_READY with the error recorded and the result
      // ref preserved, so the reviewer can re-inspect instead of losing it.
      expect(ctx.store.get("apply-session")?.state).toBe("RESULT_READY");
      expect(ctx.store.get("apply-session")?.error).toMatch(/cannot read host working tree/);
      expect(ctx.store.get("apply-session")?.resultRef).toBe(
        "refs/opencode-sandbox/result/apply-session",
      );
      // The divergence call precedes the delta call (pre-Q163 order), so the
      // delta never ran; nothing was mutated either.
      expect(calls.some((argv) => argv.includes("--name-only"))).toBe(false);
      expect(calls.some((argv) => argv.includes("apply"))).toBe(false);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("an incomplete divergence listing refuses the apply", async () => {
    for (const listing of ["ls-files", "ls-tree"] as const) {
      for (const result of [{ status: 128 }, { outputTruncated: true as const }]) {
        const stateDir = mkdtempSync(join(tmpdir(), "apply-listing-incomplete-"));
        try {
          const calls: string[][] = [];
          const ctx = makeApplyContext("", calls, "+added line\n", stateDir, undefined, { listingFailure: { listing, result } });
          await expect(buildApplyResultOp(ctx)(applyRequest)).rejects.toThrow(/cannot compare host with baseline/);
          expect(ctx.store.get("apply-session")?.state).toBe("RESULT_READY");
          expect(calls.some((argv) => argv.includes("apply"))).toBe(false);
        } finally {
          rmSync(stateDir, { recursive: true, force: true });
        }
      }
    }
  });

  test("a failed delta read fails closed and retains the record at RESULT_READY", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "apply-delta-incomplete-"));
    try {
      const calls: string[][] = [];
      const ctx = makeApplyContext("", calls, "+added line\n", stateDir, undefined, {
        // No trailing NUL: changedPathsBetween refuses the incomplete listing.
        // The divergence call runs FIRST (pre-Q163 order) and passes on this
        // clean fixture, so this refusal is unambiguously the delta's.
        deltaStdout: "openspec/link",
      });

      await expect(buildApplyResultOp(ctx)(applyRequest)).rejects.toThrow(
        /changed path metadata incomplete/,
      );
      expect(calls.some((argv) => argv.includes("apply"))).toBe(false);
      // The delta call is inside the rollback wrap: APPLY_PENDING ->
      // RESULT_READY with the error, so the result stays inspectable.
      expect(ctx.store.get("apply-session")?.state).toBe("RESULT_READY");
      expect(ctx.store.get("apply-session")?.error).toMatch(/changed path metadata incomplete/);
      // Positive control for the order: the divergence snapshot DID run before
      // the delta, and the strict path reads no untracked listing at all.
      expect(calls.some((argv) => argv.includes("-s"))).toBe(true);
      expect(calls.some((argv) => argv.includes("-o"))).toBe(false);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("a truncated delta read fails closed even when the retained prefix ends on a NUL", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "apply-delta-truncated-"));
    try {
      const calls: string[][] = [];
      const callOpts: RecordedSpawn[] = [];
      const ctx = makeApplyContext("", calls, "+added line\n", stateDir, undefined, {
        // The production listing is byte-capped; a cap that lands exactly on a
        // NUL boundary parses as a COMPLETE subset. The delta is the only
        // exemption channel for the S16 untracked rule, so a subset silently
        // exempts untracked files at the real delta paths: fail closed instead.
        deltaFailure: "truncated",
        callOpts,
      });

      await expect(buildApplyResultOp(ctx)(applyRequest)).rejects.toThrow(
        /cannot diff result: output truncated/,
      );
      // No mutation happened and the result is retained/inspectable.
      expect(calls.some((argv) => argv.includes("apply"))).toBe(false);
      expect(ctx.store.get("apply-session")?.state).toBe("RESULT_READY");
      // The strict path reads no untracked listing, so a partial delta cannot
      // reach exemptUntrackedOutsideDelta on this path at all.
      expect(calls.some((argv) => argv.includes("-o"))).toBe(false);

      // The delta spawn is pinned: an explicit cap (so the truncation flag is
      // trustworthy at a known bound) and an explicit cwd (the argv carries
      // `-- .`, which git resolves against the process cwd, so an unpinned cwd
      // silently narrows or empties the delta).
      const delta = callOpts.find((c) => c.argv.includes("--name-only"));
      expect(delta).toBeDefined();
      expect(delta?.opts?.maxOutputBytes).toBe(GIT_OUTPUT_MAX_BYTES);
      expect(delta?.opts?.cwd).toBe("/repo");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// T5: a successful export releases the worker while the result stays usable
// ---------------------------------------------------------------------------

function makePrepareReleaseContext(): {
  ctx: OpContext;
  record: () => SessionRecord;
  stopped: string[];
  removed: string[];
  stateDir: string;
  sessionID: string;
} {
  const stateDir = mkdtempSync(join(tmpdir(), "prepare-release-"));
  const sessionID = "prepare-release";
  let record: SessionRecord = {
    sessionID,
    projectID: "repo",
    state: "SANDBOX_ACTIVE",
    workerName: `worker-${sessionID}`,
    workerState: "ACTIVE",
    baselineRef: `refs/opencode-sandbox/baseline/${sessionID}`,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const stopped: string[] = [];
  const removed: string[] = [];
  const ok = (stdout = "") => ({ status: 0, stdout, stderr: "", timedOut: false });
  // One stable 40-hex identity is both the worker HEAD and the exported commit.
  const PROOF = "a".repeat(40);

  const ctx = {
    config: defaultConfig({ stateDir, projects: [{ id: "repo", path: "/repo" }] }),
    store: {
      get: () => record,
      list: () => [record],
      touch: (_id: string, patch: Partial<SessionRecord> = {}) => {
        record = { ...record, ...patch };
        return record;
      },
      transition: (
        _id: string,
        from: SessionState,
        to: SessionState,
        patch: Partial<SessionRecord> = {},
      ) => {
        if (record.state !== from) {
          throw new Error(`unexpected state ${record.state}, expected ${from}`);
        }
        record = { ...record, ...patch, state: to };
        return record;
      },
    },
    adapter: {
      // The removal proof is modelled: the worker HEAD and the host-side
      // exported commit are the same stable identity for a just-exported result.
      exec: async (_worker: string, argv: string[] = []) =>
        argv[0] === "git" && argv[1] === "rev-parse" ? ok(`${PROOF}\n`) : guestProcessReply(argv) ?? ok(),
      copyOut: async () => undefined,
      stop: async (name: string) => {
        stopped.push(name);
      },
      remove: async (name: string) => {
        removed.push(name);
      },
    },
    budget: {
      perWorkerCpu: 2,
      perWorkerMemBytes: 2 * 1024 * 1024 * 1024,
      maxAggregateCpu: 8,
      maxAggregateMemBytes: 8 * 1024 * 1024 * 1024,
      maxWorkers: 4,
      hostReservedCpu: 4,
      hostReservedMemBytes: 8 * 1024 * 1024 * 1024,
    },
    resources: { cpuCount: 16, totalMemBytes: 32 * 1024 * 1024 * 1024 },
    pool: {
      allocations: [{ cpu: 2, memBytes: 2 * 1024 * 1024 * 1024, sessionID }],
    },
    hostRead: { has: () => false },
    logger: {},
    git: {
      runnerMode: "planned",
      // A result ref resolves to the exported commit the worker HEAD reports.
      spawn: async (argv: string[]) =>
        argv.includes("rev-parse") ? ok(`${PROOF}\n`) : guestProcessReply(argv) ?? ok(),
    },
  } as unknown as OpContext;

  return { ctx, record: () => record, stopped, removed, stateDir, sessionID };
}

describe("prepareResult releases the host-side result's worker", () => {
  test("a successful export releases the worker, keeps RESULT_READY, and retain still works", async () => {
    const h = makePrepareReleaseContext();
    try {
      const prepared = (await buildPrepareResultOp(h.ctx)({
        version: 1,
        id: "prepare-release",
        operation: "prepareResult",
        sessionID: h.sessionID,
        payload: {},
      } as BrokerRequestEnvelope)) as { resultRef: string; state: string };

      expect(prepared.state).toBe("RESULT_READY");
      expect(h.stopped).toEqual([`worker-${h.sessionID}`]);
      expect(h.removed).toEqual([`worker-${h.sessionID}`]);
      expect(h.ctx.pool.allocations).toEqual([]);

      const released = h.record();
      expect(released.state).toBe("RESULT_READY");
      expect(released.resultRef).toBe(prepared.resultRef);
      expect(released.workerName).toBeUndefined();
      expect(released.workerState).toBe("DESTROYED");

      // Positive control: the retained result is still usable after release.
      const kept = (await buildKeepResultOp(h.ctx)({
        version: 1,
        id: "keep-after-prepare",
        operation: "keepResult",
        sessionID: h.sessionID,
        payload: { confirm: "KEEP" },
      } as BrokerRequestEnvelope)) as { retained?: boolean; resultRef?: string };

      expect(kept.retained).toBe(true);
      expect(kept.resultRef).toBe(prepared.resultRef);
      expect(h.record().state).toBe("RETAINED");
    } finally {
      rmSync(h.stateDir, { recursive: true, force: true });
    }
  });
});

describe("a re-finish of RESULT_READY without a worker reuses the durable result", () => {
  const request = (sessionID: string): BrokerRequestEnvelope => ({
    version: 1,
    id: `prepare-again-${sessionID}`,
    operation: "prepareResult",
    sessionID,
    payload: {},
  } as BrokerRequestEnvelope);

  test("returns the existing result ref with no adapter call (imported: false)", async () => {
    const h = makePrepareReleaseContext();
    try {
      const first = (await buildPrepareResultOp(h.ctx)(request(h.sessionID))) as {
        resultRef: string;
        state: string;
        imported: boolean;
      };
      // Positive control for the state this test depends on: the export landed
      // and its worker was released, so the record has no live worker.
      expect(first.imported).toBe(true);
      expect(h.record().state).toBe("RESULT_READY");
      expect(h.record().workerName).toBeUndefined();

      let execCalls = 0;
      h.ctx.adapter.exec = async () => {
        execCalls++;
        return { status: 0, stdout: "", stderr: "", timedOut: false };
      };
      const again = (await buildPrepareResultOp(h.ctx)(request(h.sessionID))) as {
        resultRef: string;
        state: string;
        imported: boolean;
      };

      expect(again).toEqual({
        resultRef: first.resultRef,
        state: "RESULT_READY",
        imported: false,
      });
      // The absence assertion above is only meaningful with this control: a
      // re-export would have issued adapter calls.
      expect(execCalls).toBe(0);
      expect(h.stopped).toEqual([`worker-${h.sessionID}`]);
    } finally {
      rmSync(h.stateDir, { recursive: true, force: true });
    }
  });

  test("positive control: a re-finish with a live worker still re-exports", async () => {
    const h = makePrepareReleaseContext();
    try {
      await buildPrepareResultOp(h.ctx)(request(h.sessionID));
      // Model the ensureWorker that re-creates a worker on demand.
      h.ctx.store.touch(h.sessionID, {
        workerName: `worker-${h.sessionID}`,
        workerState: "ACTIVE",
      });

      let execCalls = 0;
      const PROOF = "a".repeat(40);
      h.ctx.adapter.exec = async (_worker: string, argv: string[] = []) => {
        execCalls++;
        // Keep the removal proof truthful: HEAD still equals the exported tip.
        return argv[0] === "git" && argv[1] === "rev-parse"
          ? { status: 0, stdout: `${PROOF}\n`, stderr: "", timedOut: false }
          : guestProcessReply(argv) ?? { status: 0, stdout: "", stderr: "", timedOut: false };
      };
      const again = (await buildPrepareResultOp(h.ctx)(request(h.sessionID))) as {
        resultRef: string;
        state: string;
        imported: boolean;
      };

      expect(again).toEqual({
        resultRef: "refs/opencode-sandbox/result/prepare-release",
        state: "RESULT_READY",
        imported: true,
      });
      expect(execCalls).toBeGreaterThan(0);
      // The re-export released the worker it just used.
      expect(h.stopped).toEqual([
        `worker-${h.sessionID}`,
        `worker-${h.sessionID}`,
      ]);
    } finally {
      rmSync(h.stateDir, { recursive: true, force: true });
    }
  });
});
