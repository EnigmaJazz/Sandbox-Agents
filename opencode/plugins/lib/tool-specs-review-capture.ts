/**
 * Host-neutral tool table: reviewCaptureToolSpecs (P0, docs/upgrades/opencode-v2.md).
 * Plain tool specs, no OpenCode plugin API. The V1 adapter (sandbox-tools.ts) wraps them with tool().
 */
import { z } from "zod";
import {
  buildReviewAcknowledgeApprovedAsk,
  buildReviewCaptureCorrectionPlanAsk,
  buildReviewCaptureRefuterAsk,
  buildReviewCaptureResultAsk,
  buildReviewCaptureUnachievableAsk,
  buildReviewCaptureValidationAsk,
  buildReviewOwnerConsentAsk,
  buildReviewRecoverAsk,
  buildReviewValidateAsk,
} from "./host-tool-approval.ts";
import {
  defineTool,
  client,
  untrackedInventoryArg,
  reviewAgentArg,
  currentProjectDirectory,
  reviewTokenArg,
  reviewShaArg,
  reviewProjectionArg,
  reviewFocusArg,
  reviewLensesArg,
  reviewLensesReasonArg,
  reviewConsentArg,
  reviewLocaleArg,
  reviewGateArg,
  reviewDispositionArg,
  reviewOrderArg,
  reviewReasonArg,
  reviewDetailArg,
  reviewActorArg,
  reviewBaseRefArg,
  reviewCorrectionLinesArg,
  describeReviewInput,
  describeInlineReviewInput,
  snapshotReviewStartArgs,
  stagedChainArg,
  stagedStageArg,
  parseOwnerConsentContinuation,
  classifyOwnerAssertion,
  classifyOwnerAssertionError,
  localOwnerConsentRefusal,
} from "./tool-runtime.ts";

export const reviewCaptureToolSpecs = {
  host_review_start: defineTool({
    description:
      "Start a review lifecycle run (orchestrator-only mutation; requires human " +
      "approval). Provider-issued tokens are forwarded verbatim. baseRef is REQUIRED: " +
      "every start must name the commit the review is based on explicitly (it is " +
      "never derived from HEAD, a parent, target evidence, stored consent, or provider " +
      "output). Give a full lowercase 40-hex commit id: the broker refuses a branch name, a short " +
      "id and HEAD~1. consent is accepted and ignored, because only the owner decides; " +
      "to decline, do not call this tool. agent is REQUIRED: it names the runtime that runs the " +
      "reviewers, \"opencode\" here. Typical committed-range call: pass agent, baseRef, contract, target, " +
      "targetEvidence, projection and " +
      "expectedUntrackedInventory exactly as " +
      "the preflight host_review_status next_transition returned them, untrackedScope " +
      "\"exclude\", and lenses (comma list of risk|resilience|readability|reliability) " +
      "with a one-sentence lensesReason. Example: { agent: \"opencode\", baseRef: \"<40-hex commit id>\", " +
      "committedOnly: true, contract: ... , target: ..., targetEvidence: ..., " +
      "projection: <provider projection>, " +
      "expectedUntrackedInventory: ..., untrackedScope: \"exclude\", lenses: " +
      "\"risk,reliability\", lensesReason: ..., }. Never look up these values elsewhere; " +
      "see the native review call card in odd-and-review.md. Staged review of one " +
      "chain stage: pass only chainID, stage, committedOnly: true, baseRef (the stage " +
      "baseline from host_chain_status), agent, lenses and lensesReason. Omit target, " +
      "targetEvidence and every other argument, and run no host_review_status preflight " +
      "first: the broker negotiates the candidate and derives every other value. Returns JSON.",
    args: {
      agent: reviewAgentArg,
      contract: reviewTokenArg.optional(),
      target: reviewTokenArg.optional(),
      targetEvidence: reviewTokenArg.optional(),
      projection: reviewProjectionArg.optional(),
      focus: reviewFocusArg.optional(),
      lenses: reviewLensesArg.optional(),
      lensesReason: reviewLensesReasonArg.optional(),
      untrackedScope: z.enum(["exclude", "select"]).optional(),
      expectedUntrackedInventory: untrackedInventoryArg.optional(),
      intendedUntracked: z.array(z.string().min(1).max(4096)).max(256).optional(),
      baseRef: reviewBaseRefArg,
      committedOnly: z.boolean().optional(),
      workspaceOverlay: z.boolean().optional(),
      lineage: reviewTokenArg.optional(),
      consent: reviewConsentArg.optional(),
      locale: reviewLocaleArg.optional(),
      policy: reviewTokenArg.optional(),
      trace: reviewTokenArg.optional(),
      chainID: stagedChainArg.optional(),
      stage: stagedStageArg.optional(),
    },
    execute: async (args, ctx) => {
      const projectDir = currentProjectDirectory(ctx.directory);
      // Q173-B: ONE public snapshot. Caller `consent`, the internal
      // `hostApproval` and every
      // direct-execute extra are dropped before the first broker call.
      //
      // Ordering caveat (owner deployment): the config fragments still mark
      // `host_review_start` as `ask`, so a deployed V1 host may prompt BEFORE
      // this handler runs. That pre-handler prompt is not this bounded owner
      // assertion, so V1 is unsupported until the fragment defers to the
      // handler. The policy is not weakened here, and no V1/V2 parity is
      // claimed from shared source alone.
      const publicArgs = snapshotReviewStartArgs(args);
      const c = await client();
      // Phase 1: a Q162 pre-approval returns the normal provider result with
      // ZERO prompts. Otherwise the broker returns its typed owner continuation
      // (a return, never a throw). Any other broker throw escapes here.
      const first = await c.request("reviewStart", ctx.sessionID, { projectDir, ...publicArgs }, ctx.agent);
      const continuation = parseOwnerConsentContinuation(first);
      if (continuation === undefined) return JSON.stringify(first, null, 2);
      // Phase 2: the prompt is built ONLY from the broker-resolved context, so
      // no caller-supplied field can become prompt text.
      let answer: unknown;
      try {
        answer = await ctx.ask(buildReviewOwnerConsentAsk(continuation.approvalContext));
      } catch (error) {
        // A throw is never approval: it becomes a plugin-local typed refusal and
        // no granting reviewStart is sent.
        return JSON.stringify(
          localOwnerConsentRefusal(classifyOwnerAssertionError(error)),
          null,
          2,
        );
      }
      const outcome = classifyOwnerAssertion(answer);
      if (outcome.kind !== "approved") {
        return JSON.stringify(localOwnerConsentRefusal(outcome), null, 2);
      }
      // Phase 3: exactly ONE granting call with the saved public args. The
      // approvalID is assembled here, is absent from the model schema, and never
      // enters the tool output. A second-call refusal (stale/expired/invalid)
      // escapes and is never retried or re-entered.
      const started = await c.request("reviewStart", ctx.sessionID, {
        projectDir,
        ...publicArgs,
        consent: "granted",
        hostApproval: { approvalID: continuation.approvalID },
      }, ctx.agent);
      return JSON.stringify(started, null, 2);
    },
  }),

  host_review_capture_result: defineTool({
    description:
      "Capture a review result (orchestrator-only mutation; requires human approval). " +
      "Provide exactly one of input (a project-relative path) or inputJson " +
      "(an inline JSON body); the broker stages a private immutable snapshot " +
      "outside the project tree. A staged review needs inputJson, not a file path. Returns JSON.",
    args: {
      agent: reviewAgentArg.optional(),
      input: z.string().min(1).max(4096).optional(),
      inputJson: z.string().min(1).optional(),
      lens: reviewTokenArg.optional(),
      order: reviewOrderArg.optional(),
      target: reviewTokenArg.optional(),
      lineage: reviewTokenArg.optional(),
      expectedRevision: reviewShaArg.optional(),
      repositoryContext: reviewTokenArg.optional(),
      subjectHash: reviewShaArg.optional(),
      materialize: z.boolean().optional(),
      preflight: z.boolean().optional(),
    },
    execute: async (args, ctx) => {
      const projectDir = currentProjectDirectory(ctx.directory);
      const { inputJson, ...askArgs } = args;
      await ctx.ask(buildReviewCaptureResultAsk({
        ...askArgs,
        ...describeReviewInput(projectDir, args.input),
        ...describeInlineReviewInput(inputJson),
      }));
      const c = await client();
      const result = await c.request("reviewCaptureResult", ctx.sessionID, {
        projectDir,
        ...args,
      }, ctx.agent);
      return JSON.stringify(result, null, 2);
    },
  }),

  host_review_capture_unachievable: defineTool({
    description:
      "Record an unachievable review outcome (orchestrator-only mutation; requires " +
      "human approval). Returns JSON.",
    args: {
      target: reviewTokenArg.optional(),
      lineage: reviewTokenArg.optional(),
      expectedRevision: reviewShaArg.optional(),
      repositoryContext: reviewTokenArg.optional(),
      requestHash: reviewShaArg.optional(),
      reason: reviewReasonArg.optional(),
      detail: reviewDetailArg.optional(),
      withdraw: z.boolean().optional(),
    },
    execute: async (args, ctx) => {
      await ctx.ask(buildReviewCaptureUnachievableAsk(args));
      const c = await client();
      const result = await c.request("reviewCaptureUnachievable", ctx.sessionID, {
        projectDir: currentProjectDirectory(ctx.directory),
        ...args,
      }, ctx.agent);
      return JSON.stringify(result, null, 2);
    },
  }),

  host_review_acknowledge_approved: defineTool({
    description:
      "Acknowledge the approved review authority (orchestrator-only mutation; requires " +
      "human approval). The four provider-issued continuation values are forwarded " +
      "verbatim. Returns JSON.",
    args: {
      lineage: reviewTokenArg,
      target: reviewTokenArg,
      expectedRevision: reviewShaArg,
      token: reviewTokenArg,
    },
    execute: async (args, ctx) => {
      await ctx.ask(buildReviewAcknowledgeApprovedAsk(args));
      const c = await client();
      const result = await c.request("reviewAcknowledgeApproved", ctx.sessionID, {
        projectDir: currentProjectDirectory(ctx.directory),
        ...args,
      }, ctx.agent);
      return JSON.stringify(result, null, 2);
    },
  }),

  host_review_capture_correction_plan: defineTool({
    description:
      "Capture a review correction plan (orchestrator-only mutation; requires human " +
      "approval). Returns JSON.",
    args: {
      target: reviewTokenArg.optional(),
      lineage: reviewTokenArg.optional(),
      expectedRevision: reviewShaArg.optional(),
      repositoryContext: reviewTokenArg.optional(),
      requestHash: reviewShaArg.optional(),
      correctionLines: reviewCorrectionLinesArg.optional(),
    },
    execute: async (args, ctx) => {
      await ctx.ask(buildReviewCaptureCorrectionPlanAsk(args));
      const c = await client();
      const result = await c.request("reviewCaptureCorrectionPlan", ctx.sessionID, {
        projectDir: currentProjectDirectory(ctx.directory),
        ...args,
      }, ctx.agent);
      return JSON.stringify(result, null, 2);
    },
  }),

  host_review_capture_refuter: defineTool({
    description:
      "Capture a refuter result (orchestrator-only mutation; requires human approval). " +
      "materialize/execute are emitted only from the provider-returned continuation. " +
      "Returns JSON.",
    args: {
      agent: reviewAgentArg.optional(),
      target: reviewTokenArg.optional(),
      lineage: reviewTokenArg.optional(),
      expectedRevision: reviewShaArg.optional(),
      repositoryContext: reviewTokenArg.optional(),
      materialize: z.boolean().optional(),
      execute: z.boolean().optional(),
    },
    execute: async (args, ctx) => {
      await ctx.ask(buildReviewCaptureRefuterAsk(args));
      const c = await client();
      const result = await c.request("reviewCaptureRefuter", ctx.sessionID, {
        projectDir: currentProjectDirectory(ctx.directory),
        ...args,
      }, ctx.agent);
      return JSON.stringify(result, null, 2);
    },
  }),

  host_review_capture_validation: defineTool({
    description:
      "Capture a validation result (orchestrator-only mutation; requires human " +
      "approval). materialize/execute are emitted only from the provider-returned " +
      "continuation. Returns JSON.",
    args: {
      agent: reviewAgentArg.optional(),
      target: reviewTokenArg.optional(),
      lineage: reviewTokenArg.optional(),
      expectedRevision: reviewShaArg.optional(),
      repositoryContext: reviewTokenArg.optional(),
      requestHash: reviewShaArg.optional(),
      materialize: z.boolean().optional(),
      execute: z.boolean().optional(),
    },
    execute: async (args, ctx) => {
      await ctx.ask(buildReviewCaptureValidationAsk(args));
      const c = await client();
      const result = await c.request("reviewCaptureValidation", ctx.sessionID, {
        projectDir: currentProjectDirectory(ctx.directory),
        ...args,
      }, ctx.agent);
      return JSON.stringify(result, null, 2);
    },
  }),

  host_review_validate: defineTool({
    description:
      "Validate the review lifecycle (orchestrator-only mutation; requires human " +
      "approval). gate is an allowlisted enum; release/attestation values are passed " +
      "verbatim. Returns JSON.",
    args: {
      contract: reviewTokenArg.optional(),
      gate: reviewGateArg.optional(),
      baseRef: reviewBaseRefArg.optional(),
      lineage: reviewTokenArg.optional(),
      policy: reviewTokenArg.optional(),
      prePrCiAttestation: reviewTokenArg.optional(),
      releaseConfiguration: reviewTokenArg.optional(),
      releaseEvidenceFreshness: reviewTokenArg.optional(),
      releaseGenerated: reviewTokenArg.optional(),
      releaseProvenance: reviewTokenArg.optional(),
      releasePublicationBoundary: reviewTokenArg.optional(),
    },
    execute: async (args, ctx) => {
      await ctx.ask(buildReviewValidateAsk(args));
      const c = await client();
      const result = await c.request("reviewValidate", ctx.sessionID, {
        projectDir: currentProjectDirectory(ctx.directory),
        ...args,
      }, ctx.agent);
      return JSON.stringify(result, null, 2);
    },
  }),

  host_review_recover: defineTool({
    description:
      "Recover the review lifecycle (orchestrator-only mutation; requires human " +
      "approval). maintainerAuthorization is forwarded byte-for-byte and never shown in " +
      "the approval metadata. Returns JSON.",
    args: {
      actor: reviewActorArg.optional(),
      disposition: reviewDispositionArg.optional(),
      expectedPredecessorRevision: reviewShaArg.optional(),
      predecessorLineage: reviewTokenArg.optional(),
      successorLineage: reviewTokenArg.optional(),
      reason: reviewReasonArg.optional(),
      maintainerAuthorization: z.string().min(1).max(65536).optional(),
      baseRef: reviewBaseRefArg.optional(),
      committedOnly: z.boolean().optional(),
      workspaceOverlay: z.boolean().optional(),
      releaseScope: z.boolean().optional(),
      projection: reviewProjectionArg.optional(),
      untrackedScope: z.enum(["exclude", "select"]).optional(),
      expectedUntrackedInventory: untrackedInventoryArg.optional(),
      intendedUntracked: z.array(z.string().min(1).max(4096)).max(256).optional(),
      focus: z.string().min(1).max(128).optional(),
      policy: reviewTokenArg.optional(),
    },
    execute: async (args, ctx) => {
      await ctx.ask(buildReviewRecoverAsk(args));
      const c = await client();
      const result = await c.request("reviewRecover", ctx.sessionID, {
        projectDir: currentProjectDirectory(ctx.directory),
        ...args,
      }, ctx.agent);
      return JSON.stringify(result, null, 2);
    },
  }),
};
