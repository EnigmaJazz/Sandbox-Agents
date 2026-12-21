/**
 * Worker disk cleanup and retained-worker reporting (TODO item 13): a disk that
 * no sandbox uses is removed, a claimed or uncertain one never is, and an
 * unchanged release failure is reported once with the owner action.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportRetainedOnce, runReaperSweeps, sweepWorkerDisks, type ReaperLogEntry } from "../src/reaper.ts";
import { RepeatLog } from "../src/repeat-log.ts";
import type { OpContext } from "../src/service.ts";
import type { SessionRecord } from "../src/types.ts";

const DAY = 24 * 3_600_000;
let stateDir: string;
beforeEach(() => { stateDir = mkdtempSync(join(tmpdir(), "worker-disks-")); });
afterEach(() => { rmSync(stateDir, { recursive: true, force: true }); });

function disk(id: string, ageMs = 2 * DAY, name = `oc-sandbox-${id}`): string {
  const dir = join(stateDir, "workers", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "worker.ext4"), "x".repeat(8192));
  const at = new Date(Date.now() - ageMs);
  utimesSync(join(dir, "worker.ext4"), at, at);
  utimesSync(dir, at, at);
  return dir;
}

function harness(opts: {
  records?: Partial<SessionRecord>[];
  listed?: string[];
  listNames?: () => Promise<Set<string>>;
  ctx?: Record<string, unknown>;
} = {}) {
  const records = new Map((opts.records ?? []).map((r) => [r.sessionID as string, r]));
  const logs: ReaperLogEntry[] = [];
  let listCalls = 0;
  const ctx = {
    store: { list: () => [...records.values()], get: (id: string) => records.get(id) },
    adapter: {
      listNames: async () => {
        listCalls++;
        return opts.listNames ? opts.listNames() : new Set(opts.listed ?? []);
      },
    },
    config: { stateDir, workerNamePrefix: "oc-sandbox", projects: [] },
    pool: { allocations: [] },
    ...opts.ctx,
  } as unknown as OpContext;
  return { ctx, logs, records, listCalls: () => listCalls, sweep: () => sweepWorkerDisks(ctx, DAY, (e) => logs.push(e)) };
}

describe("sweepWorkerDisks", () => {
  test("removes an old disk with no sandbox and no record, and reports the bytes", async () => {
    const dir = disk("gone");
    const h = harness();
    const out = await h.sweep();
    expect(out.removed).toBe(1);
    expect(out.bytesFreed).toBeGreaterThan(0);
    expect(existsSync(dir)).toBe(false);
    expect(h.logs.map((l) => [l.sessionID, l.action])).toEqual([["gone", "swept_worker_disk"]]);
  });

  test("removes the leftover disk of a session whose worker removal was confirmed", async () => {
    const dir = disk("done");
    const h = harness({ records: [{ sessionID: "done", state: "RESULT_READY", workerState: "DESTROYED" }] });
    expect((await h.sweep()).removed).toBe(1);
    expect(existsSync(dir)).toBe(false);
  });

  test("keeps a disk whose sandbox msb still lists", async () => {
    const dir = disk("listed");
    expect((await harness({ listed: ["oc-sandbox-listed"] }).sweep()).removed).toBe(0);
    expect(existsSync(dir)).toBe(true);
  });

  const claimed: [string, Partial<SessionRecord>][] = [
    ["an ACTIVE worker msb no longer lists", { state: "SANDBOX_ACTIVE", workerName: "oc-sandbox-c", workerState: "ACTIVE" }],
    ["a FAILED worker with unconfirmed cleanup", { state: "RESULT_READY", workerName: "oc-sandbox-c", workerState: "FAILED" }],
    ["a terminal record that still names its worker", { state: "APPLIED", workerName: "oc-sandbox-c", workerState: "ACTIVE" }],
    ["a creation in progress", { state: "CREATING_SANDBOX" }],
  ];
  for (const [label, rec] of claimed) {
    test(`keeps the disk of ${label}`, async () => {
      const dir = disk("c");
      expect((await harness({ records: [{ sessionID: "c", ...rec }] }).sweep()).removed).toBe(0);
      expect(existsSync(dir)).toBe(true);
    });
  }

  const busy: [string, Record<string, unknown>][] = [
    ["a pool slot", { pool: { allocations: [{ sessionID: "b" }] } }],
    ["an operation in flight", { activeLocks: new Map([["b", 1]]) }],
    ["a queue entry", { queue: { find: (id: string) => (id === "b" ? {} : undefined) } }],
  ];
  for (const [label, ctx] of busy) {
    test(`keeps a disk claimed by ${label}`, async () => {
      const dir = disk("b");
      expect((await harness({ ctx }).sweep()).removed).toBe(0);
      expect(existsSync(dir)).toBe(true);
    });
  }

  test("a claim that appears while msb is listing wins", async () => {
    const dir = disk("race");
    const h = harness({
      listNames: async () => {
        h.records.set("race", { sessionID: "race", state: "CREATING_SANDBOX" });
        return new Set();
      },
    });
    expect((await h.sweep()).removed).toBe(0);
    expect(existsSync(dir)).toBe(true);
  });

  test("a failed msb list removes nothing", async () => {
    const dir = disk("x");
    const h = harness({ listNames: async () => { throw new Error("msb list failed"); } });
    await expect(h.sweep()).rejects.toThrow("msb list failed");
    expect(existsSync(dir)).toBe(true);
  });

  test("an unreadable session record keeps the disk and does not stop the sweep", async () => {
    const bad = disk("bad");
    const good = disk("good");
    const h = harness({
      ctx: { store: { list: () => [], get: (id: string) => { if (id === "bad") throw new Error("corrupt"); return undefined; } } },
    });
    expect((await h.sweep()).removed).toBe(1);
    expect(existsSync(bad)).toBe(true);
    expect(existsSync(good)).toBe(false);
    expect(h.logs.find((l) => l.sessionID === "bad")?.action).toBe("error");
  });

  test("a recent disk is kept without an msb call; a recent file in an old directory counts", async () => {
    const dir = disk("fresh", 1_000);
    const old = new Date(Date.now() - 3 * DAY);
    utimesSync(dir, old, old);
    const h = harness();
    expect((await h.sweep()).removed).toBe(0);
    expect(existsSync(dir)).toBe(true);
    expect(h.listCalls()).toBe(0);
  });

  test("other names, files and symlinks are never touched", async () => {
    const other = disk("o", 2 * DAY, "someone-else");
    const target = mkdtempSync(join(tmpdir(), "disk-target-"));
    symlinkSync(target, join(stateDir, "workers", "oc-sandbox-link"));
    expect((await harness().sweep()).removed).toBe(0);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(target)).toBe(true);
    rmSync(target, { recursive: true });
  });

  test("a directory with a nested entry is kept, with no msb call", async () => {
    const dir = disk("nested");
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "new"), "x");
    const old = new Date(Date.now() - 2 * DAY);
    utimesSync(dir, old, old);
    utimesSync(join(dir, "sub"), old, old);
    const h = harness();
    expect((await h.sweep()).removed).toBe(0);
    expect(existsSync(join(dir, "sub", "new"))).toBe(true);
    expect(h.listCalls()).toBe(0);
  });

  test("a symlinked workers root is never followed", async () => {
    const dir = disk("outside");
    const elsewhere = mkdtempSync(join(tmpdir(), "disk-root-"));
    renameSync(join(stateDir, "workers"), join(elsewhere, "workers"));
    symlinkSync(join(elsewhere, "workers"), join(stateDir, "workers"));
    expect((await harness().sweep()).removed).toBe(0);
    expect(existsSync(dir)).toBe(true);
    rmSync(elsewhere, { recursive: true });
  });

  test("the reaper tick runs the disk sweep", async () => {
    const dir = disk("tick");
    const h = harness();
    await runReaperSweeps(h.ctx, { intervalMs: 1, idleMs: DAY, onLog: (e) => h.logs.push(e) });
    expect(existsSync(dir)).toBe(false);
  });
});

describe("reportRetainedOnce", () => {
  const failed: ReaperLogEntry = {
    sessionID: "s1", action: "error", detail: "export before release failed: broken ref; worker retained",
  };
  function reporter(sink?: (e: ReaperLogEntry) => void) {
    const out: ReaperLogEntry[] = [];
    let now = 0;
    const log = reportRetainedOnce(sink ?? ((e) => out.push(e)), new RepeatLog(DAY, () => now));
    return { out, log, advance: (ms: number) => { now += ms; } };
  }

  test("an unchanged failure is reported once, with the owner action, and again after the interval", () => {
    const r = reporter();
    for (let i = 0; i < 5; i++) { r.log(failed); r.advance(60_000); }
    expect(r.out).toHaveLength(1);
    expect(r.out[0]?.detail).toContain("broken ref");
    expect(r.out[0]?.detail).toContain("docs/recovery.md, section 10");
    r.advance(DAY);
    r.log(failed);
    expect(r.out).toHaveLength(2);
  });

  test("force-release is offered only when the release would accept the worker", () => {
    const r = reporter();
    r.log({ sessionID: "s1", action: "auto_finished_retained", detail: "ref", forceReleasable: true });
    r.log({ sessionID: "s1", action: "auto_finished_retained", detail: "ref", forceReleasable: false });
    expect(r.out[0]?.detail).toContain("sandboxctl force-release s1");
    expect(r.out[1]?.detail).not.toContain("force-release");
  });

  test("a changed cause, another session, and alternating causes are each reported once", () => {
    const r = reporter();
    const other = { ...failed, detail: "export before release failed: other; worker retained" };
    for (let i = 0; i < 3; i++) { r.log(failed); r.log(other); r.log({ ...failed, sessionID: "s2" }); }
    expect(r.out).toHaveLength(3);
  });

  test("a release makes the same failure news again", () => {
    const r = reporter();
    r.log(failed);
    r.log({ sessionID: "s1", action: "auto_finished" });
    r.log(failed);
    expect(r.out.map((e) => e.action)).toEqual(["error", "auto_finished", "error"]);
  });

  test("other events and session-less errors always pass unchanged", () => {
    const r = reporter();
    const swept: ReaperLogEntry = { sessionID: "s1", action: "swept_artifact", detail: "x" };
    const general: ReaperLogEntry = { sessionID: "", action: "error", detail: "msb list failed" };
    r.log(swept); r.log(swept); r.log(general); r.log(general);
    expect(r.out).toEqual([swept, swept, general, general]);
  });

  test("a report that the logger dropped is tried again", () => {
    let calls = 0;
    const r = reporter(() => { calls++; if (calls === 1) throw new Error("sink"); });
    expect(() => r.log(failed)).toThrow("sink");
    r.log(failed); r.log(failed);
    expect(calls).toBe(2);
  });
});
