/**
 * Q178 S4-1b-1 RED rows (plan r5 §4.6, §4.7, §6 "Sweep and cleanup"). Base f647a22 lacks runSweep,
 * classifyOwnership and the pinned session wire parsers, so every row is red for an absent symbol.
 * Wire shapes come from the Tier 2 probe on opencode v2.4.5 (fixture q178-s4-session-wire-v1.json).
 * Production still passes UNAVAILABLE_SWEEP; nothing here opens dispatch. Gate 1: NOT installed (S17).
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const own = () => import("../../opencode/plugins-v2/lib/reviewer-ownership.ts");
const client = () => import("../../opencode/plugins-v2/lib/reviewer-server-client.ts");
const WIRE = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/q178-s4-session-wire-v1.json"), "utf8"));
const LOC = "/reviewer/location";
const AGENTS = new Set(["asi-review-risk"]);
const GEN_OLD = "a".repeat(32), GEN_NOW = "b".repeat(32);
const sid = (n: number) => `ses_${String(n).padStart(26, "0")}`;
const inv = (n: number) => n.toString(16).padStart(32, "0");
const item = (n: number, extra: Record<string, unknown> = {}) => ({
  id: sid(n), noParent: true, agent: "asi-review-risk", directory: LOC, created: n, updated: n + 1000,
  metadata: { expectedSha256: "0".repeat(64), relayOwner: "q178-reviewer-relay/v1", relayGeneration: GEN_OLD, invocationID: inv(n) }, ...extra,
});

type Item = ReturnType<typeof item>;
/** In-memory reviewer server. Records every mutation; scripted faults per call. */
function fake(items: Item[], opts: { pageSize?: number; running?: string[]; faults?: Record<string, (id?: string) => unknown> } = {}) {
  const store = new Map(items.map((i) => [i.id, i]));
  const running = new Set(opts.running ?? []);
  const calls: string[] = [];
  const size = opts.pageSize ?? 2;
  const f = opts.faults ?? {};
  const api = {
    async listPage(cursor: string | null) {
      calls.push(`list:${cursor}`);
      if (f.list) { const r = f.list(cursor ?? undefined); if (r !== undefined) return r; }
      const all = [...store.values()];
      const start = cursor === null ? 0 : all.findIndex((i) => i.id === cursor.split(":")[1]) + 1;
      const slice = all.slice(start, start + size);
      if (slice.length === 0) return { kind: "ok", value: { items: [], next: null, previous: null } };
      return { kind: "ok", value: { items: slice, next: `n:${slice[slice.length - 1].id}:${slice[slice.length - 1].updated}`, previous: `p:${slice[0].id}` } };
    },
    async get(id: string) {
      calls.push(`get:${id}`);
      if (f.get) { const r = f.get(id); if (r !== undefined) return r; }
      const i = store.get(id);
      return i ? { kind: "ok", value: i } : { kind: "absent" };
    },
    async active() {
      calls.push("active");
      if (f.active) { const r = f.active(); if (r !== undefined) return r; }
      return { kind: "ok", value: new Set(running) };
    },
    async interrupt(id: string) {
      calls.push(`interrupt:${id}`);
      if (f.interrupt) { const r = f.interrupt(id); if (r !== undefined) return r; }
      const was = running.delete(id);
      return { kind: "ok", value: { interrupted: was } };
    },
    async remove(id: string) {
      calls.push(`remove:${id}`);
      if (f.remove) { const r = f.remove(id); if (r !== undefined) return r; }
      store.delete(id);
      return { kind: "ok", value: null };
    },
  };
  const mutations = () => calls.filter((c) => c.startsWith("interrupt:") || c.startsWith("remove:"));
  return { api: api as never, calls, store, running, mutations };
}
const fenceFor = (gens: [string, number][]) => gens.map(([g, n]) => ({ schema: "q178-relay-fence/v1", mainGeneration: g, startID: "c".repeat(32), invocationID: inv(n), state: "created", sessionID: sid(n) }));
const FENCE = fenceFor([1, 2, 3, 4, 5, 9].map((n) => [GEN_OLD, n] as [string, number]).concat([[GEN_NOW, 1]]));
const anchorOf = (c: string) => { const [k, id, t] = c.split(":"); return k === "n" ? { id, time: Number(t) } : undefined; };
const ctx = (api: unknown, extra: Record<string, unknown> = {}) =>
  ({ api, location: LOC, agents: AGENTS, currentGeneration: GEN_NOW, liveInvocations: new Set<string>(), fence: FENCE, budgetMs: 30_000, ...extra }) as never;
const sweep = async (c: unknown) => (await own()).runSweep(c as never, anchorOf);

test("W1 RED: the pinned wire fixtures parse; drift in any shape refuses", async () => {
  const c = await client();
  const page = c.parseSessionPage(WIRE.listFirstPage)!;
  expect(page.items.length).toBe(2);
  expect(page.next).toBeString();
  expect(page.items.map((i) => i.noParent)).toEqual([false, true]); // the child has a parentID key; the root has none
  expect(page.items[1].directory).toBe(LOC);
  expect(c.parseSessionPage(WIRE.listEndPage)).toEqual({ items: [], next: null, previous: null });
  expect(c.parseSessionPage({ ...WIRE.listFirstPage, extra: 1 })).toBeUndefined();
  expect(c.parseSessionPage({ data: [{ ...WIRE.listFirstPage.data[1], archived: true }], cursor: WIRE.listFirstPage.cursor })).toBeUndefined();
  expect([...c.parseActiveSessions(WIRE.activeRunning)!]).toHaveLength(1);
  expect(c.parseActiveSessions(WIRE.activeIdle)!.size).toBe(0);
  expect(c.parseInterrupt(WIRE.interruptRunning)).toEqual({ interrupted: true });
  expect(c.parseInterrupt(WIRE.interruptIdle)).toEqual({ interrupted: false });
  expect(c.parseInterrupt({ interrupted: "yes" })).toBeUndefined();
  const nf = WIRE.notFound.body;
  expect(c.isSessionNotFound(404, nf, nf.sessionID, true)).toBe(true);
});

test("S1 RED: every page is followed through the verified cursor; a cursor cycle ⇒ cleanup_blocked", async () => {
  const m = await own();
  const nowGen = (n: number) => ({ ...item(n), metadata: { ...item(n).metadata, relayGeneration: GEN_NOW } });
  const fence = fenceFor([1, 2, 3, 4, 5].map((n) => [GEN_NOW, n] as [string, number]));
  const ok = fake([1, 2, 3, 4, 5].map(nowGen), { pageSize: 2 });
  const r = await sweep(ctx(ok.api, { fence, liveInvocations: new Set([1, 2, 3, 4, 5].map(inv)) }));
  expect(r).toEqual({ ok: true, removed: [], skipped: [1, 2, 3, 4, 5].map(sid), mutations: 0 });
  const chain = ["list:null", `list:n:${sid(2)}:1002`, `list:n:${sid(4)}:1004`, `list:n:${sid(5)}:1005`];
  expect(ok.calls.filter((c) => c.startsWith("list:"))).toEqual([...chain, ...chain]); // S4-3f: the stable-view second enumeration
  const cyc = fake([1, 2, 3].map((n) => item(n)), { faults: { list: (c) => (c === `n:${sid(2)}:1002` ? { kind: "ok", value: { items: [item(2)], next: `n:${sid(2)}:1002`, previous: "p" } } : undefined) } });
  expect(await sweep(ctx(cyc.api))).toEqual({ ok: false, code: "cleanup_blocked", mutations: 0, step: expect.any(String) });
  expect(cyc.mutations()).toEqual([]);
});

test("S1b RED: a missing page with an otherwise valid chain ⇒ cleanup_blocked, zero mutations, not readback_invalid", async () => {
  const m = await own();
  for (const fault of [
    (c?: string) => (c === `n:${sid(2)}:1002` ? { kind: "failed" } : undefined), // page unreadable
    (c?: string) => (c === `n:${sid(2)}:1002` ? { kind: "ok", value: { items: [item(3)], next: null, previous: "p" } } : undefined), // short chain
    (c?: string) => (c === `n:${sid(4)}:1004` ? { kind: "ok", value: { items: [], next: `n:${sid(9)}:1009`, previous: null } } : undefined), // end with a cursor
    (c?: string) => (c === null || c === undefined ? { kind: "ok", value: { items: [item(1), item(2)], next: `n:${sid(4)}:1004`, previous: "p" } } : undefined), // skip
  ]) {
    const s = fake([1, 2, 3, 4].map((n) => item(n)), { faults: { list: fault } });
    const r = await sweep(ctx(s.api));
    expect(r).toEqual({ ok: false, code: "cleanup_blocked", mutations: 0, step: expect.any(String) });
    expect(s.mutations()).toEqual([]);
  }
  expect(m.classifyTerminal({ type: "idle", outcome: "failed", error: null })).toBe("readback_invalid"); // control
});

test("S2 RED: a positively owned stale running session ⇒ one interrupt, DELETE after stopped, absence confirmed", async () => {
  const m = await own();
  const s = fake([item(1)], { running: [sid(1)] });
  const r = await sweep(ctx(s.api));
  expect(r).toEqual({ ok: true, removed: [sid(1)], skipped: [], mutations: 2 });
  const tail = s.calls.slice(s.calls.indexOf(`get:${sid(1)}`));
  expect(tail).toEqual([`get:${sid(1)}`, "active", `interrupt:${sid(1)}`, "active", `get:${sid(1)}`, `remove:${sid(1)}`, `get:${sid(1)}`]);
});

test("S3 RED: an interrupt acknowledgement alone is not proof: still active ⇒ no DELETE", async () => {
  const m = await own();
  const s = fake([item(1)], { running: [sid(1)], faults: { interrupt: () => ({ kind: "ok", value: { interrupted: true } }) } });
  expect(await sweep(ctx(s.api))).toEqual({ ok: false, code: "cleanup_blocked", mutations: 1, step: expect.any(String) });
  expect(s.mutations()).toEqual([`interrupt:${sid(1)}`]);
});

test("S4 RED: an unauthenticated or mismatched 404 is not absence; a reappearing session keeps the block", async () => {
  const c = await client();
  const m = await own();
  const nf = WIRE.notFound.body;
  expect(c.isSessionNotFound(404, nf, nf.sessionID, false)).toBe(false); // unauthenticated
  expect(c.isSessionNotFound(404, nf, sid(9), true)).toBe(false); // another id
  expect(c.isSessionNotFound(401, WIRE.unauthorized.body, nf.sessionID, true)).toBe(false);
  expect(c.isSessionNotFound(404, { ...nf, extra: 1 }, nf.sessionID, true)).toBe(false);
  let gets = 0;
  const s = fake([item(1)], { faults: { get: () => (++gets === 2 ? { kind: "failed" } : undefined) } }); // a binding maps a bad 404 to failed
  expect(await sweep(ctx(s.api))).toEqual({ ok: false, code: "cleanup_blocked", mutations: 1, step: expect.any(String) });
  const back = fake([item(1)], { faults: { remove: () => ({ kind: "ok", value: null }) } }); // DELETE acknowledged, still readable
  expect(await sweep(ctx(back.api))).toEqual({ ok: false, code: "cleanup_blocked", mutations: 1, step: expect.any(String) });
});

test("S5 RED: zero mutations for a session failing ownership proof; exactly one DELETE for the owned canary", async () => {
  const m = await own();
  const foreign = { ...item(2), metadata: { note: "owner history" } }; // unrelated, idle: never touched
  const s = fake([item(1), foreign]);
  expect(await sweep(ctx(s.api))).toEqual({ ok: true, removed: [sid(1)], skipped: [], mutations: 1 });
  expect(s.mutations()).toEqual([`remove:${sid(1)}`]);
  expect(s.store.has(sid(1))).toBe(false); // control: the canary is really gone
  expect(s.store.has(sid(2))).toBe(true);
  for (const bad of [{ directory: "/elsewhere" }, { noParent: false }, { agent: "build" }, { metadata: { ...item(3).metadata, extra: "x" } }]) {
    const b = fake([{ ...item(3), ...bad } as Item]);
    expect(await sweep(ctx(b.api))).toEqual({ ok: false, code: "cleanup_blocked", mutations: 0, step: expect.any(String) }); // relay-marked, unproved
  }
  const act = fake([foreign], { running: [sid(2)] }); // unexplained activity
  expect(await sweep(ctx(act.api))).toEqual({ ok: false, code: "cleanup_blocked", mutations: 0, step: expect.any(String) });
});

test("S6 RED: cleanup over 5 s or a startup sweep over 30 s ⇒ cleanup_blocked, no retry, no second mutation", async () => {
  const m = await own();
  let t = 0;
  const s = fake([item(1), item(2)], { faults: { remove: () => { t += 6_000; return undefined; } } });
  const r = await sweep(ctx(s.api, { budgetMs: m.CLEANUP_BUDGET_MS, nowMs: () => t }));
  expect(r).toEqual({ ok: false, code: "cleanup_blocked", mutations: 1, step: expect.any(String) });
  expect(s.mutations()).toEqual([`remove:${sid(1)}`]);
  let fire: (() => void) | undefined;
  const hang = fake([item(1)], { faults: { list: () => new Promise(() => {}) } as never });
  const p = sweep(ctx(hang.api, { budgetMs: m.STARTUP_SWEEP_BUDGET_MS, setTimer: (_ms: number, f: () => void) => { fire = f; return () => {}; } }));
  await new Promise((r) => setTimeout(r, 0));
  fire!();
  expect(await p).toEqual({ ok: false, code: "cleanup_blocked", mutations: 0, step: expect.any(String) });
  expect(hang.calls.filter((c) => c.startsWith("list:"))).toHaveLength(1);
});

test("S7 RED: a failed interrupt call ⇒ no DELETE, no retry", async () => {
  const m = await own();
  const s = fake([item(1)], { running: [sid(1)], faults: { interrupt: () => ({ kind: "failed" }) } });
  expect(await sweep(ctx(s.api))).toEqual({ ok: false, code: "cleanup_blocked", mutations: 1, step: expect.any(String) });
  expect(s.mutations()).toEqual([`interrupt:${sid(1)}`]);
});

test("S8 RED: a same-generation live session is skipped with zero mutations; a positively stale one is cleaned", async () => {
  const m = await own();
  const live = { ...item(1), metadata: { ...item(1).metadata, relayGeneration: GEN_NOW } };
  const s = fake([live, item(2)], { running: [sid(1), sid(2)] });
  const r = await sweep(ctx(s.api, { liveInvocations: new Set([inv(1)]) }));
  expect(r).toEqual({ ok: true, removed: [sid(2)], skipped: [sid(1)], mutations: 2 });
  expect(s.mutations()).toEqual([`interrupt:${sid(2)}`, `remove:${sid(2)}`]);
});

test("S9 RED (r1 B1): a well-formed relay session with no matching fence record is not owned; live skip needs this generation", async () => {
  const unknown = { ...item(7) }; // inv(7) has no fence record
  const s = fake([unknown]);
  expect(await sweep(ctx(s.api))).toEqual({ ok: false, code: "cleanup_blocked", mutations: 0, step: expect.any(String) });
  expect(s.mutations()).toEqual([]);
  const old = fake([item(1)]); // GEN_OLD, invocation 1 is "live" only in GEN_NOW
  expect(await sweep(ctx(old.api, { liveInvocations: new Set([inv(1)]) }))).toEqual({ ok: true, removed: [sid(1)], skipped: [], mutations: 1 });
});

test("S10 RED (r1 B2): readback must name the same id, hash and agent; DELETE after interrupt rechecks ownership", async () => {
  const swap = fake([item(1)], { faults: { get: () => ({ kind: "ok", value: { ...item(1), metadata: { ...item(1).metadata, expectedSha256: "1".repeat(64) } } }) } });
  expect(await sweep(ctx(swap.api))).toEqual({ ok: false, code: "cleanup_blocked", mutations: 0, step: expect.any(String) });
  const other = fake([item(1)], { faults: { get: () => ({ kind: "ok", value: { ...item(1), id: sid(2) } }) } });
  expect(await sweep(ctx(other.api))).toEqual({ ok: false, code: "cleanup_blocked", mutations: 0, step: expect.any(String) });
  let gets = 0;
  const after = fake([item(1)], { running: [sid(1)], faults: { get: () => (++gets === 2 ? { kind: "ok", value: { ...item(1), agent: "build" } } : undefined) } });
  expect(await sweep(ctx(after.api))).toEqual({ ok: false, code: "cleanup_blocked", mutations: 1, step: expect.any(String) });
  expect(after.mutations()).toEqual([`interrupt:${sid(1)}`]);
});

test("S11 RED (r1 B3): an unrelated session that becomes active before a mutation blocks the DELETE", async () => {
  const foreign = { ...item(2), metadata: {} };
  let reads = 0;
  const s = fake([item(1), foreign], { faults: { active: () => (++reads >= 2 ? { kind: "ok", value: new Set([sid(2)]) } : undefined) } });
  expect(await sweep(ctx(s.api))).toEqual({ ok: false, code: "cleanup_blocked", mutations: 0, step: expect.any(String) });
  expect(s.mutations()).toEqual([]);
});

test("S12 RED (r1 B4/B5 tests): duplicate ids and the page cap refuse; the budget aborts a pending read", async () => {
  const m = await own();
  const dup = fake([1, 2, 3].map((n) => item(n)), { faults: { list: (c) => (c === `n:${sid(2)}:1002` ? { kind: "ok", value: { items: [item(2), item(3)], next: `n:${sid(3)}:1003`, previous: "p" } } : undefined) } });
  expect(await sweep(ctx(dup.api))).toEqual({ ok: false, code: "cleanup_blocked", mutations: 0, step: expect.any(String) });
  const many = fake(Array.from({ length: m.SWEEP_MAX_PAGES + 1 }, (_, i) => ({ ...item(1), id: sid(100 + i) })), { pageSize: 1 });
  expect(await sweep(ctx(many.api))).toEqual({ ok: false, code: "cleanup_blocked", mutations: 0, step: expect.any(String) });
  expect(many.calls.filter((c) => c.startsWith("list:"))).toHaveLength(m.SWEEP_MAX_PAGES);
  let fire: (() => void) | undefined;
  let seen: AbortSignal | undefined;
  const hang = fake([item(1)], { faults: { list: () => undefined } });
  (hang.api as { listPage: unknown }).listPage = (_c: string | null, signal: AbortSignal) => { seen = signal; return new Promise(() => {}); };
  const p = sweep(ctx(hang.api, { setTimer: (_ms: number, f: () => void) => { fire = f; return () => {}; } }));
  await new Promise((r) => setTimeout(r, 0));
  fire!();
  expect(await p).toEqual({ ok: false, code: "cleanup_blocked", mutations: 0, step: expect.any(String) });
  expect(seen?.aborted).toBe(true);
});

test("W2 RED (r1 B4): the cursor anchor parser accepts only the pinned next-cursor form", async () => {
  const c = await client();
  const next = WIRE.listFirstPage.cursor.next;
  const lastItem = WIRE.listFirstPage.data[1];
  expect(c.sessionCursorAnchor(next)).toEqual({ id: lastItem.id, time: lastItem.time.created }); // pinned: next anchors on the last item
  expect(c.parseSessionPage(WIRE.listFirstPage)!.items[1].created).toBe(lastItem.time.created);
  expect(c.sessionCursorAnchor(WIRE.listFirstPage.cursor.previous)).toBeUndefined(); // direction previous
  expect(c.sessionCursorAnchor("not base64!")).toBeUndefined();
  expect(c.sessionCursorAnchor(Buffer.from(JSON.stringify({ anchor: { id: WIRE.listFirstPage.data[1].id, time: 1, direction: "next" }, x: 1 })).toString("base64url"))).toBeUndefined();
});

test("S13 RED (r2 B1): the fence must account for THIS session: bound id, or an unbound `creating` record only", async () => {
  const bound = (state: string, sessionID?: string) => [{ schema: "q178-relay-fence/v1", mainGeneration: GEN_OLD, startID: "c".repeat(32), invocationID: inv(1), state, ...(sessionID ? { sessionID } : {}) }];
  for (const fence of [bound("created", sid(2)), bound("reserved"), bound("retired", sid(1))]) {
    const s = fake([item(1)]);
    expect(await sweep(ctx(s.api, { fence }))).toEqual({ ok: false, code: "cleanup_blocked", mutations: 0, step: expect.any(String) });
  }
  const orphan = fake([item(1)]); // create sent, acknowledgement lost: the sweep closes it
  expect(await sweep(ctx(orphan.api, { fence: bound("creating") }))).toEqual({ ok: true, removed: [sid(1)], skipped: [], mutations: 1 });
});

test("S14 RED (r2 B2): a next cursor with the right id but another timestamp is a skip", async () => {
  const s = fake([1, 2, 3].map((n) => item(n)), { faults: { list: (c) => (c === null || c === undefined ? { kind: "ok", value: { items: [item(1), item(2)], next: `n:${sid(2)}:99`, previous: "p" } } : undefined) } });
  expect(await sweep(ctx(s.api))).toEqual({ ok: false, code: "cleanup_blocked", mutations: 0, step: expect.any(String) });
});

test("S15 RED (r2 B3): crossing the deadline after the last answer refuses even with nothing to clean", async () => {
  let t = 0;
  const live = { ...item(1), metadata: { ...item(1).metadata, relayGeneration: GEN_NOW } };
  const slowAgents = { has: () => { t = 20_000; return true; } }; // local classification passes the deadline
  const s = fake([live]);
  const r = await sweep(ctx(s.api, { agents: slowAgents, liveInvocations: new Set([inv(1)]), budgetMs: 10_000, nowMs: () => t }));
  expect(r).toEqual({ ok: false, code: "cleanup_blocked", mutations: 0, step: expect.any(String) });
  expect(s.calls.at(-1)).toBe(`list:n:${sid(1)}:1001`); // no API call after the classification (S4-3f: the stable-view enumeration ends before it)
});

test("SF1 RED (S4-3f): the list cursor anchors on time.updated, as the pinned host Session.list makes it", async () => {
  // Base failure: the sweep compared the anchor time with time.created, so every page whose last session was
  // updated after creation blocked the sweep (live Gate 14 check 1 run 4: `owned admission refused reason=sweep`).
  const idle = (n: number) => ({ ...item(n), metadata: {} });
  const real = fake([1, 2, 3].map(idle), { pageSize: 2 });
  expect(await sweep(ctx(real.api))).toEqual({ ok: true, removed: [], skipped: [], mutations: 0 });
  // A cursor anchored on time.created (not what the host sends) no longer matches and blocks at `cursor`.
  const byCreated = fake([1, 2, 3].map(idle), { faults: { list: (c) => (c === undefined ? { kind: "ok", value: { items: [idle(1), idle(2)], next: `n:${sid(2)}:2`, previous: "p" } } : undefined) } });
  expect(await sweep(ctx(byCreated.api))).toEqual({ ok: false, code: "cleanup_blocked", mutations: 0, step: "cursor" });
  // The client keeps both times from the wire item.
  const c = await client();
  const parsed = c.parseSessionItem({ id: sid(1), time: { created: 5, updated: 9 } })!;
  expect({ created: parsed.created, updated: parsed.updated }).toEqual({ created: 5, updated: 9 });
});

test("SF2 (S4-3f): a blocked sweep names one fixed step", async () => {
  const idle = (n: number) => ({ ...item(n), metadata: {} });
  const cases: Array<[string, ReturnType<typeof fake>, Record<string, unknown>]> = [
    ["list", fake([1, 2].map(idle), { faults: { list: () => ({ kind: "failed" }) } }), {}],
    ["end", fake([1, 2].map(idle), { faults: { list: (c) => (c === undefined ? { kind: "ok", value: { items: [], next: "n:x:1", previous: null } } : undefined) } }), {}],
    ["duplicate", fake([1, 2, 3].map(idle), { faults: { list: (c) => (c === `n:${sid(2)}:1002` ? { kind: "ok", value: { items: [idle(2), idle(3)], next: `n:${sid(3)}:1003`, previous: "p" } } : undefined) } }), {}],
    ["unexplained", fake([item(7)]), {}], // relay-marked, no fence record accounts for it
    ["unexplained", fake([idle(1)], { running: [sid(1)] }), {}], // running and not owned
    ["active", fake([idle(1)], { faults: { active: () => ({ kind: "failed" }) } }), {}],
  ];
  for (const [step, f, extra] of cases) {
    const r = await sweep(ctx(f.api, extra));
    expect({ step, r }).toEqual({ step, r: { ok: false, code: "cleanup_blocked", mutations: 0, step } });
    expect(f.mutations()).toEqual([]);
  }
});

test("SF3 RED (S4-3f r1): a session that changes or appears between the two enumerations blocks at unstable with zero mutations", async () => {
  // Base failure: one enumeration only. A stale owned session that stopped (time.updated rose) after its page was read
  // moved ahead of the cursor and was idle at the activity read, so the sweep proved clean without it.
  const idle = (n: number) => ({ ...item(n), metadata: {} });
  const mover = fake([1, 2, 3].map(idle), { pageSize: 2 });
  let lists = 0;
  const base = (mover.api as any).listPage;
  (mover.api as any).listPage = async (c: string | null) => {
    lists += 1;
    if (lists === 4) mover.store.set(sid(9), { ...item(9), updated: 5000 }); // appears after the first enumeration (3 page reads)
    return base(c);
  };
  expect(await sweep(ctx(mover.api))).toEqual({ ok: false, code: "cleanup_blocked", mutations: 0, step: "unstable" });
  expect(mover.mutations()).toEqual([]);
  const bumped = fake([1, 2].map(idle), { pageSize: 5 });
  let n = 0;
  const b2 = (bumped.api as any).listPage;
  (bumped.api as any).listPage = async (c: string | null) => { n += 1; if (n === 3) bumped.store.set(sid(1), { ...idle(1), updated: 7000 }); return b2(c); };
  expect(await sweep(ctx(bumped.api))).toEqual({ ok: false, code: "cleanup_blocked", mutations: 0, step: "unstable" });
  // Control: an unchanged view passes.
  const still = fake([1, 2, 3].map(idle), { pageSize: 2 });
  expect(await sweep(ctx(still.api))).toEqual({ ok: true, removed: [], skipped: [], mutations: 0 });
});
