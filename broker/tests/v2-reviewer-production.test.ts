/**
 * Q178 S4-3a-1 rows (opening plan r4 §0, §0a, §4): the process-wide owner state, NOT wired into production.
 * Fakes and temp directories only: no network, no reviewer server. Each row has its control.
 * S4-3b composes the owner and the invoker in production. The earlier S4-3a rows P1-P19 stay valid because
 * they test the modules directly. Gate 1: NOT installed (S17).
 */
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { rename as fsRename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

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
  id: sid(n), noParent: true, agent: "asi-review-risk", directory: LOC, created: n, updated: n + 1000,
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
      return { kind: "ok", value: { items: slice, next: `n:${last.id}:${last.updated}`, previous: `p:${slice[0]!.id}` } };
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

test("P10b (S4-3f): a blocked startup sweep reports one fixed step through onSweepBlocked; a healthy sweep reports none", async () => {
  const steps: string[] = [];
  const h1 = mkHome(); writeFence(h1.fence, [rec(1, "created")]);
  const o1 = await open(h1, fakeApi([item(1)], { list: () => ({ kind: "failed" }) }), { onSweepBlocked: (s: string) => { steps.push(s); } } as never);
  expect((await o1.ref.admit({ agent: "x" })).ok).toBe(false);
  expect(o1.mutations()).toEqual([]);
  await o1.ref.dispose();
  expect(steps).toEqual(["list"]);
  const h2 = mkHome(); writeFence(h2.fence, [rec(1, "created")]);
  const o2 = await open(h2, fakeApi([item(1)]), { onSweepBlocked: (s: string) => { steps.push(s); } } as never);
  expect((await o2.ref.admit({ agent: "x" })).ok).toBe(true);
  await o2.ref.dispose();
  expect(steps).toEqual(["list"]);
  // The journal line carries only a closed token.
  const t = (await import("../../opencode/plugins-v2/reviewer-relay-transport.ts")) as Record<string, any>;
  expect(t.sweepBlockedLine("cursor")).toBe("[reviewer-relay] owned sweep blocked at=cursor");
  expect(t.sweepBlockedLine("fence_read")).toBe("[reviewer-relay] owned sweep blocked at=fence_read");
  expect(t.sweepBlockedLine("ses_1 /home/u")).toBe("[reviewer-relay] owned sweep blocked at=other");
  expect(t.sweepBlockedLine("constructor")).toBe("[reviewer-relay] owned sweep blocked at=other");
});

test("P30 RED (S4-3g): two copies of the owner module in one process share one owner and one lease", async () => {
  // Base failure: the singleton was module-level, so a second module copy (the pinned host loads the plugin twice in
  // one main process) built its own owner, lost the flock and refused every admission at `lease` (Gate 14 run 5).
  const spec = "../../opencode/plugins-v2/lib/reviewer-production.ts";
  const a = (await import(`${spec}?copy=p30a`)) as Record<string, any>;
  const b = (await import(`${spec}?copy=p30b`)) as Record<string, any>;
  expect(a === b).toBe(false);
  const h = mkHome();
  let leases = 0;
  const reasons: string[] = [];
  const lease = { identity: () => ({ dev: 1, ino: 1 }), verify: async () => true, release: async () => {} };
  const deps = () => ({
    home: h.home, location: "/reviewer/location", agents: new Set(["asi-review-risk"]),
    attest: async () => ({ ok: false, cause: "transport" }), currentStartID: async () => undefined,
    acquireLease: async () => { leases += 1; return leases === 1 ? lease : undefined; },
    onRefuse: (r: string) => { reasons.push(r); },
  });
  const ra = await a.acquireOwnerReference(deps());
  const rb = await b.acquireOwnerReference(deps());
  expect(leases).toBe(1);
  expect(ra.mainGeneration).toBe(rb.mainGeneration);
  expect((await ra.admit({ agent: "asi-review-risk" })).ok).toBe(false);
  expect((await rb.admit({ agent: "asi-review-risk" })).ok).toBe(false);
  expect(reasons).toEqual(["attest", "attest"]); // both copies pass the lease; the fake attest refuses
  await ra.dispose();
  await rb.dispose();
  // Control: after the last reference is released, a new first reference acquires a fresh lease.
  leases = 0;
  const rc = await a.acquireOwnerReference(deps());
  expect(leases).toBe(1);
  await rc.dispose();
});

test("P31 RED (S4-3g r1): two copies of the ownership module share one slot registry and one fence queue", async () => {
  // Base failure: PROCESS_SLOTS and the fence queue were module-level, so a second module copy kept its own live set
  // (the shared owner could miss the other copy's live calls) and its own fence queue (overlapping fence operations).
  const spec = "../../opencode/plugins-v2/lib/reviewer-ownership.ts";
  const a = (await import(`${spec}?copy=p31a`)) as Record<string, any>;
  const b = (await import(`${spec}?copy=p31b`)) as Record<string, any>;
  expect(a === b).toBe(false);
  expect(a.PROCESS_SLOTS === b.PROCESS_SLOTS).toBe(true);
  const order: string[] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  const path = join(mkdtempSync(join(tmpdir(), "q178-p31-")), "fence");
  const first = a.serializeFence(path, async () => { order.push("a:start"); await gate; order.push("a:end"); });
  const second = b.serializeFence(path, async () => { order.push("b:run"); });
  await new Promise((r) => setTimeout(r, 10));
  expect(order).toEqual(["a:start"]); // the other copy waits on the same queue
  release();
  await Promise.all([first, second]);
  expect(order).toEqual(["a:start", "a:end", "b:run"]);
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

test("G2: production composes the owner and the invoker, and the main inventory lists both modules", () => {
  const transport = readFileSync(join(ROOT, "opencode/plugins-v2/reviewer-relay-transport.ts"), "utf8");
  expect(transport).toContain("acquireOwnerReference");
  expect(transport).toContain("createInvoker");
  const start = transport.indexOf("acquireOwnerReference({");
  expect(start).toBeGreaterThan(-1); // positive control: the composition call exists
  const end = transport.indexOf("});", start);
  const region = transport.slice(start, end > start ? end : start + 300);
  expect(region.length).toBeGreaterThan(0); // positive control: the extracted region is non-empty
  for (const dep of ["home", "attest", "currentStartID", "location", "agents"]) {
    expect({ dep, present: region.includes(dep) }).toEqual({ dep, present: true });
  }
  for (const old of ["UNAVAILABLE_SWEEP", "createOwnershipGate"]) {
    expect({ old, present: transport.includes(old) }).toEqual({ old, present: false });
    // Control: the same matcher reports the token in a deliberately poisoned sibling string.
    const poisoned = `import { ${old} } from "./lib/reviewer-ownership.ts";`;
    expect({ old, control: poisoned.includes(old) }).toEqual({ old, control: true });
  }
  // The importing predicate matches the module the composition needs.
  expect(transport.includes("reviewer-production")).toBe(true);
  expect(transport).toContain("RELAY_HOME_ENV");
  expect(transport).not.toContain("process.env.HOME");
  expect("const home = process.env.HOME;".includes("process.env.HOME")).toBe(true); // negative matcher control
  const conf = readFileSync(join(ROOT, "scripts/secure-launcher-v2.conf"), "utf8");
  for (const module of ["reviewer-production", "reviewer-host"]) {
    const line = `"opencode/plugins-v2/lib/${module}.ts|lib/${module}.ts"`;
    expect({ module, count: conf.split("\n").filter((l) => l.trim() === line).length }).toEqual({ module, count: 1 });
  }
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
// S4-3n: the reviewer session the fake server creates, and the host-shaped result the owned executor returns.
const REVIEWER_SID = "ses_" + "1".repeat(26);
const HOST_RESULT = { output: { sessionID: REVIEWER_SID, status: "running", output: `GO:${REVIEW_TEXT}` }, content: `GO:${REVIEW_TEXT}`, metadata: { sessionID: REVIEWER_SID, status: "running" } };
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
async function fakeSpawn(opts: { exit?: { code: number | null; signal?: string | null }; closeGate?: Promise<unknown>; killGate?: Promise<unknown>; stderr?: string; resultOutput?: (o: string) => string; extraFrame?: boolean; noResult?: boolean; afterResult?: () => void; throwOnSpawn?: boolean; silent?: boolean; promptDelayMs?: number; refused?: "before_prompt" | "after_complete"; afterClose?: () => void } = {}) {
  const core = await coreMod();
  const spawns: Array<{ command: string; argv: readonly string[]; cwd: string; env: Record<string, string> }> = [];
  const starts: Array<Record<string, unknown>> = [];
  const completes: Array<Record<string, unknown>> = [];
  const log = { kills: 0, closed: 0 };
  const frame = (o: Record<string, unknown>) => Buffer.from(JSON.stringify({ schema: core.TRANSPORT_SCHEMA, ...o }) + "\n");
  // A provider `refused` frame names only a bounded reason and cause; the child explains itself on stderr.
  const refusedFrame = () => frame({ operation: core.TRANSPORT_OPERATIONS.refused, error: "reviewer_declined", cause: "policy" });
  const spawn = (spec: (typeof spawns)[number], h: { stdout: (b: Buffer) => void; stderr: (b: Buffer) => void; error: (c: unknown) => void; close: (c: number | null, s: string | null) => void }) => {
    if (opts.throwOnSpawn) throw new Error("CANARY_SPAWN_THROW /secret/path");
    spawns.push(spec);
    let done = false;
    const close = (code: number | null, signal: string | null) => { if (done) return; done = true; log.closed += 1; h.close(code, signal); opts.afterClose?.(); };
    return {
      write: (data: string) => {
        starts.push(JSON.parse(data));
        if (opts.silent) return; // never sends the prompt frame: only the core deadline ends it
        if (opts.refused === "before_prompt") {
          h.stdout(refusedFrame());
          if (opts.stderr) h.stderr(Buffer.from(opts.stderr));
          close(0, null);
          return;
        }
        const send = () => h.stdout(frame({ operation: core.TRANSPORT_OPERATIONS.prompt, nonce: "n1", prompt: MATERIALISED }));
        if (opts.promptDelayMs !== undefined) setTimeout(send, opts.promptDelayMs); else queueMicrotask(send);
      },
      end: (data: string) => {
        const f = JSON.parse(data); completes.push(f);
        setTimeout(async () => {
          if (opts.stderr) h.stderr(Buffer.from(opts.stderr));
          if (opts.refused === "after_complete") {
            h.stdout(refusedFrame());
            if (opts.closeGate) await opts.closeGate;
            close(0, null);
            return;
          }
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
    lensReleaseMs: 0, // S4-3l: the release frame is still written; a fixture that never answers does not delay the kill
    ...over.inv,
  } as never);
  const req = (n = 1, extra: Record<string, unknown> = {}) => ({ binding: { callerSessionID: "ses_caller", callerAgent: "gentle-orchestrator", callID: `call_${n}`, agent: AGENT }, prompt: HOST_PROMPT, ...extra });
  return { invoker, h, o, api, spawn, slots, seen, cwd, req };
}
const LOC_INV = "/fixture/location";

test("P6: happy path sends the Go prompt bytes exactly; one create, prompt, readback, DELETE; fence retired; COMPLETE once; the result is Go's admitted value", async () => {
  const x = await invoker();
  const r = await x.invoker.invoke(x.req());
  expect(r).toEqual({ ok: true, output: `GO:${REVIEW_TEXT}`, sessionID: REVIEWER_SID }); // S4-3n: the bound reviewer session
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
  expect(r).toEqual({ ok: false, code: "reviewer_relay_frame_refused", reason: "delivery" });
  expect(x.spawn.log.closed).toBe(1);
  expect(x.slots.live().size).toBe(0);
  const y = await invoker({ spawn: await fakeSpawn({ resultOutput: () => "" }) });
  expect(await y.invoker.invoke(y.req())).toEqual({ ok: false, code: "reviewer_relay_frame_refused", reason: "delivery" });
  expect(y.spawn.log.closed).toBe(1);
  expect(y.slots.live().size).toBe(0);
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

test("G2b: production composes the invoker; the transport contract constant matches", async () => {
  const transport = readFileSync(join(ROOT, "opencode/plugins-v2/reviewer-relay-transport.ts"), "utf8");
  expect(transport.includes("createInvoker")).toBe(true);
  expect(transport.includes("reviewer-production")).toBe(true);
  const p = await prod();
  const m = /V2_RELAY_CONTRACT = "([^"]+)"/.exec(transport);
  expect(m?.[1]).toBe(p.INVOKER_RELAY_CONTRACT);
  const start = transport.indexOf("createInvoker({");
  expect(start).toBeGreaterThan(-1); // positive control: the invoker construction exists
  const end = transport.indexOf("});", start);
  const region = transport.slice(start, end > start ? end : start + 400);
  expect(region.length).toBeGreaterThan(0); // positive control: the extracted region is non-empty
  for (const part of ["owner", "home", "location", "bind", "permission", "rootDepth"]) {
    expect({ part, present: region.includes(part) }).toEqual({ part, present: true });
  }
  // Source pin, not a runtime probe: without a relay home the gate is undefined, so no reviewer
  // dispatch is composed for an ordinary caller.
  expect(transport).toContain("invoker === undefined ? undefined :");
  expect("const gate = invoker === undefined ? undefined : {}".includes("invoker === undefined ? undefined :")).toBe(true);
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

// ======================================================================================================
// S4-3b fix cycle: one row per fix. Base failure reason is stated in each name. Source pins cover the
// transport composition (the plugin entry cannot be driven without a live broker socket); the behaviour
// halves drive the real exported modules through the transport's deps shape. Fakes only.
// ======================================================================================================

const transportSource = () => readFileSync(join(ROOT, "opencode/plugins-v2/reviewer-relay-transport.ts"), "utf8");
const productionSource = () => readFileSync(join(ROOT, "opencode/plugins-v2/lib/reviewer-production.ts"), "utf8");

test("TX1 (root authorization): a root outside the broker allowlist refuses permission_denied with no spawn; control: an allowlisted root proceeds", async () => {
  const t = transportSource();
  // Base failure: rootDepth returned the parent-chain root with no broker allowlist check at all.
  expect(t.includes("createAllowlistedRootLoader")).toBe(true);
  expect(t.includes("selectCanonicalSessionRoot")).toBe(true);
  expect(t.includes("realpathSync.native")).toBe(true);
  expect(t.includes("rootDepth: (b, ctx) => hostRootDirectory(ctx, b)")).toBe(false);
  const core = await coreMod();
  const allowed = realpathSync(mkdtempSync(join(tmpdir(), "q178-allow-"))); dirs.push(allowed);
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "q178-outside-"))); dirs.push(outside);
  const brokerRequest = async () => ({ projects: [{ path: allowed }] });
  const composedRootDepth = async (root: string): Promise<string | undefined> => {
    try {
      const projectPaths = await core.createAllowlistedRootLoader(brokerRequest)();
      return core.selectCanonicalSessionRoot({
        sessionDirectory: root, projectPaths, realpath: (p: string) => realpathSync.native(p) as string, serverRoot: process.cwd(),
      });
    } catch {
      return undefined;
    }
  };
  const keep = console.log; console.log = () => {};
  let deniedRoot: string | undefined, allowedRoot: string | undefined;
  try {
    deniedRoot = await composedRootDepth(outside);
    allowedRoot = await composedRootDepth(allowed);
  } finally { console.log = keep; }
  expect(deniedRoot).toBeUndefined();
  expect(allowedRoot).toBe(allowed); // control: the exact allowlisted root is admitted
  const no = await invoker({ host: { rootDepth: async () => deniedRoot } });
  expect(await no.invoker.invoke(no.req())).toEqual({ ok: false, code: "permission_denied", reason: "root_depth" });
  expect(no.spawn.spawns.length).toBe(0);
  expect(no.api.calls.length).toBe(0);
  const yes = await invoker({ host: { rootDepth: async () => allowedRoot } });
  expect((await yes.invoker.invoke(yes.req())).ok).toBe(true);
});

test("TX2 (shared attestation): two references see ONE attested value and a second failing attest cannot break the first; control: after disposal a fresh reference attests", async () => {
  const t = transportSource(), src = productionSource();
  // Base failure: Attested carried only startID/api and each instance kept its own `accepted`.
  expect(src).toContain("readonly agents: InvocationBinding[\"agents\"]");
  expect(src).toContain("readonly readiness: InvocationBinding[\"readiness\"]");
  expect(t.includes("let accepted")).toBe(false);
  expect(t).toContain("api: attested.api, agents: attested.agents, readiness: attested.readiness");
  const { acquireOwnerReference } = await prod();
  const h = mkHome();
  const agents = { [AGENT]: { providerID: MODEL.providerID, id: MODEL.id, variant: MODEL.variant } };
  const attested = { startID: START_A, api: pinned(fakeApi([])).api, agents, readiness: async () => "ok" as const };
  let firstAttests = 0, secondAttests = 0;
  const current = async (a: any) => (await a.readiness(new AbortController().signal)) === "ok" ? a.startID : undefined;
  const first = await acquireOwnerReference({
    home: h.home, attest: async () => { firstAttests += 1; return { ok: true as const, value: attested }; },
    currentStartID: current, location: LOC, agents: AGENTS, live: () => new Set<string>(),
  } as never);
  refs.push(first);
  const second = await acquireOwnerReference({
    home: h.home, attest: async () => { secondAttests += 1; return { ok: false as const, cause: "transport" as const }; },
    currentStartID: async () => undefined, location: LOC, agents: AGENTS, live: () => new Set<string>(),
  } as never);
  refs.push(second);
  const a = await first.admit({ agent: AGENT });
  const b = await second.admit({ agent: AGENT });
  expect(firstAttests).toBe(2); // only the FIRST reference's attest is ever called
  expect(secondAttests).toBe(0); // the singleton never calls the second instance's attest
  expect(a.ok && b.ok).toBe(true);
  if (a.ok && b.ok) {
    expect(a.attested).toBe(attested);
    expect(b.attested).toBe(attested);
    expect(a.attested.agents).toBe(agents);
    expect(typeof (a.attested as any).readiness).toBe("function");
  }
  const bind = (att: any) => ({ api: att.api, agents: att.agents, readiness: att.readiness });
  expect(bind((a as any).attested).agents).toBe(agents); // instance-free bind
  await first.dispose();
  expect((await second.admit({ agent: AGENT })).ok).toBe(true); // still referenced
  await second.dispose();
  const third = await acquireOwnerReference({
    home: h.home, attest: async () => ({ ok: true as const, value: attested }),
    currentStartID: current, location: LOC, agents: AGENTS, live: () => new Set<string>(),
  } as never);
  refs.push(third);
  expect((await third.admit({ agent: AGENT })).ok).toBe(true); // control: fresh owner attests again
});

test("TX3 (validated anchor): a directory, an oversized anchor and a foreign-owned anchor all refuse; control: a valid anchor reads", async () => {
  const t = transportSource(), c = await clientMod();
  // Base failure: the transport hashed a raw readFile and the reader was private.
  expect(t.includes("readAnchorBytesAtUse")).toBe(true);
  expect(t.includes("readFile(join(tree.anchorRoot")).toBe(false);
  expect(typeof (c as any).readAnchorBytesAtUse).toBe("function");
  const readAnchor = (c as any).readAnchorBytesAtUse;
  const rel = c.ANCHOR_RELATIVE;
  const valid = Buffer.from(JSON.stringify({ binary: { version: "1" }, configSha256: "0".repeat(64), plugins: {}, agents: {}, deniedBuiltins: [] }));
  const good = mkdtempSync(join(tmpdir(), "q178-anchor-good-")); dirs.push(good);
  writeFileSync(join(good, rel), valid, { mode: 0o644 });
  expect(readAnchor(good, c.makeSeams()).ok).toBe(true); // control
  const dir = mkdtempSync(join(tmpdir(), "q178-anchor-dir-")); dirs.push(dir);
  mkdirSync(join(dir, rel));
  expect(readAnchor(dir, c.makeSeams()).cause).toBe("anchor-shape");
  const big = mkdtempSync(join(tmpdir(), "q178-anchor-big-")); dirs.push(big);
  writeFileSync(join(big, rel), Buffer.alloc(65537, 1), { mode: 0o644 });
  expect(readAnchor(big, c.makeSeams()).cause).toBe("anchor-shape");
  const foreignUid = (process.getuid?.() ?? 0) + 1;
  const foreign = c.makeSeams({ fstatAtUse: () => ({ isFile: () => true, uid: foreignUid, mode: 0o100644, nlink: 1, size: valid.length }) });
  expect(readAnchor(good, foreign).cause).toBe("anchor-shape");
});

test("TX4 (measured anchor location): a disagreeing OPENCODE_V2_REVIEWER_ROOT refuses capability with no read; control: absent or equal proceeds", async () => {
  const t = transportSource(), c = await clientMod();
  // Base failure: location came from reviewerTree(home).root and the override was ignored.
  expect(t.includes("OPENCODE_V2_REVIEWER_ROOT")).toBe(true);
  expect(t.includes("attestRefused(\"override\", \"capability\")")).toBe(true);
  expect(t.includes("join(launcherRoot, \"location\")")).toBe(true);
  const { acquireOwnerReference } = await prod();
  const h = mkHome();
  const tree = c.reviewerTree(h.home);
  let reads = 0;
  const mkAttest = (override: string | undefined) => async () => {
    const launcherRoot = typeof override === "string" && override.length > 0 ? override : join(h.home, ".local/share/opencode-v2-reviewer");
    // This is the measured-anchor-location check: an override that disagrees with the tree root refuses before any read.
    if (override !== undefined && launcherRoot !== tree.root) return { ok: false as const, cause: "capability" as const };
    reads += 1;
    return { ok: true as const, value: { startID: START_A, api: pinned(fakeApi([])).api, agents: {}, readiness: async () => "ok" as const } };
  };
  const bad = await acquireOwnerReference({
    home: h.home, attest: mkAttest("/elsewhere/reviewer"), currentStartID: async () => undefined,
    location: LOC, agents: AGENTS, live: () => new Set<string>(),
  } as never);
  refs.push(bad);
  expect(await bad.admit({ agent: AGENT })).toEqual({ ok: false, code: "capability", reason: "attest" });
  expect(reads).toBe(0); // no anchor or record read on a mismatch
  await bad.dispose();
  for (const override of [undefined, tree.root]) {
    const good = await acquireOwnerReference({
      home: h.home, attest: mkAttest(override), currentStartID: async () => START_A,
      location: LOC, agents: AGENTS, live: () => new Set<string>(),
    } as never);
    refs.push(good);
    expect((await good.admit({ agent: AGENT })).ok).toBe(true); // control
    await good.dispose();
  }
  expect(reads).toBe(2);
});

test("TX5 (runtime directory): the invoker receives runtimeDirectory from OPENCODE_V2_RUNTIME_BIN_DIR, not a process sibling; control: that value prefixes PATH", async () => {
  const t = transportSource();
  const start = t.indexOf("createInvoker({");
  const region = t.slice(start); // the whole owned composition after the invoker construction
  // Base failure: createInvoker was built without runtimeDirectory.
  expect(region).toContain("runtimeDirectory: env.OPENCODE_V2_RUNTIME_BIN_DIR");
  expect(region).not.toContain("process.execPath"); // poisoned-sibling control
  const keep = process.env.OPENCODE_V2_RUNTIME_BIN_DIR;
  const poison = "/q178-poisoned-sibling-runtime";
  process.env.OPENCODE_V2_RUNTIME_BIN_DIR = poison;
  try {
    const m = await own(), p = await prod();
    const h = mkHome();
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "q178-runtime-cwd-"))); dirs.push(cwd);
    const slots = m.createSlots(2);
    const spawn = await fakeSpawn();
    const o = await open(h, { api: (await invApi()).api, calls: [], store: new Map(), mutations: () => [] } as never, { live: () => slots.live() });
    const inv = p.createInvoker({
      owner: o.ref, home: h.home, location: LOC_INV, slots, spawn: spawn.spawn, env: {},
      runtimeDirectory: process.env.OPENCODE_V2_RUNTIME_BIN_DIR,
      host: { permission: async () => true, rootDepth: async () => cwd },
      bind: (a: any) => ({ api: a.api, agents: { [AGENT]: { providerID: MODEL.providerID, id: MODEL.id, variant: MODEL.variant } }, readiness: async () => "ok" }),
    } as never);
    expect((await inv.invoke({ binding: { callerSessionID: "ses_caller", callerAgent: "gentle-orchestrator", callID: "c-1", agent: AGENT }, prompt: HOST_PROMPT })).ok).toBe(true);
    expect(spawn.spawns[0]!.env.PATH!.startsWith(`${poison}:`)).toBe(true);
    expect(spawn.spawns[0]!.env.PATH!.startsWith(dirname(process.execPath))).toBe(false); // poisoned-sibling control
  } finally {
    if (keep === undefined) delete process.env.OPENCODE_V2_RUNTIME_BIN_DIR; else process.env.OPENCODE_V2_RUNTIME_BIN_DIR = keep;
  }
});

test("TX6 (entry driven end to end): the real transport setup admits one call through to the Go-admitted result; a failing attestation admits nothing", async () => {
  const t = transportSource(), src = productionSource();
  // Base failure: TX6 built the owner and invoker by hand, so it proved the modules and never drove the entry.
  expect(src).toContain("readonly agents: InvocationBinding[\"agents\"]");
  expect(t).toContain("export function createReviewerRelayTransport(seams: TransportSeams = {})");
  expect(t.includes("readAnchorBytesAtUse")).toBe(true);
  const h = await entryHome({});
  const run = await driveEntry({ home: h.home, location: join(h.tree.root, "location"), version: h.version });
  await run.before({ tool: "subagent", id: "c-1", sessionID: "ses_caller", input: { agent: AGENT, prompt: HOST_PROMPT } });
  try {
    const output = await run.execute();
    expect(output).toEqual(HOST_RESULT); // the Go-admitted output, returned by the installed owned executor
    expect(run.fetch.calls.filter((x) => x === "POST /api/session").length).toBe(1);
    expect(run.fetch.calls.filter((x) => x.includes("/prompt")).length).toBe(1);
    expect(run.spawn.spawns.length).toBe(1);
    const afterEvent: any = {
      tool: "subagent", id: "c-1", sessionID: "ses_caller", input: { agent: AGENT }, status: "completed",
      result: { output: { sessionID: "ses_caller", status: "completed", output: "AFTER-CANARY" }, content: "AFTER-CANARY" },
    };
    await run.after(afterEvent);
    expect(afterEvent.result.content).toBe("AFTER-CANARY"); // the core after hook never rewrote the result
    expect(afterEvent.result.output.output).toBe("AFTER-CANARY");
  } finally {
    await run.dispose();
  }
  // Refusal control: a failed attestation admits nothing, spawns nothing and issues no session request.
  const h2 = await entryHome({});
  const run2 = await driveEntry({ home: h2.home, location: join(h2.tree.root, "location"), version: h2.version, failInfo: true });
  await run2.before({ tool: "subagent", id: "c-2", sessionID: "ses_caller", input: { agent: AGENT, prompt: HOST_PROMPT } });
  let refused = true;
  try { await run2.execute(); refused = false; } catch { /* a fixed refusal carries no detail */ }
  try {
    expect(refused).toBe(true);
    expect(run2.spawn.spawns.length).toBe(0);
    expect(run2.fetch.calls.some((x) => x.includes("POST /api/session"))).toBe(false);
  } finally {
    await run2.dispose();
  }
});

test("TX7 (anchor roots location): a differing roots.location and an absent roots key both refuse capability; control: a matching location proceeds", async () => {
  const t = transportSource();
  // RED base: the transport derived location and never compared it with the anchor's measured roots.location.
  expect(t).toContain("accepted.anchor.roots.location !== location");
  expect(t).toContain("validateAnchorBytes(anchor.value, digest, true)");
  for (const bad of [{ rootsLocation: "/elsewhere/location" }, { omitRoots: true }]) {
    const h = await entryHome(bad);
    const run = await driveEntry({ home: h.home, location: join(h.tree.root, "location"), version: h.version });
    await run.before({ tool: "subagent", id: "c-bad", sessionID: "ses_caller", input: { agent: AGENT, prompt: HOST_PROMPT } });
    let code = "admitted";
    try { await run.execute(); } catch (e) { code = (e as { code?: string }).code ?? "unknown"; }
    try {
      expect(code).toBe("capability");
      expect(run.spawn.spawns.length).toBe(0);
      expect(run.fetch.calls.some((x) => x.includes("POST /api/session"))).toBe(false);
    } finally {
      await run.dispose();
    }
  }
  const h = await entryHome({});
  const run = await driveEntry({ home: h.home, location: join(h.tree.root, "location"), version: h.version });
  await run.before({ tool: "subagent", id: "c-good", sessionID: "ses_caller", input: { agent: AGENT, prompt: HOST_PROMPT } });
  try {
    expect(await run.execute()).toEqual(HOST_RESULT); // control: past the roots comparison
  } finally {
    await run.dispose();
  }
});

test("TX8 (owned root check): a successful canonical root selection writes no console line; control: a planted line is seen by the same spies", async () => {
  const t = transportSource();
  // RED base: the owned root check logged the selected root, leaking a path into the console.
  const start = t.indexOf("rootDepth: async (b) => {");
  const region = start < 0 ? "" : t.slice(start, t.indexOf("},\n        },", start));
  expect(region).toContain("selectCanonicalSessionRoot");
  expect(region).not.toContain("console.");
  const h = await entryHome({});
  const run = await driveEntry({ home: h.home, location: join(h.tree.root, "location"), version: h.version });
  const lines: unknown[][] = [];
  const keep = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...a: unknown[]) => { lines.push(a); };
  console.warn = (...a: unknown[]) => { lines.push(a); };
  console.error = (...a: unknown[]) => { lines.push(a); };
  try {
    await run.before({ tool: "subagent", id: "c-console", sessionID: "ses_caller", input: { agent: AGENT, prompt: HOST_PROMPT } });
    expect(await run.execute()).toEqual(HOST_RESULT);
    expect(lines.length).toBe(0);
    console.log("PLANTED_CONSOLE_CANARY"); // control: a zero count is meaningful
    expect(lines.length).toBe(1);
  } finally {
    console.log = keep.log; console.warn = keep.warn; console.error = keep.error;
    await run.dispose();
  }
});

test("N1 RED: the setup ctx reaches the subagent assert once with only bound fields, and an allow proceeds", async () => {
  // Base failure reason: the transport passes the per-call tool execute ctx (no permission.assert)
  // into hostPermission, so assert is never reached and the call refuses permission_denied.
  const h = await entryHome({});
  const asserts: any[] = [];
  const run = await driveEntry({
    home: h.home, location: join(h.tree.root, "location"), version: h.version,
    assertImpl: async (request) => { asserts.push(request); },
  });
  await run.before({ tool: "subagent", id: "c-n1", sessionID: "ses_caller", input: { agent: AGENT, prompt: HOST_PROMPT } });
  try {
    expect(await run.execute()).toEqual(HOST_RESULT); // proceeds past the permission stage
    // Mutation check: adding save, source or message to the assert request breaks this exact equality.
    expect(asserts).toEqual([{ sessionID: "ses_caller", agent: "gentle-orchestrator", action: "subagent", resources: [AGENT], metadata: {} }]);
  } finally {
    await run.dispose();
  }
  // Control: a rejecting assert refuses permission_denied with exactly one assert and no child.
  const h2 = await entryHome({});
  const denied: any[] = [];
  const run2 = await driveEntry({
    home: h2.home, location: join(h2.tree.root, "location"), version: h2.version,
    assertImpl: async (request) => { denied.push(request); throw new Error("DENY_CANARY /secret/path"); },
  });
  await run2.before({ tool: "subagent", id: "c-n1d", sessionID: "ses_caller", input: { agent: AGENT, prompt: HOST_PROMPT } });
  let code = "admitted";
  try { await run2.execute(); } catch (e) { code = (e as { code?: string }).code ?? "unknown"; }
  try {
    expect(code).toBe("permission_denied");
    expect(denied.length).toBe(1);
    expect(run2.spawn.spawns.length).toBe(0);
  } finally {
    await run2.dispose();
  }
});

test("N2 RED: the root seam walks the setup session parent chain from the bound caller", async () => {
  // Base failure reason: the transport passes the tool execute ctx (no session.get) into
  // hostRootDirectory, so the walk refuses and the reviewer child is never reached.
  const h = await entryHome({});
  const gets: string[] = [];
  const run = await driveEntry({
    home: h.home, location: join(h.tree.root, "location"), version: h.version,
    getImpl: async (input, allowed) => {
      gets.push(input.sessionID);
      if (input.sessionID === "ses_caller") return { parentID: "ses_mid", location: { directory: "/not/the/root" } };
      if (input.sessionID === "ses_mid") return { parentID: null, location: { directory: allowed } };
      return { location: { directory: allowed } };
    },
  });
  await run.before({ tool: "subagent", id: "c-n2", sessionID: "ses_caller", input: { agent: AGENT, prompt: HOST_PROMPT } });
  try {
    expect(await run.execute()).toEqual(HOST_RESULT);
    // parentID === null ends the walk: only the bound caller and its parent are read.
    expect(gets.filter((id) => id === "ses_caller")).toEqual(["ses_caller"]);
    expect(gets.filter((id) => id === "ses_mid")).toEqual(["ses_mid"]);
    expect(gets.indexOf("ses_caller")).toBeLessThan(gets.indexOf("ses_mid"));
  } finally {
    await run.dispose();
  }
  // Control: an unreadable link refuses at the root stage and no child is spawned.
  const h2 = await entryHome({});
  const run2 = await driveEntry({
    home: h2.home, location: join(h2.tree.root, "location"), version: h2.version,
    getImpl: async (input, allowed) => {
      if (input.sessionID === "ses_caller") return { parentID: "ses_broken", location: { directory: allowed } };
      throw new Error("UNREADABLE_LINK_CANARY /secret/path");
    },
  });
  await run2.before({ tool: "subagent", id: "c-n2d", sessionID: "ses_caller", input: { agent: AGENT, prompt: HOST_PROMPT } });
  let code = "admitted";
  try { await run2.execute(); } catch (e) { code = (e as { code?: string }).code ?? "unknown"; }
  try {
    expect(code).toBe("permission_denied");
    expect(run2.spawn.spawns.length).toBe(0);
  } finally {
    await run2.dispose();
  }
});

test("N4: the owned refusal journal line is fixed, content-free and stage-mapped", async () => {
  // Base failure reason: InvokeDeps.onRefuse is not wired in the transport, so no refusal stage line is emitted.
  // Mutation check: dropping the stage mapping turns the per-stage pins RED.
  const EXACT = /^\[reviewer-relay\] owned refusal stage=(permission|root|invoke)$/;
  const stageLines = (lines: string[]) => lines.filter((line) => line.startsWith("[reviewer-relay] owned refusal stage="));
  const capture = async (over: {
    assertImpl?: (r: any) => Promise<unknown>;
    getImpl?: (i: any, allowed: string) => Promise<any>;
    failInfo?: boolean;
  }) => {
    const lines: string[] = [];
    const keep = { log: console.log, warn: console.warn, error: console.error, info: console.info };
    const grab = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
    console.log = console.warn = console.error = console.info = grab as never;
    let code = "admitted";
    try {
      const h = await entryHome({});
      const run = await driveEntry({ home: h.home, location: join(h.tree.root, "location"), version: h.version, ...over });
      await run.before({ tool: "subagent", id: "c-n4", sessionID: "ses_caller", input: { agent: AGENT, prompt: HOST_PROMPT } });
      try { await run.execute(); } catch (e) { code = (e as { code?: string }).code ?? "unknown"; }
      await run.dispose();
    } finally {
      Object.assign(console, keep);
    }
    return { lines, code };
  };
  const cases: Array<[string, Parameters<typeof capture>[0], string]> = [
    ["permission", { assertImpl: async () => { throw new Error("DENY"); } }, "permission_denied"],
    ["root", { getImpl: async (input: any) => { if (input.sessionID === "ses_caller") throw new Error("UNREADABLE"); return {}; } }, "permission_denied"],
    ["invoke", { failInfo: true }, "auth"],
  ];
  for (const [stage, over, expectedCode] of cases) {
    const { lines, code } = await capture(over);
    const pinned = stageLines(lines);
    expect({ stage, code }).toEqual({ stage, code: expectedCode });
    expect({ stage, pinned }).toEqual({ stage, pinned: [`[reviewer-relay] owned refusal stage=${stage}`] });
    for (const line of pinned) expect({ stage, line, exact: EXACT.test(line) }).toEqual({ stage, line, exact: true });
    expect({ stage, stageBearing: lines.filter((l) => l.includes("stage=")) }).toEqual({ stage, stageBearing: pinned });
  }
  // A poisoned sibling carrying a session id and a path proves the matcher would catch a leaking line.
  const poisoned = "[reviewer-relay] owned refusal stage=permission sessionID=ses_caller path=/home/u";
  expect(stageLines([poisoned])).toEqual([poisoned]);
  expect(EXACT.test(poisoned)).toBe(false);
});

test("N5: a refused owned invocation journals the admission, attest and invoke reasons as fixed tokens", async () => {
  // Base failure reason: the owner's onRefuse is not wired, so the live journal shows only `stage=invoke`.
  const t = (await import("../../opencode/plugins-v2/reviewer-relay-transport.ts")) as Record<string, any>;
  const lines: string[] = [];
  const keep = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  console.log = console.warn = console.error = console.info = ((...a: unknown[]) => { lines.push(a.map(String).join(" ")); }) as never;
  let code = "admitted";
  try {
    const h = await entryHome({});
    const run = await driveEntry({ home: h.home, location: join(h.tree.root, "location"), version: h.version, failInfo: true });
    await run.before({ tool: "subagent", id: "c-n5", sessionID: "ses_caller", input: { agent: AGENT, prompt: HOST_PROMPT } });
    try { await run.execute(); } catch (e) { code = (e as { code?: string }).code ?? "unknown"; }
    await run.dispose();
  } finally {
    Object.assign(console, keep);
  }
  expect(code).toBe("auth");
  const diag = lines.filter((l) => /^\[reviewer-relay\] owned (refusal reason|admission refused|attest refused)/.test(l));
  expect(diag).toEqual([
    "[reviewer-relay] owned attest refused at=attestation cause=" + diag[0]?.split("cause=")[1],
    "[reviewer-relay] owned admission refused reason=attest",
    "[reviewer-relay] owned refusal reason=admit",
  ]);
  expect(/^\[reviewer-relay\] owned attest refused at=attestation cause=[a-z0-9-]+$/.test(diag[0] ?? "")).toBe(true);
  for (const l of diag) expect({ l, leak: /ses_|\/|stage=/.test(l) }).toEqual({ l, leak: false });
  // A value outside each closed table journals as `other`; no foreign text reaches a line.
  expect(t.invokeRefusalLine("x /home/u ses_1")).toBe("[reviewer-relay] owned refusal reason=other");
  // S4-3j: the reviewer step line carries three closed tokens; anything else journals as `other`.
  expect(t.invokeStopLine("create", "readback_invalid", "invalid", "shape")).toBe("[reviewer-relay] owned invoke stopped at=create code=readback_invalid answer=invalid detail=shape");
  expect(t.invokeStopLine("page_budget", "cleanup_blocked", "mismatch", "none")).toBe("[reviewer-relay] owned invoke stopped at=page_budget code=cleanup_blocked answer=mismatch detail=none");
  expect(t.invokeStopLine("ses_1 /home/u", "toString", { kind: "ok" }, "secret")).toBe("[reviewer-relay] owned invoke stopped at=other code=other answer=other detail=other");
  expect(t.admitRefusalLine({ toString: () => "lease" })).toBe("[reviewer-relay] owned admission refused reason=other");
  expect(t.admitRefusalLine("toString")).toBe("[reviewer-relay] owned admission refused reason=other");
  expect(t.attestRefusalLine("anchor\nX", "transport")).toBe("[reviewer-relay] owned attest refused at=other cause=transport");
  expect(t.attestRefusalLine("roots", "secret-token")).toBe("[reviewer-relay] owned attest refused at=roots cause=other");
  for (const r of ["lease", "opening", "sweep", "fence_not_clear"]) {
    expect(t.admitRefusalLine(r)).toBe(`[reviewer-relay] owned admission refused reason=${r}`);
  }
});

// ---- Entry harness: the real plugin setup driven through its four explicit seams. No module mocking. ----

/** A complete owned reviewer home: real anchor, record, seed, opening policy and lease files. */
async function entryHome(opts: { location: string; omitRoots?: boolean; rootsLocation?: string; version?: string } = {}) {
  const c = await clientMod();
  const home = mkdtempSync(join(tmpdir(), "q178-entry-home-")); dirs.push(home);
  const tree = c.reviewerTree(home);
  const ownerDir = join(home, ".local/share/opencode-v2/state/q178-relay-owner");
  for (const dir of [tree.root, join(tree.root, "readiness"), join(tree.root, "secrets"), tree.anchorRoot, ownerDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700);
  }
  const version = opts.version ?? "2.5.1";
  const body = {
    configSha256: "c".repeat(64), plugins: {} as Record<string, string>,
    agents: { [AGENT]: { providerID: MODEL.providerID, id: MODEL.id, variant: MODEL.variant, promptSha256: "e".repeat(64) } },
    deniedBuiltins: [] as string[],
  };
  const anchorObject: Record<string, unknown> = {
    schemaVersion: 1, binary: { version }, configSha256: body.configSha256,
    plugins: body.plugins, agents: body.agents, deniedBuiltins: body.deniedBuiltins,
  };
  if (opts.omitRoots !== true) anchorObject.roots = { location: opts.rootsLocation ?? opts.location ?? join(tree.root, "location") };
  const anchorBytes = Buffer.from(JSON.stringify(anchorObject));
  const digest = createHash("sha256").update(anchorBytes).digest("hex");
  const anchorPath = join(tree.anchorRoot, c.ANCHOR_RELATIVE);
  writeFileSync(anchorPath, anchorBytes, { mode: 0o644 }); chmodSync(anchorPath, 0o644);
  const record = { schemaVersion: 1, startID: START_A, manifestSha256: digest, opencodeVersion: version, ...body };
  writeFileSync(join(tree.root, "readiness/ready.json"), Buffer.from(JSON.stringify(record)), { mode: 0o600 });
  writeFileSync(join(tree.root, "secrets/server-password"), Buffer.from("s".repeat(32)), { mode: 0o600 });
  writeFileSync(join(tree.anchorRoot, "opencode.json"), JSON.stringify(DENY), { mode: 0o600 });
  writeFileSync(join(ownerDir, "lease"), "", { mode: 0o600 });
  return { home, tree, digest, version };
}

/** The pinned HTTP surface: probe, authenticated info, sweep, create, prompt, readback and closure. */
function entryFetch(opts: { location: string; version: string; failInfo?: boolean; records?: any[] }) {
  const SID = "ses_" + "1".repeat(26);
  const USER_MSG = "msg_25ef09d57001K9ATMLuADc2amR";
  const records = opts.records ?? (clone(WIRE.messagesOk.data) as any[]).map((r) => r.type === "user" ? { ...r, text: MATERIALISED } : r);
  const calls: string[] = [];
  let session: any, gets = 0, deleted = false;
  const response = (status: number, value?: unknown): any => ({
    status, headers: { location: "" },
    body: value === undefined ? null : (async function* () { yield Buffer.from(JSON.stringify(value)); })(),
  });
  const fetchImpl = async (url: string, init: any): Promise<any> => {
    const u = new URL(url);
    calls.push(`${init.method} ${u.pathname}${u.search}`);
    const auth: string | undefined = init.headers?.authorization;
    const body: any = init.body === undefined ? undefined : JSON.parse(Buffer.from(init.body).toString("utf8"));
    if (u.pathname === "/api/info") {
      if (auth === undefined) return response(401, { _tag: "UnauthorizedError" });
      if (opts.failInfo === true) return response(403, { _tag: "ForbiddenError" });
      return response(200, { version: opts.version });
    }
    if (auth === undefined) return response(401, { _tag: "UnauthorizedError" });
    if (u.pathname === "/api/session" && init.method === "GET") return response(200, { data: [], cursor: { previous: null, next: null } });
    if (u.pathname === "/api/session" && init.method === "POST") {
      session = { id: SID, agent: body.agent, model: body.model, title: body.title, metadata: body.metadata, permissions: body.permissions, location: body.location, time: { created: 1 } };
      return response(200, { data: session });
    }
    if (u.pathname === "/api/session/active" && init.method === "GET") return response(200, { data: {} });
    if (u.pathname === `/api/session/${SID}/prompt` && init.method === "POST") {
      return response(200, { data: { id: USER_MSG, sessionID: SID, time: { created: 2 }, type: "user", payload: { text: body.text }, delivery: "steer" } });
    }
    if (u.pathname === `/api/experimental/session/${SID}/wait`) return response(204);
    if (u.pathname === `/api/session/${SID}/message` && init.method === "GET") {
      if (u.searchParams.get("cursor") !== null) return response(200, { data: [], cursor: { previous: null, next: null } });
      if (Number(u.searchParams.get("limit")) === 1) return response(200, { data: [records[0]], cursor: { previous: null, next: WIRE.pagesOkLimit1[0].cursor.next } });
      return response(200, { data: records, cursor: { previous: null, next: WIRE.messagesOk.cursor.next } });
    }
    if (u.pathname === `/api/session/${SID}` && init.method === "GET") {
      if (deleted) return response(404, { _tag: "SessionNotFoundError", sessionID: SID, message: "absent" });
      gets += 1;
      return response(200, { data: gets >= 2 ? { ...session, outcome: "succeeded" } : session });
    }
    if (u.pathname === `/api/session/${SID}` && init.method === "DELETE") { deleted = true; return response(204); }
    throw new Error("unexpected pinned route " + u.pathname);
  };
  return { fetchImpl, calls };
}

/** The Go transport child: prompt frame on the start frame, one result frame, then a clean close. */
async function entrySpawn(opts: { refused?: "before_prompt" | "after_complete"; stderr?: string } = {}) {
  const core = await coreMod();
  const spawns: any[] = [];
  const completes: any[] = [];
  const spawn = (spec: any, h: any) => {
    spawns.push(spec);
    const frame = (o: any) => Buffer.from(JSON.stringify({ schema: core.TRANSPORT_SCHEMA, ...o }) + "\n");
    const refusedFrame = () => frame({ operation: core.TRANSPORT_OPERATIONS.refused, error: "reviewer_declined", cause: "policy" });
    const poison = () => { if (opts.stderr) h.stderr(Buffer.from(opts.stderr)); };
    return {
      write: () => { queueMicrotask(() => {
        if (opts.refused === "before_prompt") { h.stdout(refusedFrame()); poison(); h.close(0, null); return; }
        h.stdout(frame({ operation: core.TRANSPORT_OPERATIONS.prompt, nonce: "n1", prompt: MATERIALISED }));
      }); },
      end: (data: string) => { completes.push(JSON.parse(data)); setTimeout(() => {
        if (opts.refused === "after_complete") { h.stdout(refusedFrame()); poison(); h.close(0, null); return; }
        h.stdout(frame({ operation: core.TRANSPORT_OPERATIONS.result, output: `GO:${REVIEW_TEXT}` })); h.close(0, null);
      }, 0); },
      kill: () => { setTimeout(() => h.close(null, "SIGTERM"), 0); },
    };
  };
  return { spawn: spawn as any, spawns, completes };
}

/** Host-faithful V2 tool.transform editor: get/add/update each wrap `execute` in a NEW function. */
function hostFacade(initial: any) {
  const store = new Map<string, any>([["subagent", initial]]);
  const wrap = (fn: any) => (...args: any[]) => fn(...args);
  return {
    get: (key: string) => { const d = store.get(key); return d ? { ...d, execute: wrap(d.execute) } : undefined; },
    add: (d: any) => { store.set(d?.name ?? d?.id ?? "subagent", { ...d, execute: wrap(d.execute) }); },
    update: (key: string, fn: (d: any) => void) => { const l = store.get(key); if (!l) return; const f = l.execute; const m = wrap(f); const T = { ...l, execute: m }; fn(T); Object.assign(l, T, { execute: T.execute === m ? f : wrap(T.execute) }); },
    raw: (key: string) => store.get(key),
  };
}

/** Drive the real entry: host context, broker policy, HTTP and Go child supplied only through seams. */
async function driveEntry(opts: {
  home: string; location: string; version: string; failInfo?: boolean;
  assertImpl?: (request: any) => Promise<unknown>;
  getImpl?: (input: { sessionID: string }, allowedRoot: string) => Promise<any>;
  records?: any[];
  refused?: "before_prompt" | "after_complete";
  stderr?: string;
}) {
  const transport = await import("../../opencode/plugins-v2/reviewer-relay-transport.ts");
  const allowed = realpathSync(mkdtempSync(join(tmpdir(), "q178-entry-root-"))); dirs.push(allowed);
  const hooks: Record<string, any> = {};
  let transform: any;
  let definition: any = { execute: async () => { throw new Error("built-in subagent reached"); } };
  const ctx: any = {
    location: { directory: LOC },
    session: {
      get: opts.getImpl === undefined
        ? async () => ({ location: { directory: allowed } })
        : async (input: { sessionID: string }) => opts.getImpl!(input, allowed),
      hook: async (name: string, fn: any) => { hooks[name] = fn; },
    },
    // Split host shapes: permission.assert and session.get live ONLY on the plugin setup context.
    permission: { assert: opts.assertImpl ?? (async () => {}) },
    tool: {
      hook: async (name: string, fn: any) => { hooks[name] = fn; },
      transform: async (fn: any) => { transform = fn; },
    },
    event: { subscribe: async function* () { /* no session event ever arrives */ } },
  };
  const fetch = entryFetch({ location: opts.location, version: opts.version, failInfo: opts.failInfo, records: opts.records });
  const spawn = await entrySpawn({ refused: opts.refused, stderr: opts.stderr });
  const env: Record<string, string | undefined> = {
    OPENCODE_V2_RELAY_HOME: opts.home,
    OPENCODE_V2_RUNTIME_BIN_DIR: "/usr/bin",
  };
  const instance = transport.createReviewerRelayTransport({
    brokerRequest: async () => ({ projects: [{ path: allowed }] }),
    fetchImpl: fetch.fetchImpl,
    spawn: spawn.spawn,
    env,
  });
  const dispose = await instance.setup(ctx);
  // The real host facade wraps `execute` on add and on get; a by-reference fake would hide the
  // hazard the installed executor has to survive.
  const editor = hostFacade(definition);
  await transform(editor);
  return {
    // The host resolves the subagent definition before `before` and passes it as `info`.
    before: (event: any) => hooks["execute.before"]({ agent: "gentle-orchestrator", ...event, info: editor.get("subagent") }),
    after: (event: any) => hooks["execute.after"](event),
    execute: () => editor.get("subagent").execute(
      { agent: AGENT, prompt: HOST_PROMPT },
      // The tool execute context carries neither permission.assert nor session.get.
      { sessionID: "ses_caller" },
    ),
    dispose, fetch, spawn, hooks,
  };
}

test("Q1 RED: the setup assert uses the reviewer target in resources and the caller in agent, exactly once", async () => {
  // Base failure reason: hostPermission sends agent = binding.agent (the reviewer) and resources = ["*"].
  // Mutation check: swapping agent and resources in the assert payload turns this row RED.
  const { createInvoker } = await prod();
  const { hostPermission } = await import("../../opencode/plugins-v2/lib/reviewer-host.ts");
  const owner = {
    mainGeneration: "g",
    admit: async (r: any) => { r.reserve?.(); return { ok: true as const, attested: { startID: START_A, api: {} as any }, mainGeneration: "g" }; },
    registerInFlight: () => () => {},
  };
  const asserts: any[] = [];
  const setup = Object.freeze({ permission: { assert: async (request: any) => { asserts.push(request); } } });
  const callerAgent = "gentle-orchestrator";
  const invoker = createInvoker({
    owner, home: "/home/u",
    host: { permission: (b: any) => hostPermission(setup, b), rootDepth: async () => LOC },
    bind: () => undefined,
  });
  const result = await invoker.invoke({
    binding: { callerSessionID: "ses_q1", callID: "c-q1", agent: AGENT, callerAgent },
    prompt: HOST_PROMPT,
  });
  expect((result as any).code).toBe("capability");
  expect(asserts).toEqual([{ action: "subagent", resources: [AGENT], sessionID: "ses_q1", agent: callerAgent, metadata: {} }]);
  expect(asserts.length).toBe(1);
});

test("S4-3k: a relay core refusal before materialisation reaches onRelayRefused as its closed code; control and a throwing hook change nothing", async () => {
  const t = await import("../../opencode/plugins-v2/reviewer-relay-transport.ts");
  // Spawn throw: the fixture throws a plain Error from the wrapped spawn, so the hook sees `thrown`; the decision stays `relay`.
  const codes: string[] = [];
  const thrownSpawn = await invoker({ spawn: await fakeSpawn({ throwOnSpawn: true }), inv: { onRelayRefused: (c: string) => codes.push(c) } });
  expect(await thrownSpawn.invoker.invoke(thrownSpawn.req())).toEqual({ ok: false, code: "reviewer_unavailable", reason: "relay" });
  expect(codes).toEqual(["thrown"]);
  // The core deadline: its code is passed, and the decision stays `deadline`.
  const late: string[] = [];
  const silent = await invoker({ spawn: await fakeSpawn({ silent: true }), deadlineMs: 150, inv: { onRelayRefused: (c: string) => late.push(c) } });
  expect(await silent.invoker.invoke(silent.req())).toEqual({ ok: false, code: "deadline", reason: "deadline" });
  expect(late).toEqual(["reviewer_relay_deadline_expired"]);
  // Control: a materialised prompt calls no relay hook.
  const none: string[] = [];
  const ok = await invoker({ inv: { onRelayRefused: (c: string) => none.push(c) } });
  expect((await ok.invoker.invoke(ok.req())).ok).toBe(true);
  expect(none).toEqual([]);
  // A throwing hook never changes the decision or frees less.
  const loud = await invoker({ spawn: await fakeSpawn({ throwOnSpawn: true }), inv: { onRelayRefused: () => { throw new Error("hook"); } } });
  expect(await loud.invoker.invoke(loud.req())).toEqual({ ok: false, code: "reviewer_unavailable", reason: "relay" });
  expect(loud.slots.live().size).toBe(0);
  expect(loud.api.calls.some((c) => c.startsWith("create:"))).toBe(false);
  // The line carries only a closed code; foreign text, a non-string or an inherited key journals as `other`.
  expect(t.relayRefusedLine("reviewer_relay_task_refused")).toBe("[reviewer-relay] owned relay refused code=reviewer_relay_task_refused");
  expect(t.relayRefusedLine("thrown")).toBe("[reviewer-relay] owned relay refused code=thrown");
  for (const bad of ["reviewer_relay_task_refused: /home/u ses_1", "toString", { code: "x" }, undefined]) {
    expect(t.relayRefusedLine(bad)).toBe("[reviewer-relay] owned relay refused code=other");
  }
  // Every code the relay core can construct has its own token (no live code journals as `other`).
  const { readFileSync } = await import("fs");
  const core = readFileSync(new URL("../../opencode/plugins/lib/reviewer-relay-core.ts", import.meta.url), "utf8");
  const literal = [...core.matchAll(/new RelayRefusal\("([a-z_]+)"/g)].map((m) => m[1]!);
  expect(literal.length).toBeGreaterThan(15);
  for (const c of literal) expect({ c, line: t.relayRefusedLine(c) }).toEqual({ c, line: `[reviewer-relay] owned relay refused code=${c}` });
});

test("Q178 S2: the relay cause-to-code table is total, own-property only, and covers every core literal", async () => {
  const p = await prod();
  const c = await clientMod();
  const rows: Array<[string | undefined, string]> = [
    ["reviewer_relay_root_refused", "permission_denied"],
    ["reviewer_relay_policy_refused", "permission_denied"],
    ["reviewer_relay_environment_refused", "capability"],
    ["reviewer_relay_session_lookup_failed", "reviewer_unavailable"],
    ["reviewer_relay_frame_refused", "reviewer_relay_frame_refused"],
    ["reviewer_relay_frame_malformed", "reviewer_relay_frame_refused"],
    ["reviewer_relay_frame_oversized", "reviewer_relay_frame_refused"],
    ["reviewer_relay_stderr_oversized", "reviewer_unavailable"],
    ["reviewer_relay_deadline_expired", "deadline"],
    ["reviewer_relay_aborted", "aborted"],
    ["reviewer_relay_disposed", "reviewer_unavailable"],
    ["reviewer_relay_completion_duplicate", "local_reviewer_refused"],
    ["reviewer_relay_concurrency_refused", "reviewer_unavailable"],
    ["reviewer_relay_child_exited", "reviewer_unavailable"],
    ["reviewer_relay_spawn_failed", "reviewer_unavailable"],
    ["reviewer_relay_task_refused", "local_reviewer_refused"],
    ["local_reviewer_refused", "local_reviewer_refused"],
    ["thrown", "reviewer_unavailable"],
    [undefined, "reviewer_unavailable"],
    ["unknown_code", "reviewer_unavailable"],
    ["toString", "reviewer_unavailable"],
    ["constructor", "reviewer_unavailable"],
    ["__proto__", "reviewer_unavailable"],
  ];
  for (const [code, expected] of rows) expect({ code, got: p.mapRelayRefusalCode(code) }).toEqual({ code, got: expected });
  // Only the core code is an input: a provider reason, cause or detail cannot change the mapping.
  expect(p.mapRelayRefusalCode("reviewer_relay_frame_refused: Error: CANARY /secret/path ses_x (cause: policy)")).toBe("reviewer_unavailable");
  const codes = new Set<string>(c.Q178_REFUSAL_CODES);
  for (const [, expected] of rows) expect(codes.has(expected)).toBe(true);
  const { readFileSync } = await import("fs");
  const core = readFileSync(new URL("../../opencode/plugins/lib/reviewer-relay-core.ts", import.meta.url), "utf8");
  const literals = [...core.matchAll(/new RelayRefusal\("([a-z_]+)"/g)].map((m) => m[1]!);
  expect(literals.length).toBeGreaterThan(15);
  // Capture the ACTUAL private mapping synchronously: spy on the exact hasOwnProperty call inside
  // mapRelayRefusalCode, then restore the native method before any await or assertion. Never leave it patched.
  const nativeHasOwn = Object.prototype.hasOwnProperty;
  let table: Record<string, string> | undefined;
  try {
    Object.prototype.hasOwnProperty = function (this: unknown, key: PropertyKey): boolean {
      table = this as Record<string, string>;
      return nativeHasOwn.call(this, key);
    } as typeof nativeHasOwn;
    p.mapRelayRefusalCode("reviewer_relay_frame_refused");
  } finally {
    Object.prototype.hasOwnProperty = nativeHasOwn;
  }
  expect(table).toBeDefined();
  // Every core literal is an OWN key of the real table, even when its value equals the fallback.
  for (const literal of literals) {
    expect({ literal, ownKey: Object.prototype.hasOwnProperty.call(table, literal) }).toEqual({ literal, ownKey: true });
    const mapped = p.mapRelayRefusalCode(literal);
    expect({ literal, mapped, inCodes: codes.has(mapped) }).toEqual({ literal, mapped, inCodes: true });
  }
});

test("Q178 S3/S4/S5: a provider refused frame returns the frame code on both paths with fixed reasons", async () => {
  const earlyCodes: string[] = [];
  const early = await invoker({ spawn: await fakeSpawn({ refused: "before_prompt" }), inv: { onRelayRefused: (code: string) => earlyCodes.push(code) } });
  expect(await early.invoker.invoke(early.req())).toEqual({ ok: false, code: "reviewer_relay_frame_refused", reason: "relay" });
  expect(earlyCodes).toEqual(["reviewer_relay_frame_refused"]);
  expect(early.api.calls.some((x) => x.startsWith("create:"))).toBe(false); // no reviewer session before the prompt
  expect(early.spawn.completes).toHaveLength(0);
  expect(early.slots.live().size).toBe(0);

  const lateCodes: string[] = [];
  const late = await invoker({ spawn: await fakeSpawn({ refused: "after_complete" }), inv: { onRelayRefused: (code: string) => lateCodes.push(code) } });
  expect(await late.invoker.invoke(late.req())).toEqual({ ok: false, code: "reviewer_relay_frame_refused", reason: "delivery" });
  expect(lateCodes).toEqual(["reviewer_relay_frame_refused"]);
  expect(late.spawn.completes).toHaveLength(1); // exactly one COMPLETE, no second send
  expect(late.spawn.log.closed).toBe(1);
  expect(late.slots.live().size).toBe(0);
});

test("Q178 S4: failed delivery selects abort, then expiry, then the mapped code; the reason stays delivery", async () => {
  // Abort wins with the deadline ALREADY EXPIRED at the same moment: afterClose latches both before the selection.
  const ctl = new AbortController();
  let lapsedAtClose = false;
  const aborted = await invoker({
    spawn: await fakeSpawn({ refused: "after_complete", afterClose: () => { ctl.abort(); lapsedAtClose = true; } }),
    deadlineMs: 1000,
    inv: { nowMs: () => lapsedAtClose ? 2000 : 0 },
  });
  expect(await aborted.invoker.invoke(aborted.req(1, { signal: ctl.signal }))).toEqual({ ok: false, code: "aborted", reason: "delivery" });
  expect(aborted.slots.live().size).toBe(0);
  // Control with the SAME lapsed deadline and no abort: expiry wins. This proves the deadline was expired above.
  let expired = false;
  const overdue = await invoker({ spawn: await fakeSpawn({ refused: "after_complete", afterClose: () => { expired = true; } }), deadlineMs: 1000, inv: { nowMs: () => expired ? 2000 : 0 } });
  expect(await overdue.invoker.invoke(overdue.req())).toEqual({ ok: false, code: "deadline", reason: "delivery" });
  expect(overdue.slots.live().size).toBe(0);
  // Without either condition the mapped code wins.
  const plain = await invoker({ spawn: await fakeSpawn({ refused: "after_complete" }) });
  expect(await plain.invoker.invoke(plain.req())).toEqual({ ok: false, code: "reviewer_relay_frame_refused", reason: "delivery" });
  // Control: a child exit after COMPLETE with no result frame stays reviewer_unavailable, not the frame code.
  const exit = await invoker({ spawn: await fakeSpawn({ noResult: true }) });
  expect(await exit.invoker.invoke(exit.req())).toEqual({ ok: false, code: "reviewer_unavailable", reason: "delivery" });
});

test("Q178 S1/S7: the real entry returns the frame code and fixed message on both refusal paths", async () => {
  const c = await clientMod();
  const message = c.refusalMessage("reviewer_relay_frame_refused");
  expect(message).toBe("Q178 reviewer: the relay frame was refused.");
  for (const refused of ["before_prompt", "after_complete"] as const) {
    const h = await entryHome({});
    const run = await driveEntry({ home: h.home, location: join(h.tree.root, "location"), version: h.version, refused });
    await run.before({ tool: "subagent", id: `c-q178-${refused}`, sessionID: "ses_caller", input: { agent: AGENT, prompt: HOST_PROMPT } });
    let err: any;
    try { await run.execute(); } catch (e) { err = e; }
    try {
      expect(err.code).toBe("reviewer_relay_frame_refused");
      expect(err.message).toContain(message);
      expect(run.fetch.calls.some((x) => x.includes("POST /api/session"))).toBe(refused === "after_complete");
    } finally { await run.dispose(); }
  }
});

test("Q178 S5: a poisoned provider refusal line never reaches the caller result or the journal", async () => {
  const CANARY_LINE = "Error: CANARY /secret/path ses_x";
  const TOKENS = [CANARY_LINE, "CANARY", "/secret/path", "ses_x", "reviewer_declined"];
  const c = await clientMod();
  const fixedMessage = c.refusalMessage("reviewer_relay_frame_refused");
  // Inspect the ACTUAL object (every own property name and value). No result object is built in this test.
  const actual = (o: unknown): string => o === null || o === undefined ? String(o)
    : `${String(o)}|` + Object.getOwnPropertyNames(o).map((k) => `${k}=${String((o as Record<string, unknown>)[k])}`).join("|");
  const probe = async (refused: "before_prompt" | "after_complete", path: "entry" | "invoker") => {
    for (const r of refs.splice(0)) await r.dispose(); // the owner is process-wide; each probe needs a fresh attestation
    const lines: string[] = [];
    const keep = { log: console.log, error: console.error, warn: console.warn, info: console.info };
    const grab = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
    console.log = console.error = console.warn = console.info = grab as never;
    let result: unknown;
    let thrown: unknown;
    let journal: string[] = [];
    let spyWorks = false;
    try {
      if (path === "entry") {
        const h = await entryHome({});
        const run = await driveEntry({ home: h.home, location: join(h.tree.root, "location"), version: h.version, refused, stderr: CANARY_LINE });
        try {
          await run.before({ tool: "subagent", id: `c-q178-canary-${refused}`, sessionID: "ses_caller", input: { agent: AGENT, prompt: HOST_PROMPT } });
          try { await run.execute(); } catch (e) { thrown = e; }
          journal = lines.slice(); // the real journal BEFORE the planted control line
          console.log(CANARY_LINE); // planted while the spy is live: a zero count above is meaningful
          spyWorks = lines.some((l) => l.includes(CANARY_LINE));
        } finally { await run.dispose(); }
      } else {
        const x = await invoker({ spawn: await fakeSpawn({ refused, stderr: CANARY_LINE }) });
        result = await x.invoker.invoke(x.req());
        journal = lines.slice();
        console.log(CANARY_LINE);
        spyWorks = lines.some((l) => l.includes(CANARY_LINE));
      }
    } finally {
      Object.assign(console, keep);
    }
    expect({ path, refused, spyWorks }).toEqual({ path, refused, spyWorks: true });
    const seen = journal.join("\n") + "\n" + (path === "entry" ? actual(thrown) : actual(result));
    for (const token of TOKENS) expect({ path, refused, token, leaked: seen.includes(token) }).toEqual({ path, refused, token, leaked: false });
    return { result, thrown };
  };
  for (const refused of ["before_prompt", "after_complete"] as const) {
    const entry = await probe(refused, "entry");
    expect(entry.thrown).toBeDefined();
    expect((entry.thrown as { code?: unknown }).code).toBe("reviewer_relay_frame_refused");
    expect((entry.thrown as { message?: unknown }).message).toContain(fixedMessage);
    const call = await probe(refused, "invoker");
    expect(call.result).toEqual({ ok: false, code: "reviewer_relay_frame_refused", reason: refused === "before_prompt" ? "relay" : "delivery" });
  }
  // Positive control: the core formatter allowlists the code only.
  const t = await import("../../opencode/plugins-v2/reviewer-relay-transport.ts");
  expect(t.relayRefusedLine("reviewer_relay_frame_refused")).toBe("[reviewer-relay] owned relay refused code=reviewer_relay_frame_refused");
  expect(t.relayRefusedLine(CANARY_LINE)).toBe("[reviewer-relay] owned relay refused code=other");
});

test("S4-3l: a refusal after the prompt sends one output-unavailable completion; success and pre-prompt refusals send none", async () => {
  const t = await import("../../opencode/plugins-v2/reviewer-relay-transport.ts");
  // A classify refusal (the readback user text is not the materialised prompt) after the prompt was held.
  const stops: string[] = [], why: string[] = [], released: string[] = [];
  const spawn = await fakeSpawn();
  const bad = await invoker({ spawn, api: await invApi({ text: "q178 other text" }), inv: {
    onInvokeStop: (at: string, code: string) => stops.push(`${at}:${code}`),
    onClassify: (w: string, f: string) => why.push(`${w}:${f}`),
    onLensRelease: (o: string) => released.push(o), lensReleaseMs: 2_000,
  } });
  const r = await bad.invoker.invoke(bad.req());
  expect(r).toEqual({ ok: false, code: "readback_invalid", reason: "invocation" });
  expect(stops).toEqual(["classify:readback_invalid"]);
  expect(why).toEqual(["user:none"]);
  expect(spawn.completes).toHaveLength(1);
  expect(spawn.completes[0]).toEqual({ schema: expect.any(String), operation: "complete", nonce: "n1", error: "opencode_task_host_output_unavailable" });
  expect(released).toEqual(["sent"]);
  expect(bad.slots.live().size).toBe(0);
  // A provider that never answers the release: bounded, then the child is killed; the decision is unchanged.
  const quiet = await fakeSpawn({ noResult: true, closeGate: new Promise(() => {}) });
  const slow: string[] = [];
  const hung = await invoker({ spawn: quiet, api: await invApi({ text: "q178 other text" }), inv: {
    onLensRelease: (o: string) => slow.push(o),
  } });
  expect(await hung.invoker.invoke(hung.req())).toEqual({ ok: false, code: "readback_invalid", reason: "invocation" });
  expect(slow).toEqual(["timeout"]);
  expect(quiet.completes).toHaveLength(1); // written before the bound fired
  expect(quiet.log.kills).toBeGreaterThan(0);
  // Control: success sends exactly the one completion with output, and no release.
  const okSpawn = await fakeSpawn();
  const none: string[] = [];
  const ok = await invoker({ spawn: okSpawn, inv: { onLensRelease: (o: string) => none.push(o), onClassify: (w: string) => none.push(w) } });
  expect((await ok.invoker.invoke(ok.req())).ok).toBe(true);
  expect(okSpawn.completes).toHaveLength(1);
  expect(typeof okSpawn.completes[0]!.output).toBe("string");
  expect(none).toEqual([]);
  // A refusal before the prompt: no completion at all.
  const early = await fakeSpawn({ silent: true });
  const pre = await invoker({ spawn: early, deadlineMs: 150, inv: { onLensRelease: (o: string) => none.push(o) } });
  expect((await pre.invoker.invoke(pre.req())).ok).toBe(false);
  expect(early.completes).toHaveLength(0);
  expect(none).toEqual([]);
  // Throwing hooks never change the decision.
  const loud = await invoker({ api: await invApi({ text: "q178 other text" }), inv: { onClassify: () => { throw new Error("h"); }, onLensRelease: () => { throw new Error("h"); } } });
  expect(await loud.invoker.invoke(loud.req())).toEqual({ ok: false, code: "readback_invalid", reason: "invocation" });
  expect(loud.slots.live().size).toBe(0);
  // r1: an abort after the prompt no longer kills the core first: the release frame is written, then the child dies.
  const ctl = new AbortController();
  const abortSpawn = await fakeSpawn();
  const ab: string[] = [];
  const aborted = await invoker({ spawn: abortSpawn, api: await invApi({ onWait: () => ctl.abort() }), inv: { onLensRelease: (o: string) => ab.push(o), lensReleaseMs: 2_000 } });
  const ra = await aborted.invoker.invoke(aborted.req(1, { signal: ctl.signal }));
  expect(ra.ok).toBe(false);
  expect(abortSpawn.completes).toEqual([{ schema: expect.any(String), operation: "complete", nonce: "n1", error: "opencode_task_host_output_unavailable" }]);
  expect(ab).toEqual(["sent"]);
  expect(aborted.slots.live().size).toBe(0);
  // r1: the invocation deadline after the prompt (create never answers). The unproved create makes it `cleanup_blocked`
  // (existing settlement), and the release frame is still written: the core deadline no longer kills the child first.
  const lateSpawn = await fakeSpawn();
  const dl: string[] = [];
  const expired = await invoker({ spawn: lateSpawn, deadlineMs: 300, api: await invApi({ gateCreate: new Promise(() => {}) }), inv: { onLensRelease: (o: string) => dl.push(o), lensReleaseMs: 2_000 } });
  const rd = await expired.invoker.invoke(expired.req());
  expect(rd).toEqual({ ok: false, code: "cleanup_blocked", reason: "invocation" });
  expect(lateSpawn.completes).toHaveLength(1);
  expect(lateSpawn.completes[0]!.error).toBe("opencode_task_host_output_unavailable");
  expect(dl).toEqual(["sent"]);
  // r1: a normal completion the relay refuses (extra frame) is a refusal with exactly one frame and no release.
  const twice = await fakeSpawn({ extraFrame: true });
  const tw: string[] = [];
  const refusedDelivery = await invoker({ spawn: twice, inv: { onLensRelease: (o: string) => tw.push(o), lensReleaseMs: 2_000 } });
  expect((await refusedDelivery.invoker.invoke(refusedDelivery.req())).ok).toBe(false);
  expect(twice.completes).toHaveLength(1);
  expect(typeof twice.completes[0]!.output).toBe("string");
  expect(tw).toEqual([]);
  // r2: a prompt that arrives after the invocation deadline (inside the core grace) is the old `deadline` refusal, with no release.
  const lateP = await fakeSpawn({ promptDelayMs: 250 });
  const lp: string[] = [];
  const latePrompt = await invoker({ spawn: lateP, deadlineMs: 150, inv: { onLensRelease: (o: string) => lp.push(o), lensReleaseMs: 2_000 } });
  expect(await latePrompt.invoker.invoke(latePrompt.req())).toEqual({ ok: false, code: "deadline", reason: "deadline" });
  expect(lateP.completes).toHaveLength(0);
  expect(lp).toEqual([]);
  expect(latePrompt.api.calls.some((c) => c.startsWith("create:"))).toBe(false);
  // r2: a silent provider still refuses at the invocation deadline, not at deadline plus the grace.
  const mute = await fakeSpawn({ silent: true });
  const quietly = await invoker({ spawn: mute, deadlineMs: 150, inv: { lensReleaseMs: 4_000 } });
  const t0 = Date.now();
  expect(await quietly.invoker.invoke(quietly.req())).toEqual({ ok: false, code: "deadline", reason: "deadline" });
  expect(Date.now() - t0).toBeLessThan(1_500);
  // r2: an abort after the normal completion was sent reaches the core at once (no grace): the child is killed.
  const hang = await fakeSpawn({ noResult: true, closeGate: new Promise(() => {}) });
  const ctl2 = new AbortController();
  const cancelled = await invoker({ spawn: hang, deadlineMs: 3_000, inv: { lensReleaseMs: 4_000 } });
  setTimeout(() => ctl2.abort(), 300);
  const t1 = Date.now();
  expect((await cancelled.invoker.invoke(cancelled.req(1, { signal: ctl2.signal }))).ok).toBe(false);
  expect(Date.now() - t1).toBeLessThan(1_500);
  expect(hang.completes).toHaveLength(1);
  expect(typeof hang.completes[0]!.output).toBe("string");
  expect(hang.log.kills).toBeGreaterThan(0);
  // r2: the invocation deadline after the normal completion kills the child at the deadline, not deadline plus grace.
  const hang2 = await fakeSpawn({ noResult: true, closeGate: new Promise(() => {}) });
  const overdue = await invoker({ spawn: hang2, deadlineMs: 400, inv: { lensReleaseMs: 4_000 } });
  const t2 = Date.now();
  expect((await overdue.invoker.invoke(overdue.req())).ok).toBe(false);
  expect(Date.now() - t2).toBeLessThan(1_500);
  expect(hang2.completes).toHaveLength(1);
  expect(hang2.log.kills).toBeGreaterThan(0);
  // Lines: closed tokens; a field outside the closed field set, or an unknown outcome, journals as `other`.
  expect(t.classifyRefusedLine("terminal_error", "provider.no-route")).toBe("[reviewer-relay] owned classify refused why=terminal_error field=provider.no-route");
  expect(t.classifyRefusedLine("part", "tool")).toBe("[reviewer-relay] owned classify refused why=part field=tool");
  expect(t.classifyRefusedLine("toString", "Model unavailable: openai/x")).toBe("[reviewer-relay] owned classify refused why=other field=other");
  expect(t.classifyRefusedLine("user", { x: 1 })).toBe("[reviewer-relay] owned classify refused why=user field=other");
  // r1 (C2): identifier-shaped values that are not table members never cross.
  for (const leak of ["sk-live-4f9a2b", "provider.sk123abc", "ses_abc", "extra.apiKey", "home.james", "n12345"]) {
    expect(t.classifyRefusedLine("part", leak)).toBe("[reviewer-relay] owned classify refused why=part field=other");
  }
  // Q178: the error detail line carries closed tokens only.
  expect(t.classifyErrorLine({ name: "provider.rate-limit", status: "429" })).toBe("[reviewer-relay] owned classify error name=provider.rate-limit status=429");
  expect(t.classifyErrorLine({ name: "provider.auth", status: "none" })).toBe("[reviewer-relay] owned classify error name=provider.auth status=none");
  expect(t.classifyErrorLine({ name: "other", status: "500" })).toBe("[reviewer-relay] owned classify error name=other status=500");
  expect(t.classifyErrorLine({ name: "APIError", status: "503" })).toBe("[reviewer-relay] owned classify error name=APIError status=503");
  expect(t.classifyErrorLine({ name: "provider.quota", status: "none" })).toBe("[reviewer-relay] owned classify error name=provider.quota status=none");
  expect(t.classifyErrorLine({ name: "extra.error", status: "503" })).toBe("[reviewer-relay] owned classify error name=other status=503");
  expect(t.classifyErrorLine({ name: "Model unavailable: openai/x", status: "sk-live-1" })).toBe("[reviewer-relay] owned classify error name=other status=none");
  expect(t.classifyErrorLine({ name: "ses_abc", status: "99" })).toBe("[reviewer-relay] owned classify error name=other status=none");
  expect(t.lensReleaseLine("sent")).toBe("[reviewer-relay] owned lens release outcome=sent");
  expect(t.lensReleaseLine("timeout")).toBe("[reviewer-relay] owned lens release outcome=timeout");
  expect(t.lensReleaseLine("reviewer_relay_frame_refused")).toBe("[reviewer-relay] owned lens release outcome=reviewer_relay_frame_refused");
  expect(t.lensReleaseLine("ses_1 /home/u")).toBe("[reviewer-relay] owned lens release outcome=other");
});

test("S4-3u (real entry): a four-message run completes; a classify refusal reaches the caller with its true code", async () => {
  const { refusalMessage } = await clientMod();
  const CANARY = "Q178ENTRY-EARLIER-CANARY";
  const base = clone(WIRE.messagesOk.data) as any[];
  /** newest first: idle, last answer, earlier assistant (with the patched finish), user. */
  const multi = (finish: string) => {
    const out = [clone(base[0]), clone(base[1])];
    const earlier = clone(base[1]);
    earlier.id = "msg_" + "b".repeat(26);
    earlier.finish = finish;
    if (finish === "tool-calls") delete earlier.rawFinish;
    earlier.content = [{ type: "text", text: CANARY }, { type: "tool", id: "t1", name: "bash", state: { status: "completed", input: {}, content: [{ type: "text", text: "ok" }] }, time: { created: 1 } }];
    out.push(earlier, clone(base[2]));
    out[3].text = MATERIALISED;
    return out;
  };
  // Accepted: the owned execute returns the final text; the COMPLETE frame carries output, not the error token.
  const h1 = await entryHome({});
  const ok = await driveEntry({ home: h1.home, location: join(h1.tree.root, "location"), version: h1.version, records: multi("tool-calls") });
  let result: any;
  try {
    await ok.before({ tool: "subagent", id: "c-u-ok", sessionID: "ses_caller", input: { agent: AGENT, prompt: HOST_PROMPT } });
    result = await ok.execute();
  } finally {
    await ok.dispose();
  }
  expect(result).toEqual(HOST_RESULT);
  expect(JSON.stringify(result)).not.toContain(CANARY);
  expect(ok.spawn.completes).toHaveLength(1);
  expect(ok.spawn.completes[0].error).toBeUndefined();
  expect(ok.spawn.completes[0].output).toBe(REVIEW_TEXT);
  // Refusal: an earlier assistant with finish "stop" is a classify refusal. The caller sees the true code, and the
  // journal names finish/stop; on the base it refused count/n4, so this line is RED until the classifier accepts the run.
  const h2 = await entryHome({});
  const bad = await driveEntry({ home: h2.home, location: join(h2.tree.root, "location"), version: h2.version, records: multi("stop") });
  const lines: string[] = [];
  const keep = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  console.log = console.warn = console.error = console.info = ((...a: unknown[]) => { lines.push(a.map(String).join(" ")); }) as never;
  let err: any;
  try {
    await bad.before({ tool: "subagent", id: "c-u-bad", sessionID: "ses_caller", input: { agent: AGENT, prompt: HOST_PROMPT } });
    try { await bad.execute(); } catch (e) { err = e; }
  } finally {
    Object.assign(console, keep);
    await bad.dispose();
  }
  expect(err.code).toBe("readback_invalid");
  expect(err.code).not.toBe("reviewer_unavailable");
  expect(err.message).toContain(refusalMessage("readback_invalid"));
  expect(lines).toContain("[reviewer-relay] owned classify refused why=finish field=stop");
  // Named S17 residual: the completion frame still carries the fixed error token, not the true settlement code.
  expect(bad.spawn.completes).toHaveLength(1);
  expect(bad.spawn.completes[0].error).toBe("opencode_task_host_output_unavailable");
});
