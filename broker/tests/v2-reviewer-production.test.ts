/**
 * Q178 S4-3a-1 rows (opening plan r4 §0, §0a, §4): the process-wide owner state, NOT wired into production.
 * Fakes and temp directories only: no network, no reviewer server. Each row has its control.
 * Production still passes UNAVAILABLE_SWEEP (row G2). Gate 1: NOT installed (S17).
 */
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { rename as fsRename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const prod = () => import("../../opencode/plugins-v2/lib/reviewer-production.ts");
const own = () => import("../../opencode/plugins-v2/lib/reviewer-ownership.ts");

const LOC = "/reviewer/location";
const AGENTS = new Set(["asi-review-risk"]);
const GEN_OLD = "a".repeat(32);
const START_A = "c".repeat(32), START_B = "d".repeat(32);
const sid = (n: number) => `ses_${String(n).padStart(26, "0")}`;
const inv = (n: number) => n.toString(16).padStart(32, "0");
const OWNER_DIR = "/.local/share/opencode-v2/state/q178-relay-owner";
const DENY = { permission: { read: { [`**${OWNER_DIR}`]: "deny", [`**${OWNER_DIR}/**`]: "deny" } } };

const item = (n: number, state = GEN_OLD) => ({
  id: sid(n), noParent: true, agent: "asi-review-risk", directory: LOC, created: n,
  metadata: { expectedSha256: "0".repeat(64), relayOwner: "q178-reviewer-relay/v1", relayGeneration: state, invocationID: inv(n) },
});
type Item = ReturnType<typeof item>;
const rec = (n: number, state: string, startID = START_A, withSession = true) => ({
  schema: "q178-relay-fence/v1", mainGeneration: GEN_OLD, startID, invocationID: inv(n), state, ...(withSession ? { sessionID: sid(n) } : {}),
});

/** In-memory reviewer server: records every call; scripted faults. */
function fakeApi(items: Item[], faults: { list?: () => unknown; get?: (id: string) => unknown; gate?: Promise<unknown> } = {}) {
  const store = new Map(items.map((i) => [i.id, i]));
  const calls: string[] = [];
  const api = {
    async listPage(cursor: string | null) {
      calls.push(`list:${cursor}`);
      if (faults.gate) await faults.gate;
      const f = faults.list?.(); if (f !== undefined) return f;
      const all = [...store.values()];
      const start = cursor === null ? 0 : all.findIndex((i) => i.id === cursor.split(":")[1]) + 1;
      const slice = all.slice(start, start + 2);
      if (slice.length === 0) return { kind: "ok", value: { items: [], next: null, previous: null } };
      const last = slice[slice.length - 1]!;
      return { kind: "ok", value: { items: slice, next: `n:${last.id}:${last.created}`, previous: `p:${slice[0]!.id}` } };
    },
    async get(id: string) {
      calls.push(`get:${id}`);
      const f = faults.get?.(id); if (f !== undefined) return f;
      const i = store.get(id);
      return i ? { kind: "ok", value: i } : { kind: "absent" };
    },
    async active() { calls.push("active"); return { kind: "ok", value: new Set<string>() }; },
    async interrupt(id: string) { calls.push(`interrupt:${id}`); return { kind: "ok", value: { interrupted: false } }; },
    async remove(id: string) { calls.push(`remove:${id}`); store.delete(id); return { kind: "ok", value: null }; },
  };
  const mutations = () => calls.filter((c) => c.startsWith("interrupt:") || c.startsWith("remove:"));
  return { api: api as never, calls, store, mutations };
}
// The fake cursor is not the pinned wire shape; the real anchor parser needs base64url JSON. Wrap list so it is.
const enc = (id: string, time: number) => Buffer.from(JSON.stringify({ anchor: { id, time, direction: "next" } })).toString("base64url");
function pinned(f: ReturnType<typeof fakeApi>) {
  const raw = f.api as { listPage: (c: string | null) => Promise<any> };
  const wrapped = {
    ...(f.api as object),
    async listPage(cursor: string | null, _s: AbortSignal) {
      const r = await raw.listPage(cursor === null ? null : `n:${JSON.parse(Buffer.from(cursor, "base64url").toString()).anchor.id}:0`);
      if (r.kind !== "ok" || r.value.next === null) return r;
      const [, id, t] = r.value.next.split(":");
      return { kind: "ok", value: { ...r.value, next: enc(id, Number(t)) } };
    },
  };
  return { ...f, api: wrapped as never };
}

const dirs: string[] = [];
const refs: Array<{ dispose(): Promise<void> }> = [];
afterEach(async () => {
  for (const r of refs.splice(0)) await r.dispose().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  delete process.env.OPENCODE_V2_RELAY_HOME;
});

function mkHome(opts: { lease?: boolean; config?: unknown | "bad" | undefined } = {}) {
  const home = mkdtempSync(join(tmpdir(), "q178-s43a1-"));
  dirs.push(home);
  const dir = join(home, ".local/share/opencode-v2/state/q178-relay-owner");
  mkdirSync(dir, { recursive: true });
  if (opts.lease !== false) { writeFileSync(join(dir, "lease"), "", { mode: 0o600 }); chmodSync(join(dir, "lease"), 0o600); }
  const cfgDir = join(home, ".local/share/opencode-v2/config/opencode");
  mkdirSync(cfgDir, { recursive: true });
  const cfg = join(cfgDir, "opencode.json");
  const config = "config" in opts ? opts.config : DENY;
  if (config === "bad") writeFileSync(cfg, "{ not json");
  else if (config !== undefined) writeFileSync(cfg, JSON.stringify(config));
  return { home, dir, fence: join(dir, "fence"), termination: join(dir, "owner-confirmed-termination"), cfg };
}
const writeFence = (path: string, records: unknown[]) => writeFileSync(path, records.map((r) => JSON.stringify(r) + "\n").join(""), { mode: 0o600 });
const writeTermination = (path: string, startID = START_A) =>
  writeFileSync(path, JSON.stringify({ schema: "q178-owner-termination/v1", mainGeneration: GEN_OLD, startID }), { mode: 0o600 });
const readRecords = (path: string) => readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

type Overrides = Record<string, unknown>;
async function open(h: ReturnType<typeof mkHome>, f: ReturnType<typeof fakeApi>, over: Overrides & { startID?: () => string } = {}) {
  for (const r of refs.splice(0)) await r.dispose(); // the owner is one per process: end the previous scenario
  const { acquireOwnerReference } = await prod();
  const p = pinned(f);
  const state = { attests: 0, startID: START_A, refusals: [] as string[] };
  const { startID: _s, ...rest } = over;
  const ref = await acquireOwnerReference({
    home: h.home,
    attest: async () => { state.attests += 1; return { ok: true, value: { startID: over.startID ? over.startID() : state.startID, api: p.api } }; },
    currentStartID: async () => (over.startID ? over.startID() : state.startID),
    location: LOC, agents: AGENTS, live: () => new Set<string>(),
    onRefuse: (r: string) => state.refusals.push(r),
    ...rest,
  } as never);
  refs.push(ref);
  return { ref, state, calls: p.calls, mutations: p.mutations, store: p.store };
}

test("P1: no lease file or a non-qualifying lease refuses cleanup_blocked with zero HTTP; control: a qualifying lease admits", async () => {
  const h = mkHome({ lease: false });
  const a = await open(h, fakeApi([item(1)]));
  const r = await a.ref.admit({ agent: "asi-review-risk" });
  expect(r).toEqual({ ok: false, code: "cleanup_blocked", reason: "lease" });
  expect(a.calls.length).toBe(0);
  expect(a.state.attests).toBe(0);
  await a.ref.dispose();
  // Non-qualifying: a lease file with mode 0644.
  const h2 = mkHome();
  chmodSync(join(h2.dir, "lease"), 0o644);
  const b = await open(h2, fakeApi([]));
  expect(await b.ref.admit({ agent: "x" })).toEqual({ ok: false, code: "cleanup_blocked", reason: "lease" });
  await b.ref.dispose();
  // Control.
  const h3 = mkHome();
  const c = await open(h3, fakeApi([]));
  const ok = await c.ref.admit({ agent: "x" });
  expect(ok.ok).toBe(true);
});

test("P1b: the home comes from OPENCODE_V2_RELAY_HOME only; absent refuses every admission and never falls back to HOME", async () => {
  const { acquireOwnerReference } = await prod();
  const h = mkHome();
  delete process.env.OPENCODE_V2_RELAY_HOME;
  const savedHome = process.env.HOME;
  process.env.HOME = h.home; // a valid home exists, but it must not be used
  let attests = 0;
  try {
    const ref = await acquireOwnerReference({
      attest: async () => { attests += 1; return { ok: false, cause: "transport" }; }, currentStartID: async () => START_A,
      location: LOC, agents: AGENTS,
    } as never);
    refs.push(ref);
    expect(await ref.admit({ agent: "x" })).toEqual({ ok: false, code: "cleanup_blocked", reason: "no_home" });
    expect(attests).toBe(0);
    await ref.dispose();
    // Control: with the variable set the same home admits.
    process.env.OPENCODE_V2_RELAY_HOME = h.home;
    const f = fakeApi([]);
    const ref2 = await acquireOwnerReference({
      attest: async () => ({ ok: true, value: { startID: START_A, api: pinned(f).api } }), currentStartID: async () => START_A,
      location: LOC, agents: AGENTS, live: () => new Set<string>(),
    } as never);
    refs.push(ref2);
    expect((await ref2.admit({ agent: "x" })).ok).toBe(true);
  } finally {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  }
});

test("P2: two instances in one process share one lease and one generation; a second holder cannot take the lease; release frees it", async () => {
  const { acquireOwnerReference } = await prod();
  const { acquireLease, relayOwnerPaths } = await own();
  const h = mkHome();
  let acquires = 0;
  const counted = async (path: string, seams?: unknown) => { acquires += 1; return acquireLease(path, seams as never); };
  const mk = (f: ReturnType<typeof fakeApi>) => acquireOwnerReference({
    home: h.home, acquireLease: counted, attest: async () => ({ ok: true, value: { startID: START_A, api: pinned(f).api } }),
    currentStartID: async () => START_A, location: LOC, agents: AGENTS, live: () => new Set<string>(),
  } as never);
  const r1 = await mk(fakeApi([])); refs.push(r1);
  const r2 = await mk(fakeApi([])); refs.push(r2);
  expect(acquires).toBe(1);
  expect(r1.mainGeneration).toBe(r2.mainGeneration);
  expect(r1.mainGeneration).toMatch(/^[0-9a-f]{32}$/);
  expect((await r1.admit({ agent: "x" })).ok).toBe(true);
  expect((await r2.admit({ agent: "x" })).ok).toBe(true);
  // A second process (a second open file description) cannot take the lease.
  expect(await acquireLease(relayOwnerPaths(h.home).lease)).toBeUndefined();
  await r1.dispose();
  expect((await r2.admit({ agent: "x" })).ok).toBe(true); // still referenced
  expect(await acquireLease(relayOwnerPaths(h.home).lease)).toBeUndefined();
  await r2.dispose();
  const after = await acquireLease(relayOwnerPaths(h.home).lease);
  expect(after).toBeDefined(); // control: released with the last reference
  await after?.release();
});

test("P3: a refused sweep refuses and is not retried on the same startID; a new startID retries once; a clean sweep admits", async () => {
  const h = mkHome();
  let broken = true;
  const f = fakeApi([], { list: () => (broken ? { kind: "failed" } : undefined) });
  let start = START_A;
  const o = await open(h, f, { startID: () => start });
  const listCount = () => o.calls.filter((c) => c.startsWith("list:")).length;
  expect(await o.ref.admit({ agent: "x" })).toEqual({ ok: false, code: "cleanup_blocked", reason: "sweep" });
  expect(listCount()).toBe(1);
  broken = false; // the fault is gone, but the same startID gets no retry
  expect(await o.ref.admit({ agent: "x" })).toEqual({ ok: false, code: "cleanup_blocked", reason: "sweep" });
  expect(listCount()).toBe(1);
  start = START_B; // a new listener generation: one new try
  expect((await o.ref.admit({ agent: "x" })).ok).toBe(true);
  expect(listCount()).toBeGreaterThan(1);
  const after = listCount();
  expect((await o.ref.admit({ agent: "x" })).ok).toBe(true); // proved: single flight, no second sweep
  expect(listCount()).toBe(after);
});

test("P4: B1e absent, not deny or bad JSON refuses before any sweep mutation; both patterns present admits (cached by inode and mtime)", async () => {
  const stale = () => fakeApi([item(1)]);
  const variants: Array<[string, unknown]> = [
    ["absent", undefined], ["bad json", "bad"],
    ["not deny", { permission: { read: { [`**${OWNER_DIR}`]: "deny", [`**${OWNER_DIR}/**`]: "allow" } } }],
    ["one pattern", { permission: { read: { [`**${OWNER_DIR}`]: "deny" } } }],
    ["no permission", {}],
  ];
  for (const [name, config] of variants) {
    const h = mkHome({ config });
    writeFence(h.fence, [rec(1, "created")]);
    const o = await open(h, stale());
    const r = await o.ref.admit({ agent: "x" });
    expect({ name, r }).toEqual({ name, r: { ok: false, code: "cleanup_blocked", reason: "opening" } });
    expect({ name, calls: o.calls.length, attests: o.state.attests }).toEqual({ name, calls: 0, attests: 0 });
    await o.ref.dispose();
  }
  // Control and cache: present admits; a rewrite with a new mtime is read again and refuses.
  const h = mkHome();
  const o = await open(h, fakeApi([]));
  expect((await o.ref.admit({ agent: "x" })).ok).toBe(true);
  writeFileSync(h.cfg, JSON.stringify({ permission: { read: {} } }));
  utimesSync(h.cfg, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  expect(await o.ref.admit({ agent: "x" })).toEqual({ ok: false, code: "cleanup_blocked", reason: "opening" });
});

test("P5: a dirty fence without a termination record refuses; a matching record, a new startID and a full clean sweep admit", async () => {
  const h = mkHome();
  writeFence(h.fence, [rec(1, "prompting")]);
  const o = await open(h, fakeApi([]), { startID: () => START_B });
  expect(await o.ref.admit({ agent: "x" })).toEqual({ ok: false, code: "cleanup_blocked", reason: "fence_not_clear" });
  expect(readRecords(h.fence).length).toBe(1);
  writeTermination(h.termination, START_A);
  expect((await o.ref.admit({ agent: "x" })).ok).toBe(true);
  expect(existsSync(h.termination)).toBe(false);
  expect(readRecords(h.fence)).toEqual([]);
  // Control: the same attested startID as the fenced one never recovers.
  const h2 = mkHome();
  writeFence(h2.fence, [rec(1, "prompting")]);
  writeTermination(h2.termination, START_A);
  const o2 = await open(h2, fakeApi([]), { startID: () => START_A });
  expect(await o2.ref.admit({ agent: "x" })).toEqual({ ok: false, code: "cleanup_blocked", reason: "termination_latch" });
  expect(existsSync(h2.termination)).toBe(true);
});

test("P5b: a lost POST (ambiguous creating) with a nonempty sweep stays blocked without owner termination; control: termination admits", async () => {
  const h = mkHome();
  writeFence(h.fence, [rec(1, "creating", START_A, false)]);
  const f = fakeApi([item(1)]);
  const o = await open(h, f, { startID: () => START_B });
  const r = await o.ref.admit({ agent: "x" });
  expect(r).toEqual({ ok: false, code: "cleanup_blocked", reason: "fence_not_clear" });
  expect(o.mutations()).toEqual([`remove:${sid(1)}`]); // the sweep removed the orphan, yet it never retires the record
  expect(readRecords(h.fence).map((x) => x.state)).toEqual(["creating"]);
  writeTermination(h.termination, START_A);
  expect((await o.ref.admit({ agent: "x" })).ok).toBe(true);
});

test("P5c: partial recovery refuses even when the fence rereads clear; a second admission and a new instance both refuse; control: a later recovered run admits", async () => {
  const { acquireOwnerReference } = await prod();
  const h = mkHome();
  writeFence(h.fence, [rec(1, "prompting")]);
  writeTermination(h.termination, START_A);
  let removeFails = true;
  const recovery = { remove: async (p: string) => { if (removeFails && p === h.termination) throw new Error("x"); rmSync(p, { force: true }); } };
  const o = await open(h, fakeApi([]), { startID: () => START_B, recovery });
  expect(await o.ref.admit({ agent: "x" })).toEqual({ ok: false, code: "cleanup_blocked", reason: "termination_latch" });
  expect(readRecords(h.fence)).toEqual([]); // the fence now rereads clear
  expect(existsSync(h.termination)).toBe(true);
  expect(await o.ref.admit({ agent: "x" })).toEqual({ ok: false, code: "cleanup_blocked", reason: "termination_latch" }); // (a)
  await o.ref.dispose();
  const f2 = fakeApi([]);
  const n = await acquireOwnerReference({
    home: h.home, attest: async () => ({ ok: true, value: { startID: START_B, api: pinned(f2).api } }), currentStartID: async () => START_B,
    location: LOC, agents: AGENTS, live: () => new Set<string>(), recovery,
  } as never);
  refs.push(n);
  expect(await n.admit({ agent: "x" })).toEqual({ ok: false, code: "cleanup_blocked", reason: "termination_latch" }); // (b)
  await n.dispose();
  // Control: an unchanged first run (rename fails) leaves the fence; the later run recovers and admits once.
  const h2 = mkHome();
  writeFence(h2.fence, [rec(1, "prompting")]);
  writeTermination(h2.termination, START_A);
  let renameFails = true;
  const o2 = await open(h2, fakeApi([]), { startID: () => START_B, recovery: { rename: async (a: string, b: string) => { if (renameFails) throw new Error("x"); await fsRename(a, b); } } });
  expect((await o2.ref.admit({ agent: "x" })).ok).toBe(false);
  expect(readRecords(h2.fence).length).toBe(1);
  renameFails = false;
  expect((await o2.ref.admit({ agent: "x" })).ok).toBe(true);
  expect(existsSync(h2.termination)).toBe(false);
});

test("P10: a lease or opening failure sends zero interrupt and zero DELETE even with stale sessions present; control: healthy sweeps them", async () => {
  const mk = () => { const h = mkHome(); writeFence(h.fence, [rec(1, "created")]); return h; };
  const h1 = mk();
  const o1 = await open(h1, fakeApi([item(1)]), { acquireLease: async () => ({ identity: () => ({ dev: 1, ino: 1 }), verify: async () => false, release: async () => {} }) });
  expect((await o1.ref.admit({ agent: "x" })).ok).toBe(false);
  expect(o1.calls.length).toBe(0);
  const h2 = mkHome({ config: "bad" });
  writeFence(h2.fence, [rec(1, "created")]);
  const o2 = await open(h2, fakeApi([item(1)]));
  expect((await o2.ref.admit({ agent: "x" })).ok).toBe(false);
  expect(o2.mutations()).toEqual([]);
  const h3 = mk();
  const o3 = await open(h3, fakeApi([item(1)]));
  expect((await o3.ref.admit({ agent: "x" })).ok).toBe(true);
  expect(o3.mutations()).toEqual([`remove:${sid(1)}`]);
});

test("P11: dispose aborts in-flight work and waits for its settlement before the lease is released", async () => {
  const events: string[] = [];
  let finish: () => void = () => {};
  const settled = new Promise<void>((r) => { finish = r; });
  const lease = { identity: () => ({ dev: 1, ino: 1 }), verify: async () => true, release: async () => { events.push("release"); } };
  const h = mkHome();
  const o = await open(h, fakeApi([]), { acquireLease: async () => lease });
  const un = o.ref.registerInFlight({ abort: () => { events.push("abort"); setTimeout(() => { events.push("settled"); finish(); }, 20); }, settled });
  expect(un).toBeInstanceOf(Function);
  await o.ref.dispose();
  expect(events).toEqual(["abort", "settled", "release"]);
  // Control: after dispose no registration is accepted.
  expect(o.ref.registerInFlight({ abort() {}, settled: Promise.resolve() })).toBeUndefined();
});

test("P12: a known-id record is retired only after authenticated absence, also when already absent; a failed read keeps it", async () => {
  const h = mkHome();
  writeFence(h.fence, [rec(1, "closed"), rec(2, "prompted")]);
  const o = await open(h, fakeApi([])); // both sessions are already absent
  expect((await o.ref.admit({ agent: "x" })).ok).toBe(true);
  expect(o.calls.filter((c) => c.startsWith("get:")).sort()).toEqual([`get:${sid(1)}`, `get:${sid(2)}`]);
  expect(readRecords(h.fence).filter((r) => r.state === "retired").map((r) => r.invocationID)).toEqual([inv(1), inv(2)]);
  // Negative: the absence read fails (not an authenticated absence) => no retirement.
  const h2 = mkHome();
  writeFence(h2.fence, [rec(1, "closed")]);
  const o2 = await open(h2, fakeApi([], { get: () => ({ kind: "failed" }) }));
  expect(await o2.ref.admit({ agent: "x" })).toEqual({ ok: false, code: "cleanup_blocked", reason: "retire" });
  expect(readRecords(h2.fence).map((r) => r.state)).toEqual(["closed"]);
  // Negative: an ambiguous record is never retired by this path, even though its session is absent.
  const h3 = mkHome();
  writeFence(h3.fence, [rec(1, "prompting")]);
  const o3 = await open(h3, fakeApi([]));
  expect((await o3.ref.admit({ agent: "x" })).ok).toBe(false);
  expect(readRecords(h3.fence).map((r) => r.state)).toEqual(["prompting"]);
});

test("P15: a lease inode replaced during admission refuses at sweep entry with no mutation; control: a stable lease sweeps", async () => {
  const h = mkHome();
  writeFence(h.fence, [rec(1, "created")]);
  let n = 0;
  const lease = { identity: () => ({ dev: 1, ino: 1 }), verify: async () => { n += 1; return n < 2; }, release: async () => {} };
  const o = await open(h, fakeApi([item(1)]), { acquireLease: async () => lease });
  expect(await o.ref.admit({ agent: "x" })).toEqual({ ok: false, code: "cleanup_blocked", reason: "lease_changed" });
  expect(o.mutations()).toEqual([]);
  expect(o.calls.filter((c) => c.startsWith("list:")).length).toBe(0);
  // The attested startID changing before the sweep is the same refusal.
  const h2 = mkHome();
  writeFence(h2.fence, [rec(1, "created")]);
  const o2 = await open(h2, fakeApi([item(1)]), { currentStartID: async () => START_B });
  expect(await o2.ref.admit({ agent: "x" })).toEqual({ ok: false, code: "cleanup_blocked", reason: "start_id_changed" });
  expect(o2.mutations()).toEqual([]);
  // Control.
  const h3 = mkHome();
  writeFence(h3.fence, [rec(1, "created")]);
  const o3 = await open(h3, fakeApi([item(1)]));
  expect((await o3.ref.admit({ agent: "x" })).ok).toBe(true);
  expect(o3.mutations().length).toBe(1);
});

test("P16: a dispose during the sweep drains the pending admission first and releases the lease last", async () => {
  const events: string[] = [];
  let open_: () => void = () => {};
  const gate = new Promise<void>((r) => { open_ = r; });
  const lease = { identity: () => ({ dev: 1, ino: 1 }), verify: async () => true, release: async () => { events.push("release"); } };
  const h = mkHome();
  writeFence(h.fence, [rec(1, "closed")]);
  const o = await open(h, fakeApi([], { gate }), { acquireLease: async () => lease });
  const admission = o.ref.admit({ agent: "x" }).then((r) => { events.push("admit"); return r; });
  await new Promise((r) => setTimeout(r, 20)); // the sweep waits on the gate
  expect(o.calls.some((c) => c.startsWith("list:"))).toBe(true);
  const disposing = o.ref.dispose().then(() => events.push("disposed"));
  await new Promise((r) => setTimeout(r, 20));
  expect(events).toEqual([]); // dispose waits for the pending admission
  open_();
  const r = await admission;
  await disposing;
  expect(r).toEqual({ ok: false, code: "cleanup_blocked", reason: "closing" });
  expect(events).toEqual(["admit", "release", "disposed"]);
  expect(readRecords(h.fence).map((x) => x.state)).toEqual(["closed"]); // no mutation after closing
  // A later admission refuses closing.
  expect(await o.ref.admit({ agent: "x" })).toEqual({ ok: false, code: "cleanup_blocked", reason: "closing" });
});

test("P-leak: refusals carry only a fixed code and reason; no path or id appears", async () => {
  const h = mkHome({ config: "bad" });
  writeFence(h.fence, [rec(1, "created")]);
  const o = await open(h, fakeApi([item(1)]));
  const r = await o.ref.admit({ agent: "x" });
  expect(Object.keys(r).sort()).toEqual(["code", "ok", "reason"]);
  const text = JSON.stringify(r);
  expect(text.includes(h.home)).toBe(false);
  expect(text.includes(sid(1))).toBe(false);
  // Control: the probe sees a path when one is present.
  expect(JSON.stringify({ p: h.home }).includes(h.home)).toBe(true);
});

test("G2: production still passes UNAVAILABLE_SWEEP, does not import the new module, and the main inventory lists it", () => {
  const transport = readFileSync(join(ROOT, "opencode/plugins-v2/reviewer-relay-transport.ts"), "utf8");
  expect(transport).toContain("createOwnershipGate({ sweep: UNAVAILABLE_SWEEP })");
  expect(transport.includes("reviewer-production")).toBe(false);
  const relay = readFileSync(join(ROOT, "opencode/plugins-v2/lib/relay-v2.ts"), "utf8");
  expect(relay.includes("reviewer-production")).toBe(false);
  // Control: the importing predicate does match a module that imports the new file's neighbour.
  expect(transport.includes("reviewer-ownership")).toBe(true);
  const conf = readFileSync(join(ROOT, "scripts/secure-launcher-v2.conf"), "utf8");
  expect(conf.split("\n").filter((l) => l.trim() === '"opencode/plugins-v2/lib/reviewer-production.ts|lib/reviewer-production.ts"').length).toBe(1);
});

// ---- Codex S4-3a-1 r1 fixes ----

test("P2b (r1 B1): two CONCURRENT first references share one lease acquisition and one owner; control: both admit", async () => {
  for (const r of refs.splice(0)) await r.dispose();
  const { acquireOwnerReference } = await prod();
  const { acquireLease } = await own();
  const h = mkHome();
  const f = pinned(fakeApi([]));
  let acquisitions = 0;
  const deps = {
    home: h.home,
    acquireLease: async (p: string, s?: unknown) => { acquisitions += 1; await new Promise((r) => setTimeout(r, 20)); return acquireLease(p, s as never); },
    attest: async () => ({ ok: true, value: { startID: START_A, api: f.api } }), currentStartID: async () => START_A,
    location: LOC, agents: AGENTS, live: () => new Set<string>(),
  } as never;
  const [a, b] = await Promise.all([acquireOwnerReference(deps), acquireOwnerReference(deps)]);
  refs.push(a, b);
  expect(acquisitions).toBe(1);
  expect(a.mainGeneration).toBe(b.mainGeneration);
  expect((await a.admit({ agent: "x" })).ok).toBe(true);
  expect((await b.admit({ agent: "x" })).ok).toBe(true);
});

test("P15b (r1 B2): a lease inode replaced WHILE the startID read waits refuses lease_changed with no sweep call; control: stable lease sweeps", async () => {
  const h = mkHome();
  const f = fakeApi([item(1)]);
  let swap = true;
  const a = await open(h, f, {
    currentStartID: async () => {
      if (swap) { // replace the leased inode during the read
        const lease = join(h.dir, "lease");
        writeFileSync(lease + ".new", "", { mode: 0o600 });
        await fsRename(lease + ".new", lease);
      }
      return START_A;
    },
  });
  expect(await a.ref.admit({ agent: "x" })).toEqual({ ok: false, code: "cleanup_blocked", reason: "lease_changed" });
  expect(a.calls.filter((c) => c.startsWith("list:")).length).toBe(0);
  expect(a.mutations().length).toBe(0);
  // Control: a fresh owner with a stable lease sweeps.
  swap = false;
  const h2 = mkHome();
  const b = await open(h2, fakeApi([]), { currentStartID: async () => START_A });
  expect((await b.ref.admit({ agent: "x" })).ok).toBe(true);
  expect(b.calls.some((c) => c.startsWith("list:"))).toBe(true);
});

test("P17 (r1 B3): a stalled retirement GET settles as a refusal at the cleanup deadline, frees the mutex and lets dispose finish; control: a prompt absence retires", async () => {
  const h = mkHome();
  writeFence(h.fence, [rec(1, "closed")]);
  const never = new Promise<unknown>(() => {});
  const f = fakeApi([], { get: () => never });
  const a = await open(h, f, { retireBudgetMs: 30 });
  const t0 = Date.now();
  expect(await a.ref.admit({ agent: "x" })).toEqual({ ok: false, code: "cleanup_blocked", reason: "retire" });
  expect(Date.now() - t0).toBeLessThan(2000);
  expect(readRecords(h.fence).some((r) => r.state === "retired")).toBe(false);
  await a.ref.dispose(); // must not hang on the stalled GET
  // Control: authenticated absence retires the known-id record.
  const h2 = mkHome();
  writeFence(h2.fence, [rec(1, "closed")]);
  const b = await open(h2, fakeApi([]), { retireBudgetMs: 30 });
  expect((await b.ref.admit({ agent: "x" })).ok).toBe(true);
  expect(readRecords(h2.fence).some((r) => r.state === "retired")).toBe(true);
});

// ---- Codex S4-3a-1 r2 fixes (Tier 2, D43 cap) ----

test("P15c (r2 B2): a lease inode replaced WHILE the sweep's fence read waits refuses with no list call and no mutation; control: stable lease sweeps", async () => {
  const { defaultFenceIO } = await own();
  const h = mkHome();
  let swapped = false;
  const fenceIO = {
    open: async (path: string, flags: number, mode?: number) => {
      if (!swapped) {
        swapped = true;
        const lease = join(h.dir, "lease");
        writeFileSync(lease + ".new", "", { mode: 0o600 });
        await fsRename(lease + ".new", lease);
      }
      return defaultFenceIO.open(path, flags, mode);
    },
  };
  const a = await open(h, fakeApi([item(1)]), { fenceIO });
  const r = await a.ref.admit({ agent: "x" });
  expect(r.ok).toBe(false);
  expect(swapped).toBe(true);
  expect(a.calls.filter((c) => c.startsWith("list:")).length).toBe(0);
  expect(a.mutations().length).toBe(0);
  const h2 = mkHome();
  const b = await open(h2, fakeApi([]), { fenceIO: defaultFenceIO });
  expect((await b.ref.admit({ agent: "x" })).ok).toBe(true);
});

test("P18 (r2 N1): a retirement append that outlives the admission deadline completes before dispose releases the lease", async () => {
  const { defaultFenceIO, acquireLease } = await own();
  const h = mkHome();
  writeFence(h.fence, [rec(1, "closed")]);
  const events: string[] = [];
  let appendOpens = 0;
  const fenceIO = {
    open: async (path: string, flags: number, mode?: number) => {
      const isAppend = (flags & 0o2000) !== 0; // O_APPEND
      if (isAppend) { appendOpens += 1; await new Promise((r) => setTimeout(r, 120)); }
      const f = await defaultFenceIO.open(path, flags, mode);
      if (!isAppend) return f;
      return { ...f, stat: f.stat.bind(f), readFile: f.readFile?.bind(f), write: f.write?.bind(f), sync: f.sync?.bind(f), datasync: (f as any).datasync?.bind(f),
        close: async () => { await f.close(); events.push("append-closed"); } } as never;
    },
  };
  const a = await open(h, fakeApi([]), {
    fenceIO, retireBudgetMs: 30,
    acquireLease: async (p: string, s?: unknown) => {
      const l = await acquireLease(p, s as never);
      return l && { identity: () => l.identity(), verify: () => l.verify(), release: async () => { events.push("lease-released"); await l.release(); } };
    },
  });
  expect(await a.ref.admit({ agent: "x" })).toEqual({ ok: false, code: "cleanup_blocked", reason: "retire" });
  expect(appendOpens).toBe(1);
  await a.ref.dispose();
  expect(events.indexOf("lease-released")).toBeGreaterThan(-1);
  expect(events.indexOf("append-closed")).toBeGreaterThan(-1);
  expect(events.indexOf("append-closed")).toBeLessThan(events.indexOf("lease-released"));
});
