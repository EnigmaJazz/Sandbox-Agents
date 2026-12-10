/**
 * Q178 S4-1a-2 Part B RED rows F1-F7 (plan r5 §4.4, §6 "Fence"). Base: part A (no fence code), where the
 * dynamic import lacks every fence symbol, so each row is red for an absent symbol. Production still passes
 * UNAVAILABLE_SWEEP, so nothing here opens dispatch. F7 asserts the schema and the stale-startID refusal; the
 * six-condition recovery is S4-1a-3. Gate 1: NOT installed (S17).
 */
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const load = () => import("../../opencode/plugins-v2/lib/reviewer-ownership.ts");
const G = "a".repeat(32), S1 = "b".repeat(32), S2 = "c".repeat(32), I1 = "d".repeat(32), I2 = "e".repeat(32);
const rec = (state: string, extra: Record<string, unknown> = {}) =>
  ({ schema: "q178-relay-fence/v1", mainGeneration: G, startID: S1, invocationID: I1, state, ...extra }) as never;
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "q178-fence-"));
  chmodSync(dir, 0o700);
  return { dir, fence: join(dir, "fence"), done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("F1 RED: the fence is written, file-fsynced, then DIRECTORY-fsynced before create may run", async () => {
  const m = await load();
  const p = scratch();
  const log: string[] = [];
  const io = {
    ...m.defaultFenceIO,
    open: async (path: string, flags: number, mode?: number) => {
      const f = await m.defaultFenceIO.open(path, flags, mode);
      const tag = path === p.dir ? "dir" : "fence";
      log.push(`open:${tag}`);
      return { ...f, write: async (b: Uint8Array, o: number, l: number) => { log.push(`write:${tag}`); return f.write(b, o, l); }, sync: async () => { log.push(`sync:${tag}`); await f.sync(); }, close: () => f.close(), stat: () => f.stat(), readFile: (e: "utf8") => f.readFile(e), truncate: (n: number) => f.truncate(n) };
    },
  };
  try {
    expect(await m.createFenceDurably(p, rec("reserved"), io)).toBe(true);
    expect(log).toEqual(["open:fence", "write:fence", "sync:fence", "open:dir", "sync:dir"]);
    expect(statSync(p.fence).mode & 0o7777).toBe(0o600);
    // mutation: a directory fsync that fails means no durable fence and no create
    const failDir = { open: async (path: string, flags: number, mode?: number) => { const f = await io.open(path, flags, mode); return path === p.dir ? { ...f, sync: async () => { throw new Error("EIO"); }, close: () => f.close() } : f; } };
    rmSync(p.fence);
    expect(await m.createFenceDurably(p, rec("reserved"), failDir)).toBe(false);
    // exclusive: an existing fence is never truncated by a second create
    expect(await m.createFenceDurably(p, rec("reserved"), io)).toBe(false);
  } finally { p.done(); }
});

test("F2 RED: a fence left by a crashed run survives reload and makes the gate refuse", async () => {
  const m = await load();
  const p = scratch();
  try {
    expect(await m.createFenceDurably(p, rec("reserved"))).toBe(true);
    expect(await m.appendFenceRecord(p, rec("creating"))).toBe(true);
    const reloaded = await load(); // fresh view of the same file: nothing in memory carries over
    expect(await reloaded.createFenceProof(p.fence).check()).toBe(false);
    const gate = reloaded.createOwnershipGate({ sweep: { proved: true }, lease: { verify: async () => true }, opening: { permitted: async () => true }, fence: reloaded.createFenceProof(p.fence) });
    expect(await gate.admit({ agent: "asi-review-risk" })).toEqual({ ok: false, code: "cleanup_blocked" });
    writeFileSync(p.fence, readFileSync(p.fence, "utf8").slice(0, -3)); // torn last frame
    expect(await reloaded.createFenceProof(p.fence).check()).toBe(false);
    // control: a fully retired fence admits at the seam
    writeFileSync(p.fence, m.encodeFenceRecord(rec("reserved")) + m.encodeFenceRecord(rec("retired")));
    expect(await reloaded.createFenceProof(p.fence).check()).toBe(true);
  } finally { p.done(); }
});

test("F3 RED: an empty session list never clears a lost-ack create; a delayed create stays fenced", async () => {
  const m = await load();
  const records = [rec("reserved"), rec("creating")];
  expect(m.fenceClear(records)).toBe(false);
  expect(m.compactionPermitted(records, { leaseHeld: true, awaitingOwner: false })).toBe(false);
  const delayed = [...records, rec("created", { sessionID: "ses_late" })];
  expect(m.fenceClear(delayed)).toBe(false);
  expect(m.isMutationCandidate(delayed, "ses_late")).toBe(false);
});

test("F4 RED: the key set is closed and no body canary reaches any file in the directory", async () => {
  const m = await load();
  const p = scratch();
  const canary = "CANARY-7f3e-prompt-result-error";
  const body = { prompt: canary, result: canary, error: canary };
  try {
    expect(JSON.stringify(body)).toContain(canary); // detector positive
    expect(m.validateFenceRecord(rec("reserved", { prompt: canary }))).toBeUndefined();
    expect(() => m.encodeFenceRecord(rec("reserved", { error: canary }))).toThrow();
    expect(await m.createFenceDurably(p, rec("reserved", { result: canary }))).toBe(false);
    expect(await m.createFenceDurably(p, rec("reserved"))).toBe(true);
    expect(await m.appendFenceRecord(p, rec("prompting", { sessionID: "ses_1", prompt: canary }))).toBe(false);
    for (const f of readdirSync(p.dir)) expect(readFileSync(join(p.dir, f), "utf8")).not.toContain(canary);
    const read = await m.readFence(p.fence);
    expect(read.ok && Object.keys(read.records[0]).sort()).toEqual(["invocationID", "mainGeneration", "schema", "startID", "state"]);
  } finally { p.done(); }
});

test("F5 RED: a live reservation removes a session from mutation; the same session without one is a candidate", async () => {
  const m = await load();
  const live = [rec("reserved"), rec("created", { sessionID: "ses_x" })];
  expect(m.isMutationCandidate(live, "ses_x")).toBe(false);
  expect(m.isMutationCandidate([...live, rec("retired", { sessionID: "ses_x" })], "ses_x")).toBe(true);
  expect(m.isMutationCandidate(live, "ses_other")).toBe(true);
});

test("F6 RED: compaction refuses while ambiguous or unretired records remain and keeps them; all retired truncates", async () => {
  const m = await load();
  const p = scratch();
  const opts = { leaseHeld: true, awaitingOwner: false };
  try {
    expect(await m.createFenceDurably(p, rec("reserved"))).toBe(true);
    expect(await m.appendFenceRecord(p, rec("prompting", { sessionID: "ses_a" }))).toBe(true);
    expect(await m.appendFenceRecord(p, { ...rec("reserved"), invocationID: I2 } as never)).toBe(true);
    expect(await m.appendFenceRecord(p, { ...rec("retired"), invocationID: I2 } as never)).toBe(true);
    const before = readFileSync(p.fence, "utf8");
    expect(await m.compactFence(p, opts)).toBe(false);
    expect(readFileSync(p.fence, "utf8")).toBe(before);
    expect(await m.appendFenceRecord(p, rec("retired", { sessionID: "ses_a" }))).toBe(true);
    expect(await m.compactFence(p, { leaseHeld: false, awaitingOwner: false })).toBe(false);
    expect(await m.compactFence(p, { leaseHeld: true, awaitingOwner: true })).toBe(false);
    expect(await m.compactFence(p, opts)).toBe(true); // control
    expect(readFileSync(p.fence, "utf8")).toBe("");
    expect(statSync(p.fence).mode & 0o7777).toBe(0o600);
  } finally { p.done(); }
});

test("F7 RED: every record needs mainGeneration and startID; a stale startID is not cleared by a newer termination", async () => {
  const m = await load();
  const { startID: _s, ...noStart } = rec("reserved") as Record<string, unknown>;
  const { mainGeneration: _g, ...noGen } = rec("reserved") as Record<string, unknown>;
  expect(m.validateFenceRecord(noStart)).toBeUndefined();
  expect(m.validateFenceRecord(noGen)).toBeUndefined();
  expect(m.validateFenceRecord(rec("reserved", { startID: "B".repeat(32) }))).toBeUndefined();
  expect(m.parseFence(JSON.stringify(noStart) + "\n")).toEqual({ ok: false });
  const stale = m.validateFenceRecord(rec("created", { sessionID: "ses_s" }))!;
  expect(m.terminationMatches(stale, { schema: "q178-owner-termination/v1", mainGeneration: G, startID: S2 })).toBe(false);
  expect(m.terminationMatches(stale, { schema: "q178-owner-termination/v1", mainGeneration: G, startID: S1 })).toBe(true); // control
});

test("FB1 RED (Codex B r1): an owner termination record needs the owner tag and exactly three keys", async () => {
  const m = await load();
  const r = m.validateFenceRecord(rec("created", { sessionID: "ses_t" }))!;
  expect(m.terminationMatches(r, { schema: "q178-relay-termination/v1", mainGeneration: G, startID: S1 })).toBe(false);
  expect(m.terminationMatches(r, { schema: "q178-owner-termination/v1", mainGeneration: G, startID: S1, sessionID: "ses_t" })).toBe(false);
  expect(m.terminationMatches(r, { schema: "q178-owner-termination/v1", mainGeneration: G, startID: S1 })).toBe(true);
});

test("FB2 RED (Codex B r1): a short write loops to completion; a zero-progress write fails the create", async () => {
  const m = await load();
  const p = scratch();
  const chunked = (max: number) => ({ open: async (path: string, flags: number, mode?: number) => {
    const f = await m.defaultFenceIO.open(path, flags, mode);
    return { ...f, write: (b: Uint8Array, o: number, l: number) => (max === 0 ? Promise.resolve({ bytesWritten: 0 }) : f.write(b, o, Math.min(l, max))), sync: () => f.sync(), close: () => f.close(), stat: () => f.stat(), readFile: (e: "utf8") => f.readFile(e), truncate: (n: number) => f.truncate(n) };
  } });
  try {
    expect(await m.createFenceDurably(p, rec("reserved"), chunked(7))).toBe(true);
    expect(readFileSync(p.fence, "utf8")).toBe(m.encodeFenceRecord(rec("reserved")));
    rmSync(p.fence);
    expect(await m.createFenceDurably(p, rec("reserved"), chunked(0))).toBe(false);
  } finally { p.done(); }
});

test("FB3 RED (Codex B r1): compaction checks and truncates through one descriptor opened read-write", async () => {
  const m = await load();
  const p = scratch();
  const opens: number[] = [];
  const io = { open: async (path: string, flags: number, mode?: number) => { if (path === p.fence) opens.push(flags); return m.defaultFenceIO.open(path, flags, mode); } };
  try {
    writeFileSync(p.fence, m.encodeFenceRecord(rec("reserved")) + m.encodeFenceRecord(rec("retired")), { mode: 0o600 });
    chmodSync(p.fence, 0o600);
    expect(await m.compactFence(p, { leaseHeld: true, awaitingOwner: false }, io)).toBe(true);
    expect(opens).toEqual([m.FENCE_COMPACT_FLAGS]);
    chmodSync(p.fence, 0o644); // non-qualifying file: refused by the same descriptor's stat
    expect(await m.compactFence(p, { leaseHeld: true, awaitingOwner: false })).toBe(false);
    expect(await m.createFenceProof(p.fence).check()).toBe(false);
  } finally { p.done(); }
});

test("FB4 RED (Codex B r1): a sessionless retirement cannot hide a bound live session", async () => {
  const m = await load();
  const hidden = [rec("created", { sessionID: "ses_live" }), rec("retired")];
  expect(m.fenceConsistent(hidden)).toBe(false);
  expect(m.fenceClear(hidden)).toBe(false);
  expect(m.compactionPermitted(hidden, { leaseHeld: true, awaitingOwner: false })).toBe(false);
  expect(m.isMutationCandidate(hidden, "ses_live")).toBe(false);
  expect(m.fenceConsistent([rec("created", { sessionID: "ses_live" }), rec("retired", { sessionID: "ses_other" })])).toBe(false);
  expect(m.fenceConsistent([rec("created", { sessionID: "ses_live" }), rec("retired", { startID: S2, sessionID: "ses_live" })])).toBe(false);
  const named = [rec("reserved"), rec("created", { sessionID: "ses_live" }), rec("retired", { sessionID: "ses_live" })];
  expect(m.fenceClear(named)).toBe(true); // control
});

test("FB5 RED (Codex B r1): an invalid append is refused before any open", async () => {
  const m = await load();
  let opened = 0;
  const io = { open: async (path: string, flags: number, mode?: number) => { opened += 1; return m.defaultFenceIO.open(path, flags, mode); } };
  expect(await m.appendFenceRecord({ dir: "/nonexistent", fence: "/nonexistent/fence" }, rec("reserved", { prompt: "x" }), io)).toBe(false);
  expect(opened).toBe(0);
});

test("FB6 RED (Codex B r2): a sessionless retirement is valid only for an invocation that never left reserved", async () => {
  const m = await load();
  expect(m.fenceConsistent([rec("reserved"), rec("creating"), rec("retired")])).toBe(false); // ambiguous create hidden
  expect(m.fenceConsistent([rec("retired")])).toBe(false);
  expect(m.fenceConsistent([rec("reserved"), rec("created")])).toBe(false); // created must name the session
  expect(m.compactionPermitted([rec("reserved"), rec("creating"), rec("retired")], { leaseHeld: true, awaitingOwner: false })).toBe(false);
  expect(m.fenceClear([rec("reserved"), rec("retired")])).toBe(true); // control: no create was ever sent
});

test("FB7 RED (Codex B r2): an append issued during compaction is serialized, never lost to the truncate", async () => {
  const m = await load();
  const p = scratch();
  try {
    writeFileSync(p.fence, m.encodeFenceRecord(rec("reserved")) + m.encodeFenceRecord(rec("retired")), { mode: 0o600 });
    chmodSync(p.fence, 0o600);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const slowIO = { open: async (path: string, flags: number, mode?: number) => {
      const f = await m.defaultFenceIO.open(path, flags, mode);
      if (flags !== m.FENCE_COMPACT_FLAGS) return f;
      return { ...f, write: (b: Uint8Array, o: number, l: number) => f.write(b, o, l), sync: () => f.sync(), close: () => f.close(), stat: () => f.stat(), readFile: async (e: "utf8") => { const t = await f.readFile(e); await gate; return t; }, truncate: (n: number) => f.truncate(n) };
    } };
    const compaction = m.compactFence(p, { leaseHeld: true, awaitingOwner: false }, slowIO);
    const append = m.appendFenceRecord(p, { ...rec("reserved"), invocationID: I2 } as never);
    release();
    expect(await compaction).toBe(true);
    expect(await append).toBe(true);
    expect(readFileSync(p.fence, "utf8")).toBe(m.encodeFenceRecord({ ...rec("reserved"), invocationID: I2 } as never));
  } finally { p.done(); }
});

test("FB8 RED (Codex B r2): a FIFO or a non-private file at the fence path is refused without hanging or writing", async () => {
  const m = await load();
  const p = scratch();
  try {
    expect(spawnSync("mkfifo", ["-m", "600", p.fence]).status).toBe(0);
    expect(await m.readFence(p.fence)).toEqual({ ok: false });
    expect(await m.appendFenceRecord(p, rec("reserved"))).toBe(false);
    expect(await m.compactFence(p, { leaseHeld: true, awaitingOwner: false })).toBe(false);
    rmSync(p.fence);
    writeFileSync(p.fence, "", { mode: 0o644 });
    chmodSync(p.fence, 0o644);
    expect(await m.appendFenceRecord(p, rec("reserved"))).toBe(false);
    expect(readFileSync(p.fence, "utf8")).toBe("");
    chmodSync(p.fence, 0o600);
    expect(await m.appendFenceRecord(p, rec("reserved"))).toBe(true); // control
  } finally { p.done(); }
}, 5000);

test("integrated review A, B3: a live reservation accounts for its own unretired record; nothing else is accounted", async () => {
  const m = await load();
  const p = scratch();
  try {
    expect(await m.createFenceDurably(p, rec("reserved"))).toBe(true);
    expect(await m.appendFenceRecord(p, rec("prompting", { sessionID: "ses_" + "1".repeat(26) }))).toBe(true);
    const slots = m.createSlots();
    const proof = m.createFenceProof(p.fence, m.defaultFenceIO, () => slots.live());
    expect(await proof.check()).toBe(false); // no live reservation: an orphan of a crashed or settled run
    const release = slots.reserve({ callerSessionID: "ses_c", callID: "call_1", agent: "asi-review-risk", invocationID: I1 })!;
    expect(await proof.check()).toBe(true); // accounted while this process holds the exact live reservation
    expect(await m.appendFenceRecord(p, rec("creating", { invocationID: I2 }))).toBe(true);
    expect(await proof.check()).toBe(false); // another invocation's unretired record is not accounted
    release();
    expect(await m.createFenceProof(p.fence, m.defaultFenceIO, () => new Set([I1, I2])).check()).toBe(true); // control
    expect(await m.createFenceProof(p.fence).check()).toBe(false); // default: nothing is accounted
  } finally { p.done(); }
});
