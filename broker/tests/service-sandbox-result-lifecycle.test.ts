/**
 * q152 T2 — REAL lifecycle regression for the pinned result pair.
 *
 * Unlike the stub-spawn suite, this file drives the real SessionStore, a real
 * temporary git repository, the real host spawn boundary, and the real
 * ensureWorker / prepareResult / keepResult / destroyWorker / sandboxResult
 * handlers. ONLY the Msb adapter is stubbed: it runs each worker argv against a
 * real worker-side git repository so the export, the export proof and the
 * rehydration are the production code paths.
 *
 * The scenario: a result is exported over baseline B, the worker is released,
 * a reactivation repoints the mutable baseline ref to B' (host worktree changed
 * since the export), and the read must still show the EXPORTED pair B->C.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { guestProcessReply } from "./helpers/guest-processes.ts";
import { bundlePathFor } from "../src/gitops.ts";
import {
  buildDestroyWorkerOp,
  buildDiscardResultOp,
  buildEnsureWorkerOp,
  buildKeepResultOp,
  buildPrepareResultOp,
  buildSandboxResultOp,
  type OpContext,
} from "../src/service.ts";
import { SessionStore, StateError } from "../src/state.ts";
import type { BrokerRequestEnvelope, SessionRecord } from "../src/types.ts";

/** A record that deliberately carries no pinned snapshot identity (legacy). */
type LegacyRecord = SessionRecord & { snapshotIdentity?: { commit: string } };

const ORCHESTRATOR = "gentle-orchestrator";
const WORKER_AGENT = "general";
const ORCH_SESSION = "orch-1";
const WORKER_SESSION = "worker-1";
const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

/** Model the byte cap/flag the real spawn boundary emits. */
function capped(text: string | null, cap: number): { text: string; truncated: boolean } {
  const value = text ?? "";
  if (Buffer.byteLength(value, "utf8") <= cap) return { text: value, truncated: false };
  return {
    text: Buffer.from(value, "utf8").subarray(0, cap).toString("utf8"),
    truncated: true,
  };
}

interface Harness {
  ctx: OpContext;
  store: SessionStore;
  repo: string;
  workerDir: (name: string) => string;
  workerGit: (name: string, args: string[]) => void;
  request: (
    operation: BrokerRequestEnvelope["operation"],
    sessionID: string,
    payload: Record<string, unknown>,
  ) => BrokerRequestEnvelope;
}

function makeHarness(): Harness {
  const root = mkdtempSync(join(tmpdir(), "q152-pair-"));
  roots.push(root);
  const repo = join(root, "repo");
  const stateDir = join(root, "state");
  const workerBase = join(root, "workers");
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.name", "test"]);
  git(repo, ["config", "user.email", "test@local"]);
  writeFileSync(join(repo, "base.txt"), "base\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "base"]);

  const store = new SessionStore(stateDir);
  store.touch(ORCH_SESSION, { agent: ORCHESTRATOR, projectID: "repo" });

  const workerDirs = new Map<string, string>();
  const workerDirFor = (name: string): string => {
    const existing = workerDirs.get(name);
    if (existing) return existing;
    const dir = join(workerBase, name);
    workerDirs.set(name, dir);
    return dir;
  };
  const guestPath = (name: string, guest: string): string => {
    const dir = workerDirFor(name);
    if (guest === "/work") return dir;
    if (guest.startsWith("/work/")) return join(dir, guest.slice("/work/".length));
    return join(dir, guest);
  };

  const spawn: OpContext["git"]["spawn"] = async (argv, options) => {
    const result = spawnSync(argv[0]!, argv.slice(1), {
      cwd: options?.cwd ?? repo,
      encoding: "utf8",
      env: { ...process.env, ...(options?.env ?? {}) },
      maxBuffer: 32 * 1024 * 1024,
    });
    const cap = options?.maxOutputBytes ?? Number.POSITIVE_INFINITY;
    const stdout = capped(result.stdout, cap);
    const stderr = capped(result.stderr, cap);
    return {
      status: result.status ?? 1,
      stdout: stdout.text,
      stderr: stderr.text,
      timedOut: false,
      outputTruncated: stdout.truncated,
      stderrTruncated: stderr.truncated,
    };
  };

  const adapter = {
    workerNameFor: (sessionID: string) => {
      const name = `worker-${sessionID}`;
      workerDirFor(name);
      return name;
    },
    createWorker: async ({ name }: { name: string }) => {
      mkdirSync(workerDirFor(name), { recursive: true });
    },
    copyIn: async (name: string, hostPath: string, guest: string) => {
      copyFileSync(hostPath, guestPath(name, guest));
    },
    copyOut: async (name: string, guest: string, hostPath: string) => {
      mkdirSync(dirname(hostPath), { recursive: true });
      copyFileSync(guestPath(name, guest), hostPath);
    },
    exec: async (
      name: string,
      argv: string[],
      opts?: { cwd?: string; env?: Record<string, string> },
    ) => {
      if (argv[0] === "sync") {
        return { status: 0, stdout: "", stderr: "", timedOut: false };
      }
      const reply = guestProcessReply(argv);
      if (reply) return reply;
      const translated = argv.map((arg) =>
        arg === "/work" || arg.startsWith("/work/") ? guestPath(name, arg) : arg,
      );
      const result = spawnSync(translated[0]!, translated.slice(1), {
        cwd: opts?.cwd ? guestPath(name, opts.cwd) : workerDirFor(name),
        encoding: "utf8",
        env: { ...process.env, ...(opts?.env ?? {}) },
      });
      return {
        status: result.status ?? 1,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
        timedOut: false,
      };
    },
    stop: async () => undefined,
    remove: async (name: string) => {
      rmSync(workerDirFor(name), { recursive: true, force: true });
    },
  };

  const config = defaultConfig({
    stateDir,
    readOnlyAgents: [ORCHESTRATOR],
    projects: [{ id: "repo", path: repo }],
  });

  const ctx = {
    config,
    store,
    adapter,
    budget: { perWorkerCpu: 1, perWorkerMemBytes: 1024 * 1024 * 1024, maxWorkers: 4 },
    resources: {},
    pool: { allocations: [] },
    hostRead: { has: () => false },
    logger: {},
    git: { runnerMode: "real", spawn },
  } as unknown as OpContext;

  const request = (
    operation: BrokerRequestEnvelope["operation"],
    sessionID: string,
    payload: Record<string, unknown>,
  ): BrokerRequestEnvelope => ({
    version: 1,
    id: `${operation}-${sessionID}`,
    operation,
    sessionID,
    agent: sessionID === WORKER_SESSION ? WORKER_AGENT : ORCHESTRATOR,
    payload,
  });

  const workerGit = (name: string, args: string[]) => {
    git(workerDirFor(name), args);
  };

  return {
    ctx,
    store,
    repo,
    workerDir: workerDirFor,
    workerGit,
    request,
  };
}

async function ensureWorker(h: Harness): Promise<Record<string, unknown>> {
  return (await buildEnsureWorkerOp(h.ctx)(
    h.request("ensureWorker", WORKER_SESSION, { projectDir: h.repo }),
  )) as Record<string, unknown>;
}

async function readResult(h: Harness) {
  return (await buildSandboxResultOp(h.ctx)(
    h.request("sandboxResult", ORCH_SESSION, {
      projectDir: h.repo,
      sandboxSessionID: WORKER_SESSION,
    }),
  )) as {
    baseline: { ref: string };
    result: { ref: string; commit: string };
    patch: string;
    patchBytes?: number;
    patchTruncated: boolean;
    rawPatchTruncated: boolean;
    changedPaths: { path: string }[];
  };
}

describe("q152 T2 — real lifecycle keeps the exported pair", () => {
  test("T2-R1: a reactivation that repoints the baseline ref still reads the exported B->C", async () => {
    const h = makeHarness();
    const created = await ensureWorker(h);
    const workerName = created.worker as string;
    const baselineCommit = (
      h.store.get(WORKER_SESSION) as unknown as {
        snapshotIdentity: { commit: string };
      }
    ).snapshotIdentity.commit;

    // Worker edit -> C, exported over B along with the pinned pair.
    writeFileSync(join(h.workerDir(workerName), "worker-only.txt"), "worker line\n");
    await buildPrepareResultOp(h.ctx)(
      h.request("prepareResult", WORKER_SESSION, {}),
    );

    const exported = h.store.get(WORKER_SESSION)!;
    expect(exported.state).toBe("RESULT_READY");
    expect(exported.resultBaseline).toBe(baselineCommit);

    const first = await readResult(h);
    expect(first.patch.length).toBeGreaterThan(0);
    expect(first.patch).toContain("worker-only.txt");
    expect(first.patch).toContain("+worker line");
    expect(first.baseline.ref).toBe(baselineCommit);
    expect(first.rawPatchTruncated).toBe(false);
    expect(first.patchBytes).toBeGreaterThan(0);

    // Reactivate at the result tip, then release the worker again so the NEXT
    // ensureWorker takes the creation path (the only one that re-snapshots).
    await ensureWorker(h);
    expect(h.store.get(WORKER_SESSION)!.state).toBe("SANDBOX_ACTIVE");
    await buildDestroyWorkerOp(h.ctx)(
      h.request("destroyWorker", WORKER_SESSION, {}),
    );
    expect(h.store.get(WORKER_SESSION)!.workerState).toBe("DESTROYED");

    // Host divergence BETWEEN the export and the repointing reactivation: a
    // line absent from both B and C, so the current tree diffs B'->C and can
    // never equal the exported pair.
    writeFileSync(join(h.repo, "host-only.txt"), "host line\n");

    await ensureWorker(h);
    const repointed = h.store.get(WORKER_SESSION)!;
    expect(repointed.state).toBe("SANDBOX_ACTIVE");
    // The mutable ref name still resolves to the NEW snapshot; the pinned
    // export baseline must keep pointing at B.
    const newSnapshot = (
      repointed as unknown as { snapshotIdentity: { commit: string } }
    ).snapshotIdentity.commit;
    expect(newSnapshot).not.toBe(baselineCommit);

    const second = await readResult(h);
    expect(second.patch).toBe(first.patch);
    expect(second.patchBytes).toBe(first.patchBytes);
    expect(second.patch.length).toBeGreaterThan(0);
    expect(second.patch).toContain("+worker line");
    expect(second.patch).not.toContain("host-only.txt");
    expect(second.baseline.ref).toBe(baselineCommit);
    // Never C->C: the result commit is still the exported one.
    expect(second.result.commit).toBe(first.result.commit);
  }, 120_000);

  test("T2-R2: the post-reactivation read names the ORIGINAL baseline and a C-only line", async () => {
    const h = makeHarness();
    const created = await ensureWorker(h);
    const workerName = created.worker as string;
    const baselineCommit = (
      h.store.get(WORKER_SESSION) as unknown as {
        snapshotIdentity: { commit: string };
      }
    ).snapshotIdentity.commit;
    writeFileSync(join(h.workerDir(workerName), "c-only.txt"), "only in C\n");
    await buildPrepareResultOp(h.ctx)(h.request("prepareResult", WORKER_SESSION, {}));
    const resultCommit = git(h.repo, [
      "rev-parse",
      "--verify",
      "refs/opencode-sandbox/result/worker-1^{commit}",
    ]);

    await ensureWorker(h);
    await buildDestroyWorkerOp(h.ctx)(h.request("destroyWorker", WORKER_SESSION, {}));
    writeFileSync(join(h.repo, "host-only.txt"), "host line\n");
    await ensureWorker(h);

    const read = await readResult(h);
    // The ORIGINAL baseline identity, never the repointed snapshot B'.
    expect(read.baseline.ref).toBe(baselineCommit);
    expect(read.result.commit).toBe(resultCommit);
    // Only the C-side line is in the diff; the host-only divergence is not.
    expect(read.changedPaths.map((change) => change.path)).toEqual(["c-only.txt"]);
    expect(read.patch).toContain("+only in C");
    expect(read.patch).not.toContain("host-only.txt");
    // Never C->C: the exported diff is non-empty.
    expect(read.patch.length).toBeGreaterThan(0);
  }, 120_000);

  test("T4-R1: a rehydrated legacy export is PINNED to its baseline, and refused when the baseline cannot resolve", async () => {
    // --- pinned path -------------------------------------------------------
    // A LEGACY record: a RESULT_READY export with no pinned field and no
    // snapshot identity (pre-T2 export). Rehydrating it must not re-snapshot,
    // so the identity stays absent and the export has no attested commit: the
    // only remaining source is the record's own baseline ref.
    const h = makeHarness();
    const created = await ensureWorker(h);
    const workerName = created.worker as string;
    writeFileSync(join(h.workerDir(workerName), "legacy-a.txt"), "legacy a\n");
    await buildPrepareResultOp(h.ctx)(h.request("prepareResult", WORKER_SESSION, {}));
    const exported = h.store.get(WORKER_SESSION)!;
    expect(exported.state).toBe("RESULT_READY");
    expect(exported.workerState).toBe("DESTROYED");

    h.store.touch(WORKER_SESSION, {
      resultBaseline: undefined,
      snapshotIdentity: undefined,
    } as Partial<SessionRecord>);
    expect((h.store.get(WORKER_SESSION) as LegacyRecord).snapshotIdentity).toBeUndefined();

    // Rehydrate via the released-result path (no re-snapshot).
    await ensureWorker(h);
    const rehydrated = h.store.get(WORKER_SESSION)!;
    expect(rehydrated.state).toBe("SANDBOX_ACTIVE");
    // GUARD: the rehydration preserved the absence; a re-snapshot here would
    // re-introduce the identity and the scenario could not be RED.
    expect((rehydrated as LegacyRecord).snapshotIdentity).toBeUndefined();
    const resolvedBaseline = git(h.repo, [
      "rev-parse",
      "--verify",
      `${rehydrated.baselineRef!}^{commit}`,
    ]);
    expect(resolvedBaseline).toMatch(/^[0-9a-f]{40}$/);

    // Edit in the worker, then export through keepResult.
    writeFileSync(join(h.workerDir(workerName), "legacy-b.txt"), "legacy b\n");
    await buildKeepResultOp(h.ctx)(
      h.request("keepResult", WORKER_SESSION, { confirm: "KEEP" }),
    );

    const kept = h.store.get(WORKER_SESSION)!;
    expect(kept.state).toBe("RETAINED");
    expect(kept.resultRef).toBe("refs/opencode-sandbox/result/worker-1");
    // RED before the T4 fix: an unpinned fresh export leaves this `undefined`.
    expect(kept.resultBaseline).toMatch(/^[0-9a-f]{40}$/);
    expect(kept.resultBaseline).toBe(resolvedBaseline);

    // The read diffs the PINNED pair, not whatever the mutable ref names now.
    const read = await readResult(h);
    expect(read.baseline.ref).toBe(resolvedBaseline);
    expect(read.result.ref).toBe(kept.resultRef!);
    expect(read.patch).toContain("+legacy b");
    expect(read.patchBytes).toBeGreaterThan(0);

    // --- refusal control ---------------------------------------------------
    // The same fresh-export path with a baseline that CANNOT resolve must
    // refuse, publish no new result, and leave the record where it was.
    const r = makeHarness();
    const refusalCreated = await ensureWorker(r);
    const refusalWorker = refusalCreated.worker as string;
    const before = r.store.get(WORKER_SESSION)!;
    expect(before.resultRef).toBeUndefined();
    r.store.touch(WORKER_SESSION, { snapshotIdentity: undefined } as Partial<SessionRecord>);
    // Remove the baseline ref the record names: no source can pin the export.
    git(r.repo, ["update-ref", "-d", before.baselineRef!]);
    writeFileSync(join(r.workerDir(refusalWorker), "refused.txt"), "refused\n");

    const failure = await buildKeepResultOp(r.ctx)(
      r.request("keepResult", WORKER_SESSION, { confirm: "KEEP" }),
    ).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(failure).toBeInstanceOf(StateError);
    expect((failure as Error).message).toContain("refusing to publish an unpinned result");

    const after = r.store.get(WORKER_SESSION)!;
    expect(after.state).toBe("SANDBOX_ACTIVE");
    // No new result ref was published, and nothing was pinned.
    expect(after.resultRef).toBeUndefined();
    expect(after.resultBaseline).toBeUndefined();
    // T5-R1: the refusal runs BEFORE the export, so the Git result ref was
    // never created. `git rev-parse --verify` must fail for it.
    const resultRefProbe = spawnSync(
      "git",
      ["rev-parse", "--verify", "refs/opencode-sandbox/result/worker-1"],
      { cwd: r.repo, encoding: "utf8" },
    );
    expect(resultRefProbe.status).not.toBe(0);
    // The worker is unchanged too: still the same live identity.
    expect(after.workerName).toBe(before.workerName);
    expect(after.workerState).toBe("ACTIVE");
  }, 120_000);

  test("T5-R2: a RESULT_READY record with a live worker re-exports through prepareResult with the pinned baseline", async () => {
    const h = makeHarness();
    const created = await ensureWorker(h);
    const workerName = created.worker as string;
    const baselineCommit = (
      h.store.get(WORKER_SESSION) as unknown as {
        snapshotIdentity: { commit: string };
      }
    ).snapshotIdentity.commit;

    // Simulate an earlier export that kept its worker: a RESULT_READY record
    // that still names a live worker. prepareResult must re-export it in place.
    h.store.transition(WORKER_SESSION, "SANDBOX_ACTIVE", "RESULT_READY", {
      resultRef: "refs/opencode-sandbox/result/worker-1",
    });
    const before = h.store.get(WORKER_SESSION)!;
    expect(before.state).toBe("RESULT_READY");
    expect(before.workerState).toBe("ACTIVE");
    expect(before.resultBaseline).toBeUndefined();
    const resolvedBaseline = git(h.repo, [
      "rev-parse",
      "--verify",
      `${before.baselineRef!}^{commit}`,
    ]);
    expect(resolvedBaseline).toBe(baselineCommit);

    writeFileSync(join(h.workerDir(workerName), "reexport.txt"), "re-exported line\n");
    const result = (await buildPrepareResultOp(h.ctx)(
      h.request("prepareResult", WORKER_SESSION, {}),
    )) as { resultRef: string; state: string; imported: boolean };
    expect(result.imported).toBe(true);
    expect(result.resultRef).toBe("refs/opencode-sandbox/result/worker-1");

    const after = h.store.get(WORKER_SESSION)!;
    expect(after.state).toBe("RESULT_READY");
    // RED before the T5 fix: the RESULT_READY re-export never persisted the
    // pin, so this stays `undefined` and the read falls back to the mutable ref.
    expect(after.resultBaseline).toMatch(/^[0-9a-f]{40}$/);
    expect(after.resultBaseline).toBe(resolvedBaseline);
    expect(after.resultRef).toBe("refs/opencode-sandbox/result/worker-1");
    // The result is host-side now, so the transient worker is released.
    expect(after.workerState).toBe("DESTROYED");

    // Move the mutable baseline ref to a different host commit: the read must
    // diff the PINNED pair, never the repointed range.
    writeFileSync(join(h.repo, "host-only.txt"), "host line\n");
    git(h.repo, ["add", "-A"]);
    git(h.repo, ["commit", "-q", "-m", "host divergence"]);
    const repointed = git(h.repo, ["rev-parse", "HEAD"]);
    expect(repointed).not.toBe(resolvedBaseline);
    git(h.repo, ["update-ref", before.baselineRef!, repointed]);

    const read = await readResult(h);
    expect(read.baseline.ref).toBe(resolvedBaseline);
    expect(read.patch).toContain("+re-exported line");
    expect(read.patch).not.toContain("host-only.txt");
    expect(read.patch.length).toBeGreaterThan(0);
  }, 120_000);

  test("T2-R4: keepResultOp pins the same export-time baseline", async () => {
    const h = makeHarness();
    const created = await ensureWorker(h);
    const workerName = created.worker as string;
    const baselineCommit = (
      h.store.get(WORKER_SESSION) as unknown as {
        snapshotIdentity: { commit: string };
      }
    ).snapshotIdentity.commit;
    writeFileSync(join(h.workerDir(workerName), "kept.txt"), "kept line\n");

    await buildKeepResultOp(h.ctx)(
      h.request("keepResult", WORKER_SESSION, { confirm: "KEEP" }),
    );

    const record = h.store.get(WORKER_SESSION)!;
    expect(record.state).toBe("RETAINED");
    expect(record.resultBaseline).toBe(baselineCommit);
    expect(record.resultRef).toBe("refs/opencode-sandbox/result/worker-1");
    const exported = git(h.repo, ["rev-parse", "--verify", `${record.resultRef}^{commit}`]);
    expect(exported).toMatch(/^[0-9a-f]{40}$/);

    const read = await readResult(h);
    expect(read.baseline.ref).toBe(baselineCommit);
    expect(read.patch).toContain("kept.txt");
    // The bundle may have been GC'd by the durable export; the read never
    // depends on it.
    expect(bundlePathFor((h.ctx.config as { stateDir: string }).stateDir, WORKER_SESSION)).toContain(
      "worker-1.bundle",
    );
  }, 120_000);
});

describe("Tier 3 item 5 — discard of an active session", () => {
  const REF = "refs/opencode-sandbox/result/worker-1";
  const refExists = (cwd: string) =>
    spawnSync("git", ["rev-parse", "--verify", "--quiet", REF], { cwd }).status === 0;
  const discard = (h: Harness) =>
    buildDiscardResultOp(h.ctx)(h.request("discardResult", WORKER_SESSION, { confirm: "REJECT" }));

  /** Production spawns a git call without a cwd in the broker's own repository. */
  function brokerCwdElsewhere(h: Harness): string[][] {
    const other = mkdtempSync(join(tmpdir(), "discard-broker-cwd-"));
    roots.push(other);
    git(other, ["init", "-q"]);
    const spawn = h.ctx.git.spawn;
    const calls: string[][] = [];
    h.ctx.git.spawn = async (argv, options) => {
      calls.push(argv);
      return spawn(argv, { ...options, cwd: options?.cwd ?? other } as typeof options);
    };
    return calls;
  }

  test("exports, then removes the worker and the result ref, and leaves the host unchanged", async () => {
    const h = makeHarness();
    const calls = brokerCwdElsewhere(h);
    const worker = (await ensureWorker(h)).worker as string;
    writeFileSync(join(h.workerDir(worker), "unwanted.txt"), "unwanted\n");

    expect(await discard(h)).toEqual({ state: "REJECTED" });

    // The export really ran: the result was published before it was deleted.
    const published = calls.findIndex((c) => c[1] === "update-ref" && c[2] === REF);
    const deleted = calls.findIndex((c) => c[1] === "update-ref" && c[2] === "-d" && c[3] === REF);
    expect(published).toBeGreaterThanOrEqual(0);
    expect(deleted).toBeGreaterThan(published);
    expect(refExists(h.repo)).toBe(false);
    const after = h.store.get(WORKER_SESSION)!;
    expect(after.state).toBe("REJECTED");
    expect(after.workerName).toBeUndefined();
    expect(after.workerState).toBe("DESTROYED");
    expect(existsSync(h.workerDir(worker))).toBe(false);
    expect(git(h.repo, ["status", "--porcelain"])).toBe("");
  }, 120_000);

  test("a prepared result is deleted from the project repository, not from the broker's cwd", async () => {
    const h = makeHarness();
    brokerCwdElsewhere(h);
    const worker = (await ensureWorker(h)).worker as string;
    writeFileSync(join(h.workerDir(worker), "unwanted.txt"), "unwanted\n");
    await buildPrepareResultOp(h.ctx)(h.request("prepareResult", WORKER_SESSION, {}));
    expect(refExists(h.repo)).toBe(true);

    expect(await discard(h)).toEqual({ state: "REJECTED" });
    expect(refExists(h.repo)).toBe(false);
  }, 120_000);

  test("a failed export keeps the worker, its files and the active state", async () => {
    const h = makeHarness();
    const worker = (await ensureWorker(h)).worker as string;
    writeFileSync(join(h.workerDir(worker), "keep-me.txt"), "keep\n");
    writeFileSync(join(h.workerDir(worker), ".git", "index.lock"), "");

    await expect(discard(h)).rejects.toThrow(/export before the removal failed .*worker retained.*recovery\.md section 10/s);

    const after = h.store.get(WORKER_SESSION)!;
    expect(after.state).toBe("SANDBOX_ACTIVE");
    expect(after.workerName).toBe(worker);
    expect(after.workerState).toBe("ACTIVE");
    expect(existsSync(join(h.workerDir(worker), "keep-me.txt"))).toBe(true);
    expect(refExists(h.repo)).toBe(false);
  }, 120_000);

  test("a failed removal after the export keeps the result, and a second discard completes", async () => {
    const h = makeHarness();
    const worker = (await ensureWorker(h)).worker as string;
    writeFileSync(join(h.workerDir(worker), "work.txt"), "work\n");
    const remove = h.ctx.adapter.remove;
    h.ctx.adapter.remove = async () => {
      throw new Error("msb remove failed");
    };
    await expect(discard(h)).rejects.toThrow(/worker removal refused/);
    expect(h.store.get(WORKER_SESSION)!.state).toBe("RESULT_READY");
    expect(h.store.get(WORKER_SESSION)!.workerName).toBe(worker);
    expect(refExists(h.repo)).toBe(true);

    h.ctx.adapter.remove = remove;
    expect(await discard(h)).toEqual({ state: "REJECTED" });
    expect(refExists(h.repo)).toBe(false);
  }, 120_000);

  test("an active session without a live worker, or with an unregistered project, refuses with nothing changed", async () => {
    const h = makeHarness();
    const worker = (await ensureWorker(h)).worker as string;
    h.store.touch(WORKER_SESSION, { workerState: "DESTROYED" });
    const gone = h.store.get(WORKER_SESSION)!;
    await expect(discard(h)).rejects.toThrow(/re-ensure before use/);
    expect(h.store.get(WORKER_SESSION)).toEqual(gone);

    h.store.touch(WORKER_SESSION, { workerState: "ACTIVE", projectID: "removed-project" });
    const unregistered = h.store.get(WORKER_SESSION)!;
    await expect(discard(h)).rejects.toThrow(/not in allowlist/);
    expect(h.store.get(WORKER_SESSION)).toEqual(unregistered);
    expect(existsSync(h.workerDir(worker))).toBe(true);
  }, 120_000);

  test("a project directory that is no longer a git repository refuses with nothing changed", async () => {
    const h = makeHarness();
    const worker = (await ensureWorker(h)).worker as string;
    writeFileSync(join(h.workerDir(worker), "work.txt"), "work\n");
    await buildPrepareResultOp(h.ctx)(h.request("prepareResult", WORKER_SESSION, {}));
    // The directory stays, inside a parent repository that git would find instead.
    renameSync(join(h.repo, ".git"), join(h.repo, "moved.git"));
    git(dirname(h.repo), ["init", "-q"]);
    const before = h.store.get(WORKER_SESSION)!;

    await expect(discard(h)).rejects.toThrow(/project is not a git repository/);
    expect(h.store.get(WORKER_SESSION)).toEqual(before);
    renameSync(join(h.repo, "moved.git"), join(h.repo, ".git"));
    expect(refExists(h.repo)).toBe(true);
  }, 120_000);

  test("a discarded chain session never registers its work as a stage", async () => {
    const h = makeHarness();
    const worker = (await ensureWorker(h)).worker as string;
    writeFileSync(join(h.workerDir(worker), "work.txt"), "work\n");
    // Registration would load this chain; it does not exist, so it would throw.
    h.store.touch(WORKER_SESSION, {
      chain: { id: "c000000000000", n: 1, baseline: "a".repeat(40) },
    } as Partial<SessionRecord>);
    expect(await discard(h)).toEqual({ state: "REJECTED" });
  }, 120_000);
});
