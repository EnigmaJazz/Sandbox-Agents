/**
 * Q195 U4 (S12/S13/S14/S19): Run binding, fixed worker-start argv and bound
 * settlement. No test runs the real Orca CLI: spawn is injected and `BINARY`
 * is `process.execPath` (an existing absolute file).
 *
 * Fixtures mirror the captured Tier 2 shapes in
 * `odd/tasks/q195-host-codex-review/u0/`, a gitignored path absent from the
 * isolated worker checkout.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { SpawnFn, SpawnResult } from "../src/msb.ts";
import {
  ORCA_RUN_ID_RE,
  buildOrcaCodexReviewInboxArgv,
  buildOrcaCodexReviewRunShowArgv,
  buildOrcaCodexReviewSettleArgv,
  buildOrcaCodexReviewStartArgv,
  buildOrcaCodexReviewWorkerListArgv,
  parseOrcaCodexReviewInbox,
  parseOrcaCodexReviewStartReceipt,
  readOrcaCodexReviewSettlement,
  startOrcaCodexReview,
  verifyOrcaCodexReviewRun,
} from "../src/orca.ts";
import { CodexReviewError } from "../src/validation.ts";

const BINARY = process.execPath;
const RUN = "run_4a65894b5aa7";
const DISPATCH = "ctx_f2aaf3beaf61";
const TASK = "task_4a1b20623503";
const HEAD = "a".repeat(40);
const ROOT = realpathSync(join(import.meta.dir, ".."));
const OTHER_ROOT = join(ROOT, "other-worktree");
const UUID = "752e7d8d-0135-4497-9f40-cfe7433ac976";
const TERMINAL = "term_36961f36-7993-4e05-b10e-13f92ecf56b0";
const CURSOR = "eyJvZmZzZXQiOjEwMH0";
const BRIEF = "Q195 Tier 4 brief\nReview the candidate and report a verdict.";
const BOUND_BODY = `${"x".repeat(70 * 1024)}\nVerdict: PASS`;
const BOUND = { runId: RUN, dispatchId: DISPATCH, taskId: TASK };
const START = { runId: RUN, projectRoot: ROOT, fromTerminal: TERMINAL, headCommit: HEAD, brief: BRIEF, effortFlags: ["--model", "gpt-6.2-sol", "--effort", "low"] };

interface Call {
  argv: string[];
  opts: Record<string, unknown>;
}

function scripted(responses: Array<Partial<SpawnResult> | Error>) {
  const calls: Call[] = [];
  const spawn: SpawnFn = async (argv, opts) => {
    calls.push({ argv, opts });
    const next = responses.shift();
    if (next === undefined) throw new Error(`unexpected spawn: ${argv.join(" ")}`);
    if (next instanceof Error) throw next;
    return { status: 0, stdout: "", stderr: "", timedOut: false, ...next };
  };
  return { spawn, calls };
}
function reply(value: unknown): Partial<SpawnResult> {
  return { stdout: JSON.stringify(value) };
}
function without(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = { ...record };
  delete copy[key];
  return copy;
}
function runShow(patch: Record<string, unknown> = {}) {
  return {
    ok: true,
    result: {
      runId: RUN,
      objective: "Probe host_orca_report from a supervised opencode2 worker",
      removedWork: { coverage: "complete", tasks: 0, dispatches: 0 },
      ...(patch.result as Record<string, unknown> | undefined),
    },
    ...without(patch, "result"),
  };
}
function liveWorker(patch: Record<string, unknown> = {}) {
  return {
    dispatchId: DISPATCH, taskId: TASK, state: "ready", outcome: "in_progress", liveness: "live",
    agent: "opencode2", terminal: TERMINAL, terminalState: "retained",
    workspace: `${UUID}::${ROOT}`, host: "local",
    ...patch,
  };
}
function otherWorker() {
  return liveWorker({
    dispatchId: "ctx_125acc7b94ca", taskId: "task_99693d5dc782",
    liveness: "exited", workspace: `${UUID}::${OTHER_ROOT}`,
  });
}
function workerList(workers: unknown[], patch: Record<string, unknown> = {}) {
  return {
    ok: true,
    result: {
      workers,
      scope: { run: RUN, source: "flag" },
      ...patch,
    },
  };
}
function receipt(patch: Record<string, unknown> = {}) {
  return {
    ok: true,
    result: {
      dispatchId: DISPATCH, taskId: TASK, runId: RUN, state: "ready", agent: "codex",
      model: "gpt-6.2-sol", effort: "low", mode: "terminal", terminal: TERMINAL,
      workspace: `${UUID}::${ROOT}`, next: {},
      ...(patch.result as Record<string, unknown> | undefined),
    },
    ...without(patch, "result"),
  };
}
function settled(patch: Record<string, unknown> = {}) {
  return {
    ok: true,
    result: {
      dispatchId: DISPATCH, taskId: TASK, runId: RUN, state: "succeeded", stage: "settled",
      liveness: "live", activity: "working", lastActivity: "just now", terminal: TERMINAL,
      terminalState: "reclaimable", workspace: `${UUID}::${ROOT}`,
      autoReleaseAt: "2026-12-19T08:36:18Z",
      ...(patch.result as Record<string, unknown> | undefined),
    },
    ...without(patch, "result"),
  };
}
function workerDone(patch: Record<string, unknown> = {}) {
  return {
    id: "msg_5d027fe02e02", run_id: RUN, from_handle: TERMINAL, to_handle: `run:${RUN}`,
    subject: "Q195 specification complete", body: BOUND_BODY, type: "worker_done",
    payload: JSON.stringify({ taskId: TASK, dispatchId: DISPATCH, outcome: "succeeded", filesModified: [] }),
    ...patch,
  };
}
function inbox(messages: unknown[]) {
  return {
    id: "514f41f9-da5a-4213-b7c5-7f288a5df965", ok: true,
    result: { messages, count: messages.length },
    _meta: { runtimeId: "42c54f47-df7c-486d-a888-d1f719ee33ea" },
  };
}
function inboxWithCount(messages: unknown[], count: unknown) {
  return { ...inbox(messages), result: { messages, count } };
}
async function refuse(promise: Promise<unknown>, code: string, id?: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(CodexReviewError);
    expect((error as { code?: unknown }).code).toBe(code);
    expect((error as Error).message).toBe(id ? `${code}: ${id}` : code);
    return;
  }
  throw new Error(`expected refusal ${code}`);
}

describe("Q195 U4 S12: verify the existing Run", () => {
  test("accepts an open Run with a live dispatch in the canonical worktree", async () => {
    expect(ORCA_RUN_ID_RE.test(RUN)).toBe(true);
    const { spawn, calls } = scripted([reply(runShow()), reply(workerList([liveWorker(), otherWorker()]))]);
    expect(await verifyOrcaCodexReviewRun(spawn, { runId: RUN, projectRoot: ROOT }, BINARY)).toEqual({ runId: RUN, terminal: TERMINAL });
    expect(calls.map((call) => call.argv)).toEqual([
      [BINARY, "orchestration", "run-show", "--id", RUN, "--json"],
      [BINARY, "orchestration", "worker-list", "--run", RUN, "--json"],
    ]);
  });

  test("a worker-list reply with a different or missing scope Run refuses", async () => {
    const cases = [
      workerList([liveWorker()], { scope: { run: "run_ffffffffffff", source: "flag" } }),
      workerList([liveWorker()], { scope: undefined }),
      workerList([liveWorker()], { scope: { run: 1, source: "flag" } }),
    ];
    for (const list of cases) {
      const { spawn, calls } = scripted([reply(runShow()), reply(list)]);
      await refuse(verifyOrcaCodexReviewRun(spawn, { runId: RUN, projectRoot: ROOT }, BINARY), "codex_review_run_refused");
      expect(calls.length).toBe(2);
    }
  });

  test("a worker row naming another Run, or with a wrong type, refuses", async () => {
    for (const value of ["run_ffffffffffff", 123, null]) {
      for (const field of ["runId", "run_id"]) {
        const list = workerList([liveWorker({ [field]: value })]);
        const { spawn, calls } = scripted([reply(runShow()), reply(list)]);
        await refuse(verifyOrcaCodexReviewRun(spawn, { runId: RUN, projectRoot: ROOT }, BINARY), "codex_review_run_refused");
        expect(calls.length).toBe(2);
      }
    }
  });

  test("follows nextCursor to a later page and accepts the live dispatch there", async () => {
    const page1 = workerList([otherWorker()], { nextCursor: CURSOR });
    const page2 = workerList([liveWorker()]);
    const { spawn, calls } = scripted([reply(runShow()), reply(page1), reply(page2)]);
    expect(await verifyOrcaCodexReviewRun(spawn, { runId: RUN, projectRoot: ROOT }, BINARY)).toEqual({ runId: RUN, terminal: TERMINAL });
    expect(calls.length).toBe(3);
    expect(calls[1]!.argv).toEqual([BINARY, "orchestration", "worker-list", "--run", RUN, "--json"]);
    expect(calls[2]!.argv).toEqual([BINARY, "orchestration", "worker-list", "--run", RUN, "--cursor", CURSOR, "--json"]);
  });

  test("accepts a live dispatch on page one even when nextCursor is present", async () => {
    const page = workerList([liveWorker()], { nextCursor: CURSOR });
    const { spawn, calls } = scripted([reply(runShow()), reply(page)]);
    expect(await verifyOrcaCodexReviewRun(spawn, { runId: RUN, projectRoot: ROOT }, BINARY)).toEqual({ runId: RUN, terminal: TERMINAL });
    expect(calls.length).toBe(2);
  });

  test("a malformed nextCursor refuses even with a live dispatch", async () => {
    for (const nextCursor of [123, "", "a\nb", "x".repeat(5000)]) {
      const list = workerList([liveWorker()], { nextCursor });
      const { spawn } = scripted([reply(runShow()), reply(list)]);
      await refuse(verifyOrcaCodexReviewRun(spawn, { runId: RUN, projectRoot: ROOT }, BINARY), "codex_review_run_refused");
    }
  });

  test("the page cap stops pagination when no live dispatch is ever found", async () => {
    const responses: Array<Partial<SpawnResult>> = [reply(runShow())];
    for (let page = 0; page < 20; page++) {
      responses.push(reply(workerList([], { nextCursor: `cursor-${page + 1}` })));
    }
    const { spawn, calls } = scripted(responses);
    await refuse(verifyOrcaCodexReviewRun(spawn, { runId: RUN, projectRoot: ROOT }, BINARY), "codex_review_run_refused");
    expect(calls.length).toBe(21);
  });

  test("no matching Run or live dispatch is refused without a launch", async () => {
    const cases: Array<[string, unknown, unknown]> = [
      ["ok false", runShow({ ok: false }), workerList([liveWorker()])],
      ["another Run", runShow({ result: { runId: "run_ffffffffffff" } }), workerList([liveWorker()])],
      ["no live dispatch", runShow(), workerList([liveWorker({ liveness: "exited" })])],
      ["other worktree only", runShow(), workerList([otherWorker()])],
      ["missing entry field", runShow(), workerList([without(liveWorker(), "state")])],
      ["non-string liveness", runShow(), workerList([liveWorker({ liveness: 1 })])],
      ["bad workspace", runShow(), workerList([liveWorker({ workspace: ROOT })])],
      ["empty workers", runShow(), workerList([])],
    ];
    for (const [, show, list] of cases) {
      const { spawn, calls } = scripted([reply(show), reply(list)]);
      await refuse(verifyOrcaCodexReviewRun(spawn, { runId: RUN, projectRoot: ROOT }, BINARY), "codex_review_run_refused");
      expect(calls.length).toBeLessThanOrEqual(2);
    }
  });

  test("an entry without a workspace does not hide a live dispatch, and never counts as one", async () => {
    // Captured 23/12/26: an abandoned dispatch that never got a workspace (Q206).
    const abandoned = {
      dispatchId: "ctx_f8585ea2d328", taskId: "task_f4f8814b321f", state: "unsupervised", outcome: "failed",
      liveness: "unverifiable", terminal: TERMINAL, terminalState: "retained", host: "local", attention: ["failure"],
    };
    const probe = (workers: unknown[]) =>
      verifyOrcaCodexReviewRun(
        scripted([reply(runShow()), reply(workerList(workers))]).spawn, { runId: RUN, projectRoot: ROOT }, BINARY,
      );
    expect(await probe([abandoned, liveWorker()])).toEqual({ runId: RUN, terminal: TERMINAL });
    await refuse(probe([abandoned]), "codex_review_run_refused");
    for (const bad of [
      { ...abandoned, liveness: "live" },
      { ...abandoned, workspace: null },
      { ...abandoned, workspace: ROOT },
      { ...abandoned, dispatchId: "bad" },
      { ...abandoned, runId: "run_ffffffffffff" },
    ]) {
      await refuse(probe([bad, liveWorker()]), "codex_review_run_refused");
    }
  });

  test("only the active OpenCode dispatch of this worktree gives the sender terminal", async () => {
    // Captured 23/12/26 (Q207): Orca refuses a sender whose dispatch is settled (`consumer_fenced`).
    const other = "term_00000000-0000-4000-8000-000000000001";
    const settled = without(liveWorker({ state: "failed", terminal: other }), "outcome");
    const codex = liveWorker({ agent: "codex/gpt-6.2-sol", terminal: other });
    const elsewhere = liveWorker({ workspace: `${UUID}::${OTHER_ROOT}`, terminal: other });
    const probe = (workers: unknown[]) =>
      verifyOrcaCodexReviewRun(
        scripted([reply(runShow()), reply(workerList(workers))]).spawn, { runId: RUN, projectRoot: ROOT }, BINARY,
      );
    expect(await probe([settled, codex, elsewhere, liveWorker()])).toEqual({ runId: RUN, terminal: TERMINAL });
    expect(await probe([liveWorker({ agent: "opencode2/some-model" })])).toEqual({ runId: RUN, terminal: TERMINAL });
    for (const only of [
      settled, codex, elsewhere,
      without(liveWorker(), "terminal"), liveWorker({ terminal: "--json" }), liveWorker({ terminal: 1 }),
      without(liveWorker(), "agent"), liveWorker({ agent: "opencode2x" }), liveWorker({ outcome: "failed" }),
    ]) {
      await refuse(probe([only]), "codex_review_run_refused");
    }
  });

  test("probe failures and invalid inputs fail closed with the Run code", async () => {
    for (const patch of [{ status: 1 }, { timedOut: true }, { outputTruncated: true }, { stderrTruncated: true }, { stdoutLossy: true }]) {
      const { spawn, calls } = scripted([{ ...reply(runShow()), ...patch }]);
      await refuse(verifyOrcaCodexReviewRun(spawn, { runId: RUN, projectRoot: ROOT }, BINARY), "codex_review_run_refused");
      expect(calls.length).toBe(1);
    }
    const thrown = scripted([new Error("spawn exploded")]);
    await refuse(verifyOrcaCodexReviewRun(thrown.spawn, { runId: RUN, projectRoot: ROOT }, BINARY), "codex_review_run_refused");
    expect(thrown.calls.length).toBe(1);
    const nonjson = scripted([{ stdout: "not json" }]);
    await refuse(verifyOrcaCodexReviewRun(nonjson.spawn, { runId: RUN, projectRoot: ROOT }, BINARY), "codex_review_run_refused");
    const badInputs = [
      { runId: "run_xyz", projectRoot: ROOT },
      { runId: RUN, projectRoot: "relative" },
      { runId: RUN, projectRoot: join(ROOT, "missing-root") },
    ];
    for (const input of badInputs) {
      const { spawn, calls } = scripted([]);
      await refuse(verifyOrcaCodexReviewRun(spawn, input, BINARY), "codex_review_run_refused");
      expect(calls.length).toBe(0);
    }
  });

  test("a missing Orca binary refuses with the launch-failed code before any spawn", async () => {
    const absent = scripted([]);
    await refuse(
      verifyOrcaCodexReviewRun(absent.spawn, { runId: RUN, projectRoot: ROOT }, "/nonexistent/orca"),
      "codex_review_launch_failed",
    );
    expect(absent.calls.length).toBe(0);
  });

  test("accepts captured result.runId and the full result.run.id form", async () => {
    const accepted = [
      runShow(),
      { ok: true, result: { run: { id: RUN } } },
    ];
    for (const show of accepted) {
      const { spawn, calls } = scripted([reply(show), reply(workerList([liveWorker()]))]);
      expect(await verifyOrcaCodexReviewRun(spawn, { runId: RUN, projectRoot: ROOT }, BINARY)).toEqual({ runId: RUN, terminal: TERMINAL });
      expect(calls.length).toBe(2);
    }
  });

  test("refuses a closed or mismatched Run before any worker-list spawn", async () => {
    const notFoundStdout = readFileSync(join(import.meta.dir, "fixtures/q195-run-show-not-found.json"), "utf8");
    const notFoundStderr = "error: run_not_found: Run run_000000000000 was not found.";
    const absent: Array<Partial<SpawnResult>> = [
      { stdout: notFoundStdout, status: 1, stderr: notFoundStderr },
      { stdout: notFoundStdout, status: 0, stderr: notFoundStderr },
    ];
    for (const show of absent) {
      const { spawn, calls } = scripted([show]);
      await refuse(verifyOrcaCodexReviewRun(spawn, { runId: RUN, projectRoot: ROOT }, BINARY), "codex_review_run_refused");
      expect(calls.length).toBe(1);
    }
    const bad: unknown[] = [
      runShow({ result: { runId: "run_ffffffffffff" } }),
      { ok: true, result: { run: { id: "run_ffffffffffff" } } },
      { ok: true, result: {} },
      { ok: true, result: { run: {} } },
      { ok: true, result: { runId: 123 } },
      { ok: true, result: { run: { id: 123 } } },
      { ok: true, result: { run: ROOT } },
      { ok: true, result: { runId: RUN, run: { id: "run_ffffffffffff" } } },
    ];
    for (const show of bad) {
      const { spawn, calls } = scripted([reply(show)]);
      await refuse(verifyOrcaCodexReviewRun(spawn, { runId: RUN, projectRoot: ROOT }, BINARY), "codex_review_run_refused");
      expect(calls.length).toBe(1);
    }
  });

  test("a nonzero run-show exit refuses before any worker-list spawn", async () => {
    const { spawn, calls } = scripted([{ ...reply(runShow()), status: 1 }]);
    await refuse(verifyOrcaCodexReviewRun(spawn, { runId: RUN, projectRoot: ROOT }, BINARY), "codex_review_run_refused");
    expect(calls.length).toBe(1);
  });

  test("a malformed dispatchId refuses even in a live matching-worktree row", async () => {
    const bad: unknown[] = [
      "", "bad", DISPATCH.toUpperCase(), "task_f2aaf3beaf61",
      "ctx_f2aaf3beaf6", "ctx_f2aaf3beaf6111", 123, null,
    ];
    for (const dispatchId of bad) {
      const { spawn, calls } = scripted([reply(runShow()), reply(workerList([liveWorker({ dispatchId })]))]);
      await refuse(verifyOrcaCodexReviewRun(spawn, { runId: RUN, projectRoot: ROOT }, BINARY), "codex_review_run_refused");
      expect(calls.length).toBe(2);
    }
  });

  test("a malformed taskId refuses even in a live matching-worktree row", async () => {
    const bad: unknown[] = [
      "", "task_4a1b2062350", "ctx_4a1b20623503", TASK.toUpperCase(), 123, null,
    ];
    for (const taskId of bad) {
      const { spawn, calls } = scripted([reply(runShow()), reply(workerList([liveWorker({ taskId })]))]);
      await refuse(verifyOrcaCodexReviewRun(spawn, { runId: RUN, projectRoot: ROOT }, BINARY), "codex_review_run_refused");
      expect(calls.length).toBe(2);
    }
  });

  test("a non-live row with a malformed id refuses beside a valid live row", async () => {
    for (const worker of [
      liveWorker({ dispatchId: "bad", liveness: "exited" }),
      liveWorker({ taskId: "bad", liveness: "exited" }),
    ]) {
      const { spawn } = scripted([reply(runShow()), reply(workerList([liveWorker(), worker]))]);
      await refuse(verifyOrcaCodexReviewRun(spawn, { runId: RUN, projectRoot: ROOT }, BINARY), "codex_review_run_refused");
    }
  });

  test("valid captured dispatch and task forms remain accepted", async () => {
    const { spawn } = scripted([reply(runShow()), reply(workerList([liveWorker(), otherWorker()]))]);
    expect(await verifyOrcaCodexReviewRun(spawn, { runId: RUN, projectRoot: ROOT }, BINARY)).toEqual({ runId: RUN, terminal: TERMINAL });
  });
});

describe("Q195 U4 S13: fixed worker-start", () => {
  test("argv is exact with one --spec value and no forbidden flags", () => {
    const argv = buildOrcaCodexReviewStartArgv(BINARY, START);
    expect(argv).toEqual([
      BINARY, "orchestration", "worker-start", "--worktree", `path:${ROOT}`,
      "--agent", "codex", "--run", RUN, "--from", TERMINAL, "--task-title", `Q195 Codex review ${HEAD.slice(0, 7)}`,
      "--spec", BRIEF, "--model", "gpt-6.2-sol", "--effort", "low", "--json",
    ]);
    expect(argv.filter((item) => item === "--spec")).toHaveLength(1);
    expect(argv[argv.indexOf("--spec") + 1]).toBe(BRIEF);
    for (const flag of ["--terminal", "--spec-file"]) expect(argv).not.toContain(flag);
    expect(buildOrcaCodexReviewStartArgv(BINARY, { ...START, effortFlags: [] })).not.toContain("--model");
  });

  test("a well-formed receipt is returned once with fixed spawn options", async () => {
    const { spawn, calls } = scripted([reply(receipt())]);
    expect(await startOrcaCodexReview(spawn, START, BINARY)).toEqual({ dispatchId: DISPATCH, taskId: TASK, runId: RUN });
    expect(calls.length).toBe(1);
    expect(calls[0]!.argv).toEqual(buildOrcaCodexReviewStartArgv(BINARY, START));
    expect(calls[0]!.opts).toMatchObject({ timeoutMs: 120_000, maxOutputBytes: 64 * 1024 });
  });

  test("failed commands, malformed receipts and different Runs refuse with no retry", async () => {
    const bad: Array<Partial<SpawnResult> | Error> = [
      new Error("spawn failed"), { status: 1 },
      { outputTruncated: true }, { stdoutLossy: true }, { stdout: "not json" },
      reply({ ok: true }), reply(receipt({ ok: false })),
      reply(receipt({ result: { runId: "run_ffffffffffff" } })),
      reply(receipt({ result: { runId: "RUN" } })),
      reply(receipt({ result: { dispatchId: undefined } })),
      reply(receipt({ result: { dispatchId: "bad" } })),
      reply(receipt({ result: { taskId: undefined } })),
      reply(receipt({ result: { state: "pending" } })),
      reply(receipt({ result: { agent: "opencode" } })),
      reply(receipt({ result: { workspace: undefined } })),
      reply(receipt({ result: { workspace: `${UUID}::${OTHER_ROOT}` } })),
      reply(receipt({ result: { workspace: OTHER_ROOT } })),
      reply(receipt({ result: { workspace: 123 } })),
    ];
    for (const response of bad) {
      const { spawn, calls } = scripted([response]);
      await refuse(startOrcaCodexReview(spawn, START, BINARY), "codex_review_launch_failed");
      expect(calls.length).toBe(1);
    }
  });

  test("a launch timeout message is exactly the code with no invented dispatch ID", async () => {
    const { spawn, calls } = scripted([{ timedOut: true }]);
    try {
      await startOrcaCodexReview(spawn, START, BINARY);
    } catch (error) {
      expect(error).toBeInstanceOf(CodexReviewError);
      expect((error as { code?: unknown }).code).toBe("codex_review_timed_out");
      expect((error as Error).message).toBe("codex_review_timed_out");
      expect((error as Error).message).not.toContain(DISPATCH);
      expect(calls.length).toBe(1);
      return;
    }
    throw new Error("expected codex_review_timed_out");
  });

  test("invalid inputs and an absent binary refuse before any spawn", async () => {
    const badInputs: unknown[] = [
      { ...START, runId: "run_xyz" }, { ...START, headCommit: "abc" },
      { ...START, fromTerminal: undefined }, { ...START, fromTerminal: "--json" },
      { ...START, brief: "" }, { ...START, brief: "x".repeat(65537) },
      { ...START, brief: "a\u0000b" },
      { ...START, effortFlags: ["--model", "gpt-6.2-sol"] },
      { ...START, effortFlags: ["--model", "x", "--effort", "medium"] },
      { ...START, effortFlags: ["--model", "-bad", "--effort", "low"] },
      { ...START, projectRoot: "relative/path" }, { ...START, projectRoot: `${ROOT}\u0000` },
    ];
    for (const input of badInputs) {
      const { spawn, calls } = scripted([]);
      await refuse(startOrcaCodexReview(spawn, input as never, BINARY), "codex_review_launch_failed");
      expect(calls.length).toBe(0);
    }
    const absent = scripted([]);
    await refuse(startOrcaCodexReview(absent.spawn, START, "/nonexistent/orca"), "codex_review_launch_failed");
    expect(absent.calls.length).toBe(0);
  });
});

describe("Q195 U4 S14: bound settlement", () => {
  test("a settled dispatch and its bound worker_done return the raw report", async () => {
    const { spawn, calls } = scripted([reply(settled()), reply(inbox([workerDone()]))]);
    const result = await readOrcaCodexReviewSettlement(spawn, BOUND, BINARY);
    expect(result.settlement).toEqual({ ...BOUND, state: "succeeded" });
    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]).toMatchObject({ messageId: "msg_5d027fe02e02", outcome: "succeeded" });
    expect(result.reports[0]!.body).toBe(BOUND_BODY);
    expect(result.reports[0]!.body.length).toBeGreaterThan(64 * 1024);
    expect(calls.map((call) => call.argv)).toEqual([
      [BINARY, "orchestration", "worker-show", "--dispatch", DISPATCH, "--json"],
      [BINARY, "orchestration", "inbox", "--run", RUN, "--full", "--json"],
    ]);
  });

  test("wrong dispatch, task, Run and non-worker_done messages cannot settle", async () => {
    const wrong: unknown[] = [
      workerDone({ payload: JSON.stringify({ taskId: TASK, dispatchId: "ctx_ffffffffffff", outcome: "succeeded" }) }),
      workerDone({ payload: JSON.stringify({ taskId: "task_ffffffffffff", dispatchId: DISPATCH, outcome: "succeeded" }) }),
      workerDone({ run_id: "run_ffffffffffff", to_handle: "run:run_ffffffffffff" }),
      { ...workerDone(), type: "escalation" },
    ];
    for (const message of wrong) {
      const { spawn, calls } = scripted([reply(settled()), reply(inbox([message]))]);
      await refuse(readOrcaCodexReviewSettlement(spawn, BOUND, BINARY), "codex_review_verdict_invalid", DISPATCH);
      expect(calls.length).toBe(2);
    }
    const empty = scripted([reply(settled()), reply(inbox([]))]);
    await refuse(readOrcaCodexReviewSettlement(empty.spawn, BOUND, BINARY), "codex_review_verdict_invalid", DISPATCH);
    const mixed = scripted([reply(settled()), reply(inbox([...wrong, workerDone()]))]);
    expect((await readOrcaCodexReviewSettlement(mixed.spawn, BOUND, BINARY)).reports).toHaveLength(1);
  });

  test("a bound report whose outcome contradicts the settled state refuses", async () => {
    for (const outcome of ["failed", "blocked"] as const) {
      const message = workerDone({ payload: JSON.stringify({ taskId: TASK, dispatchId: DISPATCH, outcome }) });
      const { spawn, calls } = scripted([reply(settled()), reply(inbox([message]))]);
      await refuse(readOrcaCodexReviewSettlement(spawn, BOUND, BINARY), "codex_review_verdict_invalid", DISPATCH);
      expect(calls.length).toBe(2);
    }
  });

  test("two bound worker_done reports for the same dispatch refuse settlement", async () => {
    const twoReports = [workerDone(), workerDone({ id: "msg_6b138ea0f113" })];
    const { spawn, calls } = scripted([reply(settled()), reply(inbox(twoReports))]);
    await refuse(readOrcaCodexReviewSettlement(spawn, BOUND, BINARY), "codex_review_verdict_invalid", DISPATCH);
    expect(calls.length).toBe(2);
  });

  test("settle and inbox shape drift fails closed without raw output", async () => {
    const badSettle: unknown[] = [
      settled({ ok: false }), settled({ result: { state: "failed" } }),
      settled({ result: { stage: "open" } }), settled({ result: { dispatchId: "ctx_ffffffffffff" } }),
      settled({ result: { taskId: "task_ffffffffffff" } }), settled({ result: { runId: "run_ffffffffffff" } }),
      without(settled(), "result"),
    ];
    for (const shape of badSettle) {
      const { spawn } = scripted([reply(shape)]);
      await refuse(readOrcaCodexReviewSettlement(spawn, BOUND, BINARY), "codex_review_verdict_invalid", DISPATCH);
    }
    const badInbox: unknown[] = [
      inbox([without(workerDone(), "body")]),
      inbox([workerDone({ payload: "not json" })]),
      inbox([workerDone({ payload: JSON.stringify({ taskId: TASK, dispatchId: DISPATCH, outcome: "unknown" }) })]),
      inbox([workerDone({ payload: JSON.stringify({ taskId: TASK, dispatchId: DISPATCH }) })]),
      inboxWithCount([workerDone()], 2),
      inboxWithCount([workerDone()], "1"),
      { ok: true, result: { messages: [], count: 0 } },
      { ...inbox([]), ok: false }, { ...inbox([]), result: { messages: "no" } },
    ];
    for (const shape of badInbox) {
      const { spawn } = scripted([reply(settled()), reply(shape)]);
      await refuse(readOrcaCodexReviewSettlement(spawn, BOUND, BINARY), "codex_review_verdict_invalid", DISPATCH);
    }
    const failed = scripted([reply(settled()), { status: 1, stderr: "secret raw output" }]);
    await refuse(readOrcaCodexReviewSettlement(failed.spawn, BOUND, BINARY), "codex_review_verdict_invalid", DISPATCH);
  });

  test("pure parsers accept captured shapes and builders are exact", () => {
    expect(parseOrcaCodexReviewStartReceipt(JSON.stringify(receipt()), RUN, ROOT)).toEqual({
      dispatchId: DISPATCH, taskId: TASK, runId: RUN,
    });
    expect(parseOrcaCodexReviewInbox(JSON.stringify(inbox([workerDone()])), BOUND, "succeeded")).toHaveLength(1);
    expect(buildOrcaCodexReviewRunShowArgv(BINARY, RUN)).toEqual([BINARY, "orchestration", "run-show", "--id", RUN, "--json"]);
    expect(buildOrcaCodexReviewWorkerListArgv(BINARY, RUN)).toEqual([BINARY, "orchestration", "worker-list", "--run", RUN, "--json"]);
    expect(buildOrcaCodexReviewWorkerListArgv(BINARY, RUN, CURSOR)).toEqual([BINARY, "orchestration", "worker-list", "--run", RUN, "--cursor", CURSOR, "--json"]);
    expect(buildOrcaCodexReviewSettleArgv(BINARY, DISPATCH)).toEqual([BINARY, "orchestration", "worker-show", "--dispatch", DISPATCH, "--json"]);
    expect(buildOrcaCodexReviewInboxArgv(BINARY, RUN)).toEqual([BINARY, "orchestration", "inbox", "--run", RUN, "--full", "--json"]);
  });
});
