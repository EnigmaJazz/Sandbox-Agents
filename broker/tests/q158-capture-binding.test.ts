/**
 * Q158 capture binding: a review capture belongs to the exact broker session
 * that started the external-lens lineage. The gate is marker-scoped, so
 * internal lineages keep their existing behaviour.
 *
 * Codes are asserted BY NAME; refusal messages must never echo a session id.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CAPTURE_LINEAGE_MISSING,
  CAPTURE_LINEAGE_NON_OWNER,
  CAPTURE_LINEAGE_UNKNOWN,
  CAPTURE_REVISION_MISMATCH,
  CAPTURE_REVISION_MISSING,
  CaptureBindingError,
  isExternalLensLineage,
  markExternalLensLineage,
  readLineageOwner,
  recordLineageOwner,
} from "../src/advisor-lineages.ts";
import { defaultConfig } from "../src/config.ts";
import { reviewConsentRecord } from "../src/review-consent.ts";
import { chainCreate } from "../src/staging-chain.ts";
import { resolveProjectID } from "../src/validation.ts";
import {
  assertCaptureOwner,
  buildReviewAcknowledgeApprovedOp,
  buildReviewCaptureCorrectionPlanOp,
  buildReviewCaptureRefuterOp,
  buildReviewCaptureResultOp,
  buildReviewCaptureUnachievableOp,
  buildReviewCaptureValidationOp,
  buildReviewStartOp,
  type SddOpContext,
} from "../src/sdd-service.ts";
import type { BrokerRequestEnvelope, SessionRecord } from "../src/types.ts";

/** Q196: the candidate tree the stub provider negotiates; the consent label names it. */
const CANDIDATE_TREE = "f".repeat(40);
const BASE_TREE = "e".repeat(40);
const ORCH = "gentle-orchestrator";
const OWNER = "ses_owner";
const OTHER = "ses_other";
/** A distinct descendant session: delegation is intentionally unsupported. */
const CHILD = "ses_child";
const LINEAGE = "review-d6d1312c5655c0de";
const REVISION = `sha256:${"a".repeat(64)}`;
const ROTATED = `sha256:${"c".repeat(64)}`;
const TARGET = `sha256:${"b".repeat(64)}`;
/** Q192: START names a full 40-hex commit id that the setup git seam resolves. */
const BASE_COMMIT = "a".repeat(40);

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Recorded {
  method: string;
  payload: Record<string, unknown>;
}

function ownerPath(stateDir: string, lineage = LINEAGE): string {
  return join(stateDir, "advisor", "repo", "external-lineages", `${lineage}.owner`);
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), "q158-"));
  roots.push(root);
  const projectPath = join(root, "repo");
  const stateDir = join(root, "state");
  /** A real directory the broker config does not register. */
  const unregistered = join(root, "outside");
  mkdirSync(projectPath);
  mkdirSync(unregistered);
  const calls: Recorded[] = [];
  const provider = { revision: REVISION, failed: false };
  const record = (method: string) => (payload: unknown) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return Promise.resolve({ status: 0, json: {}, stderr: "" });
  };
  const runtime = {
    calls,
    reviewStatus: async (payload: Record<string, unknown>) => {
      calls.push({ method: "reviewStatus", payload });
      if (provider.failed) return { status: 1, json: null, stderr: "unavailable" };
      return {
        status: 0,
        stderr: "",
        json: {
          next_transition: {
            kind: "collect",
            collect: { inputs: [{ arguments: [{ name: "expected-revision", value: provider.revision }] }] },
          },
        },
      };
    },
    reviewStartCandidate: async () => ({
      target: "target-root",
      targetEvidence: `v1:base-diff:workspace:${BASE_TREE}:${CANDIDATE_TREE}:sha256:${"c".repeat(64)}`,
      candidateTree: CANDIDATE_TREE,
      baseTree: BASE_TREE,
    }),
    reviewStart: async (payload: Record<string, unknown>) => {
      calls.push({ method: "reviewStart", payload });
      return { status: 0, stderr: "", json: { lineage_id: LINEAGE, state: "reviewing" } };
    },
    reviewCaptureResult: record("reviewCaptureResult"),
    reviewCaptureUnachievable: record("reviewCaptureUnachievable"),
    reviewAcknowledgeApproved: record("reviewAcknowledgeApproved"),
    reviewCaptureCorrectionPlan: record("reviewCaptureCorrectionPlan"),
    reviewCaptureRefuter: record("reviewCaptureRefuter"),
    reviewCaptureValidation: record("reviewCaptureValidation"),
  };
  const session = (sessionID: string): SessionRecord => ({
    sessionID,
    state: "HOST_READ_ONLY",
    agent: ORCH,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  const ctx = {
    config: defaultConfig({
      stateDir,
      projects: [{ id: "repo", path: projectPath }],
      readOnlyAgents: [ORCH],
    }),
    store: { get: (id: string) => (id === OWNER || id === OTHER || id === CHILD ? session(id) : undefined) },
    sddRuntime: runtime,
    pool: { allocations: [] },
    hostRead: { has: () => false },
    logger: {},
    resources: {},
    budget: {},
    adapter: {},
    git: {
      runnerMode: "planned",
      spawn: async (argv: string[]) => ({
        status: 0,
        stdout: argv.some((arg) => arg.endsWith("^{commit}"))
            ? `${BASE_COMMIT}\n`
            : argv.some((arg) => arg.endsWith("^{tree}")) ? `${BASE_TREE}\n` : "",
        stderr: "",
        timedOut: false,
      }),
    },
  } as unknown as SddOpContext;
  /**
   * Q173: a review start dispatches only when Q162 consent funds it or the owner
   * button approved it. An agentless external-lens start has NO owner-button
   * channel (F01), so the harness funds every start with one STORED chain label
   * that the broker resolves server-side and burns exactly once.
   */
  const fund = (projectID = "repo"): string => {
    const label = "change-a";
    reviewConsentRecord(ctx, projectID, { labels: [`${label}:${CANDIDATE_TREE}`], note: "owner confirmed the review day" });
    return chainCreate(ctx, { projectID, lane: "feature", label }).id;
  };
  const mark = (owner = OWNER) => {
    recordLineageOwner(ctx, "repo", LINEAGE, owner, ORCH);
    markExternalLensLineage(ctx, "repo", LINEAGE);
  };
  const req = (operation: BrokerRequestEnvelope["operation"], sessionID: string, payload: Record<string, unknown>) =>
    ({ version: 1, id: "r", operation, sessionID, payload }) as BrokerRequestEnvelope;
  /** An ordinary (internal) start: no external-lens marker, ownership recorded. */
  const startInternal = async () => {
    await buildReviewStartOp(ctx)(
      req("reviewStart", OWNER, { projectDir: projectPath, agent: "opencode", baseRef: BASE_COMMIT, chainID: fund() }),
    );
  };
  /**
   * A linked worktree under the registered root: <root>/<project>/<name> with a
   * `.git` FILE whose verified back-link lives at <repo>/.git/worktrees/<name>.
   * A plain directory would resolve to the root id and never reproduce the
   * virtual `~` id this regression is about.
   */
  const linkedWorktree = () => {
    const worktreePath = join(projectPath, "project", "worktree");
    const gitEntry = join(root, "main", ".git", "worktrees", "worktree");
    mkdirSync(worktreePath, { recursive: true });
    mkdirSync(gitEntry, { recursive: true });
    writeFileSync(join(worktreePath, ".git"), `gitdir: ${gitEntry}\n`);
    writeFileSync(join(gitEntry, "gitdir"), `${join(worktreePath, ".git")}\n`);
    return worktreePath;
  };
  return { ctx, projectPath, stateDir, unregistered, calls, provider, mark, req, startInternal, linkedWorktree, fund };
}

const PAYLOADS: Record<string, Record<string, unknown>> = {
  reviewCaptureResult: { lineage: LINEAGE, expectedRevision: REVISION, inputJson: '{"findings":[]}' },
  reviewCaptureUnachievable: { lineage: LINEAGE, expectedRevision: REVISION, reason: "cannot inspect" },
  reviewCaptureCorrectionPlan: { lineage: LINEAGE, expectedRevision: REVISION, correctionLines: 3 },
  reviewCaptureRefuter: { lineage: LINEAGE, expectedRevision: REVISION, materialize: true },
  reviewCaptureValidation: { lineage: LINEAGE, expectedRevision: REVISION, execute: true },
  reviewAcknowledgeApproved: { lineage: LINEAGE, expectedRevision: REVISION, target: TARGET, token: "Approved-TOKEN" },
};

const BUILDERS: Record<string, (ctx: SddOpContext) => (req: BrokerRequestEnvelope) => Promise<unknown>> = {
  reviewCaptureResult: buildReviewCaptureResultOp,
  reviewCaptureUnachievable: buildReviewCaptureUnachievableOp,
  reviewCaptureCorrectionPlan: buildReviewCaptureCorrectionPlanOp,
  reviewCaptureRefuter: buildReviewCaptureRefuterOp,
  reviewCaptureValidation: buildReviewCaptureValidationOp,
  reviewAcknowledgeApproved: buildReviewAcknowledgeApprovedOp,
};

async function refusal(promise: Promise<unknown>): Promise<CaptureBindingError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(CaptureBindingError);
    return error as CaptureBindingError;
  }
  throw new Error("expected a CaptureBindingError refusal");
}

describe("the gate binds the owning session on every lineage", () => {
  test("an owning session passes every gated builder", async () => {
    for (const [operation, builder] of Object.entries(BUILDERS)) {
      const { ctx, projectPath, calls, mark, req } = setup();
      mark();
      if (operation === "reviewCaptureResult") {
        // A free-form capture on an external lineage is still refused one layer
        // later; reaching that refusal proves the ownership gate passed.
        await expect(
          builder(ctx)(req(operation, OWNER, { projectDir: projectPath, ...PAYLOADS[operation] })),
        ).rejects.toThrow(/external-lens/);
      } else {
        await builder(ctx)(req(operation, OWNER, { projectDir: projectPath, ...PAYLOADS[operation] }));
        expect(calls.filter((call) => call.method === operation)).toHaveLength(1);
      }
    }
  });

  test("a non-owner is refused with capture_lineage_non_owner and never reaches the runtime", async () => {
    for (const [operation, builder] of Object.entries(BUILDERS)) {
      const { ctx, projectPath, calls, mark, req } = setup();
      mark();
      const error = await refusal(builder(ctx)(req(operation, OTHER, { projectDir: projectPath, ...PAYLOADS[operation] })));
      expect(error.code).toBe(CAPTURE_LINEAGE_NON_OWNER);
      expect(calls.filter((call) => call.method === operation)).toHaveLength(0);
    }
  });

  test("a missing lineage is refused on every gated builder", async () => {
    for (const [operation, builder] of Object.entries(BUILDERS)) {
      const { ctx, projectPath, calls, mark, req } = setup();
      mark();
      const payload = { ...PAYLOADS[operation] };
      delete payload.lineage;
      const error = await refusal(builder(ctx)(req(operation, OWNER, { projectDir: projectPath, ...payload })));
      expect(error.code).toBe(CAPTURE_LINEAGE_MISSING);
      expect(calls.filter((call) => call.method === operation)).toHaveLength(0);
    }
  });

  test("a missing or mismatched revision is refused with its own code", async () => {
    const { ctx, projectPath, mark, req } = setup();
    mark();
    const missing = await refusal(
      buildReviewCaptureUnachievableOp(ctx)(
        req("reviewCaptureUnachievable", OWNER, { projectDir: projectPath, lineage: LINEAGE, reason: "cannot" }),
      ),
    );
    expect(missing.code).toBe(CAPTURE_REVISION_MISSING);
    const swapped = await refusal(
      buildReviewCaptureUnachievableOp(ctx)(
        req("reviewCaptureUnachievable", OWNER, {
          projectDir: projectPath,
          lineage: LINEAGE,
          expectedRevision: ROTATED,
          reason: "cannot",
        }),
      ),
    );
    expect(swapped.code).toBe(CAPTURE_REVISION_MISMATCH);
  });

  test("a legacy empty marker and a corrupt owner record are unknown, never migrated", async () => {
    const legacy = setup();
    markExternalLensLineage(legacy.ctx, "repo", LINEAGE);
    const noRecord = await refusal(
      buildReviewCaptureRefuterOp(legacy.ctx)(
        legacy.req("reviewCaptureRefuter", OWNER, { projectDir: legacy.projectPath, ...PAYLOADS.reviewCaptureRefuter }),
      ),
    );
    expect(noRecord.code).toBe(CAPTURE_LINEAGE_UNKNOWN);
    expect(readLineageOwner(legacy.ctx, "repo", LINEAGE)).toBeUndefined();

    const corrupt = setup();
    corrupt.mark();
    writeFileSync(ownerPath(corrupt.stateDir), "{not json", { mode: 0o600 });
    const unreadable = await refusal(
      buildReviewCaptureValidationOp(corrupt.ctx)(
        corrupt.req("reviewCaptureValidation", OWNER, {
          projectDir: corrupt.projectPath,
          ...PAYLOADS.reviewCaptureValidation,
        }),
      ),
    );
    expect(unreadable.code).toBe(CAPTURE_LINEAGE_UNKNOWN);
  });

  test("a provider status failure maps to unknown, never non-owner", async () => {
    const { ctx, projectPath, provider, mark, req } = setup();
    mark();
    provider.failed = true;
    const error = await refusal(
      buildReviewCaptureUnachievableOp(ctx)(
        req("reviewCaptureUnachievable", OWNER, { projectDir: projectPath, ...PAYLOADS.reviewCaptureUnachievable }),
      ),
    );
    expect(error.code).toBe(CAPTURE_LINEAGE_UNKNOWN);
  });

  test("a legitimate capture after a provider revision rotation passes", async () => {
    const { ctx, projectPath, provider, calls, mark, req } = setup();
    mark();
    provider.revision = ROTATED;
    await buildReviewCaptureValidationOp(ctx)(
      req("reviewCaptureValidation", OWNER, {
        projectDir: projectPath,
        ...PAYLOADS.reviewCaptureValidation,
        expectedRevision: ROTATED,
      }),
    );
    expect(calls.filter((call) => call.method === "reviewCaptureValidation")).toHaveLength(1);
  });

  test("no refusal message ever contains a session id", async () => {
    const { ctx, projectPath, mark, req } = setup();
    mark();
    const error = await refusal(
      buildReviewCaptureUnachievableOp(ctx)(
        req("reviewCaptureUnachievable", OTHER, { projectDir: projectPath, ...PAYLOADS.reviewCaptureUnachievable }),
      ),
    );
    expect(error.message).not.toContain(OWNER);
    expect(error.message).not.toContain(OTHER);
    expect(error.message).toContain(LINEAGE);
  });

  test("an unresolvable requesting session is non-owner, never a pass", async () => {
    const { ctx, projectPath, mark } = setup();
    mark();
    (ctx.store as unknown as { get: () => undefined }).get = () => undefined;
    const error = await refusal(
      assertCaptureOwner(ctx, {
        projectDir: projectPath,
        projectId: "repo",
        sessionID: "ses_vanished",
        operation: "reviewCaptureUnachievable",
        lineage: LINEAGE,
        expectedRevision: REVISION,
      }),
    );
    expect(error.code).toBe(CAPTURE_LINEAGE_NON_OWNER);
  });
});

describe("the internal-lineage bypass is gone: every lineage is gated", () => {
  test("an unowned ordinary lineage is unknown, a started one binds its owner, a foreign session is refused", async () => {
    const unowned = setup();
    const unknown = await refusal(
      buildReviewCaptureUnachievableOp(unowned.ctx)(
        unowned.req("reviewCaptureUnachievable", OWNER, {
          projectDir: unowned.projectPath,
          ...PAYLOADS.reviewCaptureUnachievable,
          lineage: "review-0123456789abcdef",
        }),
      ),
    );
    expect(unknown.code).toBe(CAPTURE_LINEAGE_UNKNOWN);
    expect(unowned.calls.filter((call) => call.method === "reviewCaptureUnachievable")).toHaveLength(0);

    const owned = setup();
    await owned.startInternal();
    expect(readLineageOwner(owned.ctx, "repo", LINEAGE)).toMatchObject({ sessionID: OWNER });
    // The marker still means external-lens; ownership is recorded without it.
    expect(isExternalLensLineage(owned.ctx, "repo", LINEAGE)).toBe(false);
    await buildReviewCaptureUnachievableOp(owned.ctx)(
      owned.req("reviewCaptureUnachievable", OWNER, {
        projectDir: owned.projectPath,
        ...PAYLOADS.reviewCaptureUnachievable,
      }),
    );
    expect(owned.calls.filter((call) => call.method === "reviewCaptureUnachievable")).toHaveLength(1);

    const foreign = setup();
    await foreign.startInternal();
    const nonOwner = await refusal(
      buildReviewCaptureUnachievableOp(foreign.ctx)(
        foreign.req("reviewCaptureUnachievable", OTHER, {
          projectDir: foreign.projectPath,
          ...PAYLOADS.reviewCaptureUnachievable,
        }),
      ),
    );
    expect(nonOwner.code).toBe(CAPTURE_LINEAGE_NON_OWNER);
    expect(foreign.calls.filter((call) => call.method === "reviewCaptureUnachievable")).toHaveLength(0);
  });

  test("an internal lineage refuses a missing or stale revision, and the current revision passes", async () => {
    const missing = setup();
    await missing.startInternal();
    const missingError = await refusal(
      buildReviewCaptureValidationOp(missing.ctx)(
        missing.req("reviewCaptureValidation", OWNER, { projectDir: missing.projectPath, lineage: LINEAGE, execute: true }),
      ),
    );
    expect(missingError.code).toBe(CAPTURE_REVISION_MISSING);

    const stale = setup();
    await stale.startInternal();
    const staleError = await refusal(
      buildReviewCaptureValidationOp(stale.ctx)(
        stale.req("reviewCaptureValidation", OWNER, {
          projectDir: stale.projectPath,
          lineage: LINEAGE,
          expectedRevision: ROTATED,
          execute: true,
        }),
      ),
    );
    expect(staleError.code).toBe(CAPTURE_REVISION_MISMATCH);
    expect(stale.calls.filter((call) => call.method === "reviewCaptureValidation")).toHaveLength(0);

    const current = setup();
    await current.startInternal();
    await buildReviewCaptureValidationOp(current.ctx)(
      current.req("reviewCaptureValidation", OWNER, {
        projectDir: current.projectPath,
        ...PAYLOADS.reviewCaptureValidation,
      }),
    );
    expect(current.calls.filter((call) => call.method === "reviewCaptureValidation")).toHaveLength(1);
  });

  test("a distinct child session is refused as a non-owner: delegation is intentionally unsupported", async () => {
    const { ctx, projectPath, calls, startInternal, req } = setup();
    await startInternal();
    const error = await refusal(
      buildReviewCaptureUnachievableOp(ctx)(
        req("reviewCaptureUnachievable", CHILD, {
          projectDir: projectPath,
          ...PAYLOADS.reviewCaptureUnachievable,
        }),
      ),
    );
    expect(error.code).toBe(CAPTURE_LINEAGE_NON_OWNER);
    expect(calls.filter((call) => call.method === "reviewCaptureUnachievable")).toHaveLength(0);
  });
});

describe("an unresolvable project is a typed refusal, never a silent pass", () => {
  test("a gated builder refuses with capture_lineage_unknown before the runtime", async () => {
    const { ctx, unregistered, calls, req } = setup();
    const error = await refusal(
      buildReviewCaptureUnachievableOp(ctx)(
        req("reviewCaptureUnachievable", OWNER, {
          projectDir: unregistered,
          ...PAYLOADS.reviewCaptureUnachievable,
        }),
      ),
    );
    expect(error.code).toBe(CAPTURE_LINEAGE_UNKNOWN);
    expect(calls).toHaveLength(0);
  });
});

describe("a materialize route that establishes a lineage records its owner", () => {
  test("capture-result with materialize records the caller for the new lineage", async () => {
    const { ctx, projectPath, mark, req, calls } = setup();
    mark();
    const established = "review-aaaaaaaaaaaaaaaa";
    (ctx.sddRuntime as unknown as { reviewCaptureResult: unknown }).reviewCaptureResult = async (
      payload: Record<string, unknown>,
    ) => {
      calls.push({ method: "reviewCaptureResult", payload });
      return { status: 0, stderr: "", json: { lineage_id: established, state: "materialized" } };
    };
    await buildReviewCaptureResultOp(ctx)(
      req("reviewCaptureResult", OWNER, {
        projectDir: projectPath,
        lineage: LINEAGE,
        expectedRevision: REVISION,
        materialize: true,
      }),
    );
    expect(readLineageOwner(ctx, "repo", established)).toMatchObject({ sessionID: OWNER, projectId: "repo" });
  });
});

describe("the owner record is written at lineage creation", () => {
  test("a successful start records the envelope session exclusively, mode 0600", async () => {
    const { ctx, projectPath, stateDir, req, fund } = setup();
    await buildReviewStartOp(ctx)(
      req("reviewStart", OWNER, { projectDir: projectPath, externalLenses: true, target: TARGET, baseRef: BASE_COMMIT, chainID: fund() }),
    );
    const path = ownerPath(stateDir);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readLineageOwner(ctx, "repo", LINEAGE)).toMatchObject({ sessionID: OWNER, agent: ORCH, projectId: "repo" });
    expect(isExternalLensLineage(ctx, "repo", LINEAGE)).toBe(true);
  });

  test("a repeated start by the owner is idempotent; another session cannot take over", async () => {
    const { ctx, projectPath, stateDir, req, fund } = setup();
    const start = (sessionID: string) =>
      buildReviewStartOp(ctx)(
        req("reviewStart", sessionID, { projectDir: projectPath, externalLenses: true, target: TARGET, baseRef: BASE_COMMIT, chainID: fund() }),
      );
    await start(OWNER);
    const before = readFileSync(ownerPath(stateDir), "utf8");
    await start(OWNER);
    expect(readFileSync(ownerPath(stateDir), "utf8")).toBe(before);
    await expect(start(OTHER)).rejects.toThrow(/already bound/);
    expect(readFileSync(ownerPath(stateDir), "utf8")).toBe(before);
  });
});

describe("a linked worktree keys capture binding by the base project id", () => {
  test("reviewStart records the owner under the base id, never the virtual worktree id", async () => {
    const { ctx, linkedWorktree, req, fund } = setup();
    const projectDir = linkedWorktree();
    expect(resolveProjectID(projectDir, ctx.config.projects)).toContain("~");
    await buildReviewStartOp(ctx)(
      req("reviewStart", OWNER, {
        projectDir,
        target: TARGET,
        baseRef: BASE_COMMIT,
        chainID: fund(resolveProjectID(projectDir, ctx.config.projects)),
      }),
    );
    expect(readLineageOwner(ctx, "repo", LINEAGE)).toMatchObject({ sessionID: OWNER, projectId: "repo" });
  });

  test("a capture from the owning session reaches the runtime", async () => {
    const { ctx, linkedWorktree, calls, req } = setup();
    const projectDir = linkedWorktree();
    recordLineageOwner(ctx, "repo", LINEAGE, OWNER, ORCH);
    await buildReviewCaptureUnachievableOp(ctx)(
      req("reviewCaptureUnachievable", OWNER, { projectDir, ...PAYLOADS.reviewCaptureUnachievable }),
    );
    expect(calls.filter((call) => call.method === "reviewCaptureUnachievable")).toHaveLength(1);
  });

  test("a capture from a foreign session is refused as a non-owner", async () => {
    const { ctx, linkedWorktree, calls, req } = setup();
    const projectDir = linkedWorktree();
    recordLineageOwner(ctx, "repo", LINEAGE, OWNER, ORCH);
    const error = await refusal(
      buildReviewCaptureUnachievableOp(ctx)(
        req("reviewCaptureUnachievable", OTHER, { projectDir, ...PAYLOADS.reviewCaptureUnachievable }),
      ),
    );
    expect(error.code).toBe(CAPTURE_LINEAGE_NON_OWNER);
    expect(calls.filter((call) => call.method === "reviewCaptureUnachievable")).toHaveLength(0);
  });
});
