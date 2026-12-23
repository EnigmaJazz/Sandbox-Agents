import { lstatSync, realpathSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { buildReviewStartArgv } from "./sdd-runtime.ts";
import type { CheckedBinding, ReviewDispatchOptions, ReviewStartCandidateEvidence, SddRuntimeExecutor, SddRuntimeResult } from "./sdd-runtime.ts";
import { materializeReviewClone, parseReviewClonePath, reviewCloneRoot, type ReviewCloneIdentity } from "./review-clone.ts";
import { buildStagedChangedPathsArgv, parseNulDelimitedPaths } from "./gitops.ts";
import type {
  ApprovalContext,
  BrokerRequestEnvelope,
  ConsentCandidate,
  ConsentDecisionCode,
  OwnerConsentRequired,
  PendingApproval,
} from "./types.ts";
import { assertExpectedUntrackedInventory, assertPayloadKeys, assertReviewBaseRef, baseProjectID, findProject, hasPathSegmentPrefix, isWithin, resolveProjectID, ValidationError } from "./validation.ts";
import { authorizeHostDispatch, resolveCanonicalProjectRoot, reviewStageAtClone, type OpContext } from "./service.ts";
import { redact } from "./logging.ts";
import { openChamberAnswersFor } from "./openchamber-mode.ts";
import {
  consentNamesOtherTree,
  finalizeReviewConsent,
  recordConsentConsumptionFailure,
  reserveDirectReviewConsent,
  reserveReviewConsent,
  treeBoundConsentLabel,
  type ConsentConsumeInput,
  type ConsentReservation,
} from "./review-consent.ts";
import { assertStageReviewEligible, chainConsentBinding, loadChainForBinding, stagePinState, stageRef, stageShow } from "./staging-chain.ts";
import { assertLegacySddEnabled } from "./legacy-sdd.ts";
import {
  CAPTURE_LINEAGE_MISSING,
  CAPTURE_LINEAGE_NON_OWNER,
  CAPTURE_INPUT_PATH_UNSUPPORTED,
  CAPTURE_LINEAGE_UNKNOWN,
  CAPTURE_REVISION_MISMATCH,
  CAPTURE_REVISION_MISSING,
  CaptureBindingError,
  inspectLineageOwner,
  markExternalLensLineage,
  readLineageOwner,
  recordLineageOwner,
  type CaptureBindingCode,
  type LineageCloneRecord,
  type LineageOwnerRecord,
} from "./advisor-lineages.ts";
import { readRelayableLensResponse } from "./advisor-records.ts";
import { guardExternalLensCapture, relayAdvisorResponse } from "./advisor-relay.ts";
import { PolicyError } from "./policy.ts";

export interface SddOpContext extends OpContext {
  sddRuntime: SddRuntimeExecutor;
}

type SddPayload = Record<string, unknown>;

function payloadOf(req: BrokerRequestEnvelope): SddPayload {
  assertPayloadKeys(req.operation, req.payload);
  return (req.payload ?? {}) as SddPayload;
}

function requireProjectDir(payload: SddPayload): string {
  if (typeof payload.projectDir !== "string" || payload.projectDir.length === 0) {
    throw new ValidationError("projectDir must be a non-empty string");
  }
  return payload.projectDir;
}

function requireString(payload: SddPayload, key: string): string {
  const value = payload[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new ValidationError(`${key} must be a non-empty string`);
  }
  return value;
}

function optionalString(payload: SddPayload, key: string): string | undefined {
  const value = payload[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    throw new ValidationError(`${key} must be a non-empty string`);
  }
  return value;
}

function requireStringArray(payload: SddPayload, key: string): string[] {
  const value = payload[key];
  if (!Array.isArray(value)) {
    throw new ValidationError(`${key} must be an array`);
  }
  return value as string[];
}

// ---------------------------------------------------------------------------
// Reads (open to every agent, no approval prompt)
// ---------------------------------------------------------------------------

/** Host-side SDD status; deliberately has no worker/session dependency. */
export function buildSddStatusOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    assertLegacySddEnabled(ctx.config);
    const payload = payloadOf(req);
    authorizeHostDispatch(ctx, "sddStatus", req.sessionID, req.agent);
    return ctx.sddRuntime.status(requireProjectDir(payload), {
      change: optionalString(payload, "change"),
      contract: optionalString(payload, "contract"),
    });
  };
}

/** Host-side SDD continue; exact frozen argv without `--json`. */
export function buildSddContinueOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    assertLegacySddEnabled(ctx.config);
    const payload = payloadOf(req);
    authorizeHostDispatch(ctx, "sddContinue", req.sessionID, req.agent);
    return ctx.sddRuntime.sddContinue({
      projectDir: requireProjectDir(payload),
      change: optionalString(payload, "change"),
    });
  };
}

/** Read-only per-phase task-result validation. */
export function buildSddTaskResultOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    assertLegacySddEnabled(ctx.config);
    const payload = payloadOf(req);
    authorizeHostDispatch(ctx, "sddTaskResult", req.sessionID, req.agent);
    return ctx.sddRuntime.taskResult({
      projectDir: requireProjectDir(payload),
      phase: requireString(payload, "phase"),
      input: requireString(payload, "input"),
    });
  };
}

/** Read-only risk assessment (`review assess [--base-ref <ref>] --json`). */
export function buildReviewAssessOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    const payload = payloadOf(req);
    authorizeHostDispatch(ctx, "reviewAssess", req.sessionID, req.agent);
    if (payload.chainID !== undefined || payload.stage !== undefined) {
      // S13: the staged form makes a clone, so it also needs the orchestrator guard of START.
      authorizeHostDispatch(ctx, "reviewStart", req.sessionID, req.agent);
      return assessStage(ctx, payload);
    }
    return ctx.sddRuntime.reviewAssess({
      projectDir: requireProjectDir(payload),
      ...reviewOptional(payload, [
        "baseRef",
        "committedOnly",
        "untrackedScope",
        "expectedUntrackedInventory",
        "intendedUntracked",
      ]),
    });
  };
}

/** S13: the assessment of one pinned stage, in its derived clone. */
async function assessStage(ctx: SddOpContext, payload: SddPayload): Promise<{ status: number | null; json: unknown }> {
  for (const key of ["baseRef", "untrackedScope", "expectedUntrackedInventory", "intendedUntracked"]) {
    if (payload[key] !== undefined) throw new ValidationError(`${key} is not accepted with a stage; the broker derives the scope`);
  }
  if (payload.committedOnly !== undefined && payload.committedOnly !== true) {
    throw new ValidationError("a staged assessment reads committed content only; committedOnly must be true or absent");
  }
  const { chain, n } = await resolveStagedRequest(ctx, payload);
  const { status, json } = await reviewStageAtClone(ctx, { chainID: chain.id, n });
  return { status, json };
}

/** Read-only review mode status; tolerant of non-JSON stdout. */
export function buildReviewModeStatusOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    const payload = payloadOf(req);
    authorizeHostDispatch(ctx, "reviewModeStatus", req.sessionID, req.agent);
    return ctx.sddRuntime.reviewModeStatus({ projectDir: requireProjectDir(payload) });
  };
}

/**
 * Read-only review status envelope
 * (`review status --cwd <root> --contract gentle-ai.review-integration/v2
 * --agent <agent> --next-transition`); returned unchanged, never reshaped.
 */
export function buildReviewStatusOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    const raw = payloadOf(req);
    authorizeHostDispatch(ctx, "reviewStatus", req.sessionID, req.agent);
    const payload = routeToReviewClone(ctx, req.sessionID, raw);
    const projectDir = requireProjectDir(payload);
    const args = {
      projectDir,
      agent: optionalString(payload, "agent"),
      lineage: optionalString(payload, "lineage"),
      repositoryContext: optionalString(payload, "repositoryContext"),
      intendedUntrackedSelection: optionalString(payload, "intendedUntrackedSelection"),
      lenses: optionalString(payload, "lenses"),
      lensesReason: optionalString(payload, "lensesReason"),
      ...reviewOptional(payload, ["baseRef", "committedOnly"]),
      ...(payload.projection !== undefined
        ? { projection: payload.projection as "workspace" | "staged" }
        : {}),
    };
    if (classifyProjectDir(ctx.config.stateDir, projectDir) !== "inside") {
      // The route above moved the owning session to its clone (Q201 S19). Any
      // other request for a clone-bound lineage is refused before the provider
      // sees this STATUS request.
      if (isCloneBoundAtPlainRoot(ctx, projectDir, payload.lineage)) {
        throw bindingRefusal("reviewStatus", payload.lineage as string, CAPTURE_LINEAGE_UNKNOWN, "the lineage is bound to a review clone, not to this project root");
      }
      return ctx.sddRuntime.reviewStatus(args);
    }
    // A bound STATUS is a read, but the provider must not see it until the
    // stored owner record and the calling session both authorize this clone.
    const clone = parseReviewClonePath(reviewCloneRoot(ctx.config.stateDir), projectDir);
    if (clone === undefined) {
      throw bindingRefusal("reviewStatus", undefined, CAPTURE_LINEAGE_UNKNOWN, "the lineage is not bound to this review clone");
    }
    const projectId = baseProjectID(clone.projectID);
    const rawLineage = payload.lineage;
    if (typeof rawLineage !== "string" || !CAPTURE_LINEAGE_RE.test(rawLineage)) {
      // Keep the public-root diagnostic for an unbound clone path: without a
      // lineage token this directory is not an approved STATUS root at all.
      throw bindingRefusal(
        "reviewStatus",
        undefined,
        CAPTURE_LINEAGE_UNKNOWN,
        "directory is not an approved project root without a bound review-lineage token",
      );
    }
    const owner = readLineageOwner(ctx, projectId, rawLineage);
    if (
      owner === undefined ||
      owner.clone === undefined ||
      owner.clone.path !== projectDir ||
      owner.clone.chainID !== clone.chainID ||
      owner.clone.n !== clone.n ||
      owner.clone.attempt !== clone.attempt
    ) {
      throw bindingRefusal("reviewStatus", rawLineage, CAPTURE_LINEAGE_UNKNOWN, "the lineage is not bound to this review clone");
    }
    const session = ctx.store.get(req.sessionID);
    if (!session || owner.sessionID !== req.sessionID) {
      throw bindingRefusal("reviewStatus", rawLineage, CAPTURE_LINEAGE_NON_OWNER, "the requesting session is not the lineage owner");
    }
    const dispatch: ReviewDispatchOptions = {
      verifiedReviewClone: { projectID: clone.projectID, projectRoot: projectDir, clone },
      reviewCloneRoot: reviewCloneRoot(ctx.config.stateDir),
    };
    return ctx.sddRuntime.reviewStatus(args, dispatch);
  };
}

/**
 * Read-only per-lens reviewer context. The broker returns the raw multi-line
 * reviewer block; it is plain text, never parsed as JSON.
 */
export function buildReviewLensContextOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    const raw = payloadOf(req);
    authorizeHostDispatch(ctx, "reviewLensContext", req.sessionID, req.agent);
    const payload = routeToReviewClone(ctx, req.sessionID, raw);
    // An unrouted clone-bound lineage also enters the gate, which refuses it.
    const dispatch = classifyProjectDir(ctx.config.stateDir, payload.projectDir) === "inside" ||
        isCloneBoundAtPlainRoot(ctx, payload.projectDir, payload.lineage)
      ? (await gateCapture(ctx, req, payload, "reviewLensContext")).dispatch
      : undefined;
    return ctx.sddRuntime.reviewLensContext({
      projectDir: requireProjectDir(payload),
      repositoryContext: requireString(payload, "repositoryContext"),
      lineage: requireString(payload, "lineage"),
      target: requireString(payload, "target"),
      expectedRevision: requireString(payload, "expectedRevision"),
      lens: requireString(payload, "lens"),
    }, dispatch);
  };
}

// ---------------------------------------------------------------------------
// Mutations (gentle-orchestrator only, fragment `ask` + in-tool `ctx.ask`)
// ---------------------------------------------------------------------------

/** Host-side attempt grant: registers canonical host roots for a caller token. */
export function buildSddAttemptGrantOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    assertLegacySddEnabled(ctx.config);
    const payload = payloadOf(req);
    authorizeHostDispatch(ctx, "sddAttemptGrant", req.sessionID, req.agent);
    return ctx.sddRuntime.attemptGrant({
      projectDir: requireProjectDir(payload),
      change: requireString(payload, "change"),
      ...(payload.expectedRevision !== undefined
        ? { expectedRevision: payload.expectedRevision as string }
        : {}),
      roots: requireStringArray(payload, "roots"),
      changeInstance: requireString(payload, "changeInstance"),
      requestId: requireString(payload, "requestId"),
      actor: requireString(payload, "actor"),
      reason: requireString(payload, "reason"),
    });
  };
}

/** Host-side deterministic archive-delta composition. */
export function buildSddArchiveComposeOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    assertLegacySddEnabled(ctx.config);
    const payload = payloadOf(req);
    authorizeHostDispatch(ctx, "sddArchiveCompose", req.sessionID, req.agent);
    return ctx.sddRuntime.archiveCompose({
      projectDir: requireProjectDir(payload),
      canonical: requireString(payload, "canonical"),
      delta: requireString(payload, "delta"),
      output: requireString(payload, "output"),
    });
  };
}

/** Optional review passthrough: only declared keys, never reconstructed. */
function reviewOptional(payload: SddPayload, keys: readonly string[]): SddPayload {
  const out: SddPayload = {};
  for (const key of keys) {
    if (payload[key] !== undefined) out[key] = payload[key];
  }
  return out;
}

// ---------------------------------------------------------------------------
// Q158 capture binding: ONE marker-scoped ownership gate
// ---------------------------------------------------------------------------
const CAPTURE_LINEAGE_RE = /^review-[A-Za-z0-9]{1,64}$/;

/** Inputs for {@link assertCaptureOwner}; identity is the envelope session. */
export interface CaptureBindingRequest {
  projectDir: string;
  projectId: string;
  sessionID: string;
  operation: string;
  /** Direct capture: the request's provider-issued lineage. */
  lineage?: unknown;
  /** Direct capture: the request's provider-issued expected revision. */
  expectedRevision?: unknown;
  /** Relay capture: the stored advisor response whose lineage binds the call. */
  relayResponseID?: unknown;
}

function bindingRefusal(
  operation: string,
  lineage: string | undefined,
  code: CaptureBindingCode,
  reason: string,
): CaptureBindingError {
  const subject = lineage === undefined ? "an unnamed lineage" : `lineage ${lineage}`;
  return new CaptureBindingError(code, `review ${operation} refused for ${subject}: ${reason}`);
}

/**
 * Bounded deep scan for the provider-issued current revision. `review status
 * --next-transition` carries it as a `{"name":"expected-revision","value":…}`
 * argument in the collecting (and acknowledge) transition.
 */
function providerRevision(json: unknown): string | undefined {
  const stack: Array<{ value: unknown; depth: number }> = [{ value: json, depth: 0 }];
  while (stack.length > 0) {
    const { value, depth } = stack.pop()!;
    if (depth > 12 || value === null || typeof value !== "object") continue;
    if (Array.isArray(value)) {
      for (const item of value) stack.push({ value: item, depth: depth + 1 });
      continue;
    }
    const record = value as Record<string, unknown>;
    if (record.name === "expected-revision" && typeof record.value === "string" && record.value.length > 0) {
      return record.value;
    }
    for (const key of Object.keys(record)) stack.push({ value: record[key], depth: depth + 1 });
  }
  return undefined;
}

function assertOwnership(
  ctx: SddOpContext,
  projectId: string,
  sessionID: string,
  operation: string,
  lineage: string,
): void {
  const record = readLineageOwner(ctx, projectId, lineage);
  if (!record || record.projectId !== projectId) {
    throw bindingRefusal(operation, lineage, CAPTURE_LINEAGE_UNKNOWN, "the ownership record is missing or unreadable");
  }
  // The owner key is the broker-resolved envelope session; an identity the
  // broker store cannot resolve is refused exactly like a foreign session.
  // Delegation is intentionally unsupported: a distinct child/descendant
  // session is a non-owner, because the owning session performs every capture.
  const session = typeof sessionID === "string" && sessionID.length > 0 ? ctx.store.get(sessionID) : undefined;
  if (!session || record.sessionID !== sessionID) {
    throw bindingRefusal(operation, lineage, CAPTURE_LINEAGE_NON_OWNER, "the requesting session is not the lineage owner");
  }
}

/**
 * The single capture gate, applied to EVERY lineage. A marker only selects the
 * external-lens advisor flow; it never turns ownership checking off.
 *
 * Direct captures bind owner + revision (the revision is provider truth read
 * through the existing read-only `reviewStatus`); relay captures bind owner
 * only — the caller carries no revision there by construction and the relay's
 * own fresh status refetch stays the revision-freshness control.
 */
export async function assertCaptureOwner(
  ctx: SddOpContext,
  request: CaptureBindingRequest,
  dispatch?: ReviewDispatchOptions,
): Promise<void> {
  const { operation, projectDir, projectId, sessionID } = request;

  if (request.relayResponseID !== undefined) {
    const stored = readRelayableLensResponse(ctx, projectId, request.relayResponseID);
    const lineage = stored.review.lineage;
    if (typeof lineage !== "string" || !CAPTURE_LINEAGE_RE.test(lineage)) {
      throw bindingRefusal(operation, undefined, CAPTURE_LINEAGE_UNKNOWN, "the stored review lineage is unreadable");
    }
    assertOwnership(ctx, projectId, sessionID, operation, lineage);
    return;
  }

  const lineage = request.lineage;
  if (typeof lineage !== "string" || lineage.length === 0) {
    throw bindingRefusal(operation, undefined, CAPTURE_LINEAGE_MISSING, "lineage is missing");
  }
  // Never echo an unvalidated lineage: only a review token may reach the message.
  if (!CAPTURE_LINEAGE_RE.test(lineage)) {
    throw bindingRefusal(operation, undefined, CAPTURE_LINEAGE_UNKNOWN, "lineage is not a review lineage token");
  }

  assertOwnership(ctx, projectId, sessionID, operation, lineage);

  if (typeof request.expectedRevision !== "string" || request.expectedRevision.length === 0) {
    throw bindingRefusal(operation, lineage, CAPTURE_REVISION_MISSING, "expectedRevision is missing");
  }
  // Status failure is unknown, never non-owner: ownership already passed.
  const status = await ctx.sddRuntime.reviewStatus({ projectDir, lineage }, dispatch);
  if (status.status !== 0) {
    throw bindingRefusal(operation, lineage, CAPTURE_LINEAGE_UNKNOWN, "the provider status is unavailable");
  }
  const current = providerRevision(status.json);
  if (current === undefined) {
    throw bindingRefusal(operation, lineage, CAPTURE_LINEAGE_UNKNOWN, "the provider reported no current revision");
  }
  if (current !== request.expectedRevision) {
    throw bindingRefusal(
      operation,
      lineage,
      CAPTURE_REVISION_MISMATCH,
      "expectedRevision does not match the provider's current revision",
    );
  }
}

type NamespaceClaim = "inside" | "outside";

/**
 * Classify a projectDir as a CLAIM on the review-clone namespace BEFORE any
 * ordinary resolution. Three routes make a claim: the raw un-normalized
 * spelling (so `..` cannot erase it), the lexically resolved path, and the
 * physical alias behind a symlink. A claim is never sent through ordinary
 * resolution; only `parseReviewClonePath` may admit it.
 */
export function classifyProjectDir(stateDir: string, projectDir: unknown): NamespaceClaim {
  if (
    typeof projectDir !== "string" ||
    projectDir.length === 0 ||
    !isAbsolute(projectDir) ||
    START_CONTROL_CHARACTERS.test(projectDir)
  ) {
    return "outside";
  }
  const root = resolve(reviewCloneRoot(stateDir));
  // Raw lexical claim, before '..' removal: test the un-normalized string and
  // its resolve() form segment by segment. A `..` that would escape still counts.
  if (projectDir === root || hasPathSegmentPrefix(projectDir, root)) return "inside";
  const lexical = resolve(projectDir);
  if (lexical === root || hasPathSegmentPrefix(lexical, root)) return "inside";
  // Physical claim: a symlink alias that resolves into the namespace is a
  // claim even though its spelling is outside it.
  let physical: string;
  try {
    physical = realpathSync(projectDir);
  } catch {
    return "outside";
  }
  let realRoot = root;
  try {
    realRoot = realpathSync(root);
  } catch {
    // A missing root has no physical alias; the lexical root stands.
  }
  return isWithin(realRoot, physical) ? "inside" : "outside";
}

/** The lineage that binds one capture, resolved from local records only. */
function captureLineage(ctx: SddOpContext, projectId: string, payload: SddPayload): string | undefined {
  const lineage = payload.inputFromAdvisorResponse !== undefined
    ? readRelayableLensResponse(ctx, projectId, payload.inputFromAdvisorResponse).review.lineage
    : payload.lineage;
  return typeof lineage === "string" && CAPTURE_LINEAGE_RE.test(lineage) ? lineage : undefined;
}

/**
 * Q201 S19: the one route from a plain project directory to a review clone.
 * Only the owning session, from the directory whose resolved id the clone
 * names, is routed. The path comes from the owner record, never from the
 * request. Every other request is returned unchanged (the same object).
 */
function routeToReviewClone(ctx: SddOpContext, sessionID: string, payload: SddPayload): SddPayload {
  const { projectDir, lineage } = payload;
  if (
    typeof projectDir !== "string" || typeof lineage !== "string" || !CAPTURE_LINEAGE_RE.test(lineage) ||
    payload.inputFromAdvisorResponse !== undefined ||
    classifyProjectDir(ctx.config.stateDir, projectDir) === "inside"
  ) {
    return payload;
  }
  let projectId: string;
  try {
    projectId = resolveProjectID(projectDir, ctx.config.projects);
  } catch {
    return payload;
  }
  const owner = readLineageOwner(ctx, baseProjectID(projectId), lineage);
  const clone = owner?.clone;
  if (!clone || owner.sessionID !== sessionID || !ctx.store.get(sessionID) || clone.projectID !== projectId) {
    return payload;
  }
  const parsed = parseReviewClonePath(reviewCloneRoot(ctx.config.stateDir), clone.path);
  if (
    parsed === undefined || parsed.projectID !== clone.projectID || parsed.chainID !== clone.chainID ||
    parsed.n !== clone.n || parsed.attempt !== clone.attempt
  ) {
    return payload;
  }
  return { ...payload, projectDir: parsed.path };
}

/** True when a plain project directory names a lineage that has a clone record. */
function isCloneBoundAtPlainRoot(ctx: SddOpContext, projectDir: unknown, lineage: unknown): boolean {
  if (typeof lineage !== "string" || !CAPTURE_LINEAGE_RE.test(lineage)) return false;
  let projectId: string;
  try {
    projectId = baseProjectID(resolveProjectID(projectDir, ctx.config.projects));
  } catch {
    return false;
  }
  return readLineageOwner(ctx, projectId, lineage)?.clone !== undefined;
}

/**
 * Resolve the project and run the gate for one builder. An unresolvable
 * project is a TYPED refusal: without a project id the ownership store cannot
 * be keyed, so the capture must fail closed instead of passing through.
 * A derived review clone binds to its owner record and returns the per-call
 * dispatch the runtime needs to run in that clone.
 */
async function gateCapture(
  ctx: SddOpContext,
  req: BrokerRequestEnvelope,
  payload: SddPayload,
  operation: string,
): Promise<{ dispatch: ReviewDispatchOptions | undefined; clone?: LineageCloneRecord }> {
  const projectDir = requireProjectDir(payload);
  const named =
    typeof payload.lineage === "string" && CAPTURE_LINEAGE_RE.test(payload.lineage)
      ? payload.lineage
      : undefined;
  if (classifyProjectDir(ctx.config.stateDir, projectDir) === "inside") {
    const clone = parseReviewClonePath(reviewCloneRoot(ctx.config.stateDir), projectDir);
    if (clone === undefined) {
      throw bindingRefusal(operation, named, CAPTURE_LINEAGE_UNKNOWN, "the lineage is not bound to this review clone");
    }
    const projectId = baseProjectID(clone.projectID);
    const lineage = captureLineage(ctx, projectId, payload);
    const bound = lineage === undefined ? undefined : readLineageOwner(ctx, projectId, lineage)?.clone;
    const pinned = bound === undefined ? undefined
      : await directGitStdout(ctx, projectDir, ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"]);
    // Every binding check settles BEFORE the provider read inside
    // assertCaptureOwner; git here is a local read, never a provider call.
    if (
      bound === undefined || bound.path !== projectDir || bound.chainID !== clone.chainID ||
      bound.n !== clone.n || bound.attempt !== clone.attempt || bound.result !== pinned
    ) {
      throw bindingRefusal(operation, named, CAPTURE_LINEAGE_UNKNOWN, "the lineage is not bound to this review clone");
    }
    const dispatch: ReviewDispatchOptions = {
      verifiedReviewClone: { projectID: clone.projectID, projectRoot: projectDir, clone },
      reviewCloneRoot: reviewCloneRoot(ctx.config.stateDir),
    };
    await assertCaptureOwner(ctx, {
      projectDir,
      projectId,
      sessionID: req.sessionID,
      operation,
      ...(payload.inputFromAdvisorResponse !== undefined
        ? { relayResponseID: payload.inputFromAdvisorResponse }
        : { lineage: payload.lineage, expectedRevision: payload.expectedRevision }),
    }, dispatch);
    // Hand back the exact owner-record clone that was validated above, so
    // materialize never needs a second git read or an ordinary-root fallback.
    return { dispatch, clone: bound };
  }
  let projectId: string;
  try {
    projectId = baseProjectID(resolveProjectID(projectDir, ctx.config.projects));
  } catch {
    throw bindingRefusal(
      operation,
      named,
      CAPTURE_LINEAGE_UNKNOWN,
      "the project does not resolve in the trusted allowlist",
    );
  }
  const lineage = captureLineage(ctx, projectId, payload);
  if (lineage !== undefined && readLineageOwner(ctx, projectId, lineage)?.clone !== undefined) {
    throw bindingRefusal(
      operation,
      named,
      CAPTURE_LINEAGE_UNKNOWN,
      "the lineage is bound to a review clone, not to this project root",
    );
  }
  await assertCaptureOwner(ctx, {
    projectDir,
    projectId,
    sessionID: req.sessionID,
    operation,
    ...(payload.inputFromAdvisorResponse !== undefined
      ? { relayResponseID: payload.inputFromAdvisorResponse }
      : { lineage: payload.lineage, expectedRevision: payload.expectedRevision }),
  });
  return { dispatch: undefined };
}

/**
 * Resolve the broker-owned project id for a lineage whose ownership the broker
 * records. Shared by the start and recover paths so the clone-namespace checks
 * and their typed refusals stay identical.
 */
function resolveOwnerProject(
  ctx: SddOpContext,
  projectDir: string,
  operation: string,
  lineage: string | undefined,
  clone?: LineageCloneRecord,
): { projectId: string; clone?: LineageCloneRecord } {
  if (classifyProjectDir(ctx.config.stateDir, projectDir) === "inside") {
    // A namespace path NEVER falls back to ordinary-project recording. Its
    // owner record is keyed by the BASE project id and must carry the verified
    // clone that the gate already checked.
    const parsed = parseReviewClonePath(reviewCloneRoot(ctx.config.stateDir), projectDir);
    if (clone === undefined || parsed === undefined || parsed.path !== projectDir || parsed.projectID !== clone.projectID) {
      throw bindingRefusal(
        operation,
        lineage,
        CAPTURE_LINEAGE_UNKNOWN,
        "the review clone is not a derived review clone identity",
      );
    }
    return { projectId: baseProjectID(parsed.projectID), clone };
  }
  try {
    return { projectId: baseProjectID(resolveProjectID(projectDir, ctx.config.projects)) };
  } catch {
    throw bindingRefusal(
      operation,
      lineage,
      CAPTURE_LINEAGE_UNKNOWN,
      "the project does not resolve in the trusted allowlist",
    );
  }
}

/**
 * Record ownership for a lineage the broker itself just established. Called
 * for EVERY supported start/materialize success that yields a lineage_id; the
 * external-lens marker is applied separately and only for that start kind.
 */
function recordEstablishedLineage(
  ctx: SddOpContext,
  req: BrokerRequestEnvelope,
  projectDir: string,
  operation: string,
  result: { json: unknown },
  clone?: LineageCloneRecord,
): string | undefined {
  const lineage = (result.json as { lineage_id?: unknown } | null)?.lineage_id;
  if (typeof lineage !== "string") return undefined;
  if (!CAPTURE_LINEAGE_RE.test(lineage)) {
    throw bindingRefusal(operation, undefined, CAPTURE_LINEAGE_UNKNOWN, "the established lineage is unreadable");
  }
  const resolved = resolveOwnerProject(ctx, projectDir, operation, lineage, clone);
  recordLineageOwner(
    ctx,
    resolved.projectId,
    lineage,
    req.sessionID,
    ctx.store.get(req.sessionID)?.agent,
    resolved.clone,
  );
  return resolved.projectId;
}

const REVIEW_TRACE_REFUSAL =
  "reviewStart trace must resolve unambiguously outside the project root";

function assertTraceOutsideProject(projectDir: string, trace: unknown): void {
  if (typeof trace !== "string") throw new ValidationError(REVIEW_TRACE_REFUSAL);

  let projectRoot: string;
  try {
    projectRoot = realpathSync(projectDir);
  } catch {
    throw new ValidationError(REVIEW_TRACE_REFUSAL);
  }

  let candidate = resolve(projectRoot, trace);
  const missingParts: string[] = [];
  while (true) {
    try {
      candidate = resolve(realpathSync(candidate), ...[...missingParts].reverse());
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw new ValidationError(REVIEW_TRACE_REFUSAL);
      try {
        lstatSync(candidate);
        throw new ValidationError(REVIEW_TRACE_REFUSAL);
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new ValidationError(REVIEW_TRACE_REFUSAL);
        }
      }
      const parent = dirname(candidate);
      if (parent === candidate) throw new ValidationError(REVIEW_TRACE_REFUSAL);
      missingParts.push(basename(candidate));
      candidate = parent;
    }
  }

  const fromRoot = relative(projectRoot, candidate);
  if (
    fromRoot === "" ||
    (!isAbsolute(fromRoot) &&
      fromRoot !== ".." &&
      !fromRoot.startsWith(`..${sep}`))
  ) {
    throw new ValidationError(REVIEW_TRACE_REFUSAL);
  }
}

/**
 * Q196: reserve chain consent for ONE exact candidate tree. The caller passes the
 * STORED chain label and the tree that the broker verified; neither may come from
 * the request. Synchronous: the refusal and the reserve see the same store, and a
 * refusal writes nothing, so it spends no budget.
 */
function reserveTreeBoundConsent(
  ctx: SddOpContext,
  input: Omit<ConsentConsumeInput, "label"> & { chainLabel: string; candidateTree: string },
): ConsentReservation | undefined {
  const { chainLabel, candidateTree, ...rest } = input;
  if (consentNamesOtherTree(ctx, { projectID: input.projectID, chainLabel, candidateTree })) {
    throw consentRefusal(
      "CONSENT_CANDIDATE_TREE_MISMATCH",
      `the owner's consent for "${chainLabel}" does not name candidate tree ${candidateTree}`,
    );
  }
  return reserveReviewConsent(ctx, { ...rest, label: treeBoundConsentLabel(chainLabel, candidateTree) });
}

/**
 * P1e t3: resolve the review-start chain SERVER-SIDE. The label is never read from
 * the payload — that would be a self-grant. An unknown chain, an unlabeled chain,
 * a chain of another project or a non-canonical projectDir resolve nothing, and
 * the caller refuses the start. A chainID that is not even a non-empty string is a
 * typed CONSENT_START_REFUSED here.
 */
function resolveChainConsent(
  ctx: SddOpContext,
  chainID: unknown,
  projectDir: string,
): { projectID: string; chainID: string; chainLabel: string } | undefined {
  if (typeof chainID !== "string" || chainID.length === 0) {
    // A chainID this malformed is still an attempted CHAIN start, so it gets the
    // same typed CONSENT_START_REFUSED as every other unusable chain — never a
    // generic validator error and never the owner-prompt branch.
    throw consentRefusal("CONSENT_START_REFUSED", "chainID must be a non-empty string");
  }
  let projectID: string;
  try {
    // The owner-ops namespace: consent records are keyed by this exact projectID.
    projectID = resolveCanonicalProjectRoot(ctx, projectDir).projectID;
  } catch {
    return undefined;
  }
  let binding: { projectID: string; label?: string };
  try {
    binding = chainConsentBinding(ctx, chainID);
  } catch {
    return undefined; // unknown or corrupt chain
  }
  if (binding.projectID !== projectID || binding.label === undefined) return undefined;
  return { projectID, chainID, chainLabel: binding.label };
}

/**
 * Q201 S12: resolve `chainID` with `stage` from the plain project directory. The
 * project match uses the stored chain record and runs before any stage or clone
 * git work. `stageShow` gives the latest attempt.
 */
async function resolveStagedRequest(ctx: SddOpContext, payload: SddPayload) {
  const refuse = (why: string) => consentRefusal("CONSENT_START_REFUSED", why);
  const { chainID, stage: n } = payload;
  if (chainID === undefined) throw refuse("stage requires chainID");
  if (n === undefined) throw refuse("chainID requires stage");
  if (typeof chainID !== "string" || chainID.length === 0) throw refuse("chainID must be a non-empty string");
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 99) throw refuse("stage must be an integer from 1 to 99");
  const { projectID } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
  if (loadChainForBinding(ctx, chainID)?.projectID !== projectID) throw refuse("the chain does not belong to this project");
  const { chain, stage } = await stageShow(ctx, chainID, n);
  if ((stage.state !== "READY" && stage.state !== "APPROVED") || stage.result === undefined) {
    throw refuse(`stage ${n} is ${stage.state}, not READY or APPROVED`);
  }
  return { chain, stage, n, result: stage.result };
}

/** Q201 S12: the derived clone of the staged request, created or reused (S9). */
async function deriveStagedClone(ctx: SddOpContext, payload: SddPayload): Promise<string> {
  const { chain, stage, n, result } = await resolveStagedRequest(ctx, payload);
  const clone = await materializeReviewClone(
    {
      stateDir: ctx.config.stateDir,
      projectID: chain.projectID,
      chainID: chain.id,
      stage: n,
      ...(stage.attempt === undefined ? {} : { attempt: stage.attempt }),
      baseline: stage.baseline,
      result,
    },
    { projects: ctx.config.projects },
  );
  return clone.path;
}

const STAGED_PATHS_MAX_OUTPUT_BYTES = 1024 * 1024;

/**
 * Q201 S16: the changed paths of the pinned commits, read in the clone. The raw
 * output is parsed: a trim would alter a path. An unusable list is refused.
 */
async function readStagedChangedPaths(ctx: SddOpContext, binding: ReviewStartBinding): Promise<string[]> {
  const unverified = () => consentRefusal("CONSENT_PATHS_UNVERIFIED", "the changed paths of the stage cannot be established");
  let listing: Awaited<ReturnType<SddOpContext["git"]["spawn"]>>;
  try {
    listing = await ctx.git.spawn(buildStagedChangedPathsArgv(binding.baseline, binding.result), {
      cwd: binding.projectRoot,
      timeoutMs: DIRECT_RESOLVE_TIMEOUT_MS,
      maxOutputBytes: STAGED_PATHS_MAX_OUTPUT_BYTES,
    });
  } catch {
    throw unverified();
  }
  if (listing.status !== 0 || listing.timedOut || listing.outputTruncated === true || listing.stdoutLossy === true) throw unverified();
  const { paths, complete } = parseNulDelimitedPaths(listing.stdout);
  if (!complete || paths.length === 0) throw unverified();
  return paths;
}

/**
 * Q201 S17: (a) the record for the exact tree, (b) the record of the plain chain
 * label whose arm has paths, (c) refusal. `changedPaths` is absent on every
 * start that is not staged, which then has (a) and (c) only. Synchronous.
 */
function reserveStagedConsent(
  ctx: SddOpContext,
  input: Omit<ConsentConsumeInput, "label"> & { chainLabel: string; candidateTree: string },
): ConsentReservation | undefined {
  const { changedPaths, ...exact } = input;
  if (changedPaths === undefined) return reserveTreeBoundConsent(ctx, exact);
  const { chainLabel, candidateTree, ...base } = exact;
  return reserveReviewConsent(ctx, { ...base, label: treeBoundConsentLabel(chainLabel, candidateTree) })
    ?? reserveReviewConsent(ctx, { ...base, label: chainLabel, changedPaths })
    ?? reserveTreeBoundConsent(ctx, exact);
}

/**
 * Q162 AC3: the review-start keys that contradict `committedOnly: true`.
 *
 * A committed-only direct review is bound to the COMMITTED tree at the pinned
 * HEAD, so an enabled workspace overlay or selected untracked content would put content
 * into the review that the owner's commit-scoped consent never covered (F2).
 * These are refused as INPUT VALIDATION — never silently overridden and never a
 * quiet fallback to the interactive consent path — so untracked or uncommitted
 * bytes can never ride along with a burned commit record.
 */
const DIRECT_SCOPE_KEYS = ["workspaceOverlay", "untrackedScope", "expectedUntrackedInventory", "intendedUntracked"] as const;

/** Reject unsafe scope values, not explicit declarations that exclude content. */
function assertNoDirectScopeFlags(payload: SddPayload): void {
  for (const key of DIRECT_SCOPE_KEYS) {
    if (key === "workspaceOverlay" && payload[key] === false) continue;
    if (payload.untrackedScope === "exclude" &&
        (key === "untrackedScope" || key === "expectedUntrackedInventory")) continue;
    if (payload[key] !== undefined) {
      throw new ValidationError(
        `${key} contradicts committedOnly: true on a direct review start; consent is bound to the committed HEAD, so no workspace or untracked content may join it (REVIEW_DIRECT_SCOPE_CONFLICT)`,
      );
    }
  }
  if (payload.untrackedScope === "exclude") {
    assertExpectedUntrackedInventory(payload.expectedUntrackedInventory);
  }
}

/** Bound on one git resolution argv vector's retained output. */
const DIRECT_RESOLVE_MAX_OUTPUT_BYTES = 64 * 1024;
/** Bound on one git resolution spawn (two `rev-parse` calls, one status scan). */
const DIRECT_RESOLVE_TIMEOUT_MS = 30_000;

/**
 * What git reported about the canonical project root at review start.
 *
 * `identities` are the SERVER-RESOLVED candidate identities this start may be
 * funded by: the HEAD commit always, plus the current branch when HEAD is
 * attached AND the root is the repository toplevel (F5 — for a registered
 * subdirectory the ref belongs to the enclosing repository, so a "branch of this
 * project" would be a lie; the commit form still matches).
 */
export interface DirectReviewCandidate {
  identities: ConsentCandidate[];
  /** The commit HEAD resolved to. The review head is pinned to it. */
  head: string;
}

/** One git argv vector against the canonical root; null on any failure. */
async function directGitStdout(ctx: SddOpContext, projectRoot: string, args: readonly string[]): Promise<string | null> {
  if (ctx.git === undefined || typeof ctx.git.spawn !== "function") return null;
  let result: Awaited<ReturnType<SddOpContext["git"]["spawn"]>>;
  try {
    result = await ctx.git.spawn(["git", ...args], {
      cwd: projectRoot,
      timeoutMs: DIRECT_RESOLVE_TIMEOUT_MS,
      maxOutputBytes: DIRECT_RESOLVE_MAX_OUTPUT_BYTES,
    });
  } catch {
    return null;
  }
  if (result.status !== 0 || result.timedOut || result.outputTruncated) return null;
  return result.stdout.trim();
}

const DIRECT_COMMIT_RE = /^[0-9a-f]{40}$/;
/** Q192: raw, lowercase-only full commit id required of every START base. */
const START_REF_DETAIL = "the review base ref must be a full 40-hex commit id";

/**
 * Resolve the DIRECT-path candidate from git, at the ONE canonical root that also
 * yields the projectID (F5 anti-self-grant: never a second root).
 *
 * Returns null — "no consumption, ordinary interactive path, never a reviewStart
 * error" (D3/D4) — when git is unavailable, HEAD does not resolve, or the tracked
 * worktree is dirty (D4: only committed content may be reviewed under a
 * commit-scoped consent). The provider `target` token is never consulted.
 */
async function resolveDirectReviewCandidate(
  ctx: SddOpContext,
  projectRoot: string,
): Promise<DirectReviewCandidate | null> {
  const head = await directGitStdout(ctx, projectRoot, ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"]);
  if (head === null || !DIRECT_COMMIT_RE.test(head)) return null;
  // D4: a dirty TRACKED tree means the review would include uncommitted bytes.
  const dirty = await directGitStdout(ctx, projectRoot, ["status", "--porcelain", "--untracked-files=no"]);
  if (dirty === null || dirty.length > 0) return null;
  const identities: ConsentCandidate[] = [{ kind: "commit", sha: head }];
  // Branch identity only when HEAD is attached and this root IS the toplevel.
  const branch = await directGitStdout(ctx, projectRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch !== null && branch.length > 0 && branch !== "HEAD") {
    const toplevel = await directGitStdout(ctx, projectRoot, ["rev-parse", "--show-toplevel"]);
    if (toplevel !== null && toplevel.length > 0) {
      let sameRoot = false;
      try {
        sameRoot = realpathSync(toplevel) === realpathSync(projectRoot);
      } catch {
        sameRoot = false;
      }
      if (sameRoot) identities.push({ kind: "branch", name: branch });
    }
  }
  return { identities, head };
}

/**
 * Q162 AC3 gate: TRUE only for a chainless, committed-only review start.
 *
 * A chain start keeps the legacy path byte-compatible; a workspace/workspace-
 * overlay start is not commit-scoped and is never funded by a commit record.
 */
function isDirectConsentStart(payload: SddPayload): boolean {
  return payload.chainID === undefined && payload.committedOnly === true;
}

/**
 * Reserve day-scoped consent for a DIRECT (chainless) review start.
 *
 * Order mirrors the chain path: authorize -> canonical projectID -> git
 * resolution -> ONE synchronous reserve. Returns the reservation plus the
 * candidate the review head must be pinned to, or undefined on the ordinary
 * interactive path.
 */
async function reserveDirectConsentForReviewStart(
  ctx: SddOpContext,
  payload: SddPayload,
  projectDir: string,
): Promise<{ reservation: ConsentReservation; head: string } | undefined> {
  assertNoDirectScopeFlags(payload);
  let canonical: { projectID: string; projectRoot: string };
  try {
    // ONE resolution: the projectID axis and the git cwd are the same root.
    canonical = resolveCanonicalProjectRoot(ctx, projectDir);
  } catch {
    return undefined; // canonical refusal: no consumption, never a reviewStart error
  }
  const resolved = await resolveDirectReviewCandidate(ctx, canonical.projectRoot);
  if (resolved === null) return undefined;
  const reservation = reserveDirectReviewConsent(ctx, {
    projectID: canonical.projectID,
    identities: resolved.identities,
  });
  if (reservation === undefined) return undefined;
  return { reservation, head: resolved.head };
}

/**
 * Q162 AC3 pinning re-verify: immediately before the dispatch, confirm git STILL
 * reports the pinned head. A moved tip means the review the owner consented to is
 * not the review about to start, so the caller records CONSUME_FAILED and never
 * passes granted consent.
 */
async function pinnedHeadStillCurrent(ctx: SddOpContext, projectRoot: string, pinned: string): Promise<boolean> {
  const head = await directGitStdout(ctx, projectRoot, ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"]);
  return head !== null && head === pinned;
}

/** The provider lineage of a successful start, or undefined when it produced none usable. */
function startedLineage(started: SddRuntimeResult): string | undefined {
  if (started.status !== 0) return undefined;
  const lineage = (started.json as { lineage_id?: unknown } | null)?.lineage_id;
  return typeof lineage === "string" && lineage.length > 0 && lineage.length <= 512 && !/[\u0000-\u001f\u007f]/.test(lineage)
    ? lineage
    : undefined;
}

/**
 * Post-start audit completion: CONSUMED with the lineage, or CONSUME_FAILED. The
 * result the caller receives is never rewritten, and the reservation is never
 * un-burned — a recording failure is logged, not retried into another outcome.
 */
function completeConsentConsumption(
  ctx: SddOpContext,
  sessionID: string,
  reservation: ConsentReservation | undefined,
  outcome: { lineage: string } | { failure: string },
): void {
  if (!reservation) return;
  try {
    const recorded =
      "lineage" in outcome
        ? finalizeReviewConsent(ctx, reservation, outcome.lineage)
        : recordConsentConsumptionFailure(ctx, reservation, outcome.failure);
    // A false return is a real audit gap, never a silent drop: the start already
    // happened under this arm, but its spot in the record could not be written.
    if (!recorded) {
      // Q162: a direct reservation has no chain, so the log names its candidate
      // instead — the identity the owner's statement actually bound.
      const identity =
        reservation.chainID !== undefined
          ? `chain ${reservation.chainID}`
          : `commit ${reservation.candidate?.kind === "commit" ? reservation.candidate.sha : JSON.stringify(reservation.candidate)}`;
      ctx.logger?.log?.({
        sessionID,
        operation: "reviewConsentConsume",
        result: "error",
        error: `consumption event not recorded for ${identity} (CONSUME_AUDIT_INCOMPLETE); the burn stands`,
      });
    }
  } catch (error) {
    try {
      ctx.logger?.log?.({
        sessionID,
        operation: "reviewConsentConsume",
        result: "error",
        error: redact(error instanceof Error ? error.message : String(error)).slice(0, 500),
      });
    } catch {
      // Logging must not turn a completed start (or a refusal) into another failure.
    }
  }
}

/**
 * Q173: the exact public START arguments the broker forwards to the runtime.
 * `consent` and `hostApproval` are deliberately absent — caller consent has no
 * authority, and the internal evidence is validated separately — and no arbitrary
 * execute key is ever spread through. This list is ARGV-EXACT: it is the set
 * `buildReviewArgv` accepts, so it also drives dispatch.
 */
const REVIEW_START_FORWARD_KEYS = [
  "agent",
  "contract",
  "target",
  "targetEvidence",
  "projection",
  "focus",
  "lenses",
  "lensesReason",
  "untrackedScope",
  "expectedUntrackedInventory",
  "intendedUntracked",
  "baseRef",
  "committedOnly",
  "workspaceOverlay",
  "lineage",
  "locale",
  "policy",
  "trace",
] as const;

/**
 * Q173 F01: what an owner approval BINDS. `externalLenses` selects the broker's
 * agentless advisor flow and is NOT a provider START argument (the frozen command
 * fields are the only argv keys, so the provider argv stays unchanged), but it
 * changes WHICH review the owner is authorizing. It is therefore part of the
 * approval snapshot and fingerprint while the dispatch allowlist above stays
 * argv-exact: an approval given for one start kind can never fund the other.
 */
const REVIEW_START_BOUND_KEYS = [...REVIEW_START_FORWARD_KEYS, "externalLenses"] as const;

/** S2 E: a pending owner approval is useful for ten minutes and never persisted. */
const OWNER_APPROVAL_TTL_MS = 10 * 60 * 1000;
/** S2 E: bounded process memory; overflow is a typed refusal, never an eviction. */
const OWNER_APPROVAL_MAX = 256;
const OWNER_APPROVAL_ID_RE = /^[0-9a-f]{32}$/;

/** Lazy expiry: an entry past its TTL can never be used, so it stops occupying a slot. */
function pruneExpiredApprovals(now: number): void {
  for (const [approvalID, entry] of pendingApprovals) {
    if (now - entry.createdAt > OWNER_APPROVAL_TTL_MS) pendingApprovals.delete(approvalID);
  }
}

/**
 * Process-memory only. A broker restart constructs no entries, so every ID minted
 * before the restart becomes unusable. The entry is immutable after creation.
 */
const pendingApprovals = new Map<string, PendingApproval>();

/** Test seam: clear the in-memory store exactly as a restart would. Never a request field. */
export function resetOwnerApprovalStore(): void {
  pendingApprovals.clear();
}

/** Test seam: age pending approvals for the expiry test without sleeping. Never a request field. */
export function ageOwnerApprovalStore(ms: number): void {
  for (const entry of pendingApprovals.values()) entry.createdAt -= ms;
}

function consentRefusal(code: ConsentDecisionCode, detail: string): ValidationError {
  return new ValidationError(`${code}: ${detail}`);
}

/**
 * D1: everything resolved for a staged START, or a typed refusal.
 */
export interface ReviewStartBinding {
  projectID: string;
  /** The canonical derived clone path (the root the provider must run in). */
  projectRoot: string;
  clone: ReviewCloneIdentity;
  binding: CheckedBinding;
  /** All fields below come from trusted broker state, never from the request. */
  label: string;
  baseline: string;
  ref: string;
  result: string;
  ownerSessionID: string;
}

const START_CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/** Resolve a staged START into ONE trusted, pinned, review-eligible clone identity. */
export async function resolveReviewStartBinding(
  ctx: SddOpContext,
  projectDir: unknown,
  sessionID: string,
  requestChainID: unknown,
): Promise<ReviewStartBinding> {
  if (typeof projectDir !== "string" || projectDir.length === 0 || !isAbsolute(projectDir) || START_CONTROL_CHARACTERS.test(projectDir)) {
    throw new ValidationError("projectDir must be a non-empty string");
  }
  if (typeof sessionID !== "string" || sessionID.length === 0) {
    throw new ValidationError("review start requires a session id");
  }
  const clone = parseReviewClonePath(reviewCloneRoot(ctx.config.stateDir), projectDir);
  if (clone === undefined) {
    throw consentRefusal("CONSENT_START_REFUSED", "the review start path is not a derived review clone identity");
  }
  // D2: one boolean over all four sources; no source may pass on its own. The
  // label comes ONLY from the stored chain record, which must name the clone's
  // exact project id (a D36 worktree has its virtual id). A request naming
  // another chain cannot verify against this clone, even with a matching path.
  const chain = loadChainForBinding(ctx, clone.chainID);
  const holds =
    findProject(ctx.config.projects, clone.projectID) !== undefined &&
    chain !== undefined &&
    chain.projectID === clone.projectID &&
    chain.id === clone.chainID &&
    chain.label !== undefined &&
    clone.chainID === requestChainID;
  if (!holds || chain === undefined || chain.label === undefined) {
    throw consentRefusal("CONSENT_START_REFUSED", "the review clone does not name one trusted project and chain");
  }
  // D3a: ownership comes from the store, never from the caller's session id.
  const owners = ctx.store.list().filter((record) => {
    const member = record.chain;
    return member !== undefined &&
      member.id === clone.chainID &&
      member.n === clone.n &&
      (member.attempt ?? 1) === clone.attempt &&
      record.state !== "FAILED_CLOSED";
  });
  const member = owners[0]?.chain;
  if (owners.length !== 1 || member === undefined) {
    throw consentRefusal("CONSENT_START_REFUSED", "the review clone has no single owning worker session for its stage");
  }
  const ownerSessionID = owners[0]!.sessionID;
  const pin = await stagePinState(ctx, clone.chainID, clone.n, clone.attempt);
  if (pin.pinned === undefined) {
    throw consentRefusal("CONSENT_START_REFUSED", "the review clone's stage ref does not resolve to its pinned result");
  }
  const result = pin.pinned;
  const head = await directGitStdout(ctx, clone.path, ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"]);
  if (head === null || !DIRECT_COMMIT_RE.test(head) || head !== result) {
    throw consentRefusal("CONSENT_START_REFUSED", "the review clone HEAD is not the pinned stage result");
  }
  // D3b/D4: eligibility is read synchronously AFTER the HEAD await, so a
  // decision recorded during that await cannot be missed (B2).
  assertStageReviewEligible(ctx, clone.chainID, clone.n, clone.attempt);
  return {
    projectID: clone.projectID,
    projectRoot: clone.path,
    clone,
    binding: { projectID: clone.projectID, projectRoot: clone.path, clone },
    label: chain.label,
    baseline: member.baseline,
    ref: stageRef(clone.chainID, clone.n, clone.attempt),
    result,
    ownerSessionID,
  };
}

/** Canonical fingerprint from broker-built values: sorted keys, never a caller digest. */
function startArgsFingerprint(args: SddPayload): string {
  const keys = Object.keys(args).sort();
  return JSON.stringify(keys.map((key) => [key, args[key]]));
}

/**
 * The exact sanitized START binding an owner approval covers: every forwarded
 * START argument plus the broker-side selectors (`chainID`, `externalLenses`)
 * that decide WHICH review the owner is authorizing. Both selectors stay
 * broker-side: neither is ever forwarded to the provider argv.
 */
function startArgsSnapshot(projectDir: string, payload: SddPayload): SddPayload {
  return {
    projectDir,
    ...reviewOptional(payload, REVIEW_START_BOUND_KEYS),
    ...(payload.chainID === undefined ? {} : { chainID: payload.chainID }),
  };
}

interface StartIdentity {
  projectID: string;
  projectRoot: string;
  head: string;
  baseCommit: string;
}

/**
 * Broker-resolved identity for one START: the canonical project, the explicit base
 * resolved to a full commit, and the exact HEAD candidate. Read-only git identity
 * only — no provider START/STATUS and no lineage write happens before the owner
 * assertion completes.
 */
async function resolveStartIdentity(
  ctx: SddOpContext,
  projectDir: string,
  baseRef: string,
): Promise<StartIdentity> {
  const canonical = resolveCanonicalProjectRoot(ctx, projectDir);
  const head = await directGitStdout(ctx, canonical.projectRoot, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    "HEAD^{commit}",
  ]);
  if (head === null || !DIRECT_COMMIT_RE.test(head)) {
    throw consentRefusal("CONSENT_START_REFUSED", "the review candidate HEAD cannot be established");
  }
  const baseCommit = await directGitStdout(ctx, canonical.projectRoot, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${baseRef}^{commit}`,
  ]);
  if (baseCommit === null || !DIRECT_COMMIT_RE.test(baseCommit)) {
    throw consentRefusal("CONSENT_START_REFUSED", "the review base ref cannot be resolved to a commit");
  }
  return { projectID: canonical.projectID, projectRoot: canonical.projectRoot, head, baseCommit };
}

/**
 * S2 D: the immutable, broker-resolved context the owner prompt must show.
 * It carries the chain identity when one is present (broker-side only) and the
 * broker-side start kind, so the prompt names exactly one review scope. There is
 * no stage axis: `reviewStart` accepts no stage field, and stage selection belongs
 * to the staging-chain decision operations, never to this approval.
 *
 * Q173 F1: `target`, `targetEvidence` and `candidateTree` are the
 * provider-negotiated candidate content, not a HEAD guess, so a workspace/staged
 * prompt names the exact bytes the approval covers.
 */
function buildApprovalContext(
  payload: SddPayload,
  identity: StartIdentity,
  candidate: ReviewStartCandidateEvidence,
  args: SddPayload,
  sessionID: string,
  agent: string | undefined,
): ApprovalContext {
  const stringField = (key: string): string | undefined =>
    typeof payload[key] === "string" ? (payload[key] as string) : undefined;
  const expectedUntrackedInventory = stringField("expectedUntrackedInventory");
  const lenses = stringField("lenses");
  const lensesReason = stringField("lensesReason");
  const scope = { projection: payload.projection, committedOnly: payload.committedOnly, ...candidate.startIdentity };
  return {
    projectID: identity.projectID,
    projectRoot: identity.projectRoot,
    ...(typeof payload.chainID === "string" ? { chainID: payload.chainID } : {}),
    baseRef: payload.baseRef as string,
    baseCommit: identity.baseCommit,
    candidate: { kind: "commit", sha: identity.head },
    candidateTree: candidate.candidateTree,
    target: candidate.target,
    targetEvidence: candidate.targetEvidence,
    // Q203: the owner sees the scope that START sends, not the scope that the caller wrote or omitted.
    ...(scope.projection === undefined
      ? {}
      : { projection: scope.projection as ApprovalContext["projection"] }),
    committedOnly: scope.committedOnly === true,
    workspaceOverlay: payload.workspaceOverlay === true,
    // Q173 F01: the broker-side start kind is part of the approved scope.
    externalLenses: payload.externalLenses === true,
    ...(payload.untrackedScope === undefined
      ? {}
      : { untrackedScope: payload.untrackedScope as "exclude" | "select" }),
    ...(expectedUntrackedInventory === undefined ? {} : { expectedUntrackedInventory }),
    ...(Array.isArray(payload.intendedUntracked)
      ? { intendedUntracked: [...(payload.intendedUntracked as string[])] }
      : {}),
    ...(lenses === undefined ? {} : { lenses }),
    ...(lensesReason === undefined ? {} : { lensesReason }),
    sessionID,
    ...(agent === undefined ? {} : { agent }),
    startArgs: args,
  };
}

/** Refuse the owner consent path while OpenChamber can answer the request in place of the owner. */
function assertOnlyOwnerAnswers(ctx: SddOpContext, sessionID: string): void {
  const reason = openChamberAnswersFor(ctx.config.openChamberSettingsPath, sessionID);
  if (reason !== undefined) throw consentRefusal("CONSENT_START_REFUSED", reason);
}

/** S2 C/E: mint one correlation ID and the bounded pending entry behind it. */
function createPendingApproval(
  ctx: SddOpContext,
  req: BrokerRequestEnvelope,
  payload: SddPayload,
  projectDir: string,
  identity: StartIdentity,
  candidate: ReviewStartCandidateEvidence,
): OwnerConsentRequired {
  assertOnlyOwnerAnswers(ctx, req.sessionID);
  const now = Date.now();
  pruneExpiredApprovals(now);
  if (pendingApprovals.size >= OWNER_APPROVAL_MAX) {
    throw consentRefusal(
      "CONSENT_APPROVAL_OVERFLOW",
      `at most ${OWNER_APPROVAL_MAX} owner approvals may be pending`,
    );
  }
  const args = startArgsSnapshot(projectDir, payload);
  const agent = ctx.store.get(req.sessionID)?.agent;
  let approvalID: string;
  do {
    approvalID = randomBytes(16).toString("hex");
  } while (pendingApprovals.has(approvalID));
  const context = buildApprovalContext(payload, identity, candidate, args, req.sessionID, agent);
  pendingApprovals.set(approvalID, {
    approvalID,
    sessionID: req.sessionID,
    ...(agent === undefined ? {} : { agent }),
    argsFingerprint: startArgsFingerprint(args),
    identity: {
      head: identity.head,
      baseCommit: identity.baseCommit,
      target: candidate.target,
      targetEvidence: candidate.targetEvidence,
      candidateTree: candidate.candidateTree,
    },
    context,
    createdAt: Date.now(),
  });
  return {
    kind: "owner_consent_required",
    code: "CONSENT_OWNER_REQUIRED",
    approvalID,
    approvalContext: context,
  };
}

/**
 * Q173 F2 residual: extract the bounded correlation ID from an arbitrary value
 * WITHOUT admitting the value's shape. Recognition and exact-shape admission are
 * separate so a recognizable same-origin ID submitted with an extra field can
 * still be invalidated before the shape refusal.
 */
function recognizeApprovalID(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const approvalID = (value as { approvalID?: unknown }).approvalID;
  return typeof approvalID === "string" && OWNER_APPROVAL_ID_RE.test(approvalID) ? approvalID : undefined;
}

/** Exact `{ approvalID }` shape: no extra field, no truthiness, no bearer token. */
function isExactHostApprovalShape(value: unknown, approvalID: string): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length === 1 &&
    keys[0] === "approvalID" &&
    (value as { approvalID?: unknown }).approvalID === approvalID
  );
}

/**
 * Q173 F2: resolve and BURN a recognizable same-origin pending ID in ONE
 * synchronous section, immediately after authorization and BEFORE any request
 * validation, consent reservation or await that can fail. A changed or refused
 * request therefore ends the approval's utility instead of leaving the ID
 * replayable with the original arguments.
 *
 * Q173 F2 residual: the ID is RECOGNIZED first (a bounded value, not an exact
 * shape) so a malformed `hostApproval` carrying a live same-origin ID is still
 * burned before the shape refusal. The order is fixed:
 *   1. no recognizable ID -> INVALID, nothing to locate;
 *   2. unknown ID -> INVALID, nothing to burn;
 *   3. expired -> deleted and STALE (already unusable);
 *   4. foreign session/agent -> INVALID WITHOUT deleting the owner's entry;
 *   5. same-origin -> burned exactly once here, then:
 *        - malformed shape -> INVALID (burn stands, no double-burn),
 *        - well-formed -> the burned entry is returned.
 *
 * Correlation only, never a bearer credential.
 */
function burnHostApproval(
  ctx: SddOpContext,
  req: BrokerRequestEnvelope,
  hostApproval: unknown,
): PendingApproval {
  const approvalID = recognizeApprovalID(hostApproval);
  if (approvalID === undefined) {
    throw consentRefusal("CONSENT_APPROVAL_INVALID", "hostApproval must be exactly { approvalID }");
  }
  const entry = pendingApprovals.get(approvalID);
  if (entry === undefined) {
    throw consentRefusal("CONSENT_APPROVAL_INVALID", "no pending owner approval for this ID");
  }
  if (Date.now() - entry.createdAt > OWNER_APPROVAL_TTL_MS) {
    pendingApprovals.delete(approvalID);
    throw consentRefusal("CONSENT_APPROVAL_STALE", "the owner approval expired");
  }
  if (entry.sessionID !== req.sessionID || entry.agent !== ctx.store.get(req.sessionID)?.agent) {
    throw consentRefusal("CONSENT_APPROVAL_INVALID", "the owner approval belongs to another session/agent");
  }
  // The single-use burn, BEFORE shape admission: a recognizable same-origin ID
  // is spent even when the submitted shape is malformed. No await occurs
  // anywhere in this function, so nothing after this line can restore the ID.
  pendingApprovals.delete(approvalID);
  if (!isExactHostApprovalShape(hostApproval, approvalID)) {
    throw consentRefusal("CONSENT_APPROVAL_INVALID", "hostApproval must carry exactly the approvalID key");
  }
  return entry;
}

/**
 * Q173 F1: establish the EXACT candidate content for a start that has no pinned
 * commit, through the contract's own read-only STATUS/next-transition
 * negotiation. HEAD+base is not the candidate of a workspace or staged review,
 * so a scope the provider cannot negotiate into one `review.start` transition is
 * refused instead of prompting the owner for a HEAD-only approval.
 *
 * The provider-issued target/evidence pair and the candidate tree it names are
 * bound into the pending record; the same negotiation runs immediately before
 * dispatch. Target and evidence tokens are preserved byte-for-byte, but the
 * evidence base field must be exactly the 40-hex tree git reports for the
 * approved base commit: the broker resolves `<baseCommit>^{tree}` itself and
 * never rev-parses the provider token, so evidence for another base can never
 * be bound. The remaining window is the parked Q167 provenance residual:
 * an A -> B -> A content change across the provider's own freeze is not
 * distinguishable by any read-only broker read.
 */
async function negotiateStartCandidate(
  ctx: SddOpContext,
  payload: SddPayload,
  projectDir: string,
  identity: StartIdentity,
  dispatch?: ReviewDispatchOptions,
): Promise<ReviewStartCandidateEvidence> {
  const candidate = await ctx.sddRuntime.reviewStartCandidate({
    projectDir,
    ...(payload.agent === undefined ? {} : { agent: payload.agent }),
    ...(payload.baseRef === undefined ? {} : { baseRef: payload.baseRef }),
    ...(payload.projection === undefined ? {} : { projection: payload.projection }),
    ...(payload.committedOnly === undefined ? {} : { committedOnly: payload.committedOnly }),
    ...(payload.untrackedScope === undefined ? {} : { untrackedScope: payload.untrackedScope }),
    ...(payload.expectedUntrackedInventory === undefined
      ? {}
      : { expectedUntrackedInventory: payload.expectedUntrackedInventory }),
    ...(payload.intendedUntracked === undefined ? {} : { intendedUntracked: payload.intendedUntracked }),
    ...(payload.lenses === undefined ? {} : { lenses: payload.lenses }),
    ...(payload.lensesReason === undefined ? {} : { lensesReason: payload.lensesReason }),
    ...(payload.target === undefined ? {} : { target: payload.target }),
    ...(payload.targetEvidence === undefined ? {} : { targetEvidence: payload.targetEvidence }),
    // Broker-internal: ask the real runtime for the provider's base-ref token.
    includeBaseSelector: true,
    // Q203: START refuses `--target` without these values, so a candidate that lacks one is refused here,
    // before the consent is reserved or the owner is asked.
    includeStartIdentity: true,
    ...(payload.contract === undefined ? {} : { contract: payload.contract }),
    ...(payload.lineage === undefined ? {} : { lineage: payload.lineage }),
  }, dispatch);
  // Q177: the evidence base field is a 40-hex TREE, checked in its raw form
  // (lowercase only: no normalizing, trimming or case folding).
  if (!DIRECT_COMMIT_RE.test(candidate.baseTree)) {
    throw consentRefusal(
      "CONSENT_START_REFUSED",
      "the provider-negotiated candidate evidence names no exact 40-hex base tree",
    );
  }
  // The broker resolves the approved base commit's tree itself. The provider
  // token is never passed to git, so it cannot name a different object.
  const expectedTree = await directGitStdout(ctx, identity.projectRoot, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${identity.baseCommit}^{tree}`,
  ]);
  if (expectedTree === null || !DIRECT_COMMIT_RE.test(expectedTree)) {
    throw consentRefusal("CONSENT_START_REFUSED", "the approved base-commit tree cannot be established");
  }
  if (candidate.baseTree !== expectedTree) {
    throw consentRefusal(
      "CONSENT_START_REFUSED",
      "the provider-negotiated candidate does not bind the approved base tree",
    );
  }
  // Fourth check, kept separate from the three above: the evidence base FIELD
  // is a tree, while the base SELECTOR is a different provider argument. The
  // selector must resolve at the broker's approved root to the same base
  // commit. A stand-in runtime that omits the selector cannot assert this;
  // the real runtime always returns it when asked.
  if (candidate.baseSelector !== undefined) {
    const selected = await directGitStdout(ctx, identity.projectRoot, [
      "rev-parse", "--verify", "--end-of-options", `${candidate.baseSelector}^{commit}`,
    ]);
    if (selected === null || !DIRECT_COMMIT_RE.test(selected) || selected !== identity.baseCommit) {
      throw consentRefusal(
        "CONSENT_START_REFUSED",
        "the provider-negotiated base selector does not resolve to the staged baseline",
      );
    }
  }
  return candidate;
}

/** A start either dispatches the normal provider result or returns a typed continuation. */
export type ReviewStartResult = SddRuntimeResult | OwnerConsentRequired;

/** Review start validates trace at the broker boundary, then preserves the provider token verbatim. */
export function buildReviewStartOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<ReviewStartResult> => {
    // Q173 F2: authorization comes first; then a recognizable same-origin pending
    // ID is invalidated in ONE synchronous section BEFORE payload-key validation,
    // any other request validation, consent reservation or await that can fail, so
    // a changed or refused request can never leave the ID replayable with the
    // original arguments. A foreign session/agent refuses without burning the
    // owner's entry; expired entries are already unusable.
    authorizeHostDispatch(ctx, "reviewStart", req.sessionID, req.agent);
    const rawPayload = req.payload;
    const rawHostApproval =
      typeof rawPayload === "object" && rawPayload !== null && !Array.isArray(rawPayload)
        ? (rawPayload as Record<string, unknown>).hostApproval
        : undefined;
    const burned =
      rawHostApproval === undefined ? undefined : burnHostApproval(ctx, req, rawHostApproval);
    // Again after the answer: a change of the mode answers a request that is already pending. The ID is spent.
    if (burned !== undefined) assertOnlyOwnerAnswers(ctx, req.sessionID);
    const payload = payloadOf(req);
    const projectDir = requireProjectDir(payload);
    // Q172: START must name its base explicitly — never derived from session state,
    // HEAD, a parent, target evidence, stored consent, or provider output. The guard
    // sits here so an omission is refused BEFORE the trace assert, the consent
    // reservation (chain or direct), git candidate work, the runtime dispatch, and
    // any lineage write.
    const baseRef = payload.baseRef;
    // Q192: a base is a commit id, not a ref name, short sha or other object.
    // The full-40-hex shape check runs BEFORE `assertReviewBaseRef` so revision
    // magic such as `HEAD~1` gets the typed Q192 refusal instead of the legacy
    // validator message, on both the approved-root and staged paths. Guard it to
    // non-empty strings so Q172's omitted/empty/non-string refusal is unchanged.
    if (typeof baseRef === "string" && baseRef.length > 0 && !DIRECT_COMMIT_RE.test(baseRef)) {
      throw consentRefusal("CONSENT_START_REFUSED", START_REF_DETAIL);
    }
    assertReviewBaseRef(baseRef);
    if (payload.trace !== undefined) assertTraceOutsideProject(projectDir, payload.trace);
    // External advisors (A4): an external-lens lineage starts WITHOUT a runtime
    // agent, so gentle-ai asks for reviewer results as files; the broker then
    // records the lineage so only stored advisor responses can fill it.
    const externalLenses = payload.externalLenses;
    if (externalLenses !== undefined && externalLenses !== true) {
      throw new ValidationError("externalLenses must be true when present");
    }
    if (externalLenses === true && payload.agent !== undefined) {
      throw new PolicyError("externalLenses starts a review without a runtime agent; do not pass agent");
    }
    // Q203: START builds the same arguments after the reservation. An argument that it always refuses is refused
    // here, before a consent is spent or the owner is asked.
    buildReviewStartArgv({
      binary: "gentle-ai",
      projectRoot: projectDir,
      ...reviewOptional(payload, REVIEW_START_FORWARD_KEYS),
    });
    // Q174 staged START: the clone namespace is prefix-committed. Everything that
    // can fail settles before the synchronous reserve; the reserve has no await.
    // Q201 S14: `stage` selects the same route from the plain project directory.
    const staged = payload.stage !== undefined;
    if (staged || classifyProjectDir(ctx.config.stateDir, projectDir) === "inside") {
      if (externalLenses === true) {
        throw consentRefusal(
          "CONSENT_START_REFUSED",
          "a staged review start has no external-lens routing (the stored consent funds only the runtime review)",
        );
      }
      if (payload.agent === undefined) {
        throw consentRefusal(
          "CONSENT_START_REFUSED",
          "an agentless staged review start has no internal capture path in this unit",
        );
      }
      // The staged dispatch always pins the provider to the staged result, and a
      // pinned start requires committed-only content. Refuse the argument shape
      // BEFORE the reserve so an input mistake never consumes the owner's consent.
      if (payload.committedOnly !== true || (payload.workspaceOverlay !== undefined && payload.workspaceOverlay !== false)) {
        throw consentRefusal(
          "CONSENT_START_REFUSED",
          "a staged review start requires committedOnly without a workspace overlay",
        );
      }
      const cloneDir = staged ? await deriveStagedClone(ctx, payload) : projectDir;
      // The provider runs in the clone, where a relative trace resolves again.
      if (staged && payload.trace !== undefined) assertTraceOutsideProject(cloneDir, payload.trace);
      const binding = await resolveReviewStartBinding(ctx, cloneDir, req.sessionID, payload.chainID);
      // D6: the caller's base must resolve AT THE CLONE to the staged baseline.
      const stagedBase = await directGitStdout(ctx, binding.projectRoot, [
        "rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`,
      ]);
      if (stagedBase === null || !DIRECT_COMMIT_RE.test(stagedBase) || stagedBase !== baseRef) {
        throw consentRefusal("CONSENT_START_REFUSED", START_REF_DETAIL);
      }
      if (stagedBase !== binding.baseline) {
        throw consentRefusal("CONSENT_START_REFUSED", "the review base ref does not resolve to the staged baseline at the review clone");
      }
      // The committed candidate is ALWAYS negotiated at the verified clone,
      // with or without caller evidence; a caller token is never the source.
      const identity: StartIdentity = {
        projectID: binding.projectID,
        projectRoot: binding.projectRoot,
        head: binding.result,
        baseCommit: binding.baseline,
      };
      const candidate = await negotiateStartCandidate(
        ctx, payload, binding.projectRoot, identity, verifiedReviewDispatch(ctx, binding),
      );
      // Three distinct comparisons: (1) base selector -> commit above,
      // (2) negotiated evidence base tree inside negotiateStartCandidate,
      // (3) the pinned stage result tree here. Never merge them.
      const pinnedTree = await directGitStdout(ctx, binding.projectRoot, [
        "rev-parse", "--verify", "--end-of-options", `${binding.result}^{tree}`,
      ]);
      if (pinnedTree === null || !DIRECT_COMMIT_RE.test(pinnedTree) || pinnedTree !== candidate.candidateTree) {
        throw consentRefusal(
          "CONSENT_START_REFUSED",
          "the pinned stage result tree does not match the negotiated candidate tree",
        );
      }
      // S18: only the staged START reads the paths, so only it can use a path record.
      const changedPaths = staged ? await readStagedChangedPaths(ctx, binding) : undefined;
      // SYNCHRONOUS reserve section: no await from here through the RESERVED write.
      assertStageReviewEligible(ctx, binding.clone.chainID, binding.clone.n, binding.clone.attempt);
      const reservation = reserveStagedConsent(ctx, {
        ...(changedPaths === undefined ? {} : { changedPaths }),
        projectID: binding.projectID,
        chainID: binding.clone.chainID,
        chainLabel: binding.label,
        candidateTree: pinnedTree,
        stage: {
          n: binding.clone.n,
          attempt: binding.clone.attempt,
          ref: binding.ref,
          commit: binding.result,
          baseline: binding.baseline,
        },
      });
      if (reservation === undefined) {
        throw consentRefusal("CONSENT_START_REFUSED", "the staged review's chain consent cannot fund this start");
      }
      let started: SddRuntimeResult;
      try {
        started = await ctx.sddRuntime.reviewStart({
          projectDir: binding.projectRoot,
          ...reviewOptional(payload, REVIEW_START_FORWARD_KEYS),
          target: candidate.target,
          targetEvidence: candidate.targetEvidence,
          // The real runtime refuses a candidate without these before the reservation.
          ...candidate.startIdentity,
          consent: "granted",
          // The evidence and both trees were already verified above; carry the
          // pin under the broker-internal key so the legacy binder is skipped
          // while the early and post-start probes still run in the runtime.
          verifiedPinnedHead: binding.result,
        }, verifiedReviewDispatch(ctx, binding));
      } catch (error) {
        completeConsentConsumption(ctx, req.sessionID, reservation, {
          failure: `review start did not run: ${error instanceof Error ? error.message : String(error)}`,
        });
        throw error;
      }
      const lineage = startedLineage(started);
      if (started.status === 0) {
        try {
          if (lineage !== undefined) {
            recordEstablishedLineage(ctx, req, binding.projectRoot, "reviewStart", started, {
              root: binding.clone.root,
              path: binding.clone.path,
              projectID: binding.clone.projectID,
              chainID: binding.clone.chainID,
              n: binding.clone.n,
              attempt: binding.clone.attempt,
              ref: binding.ref,
              result: binding.result,
            });
          }
        } catch (error) {
          completeConsentConsumption(ctx, req.sessionID, reservation, {
            failure: "review start succeeded but its lineage ownership record could not be written",
          });
          if (error instanceof CaptureBindingError || error instanceof PolicyError || error instanceof ValidationError) {
            throw error;
          }
          throw bindingRefusal("reviewStart", lineage, CAPTURE_LINEAGE_UNKNOWN, "the lineage ownership record could not be written");
        }
      }
      completeConsentConsumption(
        ctx,
        req.sessionID,
        reservation,
        lineage !== undefined
          ? { lineage }
          : { failure: `review start ${started.status === null ? "returned no exit status" : `exited ${started.status}`} without a usable lineage_id` },
      );
      return started;
    }
    // Q192 approved-root path: a 40-hex spelling still has to be a COMMIT at
    // the canonical root, identical to the caller's raw value. A tree, tag or
    // unknown object is refused before any consent reserve or burn.
    let canonicalRoot: { projectID: string; projectRoot: string } | undefined;
    try {
      canonicalRoot = resolveCanonicalProjectRoot(ctx, projectDir);
    } catch {
      canonicalRoot = undefined; // the existing start paths keep their own canonical refusal
    }
    if (canonicalRoot !== undefined) {
      const approvedBase = await directGitStdout(ctx, canonicalRoot.projectRoot, [
        "rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`,
      ]);
      if (approvedBase === null || !DIRECT_COMMIT_RE.test(approvedBase) || approvedBase !== baseRef) {
        throw consentRefusal("CONSENT_START_REFUSED", START_REF_DETAIL);
      }
    }
    // Q173 authority selection. The order is fixed: existing authorization ->
    // canonical identity/base checks -> Q162 pre-approval FIRST -> validated
    // one-call owner evidence -> typed refusal. Raw caller consent is never an
    // authority, and nothing below dispatches without a legitimate funder.
    const direct = isDirectConsentStart(payload)
      ? await reserveDirectConsentForReviewStart(ctx, payload, projectDir)
      : undefined;
    let reservation: ConsentReservation | undefined;
    let pinnedHead: string | undefined;
    let approvedCandidate: ReviewStartCandidateEvidence | undefined;
    if (direct !== undefined) {
      // Pinning re-verify (F1), immediately before the dispatch: the candidate
      // the owner's record funds must still be the candidate git reports.
      let current: { projectID: string; projectRoot: string } | undefined;
      try {
        current = resolveCanonicalProjectRoot(ctx, projectDir);
      } catch {
        current = undefined;
      }
      const holds =
        current !== undefined && (await pinnedHeadStillCurrent(ctx, current.projectRoot, direct.head));
      if (!holds) {
        // Q173 S1.5: the burned candidate moved. It never becomes an interactive
        // fallback and never prompts; the reservation stays burned (no refund).
        completeConsentConsumption(ctx, req.sessionID, direct.reservation, {
          failure: `pinned HEAD ${direct.head} is no longer the repository HEAD at dispatch`,
        });
        throw consentRefusal("CONSENT_START_REFUSED", "the consented review candidate moved before dispatch");
      }
      reservation = direct.reservation;
      pinnedHead = direct.head;
    } else if (payload.chainID !== undefined) {
      // Q173 S1.5 / S2 C: a chain start is funded only by its STORED label. A bad
      // binding, unknown/unlabelled/foreign chain, or an expired/revoked/exhausted
      // record is a terminal typed refusal — never the owner-prompt branch, and
      // never an interactive fallback.
      const chain = resolveChainConsent(ctx, payload.chainID, projectDir);
      if (chain !== undefined) {
        // Q196: the consent names one tree, so the broker negotiates the exact
        // candidate first and dispatches that same evidence. An overlay start has
        // no negotiable candidate and cannot be bound.
        if (payload.workspaceOverlay === true) {
          throw consentRefusal("CONSENT_START_REFUSED", "a workspace-overlay start cannot use chain consent");
        }
        const identity = await resolveStartIdentity(ctx, projectDir, baseRef);
        try {
          approvedCandidate = await negotiateStartCandidate(ctx, payload, projectDir, identity);
        } catch (error) {
          if (error instanceof ValidationError) throw error;
          throw consentRefusal(
            "CONSENT_START_REFUSED",
            "the requested review scope has no exact provider-negotiated candidate",
          );
        }
        reservation = reserveTreeBoundConsent(ctx, { ...chain, candidateTree: approvedCandidate.candidateTree });
      }
      if (reservation === undefined) {
        throw consentRefusal(
          "CONSENT_START_REFUSED",
          "the chain's stored consent cannot fund this start (unknown, unlabelled, foreign, expired, revoked, or exhausted)",
        );
      }
    }
    let ownerApproved = false;
    if (burned !== undefined) {
      try {
        // The burn happened above, before the awaited identity and preflight work,
        // so no failure here can restore the ID. The bound arguments, the fresh
        // base/HEAD identity and the exact provider-negotiated candidate content
        // are all re-verified before either authority may dispatch.
        if (burned.argsFingerprint !== startArgsFingerprint(startArgsSnapshot(projectDir, payload))) {
          throw consentRefusal("CONSENT_APPROVAL_STALE", "the review arguments changed since approval");
        }
        const identity = await resolveStartIdentity(ctx, projectDir, baseRef);
        if (burned.identity.head !== identity.head || burned.identity.baseCommit !== identity.baseCommit) {
          throw consentRefusal("CONSENT_APPROVAL_STALE", "the review base or candidate changed since approval");
        }
        const candidate = await negotiateStartCandidate(ctx, payload, projectDir, identity);
        if (
          burned.identity.target !== candidate.target ||
          burned.identity.targetEvidence !== candidate.targetEvidence ||
          burned.identity.candidateTree !== candidate.candidateTree
        ) {
          throw consentRefusal("CONSENT_APPROVAL_STALE", "the review candidate content changed since approval");
        }
        approvedCandidate = candidate;
        ownerApproved = true;
      } catch (error) {
        // F02: a reservation made for this attempt is already burned (no refund),
        // so it gets its terminal audit event before the typed refusal leaves.
        // A CONSUME_FAILED here is complete: never a dangling RESERVED record.
        completeConsentConsumption(ctx, req.sessionID, reservation, {
          failure: `owner approval did not fund this start: ${error instanceof Error ? error.message : String(error)}`,
        });
        throw error;
      }
    }
    if (reservation === undefined && externalLenses === true) {
      // F01: the trusted plugin channel cannot bind an agentless external-lens
      // start, and this refusal no longer sits behind `ownerApproved`, so a
      // consumed approval can never be the way past it. The flag is also bound in
      // the approval fingerprint: it cannot be added after the owner answered.
      throw consentRefusal("CONSENT_START_REFUSED", "an external-lens start has no owner-button consent channel");
    }
    if (reservation === undefined && !ownerApproved) {
      // S2 C/D: no authority to start. Return the broker-owned continuation with a
      // broker-resolved immutable context; no provider START/grant/ack, no audit
      // write and no lineage ownership happens here.
      //
      // Q173 F1: the prompt may only be minted for a candidate the contract can
      // negotiate exactly. A workspace-overlay start has no STATUS flag that names
      // its content, and any scope whose negotiation yields no matching
      // `review.start` transition is refused instead of being described as HEAD.
      if (payload.workspaceOverlay === true) {
        throw consentRefusal(
          "CONSENT_START_REFUSED",
          "a workspace-overlay start has no exact provider-negotiated candidate",
        );
      }
      const identity = await resolveStartIdentity(ctx, projectDir, baseRef);
      let candidate: ReviewStartCandidateEvidence;
      try {
        candidate = await negotiateStartCandidate(ctx, payload, projectDir, identity);
      } catch (error) {
        if (error instanceof ValidationError) throw error;
        throw consentRefusal(
          "CONSENT_START_REFUSED",
          "the requested review scope has no exact provider-negotiated candidate",
        );
      }
      return createPendingApproval(ctx, req, payload, projectDir, identity, candidate);
    }
    let started: SddRuntimeResult;
    try {
      started = await ctx.sddRuntime.reviewStart({
        projectDir,
        ...reviewOptional(payload, REVIEW_START_FORWARD_KEYS),
        // Q173 F1: the owner-approved and chain arms dispatch the exact negotiated
        // candidate evidence, never a bare HEAD identity or an unchecked caller
        // token. The negotiated pair is byte-equal to a caller-supplied one.
        ...(approvedCandidate === undefined
          ? {}
          : {
              target: approvedCandidate.target,
              targetEvidence: approvedCandidate.targetEvidence,
              ...approvedCandidate.startIdentity,
            }),
        // Broker-selected authority only. A caller `consent` is never copied, and
        // chainID itself stays broker-side (never forwarded).
        consent: "granted",
        ...(pinnedHead === undefined ? {} : { pinnedHead }),
      });
    } catch (error) {
      completeConsentConsumption(ctx, req.sessionID, reservation, {
        failure: `review start did not run: ${error instanceof Error ? error.message : String(error)}`,
      });
      throw error;
    }
    const lineage = startedLineage(started);
    // Q158: ownership is recorded for EVERY supported start that yields a
    // lineage, external-lens or internal, BEFORE any marker is written.
    // Q160: and BEFORE the consent's terminal outcome is chosen. A start whose
    // ownership cannot be recorded is refused, so its arm records CONSUME_FAILED
    // exactly once (the burn stands, never re-funded) instead of a CONSUMED for a
    // lineage nobody can use. Untyped failures (fs errors) become a typed refusal.
    let projectId: string | undefined;
    if (started.status === 0) {
      try {
        projectId = recordEstablishedLineage(ctx, req, projectDir, "reviewStart", started);
      } catch (error) {
        completeConsentConsumption(ctx, req.sessionID, reservation, {
          failure: "review start succeeded but its lineage ownership record could not be written",
        });
        if (error instanceof CaptureBindingError || error instanceof PolicyError || error instanceof ValidationError) {
          throw error;
        }
        try {
          ctx.logger?.log?.({
            sessionID: req.sessionID,
            operation: "reviewStart",
            result: "error",
            error: redact(error instanceof Error ? error.message : String(error)).slice(0, 500),
          });
        } catch {
          // Logging must not replace the typed refusal below.
        }
        throw bindingRefusal(
          "reviewStart",
          lineage !== undefined && CAPTURE_LINEAGE_RE.test(lineage) ? lineage : undefined,
          CAPTURE_LINEAGE_UNKNOWN,
          "the lineage ownership record could not be written",
        );
      }
    }
    completeConsentConsumption(
      ctx,
      req.sessionID,
      reservation,
      lineage !== undefined
        ? { lineage }
        : {
            failure: `review start ${started.status === null ? "returned no exit status" : `exited ${started.status}`} without a usable lineage_id`,
          },
    );
    // The marker is applied only to the external-lens start kind, keyed by the
    // projectId the ownership call above resolved (never a second resolution).
    const markerLineage =
      lineage !== undefined && CAPTURE_LINEAGE_RE.test(lineage) ? lineage : undefined;
    if (externalLenses === true && projectId !== undefined && markerLineage !== undefined) {
      markExternalLensLineage(ctx, projectId, markerLineage);
    }
    return started;
  };
}

/**
 * Review capture-result. `input` (project-relative path or `-`) and
 * `inputJson` (inline body staged privately) are mutually exclusive; the
 * broker stages whichever is present as the private `--input` snapshot.
 */
export function buildReviewCaptureResultOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    const raw = payloadOf(req);
    authorizeHostDispatch(ctx, "reviewCaptureResult", req.sessionID, req.agent);
    const payload = routeToReviewClone(ctx, req.sessionID, raw);
    // S20: on the routed path only; '-' is not a file path.
    if (payload !== raw && payload.input !== undefined && payload.input !== "-") {
      throw bindingRefusal(
        "reviewCaptureResult",
        payload.lineage as string,
        CAPTURE_INPUT_PATH_UNSUPPORTED,
        "CAPTURE_INPUT_PATH_UNSUPPORTED: an input file path would resolve in the review clone; use inputJson",
      );
    }
    const projectDir = requireProjectDir(payload);
    const { dispatch, clone: gatedClone } = await gateCapture(ctx, req, payload, "reviewCaptureResult");
    if (payload.inputFromAdvisorResponse !== undefined) {
      return relayAdvisorResponse(ctx, projectDir, payload);
    }
    guardExternalLensCapture(ctx, projectDir, payload, dispatch?.verifiedReviewClone?.projectID);
    const captured = await ctx.sddRuntime.reviewCaptureResult({
      projectDir,
      ...reviewOptional(payload, [
        "agent",
        "input",
        "inputJson",
        "lens",
        "order",
        "target",
        "lineage",
        "expectedRevision",
        "repositoryContext",
        "subjectHash",
        "materialize",
        "preflight",
      ]),
    }, dispatch);
    // A materialize route that establishes a lineage records this session as
    // its owner, exactly like a start; a response without lineage_id is inert.
    if (payload.materialize === true && captured.status === 0) {
      // The gate already validated this clone (path, tuple and result) from
      // the owner record. No second HEAD read: materialize adds no provenance
      // evidence, and a namespace path can never fall back to ordinary
      // project recording.
      recordEstablishedLineage(ctx, req, projectDir, "reviewCaptureResult", captured, gatedClone);
    }
    return captured;
  };
}

/** Review capture-unachievable. */
export function buildReviewCaptureUnachievableOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    const raw = payloadOf(req);
    authorizeHostDispatch(ctx, "reviewCaptureUnachievable", req.sessionID, req.agent);
    const payload = routeToReviewClone(ctx, req.sessionID, raw);
    const dispatch = (await gateCapture(ctx, req, payload, "reviewCaptureUnachievable")).dispatch;
    return ctx.sddRuntime.reviewCaptureUnachievable({
      projectDir: requireProjectDir(payload),
      ...reviewOptional(payload, [
        "target",
        "lineage",
        "expectedRevision",
        "repositoryContext",
        "requestHash",
        "reason",
        "detail",
        "withdraw",
      ]),
    }, dispatch);
  };
}

/** Review acknowledge-approved: the four provider-issued values are forwarded verbatim. */
export function buildReviewAcknowledgeApprovedOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    const raw = payloadOf(req);
    authorizeHostDispatch(ctx, "reviewAcknowledgeApproved", req.sessionID, req.agent);
    const payload = routeToReviewClone(ctx, req.sessionID, raw);
    const dispatch = (await gateCapture(ctx, req, payload, "reviewAcknowledgeApproved")).dispatch;
    return ctx.sddRuntime.reviewAcknowledgeApproved({
      projectDir: requireProjectDir(payload),
      ...reviewOptional(payload, ["lineage", "target", "expectedRevision", "token"]),
    }, dispatch);
  };
}

/** Review capture-correction-plan. */
export function buildReviewCaptureCorrectionPlanOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    const raw = payloadOf(req);
    authorizeHostDispatch(ctx, "reviewCaptureCorrectionPlan", req.sessionID, req.agent);
    const payload = routeToReviewClone(ctx, req.sessionID, raw);
    const dispatch = (await gateCapture(ctx, req, payload, "reviewCaptureCorrectionPlan")).dispatch;
    return ctx.sddRuntime.reviewCaptureCorrectionPlan({
      projectDir: requireProjectDir(payload),
      ...reviewOptional(payload, [
        "target",
        "lineage",
        "expectedRevision",
        "repositoryContext",
        "requestHash",
        "correctionLines",
      ]),
    }, dispatch);
  };
}

/** Review capture-refuter. */
export function buildReviewCaptureRefuterOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    const raw = payloadOf(req);
    authorizeHostDispatch(ctx, "reviewCaptureRefuter", req.sessionID, req.agent);
    const payload = routeToReviewClone(ctx, req.sessionID, raw);
    const dispatch = (await gateCapture(ctx, req, payload, "reviewCaptureRefuter")).dispatch;
    return ctx.sddRuntime.reviewCaptureRefuter({
      projectDir: requireProjectDir(payload),
      ...reviewOptional(payload, [
        "agent",
        "target",
        "lineage",
        "expectedRevision",
        "repositoryContext",
        "materialize",
        "execute",
      ]),
    }, dispatch);
  };
}

/** Review capture-validation. */
export function buildReviewCaptureValidationOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    const raw = payloadOf(req);
    authorizeHostDispatch(ctx, "reviewCaptureValidation", req.sessionID, req.agent);
    const payload = routeToReviewClone(ctx, req.sessionID, raw);
    const dispatch = (await gateCapture(ctx, req, payload, "reviewCaptureValidation")).dispatch;
    return ctx.sddRuntime.reviewCaptureValidation({
      projectDir: requireProjectDir(payload),
      ...reviewOptional(payload, [
        "agent",
        "target",
        "lineage",
        "expectedRevision",
        "repositoryContext",
        "requestHash",
        "materialize",
        "execute",
      ]),
    }, dispatch);
  };
}

/** Review validate. */
export function buildReviewValidateOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    const payload = payloadOf(req);
    authorizeHostDispatch(ctx, "reviewValidate", req.sessionID, req.agent);
    return ctx.sddRuntime.reviewValidate({
      projectDir: requireProjectDir(payload),
      ...reviewOptional(payload, [
        "contract",
        "gate",
        "baseRef",
        "lineage",
        "policy",
        "prePrCiAttestation",
        "releaseConfiguration",
        "releaseEvidenceFreshness",
        "releaseGenerated",
        "releaseProvenance",
        "releasePublicationBoundary",
      ]),
    });
  };
}

/**
 * The successor lineage a recover actually produced. Only the result is
 * trusted: a client-supplied successor is checked against it, never recorded
 * on its own. A contradictory result is refused before any binding is written.
 */
function successorLineageOf(result: SddRuntimeResult, requested: unknown): string | undefined {
  const json: unknown = result.json;
  const record: Record<string, unknown> =
    json !== null && typeof json === "object" ? json as Record<string, unknown> : {};
  const found: string[] = [];
  for (const key of ["lineage_id", "successor_lineage", "successorLineage"] as const) {
    const value = record[key];
    if (typeof value === "string" && CAPTURE_LINEAGE_RE.test(value) && !found.includes(value)) {
      found.push(value);
    }
  }
  if (found.length === 0) return undefined;
  const lineage = found[0]!;
  if (found.length > 1) {
    throw appliedRefusal(
      CAPTURE_LINEAGE_UNKNOWN,
      successorSubject(lineage),
      result,
      "the recover result carries contradictory successor lineages",
    );
  }
  if (requested !== undefined && requested !== lineage) {
    throw appliedRefusal(
      CAPTURE_LINEAGE_UNKNOWN,
      successorSubject(lineage),
      result,
      "the recover result disagrees with the requested successor lineage",
    );
  }
  return lineage;
}

/** The provider's successor id from the result, with no contradiction checks. */
function providerSuccessorId(result: SddRuntimeResult): string | undefined {
  const json: unknown = result.json;
  if (json === null || typeof json !== "object") return undefined;
  const record = json as Record<string, unknown>;
  for (const key of ["lineage_id", "successor_lineage", "successorLineage"] as const) {
    const value = record[key];
    if (typeof value === "string" && CAPTURE_LINEAGE_RE.test(value)) return value;
  }
  return undefined;
}

/** Applied-refusal subject: the provider successor when known. */
function successorSubject(successor: string | undefined): string {
  return successor === undefined ? "the successor lineage" : `lineage ${successor}`;
}

/** Maximum provider-result characters embedded in an applied-without-owner error. */
const PROVIDER_EXCERPT_MAX = 2048;

/**
 * `toBrokerError` forwards only `code` and `message`, so the excerpt inside
 * the message is the sole channel through which the caller can see the
 * provider result of a recover that cannot be rolled back.
 */
function providerResultExcerpt(result: SddRuntimeResult): string {
  const text = JSON.stringify({ status: result.status, json: result.json, stderr: result.stderr }) ?? "";
  return text.length > PROVIDER_EXCERPT_MAX ? `${text.slice(0, PROVIDER_EXCERPT_MAX)}…(truncated)` : text;
}

/** The predecessor the provider reports it recovered from, if any. */
function recoveredPredecessor(result: SddRuntimeResult): string | undefined {
  const json: unknown = result.json;
  if (json === null || typeof json !== "object") return undefined;
  const recovery = (json as Record<string, unknown>).recovery;
  if (recovery === null || typeof recovery !== "object") return undefined;
  const value = (recovery as Record<string, unknown>).predecessor_lineage_id;
  return typeof value === "string" ? value : undefined;
}

/** The recover landed but no successor owner record was established. */
function appliedWithoutOwner(
  successor: string | undefined,
  result: SddRuntimeResult,
  reason: string,
): CaptureBindingError {
  const subject = successor === undefined ? "the successor lineage" : `lineage ${successor}`;
  return new CaptureBindingError(
    CAPTURE_LINEAGE_UNKNOWN,
    `review recover applied but ${subject} has no owner record: ${reason}; provider result: ${providerResultExcerpt(result)}`,
  );
}

/** A post-dispatch refusal: the recover landed, so carry the provider result. */
function appliedRefusal(
  code: CaptureBindingCode,
  subject: string,
  result: SddRuntimeResult,
  reason: string,
): CaptureBindingError {
  return new CaptureBindingError(
    code,
    `review recover applied but ${subject} has no owner record: ${reason}; provider result: ${providerResultExcerpt(result)}`,
  );
}

/** Preserve a typed write failure's class and code, but mark the recover applied. */
function appliedWriteFailure(successor: string, result: SddRuntimeResult, original: string): string {
  return `review recover applied but lineage ${successor} has no owner record for this session: ${original}; provider result: ${providerResultExcerpt(result)}`;
}

/** Review recover: maintainer authorization JSON is forwarded byte-for-byte. */
export function buildReviewRecoverOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    const payload = payloadOf(req);
    authorizeHostDispatch(ctx, "reviewRecover", req.sessionID, req.agent);
    const projectDir = requireProjectDir(payload);
    const predecessor =
      typeof payload.predecessorLineage === "string" && CAPTURE_LINEAGE_RE.test(payload.predecessorLineage)
        ? payload.predecessorLineage
        : undefined;
    let resolvedProject: { projectId: string; clone?: LineageCloneRecord } | undefined;
    let boundPrevious: LineageOwnerRecord | undefined;
    if (predecessor !== undefined) {
      // A named predecessor is guarded BEFORE dispatch: only an absent record
      // is the legacy case. Unreadable or wrong-project records fail closed.
      resolvedProject = resolveOwnerProject(ctx, projectDir, "reviewRecover", predecessor);
      const lookup = inspectLineageOwner(ctx, resolvedProject.projectId, predecessor);
      if (lookup.state === "unreadable") {
        throw bindingRefusal(
          "reviewRecover",
          predecessor,
          CAPTURE_LINEAGE_UNKNOWN,
          "the predecessor ownership record is unreadable",
        );
      }
      if (lookup.state === "record") {
        assertOwnership(ctx, resolvedProject.projectId, req.sessionID, "reviewRecover", predecessor);
        boundPrevious = lookup.record;
      }
    }
    const result = await ctx.sddRuntime.reviewRecover({
      projectDir,
      ...reviewOptional(payload, [
        "actor",
        "disposition",
        "expectedPredecessorRevision",
        "predecessorLineage",
        "successorLineage",
        "reason",
        "maintainerAuthorization",
        "baseRef",
        "committedOnly",
        "workspaceOverlay",
        "releaseScope",
        "projection",
        "untrackedScope",
        "expectedUntrackedInventory",
        "intendedUntracked",
        "focus",
        "policy",
      ]),
    });
    if (result.status !== 0) return result;

    const providerSuccessor = providerSuccessorId(result);

    // The recover already landed: the returned predecessor must be usable
    // before any owner work, and every refusal below is an applied refusal.
    const returnedPredecessor = recoveredPredecessor(result);
    if (returnedPredecessor === undefined || !CAPTURE_LINEAGE_RE.test(returnedPredecessor)) {
      throw appliedRefusal(
        CAPTURE_LINEAGE_UNKNOWN,
        successorSubject(providerSuccessor),
        result,
        "the recover result carries no usable predecessor lineage",
      );
    }
    if (predecessor !== undefined) {
      if (returnedPredecessor !== predecessor) {
        throw appliedRefusal(
          CAPTURE_LINEAGE_UNKNOWN,
          successorSubject(providerSuccessor),
          result,
          "the recover result reports a different or missing predecessor lineage",
        );
      }
    } else {
      // No predecessor was named: check the returned one before recording.
      let target: { projectId: string; clone?: LineageCloneRecord };
      try {
        target = resolveOwnerProject(ctx, projectDir, "reviewRecover", returnedPredecessor);
      } catch {
        throw appliedWithoutOwner(
          providerSuccessor,
          result,
          "the returned predecessor's project does not resolve in the trusted allowlist",
        );
      }
      const lookup = inspectLineageOwner(ctx, target.projectId, returnedPredecessor);
      if (lookup.state === "unreadable") {
        throw appliedRefusal(
          CAPTURE_LINEAGE_UNKNOWN,
          successorSubject(providerSuccessor),
          result,
          "the returned predecessor's ownership record is unreadable",
        );
      }
      if (lookup.state === "record") {
        if (lookup.record.sessionID !== req.sessionID) {
          throw appliedRefusal(
            CAPTURE_LINEAGE_NON_OWNER,
            successorSubject(providerSuccessor),
            result,
            "the requesting session is not the predecessor's owner",
          );
        }
        resolvedProject = target;
        boundPrevious = lookup.record;
      }
    }

    // Only a usable result successor may carry ownership; the provider recover
    // already happened, so every later failure is applied-without-owner.
    const successor = successorLineageOf(result, payload.successorLineage);
    if (successor === undefined) {
      throw appliedWithoutOwner(undefined, result, "the result carries no usable successor lineage id");
    }
    let target = resolvedProject;
    if (target === undefined) {
      try {
        target = resolveOwnerProject(ctx, projectDir, "reviewRecover", successor);
      } catch {
        throw appliedWithoutOwner(successor, result, "the project does not resolve in the trusted allowlist");
      }
    }
    try {
      recordLineageOwner(
        ctx,
        boundPrevious?.projectId ?? target.projectId,
        successor,
        req.sessionID,
        ctx.store.get(req.sessionID)?.agent,
        boundPrevious?.clone,
      );
    } catch (error) {
      if (error instanceof CaptureBindingError) {
        throw new CaptureBindingError(error.code, appliedWriteFailure(successor, result, error.message));
      }
      if (error instanceof PolicyError) {
        throw new PolicyError(appliedWriteFailure(successor, result, error.message));
      }
      if (error instanceof ValidationError) {
        throw new ValidationError(appliedWriteFailure(successor, result, error.message));
      }
      throw appliedWithoutOwner(successor, result, "the lineage ownership record could not be written");
    }
    return result;
  };
}

/**
 * The per-call dispatch options a verified binding needs. Dormant until S0-b:
 * no operation supplies these options yet, so every bound refusal stays
 * unreachable in production.
 */
export function verifiedReviewDispatch(ctx: SddOpContext, binding: ReviewStartBinding): ReviewDispatchOptions {
  return { verifiedReviewClone: binding.binding, reviewCloneRoot: reviewCloneRoot(ctx.config.stateDir) };
}
