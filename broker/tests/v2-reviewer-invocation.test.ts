/**
 * Q178 S4-1b-2 RED rows C1-C4 (plan r5 §4.8, §6) and the session HTTP binding. Base 7fff037 lacks runInvocation,
 * classifyRun, the message parsers and createReviewerSessionHttp, so every row is red for an absent symbol (O1 is red
 * on the `outcome` key). Wire shapes come from the Tier 2 readback probe on opencode v2.5.1 (fixture
 * q178-s4-readback-wire-v1.json; stub provider, zero real model calls). Production still passes UNAVAILABLE_SWEEP.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const own = () => import("../../opencode/plugins-v2/lib/reviewer-ownership.ts");
const client = () => import("../../opencode/plugins-v2/lib/reviewer-server-client.ts");
const WIRE = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/q178-s4-readback-wire-v1.json"), "utf8"));
const LOC = WIRE.createdLocation as string;
const MODEL = { providerID: "q178stub", id: "stub-model", variant: "medium" };
const AGENT = "asi-review-risk";
const GEN = "a".repeat(32), INV = "c".repeat(32);
const SID = "ses_" + "1".repeat(26);
const TEXT = "q178 readback probe: plain reply";
const msgCursor = (id: string) => Buffer.from(JSON.stringify({ id, order: "desc", direction: "next" })).toString("base64url");
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

/** Raw message records (newest first) for one run, from the fixture, re-keyed to TEXT. */
function okRecords(source = WIRE.messagesOk) {
  const data = clone(source.data) as Record<string, unknown>[];
  for (const r of data) if (r.type === "user") r.text = TEXT;
  return data;
}

type Faults = Partial<Record<"create" | "get" | "prompt" | "wait" | "active" | "interrupt" | "remove" | "messages", (n: number) => unknown>>;
async function harness(opts: { records?: Record<string, unknown>[]; faults?: Faults; pageSize?: number; model?: typeof MODEL | { providerID: string; id: string }; persistModel?: Record<string, unknown>; markFail?: string; signal?: AbortSignal; deadlineMs?: number; markHook?: (state: string) => unknown; now?: () => number; readiness?: (n: number) => "ok" | "mismatch" | "invalid"; settlement?: unknown; stopThrows?: boolean } = {}) {
  const c = await client();
  const m = await own();
  const calls: string[] = [];
  const marks: string[] = [];
  const sent: string[] = [];
  const counts: Record<string, number> = {};
  const caps: number[] = [];
  const model = opts.model ?? MODEL;
  let session: Record<string, unknown> | null = null;
  let running = false;
  let ran = false;
  let deleted = false;
  const records = opts.records ?? okRecords();
  const fault = (k: keyof Faults) => { counts[k] = (counts[k] ?? 0) + 1; return opts.faults?.[k]?.(counts[k]); };
  const api = {
    async create(body: Record<string, unknown>) {
      calls.push(`create:${JSON.stringify(body)}`);
      const f = fault("create"); if (f !== undefined) return f;
      // the pinned wire: an explicit null parent persists as an absent key; permissions persist as sent
      session = { id: SID, agent: body.agent, model: opts.persistModel ?? body.model, title: body.title, metadata: body.metadata, location: body.location, permissions: body.permissions, time: { created: 1, updated: 1 } };
      return { kind: "ok", value: c.parseSessionItem(session) };
    },
    async get(id: string) {
      calls.push(`get:${id}`);
      const f = fault("get"); if (f !== undefined) return f;
      if (deleted || session === null) return { kind: "absent" };
      return { kind: "ok", value: c.parseSessionItem(ran ? { ...session, outcome: "succeeded" } : session) };
    },
    async prompt(id: string, text: string) {
      calls.push(`prompt:${id}`);
      const f = fault("prompt"); if (f !== undefined) return f;
      running = true;
      const userID = records.find((r) => r.type === "user")?.id ?? WIRE.promptAck.body.data.id;
      return { kind: "ok", value: c.parsePromptAck({ data: { ...clone(WIRE.promptAck.body.data), id: userID, sessionID: id, payload: { text } } }) };
    },
    async wait(id: string) {
      calls.push(`wait:${id}`);
      const f = fault("wait"); if (f !== undefined) return f;
      running = false;
      ran = true;
      return { kind: "ok", value: null };
    },
    async active() {
      calls.push("active");
      const f = fault("active"); if (f !== undefined) return f;
      return { kind: "ok", value: new Set(running ? [SID] : []) };
    },
    async interrupt(id: string) { calls.push(`interrupt:${id}`); const f = fault("interrupt"); if (f !== undefined) return f; running = false; return { kind: "ok", value: { interrupted: true } }; },
    async remove(id: string) { calls.push(`remove:${id}`); const f = fault("remove"); if (f !== undefined) return f; deleted = true; return { kind: "ok", value: null }; },
    async listPage() { return { kind: "failed" }; },
    async messages(id: string, limit: number, cursor: string | null, _signal?: AbortSignal, maxBytes?: number) {
      caps.push(maxBytes ?? -1);
      calls.push(`messages:${limit}:${cursor === null ? "-" : "c"}`);
      const f = fault("messages"); if (f !== undefined) return f;
      const start = cursor === null ? 0 : records.findIndex((r) => msgCursor(r.id as string) === cursor) + 1;
      const slice = records.slice(start, start + Math.min(limit, opts.pageSize ?? limit));
      const raw = slice.length === 0 ? { data: [], cursor: { previous: null, next: null } }
        : { data: slice, cursor: { previous: "p", next: msgCursor(slice[slice.length - 1].id as string) } };
      const page = c.parseMessagePage(raw);
      return page === undefined ? { kind: "failed" } : { kind: "ok", value: { ...page, bytes: JSON.stringify(raw).length } };
    },
  };
  const settlement = (opts.settlement as ReturnType<typeof m.createSettlement> | undefined) ?? m.createSettlement();
  let readinessChecks = 0;
  const stops: string[] = [];
  const result = await m.runInvocation({
    api: api as never, agent: AGENT, location: LOC, model, text: TEXT, generation: GEN, invocationID: INV,
    mark: async (state: string, id?: string) => { await opts.markHook?.(state); marks.push(id === undefined ? state : `${state}:${id}`); calls.push(`mark:${state}`); return state !== opts.markFail; },
    settlement, sendComplete: (out: string) => { sent.push(out); },
    readiness: async () => { readinessChecks += 1; calls.push(`readiness:${readinessChecks}`); return opts.readiness?.(readinessChecks) ?? "ok"; },
    deadlineAt: (opts.now ?? (() => performance.now()))() + (opts.deadlineMs ?? 60_000), signal: opts.signal,
    ...(opts.now === undefined ? {} : { nowMs: opts.now }),
    onStop: (at: string, code: string, answer: string, detail: string) => { stops.push(`${at}:${code}:${answer}:${detail}`); if (opts.stopThrows) throw new Error("hook"); },
  });
  return { result, calls, marks, sent, counts, caps, stops };
}

test("C1 RED: one create with the exact body and metadata, bound before prompt, verified against persisted readback", async () => {
  const h = await harness();
  const creates = h.calls.filter((x) => x.startsWith("create:"));
  expect(creates.length).toBe(1);
  const body = JSON.parse(creates[0].slice(7));
  expect(Object.keys(body).sort()).toEqual(["agent", "location", "metadata", "model", "parentID", "permissions", "title"]);
  expect(body.parentID).toBeNull(); // the owner-proved no-parent encoding
  expect(body.permissions).toEqual([{ action: "*", resource: "*", effect: "deny" }]);
  expect(body.model).toEqual(MODEL);
  expect(Object.keys(body.metadata).sort()).toEqual(["expectedSha256", "invocationID", "relayGeneration", "relayOwner"]);
  expect(body.metadata.relayOwner).toBe("q178-reviewer-relay/v1");
  expect(body.metadata.expectedSha256).toBe(new Bun.CryptoHasher("sha256").update(TEXT).digest("hex"));
  expect(body.metadata).toMatchObject({ relayGeneration: GEN, invocationID: INV });
  // the server id is recorded in the fence before prompt, and the persisted session is read back before prompt
  expect(h.calls.indexOf("mark:created")).toBeLessThan(h.calls.indexOf(`prompt:${SID}`));
  expect(h.calls.indexOf(`get:${SID}`)).toBeLessThan(h.calls.indexOf(`prompt:${SID}`));
  expect(h.marks.slice(0, 2)).toEqual(["creating", `created:${SID}`]);
  expect(h.result.settled).toEqual({ kind: "complete" });
  // variant omitted only when the configuration has none
  const nov = await harness({ model: { providerID: "q178stub", id: "stub-model" } });
  expect(Object.keys(JSON.parse(nov.calls.find((x) => x.startsWith("create:"))!.slice(7)).model).sort()).toEqual(["id", "providerID"]);
});

test("decision B (11/12/26): a variant-less model binds an omitted key or the 2.5.1 label \"default\", and nothing else", async () => {
  const bare = { providerID: "q178stub", id: "stub-model" };
  // The assistant record carries the same reported model as the session, so both checks see one form.
  const recordsWith = (model: Record<string, unknown>) =>
    okRecords().map((r) => (Object.hasOwn(r, "model") ? { ...r, model } : r));
  // Omitted-key control: the persisted model carries no variant key at all.
  const omitted = await harness({ model: bare, records: recordsWith(bare) });
  expect(omitted.result.settled).toEqual({ kind: "complete" });
  // The measured 2.5.1 form: the server reports variant "default" for a session created without one.
  const defaulted = await harness({ model: bare, persistModel: { ...bare, variant: "default" }, records: recordsWith({ ...bare, variant: "default" }) });
  expect(defaulted.result.settled).toEqual({ kind: "complete" });
  // Any other label against a variant-less configuration is a failed ownership proof: no prompt is sent.
  for (const variant of ["high", "Default", "default "]) {
    const other = await harness({ model: bare, persistModel: { ...bare, variant }, records: recordsWith(bare) });
    expect(other.result.settled).toEqual({ kind: "refused", code: "cleanup_blocked", diagnostic: "readback_invalid" });
    expect(other.calls.some((x) => x.startsWith("prompt:"))).toBe(false);
  }
  // "default" never stands in for a DECLARED variant.
  const declared = await harness({ persistModel: { providerID: MODEL.providerID, id: MODEL.id, variant: "default" } });
  expect(declared.result.settled).toEqual({ kind: "refused", code: "cleanup_blocked", diagnostic: "readback_invalid" });
  expect(declared.calls.some((x) => x.startsWith("prompt:"))).toBe(false);
});

test("C1 RED (r1 B1, B5): a failed ownership proof sends no prompt and mutates nothing; the fence stays", async () => {
  const c = await client();
  const persisted = (patch: Record<string, unknown>) => ({ kind: "ok", value: c.parseSessionItem({ ...WIRE.getBoundOk.data, id: SID, title: "q178-reviewer-relay", ...patch }) });
  for (const patch of [{ agent: "build" }, { permissions: [] }, { permissions: [{ action: "*", resource: "*", effect: "allow" }] }, { parentID: "ses_" + "2".repeat(26) }]) {
    const h = await harness({ faults: { get: (n) => (n === 1 ? persisted(patch) : undefined) } });
    expect(h.result.settled).toEqual({ kind: "refused", code: "cleanup_blocked", diagnostic: "readback_invalid" });
    expect(h.calls.some((x) => x.startsWith("prompt:") || x.startsWith("remove:") || x.startsWith("interrupt:"))).toBe(false);
    expect(h.marks).toEqual(["creating", `created:${SID}`]);
    expect(h.sent).toEqual([]);
  }
});

test("C1 RED: an ambiguous create acknowledgement is an orphan: no retry, no prompt, fence kept, cleanup_blocked", async () => {
  const h = await harness({ faults: { create: () => ({ kind: "failed" }) } });
  expect(h.calls.filter((x) => x.startsWith("create:")).length).toBe(1);
  expect(h.calls.some((x) => x.startsWith("prompt:") || x.startsWith("remove:"))).toBe(false);
  expect(h.marks).toEqual(["creating"]); // never retired: the sweep owns the orphan
  expect(h.result.settled).toEqual({ kind: "refused", code: "cleanup_blocked", diagnostic: "reviewer_unavailable" });
  expect(h.sent).toEqual([]);
});

test("C2 RED: exactly one prompt; a refused prompt (204 included, see H1) is never retried and never success", async () => {
  const ok = await harness();
  expect(ok.calls.filter((x) => x.startsWith("prompt:")).length).toBe(1);
  const h = await harness({ faults: { prompt: () => ({ kind: "failed" }) } });
  expect(h.calls.filter((x) => x.startsWith("prompt:")).length).toBe(1);
  // integrated review A, B1: a missing acknowledgement is ambiguous: no mutation, the fence is never retired
  expect(h.result.settled).toEqual({ kind: "refused", code: "cleanup_blocked", diagnostic: "reviewer_unavailable" });
  expect(h.calls.some((x) => x.startsWith("remove:") || x.startsWith("interrupt:"))).toBe(false);
  expect(h.marks).toEqual(["creating", `created:${SID}`, `prompting:${SID}`]);
  expect(h.sent).toEqual([]);
  const echo = await harness({ faults: { prompt: () => ({ kind: "ok", value: { messageID: "msg_" + "2".repeat(26), sessionID: SID, text: "other" } }) } });
  expect(echo.result.settled).toEqual({ kind: "refused", code: "cleanup_blocked", diagnostic: "readback_invalid" });
  expect(echo.marks.some((x) => x.startsWith("retired"))).toBe(false);
  // r1 B3: a persisted user record that is not the acknowledged one refuses, even with the same text
  const other = await harness({ faults: { prompt: () => ({ kind: "ok", value: { messageID: "msg_" + "2".repeat(26), sessionID: SID, text: TEXT } }) } });
  expect(other.result.settled).toEqual({ kind: "refused", code: "readback_invalid" });
  expect(other.sent).toEqual([]);
});

test("C3 RED: terminal readback follows .cursor.next only to the pinned end and returns the exact text parts", async () => {
  const h = await harness({ pageSize: 1 });
  expect(h.result.settled).toEqual({ kind: "complete" });
  expect(h.sent).toEqual(["q178 readback part-B"]);
  // 3 records + the empty end page, then one head re-read for the stable boundary, then the terminal session readback
  expect(h.calls.filter((x) => x.startsWith("messages:")).length).toBe(5);
  expect(h.calls.lastIndexOf(`get:${SID}`)).toBeGreaterThan(h.calls.lastIndexOf("messages:1:-"));
  const reason = await harness({ records: okRecords(WIRE.messagesReason).map((r) => (r.type === "user" ? { ...r, text: TEXT } : r)) });
  expect(reason.sent).toEqual(["q178 readback part-B"]); // reasoning never in output
});

test("C3 RED: retry, tool or unknown parts, a failed idle, a bad shape or a moving boundary refuse", async () => {
  const m = await own();
  const c = await client();
  const ctx = { agent: AGENT, model: MODEL, text: "q178 readback probe: STUB-ERROR" };
  const UID = okRecords()[2].id as string;
  const parse = (raw: Record<string, unknown>[]) => c.parseMessagePage({ data: raw, cursor: { previous: null, next: null } })!.records;
  const idle = okRecords()[0];
  // the pinned retry record (provider 500): never success
  expect(m.classifyRun(parse([idle, ...clone(WIRE.messagesRetry.data)]), ctx, UID)).toEqual({ ok: false, code: "readback_invalid" });
  const base = okRecords();
  const withPart = (part: unknown) => { const r = clone(base); (r[1].content as unknown[]).push(part); return r; };
  expect(m.classifyRun(parse(withPart({ type: "tool", name: "bash" })), { ...ctx, text: TEXT }, UID)).toEqual({ ok: false, code: "readback_invalid" });
  expect(m.classifyRun(parse(withPart({ type: "text", text: "x", extra: 1 })), { ...ctx, text: TEXT }, UID)).toEqual({ ok: false, code: "readback_invalid" });
  const failed = clone(base); failed[0] = { ...failed[0], outcome: "failed" };
  expect(m.classifyRun(parse(failed), { ...ctx, text: TEXT }, UID)).toEqual({ ok: false, code: "model_failed" });
  const interrupted = clone(base); interrupted[0] = { ...interrupted[0], outcome: "interrupted" };
  expect(m.classifyRun(parse(interrupted), { ...ctx, text: TEXT }, UID)).toEqual({ ok: false, code: "readback_invalid" });
  const unfinished = clone(base); delete (unfinished[1].time as Record<string, unknown>).completed;
  expect(m.classifyRun(parse(unfinished), { ...ctx, text: TEXT }, UID)).toEqual({ ok: false, code: "readback_invalid" });
  const empty = clone(base); empty[1].content = [];
  expect(m.classifyRun(parse(empty), { ...ctx, text: TEXT }, UID)).toEqual({ ok: false, code: "readback_invalid" });
  const otherAgent = clone(base); otherAgent[1].agent = "build";
  expect(m.classifyRun(parse(otherAgent), { ...ctx, text: TEXT }, UID)).toEqual({ ok: false, code: "readback_invalid" });
  expect(m.classifyRun(parse(base.slice(0, 2)), { ...ctx, text: TEXT }, UID)).toEqual({ ok: false, code: "readback_invalid" });
  // r1 B3: incomplete reasoning, a missing or extra assistant field, another raw finish refuse
  const halfReason = clone(okRecords(WIRE.messagesReason)); delete ((halfReason[1].content as Record<string, Record<string, unknown>>[])[0].time).completed;
  expect(m.classifyRun(parse(halfReason), { ...ctx, text: TEXT }, halfReason[2].id as string)).toEqual({ ok: false, code: "readback_invalid" });
  for (const patch of [{ rawFinish: null }, { rawFinish: "" }, { rawFinish: "x".repeat(65) }, { rawFinish: 1 }, { finish: "length" }, { extra: 1 }, { tokens: null }]) {
    const r = clone(base); Object.assign(r[1], patch);
    expect(m.classifyRun(parse(r), { ...ctx, text: TEXT }, UID)).toEqual({ ok: false, code: "readback_invalid" });
  }
  // S4-3m: finish "stop" with a provider-native raw reason is accepted. S4-3r: an absent rawFinish key is accepted (2.5.1 optional).
  for (const raw of ["end_turn", "STOP", "eos", "x".repeat(64)]) {
    const r = clone(base); r[1].rawFinish = raw;
    expect(m.classifyRun(parse(r), { ...ctx, text: TEXT }, UID)).toEqual({ ok: true, output: "q178 readback part-B" });
  }
  // S4-3m r1: finish "stop" with a native reason that contradicts it (truncation, filter, tool, error) refuses.
  for (const raw of ["length", "MAX_TOKENS", "max-output-tokens", "content_filter", "SAFETY", "tool_calls", "tool_use", "error", "unknown"]) {
    const r = clone(base); r[1].rawFinish = raw;
    expect({ raw, r: m.classifyRunDetailed(parse(r), { ...ctx, text: TEXT }, UID) }).toEqual({ raw, r: { ok: false, code: "readback_invalid", why: "finish", field: "raw_conflict" } });
  }
  const noRaw = clone(base); delete noRaw[1].rawFinish;
  expect(m.classifyRun(parse(noRaw), { ...ctx, text: TEXT }, UID)).toEqual({ ok: true, output: "q178 readback part-B" });
  // S4-3r: an absent rawFinish never relaxes finish: a non-stop finish without rawFinish still refuses.
  for (const fin of ["length", "error", undefined]) {
    const r = clone(base); delete r[1].rawFinish; if (fin === undefined) delete r[1].finish; else r[1].finish = fin;
    expect(m.classifyRun(parse(r), { ...ctx, text: TEXT }, UID)).toEqual({ ok: false, code: "readback_invalid" });
  }
  // S4-3r: the other required keys still refuse when absent.
  for (const k of ["id", "time", "type", "agent", "model", "content", "finish", "cost", "tokens"]) {
    const r = clone(base); delete r[1][k];
    // The page parser already refuses some (id, type); every other key refuses at classify.
    const page = c.parseMessagePage({ data: r, cursor: { previous: null, next: null } });
    const out = page === undefined ? "parse_refused" : m.classifyRun(page.records, { ...ctx, text: TEXT }, UID);
    expect({ k, out }).not.toEqual({ k, out: { ok: true, output: "q178 readback part-B" } });
    if (page !== undefined) expect({ k, out }).toEqual({ k, out: { ok: false, code: "readback_invalid" } });
  }
  const badRaw = clone(base); badRaw[1].rawFinish = null;
  expect(m.classifyRunDetailed(parse(badRaw), { ...ctx, text: TEXT }, UID)).toEqual({ ok: false, code: "readback_invalid", why: "finish", field: "raw" });
  const noCost = clone(base); delete noCost[1].cost;
  expect(m.classifyRun(parse(noCost), { ...ctx, text: TEXT }, UID)).toEqual({ ok: false, code: "readback_invalid" });
  expect(m.classifyRun(parse(base), { ...ctx, text: TEXT }, UID)).toEqual({ ok: true, output: "q178 readback part-B" }); // control
  expect(m.classifyRun(parse(base), { ...ctx, text: "different" }, UID)).toEqual({ ok: false, code: "readback_invalid" });
  // moving boundary: the head re-read names a newer record
  const moving = await harness({ faults: { messages: (n) => (n === 2 ? { kind: "ok", value: { records: [{ kind: "idle", id: "msg_" + "9".repeat(26), raw: {} }], next: "x", previous: null, bytes: 10 } } : undefined) } });
  expect(moving.result.settled).toEqual({ kind: "refused", code: "readback_invalid" });
  expect(moving.sent).toEqual([]);
});

test("Q178: classifyErrorDetail names a closed error token and status for an extra.error refusal", async () => {
  const m = await own();
  const c = await client();
  const ctx = { agent: AGENT, model: MODEL, text: TEXT };
  const UID = okRecords()[2].id as string;
  const parse = (raw: Record<string, unknown>[]) => c.parseMessagePage({ data: raw, cursor: { previous: null, next: null } })!.records;
  const withError = (error: unknown) => { const r = clone(okRecords()); r[1].error = error; return parse(r); };
  const SECRET = "sk-live-secret body text";
  const d = (error: unknown) => (m as any).classifyErrorDetail(withError(error));
  expect(d({ name: "provider.rate-limit", data: { statusCode: 429, message: SECRET } })).toEqual({ name: "provider.rate-limit", status: "429" });
  expect(d({ type: "provider.auth", statusCode: 401 })).toEqual({ name: "provider.auth", status: "401" });
  expect(d({ name: "ZhipuError " + SECRET, data: { statusCode: 500 } })).toEqual({ name: "other", status: "500" });
  expect(d({ name: "provider.weird", data: { statusCode: 99 } })).toEqual({ name: "provider.other", status: "none" });
  expect(d({ name: "unknown", data: { statusCode: "429" } })).toEqual({ name: "unknown", status: "none" });
  expect(d({ data: { statusCode: 600.5 } })).toEqual({ name: "none", status: "none" });
  // OpenCode SDK v2 assistant error names pass verbatim; their status sits in data.statusCode.
  expect(d({ name: "APIError", data: { statusCode: 503, message: SECRET, isRetryable: true } })).toEqual({ name: "APIError", status: "503" });
  expect(d({ name: "ProviderAuthError", data: { providerID: "zhipu", message: SECRET } })).toEqual({ name: "ProviderAuthError", status: "none" });
  expect(d({ name: "ContextOverflowError", data: { message: SECRET } })).toEqual({ name: "ContextOverflowError", status: "none" });
  expect(d({ name: "apierror" })).toEqual({ name: "other", status: "none" });
  expect(d({ name: "provider.go-limit" })).toEqual({ name: "provider.go-limit", status: "none" });
  expect(d({ type: "provider.transport" })).toEqual({ name: "provider.transport", status: "none" });
  expect(JSON.stringify(d({ name: "x", data: { message: SECRET, statusCode: 502 } }))).not.toContain("secret");
  // No error key on the refusing record: no detail.
  const noErr = clone(okRecords()); noErr[1].retry = 1;
  expect((m as any).classifyErrorDetail(parse(noErr))).toBeUndefined();
  // The decision is unchanged.
  expect(m.classifyRunDetailed(withError({ name: "provider.auth", data: { statusCode: 401, message: SECRET } }), ctx, UID))
    .toEqual({ ok: false, code: "readback_invalid", why: "assistant_keys", field: "extra.error" });
});

test("S4-3l: classifyRunDetailed names the closed reason and a short identifier; the decision equals classifyRun", async () => {
  const m = await own();
  const c = await client();
  const ctx = { agent: AGENT, model: MODEL, text: TEXT };
  const UID = okRecords()[2].id as string;
  const parse = (raw: Record<string, unknown>[]) => c.parseMessagePage({ data: raw, cursor: { previous: null, next: null } })!.records;
  const base = okRecords();
  const cases: Array<[Record<string, unknown>[], string, string, string]> = [];
  const noRoute = clone(base); noRoute[0] = { ...noRoute[0], outcome: "failed", error: { type: "provider.no-route", message: "Model unavailable: openai/x" } };
  cases.push([noRoute, "readback_invalid", "terminal_error", "provider.no-route"]);
  const bare = clone(base); bare[0] = { ...bare[0], outcome: "failed" };
  cases.push([bare, "model_failed", "terminal_failed", "none"]);
  const odd = clone(base); odd[0] = { ...odd[0], outcome: "interrupted" };
  cases.push([odd, "readback_invalid", "terminal_outcome", "interrupted"]);
  const tool = clone(base); (tool[1].content as unknown[]).push({ type: "tool", name: "bash" });
  cases.push([tool, "readback_invalid", "part", "tool"]);
  const extra = clone(base); extra[1].error = { name: "x" };
  cases.push([extra, "readback_invalid", "assistant_keys", "extra.error"]);
  const length = clone(base); length[1].finish = "length";
  cases.push([length, "readback_invalid", "finish", "length"]);
  const empty = clone(base); empty[1].content = [];
  cases.push([empty, "readback_invalid", "output_empty", "none"]);
  // S4-3u fix 1: newest-first [idle, assistant] reverses to [assistant, idle], which is not well ordered.
  cases.push([base.slice(0, 2), "readback_invalid", "kinds", "assistant.idle.idle"]);
  const other = clone(base); other[1].agent = "build";
  cases.push([other, "readback_invalid", "agent", "none"]);
  for (const [raw, code, why, field] of cases) {
    const recs = parse(raw);
    expect({ why, r: m.classifyRunDetailed(recs, ctx, UID) }).toEqual({ why, r: { ok: false, code, why, field } });
    expect(m.classifyRun(recs, ctx, UID)).toEqual({ ok: false, code });
  }
  // A provider error type that is not a short identifier never crosses.
  const leak = clone(base); leak[0] = { ...leak[0], outcome: "failed", error: { type: "Model unavailable: /home/u", message: "x" } };
  expect(m.classifyRunDetailed(parse(leak), ctx, UID)).toEqual({ ok: false, code: "readback_invalid", why: "terminal_error", field: "other" });
  // r1 (C2): identifier-shaped provider or server values outside the closed tables never cross.
  const shaped: Array<[Record<string, unknown>[], string]> = [];
  const t1 = clone(base); t1[0] = { ...t1[0], outcome: "failed", error: { type: "sk-live-4f9a2b", message: "x" } }; shaped.push([t1, "other"]);
  const t2 = clone(base); t2[0] = { ...t2[0], outcome: "failed", error: { type: "provider.sk123abc", message: "x" } }; shaped.push([t2, "provider.other"]);
  const t3 = clone(base); (t3[1].content as unknown[]).push({ type: "secretToken42" }); shaped.push([t3, "other"]);
  const t4 = clone(base); t4[1].apiKey_9f = 1; shaped.push([t4, "extra.other"]);
  const t5 = clone(base); t5[1].finish = "abc123def"; shaped.push([t5, "other"]);
  const t6 = clone(base); t6[0] = { ...t6[0], outcome: "ses_leak42" }; shaped.push([t6, "other"]);
  for (const [raw, field] of shaped) {
    const r = m.classifyRunDetailed(parse(raw), ctx, UID) as { field: string };
    expect(r.field).toBe(field);
    expect(m.CLASSIFY_FIELDS.has(r.field)).toBe(true);
  }
  // Success is unchanged.
  expect(m.classifyRunDetailed(parse(base), ctx, UID)).toEqual(m.classifyRun(parse(base), ctx, UID));
});

test("S4-3o: a completed assistant record with native and/or snapshot is accepted; their values never reach the output", async () => {
  const m = await own();
  const c = await client();
  const ctx = { agent: AGENT, model: MODEL, text: TEXT };
  const UID = okRecords()[2].id as string;
  const parse = (raw: Record<string, unknown>[]) => c.parseMessagePage({ data: raw, cursor: { previous: null, next: null } })!.records;
  const base = okRecords();
  const CANARY = "Q178CANARY-NATIVE-4b1e9c";
  const SNAP = "Q178CANARY-SNAPSHOT-7d2f05";
  const withNative = clone(base); withNative[1].native = { canary: CANARY, nested: { deeper: [1, 2] } };
  const withSnapshot = clone(base); withSnapshot[1].snapshot = { start: SNAP, end: "e", files: [SNAP] };
  const withBoth = clone(base); withBoth[1].native = { canary: CANARY }; withBoth[1].snapshot = { start: SNAP };
  // RED at base: each accepted record was refused with why "assistant_keys".
  for (const [raw, label] of [[withNative, "native"], [withSnapshot, "snapshot"], [withBoth, "both"]] as const) {
    const r = m.classifyRunDetailed(parse(raw as Record<string, unknown>[]), ctx, UID);
    expect({ label, r }).toEqual({ label, r: { ok: true, output: "q178 readback part-B" } });
    // Positive control: the same matcher finds a canary that is present in the record but must never be in the result.
    expect({ label, leaked: JSON.stringify(r).includes(CANARY) || JSON.stringify(r).includes(SNAP) }).toEqual({ label, leaked: false });
    expect({ label, control: JSON.stringify(raw).includes(CANARY) || JSON.stringify(raw).includes(SNAP) }).toEqual({ label, control: true });
  }
  // A bad shape refuses with a closed token and never names the value.
  const bad: Array<[string, unknown, string]> = [
    ["native", "string", "extra.native"], ["native", [1], "extra.native"], ["native", null, "extra.native"],
    ["snapshot", "string", "extra.snapshot"], ["snapshot", { start: 1 }, "extra.snapshot"],
    ["snapshot", { extra: "x" }, "extra.snapshot"], ["snapshot", { files: [1] }, "extra.snapshot"],
  ];
  for (const [key, value, field] of bad) {
    const r = clone(base); r[1][key] = value;
    const d = m.classifyRunDetailed(parse(r), ctx, UID);
    expect({ key, value: String(value), d }).toEqual({ key, value: String(value), d: { ok: false, code: "readback_invalid", why: "assistant_keys", field } });
    expect(m.CLASSIFY_FIELDS.has(field)).toBe(true);
  }
  // Every other extra key still refuses, exactly as before.
  for (const [key, value, field] of [["metadata", 1, "extra.metadata"], ["summary", "s", "extra.summary"], ["error", { name: "x" }, "extra.error"], ["retry", 1, "extra.retry"], ["apiKey_9f", 1, "extra.other"]] as const) {
    const r = clone(base); r[1][key] = value;
    expect(m.classifyRunDetailed(parse(r), ctx, UID)).toEqual({ ok: false, code: "readback_invalid", why: "assistant_keys", field });
  }
  // A missing required key still refuses, even with a valid native present.
  const noCost = clone(base); noCost[1].native = {}; delete noCost[1].cost;
  expect(m.classifyRunDetailed(parse(noCost), ctx, UID)).toEqual({ ok: false, code: "readback_invalid", why: "assistant_keys", field: "missing.cost" });
  // Control: the record without native or snapshot still succeeds.
  expect(m.classifyRun(parse(base), ctx, UID)).toEqual({ ok: true, output: "q178 readback part-B" });
});

test("C3 RED: a cursor that skips, cycles or never ends, or a duplicate record, refuses", async () => {
  const skip = await harness({ pageSize: 1, faults: { messages: (n) => (n === 1 ? { kind: "ok", value: { records: [{ kind: "idle", id: okRecords()[0].id, raw: okRecords()[0] }], next: msgCursor(okRecords()[2].id as string), previous: "p", bytes: 10 } } : undefined) } });
  expect(skip.result.settled).toEqual({ kind: "refused", code: "readback_invalid" });
  const r0 = okRecords()[0];
  const same = { kind: "ok", value: { records: [{ kind: "idle", id: r0.id, raw: r0 }], next: msgCursor(r0.id as string), previous: "p", bytes: 10 } };
  const cycle = await harness({ faults: { messages: () => same } });
  expect(cycle.result.settled).toEqual({ kind: "refused", code: "readback_invalid" });
  expect(cycle.counts.messages).toBe(2);
  const dup = clone(okRecords()); dup.splice(1, 0, clone(dup[0]));
  const d = await harness({ records: dup });
  expect(d.result.settled).toEqual({ kind: "refused", code: "readback_invalid" });
  let n = 0;
  const endless = await harness({ faults: { messages: () => { n += 1; const id = `msg_${String(n).padStart(26, "0")}`; return { kind: "ok", value: { records: [{ kind: "other", id }], next: msgCursor(id), previous: "p", bytes: 10 } }; } } });
  expect(endless.result.settled).toEqual({ kind: "refused", code: "readback_invalid" });
  expect(endless.counts.messages).toBe(32);
});

test("C4 RED: no COMPLETE without proved closure; exactly one COMPLETE with proved closure (control)", async () => {
  const unproved = await harness({ faults: { remove: () => ({ kind: "failed" }) } });
  expect(unproved.sent).toEqual([]);
  expect(unproved.result).toEqual({ settled: { kind: "refused", code: "cleanup_blocked" }, completeSent: false });
  const stillThere = await harness({ faults: { get: (k) => (k === 2 ? { kind: "ok", value: { id: SID } } : undefined) } });
  expect(stillThere.sent).toEqual([]);
  const unrecorded = await harness({ markFail: "retired" });
  expect(unrecorded.sent).toEqual([]);
  expect(unrecorded.result.settled).toEqual({ kind: "refused", code: "cleanup_blocked" });
  const proved = await harness();
  expect(proved.sent).toEqual(["q178 readback part-B"]);
  expect(proved.result.completeSent).toBe(true);
  expect(proved.marks.slice(-2)).toEqual([`closed:${SID}`, `retired:${SID}`]);
  expect(proved.calls.indexOf(`remove:${SID}`)).toBeGreaterThan(proved.calls.lastIndexOf("messages:1:-"));
});

test("C5 RED: deadline and abort latch their cause; closure still runs (interrupt once if running)", async () => {
  const late = await harness({ deadlineMs: 50, faults: { wait: () => new Promise(() => {}) } });
  expect(late.result.settled).toEqual({ kind: "refused", code: "deadline" });
  expect(late.calls.filter((x) => x.startsWith("interrupt:")).length).toBe(1);
  expect(late.calls).toContain(`remove:${SID}`);
  expect(late.sent).toEqual([]);
  const ac = new AbortController();
  const stopped = await harness({ signal: ac.signal, faults: { wait: () => { ac.abort(); return new Promise(() => {}); } } });
  expect(stopped.result.settled).toEqual({ kind: "refused", code: "aborted" });
  expect(stopped.sent).toEqual([]);
  const stuck = await harness({ deadlineMs: 50, faults: { wait: () => new Promise(() => {}), interrupt: () => ({ kind: "ok", value: { interrupted: true } }) } });
  // interrupt acknowledged but the session stays active: closure is not proved
  expect(stuck.result.settled).toEqual({ kind: "refused", code: "cleanup_blocked", diagnostic: "deadline" });
});

test("H1 RED: the session HTTP binding sends only pinned routes, maps 204 prompt to failed, and proves absence", async () => {
  const c = await client();
  const seen: string[] = [];
  const replies: Record<string, [number, unknown]> = {
    [`POST /api/session/${SID}/prompt`]: [204, null],
    [`GET /api/session/${SID}`]: [404, { _tag: "SessionNotFoundError", sessionID: SID, message: "x" }],
    [`POST /api/experimental/session/${SID}/wait`]: [204, null],
    [`GET /api/session/${SID}/message?limit=64`]: [200, WIRE.messagesOk],
    ["POST /api/session"]: [200, JSON.parse(JSON.stringify(WIRE.create.body).replaceAll(WIRE.create.body.data.id, SID))],
    [`DELETE /api/session/${SID}`]: [204, null],
  };
  const fetchImpl = async (url: string, init: { method: string; headers: Record<string, string>; body?: Uint8Array }) => {
    const u = new URL(url);
    const key = `${init.method} ${u.pathname}${u.search}`;
    seen.push(`${key} auth=${init.headers.authorization === "Basic x"} body=${init.body === undefined ? "-" : new TextDecoder().decode(init.body)}`);
    const [status, json] = replies[key] ?? [500, null];
    const bytes = json === null ? [] : [new TextEncoder().encode(JSON.stringify(json))];
    return { status, body: (async function* () { yield* bytes; })() };
  };
  const http = c.createReviewerSessionHttp("Basic x", c.makeSeams({ fetchImpl: fetchImpl as never }));
  const sig = new AbortController().signal;
  expect(await http.prompt(SID, "t", sig)).toEqual({ kind: "failed" }); // 204 is not success
  expect(await http.get(SID, sig)).toEqual({ kind: "absent" });
  expect(await http.wait(SID, sig)).toEqual({ kind: "ok", value: null });
  expect(await http.remove(SID, sig)).toEqual({ kind: "ok", value: null });
  const page = await http.messages(SID, 64, null, sig);
  expect(page.kind).toBe("ok");
  if (page.kind === "ok") expect(page.value.records.map((r) => r.kind)).toEqual(["idle", "assistant", "user"]);
  const made = await http.create({ agent: AGENT, title: "t", location: { directory: LOC }, model: MODEL, metadata: { expectedSha256: "0".repeat(64), relayOwner: "q178-reviewer-relay/v1", relayGeneration: GEN, invocationID: INV } }, sig);
  expect(made.kind).toBe("ok");
  expect(seen.every((s) => s.includes("auth=true"))).toBe(true);
  expect(seen[0]).toBe(`POST /api/session/${SID}/prompt auth=true body={"text":"t"}`);
  // pinned routes only: wrong method, unpinned path or free query refuse before any socket
  expect(c.pinnedWireRoute("GET", `/api/session/${SID}/message`, "?limit=64&cursor=abc")).toBe(true);
  expect(c.pinnedWireRoute("GET", `/api/session/${SID}/message`, "?limit=65")).toBe(false);
  expect(c.pinnedWireRoute("GET", `/api/session/${SID}/message`, "?limit=1&order=asc")).toBe(false);
  expect(c.pinnedWireRoute("POST", `/api/session/${SID}/interrupt`, "")).toBe(false);
  expect(c.pinnedWireRoute("GET", `/api/experimental/session/${SID}/wait`, "")).toBe(false);
  expect(c.pinnedWireRoute("PATCH", `/api/session/${SID}`, "")).toBe(false);
  expect(c.pinnedWireRoute("GET", "/api/session/../config", "")).toBe(false);
  // the pinned fixture shapes parse; the message cursor anchors on the last record
  expect(c.parsePromptAck(WIRE.promptAck.body)?.text).toBe("q178 readback probe: plain reply");
  expect(c.messageCursorAnchor(WIRE.messagesOk.cursor.next)).toBe(WIRE.messagesOk.data[2].id);
  expect(c.messageCursorAnchor(WIRE.messagesOk.cursor.previous)).toBeUndefined();
  expect(WIRE.pagesOkLimit1[3]).toEqual({ data: [], cursor: { previous: null, next: null } });
});

test("O1 RED (sweep fix): a session that has run carries `outcome` and still parses for the sweep", async () => {
  const c = await client();
  const item = c.parseSessionItem(WIRE.getFinalOk.data);
  expect(item?.id).toBe(WIRE.getFinalOk.data.id);
  expect(item?.model).toEqual(MODEL);
  expect(c.parseSessionItem({ ...WIRE.getFinalOk.data, extra: 1 })).toBeUndefined();
});

test("C6 RED (r1 B4): cleanup runs after the deadline; an abort during closure refuses; terminal readback is rechecked", async () => {
  const c = await client();
  // the binding holds no fixed deadline: a request long after construction is still sent
  let t = 0;
  const sent: string[] = [];
  const fetchImpl = async (url: string, init: { method: string }) => { sent.push(`${init.method} ${new URL(url).pathname}`); return { status: 204, body: null }; };
  const http = c.createReviewerSessionHttp("Basic x", c.makeSeams({ fetchImpl: fetchImpl as never, nowMs: () => t }));
  t = 10 * 60 * 60 * 1000;
  expect(await http.remove(SID, new AbortController().signal)).toEqual({ kind: "ok", value: null });
  expect(sent).toEqual([`DELETE /api/session/${SID}`]);
  // abort during closure: no COMPLETE
  const ac = new AbortController();
  const h = await harness({ signal: ac.signal, faults: { remove: () => { ac.abort(); return undefined; } } });
  expect(h.result.settled).toEqual({ kind: "refused", code: "aborted" });
  expect(h.sent).toEqual([]);
  // terminal session readback must still be ours and `succeeded`
  const notDone = await harness({ faults: { get: (n) => (n === 2 ? { kind: "ok", value: c.parseSessionItem({ ...WIRE.getFinalOk.data, id: SID, title: "q178-reviewer-relay", outcome: "interrupted" }) } : undefined) } });
  expect(notDone.result.settled).toEqual({ kind: "refused", code: "readback_invalid" });
  expect(notDone.sent).toEqual([]);
});

test("C7 RED (r1 B6, B7): the head re-read counts in the page budget; invalid shapes and overflow are readback_invalid", async () => {
  const c = await client();
  // 31 full pages then the empty end: the head re-read would be page 33
  let n = 0;
  const h = await harness({ faults: { messages: () => {
    n += 1;
    if (n === 32) return { kind: "ok", value: { records: [], next: null, previous: null, bytes: 10 } };
    const id = `msg_${String(n).padStart(26, "0")}`;
    return { kind: "ok", value: { records: [{ kind: "other", id }], next: msgCursor(id), previous: "p", bytes: 10 } };
  } } });
  expect(h.result.settled).toEqual({ kind: "refused", code: "readback_invalid" });
  expect(h.counts.messages).toBe(32);
  const bad = await harness({ faults: { messages: () => ({ kind: "invalid" }) } });
  expect(bad.result.settled).toEqual({ kind: "refused", code: "readback_invalid" });
  const down = await harness({ faults: { messages: () => ({ kind: "failed" }) } });
  expect(down.result.settled).toEqual({ kind: "refused", code: "reviewer_unavailable" });
  // binding: an overflowing or malformed 200 body is invalid; another status is failed
  const big = new Uint8Array(17 * 1024 * 1024).fill(0x20);
  const replies: Record<string, [number, Uint8Array[]]> = {
    [`GET /api/session/${SID}/message?limit=64`]: [200, [big]],
    [`GET /api/session/${SID}/message?limit=1`]: [200, [new TextEncoder().encode('{"data":[{"id":"x"}],"cursor":{"previous":null,"next":null}}')]],
    [`GET /api/session/${SID}/message?limit=2`]: [500, []],
  };
  const fetchImpl = async (url: string, init: { method: string; body?: Uint8Array }) => {
    const u = new URL(url); const [status, chunks] = replies[`${init.method} ${u.pathname}${u.search}`] ?? [200, []];
    return { status, body: (async function* () { yield* chunks; })() };
  };
  const http = c.createReviewerSessionHttp("Basic x", c.makeSeams({ fetchImpl: fetchImpl as never }));
  const sig = new AbortController().signal;
  expect(await http.messages(SID, 64, null, sig)).toEqual({ kind: "invalid", why: "overflow" });
  expect(await http.messages(SID, 1, null, sig)).toEqual({ kind: "invalid", why: "shape" });
  expect(await http.messages(SID, 2, null, sig)).toEqual({ kind: "failed" });
  // the prompt acknowledgement cap admits a full-size prompt echo (1 MiB of text here, over the 1 MiB session cap)
  const textBig = "x".repeat(1024 * 1024 + 10);
  const ack = new TextEncoder().encode(JSON.stringify({ data: { ...WIRE.promptAck.body.data, sessionID: SID, payload: { text: textBig } } }));
  const promptHttp = c.createReviewerSessionHttp("Basic x", c.makeSeams({ fetchImpl: (async () => ({ status: 200, body: (async function* () { yield ack; })() })) as never }));
  const r = await promptHttp.prompt(SID, textBig, sig);
  expect(r.kind).toBe("ok");
  // an over-size prompt is never sent
  let calls = 0;
  const never = c.createReviewerSessionHttp("Basic x", c.makeSeams({ fetchImpl: (async () => { calls += 1; return { status: 200, body: null }; }) as never }));
  expect(await never.prompt(SID, "y".repeat(16 * 1024 * 1024), sig)).toEqual({ kind: "invalid", why: "unsent" });
  expect(calls).toBe(0);
});

test("C8 (r2 B4): the first cause wins through closure; fence writes check the deadline; cleanup has an absolute budget", async () => {
  // the deadline expires first, then an abort arrives during closure: the cause stays `deadline`
  const ac = new AbortController();
  const both = await harness({ deadlineMs: 50, signal: ac.signal, faults: { wait: () => new Promise(() => {}), remove: () => { ac.abort(); return undefined; } } });
  expect(both.result.settled).toEqual({ kind: "refused", code: "deadline" });
  expect(both.sent).toEqual([]);
  // the run ends in time, the deadline expires during closure, then an abort arrives: still `deadline`
  const ac2 = new AbortController();
  const inClose = await harness({ deadlineMs: 150, signal: ac2.signal, faults: { remove: async () => { await Bun.sleep(250); ac2.abort(); return { kind: "ok", value: null }; } } });
  expect(inClose.result.settled).toEqual({ kind: "refused", code: "cleanup_blocked", diagnostic: "deadline" });
  expect(inClose.sent).toEqual([]);
  // a fence write that ends after the deadline stops the run before the next request
  const slow = await harness({ deadlineMs: 30, markHook: (st) => (st === "prompting" ? Bun.sleep(80) : undefined) });
  expect(slow.result.settled.kind).toBe("refused");
  expect((slow.result.settled as { code: string }).code === "deadline" || (slow.result.settled as { diagnostic?: string }).diagnostic === "deadline").toBe(true);
  expect(slow.calls.some((x) => x.startsWith("prompt:"))).toBe(false);
  // cleanup: a fence write that uses up the 5 s budget (monotonic clock) is not followed by another write
  let t = 0;
  const spent = await harness({ now: () => t, markHook: (st) => { if (st === "closed") t += 6_000; } });
  expect(spent.result.settled).toEqual({ kind: "refused", code: "cleanup_blocked" });
  expect(spent.marks).not.toContain(`retired:${SID}`);
  expect(spent.sent).toEqual([]);
});

test("C9 (r2 B6, B7, new): aggregate byte cap per request, auth cause, status kept on overflow, exact head re-read, malformed idle", async () => {
  const c = await client();
  const m = await own();
  // B6: each message request carries the remaining aggregate budget
  const h = await harness({ pageSize: 1 });
  expect(h.result.settled).toEqual({ kind: "complete" });
  expect(h.caps[0]).toBe(m.READBACK_MAX_BYTES);
  expect(h.caps.every((cap, i) => i === 0 || cap < h.caps[i - 1])).toBe(true);
  // B7: an authenticated 401/403 is the auth cause, also for a large body; an oversized non-success is failed, not invalid
  const authRun = await harness({ faults: { messages: () => ({ kind: "auth" }) } });
  expect(authRun.result.settled).toEqual({ kind: "refused", code: "auth" });
  const big = new Uint8Array(17 * 1024 * 1024).fill(0x20);
  const small = new TextEncoder().encode(JSON.stringify(WIRE.messagesOk));
  let read = 0;
  const replies: Record<string, [number, Uint8Array[]]> = {
    [`GET /api/session/${SID}/message?limit=64`]: [500, [big]],
    [`GET /api/session/${SID}/message?limit=1`]: [401, [big]],
    [`GET /api/session/${SID}/message?limit=2`]: [403, []],
    [`GET /api/session/${SID}/message?limit=3`]: [200, [small]],
  };
  const fetchImpl = async (url: string, init: { method: string }) => {
    const u = new URL(url); const [status, chunks] = replies[`${init.method} ${u.pathname}${u.search}`] ?? [200, []];
    return { status, body: (async function* () { for (const ch of chunks) { read += ch.byteLength; yield ch; } })() };
  };
  const http = c.createReviewerSessionHttp("Basic x", c.makeSeams({ fetchImpl: fetchImpl as never }));
  const sig = new AbortController().signal;
  expect(await http.messages(SID, 64, null, sig)).toEqual({ kind: "failed" });
  expect(await http.messages(SID, 1, null, sig)).toEqual({ kind: "auth" });
  expect(await http.messages(SID, 2, null, sig)).toEqual({ kind: "auth" });
  expect(read).toBe(0); // a status the caller does not read is never buffered
  expect((await http.messages(SID, 3, null, sig)).kind).toBe("ok");
  expect(await http.messages(SID, 3, null, sig, small.byteLength - 1)).toEqual({ kind: "invalid", why: "overflow" }); // over the remaining budget
  // new: a head re-read with the same id but another outcome refuses
  const changed = (patch: Record<string, unknown>) => harness({ faults: { messages: (n) => {
    if (n !== 3) return undefined;
    const raw = { data: [{ ...okRecords()[0], ...patch }], cursor: { previous: "p", next: msgCursor(okRecords()[0].id as string) } };
    return { kind: "ok", value: { ...c.parseMessagePage(raw)!, bytes: 10 } };
  } } });
  expect((await changed({})).result.settled).toEqual({ kind: "complete" }); // control
  for (const patch of [{ outcome: "failed", error: { name: "ProviderError", message: "x" } }, { type: "assistant" }]) {
    const r = await changed(patch);
    expect(r.result.settled).toEqual({ kind: "refused", code: "readback_invalid" });
    expect(r.sent).toEqual([]);
  }
  // new: a failed idle with an extra time key is malformed, not model_failed
  const parse = (raw: Record<string, unknown>[]) => c.parseMessagePage({ data: raw, cursor: { previous: null, next: null } })!.records;
  const bad = okRecords(); bad[0] = { ...bad[0], outcome: "failed", time: { ...(bad[0].time as object), extra: 1 } };
  expect(m.classifyRun(parse(bad), { agent: AGENT, model: MODEL, text: TEXT }, okRecords()[2].id as string)).toEqual({ ok: false, code: "readback_invalid" });
});

test("integrated review A, B2: readiness bound to the invocation is checked before prompt, after readback and before COMPLETE", async () => {
  const ok = await harness();
  const at = (h: { calls: string[] }, x: string) => h.calls.indexOf(x);
  expect(at(ok, "readiness:1")).toBeLessThan(at(ok, `prompt:${SID}`));
  expect(at(ok, "readiness:2")).toBeGreaterThan(ok.calls.lastIndexOf("messages:1:-") + 1); // after the terminal readback
  expect(at(ok, "readiness:2")).toBeLessThan(at(ok, `remove:${SID}`));
  expect(at(ok, "readiness:3")).toBeGreaterThan(at(ok, "mark:retired"));
  expect(ok.result.settled).toEqual({ kind: "complete" });
  // before prompt: no prompt is sent; closure is proved, so the cause settles as itself
  const before = await harness({ readiness: (n) => (n === 1 ? "mismatch" : "ok") });
  expect(before.calls.some((x) => x.startsWith("prompt:"))).toBe(false);
  expect(before.result.settled).toEqual({ kind: "refused", code: "capability" });
  // after readback and before COMPLETE: no COMPLETE is sent
  for (const n of [2, 3]) {
    const h = await harness({ readiness: (k) => (k === n ? "mismatch" : "ok") });
    expect(h.result.settled).toEqual({ kind: "refused", code: "capability" });
    expect(h.sent).toEqual([]);
  }
  const malformed = await harness({ readiness: (k) => (k === 3 ? "invalid" : "ok") });
  expect(malformed.result.settled).toEqual({ kind: "refused", code: "readback_invalid" });
  expect(malformed.sent).toEqual([]);
});

test("integrated review A, B4: an old COMPLETE verdict grants no new send; the send claim is exclusive", async () => {
  const m = await own();
  const first = await harness();
  expect(first.sent).toHaveLength(1);
  const reused = m.createSettlement();
  reused.settle(true); // an old COMPLETE verdict
  const again = await harness({ settlement: reused });
  expect(again.calls).toEqual([]); // no I/O
  expect(again.sent).toEqual([]);
  expect(again.result.completeSent).toBe(false);
  const s = m.createSettlement();
  expect(s.claimSend()).toBe(false); // not settled
  s.settle(true);
  expect(s.claimSend()).toBe(true);
  expect(s.claimSend()).toBe(false);
  const refused = m.createSettlement();
  refused.claim("deadline", true);
  expect(refused.claimSend()).toBe(false);
});

test("integrated review r2: the readiness check before prompt follows the last awaited fence write", async () => {
  const h = await harness();
  const i = h.calls.indexOf("readiness:1");
  expect(h.calls.indexOf("mark:prompting")).toBeLessThan(i);
  expect(h.calls[i + 1]).toBe(`prompt:${SID}`); // nothing between the check and the send
  // a failed check after the `prompting` record sends no prompt; the session is closed, so the fence retires
  const r = await harness({ readiness: (n) => (n === 1 ? "mismatch" : "ok") });
  expect(r.calls.some((x) => x.startsWith("prompt:"))).toBe(false);
  expect(r.result.settled).toEqual({ kind: "refused", code: "capability" });
  expect(r.marks.at(-1)).toBe(`retired:${SID}`);
});

test("S4-3j: the step that latched the first cause reaches onStop with its code, the answer read at that step and why it was invalid", async () => {
  const c = await client();
  expect((await harness()).stops).toEqual([]);
  expect((await harness({ faults: { create: () => ({ kind: "invalid", why: "shape" }) } })).stops).toEqual(["create:readback_invalid:invalid:shape"]);
  expect((await harness({ faults: { create: () => ({ kind: "invalid", why: "decode" }) } })).stops).toEqual(["create:readback_invalid:invalid:decode"]);
  expect((await harness({ faults: { create: () => ({ kind: "failed" }) } })).stops).toEqual(["create:reviewer_unavailable:failed:none"]);
  expect((await harness({ faults: { create: () => ({ kind: "auth" }) } })).stops).toEqual(["create:auth:auth:none"]);
  // A local proof check reads no answer of its own: never the earlier step's answer.
  const persisted = { kind: "ok", value: c.parseSessionItem({ ...WIRE.getBoundOk.data, id: SID, title: "q178-reviewer-relay", agent: "build" }) };
  expect((await harness({ faults: { get: (n) => (n === 1 ? persisted : undefined) } })).stops).toEqual(["bound_proof:readback_invalid:none:none"]);
  expect((await harness({ faults: { get: (n) => (n === 1 ? { kind: "invalid", why: "overflow" } : undefined) } })).stops).toEqual(["bound_read:readback_invalid:invalid:overflow"]);
  expect((await harness({ markFail: "creating" })).stops).toEqual(["mark:cleanup_blocked:none:none"]);
  expect((await harness({ readiness: (n) => (n === 1 ? "invalid" : "ok") })).stops).toEqual(["ready_before:readback_invalid:invalid:none"]);
  expect((await harness({ readiness: (n) => (n === 1 ? "mismatch" : "ok") })).stops).toEqual(["ready_before:capability:mismatch:none"]);
  expect((await harness({ faults: { prompt: () => ({ kind: "failed" }) } })).stops).toEqual(["prompt:reviewer_unavailable:failed:none"]);
  expect((await harness({ faults: { active: () => ({ kind: "ok", value: new Set([SID]) }) } })).stops).toEqual(["active:readback_invalid:ok:none"]);
  expect((await harness({ readiness: (n) => (n === 2 ? "mismatch" : "ok") })).stops).toEqual(["ready_after:capability:mismatch:none"]);
  // Paging: the fetch, the page budget, the byte budget, the chain end, the chain and the boundary are separate sites.
  expect((await harness({ faults: { messages: () => ({ kind: "invalid", why: "shape" }) } })).stops).toEqual(["page:readback_invalid:invalid:shape"]);
  const reads = (await harness()).counts.messages; // the head re-read is the last messages call
  expect((await harness({ faults: { messages: (n) => (n === reads ? { kind: "invalid", why: "overflow" } : undefined) } })).stops).toEqual(["boundary_read:readback_invalid:invalid:overflow"]);
  let n = 0;
  const budget = await harness({ faults: { messages: () => {
    n += 1;
    if (n === 32) return { kind: "ok", value: { records: [], next: null, previous: null, bytes: 10 } };
    const id = `msg_${String(n).padStart(26, "0")}`;
    return { kind: "ok", value: { records: [{ kind: "other", id }], next: msgCursor(id), previous: "p", bytes: 10 } };
  } } });
  expect(budget.stops).toEqual(["page_budget:readback_invalid:none:none"]);
  const huge = await harness({ faults: { messages: () => ({ kind: "ok", value: { records: [], next: null, previous: null, bytes: 1024 * 1024 * 1024 } }) } });
  expect(huge.stops).toEqual(["page_bytes:readback_invalid:none:none"]);
  const end = await harness({ faults: { messages: () => ({ kind: "ok", value: { records: [], next: "x", previous: null, bytes: 10 } }) } });
  expect(end.stops).toEqual(["chain_end:readback_invalid:none:none"]);
  const id1 = "msg_" + "1".repeat(26);
  const skip = await harness({ faults: { messages: () => ({ kind: "ok", value: { records: [{ kind: "other", id: id1 }], next: msgCursor("msg_" + "2".repeat(26)), previous: "p", bytes: 10 } }) } });
  expect(skip.stops).toEqual(["chain:readback_invalid:none:none"]);
  const moved = await harness({ faults: { messages: (k) => (k === reads ? { kind: "ok", value: { records: [{ kind: "other", id: id1 }], next: msgCursor(id1), previous: "p", bytes: 10 } } : undefined) } });
  expect(moved.stops).toEqual(["boundary:readback_invalid:none:none"]);
  // The readiness check before COMPLETE reports its own answer, never a stale main-sequence or closure answer.
  expect((await harness({ readiness: (k) => (k === 3 ? "invalid" : "ok") })).stops).toEqual(["ready_final:readback_invalid:invalid:none"]);
  expect((await harness({ readiness: (k) => (k === 3 ? "mismatch" : "ok") })).stops).toEqual(["ready_final:capability:mismatch:none"]);
  // An exception that is not a Stop is `thrown`, and still settles as readback_invalid.
  expect((await harness({ faults: { create: () => ({ kind: "ok", value: null }) } })).stops).toEqual(["thrown:readback_invalid:ok:none"]);
  // The hook never changes the decision: settlement, server calls, fence writes and COMPLETE are identical when it throws.
  const cases: Array<Parameters<typeof harness>[0]> = [
    { faults: { create: () => ({ kind: "invalid", why: "shape" }) } },
    { faults: { messages: () => ({ kind: "invalid", why: "shape" }) } },
    { faults: { active: () => ({ kind: "ok", value: new Set([SID]) }) } },
    { readiness: (k) => (k === 3 ? "invalid" : "ok") },
  ];
  for (const opts of cases) {
    const quiet = await harness(opts);
    const loud = await harness({ ...opts, stopThrows: true });
    expect(loud.result).toEqual(quiet.result);
    expect(loud.calls).toEqual(quiet.calls);
    expect(loud.marks).toEqual(quiet.marks);
    expect(loud.sent).toEqual(quiet.sent);
    expect(loud.stops).toEqual(quiet.stops);
  }
});

test("S4-3s: assistant records and parts follow the full OpenCode 2.5.1 schema; opaque values never reach the output", async () => {
  const m = await own();
  const c = await client();
  const ctx = { agent: AGENT, model: MODEL, text: TEXT };
  const UID = okRecords()[2].id as string;
  const parse = (raw: Record<string, unknown>[]) => c.parseMessagePage({ data: raw, cursor: { previous: null, next: null } })!.records;
  const CANARY = "Q178CANARY-S43S-5c7a21";
  const base = okRecords();
  const reasonBase = okRecords(WIRE.messagesReason).map((r) => (r.type === "user" ? { ...r, text: TEXT } : r));
  const RUID = reasonBase[2].id as string;
  const parts = (r: Record<string, unknown>[]) => r[1].content as Record<string, unknown>[];
  const ok = (r: Record<string, unknown>[], uid: string) => {
    const out = m.classifyRun(parse(r), ctx, uid);
    expect(out.ok).toBe(true);
    expect(JSON.stringify(out)).not.toContain(CANARY);
  };
  const refused = (r: Record<string, unknown>[], uid: string) => expect(m.classifyRun(parse(r), ctx, uid)).toEqual({ ok: false, code: "readback_invalid" });
  // Accepted: text part with native; reasoning part without native; reasoning without time; assistant metadata.
  const textNative = clone(base); for (const p of parts(textNative)) if (p.type === "text") p.native = { canary: CANARY };
  ok(textNative, UID);
  const reasonNoNative = clone(reasonBase); for (const p of parts(reasonNoNative)) if (p.type === "reasoning") delete p.native;
  ok(reasonNoNative, RUID);
  const reasonNoTime = clone(reasonBase); for (const p of parts(reasonNoTime)) if (p.type === "reasoning") delete p.time;
  ok(reasonNoTime, RUID);
  const withMeta = clone(base); withMeta[1].metadata = { canary: CANARY };
  ok(withMeta, UID);
  // Still refused: a non-object native on a text part, an unknown key on a text or reasoning part, incomplete reasoning
  // time, a reasoning part without text, and a non-object metadata.
  const textBadNative = clone(base); for (const p of parts(textBadNative)) if (p.type === "text") p.native = "x";
  refused(textBadNative, UID);
  const textExtra = clone(base); for (const p of parts(textExtra)) if (p.type === "text") p.id = "x";
  refused(textExtra, UID);
  const reasonExtra = clone(reasonBase); for (const p of parts(reasonExtra)) if (p.type === "reasoning") p.extra = 1;
  refused(reasonExtra, RUID);
  const reasonHalf = clone(reasonBase); for (const p of parts(reasonHalf)) if (p.type === "reasoning") delete (p.time as Record<string, unknown>).completed;
  refused(reasonHalf, RUID);
  const reasonNoText = clone(reasonBase); for (const p of parts(reasonNoText)) if (p.type === "reasoning") delete p.text;
  refused(reasonNoText, RUID);
  const badMeta = clone(base); badMeta[1].metadata = [CANARY];
  refused(badMeta, UID);
  // A tool part still refuses.
  const tool = clone(base); parts(tool).push({ type: "tool", id: "t", name: "bash", state: { status: "completed" }, time: { created: 1 } });
  refused(tool, UID);
});

test("S4-3u: a multi-step run is accepted up to the cap; earlier steps are validated and never reach the output", async () => {
  const m = await own();
  const c = await client();
  const ctx = { agent: AGENT, model: MODEL, text: TEXT };
  const base = okRecords();
  const UID = base[2].id as string;
  const CANARY = "Q178EARLIER-CANARY-4b1e9c";
  const parse = (raw: Record<string, unknown>[]) => c.parseMessagePage({ data: raw, cursor: { previous: null, next: null } })!.records;
  const detail = (raw: Record<string, unknown>[]) => m.classifyRunDetailed(parse(raw), ctx, UID);
  /** newest first: idle, last answer, N earlier tool steps, user. */
  const run = (n: number, mutate?: (r: Record<string, unknown>) => void): Record<string, unknown>[] => {
    const out = [clone(base[0]), clone(base[1])];
    for (let i = 0; i < n; i += 1) {
      const r = clone(base[1]);
      r.id = `msg_${String(i + 1).padStart(26, "0")}`;
      r.finish = "tool-calls";
      delete r.rawFinish;
      r.content = [{ type: "text", text: CANARY + i }, { type: "tool", id: "t1", name: "bash", state: { status: "completed", input: {}, content: [{ type: "text", text: "ok" }] }, time: { created: 1 } }];
      mutate?.(r);
      out.push(r);
    }
    out.push(clone(base[2]));
    return out;
  };
  // Accepted 4-message run: only the newest assistant's text is the output.
  const four = run(1);
  expect(detail(four)).toEqual({ ok: true, output: "q178 readback part-B" });
  expect(JSON.stringify(detail(four))).not.toContain(CANARY);
  // The same run through the invocation settles complete and sends only the final text.
  const h = await harness({ records: four });
  expect(h.result.settled).toEqual({ kind: "complete" });
  expect(h.sent).toEqual(["q178 readback part-B"]);
  expect(h.sent.join("")).not.toContain(CANARY);
  // An earlier assistant must finish "tool-calls"; another finish maps to its closed token.
  for (const [finish, field] of [["stop", "stop"], ["length", "length"]] as const) {
    const d = detail(run(1, (r) => { r.finish = finish; }));
    expect({ finish, d }).toEqual({ finish, d: { ok: false, code: "readback_invalid", why: "finish", field } });
  }
  // An absent required finish is the same missing-key refusal as on the newest assistant.
  expect(detail(run(1, (r) => { delete r.finish; }))).toEqual({ ok: false, code: "readback_invalid", why: "assistant_keys", field: "missing.finish" });
  // Earlier agent and model changes refuse with their own tokens.
  expect(detail(run(1, (r) => { r.agent = "build"; }))).toEqual({ ok: false, code: "readback_invalid", why: "agent", field: "none" });
  expect(detail(run(1, (r) => { r.model = { providerID: "q178stub", id: "other" }; }))).toEqual({ ok: false, code: "readback_invalid", why: "model", field: "none" });
  // Earlier rawFinish: a native tool reason is valid; a final-answer reason or a bad shape refuses.
  for (const raw of ["tool_calls", "FUNCTION_CALL", "tool-use"]) {
    expect(detail(run(1, (r) => { r.rawFinish = raw; }))).toEqual({ ok: true, output: "q178 readback part-B" });
  }
  for (const raw of ["stop", "length"]) {
    expect(detail(run(1, (r) => { r.rawFinish = raw; }))).toEqual({ ok: false, code: "readback_invalid", why: "finish", field: "raw_conflict" });
  }
  for (const raw of [null, "", "x".repeat(65), 1]) {
    expect(detail(run(1, (r) => { r.rawFinish = raw; }))).toEqual({ ok: false, code: "readback_invalid", why: "finish", field: "raw" });
  }
  // An earlier opaque part type is refused; a tool part on the newest assistant is still refused.
  for (const [type, field] of [["file", "file"], ["unknownType", "other"]] as const) {
    expect(detail(run(1, (r) => { (r.content as unknown[]).push({ type }); }))).toEqual({ ok: false, code: "readback_invalid", why: "part", field });
  }
  const lastTool = run(1);
  (lastTool[1].content as unknown[]).push({ type: "tool", name: "bash" });
  expect(detail(lastTool)).toEqual({ ok: false, code: "readback_invalid", why: "part", field: "tool" });
  // Earlier record-shape checks reuse the same tokens.
  expect(detail(run(1, (r) => { r.extra = 1; }))).toEqual({ ok: false, code: "readback_invalid", why: "assistant_keys", field: "extra.other" });
  expect(detail(run(1, (r) => { delete r.cost; }))).toEqual({ ok: false, code: "readback_invalid", why: "assistant_keys", field: "missing.cost" });
  // Count: 9 messages exceed the cap, 8 is the accepted boundary, 2 keeps the n2 control.
  expect(detail(run(6))).toEqual({ ok: false, code: "readback_invalid", why: "count", field: "over_cap" });
  expect(detail(run(5))).toEqual({ ok: true, output: "q178 readback part-B" });
  // S4-3u fix 1: [idle, assistant] is not well ordered; the closed kinds token replaces the old n2 count.
  expect(detail(base.slice(0, 2))).toEqual({ ok: false, code: "readback_invalid", why: "kinds", field: "assistant.idle.idle" });
  // Well-ordered user + idle controls: succeeded idle gives n2; failed idle keeps its terminal cause.
  expect(detail([clone(base[0]), clone(base[2])])).toEqual({ ok: false, code: "readback_invalid", why: "count", field: "n2" });
  const n2Failed = [clone(base[0]), clone(base[2])];
  n2Failed[0] = { ...n2Failed[0], outcome: "failed" };
  expect(detail(n2Failed)).toEqual({ ok: false, code: "model_failed", why: "terminal_failed", field: "none" });
  // The new and reused field tokens all belong to the closed table.
  for (const field of ["none", "stop", "length", "raw", "raw_conflict", "file", "other", "tool", "over_cap", "n2", "extra.other", "missing.cost", "missing.finish"]) {
    expect({ field, closed: m.CLASSIFY_FIELDS.has(field) }).toEqual({ field, closed: true });
  }
  expect(m.CLASSIFY_FIELDS.has("over_cap")).toBe(true);
});

test("S4-3u fix 1: earlier tool parts need a strict 2.5.1 envelope; step parts refuse; shape precedes the cause", async () => {
  const m = await own();
  const c = await client();
  const ctx = { agent: AGENT, model: MODEL, text: TEXT };
  const base = okRecords();
  const UID = base[2].id as string;
  const parse = (raw: Record<string, unknown>[]) => c.parseMessagePage({ data: raw, cursor: { previous: null, next: null } })!.records;
  const detail = (raw: Record<string, unknown>[]) => m.classifyRunDetailed(parse(raw), ctx, UID);
  const goodTool = (): Record<string, unknown> => ({ type: "tool", id: "t1", name: "bash", state: { status: "completed", input: {}, content: [{ type: "text", text: "ok" }] }, time: { created: 1 } });
  /** newest first: idle, last answer, N earlier tool steps, user. */
  const run = (n: number, mutate?: (r: Record<string, unknown>) => void): Record<string, unknown>[] => {
    const out = [clone(base[0]), clone(base[1])];
    for (let i = 0; i < n; i += 1) {
      const r = clone(base[1]);
      r.id = `msg_${String(i + 1).padStart(26, "0")}`;
      r.finish = "tool-calls";
      delete r.rawFinish;
      r.content = [{ type: "text", text: "early" + i }, goodTool()];
      mutate?.(r);
      out.push(r);
    }
    out.push(clone(base[2]));
    return out;
  };
  const part = (r: Record<string, unknown>, i: number) => (r.content as Record<string, unknown>[])[i];
  const refusal = (field: string) => ({ ok: false, code: "readback_invalid", why: "part", field });
  // Control: a valid completed envelope on an earlier step is accepted; its opaque values never reach the output.
  expect(detail(run(1))).toEqual({ ok: true, output: "q178 readback part-B" });
  // Malformed envelopes on an earlier tool step each refuse with the closed `tool` token.
  const badTool: Array<[string, (p: Record<string, unknown>) => void]> = [
    ["extra key", (p) => { p.extra = 1; }],
    ["missing name", (p) => { delete p.name; }],
    ["missing state", (p) => { delete p.state; }],
    ["name wrong type", (p) => { p.name = 1; }],
    ["time wrong type", (p) => { p.time = { created: "x" }; }],
    ["running state", (p) => { p.state = { status: "running", input: {}, metadata: {} }; }],
    ["streaming state", (p) => { p.state = { status: "streaming", input: "" }; }],
    ["state extra key", (p) => { (p.state as Record<string, unknown>).extra = 1; }],
    ["state missing content", (p) => { delete (p.state as Record<string, unknown>).content; }],
  ];
  for (const [label, mutate] of badTool) {
    expect({ label, d: detail(run(1, (r) => mutate(part(r, 1)))) }).toEqual({ label, d: refusal("tool") });
  }
  // 2.5.1 has no step parts; on an earlier step both fall through to their closed tokens.
  for (const field of ["step-start", "step-finish"]) {
    expect({ field, d: detail(run(1, (r) => { part(r, 1).type = field; })) }).toEqual({ field, d: refusal(field) });
  }
  // Controls: the unchanged text and reasoning validation still refuses malformed parts.
  const badText: Array<[string, (p: Record<string, unknown>) => void]> = [
    ["text extra key", (p) => { p.extra = 1; }],
    ["text missing text", (p) => { delete p.text; }],
    ["text wrong type", (p) => { p.text = 1; }],
  ];
  for (const [label, mutate] of badText) {
    expect({ label, d: detail(run(1, (r) => mutate(part(r, 0)))) }).toEqual({ label, d: refusal("text") });
  }
  const badReasoning: Array<[string, Record<string, unknown>]> = [
    ["reasoning extra key", { type: "reasoning", text: "r", extra: 1 }],
    ["reasoning missing text", { type: "reasoning" }],
    ["reasoning wrong type", { type: "reasoning", text: 1 }],
  ];
  for (const [label, value] of badReasoning) {
    expect({ label, d: detail(run(1, (r) => { (r.content as unknown[])[0] = value; })) }).toEqual({ label, d: refusal("reasoning") });
  }
  // Shape (order and cap) is checked before the terminal cause.
  const failed = (raw: Record<string, unknown>[]) => { const r = clone(raw); r[0] = { ...r[0], outcome: "failed" }; return r; };
  expect(detail(failed(run(6)))).toEqual({ ok: false, code: "readback_invalid", why: "count", field: "over_cap" });
  const failedIdle = { ...clone(base[0]), outcome: "failed" };
  const wrongMiddle = [failedIdle, { id: "msg_" + "8".repeat(26), time: { created: 1 }, type: "other" }, clone(base[1]), clone(base[2])];
  expect(detail(wrongMiddle)).toEqual({ ok: false, code: "readback_invalid", why: "kinds", field: "user.assistant.idle" });
  for (const field of ["tool", "step-start", "step-finish", "text", "reasoning", "over_cap", "user.assistant.idle", "assistant.idle.idle", "n2"]) {
    expect({ field, closed: m.CLASSIFY_FIELDS.has(field) }).toEqual({ field, closed: true });
  }
});
