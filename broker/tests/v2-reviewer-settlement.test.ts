/**
 * Q178 S4-1a-3 RED rows (plan r5 §2, §3, §4.5, §6 "Owner-confirmed termination" and "Settlement").
 * Base ee2eabd lacks every symbol used here (createSettlement, createSlots, classifyTerminal,
 * recoverWithTermination, refusalCodeFor, refusalMessage), so each row is red for an absent symbol.
 * Production still passes UNAVAILABLE_SWEEP; nothing here opens dispatch. Gate 1: NOT installed (S17).
 */
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const own = () => import("../../opencode/plugins-v2/lib/reviewer-ownership.ts");
const client = () => import("../../opencode/plugins-v2/lib/reviewer-server-client.ts");
const G = "a".repeat(32), S1 = "b".repeat(32), S2 = "c".repeat(32), I1 = "d".repeat(32), I2 = "e".repeat(32), G2 = "f".repeat(32);
const rec = (state: string, extra: Record<string, unknown> = {}) =>
  ({ schema: "q178-relay-fence/v1", mainGeneration: G, startID: S1, invocationID: I1, state, ...extra }) as never;
const CANARY = "CANARY-91c4-secret-prompt";

// ---- §4.5 owner-confirmed termination ----
async function dirty(termination: unknown | undefined) {
  const m = await own();
  const dir = mkdtempSync(join(tmpdir(), "q178-term-"));
  chmodSync(dir, 0o700);
  const paths = { dir, fence: join(dir, "fence"), termination: join(dir, "owner-confirmed-termination") };
  const lines = [rec("reserved"), rec("creating"), { ...rec("reserved"), invocationID: I2, startID: S2 }].map((r) => m.encodeFenceRecord(r as never)).join("");
  writeFileSync(paths.fence, lines, { mode: 0o600 });
  chmodSync(paths.fence, 0o600);
  if (termination !== undefined) { writeFileSync(paths.termination, JSON.stringify(termination), { mode: 0o600 }); chmodSync(paths.termination, 0o600); }
  return { m, paths, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const owner = (extra: Record<string, unknown> = {}) => ({ schema: "q178-owner-termination/v1", mainGeneration: G, startID: S1, ...extra });
const held = { verify: async () => true };
const good = { attestedStartID: "9".repeat(32), sweepComplete: true, lease: held };

test("R6 RED: matching record + new attested startID + clean sweep + lease ⇒ the ambiguous fence clears once", async () => {
  const { m, paths, done } = await dirty(owner());
  try {
    expect(await m.createFenceProof(paths.fence).check()).toBe(false);
    expect(await m.recoverWithTermination(paths, good)).toBe("recovered");
    const read = await m.readFence(paths.fence);
    expect(read.ok && read.records.map((r) => r.invocationID)).toEqual([I2]); // other generation pair kept
    expect(existsSync(paths.termination)).toBe(false);
    expect(await m.recoverWithTermination(paths, good)).toBe("unchanged"); // once: no record left to consume
  } finally { done(); }
});

test("R7 RED: no termination record ⇒ the fence stays and the gate refuses cleanup_blocked", async () => {
  const { m, paths, done } = await dirty(undefined);
  try {
    const before = readFileSync(paths.fence, "utf8");
    expect(await m.recoverWithTermination(paths, good)).toBe("unchanged");
    expect(readFileSync(paths.fence, "utf8")).toBe(before);
    const gate = m.createOwnershipGate({ sweep: { proved: true }, lease: { verify: async () => true }, opening: { permitted: async () => true }, fence: m.createFenceProof(paths.fence) });
    expect(await gate.admit({ agent: "asi-review-risk" })).toEqual({ ok: false, code: "cleanup_blocked" });
  } finally { done(); }
});

for (const [row, record] of [["R8", owner({ startID: "1".repeat(32) })], ["R8b", owner({ mainGeneration: G2 })], ["R8x", owner({ extra: "x" })]] as const) {
  test(`${row} RED: a record that does not name the fenced pair exactly ⇒ the fence stays`, async () => {
    const { m, paths, done } = await dirty(record);
    try {
      const before = readFileSync(paths.fence, "utf8");
      expect(await m.recoverWithTermination(paths, good)).toBe("unchanged");
      expect(readFileSync(paths.fence, "utf8")).toBe(before);
      expect(existsSync(paths.termination)).toBe(true);
    } finally { done(); }
  });
}

test("R9 RED: the listener attests the SAME startID (no new generation) ⇒ the fence stays", async () => {
  const { m, paths, done } = await dirty(owner());
  try {
    expect(await m.recoverWithTermination(paths, { ...good, attestedStartID: S1 })).toBe("unchanged");
    expect(await m.recoverWithTermination(paths, { ...good, attestedStartID: undefined })).toBe("unchanged");
    expect(existsSync(paths.termination)).toBe(true);
  } finally { done(); }
});

test("R10 RED: an incomplete sweep or a failed lease re-check ⇒ the fence stays", async () => {
  const { m, paths, done } = await dirty(owner());
  try {
    const before = readFileSync(paths.fence, "utf8");
    expect(await m.recoverWithTermination(paths, { ...good, sweepComplete: false })).toBe("unchanged");
    expect(await m.recoverWithTermination(paths, { ...good, lease: { verify: async () => false } })).toBe("unchanged");
    chmodSync(paths.termination, 0o644); // a non-private record is not an owner confirmation
    expect(await m.recoverWithTermination(paths, good)).toBe("unchanged");
    expect(readFileSync(paths.fence, "utf8")).toBe(before);
  } finally { done(); }
});

test("R11a RED (r1 B1): a failed replace keeps every fence byte; no partial file and no temp file remain", async () => {
  const { m, paths, done } = await dirty(owner());
  try {
    const before = readFileSync(paths.fence, "utf8");
    let renames = 0;
    const rename = async () => { renames += 1; throw new Error("crash before rename"); };
    expect(await m.recoverWithTermination(paths, good, { rename })).toBe("unchanged");
    expect(renames).toBe(1); // every check passed; only the replace step failed
    expect(readFileSync(paths.fence, "utf8")).toBe(before); // the other generation's records are intact
    expect(readdirSync(paths.dir).sort()).toEqual(["fence", "owner-confirmed-termination"]);
  } finally { done(); }
});

test("R11b RED (r1 B2): a lease lost after the reads stops the recovery at the mutation boundary", async () => {
  const { m, paths, done } = await dirty(owner());
  try {
    const before = readFileSync(paths.fence, "utf8");
    let calls = 0;
    const lease = { verify: async () => { calls += 1; return calls === 1; } };
    expect(await m.recoverWithTermination(paths, { ...good, lease })).toBe("unchanged");
    expect(calls).toBe(2);
    expect(readFileSync(paths.fence, "utf8")).toBe(before);
    expect(existsSync(paths.termination)).toBe(true);
  } finally { done(); }
});

test("R11c RED (r1 B3): an owner correction written during recovery is not consumed", async () => {
  const { m, paths, done } = await dirty(owner());
  try {
    const corrected = JSON.stringify(owner({ startID: S2 }));
    let calls = 0;
    const lease = { verify: async () => {
      calls += 1;
      if (calls === 2) { rmSync(paths.termination); writeFileSync(paths.termination, corrected, { mode: 0o600 }); }
      return true;
    } };
    expect(await m.recoverWithTermination(paths, { ...good, lease })).toBe("partial");
    expect(readFileSync(paths.termination, "utf8")).toBe(corrected); // the new record stays for the next run
  } finally { done(); }
});

test("R11d RED (r1 B5): a record with a duplicate key is not an owner confirmation", async () => {
  const dup = `{"schema":"q178-owner-termination/v1","schema":"q178-owner-termination/v1","mainGeneration":"${G}","startID":"${S1}"}`;
  const esc = `{"sch\\u0065ma":"x","schema":"q178-owner-termination/v1","mainGeneration":"${G}","startID":"${S1}"}`;
  const m = await own();
  expect(JSON.parse(dup)).toEqual(owner()); // detector: JSON.parse alone drops the duplicate
  for (const text of [dup, esc]) {
    const { paths, done } = await dirty(undefined);
    try {
      writeFileSync(paths.termination, text, { mode: 0o600 });
      chmodSync(paths.termination, 0o600);
      const before = readFileSync(paths.fence, "utf8");
      expect(await m.recoverWithTermination(paths, good)).toBe("unchanged");
      expect(readFileSync(paths.fence, "utf8")).toBe(before);
    } finally { done(); }
  }
  expect(m.parseOwnerTermination(JSON.stringify(owner(), null, 2))).toEqual(owner()); // whitespace is fine
});

test("R11e RED (r2 B3): an owner edit IN PLACE (same inode) during recovery is not consumed", async () => {
  const { m, paths, done } = await dirty(owner());
  try {
    const corrected = JSON.stringify(owner({ startID: S2 }));
    let calls = 0;
    const lease = { verify: async () => { calls += 1; if (calls === 2) writeFileSync(paths.termination, corrected); return true; } };
    const ino = statSync(paths.termination).ino;
    expect(await m.recoverWithTermination(paths, { ...good, lease })).toBe("partial");
    expect(statSync(paths.termination).ino).toBe(ino); // detector: the edit kept the inode
    expect(readFileSync(paths.termination, "utf8")).toBe(corrected);
  } finally { done(); }
});

test("R11f RED (r2 new): a failed record removal is reported as partial, never as recovered", async () => {
  const { m, paths, done } = await dirty(owner());
  try {
    const remove = async (p: string) => { if (p === paths.termination) throw new Error("EIO"); rmSync(p); };
    expect(await m.recoverWithTermination(paths, good, { remove })).toBe("partial");
    const read = await m.readFence(paths.fence);
    expect(read.ok && read.records.map((r) => r.invocationID)).toEqual([I2]);
  } finally { done(); }
});

test("R11g RED (r2 B2): a lease released during the fence stat before the rename stops the rename", async () => {
  const { m, paths, done } = await dirty(owner());
  try {
    const before = readFileSync(paths.fence, "utf8");
    let held = true, renames = 0;
    const lease = { verify: async () => held };
    const statPath = async (p: string) => { if (p === paths.fence) held = false; const s = statSync(p); return { dev: s.dev, ino: s.ino, mode: s.mode, uid: s.uid, nlink: s.nlink }; };
    const rename = async () => { renames += 1; };
    expect(await m.recoverWithTermination(paths, { ...good, lease }, { rename, statPath })).toBe("unchanged");
    expect(renames).toBe(0);
    expect(readFileSync(paths.fence, "utf8")).toBe(before);
  } finally { done(); }
});

// ---- §2 settlement ----
test("T1 RED: deadline then aborted settles deadline; the reverse settles aborted; the second claim does no I/O", async () => {
  const m = await own();
  let io = 0;
  const a = m.createSettlement(() => { io += 1; });
  expect(a.claim("deadline", true)).toEqual({ kind: "refused", code: "deadline" });
  expect(a.claim("aborted", true)).toEqual({ kind: "refused", code: "deadline" });
  expect(io).toBe(1);
  const b = m.createSettlement();
  b.claim("aborted", true);
  expect(b.claim("deadline", true)).toEqual({ kind: "refused", code: "aborted" });
});

test("T2 RED: a record both malformed and failed is readback_invalid unless a valid terminal failure is established", async () => {
  const m = await own();
  expect(m.classifyTerminal({ type: "idle", outcome: "failed", extra: 1 })).toBe("readback_invalid");
  expect(m.classifyTerminal({ type: "idle", outcome: "failed", error: { name: "SomethingNew" } })).toBe("readback_invalid");
  expect(m.classifyTerminal({ type: "idle", outcome: "succeeded", error: { name: "X" } })).toBe("readback_invalid");
  expect(m.classifyTerminal({ type: "idle", outcome: "failed" })).toBe("model_failed"); // valid explicit failure
  expect(m.classifyTerminal({ type: "idle", outcome: "failed", error: { name: "RateLimit" } }, ["RateLimit"])).toBe("model_failed");
  expect(m.classifyTerminal({ type: "idle", outcome: "succeeded" })).toBe("succeeded");
  // r1 B6: an explicit null error is an unpinned shape, not an absent error
  expect(m.classifyTerminal({ type: "idle", outcome: "failed", error: null })).toBe("readback_invalid");
  expect(m.classifyTerminal({ type: "idle", outcome: "succeeded", error: null })).toBe("readback_invalid");
  expect(m.classifyTerminal({ type: "idle", outcome: "failed", error: ["RateLimit"] }, ["RateLimit"])).toBe("readback_invalid");
});

test("T3 RED: duplicate completion and late callbacks give one COMPLETE and never a success after a refusal", async () => {
  const m = await own();
  const sent: unknown[] = [];
  const s = m.createSettlement((x) => sent.push(x));
  expect(s.complete(true)).toEqual({ kind: "complete" });
  expect(s.complete(true)).toEqual({ kind: "complete" });
  expect(s.claim("model_failed", true)).toEqual({ kind: "complete" });
  expect(sent).toHaveLength(1);
  const r = m.createSettlement();
  r.claim("deadline", true);
  expect(r.complete(true)).toEqual({ kind: "refused", code: "deadline" });
  const unproved = m.createSettlement();
  expect(unproved.complete(false)).toEqual({ kind: "refused", code: "cleanup_blocked" }); // no COMPLETE without closure
});

test("T4 RED (integrated review A, B3): one process-wide four-relay cap; a caller/call/agent reserves once", async () => {
  const m = await own();
  const slots = m.createSlots();
  const key = (i: number, agent = "asi-review-risk") => ({ callerSessionID: `ses_${i}`, callID: `call_${i}`, agent, invocationID: `inv_${i}_${agent}` });
  const held = [1, 2, 3, 4].map((i) => slots.reserve(key(i, i % 2 === 0 ? "asi-review-refuter" : "asi-review-risk")));
  expect(held.every((r) => typeof r === "function")).toBe(true);
  expect(slots.reserve(key(5, "asi-review-readability"))).toBeUndefined(); // the cap is per process, not per agent
  expect([...slots.live()].sort()).toEqual(["inv_1_asi-review-risk", "inv_2_asi-review-refuter", "inv_3_asi-review-risk", "inv_4_asi-review-refuter"]);
  held[0]!(); held[0]!(); // one-shot release
  expect(slots.live().has("inv_1_asi-review-risk")).toBe(false);
  expect(slots.reserve(key(2, "asi-review-refuter"))).toBeUndefined(); // the same caller/call/agent is reserved once
  expect(typeof slots.reserve(key(5))).toBe("function");
  expect(slots.reserve(key(6))).toBeUndefined();
  expect(typeof m.PROCESS_SLOTS.reserve).toBe("function");
});

test("T5 RED: no canary reaches a refusal message; every code has a fixed message; detail is dropped", async () => {
  const c = await client();
  const outcome = { cause: "transport" as const, detail: `connect ${CANARY} /home/x/.secret` };
  expect(JSON.stringify(outcome)).toContain(CANARY); // detector positive
  const r = c.refusalFor(outcome, "authenticated");
  expect(r).toEqual({ code: "reviewer_unavailable", message: c.refusalMessage("reviewer_unavailable") });
  // Q178 S1: exactly one closed member is added, with its fixed content-free message.
  expect([...c.Q178_REFUSAL_CODES]).toEqual([
    "local_reviewer_refused", "permission_denied", "capability", "auth", "reviewer_unavailable",
    "model_failed", "readback_invalid", "deadline", "aborted", "cleanup_blocked", "reviewer_relay_frame_refused",
  ]);
  expect(c.refusalMessage("reviewer_relay_frame_refused")).toBe("Q178 reviewer: the relay frame was refused.");
  // The new message takes part in the existing regex and canary checks below.
  for (const code of c.Q178_REFUSAL_CODES) {
    const msg = c.refusalMessage(code);
    expect(msg).toMatch(/^Q178 reviewer: [a-z ;]+\.$/);
    expect(msg).not.toContain(CANARY);
  }
});

test("T6 RED: parent abort wins over a late terminal result; never model_failed", async () => {
  const m = await own();
  const s = m.createSettlement();
  s.claim("aborted", true);
  expect(s.claim(m.classifyTerminal({ type: "idle", outcome: "failed" }) as never, true)).toEqual({ kind: "refused", code: "aborted" });
});

test("T8 RED (r1 B4): a cause latched before cleanup is kept; the settlement waits for the closure result", async () => {
  const m = await own();
  let io = 0;
  const a = m.createSettlement(() => { io += 1; });
  expect(a.latch("deadline")).toBe("deadline");
  expect(a.latch("aborted")).toBe("deadline");
  expect(a.current()).toBeUndefined(); // nothing final while cleanup runs
  expect(io).toBe(0);
  expect(a.settle(true)).toEqual({ kind: "refused", code: "deadline" }); // closure proved later: the first cause
  expect(a.complete(true)).toEqual({ kind: "refused", code: "deadline" });
  expect(io).toBe(1);
  const b = m.createSettlement();
  b.latch("reviewer_unavailable");
  expect(b.settle(false)).toEqual({ kind: "refused", code: "cleanup_blocked", diagnostic: "reviewer_unavailable" });
  expect(b.latch("aborted")).toBe("reviewer_unavailable");
});

test("T7 RED: a provider crash maps to reviewer_unavailable; unproved closure keeps it as the diagnostic of cleanup_blocked", async () => {
  const c = await client();
  const m = await own();
  expect(c.refusalCodeFor("transport", "authenticated")).toBe("reviewer_unavailable");
  expect(m.createSettlement().claim("reviewer_unavailable", true)).toEqual({ kind: "refused", code: "reviewer_unavailable" });
  expect(m.createSettlement().claim("reviewer_unavailable", false)).toEqual({ kind: "refused", code: "cleanup_blocked", diagnostic: "reviewer_unavailable" });
});

test("§3 RED: the cause → code mapping is total and pins the judgement calls", async () => {
  const c = await client();
  const expected: Record<string, string> = {
    "anchor-hash": "capability", "record-digest": "capability", "record-measured-mismatch": "capability", "record-changed": "capability",
    "version-mismatch": "capability", "origin-unpinned": "capability", "anchor-shape": "readback_invalid", "record-bytes": "readback_invalid",
    "record-shape": "readback_invalid", "record-absent": "readback_invalid", "record-unsafe": "readback_invalid", "stream-overflow": "readback_invalid",
    "seed-unsafe": "auth", "anonymous-accepted": "auth", "anonymous-other": "auth", "authenticated-401": "auth", "authenticated-403": "auth",
    transport: "reviewer_unavailable", deadline: "deadline",
  };
  for (const [cause, code] of Object.entries(expected)) expect({ cause, code: c.refusalCodeFor(cause as never, "probe") }).toEqual({ cause, code });
  expect(c.refusalCodeFor("redirect-refused", "probe")).toBe("auth");
  expect(c.refusalCodeFor("redirect-refused", "authenticated")).toBe("capability");
});
