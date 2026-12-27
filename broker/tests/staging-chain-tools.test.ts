/**
 * Staging chain tools (docs/specs/chain-tools-spec.md): a writer that has no worker yet is put on a chain
 * as `chainPending`; the broker derives its snapshot when the worker is created and binds it to the stage.
 *
 * Real git repositories under the OS tmpdir and a directory-backed fake adapter, as in
 * staging-stage-rework.test.ts. No real backend is ever started.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { guestProcessReply } from "./helpers/guest-processes.ts";
import { spawnArgv } from "../src/msb.ts";
import { BrokerServer } from "../src/server.ts";
import { bindSessionAgent, buildApplyResultOp, buildEnsureWorkerOp, buildKeepResultOp, buildPrepareResultOp, buildToolAdmissionOp, type OpContext } from "../src/service.ts";
import { reapOnDisconnect, releaseUnderPressure, sweepIdle, sweepUnfinished } from "../src/reaper.ts";
import { chainAttach, chainCreate, chainStatus } from "../src/staging-chain.ts";
import type { BrokerRequestEnvelope, SessionRecord } from "../src/types.ts";

const GiB = 1024 ** 3;
const ORCH = "gentle-orchestrator";
const REVIEWER = "stage-review";
const ROUTER = "gate-router";
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }).trim();

interface Env {
  ctx: OpContext;
  repo: string;
  other: string;
  removed: string[];
  hooks: { onCreateWorker?: (name: string) => Promise<void>; onSpawn?: (argv: string[]) => Promise<void>; onExec?: (name: string, argv: string[]) => Promise<void>; stopFails?: boolean; removeFails?: boolean; listed?: string[] };
  dispatch(operation: string, sessionID: string, payload?: unknown): Promise<any>;
  workerDir(sessionID: string): string;
}

function makeRepo(path: string): void {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q", "-b", "main");
  git(path, "config", "user.name", "t");
  git(path, "config", "user.email", "t@local");
  writeFileSync(join(path, "a.txt"), "a\n");
  git(path, "add", "-A");
  git(path, "commit", "-q", "-m", "init");
}

function env(maxWorkers = 16): Env {
  const root = mkdtempSync(join(tmpdir(), "staging-chain-tools-"));
  roots.push(root);
  const repo = join(root, "repo");
  const other = join(root, "other");
  const stateDir = join(root, "state");
  const workers = join(root, "workers");
  for (const d of [stateDir, workers]) mkdirSync(d, { recursive: true });
  makeRepo(repo);
  makeRepo(other);

  const server = new BrokerServer(defaultConfig({
    stateDir,
    projects: [{ id: "repo", path: repo }, { id: "other", path: other }],
    readOnlyAgents: [ORCH, "pm-readonly"],
    stageReviewAgents: [REVIEWER],
    gateRouterAgents: [ROUTER],
  }));
  const internals = server as unknown as { ctx: OpContext; dispatch(req: BrokerRequestEnvelope): Promise<unknown> };
  const ctx = internals.ctx;
  const removed: string[] = [];
  const hooks: Env["hooks"] = {};
  const dirOf = (name: string) => join(workers, name);
  const map = (name: string) => (a: string) => (a.startsWith("/work") ? join(dirOf(name), a.slice("/work".length)) : a);
  Object.assign(ctx, {
    git: {
      runnerMode: "real",
      spawn: async (argv: string[], opts?: unknown) => {
        await hooks.onSpawn?.(argv);
        return spawnArgv(argv, opts as never);
      },
    },
    adapter: {
      workerNameFor: (id: string) => `worker-${id}`,
      createWorker: async (spec: { name: string }) => {
        mkdirSync(dirOf(spec.name), { recursive: true });
        await hooks.onCreateWorker?.(spec.name);
      },
      copyIn: async (name: string, src: string, dest: string) => void copyFileSync(src, map(name)(dest)),
      copyOut: async (name: string, src: string, dest: string) => void copyFileSync(map(name)(src), dest),
      exec: async (name: string, argv: string[], opts?: { env?: Record<string, string>; timeoutMs?: number }) => {
        await hooks.onExec?.(name, argv);
        const reply = guestProcessReply(argv);
        if (reply) return reply;
        const env = opts?.env && Object.fromEntries(Object.entries(opts.env).map(([k, v]) => [k, map(name)(v)]));
        return spawnArgv(argv.map(map(name)), { cwd: dirOf(name), env, timeoutMs: opts?.timeoutMs });
      },
      stop: async () => {
        if (hooks.stopFails) throw new Error("stop failed");
      },
      remove: async (name: string) => {
        if (hooks.removeFails) throw new Error("remove failed");
        removed.push(name);
      },
      listNames: async () => {
        if (!hooks.listed) throw new Error("list failed");
        return new Set(hooks.listed);
      },
    },
    budget: { perWorkerCpu: 2, perWorkerMemBytes: 2 * GiB, maxAggregateCpu: 32, maxAggregateMemBytes: 32 * GiB, maxWorkers, hostReservedCpu: 4, hostReservedMemBytes: 8 * GiB },
    resources: { cpuCount: 16, totalMemBytes: 64 * GiB },
  });
  ctx.store.touch("orch", { agent: ORCH });
  ctx.store.touch("rev", { agent: REVIEWER });
  ctx.store.touch("router", { agent: ROUTER });
  ctx.store.touch("plain", {});
  ctx.store.touch("wrk", { agent: "worker" });
  (ctx as unknown as { stageReviewAssess?: unknown }).stageReviewAssess = async (chainID: string, n: number) => {
    const stage = (await chainStatus(ctx, chainID)).stages.find((candidate) => candidate.n === n);
    return { status: 0, json: { review_due: false }, clonePath: "", result: stage?.result };
  };
  const dispatch = (operation: string, sessionID: string, payload?: unknown) =>
    internals.dispatch({ version: 1, id: `t-${operation}`, operation, sessionID, payload } as BrokerRequestEnvelope) as Promise<any>;
  return { ctx, repo, other, removed, hooks, dispatch, workerDir: (id) => dirOf(`worker-${id}`) };
}

const newChain = (e: Env, lane = "feature") => chainCreate(e.ctx, { projectID: "repo", lane }).id;
const rec = (e: Env, id: string): SessionRecord => e.ctx.store.get(id)!;
const writer = (e: Env, id: string) => void e.ctx.store.touch(id, { agent: "worker" });
const attach = (e: Env, chainID: string, sessionID: string, caller = "orch") => e.dispatch("chainAttach", caller, { chainID, sessionID });
/** ensureWorker exactly as the sandbox plugin sends it: no snapshot. */
const start = (e: Env, sessionID: string, extra: Record<string, unknown> = {}, projectDir = e.repo, agent = "worker") =>
  buildEnsureWorkerOp(e.ctx)({ version: 1, id: `ensure-${sessionID}`, operation: "ensureWorker", sessionID, agent, payload: { projectDir, ...extra } } as BrokerRequestEnvelope) as Promise<any>;
const finish = async (e: Env, sessionID: string, file: string) => {
  writeFileSync(join(e.workerDir(sessionID), file), `${file}\n`);
  await buildPrepareResultOp(e.ctx)({ version: 1, id: "f", operation: "prepareResult", sessionID, payload: {} } as BrokerRequestEnvelope);
};
const allocated = (e: Env) => e.ctx.pool.allocations.map((a) => a.sessionID);
/** Writer attached, started and finished on the next stage. */
async function runStage(e: Env, chainID: string, sessionID: string, file: string): Promise<void> {
  writer(e, sessionID);
  await attach(e, chainID, sessionID);
  await start(e, sessionID);
  await finish(e, sessionID, file);
}
/** An ordinary (unchained) worker put on the chain through the SANDBOX_ACTIVE path, which takes the slot first. */
async function claimStageOne(e: Env, chainID: string, sessionID: string): Promise<void> {
  await start(e, sessionID, { snapshot: { worktree: true } });
  await chainAttach(e.ctx, chainID, sessionID);
}

describe("S1 pending attach", () => {
  test("a bound writer with no worker is recorded as pending and nothing else changes", async () => {
    const e = env();
    const chain = newChain(e);
    writer(e, "w1");
    expect(await attach(e, chain, "w1")).toEqual({ chainID: chain, sessionID: "w1", pending: true });
    expect(rec(e, "w1").chainPending).toEqual({ id: chain });
    expect(rec(e, "w1").state).toBe("HOST_READ_ONLY");
    expect(rec(e, "w1").chain).toBeUndefined();
    expect(allocated(e)).toEqual([]);
  });

  test("refuses unknown, unbound, orchestrator, read-only, reviewer and router targets, and a second pending attach", async () => {
    const e = env();
    const chain = newChain(e);
    await expect(attach(e, chain, "nobody")).rejects.toThrow(/no active session/);
    await expect(attach(e, chain, "plain")).rejects.toThrow(/no active session/);
    e.ctx.store.touch("pmro", { agent: "pm-readonly" });
    for (const target of ["orch", "pmro", "rev", "router"]) {
      await expect(attach(e, chain, target)).rejects.toThrow(/may not hold a worker/);
      expect(rec(e, target).chainPending).toBeUndefined();
    }
    writer(e, "w1");
    await attach(e, chain, "w1");
    await expect(attach(e, newChain(e), "w1")).rejects.toThrow(/pending/);
    expect(rec(e, "w1").chainPending).toEqual({ id: chain });
  });

  test("refuses a session with a worker or a chain, another project, and a chain with no next snapshot", async () => {
    const e = env();
    const chain = newChain(e);
    writer(e, "w1");
    e.ctx.store.touch("w1", { workerName: "left" });
    await expect(attach(e, chain, "w1")).rejects.toThrow(/worker/);
    writer(e, "w2");
    e.ctx.store.touch("w2", { chain: { id: chain, n: 1, baseline: "0".repeat(40) }, state: "FAILED_CLOSED" });
    await expect(attach(e, chain, "w2")).rejects.toThrow(/no active session|already in a chain/);
    writer(e, "w3");
    e.ctx.store.touch("w3", { projectID: "other" });
    await expect(attach(e, chain, "w3")).rejects.toThrow(/project/);
    await claimStageOne(e, chain, "building");
    writer(e, "w4");
    await expect(attach(e, chain, "w4")).rejects.toThrow(/stage 1 is not ready/);
    for (const id of ["w1", "w2", "w3", "w4"]) expect(rec(e, id).chainPending).toBeUndefined();
  });

  test("refuses when the session starts creation while the chain is read", async () => {
    const e = env();
    const chain = newChain(e);
    writer(e, "w1");
    e.hooks.onSpawn = async (argv) => {
      if (argv[1] === "for-each-ref" && rec(e, "w1").state === "HOST_READ_ONLY") e.ctx.store.transition("w1", "HOST_READ_ONLY", "CREATING_SANDBOX");
    };
    await expect(attach(e, chain, "w1")).rejects.toThrow(/no active session/);
    expect(rec(e, "w1").chainPending).toBeUndefined();
  });

  test("the broker operations stay refused for workers, unbound, reviewer and router callers", async () => {
    const e = env();
    const chain = newChain(e);
    writer(e, "w1");
    for (const caller of ["wrk", "plain", "rev", "router", "nobody"]) {
      await expect(e.dispatch("chainCreate", caller, { projectDir: e.repo, lane: "fix" })).rejects.toThrow(/orchestrator|GATE_ROUTER/);
      await expect(attach(e, chain, "w1", caller)).rejects.toThrow(/orchestrator|GATE_ROUTER/);
      await expect(e.dispatch("chainStatus", caller, { chainID: chain })).rejects.toThrow(/orchestrator|GATE_ROUTER/);
    }
    expect(rec(e, "w1").chainPending).toBeUndefined();
  });
});

describe("S2/S3 the broker derives the snapshot and binds at creation", () => {
  test("stage 1, stage 2 and a rebuild after a rejection run through ensureWorker without a snapshot", async () => {
    const e = env();
    const chain = newChain(e);
    writer(e, "w1");
    await attach(e, chain, "w1");
    expect(await start(e, "w1")).toMatchObject({ state: "SANDBOX_ACTIVE", snapshot: { source: "worktree" } });
    expect(rec(e, "w1").chain).toMatchObject({ id: chain, n: 1 });
    expect(rec(e, "w1").chainPending).toBeUndefined();
    await finish(e, "w1", "b.txt");
    const r1 = (await chainStatus(e.ctx, chain)).stages[0]!.result!;

    writer(e, "w2");
    await attach(e, chain, "w2");
    expect(await start(e, "w2")).toMatchObject({ snapshot: { source: "resultRef", commit: r1 } });
    await finish(e, "w2", "c.txt");
    expect(rec(e, "w2").chain).toMatchObject({ n: 2, baseline: r1 });
    const r2 = (await chainStatus(e.ctx, chain)).stages[1]!.result!;

    await e.dispatch("stageApprove", "rev", { chainID: chain, n: 1, result: r1 });
    await e.dispatch("stageReject", "rev", { chainID: chain, n: 2, result: r2, note: "rework" });
    writer(e, "w2b");
    await attach(e, chain, "w2b");
    expect(await start(e, "w2b")).toMatchObject({ snapshot: { source: "commit", commit: r1 } });
    expect(rec(e, "w2b").chain).toMatchObject({ n: 2, attempt: 2, baseline: r1 });
  }, 60_000);

  test("a tip that changed between attach and start is derived at start", async () => {
    const e = env();
    const chain = newChain(e);
    await runStage(e, chain, "w1", "b.txt");
    const r1 = (await chainStatus(e.ctx, chain)).stages[0]!.result!;
    writer(e, "w2");
    await attach(e, chain, "w2");
    await e.dispatch("stageReject", "rev", { chainID: chain, n: 1, result: r1, note: "rework" });
    expect(await start(e, "w2")).toMatchObject({ snapshot: { source: "worktree" } });
    expect(rec(e, "w2").chain).toMatchObject({ n: 1, attempt: 2 });
  }, 60_000);

  test("a chain continues past an approved and an applied tip, from its pinned commit", async () => {
    const e = env();
    const chain = newChain(e);
    await runStage(e, chain, "w1", "b.txt");
    const r1 = (await chainStatus(e.ctx, chain)).stages[0]!.result!;
    writer(e, "w2");
    await attach(e, chain, "w2");
    await e.dispatch("stageApprove", "rev", { chainID: chain, n: 1, result: r1 });
    expect((await chainStatus(e.ctx, chain)).nextSnapshot).toEqual({ commit: r1 });
    expect(await start(e, "w2")).toMatchObject({ snapshot: { source: "commit", commit: r1 } });
    expect(rec(e, "w2").chain).toMatchObject({ n: 2, baseline: r1 });
    await finish(e, "w2", "c.txt");
    const r2 = (await chainStatus(e.ctx, chain)).stages[1]!.result!;
    await e.dispatch("stageApprove", "rev", { chainID: chain, n: 2, result: r2 });
    for (const [n, result] of [[1, r1], [2, r2]] as const) await e.dispatch("stageApply", "rev", { chainID: chain, n, result, confirm: "APPLY" });
    expect((await chainStatus(e.ctx, chain)).stages.map((s) => s.state)).toEqual(["APPLIED", "APPLIED"]);
    writer(e, "w3");
    await attach(e, chain, "w3");
    expect(await start(e, "w3")).toMatchObject({ snapshot: { source: "commit", commit: r2 } });
    expect(rec(e, "w3").chain).toMatchObject({ n: 3, baseline: r2 });
  }, 60_000);

  test("a request snapshot is refused and the session stays pending with no worker", async () => {
    const e = env();
    const chain = newChain(e);
    writer(e, "w1");
    await attach(e, chain, "w1");
    await expect(start(e, "w1", { snapshot: { worktree: true } })).rejects.toThrow(/snapshot/);
    expect(rec(e, "w1").state).toBe("HOST_READ_ONLY");
    expect(rec(e, "w1").chainPending).toEqual({ id: chain });
    expect(allocated(e)).toEqual([]);
  });

  test("no operation of the session and no second attach can run between SANDBOX_ACTIVE and the bind", async () => {
    const e = env();
    const chain = newChain(e);
    const second = newChain(e);
    writer(e, "w1");
    await attach(e, chain, "w1");
    const seen: string[] = [];
    let probed = false;
    e.hooks.onSpawn = async (argv) => {
      const r = e.ctx.store.get("w1")!;
      if (probed || r.state !== "SANDBOX_ACTIVE" || r.chain || !argv.some((a) => a.startsWith("refs/opencode-sandbox/baseline/w1"))) return;
      probed = true;
      for (const attempt of [e.dispatch("exec", "w1", { argv: ["true"] }), e.dispatch("prepareResult", "w1", {}), attach(e, second, "w1")]) {
        seen.push(await attempt.then(() => "ran", (err: Error) => err.message));
      }
    };
    await start(e, "w1");
    expect(seen).toHaveLength(3);
    expect(seen[0]).toMatch(/lifecycle operation \(create\)/);
    expect(seen[1]).toMatch(/lifecycle operation \(create\)/);
    expect(seen[2]).toMatch(/pending/);
    expect(rec(e, "w1").chain).toMatchObject({ id: chain, n: 1 });
  });

  test("a SANDBOX_ACTIVE record left pending (broker stopped before the bind) is never used as an ordinary worker", async () => {
    const e = env();
    const chain = newChain(e);
    writer(e, "w1");
    await start(e, "w1");
    e.ctx.store.touch("w1", { chainPending: { id: chain } });
    await expect(start(e, "w1")).rejects.toThrow(/pending/);
    await expect(e.dispatch("exec", "w1", { argv: ["true"] })).rejects.toThrow(/pending/);
    await expect(e.dispatch("prepareResult", "w1", {})).rejects.toThrow(/pending/);
    await expect(chainAttach(e.ctx, chain, "w1")).rejects.toThrow(/pending/);
    expect(rec(e, "w1").resultRef).toBeUndefined();
  });
});

describe("S4 a pending record left by a broker crash can still be cleaned up", () => {
  async function crashed(e: Env, id: string): Promise<string> {
    const chain = newChain(e);
    writer(e, id);
    await start(e, id);
    e.ctx.store.touch(id, { chainPending: { id: chain } });
    return chain;
  }

  test("the reaper removes the worker and frees the slot, and no unbound worker comes back", async () => {
    const e = env();
    await crashed(e, "w1");
    await new Promise((r) => setTimeout(r, 5));
    await sweepIdle(e.ctx, 0);
    expect(e.removed).toContain("worker-w1");
    expect(allocated(e)).toEqual([]);
    expect(rec(e, "w1")).toMatchObject({ state: "FAILED_CLOSED", workerState: "DESTROYED" });
    expect(rec(e, "w1").chain).toBeUndefined();
    await expect(start(e, "w1")).rejects.toThrow(/FAILED_CLOSED/);
    expect(allocated(e)).toEqual([]);
  });

  test("no cleanup path publishes a result of the unbound worker, and prepare, keep and apply stay refused", async () => {
    const cleanups: Array<(e: Env) => Promise<unknown>> = [
      (e) => sweepIdle(e.ctx, 0),
      (e) => sweepUnfinished(e.ctx, 0),
      (e) => releaseUnderPressure(e.ctx),
      (e) => reapOnDisconnect(e.ctx, "w1", 0),
      (e) => e.dispatch("discardResult", "w1", { confirm: "REJECT" }),
    ];
    for (const cleanup of cleanups) {
      const e = env();
      await crashed(e, "w1");
      writeFileSync(join(e.workerDir("w1"), "x.txt"), "x\n");
      await new Promise((r) => setTimeout(r, 5));
      await cleanup(e);
      expect(rec(e, "w1")).toMatchObject({ state: "FAILED_CLOSED", workerState: "DESTROYED" });
      expect(rec(e, "w1").resultRef).toBeUndefined();
      expect(git(e.repo, "for-each-ref", "refs/opencode-sandbox/result")).toBe("");
      expect(allocated(e)).toEqual([]);
      await expect(e.dispatch("prepareResult", "w1", {})).rejects.toThrow();
      await expect(e.dispatch("keepResult", "w1", { confirm: "KEEP" })).rejects.toThrow();
      await expect(e.dispatch("applyResult", "w1", { confirm: "APPLY" })).rejects.toThrow();
    }
  }, 60_000);

  test("a RESULT_READY record that is still pending is refused by prepare, keep and apply", async () => {
    const e = env();
    const chain = newChain(e);
    e.ctx.store.touch("w1", { agent: "worker", projectID: "repo", state: "RESULT_READY", resultRef: "refs/opencode-sandbox/result/w1", chainPending: { id: chain } });
    await expect(e.dispatch("prepareResult", "w1", {})).rejects.toThrow(/pending/);
    await expect(e.dispatch("keepResult", "w1", { confirm: "KEEP" })).rejects.toThrow(/pending/);
    await expect(e.dispatch("applyResult", "w1", { confirm: "APPLY" })).rejects.toThrow(/pending/);
    expect(rec(e, "w1").state).toBe("RESULT_READY");
  });

  test("a failed removal keeps the worker name and the slot until a sweep removes it", async () => {
    const e = env();
    await crashed(e, "w1");
    await new Promise((r) => setTimeout(r, 5));
    e.hooks.removeFails = true;
    await sweepIdle(e.ctx, 0);
    expect(rec(e, "w1")).toMatchObject({ state: "FAILED_CLOSED", workerName: "worker-w1", workerState: "FAILED" });
    expect(allocated(e)).toEqual(["w1"]);
    e.hooks.removeFails = false;
    await sweepIdle(e.ctx, 0);
    expect(rec(e, "w1").workerName).toBeUndefined();
    expect(allocated(e)).toEqual([]);
  }, 30_000);

  test("discardResult removes the worker and frees the slot", async () => {
    const e = env();
    await crashed(e, "w1");
    await e.dispatch("discardResult", "w1", { confirm: "REJECT" });
    expect(e.removed).toContain("worker-w1");
    expect(allocated(e)).toEqual([]);
  });
});

describe("S4/S6 failures fail closed", () => {
  const assertClosed = async (e: Env, id: string) => {
    expect(rec(e, id).state).toBe("FAILED_CLOSED");
    expect(rec(e, id).workerName).toBeUndefined();
    expect(rec(e, id).chain).toBeUndefined();
    expect(e.removed.filter((n) => n === `worker-${id}`)).toHaveLength(existsSync(e.workerDir(id)) ? 1 : 0); // created => removed once
    expect(allocated(e)).not.toContain(id);
    await expect(start(e, id)).rejects.toThrow(/FAILED_CLOSED/);
  };

  test("a derivation failure creates no worker and releases the slot", async () => {
    const e = env();
    const chain = newChain(e);
    writer(e, "w1");
    await attach(e, chain, "w1");
    await claimStageOne(e, chain, "first");
    await expect(start(e, "w1")).rejects.toThrow(/no next snapshot/);
    expect(existsSync(e.workerDir("w1"))).toBe(false);
    await assertClosed(e, "w1");
    expect(allocated(e)).toEqual(["first"]);
  });

  test("a bind failure after SANDBOX_ACTIVE removes the worker and releases the slot once", async () => {
    const e = env();
    const chain = newChain(e);
    writer(e, "w1");
    await attach(e, chain, "w1");
    e.hooks.onCreateWorker = async (name) => {
      if (name === "worker-w1") await claimStageOne(e, chain, "first");
    };
    await expect(start(e, "w1")).rejects.toThrow(/stage 1 is not ready|claimed/);
    await assertClosed(e, "w1");
    expect(allocated(e)).toEqual(["first"]);
  });

  test("a failed stop does not hide the removal", async () => {
    const e = env();
    const chain = newChain(e);
    writer(e, "w1");
    await attach(e, chain, "w1");
    e.hooks.stopFails = true;
    e.hooks.onCreateWorker = async (name) => {
      if (name === "worker-w1") await claimStageOne(e, chain, "first");
    };
    await expect(start(e, "w1")).rejects.toThrow(/stage 1 is not ready|claimed/);
    await assertClosed(e, "w1");
    expect(allocated(e)).toEqual(["first"]);
  });

  test("an unconfirmed removal keeps the worker name and the slot, before and after the bind, until a sweep removes it", async () => {
    for (const bind of [true, false]) {
      const e = env();
      const chain = newChain(e);
      writer(e, "w1");
      if (bind) await attach(e, chain, "w1");
      e.hooks.onCreateWorker = async (name) => {
        if (name !== "worker-w1") return;
        e.hooks.removeFails = true;
        if (!bind) throw new Error("create failed");
        await claimStageOne(e, chain, "first");
      };
      await expect(start(e, "w1")).rejects.toThrow(bind ? /stage 1 is not ready|claimed/ : /create failed/);
      expect(rec(e, "w1")).toMatchObject({ state: "FAILED_CLOSED", workerName: "worker-w1", workerState: "FAILED" });
      expect(allocated(e)).toContain("w1");
      await expect(start(e, "w1")).rejects.toThrow(/confirmed cleanup/);
      e.hooks.removeFails = false;
      await sweepIdle(e.ctx, 60_000);
      expect(e.removed).toEqual(["worker-w1"]);
      expect(rec(e, "w1")).toMatchObject({ state: "FAILED_CLOSED", workerState: "DESTROYED" });
      expect(rec(e, "w1").workerName).toBeUndefined();
      expect(allocated(e)).not.toContain("w1");
    }
  }, 30_000);

  test("a cleanup retry frees the slot when the worker is gone from the exact sandbox list, and only then", async () => {
    const e = env();
    e.hooks.removeFails = true;
    e.hooks.onCreateWorker = async () => {
      throw new Error("create failed");
    };
    await expect(start(e, "w1")).rejects.toThrow(/create failed/);
    expect(allocated(e)).toEqual(["w1"]); // the list is unreadable
    e.hooks.listed = ["worker-w1"];
    await sweepIdle(e.ctx, 60_000);
    expect(allocated(e)).toEqual(["w1"]);
    e.hooks.listed = ["worker-other"];
    await sweepIdle(e.ctx, 60_000);
    expect(rec(e, "w1").workerName).toBeUndefined();
    expect(allocated(e)).toEqual([]);
  }, 30_000);

  /** A broker that started on the same state directory; its slots are read after the start. */
  const restartedBroker = async (e: ReturnType<typeof env>) => {
    const server = new BrokerServer({ ...e.ctx.config, socketPath: join(e.ctx.config.stateDir, "restart.sock") });
    await server.start();
    server.shutdown();
    return server as unknown as { ctx: OpContext };
  };

  test("a broker restart keeps the slot of each worker that is not confirmed removed, and of no other record", async () => {
    const e = env();
    e.ctx.store.touch("failed", { state: "FAILED_CLOSED", workerName: "worker-failed", workerState: "FAILED" });
    e.ctx.store.touch("unbound", { state: "SANDBOX_ACTIVE", workerName: "worker-unbound", workerState: "ACTIVE", chainPending: { id: "c" } });
    e.ctx.store.touch("ordinary", { state: "APPLY_PENDING", workerName: "worker-ordinary", workerState: "ACTIVE" });
    e.ctx.store.touch("closed", { state: "FAILED_CLOSED", workerState: "DESTROYED" });
    const restarted = await restartedBroker(e);
    expect(restarted.ctx.pool.allocations.map((a) => a.sessionID).sort()).toEqual(["failed", "ordinary", "unbound"]);
    expect(restarted.ctx.pool.allocations.every((a) => !a.reserved)).toBe(true);
  });

  test("an unreadable record holds one slot after a restart and does not drop the slots of the other records", async () => {
    const e = env();
    for (const id of ["a-failed", "z-failed"]) {
      e.ctx.store.touch(id, { state: "FAILED_CLOSED", workerName: `worker-${id}`, workerState: "FAILED" });
    }
    writeFileSync(join(e.ctx.config.stateDir, "sessions", "m-corrupt.json"), "{");
    const restarted = await restartedBroker(e);
    expect(restarted.ctx.pool.allocations.map((a) => a.sessionID).sort()).toEqual(["a-failed", "m-corrupt", "z-failed"]);
  });

  test("an unreadable record does not stop the sweeps from freeing the workers of the other records", async () => {
    const e = env();
    const removals = ["worker-a-failed", "worker-z-failed"];
    for (const id of ["a-failed", "z-failed"]) {
      e.ctx.store.touch(id, { state: "FAILED_CLOSED", workerName: `worker-${id}`, workerState: "FAILED" });
      e.ctx.pool.allocations.push({ cpu: 2, memBytes: 2 * GiB, sessionID: id });
    }
    await start(e, "w1");
    e.ctx.store.touch("w1", { chainPending: { id: "c" } });
    writeFileSync(join(e.ctx.config.stateDir, "sessions", "m-corrupt.json"), "{");
    const logs: string[] = [];
    await sweepIdle(e.ctx, 60_000, (entry) => void logs.push(`${entry.sessionID}:${entry.action}`));
    expect(e.removed.sort()).toEqual(removals);
    expect(logs).toContain("m-corrupt:error");
    await releaseUnderPressure(e.ctx);
    expect(rec(e, "w1").state).toBe("FAILED_CLOSED");
    expect(allocated(e)).toEqual([]);
    await start(e, "w2");
    e.ctx.store.touch("w2", { chainPending: { id: "c" } });
    await new Promise((r) => setTimeout(r, 5));
    await sweepUnfinished(e.ctx, 0);
    expect(rec(e, "w2").state).toBe("FAILED_CLOSED");
    expect(allocated(e)).toEqual([]);
  });

  test("a creation that failed before the VM existed does not hold a slot", async () => {
    const e = env();
    e.hooks.removeFails = true;
    e.hooks.listed = ["worker-other"];
    e.hooks.onCreateWorker = async () => {
      throw new Error("create failed");
    };
    await expect(start(e, "w1")).rejects.toThrow(/create failed/);
    expect(rec(e, "w1").workerName).toBeUndefined();
    expect(allocated(e)).toEqual([]);
  });

  test("a project that differs from the chain's is refused at creation", async () => {
    const e = env();
    const chain = newChain(e);
    writer(e, "w1");
    await attach(e, chain, "w1");
    await expect(start(e, "w1", {}, e.other)).rejects.toThrow(/project/);
    await assertClosed(e, "w1");
  });

  test("of two pending sessions on one chain the first bind wins, one after the other or in parallel", async () => {
    for (const parallel of [false, true]) {
      const e = env();
      const chain = newChain(e);
      writer(e, "w1");
      writer(e, "w2");
      await attach(e, chain, "w1");
      await attach(e, chain, "w2");
      const results = parallel
        ? await Promise.allSettled([start(e, "w1"), start(e, "w2")])
        : [...(await Promise.allSettled([start(e, "w1")])), ...(await Promise.allSettled([start(e, "w2")]))];
      expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      const winner = results[0]!.status === "fulfilled" ? "w1" : "w2";
      const loser = winner === "w1" ? "w2" : "w1";
      expect(rec(e, winner).chain).toMatchObject({ id: chain, n: 1 });
      await assertClosed(e, loser);
      expect(allocated(e)).toEqual([winner]);
    }
  }, 60_000);
});

describe("S5 queued creations and ordinary workers", () => {
  /** The pressure pass of a parked request must not take the holder's slot before the test is ready. */
  async function holdSlot(e: Env): Promise<() => Promise<void>> {
    await start(e, "holder");
    e.ctx.activeLocks!.set("holder", 1);
    return async () => {
      e.ctx.activeLocks!.delete("holder");
      await finish(e, "holder", "h.txt");
    };
  }
  async function until(condition: () => boolean): Promise<void> {
    for (let i = 0; i < 500 && !condition(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(condition()).toBe(true);
  }

  test("a parked pending creation derives and binds when a slot frees", async () => {
    const e = env(1);
    const chain = newChain(e);
    const free = await holdSlot(e);
    writer(e, "w1");
    const parked = start(e, "w1");
    await until(() => e.ctx.queue!.find("w1") !== undefined);
    await attach(e, chain, "w1"); // attached while parked
    await free();
    expect(await parked).toMatchObject({ queued: true, state: "SANDBOX_ACTIVE" });
    expect(rec(e, "w1").chain).toMatchObject({ id: chain, n: 1 });
    expect(rec(e, "w1").chainPending).toBeUndefined();
  }, 60_000);

  test("a parked pending creation that cannot bind fails closed and frees the slot for the next one", async () => {
    const e = env(1);
    const chain = newChain(e);
    const free = await holdSlot(e);
    writer(e, "w1");
    await attach(e, chain, "w1");
    const parked = start(e, "w1");
    const next = start(e, "plain-next");
    await until(() => e.ctx.queue!.length === 2);
    e.hooks.onCreateWorker = async (name) => {
      if (name === "worker-w1") e.ctx.store.touch("ghost", { state: "RETAINED", chain: { id: chain, n: 1, baseline: "0".repeat(40) } });
    };
    // Not `expect().rejects` here: bun blocks on it, before the slot is freed.
    const rejected = parked.then(() => "resolved", (err: Error) => err.message);
    await free();
    expect(await rejected).toMatch(/stage 1 is not ready|claimed/);
    expect(await next).toMatchObject({ queued: true, state: "SANDBOX_ACTIVE" });
    expect(rec(e, "w1").state).toBe("FAILED_CLOSED");
    expect(allocated(e)).toEqual(["plain-next"]);
  }, 60_000);

  test("a parked creation with an unconfirmed removal keeps the slot, and the next one waits for the sweep", async () => {
    const e = env(1);
    const chain = newChain(e);
    const free = await holdSlot(e);
    writer(e, "w1");
    await attach(e, chain, "w1");
    const parked = start(e, "w1");
    const next = start(e, "plain-next");
    await until(() => e.ctx.queue!.length === 2);
    e.hooks.onCreateWorker = async (name) => {
      if (name !== "worker-w1") return;
      e.hooks.removeFails = true;
      e.ctx.store.touch("ghost", { state: "RETAINED", chain: { id: chain, n: 1, baseline: "0".repeat(40) } });
    };
    const rejected = parked.then(() => "resolved", (err: Error) => err.message);
    await free();
    expect(await rejected).toMatch(/stage 1 is not ready|claimed/);
    expect(allocated(e)).toEqual(["w1"]);
    expect(e.ctx.queue!.find("plain-next")).toBeDefined();
    e.hooks.removeFails = false;
    await sweepIdle(e.ctx, 60_000);
    expect(await next).toMatchObject({ queued: true, state: "SANDBOX_ACTIVE" });
    expect(allocated(e)).toEqual(["plain-next"]);
  }, 60_000);

  test("a session without chainPending keeps the old behaviour, a request snapshot included", async () => {
    const e = env();
    newChain(e);
    expect(await start(e, "o1", { snapshot: { worktree: true } })).toMatchObject({ state: "SANDBOX_ACTIVE", reused: false });
    expect(await start(e, "o1")).toMatchObject({ reused: true });
    expect(rec(e, "o1").chain).toBeUndefined();
    expect(rec(e, "o1").chainPending).toBeUndefined();
  });
});

describe("S7 only chainAttach sets or clears chainPending", () => {
  test("ensureWorker and bindSessionAgent payloads cannot set or clear it", async () => {
    const e = env();
    const chain = newChain(e);
    await expect(start(e, "o1", { chainPending: { id: chain } })).rejects.toThrow(/unexpected field 'chainPending'/);
    expect(e.ctx.store.get("o1")).toBeUndefined();
    expect(() => bindSessionAgent(e.ctx, "plain", { agent: "worker", chainPending: { id: chain } })).toThrow();
    writer(e, "w1");
    await attach(e, chain, "w1");
    bindSessionAgent(e.ctx, "w1", { agent: "worker" });
    await expect(start(e, "w1", { chainPending: null })).rejects.toThrow(/unexpected field 'chainPending'/);
    expect(rec(e, "w1").chainPending).toEqual({ id: chain });
    await start(e, "w1");
    expect(rec(e, "w1").chain).toMatchObject({ id: chain, n: 1 });
  });
});

const WRITER = "gentle-ai-worker";
/** chainAttach as the V2 plugin sends it for a direct child of the orchestrator. */
const attachChild = (e: Env, chainID: string, sessionID: string, childAgent: unknown = WRITER) =>
  e.dispatch("chainAttach", "orch", { chainID, sessionID, childAgent });

describe("S14-S17 a fresh writer with no broker record", () => {
  test("an unknown session becomes pending without an agent, then stage 1 and stage 2 run", async () => {
    const e = env();
    const chain = newChain(e);
    expect(await attachChild(e, chain, "f1")).toEqual({ chainID: chain, sessionID: "f1", pending: true });
    expect(rec(e, "f1")).toMatchObject({ state: "HOST_READ_ONLY", chainPending: { id: chain } });
    expect(rec(e, "f1").agent).toBeUndefined();
    expect(allocated(e)).toEqual([]);
    expect(await start(e, "f1", {}, e.repo, WRITER)).toMatchObject({ state: "SANDBOX_ACTIVE", snapshot: { source: "worktree" } });
    expect(rec(e, "f1").chain).toMatchObject({ id: chain, n: 1 });
    expect(rec(e, "f1").chainPending).toBeUndefined();
    await finish(e, "f1", "b.txt");
    const r1 = (await chainStatus(e.ctx, chain)).stages[0]!.result!;
    await attachChild(e, chain, "f2");
    expect(await start(e, "f2", {}, e.repo, WRITER)).toMatchObject({ snapshot: { source: "resultRef", commit: r1 } });
    expect(rec(e, "f2").chain).toMatchObject({ n: 2, baseline: r1 });
  }, 60_000);

  test("a HOST_READ_ONLY record with no agent is accepted and gets no agent", async () => {
    const e = env();
    const chain = newChain(e);
    expect(await attachChild(e, chain, "plain")).toMatchObject({ pending: true });
    expect(rec(e, "plain").chainPending).toEqual({ id: chain });
    expect(rec(e, "plain").agent).toBeUndefined();
  });

  test("an orchestrator, read-only, reviewer or router childAgent is refused and no record changes", async () => {
    const e = env();
    const chain = newChain(e);
    const plain = rec(e, "plain");
    for (const name of [ORCH, "pm-readonly", REVIEWER, ROUTER]) {
      await expect(attachChild(e, chain, "fresh", name)).rejects.toThrow(/may not hold a worker/);
      await expect(attachChild(e, chain, "plain", name)).rejects.toThrow(/may not hold a worker/);
    }
    expect(e.ctx.store.get("fresh")).toBeUndefined();
    expect(rec(e, "plain")).toEqual(plain);
  });

  test("a childAgent that differs from the bound agent is refused; the same name is accepted", async () => {
    const e = env();
    const chain = newChain(e);
    writer(e, "w1");
    const before = rec(e, "w1");
    await expect(attachChild(e, chain, "w1")).rejects.toThrow(/differs/);
    expect(rec(e, "w1")).toEqual(before);
    expect(await attachChild(e, chain, "w1", "worker")).toMatchObject({ pending: true });
    e.ctx.store.touch("boss", { agent: ORCH });
    await expect(attachChild(e, chain, "boss")).rejects.toThrow(/differs/);
  });

  test("an empty, non-string or over-long childAgent is refused; 128 characters are accepted", async () => {
    const e = env();
    const chain = newChain(e);
    for (const bad of ["", 5, null, { name: WRITER }, "x".repeat(129)]) {
      await expect(attachChild(e, chain, "fresh", bad)).rejects.toThrow(/childAgent/);
    }
    expect(e.ctx.store.get("fresh")).toBeUndefined();
    expect(await attachChild(e, chain, "fresh", "x".repeat(128))).toMatchObject({ pending: true });
  });

  test("without childAgent an unknown session is refused and no record is created", async () => {
    const e = env();
    await expect(attach(e, newChain(e), "nobody")).rejects.toThrow("no active session nobody");
    expect(e.ctx.store.get("nobody")).toBeUndefined();
  });

  test("a second attach is refused", async () => {
    const e = env();
    const chain = newChain(e);
    await attachChild(e, chain, "f1");
    await expect(attachChild(e, newChain(e), "f1")).rejects.toThrow(/already pending/);
    expect(rec(e, "f1").chainPending).toEqual({ id: chain });
  });

  test("a session that starts creation while the chain is read is refused", async () => {
    const e = env();
    const chain = newChain(e);
    let started = false;
    e.hooks.onSpawn = async (argv) => {
      if (argv[1] !== "for-each-ref" || started) return;
      started = true;
      e.ctx.store.touch("f1", {});
      e.ctx.store.transition("f1", "HOST_READ_ONLY", "CREATING_SANDBOX");
    };
    await expect(attachChild(e, chain, "f1")).rejects.toThrow("no active session f1");
    expect(started).toBe(true);
    expect(rec(e, "f1").chainPending).toBeUndefined();
  });

  test("another state is refused as before, and childAgent has no effect on a SANDBOX_ACTIVE worker", async () => {
    const e = env();
    const chain = newChain(e);
    e.ctx.store.touch("dead", { state: "FAILED_CLOSED" });
    await expect(attachChild(e, chain, "dead")).rejects.toThrow("no active session dead");
    expect(rec(e, "dead").chainPending).toBeUndefined();
    await start(e, "live", { snapshot: { worktree: true } });
    expect(await attachChild(e, chain, "live", ORCH)).toEqual({ chainID: chain, sessionID: "live", n: 1 });
    expect(rec(e, "live").agent).toBe("worker");
  });
});

describe("S18-S21 only the writer's finish or keep registers a stage", () => {
  const stageRefs = (e: Env, chain: string) => git(e.repo, "for-each-ref", "--format=%(refname)", `refs/opencode-sandbox/chain/${chain}/stage/`);
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const prepare = (e: Env, sessionID: string) =>
    buildPrepareResultOp(e.ctx)({ version: 1, id: "f", operation: "prepareResult", sessionID, payload: {} } as BrokerRequestEnvelope) as Promise<any>;
  const put = (e: Env, id: string, file: string) => writeFileSync(join(e.workerDir(id), file), `${file}\n`);
  const tip = async (e: Env, chain: string) => (await chainStatus(e.ctx, chain)).stages[0]!;
  /** A writer on stage 1 with a partial edit. */
  async function writing(e: Env): Promise<string> {
    const chain = newChain(e);
    writer(e, "w1");
    await attach(e, chain, "w1");
    await start(e, "w1");
    put(e, "w1", "partial.txt");
    await tick();
    return chain;
  }
  /** ... whose worker the idle sweep then took; the fake adapter keeps the directory, a real one does not. */
  async function swept(e: Env): Promise<string> {
    const chain = await writing(e);
    await sweepIdle(e.ctx, 0);
    rmSync(e.workerDir("w1"), { recursive: true, force: true });
    return chain;
  }

  test("an unchanged chain worker survives the unfinished sweep, and the later finish pins the change", async () => {
    const e = env();
    const chain = newChain(e);
    await claimStageOne(e, chain, "w1");
    await tick();
    await sweepUnfinished(e.ctx, 0);
    expect(e.removed).toEqual([]);
    expect(stageRefs(e, chain)).toBe("");
    expect(rec(e, "w1")).toMatchObject({ state: "SANDBOX_ACTIVE" });
    put(e, "w1", "b.txt");
    await finish(e, "w1", "c.txt");
    expect(git(e.repo, "show", `${(await tip(e, chain)).result}:b.txt`)).toBe("b.txt");
  }, 60_000);

  const passes: Array<[string, (e: Env) => Promise<unknown>]> = [
    ["idle sweep", (e) => sweepIdle(e.ctx, 0)],
    ["pressure pass", (e) => releaseUnderPressure(e.ctx)],
    ["disconnect pass", (e) => reapOnDisconnect(e.ctx, "w1", 0)],
  ];
  for (const [name, pass] of passes) {
    test(`the ${name} exports a chain worker and pins no stage`, async () => {
      const e = env();
      const chain = await writing(e);
      await pass(e);
      expect(e.removed).toEqual(["worker-w1"]);
      expect(rec(e, "w1")).toMatchObject({ state: "RESULT_READY", workerState: "DESTROYED" });
      expect(git(e.repo, "show", `${rec(e, "w1").resultRef}:partial.txt`)).toBe("partial.txt");
      expect(stageRefs(e, chain)).toBe("");
      expect((await tip(e, chain)).state).toBe("BUILDING");
      expect((await chainStatus(e.ctx, chain)).nextSnapshot).toBeNull();
    }, 60_000);
  }

  test("after a sweep export the finish names the recovery, which restores the edits and pins the final content", async () => {
    const e = env();
    const chain = await swept(e);
    await expect(prepare(e, "w1")).rejects.toThrow(/not registered.*one sandbox command.*finish again/);
    expect(stageRefs(e, chain)).toBe("");
    await start(e, "w1");
    expect(existsSync(join(e.workerDir("w1"), "partial.txt"))).toBe(true);
    await finish(e, "w1", "final.txt");
    const r1 = (await tip(e, chain)).result!;
    for (const file of ["partial.txt", "final.txt"]) expect(git(e.repo, "show", `${r1}:${file}`)).toBe(file);
    writer(e, "w2");
    await attach(e, chain, "w2");
    expect(await start(e, "w2")).toMatchObject({ snapshot: { source: "resultRef", commit: r1 } });
  }, 60_000);

  const keep = (e: Env, sessionID: string) =>
    buildKeepResultOp(e.ctx)({ version: 1, id: "k", operation: "keepResult", sessionID, payload: { confirm: "KEEP" } } as BrokerRequestEnvelope) as Promise<any>;
  /** A sweep export whose removal failed: RESULT_READY, unregistered, the worker still live and clean. */
  async function sweptRetained(e: Env): Promise<string> {
    const chain = await writing(e);
    e.hooks.removeFails = true;
    await sweepIdle(e.ctx, 0);
    e.hooks.removeFails = false;
    expect(rec(e, "w1")).toMatchObject({ state: "RESULT_READY", workerName: "worker-w1" });
    expect(stageRefs(e, chain)).toBe("");
    return chain;
  }

  test("a keep of an unregistered result with no worker is refused; one sandbox operation and a finish recover it", async () => {
    const e = env();
    const chain = await swept(e);
    const before = rec(e, "w1");
    await expect(keep(e, "w1")).rejects.toThrow(/not registered/);
    expect(rec(e, "w1")).toEqual(before);
    await start(e, "w1");
    await finish(e, "w1", "final.txt");
    const r1 = (await tip(e, chain)).result!;
    for (const file of ["partial.txt", "final.txt"]) expect(git(e.repo, "show", `${r1}:${file}`)).toBe(file);
  }, 60_000);

  test("a keep registers an unregistered result whose worker is live and clean", async () => {
    const e = env();
    const chain = await sweptRetained(e);
    expect(await keep(e, "w1")).toMatchObject({ state: "RETAINED" });
    expect(git(e.repo, "show", `${(await tip(e, chain)).result}:partial.txt`)).toBe("partial.txt");
    expect(rec(e, "w1").workerName).toBeUndefined();
  }, 60_000);

  test("a keep of a registered stage with new edits is refused and the worker stays", async () => {
    const e = env();
    const chain = await sweptRetained(e);
    e.hooks.removeFails = true;
    await finish(e, "w1", "final.txt");
    e.hooks.removeFails = false;
    const r1 = (await tip(e, chain)).result!;
    put(e, "w1", "late.txt");
    const removed = e.removed.length;
    await expect(keep(e, "w1")).rejects.toThrow(/already pinned to a different commit/);
    expect(e.removed).toHaveLength(removed);
    expect(rec(e, "w1")).toMatchObject({ state: "RESULT_READY", workerName: "worker-w1" });
    expect((await tip(e, chain)).result).toBe(r1);
  }, 60_000);

  test("a keep of a registered stage with no new edits is kept, with and without a worker", async () => {
    for (const live of [true, false]) {
      const e = env();
      const chain = newChain(e);
      writer(e, "w1");
      await attach(e, chain, "w1");
      await start(e, "w1");
      e.hooks.removeFails = live;
      await finish(e, "w1", "b.txt");
      e.hooks.removeFails = false;
      expect(rec(e, "w1").workerName !== undefined).toBe(live);
      const r1 = (await tip(e, chain)).result!;
      expect(await keep(e, "w1")).toMatchObject({ state: "RETAINED" });
      expect((await tip(e, chain)).result).toBe(r1);
    }
  }, 60_000);

  test("a second finish of a registered stage with no worker returns the same result", async () => {
    const e = env();
    const chain = newChain(e);
    await runStage(e, chain, "w1", "b.txt");
    expect(rec(e, "w1").workerName).toBeUndefined();
    expect(await prepare(e, "w1")).toEqual({ resultRef: rec(e, "w1").resultRef, state: "RESULT_READY", imported: false });
  }, 60_000);

  const apply = (e: Env, sessionID: string) =>
    buildApplyResultOp(e.ctx)({ version: 1, id: "a", operation: "applyResult", sessionID, payload: { confirm: "APPLY" } } as BrokerRequestEnvelope) as Promise<any>;

  test("an unregistered chain result is never applied; a registered one is", async () => {
    const e = env();
    await swept(e);
    const before = rec(e, "w1");
    await expect(apply(e, "w1")).rejects.toThrow(/not registered/);
    expect(rec(e, "w1")).toEqual(before);
    expect(existsSync(join(e.repo, "partial.txt"))).toBe(false);
    await start(e, "w1");
    await finish(e, "w1", "final.txt");
    expect(await apply(e, "w1")).toMatchObject({ state: "APPLIED" });
    for (const file of ["partial.txt", "final.txt"]) expect(existsSync(join(e.repo, file))).toBe(true);
  }, 60_000);

  test("a rejected stage is not applied by the ordinary apply", async () => {
    const e = env();
    const chain = newChain(e);
    await runStage(e, chain, "w1", "b.txt");
    const result = (await tip(e, chain)).result!;
    await e.dispatch("stageReject", "rev", { chainID: chain, n: 1, result, note: "rework" });
    await expect(apply(e, "w1")).rejects.toThrow(/stage 1 of chain .* is REJECTED/);
    expect(rec(e, "w1").state).toBe("RESULT_READY");
    expect(existsSync(join(e.repo, "b.txt"))).toBe(false);
  }, 60_000);

  test("a stage that is rejected while the ordinary apply prepares is not applied", async () => {
    const e = env();
    const chain = newChain(e);
    await runStage(e, chain, "w1", "b.txt");
    const result = (await tip(e, chain)).result!;
    const spawn = e.ctx.git.spawn;
    let rejected = false;
    e.ctx.git.spawn = async (argv, opts) => {
      if (!rejected && argv[1] === "apply" && argv.includes("--check")) {
        rejected = true;
        await e.dispatch("stageReject", "rev", { chainID: chain, n: 1, result, note: "rework" });
      }
      return spawn(argv, opts);
    };
    await expect(apply(e, "w1")).rejects.toThrow(/stage 1 of chain .* is REJECTED/);
    expect(rejected).toBe(true);
    expect(rec(e, "w1").state).toBe("RESULT_READY");
    expect(existsSync(join(e.repo, "b.txt"))).toBe(false);
  }, 60_000);

  test("a result that differs from the registered stage is not applied, and a finish does not report it", async () => {
    const e = env();
    const chain = newChain(e);
    await runStage(e, chain, "w1", "b.txt");
    git(e.repo, "update-ref", rec(e, "w1").resultRef!, (await tip(e, chain)).baseline!);
    await expect(apply(e, "w1")).rejects.toThrow(/already pinned to a different commit/);
    await expect(prepare(e, "w1")).rejects.toThrow(/already pinned to a different commit/);
    expect(existsSync(join(e.repo, "b.txt"))).toBe(false);
  }, 60_000);

  const RELEASES: [string, (e: Env) => Promise<unknown>][] = [
    ["idle sweep", (e) => sweepIdle(e.ctx, 0)],
    ["pool pressure", (e) => releaseUnderPressure(e.ctx, "other")],
    ["disconnect", (e) => reapOnDisconnect(e.ctx, "w1", 0)],
    ["finish", (e) => buildPrepareResultOp(e.ctx)({ version: 1, id: "f", operation: "prepareResult", sessionID: "w1", payload: {} } as BrokerRequestEnvelope).catch((err) => err)],
    ["keep", (e) => keep(e, "w1").catch((err) => err)],
  ];
  for (const [label, release] of RELEASES) {
    test(`edits made after the registration: ${label} keeps the worker and does not move the result; the writer can restore and finish`, async () => {
      const e = env();
      const chain = newChain(e);
      await runStage(e, chain, "w1", "b.txt");
      const r1 = (await tip(e, chain)).result!;
      rmSync(e.workerDir("w1"), { recursive: true, force: true });
      await start(e, "w1");
      put(e, "w1", "late.txt");
      await tick();
      const head = git(e.workerDir("w1"), "rev-parse", "HEAD");
      const removed = e.removed.length;
      await release(e);
      expect(e.removed).toHaveLength(removed);
      expect(rec(e, "w1").workerName).toBe("worker-w1");
      expect(existsSync(join(e.workerDir("w1"), "late.txt"))).toBe(true);
      expect(git(e.workerDir("w1"), "rev-parse", "HEAD")).toBe(head);
      expect(git(e.repo, "rev-parse", rec(e, "w1").resultRef!)).toBe(r1);
      expect((await chainStatus(e.ctx, chain)).nextSnapshot).toEqual({ resultRef: rec(e, "w1").resultRef! });
      rmSync(join(e.workerDir("w1"), "late.txt"));
      await buildPrepareResultOp(e.ctx)({ version: 1, id: "f", operation: "prepareResult", sessionID: "w1", payload: {} } as BrokerRequestEnvelope);
      expect(rec(e, "w1").state).toBe("RESULT_READY");
      expect(e.removed.length).toBeGreaterThan(removed);
      expect((await tip(e, chain)).result).toBe(r1);
    }, 60_000);
  }

  test("a stage pin that cannot be read refuses the export: nothing moves and the worker stays", async () => {
    const e = env();
    const chain = newChain(e);
    await runStage(e, chain, "w1", "b.txt");
    const r1 = (await tip(e, chain)).result!;
    rmSync(e.workerDir("w1"), { recursive: true, force: true });
    await start(e, "w1");
    put(e, "w1", "late.txt");
    await tick();
    const removed = e.removed.length;
    const spawn = e.ctx.git.spawn;
    e.ctx.git.spawn = async (argv, opts) =>
      argv.some((a) => a.includes(`/${chain}/stage/1`)) ? { ...(await spawn(["git", "--version"], opts)), status: 128, stdout: "" } : spawn(argv, opts);
    await expect(prepare(e, "w1")).rejects.toThrow(/cannot read/);
    await sweepIdle(e.ctx, 0);
    e.ctx.git.spawn = spawn;
    expect(e.removed).toHaveLength(removed);
    expect(git(e.workerDir("w1"), "status", "--porcelain")).toContain("late.txt");
    expect(git(e.repo, "rev-parse", rec(e, "w1").resultRef!)).toBe(r1);
  }, 60_000);

  test("a stage pin whose commit object is missing refuses the export", async () => {
    const e = env();
    const chain = newChain(e);
    await runStage(e, chain, "w1", "b.txt");
    rmSync(e.workerDir("w1"), { recursive: true, force: true });
    await start(e, "w1");
    put(e, "w1", "late.txt");
    const head = git(e.workerDir("w1"), "rev-parse", "HEAD");
    const pinRef = git(e.repo, "for-each-ref", "--format=%(refname)").split("\n").find((r) => r.endsWith(`/${chain}/stage/1`))!;
    writeFileSync(join(e.repo, ".git", pinRef), `${"1".repeat(40)}\n`);
    await expect(prepare(e, "w1")).rejects.toThrow(/cannot read .*its commit is missing/);
    expect(git(e.workerDir("w1"), "rev-parse", "HEAD")).toBe(head);
    expect(git(e.workerDir("w1"), "status", "--porcelain")).toContain("late.txt");
  }, 60_000);

  for (const label of ["finish", "idle sweep"] as const) {
    test(`a write that lands after the check of a registered stage (${label}) is never committed or published`, async () => {
      const e = env();
      const chain = newChain(e);
      await runStage(e, chain, "w1", "b.txt");
      const r1 = (await tip(e, chain)).result!;
      rmSync(e.workerDir("w1"), { recursive: true, force: true });
      await start(e, "w1");
      await tick();
      const head = git(e.workerDir("w1"), "rev-parse", "HEAD");
      const removed = e.removed.length;
      // The idle sweep exports only a dirty worker, so it starts dirty and is clean for the export check only.
      if (label === "idle sweep") put(e, "w1", "early.txt");
      let heads = 0;
      e.hooks.onExec = async (_name, argv) => {
        if (argv.includes("status") && heads > 0) rmSync(join(e.workerDir("w1"), "early.txt"), { force: true });
        if (argv[1] === "rev-parse" && argv.includes("HEAD") && ++heads === (label === "finish" ? 1 : 2)) put(e, "w1", "late.txt");
      };
      if (label === "finish") await prepare(e, "w1");
      else await sweepIdle(e.ctx, 0);
      e.hooks.onExec = undefined;
      expect(existsSync(join(e.workerDir("w1"), "late.txt"))).toBe(true);
      expect(git(e.workerDir("w1"), "rev-parse", "HEAD")).toBe(head);
      expect(e.removed).toHaveLength(removed);
      expect(git(e.repo, "rev-parse", rec(e, "w1").resultRef!)).toBe(r1);
      expect((await tip(e, chain)).result).toBe(r1);
    }, 60_000);
  }

  for (const [from, change, script] of [
    ["SANDBOX_ACTIVE", "changes a file", "echo x >> a.txt"],
    ["RESULT_READY", "changes a file", "echo x >> a.txt"],
    ["SANDBOX_ACTIVE", "makes a commit", "echo x >> a.txt && git -c user.name=t -c user.email=t@local commit -qam late"],
  ] as const) {
    test(`a keep from ${from} whose test runner ${change} is refused, and the result stays the stage`, async () => {
      const e = env();
      const chain = from === "RESULT_READY" ? await sweptRetained(e) : await writing(e);
      Object.assign(e.ctx.config, { testRunners: [{ id: "dirty", argv: ["sh", "-c", script], cwd: ".", timeoutMs: 10_000, maxOutputBytes: 1000 }] });
      const removed = e.removed.length;
      await expect(keep(e, "w1")).rejects.toThrow(/changed after stage 1 was registered; worker retained/);
      expect(e.removed).toHaveLength(removed);
      expect(rec(e, "w1")).toMatchObject({ state: "RESULT_READY", workerName: "worker-w1" });
      const r1 = (await tip(e, chain)).result!;
      expect(git(e.repo, "rev-parse", rec(e, "w1").resultRef!)).toBe(r1);
      // A retry and a later sweep do not move the result either.
      await expect(keep(e, "w1")).rejects.toThrow(/already pinned to a different commit/);
      await sweepIdle(e.ctx, 0);
      expect(e.removed).toHaveLength(removed);
      expect(git(e.repo, "rev-parse", rec(e, "w1").resultRef!)).toBe(r1);
      expect((await chainStatus(e.ctx, chain)).nextSnapshot).toEqual({ resultRef: rec(e, "w1").resultRef! });
      // Recovery: restore the worker to the stage commit, then keep.
      Object.assign(e.ctx.config, { testRunners: [] });
      git(e.workerDir("w1"), "reset", "-q", "--hard", r1);
      expect(await keep(e, "w1")).toMatchObject({ state: "RETAINED" });
      expect(e.removed.length).toBeGreaterThan(removed);
    }, 60_000);
  }

  test("an attach is refused while a sweep holds the worker", async () => {
    const e = env();
    const chain = newChain(e);
    await start(e, "w1", { snapshot: { worktree: true } });
    put(e, "w1", "o.txt");
    await tick();
    let refused: unknown;
    e.hooks.onExec = async () => {
      e.hooks.onExec = undefined;
      refused = await chainAttach(e.ctx, chain, "w1").catch((err) => err);
    };
    await sweepUnfinished(e.ctx, 0);
    expect(String(refused)).toMatch(/another operation owns session w1/);
    expect(rec(e, "w1").chain).toBeUndefined();
    expect(rec(e, "w1").state).toBe("RESULT_READY");
  }, 60_000);

  test("a worker attached after the unfinished sweep listed the records is left alone", async () => {
    const e = env();
    const chain = newChain(e);
    for (const id of ["w1", "w2"]) await start(e, id, { snapshot: { worktree: true } });
    await tick();
    // The first record's worker probe is the window: attach the other one, which the sweep has already listed.
    let other = "";
    e.hooks.onExec = async (name) => {
      e.hooks.onExec = undefined;
      other = name === "worker-w1" ? "w2" : "w1";
      await chainAttach(e.ctx, chain, other);
    };
    await sweepUnfinished(e.ctx, 0);
    expect(rec(e, other)).toMatchObject({ state: "SANDBOX_ACTIVE", workerName: `worker-${other}`, chain: { id: chain, n: 1 } });
    expect(e.removed).not.toContain(`worker-${other}`);
  }, 60_000);

  test("a session without a chain is still auto-finished by the unfinished sweep", async () => {
    const e = env();
    await start(e, "o1");
    put(e, "o1", "o.txt");
    await tick();
    expect(await sweepUnfinished(e.ctx, 0)).toEqual({ finished: 1 });
    expect(rec(e, "o1").state).toBe("RESULT_READY");
    expect(git(e.repo, "show", `${rec(e, "o1").resultRef}:o.txt`)).toBe("o.txt");
  });
});

describe("S9 tool admission", () => {
  test("only the stored gentle-orchestrator is admitted to the three chain tools", async () => {
    const e = env();
    const admission = buildToolAdmissionOp(e.ctx);
    const admit = (sessionID: string, tool: string) =>
      admission({ version: 1, id: "a", operation: "toolAdmission", sessionID, agent: ORCH, payload: { tool } } as BrokerRequestEnvelope) as Promise<any>;
    for (const id of ["pmro", "researcher", "general"]) e.ctx.store.touch(id, { agent: id === "pmro" ? "pm-readonly" : id });
    for (const tool of ["host_chain_create", "host_chain_attach", "host_chain_status"]) {
      expect(await admit("orch", tool)).toMatchObject({ decision: "allow" });
      for (const other of ["wrk", "rev", "router", "pmro", "researcher", "general"]) {
        expect([other, tool, (await admit(other, tool)).decision]).toEqual([other, tool, "deny"]);
      }
      for (const unbound of ["plain", "nobody"]) {
        const result = await admit(unbound, tool);
        expect(result.decision).toBe("deny");
        expect(result.reason).toStartWith("UNBOUND_SESSION_");
      }
    }
  });
});
