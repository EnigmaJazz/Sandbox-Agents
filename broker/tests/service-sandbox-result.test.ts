/**
 * T1 (read) — host sandbox-result read operation.
 *
 * Verifies the fixed argv vectors, the fail-closed session resolution, the
 * bounded/redacted patch, the two-ref comparison mode, and that a read never
 * mutates the working tree or the index.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { defaultConfig } from "../src/config.ts";
import { bundlePathFor, GIT_OUTPUT_MAX_BYTES } from "../src/gitops.ts";
import {
  buildApplyResultOp,
  buildEnsureWorkerOp,
  buildGitCommitOp,
  buildKeepResultOp,
  buildSandboxResultInstallOp,
  buildSandboxResultOp,
  removeWorkerVerified,
  type OpContext,
} from "../src/service.ts";
import { StateError } from "../src/state.ts";
import { ValidationError } from "../src/validation.ts";
import type { BrokerRequestEnvelope, SessionRecord, SessionState } from "../src/types.ts";

const ORCHESTRATOR = "gentle-orchestrator";
const projectRoot = process.cwd();

const BASELINE_7 = "refs/opencode-sandbox/baseline/worker-7";
const RESULT_7 = "refs/opencode-sandbox/result/worker-7";
const RESULT_8 = "refs/opencode-sandbox/result/worker-8";

const IDENTITY_7 =
  "0123456789abcdef0123456789abcdef01234567\u00002026-09-23T10:00:00+00:00\u0000fix: worker seven";
const IDENTITY_8 =
  "89abcdef0123456789abcdef0123456789abcdef\u00002026-09-23T11:30:00+00:00\u0000fix: worker eight";

// The result read writes preview files. Without this, they go to the live broker state folder.
const testStateDir = mkdtempSync(join(tmpdir(), "service-sandbox-result-"));
afterAll(() => rmSync(testStateDir, { recursive: true, force: true }));

function request(payload: Record<string, unknown>): BrokerRequestEnvelope {
  return {
    version: 1,
    id: "req-sandboxResult",
    operation: "sandboxResult",
    sessionID: "session-1",
    agent: ORCHESTRATOR,
    payload,
  };
}

function readableRecord(
  sessionID: string,
  overrides: Partial<SessionRecord> = {},
): SessionRecord {
  return {
    sessionID,
    state: "RESULT_READY",
    projectID: "test",
    baselineRef: `refs/opencode-sandbox/baseline/${sessionID}`,
    resultRef: `refs/opencode-sandbox/result/${sessionID}`,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeCtx(
  spawn: OpContext["git"]["spawn"],
  records: Record<string, SessionRecord>,
): OpContext {
  const config = defaultConfig({
    stateDir: testStateDir,
    readOnlyAgents: [ORCHESTRATOR],
    projects: [{ id: "test", path: projectRoot }],
  });
  return {
    config,
    store: { get: (sessionID: string) => records[sessionID] },
    adapter: {},
    budget: {},
    resources: {},
    pool: { allocations: [] },
    hostRead: { has: () => false },
    logger: {},
    git: { runnerMode: "planned", spawn },
  } as unknown as OpContext;
}

interface StubRule {
  match: (argv: string[]) => boolean;
  result: { status: number; stdout: string; stderr: string };
}

function spawnStub(rules: StubRule[]) {
  const calls: string[][] = [];
  const spawn: OpContext["git"]["spawn"] = async (argv) => {
    calls.push(argv);
    for (const rule of rules) {
      if (rule.match(argv)) return { ...rule.result, timedOut: false };
    }
    return { status: 0, stdout: "", stderr: "", timedOut: false };
  };
  return { calls, spawn };
}

const isShow = (argv: string[]) => argv[1] === "show";
const isNumstat = (argv: string[]) => argv.includes("--numstat");
const isNameOnly = (argv: string[]) => argv.includes("--name-only");
const isPatch = (argv: string[]) =>
  argv[1] === "diff" && !isNumstat(argv) && !isNameOnly(argv);

const IDENTITY_RULE: StubRule = {
  match: isShow,
  result: { status: 0, stdout: `${IDENTITY_7}\n`, stderr: "" },
};
const NUMSTAT_RULE: StubRule = {
  match: isNumstat,
  result: { status: 0, stdout: "3\t1\ta.ts\u0000", stderr: "" },
};
const PATHS_RULE: StubRule = {
  match: isNameOnly,
  result: { status: 0, stdout: "a.ts\u0000", stderr: "" },
};
const PATCH_RULE: StubRule = {
  match: isPatch,
  result: {
    status: 0,
    stdout: "diff --git a/a.ts b/a.ts\n@@ -1 +1,3 @@\n+api_key=supersecretvalue\n",
    stderr: "",
  },
};

const RESOLVED_COMMIT = "0123456789abcdef0123456789abcdef01234567";
const RESOLVES_RULE: StubRule = {
  match: (argv) => argv[1] === "rev-parse",
  result: { status: 0, stdout: `${RESOLVED_COMMIT}\n`, stderr: "" },
};
const REV_PARSE_FAILS_RULE: StubRule = {
  match: (argv) => argv[1] === "rev-parse",
  result: { status: 128, stdout: "", stderr: "fatal: Needed a single revision" },
};

const READ_SUBCOMMANDS = new Set([
  "diff",
  "show",
  "name-only",
  "numstat",
  "ls-tree",
  "ls-files",
  "rev-parse",
  "symbolic-ref",
]);

describe("sandboxResult read — fixed argv and identity", () => {
  test("reads the result ref's identity, changed paths and patch with fixed argv", async () => {
    const { calls, spawn } = spawnStub([
      IDENTITY_RULE,
      NUMSTAT_RULE,
      PATHS_RULE,
      PATCH_RULE,
    ]);
    const ctx = makeCtx(spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", resultRef: undefined }),
      "worker-7": readableRecord("worker-7"),
    });

    const result = (await buildSandboxResultOp(ctx)(
      request({ projectDir: projectRoot, sandboxSessionID: "worker-7" }),
    )) as {
      mode: string;
      sessionID: string;
      result: { ref: string; commit: string; committedAt: string; subject: string };
      baseline: { ref: string };
      changedPaths: { path: string; added: number | null; removed: number | null }[];
      patch: string;
      patchTruncated: boolean;
    };

    expect(result.mode).toBe("result");
    expect(result.sessionID).toBe("worker-7");
    expect(result.result.ref).toBe(RESULT_7);
    expect(result.result.commit).toBe("0123456789abcdef0123456789abcdef01234567");
    expect(result.result.committedAt).toBe("2026-09-23T10:00:00+00:00");
    expect(result.result.subject).toBe("fix: worker seven");
    expect(result.baseline.ref).toBe(BASELINE_7);
    expect(result.changedPaths).toEqual([{ path: "a.ts", added: 3, removed: 1 }]);
    expect(result.patchTruncated).toBe(false);
    expect(result.patch).toContain("diff --git a/a.ts b/a.ts");

    expect(calls).toContainEqual([
      "git",
      "show",
      "-s",
      "--format=%H%x00%cI%x00%s",
      RESULT_7,
    ]);
    expect(calls).toContainEqual([
      "git",
      "diff",
      "--numstat",
      "--no-renames",
      "-z",
      BASELINE_7,
      RESULT_7,
      "--",
      ".",
    ]);
    expect(calls).toContainEqual([
      "git",
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      BASELINE_7,
      RESULT_7,
      "--",
      ".",
    ]);
    expect(calls).toContainEqual(["git", "diff", "--no-ext-diff", "--no-textconv", BASELINE_7, RESULT_7, "--", "."]);
  });

  test("every spawned vector is an argv array with a fixed git binary (never a shell string)", async () => {
    const { calls, spawn } = spawnStub([IDENTITY_RULE, NUMSTAT_RULE, PATHS_RULE, PATCH_RULE]);
    const ctx = makeCtx(spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", resultRef: undefined }),
      "worker-7": readableRecord("worker-7"),
    });
    await buildSandboxResultOp(ctx)(
      request({ projectDir: projectRoot, sandboxSessionID: "worker-7" }),
    );
    expect(calls.length).toBeGreaterThan(0);
    for (const argv of calls) {
      expect(Array.isArray(argv)).toBe(true);
      expect(argv[0]).toBe("git");
      for (const token of argv) {
        expect(token).not.toContain(";");
        expect(token).not.toContain("&&");
        expect(token).not.toContain("|");
        expect(token).not.toContain("$(");
      }
    }
    const joined = calls.flat().join(" ");
    expect(joined).not.toContain(" -A ");
    expect(joined).not.toContain("--all");
  });

  test("reads the caller's own result when sandboxSessionID is omitted", async () => {
    const { calls, spawn } = spawnStub([IDENTITY_RULE, NUMSTAT_RULE, PATHS_RULE, PATCH_RULE]);
    const ctx = makeCtx(spawn, { "session-1": readableRecord("session-1") });
    const result = (await buildSandboxResultOp(ctx)(
      request({ projectDir: projectRoot }),
    )) as { sessionID: string; result: { ref: string } };
    expect(result.sessionID).toBe("session-1");
    expect(result.result.ref).toBe("refs/opencode-sandbox/result/session-1");
    expect(calls.some((c) => c.includes("refs/opencode-sandbox/result/session-1"))).toBe(true);
  });
});

describe("sandboxResult read — fail closed", () => {
  test("refuses an unknown session with a named reason and spawns no git", async () => {
    const { calls, spawn } = spawnStub([]);
    const ctx = makeCtx(spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", resultRef: undefined }),
    });
    await expect(
      buildSandboxResultOp(ctx)(
        request({ projectDir: projectRoot, sandboxSessionID: "ghost" }),
      ),
    ).rejects.toThrow(/unknown session ghost/);
    expect(calls).toHaveLength(0);
  });

  test("refuses a session with no durable result", async () => {
    const { calls, spawn } = spawnStub([REV_PARSE_FAILS_RULE]);
    const ctx = makeCtx(spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", resultRef: undefined }),
      "worker-7": readableRecord("worker-7", { state: "SANDBOX_ACTIVE", resultRef: undefined }),
    });
    await expect(
      buildSandboxResultOp(ctx)(
        request({ projectDir: projectRoot, sandboxSessionID: "worker-7" }),
      ),
    ).rejects.toThrow(StateError);
    // A SANDBOX_ACTIVE record is probed read-only; the failed probe keeps the
    // original refusal and spawns nothing else.
    expect(calls).toEqual([["git", "rev-parse", "--verify", `${RESULT_7}^{commit}`]]);
  });

  test("refuses a session bound to another project", async () => {
    const { calls, spawn } = spawnStub([]);
    const ctx = makeCtx(spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", resultRef: undefined }),
      "worker-7": readableRecord("worker-7", { projectID: "other" }),
    });
    await expect(
      buildSandboxResultOp(ctx)(
        request({ projectDir: projectRoot, sandboxSessionID: "worker-7" }),
      ),
    ).rejects.toThrow(/not bound to this project/);
    expect(calls).toHaveLength(0);
  });

  test("refuses a malformed sandboxSessionID before any lookup", async () => {
    const { calls, spawn } = spawnStub([]);
    const ctx = makeCtx(spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", resultRef: undefined }),
    });
    for (const sandboxSessionID of ["../escape", "a/b", ".hidden"]) {
      await expect(
        buildSandboxResultOp(ctx)(
          request({ projectDir: projectRoot, sandboxSessionID }),
        ),
      ).rejects.toThrow(ValidationError);
    }
    expect(calls).toHaveLength(0);
  });

  test("rejects an out-of-allowlist payload key (no raw ref)", async () => {
    const { calls, spawn } = spawnStub([]);
    const ctx = makeCtx(spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", resultRef: undefined }),
    });
    await expect(
      buildSandboxResultOp(ctx)(
        request({
          projectDir: projectRoot,
          sandboxSessionID: "worker-7",
          ref: "refs/heads/main",
        }),
      ),
    ).rejects.toThrow(ValidationError);
    expect(calls).toHaveLength(0);
  });
});

describe("sandboxResult read — bounded output", () => {
  test("caps and redacts the patch, reporting truncation", async () => {
    const huge = `diff --git a/a.ts b/a.ts\n+api_key=supersecretvalue\n${"x".repeat(
      GIT_OUTPUT_MAX_BYTES + 4096,
    )}`;
    const { spawn } = spawnStub([
      IDENTITY_RULE,
      NUMSTAT_RULE,
      PATHS_RULE,
      { match: isPatch, result: { status: 0, stdout: huge, stderr: "" } },
    ]);
    const ctx = makeCtx(spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", resultRef: undefined }),
      "worker-7": readableRecord("worker-7"),
    });
    const result = (await buildSandboxResultOp(ctx)(
      request({ projectDir: projectRoot, sandboxSessionID: "worker-7" }),
    )) as { patch: string; patchTruncated: boolean };
    expect(result.patchTruncated).toBe(true);
    expect(Buffer.byteLength(result.patch, "utf8")).toBeLessThanOrEqual(
      GIT_OUTPUT_MAX_BYTES,
    );
    expect(result.patch).toContain("api_key=REDACTED");
  });
});

describe("sandboxResult read — two-ref comparison", () => {
  test("compares two result refs resolved from session ids", async () => {
    const { calls, spawn } = spawnStub([
      {
        match: isShow,
        result: {
          status: 0,
          stdout: `${IDENTITY_7}\n`,
          stderr: "",
        },
      },
      {
        match: (argv) => argv.includes("--numstat") && argv.includes(RESULT_8),
        result: { status: 0, stdout: "5\t0\tb.ts\u0000", stderr: "" },
      },
      {
        match: (argv) => argv.includes("--numstat"),
        result: { status: 0, stdout: "3\t1\ta.ts\u0000", stderr: "" },
      },
      {
        match: (argv) => argv.includes("--name-only") && argv.includes(RESULT_8),
        result: { status: 0, stdout: "b.ts\u0000", stderr: "" },
      },
      PATHS_RULE,
      PATCH_RULE,
    ]);
    const ctx = makeCtx(spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", resultRef: undefined }),
      "worker-7": readableRecord("worker-7"),
      "worker-8": readableRecord("worker-8"),
    });
    const result = (await buildSandboxResultOp(ctx)(
      request({
        projectDir: projectRoot,
        sandboxSessionID: "worker-7",
        compareSandboxSessionID: "worker-8",
      }),
    )) as {
      mode: string;
      comparison: {
        from: { ref: string };
        to: { ref: string };
        changedPaths: { path: string; added: number | null; removed: number | null }[];
      } | null;
    };
    expect(result.mode).toBe("compare");
    expect(result.comparison).not.toBeNull();
    expect(result.comparison?.from.ref).toBe(RESULT_7);
    expect(result.comparison?.to.ref).toBe(RESULT_8);
    expect(result.comparison?.changedPaths).toEqual([
      { path: "b.ts", added: 5, removed: 0 },
    ]);
    expect(calls).toContainEqual([
      "git",
      "diff",
      "--numstat",
      "--no-renames",
      "-z",
      RESULT_7,
      RESULT_8,
      "--",
      ".",
    ]);
    expect(calls).toContainEqual([
      "git",
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      RESULT_7,
      RESULT_8,
      "--",
      ".",
    ]);
  });

  test("refuses a comparison session bound to another project", async () => {
    const { calls, spawn } = spawnStub([]);
    const ctx = makeCtx(spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", resultRef: undefined }),
      "worker-7": readableRecord("worker-7"),
      "worker-8": readableRecord("worker-8", { projectID: "other" }),
    });
    await expect(
      buildSandboxResultOp(ctx)(
        request({
          projectDir: projectRoot,
          sandboxSessionID: "worker-7",
          compareSandboxSessionID: "worker-8",
        }),
      ),
    ).rejects.toThrow(/not bound to this project/);
    expect(calls).toHaveLength(0);
  });
});

describe("sandboxResult read — working tree and index untouched", () => {
  test("issues only read subcommands and never stages, applies or moves a ref", async () => {
    const { calls, spawn } = spawnStub([
      IDENTITY_RULE,
      NUMSTAT_RULE,
      PATHS_RULE,
      PATCH_RULE,
    ]);
    const ctx = makeCtx(spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", resultRef: undefined }),
      "worker-7": readableRecord("worker-7"),
    });
    await buildSandboxResultOp(ctx)(
      request({ projectDir: projectRoot, sandboxSessionID: "worker-7" }),
    );
    const mutating = new Set([
      "add",
      "commit",
      "apply",
      "checkout",
      "reset",
      "restore",
      "stash",
      "update-ref",
      "rm",
      "mv",
      "fetch",
      "push",
      "clean",
    ]);
    for (const argv of calls) {
      expect(READ_SUBCOMMANDS.has(argv[1] ?? "")).toBe(true);
      expect(mutating.has(argv[1] ?? "")).toBe(false);
      expect(argv).not.toContain("--index");
    }
  });
});

// ---------------------------------------------------------------------------
// q152: durable protected-path result readback after a refused apply /
// reactivation. The read op is the ONLY place that gains a fallback; apply,
// install, commit, keep and discard never act on a retained stale ref.
// ---------------------------------------------------------------------------

const FULL_PATCH = PATCH_RULE.result.stdout;
const FULL_PATCH_BYTES = Buffer.byteLength(FULL_PATCH, "utf8");

/** Stateful record seam for the ops that transition the record (stubbed spawn). */
function statefulCtx(
  initial: SessionRecord,
  spawn: OpContext["git"]["spawn"],
  overrides: {
    stateDir?: string;
    projectPath?: string;
    adapter?: Record<string, unknown>;
  } = {},
): { ctx: OpContext; record: () => SessionRecord } {
  let record = initial;
  const config = defaultConfig({
    stateDir: testStateDir,
    ...(overrides.stateDir ? { stateDir: overrides.stateDir } : {}),
    readOnlyAgents: [ORCHESTRATOR],
    projects: [{ id: "test", path: overrides.projectPath ?? projectRoot }],
  });
  const ctx = {
    config,
    store: {
      get: () => record,
      list: () => [record],
      touch: (_id: string, patch: Partial<SessionRecord> = {}) =>
        (record = { ...record, ...patch }),
      transition: (
        _id: string,
        from: SessionState,
        to: SessionState,
        patch: Partial<SessionRecord> = {},
      ) => {
        if (record.state !== from) {
          throw new Error(`unexpected state ${record.state}, expected ${from}`);
        }
        return (record = { ...record, ...patch, state: to });
      },
    },
    adapter: {
      stop: async () => undefined,
      remove: async () => undefined,
      ...overrides.adapter,
    },
    budget: {}, resources: {}, pool: { allocations: [] }, hostRead: { has: () => false }, logger: {},
    git: { runnerMode: "planned", spawn },
  } as unknown as OpContext;
  return { ctx, record: () => record };
}

/** The read receipt is complete: non-empty diff text and the full patch bytes. */
function expectFullPatchReader(result: {
  patch: string;
  patchBytes?: number;
  rawPatchTruncated: boolean;
}): void {
  expect(result.patch).toContain("diff --git a/a.ts b/a.ts");
  expect(result.rawPatchTruncated).toBe(false);
  expect(result.patchBytes).toBe(FULL_PATCH_BYTES);
}

function envelope(
  operation: BrokerRequestEnvelope["operation"],
  sessionID: string,
  payload: Record<string, unknown>,
): BrokerRequestEnvelope {
  return { version: 1, id: `${operation}-${sessionID}`, operation, sessionID, payload };
}

describe("protected-path result readback after a refused apply", () => {
  test("PC1: a RESULT_READY protected result keeps its durable ref and full patch", async () => {
    const { calls, spawn } = spawnStub([IDENTITY_RULE, NUMSTAT_RULE, PATHS_RULE, PATCH_RULE]);
    const ctx = makeCtx(spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", resultRef: undefined }),
      "worker-7": readableRecord("worker-7", {
        state: "RESULT_READY",
        error: "result touches protected paths: broker/src/service.ts",
      }),
    });

    const result = (await buildSandboxResultOp(ctx)(
      request({ projectDir: projectRoot, sandboxSessionID: "worker-7" }),
    )) as { patch: string; patchBytes?: number; patchTruncated: boolean; rawPatchTruncated: boolean };

    expect(result.patch.length).toBeGreaterThan(0);
    expect(result.patchTruncated).toBe(false);
    expectFullPatchReader(result);
    // A readable state needs no reactivation probe.
    expect(calls.some((argv) => argv[1] === "rev-parse")).toBe(false);
  });

  test("PC2: after reactivation the durable ref is readable with the ref cleared or retained", async () => {
    for (const resultRef of [undefined, RESULT_7]) {
      const { calls, spawn } = spawnStub([
        RESOLVES_RULE,
        IDENTITY_RULE,
        NUMSTAT_RULE,
        PATHS_RULE,
        PATCH_RULE,
      ]);
      const ctx = makeCtx(spawn, {
        "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", resultRef: undefined }),
        "worker-7": readableRecord("worker-7", {
          state: "SANDBOX_ACTIVE",
          resultRef,
          workerName: "worker-7",
          workerState: "ACTIVE",
        }),
      });
      const result = (await buildSandboxResultOp(ctx)(
        request({ projectDir: projectRoot, sandboxSessionID: "worker-7" }),
      )) as {
        sessionID: string;
        result: { ref: string };
        baseline: { ref: string };
        patch: string;
        patchBytes?: number;
        rawPatchTruncated: boolean;
      };
      expect(result.sessionID).toBe("worker-7");
      expect(result.result.ref).toBe(RESULT_7);
      expect(result.baseline.ref).toBe(BASELINE_7);
      expectFullPatchReader(result);
      // The ref is broker-derived, never caller-supplied.
      expect(calls).toContainEqual(["git", "rev-parse", "--verify", `${RESULT_7}^{commit}`]);
    }
  });

  test("NC1: applyResult still refuses a protected result and never touches the file", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "protected-readback-"));
    try {
      const stub = spawnStub([
        {
          match: (argv) => argv.includes("--name-only"),
          result: { status: 0, stdout: "broker/src/service.ts\u0000", stderr: "" },
        },
        {
          match: (argv) => argv.includes("ls-files"),
          result: { status: 0, stdout: "", stderr: "" },
        },
        {
          match: (argv) => argv.includes("ls-tree"),
          result: { status: 0, stdout: "", stderr: "" },
        },
      ]);
      const state = statefulCtx(
        readableRecord("worker-7", {
          state: "RESULT_READY",
          workerName: "worker-7",
          workerState: "ACTIVE",
          error: "result touches protected paths: broker/src/service.ts",
        }),
        stub.spawn,
        { stateDir, projectPath: "/repo" },
      );

      await expect(
        buildApplyResultOp(state.ctx)(envelope("applyResult", "worker-7", { confirm: "APPLY" })),
      ).rejects.toThrow(/^result touches protected paths \(S7\/S17\): broker\/src\/service\.ts$/);

      // Fail closed: the refusal restores RESULT_READY and keeps the durable
      // result; no working-tree write ever ran.
      expect(state.record().state).toBe("RESULT_READY");
      expect(state.record().resultRef).toBe(RESULT_7);
      expect(
        stub.calls.some((argv) => argv.includes("apply") || argv.includes("restore")),
      ).toBe(false);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("NC2: a reactivated session whose durable ref does not resolve keeps the exact refusal", async () => {
    const { calls, spawn } = spawnStub([REV_PARSE_FAILS_RULE]);
    const ctx = makeCtx(spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", resultRef: undefined }),
      "worker-7": readableRecord("worker-7", { state: "SANDBOX_ACTIVE", resultRef: undefined }),
    });

    await expect(
      buildSandboxResultOp(ctx)(
        request({ projectDir: projectRoot, sandboxSessionID: "worker-7" }),
      ),
    ).rejects.toThrow("cannot read result: sandbox session worker-7 has no B→C result");
    expect(calls).toEqual([["git", "rev-parse", "--verify", `${RESULT_7}^{commit}`]]);
  });

  test("NC3: a non-eligible or non-canonical surviving ref rethrows the original refusal without a probe", async () => {
    for (const record of [
      readableRecord("worker-7", { state: "FAILED_CLOSED" }),
      readableRecord("worker-7", { state: "SANDBOX_ACTIVE", projectID: undefined }),
      readableRecord("worker-7", {
        state: "SANDBOX_ACTIVE",
        resultRef: "refs/opencode-sandbox/result/somebody-else",
      }),
    ]) {
      const stub = spawnStub([]);
      const ctx = makeCtx(stub.spawn, {
        "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", resultRef: undefined }),
        "worker-7": record,
      });
      await expect(
        buildSandboxResultOp(ctx)(
          request({ projectDir: projectRoot, sandboxSessionID: "worker-7" }),
        ),
      ).rejects.toThrow("cannot read result: sandbox session worker-7 has no B→C result");
      expect(stub.calls).toHaveLength(0);
    }
  });

  test("NC4: after reactivation with the ref retained, install/commit/apply still refuse on state", async () => {
    const activated = () =>
      readableRecord("worker-7", {
        state: "SANDBOX_ACTIVE",
        agent: ORCHESTRATOR,
        workerName: "worker-7",
        workerState: "ACTIVE",
      });
    const cases: { run: (ctx: OpContext) => Promise<unknown>; message: string }[] = [
      {
        run: (ctx) =>
          buildSandboxResultInstallOp(ctx)(
            envelope("sandboxResultInstall", "worker-7", {
              projectDir: projectRoot,
              sandboxSessionID: "worker-7",
              expectedResultCommit: "a".repeat(40),
            }),
          ),
        message: "cannot install result: sandbox session worker-7 has no B→C result",
      },
      {
        run: (ctx) =>
          buildGitCommitOp(ctx)(
            envelope("gitCommit", "worker-7", {
              projectDir: projectRoot,
              message: "commit the retained result",
              sandboxSessionID: "worker-7",
            }),
          ),
        message: "cannot commit: sandbox session worker-7 has no applied B→C result",
      },
      {
        run: (ctx) =>
          buildApplyResultOp(ctx)(envelope("applyResult", "worker-7", { confirm: "APPLY" })),
        message: "cannot apply result from state SANDBOX_ACTIVE",
      },
    ];
    for (const { run, message } of cases) {
      const stub = spawnStub([]);
      await expect(run(statefulCtx(activated(), stub.spawn).ctx)).rejects.toThrow(message);
      expect(stub.calls).toHaveLength(0);
    }
  });

  test("NC4: keep never returns a retained ref without re-exporting (fails closed without a worker)", async () => {
    const stub = spawnStub([]);
    const state = statefulCtx(
      readableRecord("worker-7", { state: "SANDBOX_ACTIVE", agent: ORCHESTRATOR }),
      stub.spawn,
    );

    await expect(
      buildKeepResultOp(state.ctx)(envelope("keepResult", "worker-7", { confirm: "KEEP" })),
    ).rejects.toThrow("session worker-7 has no worker recorded — fail closed");
    expect(state.record().state).toBe("SANDBOX_ACTIVE");
    expect(stub.calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// q152 T2/T3 — the export baseline is pinned with the result and diffed on
// every path. Stub-spawn coverage for the pinned pair, the malformed refusal
// and the rehydrate->rollback cycle; the REAL lifecycle pair test lives in
// service-sandbox-result-lifecycle.test.ts. A field-absent (legacy) record
// keeps the pre-T2 mutable-baseline read and spawns no derivation.
// ---------------------------------------------------------------------------

const RESULT_COMMIT = "2222222222222222222222222222222222222222";
const EXPORT_BASELINE = "4444444444444444444444444444444444444444";

/** `git rev-parse [--quiet] <ref>^{commit}` resolves to `sha`. */
function revParseResolves(ref: string, sha: string): StubRule {
  return {
    match: (argv) =>
      argv[1] === "rev-parse" && argv.some((arg) => arg.startsWith(ref)),
    result: { status: 0, stdout: `${sha}\n`, stderr: "" },
  };
}

const READ_RULES: StubRule[] = [IDENTITY_RULE, NUMSTAT_RULE, PATHS_RULE, PATCH_RULE];

describe("q152 T2 — pinned export baseline (stub spawn)", () => {
  test("T3-R1: a legacy record reads the mutable baseline and spawns no derivation", async () => {
    // A field-absent record (pre-T2 export, or a post-T2 export whose sourcing
    // yielded no commit) keeps the pre-T2 read behaviour: the record's own
    // baseline ref. The baseline must come from the record, never from the
    // result commit's history.
    const { calls, spawn } = spawnStub([RESOLVES_RULE, ...READ_RULES]);
    const ctx = makeCtx(spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", resultRef: undefined }),
      "worker-7": readableRecord("worker-7", {
        state: "SANDBOX_ACTIVE",
        resultRef: undefined,
      }),
    });

    const result = (await buildSandboxResultOp(ctx)(
      request({ projectDir: projectRoot, sandboxSessionID: "worker-7" }),
    )) as { baseline: { ref: string }; patch: string };

    expect(result.baseline.ref).toBe(BASELINE_7);
    expect(result.patch).toContain("diff --git");
    // (a) No parent guess: the derivation spawn is gone for good.
    expect(calls.filter((argv) => argv[1] === "rev-list")).toHaveLength(0);
    // (b) ...and by no other means either: the exact spawn list is the read-only
    // probe plus the five read spawns, in order, with nothing else.
    expect(calls).toEqual([
      ["git", "rev-parse", "--verify", `${RESULT_7}^{commit}`],
      ["git", "show", "-s", "--format=%H%x00%cI%x00%s", RESULT_7],
      ["git", "diff", "--numstat", "--no-renames", "-z", BASELINE_7, RESULT_7, "--", "."],
      ["git", "diff", "--name-only", "--no-renames", "-z", BASELINE_7, RESULT_7, "--", "."],
      ["git", "diff", "--no-ext-diff", "--no-textconv", BASELINE_7, RESULT_7, "--", "."],
      ["git", "diff", "--no-ext-diff", "--no-textconv", BASELINE_7, RESULT_7, "--", "."],
    ]);
    // Still in-memory only: the record is never rewritten.
    expect(ctx.store.get("worker-7")!.resultBaseline).toBeUndefined();
  });

  test("T2-R5: a malformed resultBaseline hard-refuses on read and install, never falls back", async () => {
    for (const bad of ["", "ABC".repeat(14), "0123abcd", "z".repeat(40)]) {
      const readStub = spawnStub([...READ_RULES]);
      const readCtx = makeCtx(readStub.spawn, {
        "session-1": readableRecord("session-1", {
          state: "HOST_READ_ONLY",
          resultRef: undefined,
        }),
        "worker-7": readableRecord("worker-7", { resultBaseline: bad }),
      });
      await expect(
        buildSandboxResultOp(readCtx)(
          request({ projectDir: projectRoot, sandboxSessionID: "worker-7" }),
        ),
      ).rejects.toThrow(
        "cannot read result: stored result baseline is malformed; refusing to diff an unverified range",
      );
      expect(readStub.calls).toHaveLength(0);

      const installStub = spawnStub([]);
      const installCtx = makeCtx(installStub.spawn, {
        "session-1": readableRecord("session-1", {
          state: "HOST_READ_ONLY",
          resultRef: undefined,
          agent: ORCHESTRATOR,
        }),
        "worker-7": readableRecord("worker-7", { resultBaseline: bad }),
      });
      await expect(
        buildSandboxResultInstallOp(installCtx)(
          envelope("sandboxResultInstall", "session-1", {
            projectDir: projectRoot,
            sandboxSessionID: "worker-7",
            expectedResultCommit: "a".repeat(40),
          }),
        ),
      ).rejects.toThrow(
        "cannot install result: stored result baseline is malformed; refusing to diff an unverified range",
      );
      expect(installStub.calls).toHaveLength(0);
    }
  });

  test("T2-R6: a rehydrate->rollback cycle (811->919) preserves the pinned pair", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "q152-cycle-"));
    try {
      mkdirSync(join(stateDir, "bundles"), { recursive: true, mode: 0o700 });
      writeFileSync(bundlePathFor(stateDir, "worker-7"), "bundle");
      for (const withField of [true, false]) {
        const stub = spawnStub([
          revParseResolves(BASELINE_7, EXPORT_BASELINE),
          revParseResolves(RESULT_7, RESULT_COMMIT),
          {
            match: (argv) => argv[1] === "merge-base",
            result: { status: 0, stdout: "", stderr: "" },
          },
          ...READ_RULES,
        ]);
        const record = readableRecord("worker-7", {
          state: "RESULT_READY",
          workerName: "worker-7",
          workerState: "DESTROYED",
          ...(withField ? { resultBaseline: EXPORT_BASELINE } : {}),
        });
        const state = statefulCtx(record, stub.spawn, {
          stateDir,
          projectPath: projectRoot,
          adapter: {
            workerNameFor: (sessionID: string) => `worker-${sessionID}`,
            createWorker: async () => {
              throw new Error("rehydrate failed");
            },
          },
        });

        await expect(
          buildEnsureWorkerOp(state.ctx)(
            envelope("ensureWorker", "worker-7", { projectDir: projectRoot }),
          ),
        ).rejects.toThrow("rehydrate failed");
        expect(state.record().state).toBe("RESULT_READY");
        expect(state.record().resultBaseline, `field=${withField}`).toBe(
          withField ? EXPORT_BASELINE : undefined,
        );
        expect(state.record().resultRef).toBe(RESULT_7);

        const read = (await buildSandboxResultOp(state.ctx)(
          envelope("sandboxResult", "worker-7", { projectDir: projectRoot }),
        )) as { baseline: { ref: string } };
        expect(read.baseline.ref, `field=${withField}`).toBe(
          withField ? EXPORT_BASELINE : BASELINE_7,
        );
        expect(stub.calls).toContainEqual([
          "git",
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          withField ? EXPORT_BASELINE : BASELINE_7,
          RESULT_7,
          "--",
          ".",
        ]);
      }
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("T2-R4: removeWorkerVerified's export pins the baseline on a RESULT_READY record", async () => {
    const exportedCommit = "7777777777777777777777777777777777777777";
    let status = " M dirty.txt";
    let head = "8".repeat(40);
    const stub = spawnStub([revParseResolves(RESULT_7, exportedCommit)]);
    const record = readableRecord("worker-7", {
      state: "RESULT_READY",
      workerName: "worker-7",
      workerState: "ACTIVE",
    }) as SessionRecord & { snapshotIdentity?: { commit: string } };
    record.snapshotIdentity = {
      commit: EXPORT_BASELINE,
      tree: "9".repeat(40),
      source: "worktree",
      headSha: "a".repeat(40),
    };
    const state = statefulCtx(record, stub.spawn, {
      adapter: {
        exec: async (_name: string, argv: string[]) => {
          if (argv.includes("status")) {
            return { status: 0, stdout: status, stderr: "", timedOut: false };
          }
          if (argv.includes("rev-parse")) {
            return { status: 0, stdout: `${head}\n`, stderr: "", timedOut: false };
          }
          return { status: 0, stdout: "", stderr: "", timedOut: false };
        },
      },
    });

    const outcome = await removeWorkerVerified(state.ctx, state.record(), {
      exportFirst: true,
      prepare: async () => {
        status = "";
        head = exportedCommit;
        return RESULT_7;
      },
    });

    expect(outcome.exported).toBe(true);
    expect(state.record().resultRef).toBe(RESULT_7);
    expect(state.record().resultBaseline).toBe(EXPORT_BASELINE);
  });
});
