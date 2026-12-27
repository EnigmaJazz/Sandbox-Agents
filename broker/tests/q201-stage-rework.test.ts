/**
 * Q201 U5 (S1-S14; T1-T10): the read-only orchestrator returns its own READY
 * stage with `stageRework` when the native review of that exact attempt is in
 * `correction_required`. Real git and a directory-backed worker adapter; only
 * the provider (and, for T9, the START runtime) is a stand-in. Each negative
 * case changes one item of the T1 positive control.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { guestProcessReply } from "./helpers/guest-processes.ts";
import { spawnArgv, type SpawnFn } from "../src/msb.ts";
import { reviewClonePathFor, reviewCloneRoot } from "../src/review-clone.ts";
import { reviewConsentRecord } from "../src/review-consent.ts";
import { classifyOperation } from "../src/role-policy.ts";
import { buildReviewStartOp, type SddOpContext } from "../src/sdd-service.ts";
import { BrokerServer } from "../src/server.ts";
import { buildEnsureWorkerOp, buildPrepareResultOp, buildToolAdmissionOp, type OpContext } from "../src/service.ts";
import { chainAttach, chainCreate, chainStatus } from "../src/staging-chain.ts";
import { OPERATIONS, SANDBOX_GUARD_CLASS, type BrokerRequestEnvelope } from "../src/types.ts";
import { ALLOWED_PAYLOAD_KEYS, HOST_MUTATION_IDENTITY_OPERATIONS, HOST_MUTATION_OPERATIONS, STAGE_DECISION_OPERATIONS } from "../src/validation.ts";
import { makeFakeGitDir } from "./helpers/fake-git-dir.ts";

const GiB = 1024 ** 3;
const ORCH = "gentle-orchestrator";
const REVIEWER = "stage-review";
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }).trim();

interface Status {
  state?: string;
  lineage?: string;
  baseTree?: string;
  candidateTree?: string;
  result?: Partial<Awaited<ReturnType<SpawnFn>>>;
}

/** A broker over a real host repo with a fake worker adapter and a STATUS stand-in (F1/F2 JSON). */
function env() {
  const root = mkdtempSync(join(tmpdir(), "q201-rework-"));
  roots.push(root);
  const repo = join(root, "repo");
  const stateDir = join(root, "state");
  const workers = join(root, "workers");
  for (const d of [repo, stateDir, workers]) mkdirSync(d, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "user.email", "t@local");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");

  const config = defaultConfig({ stateDir, projects: [{ id: "repo", path: repo }], readOnlyAgents: [ORCH], stageReviewAgents: [REVIEWER] });
  const server = new BrokerServer(config);
  const internals = server as unknown as {
    ctx: OpContext & { store: { touch(id: string, patch: Record<string, unknown>): unknown } };
    dispatch(req: BrokerRequestEnvelope): Promise<unknown>;
  };
  const ctx = internals.ctx;

  const statuses = new Map<string, Status>();
  const statusCalls: string[][] = [];
  const hooks: { onStatus?: () => Promise<void> | void; onGit?: (argv: string[]) => void } = {};
  const spawn: SpawnFn = async (argv, opts) => {
    if (argv[0] !== config.sddRuntime.binary) {
      hooks.onGit?.(argv);
      return spawnArgv(argv, opts);
    }
    if (!argv.includes("status")) return { status: 0, stdout: JSON.stringify({ tier: "high", review_due: true }), stderr: "", timedOut: false };
    statusCalls.push([...argv]);
    await hooks.onStatus?.();
    const lineage = [...statuses.keys()].find((id) => argv.includes(id))!;
    const s = statuses.get(lineage)!;
    const body = {
      schema: "gentle-ai.review-integration.status/v1",
      ...(s.state === undefined ? {} : { authority: { state: s.state, lineage_id: s.lineage ?? lineage } }),
      applicability: "current_target",
      projection: { base_tree: s.baseTree, current_candidate_tree: s.candidateTree },
    };
    return { status: 0, stdout: JSON.stringify(body), stderr: "", timedOut: false, ...s.result };
  };

  const dirOf = (name: string) => join(workers, name);
  const map = (name: string) => (a: string) => (a.startsWith("/work") ? join(dirOf(name), a.slice("/work".length)) : a);
  Object.assign(ctx, {
    git: { runnerMode: "real", spawn },
    adapter: {
      workerNameFor: (id: string) => `worker-${id}`,
      createWorker: async (spec: { name: string }) => void mkdirSync(dirOf(spec.name), { recursive: true }),
      copyIn: async (name: string, src: string, dest: string) => void copyFileSync(src, map(name)(dest)),
      copyOut: async (name: string, src: string, dest: string) => void copyFileSync(map(name)(src), dest),
      exec: async (name: string, argv: string[], opts?: { env?: Record<string, string>; timeoutMs?: number }) =>
        guestProcessReply(argv) ?? spawnArgv(argv.map(map(name)), { cwd: dirOf(name), env: opts?.env, timeoutMs: opts?.timeoutMs }),
      stop: async () => undefined,
      remove: async () => undefined,
    },
    budget: { perWorkerCpu: 2, perWorkerMemBytes: 2 * GiB, maxAggregateCpu: 32, maxAggregateMemBytes: 32 * GiB, maxWorkers: 16, hostReservedCpu: 4, hostReservedMemBytes: 8 * GiB },
    resources: { cpuCount: 16, totalMemBytes: 64 * GiB },
  });
  (ctx as unknown as { stageReviewAssess: (id: string, n: number) => Promise<unknown> }).stageReviewAssess = async (id, n) => {
    const found = (await chainStatus(ctx, id)).stages.find((s) => s.n === n);
    return { status: 0, json: { review_due: false }, clonePath: "", result: found?.result };
  };
  ctx.store.touch("orch", { agent: ORCH });
  ctx.store.touch("rev", { agent: REVIEWER });
  ctx.store.touch("plain", {});
  ctx.store.touch("wrk", { agent: "worker" });
  ctx.store.touch("pm", { agent: "pm-odd" });
  const chain = chainCreate(ctx, { projectID: "repo", lane: "feature", label: "q201" }).id;

  const dispatch = (operation: string, sessionID: string, payload?: unknown, agent?: string) =>
    internals.dispatch({ version: 1, id: `t-${operation}`, operation, sessionID, payload, ...(agent ? { agent } : {}) } as BrokerRequestEnvelope) as Promise<any>;
  const envelope = (operation: string, sessionID: string, payload: Record<string, unknown>) =>
    ({ version: 1, id: `${operation}-${sessionID}`, operation, sessionID, payload }) as BrokerRequestEnvelope;

  let writers = 0;
  /** Attach a new writer to the chain's next stage and, unless `file` is null, finish it. */
  async function build(file: string | null = `f${writers + 1}.txt`): Promise<string> {
    const sessionID = `s${++writers}`;
    const { nextSnapshot } = await chainStatus(ctx, chain);
    expect(nextSnapshot, `a snapshot is offered for ${sessionID}`).not.toBeNull();
    await buildEnsureWorkerOp(ctx)(envelope("ensureWorker", sessionID, { projectDir: repo, snapshot: nextSnapshot }));
    await chainAttach(ctx, chain, sessionID);
    if (file !== null) {
      writeFileSync(join(dirOf(`worker-${sessionID}`), file), `${file}\n`);
      await buildPrepareResultOp(ctx)(envelope("prepareResult", sessionID, {}));
    }
    return sessionID;
  }

  const stageOf = async (n: number) => (await chainStatus(ctx, chain)).stages.find((s) => s.n === n)!;
  const states = async () => (await chainStatus(ctx, chain)).stages.map((s) => s.state);
  const lineageDir = join(stateDir, "advisor", "repo", "external-lineages");

  /** Write one lineage owner record for the newest attempt of stage `n`, plus its STATUS answer. */
  async function review(
    n: number,
    o: Status & { id?: string; session?: string; plain?: boolean; clone?: { projectID?: string; chainID?: string; n?: number; attempt?: number; result?: string } } = {},
  ): Promise<string> {
    const found = await stageOf(n);
    const id = o.id ?? `review-r${statuses.size + 1}`;
    const c = { projectID: "repo", chainID: chain, n, attempt: found.attempt ?? 1, result: found.result!, ...o.clone };
    const path = reviewClonePathFor(stateDir, c.projectID, c.chainID, c.n, c.attempt);
    makeFakeGitDir(path);
    mkdirSync(lineageDir, { recursive: true });
    const ref = `refs/opencode-sandbox/chain/${c.chainID}/stage/${c.attempt === 1 ? c.n : `${c.n}.${c.attempt}`}`;
    writeFileSync(
      join(lineageDir, `${id}.owner`),
      JSON.stringify({
        schema: "advisor-lineage-owner/v1",
        sessionID: o.session ?? "orch",
        agent: ORCH,
        projectId: "repo",
        ...(o.plain ? {} : { clone: { root: reviewCloneRoot(stateDir), path, ...c, ref } }),
      }),
    );
    statuses.set(id, {
      state: "state" in o ? o.state : "correction_required",
      lineage: o.lineage,
      baseTree: o.baseTree ?? git(repo, "rev-parse", `${found.baseline}^{tree}`),
      candidateTree: o.candidateTree ?? git(repo, "rev-parse", `${found.result}^{tree}`),
      result: o.result,
    });
    return id;
  }

  const rework = (n = 1, extra: Record<string, unknown> = {}, session = "orch", agent?: string) =>
    dispatch("stageRework", session, { projectDir: repo, chainID: chain, stage: n, note: "R1: fix the guard", ...extra }, agent);
  const decide = async (operation: "stageApprove" | "stageReject" | "stageApply", n: number) => {
    const found = await stageOf(n);
    return dispatch(operation, "rev", {
      chainID: chain,
      n,
      result: found.result,
      ...(operation === "stageApply" ? { confirm: "APPLY" } : {}),
      ...(operation === "stageReject" ? { note: "owner says no" } : {}),
    });
  };
  const decisionsFile = join(stateDir, "chains", `${chain}.decisions.json`);
  const decisions = () => (existsSync(decisionsFile) ? readFileSync(decisionsFile, "utf8") : "");
  const events = () => (decisions() ? (JSON.parse(decisions()).events as any[]) : []);
  const mark = (n: number, event: string, result: string, extra: Record<string, unknown> = {}) => {
    mkdirSync(join(stateDir, "chains"), { recursive: true });
    writeFileSync(decisionsFile, JSON.stringify({ events: [...events(), { n, event, result, at: new Date().toISOString(), by: { sessionID: "rev", agent: REVIEWER }, ...extra }] }));
  };

  return { root, repo, stateDir, config, ctx, chain, spawn, dispatch, build, stageOf, states, review, rework, decide, decisions, events, mark, decisionsFile, statuses, statusCalls, hooks };
}
type Env = ReturnType<typeof env>;

/** `fn` is refused with `code`, and the decision record keeps its bytes. */
async function refused(e: Env, fn: () => Promise<unknown>, code: string | RegExp): Promise<void> {
  const before = e.decisions();
  await expect(fn()).rejects.toThrow(code);
  expect(e.decisions()).toBe(before);
}

/** The T1 state before the rework: one READY stage with its own `correction_required` lineage. */
async function ready(o: Parameters<Env["review"]>[1] = {}): Promise<Env> {
  const e = env();
  await e.build();
  await e.review(1, o);
  return e;
}

describe("T1 (positive control)", () => {
  test("a proven correction writes REJECTED, and the rebuild finishes as a READY attempt 2", async () => {
    const e = await ready();
    const before = await e.stageOf(1);
    const out = await e.rework();
    expect(out).toEqual({ chainID: e.chain, n: 1, state: "REJECTED", result: before.result });
    expect(e.statusCalls).toHaveLength(1);
    expect(e.statusCalls[0]).toContain(reviewClonePathFor(e.stateDir, "repo", e.chain, 1, 1));
    expect(e.statusCalls[0]).toContain("--committed-only");
    expect(e.statusCalls[0]).toContain(before.baseline);
    await e.build("again.txt");
    const rebuilt = await e.stageOf(1);
    expect(rebuilt).toMatchObject({ state: "READY", attempt: 2 });
    const tree = (commit: string) => git(e.repo, "rev-parse", `${commit}^{tree}`);
    expect(tree(rebuilt.baseline)).toBe(tree(before.baseline));
  });
});

describe("registry", () => {
  test("the operation is registered and is neither a general mutation nor an owner decision", () => {
    expect(OPERATIONS).toContain("stageRework" as never);
    expect(SANDBOX_GUARD_CLASS).toHaveProperty("stageRework", "exempt-from-sandbox-guard");
    expect(ALLOWED_PAYLOAD_KEYS).toMatchObject({ stageRework: ["projectDir", "chainID", "stage", "note"] });
    expect(HOST_MUTATION_OPERATIONS).not.toContain("stageRework");
    expect(STAGE_DECISION_OPERATIONS).not.toContain("stageRework");
    for (const ops of Object.values(HOST_MUTATION_IDENTITY_OPERATIONS)) expect(ops).not.toContain("stageRework");
    expect(classifyOperation("host_stage_rework")).toBe("HOST_APPROVED_MUTATION");
  });
});

describe("T2 (S2, S3, F13, S4)", () => {
  test("only the stored orchestrator may call it, whatever the envelope claims", async () => {
    const e = await ready();
    for (const session of ["rev", "pm", "wrk", "plain", "nobody"]) {
      await refused(e, () => e.rework(1, {}, session, ORCH), "STAGE_REWORK_ORCHESTRATOR_ONLY");
    }
    expect(e.statusCalls).toHaveLength(0);
  });

  test("tool admission allows the stored orchestrator only", async () => {
    const e = env();
    const admit = (sessionID: string) =>
      buildToolAdmissionOp(e.ctx)({ version: 1, id: "a", operation: "toolAdmission", sessionID, agent: ORCH, payload: { tool: "host_stage_rework" } } as BrokerRequestEnvelope) as Promise<{ decision: string }>;
    expect((await admit("orch")).decision).toBe("allow");
    for (const other of ["rev", "pm", "wrk", "plain", "nobody"]) expect([other, (await admit(other)).decision]).toEqual([other, "deny"]);
  });

  test("the orchestrator still cannot call the owner decisions", async () => {
    const e = await ready();
    const { result } = await e.stageOf(1);
    await refused(e, () => e.dispatch("stageReject", "orch", { chainID: e.chain, n: 1, result, note: "x" }), /stage-review/);
    await refused(e, () => e.dispatch("stageApprove", "orch", { chainID: e.chain, n: 1, result }), /stage-review/);
  });

  test("a session that holds a stage of the chain cannot decide on it", async () => {
    const e = await ready();
    e.ctx.store.touch("orch", { chain: { id: e.chain, n: 9, baseline: "0".repeat(40) }, state: "FAILED_CLOSED" });
    await refused(e, () => e.rework(), "STAGE_DECISION_NOT_WORKER");
  });

  test("an unknown chain and another worktree are a project mismatch", async () => {
    const e = await ready();
    await refused(e, () => e.rework(1, { chainID: "c000000000000" }), "STAGE_REWORK_PROJECT_MISMATCH");
    const wtroot = join(e.root, "wtroot");
    mkdirSync(join(wtroot, "proj"), { recursive: true });
    const feat = join(wtroot, "proj", "feat");
    const other = join(wtroot, "proj", "other");
    git(e.repo, "worktree", "add", "--quiet", "-b", "feat", feat);
    git(e.repo, "worktree", "add", "--quiet", "-b", "other", other);
    e.config.projects.push({ id: "wt", path: wtroot });
    const chain = chainCreate(e.ctx, { projectID: "wt~proj~feat", lane: "feature" }).id;
    for (const projectDir of [e.repo, other]) await refused(e, () => e.rework(1, { chainID: chain, projectDir }), "STAGE_REWORK_PROJECT_MISMATCH");
    // control: the matching worktree passes the project check
    await refused(e, () => e.rework(1, { chainID: chain, projectDir: feat }), "STAGE_REWORK_NOT_READY");
    await refused(e, () => e.rework(1, { projectDir: feat }), "STAGE_REWORK_PROJECT_MISMATCH");
  });

  test("the note and the payload keys are strict", async () => {
    const e = await ready();
    for (const note of ["", "  ", "x".repeat(4001), 5, undefined]) await refused(e, () => e.rework(1, { note }), /note/);
    for (const extra of ["lineage", "result", "attempt", "path"]) await refused(e, () => e.rework(1, { [extra]: "x" }), /unexpected field/);
    for (const stage of [0, 1.5, "1", undefined]) await refused(e, () => e.rework(1, { stage }), /stage/);
    expect(e.statusCalls).toHaveLength(0);
  });
});

describe("T3 (S5)", () => {
  test("a BUILDING stage and an unknown stage are refused", async () => {
    const e = env();
    await e.build(null);
    await refused(e, () => e.rework(), "STAGE_REWORK_NOT_READY");
    await refused(e, () => e.rework(4), "STAGE_REWORK_NOT_READY");
  });

  test.each(["APPROVED", "APPLYING", "APPLIED", "REJECTED", "STALE"])("a %s stage is refused", async (state) => {
    const e = await ready();
    e.mark(1, state, (await e.stageOf(1)).result!);
    await refused(e, () => e.rework(), "STAGE_REWORK_NOT_READY");
    expect(e.statusCalls).toHaveLength(0);
  });
});

describe("T4 (S6)", () => {
  test("no record is a refusal", async () => {
    const e = env();
    await e.build();
    await refused(e, () => e.rework(), "STAGE_REWORK_REVIEW_MISSING");
    expect(e.statusCalls).toHaveLength(0);
  });

  const cases: Array<[string, (e: Env) => NonNullable<Parameters<Env["review"]>[1]>]> = [
    ["another session", () => ({ session: "other-orch" })],
    ["another chain", () => ({ clone: { chainID: "c000000000000" } })],
    ["another stage", () => ({ clone: { n: 2 } })],
    ["another attempt", () => ({ clone: { attempt: 2 } })],
    ["another project id", () => ({ clone: { projectID: "repo~proj~feat" } })],
    ["another pinned result", () => ({ clone: { result: "f".repeat(40) } })],
    ["a plain-root record", () => ({ plain: true })],
  ];
  test.each(cases)("a record of %s does not count", async (_name, change) => {
    const e = env();
    await e.build();
    await e.review(1, change(e));
    await refused(e, () => e.rework(), "STAGE_REWORK_REVIEW_MISSING");
    expect(e.statusCalls).toHaveLength(0);
  });
});

describe("T5 (S7, S8)", () => {
  test.each(["reviewing", "approved", "escalated"])("state %s proves no correction", async (state) => {
    const e = await ready({ state });
    await refused(e, () => e.rework(), new RegExp(`state ${state} .*STAGE_REWORK_NO_CORRECTION`));
  });

  const unreadable: Array<[string, Status]> = [
    ["no authority", { state: undefined }],
    ["a wrong lineage id", { lineage: "review-other" }],
    ["a wrong base tree", { baseTree: "a".repeat(40) }],
    ["a wrong candidate tree", { candidateTree: "a".repeat(40) }],
    ["a non-zero exit", { result: { status: 1 } }],
    ["cut output", { result: { outputTruncated: true } }],
    ["a timeout", { result: { timedOut: true } }],
    ["output that is not JSON", { result: { stdout: "no" } }],
  ];
  test.each(unreadable)("%s is unreadable", async (_name, change) => {
    const e = await ready(change);
    await refused(e, () => e.rework(), "STAGE_REWORK_REVIEW_UNREADABLE");
  });

  test("with two lineages, a proven correction beside `reviewing` passes", async () => {
    const e = await ready();
    await e.review(1, { state: "reviewing" });
    expect(await e.rework()).toMatchObject({ state: "REJECTED" });
    expect(e.statusCalls).toHaveLength(2);
  });

  test("with two lineages, `approved` or an unreadable one refuses", async () => {
    const e = await ready();
    const second = await e.review(1, { state: "approved" });
    await refused(e, () => e.rework(), "STAGE_REWORK_NO_CORRECTION");
    e.statuses.get(second)!.state = undefined;
    await refused(e, () => e.rework(), "STAGE_REWORK_REVIEW_UNREADABLE");
  });

  test("a review of the same attempt by another session can refuse, but cannot prove", async () => {
    const e = await ready();
    const other = await e.review(1, { state: "approved", session: "other-orch" });
    await refused(e, () => e.rework(), "STAGE_REWORK_NO_CORRECTION");
    e.statuses.get(other)!.state = undefined;
    await refused(e, () => e.rework(), "STAGE_REWORK_REVIEW_UNREADABLE");
    e.statuses.get(other)!.state = "reviewing";
    expect(await e.rework()).toMatchObject({ state: "REJECTED" });

    const own = await ready({ state: "reviewing" });
    await own.review(1, { state: "correction_required", session: "other-orch" });
    await refused(own, () => own.rework(), "STAGE_REWORK_NO_CORRECTION");
  });
});

describe("T6 (S9)", () => {
  test.each(["stageApprove", "stageReject"] as const)("an owner %s during STATUS wins", async (operation) => {
    const e = await ready();
    let after = "";
    e.hooks.onStatus = async () => {
      await e.decide(operation, 1);
      after = e.decisions();
    };
    await expect(e.rework()).rejects.toThrow("STAGE_REWORK_NOT_READY");
    expect(after).not.toBe("");
    expect(e.decisions()).toBe(after);
  });

  test.each(["APPROVED", "REJECTED"])("an owner %s event that lands after the last read wins", async (event) => {
    const e = await ready();
    const { result } = await e.stageOf(1);
    let asked = false;
    let written: string | undefined;
    e.hooks.onStatus = () => void (asked = true);
    // The last read loaded the events before this git diff, so only the guard of the write can see the event.
    e.hooks.onGit = (argv) => {
      if (!asked || written !== undefined || argv[1] !== "diff") return;
      e.mark(1, event, result!);
      written = e.decisions();
    };
    await expect(e.rework()).rejects.toThrow("STAGE_REWORK_NOT_READY");
    expect(written).toBeDefined();
    expect(e.decisions()).toBe(written!);
  });

  async function twoStages(): Promise<Env> {
    const e = env();
    await e.build();
    await e.build();
    await e.review(1);
    return e;
  }

  test.each(["APPROVED", "APPLYING", "APPLIED"])("a later %s stage is refused", async (state) => {
    const e = await twoStages();
    e.mark(2, state, (await e.stageOf(2)).result!);
    await refused(e, () => e.rework(), "STAGE_REWORK_LATER_STAGE_DECIDED");
  });

  test("control: the owner stageReject accepts an approved stage and a later approved stage", async () => {
    const e = await twoStages();
    await e.decide("stageApprove", 1);
    await e.decide("stageApprove", 2);
    expect(await e.decide("stageReject", 1)).toMatchObject({ state: "REJECTED", stale: [2] });
  });

  test("an owner rejection of a later stage that lands after STATUS stays the newest decision", async () => {
    const e = await twoStages();
    const { result } = await e.stageOf(2);
    let asked = false;
    let done = false;
    e.hooks.onStatus = () => void (asked = true);
    // The first git diff after STATUS is inside the broker's last read, after it loaded the events.
    e.hooks.onGit = (argv) => {
      if (!asked || done || argv[1] !== "diff") return;
      done = true;
      e.mark(2, "REJECTED", result!);
    };
    expect(await e.rework()).not.toHaveProperty("stale");
    expect(done).toBe(true);
    expect(e.events().filter((x) => x.n === 2).map((x) => x.event)).toEqual(["REJECTED"]);
  });
});

describe("T7 (S10, S11, S13, S14)", () => {
  async function three(): Promise<Env> {
    const e = env();
    await e.build();
    await e.build();
    await e.build();
    return e;
  }

  test("a rework of 2 makes 3 STALE, and both rebuild while 1 is READY", async () => {
    const e = await three();
    await e.review(2);
    const first = (await e.stageOf(1)).result;
    expect(await e.rework(2)).toMatchObject({ n: 2, state: "REJECTED", stale: [3] });
    expect(await e.states()).toEqual(["READY", "REJECTED", "STALE"]);
    expect((await chainStatus(e.ctx, e.chain)).nextSnapshot).toEqual({ commit: first! });
    await e.build("two-again.txt");
    await e.build("three-again.txt");
    expect(await e.states()).toEqual(["READY", "READY", "READY"]);
    expect(await e.stageOf(2)).toMatchObject({ attempt: 2, baseline: first });
    await e.decide("stageApprove", 2);
    await expect(e.decide("stageApply", 2)).rejects.toThrow(/stage 1 is not APPLIED/);
  });

  test("control: an owner rejection of 2 still needs stage 1 APPROVED", async () => {
    const e = await three();
    await e.decide("stageReject", 2);
    const status = await chainStatus(e.ctx, e.chain);
    expect(status.nextSnapshot).toBeNull();
    await e.decide("stageApprove", 1);
    expect((await chainStatus(e.ctx, e.chain)).nextSnapshot).not.toBeNull();
  });

  test("after a rework of 2, an owner rejection of 1 makes 2.2 STALE, and 2.3 needs 1.2 APPROVED", async () => {
    const e = await three();
    await e.review(2);
    await e.rework(2);
    await e.build("two-again.txt");
    await e.decide("stageReject", 1);
    expect((await e.stageOf(2)).state).toBe("STALE");
    await e.build("one-again.txt");
    expect((await chainStatus(e.ctx, e.chain)).nextSnapshot).toBeNull();
    await e.decide("stageApprove", 1);
    await e.build("two-third.txt");
    expect(await e.stageOf(2)).toMatchObject({ state: "READY", attempt: 3 });
  });
});

describe("T8 (S11)", () => {
  test("both events name the orchestrator and the lineage", async () => {
    const e = env();
    await e.build();
    await e.build();
    const lineage = await e.review(1);
    await e.rework();
    const by = { sessionID: "orch", agent: ORCH };
    expect(e.events()).toMatchObject([
      { n: 1, event: "REJECTED", by, note: "R1: fix the guard", reworkLineage: lineage },
      { n: 2, event: "STALE", by, reason: "stage 1 was returned for rework by the master", reworkLineage: lineage },
    ]);
  });

  test.each([
    ["REJECTED", "not-a-lineage"],
    ["STALE", 5],
    ["APPROVED", "review-r1"],
  ])("a %s event with reworkLineage %p is corrupt", async (event, reworkLineage) => {
    const e = await ready();
    e.mark(1, event, (await e.stageOf(1)).result!, { reworkLineage });
    await expect(chainStatus(e.ctx, e.chain)).rejects.toThrow(/corrupt decision record/);
  });
});

describe("T9 (loop)", () => {
  test("two consented reviews give two reworks, and the third START is refused without a new spend", async () => {
    const e = env();
    await e.build();
    reviewConsentRecord(e.ctx, "repo", { labels: ["q201"], note: "u5", paths: ["f1.txt", "round1.txt", "round2.txt"], maxReviews: 2 });
    const consent = () => readFileSync(join(e.stateDir, "review-consent", "repo.json"), "utf8");
    let starts = 0;
    const sddCtx = {
      ...e.ctx,
      sddRuntime: {
        reviewStartCandidate: async (payload: Record<string, unknown>) => {
          const clone = payload.projectDir as string;
          const baseTree = git(clone, "rev-parse", `${payload.baseRef}^{tree}`);
          const candidateTree = git(clone, "rev-parse", "HEAD^{tree}");
          return {
            target: "target-staged",
            targetEvidence: `v1:base-diff:staged:${baseTree}:${candidateTree}:sha256:${"a".repeat(64)}`,
            candidateTree,
            baseTree,
            baseSelector: payload.baseRef,
          };
        },
        reviewStart: async () => ({ status: 0, json: { lineage_id: `review-loop${++starts}` } }),
      },
    } as unknown as SddOpContext;
    const start = async () =>
      buildReviewStartOp(sddCtx)({
        version: 1, id: "s", operation: "reviewStart", sessionID: "orch", agent: ORCH,
        payload: { projectDir: e.repo, baseRef: (await e.stageOf(1)).baseline, chainID: e.chain, stage: 1, committedOnly: true, agent: "opencode" },
      } as BrokerRequestEnvelope);
    const answer = async (id: string) => {
      const s = await e.stageOf(1);
      e.statuses.set(id, { state: "correction_required", baseTree: git(e.repo, "rev-parse", `${s.baseline}^{tree}`), candidateTree: git(e.repo, "rev-parse", `${s.result}^{tree}`) });
    };
    for (const round of [1, 2]) {
      await start();
      await answer(`review-loop${round}`);
      const before = consent();
      expect(await e.rework()).toMatchObject({ state: "REJECTED" });
      expect(consent()).toBe(before);
      await e.build(`round${round}.txt`);
    }
    const before = consent();
    await expect(start()).rejects.toThrow("the staged review's chain consent cannot fund this start");
    expect(starts).toBe(2);
    expect(consent()).toBe(before);
    await refused(e, () => e.rework(), "STAGE_REWORK_REVIEW_MISSING");
  });
});

describe("T10 (tool)", () => {
  test("the tool sends the four keys only and asks nothing", async () => {
    const source = `
      import { mock } from "bun:test";
      const schema = new Proxy({}, { get: () => () => schema });
      mock.module("@opencode-ai/plugin", () => ({ tool: (definition) => definition }));
      mock.module("zod", () => ({ z: new Proxy({}, { get: () => () => schema }) }));
      const requests = [];
      let asks = 0;
      mock.module("./opencode/plugins/lib/broker-client.ts", () => ({
        createBrokerClient: async () => ({
          request: async (operation, sessionID, payload) => { requests.push([operation, sessionID, payload]); return {}; },
          close: () => {},
        }),
        brokerSocketPath: () => "/tmp/unreachable-rework.sock",
      }));
      const { default: plugin } = await import("./opencode/plugins/sandbox-tools.ts");
      const ctx = { sessionID: "orch", directory: "/tmp/sweep-project", agent: "gentle-orchestrator", ask: async () => { asks++; } };
      await plugin().tool.host_stage_rework.execute(
        { chainID: "c0123456789ab", stage: 2, note: "fix", projectDir: "/etc", lineage: "review-x", result: "y", attempt: 3 }, ctx);
      console.log(JSON.stringify({ requests, asks }));
    `;
    const child = Bun.spawn(["bun", "-e", source], { cwd: `${import.meta.dir}/../..`, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (exitCode !== 0) throw new Error(`rework probe failed: ${stderr}`);
    expect(JSON.parse(stdout.trim().split("\n").pop()!)).toEqual({
      requests: [["stageRework", "orch", { projectDir: "/tmp/sweep-project", chainID: "c0123456789ab", stage: 2, note: "fix" }]],
      asks: 0,
    });
  });

  test("both fragments deny it and the client waits 130 s", async () => {
    for (const dir of ["opencode/config-fragments", "opencode/plugins-v2/config-fragments"]) {
      const text = readFileSync(resolve(import.meta.dir, "../..", dir, "sandbox-permissions.jsonc"), "utf8");
      expect(text).toContain('"host_stage_rework": "deny"');
    }
    const client = readFileSync(resolve(import.meta.dir, "../../opencode/plugins/lib/broker-client.ts"), "utf8");
    expect(client).toContain("stageRework: 130_000");
  });
});
