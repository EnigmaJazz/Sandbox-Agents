/**
 * Q203: an ordinary review START (owner approval, or a chain at the project root) sends every value that
 * gentle-ai 5.3.0 requires with `--target`, and refuses a disagreement before it spends the consent.
 *
 * The real `buildReviewStartOp`, consent store and `SddRuntimeExecutor` run over a real git repository. Only the
 * provider binary is a stand-in. Its refusals repeat the texts that gentle-ai 5.3.0 gives (observed 23/12/26).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { reviewConsentList, reviewConsentRecord } from "../src/review-consent.ts";
import { SddRuntimeExecutor } from "../src/sdd-runtime.ts";
import { buildReviewStartOp, type SddOpContext } from "../src/sdd-service.ts";
import type { OpContext } from "../src/service.ts";
import { chainCreate } from "../src/staging-chain.ts";
import { SessionStore } from "../src/state.ts";
import type { BrokerRequestEnvelope } from "../src/types.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const BINARY = "gentle-ai";
const IDENTITY = {
  contract: "gentle-ai.review-integration/v2",
  projection: "workspace",
  lineage: "review-0123456789abcdef",
} as const;

type Arg = { name: string; value: string };
type Edit = (args: Arg[]) => Arg[];

function git(dir: string, ...args: string[]): string {
  const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd: dir,
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function fixture(edit: Edit = (args) => args, removedFirst = false) {
  const base = mkdtempSync(join(tmpdir(), "q203-"));
  roots.push(base);
  const repo = join(base, "repo");
  const stateDir = join(base, "state");
  for (const dir of [repo, stateDir]) mkdirSync(dir);
  git(repo, "init", "--quiet", "-b", "main");
  for (const text of ["one\n", "two\n"]) {
    writeFileSync(join(repo, "a.txt"), text);
    git(repo, "add", "--all");
    git(repo, "commit", "--quiet", "-m", "change");
  }
  const baseRef = git(repo, "rev-parse", "HEAD~1");
  const tree = git(repo, "rev-parse", "HEAD^{tree}");
  const evidence = `v1:base-diff:workspace:${git(repo, "rev-parse", `${baseRef}^{tree}`)}:${tree}:sha256:${"a".repeat(64)}`;

  const starts: string[][] = [];
  const spawn: OpContext["git"]["spawn"] = async (argv, opts) => {
    if (argv[0] !== BINARY) {
      const result = spawnSync(argv[0]!, argv.slice(1), { cwd: opts?.cwd, encoding: "utf8" });
      return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr, timedOut: false };
    }
    if (argv[2] === "start") {
      starts.push([...argv]);
      const missing = ["--contract", "--projection", "--lineage"].find((flag) => !argv.includes(flag));
      const refusal =
        missing !== undefined
          ? `Error: review start --agent requires a negotiated ${missing}`
          : argv.includes("--committed-only")
            ? undefined
            : "negotiated base-diff START requires exactly --base-ref and --committed-only";
      return refusal === undefined
        ? { status: 0, stdout: JSON.stringify({ lineage_id: IDENTITY.lineage }), stderr: "", timedOut: false }
        : { status: 1, stdout: "", stderr: refusal, timedOut: false };
    }
    const envelope = {
      target_identity: "target-real",
      projection: { current_candidate_tree: tree },
      next_transition: {
        kind: "execute",
        execute: {
          operation: "review.start",
          arguments: edit([
            { name: "target", value: "target-real" },
            { name: "target-evidence", value: evidence },
            { name: "base-ref", value: baseRef },
            { name: "committed-only", value: "true" },
            ...Object.entries(IDENTITY).map(([name, value]) => ({ name, value })),
          ]),
        },
      },
    };
    return { status: 0, stdout: JSON.stringify(envelope), stderr: "", timedOut: false };
  };

  const projects = [
    ...(removedFirst ? [{ id: "removed", path: join(base, "removed-worktree") }] : []),
    { id: "repo", path: repo },
  ];
  const store = new SessionStore(stateDir);
  store.touch("orch", { agent: "gentle-orchestrator" });
  const ctx = {
    config: defaultConfig({ stateDir, projects }),
    store,
    git: { spawn, runnerMode: "real" as const },
  } as unknown as OpContext;
  const sddCtx = {
    ...ctx,
    sddRuntime: new SddRuntimeExecutor({ binary: BINARY, projects, spawn }),
  } as unknown as SddOpContext;
  const start = (extra: Record<string, unknown> = {}) =>
    buildReviewStartOp(sddCtx)({
      version: 1,
      id: "q203",
      operation: "reviewStart",
      sessionID: "orch",
      payload: { projectDir: repo, baseRef, agent: "opencode", ...extra },
    } as BrokerRequestEnvelope) as Promise<Record<string, unknown>>;
  return {
    starts,
    start,
    /** Record the owner's consent for the exact tree and make the chain that uses it. */
    chain: () => {
      reviewConsentRecord(ctx, "repo", { labels: [`change-a:${tree}`], note: "owner confirmed" });
      return chainCreate(ctx, { projectID: "repo", lane: "feature", label: "change-a" }).id;
    },
    /** Record the owner's consent for the exact commit. */
    direct: () => {
      reviewConsentRecord(ctx, "repo", {
        labels: ["change-a"],
        note: "owner confirmed",
        candidate: { kind: "commit", sha: git(repo, "rev-parse", "HEAD") },
      });
    },
    events: () => reviewConsentList(ctx, "repo").records.flatMap((r) => r.events.map((e) => e.event)),
  };
}

function expectNegotiated(starts: string[][]): void {
  expect(starts).toHaveLength(1);
  const argv = starts[0]!;
  for (const [key, value] of Object.entries({ ...IDENTITY, target: "target-real" })) {
    expect(argv.filter((x) => x === `--${key}`)).toHaveLength(1);
    expect(argv[argv.indexOf(`--${key}`) + 1]).toBe(value);
  }
  expect(argv.filter((x) => x === "--committed-only")).toHaveLength(1);
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return String(error);
  }
  throw new Error("expected a refusal");
}

const without = (name: string): Edit => (args) => args.filter((arg) => arg.name !== name);
const withValue = (name: string, value: string): Edit => (args) =>
  args.map((arg) => (arg.name === name ? { name, value } : arg));

/** The caller omits everything, sends committedOnly only, or repeats the negotiated values. */
const CALLERS = [
  ["omits the values", {}],
  ["sends committedOnly only", { committedOnly: true }],
  ["sends equal values", { ...IDENTITY, committedOnly: true }],
] as const;

const REFUSED = [
  ["no contract", without("contract"), {}],
  ["no lineage", without("lineage"), {}],
  ["no committed-only", without("committed-only"), {}],
  ["committed-only false", withValue("committed-only", "false"), {}],
  ["an unknown contract", withValue("contract", "other/v9"), {}],
  ["a caller contract that disagrees", undefined, { contract: "gentle-ai.review-integration/v1" }],
  ["a caller lineage that disagrees", undefined, { lineage: "review-fedcba9876543210" }],
  ["a caller committedOnly of false", undefined, { committedOnly: false }],
] as const;

/** A START that the broker's own argument check refuses; the negotiation does not see these fields. */
const INVALID = [
  ["focus with lenses", { focus: "risk", lenses: "reliability", lensesReason: "Check output" }, "lenses replaces focus"],
  ["an unknown locale", { locale: "xx" }, "locale"],
] as const;

describe("Q203: chain START at the project root", () => {
  test.each(CALLERS)("starts when the caller %s", async (_name, extra) => {
    const f = fixture();
    const started = await f.start({ chainID: f.chain(), ...extra });
    expect(started.status).toBe(0);
    expectNegotiated(f.starts);
    expect(f.events()).toEqual(["RECORDED", "RESERVED", "CONSUMED"]);
  });

  test.each(REFUSED)("refuses %s before the reservation", async (_name, edit, extra) => {
    const f = fixture(edit);
    const chainID = f.chain();
    expect(await refusal(f.start({ chainID, ...extra }))).toContain("CONSENT_START_REFUSED");
    expect(f.starts).toHaveLength(0);
    expect(f.events()).toEqual(["RECORDED"]);
  });
});

describe("Q203: arguments that START always refuses", () => {
  test.each(INVALID)("a chain START with %s spends no consent", async (_name, extra, expected) => {
    const f = fixture();
    expect(await refusal(f.start({ chainID: f.chain(), ...extra }))).toContain(expected);
    expect(f.starts).toHaveLength(0);
    expect(f.events()).toEqual(["RECORDED"]);
  });

  test.each(INVALID)("%s does not reach the owner prompt", async (_name, extra, expected) => {
    expect(await refusal(fixture().start(extra))).toContain(expected);
  });

  test("a direct START with focus and lenses spends no consent", async () => {
    const f = fixture();
    f.direct();
    expect(await refusal(f.start({ committedOnly: true, ...INVALID[0][1] }))).toContain(INVALID[0][2]);
    expect(f.events()).toEqual(["RECORDED"]);
  });
});

describe("Q203: pinned direct START", () => {
  test("starts with the negotiated values", async () => {
    const f = fixture();
    f.direct();
    expect((await f.start({ committedOnly: true })).status).toBe(0);
    expectNegotiated(f.starts);
  });

  test.each([
    ["no committed-only", without("committed-only"), {}, "committed-only"],
    ["a caller target evidence that disagrees", undefined, { target: "target-real", targetEvidence: "v1:other" }, "evidence"],
  ] as const)("never dispatches with %s", async (_name, edit, extra, expected) => {
    const f = fixture(edit);
    f.direct();
    expect(await refusal(f.start({ committedOnly: true, ...extra }))).toContain(expected);
    expect(f.starts).toHaveLength(0);
  });
});

test("Q203: a removed project before the live project does not stop a START", async () => {
  const f = fixture(undefined, true);
  expect((await f.start({ chainID: f.chain() })).status).toBe(0);
});

describe("Q203: owner-approved START", () => {
  test("the owner prompt names the committed scope that START uses", async () => {
    const pending = await fixture().start();
    expect(pending.approvalContext).toMatchObject({ committedOnly: true, projection: "workspace" });
  });

  test.each(CALLERS)("starts when the caller %s", async (_name, extra) => {
    const f = fixture();
    const pending = await f.start(extra);
    expect(pending.kind).toBe("owner_consent_required");
    const started = await f.start({ ...extra, hostApproval: { approvalID: pending.approvalID } });
    expect(started.status).toBe(0);
    expectNegotiated(f.starts);
  });

  test.each(REFUSED)("refuses %s before the owner prompt", async (_name, edit, extra) => {
    const f = fixture(edit);
    expect(await refusal(f.start(extra))).toContain("CONSENT_START_REFUSED");
    expect(f.starts).toHaveLength(0);
  });
});
