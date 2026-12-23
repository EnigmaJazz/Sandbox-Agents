/**
 * Q195 U5 (S15/S17/S19): the guarded operation wiring. The real U2/U3/U4
 * modules compose; only the STATUS probe and the Orca CLI are injected.
 * No real Orca call, no host change and no consent access occurs.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setCodexReviewReadSyncForTests } from "../src/codex-review-brief.ts";
import { defaultConfig, type BrokerConfig } from "../src/config.ts";
import { Logger } from "../src/logging.ts";
import type { SpawnFn, SpawnResult } from "../src/msb.ts";
import { BrokerServer, toBrokerError } from "../src/server.ts";
import type { OpContext } from "../src/service.ts";
import { writeTestRunLog } from "../src/service.ts";
import type { BrokerRequestEnvelope, CodexReviewReceipt } from "../src/types.ts";
import { CodexReviewError } from "../src/validation.ts";
import { buildCodexReviewHandler, type CodexReviewDeps } from "../src/codex-review.ts";

interface Call { argv: string[]; options: Record<string, unknown> }

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
};
const SESSION = "u5-session";
const LINEAGE = "review-a1b2c3d4e5f6";
const RUN = "run_4a65894b5aa7";
const DISPATCH = "ctx_f2aaf3beaf61";
const TASK = "task_4a1b20623503";
const UUID = "752e7d8d-0135-4497-9f40-cfe7433ac976";
const TERMINAL = "term_36961f36-7993-4e05-b10e-13f92ecf56b0";
const SPEC_REL = "docs/specs/q195-spec.md";
const ROLE_MARKER = "# Tier 4: Codex";
const GOOD_ROLE = `You are Tier 4.\n${ROLE_MARKER}\nFollow the policy.\n`;
const MODEL = "gpt-6.2-sol";
const BINARY = process.execPath;
const LEAK_SENTINELS = ["RAW_STDOUT_SENTINEL", "RAW_STDERR_SENTINEL", "CONSENT_"];

type StatusMode = "approved" | "not-approved" | "wrong-tree" | "unavailable";
type OrcaMode = "success" | "run-closed" | "run-mismatch" | "start-malformed" | "start-timeout";

let tmp: string;
let projectRoot: string;
let stateDir: string;
let roleFile: string;
let config: BrokerConfig;
let baseCommit: string;
let headCommit: string;
let baseTree: string;
let headTree: string;
let specDigest: string;
let gitCalls: Call[];
let statusCalls: Call[];
let orcaCalls: Call[];
let statusMode: StatusMode;
let orcaMode: OrcaMode;
let storedAgent: string | undefined;

function gitRaw(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: GIT_ENV });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
}
const gitSpawn: SpawnFn = async (argv, options) => {
  gitCalls.push({ argv: [...argv], options: { ...options } });
  const r = Bun.spawnSync(argv, {
    cwd: options.cwd, env: GIT_ENV, maxBuffer: options.maxOutputBytes,
  });
  return {
    status: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString(),
    timedOut: false, outputTruncated: false,
  };
};
function result(value: unknown, patch: Partial<SpawnResult> = {}): SpawnResult {
  return { status: 0, stdout: JSON.stringify(value), stderr: "", timedOut: false, ...patch };
}
function lineageDir(): string {
  return join(stateDir, "advisor", "proj", "external-lineages");
}
function writeOwner(patch: Record<string, unknown> = {}): void {
  mkdirSync(lineageDir(), { recursive: true });
  writeFileSync(join(lineageDir(), `${LINEAGE}.owner`), JSON.stringify({
    schema: "advisor-lineage-owner/v1", sessionID: SESSION, agent: null,
    projectId: "proj", ...patch,
  }));
}
function seedEvidence(): void {
  writeTestRunLog(stateDir, projectRoot, {
    runner: "bun-test", exitCode: 0, signal: null, timedOut: false, truncated: false,
    binding: { project: "proj", tree: headTree },
    stdout: Buffer.from("RAW_STDOUT_SENTINEL"), stderr: Buffer.from("RAW_STDERR_SENTINEL"),
  });
}
function writeSpec(text: string, rel = SPEC_REL): void {
  writeFileSync(join(projectRoot, rel), text);
}
function statusReply(): SpawnResult {
  if (statusMode === "unavailable") return result({ schema: "unknown-envelope" });
  const projection = statusMode === "wrong-tree"
    ? { base_tree: "f".repeat(40), current_candidate_tree: headTree }
    : { base_tree: baseTree, current_candidate_tree: headTree };
  return result({
    schema: "gentle-ai.review-integration.status/v2",
    authority: { state: statusMode === "not-approved" ? "reviewing" : "approved" },
    projection,
  });
}
const statusSpawn: SpawnFn = async (argv, options) => {
  statusCalls.push({ argv: [...argv], options: { ...options } });
  if (argv[1] !== "review" || argv[2] !== "status") throw new Error("unexpected STATUS call");
  return statusReply();
};
function liveWorker(): Record<string, unknown> {
  return {
    dispatchId: DISPATCH, taskId: TASK, state: "ready", outcome: "in_progress", liveness: "live",
    agent: "opencode2", terminal: TERMINAL, terminalState: "retained",
    workspace: `${UUID}::${projectRoot}`, host: "local",
  };
}
function startReceipt(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    result: {
      dispatchId: DISPATCH, taskId: TASK, runId: RUN, state: "ready", agent: "codex",
      model: MODEL, effort: "low", mode: "terminal", terminal: TERMINAL,
      workspace: `${UUID}::${projectRoot}`, next: {}, ...patch,
    },
  };
}
const orcaSpawn: SpawnFn = async (argv, options) => {
  orcaCalls.push({ argv: [...argv], options: { ...options } });
  const command = argv[2];
  if (command === "run-show") {
    if (orcaMode === "run-closed") {
      return result({
        ok: false,
        error: { code: "run_not_found", message: `Run ${RUN} not found under ${projectRoot} (${baseCommit}/${headCommit})` },
      }, {
        status: 1,
        stderr: `RAW_STDERR_SENTINEL from ${tmp} for ${RUN}`,
      });
    }
    if (orcaMode === "run-mismatch") return result({ ok: true, result: { runId: "run_ffffffffffff" } });
    return result({ ok: true, result: { runId: RUN, objective: "probe" } });
  }
  if (command === "worker-list") {
    return result({ ok: true, result: { scope: { run: RUN }, workers: [liveWorker()] } });
  }
  if (command === "worker-start") {
    if (orcaMode === "start-malformed") return result(startReceipt({ dispatchId: "bad" }));
    if (orcaMode === "start-timeout") {
      return { status: 0, stdout: "RAW_STDOUT_SENTINEL", stderr: "", timedOut: true };
    }
    return result(startReceipt());
  }
  throw new Error(`unexpected Orca call: ${command}`);
};
function ctx(): OpContext {
  const get = (id: string) => id === SESSION && storedAgent !== undefined
    ? ({ sessionID: id, agent: storedAgent } as never) : undefined;
  return { config, store: { get }, git: { spawn: gitSpawn, runnerMode: "real" } } as unknown as OpContext;
}
function handlerFor(agent: string | undefined): (req: BrokerRequestEnvelope) => Promise<unknown> {
  storedAgent = agent;
  const deps: CodexReviewDeps = { statusSpawn, orcaSpawn, orcaBinary: BINARY };
  return buildCodexReviewHandler(ctx(), deps);
}
function handler(): (req: BrokerRequestEnvelope) => Promise<unknown> {
  return handlerFor("gentle-orchestrator");
}
function payload(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    projectDir: projectRoot, baseCommit, headCommit, specPath: SPEC_REL, runId: RUN, ...patch,
  };
}
function request(p: unknown = payload(), sessionID = SESSION): BrokerRequestEnvelope {
  return { version: 1, id: "req-1", operation: "codexReview", sessionID, payload: p } as BrokerRequestEnvelope;
}
function resetScenario(): void {
  setCodexReviewReadSyncForTests(null);
  rmSync(lineageDir(), { recursive: true, force: true });
  rmSync(join(stateDir, "test-runs"), { recursive: true, force: true });
  writeFileSync(roleFile, GOOD_ROLE);
  writeSpec(`Threat model: In scope: accidental inputs. Out of scope: hostile models.\nRisk class: high\nS1. Check.\n`);
  gitCalls = []; statusCalls = []; orcaCalls = [];
  statusMode = "approved"; orcaMode = "success"; storedAgent = "gentle-orchestrator";
  writeOwner(); seedEvidence();
}
async function refuse(promise: Promise<unknown>, code: string): Promise<CodexReviewError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(CodexReviewError);
    expect((error as CodexReviewError).code).toBe(code);
    expect((error as Error).message).toBe(code);
    return error as CodexReviewError;
  }
  throw new Error(`expected refusal ${code}`);
}
function assertNoLeak(error: Error): void {
  const text = error.message;
  for (const needle of [tmp, projectRoot, baseCommit, headCommit, RUN, ...LEAK_SENTINELS]) {
    expect(text.includes(needle)).toBe(false);
  }
}
function orcaCommands(): string[] {
  return orcaCalls.map((call) => call.argv[2] as string);
}

beforeAll(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "q195-u5-")));
  projectRoot = join(tmp, "main");
  stateDir = join(tmp, "state");
  roleFile = join(tmp, "tier-4.md");
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  gitRaw(projectRoot, "init", "-q", "-b", "main");
  mkdirSync(join(projectRoot, "docs", "specs"), { recursive: true });
  writeFileSync(roleFile, GOOD_ROLE);
  writeSpec(`Threat model: In scope: accidental inputs. Out of scope: hostile models.\nRisk class: high\nS1. Check.\n`);
  gitRaw(projectRoot, "add", ".");
  gitRaw(projectRoot, "commit", "-q", "-m", "base");
  baseCommit = gitRaw(projectRoot, "rev-parse", "HEAD");
  writeFileSync(join(projectRoot, "note.txt"), "changed\n");
  gitRaw(projectRoot, "add", ".");
  gitRaw(projectRoot, "commit", "-q", "-m", "head");
  headCommit = gitRaw(projectRoot, "rev-parse", "HEAD");
  baseTree = gitRaw(projectRoot, "rev-parse", `${baseCommit}^{tree}`);
  headTree = gitRaw(projectRoot, "rev-parse", `${headCommit}^{tree}`);
  specDigest = createHash("sha256").update(readFileSync(join(projectRoot, SPEC_REL))).digest("hex");
  config = defaultConfig({
    stateDir,
    projects: [{ id: "proj", path: projectRoot }],
    readOnlyAgents: ["gentle-orchestrator"],
    codexReview: { roleContractPath: roleFile },
    testRunners: [{ id: "bun-test", language: "ts", argv: ["/usr/local/bin/bun"], cwd: ".", timeoutMs: 1000, maxOutputBytes: 1024 }],
  });
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
beforeEach(resetScenario);

describe("Q195 U5 S15/S17: successful launch and exact receipt", () => {
  test("returns the exact S17 receipt and launches once with only read-only probes", async () => {
    const receipt = await handler()(request()) as CodexReviewReceipt;
    expect(receipt).toEqual({
      schema: "opencode-sandbox.codex-review-receipt/v1",
      candidate: {
        baseCommit, headCommit, baseTree, headTree, specPath: SPEC_REL, specSha256: specDigest,
      },
      nativeReview: { lineage: LINEAGE, authorityState: "approved" },
      codex: { runId: RUN, dispatchId: DISPATCH, taskId: TASK, effort: "high" },
    });
    expect(baseTree).toMatch(/^[0-9a-f]{40}$/);
    expect(headTree).toMatch(/^[0-9a-f]{40}$/);
    expect(specDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(orcaCommands()).toEqual(["run-show", "worker-list", "worker-start"]);
    expect(orcaCommands().filter((name) => name === "worker-start")).toHaveLength(1);
    expect(statusCalls).toHaveLength(1);
    const statusArgv = statusCalls[0]!.argv;
    expect(statusArgv.slice(1, 3)).toEqual(["review", "status"]);
    expect(statusArgv).toContain("--lineage");
    expect(statusArgv[statusArgv.indexOf("--lineage") + 1]).toBe(LINEAGE);
    expect(statusArgv).toContain("--committed-only");
    expect(statusArgv).toContain("--base-ref");
    expect(statusArgv[statusArgv.indexOf("--base-ref") + 1]).toBe(baseCommit);
    // Q207: the launch names the terminal of the live master, from the Run list.
    const startArgv = orcaCalls[2]!.argv;
    expect(startArgv[startArgv.indexOf("--from") + 1]).toBe(TERMINAL);
    // The --spec value is the brief; its report instructions are not broker calls.
    for (const call of orcaCalls) {
      const idx = call.argv.indexOf("--spec");
      const commandArgv = idx < 0 ? call.argv : [...call.argv.slice(0, idx), ...call.argv.slice(idx + 2)];
      for (const token of commandArgv) {
        for (const banned of ["inbox", "worker-show", "send"]) {
          expect(token.includes(banned)).toBe(false);
        }
      }
    }
  });

  test("receipt effort is the effort flag the broker actually sent for every risk class", async () => {
    const cases: Array<[string | null, string, string, string[]]> = [
      ["low", "docs/specs/low.md", "low", ["--model", MODEL, "--effort", "low"]],
      ["medium", "docs/specs/medium.md", "default", []],
      ["high", "docs/specs/high.md", "high", ["--model", MODEL, "--effort", "high"]],
      ["exotic", "docs/specs/exotic.md", "high", ["--model", MODEL, "--effort", "high"]],
      [null, "docs/specs/no-risk.md", "high", ["--model", MODEL, "--effort", "high"]],
    ];
    for (const [risk, rel, expected, flags] of cases) {
      resetScenario();
      const riskLine = risk === null ? "" : `Risk class: ${risk}\n`;
      const body = `${riskLine}Threat model: In scope: effort binding. Out of scope: hostile models.\nS1. Check.\n`;
      writeSpec(body, rel);
      const receipt = await handler()(request(payload({ specPath: rel }))) as CodexReviewReceipt;
      expect(receipt.codex.effort).toBe(expected);
      const start = orcaCalls.find((call) => call.argv[2] === "worker-start")!;
      for (const flag of flags) expect(start.argv).toContain(flag);
      const effortIndex = start.argv.indexOf("--effort");
      if (flags.length === 0) {
        expect(effortIndex).toBe(-1);
      } else {
        expect(effortIndex).toBeGreaterThan(-1);
        expect(start.argv[effortIndex + 1]).toBe(receipt.codex.effort);
      }
      expect(receipt.candidate.specSha256).toBe(
        createHash("sha256").update(readFileSync(join(projectRoot, rel))).digest("hex"),
      );
    }
  });
});

describe("Q195 U5 S15: first failure wins", () => {
  test("a caller refusal precedes a malformed payload and spawns nothing", async () => {
    for (const agent of [undefined, "worker"]) {
      resetScenario();
      await refuse(handlerFor(agent)(request({ ...payload(), extra: 1 })), "codex_review_orchestrator_only");
      expect(`${agent}:${statusCalls.length}:${orcaCalls.length}:${gitCalls.length}`).toBe(`${agent}:0:0:0`);
    }
  });

  test("an invalid payload spawns nothing", async () => {
    await refuse(handler()(request({ ...payload(), extra: 1 })), "codex_review_input_invalid");
    expect(statusCalls).toHaveLength(0);
    expect(orcaCalls).toHaveLength(0);
    expect(gitCalls).toHaveLength(0);
  });

  test("an unregistered project is refused without git, STATUS or Orca", async () => {
    const error = await refuse(
      handler()(request(payload({ projectDir: join(tmp, "elsewhere") }))),
      "codex_review_project_refused",
    );
    expect(gitCalls).toHaveLength(0);
    expect(statusCalls).toHaveLength(0);
    expect(orcaCalls).toHaveLength(0);
    assertNoLeak(error);
  });

  test("a missing spec is refused before STATUS or Orca", async () => {
    const error = await refuse(
      handler()(request(payload({ specPath: "docs/specs/absent.md" }))),
      "codex_review_spec_refused",
    );
    expect(statusCalls).toHaveLength(0);
    expect(orcaCalls).toHaveLength(0);
    assertNoLeak(error);
  });

  test("a bad candidate is refused before STATUS or Orca", async () => {
    await refuse(
      handler()(request(payload({ headCommit: "d".repeat(40) }))),
      "codex_review_candidate_refused",
    );
    expect(statusCalls).toHaveLength(0);
    expect(orcaCalls).toHaveLength(0);
  });

  test("native approval refusals never reach Orca", async () => {
    const cases: Array<[() => void, StatusMode, string, number]> = [
      [() => rmSync(lineageDir(), { recursive: true, force: true }), "approved", "codex_review_native_not_approved", 0],
      [() => undefined, "not-approved", "codex_review_native_not_approved", 1],
      [() => undefined, "wrong-tree", "codex_review_candidate_mismatch", 1],
      [() => undefined, "unavailable", "codex_review_native_unavailable", 1],
    ];
    for (const [setup, mode, code, statuses] of cases) {
      resetScenario();
      setup(); statusMode = mode;
      await refuse(handler()(request()), code);
      expect(`${code}:${statusCalls.length}:${orcaCalls.length}`).toBe(`${code}:${statuses}:0`);
    }
  });

  test("missing test evidence is refused before any Run probe", async () => {
    rmSync(join(stateDir, "test-runs"), { recursive: true, force: true });
    await refuse(handler()(request()), "codex_review_test_evidence_missing");
    expect(statusCalls).toHaveLength(1);
    expect(orcaCalls).toHaveLength(0);
  });

  test("a closed or mismatched Run is refused before worker-list and before the brief", async () => {
    for (const mode of ["run-closed", "run-mismatch"] as OrcaMode[]) {
      resetScenario();
      writeFileSync(roleFile, "   \n");
      orcaMode = mode;
      const error = await refuse(handler()(request()), "codex_review_run_refused");
      expect(orcaCommands()).toEqual(["run-show"]);
      expect(statusCalls).toHaveLength(1);
      assertNoLeak(error);
    }
  });

  test("a role-contract refusal happens after the Run and before the launch", async () => {
    writeFileSync(roleFile, "no marker here\n");
    await refuse(handler()(request()), "codex_review_role_contract_missing");
    expect(orcaCommands()).toEqual(["run-show", "worker-list"]);
  });

  test("a malformed start receipt is refused with exactly one worker-start", async () => {
    orcaMode = "start-malformed";
    await refuse(handler()(request()), "codex_review_launch_failed");
    expect(orcaCommands()).toEqual(["run-show", "worker-list", "worker-start"]);
  });

  test("a start timeout is refused with exactly one worker-start and no retry", async () => {
    orcaMode = "start-timeout";
    const error = await refuse(handler()(request()), "codex_review_timed_out");
    expect(orcaCommands()).toEqual(["run-show", "worker-list", "worker-start"]);
    assertNoLeak(error);
  });
});

describe("Q195 U5 S19: brief read failures through the BrokerServer dispatch", () => {
  interface ServerInternals {
    ctx: {
      store: { touch: (sessionID: string, patch: Record<string, unknown>) => unknown };
      git: { spawn: SpawnFn };
    };
    dispatch: (req: BrokerRequestEnvelope) => Promise<unknown>;
  }

  function serverFor(): { server: BrokerServer; internals: ServerInternals } {
    const server = new BrokerServer(
      defaultConfig({
        stateDir,
        socketPath: join(tmp, "codex-review.sock"),
        projects: [{ id: "proj", path: projectRoot }],
        readOnlyAgents: ["gentle-orchestrator"],
        codexReview: { roleContractPath: roleFile },
        testRunners: config.testRunners,
        failLoudUnexpectedErrors: true,
      }),
      new Logger({ toConsole: false }),
    );
    const internals = server as unknown as ServerInternals;
    internals.ctx.store.touch(SESSION, { agent: "gentle-orchestrator", state: "HOST_READ_ONLY" });
    // The sandbox has no pinned Orca binary; inject the existing test binary.
    (internals.ctx as unknown as { codexReviewDeps?: CodexReviewDeps }).codexReviewDeps = {
      orcaBinary: BINARY,
    };
    // The handler's default Orca spawn is the ctx.git.spawn boundary; the
    // server binds that boundary to spawnArgv. Route all injected probes here.
    internals.ctx.git.spawn = async (argv, options) => {
      if (argv[0] === "git") return gitSpawn(argv, options);
      if (argv[1] === "review") return statusSpawn(argv, options);
      return orcaSpawn(argv, options);
    };
    return { server, internals };
  }

  async function dispatchRefusal(p: unknown): Promise<{ code: string; message: string }> {
    const { server, internals } = serverFor();
    try {
      await internals.dispatch.call(server, request(p));
    } catch (error) {
      return toBrokerError(error);
    }
    throw new Error("expected codexReview dispatch to refuse");
  }

  function failReadOn(bufferSize: number, secret: string): void {
    setCodexReviewReadSyncForTests(((fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
      if (buffer.length === bufferSize) throw new Error(secret);
      return readSync(fd, buffer, offset, length, position);
    }) as typeof readSync);
  }

  test("a test-evidence read failure maps to the closed evidence code with no raw text", async () => {
    const secret = "RAW_EVIDENCE_READ_SECRET_9d2e";
    failReadOn(512, secret);
    try {
      const mapped = await dispatchRefusal(payload());
      expect(mapped).toEqual({
        code: "codex_review_test_evidence_missing",
        message: "codex_review_test_evidence_missing",
      });
      expect(mapped.message.includes(secret)).toBe(false);
      expect(mapped.message.includes(tmp)).toBe(false);
    } finally {
      setCodexReviewReadSyncForTests(null);
    }
  });

  test("a role-contract read failure maps to the closed role code with no raw text", async () => {
    const secret = "RAW_ROLE_READ_SECRET_6b8f";
    failReadOn(65_537, secret);
    try {
      const mapped = await dispatchRefusal(payload());
      expect(mapped).toEqual({
        code: "codex_review_role_contract_missing",
        message: "codex_review_role_contract_missing",
      });
      expect(mapped.message.includes(secret)).toBe(false);
      expect(mapped.message.includes(roleFile)).toBe(false);
    } finally {
      setCodexReviewReadSyncForTests(null);
    }
  });
});
