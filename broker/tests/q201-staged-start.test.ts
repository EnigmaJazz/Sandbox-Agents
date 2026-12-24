/**
 * Q201 U4 (S12-S18; T5, T6, T7): staged assessment and START from the plain
 * project directory, with real git commits. Only the provider is a stand-in.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readLineageOwner } from "../src/advisor-lineages.ts";
import { defaultConfig } from "../src/config.ts";
import { SddRuntimeExecutor } from "../src/sdd-runtime.ts";
import { reviewClonePathFor } from "../src/review-clone.ts";
import { reserveReviewConsent, reviewConsentRecord, reviewConsentRevoke } from "../src/review-consent.ts";
import { buildReviewAssessOp, buildReviewStartOp, type SddOpContext } from "../src/sdd-service.ts";
import type { OpContext } from "../src/service.ts";
import { SessionStore } from "../src/state.ts";
import { chainCreate, stageRef } from "../src/staging-chain.ts";
import type { BrokerRequestEnvelope } from "../src/types.ts";

type NegotiatedArg = { name: string; value: string };

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function git(dir: string, ...args: string[]): string {
  const r = spawnSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "q201",
      GIT_AUTHOR_EMAIL: "q201@example.invalid",
      GIT_COMMITTER_NAME: "q201",
      GIT_COMMITTER_EMAIL: "q201@example.invalid",
    },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return (r.stdout ?? "").trim();
}
function put(dir: string, path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}
const SUB_A = "1".repeat(40);
const SUB_B = "2".repeat(40);

type Change = (dir: string) => void;
const addInScope: Change = (dir) => {
  put(dir, "src/new.txt", "new\n");
  git(dir, "add", "src/new.txt");
};

interface Options {
  change?: Change;
  worktree?: boolean;
  label?: string | null;
  chainProjectID?: string;
}

const START_IDENTITY = {
  contract: "gentle-ai.review-integration/v2",
  projection: "workspace",
  lineage: "review-0123456789abcdef",
};

/** One chain with one READY stage; the plain directory stays at the baseline. */
function fixture(options: Options = {}) {
  const base = mkdtempSync(join(tmpdir(), "q201-u4-"));
  roots.push(base);
  const repo = join(base, "repo");
  const stateDir = join(base, "state");
  mkdirSync(repo);
  mkdirSync(stateDir);
  git(repo, "init", "--quiet", "-b", "main");
  put(repo, "src/a.txt", "a\n");
  put(repo, "src/b.txt", "b\n");
  put(repo, "docs/x.txt", "x content\n");
  put(repo, "docs/y.txt", "y content\n");
  put(repo, ".gitmodules", '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = all\n');
  git(repo, "add", "--all");
  git(repo, "update-index", "--add", "--cacheinfo", `160000,${SUB_A},sub`);
  mkdirSync(join(repo, "sub"));
  git(repo, "commit", "--quiet", "-m", "baseline");
  const baseline = git(repo, "rev-parse", "HEAD");
  const config = defaultConfig({ stateDir, projects: [{ id: "repo", path: repo }] });
  const store = new SessionStore(stateDir);
  const providerCalls: string[][] = [];
  const spawn: OpContext["git"]["spawn"] = async (argv, opts) => {
    if (argv[0] === config.sddRuntime.binary) {
      providerCalls.push([...argv]);
      return { status: 0, stdout: JSON.stringify({ tier: "high", review_due: true }), stderr: "", timedOut: false };
    }
    const r = spawnSync(argv[0]!, argv.slice(1), {
      cwd: opts?.cwd ?? process.cwd(),
      encoding: "utf8",
      env: { ...process.env, ...(opts?.env ?? {}) },
    });
    return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut: false };
  };
  const ctx = { config, store, git: { spawn, runnerMode: "real" as const } } as unknown as OpContext;
  store.touch("orch", { agent: "gentle-orchestrator" });

  let dir = repo;
  let projectID = "repo";
  if (options.worktree) {
    const root = join(base, "wtroot");
    dir = join(root, "proj", "feat");
    mkdirSync(dirname(dir), { recursive: true });
    git(repo, "worktree", "add", "--quiet", "-b", "feat", dir);
    git(repo, "worktree", "add", "--quiet", "-b", "other", join(root, "proj", "other"));
    config.projects.push({ id: "wt", path: root });
    projectID = "wt~proj~feat";
  }
  const chain = chainCreate(ctx, {
    projectID: options.chainProjectID ?? projectID,
    lane: "feature",
    ...(options.label === null ? {} : { label: options.label ?? "q201" }),
  });

  /** Commit a change on top of the baseline and pin it as one stage attempt. */
  function stage(change: Change, n = 1, attempt = 1, pin = true): string {
    git(dir, "reset", "--quiet", "--hard", baseline);
    change(dir);
    git(dir, "commit", "--quiet", "--allow-empty", "-m", `stage ${n}.${attempt}`);
    const result = git(dir, "rev-parse", "HEAD");
    git(dir, "reset", "--quiet", "--hard", baseline);
    if (pin) git(repo, "update-ref", stageRef(chain.id, n, attempt), result);
    store.touch(`worker-${n}-${attempt}`, { agent: "worker", chain: { id: chain.id, n, attempt, baseline } });
    return result;
  }
  const result = stage(options.change ?? addInScope);
  const consentPath = join(stateDir, "review-consent", `${projectID}.json`);
  const bytes = () => readFileSync(consentPath, "utf8");
  const records = () =>
    (JSON.parse(bytes()) as { records: Array<{ label: string; events: Array<{ event: string }> }> }).records;
  const consent = (paths: string[] = ["src/**"], maxReviews = 3, label = "q201", id = projectID) =>
    reviewConsentRecord(ctx, id, { labels: [label], note: "q201 u4", paths, maxReviews });

  const calls: Array<{ payload: Record<string, unknown>; options?: unknown }> = [];
  const hooks: { onCandidate?: () => void } = {};
  let lineages = 0;
  const sddCtx = {
    ...ctx,
    sddRuntime: {
      reviewStartCandidate: async (payload: Record<string, unknown>) => {
        hooks.onCandidate?.();
        const clone = payload.projectDir as string;
        const baseTree = git(clone, "rev-parse", `${payload.baseRef}^{tree}`);
        const candidateTree = git(clone, "rev-parse", "HEAD^{tree}");
        return {
          target: "target-staged",
          targetEvidence: `v1:base-diff:staged:${baseTree}:${candidateTree}:sha256:${"a".repeat(64)}`,
          candidateTree,
          baseTree,
          baseSelector: payload.baseRef,
          ...(payload.includeStartIdentity === true ? { startIdentity: START_IDENTITY } : {}),
        };
      },
      reviewStart: async (payload: Record<string, unknown>, opts?: unknown) => {
        for (const [key, value] of Object.entries(START_IDENTITY)) {
          if (payload[key] !== value) throw new Error(`review start requires the negotiated ${key}`);
        }
        calls.push({ payload, options: opts });
        return { status: 0, json: { lineage_id: `review-u4n${++lineages}` } };
      },
    },
  } as unknown as SddOpContext;
  const request = (operation: string, payload: Record<string, unknown>, sessionID = "orch") =>
    ({ version: 1, id: "q201-u4", operation, sessionID, agent: "gentle-orchestrator", payload }) as BrokerRequestEnvelope;
  const start = (extra: Record<string, unknown> = {}) =>
    buildReviewStartOp(sddCtx)(request("reviewStart", {
      projectDir: dir, baseRef: baseline, chainID: chain.id, stage: 1, committedOnly: true, agent: "opencode", ...extra,
    }));
  const assess = (extra: Record<string, unknown> = {}, sessionID = "orch") =>
    buildReviewAssessOp(sddCtx)(request("reviewAssess", { projectDir: dir, chainID: chain.id, stage: 1, ...extra }, sessionID));
  const clonePath = (n = 1, attempt = 1) => reviewClonePathFor(stateDir, projectID, chain.id, n, attempt);
  const reject = () => {
    mkdirSync(join(stateDir, "chains"), { recursive: true });
    writeFileSync(
      join(stateDir, "chains", `${chain.id}.decisions.json`),
      JSON.stringify({ events: [{ n: 1, event: "REJECTED", result, at: new Date().toISOString(), by: { sessionID: "orch", agent: "stage-review" } }] }),
    );
  };
  return {
    repo, dir, projectID, ctx, store, chain, baseline, result, stage, reject, consent,
    revoke: () => reviewConsentRevoke(ctx, projectID, { labels: ["q201"], note: "stop" }),
    bytes, records, calls, providerCalls, hooks, start, assess, clonePath, spawn, sddCtx,
  };
}
type Fixture = ReturnType<typeof fixture>;

async function refusal(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("expected a refusal");
}

/** A refusal before any spend: the store bytes and the provider stay untouched. */
async function refusedUnspent(f: Fixture, extra: Record<string, unknown>, expected: string): Promise<void> {
  const before = f.bytes();
  expect(await refusal(() => f.start(extra))).toContain(expected);
  expect(f.bytes()).toBe(before);
  expect(f.calls).toHaveLength(0);
}

const eventNames = (f: Fixture, label = "q201") =>
  f.records().find((record) => record.label === label)!.events.map((event) => event.event);

const UNFUNDED = "the staged review's chain consent cannot fund this start";
const SPENT_ONCE = ["RECORDED", "RESERVED", "CONSUMED"];

describe("T5 (S11, S12, S14)", () => {
  test("a staged START derives the clone and the lineage records it", async () => {
    const f = fixture();
    f.consent();
    await f.start();
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.payload.projectDir).toBe(f.clonePath());
    expect(f.calls[0]!.payload).not.toHaveProperty("chainID");
    expect(f.calls[0]!.payload).not.toHaveProperty("stage");
    expect(readLineageOwner(f.ctx, "repo", "review-u4n1")?.clone).toMatchObject({ path: f.clonePath(), result: f.result });
    expect(eventNames(f)).toEqual(SPENT_ONCE);
  });

  test("a worktree chain starts under its virtual id", async () => {
    const f = fixture({ worktree: true });
    f.consent();
    await f.start();
    expect(readLineageOwner(f.ctx, "wt", "review-u4n1")?.clone).toMatchObject({ projectID: f.projectID, path: f.clonePath() });
  });

  test.each(["repo", "wt~proj~other"])("a chain of %s cannot start from the feat worktree", async (chainProjectID) => {
    const f = fixture({ worktree: true, chainProjectID });
    f.consent();
    await refusedUnspent(f, {}, "does not belong to this project");
    expect(await refusal(() => f.assess())).toContain("does not belong to this project");
    expect(f.providerCalls).toHaveLength(0);
  });

  test("refuses an unknown stage, a BUILDING stage and a REJECTED stage", async () => {
    const f = fixture();
    f.consent();
    await refusedUnspent(f, { stage: 7 }, "has no stage 7");
    f.stage(addInScope, 2, 1, false);
    await refusedUnspent(f, { stage: 2 }, "BUILDING");
    f.reject();
    await refusedUnspent(f, {}, "REJECTED");
  });

  test("refuses bad stage arguments and a clone path as projectDir", async () => {
    const f = fixture();
    f.consent();
    await refusedUnspent(f, { chainID: undefined }, "stage requires chainID");
    for (const stage of [0, 100, 1.5, "1", null]) await refusedUnspent(f, { stage }, "stage must be an integer from 1 to 99");
    await refusedUnspent(f, { committedOnly: false }, "requires committedOnly");
    await refusedUnspent(f, { workspaceOverlay: true }, "requires committedOnly");
    await refusedUnspent(f, { agent: undefined }, "a review start requires agent");
    await refusedUnspent(f, { baseRef: f.result }, "does not resolve to the staged baseline");
    await f.start();
    expect(f.calls).toHaveLength(1);
    const before = f.bytes();
    // The derived clone exists now; a caller still cannot name it with a stage.
    expect(await refusal(() => f.start({ projectDir: f.clonePath() }))).toContain("not an approved project root");
    expect(f.bytes()).toBe(before);
  });
});

describe("S13 staged assessment", () => {
  test("assesses the pinned stage in the clone and returns the provider envelope", async () => {
    const f = fixture();
    expect(await f.assess()).toEqual({ status: 0, json: { tier: "high", review_due: true } });
    expect(f.providerCalls).toHaveLength(1);
    expect(f.providerCalls[0]).toContain(f.clonePath());
    expect(f.providerCalls[0]).toContain(f.baseline);
    expect(f.providerCalls[0]).toContain("--committed-only");
  });

  test.each([
    ["baseRef", "0".repeat(40)],
    ["untrackedScope", "exclude"],
    ["expectedUntrackedInventory", "sha256:x"],
    ["intendedUntracked", ["a"]],
  ])("refuses %s with a stage", async (key, value) => {
    const f = fixture();
    expect(await refusal(() => f.assess({ [key]: value }))).toContain(`${key} is not accepted with a stage`);
    expect(f.providerCalls).toHaveLength(0);
  });

  test("refuses chainID without stage, stage without chainID and a non-orchestrator session", async () => {
    const f = fixture();
    expect(await refusal(() => f.assess({ stage: undefined }))).toContain("chainID requires stage");
    expect(await refusal(() => f.assess({ chainID: undefined }))).toContain("stage requires chainID");
    f.store.touch("reader", { agent: "stage-review" });
    expect(await refusal(() => f.assess({}, "reader"))).toContain("host mutation tool");
    expect(f.providerCalls).toHaveLength(0);
  });
});

const inScope: Array<[string, Change]> = [
  ["add", addInScope],
  ["edit", (dir) => { put(dir, "src/a.txt", "changed\n"); git(dir, "add", "src/a.txt"); }],
  ["delete", (dir) => { git(dir, "rm", "--quiet", "src/b.txt"); }],
  ["mode change", (dir) => { chmodSync(join(dir, "src/a.txt"), 0o755); git(dir, "add", "src/a.txt"); }],
];
const outOfScope: Array<[string, Change, string]> = [
  ["a rename from outside", (dir) => { git(dir, "mv", "docs/x.txt", "src/x.txt"); }, '"docs/x.txt"'],
  ["a rename to outside", (dir) => { git(dir, "mv", "src/a.txt", "docs/a.txt"); }, '"docs/a.txt"'],
  ["a deletion outside", (dir) => { git(dir, "rm", "--quiet", "docs/y.txt"); }, '"docs/y.txt"'],
  ["a mode change outside", (dir) => { chmodSync(join(dir, "docs/x.txt"), 0o755); git(dir, "add", "docs/x.txt"); }, '"docs/x.txt"'],
  ["a submodule change with ignore=all", (dir) => { addInScope(dir); git(dir, "update-index", "--cacheinfo", `160000,${SUB_B},sub`); }, '"sub"'],
  ["a path with a leading space", (dir) => { put(dir, " src/z.txt", "z\n"); git(dir, "add", " src/z.txt"); }, '" src/z.txt"'],
];

describe("T6 (S16-S18)", () => {
  test.each(inScope)("in scope: %s spends one review", async (_name, change) => {
    const f = fixture({ change });
    f.consent();
    await f.start();
    expect(f.calls).toHaveLength(1);
    expect(eventNames(f)).toEqual(SPENT_ONCE);
  });

  test.each(outOfScope)("out of scope: %s writes nothing", async (_name, change, escaped) => {
    const f = fixture({ change });
    f.consent();
    await refusedUnspent(f, {}, "CONSENT_PATHS_OUT_OF_SCOPE");
    expect(await refusal(() => f.start())).toContain(escaped);
    // Positive control: the same content starts when the owner signed those paths.
    f.revoke();
    f.consent(["src/**", " src/**", "docs/**", "sub"]);
    await f.start();
    expect(f.calls).toHaveLength(1);
  });

  test("names at most 10 escaped paths", async () => {
    const f = fixture({
      change: (dir) => {
        for (let i = 10; i < 25; i++) put(dir, `docs/n${i}.txt`, "n\n");
        git(dir, "add", "docs");
      },
    });
    f.consent();
    const message = await refusal(() => f.start());
    expect(message.match(/docs\/n\d+\.txt/g)).toHaveLength(10);
  });

  test("an empty changed list is refused", async () => {
    const f = fixture({ change: () => {} });
    f.consent();
    await refusedUnspent(f, {}, "CONSENT_PATHS_UNVERIFIED");
  });

  test.each([
    ["a failed", { status: 128 }],
    ["a cut", { outputTruncated: true }],
    ["a timed out", { timedOut: true }],
    ["an incomplete", { stdout: "src/new.txt" }],
  ])("%s list is refused, also with an exact-tree record", async (_name, fault) => {
    const f = fixture();
    f.consent();
    const tree = git(f.repo, "rev-parse", `${f.result}^{tree}`);
    reviewConsentRecord(f.ctx, "repo", { labels: [`q201:${tree}`], note: "tree" });
    f.sddCtx.git = {
      ...f.sddCtx.git,
      spawn: async (argv, opts) => {
        const real = await f.spawn(argv, opts);
        return argv.includes("--ignore-submodules=none") && argv.includes("--name-only") ? { ...real, ...fault } : real;
      },
    };
    await refusedUnspent(f, {}, "CONSENT_PATHS_UNVERIFIED");
    f.sddCtx.git = { ...f.sddCtx.git, spawn: f.spawn };
    await f.start();
    expect(f.calls).toHaveLength(1);
  });

  test("attempt 2 spends a second review and review N+1 is refused", async () => {
    const f = fixture();
    f.consent(["src/**"], 2);
    await f.start();
    f.reject();
    f.stage((dir) => { put(dir, "src/new.txt", "second\n"); git(dir, "add", "src/new.txt"); }, 1, 2);
    await f.start();
    expect(f.calls[1]!.payload.projectDir).toBe(f.clonePath(1, 2));
    expect(eventNames(f)).toEqual([...SPENT_ONCE, "RESERVED", "CONSUMED"]);
    const before = f.bytes();
    expect(await refusal(() => f.start())).toContain(UNFUNDED);
    expect(f.bytes()).toBe(before);
    expect(f.calls).toHaveLength(2);
  });

  test.each([
    ["revoked", (f: Fixture) => { f.revoke(); }, UNFUNDED],
    ["re-armed with other paths", (f: Fixture) => { f.revoke(); f.consent(["docs/**"]); }, "CONSENT_PATHS_OUT_OF_SCOPE"],
  ] as Array<[string, (f: Fixture) => void, string]>)("the record is read after the last provider await: %s", async (_name, change, expected) => {
    const f = fixture();
    f.consent();
    f.hooks.onCandidate = () => change(f);
    expect(await refusal(() => f.start())).toContain(expected);
    expect(eventNames(f)).not.toContain("RESERVED");
    expect(f.calls).toHaveLength(0);
  });
});

describe("T7 (S17, S18)", () => {
  test("a consent for another label or another worktree funds nothing", async () => {
    const f = fixture();
    f.consent(["src/**"], 3, "another");
    await refusedUnspent(f, {}, UNFUNDED);
    f.consent();
    await f.start();
    expect(f.calls).toHaveLength(1);

    const w = fixture({ worktree: true });
    w.consent(["src/**"], 3, "q201", "wt~proj~other");
    expect(await refusal(() => w.start())).toContain(UNFUNDED);
    expect(w.calls).toHaveLength(0);
    w.consent();
    await w.start();
    expect(w.calls).toHaveLength(1);
  });

  test("a chain without a label cannot start", async () => {
    const f = fixture({ label: null });
    f.consent();
    await refusedUnspent(f, {}, "CONSENT_START_REFUSED");
  });

  test("an old plain-label record without paths funds nothing", async () => {
    const f = fixture();
    reviewConsentRecord(f.ctx, "repo", { labels: ["q201"], note: "old", maxReviews: 3 });
    await refusedUnspent(f, {}, "CONSENT_CANDIDATE_TREE_MISMATCH");
  });

  test("an exact-tree record is used before a path record", async () => {
    const f = fixture();
    f.consent();
    const label = `q201:${git(f.repo, "rev-parse", `${f.result}^{tree}`)}`;
    reviewConsentRecord(f.ctx, "repo", { labels: [label], note: "tree" });
    await f.start();
    expect(eventNames(f, label)).toEqual(SPENT_ONCE);
    expect(eventNames(f)).toEqual(["RECORDED"]);
  });

  test("a record for another tree does not block a path record", async () => {
    const f = fixture();
    reviewConsentRecord(f.ctx, "repo", { labels: [`q201:${"3".repeat(40)}`], note: "other tree" });
    await refusedUnspent(f, {}, "CONSENT_CANDIDATE_TREE_MISMATCH");
    f.consent();
    await f.start();
    expect(eventNames(f)).toEqual(SPENT_ONCE);
  });

  test("a clone-path START and a plain-root chain start cannot use a path record", async () => {
    const f = fixture();
    f.consent();
    await f.start(); // the positive control; it also leaves the derived clone
    const before = f.bytes();
    expect(await refusal(() => f.start({ projectDir: f.clonePath(), stage: undefined }))).toContain(UNFUNDED);
    expect(await refusal(() => f.start({ stage: undefined }))).toContain("the chain's stored consent cannot fund this start");
    expect(f.bytes()).toBe(before);
    expect(f.calls).toHaveLength(1);
  });

  test("a direct START cannot use a path record", async () => {
    const f = fixture();
    f.consent();
    const before = f.bytes();
    const outcome = await f.start({ chainID: undefined, stage: undefined }).then(
      (value) => JSON.stringify(value),
      (error: Error) => error.message,
    );
    expect(outcome).toMatch(/owner_consent_required|CONSENT_/);
    expect(f.bytes()).toBe(before);
    expect(f.calls).toHaveLength(0);
    await f.start(); // the positive control
    expect(eventNames(f)).toEqual(SPENT_ONCE);
  });

  test("an APPROVED stage starts through the staged route", async () => {
    const f = fixture();
    f.consent();
    mkdirSync(join(f.ctx.config.stateDir, "chains"), { recursive: true });
    writeFileSync(
      join(f.ctx.config.stateDir, "chains", `${f.chain.id}.decisions.json`),
      JSON.stringify({ events: [{ n: 1, event: "APPROVED", result: f.result, at: new Date().toISOString(), by: { sessionID: "orch", agent: "stage-review" } }] }),
    );
    await f.start();
    expect(f.calls).toHaveLength(1);
    expect(eventNames(f)).toEqual(SPENT_ONCE);
  });

  /** The real executor over a provider stand-in that behaves like gentle-ai 5.3.0 on `--target`. */
  function realRuntime(f: Fixture, edit: (args: NegotiatedArg[]) => NegotiatedArg[] = (args) => args): string[][] {
    const providerArgv: string[][] = [];
    const binary = f.ctx.config.sddRuntime.binary;
    const spawn: OpContext["git"]["spawn"] = async (argv, opts) => {
      if (argv[0] !== binary) return f.spawn(argv, opts);
      providerArgv.push([...argv]);
      if (argv[2] !== "status") {
        const missing = ["--contract", "--projection", "--lineage"].find((flag) => !argv.includes(flag));
        return missing === undefined
          ? { status: 0, stdout: JSON.stringify({ lineage_id: "review-u4real" }), stderr: "", timedOut: false }
          : { status: 1, stdout: "", stderr: `Error: review start --agent requires a negotiated ${missing}`, timedOut: false };
      }
      const clone = f.clonePath();
      const tree = git(clone, "rev-parse", "HEAD^{tree}");
      const evidence = `v1:base-diff:workspace:${git(clone, "rev-parse", `${f.baseline}^{tree}`)}:${tree}:sha256:${"a".repeat(64)}`;
      const preflight = {
        target_identity: "target-real",
        projection: { current_candidate_tree: tree },
        next_transition: {
          kind: "execute",
          execute: {
            operation: "review.start",
            arguments: edit([
              { name: "target", value: "target-real" },
              { name: "target-evidence", value: evidence },
              { name: "base-ref", value: f.baseline },
              { name: "committed-only", value: "true" },
              ...Object.entries(START_IDENTITY).map(([name, value]) => ({ name, value })),
            ]),
          },
        },
      };
      return { status: 0, stdout: JSON.stringify(preflight), stderr: "", timedOut: false };
    };
    f.sddCtx.sddRuntime = new SddRuntimeExecutor({ binary, projects: f.ctx.config.projects, spawn });
    return providerArgv;
  }

  test("the real runtime executor sends the negotiated contract, projection and lineage", async () => {
    const f = fixture();
    f.consent();
    const providerArgv = realRuntime(f);
    await f.start({ lenses: "risk,reliability", lensesReason: "consent guard" });
    expect(eventNames(f)).toEqual(SPENT_ONCE);
    const started = providerArgv.filter((argv) => argv[2] === "start");
    expect(started).toHaveLength(1);
    expect(started[0]).toContain("--committed-only");
    expect(started[0]).toContain("target-real");
    for (const [key, value] of Object.entries(START_IDENTITY)) {
      expect(started[0]!.filter((x) => x === `--${key}`)).toHaveLength(1);
      expect(started[0]![started[0]!.indexOf(`--${key}`) + 1]).toBe(value);
    }
  });

  test("caller values equal to the negotiated values are accepted", async () => {
    const f = fixture();
    f.consent();
    const providerArgv = realRuntime(f);
    await f.start({ ...START_IDENTITY });
    expect(eventNames(f)).toEqual(SPENT_ONCE);
    expect(providerArgv.filter((argv) => argv[2] === "start")).toHaveLength(1);
  });

  const without = (name: string) => (args: NegotiatedArg[]) => args.filter((arg) => arg.name !== name);
  const withValue = (name: string, value: string) => (args: NegotiatedArg[]) =>
    args.map((arg) => (arg.name === name ? { name, value } : arg));
  test.each([
    ["no contract", without("contract"), {}, "missing or duplicate negotiated contract"],
    ["no projection", without("projection"), {}, "missing or duplicate negotiated projection"],
    ["no lineage", without("lineage"), {}, "missing or duplicate negotiated lineage"],
    ["an unknown contract", withValue("contract", "other/v9"), {}, "negotiated START contract"],
    ["a staged projection", withValue("projection", "staged"), {}, "negotiated START projection"],
    ["a malformed lineage", withValue("lineage", "not-a-lineage"), {}, "not a canonical review lineage"],
    ["a caller contract that disagrees", undefined, { contract: "gentle-ai.review-integration/v1" }, "negotiated START contract"],
    ["a caller projection that disagrees", undefined, { projection: "staged" }, "negotiated"],
    ["a caller lineage that disagrees", undefined, { lineage: "review-fedcba9876543210" }, "does not match the requested lineage"],
  ] as const)("refuses %s before the reservation", async (_name, edit, extra, expected) => {
    const f = fixture();
    f.consent();
    const providerArgv = realRuntime(f, edit);
    const before = f.bytes();
    expect(await refusal(() => f.start(extra))).toContain(expected);
    expect(f.bytes()).toBe(before);
    expect(providerArgv.filter((argv) => argv[2] === "start")).toHaveLength(0);
  });
});

describe("U4 review corrections", () => {
  test("a lossy changed list is refused and spends nothing", async () => {
    const f = fixture();
    f.consent();
    f.sddCtx.git = {
      ...f.sddCtx.git,
      spawn: async (argv, opts) => {
        const real = await f.spawn(argv, opts);
        return argv.includes("--name-only") ? { ...real, stdoutLossy: true } : real;
      },
    };
    await refusedUnspent(f, {}, "CONSENT_PATHS_UNVERIFIED");
    f.sddCtx.git = { ...f.sddCtx.git, spawn: f.spawn };
    await f.start();
    expect(eventNames(f)).toEqual(SPENT_ONCE);
  });

  test("the consent module refuses an empty changed list for a path record", async () => {
    const f = fixture();
    f.consent();
    const before = f.bytes();
    const input = { projectID: "repo", chainID: f.chain.id, label: "q201" };
    expect(() => reserveReviewConsent(f.ctx, { ...input, changedPaths: [] })).toThrow("CONSENT_PATHS_UNVERIFIED");
    expect(f.bytes()).toBe(before);
    expect(reserveReviewConsent(f.ctx, { ...input, changedPaths: ["src/a.txt"] })).toBeDefined();
  });

  test("a staged assess refuses committedOnly other than true", async () => {
    const f = fixture();
    for (const committedOnly of [false, "true", 1, null]) {
      expect(await refusal(() => f.assess({ committedOnly }))).toContain("committedOnly");
    }
    expect(await f.assess({ committedOnly: true })).toMatchObject({ status: 0 });
  });
});
