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

// ======================================================================================================
// Q178 S4-3a-2 rows (opening plan r4 §0 B4/B5, §3.4, §4): the invocation runner, NOT wired. Fakes only.
// ======================================================================================================
import { realpathSync } from "node:fs";

const clientMod = () => import("../../opencode/plugins-v2/lib/reviewer-server-client.ts");
const coreMod = () => import("../../opencode/plugins/lib/reviewer-relay-core.ts");
const WIRE = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/q178-s4-readback-wire-v1.json"), "utf8"));
const AGENT = "asi-review-risk";
const MODEL = { providerID: "q178stub", id: "stub-model", variant: "medium" };
const HOST_PROMPT = "GENTLE_AI_REVIEW_PROVIDER_TASK host-authored task";
const MATERIALISED = `GENTLE_AI_REVIEW_PROVIDER_MATERIALIZATION {"task_prompt":"x"}\nCANARY_PROMPT bytes é中  trailing  `;
const REVIEW_TEXT = "q178 readback part-B";
const msgCursor = (id: string) => Buffer.from(JSON.stringify({ id, order: "desc", direction: "next" })).toString("base64url");
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

/** One reviewer server that serves the sweep (empty list) and one scripted invocation per `create`. */
async function invApi(opts: { text?: string; faults?: Record<string, (n: number) => unknown>; gateCreate?: Promise<unknown>; onWait?: () => void } = {}) {
  const c = await clientMod();
  const text = opts.text ?? MATERIALISED;
  const records = (clone(WIRE.messagesOk.data) as Record<string, unknown>[]).map((r) => (r.type === "user" ? { ...r, text } : r));
  const calls: string[] = [];
  const counts: Record<string, number> = {};
  const fault = (k: string) => { counts[k] = (counts[k] ?? 0) + 1; return opts.faults?.[k]?.(counts[k]); };
  let session: Record<string, unknown> | null = null;
  let running = false, ran = false, deleted = false;
  const sid = "ses_" + "1".repeat(26);
  const api = {
    async listPage() { calls.push("list"); return { kind: "ok", value: { items: [], next: null, previous: null } }; },
    async create(body: Record<string, unknown>) {
      calls.push(`create:${JSON.stringify(body)}`);
      if (opts.gateCreate) await opts.gateCreate;
      const f = fault("create"); if (f !== undefined) return f;
      deleted = false; ran = false; running = false;
      session = { id: sid, agent: body.agent, model: body.model, title: body.title, metadata: body.metadata, location: body.location, permissions: body.permissions, time: { created: 1, updated: 1 } };
      return { kind: "ok", value: c.parseSessionItem(session) };
    },
    async get(id: string) {
      calls.push(`get:${id}`);
      const f = fault("get"); if (f !== undefined) return f;
      if (deleted || session === null) return { kind: "absent" };
      return { kind: "ok", value: c.parseSessionItem(ran ? { ...session, outcome: "succeeded" } : session) };
    },
    async prompt(id: string, t: string) {
      calls.push(`prompt:${id}:${t}`);
      running = true;
      const userID = records.find((r) => r.type === "user")?.id ?? WIRE.promptAck.body.data.id;
      return { kind: "ok", value: c.parsePromptAck({ data: { ...clone(WIRE.promptAck.body.data), id: userID, sessionID: id, payload: { text: t } } }) };
    },
    async wait(id: string) { calls.push(`wait:${id}`); opts.onWait?.(); const f = fault("wait"); if (f !== undefined) return f; running = false; ran = true; return { kind: "ok", value: null }; },
    async active() { calls.push("active"); return { kind: "ok", value: new Set(running ? [sid] : []) }; },
    async interrupt(id: string) { calls.push(`interrupt:${id}`); running = false; return { kind: "ok", value: { interrupted: true } }; },
    async remove(id: string) { calls.push(`remove:${id}`); const f = fault("remove"); if (f !== undefined) return f; deleted = true; return { kind: "ok", value: null }; },
    async messages(_id: string, limit: number, cursor: string | null, _s?: AbortSignal, _max?: number) {
      calls.push(`messages:${limit}`);
      const start = cursor === null ? 0 : records.findIndex((r) => msgCursor(r.id as string) === cursor) + 1;
      const slice = records.slice(start, start + limit);
      const raw = slice.length === 0 ? { data: [], cursor: { previous: null, next: null } } : { data: slice, cursor: { previous: "p", next: msgCursor(slice[slice.length - 1]!.id as string) } };
      const page = c.parseMessagePage(raw);
      return page === undefined ? { kind: "failed" } : { kind: "ok", value: { ...page, bytes: JSON.stringify(raw).length } };
    },
  };
  return { api, calls, creates: () => calls.filter((x) => x.startsWith("create:")).map((x) => JSON.parse(x.slice(7))), sid };
}

/** The Go transport child: sends the prompt frame on the start frame, a result on COMPLETE, then closes. */
async function fakeSpawn(opts: { exit?: { code: number | null; signal?: string | null }; closeGate?: Promise<unknown>; killGate?: Promise<unknown>; stderr?: string; resultOutput?: (o: string) => string; extraFrame?: boolean; noResult?: boolean; afterResult?: () => void; throwOnSpawn?: boolean; silent?: boolean } = {}) {
  const core = await coreMod();
  const spawns: Array<{ command: string; argv: readonly string[]; cwd: string; env: Record<string, string> }> = [];
  const starts: Array<Record<string, unknown>> = [];
  const completes: Array<Record<string, unknown>> = [];
  const log = { kills: 0, closed: 0 };
  const frame = (o: Record<string, unknown>) => Buffer.from(JSON.stringify({ schema: core.TRANSPORT_SCHEMA, ...o }) + "\n");
  const spawn = (spec: (typeof spawns)[number], h: { stdout: (b: Buffer) => void; stderr: (b: Buffer) => void; error: (c: unknown) => void; close: (c: number | null, s: string | null) => void }) => {
    if (opts.throwOnSpawn) throw new Error("CANARY_SPAWN_THROW /secret/path");
    spawns.push(spec);
    let done = false;
    const close = (code: number | null, signal: string | null) => { if (done) return; done = true; log.closed += 1; h.close(code, signal); };
    return {
      write: (data: string) => {
        starts.push(JSON.parse(data));
        if (opts.silent) return; // never sends the prompt frame: only the core deadline ends it
        queueMicrotask(() => h.stdout(frame({ operation: core.TRANSPORT_OPERATIONS.prompt, nonce: "n1", prompt: MATERIALISED })));
      },
      end: (data: string) => {
        const f = JSON.parse(data); completes.push(f);
        setTimeout(async () => {
          if (opts.stderr) h.stderr(Buffer.from(opts.stderr));
          if (opts.noResult) { if (opts.closeGate) await opts.closeGate; const e0 = opts.exit ?? { code: 0 }; close(e0.code, e0.signal ?? null); return; }
          h.stdout(frame({ operation: core.TRANSPORT_OPERATIONS.result, output: (opts.resultOutput ?? ((o: string) => `GO:${o}`))(f.output as string) }));
          if (opts.extraFrame) h.stdout(frame({ operation: core.TRANSPORT_OPERATIONS.result, output: "again" }));
          opts.afterResult?.();
          if (opts.closeGate) await opts.closeGate;
          const e = opts.exit ?? { code: 0 };
          close(e.code, e.signal ?? null);
        }, 0);
      },
      kill: () => { log.kills += 1; setTimeout(async () => { if (opts.killGate) await opts.killGate; close(null, "SIGTERM"); }, 0); },
    };
  };
  return { spawn: spawn as never, spawns, starts, completes, log };
}

async function invoker(over: { api?: Awaited<ReturnType<typeof invApi>>; spawn?: Awaited<ReturnType<typeof fakeSpawn>>; host?: Record<string, unknown>; slots?: unknown; agents?: unknown; readiness?: () => Promise<string>; deadlineMs?: number; inv?: Record<string, unknown> } = {}) {
  const m = await own();
  const p = await prod();
  const h = mkHome();
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "q178-s43a2-cwd-")));
  dirs.push(cwd);
  const slots = (over.slots as ReturnType<typeof m.createSlots> | undefined) ?? m.createSlots(4);
  const api = over.api ?? (await invApi());
  const spawn = over.spawn ?? (await fakeSpawn());
  const o = await open(h, { api: api.api, calls: [], store: new Map(), mutations: () => [] } as never, { live: () => slots.live() });
  const seen = { permission: 0, rootDepth: 0, bind: 0, refusals: [] as string[] };
  const invoker = p.createInvoker({
    owner: o.ref, home: h.home, location: LOC_INV, slots, spawn: spawn.spawn, runtimeDirectory: "/usr/bin", env: {}, deadlineMs: over.deadlineMs,
    host: { permission: async () => { seen.permission += 1; return true; }, rootDepth: async () => { seen.rootDepth += 1; return cwd; }, ...over.host },
    bind: (att: { api: unknown }) => { seen.bind += 1; return { api: att.api as never, agents: (over.agents as never) ?? { [AGENT]: { providerID: MODEL.providerID, id: MODEL.id, variant: MODEL.variant } }, readiness: (over.readiness as never) ?? (async () => "ok") }; },
    onRefuse: (r: string) => seen.refusals.push(r),
    ...over.inv,
  } as never);
  const req = (n = 1, extra: Record<string, unknown> = {}) => ({ binding: { callerSessionID: "ses_caller", callID: `call_${n}`, agent: AGENT }, prompt: HOST_PROMPT, ...extra });
  return { invoker, h, o, api, spawn, slots, seen, cwd, req };
}
const LOC_INV = "/fixture/location";

test("P6: happy path sends the Go prompt bytes exactly; one create, prompt, readback, DELETE; fence retired; COMPLETE once; the result is Go's admitted value", async () => {
  const x = await invoker();
  const r = await x.invoker.invoke(x.req());
  expect(r).toEqual({ ok: true, output: `GO:${REVIEW_TEXT}` });
  // The Go child: fixed binary, fixed argv, host prompt in the start frame only, one COMPLETE with the exact bytes.
  const core = await coreMod();
  expect(x.spawn.spawns.length).toBe(1);
  expect(x.spawn.spawns[0]!.command).toBe(core.TRANSPORT_BINARY);
  expect([...x.spawn.spawns[0]!.argv]).toEqual([...core.TRANSPORT_ARGV]);
  expect(x.spawn.starts[0]!.prompt).toBe(HOST_PROMPT);
  expect(x.spawn.completes.length).toBe(1);
  expect(x.spawn.completes[0]!.output).toBe(REVIEW_TEXT);
  // The reviewer server: the materialised prompt byte for byte; one create, one prompt, one DELETE.
  expect(x.api.calls.filter((c) => c === `prompt:${x.api.sid}:${MATERIALISED}`).length).toBe(1);
  expect(x.api.calls.filter((c) => c.startsWith("create:")).length).toBe(1);
  expect(x.api.calls.filter((c) => c.startsWith("remove:")).length).toBe(1);
  expect(x.api.creates()[0].model).toEqual(MODEL); // from the attested record agents[agent]
  const states = readRecords(x.h.fence).map((f: { state: string }) => f.state);
  expect(states).toEqual(["creating", "created", "prompting", "prompted", "reading", "closed", "retired"]);
  expect(readRecords(x.h.fence).every((f: { startID: string; mainGeneration: string }) => f.startID === START_A && f.mainGeneration === x.o.ref.mainGeneration)).toBe(true);
  expect(x.slots.live().size).toBe(0);
  // A second sequential call on the same fence appends (fence exists) and succeeds.
  const again = await x.invoker.invoke(x.req(2));
  expect(again.ok).toBe(true);
  expect(readRecords(x.h.fence).length).toBe(14);
  // Control (a new owner scenario): with variant null the key is omitted from the create body.
  const y = await invoker({ agents: { [AGENT]: { providerID: MODEL.providerID, id: MODEL.id, variant: null } } });
  await y.invoker.invoke(y.req());
  expect(Object.keys(y.api.creates()[0].model).sort()).toEqual(["id", "providerID"]);
});

test("P6b (B5): a child that exits nonzero after the result, or by signal, is a refusal with no output; control: status 0 returns it", async () => {
  for (const exit of [{ code: 1 }, { code: null, signal: "SIGKILL" }]) {
    const x = await invoker({ spawn: await fakeSpawn({ exit }) });
    const r = await x.invoker.invoke(x.req());
    expect(r).toEqual({ ok: false, code: "reviewer_unavailable", reason: "exit" });
    expect(JSON.stringify(r).includes("GO:")).toBe(false);
    expect(x.slots.live().size).toBe(0);
  }
  const ok = await invoker({ spawn: await fakeSpawn({ exit: { code: 0 } }) });
  expect((await ok.invoker.invoke(ok.req())).ok).toBe(true);
});

test("P6c (B5): a delayed stdout EOF holds the slot until the child closes; control: the slot frees at closure", async () => {
  let open!: () => void;
  const closeGate = new Promise<void>((r) => { open = r; });
  const x = await invoker({ spawn: await fakeSpawn({ closeGate }) });
  let done = false;
  const p = x.invoker.invoke(x.req()).then((r) => { done = true; return r; });
  await new Promise((r) => setTimeout(r, 80));
  expect(done).toBe(false);
  expect(x.slots.live().size).toBe(1); // held: the child has not closed
  open();
  expect((await p).ok).toBe(true);
  expect(x.slots.live().size).toBe(0);
  // A REFUSAL (closure unproved: DELETE fails) kills the child; the slot stays held until the child has closed.
  let openKill!: () => void;
  const killGate = new Promise<void>((r) => { openKill = r; });
  const y = await invoker({ api: await invApi({ faults: { remove: () => ({ kind: "failed" }) } }), spawn: await fakeSpawn({ killGate, closeGate: new Promise(() => {}) }) });
  let refused = false;
  const q = y.invoker.invoke(y.req()).then((r) => { refused = true; return r; });
  await new Promise((r) => setTimeout(r, 120));
  expect(y.spawn.log.kills).toBeGreaterThan(0);
  expect(refused).toBe(false);
  expect(y.slots.live().size).toBe(1);
  openKill();
  expect((await q).ok).toBe(false);
  expect(y.spawn.log.closed).toBe(1);
  expect(y.slots.live().size).toBe(0);
});

test("P6d (B5): a COMPLETE the relay refuses (extra frame) or an empty admitted result is a refusal; every refusal waits for closure before the slot frees", async () => {
  const x = await invoker({ spawn: await fakeSpawn({ extraFrame: true }) });
  const r = await x.invoker.invoke(x.req());
  expect(r.ok).toBe(false);
  expect(x.spawn.log.closed).toBe(1);
  expect(x.slots.live().size).toBe(0);
  const y = await invoker({ spawn: await fakeSpawn({ resultOutput: () => "" }) });
  expect((await y.invoker.invoke(y.req())).ok).toBe(false);
  // Control: a refusal before the child exists (no call id) never spawns.
  const z = await invoker();
  expect((await z.invoker.invoke({ binding: { callerSessionID: "s", agent: AGENT }, prompt: HOST_PROMPT })).ok).toBe(false);
  expect(z.spawn.spawns.length).toBe(0);
});

test("P7: an unproved closure (withheld DELETE) leaves the fence unretired and the next admit refuses; control: abort after an acknowledged prompt with proved cleanup retires", async () => {
  const x = await invoker({ api: await invApi({ faults: { remove: () => ({ kind: "failed" }) } }) });
  const r = await x.invoker.invoke(x.req());
  expect(r).toEqual({ ok: false, code: "cleanup_blocked", reason: "invocation" });
  const states = readRecords(x.h.fence).map((f: { state: string }) => f.state);
  expect(states).not.toContain("retired");
  expect(states).not.toContain("closed");
  expect(x.slots.live().size).toBe(0); // the slot is free, the FENCE blocks
  const next = await x.invoker.invoke(x.req(2));
  expect(next).toEqual({ ok: false, code: "cleanup_blocked", reason: "admit" });
  expect(x.api.calls.filter((c) => c.startsWith("create:")).length).toBe(1); // the next call created nothing
  // Control: abort during wait, DELETE succeeds: cleanup proved, record retired, the next call is admitted.
  const ctl = new AbortController();
  const api = await invApi({ onWait: () => ctl.abort() });
  const y = await invoker({ api });
  const aborted = await y.invoker.invoke(y.req(1, { signal: ctl.signal }));
  expect(aborted.ok).toBe(false);
  expect(readRecords(y.h.fence).map((f: { state: string }) => f.state)).toContain("retired");
  expect((await y.invoker.invoke(y.req(2))).ok).toBe(true);
});

test("P8: the fifth concurrent call refuses reviewer_unavailable with no create and no spawn; control: four admit", async () => {
  let release!: () => void;
  const gateCreate = new Promise<void>((r) => { release = r; });
  const api = await invApi({ gateCreate });
  const x = await invoker({ api });
  const aborts = [1, 2, 3, 4].map(() => new AbortController());
  const four = aborts.map((a, i) => x.invoker.invoke(x.req(i + 1, { signal: a.signal })));
  for (let i = 0; i < 200 && api.calls.filter((c) => c.startsWith("create:")).length < 4; i += 1) await new Promise((r) => setTimeout(r, 10));
  expect(api.calls.filter((c) => c.startsWith("create:")).length).toBe(4); // control: four admitted
  expect(x.spawn.spawns.length).toBe(4);
  const fifth = await x.invoker.invoke(x.req(5));
  expect(fifth).toEqual({ ok: false, code: "reviewer_unavailable", reason: "slots" });
  expect(api.calls.filter((c) => c.startsWith("create:")).length).toBe(4);
  expect(x.spawn.spawns.length).toBe(4);
  aborts.forEach((a) => a.abort());
  release();
  await Promise.all(four);
  expect(x.slots.live().size).toBe(0);
});

test("P9: no log line carries prompt, output, path or credential; control: the prompt canary reaches the fake server and a probe sees a planted canary", async () => {
  const lines: string[] = [];
  const keep = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug, out: process.stdout.write, err: process.stderr.write };
  const grab = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
  console.log = console.error = console.warn = console.info = console.debug = grab as never;
  process.stdout.write = ((s: unknown) => { lines.push(String(s)); return true; }) as never;
  process.stderr.write = ((s: unknown) => { lines.push(String(s)); return true; }) as never;
  const results: unknown[] = [];
  let eofRefusal: unknown;
  let x!: Awaited<ReturnType<typeof invoker>>;
  try {
    x = await invoker({ spawn: await fakeSpawn({ stderr: "CANARY_STDERR /secret/path TOKEN=CANARY_CRED" }) });
    results.push(await x.invoker.invoke(x.req()));
    // Production error paths: nonzero exit with stderr canary, aborted, permission denied, unbound.
    const bad = await invoker({ spawn: await fakeSpawn({ exit: { code: 2 }, stderr: "CANARY_STDERR /secret/path TOKEN=CANARY_CRED" }) });
    results.push(await bad.invoker.invoke(bad.req()));
    const denied = await invoker({ host: { permission: async () => { throw new Error("CANARY_THROWN /secret/path"); } } });
    results.push(await denied.invoker.invoke(denied.req()));
    results.push(await denied.invoker.invoke({ binding: {}, prompt: "CANARY_PROMPT" }));
    // EOF with stderr and no result frame: a content-free refusal.
    const eof = await invoker({ spawn: await fakeSpawn({ noResult: true, stderr: "Error: CANARY_STDERR /secret/path TOKEN=CANARY_CRED" }) });
    const eofResult = await eof.invoker.invoke(eof.req());
    results.push(eofResult);
    eofRefusal = eofResult;
  } finally {
    Object.assign(console, { log: keep.log, error: keep.error, warn: keep.warn, info: keep.info, debug: keep.debug });
    process.stdout.write = keep.out; process.stderr.write = keep.err;
  }
  const seen = lines.join("\n") + JSON.stringify(results.map((r) => (r as { ok: boolean }).ok ? { ok: true } : r));
  for (const canary of ["CANARY_PROMPT", "host-authored task", "CANARY_STDERR", "CANARY_CRED", "CANARY_THROWN", "/secret/path", x.h.home, x.cwd, REVIEW_TEXT, "GO:"]) expect(seen.includes(canary)).toBe(false);
  expect(eofRefusal).toEqual({ ok: false, code: "reviewer_unavailable", reason: "delivery" });
  // Control: the prompt canary reached the fake server, and the probe does see a planted canary.
  expect(x.api.calls.some((c) => c.includes("CANARY_PROMPT"))).toBe(true);
  expect(`${seen}\nCANARY_PROMPT`.includes("CANARY_PROMPT")).toBe(true);
});

test("P13: a denied permission, a failed root/depth check or a missing host field refuses with no spawn, no HTTP and no slot taken; control: an allowed call proceeds", async () => {
  const cases: Array<[string, Record<string, unknown>, Record<string, unknown> | undefined, string, string]> = [
    ["denied", { permission: async () => false }, undefined, "permission", "permission_denied"],
    ["permission throws", { permission: async () => { throw new Error("x"); } }, undefined, "permission", "permission_denied"],
    ["root/depth fails", { rootDepth: async () => undefined }, undefined, "root_depth", "permission_denied"],
    ["root/depth throws", { rootDepth: async () => { throw new Error("x"); } }, undefined, "root_depth", "permission_denied"],
  ];
  for (const [, host, , reason, code] of cases) {
    const m = await own();
    const slots = m.createSlots(1); // a taken slot would make the control below refuse
    const x = await invoker({ host, slots });
    expect(await x.invoker.invoke(x.req())).toEqual({ ok: false, code, reason });
    expect(x.spawn.spawns.length).toBe(0);
    expect(x.api.calls.length).toBe(0);
    expect(x.slots.live().size).toBe(0);
    expect(x.seen.bind).toBe(0);
    expect(readFileExists(x.h.fence)).toBe(false);
  }
  // Missing call id (P20, Q7): refused before any seam runs; an `invocationID`-shaped field is no substitute.
  const y = await invoker();
  const noCall = await y.invoker.invoke({ binding: { callerSessionID: "s", agent: AGENT, invocationID: "a".repeat(32) } as never, prompt: HOST_PROMPT });
  expect(noCall).toEqual({ ok: false, code: "local_reviewer_refused", reason: "binding" });
  expect(y.seen.permission).toBe(0);
  expect(y.spawn.spawns.length).toBe(0);
  // Control: with the seams allowing, the same slot-limited setup proceeds to a spawn and a create.
  const m = await own();
  const z = await invoker({ slots: m.createSlots(1) });
  expect((await z.invoker.invoke(z.req())).ok).toBe(true);
  expect(z.seen.permission).toBe(1);
  expect(z.spawn.spawns.length).toBe(1);
});
const readFileExists = (p: string) => existsSync(p);

test("G2b: the invoker stays out of production; the transport contract constant matches", async () => {
  const transport = readFileSync(join(ROOT, "opencode/plugins-v2/reviewer-relay-transport.ts"), "utf8");
  expect(transport.includes("createInvoker")).toBe(false);
  expect(transport.includes("reviewer-production")).toBe(false);
  const p = await prod();
  const m = /V2_RELAY_CONTRACT = "([^"]+)"/.exec(transport);
  expect(m?.[1]).toBe(p.INVOKER_RELAY_CONTRACT);
});

// ---- Codex S4-3a-2 r1 fixes ----

test("R1 (fence durability): a failed create refuses before any reviewer create, with no append fallback; an existing fence is trusted only after its directory fsync; control: an existing empty fence with a good directory fsync admits", async () => {
  const { defaultFenceIO } = await own();
  const dirSyncs = { n: 0 };
  // The directory fsync opens with O_DIRECTORY (0o200000).
  const failingIO = { open: async (path: string, flags: number, mode?: number) => { if ((flags & 0o200000) !== 0) throw new Error("fsync dir"); return defaultFenceIO.open(path, flags, mode); } };
  const countingIO = { open: async (path: string, flags: number, mode?: number) => { if ((flags & 0o200000) !== 0) dirSyncs.n += 1; return defaultFenceIO.open(path, flags, mode); } };
  const noCreate = (x: { api: { calls: string[] } }) => expect(x.api.calls.some((c) => c.startsWith("create:"))).toBe(false);
  // A: the create wrote the file but its directory fsync failed: refuse; the file it left is not trusted.
  const a = await invoker({ inv: { fenceIO: failingIO } });
  expect((await a.invoker.invoke(a.req())).ok).toBe(false);
  noCreate(a);
  expect(a.slots.live().size).toBe(0);
  // B: a create that loses a race (the fence appeared after the existence check) refuses; it does not append.
  let first = true;
  const lstatPath = async (path: string) => { if (first) { first = false; throw Object.assign(new Error("x"), { code: "ENOENT" }); } return (await import("node:fs/promises")).lstat(path); };
  const b = await invoker({ inv: { lstatPath } });
  writeFileSync(b.h.fence, "", { mode: 0o600 });
  expect((await b.invoker.invoke(b.req())).ok).toBe(false);
  noCreate(b);
  expect(readFileSync(b.h.fence, "utf8")).toBe("");
  // C: an existing empty fence (left by an earlier failed create) whose directory fsync fails: refuse, no append.
  const c = await invoker({ inv: { fenceIO: failingIO } });
  writeFileSync(c.h.fence, "", { mode: 0o600 });
  expect((await c.invoker.invoke(c.req())).ok).toBe(false);
  noCreate(c);
  expect(readFileSync(c.h.fence, "utf8")).toBe("");
  // Control: the same empty fence with a good directory fsync: the append path fsyncs the directory, then admits.
  const d = await invoker({ inv: { fenceIO: countingIO } });
  writeFileSync(d.h.fence, "", { mode: 0o600 });
  expect((await d.invoker.invoke(d.req())).ok).toBe(true);
  expect(dirSyncs.n).toBeGreaterThan(0);
  expect(readRecords(d.h.fence).length).toBe(7);
});

test("R2 (B2): slot reservation happens inside the owner admission mutex, after the previous admission finished; control: the first call completes", async () => {
  const m = await own();
  const slots = m.createSlots(4);
  let releaseSweep!: () => void;
  const gate = new Promise<void>((r) => { releaseSweep = r; });
  const api = await invApi();
  const origList = api.api.listPage;
  api.api.listPage = (async () => { await gate; return origList(); }) as never; // the first admission stalls inside the sweep
  const x = await invoker({ api, slots });
  const a = x.invoker.invoke(x.req(1));
  await new Promise((r) => setTimeout(r, 60));
  expect(slots.live().size).toBe(1); // the first call reserved inside the mutex
  const stop = new AbortController();
  const b = x.invoker.invoke(x.req(2, { signal: stop.signal }));
  await new Promise((r) => setTimeout(r, 60));
  expect(slots.live().size).toBe(1); // the second call waits on the mutex: it has NOT reserved yet
  stop.abort(); // so it refuses before any create once it is admitted
  releaseSweep();
  const [ra, rb] = await Promise.all([a, b]);
  expect(ra.ok).toBe(true); // control: the first call completes
  expect(rb).toEqual({ ok: false, code: "aborted", reason: "aborted" });
  expect(x.api.calls.filter((c) => c.startsWith("create:")).length).toBe(1);
  expect(slots.live().size).toBe(0);
});

test("R3 (deadline and cancel): a zero remaining deadline refuses before spawn; an abort or expiry after Go's result but before EOF refuses; control: a live call succeeds", async () => {
  const pre = await invoker({ deadlineMs: 0 });
  expect(await pre.invoker.invoke(pre.req())).toEqual({ ok: false, code: "deadline", reason: "deadline" });
  expect(pre.spawn.spawns.length).toBe(0);
  expect(pre.api.calls.some((c) => c.startsWith("create:"))).toBe(false);
  expect(pre.slots.live().size).toBe(0);
  // Abort after the result frame (the relay has already admitted it) but before the child closes.
  const ctl = new AbortController();
  const post = await invoker({ spawn: await fakeSpawn({ afterResult: () => ctl.abort() }) });
  expect(await post.invoker.invoke(post.req(1, { signal: ctl.signal }))).toEqual({ ok: false, code: "aborted", reason: "aborted" });
  // Expiry after the result frame.
  let skew = 0;
  const late = await invoker({ spawn: await fakeSpawn({ afterResult: () => { skew = 10_000_000; } }), inv: { nowMs: () => performance.now() + skew } });
  expect(await late.invoker.invoke(late.req())).toEqual({ ok: false, code: "deadline", reason: "deadline" });
  // R3b: the deadline expires during core preflight (root realpath), after the runner's own check: no spawn.
  let t = 0;
  const pf = await invoker({ inv: { nowMs: () => t, realpath: (p: string) => { t += 10_000_000; return p; } } });
  expect(await pf.invoker.invoke(pf.req())).toEqual({ ok: false, code: "deadline", reason: "deadline" });
  expect(pf.spawn.spawns.length).toBe(0);
  noCreateR3(pf);
  // R3c: the core relay deadline fires (Go never sends the prompt frame): the code is deadline, not reviewer_unavailable.
  const silent = await invoker({ spawn: await fakeSpawn({ silent: true }), deadlineMs: 150 });
  expect(await silent.invoker.invoke(silent.req())).toEqual({ ok: false, code: "deadline", reason: "deadline" });
  noCreateR3(silent);
  expect(silent.slots.live().size).toBe(0);
  // Control.
  const ok = await invoker();
  expect((await ok.invoker.invoke(ok.req())).ok).toBe(true);
});
const noCreateR3 = (x: { api: { calls: string[] } }) => expect(x.api.calls.some((c) => c.startsWith("create:"))).toBe(false);

test("R4 (spawn throw): a synchronous spawn throw settles at once and frees the slot with a content-free refusal; control: a real child closes before release", async () => {
  const x = await invoker({ spawn: await fakeSpawn({ throwOnSpawn: true }) });
  const r = await Promise.race([x.invoker.invoke(x.req()), new Promise((res) => setTimeout(() => res("hung"), 1500))]);
  expect(r).toEqual({ ok: false, code: "reviewer_unavailable", reason: "relay" });
  expect(JSON.stringify(r).includes("CANARY")).toBe(false);
  expect(x.slots.live().size).toBe(0);
  expect(x.api.calls.some((c) => c.startsWith("create:"))).toBe(false);
  const ok = await invoker();
  expect((await ok.invoker.invoke(ok.req())).ok).toBe(true);
});

test("R5 (codes): a root/depth failure is permission_denied; a missing host binding stays local_reviewer_refused", async () => {
  const x = await invoker({ host: { rootDepth: async () => undefined } });
  expect(await x.invoker.invoke(x.req())).toEqual({ ok: false, code: "permission_denied", reason: "root_depth" });
  expect(await x.invoker.invoke({ binding: { callerSessionID: "s", agent: AGENT }, prompt: HOST_PROMPT })).toEqual({ ok: false, code: "local_reviewer_refused", reason: "binding" });
  // R5b: the host seam passed, but the core root check rejects (the directory moved during admission): permission_denied.
  const y = await invoker({ inv: { realpath: () => { throw new Error("ENOENT /moved/CANARY"); } } });
  const r = await y.invoker.invoke(y.req());
  expect(r).toEqual({ ok: false, code: "permission_denied", reason: "root_depth" });
  expect(y.spawn.spawns.length).toBe(0);
  expect(y.api.calls.some((c) => c.startsWith("create:"))).toBe(false);
  expect(y.slots.live().size).toBe(0);
});
