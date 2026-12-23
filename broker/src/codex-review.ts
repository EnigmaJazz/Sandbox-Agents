/**
 * Q195 U5 (S15/S17/S19): guarded host_codex_review operation.
 *
 * Order is fixed and the first failure wins: broker-stored caller, exact
 * payload, repository/spec/candidate/native approval, bound test evidence,
 * existing Run, fixed brief, and exactly one worker-start. Nothing is retried,
 * no verdict is read, and no message is sent: the receipt route returns at
 * launch. Every refusal is a fixed S19 code with the code as its whole message.
 */
import type { SpawnFn } from "./msb.ts";
import {
  buildCodexReviewBrief,
  collectTestEvidence,
} from "./codex-review-brief.ts";
import { checkCodexReviewGate } from "./codex-review-gate.ts";
import {
  ORCA_BINARY,
  startOrcaCodexReview,
  verifyOrcaCodexReviewRun,
} from "./orca.ts";
import {
  authorizeHostDispatch,
  type OpContext,
  type OpHandler,
} from "./service.ts";
import type { CodexReviewPayload, CodexReviewReceipt } from "./types.ts";
import { assertCodexReviewPayload, CodexReviewError } from "./validation.ts";

/** Test seams only; never request fields and never caller-supplied runtimes. */
export interface CodexReviewDeps {
  /** STATUS probe used by the U2 approval gate. */
  statusSpawn?: SpawnFn;
  /** Orca CLI spawn; defaults to the production argv-vector spawn. */
  orcaSpawn?: SpawnFn;
  /** Orca binary path; defaults to the pinned production binary. */
  orcaBinary?: string;
}

/**
 * S17: report only the effort the broker actually sent in worker-start argv.
 * Without an `--effort` flag (the medium-risk row) the Orca default applies and
 * the receipt reports `"default"`.
 */
function effortFromFlags(effortFlags: readonly string[]): string {
  const index = effortFlags.indexOf("--effort");
  if (index < 0) return "default";
  return effortFlags[index + 1] ?? "default";
}

export function buildCodexReviewHandler(ctx: OpContext, deps?: CodexReviewDeps): OpHandler {
  // Production spawn travels through the broker's existing ctx.git.spawn
  // boundary, which the server binds to spawnArgv. Unit tests inject a stub.
  const orcaSpawn: SpawnFn = deps?.orcaSpawn ?? ctx.git.spawn;
  const orcaBinary = deps?.orcaBinary ?? ORCA_BINARY;

  return async (req) => {
    // 1. Caller: the broker-stored session agent, never the envelope claim.
    authorizeHostDispatch(ctx, "codexReview", req.sessionID, req.agent);
    // 2. Payload boundary: exact five-key shape before any real work.
    assertCodexReviewPayload(req.payload);
    const input = req.payload as CodexReviewPayload;

    // 3. Registered root, contained spec, exact candidate and native approval.
    const gate = await checkCodexReviewGate(
      ctx,
      {
        projectDir: input.projectDir,
        baseCommit: input.baseCommit,
        headCommit: input.headCommit,
        specPath: input.specPath,
        runId: input.runId,
        sessionID: req.sessionID,
      },
      { statusSpawn: deps?.statusSpawn },
    );

    // 4. Bound test evidence, before the Run probe and before the brief.
    const evidence = collectTestEvidence(ctx.config, gate.projectID, gate.headTree);
    if (evidence.length === 0) {
      throw new CodexReviewError("codex_review_test_evidence_missing");
    }

    // 5. Bind an existing Run to the canonical project root. Never create one.
    const run = await verifyOrcaCodexReviewRun(
      orcaSpawn,
      { runId: input.runId, projectRoot: gate.projectRoot },
      orcaBinary,
    );

    // 6. Build the fixed brief; role/spec failures precede any launch.
    const brief = buildCodexReviewBrief({
      config: ctx.config,
      projectRoot: gate.projectRoot,
      projectId: gate.projectID,
      baseCommit: gate.baseCommit,
      headCommit: gate.headCommit,
      baseTree: gate.baseTree,
      headTree: gate.headTree,
      specPath: gate.specPath,
      specBytes: gate.specBytes,
      runId: input.runId,
    });

    // 7. One launch, never a retry and never a second attempt.
    const start = await startOrcaCodexReview(
      orcaSpawn,
      {
        runId: input.runId,
        projectRoot: gate.projectRoot,
        headCommit: gate.headCommit,
        fromTerminal: run.terminal,
        brief: brief.brief,
        effortFlags: brief.effortFlags,
      },
      orcaBinary,
    );

    // 8. Receipt mode: return the bindings, not a verdict.
    const receipt: CodexReviewReceipt = {
      schema: "opencode-sandbox.codex-review-receipt/v1",
      candidate: {
        baseCommit: gate.baseCommit,
        headCommit: gate.headCommit,
        baseTree: gate.baseTree,
        headTree: gate.headTree,
        specPath: gate.specPath,
        specSha256: brief.specSha256,
      },
      nativeReview: { lineage: gate.lineage, authorityState: gate.authorityState },
      codex: {
        runId: start.runId,
        dispatchId: start.dispatchId,
        taskId: start.taskId,
        effort: effortFromFlags(brief.effortFlags),
      },
    };
    return receipt;
  };
}
