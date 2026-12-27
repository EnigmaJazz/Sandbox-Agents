/**
 * T2 (install) — host sandbox-result install operation.
 *
 * Verifies the fixed argv vectors, the fail-closed resolution, the binding
 * between the previewed and installed result commit, deletion handling, and
 * that no install ever stages the index.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { PolicyError } from "../src/policy.ts";
import { buildSandboxResultInstallOp, type OpContext } from "../src/service.ts";
import { validateEnvelope } from "../src/validation.ts";
import { assertResultDiffPaths, buildResultRestoreArgv } from "../src/sandbox-result.ts";
import { StateError } from "../src/state.ts";
import { ValidationError } from "../src/validation.ts";
import type { BrokerRequestEnvelope, SessionRecord } from "../src/types.ts";

// Without this, the default configuration uses the live broker state folder.
const testStateDir = mkdtempSync(join(tmpdir(), "sandbox-result-install-state-"));
afterAll(() => rmSync(testStateDir, { recursive: true, force: true }));

const ORCHESTRATOR = "gentle-orchestrator";
const projectRoot = process.cwd();

const BASELINE_7 = "refs/opencode-sandbox/baseline/worker-7";
const RESULT_7 = "refs/opencode-sandbox/result/worker-7";
const COMMIT_7 = "0123456789abcdef0123456789abcdef01234567";
const OTHER_COMMIT = "ffffffffffffffffffffffffffffffffffffffff";

function request(payload: Record<string, unknown>): BrokerRequestEnvelope {
  return {
    version: 1,
    id: "req-sandboxResultInstall",
    operation: "sandboxResultInstall",
    sessionID: "session-1",
    agent: ORCHESTRATOR,
    payload,
  };
}

function installRequest(payload: Record<string, unknown> = {}): BrokerRequestEnvelope {
  return request({
    projectDir: projectRoot,
    sandboxSessionID: "worker-7",
    expectedResultCommit: COMMIT_7,
    ...payload,
  });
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
    store: {
      get: (sessionID: string) => records[sessionID],
      touch: (sessionID: string, patch: Partial<SessionRecord>) => {
        const next = { ...records[sessionID]!, ...patch };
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

const isNameOnly = (argv: string[]) => argv.includes("--name-only");
const isRaw = (argv: string[]) => argv.includes("--raw");
const isRevParse = (argv: string[]) => argv[1] === "rev-parse";
const isWorkingTreeDiff = (argv: string[]) => argv[0] === "git" && argv[1] === "diff" && argv.includes("--quiet");
const isRestore = (argv: string[]) => argv[1] === "restore";
const isRm = (argv: string[]) => argv[0] === "rm";

function ok(result: Partial<{ status: number; stdout: string; stderr: string }>): StubRule["result"] {
  return { status: 0, stdout: "", stderr: "", ...result };
}

/** Every install must restore/delete only; it must never stage the index. */
function expectNoIndexStaging(calls: string[][]): void {
  const joined = calls.flat().join(" ");
  for (const argv of calls) {
    expect(argv).not.toContain("--staged");
    expect(argv).not.toContain("--cached");
    expect(argv).not.toContain("--index");
    expect(argv).not.toContain("-A");
    expect(argv).not.toContain("--all");
    expect(argv).not.toContain("update-index");
  }
  expect(joined).not.toContain("git add");
  expect(joined).not.toContain("git reset");
  expect(joined).not.toContain("git rm");
  expect(joined).not.toContain("git checkout");
}

const record7 = () => ({
  "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", agent: ORCHESTRATOR }),
  "worker-7": readableRecord("worker-7"),
});

describe("sandboxResultInstall — fixed argv and install", () => {
  test("installs the result's present path when the baseline has not diverged", async () => {
    const { calls, spawn } = spawnStub([
      { match: isRevParse, result: ok({ stdout: `${COMMIT_7}\n` }) },
      { match: isNameOnly, result: ok({ stdout: "a.ts\u0000" }) },
      { match: isRaw, result: ok({ stdout: ":100644 100644 1111111 2222222 M\ta.ts\n" }) },
    ]);
    const ctx = makeCtx(spawn, record7());
    const result = (await buildSandboxResultInstallOp(ctx)(installRequest())) as {
      installed: boolean;
      resultRef: string;
      resultCommit: string;
      paths: string[];
      restoredPaths: string[];
      deletedPaths: string[];
    };
    expect(result.installed).toBe(true);
    expect(result.resultRef).toBe(RESULT_7);
    expect(result.resultCommit).toBe(COMMIT_7);
    expect(result.paths).toEqual(["a.ts"]);
    const divergenceCheck = ["git", "diff", "--quiet", BASELINE_7, "--", "a.ts"];
    expect(calls).toContainEqual(divergenceCheck);
    expect(
      calls.findIndex((argv) => JSON.stringify(argv) === JSON.stringify(divergenceCheck)),
    ).toBeLessThan(calls.findIndex((argv) => argv[1] === "restore" || argv[0] === "rm"));
    expect(calls).toContainEqual([
      "git",
      "restore",
      `--source=${COMMIT_7}`,
      "--worktree",
      "--",
      "a.ts",
    ]);
    expectNoIndexStaging(calls);
  });

  test("restores a new-file result path and never stages it", async () => {
    const { calls, spawn } = spawnStub([
      { match: isRevParse, result: ok({ stdout: `${COMMIT_7}\n` }) },
      { match: isNameOnly, result: ok({ stdout: "new.ts\u0000" }) },
      { match: isRaw, result: ok({ stdout: ":000000 100644 0000000 3333333 A\tnew.ts\n" }) },
    ]);
    const ctx = makeCtx(spawn, record7());
    const result = (await buildSandboxResultInstallOp(ctx)(installRequest())) as {
      installed: boolean;
      restoredPaths: string[];
      deletedPaths: string[];
    };
    expect(result.installed).toBe(true);
    expect(result.restoredPaths).toEqual(["new.ts"]);
    expect(result.deletedPaths).toEqual([]);
    expect(calls).toContainEqual([
      "git",
      "restore",
      `--source=${COMMIT_7}`,
      "--worktree",
      "--",
      "new.ts",
    ]);
    expect(calls.some(isRm)).toBe(false);
    expectNoIndexStaging(calls);
  });

  test("the protocol exposes sandboxResultInstall with the exact payload allowlist", () => {
    const accepted = validateEnvelope({
      version: 1,
      id: "req",
      operation: "sandboxResultInstall",
      sessionID: "session-1",
      payload: {
        projectDir: projectRoot,
        sandboxSessionID: "worker-7",
        expectedResultCommit: COMMIT_7,
      },
    });
    expect(accepted.operation).toBe("sandboxResultInstall");
    expect(() =>
      validateEnvelope({
        version: 1,
        id: "req",
        operation: "sandboxResultInstall",
        sessionID: "session-1",
        payload: { projectDir: projectRoot, ref: "refs/heads/main" },
      }),
    ).toThrow(ValidationError);
  });
});

describe("sandboxResultInstall — release promotion boundary (AC4)", () => {
  test("refuses a live SANDBOX_ACTIVE record that already holds the exported pair", async () => {
    const { calls, spawn } = spawnStub([]);
    const ctx = makeCtx(spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", agent: ORCHESTRATOR }),
      // Exactly what a release proves before its cleanup is written: the durable
      // pair exists, but the session is not a readable result state yet.
      "worker-7": readableRecord("worker-7", { state: "SANDBOX_ACTIVE", workerName: "worker-7", workerState: "ACTIVE", resultBaseline: COMMIT_7 }),
    });
    await expect(buildSandboxResultInstallOp(ctx)(installRequest())).rejects.toThrow(/no B→C result/);
    expect(calls).toHaveLength(0);
  });

  test("installs the same pair once the release promoted the state to RESULT_READY", async () => {
    const { spawn } = spawnStub([
      { match: isRevParse, result: ok({ stdout: `${COMMIT_7}\n` }) },
      { match: isNameOnly, result: ok({ stdout: "a.ts\u0000" }) },
      { match: isRaw, result: ok({ stdout: ":100644 100644 1111111 2222222 M\ta.ts\n" }) },
    ]);
    const ctx = makeCtx(spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", agent: ORCHESTRATOR }),
      // The ONLY difference from the refusal above: the release wrote the state.
      "worker-7": readableRecord("worker-7", { resultBaseline: COMMIT_7 }),
    });
    expect(await buildSandboxResultInstallOp(ctx)(installRequest())).toMatchObject({
      installed: true,
      resultCommit: COMMIT_7,
    });
  });

  test("refuses when the exported pair is present but its baseline is malformed", async () => {
    const { calls, spawn } = spawnStub([{ match: isRevParse, result: ok({ stdout: `${COMMIT_7}\n` }) }]);
    const ctx = makeCtx(spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", agent: ORCHESTRATOR }),
      "worker-7": readableRecord("worker-7", { resultBaseline: "not-a-commit" }),
    });
    await expect(buildSandboxResultInstallOp(ctx)(installRequest())).rejects.toThrow(/baseline is malformed/);
    expect(calls.some(isRestore)).toBe(false);
  });

  test("refuses a readable result that belongs to another project, before any git mutation", async () => {
    // The caller's project is `test`; the result belongs to `other`.
    const refused = spawnStub([]);
    const refusedCtx = makeCtx(refused.spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", agent: ORCHESTRATOR, projectID: "test" }),
      "worker-7": readableRecord("worker-7", { projectID: "other" }),
    });
    await expect(buildSandboxResultInstallOp(refusedCtx)(installRequest())).rejects.toThrow(
      /not bound to this project/,
    );
    // Refused before any host step: no rev-parse, no restore.
    expect(refused.calls).toHaveLength(0);

    // Positive control, ONE field different: the SAME fixture bound to the
    // caller's project installs the result.
    const bound = spawnStub([
      { match: isRevParse, result: ok({ stdout: `${COMMIT_7}\n` }) },
      { match: isNameOnly, result: ok({ stdout: "a.ts\u0000" }) },
      { match: isRaw, result: ok({ stdout: ":100644 100644 1111111 2222222 M\ta.ts\n" }) },
    ]);
    const boundCtx = makeCtx(bound.spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", agent: ORCHESTRATOR, projectID: "test" }),
      "worker-7": readableRecord("worker-7", { projectID: "test" }),
    });
    expect(await buildSandboxResultInstallOp(boundCtx)(installRequest())).toMatchObject({
      installed: true,
      resultCommit: COMMIT_7,
    });
    expect(bound.calls.some(isRestore)).toBe(true);
  });

  test("refuses a result ref outside the sandbox result namespace, before any git mutation", async () => {
    const refused = spawnStub([]);
    const refusedCtx = makeCtx(refused.spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", agent: ORCHESTRATOR }),
      // A readable state and a bound project, but the ref names a foreign namespace.
      "worker-7": readableRecord("worker-7", { resultBaseline: COMMIT_7, resultRef: "refs/heads/main" }),
    });
    await expect(buildSandboxResultInstallOp(refusedCtx)(installRequest())).rejects.toThrow(
      /outside the sandbox result namespace/,
    );
    expect(refused.calls).toHaveLength(0);

    // Positive control, ONE field different: the same record with a sandbox
    // result ref installs.
    const bound = spawnStub([
      { match: isRevParse, result: ok({ stdout: `${COMMIT_7}\n` }) },
      { match: isNameOnly, result: ok({ stdout: "a.ts\u0000" }) },
      { match: isRaw, result: ok({ stdout: ":100644 100644 1111111 2222222 M\ta.ts\n" }) },
    ]);
    const boundCtx = makeCtx(bound.spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", agent: ORCHESTRATOR }),
      "worker-7": readableRecord("worker-7", { resultBaseline: COMMIT_7, resultRef: RESULT_7 }),
    });
    expect(await buildSandboxResultInstallOp(boundCtx)(installRequest())).toMatchObject({
      installed: true,
      resultCommit: COMMIT_7,
    });
    expect(bound.calls.some(isRestore)).toBe(true);
  });
});

describe("sandboxResultInstall — baseline divergence", () => {
  test("refuses a divergent restore path and names it before mutation", async () => {
    const { calls, spawn } = spawnStub([
      { match: isRevParse, result: ok({ stdout: `${COMMIT_7}\n` }) },
      { match: isNameOnly, result: ok({ stdout: "a.ts\u0000" }) },
      { match: isRaw, result: ok({ stdout: ":100644 100644 1111111 2222222 M\ta.ts\n" }) },
      { match: isWorkingTreeDiff, result: { status: 1, stdout: "", stderr: "" } },
      { match: (argv) => argv[0] === "git" && argv[1] === "diff" && argv.includes("--name-only"), result: ok({ stdout: "a.ts\u0000" }) },
    ]);
    const ctx = makeCtx(spawn, record7());
    await expect(buildSandboxResultInstallOp(ctx)(installRequest())).rejects.toThrow(/a\.ts/);
    const check = ["git", "diff", "--quiet", BASELINE_7, "--", "a.ts"];
    expect(calls).toContainEqual(check);
    expect(calls.some(isRestore)).toBe(false);
    expect(calls.some(isRm)).toBe(false);
  });

  test("refuses a divergent delete path and names it before deletion", async () => {
    const { calls, spawn } = spawnStub([
      { match: isRevParse, result: ok({ stdout: `${COMMIT_7}\n` }) },
      { match: isNameOnly, result: ok({ stdout: "gone.ts\u0000" }) },
      { match: isRaw, result: ok({ stdout: ":100644 000000 1111111 0000000 D\tgone.ts\n" }) },
      { match: isWorkingTreeDiff, result: { status: 1, stdout: "", stderr: "" } },
      { match: (argv) => argv[0] === "git" && argv[1] === "diff" && argv.includes("--name-only"), result: ok({ stdout: "gone.ts\u0000" }) },
    ]);
    const ctx = makeCtx(spawn, record7());
    await expect(buildSandboxResultInstallOp(ctx)(installRequest())).rejects.toThrow(/gone\.ts/);
    const check = ["git", "diff", "--quiet", BASELINE_7, "--", "gone.ts"];
    expect(calls).toContainEqual(check);
    expect(calls.some(isRestore)).toBe(false);
    expect(calls.some(isRm)).toBe(false);
  });

  test("refuses when the baseline cannot be resolved", async () => {
    const { calls, spawn } = spawnStub([
      { match: isRevParse, result: ok({ stdout: `${COMMIT_7}\n` }) },
      { match: isNameOnly, result: ok({ stdout: "a.ts\u0000" }) },
      { match: isRaw, result: ok({ stdout: ":100644 100644 1111111 2222222 M\ta.ts\n" }) },
      { match: isWorkingTreeDiff, result: { status: 128, stdout: "", stderr: "fatal: bad revision" } },
    ]);
    const ctx = makeCtx(spawn, record7());
    await expect(buildSandboxResultInstallOp(ctx)(installRequest())).rejects.toThrow(/baseline/);
    expect(calls.some(isRestore)).toBe(false);
    expect(calls.some(isRm)).toBe(false);
  });
});

describe("sandboxResultInstall — commit binding (preview == installed)", () => {
  test("refuses a result ref that moved since the preview by name", async () => {
    const { calls, spawn } = spawnStub([
      { match: isRevParse, result: ok({ stdout: `${OTHER_COMMIT}\n` }) },
      { match: isNameOnly, result: ok({ stdout: "a.ts\u0000" }) },
      { match: isRaw, result: ok({ stdout: ":100644 100644 1111111 2222222 M\ta.ts\n" }) },
    ]);
    const ctx = makeCtx(spawn, record7());
    await expect(
      buildSandboxResultInstallOp(ctx)(installRequest()),
    ).rejects.toThrow(/result-commit-mismatch/);
    expect(calls.some(isRestore)).toBe(false);
    expect(calls.some(isRm)).toBe(false);
  });

  test("installs when expectedResultCommit matches and persists installedCommit", async () => {
    const { calls, spawn } = spawnStub([
      { match: isRevParse, result: ok({ stdout: `${COMMIT_7}\n` }) },
      { match: isNameOnly, result: ok({ stdout: "a.ts\u0000" }) },
      { match: isRaw, result: ok({ stdout: ":100644 100644 1111111 2222222 M\ta.ts\n" }) },
    ]);
    const records = record7();
    const ctx = makeCtx(spawn, records);
    const result = (await buildSandboxResultInstallOp(ctx)(installRequest())) as {
      installed: boolean;
      resultCommit: string;
    };
    expect(result.installed).toBe(true);
    expect(result.resultCommit).toBe(COMMIT_7);
    expect(records["worker-7"]?.installedCommit).toBe(COMMIT_7);
    expect(calls).toContainEqual(["git", "rev-parse", "--verify", `${RESULT_7}^{commit}`]);
  });

  test("returns alreadyInstalled only after verifying the result ref and worktree", async () => {
    const { calls, spawn } = spawnStub([
      { match: isRevParse, result: ok({ stdout: `${COMMIT_7}\n` }) },
      { match: isNameOnly, result: ok({ stdout: "a.ts\0" }) },
      { match: isRaw, result: ok({ stdout: ":100644 100644 1111111 2222222 M\ta.ts\n" }) },
      { match: isWorkingTreeDiff, result: ok() },
    ]);
    const ctx = makeCtx(spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", agent: ORCHESTRATOR }),
      "worker-7": readableRecord("worker-7", { installedCommit: COMMIT_7 }),
    });
    const result = (await buildSandboxResultInstallOp(ctx)(installRequest())) as {
      alreadyInstalled: boolean;
    };
    expect(result.alreadyInstalled).toBe(true);
    expect(calls).toContainEqual(["git", "rev-parse", "--verify", `${RESULT_7}^{commit}`]);
    expect(calls).toContainEqual(["git", "diff", "--quiet", COMMIT_7, "--", "a.ts"]);
    expect(calls.some(isRestore)).toBe(false);
    expect(calls.some(isRm)).toBe(false);
  });

  test("refuses cached installation when the worktree no longer matches the result", async () => {
    const { calls, spawn } = spawnStub([
      { match: isRevParse, result: ok({ stdout: `${COMMIT_7}\n` }) },
      { match: isNameOnly, result: ok({ stdout: "a.ts\0" }) },
      { match: isRaw, result: ok({ stdout: ":100644 100644 1111111 2222222 M\ta.ts\n" }) },
      { match: isWorkingTreeDiff, result: { status: 1, stdout: "", stderr: "" } },
    ]);
    const ctx = makeCtx(spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", agent: ORCHESTRATOR }),
      "worker-7": readableRecord("worker-7", { installedCommit: COMMIT_7 }),
    });
    await expect(buildSandboxResultInstallOp(ctx)(installRequest())).rejects.toThrow(/worktree.*result|result.*worktree/);
    expect(calls.some(isRestore)).toBe(false);
    expect(calls.some(isRm)).toBe(false);
  });

  test("refuses a second install request with a different stored installedCommit", async () => {
    // Without the stored-marker guard, the valid result ref below matches the request and this install would succeed.
    const { calls, spawn } = spawnStub([
      { match: isRevParse, result: ok({ stdout: `${COMMIT_7}\n` }) },
      { match: isNameOnly, result: ok({ stdout: "a.ts\0" }) },
      { match: isRaw, result: ok({ stdout: ":100644 100644 1111111 2222222 M\ta.ts\n" }) },
    ]);
    const ctx = makeCtx(spawn, {
      "session-1": readableRecord("session-1", { state: "HOST_READ_ONLY", agent: ORCHESTRATOR }),
      "worker-7": readableRecord("worker-7", { installedCommit: OTHER_COMMIT }),
    });
    await expect(buildSandboxResultInstallOp(ctx)(installRequest())).rejects.toThrow(StateError);
    expect(calls).toHaveLength(0);
  });

  test("refuses an install with no expectedResultCommit", async () => {
    const { calls, spawn } = spawnStub([]);
    const ctx = makeCtx(spawn, record7());
    await expect(
      buildSandboxResultInstallOp(ctx)(
        request({ projectDir: projectRoot, sandboxSessionID: "worker-7" }),
      ),
    ).rejects.toThrow(ValidationError);
    expect(calls).toHaveLength(0);
  });

  test("refuses a malformed expectedResultCommit before any spawn", async () => {
    const { calls, spawn } = spawnStub([]);
    const ctx = makeCtx(spawn, record7());
    await expect(
      buildSandboxResultInstallOp(ctx)(
        installRequest({ expectedResultCommit: "not-a-commit" }),
      ),
    ).rejects.toThrow(ValidationError);
    expect(calls).toHaveLength(0);
  });
});

describe("sandboxResultInstall — deletions", () => {
  test("a deletion-only result removes the deleted path without git restore", async () => {
    const { calls, spawn } = spawnStub([
      { match: isRevParse, result: ok({ stdout: `${COMMIT_7}\n` }) },
      { match: isNameOnly, result: ok({ stdout: "gone.ts\u0000" }) },
      { match: isRaw, result: ok({ stdout: ":100644 000000 1111111 0000000 D\tgone.ts\n" }) },
      {
        match: (argv) => isRestore(argv) && argv.includes("gone.ts"),
        result: { status: 1, stdout: "", stderr: "pathspec 'gone.ts' did not match" },
      },
    ]);
    const ctx = makeCtx(spawn, record7());
    const result = (await buildSandboxResultInstallOp(ctx)(installRequest())) as {
      installed: boolean;
      restoredPaths: string[];
      deletedPaths: string[];
    };
    expect(result.installed).toBe(true);
    expect(result.restoredPaths).toEqual([]);
    expect(result.deletedPaths).toEqual(["gone.ts"]);
    expect(calls).toContainEqual(["rm", "-f", "--", "gone.ts"]);
    expect(calls.some(isRestore)).toBe(false);
    expectNoIndexStaging(calls);
  });

  test("a mixed result restores present paths and removes deleted paths", async () => {
    const { calls, spawn } = spawnStub([
      { match: isRevParse, result: ok({ stdout: `${COMMIT_7}\n` }) },
      { match: isNameOnly, result: ok({ stdout: "a.ts\u0000gone.ts\u0000" }) },
      {
        match: isRaw,
        result: ok({
          stdout:
            ":100644 100644 1111111 2222222 M\ta.ts\n" +
            ":100644 000000 1111111 0000000 D\tgone.ts\n",
        }),
      },
      {
        match: (argv) => isRestore(argv) && argv.includes("gone.ts"),
        result: { status: 1, stdout: "", stderr: "pathspec did not match" },
      },
    ]);
    const ctx = makeCtx(spawn, record7());
    const result = (await buildSandboxResultInstallOp(ctx)(installRequest())) as {
      installed: boolean;
      restoredPaths: string[];
      deletedPaths: string[];
    };
    expect(result.installed).toBe(true);
    expect(result.restoredPaths).toEqual(["a.ts"]);
    expect(result.deletedPaths).toEqual(["gone.ts"]);
    expect(calls).toContainEqual([
      "git",
      "restore",
      `--source=${COMMIT_7}`,
      "--worktree",
      "--",
      "a.ts",
    ]);
    expect(calls).toContainEqual(["rm", "-f", "--", "gone.ts"]);
    // The deleted path must never be handed to `git restore` (it is absent in
    // the result ref, which is exactly the failure this handling removes).
    for (const argv of calls.filter(isRestore)) {
      expect(argv).not.toContain("gone.ts");
    }
    expectNoIndexStaging(calls);
  });
});

describe("sandboxResultInstall — fail closed", () => {
  test("refuses an unknown session with a named reason and spawns no git", async () => {
    const { calls, spawn } = spawnStub([]);
    const ctx = makeCtx(spawn, record7());
    await expect(
      buildSandboxResultInstallOp(ctx)(
        installRequest({ sandboxSessionID: "ghost" }),
      ),
    ).rejects.toThrow(/unknown session ghost/);
    expect(calls).toHaveLength(0);
  });

  test("is orchestrator-only and never spawns for another agent", async () => {
    const { calls, spawn } = spawnStub([]);
    const records = record7();
    records["session-1"] = readableRecord("session-1", {
      state: "HOST_READ_ONLY",
      agent: "general",
    });
    const ctx = makeCtx(spawn, records);
    await expect(
      buildSandboxResultInstallOp(ctx)(installRequest()),
    ).rejects.toThrow(PolicyError);
    expect(calls).toHaveLength(0);
  });

  test("refuses a caller-supplied path list without spawning", async () => {
    const { calls, spawn } = spawnStub([]);
    const ctx = makeCtx(spawn, record7());
    await expect(
      buildSandboxResultInstallOp(ctx)(
        installRequest({ paths: ["/etc/passwd"] }),
      ),
    ).rejects.toThrow(ValidationError);
    expect(calls).toHaveLength(0);
  });

  test("refuses an empty B→C result", async () => {
    const { calls, spawn } = spawnStub([
      { match: isRevParse, result: ok({ stdout: `${COMMIT_7}\n` }) },
      { match: isNameOnly, result: ok({ stdout: "" }) },
    ]);
    const ctx = makeCtx(spawn, record7());
    await expect(
      buildSandboxResultInstallOp(ctx)(installRequest()),
    ).rejects.toThrow(/result is empty/);
    expect(calls.some(isRestore)).toBe(false);
  });

  test("path validation refuses traversal, absolute and empty lists", () => {
    expect(() => buildResultRestoreArgv(RESULT_7, [])).toThrow(ValidationError);
    expect(() => buildResultRestoreArgv(RESULT_7, ["../escape"])).toThrow(ValidationError);
    expect(() => buildResultRestoreArgv(RESULT_7, ["/etc/passwd"])).toThrow(ValidationError);
    expect(() => assertResultDiffPaths(["-"], "path")).toThrow(ValidationError);
  });
});

/**
 * Live git helper: run a git subcommand in the isolated temp repository.
 * spawnSync receives an argv vector; no shell is ever involved.
 */
function liveGit(repo: string, args: string[]): {
  status: number;
  stdout: string;
  stderr: string;
} {
  const res = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  return { status: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

/**
 * A real (non-stub) `ctx.git.spawn`: runs the argv vector with spawnSync
 * against the temp repository. When a production caller omits `cwd` (for
 * example `changedPathsBetween`, which only sets GIT_DIR) the command runs
 * from the project root, mirroring a broker whose process cwd is the project.
 */
function liveSpawn(repo: string, calls: string[][]): OpContext["git"]["spawn"] {
  return async (argv, opts) => {
    calls.push(argv);
    const res = spawnSync(argv[0]!, argv.slice(1), {
      cwd: opts.cwd ?? repo,
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
      encoding: "utf8",
    });
    return {
      status: res.status,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
      timedOut: false,
    };
  };
}

function makeLiveCtx(
  repo: string,
  spawn: OpContext["git"]["spawn"],
  records: Record<string, SessionRecord>,
): OpContext {
  const config = defaultConfig({
    stateDir: testStateDir,
    readOnlyAgents: [ORCHESTRATOR],
    projects: [{ id: "test", path: repo }],
  });
  return {
    config,
    store: {
      get: (sessionID: string) => records[sessionID],
      touch: (sessionID: string, patch: Partial<SessionRecord>) => {
        const next = { ...records[sessionID]!, ...patch };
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
    git: { runnerMode: "real", spawn },
  } as unknown as OpContext;
}

describe("sandboxResultInstall — live git: worktree written, index untouched", () => {
  test("applies new, modified and deleted result paths without staging the index", async () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "t2-install-live-")));
    try {
      expect(liveGit(repo, ["init", "-q", "-b", "main"]).status).toBe(0);
      for (const [key, value] of [
        ["user.name", "T2 Live Test"],
        ["user.email", "t2-live@example.invalid"],
        ["commit.gpgsign", "false"],
      ] as const) {
        expect(liveGit(repo, ["config", key, value]).status).toBe(0);
      }

      // Baseline B: mod.ts (to modify), gone.ts (to delete), keep.ts (keep).
      writeFileSync(join(repo, "mod.ts"), "baseline\n");
      writeFileSync(join(repo, "gone.ts"), "delete me\n");
      writeFileSync(join(repo, "keep.ts"), "keep\n");
      expect(liveGit(repo, ["add", "--", "mod.ts", "gone.ts", "keep.ts"]).status).toBe(0);
      expect(liveGit(repo, ["commit", "-q", "-m", "baseline"]).status).toBe(0);
      const baselineCommit = liveGit(repo, ["rev-parse", "HEAD"]).stdout.trim();
      expect(liveGit(repo, ["update-ref", BASELINE_7, baselineCommit]).status).toBe(0);

      // Result C: modify mod.ts, add new.ts, delete gone.ts.
      expect(liveGit(repo, ["checkout", "-q", "-b", "result"]).status).toBe(0);
      writeFileSync(join(repo, "mod.ts"), "result\n");
      writeFileSync(join(repo, "new.ts"), "fresh\n");
      rmSync(join(repo, "gone.ts"));
      expect(liveGit(repo, ["add", "--", "mod.ts", "new.ts"]).status).toBe(0);
      expect(liveGit(repo, ["rm", "-q", "--", "gone.ts"]).status).toBe(0);
      expect(liveGit(repo, ["commit", "-q", "-m", "result"]).status).toBe(0);
      const resultCommit = liveGit(repo, ["rev-parse", "HEAD"]).stdout.trim();
      expect(liveGit(repo, ["update-ref", RESULT_7, resultCommit]).status).toBe(0);

      // Return the worktree and index to baseline B.
      expect(liveGit(repo, ["checkout", "-q", "main"]).status).toBe(0);
      expect(liveGit(repo, ["reset", "-q", "--hard", baselineCommit]).status).toBe(0);

      // Stage exactly one unrelated sentinel. A correct install leaves the
      // staged set byte-identical; the staged set must remain exactly this.
      writeFileSync(join(repo, "sentinel.txt"), "sentinel\n");
      expect(liveGit(repo, ["add", "--", "sentinel.txt"]).status).toBe(0);
      const stagedBefore = liveGit(repo, ["diff", "--cached", "--name-only"]).stdout;
      expect(stagedBefore.trim()).toBe("sentinel.txt");

      const calls: string[][] = [];
      const ctx = makeLiveCtx(repo, liveSpawn(repo, calls), {
        "session-1": readableRecord("session-1", {
          state: "HOST_READ_ONLY",
          agent: ORCHESTRATOR,
        }),
        "worker-7": readableRecord("worker-7"),
      });

      const result = (await buildSandboxResultInstallOp(ctx)({
        version: 1,
        id: "req-sandboxResultInstall-live",
        operation: "sandboxResultInstall",
        sessionID: "session-1",
        agent: ORCHESTRATOR,
        payload: {
          projectDir: repo,
          sandboxSessionID: "worker-7",
          expectedResultCommit: resultCommit,
        },
      })) as {
        installed: boolean;
        restoredPaths: string[];
        deletedPaths: string[];
      };

      // The central invariant, proven live rather than inferred from argv.
      const stagedAfter = liveGit(repo, ["diff", "--cached", "--name-only"]).stdout;
      expect(stagedAfter).toBe(stagedBefore);
      expect(stagedAfter.trim()).toBe("sentinel.txt");

      expect(result.installed).toBe(true);
      expect(result.restoredPaths).toEqual(["mod.ts", "new.ts"]);
      expect(result.deletedPaths).toEqual(["gone.ts"]);

      // new file: present in the worktree, untracked, never a staged addition.
      expect(readFileSync(join(repo, "new.ts"), "utf8")).toBe("fresh\n");
      expect(liveGit(repo, ["ls-files", "--", "new.ts"]).stdout).toBe("");
      expect(liveGit(repo, ["diff", "--cached", "--name-only", "--", "new.ts"]).stdout).toBe("");

      // modification: restored to the result's exact bytes, not staged.
      expect(readFileSync(join(repo, "mod.ts"), "utf8")).toBe("result\n");
      expect(liveGit(repo, ["diff", "--cached", "--name-only", "--", "mod.ts"]).stdout).toBe("");

      // deletion: gone from the worktree, index entry untouched, never staged.
      expect(existsSync(join(repo, "gone.ts"))).toBe(false);
      expect(liveGit(repo, ["ls-files", "--", "gone.ts"]).stdout.trim()).toBe("gone.ts");
      expect(liveGit(repo, ["diff", "--cached", "--name-only", "--", "gone.ts"]).stdout).toBe("");

      // The existing argv-level guarantee still holds for the live run.
      expect(calls).toContainEqual([
        "git",
        "restore",
        `--source=${resultCommit}`,
        "--worktree",
        "--",
        "mod.ts",
        "new.ts",
      ]);
      expectNoIndexStaging(calls);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("sandboxResultInstall — live git: result already in the worktree", () => {
  type InstallResult = { installed: boolean; alreadyInstalled: boolean };

  /** Every worktree entry, without .git: type, mode and content or link target. */
  function snapshot(root: string, prefix = ""): string[] {
    return readdirSync(join(root, prefix)).sort().flatMap((name) => {
      const path = join(prefix, name);
      if (path === ".git") return [];
      const entry = lstatSync(join(root, path));
      if (entry.isDirectory()) return [`${path}/`, ...snapshot(root, path)];
      const body = entry.isSymbolicLink() ? readlinkSync(join(root, path)) : readFileSync(join(root, path), "utf8");
      return [`${path} ${entry.mode} ${body}`];
    });
  }

  /** B: mod.ts, gone.ts. C: mod.ts changed, new.ts added, gone.ts deleted. The worktree starts at B. */
  async function withRepo(
    body: (e: {
      repo: string;
      calls: string[][];
      records: Record<string, SessionRecord>;
      tmpDir: string;
      stateDir: string;
      /** The same install tool from a second caller session. */
      install2: (sandboxSessionID: string, expectedResultCommit: string) => Promise<InstallResult>;
      applyByHand: () => void;
      install: () => Promise<InstallResult>;
    }) => Promise<void>,
    extra: {
      baseline?: (repo: string) => void;
      result?: (repo: string) => void;
      beforeSpawn?: (repo: string, argv: string[]) => void;
    } = {},
  ): Promise<void> {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "install-already-")));
    const repo = join(root, "repo");
    const stateDir = join(root, "state");
    mkdirSync(repo);
    const git = (...args: string[]) => {
      const res = liveGit(repo, args);
      if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
      return res.stdout.trim();
    };
    try {
      git("init", "-q", "-b", "main");
      git("config", "user.name", "T2 Live Test");
      git("config", "user.email", "t2-live@example.invalid");
      git("config", "commit.gpgsign", "false");
      writeFileSync(join(repo, "mod.ts"), "baseline\n");
      writeFileSync(join(repo, "gone.ts"), "delete me\n");
      extra.baseline?.(repo);
      git("add", "-A");
      git("commit", "-q", "-m", "baseline");
      git("update-ref", BASELINE_7, "HEAD");
      git("checkout", "-q", "-b", "result");
      writeFileSync(join(repo, "mod.ts"), "result\n");
      writeFileSync(join(repo, "new.ts"), "fresh\n");
      rmSync(join(repo, "gone.ts"));
      extra.result?.(repo);
      git("add", "-A");
      git("commit", "-q", "-m", "result");
      git("update-ref", RESULT_7, "HEAD");
      const resultCommit = git("rev-parse", "HEAD");
      git("checkout", "-q", "main");

      const calls: string[][] = [];
      const records: Record<string, SessionRecord> = record7();
      const spawn = liveSpawn(repo, calls);
      const ctx = makeLiveCtx(
        repo,
        async (argv, opts) => {
          extra.beforeSpawn?.(repo, argv);
          return spawn(argv, opts);
        },
        records,
      );
      ctx.config.stateDir = stateDir;
      await body({
        repo,
        calls,
        records,
        tmpDir: join(stateDir, "tmp"),
        stateDir,
        install2: async (sandboxSessionID, expectedResultCommit) =>
          (await buildSandboxResultInstallOp(ctx)({
            ...installRequest({ projectDir: repo, sandboxSessionID, expectedResultCommit }),
            sessionID: "session-2",
          })) as InstallResult,
        applyByHand: () => {
          writeFileSync(join(repo, "mod.ts"), "result\n");
          writeFileSync(join(repo, "new.ts"), "fresh\n");
          rmSync(join(repo, "gone.ts"));
        },
        install: async () =>
          (await buildSandboxResultInstallOp(ctx)(
            installRequest({ projectDir: repo, expectedResultCommit: resultCommit }),
          )) as InstallResult,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test("reports alreadyInstalled and records the marker when the worktree already holds the result", async () => {
    await withRepo(async (e) => {
      e.applyByHand();
      const before = liveGit(e.repo, ["status", "--porcelain"]).stdout;
      expect(await e.install()).toMatchObject({ installed: true, alreadyInstalled: true });
      expect(e.records["worker-7"]?.installedCommit).toBe(
        liveGit(e.repo, ["rev-parse", RESULT_7]).stdout.trim(),
      );
      expect(e.calls.some(isRestore)).toBe(false);
      expect(e.calls.some(isRm)).toBe(false);
      expectNoIndexStaging(e.calls);
      expect(liveGit(e.repo, ["status", "--porcelain"]).stdout).toBe(before);
      expect(readdirSync(e.tmpDir)).toEqual([]);
    });
  });

  test("a repeated install of a result with a new file is alreadyInstalled, not a stale marker", async () => {
    await withRepo(async (e) => {
      expect(await e.install()).toMatchObject({ alreadyInstalled: false });
      expect(await e.install()).toMatchObject({ installed: true, alreadyInstalled: true });
    });
  });

  test.each<[string, (repo: string) => void, RegExp?]>([
    ["a changed file has other content", (repo: string) => writeFileSync(join(repo, "mod.ts"), "external\n")],
    ["a new file has other content", (repo: string) => writeFileSync(join(repo, "new.ts"), "external\n")],
    ["a new file is absent", (repo: string) => rmSync(join(repo, "new.ts"))],
    ["a new file has another mode", (repo: string) => chmodSync(join(repo, "new.ts"), 0o755)],
    ["a deleted file is present", (repo: string) => writeFileSync(join(repo, "gone.ts"), "delete me\n")],
    [
      "a directory is at the deleted path",
      (repo: string) => {
        mkdirSync(join(repo, "gone.ts"));
        writeFileSync(join(repo, "gone.ts", "unapproved.ts"), "external\n");
      },
      /result-delete-not-regular-file/,
    ],
    [
      "a deleted file is present but untracked",
      (repo: string) => {
        writeFileSync(join(repo, "gone.ts"), "external\n");
        liveGit(repo, ["rm", "-q", "--cached", "--", "gone.ts"]);
      },
    ],
  ])("still refuses divergence when %s", async (_name, disturb, refusal = /working tree diverged from baseline/) => {
    await withRepo(async (e) => {
      e.applyByHand();
      disturb(e.repo);
      await expect(e.install()).rejects.toThrow(refusal);
      expect(e.records["worker-7"]?.installedCommit).toBeUndefined();
      expect(e.calls.some(isRestore)).toBe(false);
      expect(e.calls.some(isRm)).toBe(false);
      expect(existsSync(e.tmpDir) ? readdirSync(e.tmpDir) : []).toEqual([]);
    });
  });

  const nestedDelete = {
    baseline: (repo: string) => {
      mkdirSync(join(repo, "dir", "sub"), { recursive: true });
      writeFileSync(join(repo, "dir", "sub", "x.ts"), "x\n");
    },
    result: (repo: string) => rmSync(join(repo, "dir"), { recursive: true }),
  };

  test("reports alreadyInstalled when the deleted file's empty directory is also gone", async () => {
    await withRepo(async (e) => {
      e.applyByHand();
      rmSync(join(e.repo, "dir"), { recursive: true });
      expect(await e.install()).toMatchObject({ installed: true, alreadyInstalled: true });
      expect(e.calls.some(isRestore)).toBe(false);
      expect(e.calls.some(isRm)).toBe(false);
    }, nestedDelete);
  });

  test("keeps the parent refusal when the directory is gone but the result is not applied", async () => {
    await withRepo(async (e) => {
      rmSync(join(e.repo, "dir"), { recursive: true });
      await expect(e.install()).rejects.toThrow(/result-delete-parent-unavailable/);
      expect(e.records["worker-7"]?.installedCommit).toBeUndefined();
    }, nestedDelete);
  });

  test.each([
    ["a file replaced a directory that the result keeps", true, true],
    ["a file replaced a directory that the result does not have", false, true],
    ["a directory that the result keeps is gone", true, false],
  ])("keeps the parent refusal when %s", async (_name, sibling, replace) => {
    await withRepo(
      async (e) => {
        e.applyByHand();
        rmSync(join(e.repo, "dir"), { recursive: true });
        if (replace) writeFileSync(join(e.repo, "dir"), "external\n");
        await expect(e.install()).rejects.toThrow(/result-delete-(parent|target)-unavailable/);
        expect(e.records["worker-7"]?.installedCommit).toBeUndefined();
      },
      {
        baseline: (repo) => {
          nestedDelete.baseline(repo);
          if (sibling) writeFileSync(join(repo, "dir", "keep.ts"), "keep\n");
        },
        result: (repo) => rmSync(join(repo, "dir", "sub"), { recursive: true }),
      },
    );
  });

  test("keeps the containment refusal when a symlink replaced the deleted file's directory", async () => {
    await withRepo(async (e) => {
      e.applyByHand();
      rmSync(join(e.repo, "dir"), { recursive: true });
      const outside = join(e.repo, "..", "outside", "sub");
      mkdirSync(outside, { recursive: true });
      symlinkSync(join(outside, ".."), join(e.repo, "dir"));
      await expect(e.install()).rejects.toThrow(/result-delete-parent-escape/);
      expect(e.records["worker-7"]?.installedCommit).toBeUndefined();
    }, nestedDelete);
  });

  test("a mode difference is divergence when the repository sets core.fileMode=false", async () => {
    await withRepo(async (e) => {
      liveGit(e.repo, ["config", "core.fileMode", "false"]);
      e.applyByHand();
      chmodSync(join(e.repo, "new.ts"), 0o755);
      await expect(e.install()).rejects.toThrow(/working tree diverged from baseline/);
      chmodSync(join(e.repo, "new.ts"), 0o644);
      expect(await e.install()).toMatchObject({ alreadyInstalled: true });
      chmodSync(join(e.repo, "new.ts"), 0o755);
      await expect(e.install()).rejects.toThrow(/installed marker is stale/);
    });
  });

  const fileReplacesDirectory = (repo: string) => {
    rmSync(join(repo, "dir"), { recursive: true });
    writeFileSync(join(repo, "dir"), "file\n");
  };

  test("reports alreadyInstalled when a file replaced a deleted path's directory", async () => {
    const extra = { ...nestedDelete, result: fileReplacesDirectory };
    await withRepo(async (e) => {
      expect(await e.install()).toMatchObject({ alreadyInstalled: false });
      expect(await e.install()).toMatchObject({ installed: true, alreadyInstalled: true });
    }, extra);
    await withRepo(async (e) => {
      e.applyByHand();
      fileReplacesDirectory(e.repo);
      expect(await e.install()).toMatchObject({ installed: true, alreadyInstalled: true });
      expect(e.calls.some(isRestore)).toBe(false);
    }, extra);
  });

  const nestedAdd = {
    result: (repo: string) => {
      mkdirSync(join(repo, "added", "sub"), { recursive: true });
      writeFileSync(join(repo, "added", "sub", "y.ts"), "y\n");
    },
  };

  test.each<[string, string, (repo: string) => void]>([
    ["an untracked file is at a new path", "new.ts", (repo) => writeFileSync(join(repo, "new.ts"), "host\n")],
    [
      "an ignored file is at a new path",
      "new.ts",
      (repo) => {
        writeFileSync(join(repo, ".git", "info", "exclude"), "new.ts\n");
        writeFileSync(join(repo, "new.ts"), "host\n");
      },
    ],
    [
      "the file at a new path has another mode",
      "new.ts",
      (repo) => {
        writeFileSync(join(repo, "new.ts"), "fresh\n");
        chmodSync(join(repo, "new.ts"), 0o755);
      },
    ],
    ["a dangling symlink is at a new path", "new.ts", (repo) => symlinkSync("nowhere", join(repo, "new.ts"))],
    [
      "a directory with a host file is at a new path",
      "new.ts/",
      (repo) => {
        mkdirSync(join(repo, "new.ts", "deep"), { recursive: true });
        writeFileSync(join(repo, "new.ts", "deep", "host.txt"), "host\n");
      },
    ],
    [
      "a directory with an empty host directory is at a new path",
      "new.ts/",
      (repo) => mkdirSync(join(repo, "new.ts", "empty"), { recursive: true }),
    ],
    ["a host file is at the parent of a new path", "added", (repo) => writeFileSync(join(repo, "added"), "host\n")],
    [
      "a symlink is at the parent of a new path",
      "added",
      (repo) => {
        mkdirSync(join(repo, "..", "outside"));
        symlinkSync(join(repo, "..", "outside"), join(repo, "added"));
      },
    ],
  ])("refuses to replace host content when %s", async (_name, named, place) => {
    await withRepo(async (e) => {
      place(e.repo);
      const before = snapshot(e.repo);
      const error = await e.install().then(() => undefined, (cause: unknown) => cause);
      expect(error).toBeInstanceOf(StateError);
      expect((error as Error).message).toMatch(/not in the baseline/);
      expect((error as Error).message).toContain(`: ${named}.`);
      expect(snapshot(e.repo)).toEqual(before);
      expect(e.records["worker-7"]?.installedCommit).toBeUndefined();
      expect(e.calls.some(isRestore)).toBe(false);
      expect(e.calls.some(isRm)).toBe(false);
      expect(existsSync(e.tmpDir) ? readdirSync(e.tmpDir) : []).toEqual([]);
    }, nestedAdd);
  });

  test("installs the approved commit when the result ref moves during the install", async () => {
    let moved = false;
    await withRepo(async (e) => {
      const approved = liveGit(e.repo, ["rev-parse", RESULT_7]).stdout.trim();
      await e.install();
      expect(moved).toBe(true);
      const later = liveGit(e.repo, ["rev-parse", RESULT_7]).stdout.trim();
      expect(later).toMatch(/^[0-9a-f]{40}$/);
      expect(later).not.toBe(approved);
      expect(readFileSync(join(e.repo, "mod.ts"), "utf8")).toBe("result\n");
      expect(e.records["worker-7"]?.installedCommit).toBe(approved);
    }, {
      beforeSpawn: (repo, argv) => {
        if (moved || !isNameOnly(argv)) return;
        moved = true;
        const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: repo, input: "later\n", encoding: "utf8" }).stdout.trim();
        const env = { ...process.env, GIT_INDEX_FILE: join(repo, "..", "later-index") };
        const run = (...args: string[]) => spawnSync("git", args, { cwd: repo, env, encoding: "utf8" }).stdout.trim();
        run("read-tree", RESULT_7);
        run("update-index", "--cacheinfo", `100644,${blob},mod.ts`);
        run("update-ref", RESULT_7, run("commit-tree", run("write-tree"), "-p", RESULT_7, "-m", "later"));
      },
    });
  });

  test("refuses a result that changes a sensitive (S7) path", async () => {
    await withRepo(async (e) => {
      const before = snapshot(e.repo);
      await expect(e.install()).rejects.toThrow("touches protected paths: .env.example");
      expect(snapshot(e.repo)).toEqual(before);
    }, { result: (repo) => writeFileSync(join(repo, ".env.example"), "A=1\n") });
  });

  test.each(["REJECTED", "STALE"])("refuses the result of a %s chain stage", async (event) => {
    await withRepo(async (e) => {
      const id = "c0123456789ab";
      const baseline = liveGit(e.repo, ["rev-parse", BASELINE_7]).stdout.trim();
      e.records["worker-7"] = { ...e.records["worker-7"]!, chain: { id, n: 1, baseline } };
      mkdirSync(join(e.stateDir, "chains"), { recursive: true });
      const decide = (events: unknown[]) =>
        writeFileSync(join(e.stateDir, "chains", `${id}.decisions.json`), JSON.stringify({ events }));
      const result = liveGit(e.repo, ["rev-parse", RESULT_7]).stdout.trim();
      decide([{ n: 1, event, result, at: "2026-12-26T00:00:00.000Z", by: { sessionID: "owner", agent: "owner" } }]);
      const before = snapshot(e.repo);
      await expect(e.install()).rejects.toThrow(`stage 1 of chain ${id} is ${event}`);
      expect(snapshot(e.repo)).toEqual(before);
      decide([]);
      expect(await e.install()).toMatchObject({ installed: true });
    });
  });

  test("refuses a stage that is rejected while the install checks the host", async () => {
    const id = "c0123456789ab";
    let reject: (() => void) | undefined;
    await withRepo(async (e) => {
      const baseline = liveGit(e.repo, ["rev-parse", BASELINE_7]).stdout.trim();
      const result = liveGit(e.repo, ["rev-parse", RESULT_7]).stdout.trim();
      e.records["worker-7"] = { ...e.records["worker-7"]!, chain: { id, n: 1, baseline } };
      mkdirSync(join(e.stateDir, "chains"), { recursive: true });
      const event = { n: 1, event: "REJECTED", result, at: "2026-12-26T00:00:00.000Z", by: { sessionID: "owner", agent: "owner" } };
      reject = () => writeFileSync(join(e.stateDir, "chains", `${id}.decisions.json`), JSON.stringify({ events: [event] }));
      const before = snapshot(e.repo);
      await expect(e.install()).rejects.toThrow(`stage 1 of chain ${id} is REJECTED`);
      expect(reject).toBeUndefined();
      expect(snapshot(e.repo)).toEqual(before);
      expect(e.records["worker-7"]?.installedCommit).toBeUndefined();
    }, {
      beforeSpawn: (_repo, argv) => {
        if (!reject || !isWorkingTreeDiff(argv)) return;
        reject();
        reject = undefined;
      },
    });
  });

  test("a result file name with wildcard characters selects only itself", async () => {
    const names = (repo: string, text: string) => writeFileSync(join(repo, "page[1].ts"), text);
    await withRepo(async (e) => {
      writeFileSync(join(e.repo, "page1.ts"), "owner edit\n");
      writeFileSync(join(e.repo, "page[12].ts"), "added\n");
      expect(await e.install()).toMatchObject({ installed: true, alreadyInstalled: false });
      expect(readFileSync(join(e.repo, "page[1].ts"), "utf8")).toBe("result\n");
      expect(readFileSync(join(e.repo, "page1.ts"), "utf8")).toBe("owner edit\n");
      expect(await e.install()).toMatchObject({ installed: true, alreadyInstalled: true });
    }, {
      baseline: (repo) => {
        names(repo, "baseline\n");
        writeFileSync(join(repo, "page1.ts"), "baseline\n");
      },
      result: (repo) => {
        names(repo, "result\n");
        writeFileSync(join(repo, "page[12].ts"), "added\n");
      },
    });
  });

  test("an install that fails does not stop the install that waits behind it", async () => {
    await withRepo(async (e) => {
      e.records["session-2"] = readableRecord("session-2", { state: "HOST_READ_ONLY", agent: ORCHESTRATOR });
      const [failed, next] = await Promise.allSettled([e.install2("worker-7", "0".repeat(40)), e.install()]);
      expect(String((failed as PromiseRejectedResult).reason)).toContain("result-commit-mismatch");
      expect(next.status).toBe("fulfilled");
      expect(readFileSync(join(e.repo, "mod.ts"), "utf8")).toBe("result\n");
      expect(e.records["worker-7"]?.installedCommit).toBe(liveGit(e.repo, ["rev-parse", RESULT_7]).stdout.trim());
    });
  });

  test("two callers that install different results of one baseline: the second is refused", async () => {
    await withRepo(async (e) => {
      const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: e.repo, input: "other\n", encoding: "utf8" }).stdout.trim();
      const env = { ...process.env, GIT_INDEX_FILE: join(e.repo, "..", "other-index") };
      const run = (...args: string[]) => spawnSync("git", args, { cwd: e.repo, env, encoding: "utf8" }).stdout.trim();
      run("read-tree", BASELINE_7);
      run("update-index", "--cacheinfo", `100644,${blob},mod.ts`);
      const other = run("commit-tree", run("write-tree"), "-p", BASELINE_7, "-m", "other");
      run("update-ref", RESULT_7.replace("worker-7", "worker-8"), other);
      run("update-ref", BASELINE_7.replace("worker-7", "worker-8"), BASELINE_7);
      e.records["worker-8"] = readableRecord("worker-8");
      e.records["session-2"] = readableRecord("session-2", { state: "HOST_READ_ONLY", agent: ORCHESTRATOR });
      const [first, second] = await Promise.allSettled([e.install(), e.install2("worker-8", other)]);
      expect(first.status).toBe("fulfilled");
      expect(second.status).toBe("rejected");
      expect(String((second as PromiseRejectedResult).reason)).toContain("diverged from baseline at: mod.ts");
      expect(readFileSync(join(e.repo, "mod.ts"), "utf8")).toBe("result\n");
    });
  });

  test("names ten conflicts and counts the others", async () => {
    const names = Array.from({ length: 12 }, (_, n) => `many-${String(n).padStart(2, "0")}.ts`);
    await withRepo(async (e) => {
      for (const name of names) writeFileSync(join(e.repo, name), "host\n");
      await expect(e.install()).rejects.toThrow(`: ${names.slice(0, 10).join(", ")} and 2 more. `);
    }, { result: (repo) => names.forEach((name) => writeFileSync(join(repo, name), "result\n")) });
  });

  test("installs when the file at a new path already has the result content", async () => {
    await withRepo(async (e) => {
      writeFileSync(join(e.repo, "new.ts"), "fresh\n");
      expect(await e.install()).toMatchObject({ installed: true, alreadyInstalled: false });
      expect(readFileSync(join(e.repo, "mod.ts"), "utf8")).toBe("result\n");
    });
  });

  test("installs a file over a directory only when the result deletes all of its files", async () => {
    const extra = { ...nestedDelete, result: fileReplacesDirectory };
    await withRepo(async (e) => {
      expect(await e.install()).toMatchObject({ installed: true });
      expect(readFileSync(join(e.repo, "dir"), "utf8")).toBe("file\n");
    }, extra);
    await withRepo(async (e) => {
      writeFileSync(join(e.repo, "dir", "host.txt"), "host\n");
      await expect(e.install()).rejects.toThrow(/not in the baseline: dir\/\./);
      expect(readFileSync(join(e.repo, "dir", "host.txt"), "utf8")).toBe("host\n");
    }, extra);
  });

  test("installs a directory over a file that the result deletes, and leaves no partial change", async () => {
    await withRepo(async (e) => {
      expect(await e.install()).toMatchObject({ installed: true, alreadyInstalled: false });
      expect(readFileSync(join(e.repo, "gone.ts", "inner.ts"), "utf8")).toBe("inner\n");
      expect(readFileSync(join(e.repo, "mod.ts"), "utf8")).toBe("result\n");
      expect(existsSync(join(e.repo, "other.ts"))).toBe(false);
      expect(e.records["worker-7"]?.installedCommit).toBeDefined();
      expect(await e.install()).toMatchObject({ alreadyInstalled: true });
      // The same state without the marker (the broker stopped before it wrote the marker).
      delete e.records["worker-7"]!.installedCommit;
      expect(await e.install()).toMatchObject({ alreadyInstalled: true });
      delete e.records["worker-7"]!.installedCommit;
      writeFileSync(join(e.repo, "gone.ts", "inner.ts"), "owner edit\n");
      await expect(e.install()).rejects.toThrow(/diverged from baseline/);
      expect(readFileSync(join(e.repo, "gone.ts", "inner.ts"), "utf8")).toBe("owner edit\n");
    }, {
      baseline: (repo) => writeFileSync(join(repo, "other.ts"), "other\n"),
      result: (repo) => {
        mkdirSync(join(repo, "gone.ts"));
        writeFileSync(join(repo, "gone.ts", "inner.ts"), "inner\n");
        rmSync(join(repo, "other.ts"));
      },
    });
  });

  test("an installed marker is stale when a directory is at a deleted path", async () => {
    await withRepo(async (e) => {
      await e.install();
      mkdirSync(join(e.repo, "gone.ts"));
      writeFileSync(join(e.repo, "gone.ts", "unapproved.ts"), "external\n");
      await expect(e.install()).rejects.toThrow(/installed marker is stale/);
    });
  });

  test("an installed marker is stale when a deleted file is back in the worktree", async () => {
    await withRepo(async (e) => {
      await e.install();
      writeFileSync(join(e.repo, "gone.ts"), "external\n");
      liveGit(e.repo, ["rm", "-q", "--cached", "--", "gone.ts"]);
      await expect(e.install()).rejects.toThrow(/installed marker is stale/);
    });
  });
});
