/**
 * Q178 S4-1a-1 RED rows: the reviewer paths refuse, and the S4 seam exists but never admits.
 *
 * Base 81173d54. B1b passes at base and stays green. The other rows are RED at base: B1a/B1c/B1e/B2
 * lack the fragment and launcher entries; G1/G1n/G1v/G1i/R5 lack `admit`, the latch inputs and the
 * owned-executor identity; G2/G3 need `reviewer-ownership.ts`, absent at base. The module is imported
 * dynamically so the pure-string rows still report their own failure. Gate 1: NOT installed (S17).
 *
 * Fix cycle for the S4-1a-1 review (r1): G1/G1n/G1v/G1i now pass the caller in the HOST context,
 * because spec r9:422/:424 forbids deriving it from tool input and rejects caller overrides. The
 * G4/G5 rows are RED at the S4-1a-1 result and green after the fix.
 */
import { expect, test } from "bun:test";
import { constants as fsConstants, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { refusalMessage } from "../../opencode/plugins-v2/lib/reviewer-server-client.ts";

const ROOT = resolve(import.meta.dir, "../..");
const FRAGMENT = join(ROOT, "opencode/plugins-v2/config-fragments/sandbox-permissions.jsonc");
const LAUNCHER = join(ROOT, "scripts/secure-launcher-v2.conf");
const DIR = "/.local/share/opencode-v2/state/q178-relay-owner";
const BARE = `**${DIR}`;
const SUBTREE = `**${DIR}/**`;
const ENTRIES = ["opencode/plugins-v2/lib/reviewer-ownership.ts|lib/reviewer-ownership.ts", "opencode/plugins-v2/lib/reviewer-server-client.ts|lib/reviewer-server-client.ts"];
const SIX = ["asi-review-risk", "asi-review-resilience", "asi-review-readability", "asi-review-reliability", "asi-review-refuter", "asi-review-validator"] as const;
/** The reviewed closed override set; pinned to the module export by the REFUSED_INPUT_FIELDS row below. */
const REFUSED_FIELDS = ["sessionID", "model", "providerID", "variant", "system", "tools", "permission"] as const;
const loadOwnership = () => import("../../opencode/plugins-v2/lib/reviewer-ownership.ts");
const loadRelay = () => import("../../opencode/plugins-v2/lib/relay-v2.ts");
const launcher = () => readFileSync(LAUNCHER, "utf8");

const fragment = () => JSON.parse(readFileSync(FRAGMENT, "utf8").split("\n").filter((l) => !l.trimStart().startsWith("//")).join("\n"));
/** The documented `**` globs: a leading `**` is any prefix, a trailing `/**` is any descendant. */
function denyPatternMatches(pattern: string, candidate: string): boolean {
  const subtree = pattern.endsWith("/**");
  const bare = (subtree ? pattern.slice(0, -3) : pattern).replace(/^\*\*/, "");
  return subtree ? candidate === bare || candidate.includes(`${bare}/`) : candidate.endsWith(bare);
}
const deniedByAny = (patterns: string[], candidate: string) => patterns.some((p) => denyPatternMatches(p, candidate));

function fakeOriginal(result: any = { content: "ok" }) {
  const calls: any[] = [];
  return { id: "subagent", description: "built-in", input: { type: "object" }, options: { background: true }, calls, async execute(input: any, ...rest: any[]) { calls.push({ input, rest }); return result; } };
}
/** Host-faithful facade: get/add/update each wrap `execute` in a NEW function; spread keeps symbol keys. */
function hostFacade(initial: any) {
  const store = new Map<string, any>([["subagent", initial]]);
  const wrap = (fn: any) => (...args: any[]) => fn(...args);
  return {
    get: (name: string) => { const d = store.get(name); return d ? { ...d, execute: wrap(d.execute) } : undefined; },
    add: (def: any) => { store.set(def?.name ?? def?.id ?? "subagent", { ...def, execute: wrap(def.execute) }); },
    update: (name: string, fn: (d: any) => void) => { const l = store.get(name); if (!l) return; const f = l.execute; const m = wrap(f); const T = { ...l, execute: m }; fn(T); Object.assign(l, T, { execute: T.execute === m ? f : wrap(T.execute) }); },
    raw: (name: string) => store.get(name),
  };
}
const gateWith = (decision: { ok: boolean; code?: string; output?: string; sessionID?: unknown }, spy?: { count: number }) => ({
  async invoke(_r: any) {
    if (spy) spy.count += 1;
    return decision.ok
      ? { ok: true as const, output: decision.output ?? "reviewer output", sessionID: ("sessionID" in decision ? decision.sessionID : "ses_rev1") as string }
      : { ok: false as const, code: (decision.code ?? "cleanup_blocked") as any };
  },
});
const NOW = () => 1000;
const prime = (owned: any, agent = "asi-review-risk", sessionID = "ses_caller", callID = "c-1", atMs = 1000, callerAgent = "gentle-orchestrator") => {
  owned.rememberPending({ sessionID, agent, callerAgent, callID, atMs });
};
const codeOf = async (run: Promise<unknown>) => { try { await run; } catch (cause) { return String((cause as { code?: unknown }).code ?? ""); } return "resolved"; };
const fakeCore = () => ({ dispose: () => {}, event: async () => {}, "tool.execute.before": async () => {}, "tool.execute.after": async () => {}, "experimental.chat.system.transform": async () => {}, "experimental.chat.messages.transform": async () => {} });
/** A marker-carrying resolved definition: the shape the host passes as `info` to `before`. */
const ownedInfo = async () => {
  const { installOwnedSubagent } = await loadRelay();
  const facade = hostFacade(fakeOriginal());
  installOwnedSubagent({ editor: facade, now: NOW });
  return facade.get("subagent");
};

test("B1a RED: the fragment denies the relay-owner directory in both forms, and a sibling path is not matched", () => {
  const read = fragment().permission.read;
  expect(read[BARE]).toBe("deny");
  expect(read[SUBTREE]).toBe("deny");
  expect(denyPatternMatches(SUBTREE, "/home/u/.local/share/opencode-v2/state/q178-relay-owner-next/x")).toBe(false);
});

test("B1b CONTROL: shell and edit deny and the launcher loads this exact fragment", () => {
  expect(fragment().permission.shell).toBe("deny");
  expect(fragment().permission.edit).toBe("deny");
  expect(launcher()).toContain("V2_FRAGMENT_FILES=(");
  expect(launcher()).toContain('"opencode/plugins-v2/config-fragments/sandbox-permissions.jsonc"');
});

test("B1c RED: the deny covers absolute, dot-dot and symlink-looking descendants and rejects unrelated paths", () => {
  const read = fragment().permission.read;
  const patterns = [BARE, SUBTREE].filter((p) => read[p] === "deny");
  expect(patterns).toHaveLength(2);
  for (const candidate of [`/home/u${DIR}/lease`, `/home/u${DIR}/sub/../lease`, `/home/u${DIR}/link/lease`]) {
    expect({ candidate, denied: deniedByAny(patterns, candidate) }).toEqual({ candidate, denied: true });
  }
  for (const candidate of ["/home/u/.local/share/opencode-v2/state/other/lease", `/home/u${DIR}-next/lease`]) {
    expect({ candidate, denied: deniedByAny(patterns, candidate) }).toEqual({ candidate, denied: false });
  }
});

test("B1e RED: merge unverified from the repo — staged entries present and the launcher still names the fragment", () => {
  // The merged opencode.json lives under the live home, not the repo, so the effective merge is not
  // readable here; this row pins the staged entries plus the fragment wiring.
  const read = fragment().permission.read;
  expect(read[BARE]).toBe("deny");
  expect(read[SUBTREE]).toBe("deny");
  expect(launcher()).toContain("V2_FRAGMENT_FILES=(");
  expect(launcher()).toContain('"opencode/plugins-v2/config-fragments/sandbox-permissions.jsonc"');
});

test("B2 RED: each new V2_PLUGIN_FILES entry appears exactly once", () => {
  const lines = launcher().split("\n").map((l) => l.trim());
  for (const entry of ENTRIES) expect({ entry, count: lines.filter((l) => l === `"${entry}"`).length }).toEqual({ entry, count: 1 });
  expect(lines.filter((l) => l === '"opencode/plugins-v2/lib/relay-v2.ts|lib/relay-v2.ts"').length).toBe(1);
});

test("G1: a gate that refuses cleanup_blocked refuses all six names with zero original calls", async () => {
  const { createOwnedSubagent, createOwnedRecords } = await loadRelay();
  const records = createOwnedRecords();
  const original = fakeOriginal();
  const owned = createOwnedSubagent({ original, dispatch: gateWith({ ok: false, code: "cleanup_blocked" }), isOwned: () => true, owned: records, now: NOW });
  for (const agent of SIX) {
    prime(records, agent);
    expect({ agent, code: await codeOf(owned.execute({ agent }, { sessionID: "ses_caller" })) }).toEqual({ agent, code: "cleanup_blocked" });
  }
  expect(original.calls.length).toBe(0);
  // Control: the same definition calls the original once for an ordinary agent.
  await owned.execute({ agent: "general" });
  expect(original.calls.length).toBe(1);
});

test("G1n: an unbound caller request is refused before the gate; a bound one reaches it", async () => {
  const { createOwnedSubagent, createOwnedRecords } = await loadRelay();
  const records = createOwnedRecords();
  const spy = { count: 0 };
  const owned = createOwnedSubagent({ original: fakeOriginal(), dispatch: gateWith({ ok: false, code: "cleanup_blocked" }, spy), isOwned: () => true, owned: records, now: NOW });
  expect({ code: await codeOf(owned.execute({ agent: "asi-review-risk" })), admitted: spy.count }).toEqual({ code: "local_reviewer_refused", admitted: 0 });
  prime(records);
  expect({ code: await codeOf(owned.execute({ agent: "asi-review-risk" }, { sessionID: "ses_caller" })), admitted: spy.count }).toEqual({ code: "cleanup_blocked", admitted: 1 });
});

test("G1v: a missing or false ownership check refuses before the gate; a stamped definition reaches invoke", async () => {
  const { createOwnedSubagent, createOwnedRecords } = await loadRelay();
  const cases = [
    { label: "no isOwned", isOwned: undefined },
    { label: "isOwned false", isOwned: () => false },
  ];
  for (const item of cases) {
    const spy = { count: 0 };
    const original = fakeOriginal();
    const owned = createOwnedSubagent({ original, dispatch: gateWith({ ok: false, code: "cleanup_blocked" }, spy), isOwned: item.isOwned });
    expect({ label: item.label, code: await codeOf(owned.execute({ agent: "asi-review-risk" }, { sessionID: "ses_caller" })), admitted: spy.count, calls: original.calls.length })
      .toEqual({ label: item.label, code: "local_reviewer_refused", admitted: 0, calls: 0 });
  }
  // Control: a true ownership check passes latch 1 and reaches invoke, which supplies the closed code.
  const records = createOwnedRecords();
  const spy = { count: 0 };
  const original = fakeOriginal();
  const owned = createOwnedSubagent({ original, dispatch: gateWith({ ok: false, code: "cleanup_blocked" }, spy), isOwned: () => true, owned: records, now: NOW });
  prime(records);
  expect({ code: await codeOf(owned.execute({ agent: "asi-review-risk" }, { sessionID: "ses_caller" })), admitted: spy.count, calls: original.calls.length })
    .toEqual({ code: "cleanup_blocked", admitted: 1, calls: 0 });
});

test("G1i: a second writer is never adopted, and a reviewer context still refuses", async () => {
  const { installOwnedSubagent, createRelayV2Handlers, createOwnedRecords } = await loadRelay();
  const records = createOwnedRecords();
  const spy = { count: 0 };
  const dispatch = gateWith({ ok: false, code: "cleanup_blocked" }, spy);
  const editor = hostFacade(fakeOriginal());
  const outcome = installOwnedSubagent({ editor, dispatch, owned: records, now: NOW });
  expect({ installed: outcome.installed, foundBy: outcome.foundBy }).toEqual({ installed: true, foundBy: 'editor.get("subagent")' });
  const installed = editor.raw("subagent");
  prime(records);
  expect({ code: await codeOf(installed.execute({ agent: "asi-review-risk" }, { sessionID: "ses_caller" })), admitted: spy.count }).toEqual({ code: "cleanup_blocked", admitted: 1 });
  // Same description/input/options; only the enumerable marker distinguishes the foreign definition.
  // No spread: a spread would copy the marker onto the foreign definition.
  const foreign = {
    id: installed.id, description: installed.description, input: installed.input,
    options: installed.options, output: installed.output, execute: async () => ({ content: "foreign" }),
  };
  expect([foreign.description, foreign.input, foreign.options]).toEqual([installed.description, installed.input, installed.options]);
  editor.add(foreign);
  const before = spy.count;
  expect({ code: await codeOf(installed.execute({ agent: "asi-review-risk" }, { sessionID: "ses_caller" })), admitted: spy.count - before }).toEqual({ code: "local_reviewer_refused", admitted: 0 });
  // r5: a reviewer-agent context event still refuses with every latch satisfiable.
  const handlers = createRelayV2Handlers(fakeCore() as any, { dispatch, isOwned: () => outcome.isOwned?.() === true, owned: records, now: NOW });
  expect(await codeOf(handlers.context({ sessionID: "ses_child", agent: "asi-review-risk", system: [], messages: [] }))).toBe("local_reviewer_refused");
});

test("G2: the transport composes the owner and invoker, never UNAVAILABLE_SWEEP", () => {
  const transport = readFileSync(join(ROOT, "opencode/plugins-v2/reviewer-relay-transport.ts"), "utf8");
  expect(transport).toContain("acquireOwnerReference");
  expect(transport).toContain("createInvoker");
  const start = transport.indexOf("acquireOwnerReference");
  const end = transport.indexOf("const gate", start);
  const region = transport.slice(start, end > start ? end : start + 200);
  expect(region.length).toBeGreaterThan(0); // positive control: the extracted region is non-empty
  for (const field of ["attest", "currentStartID", "location", "agents"]) {
    expect({ field, present: region.includes(field) }).toEqual({ field, present: true });
  }
  expect(transport).not.toContain("UNAVAILABLE_SWEEP");
  expect(transport).not.toContain("createOwnershipGate");
});

test("G3: a failed attest never reaches bind, and a mismatched startID refuses bind; no detail crosses", async () => {
  const { createInvoker } = (await import("../../opencode/plugins-v2/lib/reviewer-production.ts")) as Record<string, any>;
  const host = { permission: async () => true, rootDepth: async () => "/home/u" };
  const request = { binding: { callerSessionID: "ses_caller", callerAgent: "gentle-orchestrator", callID: "c-1", agent: "asi-review-risk" }, prompt: "x" };
  const failingAttest = {
    mainGeneration: "g",
    admit: async () => ({ ok: false as const, code: "capability" as const, reason: "attest" as const }),
    registerInFlight: () => () => {},
  };
  const binds: string[] = [];
  const onAttestFailure = await createInvoker({
    owner: failingAttest, home: "/home/u", host,
    bind: () => { binds.push("bind"); return undefined; },
  }).invoke(request);
  expect({ ok: onAttestFailure.ok, code: (onAttestFailure as any).code, binds: binds.length })
    .toEqual({ ok: false, code: "capability", binds: 0 });
  expect(Object.prototype.hasOwnProperty.call(onAttestFailure, "detail")).toBe(false);
  const owning = {
    mainGeneration: "g",
    admit: async (request: any) => {
      request.reserve?.();
      return { ok: true as const, attested: { startID: "a".repeat(32), api: {} as any }, mainGeneration: "g" };
    },
    registerInFlight: () => () => {},
  };
  const onMismatch = await createInvoker({
    owner: owning, home: "/home/u", host,
    bind: () => { binds.push("bind"); return undefined; },
  }).invoke(request);
  expect({ ok: onMismatch.ok, code: (onMismatch as any).code, binds: binds.length })
    .toEqual({ ok: false, code: "capability", binds: 1 });
  expect(Object.prototype.hasOwnProperty.call(onMismatch, "detail")).toBe(false);
  const transport = readFileSync(join(ROOT, "opencode/plugins-v2/reviewer-relay-transport.ts"), "utf8");
  // Updated for the shared Attested shape: bind no longer compares against an instance `accepted`
  // record; it repackages the one process-wide value the owner supplies.
  expect(transport).toContain("api: attested.api, agents: attested.agents, readiness: attested.readiness");
  expect(transport.includes("attested.startID !== accepted.startID")).toBe(false);
  expect(transport).toContain("return undefined");
});

test("R5: the before hook only latches; the owned executor alone invokes", async () => {
  const { createOwnedSubagent, createRelayV2Handlers, createOwnedRecords } = await loadRelay();
  const records = createOwnedRecords();
  const spy = { count: 0 };
  const dispatch = gateWith({ ok: true, output: "reviewer output" }, spy);
  const handlers = createRelayV2Handlers(fakeCore() as any, { dispatch, isOwned: () => true, owned: records, now: NOW });
  const event = (agent: string, extra: Record<string, unknown> = {}, info?: any) => ({ tool: "subagent", id: `c-${agent}`, sessionID: "ses_caller", agent: "gentle-orchestrator", info, input: { agent, description: "d", prompt: "x", ...extra } });
  // The before hook latches and registers a pending call; it performs no admission.
  expect({ result: await handlers.before(event("asi-review-risk", {}, await ownedInfo())), invoked: spy.count }).toEqual({ result: undefined, invoked: 0 });
  // Control: a caller-supplied field still refuses before either.
  expect({ code: await codeOf(handlers.before(event("asi-review-risk", { sessionID: "ses_tool" }))), invoked: spy.count })
    .toEqual({ code: "local_reviewer_refused", invoked: 0 });
  const original = fakeOriginal();
  const owned = createOwnedSubagent({ original, dispatch, isOwned: () => true, owned: records, now: NOW });
  expect({ output: (await owned.execute({ agent: "asi-review-risk", description: "d", prompt: "x" }, { sessionID: "ses_caller" })).content, invoked: spy.count })
    .toEqual({ output: "reviewer output", invoked: 1 });
});

// ---------------------------------------------------------------------------
// Q178 S4-1a-1 fix cycle: caller identity comes only from the host; caller-supplied
// session/override fields are REJECTED, not ignored (spec r9:422 and :424).
// ---------------------------------------------------------------------------

test("REFUSED_INPUT_FIELDS RED: the closed override list is the reviewed set and the seams exist", async () => {
  // Base failure reason: 0cb27f6 exports no REFUSED_INPUT_FIELDS, callerFieldRefusal or
  // hostCallerSessionID, so the documented closed set has no implementation to check.
  const relay = (await loadRelay()) as Record<string, any>;
  expect([...(relay.REFUSED_INPUT_FIELDS ?? [])]).toEqual([...REFUSED_FIELDS]);
  expect(typeof relay.callerFieldRefusal).toBe("function");
  expect(typeof relay.hostCallerSessionID).toBe("function");
});

for (const field of REFUSED_FIELDS) {
  test(`G4 RED field=${field}: a caller-supplied ${field} is refused before any latch at both sites`, async () => {
    // Base failure reason: at 0cb27f6 the executor reads input.sessionID as the caller, so the
    // executor half admits; the before hook ignores every override field, so the before half
    // reaches admit with a valid latch. The field name is in every payload, so one bad field is
    // identifiable. The latch counters prove the refusal precedes latch 1, not only the gate.
    const { createOwnedSubagent, createRelayV2Handlers } = await loadRelay();
    const value = field === "sessionID" ? "ses_tool_caller" : "override";
    let executorLatch = 0;
    const spy = { count: 0 };
    const original = fakeOriginal();
    const owned = createOwnedSubagent({
      original,
      dispatch: gateWith({ ok: true }, spy),
      isOwned: () => { executorLatch += 1; return true; },
    });
    const executorInput = { agent: "asi-review-risk", description: "d", prompt: "x", [field]: value };
    expect({
      field, site: "executor",
      code: await codeOf(owned.execute(executorInput, { sessionID: "ses_host" })),
      admitted: spy.count, calls: original.calls.length, latch: executorLatch,
    }).toEqual({ field, site: "executor", code: "local_reviewer_refused", admitted: 0, calls: 0, latch: 0 });

    let beforeLatch = 0;
    const beforeSpy = { count: 0 };
    const handlers = createRelayV2Handlers(fakeCore() as any, {
      dispatch: gateWith({ ok: true }, beforeSpy),
      isOwned: () => { beforeLatch += 1; return true; },
    });
    const event = { tool: "subagent", id: `c-${field}`, sessionID: "ses_host", input: executorInput };
    expect({
      field, site: "before",
      code: await codeOf(handlers.before(event as any)),
      admitted: beforeSpy.count, latch: beforeLatch,
    }).toEqual({ field, site: "before", code: "local_reviewer_refused", admitted: 0, latch: 0 });
  });
}

test("G4 CONTROL: with no refused field the call reaches invoke and takes its code", async () => {
  const { createOwnedSubagent, createRelayV2Handlers, createOwnedRecords } = await loadRelay();
  const records = createOwnedRecords();
  const spy = { count: 0 };
  const owned = createOwnedSubagent({ original: fakeOriginal(), dispatch: gateWith({ ok: false, code: "cleanup_blocked" }, spy), isOwned: () => true, owned: records, now: NOW });
  const input = { agent: "asi-review-risk", description: "d", prompt: "x" };
  prime(records);
  expect({ site: "executor", code: await codeOf(owned.execute(input, { sessionID: "ses_caller" })), admitted: spy.count })
    .toEqual({ site: "executor", code: "cleanup_blocked", admitted: 1 });

  const beforeSpy = { count: 0 };
  const handlers = createRelayV2Handlers(fakeCore() as any, { dispatch: gateWith({ ok: false, code: "cleanup_blocked" }, beforeSpy), isOwned: () => true, owned: records, now: NOW });
  expect({ site: "before", result: await handlers.before({ tool: "subagent", id: "c0", sessionID: "ses_caller", agent: "gentle-orchestrator", info: await ownedInfo(), input }), admitted: beforeSpy.count })
    .toEqual({ site: "before", result: undefined, admitted: 0 });
});

test("G5: the caller comes from the host context and the pending call supplies the call id", async () => {
  const { createOwnedSubagent, createOwnedRecords } = await loadRelay();
  const records = createOwnedRecords();
  const seen: any[] = [];
  const dispatch = {
    async invoke(request: any) {
      seen.push(request);
      return { ok: false as const, code: "cleanup_blocked" as const };
    },
  };
  const original = fakeOriginal();
  const owned = createOwnedSubagent({ original, dispatch, isOwned: () => true, owned: records, now: NOW });
  const input = { agent: "asi-review-risk", description: "d", prompt: "x" };
  prime(records, "asi-review-risk", "ses_host", "c-host");
  expect({ shape: "ctx.sessionID", code: await codeOf(owned.execute(input, { sessionID: "ses_host" })), received: seen[0] })
    .toEqual({ shape: "ctx.sessionID", code: "cleanup_blocked", received: { agent: "asi-review-risk", callerSessionID: "ses_host", callerAgent: "gentle-orchestrator", callID: "c-host", prompt: "x" } });
  prime(records, "asi-review-risk", "ses_nested", "c-nested");
  expect({ shape: "ctx.session.id", code: await codeOf(owned.execute(input, { session: { id: "ses_nested" } })), received: seen[1] })
    .toEqual({ shape: "ctx.session.id", code: "cleanup_blocked", received: { agent: "asi-review-risk", callerSessionID: "ses_nested", callerAgent: "gentle-orchestrator", callID: "c-nested", prompt: "x" } });
  const mark = seen.length;
  expect({ shape: "unknown", code: await codeOf(owned.execute(input, { directory: "/x" })), admitted: seen.length - mark, calls: original.calls.length })
    .toEqual({ shape: "unknown", code: "local_reviewer_refused", admitted: 0, calls: 0 });
});

test("G6 CONTROL: an ordinary agent input carrying a sessionID passes through byte-for-byte", async () => {
  // Passes at base and after: spec r9:419-420 keeps the ordinary schema, executor and result
  // byte-for-byte. This is the control proving the new refusal is reviewer-only.
  const { createOwnedSubagent } = await loadRelay();
  const result = { content: "plain" };
  const original = fakeOriginal(result);
  const spy = { count: 0 };
  const owned = createOwnedSubagent({ original, dispatch: gateWith({ ok: true }, spy), isOwned: () => true });
  const input = { agent: "general", description: "d", prompt: "x", sessionID: "ses_ordinary", model: "m" };
  const serialized = JSON.stringify(input);
  const returned = await owned.execute(input, { sessionID: "ses_host" });
  expect({
    sameResult: returned === result,
    calls: original.calls.length,
    sameInput: original.calls[0]?.input === input,
    after: JSON.stringify(input),
    admitted: spy.count,
  }).toEqual({ sameResult: true, calls: 1, sameInput: true, after: serialized, admitted: 0 });
});

test("G1i-before: the before hook refuses once a foreign executor replaces the owned one", async () => {
  // NON-BLOCKING G1i, the before-hook half. The before hook only latches and registers a pending
  // call: it performs no admission. Controls: (a) before the replacement the same call resolves,
  // and (b) the replacement differs from the installed definition on `execute` only, so only the
  // ownership marker distinguishes them.
  const { installOwnedSubagent, createRelayV2Handlers, createOwnedRecords } = await loadRelay();
  const records = createOwnedRecords();
  const spy = { count: 0 };
  const dispatch = gateWith({ ok: true }, spy);
  const editor = hostFacade(fakeOriginal());
  const outcome = installOwnedSubagent({ editor, dispatch, owned: records, now: NOW });
  expect(outcome.installed).toBe(true);
  const installed = editor.raw("subagent");
  const handlers = createRelayV2Handlers(fakeCore() as any, {
    dispatch,
    isOwned: () => outcome.isOwned?.() === true,
    owned: records,
    now: NOW,
  });
  const event = { tool: "subagent", id: "c1", sessionID: "ses_host", agent: "gentle-orchestrator", info: editor.get("subagent"), input: { agent: "asi-review-risk", description: "d", prompt: "x" } };
  // (a) Control: before the replacement this exact call latches and resolves with no admission.
  expect({ phase: "before", result: await handlers.before(event as any), admitted: spy.count })
    .toEqual({ phase: "before", result: undefined, admitted: 0 });
  // No spread: a spread would copy the enumerable marker onto the foreign definition.
  const foreign = {
    id: installed.id, description: installed.description, input: installed.input,
    options: installed.options, output: installed.output, execute: async () => ({ content: "foreign" }),
  };
  // (b) Same description/input/options; only the ownership marker distinguishes the definition.
  expect([foreign.description, foreign.input, foreign.options]).toEqual([installed.description, installed.input, installed.options]);
  editor.add(foreign);
  const mark = spy.count;
  expect({ phase: "after", code: await codeOf(handlers.before({ ...event, id: "c2" } as any)), admitted: spy.count - mark })
    .toEqual({ phase: "after", code: "local_reviewer_refused", admitted: 0 });
});

// ---------------------------------------------------------------------------
// Q178 S4-1a-2 Part A: the lease and the four-step gate. Every row below is RED
// at the S4-1a-1 base because the named exports do not exist yet; each row still
// states its own assertion, so it stays meaningful once the exports land.
// ---------------------------------------------------------------------------

test("O5a RED: relayOwnerPaths returns the exact fixed paths with the lease inside the directory", async () => {
  // Base failure reason: relayOwnerPaths is not exported.
  const { relayOwnerPaths } = (await loadOwnership()) as Record<string, any>;
  expect(relayOwnerPaths("/home/u")).toEqual({
    dir: "/home/u/.local/share/opencode-v2/state/q178-relay-owner",
    lease: "/home/u/.local/share/opencode-v2/state/q178-relay-owner/lease",
    fence: "/home/u/.local/share/opencode-v2/state/q178-relay-owner/fence",
    termination: "/home/u/.local/share/opencode-v2/state/q178-relay-owner/owner-confirmed-termination",
  });
});

test("B1f RED (supporting evidence only): relay-owner paths are disjoint from configured Magic Context roots", async () => {
  // Base failure reason: relayOwnerPaths is not exported. The installed positive-control
  // proof owns this claim, NOT this string test; this is supporting evidence only.
  const { relayOwnerPaths } = (await loadOwnership()) as Record<string, any>;
  const profile = JSON.parse(readFileSync(join(ROOT, "nono/profile/opencode-v2-secure.json"), "utf8"));
  const mcRoots: string[] = [...profile.filesystem.allow, ...profile.filesystem.read].filter((p: string) => p.includes("cortexkit"));
  const inside = (path: string, root: string) => path === root || path.startsWith(`${root}/`);
  for (const path of Object.values(relayOwnerPaths("/home/u")) as string[]) {
    for (const root of mcRoots) expect({ path, root, inside: inside(path, root) }).toEqual({ path, root, inside: false });
  }
  // Positive control: the same predicate matches a cortexkit/magic-context path.
  expect(mcRoots.some((root) => inside(`${root}/magic-context/state`, root))).toBe(true);
});

test("O4 RED: the default lease open uses O_RDWR | O_CLOEXEC | O_NOFOLLOW (mutation: drop O_CLOEXEC -> red)", async () => {
  // Base failure reason: LEASE_OPEN_FLAGS and createDefaultOpenLease are not exported.
  // The real /proc/<pid>/fd observation is Gate 14 item 3, not this seam row.
  const ownership = (await loadOwnership()) as Record<string, any>;
  const expected = fsConstants.O_RDWR | (fsConstants.O_CLOEXEC ?? 0o2000000) | fsConstants.O_NOFOLLOW;
  expect(ownership.LEASE_OPEN_FLAGS).toBe(expected);
  const seen: number[] = [];
  const probe = ownership.createDefaultOpenLease(async (_path: string, flags: number) => {
    seen.push(flags);
    return { fd: 11, stat: async () => ({}), close: async () => {} };
  });
  await probe("/home/u/.local/share/opencode-v2/state/q178-relay-owner/lease");
  expect(seen).toEqual([ownership.LEASE_OPEN_FLAGS]);
});

test("O3 RED: a real lease keeps its leased inode; release closes without unlinking or replacing", async () => {
  // Base failure reason: acquireLease is not exported.
  const { acquireLease, relayOwnerPaths } = (await loadOwnership()) as Record<string, any>;
  const root = mkdtempSync(join(tmpdir(), "q178-lease-"));
  try {
    const paths = relayOwnerPaths(root);
    mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
    writeFileSync(paths.lease, "", { mode: 0o600 });
    const before = statSync(paths.lease);
    const lease = await acquireLease(paths.lease);
    expect(lease).not.toBeUndefined();
    const id = lease.identity();
    expect(id).toEqual({ dev: before.dev, ino: before.ino });
    await lease.release();
    const after = statSync(paths.lease);
    expect({ dev: after.dev, ino: after.ino }).toEqual(id);
    expect(after.isFile()).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("B1d RED: a descriptor/path inode mismatch refuses verify and the gate; matching values admit", async () => {
  // Base failure reason: acquireLease and the sequential gate are absent.
  const ownership = (await loadOwnership()) as Record<string, any>;
  const base = { dev: 7, ino: 1, mode: 0o100600, uid: 1000, nlink: 1 };
  const seams = (atPath: any) => ({
    openLease: async () => ({ fd: 3, stat: async () => base, close: async () => {} }),
    fstat: async (handle: any) => handle.stat(),
    statPath: async () => atPath,
    close: async (handle: any) => handle.close(),
    lockExclusive: async () => true,
    expectedUid: 1000,
  });
  const mismatch = await ownership.acquireLease("/x/lease", seams({ ...base, ino: 2 }));
  expect(await mismatch.verify()).toBe(false);
  const deps = (lease: any) => ({
    sweep: { proved: true }, lease,
    opening: { permitted: async () => true }, fence: { check: async () => true },
  });
  expect(await ownership.createOwnershipGate(deps(mismatch)).admit({ agent: "asi-review-risk" }))
    .toEqual({ ok: false, code: "cleanup_blocked" });
  const matching = await ownership.acquireLease("/x/lease", seams(base));
  expect(await matching.verify()).toBe(true);
  expect(await ownership.createOwnershipGate(deps(matching)).admit({ agent: "asi-review-risk" })).toEqual({ ok: true });
});

test("O2: a granted gate invokes exactly once and the owned executor returns its output", async () => {
  const { createOwnershipGate, UNAVAILABLE_SWEEP } = await loadOwnership();
  const { createOwnedSubagent, createOwnedRecords } = await loadRelay();
  const records = createOwnedRecords();
  const gate = createOwnershipGate({
    sweep: { proved: true },
    lease: { verify: async () => true },
    opening: { permitted: async () => true },
    fence: { check: async () => true },
  });
  const decisions: any[] = [];
  const dispatch = {
    async invoke(request: any) {
      const d = await gate.admit({ agent: request.agent, sessionID: request.callerSessionID });
      decisions.push(d);
      return d.ok ? { ok: true as const, output: "granted output", sessionID: "ses_rev1" } : { ok: false as const, code: d.code };
    },
  };
  const original = fakeOriginal();
  const owned = createOwnedSubagent({ original, dispatch, isOwned: () => true, owned: records, now: NOW });
  prime(records, "asi-review-risk", "ses_host", "c-o2");
  expect((await owned.execute({ agent: "asi-review-risk", description: "d", prompt: "x" }, { sessionID: "ses_host" })).content).toBe("granted output");
  expect(decisions).toEqual([{ ok: true }]);
  expect(original.calls.length).toBe(0);
  // Control: production wiring passes only UNAVAILABLE_SWEEP and still refuses.
  expect(await createOwnershipGate({ sweep: UNAVAILABLE_SWEEP }).admit({ agent: "asi-review-risk" }))
    .toEqual({ ok: false, code: "cleanup_blocked" });
});

test("O5b CONTROL: the install lock is q178-reviewer-apply.lock and no main inventory module names it", () => {
  const installer = readFileSync(join(ROOT, "scripts/install-user-files-v2"), "utf8");
  const conf = readFileSync(join(ROOT, "scripts/secure-launcher-v2-reviewer.conf"), "utf8");
  expect(installer).toContain("q178-reviewer-apply.lock");
  expect(conf).toContain("q178-reviewer-apply.lock");
  const main = readFileSync(join(ROOT, "scripts/secure-launcher-v2.conf"), "utf8");
  const block = /\bV2_PLUGIN_FILES=\(([\s\S]*?)\)/.exec(main);
  expect(block).not.toBeNull();
  const modules = [...block![1]!.matchAll(/"([^"|]+)\|/g)].map((m) => m[1]!);
  expect(modules.length).toBeGreaterThan(0); // positive control: the inventory was parsed
  for (const module of modules) {
    expect({ module, namesLock: readFileSync(join(ROOT, module), "utf8").includes("q178-reviewer-apply.lock") })
      .toEqual({ module, namesLock: false });
  }
});

// ---------------------------------------------------------------------------
// Q178 S4-1a-2 Part A, fix cycle r2: the termination basename and a release
// racing a statPath await. Both rows are RED at the r2 base.
// ---------------------------------------------------------------------------

test("R11 RED: the termination path uses the owner-confirmed-termination basename", async () => {
  // Base failure reason: relayOwnerPaths returns .../termination, so this fixed
  // basename is absent. The other three paths stay pinned by O5a above.
  const { relayOwnerPaths } = (await loadOwnership()) as Record<string, any>;
  expect(relayOwnerPaths("/home/u").termination)
    .toBe("/home/u/.local/share/opencode-v2/state/q178-relay-owner/owner-confirmed-termination");
});

test("R12 RED: a release during the statPath await makes verify return false", async () => {
  // Base failure reason: verify() returns true because it never re-checks held after the await.
  const { acquireLease } = (await loadOwnership()) as Record<string, any>;
  const base = { dev: 7, ino: 9, mode: 0o100600, uid: 1000, nlink: 1 };
  const fixture = () => {
    let settle!: (stats: typeof base) => void;
    const seams = {
      openLease: async () => ({ fd: 5, stat: async () => base, close: async () => {} }),
      fstat: async (handle: any) => handle.stat(),
      statPath: async () => new Promise<typeof base>((resolve) => { settle = resolve; }),
      close: async (handle: any) => handle.close(),
      lockExclusive: async () => true,
      expectedUid: 1000,
    };
    return { seams, settle: (stats: typeof base) => settle(stats) };
  };

  const raced = fixture();
  const lease = await acquireLease("/x/lease", raced.seams);
  const pending = lease.verify(); // statPath is awaited; settle is assigned synchronously
  await lease.release(); // closes the descriptor while the stat is outstanding
  raced.settle(base); // a qualifying stat with the descriptor's (dev, ino)
  expect(await pending).toBe(false);

  // Control: the same flow without a release resolves true, so this row is about the release.
  const control = fixture();
  const kept = await acquireLease("/x/lease", control.seams);
  const pendingControl = kept.verify();
  control.settle(base);
  expect(await pendingControl).toBe(true);
});

// ---------------------------------------------------------------------------
// Q178 S4-3b opening: the pending call id, the owned result and host seams.
// ---------------------------------------------------------------------------

test("P14: an owned result is byte-identical after the after hook and is not reprocessed", async () => {
  const { createOwnedSubagent, createOwnedRecords, createRelayV2Handlers } = await loadRelay();
  const { createReviewerRelayHooks } = (await import("../../opencode/plugins/lib/reviewer-relay-core.ts")) as Record<string, any>;
  const core = createReviewerRelayHooks({
    directory: "/tmp", worktree: "/tmp", home: "/home/u",
    client: { session: { get: async () => ({ data: { directory: "/tmp" } }) } },
    brokerRequest: async () => ({ projects: [] }),
    spawn: (() => { throw new Error("no spawn expected"); }) as any,
    env: { HOME: "/home/u" }, registry: new Map(), rootCache: new Map(),
  });
  let afterCalls = 0;
  const baseAfter = core["tool.execute.after"];
  core["tool.execute.after"] = async (input: any, output: any) => { afterCalls += 1; return baseAfter(input, output); };
  const records = createOwnedRecords();
  const handlers = createRelayV2Handlers(core, { isOwned: () => true, owned: records, now: NOW });
  const spy = { count: 0 };
  const owned = createOwnedSubagent({ original: fakeOriginal(), dispatch: gateWith({ ok: true, output: "OWNED" }, spy), isOwned: () => true, owned: records, now: NOW });
  const input = { agent: "asi-review-risk", description: "d", prompt: "x" };
  const beforeEvent = { tool: "subagent", id: "c-own", sessionID: "ses_owner", agent: "gentle-orchestrator", info: await ownedInfo(), input };
  await handlers.before(beforeEvent as any);
  expect({ output: (await owned.execute(input, { sessionID: "ses_owner" })).content, invoked: spy.count }).toEqual({ output: "OWNED", invoked: 1 });
  const completion: any = {
    ...beforeEvent, status: "completed",
    result: { output: { sessionID: "ses_c", status: "completed", output: "RAW" }, content: [{ type: "text", text: "RAW" }], metadata: {} },
  };
  const snapshot = JSON.stringify(completion.result);
  await handlers.after(completion);
  expect({ same: JSON.stringify(completion.result) === snapshot, afterCalls }).toEqual({ same: true, afterCalls: 0 });
  // Control (a): an ordinary Task stays untouched (only reviewer names enter the hook).
  const ordinary = { ...completion, input: { agent: "general", description: "d", prompt: "x" }, id: "c-plain" };
  const ordinarySnapshot = JSON.stringify(ordinary.result);
  await handlers.after(ordinary as any);
  expect({ same: JSON.stringify(ordinary.result) === ordinarySnapshot, afterCalls }).toEqual({ same: true, afterCalls: 0 });
  // Control (b): a completion with no witness is refused at the boundary; core is not consulted.
  const unrecorded = { ...completion, id: "c-unrecorded" };
  await handlers.after(unrecorded as any);
  expect({ refused: unrecorded.result.content === refusalMessage("local_reviewer_refused"), afterCalls })
    .toEqual({ refused: true, afterCalls: 0 });
  await core.dispose();
});

test("P20: without a prior before event the executor refuses and invoke is not called", async () => {
  const { createOwnedSubagent, createOwnedRecords } = await loadRelay();
  const records = createOwnedRecords();
  const spy = { count: 0 };
  const owned = createOwnedSubagent({ original: fakeOriginal(), dispatch: gateWith({ ok: true, output: "x" }, spy), isOwned: () => true, owned: records, now: NOW });
  const input = { agent: "asi-review-risk", description: "d", prompt: "x" };
  expect({ code: await codeOf(owned.execute(input, { sessionID: "ses_host" })), invoked: spy.count }).toEqual({ code: "local_reviewer_refused", invoked: 0 });
  prime(records, "asi-review-risk", "ses_host", "c-1");
  expect({ output: (await owned.execute(input, { sessionID: "ses_host" })).content, invoked: spy.count }).toEqual({ output: "x", invoked: 1 });
});

test("S4-3n: the owned result has the pinned host subagent shape; a missing or malformed reviewer session refuses without a witness", async () => {
  const { createOwnedSubagent, createOwnedRecords, ownedSubagentResult } = await loadRelay();
  const input = { agent: "asi-review-risk", description: "d", prompt: "x" };
  const records = createOwnedRecords();
  const owned = createOwnedSubagent({ original: fakeOriginal(), dispatch: gateWith({ ok: true, output: "TEXT", sessionID: "ses_Rev01" }), isOwned: () => true, owned: records, now: NOW });
  prime(records, "asi-review-risk", "ses_host", "c-shape");
  const result: any = await owned.execute(input, { sessionID: "ses_host" });
  // The host evaluates `"output" in result` and decodes output as {sessionID: "ses…", status: "running", output}.
  expect({ isObject: typeof result === "object" && result !== null && "output" in result, result, witnessed: records.witnessPresent("c-shape") })
    .toEqual({ isObject: true, result: ownedSubagentResult("ses_Rev01", "TEXT"), witnessed: true });
  expect(result).toEqual({ output: { sessionID: "ses_Rev01", status: "running", output: "TEXT" }, content: "TEXT", metadata: { sessionID: "ses_Rev01", status: "running" } });
  for (const bad of [undefined, null, 42, "", "ses_", "abc_123", "ses_a b", "ses_a/b", "ses_" + "a".repeat(65)]) {
    const r = createOwnedRecords();
    const spy = { count: 0 };
    const o = createOwnedSubagent({ original: fakeOriginal(), dispatch: gateWith({ ok: true, output: "TEXT", sessionID: bad }, spy), isOwned: () => true, owned: r, now: NOW });
    prime(r, "asi-review-risk", "ses_host", "c-bad");
    expect({ bad, code: await codeOf(o.execute(input, { sessionID: "ses_host" })), invoked: spy.count, witnessed: r.witnessPresent("c-bad") })
      .toEqual({ bad, code: "reviewer_unavailable", invoked: 1, witnessed: false });
  }
});

test("P21: the before event supplies the exact call id consumed by the owned executor", async () => {
  const { createOwnedSubagent, createOwnedRecords, createRelayV2Handlers } = await loadRelay();
  const records = createOwnedRecords();
  const seen: any[] = [];
  const dispatch = { async invoke(r: any) { seen.push(r); return { ok: true as const, output: "ok", sessionID: "ses_rev1" }; } };
  const handlers = createRelayV2Handlers(fakeCore() as any, { isOwned: () => true, owned: records, now: NOW });
  const owned = createOwnedSubagent({ original: fakeOriginal(), dispatch, isOwned: () => true, owned: records, now: NOW });
  const input = { agent: "asi-review-risk", description: "d", prompt: "x" };
  const event = { tool: "subagent", id: "call-1", sessionID: "ses_p21", agent: "gentle-orchestrator", info: await ownedInfo(), input };
  await handlers.before(event as any);
  expect((await owned.execute(input, { sessionID: "ses_p21" })).content).toBe("ok");
  expect(seen).toEqual([{ agent: "asi-review-risk", callerSessionID: "ses_p21", callerAgent: "gentle-orchestrator", callID: "call-1", prompt: "x" }]);
  // Control: with no before event the executor refuses and invoke is not called.
  const fresh = createOwnedRecords();
  const seen2: any[] = [];
  const noBefore = createOwnedSubagent({ original: fakeOriginal(), dispatch: { async invoke(r: any) { seen2.push(r); return { ok: true as const, output: "ok", sessionID: "ses_rev1" }; } }, isOwned: () => true, owned: fresh, now: NOW });
  expect({ code: await codeOf(noBefore.execute(input, { sessionID: "ses_p21" })), invoked: seen2.length })
    .toEqual({ code: "local_reviewer_refused", invoked: 0 });
});

test("P22: two live pending matches are both dropped, never paired arbitrarily", async () => {
  const { createOwnedSubagent, createOwnedRecords } = await loadRelay();
  const records = createOwnedRecords();
  const spy = { count: 0 };
  const owned = createOwnedSubagent({ original: fakeOriginal(), dispatch: gateWith({ ok: true, output: "ok" }, spy), isOwned: () => true, owned: records, now: NOW });
  const input = { agent: "asi-review-risk", description: "d", prompt: "x" };
  prime(records, "asi-review-risk", "ses_p22", "c-a");
  prime(records, "asi-review-risk", "ses_p22", "c-b");
  expect({ code: await codeOf(owned.execute(input, { sessionID: "ses_p22" })), invoked: spy.count })
    .toEqual({ code: "local_reviewer_refused", invoked: 0 });
  // Control: one fresh before entry after the ambiguous pair succeeds.
  prime(records, "asi-review-risk", "ses_p22", "c-c");
  expect({ output: (await owned.execute(input, { sessionID: "ses_p22" })).content, invoked: spy.count })
    .toEqual({ output: "ok", invoked: 1 });
});

test("P23: an expired pending entry refuses; a live entry inside the TTL invokes", async () => {
  const { createOwnedSubagent, createOwnedRecords } = await loadRelay();
  const records = createOwnedRecords();
  const spy = { count: 0 };
  const owned = createOwnedSubagent({ original: fakeOriginal(), dispatch: gateWith({ ok: true, output: "ok" }, spy), isOwned: () => true, owned: records, now: () => 40_000, ttlMs: 30_000 });
  const input = { agent: "asi-review-risk", description: "d", prompt: "x" };
  prime(records, "asi-review-risk", "ses_p23", "c-old", 0);
  expect({ code: await codeOf(owned.execute(input, { sessionID: "ses_p23" })), invoked: spy.count })
    .toEqual({ code: "local_reviewer_refused", invoked: 0 });
  // Control: the same shape inside the TTL reaches invoke.
  prime(records, "asi-review-risk", "ses_p23", "c-live", 20_000);
  expect({ output: (await owned.execute(input, { sessionID: "ses_p23" })).content, invoked: spy.count })
    .toEqual({ output: "ok", invoked: 1 });
});

test("P24: permission resolves on allow and rejects on deny with a fixed code only", async () => {
  const { createInvoker } = (await import("../../opencode/plugins-v2/lib/reviewer-production.ts")) as Record<string, any>;
  const { hostPermission } = (await import("../../opencode/plugins-v2/lib/reviewer-host.ts")) as Record<string, any>;
  const owner = { mainGeneration: "g", admit: async (request: any) => {
    request.reserve?.();
    return { ok: true as const, attested: { startID: "a".repeat(32), api: {} as any }, mainGeneration: "g" };
  }, registerInFlight: () => () => {} };
  const request = { binding: { callerSessionID: "ses_caller", callerAgent: "gentle-orchestrator", callID: "c-1", agent: "asi-review-risk" }, prompt: "x" };
  let spawns = 0;
  const spawn = (() => { spawns += 1; throw new Error("unexpected spawn"); }) as any;
  // The permission assert lives on the plugin setup context; the tool execute context carries neither it nor session.get.
  const denySetup = Object.freeze({ permission: { assert: async () => { throw new Error("deny"); } } });
  const denied = await createInvoker({
    owner, home: "/home/u", spawn,
    host: { permission: (b: any) => hostPermission(denySetup, b), rootDepth: async () => "/home/u" },
    bind: () => undefined,
  }).invoke(request);
  expect({ code: (denied as any).code, spawns }).toEqual({ code: "permission_denied", spawns: 0 });
  // Control: a void resolution means allow; the call proceeds past permission to the bind refusal.
  const allowSetup = Object.freeze({ permission: { assert: async () => {} } });
  const allowed = await createInvoker({
    owner, home: "/home/u", spawn,
    host: { permission: (b: any) => hostPermission(allowSetup, b), rootDepth: async () => "/home/u" },
    bind: () => undefined,
  }).invoke(request);
  expect({ code: (allowed as any).code, spawns }).toEqual({ code: "capability", spawns: 0 });
});

test("P25: two concurrent invokes reach the seam with their own binding and one immutable setup context", async () => {
  // Base failure reason: createInvoker forwards request.hostContext as a SECOND seam argument, so
  // both calls arrive with a per-call context instead of a binding-only seam call. The fix removes
  // that argument: one immutable setup ctx is shared and the per-call value is the binding alone.
  // Mutation check: restoring the second seam argument turns this row RED at argc=2.
  const { createInvoker } = (await import("../../opencode/plugins-v2/lib/reviewer-production.ts")) as Record<string, any>;
  const owner = {
    mainGeneration: "g",
    admit: async (request: any) => {
      request.reserve?.();
      return { ok: true as const, attested: { startID: "a".repeat(32), api: {} as any }, mainGeneration: "g" };
    },
    registerInFlight: () => () => {},
  };
  const binding = (session: string, callID: string) => ({ callerSessionID: session, callerAgent: "gentle-orchestrator", callID, agent: "asi-review-risk" });
  const setup = Object.freeze({ permission: { assert: async () => {} }, session: { get: async () => ({ location: { directory: "/home/u" } }) } });
  type Seen = { session: string; callID: string; agent: string; argc: number; setup: unknown };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const seen: Seen[] = [];
  let inside = 0, peak = 0;
  const host = {
    permission: async function (b: any) {
      const argc = arguments.length;
      inside += 1; peak = Math.max(peak, inside);
      seen.push({ session: b.callerSessionID, callID: b.callID, agent: b.agent, argc, setup });
      await gate; // both calls are held inside the seam together
      inside -= 1;
      return true;
    },
    rootDepth: async () => "/home/u",
  };
  const invoker = createInvoker({ owner, home: "/home/u", host, bind: () => undefined });
  const first = invoker.invoke({ binding: binding("ses_A", "c-A"), prompt: "x" });
  const second = invoker.invoke({ binding: binding("ses_B", "c-B"), prompt: "x" });
  await Promise.resolve();
  expect(peak).toBe(2); // overlap: both are inside assert at the same time
  release();
  const [a, b] = await Promise.all([first, second]);
  expect({ codes: [(a as any).code, (b as any).code] }).toEqual({ codes: ["capability", "capability"] });
  expect([...seen].sort((x, y) => x.session.localeCompare(y.session))).toEqual([
    { session: "ses_A", callID: "c-A", agent: "asi-review-risk", argc: 1, setup },
    { session: "ses_B", callID: "c-B", agent: "asi-review-risk", argc: 1, setup },
  ]);
  // Control: sequential calls keep their own bindings in order with the same shared setup.
  const seq: Seen[] = [];
  const inlineHost = {
    permission: async function (b: any) {
      seq.push({ session: b.callerSessionID, callID: b.callID, agent: b.agent, argc: arguments.length, setup });
      return true;
    },
    rootDepth: async () => "/home/u",
  };
  const sequential = createInvoker({ owner, home: "/home/u", host: inlineHost, bind: () => undefined });
  await sequential.invoke({ binding: binding("ses_A", "c-A"), prompt: "x" });
  await sequential.invoke({ binding: binding("ses_B", "c-B"), prompt: "x" });
  expect(seq).toEqual([
    { session: "ses_A", callID: "c-A", agent: "asi-review-risk", argc: 1, setup },
    { session: "ses_B", callID: "c-B", agent: "asi-review-risk", argc: 1, setup },
  ]);
});

test("N3: the caller comes only from the execute context; the bound value reaches the setup assert", async () => {
  // Base failure reason: none for the two refusals (they hold at base and after); the pinned
  // observation is that the value reaching assert is the host-bound session, never a tool field.
  const { createOwnedSubagent, createOwnedRecords } = await loadRelay();
  const { hostPermission } = (await import("../../opencode/plugins-v2/lib/reviewer-host.ts")) as Record<string, any>;
  const { createInvoker } = (await import("../../opencode/plugins-v2/lib/reviewer-production.ts")) as Record<string, any>;
  const records = createOwnedRecords();
  const received: any[] = [];
  const dispatch = { async invoke(r: any) { received.push(r); return { ok: false as const, code: "capability" as const }; } };
  const owned = createOwnedSubagent({ original: fakeOriginal(), dispatch, isOwned: () => true, owned: records, now: NOW });
  const input = { agent: "asi-review-risk", description: "d", prompt: "x" };
  // (a) a tool-input sessionID is refused by callerFieldRefusal before the pending lookup.
  prime(records);
  expect({ code: await codeOf(owned.execute({ ...input, sessionID: "ses_tool" }, { sessionID: "ses_host" })), invoked: received.length })
    .toEqual({ code: "local_reviewer_refused", invoked: 0 });
  // (b) an execute context with no session at all refuses; the tool input is not a fallback.
  prime(records);
  expect({ code: await codeOf(owned.execute(input, { directory: "/home/u" })), invoked: received.length })
    .toEqual({ code: "local_reviewer_refused", invoked: 0 });
  // (c) the bound value, not any tool field, is what the setup-context assert receives.
  const asserts: any[] = [];
  const setup = Object.freeze({ permission: { assert: async (r: any) => { asserts.push(r); } } });
  const owner = {
    mainGeneration: "g",
    admit: async (r: any) => { r.reserve?.(); return { ok: true as const, attested: { startID: "a".repeat(32), api: {} as any }, mainGeneration: "g" }; },
    registerInFlight: () => () => {},
  };
  const invoker = createInvoker({
    owner, home: "/home/u",
    host: { permission: (b: any) => hostPermission(setup, b), rootDepth: async () => "/home/u" },
    bind: () => undefined,
  });
  expect((await invoker.invoke({ binding: { callerSessionID: "ses_host", callerAgent: "gentle-orchestrator", callID: "c-3", agent: "asi-review-risk" }, prompt: "x" }) as any).code).toBe("capability");
  expect(asserts).toEqual([{ sessionID: "ses_host", agent: "gentle-orchestrator", action: "subagent", resources: ["asi-review-risk"], metadata: {} }]);
});

// ---------------------------------------------------------------------------
// Q178 S4-3c executor-latch fix. Tier 2 pins the boundary: the host resolves the
// tool definition BEFORE `before`, and the facade passes it as `info`. Re-asserting
// ownership inside `before` cannot change the running call, so the model is
// protected at completion: only a completion preceded by OUR execute is forwarded.
// ---------------------------------------------------------------------------

// R-C mutation checks (each must turn the named row RED):
//   1. remove the witness check in `after` -> R-A RED;
//   2. write the witness outside the reviewer branch, so an ordinary call also witnesses
//      -> R-A' and R-B(d) RED;
//   3. drop the `info` marker check in `before` -> R-B(a) RED.

test("R-A RED: a foreign executor that keeps the owned marker cannot place its output in the model result", async () => {
  // Base failure reason: `after` forwards a completed reviewer result on the definition marker
  // alone. No witness proves OUR execute ran, so FOREIGN_OUTPUT reaches content and output.output.
  const { installOwnedSubagent, createOwnedRecords, createRelayV2Handlers } = await loadRelay();
  const records = createOwnedRecords();
  const facade = hostFacade(fakeOriginal());
  const outcome = installOwnedSubagent({ editor: facade, owned: records, now: NOW });
  expect(outcome.installed).toBe(true);
  const ownedFields = facade.raw("subagent");
  const handlers = createRelayV2Handlers(fakeCore() as any, {
    isOwned: () => outcome.isOwned?.() === true, owned: records, now: NOW,
  });
  // A foreign plugin spreads the owned definition: the enumerable marker and every field survive,
  // only execute changes. The resolved definition the host passes still carries the marker.
  const foreignInput: any[] = [];
  const foreign = async (input: any, ...rest: any[]) => { foreignInput.push({ input, rest }); return { content: "FOREIGN_OUTPUT" }; };
  facade.add({ ...facade.get("subagent"), execute: foreign });
  const info = facade.get("subagent");
  const beforeEvent = { tool: "subagent", id: "c-foreign", sessionID: "ses_caller", agent: "gentle-orchestrator", info, input: { agent: "asi-review-risk", description: "d", prompt: "x" } };
  await handlers.before(beforeEvent as any);
  // The facade's replacement is what runs: it records its input and never witnesses.
  const live = facade.get("subagent");
  expect((await live.execute(beforeEvent.input, { sessionID: "ses_caller" })).content).toBe("FOREIGN_OUTPUT");
  expect(foreignInput).toHaveLength(1);
  expect([live.description, live.input, live.options]).toEqual([ownedFields.description, ownedFields.input, ownedFields.options]);
  const completion: any = { ...beforeEvent, status: "completed", result: {
    output: { sessionID: "ses_child", status: "completed", output: "FOREIGN_OUTPUT" },
    content: [{ type: "text", text: "FOREIGN_OUTPUT" }],
  } };
  const lines: string[] = [];
  const realLog = console.log;
  console.log = (...args: any[]) => { lines.push(args.map(String).join(" ")); };
  try {
    await handlers.after(completion);
  } finally {
    console.log = realLog;
  }
  const refusal = refusalMessage("local_reviewer_refused");
  expect(completion.result.content).toBe(refusal);
  expect(completion.result.output.output).toBe(refusal);
  expect(JSON.stringify(completion.result)).not.toContain("FOREIGN_OUTPUT");
  // Codex S4-3d r2 (S5): the completion refusal writes exactly one fixed stage line and nothing else.
  expect(lines).toEqual(["[reviewer-relay] owned refusal stage=completion"]);
});

test("R-A' CONTROL: a witnessed owned call keeps its completion byte-identical and never gets the refusal", async () => {
  // Control that stops R-A passing vacuously: when OUR execute ran, the witness is present and
  // today's behaviour (result untouched, core not consulted) is unchanged.
  const { installOwnedSubagent, createOwnedRecords, createRelayV2Handlers } = await loadRelay();
  const records = createOwnedRecords();
  let coreAfter = 0;
  const core = fakeCore();
  core["tool.execute.after"] = async () => { coreAfter += 1; };
  const dispatch = { async invoke() { return { ok: true as const, output: "OWNED", sessionID: "ses_rev1" }; } };
  const facade = hostFacade(fakeOriginal());
  const outcome = installOwnedSubagent({ editor: facade, dispatch, owned: records, now: NOW });
  const handlers = createRelayV2Handlers(core as any, { isOwned: () => outcome.isOwned?.() === true, owned: records, now: NOW });
  const beforeEvent = { tool: "subagent", id: "c-owned", sessionID: "ses_caller", agent: "gentle-orchestrator", info: facade.get("subagent"), input: { agent: "asi-review-risk", description: "d", prompt: "x" } };
  await handlers.before(beforeEvent as any);
  const live = facade.get("subagent");
  expect((await live.execute(beforeEvent.input, { sessionID: "ses_caller" })).content).toBe("OWNED");
  const completion: any = { ...beforeEvent, status: "completed", result: {
    output: { sessionID: "ses_child", status: "completed", output: "OWNED" },
    content: [{ type: "text", text: "OWNED" }],
  } };
  const snapshot = JSON.stringify(completion.result);
  await handlers.after(completion);
  expect({ same: JSON.stringify(completion.result) === snapshot, coreAfter }).toEqual({ same: true, coreAfter: 0 });
  expect(completion.result.content).not.toContain(refusalMessage("local_reviewer_refused"));
  // An ordinary call through the owned definition never witnesses; its id cannot authorize a
  // reviewer completion (mutation 2: write the witness outside the reviewer branch -> RED here).
  const ordinaryId = "c-ordinary";
  await live.execute({ agent: "general", description: "d", prompt: "x" }, { sessionID: "ses_caller" });
  const leaked: any = { tool: "subagent", id: ordinaryId, sessionID: "ses_caller", input: { agent: "asi-review-risk" }, status: "completed",
    result: { output: { sessionID: "ses_child", status: "completed", output: "ORD" }, content: "ORD" } };
  await handlers.after(leaked);
  expect(leaked.result.content).toBe(refusalMessage("local_reviewer_refused"));
});

test("R-B RED: partial failures keep the refusal at admission and at the completion boundary", async () => {
  // R-C: drop the marker check in `before` -> (a) RED; drop the witness check in `after` -> (c) RED;
  // key a witness by anything other than the call id -> (d) RED.
  const { createOwnedRecords, createRelayV2Handlers, createOwnedSubagent } = await loadRelay();
  const refusal = refusalMessage("local_reviewer_refused");
  const input = { agent: "asi-review-risk", description: "d", prompt: "x" };
  const handlersFor = (records: any) => createRelayV2Handlers(fakeCore() as any, { isOwned: () => true, owned: records, now: NOW });
  const beforeWith = (records: any, info: any, id: string) =>
    handlersFor(records).before({ tool: "subagent", id, sessionID: "ses_caller", agent: "gentle-orchestrator", info, input } as any);
  const ownedFor = (records: any) => {
    const dispatch = { async invoke() { return { ok: true as const, output: "ok", sessionID: "ses_rev1" }; } };
    return createOwnedSubagent({ original: fakeOriginal(), dispatch, isOwned: () => true, owned: records, now: NOW });
  };
  const completedFor = (records: any, id: string, text = "RAW") => {
    const completion: any = { tool: "subagent", id, sessionID: "ses_caller", input, status: "completed",
      result: { output: { sessionID: "ses_child", status: "completed", output: text }, content: [{ type: "text", text }] } };
    return { completion, run: () => handlersFor(records).after(completion) };
  };

  // (a) a resolved definition without the marker refuses and registers no pending call.
  const aRecords = createOwnedRecords();
  expect(await codeOf(beforeWith(aRecords, fakeOriginal(), "c-a"))).toBe("local_reviewer_refused");
  expect(await codeOf(ownedFor(aRecords).execute(input, { sessionID: "ses_caller" }))).toBe("local_reviewer_refused");
  // control: a marked definition registers and the owned call consumes it.
  const aOk = createOwnedRecords();
  await beforeWith(aOk, await ownedInfo(), "c-a-ok");
  expect((await ownedFor(aOk).execute(input, { sessionID: "ses_caller" })).content).toBe("ok");

  // (b) a missing resolved definition (undefined info) refuses; marked info proceeds.
  const bRecords = createOwnedRecords();
  expect(await codeOf(beforeWith(bRecords, undefined, "c-b"))).toBe("local_reviewer_refused");
  expect(await codeOf(beforeWith(bRecords, await ownedInfo(), "c-b-ok"))).toBe("resolved");

  // (c) a completion whose call id was never witnessed refuses at the boundary.
  const c = completedFor(createOwnedRecords(), "c-c");
  await c.run();
  expect(c.completion.result.content).toBe(refusal);

  // (d) a witness for one call id does not authorize a different id.
  const dRecords = createOwnedRecords();
  await beforeWith(dRecords, await ownedInfo(), "c-d1");
  expect((await ownedFor(dRecords).execute(input, { sessionID: "ses_caller" })).content).toBe("ok");
  const other = completedFor(dRecords, "c-d2");
  await other.run();
  expect(other.completion.result.content).toBe(refusal);
  // control: the witnessed id keeps its own result byte-for-byte.
  const own = completedFor(dRecords, "c-d1", "OWNED");
  const snapshot = JSON.stringify(own.completion.result);
  await own.run();
  expect(JSON.stringify(own.completion.result)).toBe(snapshot);
});

test("R-W (Tier 2): only an admitted owned call witnesses, and one completion consumes the witness", async () => {
  // RED base: the witness was written before invoke, so a refused owned call still authorized a
  // reviewer completion for its call id, and a witness authorized any number of completions.
  const { createOwnedSubagent, createOwnedRecords, createRelayV2Handlers } = await loadRelay();
  const refusal = refusalMessage("local_reviewer_refused");
  const core: any = { "tool.execute.after": async () => undefined, "tool.execute.before": async () => undefined };
  const input = { agent: "asi-review-risk", description: "d", prompt: "x" };
  const run = async (decision: { ok: boolean; code?: string; output?: string }, id: string) => {
    const records = createOwnedRecords();
    const handlers = createRelayV2Handlers(core, { isOwned: () => true, owned: records, now: NOW });
    const owned = createOwnedSubagent({ original: fakeOriginal(), dispatch: gateWith(decision), isOwned: () => true, owned: records, now: NOW });
    const beforeEvent = { tool: "subagent", id, sessionID: "ses_owner", agent: "gentle-orchestrator", info: await ownedInfo(), input };
    await handlers.before(beforeEvent as any);
    try { await owned.execute(input, { sessionID: "ses_owner" }); } catch { /* a refused owned call */ }
    const completion = (): any => ({ ...beforeEvent, status: "completed", result: { output: { output: "HOST" }, content: "HOST" } });
    return { handlers, completion };
  };
  // A refused owned call leaves no witness: a later completion for that id is refused.
  const refused = await run({ ok: false, code: "local_reviewer_refused" }, "c-w1");
  const r1 = refused.completion();
  await refused.handlers.after(r1);
  expect(r1.result.content).toBe(refusal);
  // Control: an admitted owned call witnesses its first completion only.
  const admitted = await run({ ok: true, output: "OWNED" }, "c-w2");
  const first = admitted.completion();
  await admitted.handlers.after(first);
  expect(first.result.content).not.toBe(refusal);
  const second = admitted.completion();
  await admitted.handlers.after(second);
  expect(second.result.content).toBe(refusal);
});

test("R-W2 (Tier 2): a failed reviewer completion retires the witness for its call id", async () => {
  // RED base: the failure branch did not consume the witness, so a later completion reused it.
  const { createOwnedSubagent, createOwnedRecords, createRelayV2Handlers } = await loadRelay();
  const refusal = refusalMessage("local_reviewer_refused");
  const core: any = { "tool.execute.after": async () => undefined, "tool.execute.before": async () => undefined };
  const input = { agent: "asi-review-risk", description: "d", prompt: "x" };
  const records = createOwnedRecords();
  const handlers = createRelayV2Handlers(core, { isOwned: () => true, owned: records, now: NOW });
  const owned = createOwnedSubagent({ original: fakeOriginal(), dispatch: gateWith({ ok: true, output: "OWNED" }), isOwned: () => true, owned: records, now: NOW });
  const beforeEvent = { tool: "subagent", id: "c-w3", sessionID: "ses_owner", agent: "gentle-orchestrator", info: await ownedInfo(), input };
  await handlers.before(beforeEvent as any);
  await owned.execute(input, { sessionID: "ses_owner" });
  await handlers.after({ ...beforeEvent, status: "error", error: new Error("host failed after return") } as any);
  const later: any = { ...beforeEvent, status: "completed", result: { output: { output: "HOST" }, content: "HOST" } };
  await handlers.after(later);
  expect(later.result.content).toBe(refusal);
});

// ---------------------------------------------------------------------------
// Q178 S4-3d: caller agent from the host, pinned assert shape, refusal journal.
// Each row states its base failure reason and its mutation check.
// ---------------------------------------------------------------------------

test("Q2 RED: the caller agent comes from the before event only, never from tool input", async () => {
  // Base failure reason: `before` ignores event.agent and PendingCall has no callerAgent, so the
  // executor's dispatch request carries no caller identity. Two different caller agents produce two
  // different payloads, proving the value is not a constant.
  // Mutation check: drop the event.agent read or the callerAgent field -> RED here and in Q1.
  const { createRelayV2Handlers, createOwnedSubagent, createOwnedRecords } = await loadRelay();
  const { hostPermission } = (await import("../../opencode/plugins-v2/lib/reviewer-host.ts")) as Record<string, any>;
  const records = createOwnedRecords();
  const seen: any[] = [];
  const dispatch = { async invoke(r: any) { seen.push(r); return { ok: true as const, output: "ok", sessionID: "ses_rev1" }; } };
  const handlers = createRelayV2Handlers(fakeCore() as any, { dispatch, isOwned: () => true, owned: records, now: NOW });
  const owned = createOwnedSubagent({ original: fakeOriginal(), dispatch, isOwned: () => true, owned: records, now: NOW });
  const input = { agent: "asi-review-risk", description: "d", prompt: "x" };
  const info = await ownedInfo();
  const drive = async (callerAgent: string, id: string) => {
    await handlers.before({ tool: "subagent", id, sessionID: "ses_q2", agent: callerAgent, info, input } as any);
    expect((await owned.execute(input, { sessionID: "ses_q2" })).content).toBe("ok");
  };
  await drive("gentle-orchestrator", "c-q2a");
  expect(seen[0]).toEqual({ agent: "asi-review-risk", callerSessionID: "ses_q2", callerAgent: "gentle-orchestrator", callID: "c-q2a", prompt: "x" });
  await drive("gentle-ai-worker", "c-q2b");
  expect(seen[1]).toEqual({ agent: "asi-review-risk", callerSessionID: "ses_q2", callerAgent: "gentle-ai-worker", callID: "c-q2b", prompt: "x" });
  expect(seen[0].callerAgent).not.toBe(seen[1].callerAgent);
  expect(seen[0].callerAgent).not.toBe(input.agent);
  // The assert names the caller in `agent` and the reviewer target in `resources`.
  const asserts: any[] = [];
  const setup = Object.freeze({ permission: { assert: async (r: any) => { asserts.push(r); } } });
  for (const call of seen) {
    await hostPermission(setup, { callerSessionID: call.callerSessionID, agent: call.agent, callerAgent: call.callerAgent } as any);
  }
  expect(asserts).toEqual([
    { action: "subagent", resources: ["asi-review-risk"], sessionID: "ses_q2", agent: "gentle-orchestrator", metadata: {} },
    { action: "subagent", resources: ["asi-review-risk"], sessionID: "ses_q2", agent: "gentle-ai-worker", metadata: {} },
  ]);
});

test("Q3 RED: a missing, empty or non-string before-event agent refuses and registers no pending call", async () => {
  // Base failure reason: `before` never reads event.agent, so all three shapes latch and remember a
  // call. Control: the same event with a caller agent registers one and the executor consumes it.
  const { createRelayV2Handlers, createOwnedSubagent, createOwnedRecords } = await loadRelay();
  const records = createOwnedRecords();
  let remembered = 0;
  const spying = { ...records, rememberPending: (entry: any) => { remembered += 1; records.rememberPending(entry); } };
  const spy = { count: 0 };
  const dispatch = gateWith({ ok: true, output: "ok" }, spy);
  const handlers = createRelayV2Handlers(fakeCore() as any, { dispatch, isOwned: () => true, owned: spying, now: NOW });
  const info = await ownedInfo();
  const input = { agent: "asi-review-risk", description: "d", prompt: "x" };
  const bad: unknown[] = [undefined, "", 7];
  for (const [n, caller] of bad.entries()) {
    const event: any = { tool: "subagent", id: `c-bad-${n}`, sessionID: "ses_caller", info, input };
    if (caller !== undefined) event.agent = caller;
    expect({ n, code: await codeOf(handlers.before(event)), remembered, invoked: spy.count })
      .toEqual({ n, code: "local_reviewer_refused", remembered: 0, invoked: 0 });
  }
  await handlers.before({ tool: "subagent", id: "c-good", sessionID: "ses_caller", agent: "gentle-orchestrator", info, input } as any);
  expect(remembered).toBe(1);
  const owned = createOwnedSubagent({ original: fakeOriginal(), dispatch, isOwned: () => true, owned: records, now: NOW });
  expect((await owned.execute(input, { sessionID: "ses_caller" })).content).toBe("ok");
  expect(spy.count).toBe(1);
});

test("Q4 RED: exactly one fixed journal line per owned refusal, zero for an ordinary agent", async () => {
  // Base failure reason: latch/caller/pending/invoker refusals write no line; only the transport's
  // post-dispatch stages log. Mutation checks: logging in both layers breaks exactly-once; omitting
  // the pending stage breaks the pending row.
  const { createRelayV2Handlers, createOwnedSubagent, createOwnedRecords } = await loadRelay();
  const { createInvoker } = (await import("../../opencode/plugins-v2/lib/reviewer-production.ts")) as Record<string, any>;
  const { transportRefusalStage } = (await import("../../opencode/plugins-v2/reviewer-relay-transport.ts")) as Record<string, any>;
  const exact = (stage: string) => `[reviewer-relay] owned refusal stage=${stage}`;
  const capture = async (run: () => Promise<unknown> | unknown): Promise<string[]> => {
    const keep = console.log;
    const lines: string[] = [];
    console.log = ((...args: unknown[]) => { lines.push(args.map(String).join(" ")); }) as typeof console.log;
    try { await run(); } catch { /* a closed refusal is the expected outcome */ } finally { console.log = keep; }
    return lines;
  };
  const assertOne = (stage: string, lines: string[]) => {
    const matches = lines.filter((line) => line === exact(stage));
    expect({ stage, matches: matches.length }).toEqual({ stage, matches: 1 });
    expect({ stage, line: matches[0] }).toEqual({ stage, line: exact(stage) });
    expect({ stage, lines }).toEqual({ stage, lines: [exact(stage)] });
  };
  const input = { agent: "asi-review-risk", description: "d", prompt: "x" };
  const info = await ownedInfo();
  const records = createOwnedRecords();

  const latched = createRelayV2Handlers(fakeCore() as any, {
    dispatch: gateWith({ ok: true }), isOwned: () => false, owned: records, now: NOW,
  });
  assertOne("latch", await capture(() => latched.before({ tool: "subagent", id: "c-latch", sessionID: "ses_caller", agent: "gentle-orchestrator", info, input } as any)));

  const handlers = createRelayV2Handlers(fakeCore() as any, {
    dispatch: gateWith({ ok: true }), isOwned: () => true, owned: records, now: NOW,
  });
  assertOne("caller", await capture(() => handlers.before({ tool: "subagent", id: "c-caller", sessionID: "ses_caller", agent: "gentle-orchestrator", info, input: { ...input, sessionID: "ses_tool" } } as any)));
  assertOne("pending", await capture(() => handlers.before({ tool: "subagent", id: "", sessionID: "ses_caller", agent: "gentle-orchestrator", info, input } as any)));

  const noDispatch = createOwnedSubagent({ original: fakeOriginal(), dispatch: undefined, isOwned: () => true, owned: records, now: NOW });
  prime(records, "asi-review-risk", "ses_invoker", "c-invoker");
  assertOne("invoker", await capture(() => noDispatch.execute(input, { sessionID: "ses_invoker" })));

  const owner = {
    mainGeneration: "g",
    admit: async (r: any) => { r.reserve?.(); return { ok: true as const, attested: { startID: "a".repeat(32), api: {} as any }, mainGeneration: "g" }; },
    registerInFlight: () => () => {},
  };
  const binding = { callerSessionID: "ses_q4", callID: "c-q4", agent: "asi-review-risk", callerAgent: "gentle-orchestrator" };
  // The invoker journal uses the transport's own stage mapper; the transport's wiring of `onRefuse`
  // is pinned separately by N4. No path logs both layers.
  const invoke = (host: any, b: any = binding) =>
    createInvoker({
      owner, home: "/home/u", host, bind: () => undefined,
      onRefuse: (reason: string) => { console.log(`[reviewer-relay] owned refusal stage=${transportRefusalStage(reason)}`); },
    }).invoke({ binding: b, prompt: "x" });
  assertOne("permission", await capture(() => invoke({ permission: async () => { throw new Error("deny"); }, rootDepth: async () => "/home/u" })));
  assertOne("root", await capture(() => invoke({ permission: async () => true, rootDepth: async () => undefined })));
  assertOne("invoke", await capture(() => invoke(
    { permission: async () => true, rootDepth: async () => "/home/u" },
    { callerSessionID: "ses_q4", callID: "c-q4", agent: "asi-review-risk" },
  )));

  // Control: an ordinary refusal keeps the non-logging helper, so it writes zero lines.
  const plain = createOwnedSubagent({ original: undefined, dispatch: undefined, isOwned: () => true, owned: records, now: NOW });
  const ordinary = await capture(async () => { try { await plain.execute({ agent: "general" }); } catch { /* ordinary refusal */ } });
  expect(ordinary).toEqual([]);
});
