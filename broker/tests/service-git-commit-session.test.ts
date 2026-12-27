import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guestProcessReply } from "./helpers/guest-processes.ts";
import { defaultConfig } from "../src/config.ts";
import { buildGitClearCommitIntentOp, buildGitCommitOp, withLifecycleClaim, type OpContext } from "../src/service.ts";
import { sweepIdle } from "../src/reaper.ts";
import { StateError } from "../src/state.ts";
import { ALLOWED_PAYLOAD_KEYS, HOST_MUTATION_OPERATIONS, HostToolPolicy, ValidationError } from "../src/validation.ts";
import { OPERATIONS, type BrokerRequestEnvelope, type SessionRecord } from "../src/types.ts";
import { gitSubcommand } from "../src/gitguard.ts";

const ORCHESTRATOR = "gentle-orchestrator";
const projectRoot = process.cwd();
/** The commit check writes its throwaway index here, never in the live broker state. */
const testStateDir = mkdtempSync(join(tmpdir(), "commit-session-state-"));
afterAll(() => rmSync(testStateDir, { recursive: true, force: true }));

function request(payload: Record<string, unknown>): BrokerRequestEnvelope {
  return {
    version: 1,
    id: "req-gitCommit",
    operation: "gitCommit",
    sessionID: "session-1",
    agent: ORCHESTRATOR,
    payload,
  };
}

/** The orchestrator's own session: authorised but with no applied result. */
const orchestratorRecord: SessionRecord = {
  sessionID: "session-1",
  state: "HOST_READ_ONLY",
  agent: ORCHESTRATOR,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

/** A delegated worker session that already applied its B→C result. */
function appliedResultRecord(
  sessionID: string,
  overrides: Partial<SessionRecord> = {},
): SessionRecord {
  return {
    sessionID,
    state: "APPLIED",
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
    readOnlyAgents: [ORCHESTRATOR],
    projects: [{ id: "test", path: projectRoot }],
  });
  config.stateDir = testStateDir;
  return {
    config,
    store: {
      get: (sessionID: string) => records[sessionID],
      touch: (sessionID: string, patch: Partial<SessionRecord>) => {
        const next = { ...records[sessionID]!, ...patch };
        records[sessionID] = next;
        return next;
      },
      transition: (
        sessionID: string,
        from: SessionRecord["state"],
        to: SessionRecord["state"],
        patch: Partial<SessionRecord> = {},
      ) => {
        const current = records[sessionID]!;
        if (current.state !== from) throw new Error(`expected ${from}, got ${current.state}`);
        const next = { ...current, ...patch, state: to };
        records[sessionID] = next;
        return next;
      },
    },
    adapter: {},
    budget: {},
    resources: {},
    pool: { allocations: [] },
    hostRead: { has: () => false },
    logger: {},
    git: { runnerMode: "planned", spawn },
  } as unknown as OpContext;
}

function spawnStub(
  rules: Array<[RegExp, { status: number; stdout: string; stderr: string }]>,
) {
  const calls: string[][] = [];
  // Model the byte cap and overflow flag the REAL spawn boundary emits so an
  // over-cap output is refused rather than silently completed (Tier 4 item 58).
  const respond = (
    result: { status: number; stdout: string; stderr: string },
    opts?: { maxOutputBytes?: number },
  ) => {
    const cap = opts?.maxOutputBytes ?? Number.POSITIVE_INFINITY;
    const stdoutBytes = Buffer.byteLength(result.stdout, "utf8");
    const stderrBytes = Buffer.byteLength(result.stderr, "utf8");
    return {
      status: result.status,
      stdout: stdoutBytes > cap ? Buffer.from(result.stdout, "utf8").subarray(0, cap).toString("utf8") : result.stdout,
      stderr: stderrBytes > cap ? Buffer.from(result.stderr, "utf8").subarray(0, cap).toString("utf8") : result.stderr,
      timedOut: false,
      outputTruncated: stdoutBytes > cap,
      stderrTruncated: stderrBytes > cap,
    };
  };
  const spawn: OpContext["git"]["spawn"] = async (argv, opts) => {
    calls.push(argv);
    for (const [pattern, result] of rules) {
      if (pattern.test(argv.join(" "))) return respond(result, opts);
    }
    if (argv.join(" ") === "git rev-parse HEAD") {
      return respond({ status: 0, stdout: "abcdef0123456789abcdef0123456789abcdef01\n", stderr: "" }, opts);
    }
    if (argv[1] === "rev-parse" && argv[2] === "--verify") {
      return respond({ status: 0, stdout: "0123456789abcdef0123456789abcdef01234567\n", stderr: "" }, opts);
    }
    return respond({ status: 0, stdout: "", stderr: "" }, opts);
  };
  return { calls, spawn };
}

// Only the B→C path list; the later worktree comparison answers "no difference".
const NAME_ONLY = /diff --name-only --no-renames/;

describe("gitClearCommitIntent", () => {
  test("clears a cross-session wedge without changing commit markers or state", async () => {
    const intent = { resultCommit: "0123456789abcdef0123456789abcdef01234567", parentCommit: "abcdef0123456789abcdef0123456789abcdef01" };
    const original = appliedResultRecord("worker-7", {
      pendingCommit: intent,
      installedCommit: "0123456789abcdef0123456789abcdef01234567",
      committedCommit: undefined,
    });
    const records = { "session-1": orchestratorRecord, "worker-7": original };
    const { spawn } = spawnStub([[NAME_ONLY, { status: 0, stdout: "a.ts\u0000", stderr: "" }]]);
    const ctx = makeCtx(spawn, records);
    const result = await buildGitClearCommitIntentOp(ctx)({
      ...request({ projectDir: projectRoot, sandboxSessionID: "worker-7" }), operation: "gitClearCommitIntent",
    }) as { cleared: boolean; resultCommit: string; parentCommit: string };

    expect(result).toEqual({ cleared: true, ...intent });
    expect(records["session-1"]).toEqual(orchestratorRecord);
    expect(records["worker-7"]).toEqual({ ...original, pendingCommit: undefined });
    await expect(buildGitCommitOp(ctx)(request({ projectDir: projectRoot, message: "fix: recover", sandboxSessionID: "worker-7" })))
      .resolves.toMatchObject({ committed: true });
  });

  test("refuses when the session has no pending intent", async () => {
    const ctx = makeCtx(async () => ({ status: 0, stdout: "", stderr: "", timedOut: false }), { "session-1": orchestratorRecord, "worker-7": appliedResultRecord("worker-7") });
    await expect(buildGitClearCommitIntentOp(ctx)({
      ...request({ projectDir: projectRoot, sandboxSessionID: "worker-7" }), operation: "gitClearCommitIntent",
    })).rejects.toThrow("no pending commit intent");
  });

  test("refuses a target result bound to another project", async () => {
    const ctx = makeCtx(async () => ({ status: 0, stdout: "", stderr: "", timedOut: false }), { "session-1": orchestratorRecord, "worker-7": appliedResultRecord("worker-7", { projectID: "other", pendingCommit: { resultCommit: "r", parentCommit: "p" } }) });
    await expect(buildGitClearCommitIntentOp(ctx)({ ...request({ projectDir: projectRoot, sandboxSessionID: "worker-7" }), operation: "gitClearCommitIntent" })).rejects.toThrow("not bound to this project");
    expect(ctx.store.get("worker-7")?.pendingCommit).toBeDefined();
  });

  test("rejects caller-supplied path or state fields", async () => {
    const ctx = makeCtx(async () => ({ status: 0, stdout: "", stderr: "", timedOut: false }), {
      "session-1": appliedResultRecord("session-1", {
        agent: ORCHESTRATOR,
        pendingCommit: {
          resultCommit: "0123456789abcdef0123456789abcdef01234567",
          parentCommit: "abcdef0123456789abcdef0123456789abcdef01",
        },
      }),
    });
    await expect(buildGitClearCommitIntentOp(ctx)({
      ...request({ path: "/tmp/state.json" }), operation: "gitClearCommitIntent",
    })).rejects.toThrow("unexpected field 'path'");
    expect(ctx.store.get("session-1")?.pendingCommit).toBeDefined();
  });

  test("authorizes only orchestrators and classifies the operation as a mutation", async () => {
    const intent = {
      resultCommit: "0123456789abcdef0123456789abcdef01234567",
      parentCommit: "abcdef0123456789abcdef0123456789abcdef01",
    };
    expect(OPERATIONS).toContain("gitClearCommitIntent");
    expect(ALLOWED_PAYLOAD_KEYS.gitClearCommitIntent).toEqual(["projectDir", "sandboxSessionID"]);
    expect(HOST_MUTATION_OPERATIONS).toContain("gitClearCommitIntent");
    expect(new HostToolPolicy([ORCHESTRATOR]).decide("gitClearCommitIntent", "worker-agent").allowed).toBe(false);
    expect(new HostToolPolicy([ORCHESTRATOR]).decide("gitClearCommitIntent", ORCHESTRATOR).allowed).toBe(true);
    const ctx = makeCtx(async () => ({ status: 0, stdout: "", stderr: "", timedOut: false }), {
      "session-1": appliedResultRecord("session-1", { agent: "worker-agent", pendingCommit: intent }),
    });
    await expect(buildGitClearCommitIntentOp(ctx)({
      ...request({ projectDir: projectRoot }), operation: "gitClearCommitIntent",
    })).rejects.toThrow("orchestrator-only");
    expect(ctx.store.get("session-1")?.pendingCommit).toEqual(intent);
  });

  test("clearing an ambiguous intent lets the next commit attempt proceed", async () => {
    const intent = {
      resultCommit: "0123456789abcdef0123456789abcdef01234567",
      parentCommit: "abcdef0123456789abcdef0123456789abcdef01",
    };
    const { calls, spawn } = spawnStub([
      [NAME_ONLY, { status: 0, stdout: "a.ts\u0000", stderr: "" }],
      [/git rev-parse HEAD\^$/, { status: 0, stdout: "3333333333333333333333333333333333333333\n", stderr: "" }],
      [/git rev-parse HEAD$/, { status: 0, stdout: "4444444444444444444444444444444444444444\n", stderr: "" }],
    ]);
    const ctx = makeCtx(spawn, {
      "session-1": appliedResultRecord("session-1", { agent: ORCHESTRATOR, pendingCommit: intent }),
    });
    await expect(buildGitCommitOp(ctx)(request({ projectDir: projectRoot, message: "fix: recover" })))
      .rejects.toThrow("pending commit state is ambiguous");
    await buildGitClearCommitIntentOp(ctx)({ ...request({ projectDir: projectRoot }), operation: "gitClearCommitIntent" });
    const result = await buildGitCommitOp(ctx)(request({ projectDir: projectRoot, message: "fix: recover" }));
    expect(result).toMatchObject({ committed: true, alreadyCommitted: false });
    expect(calls.some((argv) => gitSubcommand(argv) === "commit")).toBe(true);
  });
});

describe("gitCommit cross-session applied result", () => {
  test("commits exactly the explicit sandboxSessionID's applied result paths", async () => {
    const { calls, spawn } = spawnStub([[NAME_ONLY, { status: 0, stdout: "a.ts\u0000", stderr: "" }]]);
    const ctx = makeCtx(spawn, {
      "session-1": orchestratorRecord,
      "worker-7": appliedResultRecord("worker-7"),
    });
    const result = (await buildGitCommitOp(ctx)(
      request({
        projectDir: projectRoot,
        message: "fix: delegated",
        sandboxSessionID: "worker-7",
      }),
    )) as { committed?: boolean; paths?: string[] };
    expect(result.committed).toBe(true);
    expect(result.paths).toEqual(["a.ts"]);
    expect(calls).toContainEqual([
      "git",
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      "refs/opencode-sandbox/baseline/worker-7",
      "refs/opencode-sandbox/result/worker-7",
      "--",
      ".",
    ]);
    expect(calls).toContainEqual(["git", "add", "--", "a.ts"]);
    expect(calls).toContainEqual([
      "git",
      "-c",
      "user.name=opencode-sandbox",
      "-c",
      "user.email=sandbox@local",
      "commit",
      "-m",
      "fix: delegated",
      "--",
      "a.ts",
    ]);
    expect(calls.flatMap((c) => c).join(" ")).not.toContain("-A");
  });

  test("refuses an unknown sandboxSessionID without committing", async () => {
    const { calls, spawn } = spawnStub([[NAME_ONLY, { status: 0, stdout: "a.ts\u0000", stderr: "" }]]);
    const ctx = makeCtx(spawn, { "session-1": orchestratorRecord });
    await expect(
      buildGitCommitOp(ctx)(
        request({ projectDir: projectRoot, message: "m", sandboxSessionID: "ghost" }),
      ),
    ).rejects.toThrow(StateError);
    expect(calls.some((c) => gitSubcommand(c) === "commit")).toBe(false);
  });

  test("refuses a sandboxSessionID that has no applied result", async () => {
    const { calls, spawn } = spawnStub([]);
    const ctx = makeCtx(spawn, {
      "session-1": orchestratorRecord,
      "worker-7": appliedResultRecord("worker-7", { state: "RESULT_READY" }),
    });
    await expect(
      buildGitCommitOp(ctx)(
        request({ projectDir: projectRoot, message: "m", sandboxSessionID: "worker-7" }),
      ),
    ).rejects.toThrow("cannot commit: sandbox session worker-7 has no applied B→C result");
    expect(calls).toHaveLength(0);
  });

  test("refuses a sandboxSessionID bound to another project", async () => {
    const { calls, spawn } = spawnStub([]);
    const ctx = makeCtx(spawn, {
      "session-1": orchestratorRecord,
      "worker-7": appliedResultRecord("worker-7", { projectID: "other" }),
    });
    await expect(
      buildGitCommitOp(ctx)(
        request({ projectDir: projectRoot, message: "m", sandboxSessionID: "worker-7" }),
      ),
    ).rejects.toThrow(StateError);
    expect(calls).toHaveLength(0);
  });

  test("refuses a result ref outside the sandbox result namespace", async () => {
    const { calls, spawn } = spawnStub([]);
    const ctx = makeCtx(spawn, {
      "session-1": orchestratorRecord,
      "worker-7": appliedResultRecord("worker-7", { resultRef: "refs/heads/main" }),
    });
    await expect(
      buildGitCommitOp(ctx)(
        request({ projectDir: projectRoot, message: "m", sandboxSessionID: "worker-7" }),
      ),
    ).rejects.toThrow(StateError);
    expect(calls).toHaveLength(0);
  });

  test("refuses a malformed sandboxSessionID without any lookup", async () => {
    const { calls, spawn } = spawnStub([]);
    const ctx = makeCtx(spawn, { "session-1": orchestratorRecord });
    for (const sandboxSessionID of ["../escape", "a/b", "with space", ".hidden"]) {
      await expect(
        buildGitCommitOp(ctx)(
          request({ projectDir: projectRoot, message: "m", sandboxSessionID }),
        ),
      ).rejects.toThrow(ValidationError);
    }
    expect(calls).toHaveLength(0);
  });

  test("still rejects protected S17 paths from the resolved result", async () => {
    const { calls, spawn } = spawnStub([
      [NAME_ONLY, { status: 0, stdout: "broker/src/server.ts\u0000", stderr: "" }],
    ]);
    const ctx = makeCtx(spawn, {
      "session-1": orchestratorRecord,
      "worker-7": appliedResultRecord("worker-7"),
    });
    await expect(
      buildGitCommitOp(ctx)(
        request({ projectDir: projectRoot, message: "m", sandboxSessionID: "worker-7" }),
      ),
    ).rejects.toThrow(StateError);
    expect(calls.some((c) => gitSubcommand(c) === "commit")).toBe(false);
  });

  test("commits an installed RESULT_READY result and returns alreadyCommitted on retry", async () => {
    const installedCommit = "0123456789abcdef0123456789abcdef01234567";
    const committedCommit = "abcdef0123456789abcdef0123456789abcdef01";
    const { calls, spawn } = spawnStub([
      [NAME_ONLY, { status: 0, stdout: "a.ts\u0000", stderr: "" }],
      [/rev-parse --verify.*result/, { status: 0, stdout: `${installedCommit}\n`, stderr: "" }],
      [/rev-parse HEAD/, { status: 0, stdout: `${committedCommit}\n`, stderr: "" }],
    ]);
    const records: Record<string, SessionRecord> = {
      "session-1": orchestratorRecord,
      "worker-7": appliedResultRecord("worker-7", {
        state: "RESULT_READY",
        installedCommit,
      }),
    };
    const ctx = makeCtx(spawn, records);
    const op = buildGitCommitOp(ctx);
    const result = (await op(request({
      projectDir: projectRoot,
      message: "fix: delegated",
      sandboxSessionID: "worker-7",
    }))) as { committed?: boolean; alreadyCommitted?: boolean };
    expect(result.committed).toBe(true);
    expect(result.alreadyCommitted).toBe(false);
    expect(records["worker-7"]?.state).toBe("RETAINED");
    expect(records["worker-7"]?.installedCommit).toBe(installedCommit);
    expect(records["worker-7"]?.committedCommit).toBe(committedCommit);
    expect(records["worker-7"]?.pendingCommit).toBeUndefined();

    const retry = (await op(request({
      projectDir: projectRoot,
      message: "fix: delegated",
      sandboxSessionID: "worker-7",
    }))) as { committed?: boolean; alreadyCommitted?: boolean };
    expect(retry.alreadyCommitted).toBe(true);
    expect(calls.filter((call) => gitSubcommand(call) === "commit")).toHaveLength(1);
  });

  test("retries a failed commit when HEAD remains at the recorded parent", async () => {
    const installedCommit = "0123456789abcdef0123456789abcdef01234567";
    const parentCommit = "1111111111111111111111111111111111111111";
    const committedCommit = "abcdef0123456789abcdef0123456789abcdef01";
    let commitAttempts = 0;
    let commitSucceeded = false;
    const calls: string[][] = [];
    const spawn: OpContext["git"]["spawn"] = async (argv) => {
      calls.push(argv);
      let stdout = "";
      let status = 0;
      if (argv.includes("--name-only") && argv.includes("--no-renames") && !argv.includes("--cached")) stdout = "a.ts\0";
      else if (argv[1] === "rev-parse" && argv[3]?.includes("result/") && argv[3]?.endsWith("^{commit}")) stdout = `${installedCommit}\n`;
      else if (argv[1] === "rev-parse" && argv[2] === "HEAD") stdout = `${commitSucceeded ? committedCommit : parentCommit}\n`;
      else if (gitSubcommand(argv) === "commit") {
        commitAttempts += 1;
        if (commitAttempts === 1) status = 1;
        else commitSucceeded = true;
      }
      return { status, stdout, stderr: status ? "temporary hook failure" : "", timedOut: false };
    };
    const records: Record<string, SessionRecord> = {
      "session-1": orchestratorRecord,
      "worker-7": appliedResultRecord("worker-7", { state: "RESULT_READY", installedCommit }),
    };
    const op = buildGitCommitOp(makeCtx(spawn, records));
    const req = request({ projectDir: projectRoot, message: "fix: delegated", sandboxSessionID: "worker-7" });
    const firstFailure = op(req);
    await expect(firstFailure).rejects.toThrow("temporary hook failure");
    // O6: the failure message names the real subcommand, not the leading `-c`.
    await expect(firstFailure).rejects.toThrow(/git commit failed \(commit\)/);
    expect(records["worker-7"]?.pendingCommit).toEqual({ resultCommit: installedCommit, parentCommit });
    const retry = (await op(req)) as { committed?: boolean; committedCommit?: string };
    expect(retry.committed).toBe(true);
    expect(retry.committedCommit).toBe(committedCommit);
    expect(commitAttempts).toBe(2);
    expect(records["worker-7"]?.pendingCommit).toBeUndefined();
  });

  test("does not create a second commit when the first RETAINED transition is lost", async () => {
    const installedCommit = "0123456789abcdef0123456789abcdef01234567";
    const committedCommit = "abcdef0123456789abcdef0123456789abcdef01";
    const baseCommit = "1111111111111111111111111111111111111111";
    const calls: string[][] = [];
    let commitRan = false;
    const spawn: OpContext["git"]["spawn"] = async (argv) => {
      calls.push(argv);
      let stdout = "";
      if (argv.includes("--name-only") && argv.includes("--no-renames") && !argv.includes("--cached")) stdout = "a.ts\0";
      else if (argv[1] === "rev-parse" && argv[3]?.includes("result/") && argv[3]?.endsWith("^{commit}")) stdout = `${installedCommit}\n`;
      else if (argv[1] === "rev-parse" && argv[2] === "HEAD^") stdout = `${baseCommit}\n`;
      else if (gitSubcommand(argv) === "commit") commitRan = true;
      else if (argv[1] === "rev-parse" && argv[2] === "HEAD") stdout = `${commitRan ? committedCommit : baseCommit}\n`;
      else if (argv[1] === "diff" && argv[2] === "--quiet") return { status: 0, stdout: "", stderr: "", timedOut: false };
      return { status: 0, stdout, stderr: "", timedOut: false };
    };
    const records: Record<string, SessionRecord> = {
      "session-1": orchestratorRecord,
      "worker-7": appliedResultRecord("worker-7", { state: "RESULT_READY", installedCommit }),
    };
    const ctx = makeCtx(spawn, records);
    const originalTransition = ctx.store.transition.bind(ctx.store);
    let loseFirstTransition = true;
    ctx.store.transition = (...args) => {
      if (loseFirstTransition) {
        loseFirstTransition = false;
        throw new Error("simulated crash before RETAINED persistence");
      }
      return originalTransition(...args);
    };
    const op = buildGitCommitOp(ctx);
    const req = request({ projectDir: projectRoot, message: "fix: delegated", sandboxSessionID: "worker-7" });
    await expect(op(req)).rejects.toThrow("simulated crash");
    const retry = (await op(req)) as { alreadyCommitted?: boolean; committedCommit?: string };
    expect(retry.alreadyCommitted).toBe(true);
    expect(retry.committedCommit).toBe(committedCommit);
    expect(calls.filter((call) => gitSubcommand(call) === "commit")).toHaveLength(1);
    expect(records["worker-7"]?.pendingCommit).toBeUndefined();
  });

  test("fails closed when HEAD advanced without the pending result proof", async () => {
    const installedCommit = "0123456789abcdef0123456789abcdef01234567";
    const parentCommit = "1111111111111111111111111111111111111111";
    const advancedHead = "abcdef0123456789abcdef0123456789abcdef01";
    const { calls, spawn } = spawnStub([
      [NAME_ONLY, { status: 0, stdout: "a.ts\0", stderr: "" }],
      [/rev-parse --verify.*result/, { status: 0, stdout: `${installedCommit}\n`, stderr: "" }],
      [/rev-parse HEAD\^/, { status: 0, stdout: `${parentCommit}\n`, stderr: "" }],
      [/rev-parse HEAD$/, { status: 0, stdout: `${advancedHead}\n`, stderr: "" }],
      [/diff --quiet/, { status: 1, stdout: "", stderr: "" }],
    ]);
    const records: Record<string, SessionRecord> = {
      "session-1": orchestratorRecord,
      "worker-7": appliedResultRecord("worker-7", {
        state: "RESULT_READY",
        installedCommit,
        pendingCommit: { resultCommit: installedCommit, parentCommit },
      }),
    };
    await expect(buildGitCommitOp(makeCtx(spawn, records))(
      request({ projectDir: projectRoot, message: "fix: delegated", sandboxSessionID: "worker-7" }),
    )).rejects.toThrow(/ambiguous|does not carry/);
    expect(calls.some((call) => gitSubcommand(call) === "commit")).toBe(false);
    expect(records["worker-7"]?.pendingCommit).toBeDefined();
  });

  test("refuses an installed result whose result ref no longer matches installedCommit", async () => {
    const { calls, spawn } = spawnStub([
      [/rev-parse --verify.*result/, { status: 0, stdout: "ffffffffffffffffffffffffffffffffffffffff\n", stderr: "" }],
    ]);
    const ctx = makeCtx(spawn, {
      "session-1": orchestratorRecord,
      "worker-7": appliedResultRecord("worker-7", {
        state: "RESULT_READY",
        installedCommit: "0123456789abcdef0123456789abcdef01234567",
      }),
    });
    await expect(
      buildGitCommitOp(ctx)(request({
        projectDir: projectRoot,
        message: "m",
        sandboxSessionID: "worker-7",
      })),
    ).rejects.toThrow(StateError);
    expect(calls.some((call) => gitSubcommand(call) === "commit")).toBe(false);
  });

  test("refuses an empty resolved result", async () => {
    const { calls, spawn } = spawnStub([[NAME_ONLY, { status: 0, stdout: "", stderr: "" }]]);
    const ctx = makeCtx(spawn, {
      "session-1": orchestratorRecord,
      "worker-7": appliedResultRecord("worker-7"),
    });
    await expect(
      buildGitCommitOp(ctx)(
        request({ projectDir: projectRoot, message: "m", sandboxSessionID: "worker-7" }),
      ),
    ).rejects.toThrow(StateError);
    expect(calls.some((c) => gitSubcommand(c) === "commit")).toBe(false);
  });
});

describe("gitCommit releases the committed result's worker", () => {
  const GiB = 1024 * 1024 * 1024;
  const installedCommit = "0123456789abcdef0123456789abcdef01234567";

  function workerHarness(overrides: Partial<SessionRecord> = {}) {
    const stopped: string[] = [];
    const removed: string[] = [];
    const { calls, spawn } = spawnStub([
      [NAME_ONLY, { status: 0, stdout: "a.ts\u0000", stderr: "" }],
      [/rev-parse --verify.*result/, { status: 0, stdout: `${installedCommit}\n`, stderr: "" }],
    ]);
    const records: Record<string, SessionRecord> = {
      "session-1": orchestratorRecord,
      "worker-7": appliedResultRecord("worker-7", {
        state: "RESULT_READY",
        installedCommit,
        workerName: "oc-sandbox-worker-7",
        workerState: "ACTIVE",
        resources: { cpu: 2, memBytes: 2 * GiB },
        ...overrides,
      }),
    };
    const ctx = makeCtx(spawn, records);
    Object.assign(ctx, {
      adapter: {
        stop: async (name: string) => { stopped.push(name); },
        remove: async (name: string) => { removed.push(name); },
        // The removal proof is modelled: the worker HEAD equals the commit the
        // host-side result ref resolves to, and the tree is clean.
        exec: async (_name: string, argv: string[]) =>
          argv[0] === "git" && argv[1] === "rev-parse"
            ? { status: 0, stdout: `${installedCommit}\n`, stderr: "", timedOut: false }
            : guestProcessReply(argv) ?? { status: 0, stdout: "", stderr: "", timedOut: false },
      },
      pool: { allocations: [{ cpu: 2, memBytes: 2 * GiB, sessionID: "worker-7" }] },
    });
    const req = request({ projectDir: projectRoot, message: "fix: delegated", sandboxSessionID: "worker-7" });
    return { calls, ctx, records, removed, req, stopped };
  }

  test("a successful commit stops and removes the worker and frees its allocation", async () => {
    const h = workerHarness();
    const result = (await buildGitCommitOp(h.ctx)(h.req)) as { committed?: boolean };

    expect(result.committed).toBe(true);
    expect(h.stopped).toEqual(["oc-sandbox-worker-7"]);
    expect(h.removed).toEqual(["oc-sandbox-worker-7"]);
    expect(h.ctx.pool.allocations).toEqual([]);
    expect(h.records["worker-7"]?.state).toBe("RETAINED");
    expect(h.records["worker-7"]?.workerName).toBeUndefined();
    expect(h.records["worker-7"]?.workerState).toBe("DESTROYED");
  });

  test("the pending-commit recovery branch releases the worker too", async () => {
    const baseCommit = "1111111111111111111111111111111111111111";
    const h = workerHarness({ pendingCommit: { resultCommit: installedCommit, parentCommit: baseCommit } });
    const spawn: OpContext["git"]["spawn"] = async (argv) => {
      let stdout = "";
      if (argv.includes("--name-only") && argv.includes("--no-renames") && !argv.includes("--cached")) stdout = "a.ts\0";
      else if (argv[1] === "rev-parse" && argv[2] === "--verify") stdout = `${installedCommit}\n`;
      else if (argv[1] === "rev-parse" && argv[2] === "HEAD^") stdout = `${baseCommit}\n`;
      else if (argv[1] === "rev-parse" && argv[2] === "HEAD") stdout = "abcdef0123456789abcdef0123456789abcdef01\n";
      return { status: 0, stdout, stderr: "", timedOut: false };
    };
    h.ctx.git.spawn = spawn;

    const result = (await buildGitCommitOp(h.ctx)(h.req)) as { alreadyCommitted?: boolean };

    expect(result.alreadyCommitted).toBe(true);
    expect(h.removed).toEqual(["oc-sandbox-worker-7"]);
    expect(h.records["worker-7"]?.workerName).toBeUndefined();
    expect(h.records["worker-7"]?.workerState).toBe("DESTROYED");
  });

  test("a failed release is logged, keeps the worker on the record and does not fail the commit", async () => {
    const h = workerHarness();
    const logged: Array<Record<string, unknown>> = [];
    Object.assign(h.ctx, { logger: { log: (entry: Record<string, unknown>) => logged.push(entry) } });
    const touch = h.ctx.store.touch.bind(h.ctx.store);
    let failNext = true;
    h.ctx.store.touch = (sessionID, patch) => {
      if (failNext && patch.workerState === "DESTROYED") {
        failNext = false;
        throw new Error("state write failed");
      }
      return touch(sessionID, patch);
    };

    const result = (await buildGitCommitOp(h.ctx)(h.req)) as { committed?: boolean };

    expect(result.committed).toBe(true);
    expect(h.records["worker-7"]?.state).toBe("RETAINED");
    expect(logged).toEqual([
      {
        sessionID: "worker-7",
        operation: "gitCommit",
        action: "release_retained_worker",
        result: "error",
        error: "state write failed",
      },
    ]);
  });

  test("a throwing logger does not fail the commit after a failed release", async () => {
    const h = workerHarness();
    Object.assign(h.ctx, { logger: { log: () => { throw new Error("logger failed"); } } });
    const touch = h.ctx.store.touch.bind(h.ctx.store);
    let failNext = true;
    h.ctx.store.touch = (sessionID, patch) => {
      if (failNext && patch.workerState === "DESTROYED") {
        failNext = false;
        throw new Error("state write failed");
      }
      return touch(sessionID, patch);
    };

    await expect(buildGitCommitOp(h.ctx)(h.req)).resolves.toMatchObject({ committed: true });

    expect(h.records["worker-7"]?.state).toBe("RETAINED");
  });

  test("an already-released worker is not stopped again", async () => {
    const h = workerHarness({ workerState: "DESTROYED" });
    await buildGitCommitOp(h.ctx)(h.req);

    expect(h.stopped).toEqual([]);
    expect(h.removed).toEqual([]);
    expect(h.ctx.pool.allocations).toHaveLength(1);
  });
});

describe("gitCommit without an explicit identifier", () => {
  test("keeps the caller's own applied result", async () => {
    const { calls, spawn } = spawnStub([[NAME_ONLY, { status: 0, stdout: "a.ts\u0000", stderr: "" }]]);
    const ctx = makeCtx(spawn, {
      "session-1": appliedResultRecord("session-1", { agent: ORCHESTRATOR }),
    });
    const result = (await buildGitCommitOp(ctx)(
      request({ projectDir: projectRoot, message: "fix: own" }),
    )) as { committed?: boolean; paths?: string[] };
    expect(result.committed).toBe(true);
    expect(calls).toContainEqual([
      "git",
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      "refs/opencode-sandbox/baseline/session-1",
      "refs/opencode-sandbox/result/session-1",
      "--",
      ".",
    ]);
  });

  test("refuses a caller whose own applied result is bound to another project", async () => {
    const { calls, spawn } = spawnStub([
      [NAME_ONLY, { status: 0, stdout: "a.ts\u0000", stderr: "" }],
    ]);
    const ctx = makeCtx(spawn, {
      "session-1": appliedResultRecord("session-1", { agent: ORCHESTRATOR, projectID: "other" }),
    });
    await expect(
      buildGitCommitOp(ctx)(request({ projectDir: projectRoot, message: "m" })),
    ).rejects.toThrow(/not bound to this project/);
    expect(calls.some((c) => gitSubcommand(c) === "commit")).toBe(false);
  });

  test("still refuses a caller with no applied result", async () => {
    const { calls, spawn } = spawnStub([]);
    const ctx = makeCtx(spawn, { "session-1": orchestratorRecord });
    await expect(
      buildGitCommitOp(ctx)(request({ projectDir: projectRoot, message: "m" })),
    ).rejects.toThrow("cannot commit: no applied B→C result for this session");
    expect(calls).toHaveLength(0);
  });
});

/**
 * T11 / C1: the release that follows a landed commit belongs to the TARGET
 * result session, not the caller. It must take that session's own non-blocking
 * lifecycle claim, never fabricate a state transition from a pre-commit
 * snapshot, and never turn contention into a failed commit.
 */
describe("gitCommit owns the target session's release (T11/C1)", () => {
  const GiB = 1024 * 1024 * 1024;
  const installedCommit = "0123456789abcdef0123456789abcdef01234567";
  const committedCommit = "abcdef0123456789abcdef0123456789abcdef01";
  const baseCommit = "1111111111111111111111111111111111111111";

  function claimHarness(overrides: Partial<SessionRecord> = {}) {
    const stopped: string[] = [];
    const removed: string[] = [];
    const logs: Array<Record<string, unknown>> = [];
    const { calls, spawn } = spawnStub([
      [NAME_ONLY, { status: 0, stdout: "a.ts\u0000", stderr: "" }],
      [/rev-parse --verify.*result/, { status: 0, stdout: `${installedCommit}\n`, stderr: "" }],
    ]);
    const records: Record<string, SessionRecord> = {
      "session-1": orchestratorRecord,
      "worker-7": appliedResultRecord("worker-7", {
        state: "RESULT_READY",
        installedCommit,
        workerName: "oc-sandbox-worker-7",
        workerState: "ACTIVE",
        resources: { cpu: 2, memBytes: 2 * GiB },
        ...overrides,
      }),
    };
    const ctx = makeCtx(spawn, records);
    (ctx.store as unknown as { list: () => SessionRecord[] }).list = () =>
      Object.values(records);
    Object.assign(ctx, {
      adapter: {
        stop: async (name: string) => {
          stopped.push(name);
        },
        remove: async (name: string) => {
          removed.push(name);
        },
        // The removal proof is modelled: worker HEAD == the exported result tip.
        exec: async (_name: string, argv: string[]) =>
          argv[0] === "git" && argv[1] === "rev-parse"
            ? { status: 0, stdout: `${installedCommit}\n`, stderr: "", timedOut: false }
            : guestProcessReply(argv) ?? { status: 0, stdout: "", stderr: "", timedOut: false },
      },
      pool: { allocations: [{ cpu: 2, memBytes: 2 * GiB, sessionID: "worker-7" }] },
      logger: { log: (entry: Record<string, unknown>) => logs.push(entry) },
    });
    const req = request({
      projectDir: projectRoot,
      message: "fix: delegated",
      sandboxSessionID: "worker-7",
    });
    return { calls, ctx, records, removed, req, stopped, logs };
  }

  test("a target claim held across the commit keeps the landed markers, skips cleanup, keeps the slot and lets the next sweep release", async () => {
    const h = claimHarness();
    let release!: () => void;
    const held = withLifecycleClaim(
      h.ctx,
      "worker-7",
      "mutation",
      () => new Promise<void>((resolve) => { release = resolve; }),
    );

    const result = (await buildGitCommitOp(h.ctx)(h.req)) as { committed?: boolean };
    expect(result.committed).toBe(true);
    // No probe/stop/remove/accounting cleanup ran under someone else's claim.
    expect(h.stopped).toEqual([]);
    expect(h.removed).toEqual([]);
    const rec = h.records["worker-7"]!;
    // The concurrent lifecycle state is preserved, not forced to RETAINED.
    expect(rec.state).toBe("RESULT_READY");
    expect(rec.installedCommit).toBe(installedCommit);
    expect(rec.committedCommit).toBe(committedCommit);
    expect(rec.pendingCommit).toBeUndefined();
    expect(rec.workerName).toBe("oc-sandbox-worker-7");
    expect(h.ctx.pool.allocations).toHaveLength(1);
    expect(h.logs).toContainEqual(
      expect.objectContaining({
        sessionID: "worker-7",
        operation: "gitCommit",
        action: "release_retained_worker_skipped_busy",
      }),
    );

    release();
    await held;
    // The retained worker is released by the sweep once ownership is free.
    const { reaped } = await sweepIdle(h.ctx, 3_600_000);
    expect(reaped).toBe(1);
    expect(h.removed).toEqual(["oc-sandbox-worker-7"]);
    expect(h.records["worker-7"]!.workerName).toBeUndefined();
    expect(h.records["worker-7"]!.workerState).toBe("DESTROYED");
    expect(h.ctx.pool.allocations).toEqual([]);
  });

  test("the pending-commit recovery path also finalizes under the target claim and skips cleanup when busy", async () => {
    const h = claimHarness({
      pendingCommit: { resultCommit: installedCommit, parentCommit: baseCommit },
    });
    h.ctx.git.spawn = async (argv) => {
      let stdout = "";
      if (argv.includes("--name-only") && argv.includes("--no-renames") && !argv.includes("--cached")) stdout = "a.ts\0";
      else if (argv[1] === "rev-parse" && argv[2] === "--verify") stdout = `${installedCommit}\n`;
      else if (argv[1] === "rev-parse" && argv[2] === "HEAD^") stdout = `${baseCommit}\n`;
      else if (argv[1] === "rev-parse" && argv[2] === "HEAD") stdout = `${committedCommit}\n`;
      return { status: 0, stdout, stderr: "", timedOut: false };
    };
    let release!: () => void;
    const held = withLifecycleClaim(
      h.ctx,
      "worker-7",
      "mutation",
      () => new Promise<void>((resolve) => { release = resolve; }),
    );

    const result = (await buildGitCommitOp(h.ctx)(h.req)) as { alreadyCommitted?: boolean };
    expect(result.alreadyCommitted).toBe(true);
    expect(h.stopped).toEqual([]);
    expect(h.removed).toEqual([]);
    const rec = h.records["worker-7"]!;
    expect(rec.state).toBe("RESULT_READY");
    expect(rec.installedCommit).toBe(installedCommit);
    expect(rec.committedCommit).toBe(committedCommit);
    expect(rec.pendingCommit).toBeUndefined();
    expect(h.ctx.pool.allocations).toHaveLength(1);
    expect(h.logs).toContainEqual(
      expect.objectContaining({ action: "release_retained_worker_skipped_busy" }),
    );
    release();
    await held;
  });

  test("a state change during the commit is read fresh: markers land without a stale transition", async () => {
    const h = claimHarness();
    const realSpawn = h.ctx.git.spawn;
    let moved = false;
    h.ctx.git.spawn = async (argv, opts) => {
      if (!moved && argv.includes("--name-only")) {
        moved = true;
        // A concurrent keep retained the record while the host commit ran.
        h.records["worker-7"]!.state = "RETAINED";
      }
      return realSpawn(argv, opts);
    };

    const result = (await buildGitCommitOp(h.ctx)(h.req)) as { committed?: boolean };
    expect(result.committed).toBe(true);
    const rec = h.records["worker-7"]!;
    expect(rec.state).toBe("RETAINED");
    expect(rec.installedCommit).toBe(installedCommit);
    expect(rec.committedCommit).toBe(committedCommit);
    expect(rec.pendingCommit).toBeUndefined();
    // Ownership WAS available, so the release still runs under the claim.
    expect(h.removed).toEqual(["oc-sandbox-worker-7"]);
    expect(h.records["worker-7"]!.workerState).toBe("DESTROYED");
    expect(h.ctx.pool.allocations).toEqual([]);
  });

  test("the target claim is held through the removal: a concurrent mutation is refused until the commit finishes", async () => {
    const h = claimHarness();
    const originalStop = h.ctx.adapter.stop;
    let stopSeen!: () => void;
    const stoppedAt = new Promise<void>((resolve) => { stopSeen = resolve; });
    h.ctx.adapter.stop = async (name: string) => {
      stopSeen();
      await originalStop(name);
    };
    const originalRemove = h.ctx.adapter.remove;
    let releaseRemove!: () => void;
    const removeGate = new Promise<void>((resolve) => { releaseRemove = resolve; });
    h.ctx.adapter.remove = async (name: string) => {
      await removeGate;
      await originalRemove(name);
    };

    const commit = buildGitCommitOp(h.ctx)(h.req);
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      stoppedAt,
      new Promise<never>((_, reject) => {
        watchdog = setTimeout(() => reject(new Error("commit never reached removal")), 2_000);
      }),
    ]);
    if (watchdog) clearTimeout(watchdog);

    // Ownership is on the TARGET session, held through proof/removal/bookkeeping.
    await expect(
      withLifecycleClaim(h.ctx, "worker-7", "mutation", async () => "second"),
    ).rejects.toThrow(/already in flight/);
    releaseRemove();
    await expect(commit).resolves.toMatchObject({ committed: true });
    // Positive control: the claim is free once the commit settles.
    await expect(
      withLifecycleClaim(h.ctx, "worker-7", "mutation", async () => "ok"),
    ).resolves.toBe("ok");
  });

  test("an unrelated session's claim does not block the target release (positive control)", async () => {
    const h = claimHarness();
    let release!: () => void;
    const held = withLifecycleClaim(
      h.ctx,
      "another-session",
      "mutation",
      () => new Promise<void>((resolve) => { release = resolve; }),
    );
    const result = (await buildGitCommitOp(h.ctx)(h.req)) as { committed?: boolean };
    expect(result.committed).toBe(true);
    expect(h.stopped).toEqual(["oc-sandbox-worker-7"]);
    expect(h.removed).toEqual(["oc-sandbox-worker-7"]);
    expect(h.records["worker-7"]!.state).toBe("RETAINED");
    expect(h.ctx.pool.allocations).toEqual([]);
    release();
    await held;
  });
});

/** Real git: the commit must carry the reviewed result, not later edits (Tier 4 item 31). */
describe("gitCommit refuses a worktree that differs from the result", () => {
  interface Env {
    repo: string;
    git: (...args: string[]) => string;
    records: Record<string, SessionRecord>;
    commit: () => Promise<{ committed?: boolean; committedCommit?: string }>;
    calls: string[][];
    stateDir: string;
  }

  /** The result changes mod.ts, adds new.ts and deletes gone.ts; the worktree starts with it installed. */
  async function withInstalledResult(
    body: (env: Env) => Promise<void>,
    names = { mod: "mod.ts", gone: "gone.ts" },
    truncate: (argv: string[]) => boolean = () => false,
  ): Promise<void> {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "commit-result-")));
    try {
      const repo = join(root, "repo");
      const stateDir = join(root, "state");
      mkdirSync(repo);
      const git = (...args: string[]): string => {
        const res = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
        if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
        return res.stdout.trim();
      };
      git("init", "-q", "-b", "main");
      git("config", "user.name", "Commit Test");
      git("config", "user.email", "commit@example.invalid");
      git("config", "commit.gpgsign", "false");
      writeFileSync(join(repo, names.mod), "baseline\n");
      writeFileSync(join(repo, names.gone), "delete me\n");
      writeFileSync(join(repo, "other.ts"), "other\n");
      git("add", "-A");
      git("commit", "-q", "-m", "baseline");
      git("update-ref", "refs/opencode-sandbox/baseline/worker-7", "HEAD");
      git("checkout", "-q", "-b", "result");
      writeFileSync(join(repo, names.mod), "result\n");
      writeFileSync(join(repo, "new.ts"), "fresh\n");
      rmSync(join(repo, names.gone));
      git("add", "-A");
      git("commit", "-q", "-m", "result");
      git("update-ref", "refs/opencode-sandbox/result/worker-7", "HEAD");
      const installedCommit = git("rev-parse", "HEAD");
      git("checkout", "-q", "main");
      writeFileSync(join(repo, names.mod), "result\n");
      writeFileSync(join(repo, "new.ts"), "fresh\n");
      rmSync(join(repo, names.gone));

      const calls: string[][] = [];
      const spawn: OpContext["git"]["spawn"] = async (argv, opts) => {
        calls.push(argv);
        const res = spawnSync(argv[0]!, argv.slice(1), {
          cwd: opts.cwd ?? repo,
          env: { ...process.env, ...opts.env },
          encoding: "utf8",
        });
        return { status: res.status, stdout: res.stdout, stderr: res.stderr, timedOut: false, outputTruncated: truncate(argv) };
      };
      const records: Record<string, SessionRecord> = {
        "session-1": orchestratorRecord,
        "worker-7": appliedResultRecord("worker-7", { state: "RESULT_READY", installedCommit }),
      };
      const ctx = makeCtx(spawn, records);
      ctx.config.projects = [{ id: "test", path: repo }];
      ctx.config.stateDir = stateDir;
      await body({
        repo, git, records, calls, stateDir,
        commit: async () =>
          (await buildGitCommitOp(ctx)(
            request({ projectDir: repo, message: "fix: delegated", sandboxSessionID: "worker-7" }),
          )) as { committed?: boolean; committedCommit?: string },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test("commits the installed result, and the commit carries the same content", async () => {
    await withInstalledResult(async (e) => {
      writeFileSync(join(e.repo, "other.ts"), "an edit outside the result\n");
      const result = await e.commit();
      expect(result.committed).toBe(true);
      expect(e.git("diff", "--name-only", "refs/opencode-sandbox/result/worker-7", "HEAD")).toBe("");
      expect(e.git("status", "--porcelain")).toBe("M other.ts");
      expect(readdirSync(join(e.stateDir, "tmp"))).toEqual([]);
    });
  });

  test.each([
    ["an edited file", "mod.ts", (repo: string) => writeFileSync(join(repo, "mod.ts"), "later edit\n")],
    ["an edited new file", "new.ts", (repo: string) => writeFileSync(join(repo, "new.ts"), "later edit\n")],
    ["a removed file", "new.ts", (repo: string) => rmSync(join(repo, "new.ts"))],
    ["a deleted file that is back", "gone.ts", (repo: string) => writeFileSync(join(repo, "gone.ts"), "delete me\n")],
    ["a changed file mode", "mod.ts", (repo: string) => chmodSync(join(repo, "mod.ts"), 0o755)],
  ])("refuses %s, names it and changes nothing", async (_name, path, edit) => {
    await withInstalledResult(async (e) => {
      edit(e.repo);
      const head = e.git("rev-parse", "HEAD");
      const status = e.git("status", "--porcelain");
      const refused = e.commit();
      await expect(refused).rejects.toThrow(StateError);
      await expect(refused).rejects.toThrow(`cannot commit: the worktree differs from the result at: ${path}.`);
      expect(e.git("rev-parse", "HEAD")).toBe(head);
      expect(e.git("status", "--porcelain")).toBe(status);
      expect(e.records["worker-7"]?.pendingCommit).toBeUndefined();
      expect(e.calls.some((argv) => argv.includes("add") || gitSubcommand(argv) === "commit")).toBe(false);
    });
  });

  test.each([
    ["an owner draft in the index of a changed file", "mod.ts"],
    ["an owner draft in the index of a new file", "new.ts"],
    ["an owner draft in the index of a deleted file", "gone.ts"],
  ])("refuses %s, names it and keeps the draft", async (_name, path) => {
    await withInstalledResult(async (e) => {
      const full = join(e.repo, path);
      const installed = existsSync(full) ? readFileSync(full) : undefined;
      writeFileSync(full, "owner draft\n");
      e.git("add", "--", path);
      if (installed === undefined) rmSync(full);
      else writeFileSync(full, installed);
      const head = e.git("rev-parse", "HEAD");
      const refused = e.commit();
      await expect(refused).rejects.toThrow(StateError);
      await expect(refused).rejects.toThrow(`cannot commit: the index holds different staged content at: ${path}.`);
      expect(e.git("show", `:${path}`)).toBe("owner draft");
      expect(e.git("rev-parse", "HEAD")).toBe(head);
      expect(e.records["worker-7"]?.pendingCommit).toBeUndefined();
    });
  });

  test("commits when the index already holds the result", async () => {
    await withInstalledResult(async (e) => {
      e.git("add", "-A");
      expect((await e.commit()).committed).toBe(true);
      expect(e.git("status", "--porcelain")).toBe("");
    });
  });

  test("refuses a deleted file that is back when git quotes its name", async () => {
    const names = { mod: "mod.ts", gone: "suppressé \"x\".ts" };
    await withInstalledResult(async (e) => {
      writeFileSync(join(e.repo, names.gone), "delete me\n");
      await expect(e.commit()).rejects.toThrow(`differs from the result at: ${names.gone}.`);
    }, names);
  });

  test("a result file with glob characters selects only itself", async () => {
    const names = { mod: "[ot]*.ts", gone: "gone.ts" };
    await withInstalledResult(async (e) => {
      writeFileSync(join(e.repo, "other.ts"), "an edit outside the result\n");
      expect((await e.commit()).committed).toBe(true);
      expect(e.git("status", "--porcelain")).toBe("M other.ts");
    }, names);
  });

  test.each(["--diff-filter=D", "GIT-COMPARE"])("refuses when the comparison output is truncated (%s)", async (which) => {
    await withInstalledResult(
      async (e) => {
        await expect(e.commit()).rejects.toThrow(StateError);
        expect(e.records["worker-7"]?.pendingCommit).toBeUndefined();
        expect(e.calls.some((argv) => gitSubcommand(argv) === "commit")).toBe(false);
      },
      undefined,
      (argv) => argv.includes("--name-only") &&
        (which === "GIT-COMPARE" ? !argv.includes("--no-renames") : argv.includes(which)),
    );
  });

  test("a retry after a failed commit also refuses a later edit", async () => {
    await withInstalledResult(async (e) => {
      const hook = join(e.repo, ".git", "hooks", "pre-commit");
      mkdirSync(join(e.repo, ".git", "hooks"), { recursive: true });
      writeFileSync(hook, "#!/bin/sh\nexit 1\n");
      chmodSync(hook, 0o755);
      await expect(e.commit()).rejects.toThrow("git commit failed (commit)");
      expect(e.records["worker-7"]?.pendingCommit).toBeDefined();
      rmSync(hook);
      e.git("reset", "-q");
      writeFileSync(join(e.repo, "mod.ts"), "later edit\n");
      await expect(e.commit()).rejects.toThrow("differs from the result at: mod.ts");
      writeFileSync(join(e.repo, "mod.ts"), "result\n");
      expect((await e.commit()).committed).toBe(true);
      expect(existsSync(join(e.repo, "gone.ts"))).toBe(false);
    });
  });

  /** Replace the result with the content that `edit` makes from the baseline, and install it. */
  function replaceResult(e: Env, edit: () => void): void {
    e.git("checkout", "-q", "-f", "-B", "result", "main");
    rmSync(join(e.repo, "new.ts"), { force: true });
    edit();
    e.git("add", "-A");
    e.git("commit", "-q", "-m", "result");
    e.git("update-ref", "refs/opencode-sandbox/result/worker-7", "HEAD");
    e.records["worker-7"]!.installedCommit = e.git("rev-parse", "HEAD");
    e.git("checkout", "-q", "-f", "main");
    e.git("restore", "--source=result", "--worktree", "--", ".");
  }

  test.each([
    ["changes and deletes files", () => {}],
    ["only deletes files", (e: Env) => replaceResult(e, () => rmSync(join(e.repo, "gone.ts")))],
  ])("a retry with no manual reset commits a result that %s (Tier 4 item 89)", async (_name, prepare) => {
    await withInstalledResult(async (e) => {
      prepare(e);
      const hook = join(e.repo, ".git", "hooks", "pre-commit");
      mkdirSync(join(e.repo, ".git", "hooks"), { recursive: true });
      writeFileSync(hook, "#!/bin/sh\nexit 1\n");
      chmodSync(hook, 0o755);
      await expect(e.commit()).rejects.toThrow("git commit failed (commit)");
      // A broker from before the fix staged the deletion.
      e.git("rm", "-q", "--cached", "--ignore-unmatch", "--", "gone.ts");
      rmSync(hook);
      expect((await e.commit()).committed).toBe(true);
      expect(e.git("diff", "--name-only", "refs/opencode-sandbox/result/worker-7", "HEAD")).toBe("");
      expect(e.git("status", "--porcelain")).toBe("");
    });
  });

  test("commits a result that replaces a directory with a file", async () => {
    await withInstalledResult(async (e) => {
      e.git("checkout", "-q", "-f", "main");
      mkdirSync(join(e.repo, "dir"));
      writeFileSync(join(e.repo, "dir", "a.ts"), "a\n");
      e.git("add", "dir");
      e.git("commit", "-q", "-m", "baseline 2");
      e.git("update-ref", "refs/opencode-sandbox/baseline/worker-7", "HEAD");
      replaceResult(e, () => {
        rmSync(join(e.repo, "dir"), { recursive: true });
        writeFileSync(join(e.repo, "dir"), "a file now\n");
      });
      expect((await e.commit()).committed).toBe(true);
      expect(e.git("diff", "--name-only", "refs/opencode-sandbox/result/worker-7", "HEAD")).toBe("");
      expect(e.git("status", "--porcelain")).toBe("");
    });
  });

  /** The result replaces the file gone.ts with a directory of new files. */
  function replaceFileWithDirectory(e: Env): void {
    replaceResult(e, () => {
      rmSync(join(e.repo, "gone.ts"));
      mkdirSync(join(e.repo, "gone.ts", "deep", "er"), { recursive: true });
      writeFileSync(join(e.repo, "gone.ts", "c.ts"), "c\n");
      writeFileSync(join(e.repo, "gone.ts", "deep", "er", "b.ts"), "b\n");
    });
  }

  const REPLACED = "D\tgone.ts\nA\tgone.ts/c.ts\nA\tgone.ts/deep/er/b.ts";

  test("commits a result that replaces a file with a directory, and only its paths (item 90)", async () => {
    await withInstalledResult(async (e) => {
      replaceFileWithDirectory(e);
      writeFileSync(join(e.repo, "staged.ts"), "staged, not in the result\n");
      e.git("add", "staged.ts");
      writeFileSync(join(e.repo, "other.ts"), "an edit outside the result\n");
      expect((await e.commit()).committed).toBe(true);
      expect(e.git("diff", "--name-status", "--no-renames", "HEAD^", "HEAD")).toBe(REPLACED);
      expect(e.git("status", "--porcelain")).toBe("M other.ts\nA  staged.ts");
    });
  });

  test.each([
    ["an untracked file", (dir: string) => writeFileSync(join(dir, "deep", "extra.ts"), "extra\n")],
    ["an empty directory in place of it", (dir: string) => {
      rmSync(dir, { recursive: true });
      mkdirSync(dir);
    }],
    ["an empty subdirectory", (dir: string) => mkdirSync(join(dir, "deep", "empty"))],
    ["a symlink in place of it", (dir: string) => {
      rmSync(dir, { recursive: true });
      symlinkSync("mod.ts", dir);
    }],
  ])("refuses a file-to-directory result with %s, names the deleted path and changes nothing", async (_name, edit) => {
    await withInstalledResult(async (e) => {
      replaceFileWithDirectory(e);
      edit(join(e.repo, "gone.ts"));
      const head = e.git("rev-parse", "HEAD");
      const status = e.git("status", "--porcelain");
      await expect(e.commit()).rejects.toThrow(/differs from the result at: gone\.ts[,.]/);
      expect(e.git("rev-parse", "HEAD")).toBe(head);
      expect(e.git("status", "--porcelain")).toBe(status);
      expect(e.records["worker-7"]?.pendingCommit).toBeUndefined();
    });
  });

  test("a retry after a failed hook commits a file-to-directory result (item 90)", async () => {
    await withInstalledResult(async (e) => {
      replaceFileWithDirectory(e);
      const hook = join(e.repo, ".git", "hooks", "pre-commit");
      mkdirSync(join(e.repo, ".git", "hooks"), { recursive: true });
      writeFileSync(hook, "#!/bin/sh\nexit 1\n");
      chmodSync(hook, 0o755);
      await expect(e.commit()).rejects.toThrow("git commit failed (commit)");
      rmSync(hook);
      expect((await e.commit()).committed).toBe(true);
      expect(e.git("diff", "--name-status", "--no-renames", "HEAD^", "HEAD")).toBe(REPLACED);
      expect(e.git("status", "--porcelain")).toBe("");
    });
  });
});
