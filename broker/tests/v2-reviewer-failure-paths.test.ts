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
const gateWith = (decision: { ok: boolean; code?: string }, spy?: { count: number }) => ({ async admit(_r: any) { if (spy) spy.count += 1; return decision; } });
const SAME = async () => {};
const codeOf = async (run: Promise<unknown>) => { try { await run; } catch (cause) { return String((cause as { code?: unknown }).code ?? ""); } return "resolved"; };
const fakeCore = () => ({ dispose: () => {}, event: async () => {}, "tool.execute.before": async () => {}, "tool.execute.after": async () => {}, "experimental.chat.system.transform": async () => {}, "experimental.chat.messages.transform": async () => {} });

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

test("G1 RED: a gate that refuses cleanup_blocked refuses all six names with zero original calls", async () => {
  const { createOwnedSubagent } = await loadRelay();
  const original = fakeOriginal();
  const owned = createOwnedSubagent({ original, dispatch: gateWith({ ok: false, code: "cleanup_blocked" }), currentExecutor: () => SAME, expectsExecute: () => SAME });
  for (const agent of SIX) expect({ agent, code: await codeOf(owned.execute({ agent }, { sessionID: "ses_caller" })) }).toEqual({ agent, code: "cleanup_blocked" });
  expect(original.calls.length).toBe(0);
  // Control: the same definition calls the original once for an ordinary agent.
  await owned.execute({ agent: "general" });
  expect(original.calls.length).toBe(1);
});

test("G1n RED: an unbound caller request is refused before the gate; a bound one reaches it", async () => {
  const { createOwnedSubagent } = await loadRelay();
  const spy = { count: 0 };
  const owned = createOwnedSubagent({ original: fakeOriginal(), dispatch: gateWith({ ok: false, code: "cleanup_blocked" }, spy), currentExecutor: () => SAME, expectsExecute: () => SAME });
  expect({ code: await codeOf(owned.execute({ agent: "asi-review-risk" })), admitted: spy.count }).toEqual({ code: "local_reviewer_refused", admitted: 0 });
  expect({ code: await codeOf(owned.execute({ agent: "asi-review-risk" }, { sessionID: "ses_caller" })), admitted: spy.count }).toEqual({ code: "cleanup_blocked", admitted: 1 });
});

test("G1v RED: a latch-1 failure refuses before the gate; identical references reach admit and still refuse", async () => {
  const { createOwnedSubagent } = await loadRelay();
  const other = async () => {};
  const cases = [
    { label: "no expectsExecute", currentExecutor: () => SAME, expectsExecute: undefined },
    { label: "no currentExecutor", currentExecutor: undefined, expectsExecute: () => SAME },
    { label: "different references", currentExecutor: () => other, expectsExecute: () => SAME },
  ];
  for (const item of cases) {
    const spy = { count: 0 };
    const original = fakeOriginal();
    const owned = createOwnedSubagent({ original, dispatch: gateWith({ ok: true }, spy), currentExecutor: item.currentExecutor, expectsExecute: item.expectsExecute });
    expect({ label: item.label, code: await codeOf(owned.execute({ agent: "asi-review-risk" }, { sessionID: "ses_caller" })), admitted: spy.count, calls: original.calls.length })
      .toEqual({ label: item.label, code: "local_reviewer_refused", admitted: 0, calls: 0 });
  }
  // Control: identical references pass latch 1, reach admit, and the slice still refuses afterwards.
  const spy = { count: 0 };
  const original = fakeOriginal();
  const owned = createOwnedSubagent({ original, dispatch: gateWith({ ok: true }, spy), currentExecutor: () => SAME, expectsExecute: () => SAME });
  expect({ code: await codeOf(owned.execute({ agent: "asi-review-risk" }, { sessionID: "ses_caller" })), admitted: spy.count, calls: original.calls.length })
    .toEqual({ code: "local_reviewer_refused", admitted: 1, calls: 0 });
});

test("G1i RED: a second writer is never adopted, and a reviewer context still refuses", async () => {
  const { installOwnedSubagent, createRelayV2Handlers } = await loadRelay();
  const spy = { count: 0 };
  const dispatch = gateWith({ ok: true }, spy);
  let current: any = fakeOriginal();
  const editor = { get: (name: string) => (name === "subagent" ? current : undefined), add: (def: any) => { current = def; } };
  const outcome = installOwnedSubagent({ editor, dispatch });
  expect({ installed: outcome.installed, foundBy: outcome.foundBy }).toEqual({ installed: true, foundBy: 'editor.get("subagent")' });
  const installed = current;
  expect({ code: await codeOf(installed.execute({ agent: "asi-review-risk" }, { sessionID: "ses_caller" })), admitted: spy.count }).toEqual({ code: "local_reviewer_refused", admitted: 1 });
  // Same description/input/options; only reference identity distinguishes the foreign definition.
  const foreign = { ...installed, execute: async () => ({ content: "foreign" }) };
  expect([foreign.description, foreign.input, foreign.options]).toEqual([installed.description, installed.input, installed.options]);
  editor.add(foreign);
  const before = spy.count;
  expect({ code: await codeOf(installed.execute({ agent: "asi-review-risk" }, { sessionID: "ses_caller" })), admitted: spy.count - before }).toEqual({ code: "local_reviewer_refused", admitted: 0 });
  // r5: a reviewer-agent context event still refuses with every latch satisfiable.
  const handlers = createRelayV2Handlers(fakeCore() as any, { dispatch, currentExecutor: () => installed.execute, expectsExecute: () => installed.execute });
  expect(await codeOf(handlers.context({ sessionID: "ses_child", agent: "asi-review-risk", system: [], messages: [] }))).toBe("local_reviewer_refused");
});

test("G2 RED: UNAVAILABLE_SWEEP is frozen and a production-built gate refuses cleanup_blocked", async () => {
  const { createOwnershipGate, UNAVAILABLE_SWEEP } = await loadOwnership();
  expect(Object.isFrozen(UNAVAILABLE_SWEEP)).toBe(true);
  const gate = createOwnershipGate({ sweep: UNAVAILABLE_SWEEP });
  for (const agent of SIX) expect({ agent, decision: await gate.admit({ agent, sessionID: "ses_caller" }) }).toEqual({ agent, decision: { ok: false, code: "cleanup_blocked" } });
  // Control: an injected clean sweep still refuses in this slice.
  expect(await createOwnershipGate({ sweep: { proved: true } }).admit({ agent: "asi-review-risk", sessionID: "ses_caller" })).toEqual({ ok: false, code: "cleanup_blocked" });
});

test("G3 RED: no acceptance artefact is read at runtime; production passes only UNAVAILABLE_SWEEP", () => {
  const source = readFileSync(join(ROOT, "opencode/plugins-v2/lib/reviewer-ownership.ts"), "utf8");
  const transport = readFileSync(join(ROOT, "opencode/plugins-v2/reviewer-relay-transport.ts"), "utf8");
  // S4-1a-2 part B reads the fence (one O_NOFOLLOW descriptor, fs/promises). The pin stays on what matters:
  // no synchronous read and no acceptance artefact anywhere, and the only file paths are the four §4.1 names.
  const forbiddenRead = /node:fs|readFileSync|openSync|readSync|acceptance/i;
  expect(forbiddenRead.test(source)).toBe(false);
  expect(forbiddenRead.test('import { readFileSync } from "node:fs";')).toBe(true);
  expect(forbiddenRead.test('join(dir, "owner-acceptance")')).toBe(true);
  const joined = [...source.matchAll(/join\(dir, "([^"]+)"\)/g)].map((m) => m[1]).sort();
  expect(joined).toEqual(["fence", "lease", "owner-confirmed-termination"]);
  expect(transport).toContain("createOwnershipGate({ sweep: UNAVAILABLE_SWEEP })");
});

test("R5 RED: the before hook refuses all six names, a refusing gate supplies its code, an ordinary agent resolves", async () => {
  const { createRelayV2Handlers } = await loadRelay();
  const event = (agent: string) => ({ tool: "subagent", id: `c-${agent}`, sessionID: "ses_caller", input: { agent, description: "d", prompt: "x" } });
  const handlers = createRelayV2Handlers(fakeCore() as any, { dispatch: gateWith({ ok: true }), currentExecutor: () => SAME, expectsExecute: () => SAME });
  for (const agent of SIX) expect({ agent, code: await codeOf(handlers.before(event(agent))) }).toEqual({ agent, code: "local_reviewer_refused" });
  const refusing = createRelayV2Handlers(fakeCore() as any, { dispatch: gateWith({ ok: false, code: "cleanup_blocked" }), currentExecutor: () => SAME, expectsExecute: () => SAME });
  expect(await codeOf(refusing.before(event("asi-review-risk")))).toBe("cleanup_blocked");
  await handlers.before(event("general"));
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
      currentExecutor: () => { executorLatch += 1; return SAME; },
      expectsExecute: () => { executorLatch += 1; return SAME; },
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
      currentExecutor: () => { beforeLatch += 1; return SAME; },
      expectsExecute: () => { beforeLatch += 1; return SAME; },
    });
    const event = { tool: "subagent", id: `c-${field}`, sessionID: "ses_host", input: executorInput };
    expect({
      field, site: "before",
      code: await codeOf(handlers.before(event as any)),
      admitted: beforeSpy.count, latch: beforeLatch,
    }).toEqual({ field, site: "before", code: "local_reviewer_refused", admitted: 0, latch: 0 });
  });
}

test("G4 CONTROL RED: with no refused field the call reaches the gate and still refuses", async () => {
  // Base failure reason: 0cb27f6 has no host-context caller, so a reviewer call without a tool
  // sessionID is refused before `admit`; the gate is never reached. This is the field-specific
  // control: the per-field rows are about the field, not a blanket refusal.
  const { createOwnedSubagent, createRelayV2Handlers } = await loadRelay();
  const spy = { count: 0 };
  const owned = createOwnedSubagent({ original: fakeOriginal(), dispatch: gateWith({ ok: true }, spy), currentExecutor: () => SAME, expectsExecute: () => SAME });
  const input = { agent: "asi-review-risk", description: "d", prompt: "x" };
  expect({ site: "executor", code: await codeOf(owned.execute(input, { sessionID: "ses_host" })), admitted: spy.count })
    .toEqual({ site: "executor", code: "local_reviewer_refused", admitted: 1 });

  const beforeSpy = { count: 0 };
  const handlers = createRelayV2Handlers(fakeCore() as any, { dispatch: gateWith({ ok: true }, beforeSpy), currentExecutor: () => SAME, expectsExecute: () => SAME });
  expect({ site: "before", code: await codeOf(handlers.before({ tool: "subagent", id: "c0", sessionID: "ses_host", input })), admitted: beforeSpy.count })
    .toEqual({ site: "before", code: "local_reviewer_refused", admitted: 1 });
});

test("G5 RED: the caller comes from the host context and admit receives that exact value", async () => {
  // Base failure reason: 0cb27f6 derives the caller from input.sessionID; a host-only caller is
  // never read, so the first call is refused before admit and `seen` stays empty.
  const { createOwnedSubagent } = await loadRelay();
  const seen: Array<{ agent: string; sessionID?: string }> = [];
  const dispatch = {
    async admit(request: { agent: string; sessionID?: string }) {
      seen.push(request);
      return { ok: false as const, code: "cleanup_blocked" as const };
    },
  };
  const original = fakeOriginal();
  const owned = createOwnedSubagent({ original, dispatch, currentExecutor: () => SAME, expectsExecute: () => SAME });
  const input = { agent: "asi-review-risk", description: "d", prompt: "x" };
  expect({ shape: "ctx.sessionID", code: await codeOf(owned.execute(input, { sessionID: "ses_host" })), received: seen[0] })
    .toEqual({ shape: "ctx.sessionID", code: "cleanup_blocked", received: { agent: "asi-review-risk", sessionID: "ses_host" } });
  expect({ shape: "ctx.session.id", code: await codeOf(owned.execute(input, { session: { id: "ses_nested" } })), received: seen[1] })
    .toEqual({ shape: "ctx.session.id", code: "cleanup_blocked", received: { agent: "asi-review-risk", sessionID: "ses_nested" } });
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
  const owned = createOwnedSubagent({ original, dispatch: gateWith({ ok: true }, spy), currentExecutor: () => SAME, expectsExecute: () => SAME });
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
  // NON-BLOCKING G1i, the before-hook half. Passes at base (the latch already exists); it fails if
  // the before hook ever loses the executor-identity latch. Controls: (a) before the replacement
  // the same call reaches admit, and (b) the replacement differs from the installed definition on
  // `execute` only, so only reference identity distinguishes them.
  const { installOwnedSubagent, createRelayV2Handlers } = await loadRelay();
  const spy = { count: 0 };
  const dispatch = gateWith({ ok: true }, spy);
  let current: any = fakeOriginal();
  const editor = { get: (name: string) => (name === "subagent" ? current : undefined), add: (def: any) => { current = def; } };
  const outcome = installOwnedSubagent({ editor, dispatch });
  expect(outcome.installed).toBe(true);
  const installed = current;
  const handlers = createRelayV2Handlers(fakeCore() as any, {
    dispatch,
    currentExecutor: () => current?.execute,
    expectsExecute: () => installed.execute,
  });
  const event = { tool: "subagent", id: "c1", sessionID: "ses_host", input: { agent: "asi-review-risk", description: "d", prompt: "x" } };
  // (a) Control: before the replacement this exact call reaches admit.
  expect({ phase: "before", code: await codeOf(handlers.before(event as any)), admitted: spy.count })
    .toEqual({ phase: "before", code: "local_reviewer_refused", admitted: 1 });
  const foreign = { ...installed, execute: async () => ({ content: "foreign" }) };
  // (b) Same description/input/options; only reference identity distinguishes the definition.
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

test("O2 RED: a granted gate admits exactly once and the owned executor never calls the original", async () => {
  // Base failure reason: every decision is cleanup_blocked, so no decision is ok.
  const { createOwnershipGate, UNAVAILABLE_SWEEP } = await loadOwnership();
  const { createOwnedSubagent } = await loadRelay();
  const gate = createOwnershipGate({
    sweep: { proved: true },
    lease: { verify: async () => true },
    opening: { permitted: async () => true },
    fence: { check: async () => true },
  });
  const decisions: any[] = [];
  const dispatch = { admit: async (request: any) => { const d = await gate.admit(request); decisions.push(d); return d; } };
  const original = fakeOriginal();
  const owned = createOwnedSubagent({ original, dispatch, currentExecutor: () => SAME, expectsExecute: () => SAME });
  expect(await codeOf(owned.execute({ agent: "asi-review-risk" }, { sessionID: "ses_host" }))).toBe("local_reviewer_refused");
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
