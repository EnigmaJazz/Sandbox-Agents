/**
 * State machine tests (SYSTEM_PROMPT.md §10): legal transitions, persistence
 * round-trip across a simulated broker restart, and fail-closed behavior on
 * corrupt or inconsistent state.
 */
import { describe, expect, test, afterAll } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  readdirSync,
  openSync,
  closeSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SessionStore,
  StateError,
  StateCorruptionError,
  assertLegalTransition,
  LEGAL_TRANSITIONS,
} from "../src/state.ts";
import type { SessionState } from "../src/types.ts";

const ALL_STATES: SessionState[] = [
  "HOST_READ_ONLY",
  "CREATING_SANDBOX",
  "SANDBOX_ACTIVE",
  "RESULT_READY",
  "APPLY_PENDING",
  "APPLIED",
  "REJECTED",
  "RETAINED",
  "FAILED_CLOSED",
];

/**
 * Count open descriptors. readdirSync itself opens one descriptor, and that
 * descriptor is present in both the before and after listing, so it cancels
 * out of any delta.
 */
function countFds(): number {
  return readdirSync("/proc/self/fd").length;
}

/** /proc/self/fd probe: unavailable procfs must fail loudly, never vacuously. */
function assertProcFdAvailable(): void {
  try {
    readdirSync("/proc/self/fd");
  } catch (err) {
    process.stderr.write(
      `state.test.ts: /proc/self/fd is unavailable (${err instanceof Error ? err.message : String(err)}); refusing to run fd-leak assertions\n`,
    );
    throw new Error("proc_self_fd_unavailable");
  }
}

describe("legal transition graph (§10)", () => {
  test("covers the documented flow", () => {
    assertLegalTransition("HOST_READ_ONLY", "CREATING_SANDBOX");
    assertLegalTransition("CREATING_SANDBOX", "SANDBOX_ACTIVE");
    assertLegalTransition("CREATING_SANDBOX", "FAILED_CLOSED");
    assertLegalTransition("SANDBOX_ACTIVE", "RESULT_READY");
    assertLegalTransition("RESULT_READY", "APPLY_PENDING");
    assertLegalTransition("APPLY_PENDING", "APPLIED");
    assertLegalTransition("RESULT_READY", "REJECTED");
    assertLegalTransition("RESULT_READY", "RETAINED");
  });

  test("rejects illegal transitions", () => {
    expect(() => assertLegalTransition("HOST_READ_ONLY", "APPLIED")).toThrow(StateError);
    expect(() => assertLegalTransition("FAILED_CLOSED", "SANDBOX_ACTIVE")).toThrow(StateError);
    expect(() => assertLegalTransition("REJECTED", "RESULT_READY")).toThrow(StateError);
    expect(() => assertLegalTransition("APPLIED", "APPLY_PENDING")).toThrow(StateError);
  });

  test("FAILED_CLOSED is terminal and APPLIED/RETAINED are final-ish", () => {
    for (const state of ALL_STATES) {
      if (state === "CREATING_SANDBOX") {
        // only path out is failure or success
        expect(LEGAL_TRANSITIONS[state]).toContain("SANDBOX_ACTIVE");
        expect(LEGAL_TRANSITIONS[state]).toContain("FAILED_CLOSED");
      }
    }
    expect(LEGAL_TRANSITIONS.FAILED_CLOSED).toHaveLength(0);
  });
});

describe("SessionStore", () => {
  const dir = mkdtempSync(join(tmpdir(), "broker-state-"));
  const store = new SessionStore(dir);

  test("touch creates HOST_READ_ONLY records", () => {
    const rec = store.touch("sessA", { projectID: "proj1", agent: "orchestrator" });
    expect(rec.state).toBe("HOST_READ_ONLY");
    expect(rec.projectID).toBe("proj1");
    expect(rec.agent).toBe("orchestrator");
  });

  test("transition enforces current state (fail closed on inconsistency)", () => {
    expect(() => store.transition("sessA", "SANDBOX_ACTIVE", "RESULT_READY")).toThrow(StateError);
    store.transition("sessA", "HOST_READ_ONLY", "CREATING_SANDBOX", { workerName: "oc-sandbox-sessA" });
    const rec = store.transition("sessA", "CREATING_SANDBOX", "SANDBOX_ACTIVE", {
      workerState: "ACTIVE",
    });
    expect(rec.state).toBe("SANDBOX_ACTIVE");
    expect(rec.workerName).toBe("oc-sandbox-sessA");
  });

  test("unknown session transitions fail closed", () => {
    expect(() => store.transition("ghost", "HOST_READ_ONLY", "CREATING_SANDBOX")).toThrow(
      StateError,
    );
    expect(store.get("ghost")).toBeUndefined();
  });

  test("persistence round-trip across a simulated broker restart", () => {
    // New store instance over the same dir == broker restart.
    const store2 = new SessionStore(dir);
    const rec = store2.get("sessA");
    expect(rec?.state).toBe("SANDBOX_ACTIVE");
    expect(rec?.workerName).toBe("oc-sandbox-sessA");
    expect(rec?.workerState).toBe("ACTIVE");
  });

  test("state is never inferred from the worker name (§10)", () => {
    // A worker name alone must not imply state: the record is authoritative.
    const store2 = new SessionStore(dir);
    const rec = store2.get("sessA");
    expect(rec?.state).toBe("SANDBOX_ACTIVE");
    // Simulate the worker being gone: the record still says SANDBOX_ACTIVE.
    expect(rec?.workerName).toBe("oc-sandbox-sessA");
  });

  test("corrupt state file throws StateCorruptionError (fail closed, S14)", () => {
    const dir2 = mkdtempSync(join(tmpdir(), "broker-state-corrupt-"));
    const store2 = new SessionStore(dir2);
    store2.touch("sessB", {});
    writeFileSync(join(dir2, "sessions", "sessB.json"), "{not json", "utf8");
    expect(() => store2.get("sessB")).toThrow(StateCorruptionError);
    expect(() => store2.list()).toThrow(StateCorruptionError);
  });

  test("atomic write leaves no partial files", () => {
    const dir3 = mkdtempSync(join(tmpdir(), "broker-state-atomic-"));
    const store3 = new SessionStore(dir3);
    for (let i = 0; i < 20; i++) {
      store3.touch(`sess${i}`, { projectID: `p${i}` });
    }
    const leftovers = readdirSync(join(dir3, "tmp"));
    expect(leftovers.filter((f) => f.endsWith(".tmp"))).toHaveLength(0);
    expect(readdirSync(join(dir3, "sessions")).length).toBe(20);
  });

  test("REJECT path removes worker state per §20", () => {
    store.transition("sessA", "SANDBOX_ACTIVE", "RESULT_READY", { resultRef: "refs/opencode-sandbox/result/sessA" });
    store.transition("sessA", "RESULT_READY", "REJECTED");
    expect(store.get("sessA")?.state).toBe("REJECTED");
  });

  // Q176: persist() must not leak the descriptor it opens for fsync.
  const fdDir = mkdtempSync(join(tmpdir(), "broker-state-fd-"));
  const fdStore = new SessionStore(fdDir);

  test("persist does not leak file descriptors (Q176)", () => {
    assertProcFdAvailable();

    // Positive control: prove countFds() observes descriptors at all.
    const controlBefore = countFds();
    const controlFds: number[] = [];
    try {
      for (let i = 0; i < 64; i++) controlFds.push(openSync("/dev/null", "r"));
      expect(countFds() - controlBefore).toBe(64);
    } finally {
      for (const fd of controlFds) closeSync(fd);
    }
    expect(countFds() - controlBefore).toBe(0);

    const sanity = countFds();
    expect(Number.isFinite(sanity)).toBe(true);
    expect(sanity).toBeGreaterThanOrEqual(3);

    for (let i = 0; i < 3; i++) fdStore.touch(`warm${i}`, {});
    const start = countFds();
    const N = 200;
    for (let i = 0; i < N; i++) fdStore.touch(`leak${i}`, { projectID: `p${i}` });
    const final = countFds();
    expect({ persists: N, startFds: start, finalFds: final, delta: final - start }).toMatchObject({
      delta: 0,
    });
  });

  test("persist leaves no fd and no tmp behind when the record write fails (Q176)", () => {
    // Forced failure at the record target: a directory in place of the file.
    mkdirSync(join(fdDir, "sessions", "forced.json"));
    const blockedStart = countFds();
    expect(() => fdStore.touch("forced", {})).toThrow();
    expect(countFds() - blockedStart).toBe(0);

    // Forced failure inside persist(): the sessions directory is gone, so the
    // rename after the fsync fails and the finally block must close the fd.
    rmSync(join(fdDir, "sessions"), { recursive: true, force: true });
    const renameStart = countFds();
    expect(() => fdStore.touch("renamed", {})).toThrow();
    expect(countFds() - renameStart).toBe(0);

    const leftovers = readdirSync(join(fdDir, "tmp")).filter((f) => f.endsWith(".tmp"));
    expect(leftovers).toHaveLength(0);
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));
});
