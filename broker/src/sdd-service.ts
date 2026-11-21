import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { SddRuntimeExecutor, SddRuntimeResult } from "./sdd-runtime.ts";
import type { BrokerRequestEnvelope, ConsentCandidate } from "./types.ts";
import { assertExpectedUntrackedInventory, assertPayloadKeys, assertReviewBaseRef, baseProjectID, resolveProjectID, ValidationError } from "./validation.ts";
import { authorizeHostDispatch, resolveCanonicalProjectRoot, type OpContext } from "./service.ts";
import { redact } from "./logging.ts";
import {
  finalizeReviewConsent,
  recordConsentConsumptionFailure,
  reserveDirectReviewConsent,
  reserveReviewConsent,
  type ConsentReservation,
} from "./review-consent.ts";
import { chainConsentBinding } from "./staging-chain.ts";
import { assertLegacySddEnabled } from "./legacy-sdd.ts";
import {
  CAPTURE_LINEAGE_MISSING,
  CAPTURE_LINEAGE_NON_OWNER,
  CAPTURE_LINEAGE_UNKNOWN,
  CAPTURE_REVISION_MISMATCH,
  CAPTURE_REVISION_MISSING,
  CaptureBindingError,
  markExternalLensLineage,
  readLineageOwner,
  recordLineageOwner,
  type CaptureBindingCode,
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
    const payload = payloadOf(req);
    authorizeHostDispatch(ctx, "reviewStatus", req.sessionID, req.agent);
    return ctx.sddRuntime.reviewStatus({
      projectDir: requireProjectDir(payload),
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
    });
  };
}

/**
 * Read-only per-lens reviewer context. The broker returns the raw multi-line
 * reviewer block; it is plain text, never parsed as JSON.
 */
export function buildReviewLensContextOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    const payload = payloadOf(req);
    authorizeHostDispatch(ctx, "reviewLensContext", req.sessionID, req.agent);
    return ctx.sddRuntime.reviewLensContext({
      projectDir: requireProjectDir(payload),
      repositoryContext: requireString(payload, "repositoryContext"),
      lineage: requireString(payload, "lineage"),
      target: requireString(payload, "target"),
      expectedRevision: requireString(payload, "expectedRevision"),
      lens: requireString(payload, "lens"),
    });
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
export async function assertCaptureOwner(ctx: SddOpContext, request: CaptureBindingRequest): Promise<void> {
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
  const status = await ctx.sddRuntime.reviewStatus({ projectDir, lineage });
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

/**
 * Resolve the project and run the gate for one builder. An unresolvable
 * project is a TYPED refusal: without a project id the ownership store cannot
 * be keyed, so the capture must fail closed instead of passing through.
 */
async function gateCapture(
  ctx: SddOpContext,
  req: BrokerRequestEnvelope,
  payload: SddPayload,
  operation: string,
): Promise<void> {
  const projectDir = requireProjectDir(payload);
  let projectId: string;
  try {
    projectId = baseProjectID(resolveProjectID(projectDir, ctx.config.projects));
  } catch {
    const named =
      typeof payload.lineage === "string" && CAPTURE_LINEAGE_RE.test(payload.lineage)
        ? payload.lineage
        : undefined;
    throw bindingRefusal(
      operation,
      named,
      CAPTURE_LINEAGE_UNKNOWN,
      "the project does not resolve in the trusted allowlist",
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
): string | undefined {
  const lineage = (result.json as { lineage_id?: unknown } | null)?.lineage_id;
  if (typeof lineage !== "string") return undefined;
  if (!CAPTURE_LINEAGE_RE.test(lineage)) {
    throw bindingRefusal(operation, undefined, CAPTURE_LINEAGE_UNKNOWN, "the established lineage is unreadable");
  }
  let projectId: string;
  try {
    projectId = baseProjectID(resolveProjectID(projectDir, ctx.config.projects));
  } catch {
    throw bindingRefusal(
      operation,
      lineage,
      CAPTURE_LINEAGE_UNKNOWN,
      "the project does not resolve in the trusted allowlist",
    );
  }
  recordLineageOwner(ctx, projectId, lineage, req.sessionID, ctx.store.get(req.sessionID)?.agent);
  return projectId;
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
 * P1e t3: resolve the review-start chain SERVER-SIDE and reserve the day-scoped
 * consent record for its STORED label, in ONE synchronous section (the reserve
 * helper awaits nothing). The label is never read from the payload — that would
 * be a self-grant. An unknown chain, an unlabeled chain, a chain of another
 * project or a non-canonical projectDir all reserve nothing, so the interactive
 * path runs exactly as before and never becomes a reviewStart error. Only a
 * corrupt or unwritable consent store fails closed (it propagates) instead of
 * silently degrading the audit trail.
 */
function reserveConsentForReviewStart(
  ctx: SddOpContext,
  payload: SddPayload,
  projectDir: string,
): ConsentReservation | undefined {
  const chainID = payload.chainID;
  if (chainID === undefined) return undefined;
  if (typeof chainID !== "string" || chainID.length === 0) {
    throw new ValidationError("chainID must be a non-empty string");
  }
  let projectID: string;
  try {
    // The owner-ops namespace: consent records are keyed by this exact projectID.
    projectID = resolveCanonicalProjectRoot(ctx, projectDir).projectID;
  } catch {
    return undefined; // canonical refusal: no consumption, never a reviewStart error
  }
  let binding: { projectID: string; label?: string };
  try {
    binding = chainConsentBinding(ctx, chainID);
  } catch {
    return undefined; // unknown or corrupt chain: interactive path
  }
  if (binding.projectID !== projectID || binding.label === undefined) return undefined;
  return reserveReviewConsent(ctx, { projectID, chainID, label: binding.label });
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

/** Review start validates trace at the broker boundary, then preserves the provider token verbatim. */
export function buildReviewStartOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    const payload = payloadOf(req);
    authorizeHostDispatch(ctx, "reviewStart", req.sessionID, req.agent);
    const projectDir = requireProjectDir(payload);
    // Q172: START must name its base explicitly — never derived from session state,
    // HEAD, a parent, target evidence, stored consent, or provider output. The guard
    // sits here so an omission is refused BEFORE the trace assert, the consent
    // reservation (chain or direct), git candidate work, the runtime dispatch, and
    // any lineage write.
    assertReviewBaseRef(payload.baseRef);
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
    // Order (t3/t162): authorize -> canonical projectID -> chain resolution ->
    // ONE synchronous reserve section -> dispatch. The reserve happens before any
    // await, so the store already carries RESERVED when the runtime is invoked.
    //
    // Q162 AC3: a CHAINLESS committed-only start resolves its candidate from git
    // at the same canonical root that yields the projectID (D3, never a payload
    // field). A chain start keeps the legacy path byte-compatible.
    const direct = isDirectConsentStart(payload)
      ? await reserveDirectConsentForReviewStart(ctx, payload, projectDir)
      : undefined;
    let reservation: ConsentReservation | undefined;
    let pinnedHead: string | undefined;
    if (direct !== undefined) {
      // Pinning re-verify (F1), immediately before the dispatch: the candidate
      // the owner's record funds must still be the candidate git reports. A moved
      // tip is NOT granted consent — the burned arm records CONSUME_FAILED and
      // this start continues on the ordinary interactive path.
      let current: { projectID: string; projectRoot: string } | undefined;
      try {
        current = resolveCanonicalProjectRoot(ctx, projectDir);
      } catch {
        current = undefined;
      }
      const holds =
        current !== undefined && (await pinnedHeadStillCurrent(ctx, current.projectRoot, direct.head));
      if (holds) {
        reservation = direct.reservation;
        pinnedHead = direct.head;
      } else {
        completeConsentConsumption(ctx, req.sessionID, direct.reservation, {
          failure: `pinned HEAD ${direct.head} is no longer the repository HEAD at dispatch`,
        });
      }
    } else {
      reservation = reserveConsentForReviewStart(ctx, payload, projectDir);
    }
    let started: SddRuntimeResult;
    try {
      started = await ctx.sddRuntime.reviewStart({
        projectDir,
        ...reviewOptional(payload, [
          "agent",
          "contract",
          "target",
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
          "consent",
          "locale",
          "policy",
          "trace",
        ]),
        // Store-over-caller precedence: reviewOptional copies a caller `consent`
        // verbatim, so a reserved record must override it here. chainID itself is
        // broker-side only and is never forwarded, and the pinned head is a
        // broker-internal argument, never a wire payload key (D3).
        ...(reservation === undefined ? {} : { consent: "granted" }),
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
    const payload = payloadOf(req);
    authorizeHostDispatch(ctx, "reviewCaptureResult", req.sessionID, req.agent);
    const projectDir = requireProjectDir(payload);
    await gateCapture(ctx, req, payload, "reviewCaptureResult");
    if (payload.inputFromAdvisorResponse !== undefined) {
      return relayAdvisorResponse(ctx, projectDir, payload);
    }
    guardExternalLensCapture(ctx, projectDir, payload);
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
    });
    // A materialize route that establishes a lineage records this session as
    // its owner, exactly like a start; a response without lineage_id is inert.
    if (payload.materialize === true && captured.status === 0) {
      recordEstablishedLineage(ctx, req, projectDir, "reviewCaptureResult", captured);
    }
    return captured;
  };
}

/** Review capture-unachievable. */
export function buildReviewCaptureUnachievableOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    const payload = payloadOf(req);
    authorizeHostDispatch(ctx, "reviewCaptureUnachievable", req.sessionID, req.agent);
    await gateCapture(ctx, req, payload, "reviewCaptureUnachievable");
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
    });
  };
}

/** Review acknowledge-approved: the four provider-issued values are forwarded verbatim. */
export function buildReviewAcknowledgeApprovedOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    const payload = payloadOf(req);
    authorizeHostDispatch(ctx, "reviewAcknowledgeApproved", req.sessionID, req.agent);
    await gateCapture(ctx, req, payload, "reviewAcknowledgeApproved");
    return ctx.sddRuntime.reviewAcknowledgeApproved({
      projectDir: requireProjectDir(payload),
      ...reviewOptional(payload, ["lineage", "target", "expectedRevision", "token"]),
    });
  };
}

/** Review capture-correction-plan. */
export function buildReviewCaptureCorrectionPlanOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    const payload = payloadOf(req);
    authorizeHostDispatch(ctx, "reviewCaptureCorrectionPlan", req.sessionID, req.agent);
    await gateCapture(ctx, req, payload, "reviewCaptureCorrectionPlan");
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
    });
  };
}

/** Review capture-refuter. */
export function buildReviewCaptureRefuterOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    const payload = payloadOf(req);
    authorizeHostDispatch(ctx, "reviewCaptureRefuter", req.sessionID, req.agent);
    await gateCapture(ctx, req, payload, "reviewCaptureRefuter");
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
    });
  };
}

/** Review capture-validation. */
export function buildReviewCaptureValidationOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    const payload = payloadOf(req);
    authorizeHostDispatch(ctx, "reviewCaptureValidation", req.sessionID, req.agent);
    await gateCapture(ctx, req, payload, "reviewCaptureValidation");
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
    });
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

/** Review recover: maintainer authorization JSON is forwarded byte-for-byte. */
export function buildReviewRecoverOp(ctx: SddOpContext) {
  return async (req: BrokerRequestEnvelope): Promise<unknown> => {
    const payload = payloadOf(req);
    authorizeHostDispatch(ctx, "reviewRecover", req.sessionID, req.agent);
    return ctx.sddRuntime.reviewRecover({
      projectDir: requireProjectDir(payload),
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
  };
}
