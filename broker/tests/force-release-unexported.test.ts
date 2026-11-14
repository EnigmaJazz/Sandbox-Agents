/**
 * Q145: owner-consented release of a worker whose result is exported but whose
 * /work cannot be proven clean (nested clones export only as gitlinks).
 *
 * `inspectUnexported` reports, from inside the VM, what a forced release would
 * lose and binds it to a digest; `forceReleaseUnexported` re-probes under the
 * lifecycle claim and releases the worker only when the digest still matches.
 * The result ref is always kept, the session state is unchanged, and every
 * probe error, timeout, truncation or cap overflow refuses. The D3/F3 paths
 * (`destroyWorker`, `discardResult`) are unchanged and still refuse.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import {
  UNEXPORTED_FINGERPRINT_SCRIPT,
  UNEXPORTED_REMAINING_SCRIPT,
  buildDestroyWorkerOp,
  buildForceReleaseUnexportedOp,
  buildInspectUnexportedOp,
  type OpContext,
} from "../src/service.ts";
import { classifyOperation, decide, ROLES } from "../src/role-policy.ts";
import { StateError } from "../src/state.ts";
import { ValidationError } from "../src/validation.ts";
import { OPERATIONS, type BrokerRequestEnvelope, type SessionRecord } from "../src/types.ts";
import { escapeForTerminal, formatUnexportedReport, type UnexportedReportView } from "../../cli/unexported-report.ts";

const GiB = 1024 * 1024 * 1024;
const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const NESTED = "d".repeat(40);
const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(tag: string): string {
  const d = mkdtempSync(join(tmpdir(), `broker-q145-${tag}-`));
  dirs.push(d);
  return d;
}

interface SpawnLike {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  outputTruncated?: boolean;
  stderrTruncated?: boolean;
}

interface Nested {
  status: string;
  refs: string;
  log: string;
}

/** The VM as the probes see it. Every field is mutable so tests can change it mid-flow. */
interface World {
  head: string;
  exported: string | undefined;
  outer: string;
  lsFiles: string;
  find: string;
  nested: Record<string, Nested>;
  outerRefs: string;
  /** The whole-/work fingerprint the guest script would print. */
  fp: { meta: string; content: string; files: number };
  /** Live worker-user processes the count probe reports, one entry per count call (last repeats). */
  remaining: number[];
  /** Return a result to replace the scripted one for a probe, or "throw". */
  override?: (argv: string[], cwd: string | undefined) => SpawnLike | "throw" | undefined;
}

const ok = (stdout: string): SpawnLike => ({ status: 0, stdout, stderr: "", timedOut: false });
const SHELL_PREFIX = ["/usr/bin/env", "-i", "PATH=/usr/bin:/bin", "/bin/bash", "--noprofile", "--norc", "-c"];
const isBash = (argv: string[]) => argv.length === SHELL_PREFIX.length + 1 && SHELL_PREFIX.every((part, i) => argv[i] === part);
const script = (argv: string[]) => argv[argv.length - 1] ?? "";
const isFingerprint = (argv: string[]) => isBash(argv) && script(argv).includes("sha256sum");
const isQuiesce = (argv: string[]) => isBash(argv) && script(argv).includes("kill -KILL -1");
const isCount = (argv: string[]) => isBash(argv) && script(argv).includes("remaining");

function dirtyWorld(): World {
  return {
    head: HEAD,
    exported: HEAD,
    outer: " m .slicework-a\0?? scratch.txt\0",
    lsFiles: `160000 ${NESTED} 0\t.slicework-a\u0000100644 ${"e".repeat(40)} 0\tREADME.md\0`,
    find: "/work/.slicework-a/.git\0",
    nested: {
      ".slicework-a": {
        status: "## main\n M lib.ts\n?? notes.md\n",
        refs: `refs/heads/main ${NESTED}\n`,
        log: "ddddddd nested work\n",
      },
    },
    outerRefs: `refs/heads/main ${HEAD}\n`,
    fp: { meta: "1".repeat(64), content: "2".repeat(64), files: 42 },
    remaining: [0],
  };
}

function cleanWorld(): World {
  return {
    head: HEAD,
    exported: HEAD,
    outer: "",
    lsFiles: `100644 ${"e".repeat(40)} 0\tREADME.md\0`,
    find: "",
    nested: {},
    outerRefs: `refs/heads/main ${HEAD}\n`,
    fp: { meta: "3".repeat(64), content: "4".repeat(64), files: 7 },
    remaining: [0],
  };
}

function record(partial: Partial<SessionRecord> = {}): SessionRecord {
  const now = new Date().toISOString();
  return {
    sessionID: "s1",
    state: "RESULT_READY",
    projectID: "repo",
    resultRef: "refs/opencode-sandbox/result/s1",
    baselineRef: "refs/opencode-sandbox/baseline/s1",
    workerName: "oc-sandbox-s1",
    workerState: "ACTIVE",
    createdAt: now,
    updatedAt: now,
    ...partial,
  };
}

function harness(world: World, initial: SessionRecord = record()) {
  const records: Record<string, SessionRecord> = { [initial.sessionID]: initial };
  const removed: string[] = [];
  const stopped: string[] = [];
  const execs: Array<{ argv: string[]; cwd?: string }> = [];
  /** Exactly what reached the adapter, before the harness strips --no-optional-locks. */
  const rawExecs: string[][] = [];
  let counts = 0;
  const logs: Array<Record<string, unknown>> = [];
  const store = {
    list: () => Object.values(records),
    get: (id: string) => records[id],
    touch: (id: string, patch: Partial<SessionRecord> = {}) => {
      const next = { ...(records[id] as SessionRecord), ...patch };
      records[id] = next;
      return next;
    },
    transition: (id: string, from: SessionRecord["state"], to: SessionRecord["state"], patch: Partial<SessionRecord> = {}) => {
      const current = records[id] as SessionRecord;
      if (current.state !== from) throw new Error(`state mismatch ${current.state} != ${from}`);
      const next = { ...current, ...patch, state: to };
      records[id] = next;
      return next;
    },
  };
  const scripted = (argv: string[], cwd: string | undefined): SpawnLike => {
    const line = argv.join(" ");
    if (line === "git rev-parse --verify HEAD" && cwd === "/work") return ok(`${world.head}\n`);
    if (argv[1] === "for-each-ref" && cwd === "/work") return ok(world.outerRefs);
    if (isFingerprint(argv)) return ok(`meta ${world.fp.meta}\ncontent ${world.fp.content}\nfiles ${world.fp.files}\n`);
    if (isQuiesce(argv)) return ok("");
    if (isCount(argv)) {
      const n = world.remaining[Math.min(counts, world.remaining.length - 1)] ?? 0;
      counts += 1;
      return ok(`remaining ${n}\n`);
    }
    if (argv[0] === "git" && argv[1] === "status" && cwd === "/work") return ok(world.outer);
    if (argv[0] === "git" && argv[1] === "ls-files" && cwd === "/work") return ok(world.lsFiles);
    if (argv[0] === "find") return ok(world.find);
    const rel = cwd?.startsWith("/work/") ? cwd.slice("/work/".length) : undefined;
    const nested = rel === undefined ? undefined : world.nested[rel];
    if (nested && argv[1] === "status") return ok(nested.status);
    if (nested && argv[1] === "for-each-ref") return ok(nested.refs);
    if (nested && argv[1] === "log") return ok(nested.log);
    return { status: 1, stdout: "", stderr: `unscripted probe: ${line} (${cwd})`, timedOut: false };
  };
  const adapter = {
    stop: async (name: string) => {
      stopped.push(name);
    },
    remove: async (name: string) => {
      removed.push(name);
    },
    removeConfigDir: async () => undefined,
    exec: async (_worker: string, raw: string[], opts: { cwd?: string } = {}) => {
      rawExecs.push(raw);
      const argv = raw[0] === "git" && raw[1] === "--no-optional-locks" ? ["git", ...raw.slice(2)] : raw;
      execs.push({ argv, ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }) });
      const replaced = world.override?.(argv, opts.cwd);
      if (replaced === "throw") throw new Error("msb exec failed");
      return replaced ?? scripted(argv, opts.cwd);
    },
  };
  const spawn = async (argv: string[]) => {
    if (argv.includes("rev-parse") && (argv[argv.length - 1] ?? "").includes("opencode-sandbox/result/")) {
      return world.exported ? ok(`${world.exported}\n`) : { status: 1, stdout: "", stderr: "", timedOut: false };
    }
    return { status: 1, stdout: "", stderr: "", timedOut: false };
  };
  const allocations = [{ cpu: 2, memBytes: 2 * GiB, sessionID: initial.sessionID }];
  const ctx = {
    config: defaultConfig({ stateDir: tempDir("state"), projects: [{ id: "repo", path: tempDir("proj") }] }),
    store,
    adapter,
    budget: {
      perWorkerCpu: 2,
      perWorkerMemBytes: 2 * GiB,
      maxAggregateCpu: 16,
      maxAggregateMemBytes: 16 * GiB,
      maxWorkers: 4,
      hostReservedCpu: 2,
      hostReservedMemBytes: 2 * GiB,
    },
    resources: { cpuCount: 16, totalMemBytes: 32 * GiB },
    pool: { allocations },
    activeLocks: new Map<string, number>(),
    hostRead: { has: () => false, execute: async () => ({}) },
    logger: { log: (entry: Record<string, unknown>) => logs.push(entry) },
    git: { runnerMode: "real", spawn },
  } as unknown as OpContext;
  return { ctx, records, removed, stopped, execs, rawExecs, logs, allocations };
}

function request(operation: string, payload: Record<string, unknown> = {}, sessionID = "s1"): BrokerRequestEnvelope {
  return { version: 1, id: `req-${operation}`, operation, sessionID, payload } as BrokerRequestEnvelope;
}

interface Report {
  lossDigest: string;
  workerHead: string;
  exportedCommit: string;
  outerStatus: string[];
  gitlinks: Array<{ path: string; commit: string }>;
  nestedRepos: Array<{ path: string; status: string; refs: string; recentCommits: string }>;
  outerRefs: string;
  fingerprint: { meta: string; content: string; files: number };
}

const inspect = (h: ReturnType<typeof harness>) =>
  buildInspectUnexportedOp(h.ctx)(request("inspectUnexported")) as Promise<Report>;
const force = (h: ReturnType<typeof harness>, lossDigest: string, confirm = "DESTROY_UNEXPORTED") =>
  buildForceReleaseUnexportedOp(h.ctx)(request("forceReleaseUnexported", { confirm, lossDigest }));

describe("inspectUnexported", () => {
  test("reports outer dirt, gitlinks and each nested repository with a stable digest", async () => {
    const h = harness(dirtyWorld());
    const report = await inspect(h);
    expect(report.workerHead).toBe(HEAD);
    expect(report.exportedCommit).toBe(HEAD);
    expect(report.outerStatus).toEqual([" m .slicework-a", "?? scratch.txt"]);
    expect(report.gitlinks).toEqual([{ path: ".slicework-a", commit: NESTED }]);
    expect(report.nestedRepos).toEqual([
      {
        path: ".slicework-a",
        status: "## main\n M lib.ts\n?? notes.md\n",
        refs: `refs/heads/main ${NESTED}\n`,
        recentCommits: "ddddddd nested work\n",
      },
    ]);
    expect(report.lossDigest).toMatch(/^[0-9a-f]{64}$/);
    expect((await inspect(h)).lossDigest).toBe(report.lossDigest);
    // Read-only: nothing stopped or removed, the record is untouched.
    expect(h.stopped).toEqual([]);
    expect(h.removed).toEqual([]);
    expect(h.records.s1?.workerName).toBe("oc-sandbox-s1");
  });

  test("a clean worker reports nothing to lose, under a different digest", async () => {
    const dirty = await inspect(harness(dirtyWorld()));
    const clean = await inspect(harness(cleanWorld()));
    expect(clean.outerStatus).toEqual([]);
    expect(clean.gitlinks).toEqual([]);
    expect(clean.nestedRepos).toEqual([]);
    expect(clean.lossDigest).not.toBe(dirty.lossDigest);
  });

  test("an ignored nested clone (no gitlink, clean outer status) is still reported", async () => {
    const world = { ...cleanWorld(), find: "/work/vendor/tool/.git\0", nested: { "vendor/tool": { status: "## main\n", refs: "", log: "" } } };
    const report = await inspect(harness(world));
    expect(report.nestedRepos.map((repo) => repo.path)).toEqual(["vendor/tool"]);
    expect(report.nestedRepos[0]?.recentCommits).toBe("");
  });

  test("RETAINED with a live worker is accepted", async () => {
    const report = await inspect(harness(dirtyWorld(), record({ state: "RETAINED" })));
    expect(report.lossDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  test("each precondition refuses before any probe of /work", async () => {
    const cases: Array<[string, World, SessionRecord, RegExp]> = [
      ["active session", dirtyWorld(), record({ state: "SANDBOX_ACTIVE" }), /RESULT_READY or RETAINED/],
      ["no worker", dirtyWorld(), record({ workerName: undefined }), /no live worker/],
      ["destroyed worker", dirtyWorld(), record({ workerState: "DESTROYED" }), /no live worker/],
      ["failed worker", dirtyWorld(), record({ workerState: "FAILED" }), /no live worker/],
      ["no result ref", dirtyWorld(), record({ resultRef: undefined }), /no durable exported result/],
      ["unresolvable result", { ...dirtyWorld(), exported: undefined }, record(), /no durable exported result/],
    ];
    for (const [name, world, initial, message] of cases) {
      const h = harness(world, initial);
      await expect(inspect(h), name).rejects.toThrow(message);
      expect(h.execs.filter((e) => e.argv[1] === "status"), name).toEqual([]);
    }
  });

  test("a worker HEAD that differs from the exported result refuses", async () => {
    for (const head of [OTHER, "not-a-sha"]) {
      const h = harness({ ...dirtyWorld(), head });
      await expect(inspect(h), head).rejects.toThrow(/worker HEAD does not match the exported result/);
    }
  });

  test("every probe failure, timeout, truncation or unsafe path fails closed", async () => {
    const isOuterStatus = (argv: string[], cwd?: string) => argv[1] === "status" && cwd === "/work";
    const isNestedRefs = (argv: string[]) => argv[1] === "for-each-ref";
    const cases: Array<[string, Partial<World>, RegExp]> = [
      ["outer status exit", { override: (a, c) => (isOuterStatus(a, c) ? { status: 128, stdout: "", stderr: "x", timedOut: false } : undefined) }, /probe failed/],
      ["outer status timeout", { override: (a, c) => (isOuterStatus(a, c) ? { status: 0, stdout: "", stderr: "", timedOut: true } : undefined) }, /probe failed/],
      ["outer status truncated", { override: (a, c) => (isOuterStatus(a, c) ? { ...ok(" m x\0"), outputTruncated: true } : undefined) }, /probe failed/],
      ["nested stderr truncated", { override: (a) => (isNestedRefs(a) ? { ...ok(""), stderrTruncated: true } : undefined) }, /probe failed/],
      ["exec throws", { override: (a) => (a[0] === "find" ? "throw" : undefined) }, /probe failed/],
      ["find missing", { override: (a) => (a[0] === "find" ? { status: 127, stdout: "", stderr: "not found", timedOut: false } : undefined) }, /probe failed/],
      ["traversal path", { find: "/work/../etc/.git\0" }, /unsafe nested repository path/],
      ["outside /work", { find: "/tmp/x/.git\0" }, /unsafe nested repository path/],
      ["option-like path", { find: "/work/-C/.git\0" }, /unsafe nested repository path/],
      ["too many nested repos", { find: Array.from({ length: 11 }, (_, i) => `/work/r${i}/.git`).join("\0") + "\0" }, /more than 10 nested repositories/],
    ];
    for (const [name, patch, message] of cases) {
      const h = harness({ ...dirtyWorld(), ...patch });
      await expect(inspect(h), name).rejects.toThrow(message);
      expect(h.removed, name).toEqual([]);
    }
  });
});

describe("forceReleaseUnexported", () => {
  test("releases the worker and slot, keeps the result ref and state, and records an audit entry", async () => {
    const h = harness(dirtyWorld());
    const { lossDigest } = await inspect(h);
    const out = (await force(h, lossDigest)) as Record<string, unknown>;
    expect(out).toMatchObject({ released: true, state: "RESULT_READY", resultRef: "refs/opencode-sandbox/result/s1", exportedCommit: HEAD, lossDigest });
    expect(h.stopped).toEqual(["oc-sandbox-s1"]);
    expect(h.removed).toEqual(["oc-sandbox-s1"]);
    expect(h.allocations).toEqual([]);
    expect(h.records.s1).toMatchObject({ state: "RESULT_READY", workerName: undefined, workerState: "DESTROYED", resultRef: "refs/opencode-sandbox/result/s1" });
    expect(h.logs).toContainEqual(
      expect.objectContaining({ sessionID: "s1", operation: "forceReleaseUnexported", action: "force_release_unexported", result: "ok", lossDigest, exportedCommit: HEAD }),
    );
  });

  test("a digest from before a change in /work refuses without touching the worker", async () => {
    const world = dirtyWorld();
    const h = harness(world);
    const { lossDigest } = await inspect(h);
    (world.nested[".slicework-a"] as Nested).status += "?? later.txt\n";
    await expect(force(h, lossDigest)).rejects.toThrow(/unexported state changed since inspection/);
    expect(h.stopped).toEqual([]);
    expect(h.removed).toEqual([]);
    // Positive control: a fresh report's digest releases.
    const fresh = await inspect(h);
    await force(h, fresh.lossDigest);
    expect(h.removed).toEqual(["oc-sandbox-s1"]);
  });

  test("the confirmation literal and digest shape are required", async () => {
    const h = harness(dirtyWorld());
    const { lossDigest } = await inspect(h);
    await expect(force(h, lossDigest, "REJECT")).rejects.toThrow(ValidationError);
    await expect(force(h, "abc")).rejects.toThrow(ValidationError);
    await expect(
      buildForceReleaseUnexportedOp(h.ctx)(request("forceReleaseUnexported", { confirm: "DESTROY_UNEXPORTED", lossDigest, extra: 1 })),
    ).rejects.toThrow(/unexpected field 'extra'/);
    expect(h.removed).toEqual([]);
  });

  test("a probe failure at release time refuses even with a valid digest", async () => {
    const world = dirtyWorld();
    const h = harness(world);
    const { lossDigest } = await inspect(h);
    world.override = (argv) => (argv[0] === "find" ? { status: 0, stdout: "", stderr: "", timedOut: true } : undefined);
    await expect(force(h, lossDigest)).rejects.toThrow(/probe failed/);
    expect(h.removed).toEqual([]);
  });

  test("a failed VM removal keeps the worker named and the slot held", async () => {
    const h = harness(dirtyWorld());
    const { lossDigest } = await inspect(h);
    h.ctx.adapter.remove = (async () => {
      throw new Error("msb remove failed");
    }) as unknown as OpContext["adapter"]["remove"];
    await expect(force(h, lossDigest)).rejects.toThrow(StateError);
    expect(h.records.s1?.workerName).toBe("oc-sandbox-s1");
    expect(h.allocations).toHaveLength(1);
  });

  test("the D3/F3 destroyWorker path is unchanged: the same dirty worker is still refused", async () => {
    const h = harness(dirtyWorld());
    await expect(buildDestroyWorkerOp(h.ctx)(request("destroyWorker"))).rejects.toThrow(/removal not proven safe/);
    expect(h.removed).toEqual([]);
    expect(h.records.s1?.workerName).toBe("oc-sandbox-s1");
  });
});

describe("Codex round 1: the digest binds the bytes, not the labels", () => {
  test("a same-path edit to an already-dirty file changes the digest and a stale release refuses", async () => {
    // Codex F1: status labels ("?? scratch.txt", " M lib.ts") do not change when bytes do.
    const world = dirtyWorld();
    const h = harness(world);
    const first = await inspect(h);
    world.fp = { ...world.fp, content: "9".repeat(64) };
    const second = await inspect(h);
    expect(second.outerStatus).toEqual(first.outerStatus);
    expect(second.nestedRepos).toEqual(first.nestedRepos);
    expect(second.lossDigest).not.toBe(first.lossDigest);
    await expect(force(h, first.lossDigest)).rejects.toThrow(/unexported state changed since inspection/);
    expect(h.execs.some((e) => isQuiesce(e.argv)), "no process stopped on a stale digest").toBe(false);
    expect(h.stopped).toEqual([]);
    expect(h.removed).toEqual([]);
  });

  test("metadata (mode, link target, new empty directory) is bound too", async () => {
    const world = dirtyWorld();
    const h = harness(world);
    const first = await inspect(h);
    world.fp = { ...world.fp, meta: "8".repeat(64) };
    expect((await inspect(h)).lossDigest).not.toBe(first.lossDigest);
  });

  test("outer branches, tags and the stash are reported and bound", async () => {
    const world = dirtyWorld();
    const h = harness(world);
    const first = await inspect(h);
    expect(first.outerRefs).toBe(`refs/heads/main ${HEAD}\n`);
    world.outerRefs += `refs/stash ${OTHER}\n`;
    const second = await inspect(h);
    expect(second.outerRefs).toContain("refs/stash");
    expect(second.lossDigest).not.toBe(first.lossDigest);
  });

  test("the fingerprint is part of the report and a malformed or failed fingerprint refuses", async () => {
    expect((await inspect(harness(dirtyWorld()))).fingerprint).toEqual({ meta: "1".repeat(64), content: "2".repeat(64), files: 42 });
    const cases: Array<[string, SpawnLike]> = [
      ["malformed", ok("meta x\ncontent y\nfiles 1\n")],
      ["extra line", ok(`meta ${"1".repeat(64)}\ncontent ${"2".repeat(64)}\nfiles 1\nmore\n`)],
      ["pipefail exit", { status: 123, stdout: "", stderr: "sha256sum: secret: Permission denied", timedOut: false }],
      ["timeout", { status: 0, stdout: "", stderr: "", timedOut: true }],
      ["truncated", { ...ok(`meta ${"1".repeat(64)}\ncontent ${"2".repeat(64)}\nfiles 1\n`), outputTruncated: true }],
    ];
    for (const [name, result] of cases) {
      const h = harness({ ...dirtyWorld(), override: (a) => (isFingerprint(a) ? result : undefined) });
      await expect(inspect(h), name).rejects.toThrow(/probe failed/);
    }
  });

  test("a nested clone at any depth is found: find has no depth limit", async () => {
    // Codex F3: -maxdepth 6 silently skipped vendor/a/b/c/d/e/.git.
    const deep = "vendor/a/b/c/d/e/f";
    const world = { ...cleanWorld(), find: `/work/${deep}/.git\0`, nested: { [deep]: { status: "## main\n", refs: `refs/heads/main ${NESTED}\n`, log: "ddddddd deep\n" } } };
    const h = harness(world);
    const report = await inspect(h);
    expect(report.nestedRepos.map((repo) => repo.path)).toEqual([deep]);
    const find = h.execs.find((e) => e.argv[0] === "find");
    expect(find?.argv).toBeDefined();
    expect(find?.argv).not.toContain("-maxdepth");
  });

  test("every git probe runs with --no-optional-locks, so inspection writes nothing", async () => {
    const h = harness(dirtyWorld());
    await inspect(h);
    const gitProbes = h.rawExecs.filter((argv) => argv[0] === "git");
    expect(gitProbes.length).toBeGreaterThanOrEqual(6);
    for (const argv of gitProbes) expect(argv[1], argv.join(" ")).toBe("--no-optional-locks");
  });

  test("a gitlink pathname containing a tab is kept whole", async () => {
    const world = { ...cleanWorld(), lsFiles: `160000 ${NESTED} 0\tdir\twith tab\0` };
    expect((await inspect(harness(world))).gitlinks).toEqual([{ path: "dir\twith tab", commit: NESTED }]);
  });

  test("a HEAD read that shows the exported SHA but did not complete refuses", async () => {
    // Codex F4: the old HEAD check accepted a matching SHA with truncation flags set.
    const isHead = (a: string[]) => a.join(" ") === "git rev-parse --verify HEAD";
    const cases: Array<[string, SpawnLike]> = [
      ["stdout truncated", { ...ok(`${HEAD}\n`), outputTruncated: true }],
      ["stderr truncated", { ...ok(`${HEAD}\n`), stderrTruncated: true }],
      ["timed out", { ...ok(`${HEAD}\n`), timedOut: true }],
      ["non-zero", { ...ok(`${HEAD}\n`), status: 1 }],
    ];
    for (const [name, result] of cases) {
      const h = harness({ ...dirtyWorld(), override: (a) => (isHead(a) ? result : undefined) });
      await expect(inspect(h), name).rejects.toThrow(/probe failed/);
      expect(h.execs.some((e) => e.argv[1] === "status"), name).toBe(false);
    }
    // Positive control: the same SHA, complete, passes.
    expect((await inspect(harness(dirtyWorld()))).workerHead).toBe(HEAD);
  });
});

describe("Codex round 1: a quiescent boundary before the final check", () => {
  test("order: digest match, stop, count zero, fingerprint, count zero, then the VM stop; no git after the stop", async () => {
    const h = harness(dirtyWorld());
    const { lossDigest } = await inspect(h);
    expect(h.execs.some((e) => isQuiesce(e.argv)), "inspect never stops processes").toBe(false);
    const start = h.execs.length;
    const order: string[] = [];
    const stop = h.ctx.adapter.stop;
    h.ctx.adapter.stop = (async (name: string) => {
      order.push(`vm-stop after ${h.execs.length - start} probes`);
      return (stop as (n: string) => Promise<void>)(name);
    }) as OpContext["adapter"]["stop"];
    await force(h, lossDigest);
    const tags = h.execs.slice(start).map((e) =>
      isQuiesce(e.argv) ? "quiesce" : isCount(e.argv) ? "count" : isFingerprint(e.argv) ? "fingerprint" : e.argv[0] === "git" ? "git" : "other",
    );
    const quiesce = tags.indexOf("quiesce");
    expect(tags.slice(0, quiesce)).toContain("git");
    expect(tags.slice(0, quiesce)).toContain("fingerprint");
    // Codex round 2: git runs worker-controlled config (core.fsmonitor), so nothing after the stop may be git.
    expect(tags.slice(quiesce)).toEqual(["quiesce", "count", "fingerprint", "count"]);
    expect(order).toEqual([`vm-stop after ${tags.length} probes`]);
    expect(h.removed).toEqual(["oc-sandbox-s1"]);
  });

  test("a guest writer that changes /work until it is stopped is caught: nothing is released", async () => {
    // Codex F2: a writer outside the broker races the probes; its last write lands before the kill.
    const world = dirtyWorld();
    const h = harness(world);
    const { lossDigest } = await inspect(h);
    let killed = false;
    world.override = (argv) => {
      if (isQuiesce(argv)) {
        killed = true;
        world.fp = { ...world.fp, content: "7".repeat(64) };
      }
      return undefined;
    };
    await expect(force(h, lossDigest)).rejects.toThrow(/changed while stopping the worker; worker retained/);
    expect(killed).toBe(true);
    expect(h.stopped).toEqual([]);
    expect(h.removed).toEqual([]);
    expect(h.records.s1?.workerName).toBe("oc-sandbox-s1");
  });

  test("a top-level commit made just before the stop is caught by the fingerprint, without git", async () => {
    // A commit rewrites .git/HEAD or a ref and adds objects: those bytes are in the fingerprint.
    const world = dirtyWorld();
    const h = harness(world);
    const { lossDigest } = await inspect(h);
    world.override = (argv) => {
      if (isQuiesce(argv)) {
        world.head = OTHER;
        world.fp = { ...world.fp, meta: "6".repeat(64), content: "5".repeat(64) };
      }
      return undefined;
    };
    await expect(force(h, lossDigest)).rejects.toThrow(/changed while stopping the worker; worker retained/);
    expect(h.removed).toEqual([]);
  });

  test("a writer restarted after the stop (e.g. by a git hook) is caught by the second count", async () => {
    // Counts: 0 right after the stop, then 1 after the fingerprint.
    const h = harness({ ...dirtyWorld(), remaining: [0, 1] });
    const { lossDigest } = await inspect(h);
    await expect(force(h, lossDigest)).rejects.toThrow(/restarted after the stop; worker retained/);
    expect(h.stopped).toEqual([]);
    expect(h.removed).toEqual([]);
    expect(h.records.s1?.workerName).toBe("oc-sandbox-s1");
  });

  test("processes that survive three stop attempts refuse; a count that reaches zero on a retry releases", async () => {
    const stuck = harness({ ...dirtyWorld(), remaining: [2, 1, 1] });
    const { lossDigest } = await inspect(stuck);
    await expect(force(stuck, lossDigest)).rejects.toThrow(/still running after the stop; worker retained/);
    expect(stuck.execs.filter((e) => isQuiesce(e.argv))).toHaveLength(3);
    expect(stuck.removed).toEqual([]);
    const slow = harness({ ...dirtyWorld(), remaining: [1, 0] });
    await force(slow, (await inspect(slow)).lossDigest);
    expect(slow.execs.filter((e) => isQuiesce(e.argv))).toHaveLength(2);
    expect(slow.removed).toEqual(["oc-sandbox-s1"]);
  });

  test("a stop exec that dies with its own session is tolerated; a failed or malformed count refuses", async () => {
    const dies = harness({ ...dirtyWorld(), override: (a) => (isQuiesce(a) ? "throw" : undefined) });
    await force(dies, (await inspect(dies)).lossDigest);
    expect(dies.removed).toEqual(["oc-sandbox-s1"]);
    const cases: Array<[string, SpawnLike | "throw", RegExp]> = [
      ["count throws", "throw", /probe failed/],
      ["count exit", { status: 1, stdout: "", stderr: "", timedOut: false }, /probe failed/],
      ["count malformed", ok("remaining many\n"), /process count was malformed/],
    ];
    for (const [name, result, message] of cases) {
      const world = dirtyWorld();
      const h = harness(world);
      const { lossDigest } = await inspect(h);
      world.override = (a) => (isCount(a) ? result : undefined);
      await expect(force(h, lossDigest), name).rejects.toThrow(message);
      expect(h.removed, name).toEqual([]);
    }
  });
});

describe("Codex round 1: the owner's terminal cannot be forged", () => {
  const view = (patch: Partial<UnexportedReportView> = {}): UnexportedReportView => ({
    sessionID: "s1",
    state: "RESULT_READY",
    workerName: "oc-sandbox-s1",
    exportedCommit: HEAD,
    outerStatus: ["?? plain.txt"],
    outerRefs: `refs/heads/main ${HEAD}\n`,
    gitlinks: [{ path: ".slicework-a", commit: NESTED }],
    nestedRepos: [{ path: ".slicework-a", status: "## main\n", refs: "", recentCommits: "ddddddd work\n" }],
    fingerprint: { meta: "1".repeat(64), content: "2".repeat(64), files: 3 },
    lossDigest: "f".repeat(64),
    ...patch,
  });
  // eslint-disable-next-line no-control-regex
  const RAW = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

  test("ESC sequences, newlines, C1 and bidi controls in any VM-sourced field are shown as visible escapes", () => {
    // A -z name (outer status, gitlink, nested path) can hold a raw newline; git's line-based
    // fields (refs, nested status, --oneline subjects) cannot, so they get the rest.
    const line = "\u001b[2J\u001b[1A\rloss digest:      " + "0".repeat(64) + "\u009b31m\u202eevil\u2028";
    const name = `${line}\nloss digest:      ${"0".repeat(64)}`;
    const plain = formatUnexportedReport(view());
    const forged = formatUnexportedReport(
      view({
        outerStatus: [`?? ${name}`],
        outerRefs: `refs/heads/${line} ${HEAD}\n`,
        gitlinks: [{ path: name, commit: NESTED }],
        nestedRepos: [{ path: name, status: `## ${line}\n`, refs: `refs/tags/${line} ${NESTED}\n`, recentCommits: `ddddddd ${line}\n` }],
      }),
    );
    for (const line of forged) expect(RAW.test(line), JSON.stringify(line)).toBe(false);
    // Nothing a name holds can add or overwrite a line: the line count is fixed by the structure.
    // +1: the forged view has one nested ref line where the plain view has none.
    expect(forged.length).toBe(plain.length + 1);
    expect(plain.length).toBe(16);
    expect(forged.filter((line) => line.startsWith("loss digest:"))).toEqual([`loss digest:      ${"f".repeat(64)}`]);
    expect(forged.join("\n")).toContain("\\x1b[2J");
    expect(forged.join("\n")).toContain("\\u{202e}");
  });

  test("ordinary names are unchanged and a backslash stays unambiguous (positive control)", () => {
    expect(escapeForTerminal("src/lib.ts")).toBe("src/lib.ts");
    expect(escapeForTerminal("a\\x1b")).toBe("a\\\\x1b");
    expect(escapeForTerminal("\u001b")).toBe("\\x1b");
    expect(formatUnexportedReport(view())).toContain("  ?? plain.txt");
  });
});

describe("the guest scripts, executed for real with bash and GNU tools", () => {
  const run = (script: string) => {
    const res = Bun.spawnSync(["bash", "-c", script], { stdout: "pipe", stderr: "pipe" });
    return { status: res.exitCode, stdout: res.stdout.toString() };
  };
  const git = (cwd: string, ...args: string[]) => {
    const res = Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr.toString()}`);
  };
  const fingerprintOf = (work: string) => {
    const out = run(UNEXPORTED_FINGERPRINT_SCRIPT.replace("cd /work", `cd '${work}'`));
    expect(out.status).toBe(0);
    expect(out.stdout).toMatch(/^meta [0-9a-f]{64}\ncontent [0-9a-f]{64}\nfiles [0-9]+\n$/);
    return out.stdout;
  };

  test("fingerprint: stable, binds bytes at any depth, honours exactly the declared excludes", () => {
    const work = tempDir("work");
    git(work, "init", "-q");
    writeFileSync(join(work, "README.md"), "a\n");
    git(work, "add", ".");
    git(work, "commit", "-qm", "base");
    writeFileSync(join(work, "scratch.txt"), "hello\n");
    const deep = join(work, "v", "a", "b", "c", "d", "e", "f", "g");
    mkdirSync(deep, { recursive: true });
    git(deep, "init", "-q");
    writeFileSync(join(deep, "lib.ts"), "x\n");
    git(deep, "add", ".");
    git(deep, "commit", "-qm", "nested");
    const base = fingerprintOf(work);
    expect(fingerprintOf(work)).toBe(base);
    // Excluded: broker temp area and bundle files; the outer index is rewritten by every re-export.
    mkdirSync(join(work, ".broker-tmp"));
    writeFileSync(join(work, ".broker-tmp", "x"), "z\n");
    writeFileSync(join(work, "result.bundle"), "b\n");
    expect(fingerprintOf(work)).toBe(base);
    // Same-size edit of an already-untracked file (Codex round 1 F1).
    writeFileSync(join(work, "scratch.txt"), "jello\n");
    const edited = fingerprintOf(work);
    expect(edited).not.toBe(base);
    // A commit in a clone eight levels down.
    writeFileSync(join(deep, "lib.ts"), "y\n");
    git(deep, "commit", "-qam", "deeper");
    const nested = fingerprintOf(work);
    expect(nested).not.toBe(edited);
    // A top-level commit is visible without running git afterwards.
    git(work, "commit", "-q", "--allow-empty", "-m", "late");
    const committed = fingerprintOf(work);
    expect(committed).not.toBe(nested);
    // A directory merely named *.bundle is not excluded.
    mkdirSync(join(work, "d.bundle"));
    writeFileSync(join(work, "d.bundle", "k"), "k\n");
    const bundleDir = fingerprintOf(work);
    expect(bundleDir).not.toBe(committed);
    // Codex round 3 F6: these two layouts encoded alike when target and path shared one
    // space-separated record ("l 777 T ./x ./b"); every regular file is identical in both.
    writeFileSync(join(work, "T"), "t\n");
    mkdirSync(join(work, "T ."));
    writeFileSync(join(work, "T .", "x"), "u\n");
    mkdirSync(join(work, "x ."));
    symlinkSync("T ./x", join(work, "b"));
    const layoutA = fingerprintOf(work);
    rmSync(join(work, "b"));
    symlinkSync("T", join(work, "x .", "b"));
    expect(fingerprintOf(work)).not.toBe(layoutA);
    rmSync(join(work, "x ."), { recursive: true });
    rmSync(join(work, "T ."), { recursive: true });
    // Symlink targets and modes are bound.
    symlinkSync("README.md", join(work, "lnk"));
    const linked = fingerprintOf(work);
    rmSync(join(work, "lnk"));
    symlinkSync("scratch.txt", join(work, "lnk"));
    expect(fingerprintOf(work)).not.toBe(linked);
    const beforeMode = fingerprintOf(work);
    chmodSync(join(work, "scratch.txt"), 0o755);
    expect(fingerprintOf(work)).not.toBe(beforeMode);
  });

  test("every guest script runs with an empty environment and no startup files", async () => {
    const h = harness(dirtyWorld());
    await force(h, (await inspect(h)).lossDigest);
    const shells = h.rawExecs.filter((argv) => argv.includes("-c"));
    expect(shells.length).toBeGreaterThanOrEqual(5);
    for (const argv of shells) expect(argv.slice(0, -1)).toEqual(SHELL_PREFIX);
  });

  test("fingerprint: an unreadable file fails the script, which refuses", () => {
    if (process.getuid?.() === 0) return; // root reads everything; the refusal cannot be shown
    const work = tempDir("work-unreadable");
    writeFileSync(join(work, "secret"), "s\n");
    chmodSync(join(work, "secret"), 0o000);
    const out = run(UNEXPORTED_FINGERPRINT_SCRIPT.replace("cd /work", `cd '${work}'`));
    chmodSync(join(work, "secret"), 0o600);
    expect(out.status).not.toBe(0);
  });

  test("process count: writers counted; the probe, its ancestors and children, zombies and other users skipped", () => {
    const uid = String(process.getuid?.() ?? 1000);
    const count = (extra: Array<[string, string, string, string]>, unreadable: string[] = []) => {
      const fake = tempDir("proc");
      // The probe learns its own pid from $$, so the fake tree is written by the probe's own shell first.
      const make = [
        `mk() { mkdir -p '${fake}'/$1; printf 'Name:\\tx\\nState:\\t%s (x)\\nPPid:\\t%s\\nUid:\\t%s\\t%s\\t%s\\t%s\\n' "$4" "$2" "$3" "$3" "$3" "$3" > '${fake}'/$1/status; }`,
        `mk 1 0 0 S; mk 100 1 ${uid} S; mk $$ 100 ${uid} R; mk 300 $$ ${uid} R; mk 201 1 ${uid} Z; mk 202 1 0 S`,
        ...extra.map(([pid, ppid, u, st]) => `mk ${pid} ${ppid} ${u} ${st}`),
        ...unreadable.map((pid) => `mkdir -p '${fake}'/${pid}`),
      ].join("\n");
      const script = `${make}\n${UNEXPORTED_REMAINING_SCRIPT.replaceAll("/proc", fake)}`;
      const out = run(script);
      expect(out.status).toBe(0);
      return out.stdout;
    };
    expect(count([])).toBe("remaining 0\n");
    expect(count([["200", "1", uid, "S"], ["203", "200", uid, "D"]])).toBe("remaining 2\n");
    // A process started under the exec wrapper (a sibling of the probe) is a writer.
    expect(count([["400", "100", uid, "S"]])).toBe("remaining 1\n");
    // A live entry whose status cannot be read is counted, never skipped (Codex round 2).
    expect(count([], ["500"])).toBe("remaining 1\n");
  });
});

describe("owner-only surface", () => {
  test("neither operation is reachable from any OpenCode plugin source; discardResult is (positive control)", () => {
    const root = join(import.meta.dir, "..", "..", "opencode", "plugins");
    const sources: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.name.endsWith(".ts")) sources.push(readFileSync(path, "utf8"));
      }
    };
    walk(root);
    const all = sources.join("\n");
    expect(all).toContain('"discardResult"');
    expect(all).not.toContain("inspectUnexported");
    expect(all).not.toContain("forceReleaseUnexported");
  });

  test("both operations exist in the protocol and are denied to every role and to the read-only orchestrator", () => {
    for (const operation of ["inspectUnexported", "forceReleaseUnexported"]) {
      expect(OPERATIONS).toContain(operation);
      expect(classifyOperation(operation)).toBe("HOST_ADMIN_STRUCTURED");
      for (const role of ROLES) {
        const result = decide({ role, capability: "HOST_ADMIN_STRUCTURED", sessionState: "RESULT_READY", authoritativeLocation: "repo" });
        expect(result.decision, `${operation} ${role}`).toBe("deny");
      }
      const orchestrator = decide({ role: "general", capability: "HOST_ADMIN_STRUCTURED", sessionState: "RESULT_READY", authoritativeLocation: "repo", isReadOnlyOrchestrator: true });
      expect(orchestrator.decision).toBe("deny");
    }
    // Positive control: a read capability is allowed for the general role.
    expect(decide({ role: "general", capability: "READ_PROJECT", sessionState: "SANDBOX_ACTIVE", authoritativeLocation: "repo" }).decision).toBe("allow");
  });
});
