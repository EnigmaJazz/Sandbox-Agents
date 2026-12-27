/**
 * Graceful pool queue tests (Feature 2): pool-exhausted ensureWorker requests
 * park FIFO instead of dying, releaseWorker drains them, timeouts reject with
 * queued_timed_out, non-queueable refusals still throw immediately, the queue
 * is capped, double-parks share one entry, and socket close cancels parked
 * entries.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guestProcessReply } from "./helpers/guest-processes.ts";
import { defaultConfig } from "../src/config.ts";
import { PolicyError } from "../src/policy.ts";
import { PendingQueue } from "../src/queue.ts";
import {
  buildEnsureWorkerOp,
  releaseWorker,
  type OpContext,
} from "../src/service.ts";
import { SessionStore } from "../src/state.ts";
import { BrokerServer } from "../src/server.ts";
import type { BrokerRequestEnvelope, SessionRecord } from "../src/types.ts";

const GiB = 1024 * 1024 * 1024;
const tmpDirs: string[] = [];

afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

/** Temp dir pair (stateDir + a git-looking project dir) registered for cleanup. */
function makeDirs(tag: string): { stateDir: string; projDir: string } {
  const stateDir = mkdtempSync(join(tmpdir(), `broker-${tag}-state-`));
  const projDir = mkdtempSync(join(tmpdir(), `broker-${tag}-proj-`));
  mkdirSync(join(projDir, ".git"));
  tmpDirs.push(stateDir, projDir);
  return { stateDir, projDir };
}

interface Harness {
  ctx: OpContext;
  created: string[];
  projDir: string;
  ensureWorker: (sessionID: string) => Promise<unknown>;
}

function makeHarness(
  overrides: { queueTimeoutMs?: number; queueMaxLength?: number } = {},
): Harness {
  const { stateDir, projDir } = makeDirs("queue");
  const created: string[] = [];
  const config = defaultConfig({
    stateDir,
    projects: [{ id: "repo", path: projDir }],
    queueTimeoutMs: overrides.queueTimeoutMs ?? 600_000,
    queueMaxLength: overrides.queueMaxLength ?? 32,
  });
  const store = new SessionStore(stateDir);
  const ok = (stdout = "") => ({
    status: 0,
    stdout,
    stderr: "",
    timedOut: false,
  });
  // The removal proof is MODELLED, not bypassed: one stable 40-hex identity is
  // both the worker HEAD and the host-side exported commit, so a clean worker
  // whose export is durable is provably releasable.
  const PROOF = "a".repeat(40);
  const ctx = {
    config,
    store,
    adapter: {
      workerNameFor: (id: string) => `worker-${id}`,
      createWorker: async (spec: { name: string }) => {
        created.push(spec.name);
      },
      copyIn: async () => undefined,
      exec: async (_worker: string, argv: string[] = []) =>
        argv[0] === "git" && argv[1] === "rev-parse" ? ok(`${PROOF}\n`) : guestProcessReply(argv) ?? ok(),
      stop: async () => undefined,
      remove: async () => undefined,
    },
    budget: {
      perWorkerCpu: 2,
      perWorkerMemBytes: 2 * GiB,
      maxAggregateCpu: 8,
      maxAggregateMemBytes: 8 * GiB,
      maxWorkers: 4,
      hostReservedCpu: 4,
      hostReservedMemBytes: 8 * GiB,
    },
    resources: { cpuCount: 16, totalMemBytes: 32 * GiB },
    pool: { allocations: [] },
    queue: new PendingQueue(),
    hostRead: { has: () => false, execute: async () => ({}) },
    logger: {},
    git: {
      runnerMode: "planned" as const,
      spawn: async (argv: string[]) => {
        if (argv.includes("rev-parse")) return ok(`${PROOF}\n`);
        if (argv.includes("write-tree")) return ok("treehash\n");
        if (argv.includes("commit-tree")) return ok("commithash\n");
        if (argv.includes("bundle")) {
          // runSnapshot chmods the bundle after `git bundle create` — the
          // fake must actually materialize the file (argv: [... create, path, ref]).
          const target = argv[argv.length - 2] ?? "";
          writeFileSync(target, "fake bundle");
          return ok();
        }
        return ok();
      },
    },
  } as unknown as OpContext;

  // Fill the pool to maxWorkers so ensureWorker parks. Allocations are keyed
  // by sessionID (Tier 2 item 15): releaseWorker frees exactly the victim's
  // own slot, never a value-matched neighbour.
  ctx.pool.allocations = ["victim", "x", "y", "z"].map((sessionID) => ({
    cpu: 2,
    memBytes: 2 * GiB,
    sessionID,
  }));

  const ensureWorker = (sessionID: string) =>
    buildEnsureWorkerOp(ctx)({
      version: 1,
      id: `req-${sessionID}`,
      operation: "ensureWorker",
      sessionID,
      agent: "test",
      payload: { projectDir: projDir },
    } as BrokerRequestEnvelope);

  return { ctx, created, projDir, ensureWorker };
}

function makeReuseHarness(sessionID: string) {
  const harness = makeHarness();
  const pinned = "a".repeat(40);
  const head = "b".repeat(40);
  const tree = "c".repeat(40);
  const driftedTree = "d".repeat(40);
  harness.ctx.git.spawn = async (argv: string[]) => {
    const ok = (stdout = "") => ({ status: 0, stdout, stderr: "", timedOut: false });
    if (argv[0] === "git" && argv[1] === "rev-parse") {
      if (argv[3]?.startsWith("refs/opencode-sandbox/baseline/")) return ok(`${pinned}\n`);
      if (argv[3]?.startsWith("refs/opencode-sandbox/result/")) return ok(`${"e".repeat(40)}\n`);
      if (argv[3] === `${pinned}^{tree}`) return ok(`${tree}\n`);
      if (argv[3] === `${pinned}^`) return ok(`${head}\n`);
      if (argv[3] === "HEAD") return ok(`${head}\n`);
      if (argv[3]?.endsWith("^{commit}")) return ok(`${argv[3].startsWith("refs/") || argv[3] === `${pinned}^{commit}` ? pinned : "e".repeat(40)}\n`);
    }
    if (argv[0] === "git" && argv[1] === "write-tree") return ok(`${driftedTree}\n`);
    if (argv[0] === "git" && argv[1] === "log") return ok(`opencode-sandbox baseline for ${sessionID}\n`);
    return ok();
  };
  harness.ctx.store.touch(sessionID, {
    projectID: "repo",
    state: "SANDBOX_ACTIVE",
    workerName: `worker-${sessionID}`,
    workerState: "ACTIVE",
    baselineRef: `refs/opencode-sandbox/baseline/${sessionID}`,
  });
  return { ...harness, pinned, head, tree };
}

function reuseRequest(
  ctx: OpContext,
  projDir: string,
  sessionID: string,
  snapshot?: unknown,
): Promise<unknown> {
  const payload = { projectDir: projDir, ...(snapshot === undefined ? {} : { snapshot }) };
  return buildEnsureWorkerOp(ctx)({
    version: 1,
    id: `reuse-${sessionID}`,
    operation: "ensureWorker",
    sessionID,
    payload,
  } as BrokerRequestEnvelope);
}

test("existing worker reuse without a snapshot ignores host worktree drift and returns its snapshot identity", async () => {
  const sessionID = "reuse-drift";
  const { ctx, projDir, pinned, head, tree } = makeReuseHarness(sessionID);

  const result = await reuseRequest(ctx, projDir, sessionID) as {
    worker: string;
    reused: boolean;
    snapshot?: { commit: string; tree: string; source: string; headSha: string };
  };

  expect(result.worker).toBe(`worker-${sessionID}`);
  expect(result.reused).toBe(true);
  expect(result.snapshot).toEqual({ commit: pinned, tree, source: "worktree", headSha: head });
});

test("existing worker reuse refuses an explicitly selected commit that differs from its snapshot", async () => {
  const sessionID = "reuse-mismatch";
  const { ctx, projDir } = makeReuseHarness(sessionID);

  for (const snapshot of [
    { commit: "f".repeat(40) },
    { resultRef: "refs/opencode-sandbox/result/other" },
  ]) {
    await expect(reuseRequest(ctx, projDir, sessionID, snapshot)).rejects.toThrow(
      "snapshot differs from the existing worker snapshot",
    );
  }
});

test("existing worker reuse accepts an explicitly selected matching commit", async () => {
  const sessionID = "reuse-match";
  const { ctx, projDir, pinned } = makeReuseHarness(sessionID);

  const result = await reuseRequest(ctx, projDir, sessionID, { commit: pinned }) as {
    reused: boolean;
    snapshot?: { commit: string };
  };

  expect(result.reused).toBe(true);
  expect(result.snapshot?.commit).toBe(pinned);
});

function victimRecord(name: string): SessionRecord {
  return {
    sessionID: name,
    state: "SANDBOX_ACTIVE",
    workerName: `worker-${name}`,
    workerState: "ACTIVE",
    resources: { cpu: 2, memBytes: 2 * GiB },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

// pool full → ensureWorker parks the request (pending) and resolves only after drain → real worker
test("pool full → ensureWorker parks; releaseWorker drains → worker created", async () => {
  const h = makeHarness();
  const parked = h.ensureWorker("s1");
  await new Promise((r) => setTimeout(r, 10));
  expect(h.ctx.queue.length).toBe(1);
  expect(h.ctx.queue.head()?.position).toBe(1);
  await releaseWorker(h.ctx, victimRecord("victim"));
  const result = (await parked) as any;
  expect(result.worker).toBe("worker-s1");
  expect(result.queued).toBe(true);
  expect(result.queuePosition).toBe(1);
  expect(h.created).toEqual(["worker-s1"]);
  expect(h.ctx.queue.length).toBe(0);
});

// FIFO: parked sessions are admitted in queue order
test("FIFO: parked sessions are admitted in queue order", async () => {
  const h = makeHarness();
  const pa = h.ensureWorker("a");
  const pb = h.ensureWorker("b");
  await new Promise((r) => setTimeout(r, 10));
  expect(h.ctx.queue.length).toBe(2);
  expect(h.ctx.queue.find("a")?.position).toBe(1);
  expect(h.ctx.queue.find("b")?.position).toBe(2);
  await releaseWorker(h.ctx, victimRecord("x"));
  const ra = (await pa) as any;
  expect(ra.worker).toBe("worker-a");
  expect(h.created).toEqual(["worker-a"]);
  await releaseWorker(h.ctx, victimRecord("y"));
  const rb = (await pb) as any;
  expect(rb.worker).toBe("worker-b");
  expect(h.created).toEqual(["worker-a", "worker-b"]);
});

// timeout — parked pending rejects with queued_timed_out after queueTimeoutMs
test("timeout rejects with queued_timed_out and removes the entry", async () => {
  const h = makeHarness({ queueTimeoutMs: 50 });
  const parked = h.ensureWorker("s1");
  await new Promise((r) => setTimeout(r, 10));
  expect(h.ctx.queue.length).toBe(1);
  await expect(parked).rejects.toThrow(/timed out/);
  expect(h.ctx.queue.length).toBe(0);
});

test("non-queueable refusals (invalid request) still throw immediately", async () => {
  const h = makeHarness();
  h.ctx.budget.perWorkerCpu = 0; // checkAdmission → "invalid resource request", queueable=false

  await expect(h.ensureWorker("s1")).rejects.toThrow(PolicyError);
  await expect(h.ensureWorker("s1")).rejects.toThrow(
    /invalid resource request/,
  );
  expect(h.ctx.queue.length).toBe(0);
});

// double-park — same session shares the SAME pending promise
test("same session double-park shares a single queue entry", async () => {
  const h = makeHarness();
  const p1 = h.ensureWorker("dup");
  await new Promise((r) => setTimeout(r, 5));
  const p2 = h.ensureWorker("dup");
  await new Promise((r) => setTimeout(r, 5));
  expect(h.ctx.queue.length).toBe(1);
  // Both calls share the same underlying pending promise (async wrapper creates distinct outer promises that resolve identically)
  const entry = h.ctx.queue.find("dup")!;
  expect(entry.pending).toBeDefined();
  await releaseWorker(h.ctx, victimRecord("x"));
  const [r1, r2] = await Promise.all([p1, p2]);
  expect(r1).toEqual(r2);
  expect((r1 as any).worker).toBe("worker-dup");
  expect(h.created).toEqual(["worker-dup"]);
  expect(h.ctx.queue.length).toBe(0);
});

test("queue cap: beyond queueMaxLength ensureWorker fails immediately", async () => {
  const h = makeHarness({ queueMaxLength: 2 });
  const p1 = h.ensureWorker("q1");
  const p2 = h.ensureWorker("q2");
  p1.catch(() => {});
  p2.catch(() => {});
  await new Promise((r) => setTimeout(r, 10));
  expect(h.ctx.queue.length).toBe(2);

  await expect(h.ensureWorker("q3")).rejects.toThrow(/queue full/);
  expect(h.ctx.queue.length).toBe(2);
  // cleanup parked entries to avoid leaking timers into other tests
  h.ctx.queue.cancel("q1", "test cleanup");
  h.ctx.queue.cancel("q2", "test cleanup");
});

// disconnect — cancel removes it and rejects pending
test("disconnect cleanup removes the parked entry and rejects it", async () => {
  const h = makeHarness();
  const parked = h.ensureWorker("d1");
  parked.catch(() => {});
  await new Promise((r) => setTimeout(r, 10));
  expect(h.ctx.queue.length).toBe(1);
  h.ctx.queue.cancel("d1", "client disconnected");
  expect(h.ctx.queue.length).toBe(0);
  await expect(parked).rejects.toThrow(/client disconnected/);
});

test("server socket close cancels queued entries for that socket's sessions", async () => {
  const { stateDir, projDir } = makeDirs("server");
  const config = defaultConfig({
    stateDir,
    projects: [{ id: "repo", path: projDir }],
  });
  const server = new BrokerServer(config);
  const inner = server as unknown as {
    ctx: OpContext;
    dispatchLine(socket: object, line: string): Promise<void>;
    onSocketClose(socket: object): void;
  };
  inner.ctx.pool.allocations = Array.from({ length: 4 }, () => ({
    cpu: 2,
    memBytes: 2 * GiB,
  }));
  const socket = { write: () => undefined, close: () => undefined };

  void inner.dispatchLine(
    socket,
    JSON.stringify({
      version: 1,
      id: "r1",
      operation: "ensureWorker",
      sessionID: "net1",
      payload: { projectDir: projDir },
    }),
  );
  await new Promise((r) => setTimeout(r, 10));
  expect(inner.ctx.queue.length).toBe(1);

  inner.onSocketClose(socket);
  expect(inner.ctx.queue.length).toBe(0);
});

test("a close of a different socket for the same session keeps the queued entry", async () => {
  const { stateDir, projDir } = makeDirs("server-status");
  const config = defaultConfig({
    stateDir,
    projects: [{ id: "repo", path: projDir }],
  });
  const server = new BrokerServer(config);
  const inner = server as unknown as {
    ctx: OpContext;
    dispatchLine(socket: object, line: string): Promise<void>;
    onSocketClose(socket: object): void;
  };
  inner.ctx.pool.allocations = Array.from({ length: 4 }, () => ({
    cpu: 2,
    memBytes: 2 * GiB,
  }));
  const socket = { write: () => undefined, close: () => undefined };

  void inner.dispatchLine(
    socket,
    JSON.stringify({
      version: 1,
      id: "r1",
      operation: "ensureWorker",
      sessionID: "net1",
      payload: { projectDir: projDir },
    }),
  );
  await new Promise((r) => setTimeout(r, 10));
  expect(inner.ctx.queue.length).toBe(1);

  // The owner reads the status of the same session on a second connection, which then closes.
  const status = { write: () => undefined, close: () => undefined };
  void inner.dispatchLine(
    status,
    JSON.stringify({ version: 1, id: "r2", operation: "workerStatus", sessionID: "net1", payload: {} }),
  );
  await new Promise((r) => setTimeout(r, 10));
  inner.onSocketClose(status);
  expect(inner.ctx.queue.length).toBe(1);

  inner.onSocketClose(socket);
  expect(inner.ctx.queue.length).toBe(0);
});

test("a reaped RESULT_READY session can re-ensure a fresh worker", async () => {
  const h = makeHarness();
  h.ctx.pool.allocations = []; // free pool for the first ensure
  await h.ensureWorker("rr");
  expect(h.ctx.store.get("rr")!.state).toBe("SANDBOX_ACTIVE");

  h.ctx.store.transition("rr", "SANDBOX_ACTIVE", "RESULT_READY", {
    resultRef: "refs/opencode-sandbox/result/rr",
  });

  // Reap it via the idle sweeper. idleMs=0 means "stale as soon as the
  // record is older than 0ms", so give the clock a beat to advance past
  // the RESULT_READY transition timestamp (a same-ms age is not > 0).
  await new Promise((r) => setTimeout(r, 10));
  const { sweepIdle } = await import("../src/reaper.ts");
  const { reaped } = await sweepIdle(h.ctx, 0);
  expect(reaped).toBe(1);
  const reapedRec = h.ctx.store.get("rr")!;
  expect(reapedRec.state).toBe("RESULT_READY");
  expect(reapedRec.workerName).toBeUndefined();
  expect(h.ctx.pool.allocations.length).toBe(0);

  const result = (await h.ensureWorker("rr")) as Record<string, unknown>;
  expect(result.reused).toBe(false);
  expect(result.worker).toBe("worker-rr");
  expect(h.ctx.store.get("rr")!.state).toBe("SANDBOX_ACTIVE");
  expect(h.created).toEqual(["worker-rr", "worker-rr"]); // created, reaped, re-created
});

// T5: pool-occupancy telemetry on park and timeout, and a blocked report that
// names the held sessions instead of a bare "timed out".
test("parkAndWait logs occupancy on wait and timeout; the timeout names the blocked snapshot", async () => {
  const h = makeHarness({ queueTimeoutMs: 50 });
  const logs: Array<Record<string, unknown>> = [];
  Object.assign(h.ctx, {
    logger: {
      log: (entry: Record<string, unknown>) => logs.push(entry),
    },
  });
  // One held session has a record so the report can name a real state and age.
  h.ctx.store.touch("victim", {
    state: "SANDBOX_ACTIVE",
    workerName: "worker-victim",
    workerState: "ACTIVE",
  });
  // Keep the pool blocked: a held active worker with an unexported edit is
  // skipped by the parking pressure pass (T7), so this request really parks and
  // the timeout path is what the assertions below observe.
  h.ctx.adapter.exec = async () => ({
    status: 0,
    stdout: " M src/a.ts\n",
    stderr: "",
    timedOut: false,
  });

  let parkedError: unknown;
  const parked = h.ensureWorker("blocked");
  parked.catch((err) => {
    parkedError = err;
  });
  await new Promise((r) => setTimeout(r, 10));

  const wait = logs.find((entry) => entry.action === "queue_wait");
  expect(wait).toBeDefined();
  expect(wait).toMatchObject({
    sessionID: "blocked",
    operation: "ensureWorker",
    result: "ok",
    queueDepth: 1,
    cap: 4,
  });
  expect((wait!.held as unknown[]).length).toBe(4);

  await new Promise((r) => setTimeout(r, 90));

  const timeout = logs.find((entry) => entry.action === "queue_timeout");
  expect(timeout).toBeDefined();
  expect(timeout).toMatchObject({
    sessionID: "blocked",
    result: "error",
    queueDepth: 1,
  });
  const held = timeout!.held as Array<{
    sessionID: string;
    state: string;
    ageMs: number;
  }>;
  expect(held.map((s) => s.sessionID).sort()).toEqual(["victim", "x", "y", "z"]);
  for (const session of held) {
    expect(typeof session.state).toBe("string");
    expect(typeof session.ageMs).toBe("number");
  }

  const message = String((parkedError as Error).message);
  expect(message).toContain("timed out");
  expect(message).toContain("worker pool is blocked");
  expect(message).toContain("queue depth 1");
  expect(message).toContain("victim (SANDBOX_ACTIVE/ACTIVE");
  for (const sessionID of ["victim", "x", "y", "z"]) {
    expect(message).toContain(sessionID);
  }
  expect(message).toContain("Report blocked to your coordinator");
});

// T7 acceptance: a parking request first gives back a slot that is provably
// safe (a RESULT_READY worker, whose result is already host-side), so it is
// admitted instead of waiting out the queue timeout.
test("pool full + queue empty: parking releases a RESULT_READY worker and admits the request", async () => {
  const h = makeHarness();
  h.ctx.pool.allocations = ["done", "x", "y", "z"].map((sessionID) => ({
    cpu: 2,
    memBytes: 2 * GiB,
    sessionID,
  }));
  h.ctx.store.touch("done", {
    projectID: "repo",
    state: "RESULT_READY",
    workerName: "worker-done",
    workerState: "ACTIVE",
    resultRef: "refs/opencode-sandbox/result/done",
  });
  const logs: Array<Record<string, unknown>> = [];
  Object.assign(h.ctx, {
    logger: { log: (entry: Record<string, unknown>) => logs.push(entry) },
  });
  const removed: string[] = [];
  h.ctx.adapter.remove = async (name: string) => {
    removed.push(name);
  };

  const result = (await h.ensureWorker("waiting")) as Record<string, unknown>;

  expect(result.worker).toBe("worker-waiting");
  // D5: the request is RESERVED and visible before the pressure scan runs, so
  // it is admitted by the FIFO drain that follows the scan - never by a
  // post-scan direct-create shortcut. It therefore reports `queued: true`.
  expect(result.queued).toBe(true);
  expect(result.queuePosition).toBe(1);
  expect(h.ctx.queue.length).toBe(0);
  expect(h.created).toEqual(["worker-waiting"]);
  expect(removed).toEqual(["worker-done"]); // the host-side result's worker went away
  const done = h.ctx.store.get("done")!;
  expect(done.state).toBe("RESULT_READY"); // apply/preview/retain still work
  expect(done.resultRef).toBe("refs/opencode-sandbox/result/done");
  expect(done.workerName).toBeUndefined();
  expect(
    logs.filter((entry) => entry.action === "pressure_occupancy").map((entry) => entry.phase),
  ).toEqual(["before", "after"]);
  expect(logs.find((entry) => entry.action === "pressure_release")).toMatchObject({
    sessionID: "done",
    state: "RESULT_READY",
  });
});
