/**
 * Orca report bridge (S1–S6): tests for the fixed-binary, fixed-argv host
 * operation. No test runs the real `orca` CLI: the spawn is injected and every
 * argv is asserted exactly. The binary is `process.execPath` (an existing
 * absolute file) with a fake spawn, so the availability gate is exercised
 * without executing anything.
 */
import { describe, expect, test } from "bun:test";
import { defaultConfig } from "../src/config.ts";
import type { SpawnFn, SpawnResult } from "../src/msb.ts";
import {
  buildOrcaDispatchProbeArgv,
  buildOrcaReportArgv,
  OrcaAskResultRefusal,
  ORCA_ASK_TIMEOUT_MS,
  ORCA_SEND_TIMEOUT_MS,
  parseOrcaAskResult,
  parseOrcaDispatchProbe,
} from "../src/orca.ts";
import { PolicyError } from "../src/policy.ts";
import { buildToolAdmissionOp, authorizeHostDispatch, buildOrcaReportOp } from "../src/service.ts";
import { StateError } from "../src/state.ts";
import { OPERATIONS, SANDBOX_GUARD_CLASS, type BrokerRequestEnvelope } from "../src/types.ts";
import {
  HOST_MUTATION_OPERATIONS,
  HOST_READ_OPERATIONS,
  ValidationError,
  hostToolAccess,
} from "../src/validation.ts";

const BINARY = process.execPath;
const TERMINAL = `term_${"a".repeat(36)}`;
const OTHER_TERMINAL = `term_${"b".repeat(36)}`;
const TASK = "task_0123456789ab";
const DISPATCH = "ctx_0123456789ab";

interface SpawnCall {
  argv: string[];
  opts: unknown;
}

function scriptedSpawn(responses: Array<Partial<SpawnResult>>): {
  spawn: SpawnFn;
  calls: SpawnCall[];
} {
  const calls: SpawnCall[] = [];
  const spawn: SpawnFn = async (argv, opts) => {
    calls.push({ argv, opts });
    const next = responses.shift();
    if (next === undefined) throw new Error(`unexpected spawn: ${argv.join(" ")}`);
    return { status: 0, stdout: "", stderr: "", timedOut: false, ...next };
  };
  return { spawn, calls };
}

/** The verified `orchestration worker-show --full --json` dispatch record for a live dispatch. */
function liveDispatch(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: DISPATCH,
    taskId: TASK,
    assigneeHandle: TERMINAL,
    status: "dispatched",
    completedAt: null,
    terminationReason: null,
    capabilityRevokedAt: null,
    worker: `wrk_${"c".repeat(36)}`,
    terminal: TERMINAL,
    ...overrides,
  };
}

function probeReply(dispatch: unknown, ok: unknown = true): string {
  return JSON.stringify({ ok, result: { dispatch } });
}

function liveProbe(overrides: Record<string, unknown> = {}): string {
  return probeReply(liveDispatch(overrides));
}

function without(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = { ...record };
  delete copy[key];
  return copy;
}

function makeCtx(spawn: SpawnFn, agent: string | undefined = "worker") {
  const record = {
    sessionID: "session-1",
    state: "SANDBOX_ACTIVE",
    ...(agent === undefined ? {} : { agent }),
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  return {
    config: defaultConfig({ readOnlyAgents: ["gentle-orchestrator"] }),
    store: { get: () => record },
    git: { runnerMode: "real" as const, spawn },
    logger: {},
  } as never;
}

function request(payload: Record<string, unknown>): BrokerRequestEnvelope {
  return { version: 1, id: "req-orca", operation: "orcaReport", sessionID: "session-1", payload };
}

const workerDone = {
  terminal: TERMINAL,
  taskId: TASK,
  dispatchId: DISPATCH,
  type: "worker_done",
  subject: "done",
  body: "Wrote the module and ran the suite.",
  outcome: "succeeded",
} as const;

describe("S1: one fixed binary and one fixed argv per message type", () => {
  test("worker_done argv is exact", () => {
    expect(buildOrcaReportArgv(BINARY, { ...workerDone })).toEqual([
      BINARY,
      "orchestration",
      "send",
      "--from",
      TERMINAL,
      "--type",
      "worker_done",
      "--subject",
      "done",
      "--body",
      "Wrote the module and ran the suite.",
      "--outcome",
      "succeeded",
      "--task-id",
      TASK,
      "--dispatch-id",
      DISPATCH,
    ]);
  });

  test("heartbeat argv is exact and carries no body", () => {
    expect(
      buildOrcaReportArgv(BINARY, {
        terminal: TERMINAL,
        taskId: TASK,
        dispatchId: DISPATCH,
        type: "heartbeat",
        subject: "alive",
        phase: "implementing",
      }),
    ).toEqual([
      BINARY,
      "orchestration",
      "send",
      "--from",
      TERMINAL,
      "--type",
      "heartbeat",
      "--subject",
      "alive",
      "--phase",
      "implementing",
      "--task-id",
      TASK,
      "--dispatch-id",
      DISPATCH,
    ]);
  });

  test("ask argv is exact and the broker fixes the blocking wait", () => {
    expect(
      buildOrcaReportArgv(BINARY, {
        terminal: TERMINAL,
        taskId: TASK,
        dispatchId: DISPATCH,
        type: "ask",
        body: "Which target should I use?",
        options: ["staging", "production"],
      }),
    ).toEqual([
      BINARY,
      "orchestration",
      "ask",
      "--from",
      TERMINAL,
      "--question",
      "Which target should I use?",
      "--timeout-ms",
      String(ORCA_ASK_TIMEOUT_MS),
      "--options",
      "staging,production",
      "--full",
      "--json",
    ]);
  });

  test("an ask without options omits the flag entirely", () => {
    const argv = buildOrcaReportArgv(BINARY, {
      terminal: TERMINAL,
      taskId: TASK,
      dispatchId: DISPATCH,
      type: "ask",
      body: "Status?",
    });
    expect(argv).not.toContain("--options");
    expect(argv).toContain("--json");
    // Q111: since Orca CLI 1.4.273 the default reply is a concise view without `id` and `_meta`.
    expect(argv.slice(-2)).toEqual(["--full", "--json"]);
  });

  test("the liveness probe is the fixed read-only worker-show argv and never acks", () => {
    const argv = buildOrcaDispatchProbeArgv(BINARY, DISPATCH);
    expect(argv).toEqual([BINARY, "orchestration", "worker-show", "--dispatch", DISPATCH, "--full", "--json"]);
    expect(argv).not.toContain("--ack");
    expect(argv).not.toContain("check");
    expect(argv).not.toContain("--terminal");
  });

  test("the operation refuses when the fixed binary does not exist", async () => {
    const { spawn, calls } = scriptedSpawn([]);
    const op = buildOrcaReportOp(makeCtx(spawn), { binary: "/nonexistent/orca-cli" });
    await expect(op(request({ ...workerDone }))).rejects.toThrow(StateError);
    await expect(op(request({ ...workerDone }))).rejects.toThrow(/unavailable/);
    expect(calls).toEqual([]);
  });
});

describe("S2: allowlisted types, no recipient choice, no extra flags", () => {
  test("only worker_done, ask and heartbeat are accepted", () => {
    for (const type of ["message", "worker-failed", "complete", ""]) {
      expect(() => buildOrcaReportArgv(BINARY, { ...workerDone, type: type as never })).toThrow(
        ValidationError,
      );
    }
  });

  test("a worker_done cannot carry a phase or options", () => {
    expect(() => buildOrcaReportArgv(BINARY, { ...workerDone, phase: "implementing" })).toThrow(
      /does not accept 'phase'/,
    );
    expect(() => buildOrcaReportArgv(BINARY, { ...workerDone, options: ["a"] })).toThrow(
      /does not accept 'options'/,
    );
  });

  test("a heartbeat cannot carry a body, outcome or options", () => {
    const base = {
      terminal: TERMINAL,
      taskId: TASK,
      dispatchId: DISPATCH,
      type: "heartbeat" as const,
      subject: "alive",
      phase: "waiting",
    };
    expect(() => buildOrcaReportArgv(BINARY, { ...base, body: "text" })).toThrow(/does not accept 'body'/);
    expect(() => buildOrcaReportArgv(BINARY, { ...base, outcome: "succeeded" })).toThrow(
      /does not accept 'outcome'/,
    );
    expect(() => buildOrcaReportArgv(BINARY, { ...base, options: ["a"] })).toThrow(
      /does not accept 'options'/,
    );
  });

  test("an ask cannot carry a subject, outcome or phase", () => {
    const base = { terminal: TERMINAL, taskId: TASK, dispatchId: DISPATCH, type: "ask" as const, body: "Q?" };
    expect(() => buildOrcaReportArgv(BINARY, { ...base, subject: "s" })).toThrow(/does not accept 'subject'/);
    expect(() => buildOrcaReportArgv(BINARY, { ...base, outcome: "succeeded" })).toThrow(
      /does not accept 'outcome'/,
    );
    expect(() => buildOrcaReportArgv(BINARY, { ...base, phase: "waiting" })).toThrow(
      /does not accept 'phase'/,
    );
  });

  test("the caller cannot choose a recipient or reach another flag", async () => {
    const { spawn, calls } = scriptedSpawn([]);
    const op = buildOrcaReportOp(makeCtx(spawn), { binary: BINARY });
    for (const extra of [{ to: "term_other" }, { from: OTHER_TERMINAL }, { argv: ["rm", "-rf", "/"] }]) {
      await expect(op(request({ ...workerDone, ...extra }))).rejects.toThrow(ValidationError);
      await expect(op(request({ ...workerDone, ...extra }))).rejects.toThrow(/unexpected field/);
    }
    expect(calls).toEqual([]);
  });
});

describe("S3: every field is validated broker-side", () => {
  const reject = (patch: Record<string, unknown>, pattern: RegExp) => {
    expect(() => buildOrcaReportArgv(BINARY, { ...workerDone, ...patch })).toThrow(pattern);
  };

  test("terminal, task id and dispatch id must match their exact patterns", () => {
    reject({ terminal: "term_xyz" }, /terminal handle/);
    reject({ terminal: `term_${"a".repeat(35)}` }, /terminal handle/);
    reject({ terminal: `term_${"A".repeat(36)}` }, /terminal handle/);
    reject({ terminal: `task_${"a".repeat(36)}` }, /terminal handle/);
    reject({ taskId: "task_xyz" }, /task id/);
    reject({ taskId: `task_${"a".repeat(11)}` }, /task id/);
    reject({ dispatchId: "ctx_xyz" }, /dispatch id/);
    reject({ dispatchId: `ctx_${"a".repeat(13)}` }, /dispatch id/);
  });

  test("outcome is one of succeeded, failed: Orca itself refuses blocked", () => {
    for (const outcome of ["done", "SUCCEEDED", "ok", ""]) reject({ outcome }, /outcome/);
    reject({ outcome: "blocked" }, /must be one of succeeded, failed.*blocked work is failed/);
  });

  test("subject is required, at most 120 characters, and one line", () => {
    reject({ subject: "" }, /subject is required/);
    reject({ subject: "x".repeat(121) }, /exceeds 120/);
    reject({ subject: "line\nbreak" }, /control characters/);
    reject({ subject: "-dash" }, /must not start with '-'/);
    expect(() =>
      buildOrcaReportArgv(BINARY, { ...workerDone, subject: "x".repeat(120) }),
    ).not.toThrow();
  });

  test("body is required, at most 4096 UTF-8 bytes, and one line", () => {
    reject({ body: "" }, /body is required/);
    reject({ body: "x".repeat(4097) }, /exceeds 4096 bytes/);
    reject({ body: "line\r\nbreak" }, /control characters/);
    reject({ body: "-dash" }, /must not start with '-'/);
  });

  test("ask options are bounded labels and cannot carry the join character", () => {
    const ask = { terminal: TERMINAL, taskId: TASK, dispatchId: DISPATCH, type: "ask" as const, body: "Q?" };
    expect(() => buildOrcaReportArgv(BINARY, { ...ask, options: "not-an-array" })).toThrow(/array/);
    expect(() => buildOrcaReportArgv(BINARY, { ...ask, options: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] })).toThrow(
      /exceed 8/,
    );
    expect(() => buildOrcaReportArgv(BINARY, { ...ask, options: ["a,b"] })).toThrow(/must not contain/);
    expect(() => buildOrcaReportArgv(BINARY, { ...ask, options: ["-x"] })).toThrow(/must not start with '-'/);
    expect(() => buildOrcaReportArgv(BINARY, { ...ask, options: [""] })).toThrow(/non-empty/);
  });

  test("a heartbeat phase is a short label", () => {
    const beat = {
      terminal: TERMINAL,
      taskId: TASK,
      dispatchId: DISPATCH,
      type: "heartbeat" as const,
      subject: "alive",
    };
    expect(() => buildOrcaReportArgv(BINARY, { ...beat })).toThrow(/phase is required/);
    expect(() => buildOrcaReportArgv(BINARY, { ...beat, phase: "x".repeat(41) })).toThrow(/invalid Orca heartbeat phase/);
    expect(() => buildOrcaReportArgv(BINARY, { ...beat, phase: "-x" })).toThrow(/invalid Orca heartbeat phase/);
  });
});

describe("S4: the liveness probe gates every send", () => {
  /** The exact `orchestration worker-show --full --json` vector the probe must use. */
  const PROBE_ARGV = [BINARY, "orchestration", "worker-show", "--dispatch", DISPATCH, "--full", "--json"];

  /**
   * Run one report against a single scripted probe reply and return the
   * refusal. Every refusal case proves the probe ran exactly once, with the
   * fixed argv, and that the send never ran.
   */
  async function refusal(response: Partial<SpawnResult>): Promise<Error> {
    const { spawn, calls } = scriptedSpawn([response]);
    const op = buildOrcaReportOp(makeCtx(spawn), { binary: BINARY });
    let error: unknown;
    try {
      await op(request({ ...workerDone }));
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(StateError);
    const message = (error as Error).message;
    expect(message.startsWith("orcaReport refused: ")).toBe(true);
    expect(calls.length).toBe(1);
    expect(calls[0]!.argv).toEqual(PROBE_ARGV);
    return error as Error;
  }

  test("a live dispatch sends exactly once after the probe", async () => {
    const { spawn, calls } = scriptedSpawn([{ stdout: liveProbe() }, { status: 0 }]);
    const op = buildOrcaReportOp(makeCtx(spawn), { binary: BINARY });
    const result = (await op(request({ ...workerDone }))) as Record<string, unknown>;
    expect(calls.length).toBe(2);
    expect(calls[0]!.argv).toEqual(PROBE_ARGV);
    expect(calls[1]!.argv).toEqual(buildOrcaReportArgv(BINARY, { ...workerDone }));
    expect(result.delivered).toBe(true);
    expect(result.dispatchState).toBe("dispatched");
    expect(result.type).toBe("worker_done");
  });

  test("the probe argv is exactly the worker-show vector", () => {
    const argv = buildOrcaDispatchProbeArgv(BINARY, DISPATCH);
    expect(argv).toEqual(PROBE_ARGV);
    expect(argv).not.toContain("--ack");
    expect(argv).not.toContain("check");
    expect(argv).not.toContain("--terminal");
  });

  test("the concise worker-show view (no --full) is refused and nothing is sent", async () => {
    // Field names from Orca CLI 1.4.273: without --full there is no result.dispatch.
    const concise = {
      ok: true,
      result: {
        dispatchId: DISPATCH, taskId: TASK, runId: "run_699dda9dd007", state: "running", stage: "running",
        liveness: "live", activity: null, lastActivity: null, terminal: TERMINAL, terminalState: "open",
        workspace: null, attention: null, lastError: null,
      },
    };
    const error = await refusal({ stdout: JSON.stringify(concise) });
    expect(error.message).toContain("returned no dispatch object");
  });

  test("a live dispatch is accepted by the parser directly", () => {
    expect(
      parseOrcaDispatchProbe(liveProbe(), { terminal: TERMINAL, taskId: TASK, dispatchId: DISPATCH }),
    ).toEqual({ status: "dispatched" });
  });

  test("empty ask stdout is an unconfirmed receipt, not an answer", async () => {
    // R1: a clean exit without a typed receipt never claims an answer. An empty
    // stdout is a non-JSON refusal on both exit codes, so delivery is unproven.
    const ask = { terminal: TERMINAL, taskId: TASK, dispatchId: DISPATCH, type: "ask", body: "Proceed?" };
    for (const status of [0, 1] as const) {
      const { spawn, calls } = scriptedSpawn([{ stdout: liveProbe() }, { status, stdout: "" }]);
      const op = buildOrcaReportOp(makeCtx(spawn), { binary: BINARY });
      const result = (await op(request(ask))) as Record<string, unknown>;
      expect(result).toMatchObject({
        askState: "unconfirmed",
        delivered: false,
        answered: false,
        refusalReason: "non-JSON stdout",
      });
      expect(calls.length).toBe(2);
    }
  });

  test("a dispatch bound to another terminal is refused", async () => {
    const error = await refusal({ status: 0, stdout: liveProbe({ assigneeHandle: OTHER_TERMINAL }) });
    expect(error.message).toMatch(/reported assignee/);
  });

  test("a dispatch for another task is refused", async () => {
    const error = await refusal({ status: 0, stdout: liveProbe({ taskId: "task_ffffffffffff" }) });
    expect(error.message).toMatch(/reported task/);
  });

  test("a dispatch for another dispatch id is refused", async () => {
    const error = await refusal({ status: 0, stdout: liveProbe({ id: "ctx_ffffffffffff" }) });
    expect(error.message).toMatch(/reported dispatch/);
  });

  test("a dispatch with any other status is refused", async () => {
    const error = await refusal({ status: 0, stdout: liveProbe({ status: "completed" }) });
    expect(error.message).toMatch(/not live \(status completed\)/);
  });

  test("a dispatch without a status is refused", async () => {
    const error = await refusal({ status: 0, stdout: probeReply(without(liveDispatch(), "status")) });
    expect(error.message).toMatch(/did not report a status/);
  });

  test("a settlement field that is not null is refused", async () => {
    for (const field of ["completedAt", "terminationReason", "capabilityRevokedAt"] as const) {
      const error = await refusal({ status: 0, stdout: liveProbe({ [field]: "2026-01-01T00:00:00.000Z" }) });
      expect(error.message).toMatch(new RegExp(`not live \\(${field} is`));
    }
  });

  test("a settlement field that is missing is refused", async () => {
    for (const field of ["completedAt", "terminationReason", "capabilityRevokedAt"] as const) {
      const error = await refusal({ status: 0, stdout: probeReply(without(liveDispatch(), field)) });
      expect(error.message).toMatch(new RegExp(`did not report ${field}`));
    }
  });

  test("a reply that is not ok is refused", async () => {
    const error = await refusal({ status: 0, stdout: probeReply(liveDispatch(), false) });
    expect(error.message).toMatch(/ok is not true/);
  });

  test("a reply that is not JSON is refused", async () => {
    const error = await refusal({ status: 0, stdout: "not json" });
    expect(error.message).toMatch(/did not return JSON/);
  });

  test("a reply that is not a JSON object is refused", async () => {
    const error = await refusal({ status: 0, stdout: JSON.stringify([1, 2]) });
    expect(error.message).toMatch(/did not return a JSON object/);
  });

  test("a reply without result is refused", async () => {
    const error = await refusal({ status: 0, stdout: JSON.stringify({ ok: true }) });
    expect(error.message).toMatch(/no result object/);
  });

  test("a reply without result.dispatch is refused", async () => {
    const error = await refusal({ status: 0, stdout: JSON.stringify({ ok: true, result: { worker: {} } }) });
    expect(error.message).toMatch(/no dispatch object/);
  });

  test("the old check reply is refused", async () => {
    const checkReply = {
      acknowledged: true,
      cancelled: false,
      connectionLost: false,
      count: 0,
      deliveryId: null,
      dispatchId: null,
      messages: [],
      mutation: null,
      replayed: false,
      runId: null,
      timedOut: false,
    };
    const flat = await refusal({ status: 0, stdout: JSON.stringify(checkReply) });
    expect(flat.message).toMatch(/ok is not true/);
    const wrapped = await refusal({ status: 0, stdout: JSON.stringify({ ok: true, result: checkReply }) });
    expect(wrapped.message).toMatch(/no dispatch object/);
  });

  test("a probe that times out is refused", async () => {
    const error = await refusal({ timedOut: true });
    expect(error.message).toMatch(/timed out/);
  });

  test("a probe that exits non-zero is refused", async () => {
    const error = await refusal({ status: 1, stderr: "no such dispatch" });
    expect(error.message).toMatch(/failed \(status 1\)/);
  });
});

describe("S5: authorization is the shared host-dispatch path, with no approval", () => {
  test("the operation is an open read-access host tool", () => {
    expect(hostToolAccess("orcaReport")).toBe("read");
    expect(HOST_READ_OPERATIONS).toContain("orcaReport");
    expect(HOST_MUTATION_OPERATIONS).not.toContain("orcaReport");
    const ctx = makeCtx(async () => ({ status: 0, stdout: "", stderr: "", timedOut: false }));
    expect(authorizeHostDispatch(ctx, "orcaReport", "session-1", "worker")).toBe("read");
    expect(authorizeHostDispatch(ctx, "orcaReport", "unknown-session", undefined)).toBe("read");
  });

  test("existing host operations are unchanged", () => {
    const ctx = makeCtx(async () => ({ status: 0, stdout: "", stderr: "", timedOut: false }));
    expect(authorizeHostDispatch(ctx, "sandboxResult", "session-1", "worker")).toBe("read");
    expect(() => authorizeHostDispatch(ctx, "gitCommit", "session-1", "worker")).toThrow(PolicyError);
    expect(hostToolAccess("registerProject")).toBe("mutation");
  });
});

describe("S6: registration and admission", () => {
  test("the operation is registered and exempt from the sandbox guard", () => {
    expect(OPERATIONS).toContain("orcaReport");
    expect(SANDBOX_GUARD_CLASS.orcaReport).toBe("exempt-from-sandbox-guard");
  });

  test("V2 admission classifies host_orca_report as CONSULT and allows a worker", async () => {
    const admission = buildToolAdmissionOp({
      store: { get: () => ({ agent: "worker", state: "SANDBOX_ACTIVE", projectID: "repo" }) },
      config: { readOnlyAgents: [] },
    } as never);
    expect(
      await admission({
        version: 1,
        id: "req-admission",
        operation: "toolAdmission",
        sessionID: "session-1",
        payload: { tool: "host_orca_report" },
      } as never),
    ).toMatchObject({ classification: "CONSULT", decision: "allow" });
  });

  test("the isolated evaluation roles cannot report", async () => {
    for (const agent of ["solver", "challenger", "judge", "fresh_eyes"]) {
      const admission = buildToolAdmissionOp({
        store: { get: () => ({ agent, state: "SANDBOX_ACTIVE", projectID: "repo" }) },
        config: { readOnlyAgents: [] },
      } as never);
      expect(
        await admission({
          version: 1,
          id: "req-admission",
          operation: "toolAdmission",
          sessionID: "session-1",
          payload: { tool: "host_orca_report" },
        } as never),
        agent,
      ).toMatchObject({ decision: "deny" });
    }
  });
});

describe("Q171: ask receipt classification", () => {
  const MESSAGE_ID = "msg_0123456789ab";

  const ENVELOPE_ID = "rpc_01J0ABCDEF0123456789ABCDEF";
  const RUNTIME_ID = "runtime_0123456789abcdef";
  const THREAD_ID = "thr_0123456789ab";
  const ANSWER_MESSAGE_ID = "msg_9876543210ba";
  const MUTATION_REQUEST_ID = "req_0123456789ab";

  /**
   * Real producer fixtures. The sandbox cannot read `/opt/Orca`, so the shape
   * comes from the Tier 2 producer copies of the installed tree:
   *   - envelope `{ id, ok, result, _meta }` printed as-is:
   *     `/opt/Orca/resources/app.asar.unpacked/out/cli/format.js:64-69` with
   *     `json` true at `.../out/cli/handlers/orchestration/question-handler.js:46-48`;
   *   - `_meta` is EXACTLY `{ runtimeId }`:
   *     `/opt/Orca/resources/app.asar.unpacked/out/cli/runtime/client.js:111,184`;
   *   - result base keys plus `mutation { requestId, replayed }` and the
   *     answered `answerMessageId`:
   *     `/opt/Orca/resources/app.asar.unpacked/out/main/chunks/orcad-migration-source-retention-CC5d8zdU.js:2677,2698,2712,2715`;
   *   - ask `legacyCompatibility`
   *     `{ resumeRequired, resumeCommand, replayed, answerAcknowledgement }`
   *     with `answerAcknowledgement { questionId, answerMessageId }`:
   *     `.../orcad-migration-source-retention-CC5d8zdU.js:2712,2715`, consumed
   *     at `.../out/cli/handlers/orchestration/question-handler.js:49-68`.
   * The producer NEVER emits a wire `outcome`; the broker derives it.
   */
  function mutationReceipt(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return { requestId: MUTATION_REQUEST_ID, replayed: false, ...overrides };
  }

  function legacyCompatibility(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      resumeRequired: false,
      resumeCommand: `orca orchestration ask --resume ${MESSAGE_ID} --timeout-ms 60000`,
      replayed: false,
      answerAcknowledgement: { questionId: MESSAGE_ID, answerMessageId: ANSWER_MESSAGE_ID },
      ...overrides,
    };
  }

  function askEnvelope(result: Record<string, unknown>, top: Record<string, unknown> = {}): string {
    return JSON.stringify({
      id: ENVELOPE_ID,
      ok: true,
      result,
      _meta: { runtimeId: RUNTIME_ID },
      ...top,
    });
  }

  function pendingResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      answer: null,
      messageId: MESSAGE_ID,
      threadId: THREAD_ID,
      timedOut: true,
      cancelled: false,
      connectionLost: false,
      timeoutMs: 60_000,
      mutation: mutationReceipt(),
      ...overrides,
    };
  }

  function answeredResult(answer: unknown, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      answer,
      messageId: MESSAGE_ID,
      answerMessageId: ANSWER_MESSAGE_ID,
      threadId: THREAD_ID,
      timedOut: false,
      cancelled: false,
      connectionLost: false,
      timeoutMs: 60_000,
      mutation: mutationReceipt(),
      ...overrides,
    };
  }

  function pendingReceipt(overrides: Record<string, unknown> = {}): string {
    return askEnvelope(pendingResult(overrides));
  }

  function answeredReceipt(answer: unknown, overrides: Record<string, unknown> = {}): string {
    return askEnvelope(answeredResult(answer, overrides));
  }

  test("fixtures are the real producer shape and carry no wire outcome", () => {
    expect(pendingReceipt()).not.toContain('"outcome"');
    expect(answeredReceipt("staging")).not.toContain('"outcome"');
    expect(JSON.parse(pendingReceipt())).toMatchObject({
      ok: true,
      _meta: { runtimeId: RUNTIME_ID },
      result: { cancelled: false, connectionLost: false, timeoutMs: 60_000 },
    });
  });

  test("refuses a fabricated wire outcome or any other unknown result key", () => {
    expect(askRefusal(pendingReceipt({ outcome: "pending" }))).toMatch(/unexpected result key 'outcome'/);
    expect(askRefusal(pendingReceipt({ status: 1 }))).toMatch(/unexpected result key 'status'/);
    expect(askRefusal(answeredReceipt("yes", { outcome: "answered" }))).toMatch(
      /unexpected result key 'outcome'/,
    );
  });

  test("refuses unknown top-level keys, a bad envelope id and any _meta key beyond runtimeId", () => {
    expect(askRefusal(askEnvelope(pendingResult(), { warning: "x" }))).toMatch(
      /unexpected top-level key 'warning'/,
    );
    for (const id of ["", "bad id", `r${"x".repeat(256)}`, "rpc\n1"]) {
      expect(askRefusal(askEnvelope(pendingResult(), { id }))).toMatch(/invalid envelope id/);
    }
    // M2: `_meta` is default-deny. There is no inert-scalar escape hatch.
    expect(
      askRefusal(
        JSON.stringify({
          id: ENVELOPE_ID,
          ok: true,
          result: pendingResult(),
          _meta: { runtimeId: RUNTIME_ID, unknownFlag: true },
        }),
      ),
    ).toMatch(/unexpected _meta key 'unknownFlag'/);
    expect(
      askRefusal(
        JSON.stringify({
          id: ENVELOPE_ID,
          ok: true,
          result: pendingResult(),
          _meta: { runtimeId: RUNTIME_ID, transport: "unix" },
        }),
      ),
    ).toMatch(/unexpected _meta key 'transport'/);
    expect(
      askRefusal(
        JSON.stringify({
          id: ENVELOPE_ID,
          ok: true,
          result: pendingResult(),
          _meta: { runtimeId: RUNTIME_ID, nested: { deep: true } },
        }),
      ),
    ).toMatch(/unexpected _meta key 'nested'/);
  });

  test("refuses missing base keys and wrong field types", () => {
    for (const key of [
      "answer",
      "messageId",
      "threadId",
      "timedOut",
      "cancelled",
      "connectionLost",
      "timeoutMs",
      "mutation",
    ]) {
      expect(askRefusal(askEnvelope(without(pendingResult(), key)))).toMatch(
        new RegExp(`missing result key '${key}'`),
      );
    }
    for (const messageId of ["", "a".repeat(129), "bad id", "msg;drop", "msg\n", "msg\u2028"]) {
      expect(askRefusal(pendingReceipt({ messageId }))).toMatch(/invalid messageId/);
    }
    expect(askRefusal(pendingReceipt({ threadId: "bad thread" }))).toMatch(/invalid threadId/);
    expect(askRefusal(pendingReceipt({ timedOut: "true" }))).toMatch(/timedOut is not a boolean/);
    expect(askRefusal(pendingReceipt({ answer: 42 }))).toMatch(/answer is neither a string nor null/);
    expect(askRefusal(pendingReceipt({ cancelled: "false" }))).toMatch(/cancelled is not a boolean/);
    expect(askRefusal(pendingReceipt({ connectionLost: 0 }))).toMatch(/connectionLost is not a boolean/);
    for (const timeoutMs of [-1, 1.5, "60000", null]) {
      expect(askRefusal(pendingReceipt({ timeoutMs }))).toMatch(/invalid timeoutMs/);
    }
    expect(askRefusal(answeredReceipt("yes", { answerMessageId: "bad id" }))).toMatch(
      /invalid answerMessageId/,
    );
    expect(askRefusal(answeredReceipt("yes", { legacyCompatibility: "resume" }))).toMatch(
      /legacyCompatibility is not a JSON object/,
    );
    expect(
      askRefusal(answeredReceipt("yes", { legacyCompatibility: legacyCompatibility({ resumeRequired: "yes" }) })),
    ).toMatch(/legacyCompatibility\.resumeRequired is not a boolean/);
  });

  test("H1: result.mutation is required and exactly { requestId, replayed }", () => {
    expect(askRefusal(askEnvelope(without(pendingResult(), "mutation")))).toMatch(
      /missing result key 'mutation'/,
    );
    expect(askRefusal(pendingReceipt({ mutation: "req_1" }))).toMatch(
      /result\.mutation is not a JSON object/,
    );
    expect(askRefusal(pendingReceipt({ mutation: null }))).toMatch(
      /result\.mutation is not a JSON object/,
    );
    expect(askRefusal(pendingReceipt({ mutation: mutationReceipt({ unknown: true }) }))).toMatch(
      /unexpected result\.mutation key 'unknown'/,
    );
    expect(askRefusal(pendingReceipt({ mutation: mutationReceipt({ requestId: "" }) }))).toMatch(
      /invalid result\.mutation\.requestId/,
    );
    for (const requestId of [42, "req_1\n", `req_${"x".repeat(513)}`, null]) {
      expect(askRefusal(pendingReceipt({ mutation: mutationReceipt({ requestId }) }))).toMatch(
        /invalid result\.mutation\.requestId/,
      );
    }
    expect(askRefusal(pendingReceipt({ mutation: mutationReceipt({ replayed: "false" }) }))).toMatch(
      /result\.mutation\.replayed is not a boolean/,
    );
    expect(askRefusal(pendingReceipt({ mutation: without(mutationReceipt(), "replayed") }))).toMatch(
      /missing result\.mutation key 'replayed'/,
    );
    expect(parseOrcaAskResult(pendingReceipt()).outcome).toBe("pending");
    expect(
      parseOrcaAskResult(answeredReceipt("yes", { mutation: mutationReceipt({ replayed: true }) })).outcome,
    ).toBe("answered");
  });

  test("M2: legacyCompatibility is exactly the ask variant and default-deny", () => {
    // Unknown nested keys are refused at every level.
    expect(
      askRefusal(pendingReceipt({ legacyCompatibility: legacyCompatibility({ unknownFlag: true }) })),
    ).toMatch(/unexpected legacyCompatibility key 'unknownFlag'/);
    for (const variantKey of ["recovery", "readOnly", "ackMessageIds", "currentDelivery", "acknowledged"]) {
      const refused = askRefusal(pendingReceipt({ legacyCompatibility: { [variantKey]: true } }));
      expect(refused).toMatch(/unexpected legacyCompatibility key/);
      expect(refused).toContain(variantKey);
    }
    // Every member is required: a partial object is an unverified shape.
    for (const key of ["resumeRequired", "resumeCommand", "replayed", "answerAcknowledgement"]) {
      expect(
        askRefusal(pendingReceipt({ legacyCompatibility: without(legacyCompatibility(), key) })),
      ).toMatch(new RegExp(`missing legacyCompatibility key '${key}'`));
    }
    expect(
      askRefusal(
        pendingReceipt({ legacyCompatibility: legacyCompatibility({ resumeCommand: "orca\necho pwned" }) }),
      ),
    ).toMatch(/invalid legacyCompatibility\.resumeCommand/);
    expect(
      askRefusal(pendingReceipt({ legacyCompatibility: legacyCompatibility({ replayed: 1 }) })),
    ).toMatch(/legacyCompatibility\.replayed is not a boolean/);
    expect(
      askRefusal(
        pendingReceipt({
          legacyCompatibility: legacyCompatibility({
            answerAcknowledgement: { questionId: MESSAGE_ID, answerMessageId: ANSWER_MESSAGE_ID, extra: true },
          }),
        }),
      ),
    ).toMatch(/unexpected answerAcknowledgement key 'extra'/);
    expect(
      askRefusal(
        pendingReceipt({
          legacyCompatibility: legacyCompatibility({
            answerAcknowledgement: { questionId: MESSAGE_ID },
          }),
        }),
      ),
    ).toMatch(/missing answerAcknowledgement key 'answerMessageId'/);
    expect(
      askRefusal(
        pendingReceipt({
          legacyCompatibility: legacyCompatibility({
            answerAcknowledgement: { questionId: "", answerMessageId: ANSWER_MESSAGE_ID },
          }),
        }),
      ),
    ).toMatch(/invalid answerAcknowledgement\.questionId/);
  });

  function askRefusal(stdout: string): string {
    try {
      parseOrcaAskResult(stdout);
    } catch (error) {
      expect(error).toBeInstanceOf(OrcaAskResultRefusal);
      return (error as Error).message;
    }
    throw new Error(`expected the ask receipt to be refused: ${stdout}`);
  }

  test("parses the real pending and answered envelopes, including an empty answer", () => {
    expect(parseOrcaAskResult(pendingReceipt())).toEqual({
      messageId: MESSAGE_ID,
      timedOut: true,
      answer: null,
      outcome: "pending",
    });
    expect(parseOrcaAskResult(answeredReceipt("staging"))).toEqual({
      messageId: MESSAGE_ID,
      timedOut: false,
      answer: "staging",
      outcome: "answered",
    });
    expect(parseOrcaAskResult(answeredReceipt("")).answer).toBe("");
  });

  /**
   * Q111: the byte shape Tier 2 captured live on 2026-12-22 from Orca CLI 1.4.273
   * `ask --full --json` (identifiers replaced). A new question returns at once.
   */
  function atOnceResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      answer: null,
      messageId: MESSAGE_ID,
      threadId: MESSAGE_ID,
      pending: true,
      timedOut: false,
      cancelled: false,
      connectionLost: false,
      next: "End your turn; Orca wakes you with the answer.",
      mutation: mutationReceipt(),
      ...overrides,
    };
  }

  test("Q111: the at-once receipt is pending and is not a deadline expiry", () => {
    expect(parseOrcaAskResult(askEnvelope(atOnceResult()))).toEqual({
      messageId: MESSAGE_ID,
      timedOut: false,
      answer: null,
      outcome: "pending",
    });
  });

  test("Q111: the at-once receipt stays default-deny", () => {
    const refuse = (overrides: Record<string, unknown>) => askRefusal(askEnvelope(atOnceResult(overrides)));
    for (const pending of [false, "true", 1, null]) expect(refuse({ pending })).toMatch(/pending is not true/);
    expect(refuse({ timedOut: true })).toMatch(/at-once receipt carrying a deadline/);
    expect(refuse({ timeoutMs: 60_000 })).toMatch(/unexpected result key 'timeoutMs'/);
    expect(refuse({ answer: "yes" })).toMatch(/pending receipt carrying an answer/);
    expect(refuse({ answerMessageId: ANSWER_MESSAGE_ID })).toMatch(/unexpected result key 'answerMessageId'/);
    expect(refuse({ legacyCompatibility: legacyCompatibility() })).toMatch(
      /unexpected result key 'legacyCompatibility'/,
    );
    expect(refuse({ cancelled: true })).toMatch(/ask was cancelled/);
    expect(refuse({ connectionLost: true })).toMatch(/connection was lost/);
    for (const next of [42, "", "a\nb", "x".repeat(513)]) expect(refuse({ next })).toMatch(/invalid next/);
    expect(refuse({ told: "x" })).toMatch(/unexpected result key 'told'/);
    for (const key of Object.keys(atOnceResult()).filter((name) => name !== "pending")) {
      expect(askRefusal(askEnvelope(without(atOnceResult(), key)))).toMatch(
        new RegExp(`missing result key '${key}'`),
      );
    }
    // The older shape does not gain the new keys, and the concise view is still refused.
    expect(askRefusal(pendingReceipt({ next: "x" }))).toMatch(/unexpected result key 'next'/);
    expect(
      askRefusal(JSON.stringify({ ok: true, result: { messageId: MESSAGE_ID, pending: true, next: "x" } })),
    ).toMatch(/missing top-level key 'id'/);
  });

  test("the answered shape requires answerMessageId and the pending shape forbids it", () => {
    expect(askRefusal(askEnvelope(without(answeredResult("yes"), "answerMessageId")))).toMatch(
      /answered receipt without answerMessageId/,
    );
    expect(askRefusal(pendingReceipt({ answerMessageId: ANSWER_MESSAGE_ID }))).toMatch(
      /pending receipt carrying answerMessageId/,
    );
  });

  test("cancellation, connection-loss and legacy-resume shapes are never pending or answered", () => {
    expect(askRefusal(pendingReceipt({ cancelled: true }))).toMatch(/ask was cancelled/);
    expect(askRefusal(answeredReceipt("yes", { cancelled: true }))).toMatch(/ask was cancelled/);
    expect(askRefusal(pendingReceipt({ connectionLost: true }))).toMatch(/connection was lost/);
    expect(askRefusal(answeredReceipt("yes", { connectionLost: true }))).toMatch(/connection was lost/);
    const resume = legacyCompatibility({ resumeRequired: true });
    expect(askRefusal(pendingReceipt({ legacyCompatibility: resume }))).toMatch(
      /legacy resume is required/,
    );
    expect(askRefusal(answeredReceipt("yes", { legacyCompatibility: resume }))).toMatch(
      /legacy resume is required/,
    );
  });

  test("the exact legacyCompatibility ask variant keeps the derived classification", () => {
    expect(parseOrcaAskResult(pendingReceipt({ legacyCompatibility: legacyCompatibility() })).outcome).toBe(
      "pending",
    );
    expect(
      parseOrcaAskResult(
        answeredReceipt("staging", { legacyCompatibility: legacyCompatibility({ replayed: true }) }),
      ).outcome,
    ).toBe("answered");
  });

  test("refuses an incoherent deadline and answer", () => {
    expect(askRefusal(pendingReceipt({ timedOut: false }))).toMatch(/receipt without an answer/);
    expect(askRefusal(pendingReceipt({ answer: "yes" }))).toMatch(/pending receipt carrying an answer/);
    expect(askRefusal(answeredReceipt("yes", { timedOut: true }))).toMatch(
      /pending receipt carrying an answer/,
    );
    expect(askRefusal(answeredReceipt(null))).toMatch(/receipt without an answer/);
  });

  test("is prototype-pollution safe and documents duplicate-key last-wins", () => {
    const base = JSON.stringify(pendingResult()).slice(0, -1);
    const envelope = (result: string) =>
      `{"id":"${ENVELOPE_ID}","ok":true,"_meta":{"runtimeId":"${RUNTIME_ID}"},"result":${result}}`;
    expect(askRefusal(envelope(`${base},"__proto__":{"polluted":true}}`))).toMatch(
      /unexpected result key '__proto__'/,
    );
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(askRefusal(envelope(`${base},"constructor":{"prototype":{"polluted":true}}}`))).toMatch(
      /unexpected result key 'constructor'/,
    );
    // JSON.parse is last-wins on duplicate keys; the producer is the broker-owned CLI.
    const duplicate = envelope(`${base},"messageId":"${MESSAGE_ID}"}`);
    expect(parseOrcaAskResult(duplicate).messageId).toBe(MESSAGE_ID);
  });

  test("refuses a non-JSON body, a non-object envelope, result or _meta, and a missing runtime id", () => {
    expect(askRefusal("not json")).toMatch(/non-JSON stdout/);
    expect(askRefusal("[]")).toMatch(/not a JSON object/);
    expect(askRefusal("null")).toMatch(/not a JSON object/);
    expect(askRefusal(JSON.stringify({ ok: true }))).toMatch(/missing top-level key 'id'/);
    expect(askRefusal(askEnvelope(pendingResult(), { ok: false }))).toMatch(/ok is not true/);
    expect(
      askRefusal(
        JSON.stringify({ id: ENVELOPE_ID, ok: true, result: null, _meta: { runtimeId: RUNTIME_ID } }),
      ),
    ).toMatch(/result is not a JSON object/);
    expect(
      askRefusal(
        JSON.stringify({ id: ENVELOPE_ID, ok: true, result: pendingResult(), _meta: null }),
      ),
    ).toMatch(/_meta is not a JSON object/);
    expect(
      askRefusal(JSON.stringify({ id: ENVELOPE_ID, ok: true, result: pendingResult() })),
    ).toMatch(/missing top-level key '_meta'/);
    expect(
      askRefusal(
        JSON.stringify({
          id: ENVELOPE_ID,
          ok: true,
          result: pendingResult(),
          _meta: { runtimeId: RUNTIME_ID, runtimeVersion: "0.9.0" },
        }),
      ),
    ).toMatch(/unexpected _meta key 'runtimeVersion'/);
    expect(
      askRefusal(
        JSON.stringify({
          id: ENVELOPE_ID,
          ok: true,
          result: pendingResult(),
          _meta: {},
        }),
      ),
    ).toMatch(/missing _meta key 'runtimeId'/);
    expect(
      askRefusal(
        JSON.stringify({
          id: ENVELOPE_ID,
          ok: true,
          result: pendingResult(),
          _meta: { runtimeId: 42 },
        }),
      ),
    ).toMatch(/invalid _meta\.runtimeId/);
  });

  const ask = { terminal: TERMINAL, taskId: TASK, dispatchId: DISPATCH, type: "ask", body: "Proceed?" };

  async function classify(stdout: string, extra: Partial<SpawnResult> = {}) {
    const { spawn, calls } = scriptedSpawn([{ stdout: liveProbe() }, { status: 0, stdout, ...extra }]);
    const op = buildOrcaReportOp(makeCtx(spawn), { binary: BINARY });
    const result = (await op(request(ask))) as Record<string, unknown>;
    expect(calls.length).toBe(2);
    expect(calls[1]!.argv).toEqual(buildOrcaReportArgv(BINARY, ask));
    expect(calls[1]!.argv).toContain("--json");
    return result;
  }

  test("Q111: status 0 plus the at-once receipt is awaiting_reply; status 1 is unconfirmed", async () => {
    const result = await classify(askEnvelope(atOnceResult()));
    expect(result).toMatchObject({
      delivered: true,
      answered: false,
      askState: "awaiting_reply",
      messageId: MESSAGE_ID,
      timedOut: false,
    });
    expect(result).not.toHaveProperty("answer");
    expect(result).not.toHaveProperty("refusalReason");
    const failed = await classify(askEnvelope(atOnceResult()), { status: 1 });
    expect(failed).toMatchObject({ delivered: false, askState: "unconfirmed", messageId: MESSAGE_ID });
    // A deadline receipt with status 0 stays incoherent.
    const deadline = await classify(pendingReceipt(), { status: 0 });
    expect(deadline).toMatchObject({ delivered: false, askState: "unconfirmed" });
  });

  test("status 1 after the 60 s wait is awaiting_reply, not a lost question", async () => {
    const result = await classify(pendingReceipt(), { status: 1 });
    expect(result).toMatchObject({
      type: "ask",
      delivered: true,
      answered: false,
      askState: "awaiting_reply",
      messageId: MESSAGE_ID,
      status: 1,
      timedOut: false,
      dispatchState: "dispatched",
    });
    expect(String(result.stdout)).toContain(MESSAGE_ID);
  });

  test("status 0 with a string answer is answered, including an empty string", async () => {
    const answered = await classify(answeredReceipt("staging"));
    expect(answered).toMatchObject({
      delivered: true,
      answered: true,
      askState: "answered",
      messageId: MESSAGE_ID,
      answer: "staging",
      status: 0,
      timedOut: false,
    });
    const empty = await classify(answeredReceipt(""));
    expect(empty).toMatchObject({ delivered: true, answered: true, askState: "answered", answer: "" });
  });

  test("a delivered answer is redacted with a visible marker, never blanked", async () => {
    const result = await classify(answeredReceipt("password=hunter2; target staging"));
    expect(result.askState).toBe("answered");
    expect(String(result.answer)).toContain("REDACTED");
    expect(String(result.answer)).not.toContain("hunter2");
    expect(String(result.answer).length).toBeGreaterThan(0);
  });

  test("the parser sees raw stdout before the presentation cap", async () => {
    const longAnswer = "x".repeat(20 * 1024);
    const result = await classify(answeredReceipt(longAnswer));
    expect(result.askState).toBe("answered");
    expect((result.stdout as string).length).toBeLessThanOrEqual(16 * 1024);
    expect((result.answer as string).length).toBeLessThanOrEqual(16 * 1024);
  });

  test("an envelope timeout forces unconfirmed even with a valid receipt", async () => {
    const result = await classify(pendingReceipt(), { status: 1, timedOut: true });
    expect(result).toMatchObject({ delivered: false, answered: false, askState: "unconfirmed", timedOut: true });
  });

  test("every contradiction is unconfirmed, names a reason and is never resent", async () => {
    const cases: Array<[string, string, Partial<SpawnResult>]> = [
      ["a null envelope", "null", { status: 1 }],
      ["a missing timedOut", askEnvelope(without(pendingResult(), "timedOut")), { status: 1 }],
      ["a missing answer", askEnvelope(without(pendingResult(), "answer")), { status: 1 }],
      ["stderr timeout words without JSON", "", { status: 1, stderr: "ask timed out after 60000ms" }],
      ["status 0 with a pending receipt", pendingReceipt(), { status: 0 }],
      ["status 1 with an answered receipt", answeredReceipt("yes"), { status: 1 }],
      ["an unexpected status", pendingReceipt(), { status: 2 }],
      ["the CLI timeout exit 75", pendingReceipt(), { status: 75 }],
      ["a missing status", pendingReceipt(), { status: null }],
      ["a truncated capture", pendingReceipt(), { status: 1, outputTruncated: true }],
      ["a non-JSON body", "", { status: 1 }],
      [
        "an ok:false envelope",
        JSON.stringify({ id: ENVELOPE_ID, ok: false, result: {}, _meta: { runtimeId: RUNTIME_ID } }),
        { status: 0 },
      ],
      ["a cancelled shape", pendingReceipt({ cancelled: true }), { status: 1 }],
      ["a connection-loss shape", pendingReceipt({ connectionLost: true }), { status: 1 }],
      [
        "a legacy resume shape",
        pendingReceipt({ legacyCompatibility: legacyCompatibility({ resumeRequired: true }) }),
        { status: 1 },
      ],
      ["a fabricated wire outcome", pendingReceipt({ outcome: "pending" }), { status: 1 }],
      ["a wrong field type", pendingReceipt({ timedOut: "true" }), { status: 1 }],
      [
        "an _meta key beyond runtimeId",
        askEnvelope(pendingResult(), { _meta: { runtimeId: RUNTIME_ID, unknownFlag: true } }),
        { status: 1 },
      ],
      [
        "a legacyCompatibility key beyond the ask variant",
        pendingReceipt({ legacyCompatibility: legacyCompatibility({ unknownFlag: true }) }),
        { status: 1 },
      ],
      [
        "a check-only legacyCompatibility variant",
        pendingReceipt({ legacyCompatibility: { recovery: true } }),
        { status: 1 },
      ],
      [
        "a missing mutation receipt",
        askEnvelope(without(pendingResult(), "mutation")),
        { status: 1 },
      ],
      ["an unknown mutation key", pendingReceipt({ mutation: mutationReceipt({ unknown: 1 }) }), { status: 1 }],
    ];
    for (const [label, stdout, extra] of cases) {
      const { spawn, calls } = scriptedSpawn([{ stdout: liveProbe() }, { status: 0, stdout, ...extra }]);
      const op = buildOrcaReportOp(makeCtx(spawn), { binary: BINARY });
      const result = (await op(request(ask))) as Record<string, unknown>;
      expect(result, label).toMatchObject({
        delivered: false,
        answered: false,
        askState: "unconfirmed",
        status: extra.status,
      });
      expect(typeof result.refusalReason, label).toBe("string");
      expect((result.refusalReason as string).length, label).toBeGreaterThan(0);
      // Exactly one probe and one send: an unconfirmed result is never resent.
      expect(calls.length, label).toBe(2);
    }
  });

  test("a stderr resume command is preserved but never executed", async () => {
    const result = await classify(pendingReceipt(), {
      status: 1,
      stderr: "orca orchestration resume --dispatch ctx_0123456789ab --exec sh",
    });
    expect(result.askState).toBe("awaiting_reply");
    expect(String(result.stderr)).toContain("resume --dispatch");
  });

  test("a delayed pending response is data, not an exception or a resend", async () => {
    const calls: SpawnCall[] = [];
    const spawn: SpawnFn = async (argv, opts) => {
      calls.push({ argv, opts });
      if (calls.length === 1) return { status: 0, stdout: liveProbe(), stderr: "", timedOut: false };
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { status: 1, stdout: pendingReceipt(), stderr: "", timedOut: false };
    };
    const op = buildOrcaReportOp(makeCtx(spawn), { binary: BINARY });
    const result = (await op(request(ask))) as Record<string, unknown>;
    expect(result.askState).toBe("awaiting_reply");
    expect(calls.length).toBe(2);
  });

  test("only ask gains --json; worker_done and heartbeat are unchanged", () => {
    expect(buildOrcaReportArgv(BINARY, { ...workerDone })).not.toContain("--json");
    expect(
      buildOrcaReportArgv(BINARY, {
        terminal: TERMINAL,
        taskId: TASK,
        dispatchId: DISPATCH,
        type: "heartbeat",
        subject: "alive",
        phase: "implementing",
      }),
    ).not.toContain("--json");
    expect(buildOrcaReportArgv(BINARY, ask)).toContain("--json");
  });

  describe("Q111: read_reply reads the answer to an earlier question", () => {
    const read = { terminal: TERMINAL, taskId: TASK, dispatchId: DISPATCH, type: "read_reply", messageId: MESSAGE_ID } as const;
    const OTHER_MESSAGE_ID = "msg_ffffffffffff";
    const RUN = "run_0123456789ab";
    const OTHER_DISPATCH = "ctx_ffffffffffff";

    /** One concise `orchestration inbox --json` row (captured live 2026-12-22). */
    function questionRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
      return {
        id: MESSAGE_ID, type: "question", from: DISPATCH, to: `run:${RUN}`, handled: true, body: "Which?",
        payload: { taskId: TASK, dispatchId: DISPATCH }, ...overrides,
      };
    }

    function inboxReply(...messages: unknown[]): string {
      return JSON.stringify({ ok: true, result: { messages } });
    }

    async function readReply(response: Partial<SpawnResult>) {
      const { spawn, calls } = scriptedSpawn([
        { stdout: liveProbe({ runId: RUN }) }, { stdout: inboxReply(questionRow()) }, response,
        { stdout: liveProbe({ runId: RUN }) },
      ]);
      const op = buildOrcaReportOp(makeCtx(spawn), { binary: BINARY });
      return { result: (await op(request({ ...read }))) as Record<string, unknown>, calls };
    }

    /** The question lookup must refuse, and no resume may run. */
    async function expectLookupRefused(response: Partial<SpawnResult>, reason: RegExp) {
      const { spawn, calls } = scriptedSpawn([{ stdout: liveProbe({ runId: RUN }) }, response]);
      const op = buildOrcaReportOp(makeCtx(spawn), { binary: BINARY });
      await expect(op(request({ ...read }))).rejects.toThrow(reason);
      expect(calls.length).toBe(2);
    }

    function expectUnconfirmed(result: Record<string, unknown>, reason: RegExp) {
      expect(result).toMatchObject({ askState: "unconfirmed", delivered: false, answered: false });
      expect(String(result.refusalReason)).toMatch(reason);
      expect(result).not.toHaveProperty("answer");
    }

    test("the argv is exact and the spawn limit is the send limit", async () => {
      const argv = [
        BINARY, "orchestration", "ask", "--from", TERMINAL, "--resume", MESSAGE_ID,
        "--timeout-ms", "1000", "--full", "--json",
      ];
      expect(buildOrcaReportArgv(BINARY, { ...read })).toEqual(argv);
      const { calls } = await readReply({ stdout: answeredReceipt("staging") });
      expect(calls.length).toBe(4);
      expect(calls[3]).toEqual(calls[0]!);
      expect(calls[1]!.argv).toEqual([
        BINARY, "orchestration", "inbox", "--run", RUN, "--limit", "300", "--json",
      ]);
      expect(calls[2]!.argv).toEqual(argv);
      expect(calls[2]!.opts).toMatchObject({ timeoutMs: ORCA_SEND_TIMEOUT_MS });
    });

    test("a question of a settled dispatch on the same terminal is refused before the resume", async () => {
      const settled = { from: OTHER_DISPATCH, payload: { taskId: TASK, dispatchId: OTHER_DISPATCH } };
      await expectLookupRefused({ stdout: inboxReply(questionRow(settled)) }, /not a question of dispatch/);
      for (const part of [{ from: OTHER_DISPATCH }, { payload: settled.payload }, { payload: null }, { type: "status" }]) {
        await expectLookupRefused({ stdout: inboxReply(questionRow(part)) }, /not a question of dispatch/);
      }
    });

    test("a dispatch that settles or loses its terminal during the read gives no answer", async () => {
      const after: Array<[Partial<SpawnResult>, RegExp]> = [
        [{ stdout: liveProbe({ runId: RUN, status: "completed" }) }, /is not live/],
        [{ stdout: liveProbe({ runId: RUN, completedAt: "2026-12-22T21:35:38.692Z" }) }, /is not live/],
        [{ stdout: liveProbe({ runId: RUN, assigneeHandle: OTHER_TERMINAL }) }, /reported assignee/],
        [{ timedOut: true }, /probe timed out/],
        [{ status: 1 }, /probe failed/],
      ];
      for (const [probe, reason] of after) {
        const { spawn, calls } = scriptedSpawn([
          { stdout: liveProbe({ runId: RUN }) }, { stdout: inboxReply(questionRow()) },
          { stdout: answeredReceipt("staging") }, probe,
        ]);
        const op = buildOrcaReportOp(makeCtx(spawn), { binary: BINARY });
        await expect(op(request({ ...read }))).rejects.toThrow(reason);
        expect(calls.length).toBe(4);
      }
    });

    test("an absent or repeated question and an unproven lookup are refused before the resume", async () => {
      await expectLookupRefused({ stdout: inboxReply() }, /found 0 messages/);
      await expectLookupRefused({ stdout: inboxReply(questionRow({ id: OTHER_MESSAGE_ID })) }, /found 0 messages/);
      await expectLookupRefused({ stdout: inboxReply(questionRow(), questionRow()) }, /found 2 messages/);
      await expectLookupRefused({ timedOut: true, stdout: inboxReply(questionRow()) }, /lookup timed out/);
      await expectLookupRefused({ status: 1, stdout: inboxReply(questionRow()) }, /lookup failed/);
      await expectLookupRefused({ outputTruncated: true, stdout: inboxReply(questionRow()) }, /capture cap/);
      for (const stdout of ["", "[]", '{"ok":false}', '{"ok":true,"result":{}}']) {
        await expectLookupRefused({ stdout }, /did not return a message list/);
      }
    });

    test("a probe without a valid run id runs no second command", async () => {
      for (const runId of [undefined, "--all", `${RUN}\n`, 7]) {
        const { spawn, calls } = scriptedSpawn([{ stdout: liveProbe({ runId }) }]);
        const op = buildOrcaReportOp(makeCtx(spawn), { binary: BINARY });
        await expect(op(request({ ...read }))).rejects.toThrow(/no valid run id/);
        expect(calls.length).toBe(1);
      }
    });

    test("an invalid messageId runs no question lookup", async () => {
      const { spawn, calls } = scriptedSpawn([{ stdout: liveProbe({ runId: RUN }) }]);
      const op = buildOrcaReportOp(makeCtx(spawn), { binary: BINARY });
      await expect(op(request({ ...read, messageId: "--options" }))).rejects.toThrow(/invalid Orca message id/);
      expect(calls.length).toBe(1);
    });

    test("messageId is required and must match for the whole string", () => {
      for (const messageId of [
        undefined, "", `${MESSAGE_ID}\n`, `\n${MESSAGE_ID}`, "msg_0123456789AB", "msg_0123456789a",
        "msg_0123456789abc", "--options", 42,
      ]) {
        expect(() => buildOrcaReportArgv(BINARY, { ...read, messageId }), String(messageId)).toThrow(
          /invalid Orca message id/,
        );
      }
    });

    test("read_reply refuses every send field", () => {
      const fields = { subject: "s", body: "b", outcome: "succeeded", options: ["a"], phase: "waiting" };
      for (const [field, value] of Object.entries(fields)) {
        expect(() => buildOrcaReportArgv(BINARY, { ...read, [field]: value })).toThrow(
          new RegExp(`type 'read_reply' does not accept '${field}'`),
        );
      }
    });

    test("every other type refuses messageId", () => {
      const others = [
        workerDone,
        { ...ask, type: "ask" },
        { terminal: TERMINAL, taskId: TASK, dispatchId: DISPATCH, type: "heartbeat", subject: "alive", phase: "waiting" },
      ] as const;
      for (const input of others) {
        expect(() => buildOrcaReportArgv(BINARY, { ...input, messageId: MESSAGE_ID })).toThrow(
          new RegExp(`type '${input.type}' does not accept 'messageId'`),
        );
      }
    });

    test("a refused probe runs no second command", async () => {
      const { spawn, calls } = scriptedSpawn([{ stdout: liveProbe({ assigneeHandle: OTHER_TERMINAL }) }]);
      const op = buildOrcaReportOp(makeCtx(spawn), { binary: BINARY });
      await expect(op(request({ ...read }))).rejects.toThrow(/reported assignee/);
      expect(calls.length).toBe(1);
    });

    test("an answered receipt returns the answer, an empty one included", async () => {
      for (const answer of ["staging", ""]) {
        const { result } = await readReply({ status: 0, stdout: answeredReceipt(answer) });
        expect(result).toMatchObject({
          type: "read_reply", askState: "answered", delivered: true, answered: true,
          messageId: MESSAGE_ID, answer,
        });
      }
    });

    test("the answer is redacted and bounded", async () => {
      const secret = "hunter2hunter2";
      const { result } = await readReply({ stdout: answeredReceipt(`password=${secret} ${"x ".repeat(12_000)}`) });
      expect(String(result.answer)).toContain("REDACTED");
      expect(String(result.answer)).not.toContain(secret);
      expect(Buffer.byteLength(String(result.answer))).toBeLessThan(17 * 1024);
    });

    test("the pending receipt is awaiting_reply", async () => {
      const { result } = await readReply({ status: 1, stdout: pendingReceipt() });
      expect(result).toMatchObject({
        askState: "awaiting_reply", delivered: true, answered: false, messageId: MESSAGE_ID,
      });
      expect(result).not.toHaveProperty("answer");
    });

    test("a receipt for another message id is unconfirmed and has no answer", async () => {
      for (const response of [
        { status: 0, stdout: answeredReceipt("yes", { messageId: OTHER_MESSAGE_ID }) },
        { status: 1, stdout: pendingReceipt({ messageId: OTHER_MESSAGE_ID }) },
      ]) {
        const { result } = await readReply(response);
        expectUnconfirmed(result, /messageId is not the requested id/);
        expect(result).not.toHaveProperty("messageId");
      }
    });

    test("an at-once receipt is unconfirmed", async () => {
      const { result } = await readReply({ status: 0, stdout: askEnvelope(atOnceResult()) });
      expectUnconfirmed(result, /at-once/);
    });

    test("notice/told keys, a timeout and empty stdout stay unconfirmed", async () => {
      const told = await readReply({ stdout: answeredReceipt("yes", { notice: "n", told: true }) });
      expectUnconfirmed(told.result, /unexpected result key/);
      expect(String(told.result.stdout)).toContain("yes");
      const killed = await readReply({ timedOut: true, stdout: answeredReceipt("yes") });
      expectUnconfirmed(killed.result, /timed out/);
      const empty = await readReply({ status: 1, stdout: "" });
      expectUnconfirmed(empty.result, /non-JSON/);
    });
  });
});
