/**
 * Broker domain operations (SYSTEM_PROMPT.md §7, §10, §17-§20, §28).
 *
 * Each operation is a pure-ish function of an OpContext: state machine
 * transitions, policy admission, msb adapter calls, git snapshot/result
 * boundary, structured host reads. Every error path fails closed (S14).
 *
 * Gate 1 note: git execution defaults to "planned" mode — the snapshot and
 * result steps verify and FAIL with a clear message instead of running git
 * against the host repo. Set BROKER_GIT_MODE=real only after Gate 5 review.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  chmodSync,
  copyFileSync,
  renameSync,
  statSync,
  readFileSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { copyFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { runnersForProject, type BrokerConfig } from "./config.ts";
import { RESULT_EXCLUDE_PATHS } from "./diff-spec.ts";
import { assertStageNotRejected, assertStageRegistered, chainAttach, collectStageTestEvidence, nextStageSnapshot, registerChainStage, registeredStageCommit, stageMoved, stageShow, type ChainRecord, type StageStatus } from "./staging-chain.ts";
import { runDeterministicChecks, type GateCheck } from "./gate-checks.ts";
import { CHECKPOINTS, routeGate } from "./gate-route.ts";
import { assertRepositoryLocalConfigSafe, gitSubcommand } from "./gitguard.ts";
import { readGitView } from "./git-read.ts";
import { readServiceLogs } from "./service-logs.ts";
import type { SessionStore } from "./state.ts";
import type { MsbAdapter } from "./msb.ts";
import type { HostReadExecutor } from "./hostread.ts";
import type { Logger, LogEntry } from "./logging.ts";
import type { Budget, HostResources, WorkerPool } from "./policy.ts";
import type { SpawnFn, SpawnResult } from "./msb.ts";
import { isFullCommitId, materializeReviewClone, removeCreatedReviewClone, reviewCloneRoot, type ReviewCloneSpawn } from "./review-clone.ts";
import { SddRuntimeExecutor, SddRuntimeError } from "./sdd-runtime.ts";
import {
  assertArgv,
  assertContent,
  assertExpectedResultCommit,
  assertExternalCopyTarget,
  assertGitBranch,
  assertWorktreeTarget,
  assertGrepQuery,
  grepAlternation,
  assertOrcaDispatchId,
  assertOrcaTaskId,
  assertOrcaTerminal,
  assertOrcaType,
  assertPayloadKeys,
  assertPositiveInt,
  assertRegisterableProjectPath,
  assertRegisterableWorktreeTarget,
  assertRefComponent,
  assertSandboxPath,
  HostToolPolicy,
  GATE_ROUTER_OPERATIONS,
  STAGE_ORCHESTRATOR_READ_OPERATIONS,
  STAGE_REVIEW_OPERATIONS,
  STAGE_REWORK_OPERATIONS,
  resolveProjectID,
  ValidationError,
  type HostToolAccess,
} from "./validation.ts";
import {
  baselineRef,
  resultRef,
  RESULT_REF_PREFIX,
  buildApplyPatchArgv,
  buildPatchArgv,
  APPLY_PARTLY_WRITTEN,
  buildCheckArgv,
  hostUnchangedAfterFailedApply,
  bundlePathFor,
  patchPathFor,
  applyPreviewPathFor,
  applyPreviewAnsiPathFor,
  coloriseDiff,
  buildChangedPathsArgv,
  parseNulDelimitedPaths,
  checkProtectedPaths,
  buildGitCommitArgv,
  literalPathspec,
  buildGitPushArgv,
  buildGitBranchArgv,
  buildGitWorktreeArgv,
  buildGitHeadArgv,
  isGitHeadBranchOutput,
  buildGhIssueCreateArgv,
  capAndRedact,
  capAndRedactWithFlag,
  GIT_OUTPUT_MAX_BYTES,
  classifyRawDiff,
  computeDivergence,
  exemptUntrackedOutsideDelta,
  parseLsFilesLines,
  parseLsTreeLines,
} from "./gitops.ts";
import {
  buildResultCommitArgv,
  buildResultDeleteArgv,
  buildResultPatchArgv,
  buildNumstatArgv,
  buildResultRestoreArgv,
  parseNumstat,
  planSandboxResultInstall,
  readSandboxResult,
} from "./sandbox-result.ts";
import {
  assertOrcaAvailable,
  assertOrcaQuestionOwner,
  buildOrcaDispatchProbeArgv,
  buildOrcaQuestionLookupArgv,
  buildOrcaReportArgv,
  ORCA_ASK_SPAWN_TIMEOUT_MS,
  ORCA_BINARY,
  ORCA_PROBE_MAX_OUTPUT_BYTES,
  ORCA_PROBE_TIMEOUT_MS,
  ORCA_SEND_MAX_OUTPUT_BYTES,
  ORCA_SEND_TIMEOUT_MS,
  OrcaAskResultRefusal,
  parseOrcaAskResult,
  parseOrcaDispatchProbe,
  type OrcaAskReceipt,
} from "./orca.ts";
import {
  assertCopyOutReviewLimit,
  countCopyLines,
  isSourceCodeTarget,
} from "./copy-review.ts";
import { GUEST_QUIESCE_SCRIPT, MsbError } from "./msb.ts";
import { LEGAL_TRANSITIONS, StateError } from "./state.ts";
import { ReviewRunStore, readRunArtifact, reviewRunStoreOptions } from "./review-run.ts";
import { createReviewDiffStore, materializeReviewRange, readReviewDiff } from "./review-materialize.ts";
import { runReviewPipeline } from "./review-pipeline.ts";
import { persistReviewArtifact, preflightReviewPersist, ReviewPersistError } from "./review-persist.ts";
import {
  divergenceIndexPathFor,
  durableHostRefResolves,
  removeArtifact,
  removalNeedsDurableRef,
  removeSessionArtifacts,
  shouldRemoveSessionArtifacts,
} from "./artifacts.ts";
import { PolicyError, checkAdmission, type Admission } from "./policy.ts";
// Intentional module cycle: reaper.ts imports the release/finish primitives
// from here, and parkAndWait asks the reaper for a pressure release before it
// parks. Both modules only call each other's functions at runtime (no
// module-init dependency), which ESM/Bun resolve through live bindings.
import { releaseUnderPressure } from "./reaper.ts";
import { classifyAft, classifyOperation, decide, decideGateRouter, decideStageReview, isGateRouterAgent, isReadOnlyOrchestratorAgent, isRole, isStageReviewAgent, normalizeRoleKey } from "./role-policy.ts";
import {
  PendingQueue,
  QueuedTimedOutError,
  type QueuedEntry,
} from "./queue.ts";
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  unlinkSync,
} from "node:fs";
import { RepeatLog } from "./repeat-log.ts";
import { dirname } from "node:path";
import {
  assertCodexReviewPayload,
  assertPlanDocHeading,
  assertPlanDocName,
  CodexReviewError,
  CODEX_REVIEW_OPERATIONS,
  findProject,
  gitDirFor,
  isWithin,
  normalizePlanDocContent,
  PLAN_DOC_TARGETS,
} from "./validation.ts";
import type {
  BrokerRequestEnvelope,
  SessionRecord,
  WorkerRecord,
  MetricsRecord,
  PolicyRecord,
  Operation,
  SandboxResultPatchMetrics,
  SessionState,
} from "./types.ts";

const reviewStoreOptionsForRead = reviewRunStoreOptions;

export interface OpContext {
  config: BrokerConfig;
  store: SessionStore;
  adapter: MsbAdapter;
  budget: Budget;
  resources: HostResources;
  pool: WorkerPool;
  /**
   * FIFO pending queue for pool-exhausted ensureWorker requests (Feature 2).
   * The server always provides one; operation-level unit tests that never
   * queue may omit it (drain/park guard on absence).
   */
  queue?: PendingQueue;
  sessionLocks?: Map<string, Promise<unknown>>;
  activeLocks?: Map<string, number>;
  hostRead: HostReadExecutor;
  logger: Logger;
  git: {
    spawn: SpawnFn;
    /** "planned" (Gate 1 default) or "real" (Gate 5+, after review). */
    runnerMode: "planned" | "real";
  };
  reviewAssess?: (payload: { projectDir: string; baseRef: string; committedOnly: true }) => Promise<{ status: number | null; json: unknown }>;
  /** P1c-A: `(chainID, stageNumber)` only, so identity is broker-derived. Unset in production (the helper runs); tests replace it so a decision never spawns. */
  stageReviewAssess?: (chainID: string, n: number) => Promise<StageReviewCloneResult>;
  /** Test seam: bound for one assessment (default 120000). Never a request field. */
  stageReviewAssessTimeoutMs?: number;
}

export type OpHandler = (req: BrokerRequestEnvelope) => Promise<unknown>;

type Payload = Record<string, unknown> | undefined;

function payloadOf(req: BrokerRequestEnvelope): Payload {
  assertPayloadKeys(req.operation, req.payload);
  return (req.payload ?? {}) as Payload;
}

/**
 * Host-tool authorization (defence in depth; the plugin mirrors this for UX
 * only). Reads are open to every agent; mutations require the broker-derived
 * trusted agent to be an orchestrator identity (config `readOnlyAgents`). The
 * envelope `agent` is caller-controlled and never authorizes: only the broker
 * session record's agent is trusted, so an unknown session fails closed. In the
 * plan-writer category, plan roles may write and certify while configured
 * read-only orchestrators may write drafts only.
 */
export type HostDispatchCategory = "orchestrator" | "plan-writer";

export function authorizeHostDispatch(
  ctx: Pick<OpContext, "store"> & { config: Pick<BrokerConfig, "readOnlyAgents"> & Partial<Pick<BrokerConfig, "stageReviewAgents" | "gateRouterAgents">> },
  operation: string,
  sessionID: string,
  _reqAgent?: string,
  category: HostDispatchCategory = "orchestrator",
): HostToolAccess {
  const policy = new HostToolPolicy(ctx.config.readOnlyAgents);
  const existing = ctx.store.get(sessionID);
  const trusted = existing?.agent;
  // Q195 S5: dedicated stored-caller gate. It precedes every generic branch
  // (gate router, stage review, plan-writer, policy.decide), so a refusal always
  // carries its own code. `trusted` is the broker-stored session agent, never
  // the caller's envelope claim.
  if ((CODEX_REVIEW_OPERATIONS as readonly string[]).includes(operation)) {
    if (!isReadOnlyOrchestratorAgent(trusted, ctx.config)) {
      throw new CodexReviewError("codex_review_orchestrator_only");
    }
    return policy.access(operation);
  }
  // Q201 U5 (S2): the same stored-caller gate for the master's stage rework.
  if (STAGE_REWORK_OPERATIONS.includes(operation)) {
    if (!isReadOnlyOrchestratorAgent(trusted, ctx.config)) {
      throw new PolicyError(`host mutation tool "${operation}" is orchestrator-only (STAGE_REWORK_ORCHESTRATOR_ONLY)`);
    }
    return policy.access(operation);
  }
  // D22: the gate router holds exactly one operation and nothing else (broker-derived identity, never the envelope claim).
  if (GATE_ROUTER_OPERATIONS.includes(operation)) {
    if (!isGateRouterAgent(trusted, ctx.config)) {
      throw new PolicyError(`host mutation tool "${operation}" is gate-router-only (GATE_ROUTER_ONLY)`);
    }
    return policy.access(operation);
  }
  if (isGateRouterAgent(trusted, ctx.config)) {
    throw new PolicyError(`the gate-router identity may call only gateVerdictAuto, not "${operation}" (GATE_ROUTER_ONLY)`);
  }
  // O4: the two stage READS are open to the stage-review role and, only while still named in
  // `readOnlyAgents`, to the broker-derived read-only orchestrator identity. Decisions stay
  // reviewer-only. `trusted` is the session record's agent, never the caller's envelope claim.
  if (STAGE_REVIEW_OPERATIONS.includes(operation)) {
    const reviewer = isStageReviewAgent(trusted, ctx.config);
    const readOnlyOrchestrator = STAGE_ORCHESTRATOR_READ_OPERATIONS.includes(operation) && isReadOnlyOrchestratorAgent(trusted, ctx.config);
    if (!reviewer && !readOnlyOrchestrator) {
      throw new PolicyError(`host read tool "${operation}" is stage-review-only (STAGE_REVIEW_ONLY)`);
    }
    // Reviewer decisions keep their "mutation" access; the two reads keep "read".
    return policy.access(operation);
  }
  const access = policy.access(operation);
  // chainStatus is a read that exposes chain internals (stage refs, session ids): only an identity that may create a chain sees it.
  if (operation === "chainStatus" && !policy.decide("chainCreate", trusted).allowed) {
    throw new PolicyError(`host read tool "${operation}" is orchestrator-only (CHAIN_STATUS_ORCHESTRATOR_ONLY)`);
  }
  if (category === "plan-writer") {
    const isPlanRole = trusted && ["planner", "pm"].includes(normalizeRoleKey(trusted));
    if (operation === "taskMark" && normalizeRoleKey(trusted ?? "") !== "pm") {
      throw new PolicyError(`TASK_MARK_PM_ONLY: host operation "${operation}" requires a PM identity`);
    }
    if (
      ((operation === "planDocWrite" || operation === "planArchive") && trusted && (isPlanRole || ctx.config.readOnlyAgents.includes(trusted))) ||
      (operation === "gateVerdict" && isPlanRole) ||
      (operation === "taskMark" && normalizeRoleKey(trusted ?? "") === "pm")
    ) return access;
    throw new PolicyError(
      `host ${access} tool "${operation}" requires plan-writer category (HOST_MUTATION_NOT_PLAN_WRITER)`,
    );
  }
  const decision = policy.decide(operation, trusted);
  if (!decision.allowed) {
    throw new PolicyError(
      `host ${decision.access} tool "${operation}" is orchestrator-only (${decision.reasonCode})`,
    );
  }
  return decision.access;
}

/**
 * Identities the host plugin may bind: configured read-only agents or known
 * roles. Binding records the host-resolved identity; authorization is separate.
 */
function assertBindableAgent(
  config: Pick<BrokerConfig, "readOnlyAgents"> & Partial<Pick<BrokerConfig, "stageReviewAgents" | "gateRouterAgents">>,
  agent: unknown,
): string {
  if (typeof agent !== "string" || agent.length === 0) {
    throw new ValidationError("bindSessionAgent requires a non-empty agent");
  }
  if (agent.length > 128) {
    throw new ValidationError("bindSessionAgent agent exceeds 128 bytes");
  }
  const allow = config.readOnlyAgents;
  if (!allow.includes(agent) && !isStageReviewAgent(agent, config) && !isGateRouterAgent(agent, config) && !isRole(normalizeRoleKey(agent))) {
    throw new PolicyError(
      `session agent binding refused: "${agent}" is neither a host-authoritative identity nor a known role`,
    );
  }
  return agent;
}

/**
 * Host-authoritative session->agent binding (defence in depth for the
 * record-only `authorizeHostDispatch`).
 *
 * The OpenCode host plugin's `chat.params` hook calls this operation with the
 * host-resolved `{ sessionID, agent }` before the LLM turn that may emit tool
 * calls. The operation is NOT exposed as a `host_*`/`sandbox_*` tool and is not
 * classified as a host read or mutation, so a model (including a sandbox-worker
 * model, whose only broker reach is the sandbox tool surface) cannot invoke it;
 * `ensureWorker` - the only model-reachable path that writes `record.agent` -
 * refuses orchestrator identities before any side effect. The host-resolved
 * identity is recorded once; a different later binding is refused, never
 * overwritten, and each operation category checks its own authority.
 */
export function bindSessionAgent(
  ctx: Pick<OpContext, "store"> & { config: Pick<BrokerConfig, "readOnlyAgents"> & Partial<Pick<BrokerConfig, "stageReviewAgents" | "gateRouterAgents">> },
  sessionID: string,
  payload: unknown,
): SessionRecord {
  assertPayloadKeys("bindSessionAgent", payload);
  const agent = assertBindableAgent(
    ctx.config,
    (payload as { agent?: unknown } | undefined)?.agent,
  );
  const existing = ctx.store.get(sessionID);
  if (
    existing &&
    (existing.workerLifecycleEntered === true ||
      existing.workerName !== undefined ||
      existing.workerState !== undefined ||
      ["CREATING_SANDBOX", "SANDBOX_ACTIVE", "RESULT_READY", "APPLY_PENDING", "APPLIED", "RETAINED", "REJECTED"].includes(existing.state))
  ) {
    throw new PolicyError(
      `session ${sessionID} entered the worker lifecycle and cannot be bound to a host mutation identity`,
    );
  }
  if (existing?.agent !== undefined && existing.agent !== agent) {
    throw new PolicyError(
      `session ${sessionID} is already bound to "${existing.agent}"; the first host-authoritative binding wins`,
    );
  }
  return ctx.store.touch(
    sessionID,
    { agent, lastOperation: "bindSessionAgent" },
    "bindSessionAgent",
  );
}

/** Plugin-only handler: records the host-resolved agent on the session record. */
export function buildBindSessionAgentOp(ctx: OpContext): OpHandler {
  return async (req) => bindSessionAgent(ctx, req.sessionID, req.payload);
}

/**
 * A worker is bound to its chain stage before `ensureWorker` returns. A live worker still pending means the
 * broker stopped between those two writes: it must never serve as an ordinary worker.
 */
function assertNotChainPending(record: SessionRecord): void {
  if (record.chainPending) {
    throw new StateError(`session ${record.sessionID} is pending on a chain but was never bound to its stage — fail closed`);
  }
}

/** Worker ops require an ACTIVE worker; state/workerState are authoritative (§10). */
function requireActiveWorker(record: SessionRecord): string {
  if (record.state !== "SANDBOX_ACTIVE" && record.state !== "RESULT_READY") {
    throw new StateError(
      `session ${record.sessionID} is not sandbox-active (state=${record.state})`,
    );
  }
  assertNotChainPending(record);
  if (!record.workerName) {
    throw new StateError(
      `session ${record.sessionID} has no worker recorded — fail closed`,
    );
  }
  if (record.workerState === "DESTROYED" || record.workerState === "FAILED") {
    throw new StateError(
      `worker for session ${record.sessionID} is ${record.workerState}; re-ensure before use`,
    );
  }
  return record.workerName;
}

function recordOr404(store: SessionStore, sessionID: string): SessionRecord {
  const record = store.get(sessionID);
  if (!record) {
    throw new StateError(`unknown session ${sessionID}`);
  }
  return record;
}

/**
 * A named worker whose cleanup was never CONFIRMED (a failed bootstrap or
 * rehydration kept it fail-closed). Such a worker still owns its name and its
 * pool capacity: the sweeps retry the removal under the lifecycle claim, and
 * reuse/re-creation is refused until a confirmed adapter removal clears it.
 */
export function hasPendingFailedCleanup(
  record: Pick<SessionRecord, "workerName" | "workerState">,
): boolean {
  return !!record.workerName && record.workerState === "FAILED";
}

/**
 * The states in which a kept failed-cleanup worker is retried by the sweeps.
 * Deliberately wider than RESULT_READY: a commit/apply that landed while the
 * cleanup was pending leaves the worker on an APPLIED/RETAINED record.
 */
export const FAILED_CLEANUP_STATES: readonly SessionState[] = [
  "RESULT_READY",
  "APPLIED",
  "RETAINED",
  // A failed creation whose worker removal was not confirmed.
  "FAILED_CLOSED",
];

/**
 * Call this only after the broker owns its socket: a second launch must not change the records of the live broker.
 * At that point no creation and no apply is in progress: a record in
 * CREATING_SANDBOX or APPLY_PENDING was interrupted by the previous stop. Without this it blocks its session forever.
 * - A rehydration (its record has a result) goes back to that result; a first creation fails closed, as a failed creation does. No
 *   operation ever ran in that VM, so it is a failed cleanup: the sweeps remove it, or prove that it is gone.
 * - An apply goes back to RESULT_READY. If its patch did land, the divergence check refuses a second apply.
 */
export function recoverInterruptedSessions(ctx: Pick<OpContext, "store" | "adapter" | "logger" | "pool" | "budget">): void {
  // The unreadable records are reported by `restoreCleanupAllocations`.
  for (const { sessionID, state, resultRef } of ctx.store.list(() => {})) {
    if (state !== "CREATING_SANDBOX" && state !== "APPLY_PENDING") continue;
    try {
      if (state === "APPLY_PENDING") {
        ctx.store.transition(sessionID, state, "RESULT_READY", {
          error: "the broker stopped during an apply: check the project, because the patch can already be there",
        });
      } else {
        ctx.store.transition(sessionID, state, resultRef ? "RESULT_READY" : "FAILED_CLOSED", {
          error: "the broker stopped during the worker creation",
          workerName: ctx.adapter.workerNameFor(sessionID),
          workerState: "FAILED",
        });
        if (!ctx.pool.allocations.some((a) => a.sessionID === sessionID)) holdSlot(ctx, sessionID);
      }
      safeLogEntry(ctx, { sessionID, operation: "broker.start", action: "interrupted_session_recovered", result: "ok", detail: state });
    } catch (err) {
      safeLogEntry(ctx, {
        sessionID,
        operation: "broker.start",
        action: "interrupted_session_recovery_failed",
        result: "error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

const holdSlot = (ctx: Pick<OpContext, "pool" | "budget">, sessionID: string) =>
  void ctx.pool.allocations.push({ cpu: ctx.budget.perWorkerCpu, memBytes: ctx.budget.perWorkerMemBytes, sessionID });

/**
 * The pool starts empty on a broker start, but the VMs survive it. Count the slot of each worker that is not
 * confirmed removed before the first admission. The sweeps free it with the removal.
 */
export function restoreCleanupAllocations(ctx: Pick<OpContext, "store" | "pool" | "budget" | "logger">): void {
  const records = ctx.store.list((sessionID, err) => {
    // An unreadable record can hide a live worker: hold a slot for it until the owner repairs it and restarts.
    holdSlot(ctx, sessionID);
    safeLogEntry(ctx, {
      sessionID,
      operation: "broker.start",
      action: "unreadable_record_holds_slot",
      result: "error",
      error: err instanceof Error ? err.message : String(err),
    });
  });
  for (const record of records) {
    if (record.workerName && record.workerState !== "DESTROYED") holdSlot(ctx, record.sessionID);
  }
}

/** Log without letting telemetry break a release or a rollback. */
function safeLogEntry(
  ctx: Pick<OpContext, "logger">,
  entry: Omit<LogEntry, "ts">,
): void {
  try {
    ctx.logger?.log?.(entry);
  } catch {
    // Telemetry is best-effort; it never changes a lifecycle outcome.
  }
}

// ---------------------------------------------------------------------------
// ensureWorker — lazy creation (§4, §11, §13) + pool queue (Feature 2)
// ---------------------------------------------------------------------------

/** The stage-review role never holds a worker: refuse on the bound identity or the envelope claim, before any side effect. */
export function refuseStageReviewWorker(
  config: { stageReviewAgents?: readonly string[]; gateRouterAgents?: readonly string[] },
  boundAgent: string | undefined,
  claimedAgent: string | undefined,
): void {
  if (isGateRouterAgent(boundAgent, config) || isGateRouterAgent(claimedAgent, config)) {
    throw new PolicyError("gate-router agent is not allowed to create a worker or use a sandbox operation (GATE_ROUTER_NO_WORKER)");
  }
  if (isStageReviewAgent(boundAgent, config) || isStageReviewAgent(claimedAgent, config)) {
    throw new PolicyError("stage-review agent is not allowed to create a worker or use a sandbox operation (STAGE_REVIEW_NO_WORKER)");
  }
}

export function buildEnsureWorkerOp(ctx: OpContext): (req: BrokerRequestEnvelope, sendProgress?: (position: number) => void) => Promise<unknown> {
  return async (req, sendProgress) => {
    // Orchestrator read-only: refuse before any touch/admission side effect (R2).
    const existing = ctx.store.get(req.sessionID);
    const trusted = existing?.agent ?? req.agent;
    refuseStageReviewWorker(ctx.config, existing?.agent, req.agent);
    const readOnly = ctx.config.readOnlyAgents;
    if (trusted && readOnly.includes(trusted)) {
      throw new PolicyError(
        `orchestrator agent "${trusted}" is not allowed to create a worker (orchestrator-readonly)`,
      );
    }
    if (req.agent && readOnly.includes(req.agent) && req.agent !== trusted) {
      throw new PolicyError(
        `orchestrator agent "${req.agent}" is not allowed to create a worker (orchestrator-readonly)`,
      );
    }
    const payload = payloadOf(req) as { projectDir?: unknown; snapshot?: unknown };
    const projectID = resolveProjectID(payload.projectDir, ctx.config.projects);
    const record = ctx.store.touch(req.sessionID, {
      projectID,
      agent: req.agent,
      workerLifecycleEntered: true,
      lastOperation: "ensureWorker",
    }, "ensureWorker");

    // A worker whose cleanup was never confirmed still owns its name and its
    // pool slot. Reusing or re-creating over it would orphan the VM and could
    // double-count capacity: refuse BEFORE admission and before any parking.
    if (hasPendingFailedCleanup(record)) {
      throw new StateError(
        `session ${req.sessionID} still owns worker ${record.workerName} awaiting a confirmed cleanup; reuse and re-creation are refused until a sweep removes it`,
      );
    }

    // Fast paths. State gates run BEFORE admission so FAILED_CLOSED and
    // mid-creation sessions never park in the pool queue.
    switch (record.state) {
      case "SANDBOX_ACTIVE":
      case "RESULT_READY":
        // Worker reuse (§28): same session keeps its worker — unless the idle
        // reaper already released it (no workerName / DESTROYED / FAILED), in
        // which case fall through and (re)create on demand.
        if (
          record.workerName &&
          record.workerState !== "DESTROYED" &&
          record.workerState !== "FAILED"
        ) {
          assertNotChainPending(record);
          if (payload.snapshot !== undefined) {
            await assertPinnedSnapshotCompatible(ctx, projectID, record, payload.snapshot);
          }
          const snapshot =
            (record as SessionRecordWithSnapshotIdentity).snapshotIdentity ??
            await pinnedSnapshotIdentity(ctx, projectID, record, payload.snapshot);
          return {
            worker: record.workerName,
            state: record.state,
            reused: true,
            snapshot,
          };
        }
        break;
      case "FAILED_CLOSED":
        throw new StateError(
          `session ${req.sessionID} is FAILED_CLOSED; manual review required`,
        );
      case "CREATING_SANDBOX":
        throw new StateError(
          `sandbox creation already in progress for ${req.sessionID} — retry`,
        );
      case "HOST_READ_ONLY":
      case "APPLIED":
      case "RETAINED":
      case "REJECTED":
        break;
    }

    // Admission (Feature 2): pool-exhausted requests PARK in the FIFO queue
    // instead of killing the subagent session; request-level refusals (invalid
    // or above-policy) still fail immediately — queueing can never fix them.
    const admission = admissionFor(ctx);
    if (!admission.allowed) {
      if (!admission.queueable) {
        throw new PolicyError(
          `${admission.reason}${admission.queueHint > 0 ? ` (queue position ~${admission.queueHint})` : ""}`,
        );
      }
      return parkAndWait(ctx, req, projectID, sendProgress);
    }

    // D5: take the slot synchronously, atomically with the admission check, so
    // two concurrent direct creations can never both pass and oversubscribe.
    const reservation = tryReserveAllocation(ctx, req.sessionID);
    if (!reservation.reserved) {
      // Another creation took the slot in between: park under the FIFO queue.
      return parkAndWait(ctx, req, projectID, sendProgress);
    }
    try {
      return await withLifecycleClaim(ctx, req.sessionID, "create", async () => {
        // D2/F2: a released result is REHYDRATED from its immutable identities,
        // never re-snapshotted (which would repoint the baseline and drop the
        // result). Only the result-bearing states take this path.
        if (record.state === "RESULT_READY" && record.resultRef) {
          return await rehydrateReleasedWorker(ctx, req, req.sessionID, projectID, record);
        }
        return await createWorkerForSession(ctx, req, req.sessionID, projectID);
      });
    } catch (err) {
      releaseReservation(ctx, req.sessionID);
      throw err;
    }
  };
}

/**
 * Shared creation path: snapshot -> createWorker -> copyIn -> prep -> pool
 * allocation -> SANDBOX_ACTIVE. Used by the direct admission path AND by the
 * queue drain (a parked request re-runs the FULL creation path once a slot
 * frees). Re-validates the record state because time passed while parked.
 * Any failure fails closed (S14): CREATING_SANDBOX -> FAILED_CLOSED.
 */
async function createWorkerForSession(
  ctx: OpContext,
  req: BrokerRequestEnvelope,
  sessionID: string,
  projectID: string,
): Promise<unknown> {
  // Orchestrator read-only: fail closed even for queued creations
  const existing2 = ctx.store.get(sessionID);
  const trusted2 = existing2?.agent ?? req.agent;
  refuseStageReviewWorker(ctx.config, existing2?.agent, req.agent);
  const ro2 = ctx.config.readOnlyAgents;
  if (trusted2 && ro2.includes(trusted2)) {
    throw new PolicyError(
      `orchestrator agent "${trusted2}" is not allowed to create a worker (orchestrator-readonly)`,
    );
  }
  const store = ctx.store;
  const record = recordOr404(store, sessionID);
  // Queued creations reach this path too: a worker still awaiting a confirmed
  // cleanup is never re-created underneath (its VM and slot stay owned).
  if (hasPendingFailedCleanup(record)) {
    throw new StateError(
      `session ${sessionID} still owns worker ${record.workerName} awaiting a confirmed cleanup; creation is refused until a sweep removes it`,
    );
  }
  switch (record.state) {
    case "SANDBOX_ACTIVE":
    case "RESULT_READY":
      if (
        record.workerName &&
        record.workerState !== "DESTROYED" &&
        record.workerState !== "FAILED"
      ) {
        assertNotChainPending(record);
        return { worker: record.workerName, state: record.state, reused: true };
      }
      break;
    case "FAILED_CLOSED":
      throw new StateError(
        `session ${sessionID} is FAILED_CLOSED; manual review required`,
      );
    case "CREATING_SANDBOX":
      throw new StateError(
        `sandbox creation already in progress for ${sessionID} — retry`,
      );
    case "HOST_READ_ONLY":
    case "APPLIED":
    case "RETAINED":
    case "REJECTED":
      break;
  }

  // Read from the record as it leaves its state (queued creations too): `chainAttach` sets it only before this.
  const pendingChain = record.chainPending?.id;
  if (pendingChain !== undefined && payloadOf(req)?.snapshot !== undefined) {
    throw new ValidationError("a session pending on a chain takes no snapshot: the broker derives it");
  }

  store.transition(sessionID, record.state, "CREATING_SANDBOX", {
    projectID,
    agent: req.agent,
    error: undefined,
  });

  const workerName = ctx.adapter.workerNameFor(sessionID);
  let activated = false;
  let createAttempted = false;
  try {
    const repoDir = projectDirFor(ctx, projectID);
    ensureGitRepo(ctx, repoDir);

    // Snapshot: synthetic baseline B under refs/opencode-sandbox/baseline/<id>.
    // MUST be awaited — the bundle is required before createWorker/copyIn.
    const bundle = bundlePathFor(ctx.config.stateDir, sessionID);
    const snapshotSelection = pendingChain === undefined
      ? snapshotFromPayload(payloadOf(req)?.snapshot)
      : await nextStageSnapshot(ctx, pendingChain);
    const snapshot = await runSnapshot(ctx, repoDir, sessionID, bundle, snapshotSelection);

    // Create the worker from the TRUSTED image with policy-derived resources.
    createAttempted = true;
    await ctx.adapter.createWorker({
      name: workerName,
      cpu: ctx.budget.perWorkerCpu,
      memBytes: ctx.budget.perWorkerMemBytes,
      image: ctx.config.workerImage,
      configDir: join(ctx.config.stateDir, "workers", workerName),
      networkMode: "deny-by-default",
    });

    // Transfer the baseline bundle into the worker repo.
    await ctx.adapter.copyIn(workerName, bundle, `/work/${sessionID}.bundle`);

    // §17: prepare the worker repo — init, fetch the baseline bundle, create
    // the work branch. All argv vectors, no shell. `sync` first: msb copy's
    // return does not guarantee the guest fs flushed the bundle (Gate 5
    // finding: fetch read a partially-written pack -> "non-monotonic index").
    const prep = [
      ["sync"],
      ["git", "init", "-q"],
      ["git", "config", "user.name", "opencode-sandbox"],
      ["git", "config", "user.email", "sandbox@local"],
      [
        "git",
        "fetch",
        `/work/${sessionID}.bundle`,
        `${baselineRef(sessionID)}:refs/heads/baseline`,
      ],
      ["git", "checkout", "-q", "-b", "work", "baseline"],
      // Mirror the host-side baseline ref name in the worker so buildDiffOp
      // (git diff refs/opencode-sandbox/baseline/<id> HEAD) resolves (Gate 6
      // demo finding: the worker only had refs/heads/baseline).
      ["git", "update-ref", baselineRef(sessionID), "refs/heads/baseline"],
    ] as const;
    for (const argv of prep) {
      // Gate 5 finding: the guest upper fs can transiently serve a partially
      // written pack/idx ("non-monotonic index") — bounded retry.
      let res: Awaited<ReturnType<typeof ctx.adapter.exec>> | null = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        res = await ctx.adapter.exec(workerName, [...argv], {
          cwd: "/work",
          timeoutMs: 120_000,
        });
        if (res.status === 0) break;
        await new Promise((r) => setTimeout(r, 400));
      }
      if (!res || res.status !== 0) {
        throw new MsbError(
          `worker repo prep failed (${argv[1]}): ${trimErr(res?.stderr || res?.stdout || "")}`,
        );
      }
    }

    // The slot was reserved synchronously before creation (D5); convert the
    // reservation into the real allocation (or add one for the queued path).
    ensureAllocationForSession(ctx, sessionID);
    const next = store.transition(
      sessionID,
      "CREATING_SANDBOX",
      "SANDBOX_ACTIVE",
      {
        workerName,
        workerState: "ACTIVE",
        baselineRef: baselineRef(sessionID),
        snapshotIdentity: snapshot,
        error: undefined,
        resources: {
          cpu: ctx.budget.perWorkerCpu,
          memBytes: ctx.budget.perWorkerMemBytes,
        },
      } as Partial<SessionRecord> & { snapshotIdentity: SnapshotIdentity },
    );
    activated = true;
    // Bound under the same lifecycle claim: no worker operation of this session runs between the two writes.
    if (pendingChain !== undefined) await chainAttach(ctx, pendingChain, sessionID, { bind: true });
    return { worker: workerName, state: next.state, reused: false, snapshot };
  } catch (err) {
    // §10: creation failure -> FAILED_CLOSED. Never fall back to host (S14).
    // Gate 5 live finding: a partially created worker must not be left running.
    const removeError = createAttempted ? await removeFailedCreation(ctx, workerName) : undefined;
    const confirmedRemoval = removeError === undefined;
    if (confirmedRemoval) {
      // The slot is released exactly once and offered to the FIFO queue. A failed
      // chain bind comes after the reservation became a held allocation.
      if (activated) releaseAllocationForSession(ctx, sessionID);
      else releaseReservation(ctx, sessionID);
      drainQueue(ctx);
    } else {
      // The VM may still run: keep its slot as a held allocation, which neither the
      // direct catch nor the queued `finally` drops, and let the sweeps retry.
      ensureAllocationForSession(ctx, sessionID);
      safeLogEntry(ctx, {
        sessionID,
        operation: "ensureWorker",
        action: "release_failed_creation_worker_failed",
        result: "error",
        error: removeError,
        detail: `worker ${workerName} retained for the next sweep`,
      });
    }
    try {
      store.transition(sessionID, activated ? "SANDBOX_ACTIVE" : "CREATING_SANDBOX", "FAILED_CLOSED", {
        error: err instanceof Error ? err.message : String(err),
        workerName: confirmedRemoval ? undefined : workerName,
        workerState: "FAILED",
      });
      // Terminal: the transport bundle/temp index are consumed.
      await gcSessionArtifacts(ctx, sessionID, "ensureWorker");
    } catch {
      /* state may already have moved; the original error wins */
    }
    if (err instanceof MsbError || err instanceof ValidationError) throw err;
    throw err;
  }
}

/** True only when the exact sandbox list was read and does not hold the name. An unreadable list proves nothing. */
async function provenAbsent(ctx: OpContext, workerName: string): Promise<boolean> {
  try {
    return !(await ctx.adapter.listNames()).has(workerName);
  } catch {
    return false;
  }
}

/**
 * Remove the worker of a failed creation. Returns undefined only when the VM is proven gone, else the cause.
 * stop and remove are independent: a failed stop must not hide a removal that would prove it. A creation that
 * failed before the VM existed also fails the removal, so the exact sandbox list is the second proof.
 */
async function removeFailedCreation(ctx: OpContext, workerName: string): Promise<string | undefined> {
  try {
    await ctx.adapter.stop(workerName);
  } catch {
    // The removal is the proof, not the stop.
  }
  try {
    await ctx.adapter.remove(workerName);
    return undefined;
  } catch (err) {
    if (await provenAbsent(ctx, workerName)) return undefined;
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Close a worker that a broker stop left between SANDBOX_ACTIVE and its chain bind. No operation ever ran in it,
 * so there is nothing to export, and an export would publish an unbound result. The caller holds the lifecycle
 * claim. The state is written first: if the removal fails, the sweeps retry it as a failed cleanup.
 */
export async function closePendingWorker(ctx: OpContext, record: SessionRecord): Promise<WorkerReleaseOutcome> {
  const { sessionID } = record;
  const closed = ctx.store.transition(sessionID, "SANDBOX_ACTIVE", "FAILED_CLOSED", {
    error: `the worker was never bound to chain ${record.chainPending?.id}`,
    workerState: "FAILED",
  });
  const outcome = await releaseWorker(ctx, closed);
  if (outcome.released) {
    ctx.store.touch(sessionID, { workerName: undefined, workerState: "DESTROYED", reapedAt: new Date().toISOString() });
    await gcSessionArtifacts(ctx, sessionID, "closePendingWorker");
  }
  return outcome;
}

/**
 * Rehydrate a released result (T10 / D2). A session that finished keeps a
 * durable result but no worker; a later operation re-creates the worker from
 * the RESULT TIP, with a mirror of the ORIGINAL baseline, so:
 *   - the baseline is never repointed (`runSnapshot` is deliberately not used),
 *   - `baselineRef`, the baseline commit, `resultRef` and `snapshotIdentity`
 *     survive the round trip,
 *   - guest diffs keep using the original baseline, and
 *   - a continuation result contains the old result plus the new edits.
 *
 * Identities are resolved BEFORE any mutation. Missing or conflicting
 * identities are typed refusals; a failure after the transition rolls the
 * record back to RESULT_READY (a legal transition) and keeps every ref, so the
 * prior result is never lost.
 */
async function rehydrateReleasedWorker(
  ctx: OpContext,
  req: BrokerRequestEnvelope,
  sessionID: string,
  projectID: string,
  record: SessionRecord,
): Promise<unknown> {
  // A released record that is still pending was never bound: it gets no ordinary worker back.
  assertNotChainPending(record);
  const store = ctx.store;
  const resultRefName = record.resultRef;
  if (!resultRefName) throw new StateError("cannot rehydrate: the session has no result ref");
  const baselineRefName = record.baselineRef ?? baselineRef(sessionID);
  const repoDir = projectDirFor(ctx, projectID);
  const preserved = (record as SessionRecordWithSnapshotIdentity).snapshotIdentity;
  let ownsAllocation = false;

  // Validate a caller-supplied snapshot selection BEFORE any mutation: a
  // rehydration must never repoint the baseline to the current worktree.
  assertRehydrationSnapshotCompatible(payloadOf(req)?.snapshot, resultRefName, preserved);

  const resolveHost = async (name: string): Promise<string | undefined> => {
    const res = await ctx.git.spawn(["git", "rev-parse", "--verify", "--quiet", `${name}^{commit}`], {
      cwd: repoDir,
      timeoutMs: 30_000,
    });
    const sha = res.status === 0 ? res.stdout.trim() : "";
    return /^[0-9a-f]{40}$/.test(sha) ? sha : undefined;
  };
  const baselineCommit = await resolveHost(baselineRefName);
  const resultCommit = await resolveHost(resultRefName);
  if (!baselineCommit || !resultCommit) {
    throw new StateError(
      `cannot rehydrate session ${sessionID}: the retained result identity does not resolve ` +
        `(baseline ${baselineRefName}=${baselineCommit ?? "missing"}, result ${resultRefName}=${resultCommit ?? "missing"}); ` +
        "the prior result is kept and nothing was re-created",
    );
  }
  const ancestry = await ctx.git.spawn(
    ["git", "merge-base", "--is-ancestor", baselineCommit, resultCommit],
    { cwd: repoDir, timeoutMs: 30_000 },
  );
  if (ancestry.status !== 0) {
    throw new StateError(
      `cannot rehydrate session ${sessionID}: result ${resultCommit} is not a descendant of baseline ${baselineCommit}; ` +
        "the retained history is unrelated and is never overwritten",
    );
  }

  // The bundle is the transport the worker is built from. Keep the existing
  // durable one; regenerate it from the host-side result ref only when a GC
  // legitimately removed it after the import.
  const bundle = bundlePathFor(ctx.config.stateDir, sessionID);
  if (!existsSync(bundle)) {
    mkdirSync(join(ctx.config.stateDir, "bundles"), { recursive: true, mode: 0o700 });
    const created = await ctx.git.spawn(["git", "bundle", "create", bundle, resultRefName], {
      cwd: repoDir,
      timeoutMs: 120_000,
    });
    if (created.status !== 0) {
      throw new StateError(
        `cannot rehydrate session ${sessionID}: the retained result bundle could not be rebuilt (${trimErr(created.stderr)})`,
      );
    }
    chmodSync(bundle, 0o644);
  }

  store.transition(sessionID, "RESULT_READY", "CREATING_SANDBOX", {
    projectID,
    agent: req.agent,
    error: undefined,
    // Preserved verbatim: the baseline the guest diffs use, the durable result
    // and the pinned snapshot identity all survive the rehydration.
    baselineRef: baselineRefName,
    resultRef: resultRefName,
    ...(preserved ? { snapshotIdentity: preserved } : {}),
  } as Partial<SessionRecord>);

  const workerName = ctx.adapter.workerNameFor(sessionID);
  try {
    await ctx.adapter.createWorker({
      name: workerName,
      cpu: ctx.budget.perWorkerCpu,
      memBytes: ctx.budget.perWorkerMemBytes,
      image: ctx.config.workerImage,
      configDir: join(ctx.config.stateDir, "workers", workerName),
      networkMode: "deny-by-default",
    });
    await ctx.adapter.copyIn(workerName, bundle, `/work/${sessionID}.bundle`);
    // Bootstrap at the RESULT TIP, with the ORIGINAL baseline mirrored under
    // both its canonical ref name and the legacy branch the first creation used.
    const prep = [
      ["sync"],
      ["git", "init", "-q"],
      ["git", "config", "user.name", "opencode-sandbox"],
      ["git", "config", "user.email", "sandbox@local"],
      ["git", "fetch", `/work/${sessionID}.bundle`, `${resultRefName}:refs/heads/work`],
      ["git", "update-ref", baselineRefName, baselineCommit],
      ["git", "update-ref", "refs/heads/baseline", baselineCommit],
      ["git", "update-ref", resultRefName, resultCommit],
      ["git", "checkout", "-q", "work"],
    ] as const;
    for (const argv of prep) {
      let res: Awaited<ReturnType<typeof ctx.adapter.exec>> | null = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        res = await ctx.adapter.exec(workerName, [...argv], { cwd: "/work", timeoutMs: 120_000 });
        if (res.status === 0) break;
        await new Promise((r) => setTimeout(r, 400));
      }
      if (!res || res.status !== 0) {
        throw new MsbError(
          `worker rehydration prep failed (${argv[1]}): ${trimErr(res?.stderr || res?.stdout || "")}`,
        );
      }
    }
    ownsAllocation = ensureAllocationForSession(ctx, sessionID);
    const next = store.transition(sessionID, "CREATING_SANDBOX", "SANDBOX_ACTIVE", {
      workerName,
      workerState: "ACTIVE",
      baselineRef: baselineRefName,
      resultRef: resultRefName,
      ...(preserved ? { snapshotIdentity: preserved } : {}),
      error: undefined,
      resources: {
        cpu: ctx.budget.perWorkerCpu,
        memBytes: ctx.budget.perWorkerMemBytes,
      },
    } as Partial<SessionRecord>);
    return { worker: workerName, state: next.state, reused: false, rehydrated: true, snapshot: preserved };
  } catch (err) {
    // A failed bootstrap may still own a VM (`createWorker` can reject after
    // the container exists). stop and remove are attempted INDEPENDENTLY: a
    // failing stop must never hide a removal that would prove the VM gone.
    let removeError: string | undefined;
    try {
      await ctx.adapter.stop(workerName);
    } catch {
      /* the removal below is the proof, not the stop */
    }
    try {
      await ctx.adapter.remove(workerName);
    } catch (cleanupErr) {
      removeError = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
    }
    const confirmedRemoval = removeError === undefined;
    const rollback: Partial<SessionRecord> = {
      error: err instanceof Error ? err.message : String(err),
      baselineRef: baselineRefName,
      resultRef: resultRefName,
      ...(preserved ? { snapshotIdentity: preserved } : {}),
      // Only a CONFIRMED adapter removal clears identity; an unconfirmed VM is
      // kept (name + FAILED) so the sweeps retry it instead of orphaning it.
      workerName: confirmedRemoval ? undefined : workerName,
      workerState: confirmedRemoval ? "DESTROYED" : "FAILED",
    } as Partial<SessionRecord>;
    if (confirmedRemoval) {
      // Confirmed: the reservation is freed exactly once and the slot offered
      // to the FIFO queue.
      if (ownsAllocation) releaseAllocationForSession(ctx, sessionID);
      else releaseReservation(ctx, sessionID);
    } else {
      // Unconfirmed: KEEP the slot as a counted held allocation (never a plain
      // reservation) so neither the direct catch nor the queued `finally` can
      // drop capacity for a VM that may still be running.
      ensureAllocationForSession(ctx, sessionID);
      safeLogEntry(ctx, {
        sessionID,
        operation: "ensureWorker",
        action: "release_rehydration_worker_failed",
        result: "error",
        error: removeError,
        detail: `worker ${workerName} retained for the next sweep`,
      });
    }
    try {
      store.transition(sessionID, "CREATING_SANDBOX", "RESULT_READY", rollback);
    } catch (persistErr) {
      // The rollback write failed: identity/accounting already reflect the
      // best-known state and the ORIGINAL error still wins.
      safeLogEntry(ctx, {
        sessionID,
        operation: "ensureWorker",
        action: "release_rehydration_rollback_failed",
        result: "error",
        error: persistErr instanceof Error ? persistErr.message : String(persistErr),
      });
    }
    if (confirmedRemoval) drainQueue(ctx);
    throw err;
  }
}

/**
 * A rehydration may pin the SAME result identity, but it must never repoint the
 * baseline: a worktree selection would silently change what the guest diffs
 * against, and a different result/commit selection would fork the session.
 */
function assertRehydrationSnapshotCompatible(
  raw: unknown,
  resultRefName: string,
  preserved: SnapshotIdentity | undefined,
): void {
  if (raw === undefined) return;
  const selection = snapshotFromPayload(raw);
  if ("worktree" in selection) {
    throw new ValidationError(
      "cannot rehydrate with a worktree snapshot: it would repoint the session baseline away from the retained result",
    );
  }
  const wanted = "resultRef" in selection ? selection.resultRef : selection.commit;
  if ("resultRef" in selection && wanted !== resultRefName) {
    throw new ValidationError("cannot rehydrate: the requested resultRef is not this session's retained result");
  }
  if (preserved && "commit" in selection && selection.commit !== preserved.commit) {
    throw new ValidationError("cannot rehydrate: the requested commit is not the retained snapshot identity");
  }
}

/** One worker-holding pool allocation in a pool-occupancy snapshot (T5). */
export interface PoolHeldSession {
  sessionID: string;
  state: SessionRecord["state"] | "unknown";
  workerState?: SessionRecord["workerState"];
  ageMs: number;
  workerName?: string;
}

/** Structured occupancy snapshot shared by queue telemetry and the timeout report. */
export interface PoolOccupancySnapshot {
  queueDepth: number;
  allocations: number;
  cap: number;
  inFlight: number;
  held: PoolHeldSession[];
  summary: string;
}

/**
 * Describe why an `ensureWorker` request cannot be admitted: the pool
 * allocations actually held and the FIFO queue. ONE helper feeds both the
 * structured `queue_wait`/`queue_timeout` log entry and the blocked report in
 * `QueuedTimedOutError`, so the log and the error can never disagree.
 *
 * Occupancy is derived from `pool.allocations`, not from session records: an
 * allocation is the resource actually reserved, and a record can lag behind a
 * release. A session record is joined when present so the report can name the
 * session's state, worker state and age; an allocation without a record (or
 * without an owning session) is still reported rather than silently dropped.
 * Never throws: telemetry must not change an admission outcome.
 */
export function describePoolOccupancy(ctx: OpContext): PoolOccupancySnapshot {
  const now = Date.now();
  const held: PoolHeldSession[] = ctx.pool.allocations.map((allocation) => {
    let record: SessionRecord | undefined;
    if (allocation.sessionID) {
      try {
        record = ctx.store.get(allocation.sessionID);
      } catch {
        record = undefined;
      }
    }
    const updated = record ? Date.parse(record.updatedAt) : Number.NaN;
    return {
      sessionID: allocation.sessionID ?? "(unattributed)",
      state: record?.state ?? "unknown",
      workerState: record?.workerState,
      ageMs: Number.isFinite(updated) ? Math.max(0, now - updated) : 0,
      workerName: record?.workerName,
    };
  });
  const queueDepth = ctx.queue?.length ?? 0;
  const allocations = ctx.pool.allocations.length;
  const cap = ctx.budget.maxWorkers;
  const inFlight = ctx.queue?.inFlight ?? 0;
  const heldText =
    held.length === 0
      ? "none"
      : held
          .map(
            (h) =>
              `${h.sessionID} (${h.state}/${h.workerState ?? "unknown"}, ${h.ageMs}ms)`,
          )
          .join(", ");
  const summary =
    `${allocations}/${cap} pool allocations held, queue depth ${queueDepth}` +
    (inFlight > 0 ? `, ${inFlight} creation(s) in flight` : "") +
    `; held sessions: ${heldText}`;
  return { queueDepth, allocations, cap, inFlight, held, summary };
}

/** Structured queue telemetry; a logging failure must never unpark a request. */
function logQueueOccupancy(
  ctx: OpContext,
  req: BrokerRequestEnvelope,
  action: "queue_wait" | "queue_timeout",
  snapshot: PoolOccupancySnapshot,
): void {
  try {
    // Assign first: the snapshot carries fields beyond LogEntry, and these
    // structured extras are intentionally serialized into the JSONL entry.
    const entry = {
      sessionID: req.sessionID,
      operation: "ensureWorker",
      action,
      result: action === "queue_timeout" ? "error" : "ok",
      ...snapshot,
    };
    ctx.logger?.log?.(entry);
  } catch {
    // Telemetry must not change the admission outcome.
  }
}

/** The blocked report a delegating session receives when the queue times out. */
function queuedTimeoutMessage(
  sessionID: string,
  timeoutMs: number,
  snapshot: PoolOccupancySnapshot,
): string {
  return (
    `ensureWorker queued for session ${sessionID} timed out after ${timeoutMs}ms: the worker pool is blocked. ` +
    `Occupancy: ${snapshot.summary}. ` +
    "Report blocked to your coordinator; do not retry with a longer timeout or a new session."
  );
}

/**
 * Side metadata for a parked entry (T10 / D5). It lives next to the queue, in
 * this allowed module, so the absolute deadline and the cancellation flag are
 * never lost when the entry leaves and re-enters the FIFO ring.
 */
interface QueueEntryMeta {
  deadlineAt: number;
  cancelled: boolean;
}

const queueEntryMeta = new WeakMap<object, QueueEntryMeta>();

function metaOf(ctx: OpContext, entry: QueuedEntry): QueueEntryMeta {
  let meta = queueEntryMeta.get(entry);
  if (!meta) {
    meta = {
      deadlineAt: Date.now() + (ctx.config?.queueTimeoutMs ?? 600_000),
      cancelled: false,
    };
    queueEntryMeta.set(entry, meta);
  }
  return meta;
}

/**
 * Cancel a parked entry (disconnect, explicit removal). Marks the side metadata
 * FIRST so a drain that is already in flight can never create a worker for a
 * requester that is gone.
 */
export function cancelQueuedEntry(
  ctx: OpContext,
  sessionID: string,
  message: string,
): QueuedEntry | undefined {
  const entry = ctx.queue?.find(sessionID);
  if (!entry) return undefined;
  metaOf(ctx, entry).cancelled = true;
  return ctx.queue?.cancel(sessionID, message);
}

/** Reject a parked entry at its ABSOLUTE deadline (scan latency included). */
function expireQueuedEntry(ctx: OpContext, entry: QueuedEntry): void {
  const meta = metaOf(ctx, entry);
  if (meta.cancelled) return;
  meta.cancelled = true;
  if (entry.timer) clearTimeout(entry.timer);
  const queue = ctx.queue;
  // Snapshot BEFORE removing the entry so the report names the request that
  // just timed out as well as every held worker.
  const occupancy = describePoolOccupancy(ctx);
  if (queue?.find(entry.sessionID)) queue.remove(entry.sessionID);
  logQueueOccupancy(ctx, entry.request, "queue_timeout", occupancy);
  entry.reject(
    new QueuedTimedOutError(
      queuedTimeoutMessage(entry.sessionID, ctx.config.queueTimeoutMs, occupancy),
    ),
  );
}

/**
 * Park a pool-exhausted ensureWorker in the FIFO queue.
 *
 * Ordering (T10 / D5) matters as much as the behaviour:
 *   1. a duplicate request SHARES the pending outcome (no second slot, no
 *      second deadline);
 *   2. the queue cap is enforced BEFORE the pressure scan;
 *   3. the entry becomes visible (and counted) with an ABSOLUTE deadline before
 *      the scan awaits — so a hung scan cannot extend the client's wait, and a
 *      disconnect can cancel an entry that is about to be created;
 *   4. the pressure pass may free a slot, but it never creates this request
 *      directly: the drain hands slots out FIFO only, revalidating identity,
 *      cancellation and deadline first.
 */
async function parkAndWait(
  ctx: OpContext,
  req: BrokerRequestEnvelope,
  projectID: string,
  sendProgress?: (position: number) => void,
): Promise<unknown> {
  const queue = ctx.queue;
  if (!queue) {
    throw new StateError(
      "worker queue is not configured — cannot park request",
    );
  }
  const existing = queue.find(req.sessionID);
  if (existing) {
    sendProgress?.(existing.position);
    return existing.pending;
  }
  if (queue.length >= ctx.config.queueMaxLength) {
    throw new PolicyError(
      `worker queue full (${ctx.config.queueMaxLength}); retry later`,
    );
  }
  const deadlineAt = Date.now() + ctx.config.queueTimeoutMs;
  let resolve!: (v: unknown) => void;
  let reject!: (e: unknown) => void;
  const pending = new Promise<unknown>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  pending.catch(() => {});
  const entry: QueuedEntry = {
    sessionID: req.sessionID,
    request: req,
    projectID,
    position: 0,
    pending,
    resolve,
    reject,
  };
  queueEntryMeta.set(entry, { deadlineAt, cancelled: false });
  const timer = setTimeout(
    () => expireQueuedEntry(ctx, entry),
    Math.max(0, deadlineAt - Date.now()),
  );
  if (typeof (timer as { unref?: () => void }).unref === "function") {
    (timer as { unref: () => void }).unref();
  }
  entry.timer = timer;
  queue.enqueue(entry);
  logQueueOccupancy(ctx, req, "queue_wait", describePoolOccupancy(ctx));
  sendProgress?.(entry.position);
  // The pressure scan is DETACHED from the caller's promise: dedup, cap,
  // deadline, timer and enqueue are already synchronous, so a slow or hanging
  // scan can never extend this request's absolute deadline. Every failure in
  // the detached continuation is swallowed (parking is already correct).
  void (async () => {
    try {
      await releaseUnderPressure(ctx, req.sessionID);
    } catch {
      // The pressure pass is best-effort; parking is still correct.
    }
    try {
      const current = queue.find(req.sessionID);
      const meta = metaOf(ctx, entry);
      // Drain ONLY for this exact, still-live entry: never for a cancelled,
      // settled or expired request, never for a replacement parked under the
      // same session id, and never after the original deadline.
      if (current === entry && !meta.cancelled && Date.now() < meta.deadlineAt) {
        drainQueue(ctx);
      }
    } catch {
      // A continuation failure must not leak into the parked promise.
    }
  })();
  return pending;
}

/**
 * Admission that accounts for creations the drain already promised
 * (queue.inFlight): a direct ensureWorker must not slip into a slot that a
 * parked request is about to consume (that would oversubscribe the pool).
 */
function admissionFor(ctx: OpContext): Admission {
  const inFlight = ctx.queue?.inFlight ?? 0;
  if (inFlight === 0) return checkAdmission(ctx.pool, ctx.budget, {});
  const virtual = ctx.pool.allocations.concat(
    Array.from({ length: inFlight }, () => ({
      cpu: ctx.budget.perWorkerCpu,
      memBytes: ctx.budget.perWorkerMemBytes,
    })),
  );
  return checkAdmission({ allocations: virtual }, ctx.budget, {});
}

/**
 * Drain point (Feature 2): admit as many parked requests as the freed budget
 * allows, FIFO order, each as its own fire-and-forget creation task. Never
 * awaited inside releaseWorker — the drain must not block the releaser.
 */
export function drainQueue(ctx: OpContext): void {
  const queue = ctx.queue;
  if (!queue) return;
  while (true) {
    const entry = queue.head();
    if (!entry) return;
    const meta = metaOf(ctx, entry);
    if (meta.cancelled) {
      // A settled entry can linger in the ring; it never consumes a slot.
      queue.remove(entry.sessionID);
      continue;
    }
    if (!admissionFor(ctx).allowed) return; // head cannot fit yet — FIFO, leave the rest parked
    queue.remove(entry.sessionID);
    if (entry.timer) clearTimeout(entry.timer);
    queue.inFlight++;
    void runQueuedCreation(ctx, entry);
  }
}

/**
 * Re-park an entry that lost a race (lifecycle claim held, or capacity taken by
 * another creator) under its ORIGINAL absolute deadline — never a fresh one.
 */
function requeueEntry(ctx: OpContext, entry: QueuedEntry): void {
  const queue = ctx.queue;
  const meta = metaOf(ctx, entry);
  if (!queue || meta.cancelled) return;
  const remaining = meta.deadlineAt - Date.now();
  if (remaining <= 0) {
    expireQueuedEntry(ctx, entry);
    return;
  }
  if (queue.find(entry.sessionID)) return;
  const timer = setTimeout(() => expireQueuedEntry(ctx, entry), remaining);
  if (typeof (timer as { unref?: () => void }).unref === "function") {
    (timer as { unref: () => void }).unref();
  }
  entry.timer = timer;
  queue.enqueue(entry);
}

async function runQueuedCreation(
  ctx: OpContext,
  entry: QueuedEntry,
): Promise<void> {
  const queue = ctx.queue;
  const meta = metaOf(ctx, entry);
  // The drain's promise accounting is converted into the entry's synchronous
  // reservation below; it is never counted twice.
  if (queue) queue.inFlight = Math.max(0, queue.inFlight - 1);
  try {
    if (meta.cancelled) return;
    if (Date.now() >= meta.deadlineAt) {
      expireQueuedEntry(ctx, entry);
      return;
    }
    if (!tryReserveAllocation(ctx, entry.sessionID).reserved) {
      requeueEntry(ctx, entry);
      return;
    }
    let reserved = true;
    try {
      const result = await withLifecycleClaim(ctx, entry.sessionID, "create", async () => {
        // Revalidate INSIDE the claim: a timeout or disconnect that happened
        // while this entry waited for ownership must not create a worker.
        const current = metaOf(ctx, entry);
        if (current.cancelled) {
          throw new StateError("the queued worker request was cancelled before it was admitted");
        }
        if (Date.now() >= current.deadlineAt) {
          throw new QueuedTimedOutError(
            queuedTimeoutMessage(entry.sessionID, ctx.config.queueTimeoutMs, describePoolOccupancy(ctx)),
          );
        }
        const fresh = ctx.store.get(entry.sessionID);
        if (fresh && hasPendingFailedCleanup(fresh)) {
          throw new StateError(
            `session ${entry.sessionID} still owns worker ${fresh.workerName} awaiting a confirmed cleanup; queued creation is refused until a sweep removes it`,
          );
        }
        if (fresh?.state === "RESULT_READY" && fresh.resultRef) {
          return await rehydrateReleasedWorker(ctx, entry.request, entry.sessionID, entry.projectID, fresh);
        }
        return await createWorkerForSession(ctx, entry.request, entry.sessionID, entry.projectID);
      });
      reserved = false; // converted into the real allocation
      entry.resolve({
        ...(result as Record<string, unknown>),
        queued: true,
        queuePosition: entry.position,
      });
    } finally {
      if (reserved) releaseReservation(ctx, entry.sessionID);
    }
  } catch (err) {
    // Contention is not a failure of the request: keep it queued under its
    // original deadline so the next settlement can admit it.
    if (err instanceof StateError && /already in flight/.test(err.message)) {
      requeueEntry(ctx, entry);
    } else {
      entry.reject(err);
    }
  } finally {
    // The freed slot is now consumed (success) or still free (failure): admit
    // the next parked request promptly instead of waiting for another release.
    drainQueue(ctx);
  }
}

export function projectDirFor(ctx: OpContext, projectID: string): string {
  const project = findProject(ctx.config.projects, projectID);
  if (!project) throw new StateError(`project ${projectID} not in allowlist`);
  return project.path;
}

function ensureGitRepo(ctx: OpContext, repoDir: string): void {
  if (!existsSync(join(repoDir, ".git"))) {
    throw new StateError(`project is not a git repository: ${repoDir}`);
  }
}

/**
 * Snapshot plan execution (real mode, Gate 5): synthetic baseline B under
 * refs/opencode-sandbox/baseline/<sessionID> via a TEMPORARY index, then a
 * bundle for the worker. The user's branch/index are never touched (§17).
 * Any failure fails closed (S14) — no partial state is published.
 */
type SnapshotSelection = { worktree: true } | { resultRef: string } | { commit: string };
type SnapshotIdentity = { commit: string; tree: string; source: "worktree" | "resultRef" | "commit"; resultRef?: string; headSha: string };
type SessionRecordWithSnapshotIdentity = SessionRecord & { snapshotIdentity?: SnapshotIdentity };

function snapshotFromPayload(value: unknown): SnapshotSelection {
  if (value === undefined) return { worktree: true };
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ValidationError("snapshot must be an object");
  const snapshot = value as Record<string, unknown>;
  const keys = Object.keys(snapshot);
  if (keys.length !== 1) throw new ValidationError("snapshot must name exactly one of resultRef, commit, worktree");
  if (keys[0] === "worktree" && snapshot.worktree === true) return { worktree: true };
  if (keys[0] === "resultRef" && typeof snapshot.resultRef === "string" && /^refs\/opencode-sandbox\/result\/[A-Za-z0-9_-]{1,64}$/.test(snapshot.resultRef)) {
    return { resultRef: snapshot.resultRef };
  }
  if (keys[0] === "commit" && typeof snapshot.commit === "string" && /^[0-9a-fA-F]{40}$/.test(snapshot.commit)) {
    return { commit: snapshot.commit };
  }
  throw new ValidationError("snapshot must contain a valid resultRef, full commit SHA, or worktree: true");
}

/**
 * Add the whole work tree to a throwaway index. With the repository value `core.fileMode=false`, git ignores the
 * executable permission of a file. `-c` keeps other inherited settings, for example an exclude file.
 */
const ADD_WORKTREE_ARGV: readonly string[] = ["git", "-c", "core.fileMode=true", "add", "-A", "--"];

export async function assertPinnedSnapshotCompatible(
  ctx: OpContext,
  projectID: string,
  record: SessionRecord,
  rawSelection: unknown,
): Promise<void> {
  const selection = snapshotFromPayload(rawSelection);
  const repoDir = projectDirFor(ctx, projectID);
  const env = { GIT_DIR: gitDirFor(repoDir) };
  if (!record.baselineRef) throw new StateError("existing worker has no pinned snapshot identity");
  const current = await ctx.git.spawn(["git", "rev-parse", "--verify", `${record.baselineRef}^{commit}`], { env, cwd: repoDir });
  if (current.status !== 0 || !/^[0-9a-f]{40}$/.test(current.stdout.trim())) throw new StateError("existing worker snapshot identity cannot be resolved");
  if (!("worktree" in selection)) {
    const reference = "resultRef" in selection ? selection.resultRef : selection.commit;
    const resolved = await ctx.git.spawn(["git", "rev-parse", "--verify", `${reference}^{commit}`], { env, cwd: repoDir });
    if (resolved.status !== 0 || !/^[0-9a-f]{40}$/.test(resolved.stdout.trim())) {
      throw new StateError("snapshot does not resolve to a commit in the registered project");
    }
    if (current.stdout.trim() !== resolved.stdout.trim()) throw new StateError("snapshot differs from the existing worker snapshot");
    return;
  }
  const head = await ctx.git.spawn(["git", "rev-parse", "--verify", "HEAD"], { env, cwd: repoDir });
  if (head.status !== 0) throw new StateError("project has no HEAD commit; cannot compare worker snapshot");
  const index = join(ctx.config.stateDir, "tmp", `${record.sessionID}.snapshot-check.index`);
  mkdirSync(join(ctx.config.stateDir, "tmp"), { recursive: true, mode: 0o700 });
  const worktreeEnv = { ...env, GIT_INDEX_FILE: index };
  try {
    for (const argv of [["git", "read-tree", "HEAD"], [...ADD_WORKTREE_ARGV]]) {
      const result = await ctx.git.spawn(argv, { env: worktreeEnv, cwd: repoDir });
      if (result.status !== 0) throw new StateError(`cannot compare working-tree snapshot: ${trimErr(result.stderr)}`);
    }
    const tree = await ctx.git.spawn(["git", "write-tree"], { env: worktreeEnv, cwd: repoDir });
    const oldTree = await ctx.git.spawn(["git", "rev-parse", "--verify", `${current.stdout.trim()}^{tree}`], { env, cwd: repoDir });
    const oldParent = await ctx.git.spawn(["git", "rev-parse", "--verify", `${current.stdout.trim()}^`], { env, cwd: repoDir });
    const oldSubject = await ctx.git.spawn(["git", "log", "-1", "--format=%s", current.stdout.trim()], { env, cwd: repoDir });
    if (tree.status !== 0 || oldTree.status !== 0 || oldParent.status !== 0 || oldSubject.status !== 0 || tree.stdout.trim() !== oldTree.stdout.trim() || oldParent.stdout.trim() !== head.stdout.trim() || oldSubject.stdout.trim() !== `opencode-sandbox baseline for ${record.sessionID}`) {
      throw new StateError("snapshot differs from the existing worker snapshot");
    }
  } finally {
    rmSync(index, { force: true });
  }
}

async function pinnedSnapshotIdentity(
  ctx: OpContext,
  projectID: string,
  record: SessionRecord,
  rawSelection: unknown,
): Promise<SnapshotIdentity> {
  const repoDir = projectDirFor(ctx, projectID);
  const env = { GIT_DIR: gitDirFor(repoDir) };
  if (!record.baselineRef) throw new StateError("existing worker has no pinned snapshot identity");
  const commit = await ctx.git.spawn(["git", "rev-parse", "--verify", `${record.baselineRef}^{commit}`], { env, cwd: repoDir });
  if (commit.status !== 0 || !/^[0-9a-f]{40}$/.test(commit.stdout.trim())) {
    throw new StateError("existing worker snapshot identity cannot be resolved");
  }
  const commitSha = commit.stdout.trim();
  const tree = await ctx.git.spawn(["git", "rev-parse", "--verify", `${commitSha}^{tree}`], { env, cwd: repoDir });
  const head = await ctx.git.spawn(["git", "rev-parse", "--verify", `${commitSha}^`], { env, cwd: repoDir });
  const subject = await ctx.git.spawn(["git", "log", "-1", "--format=%s", commitSha], { env, cwd: repoDir });
  if (tree.status !== 0 || !/^[0-9a-f]{40}$/.test(tree.stdout.trim())) {
    throw new StateError("existing worker snapshot identity cannot be resolved");
  }
  const selection = rawSelection === undefined ? undefined : snapshotFromPayload(rawSelection);
  const source: SnapshotIdentity["source"] = selection
    ? "resultRef" in selection ? "resultRef" : "commit"
    : subject.status === 0 && subject.stdout.trim() === `opencode-sandbox baseline for ${record.sessionID}` ? "worktree" : "commit";
  return {
    commit: commitSha,
    tree: tree.stdout.trim(),
    source,
    ...(selection && "resultRef" in selection ? { resultRef: selection.resultRef } : {}),
    headSha: /^[0-9a-f]{40}$/.test(head.stdout.trim()) ? head.stdout.trim() : commitSha,
  };
}

/**
 * Broker-owned commit identity for sandbox-pinned commits. Supplying it through
 * the environment means a repository-local or global user identity can never
 * override the broker's own, and a repository with no `user.email` still
 * commits.
 */
const SANDBOX_COMMIT_IDENTITY: Record<string, string> = {
  GIT_AUTHOR_NAME: "opencode-sandbox",
  GIT_AUTHOR_EMAIL: "sandbox@local",
  GIT_COMMITTER_NAME: "opencode-sandbox",
  GIT_COMMITTER_EMAIL: "sandbox@local",
};

/** OpenCode (`"type": "api"`) and Codex (`"access_token"`) sign-in file content, for `git grep -E`. */
const SIGN_IN_FILE_RE = '"type"[[:space:]]*:[[:space:]]*"(api|oauth|wellknown)"|"(access|refresh|id)_token"[[:space:]]*:|"OPENAI_API_KEY"[[:space:]]*:[[:space:]]*"';

export async function runSnapshot(
  ctx: OpContext,
  repoDir: string,
  sessionID: string,
  bundle: string,
  selection: SnapshotSelection,
): Promise<SnapshotIdentity> {
  mkdirSync(join(ctx.config.stateDir, "bundles"), {
    recursive: true,
    mode: 0o700,
  });
  mkdirSync(join(ctx.config.stateDir, "tmp"), { recursive: true, mode: 0o700 });
  const gitDir = gitDirFor(repoDir);
  const tmpIndex = join(ctx.config.stateDir, "tmp", `${sessionID}.index`);
  const ref = baselineRef(sessionID);
  const env = {
    GIT_DIR: gitDir,
    GIT_INDEX_FILE: tmpIndex,
    ...SANDBOX_COMMIT_IDENTITY,
  };
  const git = (argv: string[], timeoutMs = 120_000) =>
    ctx.git.spawn(argv, { env, cwd: repoDir, timeoutMs });

  const head = await git(["git", "rev-parse", "--verify", "HEAD"]);
  if (head.status !== 0) throw new StateError(`project has no HEAD commit; cannot snapshot (${repoDir})`);
  const headSha = head.stdout.trim();
  let commitSha: string;
  let treeSha: string;
  let source: SnapshotIdentity["source"];
  let pinnedResultRef: string | undefined;
  if ("worktree" in selection) {
    const add = await git([...ADD_WORKTREE_ARGV]);
    if (add.status !== 0) throw new StateError(`snapshot add failed: ${trimErr(add.stderr)}`);
    const tree = await git(["git", "write-tree"]);
    if (tree.status !== 0) throw new StateError(`snapshot write-tree failed: ${trimErr(tree.stderr)}`);
    treeSha = tree.stdout.trim();
    const commit = await git(["git", "commit-tree", treeSha, "-p", "HEAD", "-m", `opencode-sandbox baseline for ${sessionID}`]);
    if (commit.status !== 0) throw new StateError(`snapshot commit-tree failed: ${trimErr(commit.stderr)}`);
    commitSha = commit.stdout.trim();
    source = "worktree";
  } else {
    const reference = "resultRef" in selection ? selection.resultRef : selection.commit;
    const resolved = await git(["git", "rev-parse", "--verify", `${reference}^{commit}`]);
    if (resolved.status !== 0 || !/^[0-9a-f]{40}$/.test(resolved.stdout.trim())) {
      throw new StateError("snapshot does not resolve to a commit in the registered project");
    }
    commitSha = resolved.stdout.trim();
    const tree = await git(["git", "rev-parse", "--verify", `${commitSha}^{tree}`]);
    if (tree.status !== 0 || !/^[0-9a-f]{40}$/.test(tree.stdout.trim())) throw new StateError("snapshot commit tree cannot be resolved");
    treeSha = tree.stdout.trim();
    source = "resultRef" in selection ? "resultRef" : "commit";
    if ("resultRef" in selection) pinnedResultRef = selection.resultRef;
  }
  // S8: a sign-in file never enters a worker. The name alone is not proof (a translation file can have it), so the
  // content must also look like stored tokens. The search reads the tree itself, never the worktree.
  const signIn = await git(["git", "grep", "-l", "-z", "-E", "-e", SIGN_IN_FILE_RE, treeSha, "--", ":(glob)**/auth.json", ":(glob)**/auth.json.*"]);
  if (signIn.status !== 0 && signIn.status !== 1) throw new StateError(`snapshot sign-in file check failed: ${trimErr(signIn.stderr)}`);
  const signInFiles = signIn.stdout.split("\0").filter(Boolean).map((entry) => entry.slice(entry.indexOf(":") + 1));
  if (signInFiles.length > 0) {
    throw new StateError(
      `the project holds sign-in files that must not enter a sandbox: ${signInFiles.slice(0, 10).join(", ")}. ` +
        "Add them to .gitignore and run `git rm --cached` on them, commit, then try again.",
    );
  }
  const update = await git(["git", "update-ref", ref, commitSha]);
  if (update.status !== 0) throw new StateError(`snapshot update-ref failed: ${trimErr(update.stderr)}`);
  const bundleCreate = await git(["git", "bundle", "create", bundle, ref]);
  if (bundleCreate.status !== 0) throw new StateError(`snapshot bundle failed: ${trimErr(bundleCreate.stderr)}`);
  chmodSync(bundle, 0o644);
  return { commit: commitSha, tree: treeSha, source, ...(pinnedResultRef ? { resultRef: pinnedResultRef } : {}), headSha };
}

function trimErr(s: string): string {
  return s.trim().slice(0, 500);
}

/**
 * Best-effort removal of a session's on-disk transport artifacts (bundle,
 * temp indexes, patch, apply previews) after the session reaches a terminal
 * state or its result is imported. Removal is gated on durability, never on
 * state alone: a planned-mode / not-yet-imported result may still be the only
 * copy, so its artifacts survive until a durable host ref resolves (or the
 * result is deliberately abandoned). `opts.durable` lets a caller that just
 * completed a host import skip the probe. Logs the session id, artifact kind,
 * and bytes freed (or the failure) through the broker logger; never throws, so
 * a GC problem can never fail the operation that triggered it.
 */
async function gcSessionArtifacts(
  ctx: OpContext,
  sessionID: string,
  operation: string,
  opts: { durable?: boolean } = {},
): Promise<void> {
  try {
    const record = ctx.store.get(sessionID);
    if (!record) return;
    let remove: boolean;
    if (opts.durable === true) {
      // The caller just completed the host import; the ref is durable.
      remove = true;
    } else {
      let durable = false;
      const bundleExists = existsSync(
        bundlePathFor(ctx.config.stateDir, sessionID),
      );
      if (removalNeedsDurableRef(record, bundleExists)) {
        durable = await durableHostRefResolves(ctx, record);
      }
      remove = shouldRemoveSessionArtifacts(record, durable, bundleExists);
    }
    if (!remove) return;
    for (const r of removeSessionArtifacts(ctx.config.stateDir, sessionID)) {
      if (r.removed) {
        ctx.logger?.log?.({
          sessionID,
          operation,
          result: "ok",
          detail: `${r.kind} ${r.bytes} bytes`,
        });
      } else if (r.error) {
        ctx.logger?.log?.({
          sessionID,
          operation,
          result: "error",
          error: `${r.kind}: ${r.error}`,
        });
      }
    }
  } catch (err) {
    ctx.logger?.log?.({
      sessionID,
      operation,
      result: "error",
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// ---------------------------------------------------------------------------
// Worker file/exec ops — all argv vectors, all validation-gated (§28)
// ---------------------------------------------------------------------------

export function planRootPatterns(config: OpContext["config"]): string[] {
  return config.planRootProtection ? ["odd/tasks/**", "odd/mini/**"] : [];
}

function refusePlanRootMutation(ctx: OpContext, path: string): void {
  if (checkProtectedPaths([path], planRootPatterns(ctx.config)).length > 0) {
    throw new ValidationError(
      `PLAN_ROOT_PROTECTED: ${path} is a plan-root path; workers may not modify it (BROKER_PLAN_ROOT_PROTECTION)`,
    );
  }
}

export function buildExecOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as {
      argv?: unknown;
      cwd?: unknown;
      timeoutMs?: unknown;
      env?: unknown;
    };
    assertArgv(payload.argv, {
      itemMaxBytes: ctx.config.resource.argvItemMaxBytes,
      maxItems: ctx.config.resource.argvMaxItems,
      totalMaxBytes: ctx.config.resource.argvTotalMaxBytes,
    });
    const timeoutMs =
      payload.timeoutMs === undefined
        ? ctx.config.resource.execTimeoutMsDefault
        : payload.timeoutMs;
    assertPositiveInt(
      timeoutMs,
      ctx.config.resource.execTimeoutMsMax,
      "timeoutMs",
    );
    let cwd: string | undefined;
    if (payload.cwd !== undefined) {
      if (payload.cwd === "/work") {
        cwd = "/work";
      } else {
        assertSandboxPath(payload.cwd, ctx.config.resource.pathMaxBytes);
        // The API cwd is project-relative; msb needs a guest-absolute workdir.
        // Relative workdirs are unusable by the guest, so anchor them under /work.
        cwd = resolve("/work", payload.cwd);
      }
    }
    const record = recordOr404(ctx.store, req.sessionID);
    const worker = requireActiveWorker(record);
    const result = await ctx.adapter.exec(worker, payload.argv, {
      cwd,
      timeoutMs: timeoutMs as number,
      env: (payload.env as Record<string, string> | undefined) ?? undefined,
    });
    return {
      exitCode: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
    };
  };
}

export function buildReadFileOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as { path?: unknown };
    assertSandboxPath(payload.path, ctx.config.resource.pathMaxBytes);
    const record = recordOr404(ctx.store, req.sessionID);
    const worker = requireActiveWorker(record);
    const path = payload.path as string;
    const maxBytes = ctx.config.resource.contentMaxBytes;
    // Size first: a read must be refused, never silently shortened. The read
    // limit equals the write limit, so anything sandbox_write accepts can be
    // read back whole by sandbox_edit.
    const stat = await ctx.adapter.exec(
      worker,
      ["stat", "-L", "-c", "%s:%F", "--", path],
      { timeoutMs: 30_000 },
    );
    if (stat.status !== 0) {
      throw new MsbError(
        `readFile failed in worker (status ${stat.status}): ${stat.stderr.trim()}`,
      );
    }
    const statLine = /^(\d+):(regular file|regular empty file)\s*$/.exec(stat.stdout);
    if (!statLine) {
      throw new ValidationError(`readFile target is not a regular file: ${path}`);
    }
    const size = Number(statLine[1]);
    if (size > maxBytes) {
      throw new ValidationError(
        `readFile refused: ${path} is ${size} bytes, over the ${maxBytes}-byte limit; use sandbox_grep or sandbox_copy_out`,
      );
    }
    // base64, not cat: the exact bytes survive the exec channel, including
    // CRLF line endings that the adapter's PTY normalization would rewrite.
    const result = await ctx.adapter.exec(
      worker,
      ["base64", "-w", "0", "--", path],
      {
        timeoutMs: 30_000,
        maxOutputBytes: Math.ceil(maxBytes / 3) * 4 + 64,
      },
    );
    if (result.status !== 0) {
      throw new MsbError(
        `readFile failed in worker (status ${result.status}): ${result.stderr.trim()}`,
      );
    }
    const bytes = Buffer.from(result.stdout.replace(/\s+/g, ""), "base64");
    if (bytes.length !== size) {
      throw new MsbError(
        `readFile refused: read ${bytes.length} of ${size} bytes from ${path} (truncated or changed during the read)`,
      );
    }
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new ValidationError(
        `readFile refused: ${path} is not valid UTF-8 text; use sandbox_copy_out for binary files`,
      );
    }
    return { content };
  };
}

export function buildWriteFileOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as { path?: unknown; content?: unknown };
    assertSandboxPath(payload.path, ctx.config.resource.pathMaxBytes);
    assertContent(payload.content, ctx.config.resource.contentMaxBytes);
    const targetPath = payload.path as string;
    refusePlanRootMutation(ctx, targetPath);
    // sandbox_bash can modify any path by argv and is deliberately not inspected;
    // install-time refusal enforces plan-root protection for that path.

    const record = recordOr404(ctx.store, req.sessionID);
    const worker = requireActiveWorker(record);

    const hostTmp = join(
      ctx.config.stateDir,
      "tmp",
      `write-${req.sessionID}-${randomUUID()}.tmp`,
    );
    try {
      mkdirSync(join(ctx.config.stateDir, "tmp"), {
        recursive: true,
        mode: 0o700,
      });
      // 0644: msb copy preserves the host mode with ROOT ownership in the
      // guest; 0600 would be unreadable to the non-root worker user
      // (Gate 5 finding — chmod by nobody on a root-owned file is EPERM).
      const rawContent = payload.content as string;
      // Gate 6 follow-up: guarantee a trailing newline so the B->C diff and
      // git apply never reject on a missing final newline (layers above were
      // observed stripping it).
      const content = rawContent.endsWith("\n")
        ? rawContent
        : `${rawContent}\n`;
      writeFileSync(hostTmp, content, { mode: 0o644 });
      // chmod, not the create mode: the broker's umask (systemd UMask=0077)
      // masks 0644 down to 0600, which becomes root-owned 0600 in the guest
      // and unreadable by the non-root worker user (Gate 5 live finding).
      chmodSync(hostTmp, 0o644);
      await publishWorkerFile(ctx, worker, hostTmp, targetPath, "write");
      return { path: payload.path };
    } finally {
      rmSync(hostTmp, { force: true });
    }
  };
}

// ---------------------------------------------------------------------------
// Copy tool (S15): worker file <-> allowlisted host file
// ---------------------------------------------------------------------------

export function buildCopyOutInfoOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as {
      workerPath?: unknown;
      hostTarget?: unknown;
    };
    assertSandboxPath(payload.workerPath, ctx.config.resource.pathMaxBytes);
    const target = assertExternalCopyTarget(
      payload.hostTarget,
      ctx.config.externalCopyTargets,
    );
    const record = recordOr404(ctx.store, req.sessionID);
    const worker = requireActiveWorker(record);
    const result = await ctx.adapter.exec(
      worker,
      ["cat", "--", payload.workerPath as string],
      {
        cwd: "/work",
        timeoutMs: 30_000,
      },
    );
    if (result.status !== 0) {
      throw new MsbError(
        `copyOutInfo failed in worker (status ${result.status}): ${result.stderr.trim()}`,
      );
    }
    const lines = result.stdout.split("\n");
    const totalLines = countCopyLines(result.stdout);
    assertCopyOutReviewLimit(
      target,
      totalLines,
      ctx.config.resource.maxApplyDiffLines,
    );
    const preview =
      !isSourceCodeTarget(target) && totalLines > 400
        ? `${lines.slice(0, 400).join("\n")}\n(... truncated: ${totalLines} total lines)`
        : result.stdout;
    return { target, totalLines, preview };
  };
}

export function buildCopyOutOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as {
      workerPath?: unknown;
      hostTarget?: unknown;
      confirm?: unknown;
    };
    if (payload.confirm !== "COPY") {
      throw new ValidationError('copyOut requires confirm: "COPY"');
    }
    assertSandboxPath(payload.workerPath, ctx.config.resource.pathMaxBytes);
    const canonicalTarget = assertExternalCopyTarget(
      payload.hostTarget,
      ctx.config.externalCopyTargets,
    );
    const record = recordOr404(ctx.store, req.sessionID);
    const worker = requireActiveWorker(record);

    const hostTmp = join(
      ctx.config.stateDir,
      "tmp",
      `copy-${req.sessionID}-${randomUUID()}.tmp`,
    );
    try {
      mkdirSync(join(ctx.config.stateDir, "tmp"), {
        recursive: true,
        mode: 0o700,
      });
      // copyOut throws MsbError on failure (msb.ts) — the host target is
      // never written partially.
      // msb needs an absolute endpoint; workerPath is validated relative.
      const workerAbs = (payload.workerPath as string).startsWith("/")
        ? (payload.workerPath as string)
        : `/work/${payload.workerPath as string}`;
      await ctx.adapter.copyOut(worker, workerAbs, hostTmp);
      // Recheck the bytes actually copied before creating a backup or touching the host target.
      const copiedContent = readFileSync(hostTmp, "utf8");
      assertCopyOutReviewLimit(
        canonicalTarget,
        countCopyLines(copiedContent),
        ctx.config.resource.maxApplyDiffLines,
      );
      // Gate 6: keep a recoverable backup of the host target before overwriting
      // it (copy_out is a whole-file host write; a bad copy must be restorable).
      if (existsSync(canonicalTarget)) {
        copyFileSync(canonicalTarget, `${canonicalTarget}.bak`);
      }
      // Atomic publish: rename into place, then fix the mode. The host umask
      // (systemd UMask=0077) masks 0644 down to 0600, so chmod explicitly.
      renameSync(hostTmp, canonicalTarget);
      chmodSync(canonicalTarget, 0o644);
      return { target: canonicalTarget, copied: true };
    } finally {
      rmSync(hostTmp, { force: true });
    }
  };
}

export function buildCopyInInfoOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as {
      hostSource?: unknown;
      workerPath?: unknown;
    };
    const canonicalSource = assertExternalCopyTarget(
      payload.hostSource,
      ctx.config.externalCopyTargets,
    );
    assertSandboxPath(payload.workerPath, ctx.config.resource.pathMaxBytes);
    let st: Stats;
    try {
      // The allowlist names a file, not the target of a link at that place.
      st = lstatSync(canonicalSource);
    } catch {
      throw new ValidationError("copy source does not exist on the host");
    }
    if (st.isSymbolicLink()) throw new ValidationError("copy source must not be a link");
    if (!st.isFile()) {
      throw new ValidationError("copy source must be a regular file");
    }
    return { source: canonicalSource, bytes: st.size };
  };
}

export function buildCopyInOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as {
      hostSource?: unknown;
      workerPath?: unknown;
      confirm?: unknown;
    };
    if (payload.confirm !== "COPY") {
      throw new ValidationError('copyIn requires confirm: "COPY"');
    }
    const canonicalSource = assertExternalCopyTarget(
      payload.hostSource,
      ctx.config.externalCopyTargets,
    );
    assertSandboxPath(payload.workerPath, ctx.config.resource.pathMaxBytes);
    const record = recordOr404(ctx.store, req.sessionID);
    const worker = requireActiveWorker(record);

    const source = lstatSync(canonicalSource, { throwIfNoEntry: false });
    if (source?.isSymbolicLink()) throw new ValidationError("copy source must not be a link");
    if (!source?.isFile()) {
      throw new ValidationError("copy source must be an existing regular file");
    }

    const hostTmp = join(
      ctx.config.stateDir,
      "tmp",
      `copy-${req.sessionID}-${randomUUID()}.tmp`,
    );
    try {
      mkdirSync(join(ctx.config.stateDir, "tmp"), {
        recursive: true,
        mode: 0o700,
      });
      // Copy through a broker temp: the guest file keeps the host mode, and the
      // worker user cannot read a root-owned 0600 file. The source stays as is.
      await copyFile(canonicalSource, hostTmp);
      chmodSync(hostTmp, 0o644);
      await publishWorkerFile(
        ctx,
        worker,
        hostTmp,
        payload.workerPath as string,
        "copy",
        (source.mode & 0o100) !== 0 ? "755" : "644",
      );
      return { path: payload.workerPath };
    } finally {
      rmSync(hostTmp, { force: true });
    }
  };
}

/**
 * Put a host temp file (mode 0644) at a worker path, owned by the worker user.
 * An existing regular target keeps its mode; a new one gets `newFileMode`. The
 * replacement is an atomic rename, so a failure leaves the target unchanged.
 */
async function publishWorkerFile(
  ctx: OpContext,
  worker: string,
  hostTmp: string,
  targetPath: string,
  kind: "write" | "copy",
  newFileMode = "644",
): Promise<void> {
  const what = kind === "write" ? "writeFile" : "copyIn";
  const workerTmp = `/work/.broker-tmp/${kind}-${randomUUID()}.tmp`;
  let stageTmp: string | null = null;
  try {
    // mkdir the worker tmp dir BEFORE the copy (copy of a missing parent
    // fails with ENOENT — Gate 5 finding); argv vectors, no shell.
    await execOrThrow(ctx, worker, ["mkdir", "-p", workerDirOf(workerTmp)], `${what} mkdir`);
    // Read the target's mode BEFORE replacing it: the replacement must keep
    // it (an executable script must stay executable).
    const targetMode = await existingTargetMode(ctx, worker, targetPath, what);
    await ctx.adapter.copyIn(worker, hostTmp, workerTmp);
    const targetDir = workerDirOf(targetPath);
    await execOrThrow(ctx, worker, ["mkdir", "-p", "--", targetDir], `${what} target mkdir`);
    // The copied-in temp is root-owned, so the worker user cannot chmod it.
    // Stage a worker-owned copy beside the target (same filesystem, so the
    // final mv stays an atomic rename), set its mode, then replace.
    stageTmp = `${targetDir}/.broker-${kind}-${randomUUID()}.tmp`;
    await execOrThrow(ctx, worker, ["cp", "--", workerTmp, stageTmp], `${what} stage`);
    await execOrThrow(
      ctx,
      worker,
      ["chmod", targetMode ?? newFileMode, "--", stageTmp],
      `${what} chmod`,
    );
    await execOrThrow(ctx, worker, ["mv", "-f", "--", stageTmp, targetPath], what);
    stageTmp = null;
  } finally {
    // Best-effort worker cleanup; a failure here must not mask the result.
    const leftovers = stageTmp ? [workerTmp, stageTmp] : [workerTmp];
    await ctx.adapter
      .exec(worker, ["rm", "-f", "--", ...leftovers], { timeoutMs: 30_000 })
      .catch(() => undefined);
  }
}

/** Run a worker command; any non-zero status fails closed with its stderr. */
async function execOrThrow(
  ctx: OpContext,
  worker: string,
  argv: string[],
  what: string,
): Promise<void> {
  const res = await ctx.adapter.exec(worker, argv, { timeoutMs: 30_000 });
  if (res.status !== 0) {
    throw new MsbError(`${what} failed in worker (status ${res.status}): ${res.stderr.trim()}`);
  }
}

/**
 * Octal mode of an existing regular-file target, or null when the target
 * does not exist. A non-regular target (directory, device) is refused, and a
 * target that exists but cannot be inspected fails closed.
 */
async function existingTargetMode(
  ctx: OpContext,
  worker: string,
  path: string,
  what: string,
): Promise<string | null> {
  const stat = await ctx.adapter.exec(
    worker,
    ["stat", "-L", "-c", "%a:%F", "--", path],
    { timeoutMs: 30_000 },
  );
  if (stat.status === 0) {
    const m = /^([0-7]{3,4}):(regular file|regular empty file)\s*$/.exec(stat.stdout);
    if (!m) throw new ValidationError(`${what} target is not a regular file: ${path}`);
    return m[1]!;
  }
  const exists = await ctx.adapter.exec(worker, ["test", "-e", path], { timeoutMs: 30_000 });
  if (exists.status === 0) {
    throw new MsbError(
      `${what} could not read the existing mode of ${path}: ${stat.stderr.trim()}`,
    );
  }
  return null;
}

function workerDirOf(filePath: string): string {
  const idx = filePath.lastIndexOf("/");
  return idx > 0 ? filePath.slice(0, idx) : "/work";
}

export function buildApplyOp(ctx: OpContext): OpHandler {
  return async (req) => {
    // applyPatch has no path fields in its validated payload today. Inspect only
    // any path metadata present on the raw request; never parse patch text to
    // discover paths. A patch that reaches a plan root through content is still
    // refused at install, which remains the authoritative gate.
    const rawPayload = req.payload as Record<string, unknown> | undefined;
    if (rawPayload?.path !== undefined) {
      assertSandboxPath(rawPayload.path, ctx.config.resource.pathMaxBytes);
      refusePlanRootMutation(ctx, rawPayload.path as string);
    }
    if (rawPayload?.paths !== undefined) {
      if (!Array.isArray(rawPayload.paths)) throw new ValidationError("paths must be an array");
      for (const path of rawPayload.paths) {
        assertSandboxPath(path, ctx.config.resource.pathMaxBytes);
        refusePlanRootMutation(ctx, path as string);
      }
    }
    const payload = payloadOf(req) as { patch?: unknown };
    assertContent(payload.patch, ctx.config.resource.patchMaxBytes);
    const record = recordOr404(ctx.store, req.sessionID);
    const worker = requireActiveWorker(record);

    const hostTmp = join(
      ctx.config.stateDir,
      "tmp",
      `patch-${req.sessionID}-${randomUUID()}.patch`,
    );
    const workerTmp = `/work/.broker-tmp/apply-${randomUUID()}.patch`;
    try {
      // 0644: readable by the non-root worker user (Gate 5 finding).
      // Trailing-newline guarantee: the transport strips the final \n and
      // git apply rejects patches whose last line lacks it (live finding).
      const patchContent = (payload.patch as string).endsWith("\n")
        ? (payload.patch as string)
        : `${payload.patch as string}\n`;
      writeFileSync(hostTmp, patchContent, { mode: 0o644 });
      // chmod, not the create mode: see buildWriteFileOp — umask masking.
      chmodSync(hostTmp, 0o644);
      const mkdirRes = await ctx.adapter.exec(
        worker,
        ["mkdir", "-p", workerDirOf(workerTmp)],
        { timeoutMs: 30_000 },
      );
      if (mkdirRes.status !== 0) {
        throw new MsbError(
          `applyPatch mkdir failed in worker (status ${mkdirRes.status}): ${mkdirRes.stderr.trim()}`,
        );
      }
      await ctx.adapter.copyIn(worker, hostTmp, workerTmp);
      // §19.6: `git apply --check` before applying, inside the worker repo.
      const check = await ctx.adapter.exec(
        worker,
        ["git", "apply", "--check", workerTmp],
        {
          cwd: "/work",
          timeoutMs: 60_000,
        },
      );
      if (check.status !== 0) {
        throw new MsbError(
          `patch does not apply cleanly: ${check.stderr.trim()}. Check unified-diff hunk line counts and include at least one unchanged context line in each changed-line hunk; an end-of-file append-only hunk is valid. Include a final newline.`,
        );
      }
      const applied = await ctx.adapter.exec(
        worker,
        ["git", "apply", workerTmp],
        {
          cwd: "/work",
          timeoutMs: 60_000,
        },
      );
      if (applied.status !== 0) {
        throw new MsbError(`patch apply failed: ${applied.stderr.trim()}`);
      }
      return { ok: true };
    } finally {
      rmSync(hostTmp, { force: true });
    }
  };
}

export function buildListDirOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as { path?: unknown };
    assertSandboxPath(payload.path, ctx.config.resource.pathMaxBytes);
    const record = recordOr404(ctx.store, req.sessionID);
    const worker = requireActiveWorker(record);
    const result = await ctx.adapter.exec(
      worker,
      ["ls", "-la", "--", payload.path as string],
      {
        timeoutMs: 30_000,
      },
    );
    // A failed listing must not look like an empty directory.
    if (result.status !== 0) {
      throw new MsbError(
        `listDir failed in worker (status ${result.status}): ${result.stderr.trim()}`,
      );
    }
    return { listing: result.stdout };
  };
}

export function buildGrepOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as { query?: unknown; path?: unknown };
    assertGrepQuery(payload.query, ctx.config.resource.grepQueryMaxBytes);
    assertSandboxPath(payload.path, ctx.config.resource.pathMaxBytes);
    const record = recordOr404(ctx.store, req.sessionID);
    const worker = requireActiveWorker(record);
    // `grep -e <query>` keeps the pattern out of any shell/glob interpretation.
    const result = await ctx.adapter.exec(
      worker,
      [
        "grep",
        "-rn",
        "--exclude-dir=.git",
        "-e",
        grepAlternation(payload.query as string),
        payload.path as string,
      ],
      { timeoutMs: 60_000 },
    );
    return { matches: result.stdout, stderr: result.stderr, exitCode: result.status, timedOut: result.timedOut };
  };
}

/**
 * Bounded line cap for the in-prompt apply-approval preview TEXT. It bounds
 * only the prompt; the complete B->C diff is always written in full to the
 * plain apply-preview artifact (writeApplyPreviewFiles), which is what the
 * reviewer inspects. Distinct from resource.maxApplyDiffLines, which bounds
 * source-code sandbox_copy_out review, not applies.
 */
export const APPLY_PREVIEW_MAX_LINES = 400;

export interface ApplyPreview {
  files: number;
  addedLines: number;
  removedLines: number;
  totalLines: number;
  preview: string;
  previewTruncated: boolean;
}

/**
 * Bounded, reviewable summary of a unified diff for the apply-approval
 * boundary. Exact file/added/removed counts are always returned; only the
 * preview text is capped, with an explicit truncation marker so approval is
 * never made against a UI-truncated unbounded payload.
 */
export function buildApplyPreview(diff: string): ApplyPreview {
  const lines = diff.length === 0 ? [] : diff.split("\n");
  let files = 0;
  let addedLines = 0;
  let removedLines = 0;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) files += 1;
    else if (line.startsWith("+") && !line.startsWith("+++")) addedLines += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) removedLines += 1;
  }
  const totalLines = lines.length;
  const previewTruncated = totalLines > APPLY_PREVIEW_MAX_LINES;
  const shown = previewTruncated ? lines.slice(0, APPLY_PREVIEW_MAX_LINES) : lines;
  const preview = previewTruncated
    ? `${shown.join("\n")}\n(... preview truncated: showing ${APPLY_PREVIEW_MAX_LINES} of ${totalLines} lines; see previewFile for the full diff)`
    : shown.join("\n");
  return { files, addedLines, removedLines, totalLines, preview, previewTruncated };
}

export interface ApplyPreviewFiles {
  /** Plain, escape-free unified diff (stable path for editors). */
  plain: string;
  /** ANSI-coloured variant of the same diff for terminal reading. */
  ansi: string;
}

/**
 * Atomic host-side write: temp file in the same directory, then rename, so a
 * reader never observes a partial artifact. 0600 file (umask-independent via
 * chmod) mirroring the patches/<sessionID>.patch precedent.
 */
export function writeFileAtomic(target: string, content: string): void {
  const tmp = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, content, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * R4: write the two apply-preview artifacts for a session under
 * <stateDir>/apply-preview/ (outside any worktree, so never tracked). Content
 * is written RAW, not redacted: it is the human's own pending diff and
 * redaction would corrupt the artifact they must inspect, matching the
 * patches/<sessionID>.patch precedent. 0700 directory, 0600 files.
 */
export function writeApplyPreviewFiles(
  stateDir: string,
  sessionID: string,
  diff: string,
): ApplyPreviewFiles {
  mkdirSync(join(stateDir, "apply-preview"), { recursive: true, mode: 0o700 });
  const plain = applyPreviewPathFor(stateDir, sessionID);
  const ansi = applyPreviewAnsiPathFor(stateDir, sessionID);
  writeFileAtomic(plain, diff);
  writeFileAtomic(ansi, coloriseDiff(diff));
  return { plain, ansi };
}

/**
 * Fail-closed approval invariant (§19): approval must never be blind. Before an
 * apply may proceed, the COMPLETE B->C diff must exist at the stable plain
 * apply-preview path. This re-writes the artifacts (idempotent with
 * buildDiffOp), then verifies the on-disk plain bytes equal the complete diff.
 * Only a write/verify failure — the condition that actually makes approval
 * blind — refuses; the diff's size is never a reason to refuse.
 */
export function ensureCompleteApplyPreview(
  stateDir: string,
  sessionID: string,
  completeDiff: string,
): ApplyPreviewFiles {
  try {
    const files = writeApplyPreviewFiles(stateDir, sessionID, completeDiff);
    const onDisk = readFileSync(files.plain, "utf8");
    if (onDisk !== completeDiff) {
      throw new Error("plain preview artifact does not match the complete B->C diff");
    }
    return files;
  } catch (err) {
    throw new StateError(
      `apply-preview artifact unavailable: ${trimErr(err instanceof Error ? err.message : String(err))}; ` +
        "refusing to apply without a complete preview (result retained)",
    );
  }
}

export function buildDiffOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as { mode?: unknown };
    const mode = payload.mode ?? "active";
    if (mode !== "active" && mode !== "retained")
      throw new ValidationError("diff mode must be active or retained");
    const record = recordOr404(ctx.store, req.sessionID);
    if (mode === "retained") return buildRetainedDiff(ctx, record);
    // F1: active mode is only legal with a live worker. A released result has
    // no active diff, and a stranded session without a durable result fails
    // closed here instead of being accidentally re-created by an inspection.
    const liveWorker =
      !!record.workerName &&
      record.workerState !== "DESTROYED" &&
      record.workerState !== "FAILED";
    if (!liveWorker) {
      throw new StateError(
        `cannot read the active diff for session ${req.sessionID}: no live worker. ` +
          (record.resultRef
            ? "The result is retained; inspect it in retained mode."
            : "Stranded session without a valid durable result: failing closed."),
      );
    }
    const worker = requireActiveWorker(record);
    const ref = record.baselineRef ?? baselineRef(record.sessionID);
    const tmpIndex = `/work/.broker-tmp/diff-${randomUUID()}.index`;
    const diffEnv = {
      GIT_INDEX_FILE: tmpIndex,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.directory",
      GIT_CONFIG_VALUE_0: "/work",
    };
    const runDiffGit = (argv: string[]) =>
      ctx.adapter.exec(worker, argv, {
        cwd: "/work",
        timeoutMs: 60_000,
        maxOutputBytes: GIT_OUTPUT_MAX_BYTES,
        env: diffEnv,
      });
    // The spawn boundary reports byte truncation directly (Tier 4 item 56):
    // exactly-at-cap is NOT truncated, and a complete non-ASCII payload is
    // never falsely refused on a UTF-16-length vs UTF-8-byte mismatch.
    const assertCompleteOutput = (label: string, result: SpawnResult) => {
      if (result.outputTruncated === true) {
        throw new ValidationError(
          `diff refused: ${label} output exceeds ${GIT_OUTPUT_MAX_BYTES} bytes`,
        );
      }
    };
    // `compare` is a DERIVED concatenation of already-complete diffs, not one
    // spawn output: bound the accumulation itself (over-cap is truncated).
    const assertDerivedWithinCap = (label: string, output: string) => {
      if (Buffer.byteLength(output, "utf8") > GIT_OUTPUT_MAX_BYTES) {
        throw new ValidationError(
          `diff refused: ${label} output exceeds ${GIT_OUTPUT_MAX_BYTES} bytes`,
        );
      }
    };
    const stagingDir = await ctx.adapter.exec(
      worker,
      ["mkdir", "-p", "/work/.broker-tmp"],
      { cwd: "/work", timeoutMs: 30_000 },
    );
    if (stagingDir.status !== 0) {
      throw new MsbError(`diff staging directory failed: ${trimErr(stagingDir.stderr)}`);
    }
    try {
      const seeded = await runDiffGit(["git", "read-tree", ref]);
      if (seeded.status !== 0) {
        throw new MsbError(`diff baseline staging failed: ${trimErr(seeded.stderr)}`);
      }
      const staged = await runDiffGit([
        "git",
        "add",
        "-A",
        "--",
        ".",
        ...RESULT_EXCLUDE_PATHS,
      ]);
      if (staged.status !== 0) {
        throw new MsbError(`diff working-tree staging failed: ${trimErr(staged.stderr)}`);
      }
      const diffPathspecs = ["--", ".", ...RESULT_EXCLUDE_PATHS];
      const stat = await runDiffGit([
        "git",
        "diff",
        "--cached",
        "--stat",
        ref,
        ...diffPathspecs,
      ]);
      assertCompleteOutput("stat", stat);
      const diff = await runDiffGit([
        "git",
        "diff",
        "--cached",
        "--no-ext-diff",
        "--no-textconv",
        ref,
        ...diffPathspecs,
      ]);
      assertCompleteOutput("diff", diff);
      // Gate 6 follow-up: for whole-file temps (added paths ending in ".new"),
      // also report the diff against the sibling original (or a
      // .broker-tmp/ref-<added> delivery reference) so the approval prompt
      // shows the real change instead of the full new file.
      let compare = "";
      const nameStatus = await runDiffGit([
        "git",
        "diff",
        "--cached",
        "--name-status",
        ref,
        ...diffPathspecs,
      ]);
      assertCompleteOutput("name-status", nameStatus);
      for (const line of nameStatus.stdout.split("\n")) {
        const m = /^A[\t ]+(.+)$/.exec(line.trim());
        if (!m) continue;
        const added = m[1]!;
        if (!added.endsWith(".new")) continue;
        const candidates = [added.slice(0, -4), `.broker-tmp/ref-${added}`];
        for (const cand of candidates) {
          // Gate 6 finding: git diff --no-index treats a MISSING path as
          // empty and exits 1, so a non-existent sibling would be accepted
          // as a full-file diff and shadow the ref. Probe existence first.
          const exists = await ctx.adapter.exec(worker, ["test", "-e", cand], {
            cwd: "/work",
            timeoutMs: 30_000,
          });
          if (exists.status !== 0) continue;
          const cmp = await ctx.adapter.exec(
            worker,
            ["git", "diff", "--no-ext-diff", "--no-textconv", "--no-index", "--", cand, added],
            {
              cwd: "/work",
              timeoutMs: 60_000,
              maxOutputBytes: GIT_OUTPUT_MAX_BYTES,
            },
          );
          assertCompleteOutput("compare", cmp);
          // exit 0 = identical, 1 = differences; anything else skips.
          if (cmp.status !== 0 && cmp.status !== 1) continue;
          compare += cmp.stdout + "\n";
          break;
        }
      }
      const changedPathResult = await runDiffGit([
        "git",
        "diff",
        "--cached",
        "--name-only",
        "--no-renames",
        "-z",
        ref,
        ...diffPathspecs,
      ]);
      assertCompleteOutput("changed-paths", changedPathResult);
      const parsedChangedPaths =
        changedPathResult.status === 0
          ? parseNulDelimitedPaths(changedPathResult.stdout)
          : { paths: [], complete: false };
      assertDerivedWithinCap("compare", compare);
      const applyPreviewDiff = compare.trim().length > 0 ? compare : diff.stdout;
      const applyPreviewFiles = writeApplyPreviewFiles(
        ctx.config.stateDir,
        req.sessionID,
        applyPreviewDiff,
      );
      return {
        stat: stat.stdout,
        diff: diff.stdout,
        compare,
        applyPreview: buildApplyPreview(applyPreviewDiff),
        applyPreviewFiles,
        changedPaths: parsedChangedPaths.paths,
        changedPathsComplete:
          changedPathResult.status === 0 && parsedChangedPaths.complete,
        exitCode: diff.status,
      };
    } finally {
      await ctx.adapter.exec(worker, ["rm", "-f", "--", tmpIndex], {
        cwd: "/work",
        timeoutMs: 30_000,
      });
    }
  };
}

// ---------------------------------------------------------------------------
// Result boundary (§15, §18-§20)
// ---------------------------------------------------------------------------

/**
 * The ONE per-session lifecycle claim (T10 / D4).
 *
 * Every operation that mutates or uses a session's worker, creates it, mutates
 * its result, or releases it runs under this claim. Keyed on the store so that
 * the `{ ...ctx }` copies the server and the tests make all see one set.
 *
 * The claim is NON-BLOCKING: a second operation is refused with a typed
 * StateError instead of queueing behind the first (the client re-reads the
 * record and retries; the reaper skips quietly). It is acquired before any
 * freshness probe, status read or export decision and held through the adapter
 * call, the stop/remove, the state write and the cleanup.
 *
 * Internal helpers that are already called under a claim must NOT take it
 * again: reentrancy is explicit in the call graph (the release helpers take a
 * `claim` argument) and never implicit in the map.
 */
type LifecycleClaimKind = "finish" | "mutation" | "read" | "create" | "release";

interface LifecycleClaim {
  token: symbol;
  kind: LifecycleClaimKind;
}

const lifecycleClaims = new WeakMap<object, Map<string, LifecycleClaim>>();

function lifecycleClaimMap(ctx: OpContext): Map<string, LifecycleClaim> {
  let claims = lifecycleClaims.get(ctx.store);
  if (!claims) lifecycleClaims.set(ctx.store, (claims = new Map()));
  return claims;
}

/** The kind of operation currently owning this sandbox session, if any. */
export function lifecycleClaimKind(
  ctx: Pick<OpContext, "store">,
  sessionID: string,
): LifecycleClaimKind | undefined {
  return lifecycleClaims.get(ctx.store)?.get(sessionID)?.kind;
}

/**
 * True while any lifecycle operation (finish, worker mutation or read, or a
 * release) of this session is in flight. A finish blocks for the evidence
 * runners' timeouts, and the reaper's skip checks (idle age, no resultRef) stay
 * true for all of it: without this, a second sweep runs the finish again, or a
 * release tears the worker down under a running runner or a client write.
 */
export function isFinishing(ctx: Pick<OpContext, "store">, sessionID: string): boolean {
  return lifecycleClaims.get(ctx.store)?.has(sessionID) === true;
}

/** Alias with the name the new call sites use: the same single claim. */
export const isLifecycleClaimed = isFinishing;

/**
 * The lifecycle claim each PUBLIC sandbox operation takes at dispatch (D4).
 * Operations that already own the claim internally (finish/apply/keep/discard/
 * destroy) are deliberately absent: reentrancy is never implicit.
 */
const SANDBOX_OPERATION_CLAIMS: Partial<Record<Operation, LifecycleClaimKind>> = {
  exec: "mutation",
  writeFile: "mutation",
  applyPatch: "mutation",
  copyIn: "mutation",
  copyOut: "mutation",
  readFile: "read",
  listDir: "read",
  grep: "read",
  diff: "read",
  copyInInfo: "read",
  copyOutInfo: "read",
};

/** The claim a public operation must take, or undefined when it owns it itself. */
export function sandboxLifecycleKindForOperation(
  operation: Operation,
): LifecycleClaimKind | undefined {
  return SANDBOX_OPERATION_CLAIMS[operation];
}

/** Acquire the claim synchronously, or refuse (never queue behind the owner). */
function acquireLifecycleClaim(
  ctx: OpContext,
  sessionID: string,
  kind: LifecycleClaimKind,
): LifecycleClaim {
  const claims = lifecycleClaimMap(ctx);
  const existing = claims.get(sessionID);
  if (existing) {
    throw new StateError(
      `another sandbox lifecycle operation (${existing.kind}) is already in flight for this session; retry after it finishes`,
    );
  }
  const claim: LifecycleClaim = { token: Symbol(sessionID), kind };
  claims.set(sessionID, claim);
  return claim;
}

/** Release only the claim this caller owns: a newer claim is never dropped. */
function releaseLifecycleClaim(
  ctx: Pick<OpContext, "store">,
  sessionID: string,
  claim: LifecycleClaim,
): void {
  const claims = lifecycleClaims.get(ctx.store);
  if (claims?.get(sessionID)?.token === claim.token) claims.delete(sessionID);
}

/** The finish deadline: the runners' timeouts plus a grace period. */
export function finishGuardDeadlineMs(ctx: Pick<OpContext, "config">): number {
  const config = (ctx.config ?? {}) as {
    testRunners?: { timeoutMs: number }[];
    finishGuardGraceMs?: number;
  };
  return (
    (config.testRunners ?? []).reduce((total, runner) => total + runner.timeoutMs, 0) +
    (config.finishGuardGraceMs ?? 300_000)
  );
}

/**
 * Run one lifecycle operation exclusively. The claim is acquired before the
 * first await and released when the operation SETTLES - never by the deadline
 * wrapper alone: a callback that outlives its caller's deadline keeps ownership
 * until it actually finishes, so a late settle can neither run concurrently
 * with a newer operation nor drop a newer claim.
 *
 * With a `deadlineMs`, the caller stops waiting at the deadline (the configured
 * adapter timeouts are preserved) but ownership survives until settlement.
 */
export async function withLifecycleClaim<T>(
  ctx: OpContext,
  sessionID: string,
  kind: LifecycleClaimKind,
  fn: () => Promise<T>,
  opts: { deadlineMs?: number } = {},
): Promise<T> {
  const claim = acquireLifecycleClaim(ctx, sessionID, kind);
  const settled = Promise.resolve()
    .then(fn)
    .then(
      (value) => {
        releaseLifecycleClaim(ctx, sessionID, claim);
        return value;
      },
      (err) => {
        releaseLifecycleClaim(ctx, sessionID, claim);
        throw err;
      },
    );
  if (opts.deadlineMs === undefined) return settled;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      settled,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new StateError(
                "the result export exceeded its deadline; the guard was released",
              ),
            ),
          opts.deadlineMs as number,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Run one finish of a session exclusively. A finish already in flight is
 * refused (never queued behind: the caller re-reads the session afterwards), so
 * the evidence runners can never run twice at once. It is the "finish" flavour
 * of the single lifecycle claim (D4): separate from the server's per-session
 * operation lock on purpose, because the reaper does not take that lock.
 *
 * A finish whose promise never settles (the adapter kills a runner at its
 * timeout, so this means the exec call itself hung) loses the caller at its
 * deadline - the configured runners' timeouts plus a grace period - but keeps
 * ownership until the callback actually settles. The claim is an identity
 * token, so a late settle cannot release a newer claim.
 */
export async function withFinishGuard<T>(ctx: OpContext, sessionID: string, fn: () => Promise<T>): Promise<T> {
  return withLifecycleClaim(ctx, sessionID, "finish", fn, {
    deadlineMs: finishGuardDeadlineMs(ctx),
  });
}

export function buildPrepareResultOp(ctx: OpContext): OpHandler {
  return async (req) => {
    payloadOf(req);
    let record = recordOr404(ctx.store, req.sessionID);
    if (record.state !== "SANDBOX_ACTIVE" && record.state !== "RESULT_READY") {
      throw new StateError(`cannot prepare result from state ${record.state}`);
    }
    // Always re-export: runPrepare commits only new changes, so a retained
    // result after a failed apply is refreshed, not frozen (Gate 6 finding).
    return withFinishGuard(ctx, req.sessionID, async () => {
      assertNotChainPending(record);
      // A finish releases its worker once the result is host-side (T5). A
      // re-finish of that RESULT_READY record has no worker to export from and
      // nothing new to export: the result ref is the durable copy. Return it
      // unchanged - no adapter call, and `imported: false` because this call
      // imported nothing. Without a result ref there is nothing to return, so
      // runPrepare must fail closed.
      const hasLiveWorker =
        !!record.workerName &&
        record.workerState !== "DESTROYED" &&
        record.workerState !== "FAILED";
      // A sweep can have exported a chain session without registering its stage: only a registered one is "done".
      if (record.state === "RESULT_READY" && record.resultRef && !hasLiveWorker) {
        if (record.chain) await assertStageRegistered(ctx, record, record.resultRef);
        return { resultRef: record.resultRef, state: record.state, imported: false };
      }
      // A record with no live worker cannot export: surface the canonical
      // no-worker refusal before the baseline pin (the same fail-closed path
      // runPrepare would take), never a baseline refusal for an export that
      // could not happen anyway.
      requireActiveWorker(record);
      // Pin the export baseline BEFORE the export at EVERY re-exporting state
      // (T5): a refusal then creates no result ref and leaves the worker and
      // record untouched, instead of publishing a ref that can never be paired.
      const resultBaseline = await exportBaselineCommit(ctx, req.sessionID);
      const ref = await runPrepare(ctx, req.sessionID);
      if (record.state === "SANDBOX_ACTIVE") {
        // The exported pair is fixed in the SAME write as the fresh ref. The
        // finish claim means no competing write can move the baseline between
        // the export and this record update.
        record = ctx.store.transition(
          req.sessionID,
          "SANDBOX_ACTIVE",
          "RESULT_READY",
          { resultRef: ref, resultBaseline },
        );
      } else {
        // A RESULT_READY record with a live worker re-exports in place (T5):
        // persist the same pinned pair through a plain touch, mirroring the
        // removeWorkerVerified RESULT_READY path.
        record = ctx.store.touch(req.sessionID, { resultRef: ref, resultBaseline });
      }
      // The result is host-side now (ref + bundle), so the transient worker has
      // nothing left to give: release it immediately instead of holding a pool
      // slot until the idle sweep. State and resultRef stay so
      // apply/preview/retain/discard still work; the sweep is the safety net
      // for a failed removal.
      await releaseResultWorker(
        ctx,
        req.sessionID,
        "prepareResult",
        "release_result_worker",
      );
      const current = ctx.store.get(req.sessionID) ?? record;
      return { resultRef: ref, state: current.state, imported: true };
    });
  };
}

/** The export of every path that is not the writer's finish or keep: the result only, never a chain stage. */
export function exportWithoutStage(ctx: OpContext, sessionID: string): Promise<string> {
  return runPrepare(ctx, sessionID, { registerStage: false });
}

/**
 * Worker-side bundle export + host-side import under the sandbox namespace.
 * Only the writer's explicit finish or keep registers a chain stage and collects
 * its test evidence; a stage never moves. `registerStage: false` (sweeps,
 * disconnect, pool pressure, the export before a removal, a discard) imports the
 * result only.
 */
export async function runPrepare(
  ctx: OpContext,
  sessionID: string,
  opts: { registerStage?: boolean } = {},
): Promise<string> {
  const record = recordOr404(ctx.store, sessionID);
  const worker = requireActiveWorker(record);
  const ref = resultRef(sessionID);
  // S18: the result of a registered stage never moves. An unchanged worker has nothing to export, and a changed one is
  // refused; the worker is only read, so a write that lands after this check stays in it as an ordinary edit.
  const pinned = await registeredStageCommit(ctx, record, ref);
  if (pinned) {
    if ((await workerWorktreeStatus(ctx, worker)) !== true || (await workerHeadCommit(ctx, worker)) !== pinned) throw stageMoved(record, pinned);
    if (opts.registerStage !== false) await collectStageTestEvidence(ctx, record, ref);
    return ref;
  }
  mkdirSync(join(ctx.config.stateDir, "bundles"), {
    recursive: true,
    mode: 0o700,
  });
  const hostBundle = bundlePathFor(ctx.config.stateDir, sessionID);
  const workerBundle = `/work/.broker-tmp/result-${sessionID}.bundle`;
  const stagingDir = await ctx.adapter.exec(
    worker,
    ["mkdir", "-p", "/work/.broker-tmp"],
    { cwd: "/work", timeoutMs: 30_000 },
  );
  if (stagingDir.status !== 0) {
    throw new MsbError(`result bundle staging directory failed: ${trimErr(stagingDir.stderr)}`);
  }

  // Worker side: stage the working tree (transfer artifacts excluded), commit
  // it when there is anything new, then publish result ref + bundle. Without
  // this commit HEAD stays at the baseline and the B->C delta is empty, so
  // apply always failed with "No valid patches in input" (Gate 6 finding).
  const add = await ctx.adapter.exec(
    worker,
    [
      "git",
      "add",
      "-A",
      "--",
      ".",
      ...RESULT_EXCLUDE_PATHS,
    ],
    {
      cwd: "/work",
      timeoutMs: 60_000,
      env: {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "safe.directory",
        GIT_CONFIG_VALUE_0: "/work",
      },
    },
  );
  if (add.status !== 0) {
    throw new MsbError(`result staging failed: ${trimErr(add.stderr)}`);
  }
  // Nothing staged -> nothing new to export; keeps re-finish idempotent.
  const staged = await ctx.adapter.exec(
    worker,
    ["git", "diff", "--cached", "--quiet"],
    {
      cwd: "/work",
      timeoutMs: 60_000,
      env: {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "safe.directory",
        GIT_CONFIG_VALUE_0: "/work",
      },
    },
  );
  if (staged.status !== 0) {
    const commit = await ctx.adapter.exec(
      worker,
      ["git", "commit", "-q", "-m", `opencode-sandbox result for ${sessionID}`],
      {
      cwd: "/work",
      timeoutMs: 60_000,
      env: {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "safe.directory",
        GIT_CONFIG_VALUE_0: "/work",
      },
    },
    );
    if (commit.status !== 0) {
      throw new MsbError(`result commit failed: ${trimErr(commit.stderr)}`);
    }
  }
  const updated = await ctx.adapter.exec(
    worker,
    ["git", "update-ref", ref, "HEAD"],
    {
      cwd: "/work",
      timeoutMs: 60_000,
      env: {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "safe.directory",
        GIT_CONFIG_VALUE_0: "/work",
      },
    },
  );
  if (updated.status !== 0) {
    throw new MsbError(`result ref staging failed: ${trimErr(updated.stderr)}`);
  }
  const bundle = await ctx.adapter.exec(
    worker,
    ["git", "bundle", "create", workerBundle, ref],
    {
      cwd: "/work",
      timeoutMs: 120_000,
      env: {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "safe.directory",
        GIT_CONFIG_VALUE_0: "/work",
      },
    },
  );
  if (bundle.status !== 0) {
    throw new MsbError(`result bundle creation failed: ${trimErr(bundle.stderr)}`);
  }
  await ctx.adapter.copyOut(worker, workerBundle, hostBundle);

  // Host side: verify + import under the sandbox result namespace.
  if (ctx.git.runnerMode !== "real") {
    // Import is gated; the bundle is retained in the state dir for Gate 6.
    return ref;
  }
  const verify = await ctx.git.spawn(["git", "bundle", "verify", hostBundle], {
    timeoutMs: 60_000,
  });
  if (verify.status !== 0) {
    throw new MsbError(
      `result bundle verification failed: ${verify.stderr.trim()}`,
    );
  }
  if (record.projectID === undefined)
    throw new StateError("project not in allowlist");
  const projectID: string = record.projectID;
  // D2/F2: publish the result only after ancestry verification, using an
  // expected-old-tip update. NEVER a force fetch into the durable ref: an
  // unrelated retained result is never overwritten, and a concurrent update
  // makes this fail closed instead of clobbering someone else's tip.
  const hostRepoDir = projectDirFor(ctx, projectID);
  const advertised = await ctx.git.spawn(["git", "ls-remote", hostBundle, ref], {
    cwd: hostRepoDir,
    timeoutMs: 60_000,
  });
  const advertisedTip = advertised.status === 0 ? (advertised.stdout.trim().split(/\s+/)[0] ?? "") : "";
  if (!/^[0-9a-f]{40}$/.test(advertisedTip)) {
    throw new MsbError(`result import failed: the bundle does not advertise ${ref}`);
  }
  const fetched = await ctx.git.spawn(
    ["git", "fetch", "--no-tags", "--no-write-fetch-head", hostBundle, ref],
    {
      cwd: hostRepoDir,
      timeoutMs: 120_000,
    },
  );
  if (fetched.status !== 0) {
    throw new MsbError(`result import failed: ${fetched.stderr.trim()}`);
  }
  const current = await ctx.git.spawn(
    ["git", "rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
    { cwd: hostRepoDir, timeoutMs: 30_000 },
  );
  const oldTip = current.status === 0 ? current.stdout.trim() : "";
  if (oldTip && oldTip !== advertisedTip) {
    const ancestor = await ctx.git.spawn(
      ["git", "merge-base", "--is-ancestor", oldTip, advertisedTip],
      { cwd: hostRepoDir, timeoutMs: 30_000 },
    );
    if (ancestor.status !== 0) {
      throw new StateError(
        `result import refused: ${ref} already points at ${oldTip}, which is not an ancestor of ${advertisedTip}; ` +
          "the retained history is unrelated and is never overwritten",
      );
    }
  }
  // Expected-old-tip update: "" means "must not exist yet".
  const published = await ctx.git.spawn(
    ["git", "update-ref", ref, advertisedTip, oldTip],
    { cwd: hostRepoDir, timeoutMs: 30_000 },
  );
  if (published.status !== 0) {
    throw new StateError(
      `result import refused: ${ref} changed while the result was published; retry`,
    );
  }
  // The result ref is now the durable copy on the host git side; the on-disk
  // transport bundle + temp index are redundant. Best effort: a GC failure
  // must never fail an already-successful import.
  await gcSessionArtifacts(ctx, sessionID, "prepareResult", { durable: true });
  if (opts.registerStage === false) return ref;
  await registerChainStage(ctx, record, ref);
  // D30: test evidence for the gate. Never blocks or alters the registration above (it swallows its own errors).
  await collectStageTestEvidence(ctx, record, ref);
  return ref;
}

export function buildApplyResultOp(ctx: OpContext): OpHandler {
  // D4: the whole apply (divergence, protected paths, preview, git apply and
  // the worker release) is one lifecycle operation: no reaper release, write,
  // exec or other apply can interleave with it.
  return async (req) =>
    withLifecycleClaim(ctx, req.sessionID, "release", () => applyResultOp(ctx, req));
}

/** The apply body; ALWAYS runs under the caller's lifecycle claim. */
async function applyResultOp(ctx: OpContext, req: BrokerRequestEnvelope): Promise<unknown> {
    const payload = payloadOf(req) as { confirm?: unknown };
    if (payload.confirm !== "APPLY") {
      throw new ValidationError('applyResult requires confirm: "APPLY"');
    }
    let record = recordOr404(ctx.store, req.sessionID);
    if (record.state !== "RESULT_READY") {
      throw new StateError(`cannot apply result from state ${record.state}`);
    }
    assertNotChainPending(record);
    assertStageNotRejected(ctx, record);
    // S20: a sweep can export a chain session that its writer did not finish; only the registered stage is applied.
    if (record.chain) await assertStageRegistered(ctx, record, record.resultRef ?? resultRef(req.sessionID));
    if (record.projectID === undefined)
      throw new StateError("project not in allowlist");
    const projectID: string = record.projectID;
    const project = findProject(ctx.config.projects, projectID);
    if (!project) throw new StateError("project not in allowlist");
    const resultRefName = record.resultRef ?? resultRef(req.sessionID);
    const baselineRefName = record.baselineRef ?? baselineRef(req.sessionID);

    record = ctx.store.transition(
      req.sessionID,
      "RESULT_READY",
      "APPLY_PENDING",
      {},
    );

    // Both pre-apply reads can throw, and a throw here leaves the record at
    // APPLY_PENDING: transition back to RESULT_READY with the error, exactly as
    // the divergence refusal below does, so the result stays inspectable. The
    // wrap covers BOTH calls, in the order they run below.
    const failBeforeApply = (err: unknown): never => {
      ctx.store.transition(req.sessionID, "APPLY_PENDING", "RESULT_READY", {
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    };
    let divergence: string[];
    let changed: string[];
    try {
      // §19.1 / S16: host must still match the baseline the worker was built
      // from. Q163 STRICT SCOPE: this path supplies no delta, so no untracked
      // host file is exempt and the comparison is exactly the pre-Q163 one. Only
      // the chained apply (staging-chain stageApply) scopes this check, passing
      // the stage's own pinned delta for that.
      divergence = await hostDivergence(ctx, req.sessionID, projectID, baselineRefName);
      // §19.2-5: inspect changed paths; reject protected/symlink/submodule.
      changed = await changedPathsBetween(
        ctx,
        projectID,
        baselineRefName,
        resultRefName,
      );
    } catch (err) {
      return failBeforeApply(err);
    }
    if (divergence.length > 0) {
      ctx.store.transition(req.sessionID, "APPLY_PENDING", "RESULT_READY", {
        error: `host diverged from baseline; result retained for reconciliation (${divergence.slice(0, 10).join(", ")})`,
      });
      throw new StateError(
        `host project diverged from baseline (S16). Automatic apply refused; result retained at ${resultRefName}. ` +
          `Reconcile manually or discard the result.`,
      );
    }

    // S7/S17 protections are evaluated first and retain their existing refusal.
    const rejectedProtected = checkProtectedPaths(changed, [
      ...ctx.config.protectedPaths,
      ...ctx.config.protectedSecurityFiles,
    ]);
    if (rejectedProtected.length > 0) {
      ctx.store.transition(req.sessionID, "APPLY_PENDING", "RESULT_READY", {
        error: `result touches protected paths: ${rejectedProtected.join(", ")}`,
      });
      throw new StateError(
        `result touches protected paths (S7/S17): ${rejectedProtected.join(", ")}`,
      );
    }

    // These planner-owned roots are protected only at apply time, when opted in.
    const rejectedPlanRoot = checkProtectedPaths(changed, planRootPatterns(ctx.config));
    if (rejectedPlanRoot.length > 0) {
      const error = `result touches plan-root paths (BROKER_PLAN_ROOT_PROTECTION): ${rejectedPlanRoot.join(", ")}`;
      ctx.store.transition(req.sessionID, "APPLY_PENDING", "RESULT_READY", { error });
      throw new StateError(error);
    }

    const rawChanges = await rawChangesBetween(
      ctx,
      projectID,
      baselineRefName,
      resultRefName,
    );
    const rejectedUnsafe = rawChanges
      .filter(
        (change) => change.kind === "symlink" || change.kind === "submodule",
      )
      .map((change) => `${change.kind}:${change.path}`);
    if (rejectedUnsafe.length > 0) {
      ctx.store.transition(req.sessionID, "APPLY_PENDING", "RESULT_READY", {
        error: `result contains unsafe symlink/submodule changes: ${rejectedUnsafe.join(", ")}`,
      });
      throw new StateError(
        `result contains unsafe symlink/submodule changes: ${rejectedUnsafe.join(", ")}`,
      );
    }

    // §19.6: dry-run check then apply; working-tree only (no index/branch).
    const patchFile = patchPathFor(ctx.config.stateDir, req.sessionID);
    const patch = await ctx.git.spawn(
      buildPatchArgv(baselineRefName, resultRefName),
      {
        cwd: project.path,
        timeoutMs: 60_000,
      },
    );
    if (patch.status !== 0) {
      ctx.store.transition(req.sessionID, "APPLY_PENDING", "RESULT_READY", {
        error: "diff generation failed",
      });
      throw new StateError("diff generation failed; result retained");
    }
    // The patch is held as text: bytes that are not UTF-8, or a cut output, would land as different content.
    if (patch.stdoutLossy === true || patch.outputTruncated === true) {
      const error = "the patch cannot be read without loss (not valid UTF-8, or too large)";
      ctx.store.transition(req.sessionID, "APPLY_PENDING", "RESULT_READY", { error });
      throw new StateError(`${error}; result retained`);
    }
    mkdirSync(join(ctx.config.stateDir, "patches"), {
      recursive: true,
      mode: 0o700,
    });
    writeFileSync(patchFile, patch.stdout, { mode: 0o600 });
    // Approval must never be blind (§19): the complete B->C diff must be on
    // disk at the stable plain apply-preview path before any mutation. Fail
    // closed only when the artifact cannot be written or does not match — never
    // on its size.
    let applyPreviewFiles: ApplyPreviewFiles;
    try {
      applyPreviewFiles = ensureCompleteApplyPreview(
        ctx.config.stateDir,
        req.sessionID,
        patch.stdout,
      );
    } catch (err) {
      ctx.store.transition(req.sessionID, "APPLY_PENDING", "RESULT_READY", {
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
    const check = await ctx.git.spawn(buildCheckArgv(patchFile), {
      cwd: project.path,
      timeoutMs: 60_000,
    });
    if (check.status !== 0) {
      ctx.store.transition(req.sessionID, "APPLY_PENDING", "RESULT_READY", {
        error: `git apply --check failed: ${check.stderr.trim()}`,
      });
      throw new StateError(
        `git apply --check failed (${check.stderr.trim()}); result retained`,
      );
    }
    // A rejection can land during the checks above. Read the decision again directly before the write.
    try {
      assertStageNotRejected(ctx, record);
    } catch (err) {
      return failBeforeApply(err);
    }
    const applied = await ctx.git.spawn(buildApplyPatchArgv(patchFile), {
      cwd: project.path,
      timeoutMs: 120_000,
    });
    if (applied.status !== 0) {
      const unchanged = await hostUnchangedAfterFailedApply(() =>
        ctx.git.spawn(buildCheckArgv(patchFile), { cwd: project.path, timeoutMs: 60_000 }),
      );
      const hostState = unchanged ? "host unchanged" : APPLY_PARTLY_WRITTEN;
      ctx.store.transition(req.sessionID, "APPLY_PENDING", "RESULT_READY", {
        error: `apply failed: ${applied.stderr.trim()}; ${hostState}`,
      });
      throw new StateError(`apply failed (${applied.stderr.trim()}); ${hostState}`);
    }
    record = ctx.store.transition(req.sessionID, "APPLY_PENDING", "APPLIED", {
      error: undefined,
      resultRef: resultRefName,
    });
    // Gate 6 finding: APPLIED is terminal for the session's worker - release
    // the transient worker and its pool allocation now instead of leaking
    // them until an explicit stop/cleanup (pool exhaustion after demos).
    // A landed apply must never fail because of worker cleanup: on a failed
    // release the record keeps its worker and the idle sweep retries it later.
    // D3: the release still requires the export proof (HEAD == the exported
    // result tip, clean tree); a failure keeps ownership and accounting.
    const outcome = await removeWorkerVerified(ctx, record);
    if (outcome.released) {
      record = ctx.store.touch(req.sessionID, {
        workerName: undefined,
        workerState: "DESTROYED",
      });
    }
    // APPLIED is terminal: the transport artifacts are consumed.
    await gcSessionArtifacts(ctx, req.sessionID, "applyResult");
    return {
      state: record.state,
      applied: true,
      resultRef: resultRefName,
      applyPreview: buildApplyPreview(patch.stdout),
      applyPreviewFiles,
    };
}

/** Control characters are never legitimate in a repo-relative path. */
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

/**
 * Q163: the delta is the ONLY exemption channel for the S16 untracked rule, so
 * every entry must be a plain, repository-relative path. A malformed entry is a
 * StateError: exempting on an unvalidated string could excuse a real divergence.
 */
function assertDeltaPaths(deltaPaths: unknown): void {
  // The parameter is optional, so only an untyped seam can pass a non-list. It
  // must fail closed with THIS StateError, never a TypeError from iterating it.
  if (!Array.isArray(deltaPaths)) {
    throw new StateError("cannot scope host divergence: delta path list is not an array");
  }
  for (const path of deltaPaths) {
    if (typeof path !== "string" || path.length === 0) {
      throw new StateError("cannot scope host divergence: delta path is not a non-empty string");
    }
    if (
      CONTROL_CHARS_RE.test(path) ||
      path.startsWith("/") ||
      path.includes("\\") ||
      path.split("/").includes("..")
    ) {
      throw new StateError(`cannot scope host divergence: unsafe delta path ${JSON.stringify(path)}`);
    }
  }
}

/**
 * S16: compare current host tree with the baseline tree.
 *
 * Q163: `deltaPaths` is OPTIONAL and the exemption triggers on its PRESENCE, not
 * its truthiness.
 *   - `undefined` (the default, and what applyResult passes): the STRICT scope.
 *     No untracked path list is read and nothing is exempt, so the result is
 *     exactly the pre-Q163 `computeDivergence` comparison. The free apply path
 *     is not widened by this feature.
 *   - a path list, INCLUDING `[]`: the exemption scope. An untracked, non-ignored
 *     host path outside the list is not divergence; `[]` therefore means "this
 *     delta touches nothing", which is only correct for a genuine no-op delta
 *     and is why the caller must supply a COMPLETE listing.
 * The chained apply (staging-chain stageApply) is the only exemption caller, and
 * it refuses a stage whose delta is unavailable rather than coercing to `[]`.
 */
export async function hostDivergence(
  ctx: OpContext,
  sessionID: string,
  projectID: string,
  baselineRefName: string,
  deltaPaths?: readonly string[],
): Promise<string[]> {
  const scoped = deltaPaths !== undefined;
  if (deltaPaths !== undefined) assertDeltaPaths(deltaPaths);
  const project = findProject(ctx.config.projects, projectID);
  if (!project) throw new StateError("no projects configured");
  const gitDir = gitDirFor(project.path);
  // Session-scoped (not a random UUID): the divergence temp index is a
  // transport artifact under the same state-dir retention rules.
  const tmpIndex = divergenceIndexPathFor(ctx.config.stateDir, sessionID);
  mkdirSync(join(ctx.config.stateDir, "tmp"), {
    recursive: true,
    mode: 0o700,
  });
  // A hard crash can leave the previous run's index behind; the first
  // `git add -A` would then reuse it as the staging index. Unlink it so
  // staging always starts clean; the finally below still removes it.
  removeArtifact({ kind: "divergence_index", path: tmpIndex });
  if (scoped) {
    // Q163 fail-closed guard, EXEMPTION BRANCH ONLY: the exemption is decided by
    // the untracked listing below, and merge-mode child env is
    // `{ ...process.env, ...env }` (msb.ts childEnvironment), which cannot
    // UNSET a key. An operator-exported GIT_INDEX_FILE would make that listing
    // read the real index and build a phantom untracked set that exempts
    // host-index-tracked files. The strict branch reads no such listing, so it
    // needs no guard and keeps its pre-Q163 behaviour exactly.
    if (process.env.GIT_INDEX_FILE !== undefined) {
      throw new StateError(
        "cannot read host working tree: GIT_INDEX_FILE is set in the broker environment; S16 divergence cannot be scoped safely",
      );
    }
  }
  try {
    // D7: the exclude-rule resolution (GIT_CONFIG_NOSYSTEM, GIT_TERMINAL_PROMPT)
    // is pinned on EVERY snapshot spawn, strict or scoped, so a listing can never
    // resolve `.git/info/exclude` differently from the `add -A` snapshot.
    const env = {
      GIT_DIR: gitDir,
      GIT_INDEX_FILE: tmpIndex,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    };
    const currentTree = await ctx.git.spawn([...ADD_WORKTREE_ARGV], {
      env,
      cwd: project.path,
      timeoutMs: 60_000,
    });
    if (currentTree.status !== 0) {
      throw new StateError(
        `cannot read host working tree: ${currentTree.stderr.trim()}`,
      );
    }
    // Q166: both sides of the comparison are read NUL-delimited (`-z`), so every
    // path is the raw name Git stores, byte-for-byte the representation the
    // untracked listing and the B->C delta use. Line output C-quotes non-ASCII
    // names under the default core.quotePath, and a quoted key never matches
    // its raw twin.
    const lsFiles = await ctx.git.spawn(["git", "ls-files", "-s", "-z"], {
      env,
      cwd: project.path,
      timeoutMs: 60_000,
    });
    // Q163: which host paths are untracked and non-ignored. GIT_INDEX_FILE is
    // deliberately ABSENT: this spawn must consult the real index, never the
    // throwaway one the snapshot just wrote. Strict mode never runs it.
    const untracked = scoped
      ? await untrackedHostPaths(ctx, gitDir, project.path)
      : undefined;
    const baseline = await ctx.git.spawn(
      ["git", "ls-tree", "-r", "-z", baselineRefName],
      { env, timeoutMs: 60_000 },
    );
    // An incomplete listing on either side could hide a changed owner file.
    for (const [label, listing] of [["host files", lsFiles], ["baseline", baseline]] as const) {
      if (listing.status !== 0 || listing.outputTruncated === true) {
        throw new StateError(
          `cannot compare host with baseline: ${label} listing ${listing.outputTruncated === true ? "output truncated" : `failed: ${listing.stderr.trim()}`}`,
        );
      }
    }
    const baselineEntries = parseLsTreeLines(baseline.stdout.split("\u0000"));
    const diverged = computeDivergence(
      baselineEntries,
      parseLsFilesLines(lsFiles.stdout.split("\u0000")),
    );
    if (!scoped) return diverged;
    return exemptUntrackedOutsideDelta(diverged, {
      baseline: new Set(baselineEntries.keys()),
      untracked: new Set(untracked),
      delta: new Set(deltaPaths),
    });
  } finally {
    // The temp index is scratch: never leave it behind, even on a throw.
    removeArtifact({ kind: "divergence_index", path: tmpIndex });
  }
}

/**
 * Q163: the untracked, non-ignored host paths an exemption may consider.
 *
 * Reads the REAL index (`GIT_INDEX_FILE` deliberately absent) and fails closed on
 * every partial answer: a non-zero status, a byte-capped (truncated) listing, or
 * output that does not end on a NUL delimiter. A silent subset here would exempt
 * untracked files it never saw.
 */
async function untrackedHostPaths(
  ctx: OpContext,
  gitDir: string,
  projectPath: string,
): Promise<string[]> {
  const listing = await ctx.git.spawn(
    ["git", "ls-files", "-o", "--exclude-standard", "-z"],
    {
      env: { GIT_DIR: gitDir, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
      cwd: projectPath,
      timeoutMs: 60_000,
      maxOutputBytes: GIT_OUTPUT_MAX_BYTES,
    },
  );
  if (listing.status !== 0 || listing.outputTruncated === true) {
    throw new StateError(
      `cannot list untracked host files: ${listing.outputTruncated === true ? "output truncated" : listing.stderr.trim()}`,
    );
  }
  const parsed = parseNulDelimitedPaths(listing.stdout);
  // Empty output is already a complete empty listing; anything else must end in
  // NUL or the path list is incomplete and fails closed.
  if (!parsed.complete) {
    throw new StateError("cannot list untracked host files: output incomplete");
  }
  return parsed.paths;
}

/** §19.2: changed paths between baseline B and result C. */
async function changedPathsBetween(
  ctx: OpContext,
  projectID: string,
  baselineRefName: string,
  resultRefName: string,
  onlyDeleted = false,
): Promise<string[]> {
  const project = findProject(ctx.config.projects, projectID);
  if (!project) throw new StateError("no projects configured");
  const gitDir = gitDirFor(project.path);
  const argv = buildChangedPathsArgv(baselineRefName, resultRefName);
  if (onlyDeleted) argv.splice(2, 0, "--diff-filter=D");
  const raw = await ctx.git.spawn(
    argv,
    {
      env: { GIT_DIR: gitDir },
      // Q163 fail-closed: the delta is the ONLY exemption channel for the S16
      // untracked rule, so a partial listing must be refused, never parsed. An
      // explicit cap makes the truncation flag trustworthy at a known bound (a
      // cap landing exactly on a NUL boundary would otherwise parse as a
      // complete SUBSET and silently exempt real divergence), and the explicit
      // cwd pins the `-- .` pathspec the argv carries to the project root.
      cwd: project.path,
      timeoutMs: 60_000,
      maxOutputBytes: GIT_OUTPUT_MAX_BYTES,
    },
  );
  if (raw.status !== 0 || raw.outputTruncated === true) {
    throw new StateError(
      `cannot diff result: ${raw.outputTruncated === true ? "output truncated" : raw.stderr.trim()}`,
    );
  }
  const parsed = parseNulDelimitedPaths(raw.stdout);
  if (!parsed.complete) {
    throw new StateError(
      "cannot diff result: changed path metadata incomplete",
    );
  }
  return parsed.paths;
}

async function buildRetainedDiff(
  ctx: OpContext,
  record: SessionRecord,
): Promise<Record<string, unknown>> {
  if (record.state !== "RESULT_READY" && record.state !== "RETAINED")
    throw new StateError(
      `cannot inspect retained result from state ${record.state}`,
    );
  const project = findProject(ctx.config.projects, record.projectID);
  if (!project) throw new StateError("project not in allowlist");
  const baseline = record.baselineRef ?? baselineRef(record.sessionID);
  const result = record.resultRef;
  if (!result) throw new StateError("retained result has no result ref");
  const run = (argv: string[]) =>
    ctx.git.spawn(argv, {
      cwd: project.path,
      timeoutMs: 60_000,
      maxOutputBytes: GIT_OUTPUT_MAX_BYTES,
    });
  // The spawn boundary reports byte truncation directly (Tier 4 item 56):
  // exactly-at-cap is NOT truncated; a complete payload is never falsely
  // refused on a UTF-16-length vs UTF-8-byte mismatch.
  const assertCompleteOutput = (label: string, result: SpawnResult) => {
    if (result.outputTruncated === true) {
      throw new ValidationError(
        `diff refused: ${label} output exceeds ${GIT_OUTPUT_MAX_BYTES} bytes`,
      );
    }
  };
  const stat = await run(["git", "diff", "--stat", baseline, result]);
  assertCompleteOutput("stat", stat);
  const diff = await run(["git", "diff", "--no-ext-diff", "--no-textconv", baseline, result]);
  assertCompleteOutput("diff", diff);
  const changedPathResult = await run(buildChangedPathsArgv(baseline, result));
  assertCompleteOutput("changed-paths", changedPathResult);
  const parsedChangedPaths =
    changedPathResult.status === 0
      ? parseNulDelimitedPaths(changedPathResult.stdout)
      : { paths: [], complete: false };
  // F1: the retained result must be exactly as approvable as an active one.
  // Emit the SAME bounded `applyPreview` plus the complete plain/ANSI
  // artifacts through the existing completeness check, so the approval guard
  // (truncated preview => complete artifact required) is satisfied, and the
  // apply path caps, prompts and refuses identically.
  const applyPreviewFiles = writeApplyPreviewFiles(
    ctx.config.stateDir,
    record.sessionID,
    diff.stdout,
  );
  return {
    mode: "retained",
    stat: stat.stdout,
    diff: diff.stdout,
    compare: "",
    applyPreview: buildApplyPreview(diff.stdout),
    applyPreviewFiles,
    resultRef: result,
    baselineRef: baseline,
    changedPaths: parsedChangedPaths.paths,
    changedPathsComplete:
      changedPathResult.status === 0 && parsedChangedPaths.complete,
    exitCode: diff.status,
  };
}

export async function rawChangesBetween(
  ctx: OpContext,
  projectID: string,
  baselineRefName: string,
  resultRefName: string,
) {
  const project = findProject(ctx.config.projects, projectID);
  if (!project) throw new StateError("no projects configured");
  const gitDir = gitDirFor(project.path);
  const raw = await ctx.git.spawn(
    [
      "git",
      // Without this, Git quotes a name with letters that are not ASCII, and the name matches no other list.
      "-c",
      "core.quotePath=false",
      "diff",
      "--raw",
      "--no-renames",
      baselineRefName,
      resultRefName,
      "--",
      ".",
    ],
    { env: { GIT_DIR: gitDir }, cwd: project.path, timeoutMs: 60_000 },
  );
  if (raw.status !== 0)
    throw new StateError(`cannot classify result diff: ${raw.stderr.trim()}`);
  if (raw.stdout.includes("\u0000"))
    throw new StateError("cannot classify result diff: raw metadata malformed");
  const lines = raw.stdout.length === 0 ? [] : raw.stdout.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  if (lines.some((line) => line.length === 0))
    throw new StateError("cannot classify result diff: raw metadata malformed");
  const changes = classifyRawDiff(lines);
  if (changes.length !== lines.length)
    throw new StateError("cannot classify result diff: raw metadata malformed");
  return changes;
}

export function buildKeepResultOp(ctx: OpContext): OpHandler {
  return async (req) =>
    withLifecycleClaim(ctx, req.sessionID, "release", () => keepResultOp(ctx, req));
}

/** The keep body; ALWAYS runs under the caller's lifecycle claim. */
async function keepResultOp(ctx: OpContext, req: BrokerRequestEnvelope): Promise<unknown> {
    const payload = payloadOf(req) as { confirm?: unknown };
    if (payload.confirm !== "KEEP") {
      throw new ValidationError('keepResult requires confirm: "KEEP"');
    }
    let record = recordOr404(ctx.store, req.sessionID);
    assertNotChainPending(record);
    // S18/S20: a sweep can have exported a chain session without registering its stage, so a keep of an
    // already exported result registers it (live worker) or proves it is registered, before any state change.
    if (record.chain && record.state === "RESULT_READY") {
      if (record.workerName && record.workerState !== "DESTROYED" && record.workerState !== "FAILED") {
        const resultBaseline = await exportBaselineCommit(ctx, req.sessionID);
        const ref = await runPrepare(ctx, req.sessionID);
        record = ctx.store.touch(req.sessionID, { resultRef: ref, resultBaseline });
      } else {
        await assertStageRegistered(ctx, record, record.resultRef ?? resultRef(req.sessionID));
      }
    }
    if (record.state === "SANDBOX_ACTIVE") {
      // §20 KEEP: prepare the result first, then retire the transient worker.
      // The lifecycle claim is already held by this operation (no reentrancy).
      // A record with no live worker cannot export: surface the canonical
      // no-worker refusal before the baseline pin (NC4), never a baseline
      // refusal for an export that could not happen anyway.
      requireActiveWorker(record);
      // Pinned or refused (T4/T5): the baseline is resolved BEFORE the export,
      // so an unresolvable baseline fails the keep before any result ref is
      // created; the record and the worker stay exactly as they were.
      const resultBaseline = await exportBaselineCommit(ctx, req.sessionID);
      const ref = await runPrepare(ctx, req.sessionID);
      record = ctx.store.transition(req.sessionID, "SANDBOX_ACTIVE", "RESULT_READY", {
        resultRef: ref,
        resultBaseline,
      });
    }
    if (record.state !== "RESULT_READY" && record.state !== "APPLIED") {
      throw new StateError(`cannot keep result from state ${record.state}`);
    }
    // Release any NAMED worker, not only an ACTIVE one: a PAUSED worker is
    // still a live VM. D3: the release requires the export proof, and a dirty
    // RESULT_READY worker is exported first; a failed proof keeps it.
    if (record.workerName) {
      // S18: the stage is registered now, so a further export of a chain session would move its result away from it.
      const outcome = await removeWorkerVerified(ctx, record, { exportFirst: !record.chain });
      if (outcome.released) {
        record = ctx.store.touch(req.sessionID, {
          workerName: undefined,
          workerState: "DESTROYED",
        });
      } else if (record.chain && record.state === "RESULT_READY" && (outcome.proof.reason === "dirty" || outcome.proof.reason === "tip-mismatch")) {
        throw new StateError(`cannot keep: the worker files changed after stage ${record.chain.n} was registered; worker retained`);
      }
    }
    record = ctx.store.transition(req.sessionID, record.state, "RETAINED", {
      error: undefined,
    });
    // RETAINED is terminal for artifact retention: the durable copy lives in
    // the result ref; the on-disk transport bundle is redundant.
    await gcSessionArtifacts(ctx, req.sessionID, "keepResult");
    return {
      state: record.state,
      resultRef: record.resultRef ?? resultRef(req.sessionID),
      retained: true,
    };
}

export function buildDiscardResultOp(ctx: OpContext): OpHandler {
  return async (req) =>
    withLifecycleClaim(ctx, req.sessionID, "release", () => discardResultOp(ctx, req));
}

/** The discard body; ALWAYS runs under the caller's lifecycle claim. */
async function discardResultOp(ctx: OpContext, req: BrokerRequestEnvelope): Promise<unknown> {
    const payload = payloadOf(req) as { confirm?: unknown };
    if (payload.confirm !== "REJECT") {
      throw new ValidationError('discardResult requires confirm: "REJECT"');
    }
    let record = recordOr404(ctx.store, req.sessionID);
    // X (Tier 2 item 15): RETAINED -> REJECTED is an illegal transition, so a
    // discard from RETAINED must fail BEFORE it removes the worker or deletes
    // the result ref (the old code mutated first and threw afterwards).
    if (record.state !== "RESULT_READY" && record.state !== "SANDBOX_ACTIVE") {
      throw new StateError(`cannot discard result from state ${record.state}`);
    }
    if (record.state === "SANDBOX_ACTIVE" && record.chainPending) {
      const outcome = await closePendingWorker(ctx, record);
      if (!outcome.released) throw new MsbError(`worker removal failed (${outcome.error ?? outcome.reason}); the sweeps retry it`);
      return { state: "FAILED_CLOSED" };
    }
    if (record.state === "SANDBOX_ACTIVE") requireActiveWorker(record);
    // The result ref lives in the PROJECT repository, not in the broker's own
    // cwd (where deleting an absent ref "succeeds"). Resolve it before any
    // mutation, so an unregistered project refuses with everything kept.
    let refRepoDir: string | undefined;
    if (ctx.git.runnerMode === "real") {
      if (record.projectID === undefined) {
        throw new StateError("cannot discard result: the session is not bound to a registered project");
      }
      refRepoDir = projectDirFor(ctx, record.projectID);
      // Without its own .git, git would search upward and use a parent repository.
      ensureGitRepo(ctx, refRepoDir);
    }
    if (record.state === "SANDBOX_ACTIVE") {
      // Tier 3 item 5: abandoning an active session is finish + discard in one
      // call. The export comes first, so the removal proof below still holds.
      try {
        const resultBaseline = await exportBaselineCommit(ctx, req.sessionID);
        const exportedRef = await runPrepare(ctx, req.sessionID, { registerStage: false });
        record = ctx.store.transition(req.sessionID, "SANDBOX_ACTIVE", "RESULT_READY", {
          resultRef: exportedRef,
          resultBaseline,
        });
      } catch (err) {
        throw new StateError(
          `cannot discard: the export before the removal failed (${err instanceof Error ? err.message : String(err)}); ` +
            "worker retained. The owner can recover it: docs/recovery.md section 10",
        );
      }
    }
    // D3 / F3: no discard bypass. A discard is a removal path, so the export
    // proof must hold BEFORE anything is deleted: the worker's HEAD equals the
    // durable result tip and its tree is clean. A worker that cannot prove it
    // is refused (never destroyed) and the result is kept for recovery.
    const removal = await removeWorkerVerified(ctx, record);
    if (!removal.released) {
      throw removalRefused(req.sessionID, removal);
    }
    // The safe removal landed: record it BEFORE touching the durable result, so
    // a failed ref deletion never leaves a record pointing at a gone worker.
    if (record.workerName) {
      ctx.store.touch(req.sessionID, {
        workerName: undefined,
        workerState: "DESTROYED",
      });
    }
    const ref = record.resultRef ?? resultRef(req.sessionID);
    if (refRepoDir !== undefined) {
      const deleted = await ctx.git.spawn(["git", "update-ref", "-d", ref], {
        cwd: refRepoDir,
        timeoutMs: 30_000,
      });
      if (deleted.status !== 0) {
        throw new StateError(
          `result ref deletion failed (status ${deleted.status}); result retained`,
        );
      }
    }
    const patch: Partial<SessionRecord> = { error: undefined };
    patch.workerName = undefined;
    patch.workerState = record.workerName ? "DESTROYED" : undefined;
    ctx.store.transition(req.sessionID, "RESULT_READY", "REJECTED", patch);
    // REJECTED is terminal: the transport artifacts are consumed.
    await gcSessionArtifacts(ctx, req.sessionID, "discardResult");
    return { state: "REJECTED" };
}

export function buildDestroyWorkerOp(ctx: OpContext): OpHandler {
  return async (req) => {
    payloadOf(req);
    // Explicit pre-check for the clearer refusal message; the claim acquisition
    // below is what actually serializes it with a finish or a release.
    if (isFinishing(ctx, req.sessionID)) {
      throw new StateError("a result export is already in flight for this session; retry after it finishes");
    }
    return withLifecycleClaim(ctx, req.sessionID, "release", async () => {
      const record = recordOr404(ctx.store, req.sessionID);
      if (!record.workerName) {
        return { destroyed: true, worker: null };
      }
      if (record.workerState === "DESTROYED") {
        // The VM is already gone, but a leaked pool allocation for this session
        // must still be reconciled. releaseWorker's no-live-worker path frees the
        // identity-keyed allocation (and drains the queue); without this an
        // orphaned allocation would escape every release path.
        await releaseWorker(ctx, record);
        return { destroyed: true, worker: record.workerName };
      }
      // D3: an explicit destroy is still a removal and takes the same proof.
      // A worker holding unexported edits is refused, not silently destroyed.
      const outcome = await removeWorkerVerified(ctx, record);
      if (!outcome.released) {
        throw removalRefused(req.sessionID, outcome);
      }
      ctx.store.touch(req.sessionID, {
        workerName: undefined,
        workerState: "DESTROYED",
      });
      return { destroyed: true, worker: record.workerName };
    });
  };
}

// ---------------------------------------------------------------------------
// Q145: owner-consented release of an exported but unprovable worker
// ---------------------------------------------------------------------------
//
// A deliberate, owner-only exception to D3/F3 (owner decision 2026-11-14). A
// nested clone in /work exports only as a gitlink, so the removal proof never
// holds and the worker pins a pool slot forever. `inspectUnexported` reports,
// from inside the VM, what releasing it would lose and binds that to a digest;
// `forceReleaseUnexported` re-probes under the lifecycle claim and releases the
// VM only when the digest still matches. The result ref, baseline ref, bundle
// and session state are kept. Every probe error, timeout, truncation or cap
// overflow refuses. Neither op is an agent tool; sandboxctl is the only caller.
// `destroyWorker`, `discardResult` and `removeWorkerVerified` are unchanged.
//
// The digest binds the bytes that would be destroyed (a whole-/work content
// fingerprint), not only the readable report. Before the final check the
// release stops every guest process of the worker user (all worker commands run
// as that user), proves none is left, then re-reads HEAD and the digest, so no
// guest writer can change /work between the last check and the VM stop.

const UNEXPORTED_PROBE_TIMEOUT_MS = 15_000;
const UNEXPORTED_PROBE_MAX_BYTES = 64 * 1024;
const UNEXPORTED_FINGERPRINT_TIMEOUT_MS = 300_000;
const UNEXPORTED_MAX_NESTED = 10;

/**
 * Every guest script: an empty environment and no startup files, so nothing
 * from the worker (BASH_ENV, exported functions, PATH) runs before the script.
 */
export const unexportedShell = (script: string) => [
  "/usr/bin/env",
  "-i",
  "PATH=/usr/bin:/bin",
  "/bin/bash",
  "--noprofile",
  "--norc",
  "-c",
  script,
];

/** Every git probe: never take optional locks or refresh the index, so inspection writes nothing. */
const unexportedGit = (...args: string[]) => ["git", "--no-optional-locks", ...args];

/**
 * Whole-/work fingerprint, in the guest (Debian: bash, GNU find, coreutils).
 * `meta` covers every entry's type, mode, size, link target and path; `content`
 * covers every regular file's bytes, including `.git` internals, ignored files
 * and nested repositories at any depth. Same excludes as the export
 * (`.broker-tmp`, `*.bundle`), plus the outer `.git/index`, which every reaper
 * re-export rewrites and which holds no work of its own. Any failure exits
 * non-zero (pipefail), which refuses.
 */
export const UNEXPORTED_FINGERPRINT_SCRIPT = [
  "set -euo pipefail",
  "export PATH=/usr/bin:/bin LC_ALL=C",
  "cd /work",
  "list() { find . -xdev \\( -path ./.broker-tmp -o -path ./.git/index -o \\( -type f -name '*.bundle' \\) \\) -prune -o \"$@\"; }",
  // One variable field per record (the path, last, NUL-terminated) so no two
  // layouts encode alike; symlink targets go in their own stream of strict
  // NUL-terminated (path, target) pairs in path order (Codex round 3 F6).
  "entries=$(list -printf '%y %m %p\\0' | LC_ALL=C sort -z | sha256sum)",
  "links=$(list -type l -print0 | LC_ALL=C sort -z | xargs -0r -I{} find {} -maxdepth 0 -printf '%p\\0%l\\0' | sha256sum)",
  "meta=$(printf 'entries %s links %s' \"${entries%% *}\" \"${links%% *}\" | sha256sum)",
  "content=$(list -type f -print0 | LC_ALL=C sort -z | xargs -0r sha256sum -- | sha256sum)",
  "files=$(list -type f -print0 | tr -cd '\\0' | wc -c)",
  "printf 'meta %s\\ncontent %s\\nfiles %s\\n' \"${meta%% *}\" \"${content%% *}\" \"$files\"",
].join("\n");

/**
 * Digest of the outer index, which the fingerprint above leaves out. A removal proof compares it too: a staged change
 * can exist in the index alone. No git runs, so it is safe after the guest stop.
 */
export const UNEXPORTED_INDEX_SCRIPT =
  "set -eu; cd /work; if [ -e .git/index ]; then sha256sum < .git/index; else echo 'none  -'; fi";

/**
 * Count live (non-zombie) processes of this user other than this probe, its
 * ancestors and its direct children. Uses shell builtins only while scanning.
 */
export const UNEXPORTED_REMAINING_SCRIPT = [
  "set -u",
  "export PATH=/usr/bin:/bin",
  "uid=$(id -u)",
  "declare -A skip=([1]=1)",
  "p=$$",
  "while [ \"$p\" -gt 1 ]; do skip[$p]=1; pp=''; while read -r k v _; do case $k in PPid:) pp=$v;; esac; done < /proc/$p/status || break; p=${pp:-1}; done",
  "left=0",
  "for d in /proc/[0-9]*; do",
  "  pid=${d#/proc/}",
  "  [ -n \"${skip[$pid]:-}\" ] && continue",
  "  u=''; pp=''; st=''",
  "  if ! { while read -r k v _; do case $k in Uid:) u=$v;; PPid:) pp=$v;; State:) st=$v;; esac; done < \"$d/status\"; } 2>/dev/null; then",
  "    [ -e \"$d\" ] && left=$((left+1))",
  "    continue",
  "  fi",
  "  [ \"$u\" = \"$uid\" ] || continue",
  "  [ \"$pp\" = \"$$\" ] && continue",
  "  [ \"$st\" = Z ] && continue",
  "  left=$((left+1))",
  "done",
  "echo \"remaining $left\"",
].join("\n");

export interface UnexportedNestedRepo {
  path: string;
  status: string;
  refs: string;
  recentCommits: string;
}

export interface UnexportedFingerprint {
  meta: string;
  content: string;
  files: number;
}

export interface UnexportedReport {
  sessionID: string;
  state: SessionRecord["state"];
  workerName: string;
  workerHead: string;
  exportedCommit: string;
  outerStatus: string[];
  outerRefs: string;
  gitlinks: Array<{ path: string; commit: string }>;
  nestedRepos: UnexportedNestedRepo[];
  fingerprint: UnexportedFingerprint;
  lossDigest: string;
}

/** Run one read-only probe in the worker; anything but a complete, successful run refuses. */
async function unexportedProbe(
  ctx: OpContext,
  workerName: string,
  argv: string[],
  cwd: string,
  timeoutMs = UNEXPORTED_PROBE_TIMEOUT_MS,
): Promise<string> {
  let res: SpawnResult;
  try {
    res = await ctx.adapter.exec(workerName, argv, {
      cwd,
      timeoutMs,
      maxOutputBytes: UNEXPORTED_PROBE_MAX_BYTES,
      env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: cwd },
    });
  } catch {
    throw new StateError(`unexported-state probe failed: ${argv.slice(0, 2).join(" ")} could not run`);
  }
  if (res.status !== 0 || res.timedOut || res.outputTruncated === true || res.stderrTruncated === true) {
    throw new StateError(`unexported-state probe failed: ${argv.slice(0, 2).join(" ")} did not complete cleanly`);
  }
  return res.stdout;
}

/** A nested repository path relative to /work: no traversal, no option-like or empty segment. */
function nestedRepoPath(gitDir: string): string {
  const prefix = "/work/";
  const suffix = "/.git";
  if (!gitDir.startsWith(prefix) || !gitDir.endsWith(suffix)) {
    throw new StateError("unsafe nested repository path reported by the worker");
  }
  const rel = gitDir.slice(prefix.length, gitDir.length - suffix.length);
  const segments = rel.split("/");
  if (rel.length === 0 || segments.some((s) => s === "" || s === "." || s === ".." || s.startsWith("-"))) {
    throw new StateError("unsafe nested repository path reported by the worker");
  }
  return rel;
}

function parseUnexportedFingerprint(text: string): UnexportedFingerprint {
  const match = /^meta ([0-9a-f]{64})\ncontent ([0-9a-f]{64})\nfiles ([0-9]{1,12})\n$/.exec(text);
  if (!match) {
    throw new StateError("unexported-state probe failed: the /work fingerprint was malformed");
  }
  return { meta: match[1] as string, content: match[2] as string, files: Number(match[3]) };
}

/**
 * Stop every guest process of the worker user, then prove none is left. Called
 * only by a release: after the owner's digest has matched once, or after the export proof held once.
 */
async function quiesceUnexportedWorker(ctx: OpContext, workerName: string): Promise<void> {
  // A killed process can linger briefly before it leaves /proc; retry a few times.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await ctx.adapter.exec(workerName, unexportedShell(GUEST_QUIESCE_SCRIPT), {
        cwd: "/work",
        timeoutMs: UNEXPORTED_PROBE_TIMEOUT_MS,
        maxOutputBytes: UNEXPORTED_PROBE_MAX_BYTES,
      });
    } catch {
      // The kill may take its own exec session with it; the count below decides.
    }
    if ((await countWorkerProcesses(ctx, workerName)) === 0) return;
  }
  throw new StateError("worker processes are still running after the stop; worker retained");
}

/** Live worker-user processes other than the probe itself (no git, no worker-controlled code). */
async function countWorkerProcesses(ctx: OpContext, workerName: string): Promise<number> {
  const remaining = /^remaining ([0-9]+)\n$/.exec(
    await unexportedProbe(ctx, workerName, unexportedShell(UNEXPORTED_REMAINING_SCRIPT), "/work"),
  );
  if (!remaining) {
    throw new StateError("unexported-state probe failed: the process count was malformed");
  }
  return Number(remaining[1]);
}

/** The whole-/work fingerprint; runs only bash and coreutils/findutils, never git. */
/** The state that a removal proof compares: the /work fingerprint and the outer index. */
async function removalFingerprint(ctx: OpContext, workerName: string): Promise<string> {
  const fingerprint = await unexportedFingerprint(ctx, workerName);
  const index = await unexportedProbe(ctx, workerName, unexportedShell(UNEXPORTED_INDEX_SCRIPT), "/work");
  if (!/^(?:[0-9a-f]{64}|none) {2}-\n$/.test(index)) {
    throw new StateError("unexported-state probe failed: the index digest was malformed");
  }
  return JSON.stringify([fingerprint, index]);
}

async function unexportedFingerprint(ctx: OpContext, workerName: string): Promise<UnexportedFingerprint> {
  return parseUnexportedFingerprint(
    await unexportedProbe(ctx, workerName, unexportedShell(UNEXPORTED_FINGERPRINT_SCRIPT), "/work", UNEXPORTED_FINGERPRINT_TIMEOUT_MS),
  );
}

/** Preconditions shared by both ops; returns the fresh record and the proven export. */
async function unexportedPreconditions(
  ctx: OpContext,
  sessionID: string,
): Promise<{ record: SessionRecord; workerName: string; exportedCommit: string }> {
  const record = recordOr404(ctx.store, sessionID);
  if (record.state !== "RESULT_READY" && record.state !== "RETAINED") {
    throw new StateError(`force release requires RESULT_READY or RETAINED, not ${record.state}`);
  }
  const workerName = record.workerName;
  if (!workerName || record.workerState === "DESTROYED" || record.workerState === "FAILED") {
    throw new StateError("session has no live worker to release");
  }
  const exportedCommit = await resolveExportedCommit(ctx, record);
  if (!exportedCommit) {
    throw new StateError("no durable exported result to keep; refusing to release the worker");
  }
  // Same complete-result rule as every other probe: a truncated or timed-out
  // read refuses even when it happens to show the exported SHA.
  const head = (await unexportedProbe(ctx, workerName, unexportedGit("rev-parse", "--verify", "HEAD"), "/work")).trim();
  if (!/^[0-9a-f]{40}$/.test(head) || head !== exportedCommit) {
    throw new StateError("worker HEAD does not match the exported result; top-level commits would be lost");
  }
  return { record, workerName, exportedCommit };
}

/** The full read-only report of what a forced release would lose. */
async function inspectUnexportedState(ctx: OpContext, sessionID: string): Promise<UnexportedReport> {
  const { record, workerName, exportedCommit } = await unexportedPreconditions(ctx, sessionID);
  const nul = (text: string) => text.split("\0").filter((entry) => entry.length > 0);
  const outerStatus = nul(
    await unexportedProbe(
      ctx,
      workerName,
      unexportedGit("status", "--porcelain=v1", "-z", "-uall", "--", ".", ":(exclude).broker-tmp", ":(exclude)*.bundle"),
      "/work",
    ),
  );
  // Branches, tags and the stash: only HEAD's commit is exported.
  const outerRefs = await unexportedProbe(ctx, workerName, unexportedGit("for-each-ref", "--format=%(refname) %(objectname)"), "/work");
  const gitlinks = nul(await unexportedProbe(ctx, workerName, unexportedGit("ls-files", "--stage", "-z"), "/work"))
    .filter((entry) => entry.startsWith("160000 "))
    .map((entry) => {
      // Split at the first tab only: a pathname may itself contain tabs.
      const tab = entry.indexOf("\t");
      const meta = tab < 0 ? entry : entry.slice(0, tab);
      return { path: tab < 0 ? "" : entry.slice(tab + 1), commit: meta.split(" ")[1] ?? "" };
    });
  // No depth limit: a clone at any depth is destroyed, so it must be reported.
  const found = nul(
    await unexportedProbe(ctx, workerName, ["find", "/work", "-xdev", "-mindepth", "2", "-name", ".git", "-print0"], "/work"),
  );
  if (found.length > UNEXPORTED_MAX_NESTED) {
    throw new StateError(`more than ${UNEXPORTED_MAX_NESTED} nested repositories; the report would be incomplete`);
  }
  const paths = [...new Set(found.map(nestedRepoPath))].sort();
  const nestedRepos: UnexportedNestedRepo[] = [];
  for (const path of paths) {
    const cwd = `/work/${path}`;
    const status = await unexportedProbe(ctx, workerName, unexportedGit("status", "--porcelain=v1", "--branch", "-uall"), cwd);
    const refs = await unexportedProbe(ctx, workerName, unexportedGit("for-each-ref", "--format=%(refname) %(objectname)"), cwd);
    const recentCommits =
      refs.trim().length === 0 ? "" : await unexportedProbe(ctx, workerName, unexportedGit("log", "--oneline", "-n", "20", "--all"), cwd);
    nestedRepos.push({ path, status, refs, recentCommits });
  }
  const fingerprint = await unexportedFingerprint(ctx, workerName);
  const body = {
    sessionID,
    state: record.state,
    workerName,
    workerHead: exportedCommit,
    exportedCommit,
    outerStatus,
    outerRefs,
    gitlinks,
    nestedRepos,
    fingerprint,
  };
  const lossDigest = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  return { ...body, lossDigest };
}

export function buildInspectUnexportedOp(ctx: OpContext): OpHandler {
  return async (req) => {
    payloadOf(req);
    if (isFinishing(ctx, req.sessionID)) {
      throw new StateError("a result export is already in flight for this session; retry after it finishes");
    }
    return withLifecycleClaim(ctx, req.sessionID, "read", () => inspectUnexportedState(ctx, req.sessionID));
  };
}

export function buildForceReleaseUnexportedOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as { confirm?: unknown; lossDigest?: unknown };
    if (payload.confirm !== "DESTROY_UNEXPORTED") {
      throw new ValidationError('forceReleaseUnexported requires confirm: "DESTROY_UNEXPORTED"');
    }
    if (typeof payload.lossDigest !== "string" || !/^[0-9a-f]{64}$/.test(payload.lossDigest)) {
      throw new ValidationError("forceReleaseUnexported requires the 64-hex lossDigest from inspectUnexported");
    }
    const expectedDigest = payload.lossDigest;
    if (isFinishing(ctx, req.sessionID)) {
      throw new StateError("a result export is already in flight for this session; retry after it finishes");
    }
    return withLifecycleClaim(ctx, req.sessionID, "release", async () => {
      // Re-probe under the claim: the owner's consent covers exactly the reported
      // state. A stale digest refuses here, before anything is stopped.
      const before = await inspectUnexportedState(ctx, req.sessionID);
      if (before.lossDigest !== expectedDigest) {
        throw new StateError("unexported state changed since inspection; re-run the report before releasing");
      }
      // Quiescent boundary. After the stop, no git runs: git executes
      // worker-controlled configuration (core.fsmonitor, filters) that could
      // start a new writer. The fingerprint covers every byte of /work,
      // including .git/HEAD, refs and objects, so it alone proves nothing moved
      // since the digest matched; a second count proves nothing restarted.
      await quiesceUnexportedWorker(ctx, before.workerName);
      const settled = await unexportedFingerprint(ctx, before.workerName);
      if (JSON.stringify(settled) !== JSON.stringify(before.fingerprint)) {
        throw new StateError("unexported state changed while stopping the worker; worker retained, re-run the report");
      }
      if ((await countWorkerProcesses(ctx, before.workerName)) !== 0) {
        throw new StateError("a worker process restarted after the stop; worker retained");
      }
      const report = before;
      const record = recordOr404(ctx.store, req.sessionID);
      const outcome = await releaseWorker(ctx, record);
      if (!outcome.released) {
        throw new StateError(`worker release failed (${outcome.error ?? outcome.reason}); worker retained`);
      }
      const after = ctx.store.touch(req.sessionID, { workerName: undefined, workerState: "DESTROYED" });
      try {
        ctx.logger?.log?.({
          sessionID: req.sessionID,
          operation: "forceReleaseUnexported",
          action: "force_release_unexported",
          result: "ok",
          lossDigest: report.lossDigest,
          exportedCommit: report.exportedCommit,
          worker: report.workerName,
        });
      } catch {
        // An audit sink failure must not misreport a completed release.
      }
      return {
        released: true,
        state: after.state,
        resultRef: after.resultRef,
        exportedCommit: report.exportedCommit,
        lossDigest: report.lossDigest,
      };
    });
  };
}

export function buildWorkerStatusOp(ctx: OpContext): OpHandler {
  return async (req) => {
    payloadOf(req);
    const record = recordOr404(ctx.store, req.sessionID);
    return {
      sessionID: record.sessionID,
      state: record.state,
      worker: record.workerName ?? null,
      workerState: record.workerState ?? null,
    };
  };
}

export function buildListWorkersOp(ctx: OpContext): OpHandler {
  return async () => {
    const records = ctx.store.list();
    const workers: WorkerRecord[] = records
      .filter((r) => r.workerName)
      .map((r) => ({
        workerName: r.workerName as string,
        sessionID: r.sessionID,
        projectID: r.projectID ?? "",
        state: r.workerState ?? "ACTIVE",
        cpu: r.resources?.cpu ?? 0,
        memBytes: r.resources?.memBytes ?? 0,
        createdAt: r.createdAt,
      }));
    return { workers };
  };
}

export function buildMetricsOp(ctx: OpContext): OpHandler {
  return async () => {
    const records = ctx.store.list();
    const sessionsByState: Record<string, number> = {};
    for (const r of records) {
      sessionsByState[r.state] = (sessionsByState[r.state] ?? 0) + 1;
    }
    const aggCpu = ctx.pool.allocations.reduce((a, w) => a + w.cpu, 0);
    const aggMem = ctx.pool.allocations.reduce((a, w) => a + w.memBytes, 0);
    const metrics: MetricsRecord = {
      totalCpu: ctx.resources.cpuCount,
      totalMemBytes: ctx.resources.totalMemBytes,
      reservedCpu: ctx.budget.hostReservedCpu,
      reservedMemBytes: ctx.budget.hostReservedMemBytes,
      aggregateCpuInUse: aggCpu,
      aggregateMemBytesInUse: aggMem,
      workersActive: ctx.pool.allocations.length,
      workersMax: ctx.budget.maxWorkers,
      sessionsByState,
      droppedLogLines: ctx.logger.droppedLogLines,
      droppedReaperTelemetryEvents: ctx.logger.droppedReaperTelemetryEvents ?? 0,
      budgetExhausted:
        checkAdmission(ctx.pool, ctx.budget, {}).allowed === false,
    };
    return metrics;
  };
}

const CHAIN_TOOLS: readonly string[] = ["host_chain_create", "host_chain_attach", "host_chain_status", "host_stage_rework"];

export function buildToolAdmissionOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as { projectDir?: unknown; tool?: unknown };
    const schema = "opencode-sandbox.tool-admission/v1";
    const capability = classifyOperation(payload.tool as string);
    if (!capability) {
      return {
        schema,
        tool: payload.tool,
        classification: "unclassified",
        decision: "deny",
        reason: "UNCLASSIFIED_TOOL_DENIED",
      };
    }
    const record = ctx.store.get(req.sessionID);
    // Q195 S5: host_codex_review is admitted ONLY to the broker-stored
    // read-only orchestrator. This branch is bound-only; an envelope-only claim
    // can never replace the stored identity. An unbound session falls through to
    // the generic unbound path so its deny carries an UNBOUND_SESSION_ reason and
    // the V2 guard never caches it after binding.
    if (payload.tool === "host_codex_review" && record?.agent) {
      if (!isReadOnlyOrchestratorAgent(record?.agent, ctx.config)) {
        return {
          schema,
          tool: payload.tool,
          classification: capability,
          decision: "deny",
          reason: "codex_review_orchestrator_only",
        };
      }
    }
    // S9: the chain tools are for the broker-stored read-only orchestrator only, unbound reads included.
    if (CHAIN_TOOLS.includes(payload.tool as string) && !isReadOnlyOrchestratorAgent(record?.agent, ctx.config)) {
      return {
        schema,
        tool: payload.tool,
        classification: capability,
        decision: "deny",
        reason: record?.agent ? "CHAIN_TOOLS_ORCHESTRATOR_ONLY" : "UNBOUND_SESSION_CHAIN_TOOL_DENIED",
      };
    }
    if (!record?.agent) {
      const state = record?.state ?? "HOST_READ_ONLY";
      // Unbound sessions have no broker-trusted identity, so only non-mutating capabilities are allowed.
      // Mutation, execution, and host administration stay denied; structured host reads stop after activation.
      const mutationClasses = ["MUTATE_PROJECT", "HOST_APPROVED_MUTATION", "EXECUTE_PROJECT", "TEST_EXECUTION", "SECURITY_MUTATION", "HOST_ADMIN_STRUCTURED"];
      if (mutationClasses.includes(capability)) {
        return { schema, tool: payload.tool, classification: capability, decision: "deny", reason: "UNBOUND_SESSION_MUTATION_DENIED" };
      }
      if (capability === "HOST_READ_STRUCTURED" && state !== "HOST_READ_ONLY") {
        return { schema, tool: payload.tool, classification: capability, decision: "deny", reason: "UNBOUND_SESSION_POST_ACTIVATION_DENIED" };
      }
      return { schema, tool: payload.tool, classification: capability, decision: "allow", reason: "UNBOUND_SESSION_READ_ONLY_CLASS" };
    }
    if (isGateRouterAgent(record.agent, ctx.config)) {
      const router = decideGateRouter(capability, payload.tool as string);
      return { schema, tool: payload.tool, classification: capability, decision: router.decision, reason: router.reasonCode };
    }
    if (isStageReviewAgent(record.agent, ctx.config)) {
      const stage = decideStageReview(capability, payload.tool as string);
      return { schema, tool: payload.tool, classification: capability, decision: stage.decision, reason: stage.reasonCode };
    }
    const role = normalizeRoleKey(record.agent);
    if (
      classifyAft(payload.tool as string) === "HOST_READ_STRUCTURED" &&
      (role === "planner" || role === "pm") &&
      record.state === "HOST_READ_ONLY"
    ) {
      return {
        schema,
        tool: payload.tool,
        classification: capability,
        decision: "allow",
        reason: "PRE_ACTIVATION_PLANNER_PM_AFT_READ_ALLOWED",
      };
    }
    const result = decide({
      role,
      capability,
      sessionState: record.state,
      authoritativeLocation: record.projectID ?? "",
      isReadOnlyOrchestrator: ctx.config.readOnlyAgents.includes(record.agent),
    });
    return {
      schema,
      tool: payload.tool,
      classification: capability,
      decision: result.decision,
      reason: result.reasonCode,
    };
  };
}

export function buildPolicyOp(ctx: OpContext): OpHandler {
  return async () => {
    const policy: PolicyRecord = {
      socketPath: ctx.config.socketPath,
      projects: ctx.config.projects,
      approvedExternalReadRoots: ctx.config.approvedExternalReadRoots,
      protectedPaths: [
        ...ctx.config.protectedPaths,
        ...ctx.config.protectedSecurityFiles,
      ],
      workerImage: ctx.config.workerImage,
      resourceCaps: {
        perWorkerCpu: ctx.budget.perWorkerCpu,
        perWorkerMemBytes: ctx.budget.perWorkerMemBytes,
        maxWorkers: ctx.budget.maxWorkers,
        maxAggregateCpu: ctx.budget.maxAggregateCpu,
        maxAggregateMemBytes: ctx.budget.maxAggregateMemBytes,
        maxApplyDiffLines: ctx.config.resource.maxApplyDiffLines,
      },
      network: ctx.config.network,
      readOnlyAgents: ctx.config.readOnlyAgents,
      roleModels:
        (ctx.config as { roleModels?: Record<string, unknown> }).roleModels ??
        {},
    };
    return policy;
  };
}

// ---------------------------------------------------------------------------
// Host git/GH mutations (fixed argv; orchestrator-only; §31)
// ---------------------------------------------------------------------------

/**
 * Resolve an approved project directory to its canonical root with realpath
 * equality (the same BROKER_PROJECTS boundary the SDD runtime uses).
 */
export function resolveCanonicalProjectRoot(
  ctx: OpContext,
  projectDir: unknown,
): { projectID: string; projectRoot: string } {
  const projectID = resolveProjectID(projectDir, ctx.config.projects);
  const project = findProject(ctx.config.projects, projectID);
  if (!project) throw new ValidationError("project is not in the trusted allowlist");
  let canonicalRoot: string;
  let canonicalRequested: string;
  try {
    canonicalRoot = realpathSync(project.path);
    canonicalRequested = realpathSync(projectDir as string);
  } catch {
    throw new ValidationError("project root does not resolve on the host");
  }
  if (canonicalRequested !== canonicalRoot) {
    throw new ValidationError("host tool requires the exact approved project root");
  }
  return { projectID, projectRoot: canonicalRoot };
}

interface HostStepResult {
  argv: string[];
  status: number | null;
  stdout: string;
  stderr: string;
  /** The runner reported a timeout: the step outcome is ambiguous, not a plain failure. */
  timedOut: boolean;
  /** stdout reached the byte cap (spawn flag or redaction truncation). */
  stdoutTruncated: boolean;
  /** stderr reached the byte cap (spawn flag or redaction truncation). */
  stderrTruncated: boolean;
}

/** Spawn one host git/gh step with the shared 512-KiB output cap. */
async function runHostStep(
  ctx: OpContext,
  argv: string[],
  cwd: string,
  timeoutMs = 120_000,
  env?: Record<string, string>,
): Promise<HostStepResult> {
  const result = await ctx.git.spawn(argv, {
    cwd,
    timeoutMs,
    ...(env === undefined ? {} : { env }),
    maxOutputBytes: GIT_OUTPUT_MAX_BYTES,
  });
  // The spawn's byte-truncation flag is the authority (Tier 4 item 56); the
  // redaction cap reports its own truncation. Redaction runs FIRST, so a secret
  // removed from a complete payload is never mistaken for truncation.
  const stdout = capAndRedactWithFlag(result.stdout);
  const stderr = capAndRedactWithFlag(result.stderr);
  return {
    argv,
    status: result.status,
    stdout: stdout.text,
    stderr: stderr.text,
    timedOut: result.timedOut === true,
    stdoutTruncated: result.outputTruncated === true || stdout.truncated,
    stderrTruncated: result.stderrTruncated === true || stderr.truncated,
  };
}

/**
 * Session states whose durable B→C result ref can be read by host tools.
 * `APPLIED` is included so an applied result stays inspectable.
 */
const RESULT_READABLE_STATES: readonly SessionState[] = [
  "RESULT_READY",
  "RETAINED",
  "APPLIED",
];

interface ResultRefPolicy {
  /** Acceptable session states for the caller. */
  states: readonly SessionState[];
  /** Fail-closed error prefix, e.g. "cannot commit" / "cannot read result". */
  prefix: string;
  /** Commit wording: the state gate is specifically "applied". */
  applied: boolean;
}

/** Read-op policy: any state with a durable result, read wording. */
const RESULT_READ_POLICY: ResultRefPolicy = {
  states: RESULT_READABLE_STATES,
  prefix: "cannot read result",
  applied: false,
};

/**
 * Install-op policy: any state with a durable result. Installing writes the
 * result's own diff paths into the working tree under one approval; it is not
 * the commit gate, so APPLIED is not required.
 */
const RESULT_INSTALL_POLICY: ResultRefPolicy = {
  states: RESULT_READABLE_STATES,
  prefix: "cannot install result",
  applied: false,
};

/**
 * Resolve a session's durable B→C result refs. Shared by the commit op
 * (an `APPLIED` result or an installed result whose recorded commit is present)
 * and the read op (any state with a durable result). The
 * identifier is a session id (validated as a git ref component), never an
 * arbitrary commit/tree/branch/path: the broker derives the refs from its own
 * persisted record, requires the record to be in the sandbox result namespace
 * and bound to the same project as the caller, and fails closed otherwise.
 */

/** A pinned export baseline is a full lowercase commit id (SHA-1 or SHA-256). */
const RESULT_BASELINE_COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * The baseline revision to diff against a durable result (q152 T2).
 *
 * A record that exported its result carries the EXPORT-TIME baseline commit
 * (`resultBaseline`), so a later reactivation that repoints the mutable
 * baseline ref cannot change the diffed range. A record without the field keeps
 * the previous behaviour: the baseline ref name, resolved at diff time.
 *
 * A PRESENT but malformed value is a hard refusal. It is never silently
 * replaced by the mutable ref, because that would hide exactly the range
 * substitution this pin exists to prevent.
 */
function resultBaselineRevision(record: SessionRecord, prefix: string): string {
  const pinned = record.resultBaseline;
  if (pinned === undefined) return record.baselineRef ?? baselineRef(record.sessionID);
  if (!RESULT_BASELINE_COMMIT_RE.test(pinned)) {
    throw new StateError(
      `${prefix}: stored result baseline is malformed; refusing to diff an unverified range`,
    );
  }
  return pinned;
}

/**
 * The export-time baseline commit to pin with a fresh result ref (q152 T2/T4).
 *
 * Sourcing order, identical at every export site: (1) a FRESH store read's
 * broker-attested `snapshotIdentity.commit` - written by the same transition
 * that moved the result ref, so no race and no spawn; (2) otherwise a read-only
 * resolve of the record's baseline ref through the shared capped spawn,
 * project-bound through the registered project's directory.
 *
 * There is no third source: a fresh export is PINNED or REFUSED. A result
 * published without its baseline would later be diffed against the mutable
 * baseline ref, silently substituting B'->C for the exported B->C (F2), so an
 * unresolvable baseline is a typed refusal rather than an unpinned export. A
 * later read of the mutable ref is never a source.
 */
async function exportBaselineCommit(
  ctx: OpContext,
  sessionID: string,
): Promise<string> {
  const fresh = ctx.store.get(sessionID);
  const snapshotCommit = (fresh as SessionRecordWithSnapshotIdentity | undefined)?.snapshotIdentity
    ?.commit;
  if (snapshotCommit !== undefined && RESULT_BASELINE_COMMIT_RE.test(snapshotCommit)) {
    return snapshotCommit;
  }
  if (!fresh) {
    throw new StateError(
      `refusing to publish an unpinned result: session ${sessionID} has no record to read a baseline ref from`,
    );
  }
  if (fresh.projectID === undefined) {
    throw new StateError(
      `refusing to publish an unpinned result: session ${sessionID} is not bound to a registered project, so its baseline ref cannot be resolved`,
    );
  }
  const refName = fresh.baselineRef ?? baselineRef(sessionID);
  let resolved: HostStepResult;
  try {
    const repoDir = projectDirFor(ctx, fresh.projectID);
    resolved = await runHostStep(
      ctx,
      ["git", "rev-parse", "--verify", `${refName}^{commit}`],
      repoDir,
      30_000,
    );
  } catch (err) {
    throw new StateError(
      `refusing to publish an unpinned result: the baseline ref ${refName} could not be resolved ` +
        `(${err instanceof Error ? err.message : String(err)})`,
    );
  }
  const commit = resolved.status === 0 ? resolved.stdout.trim().toLowerCase() : "";
  if (!RESULT_BASELINE_COMMIT_RE.test(commit)) {
    const why = resolved.timedOut
      ? "the resolve timed out"
      : `status ${resolved.status}${resolved.stderr.trim() === "" ? "" : `, ${resolved.stderr.trim()}`}`;
    throw new StateError(
      `refusing to publish an unpinned result: the baseline ref ${refName} did not resolve to a commit (${why})`,
    );
  }
  return commit;
}

function resolveResultRefs(
  ctx: OpContext,
  callerSessionID: string,
  projectID: string,
  sandboxSessionID: unknown,
  policy: ResultRefPolicy,
): { baseline: string; result: string } {
  const { states, prefix, applied } = policy;
  if (sandboxSessionID === undefined) {
    const record = recordOr404(ctx.store, callerSessionID);
    const commitEligible =
      applied &&
      Boolean(record.installedCommit) &&
      (record.state === "RESULT_READY" || record.state === "RETAINED");
    if ((!states.includes(record.state) && !commitEligible) || !record.resultRef) {
      throw new StateError(
        applied
          ? `${prefix}: no applied B→C result for this session`
          : `${prefix}: no B→C result for this session`,
      );
    }
    if (record.projectID !== projectID) {
      throw new StateError(
        applied
          ? `${prefix}: this session's applied result is not bound to this project`
          : `${prefix}: this session's result is not bound to this project`,
      );
    }
    return {
      baseline: resultBaselineRevision(record, prefix),
      result: record.resultRef,
    };
  }
  if (typeof sandboxSessionID !== "string") {
    throw new ValidationError("sandboxSessionID must be a string");
  }
  // A session id is also a git ref component and a state-file name: reject
  // anything that could traverse or name an outside ref before any lookup.
  assertRefComponent(sandboxSessionID);
  const record = recordOr404(ctx.store, sandboxSessionID);
  const commitEligible = applied && Boolean(record.installedCommit) &&
    (record.state === "RESULT_READY" || record.state === "RETAINED");
  if ((!states.includes(record.state) && !commitEligible) || !record.resultRef) {
    throw new StateError(
      applied
        ? `${prefix}: sandbox session ${sandboxSessionID} has no applied B→C result`
        : `${prefix}: sandbox session ${sandboxSessionID} has no B→C result`,
    );
  }
  if (record.projectID !== projectID) {
    throw new StateError(
      `${prefix}: sandbox session ${sandboxSessionID} is not bound to this project`,
    );
  }
  if (!record.resultRef.startsWith(`${RESULT_REF_PREFIX}/`)) {
    throw new StateError(
      `${prefix}: sandbox session ${sandboxSessionID} result ref is outside the sandbox result namespace`,
    );
  }
  return {
    baseline: resultBaselineRevision(record, prefix),
    result: record.resultRef,
  };
}

/**
 * Resolve a commit-eligible B→C result. The result is the caller's own applied
 * or recorded-installed result unless `sandboxSessionID` names the delegated
 * session whose result should be committed instead.
 */
function resolveCommitResult(
  ctx: OpContext,
  callerSessionID: string,
  projectID: string,
  sandboxSessionID: unknown,
): { baseline: string; result: string } {
  return resolveResultRefs(ctx, callerSessionID, projectID, sandboxSessionID, {
    states: ["APPLIED"],
    prefix: "cannot commit",
    applied: true,
  });
}

/**
 * Ref-scoped commit: derive exactly the resolved result's persisted B→C paths,
 * reject protected paths (S17) and an empty result, then stage/commit ONLY
 * those paths. Never `git add -A`; unrelated staged work is never swept.
 *
 * The result is the caller's own applied result unless `sandboxSessionID`
 * names the (delegated) session whose result should be committed instead.
 */
export function buildGitCommitOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as {
      projectDir?: unknown;
      message?: unknown;
      sandboxSessionID?: unknown;
    };
    authorizeHostDispatch(ctx, "gitCommit", req.sessionID, req.agent);
    const { projectID, projectRoot } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    const { baseline, result } = resolveCommitResult(
      ctx,
      req.sessionID,
      projectID,
      payload.sandboxSessionID,
    );
    const resultSessionID = (payload.sandboxSessionID ?? req.sessionID) as string;
    const resultRecord = recordOr404(ctx.store, resultSessionID);
    const resolvedResult = await runHostStep(
      ctx,
      buildResultCommitArgv(result),
      projectRoot,
      60_000,
    );
    const resultCommit = resolvedResult.stdout.trim().toLowerCase();
    if (resolvedResult.status !== 0 || !/^[0-9a-f]{40}$/.test(resultCommit)) {
      throw new StateError("cannot commit: result ref commit could not be resolved");
    }
    if (
      resultRecord.installedCommit &&
      resultRecord.installedCommit !== resultCommit
    ) {
      throw new StateError(
        "cannot commit: installed result commit no longer matches the result ref",
      );
    }
    const changed = await changedPathsBetween(ctx, projectID, baseline, result);
    if (changed.length === 0) {
      throw new StateError("refusing to commit: the B→C result is empty");
    }
    const rejected = checkProtectedPaths(changed, [
      ...ctx.config.protectedPaths,
      ...ctx.config.protectedSecurityFiles,
    ]);
    if (rejected.length > 0) {
      throw new StateError(
        `refusing to commit protected paths (S17): ${rejected.join(", ")}`,
      );
    }
    if (resultRecord.committedCommit) {
      return {
        committed: false,
        alreadyCommitted: true,
        committedCommit: resultRecord.committedCommit,
        paths: changed,
        steps: [],
      };
    }
    let retryParentCommit: string | undefined;
    if (resultRecord.pendingCommit) {
      const intent = resultRecord.pendingCommit;
      if (intent.resultCommit !== resultCommit) {
        throw new StateError("cannot commit: pending commit intent no longer matches the result ref");
      }
      const headResult = await runHostStep(ctx, ["git", "rev-parse", "HEAD"], projectRoot);
      const head = headResult.stdout.trim().toLowerCase();
      if (headResult.status !== 0 || !/^[0-9a-f]{40}$/.test(head)) {
        throw new StateError("cannot commit: pending commit HEAD could not be determined");
      }
      if (head === intent.parentCommit) {
        // The prior git commit did not advance HEAD; retry the commit below.
        retryParentCommit = head;
      } else {
        const parentResult = await runHostStep(ctx, ["git", "rev-parse", "HEAD^"], projectRoot);
        const parent = parentResult.stdout.trim().toLowerCase();
        if (
          parentResult.status !== 0 ||
          !/^[0-9a-f]{40}$/.test(parent) ||
          parent !== intent.parentCommit
        ) {
          throw new StateError(
            "cannot commit: pending commit state is ambiguous; stop the broker and follow the exact pendingCommit recovery procedure in docs/TODO.md",
          );
        }
        const treeResult = await runHostStep(
          ctx,
          ["git", "diff", "--quiet", resultCommit, "HEAD", "--", ...changed],
          projectRoot,
        );
        if (treeResult.status !== 0) {
          throw new StateError(
            "cannot commit: HEAD does not carry the pending result; stop the broker and follow the pendingCommit recovery procedure in docs/TODO.md",
          );
        }
        await finalizeLandedCommit(ctx, resultSessionID, resultCommit, head);
        return {
          committed: false,
          alreadyCommitted: true,
          committedCommit: head,
          paths: changed,
          steps: [],
        };
      }
    }
    const parentCommit = retryParentCommit ?? await (async () => {
      const parentResult = await runHostStep(ctx, ["git", "rev-parse", "HEAD"], projectRoot);
      const parent = parentResult.stdout.trim().toLowerCase();
      if (parentResult.status !== 0 || !/^[0-9a-f]{40}$/.test(parent)) {
        throw new StateError("cannot commit: current HEAD could not be recorded before commit");
      }
      return parent;
    })();
    const deleted = await assertWorktreeMatchesResult(ctx, projectID, projectRoot, baseline, result, changed);
    await assertNoOtherStagedContent(ctx, projectRoot, result, changed);
    ctx.store.touch(resultSessionID, {
      pendingCommit: { resultCommit, parentCommit },
    });
    const steps = buildGitCommitArgv({
      paths: changed,
      deleted,
      message: payload.message as string,
    });
    const results: HostStepResult[] = [];
    for (const argv of steps) {
      const step = await runHostStep(ctx, argv, projectRoot);
      results.push(step);
      if (step.status !== 0) {
        throw new MsbError(`git commit failed (${gitSubcommand(argv) ?? argv[1]}): ${step.stderr}`);
      }
    }
    const committedHead = await runHostStep(ctx, ["git", "rev-parse", "HEAD"], projectRoot);
    const committedCommit = committedHead.stdout.trim().toLowerCase();
    if (committedHead.status !== 0 || !/^[0-9a-f]{40}$/.test(committedCommit)) {
      throw new StateError("git commit succeeded but its committed HEAD could not be recorded");
    }
    await finalizeLandedCommit(ctx, resultSessionID, resultCommit, committedCommit);
    return {
      committed: true,
      alreadyCommitted: false,
      committedCommit,
      paths: changed,
      steps: results,
    };
  };
}

/**
 * The read-policy refusal for a session with no readable result. Only this
 * exact wording licenses the SANDBOX_ACTIVE durable-ref fallback below: every
 * other failure (project binding, malformed id, ...) keeps its original error.
 */
function isNoReadableResultError(err: unknown, sandboxSessionID: unknown): boolean {
  if (!(err instanceof StateError)) return false;
  if (sandboxSessionID === undefined) {
    return err.message === "cannot read result: no B→C result for this session";
  }
  if (typeof sandboxSessionID !== "string") return false;
  return (
    err.message === `cannot read result: sandbox session ${sandboxSessionID} has no B→C result`
  );
}

/**
 * Read-only resolution of a session's B→C result refs.
 *
 * A reactivation can leave a durable result on disk
 * (`refs/opencode-sandbox/result/<id>`) while the record is SANDBOX_ACTIVE and
 * no longer advertises the ref. That exported result is still readable, so the
 * read op falls back to the canonical broker-derived ref for exactly that
 * state. Nothing else is widened: only the read-policy "no B→C result" wording
 * triggers it; the record must exist, be bound to the caller's project and be
 * SANDBOX_ACTIVE; a non-canonical stored ref is never "healed"; the ref is
 * verified read-only first and any failure rethrows the ORIGINAL error.
 */
async function resolveReadResultRefs(
  ctx: OpContext,
  callerSessionID: string,
  projectID: string,
  projectRoot: string,
  sandboxSessionID: unknown,
): Promise<{ baseline: string; result: string }> {
  try {
    return resolveResultRefs(
      ctx,
      callerSessionID,
      projectID,
      sandboxSessionID,
      RESULT_READ_POLICY,
    );
  } catch (err) {
    if (!isNoReadableResultError(err, sandboxSessionID)) throw err;
    const sessionID =
      sandboxSessionID === undefined ? callerSessionID : (sandboxSessionID as string);
    const record = ctx.store.get(sessionID);
    // Project binding is checked BEFORE any git spawn, and an undefined
    // projectID never matches: the fallback fails closed.
    if (
      record === undefined ||
      record.projectID !== projectID ||
      record.state !== "SANDBOX_ACTIVE"
    ) {
      throw err;
    }
    const canonical = resultRef(sessionID);
    if (record.resultRef !== undefined && record.resultRef !== canonical) throw err;
    // Read-only probe of the broker-derived ref. The probe is the only spawn
    // this fallback adds and it never mutates the working tree, index or refs.
    const resolved = await runHostStep(
      ctx,
      buildResultCommitArgv(canonical),
      projectRoot,
      60_000,
    );
    const commit = resolved.stdout.trim().toLowerCase();
    if (
      resolved.status !== 0 ||
      resolved.timedOut ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)
    ) {
      // The probe's stdout/stderr is discarded: the original refusal survives
      // byte for byte.
      throw err;
    }
    // A field-absent record keeps the pre-T2 read behaviour: the mutable
    // baseline ref, resolved at diff time. Such a record is either a pre-T2
    // export or a post-T2 export whose sourcing yielded no commit; if the
    // baseline ref is repointed after the export, the diffed range moves with
    // it (B'->C instead of B->C). The limitation is visible in the payload's
    // baseline identity fields; nothing is inferred and nothing is persisted.
    // legacy record without resultBaseline: diff against the current baseline ref, which may have moved; re-export for an exact result
    const baseline =
      record.resultBaseline === undefined
        ? (record.baselineRef ?? baselineRef(sessionID))
        : resultBaselineRevision(record, "cannot read result");
    return {
      baseline,
      result: canonical,
    };
  }
}

export function buildSandboxResultOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as {
      projectDir?: unknown;
      sandboxSessionID?: unknown;
      compareSandboxSessionID?: unknown;
    };
    authorizeHostDispatch(ctx, "sandboxResult", req.sessionID, req.agent);
    const { projectID, projectRoot } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    const { baseline, result } = await resolveReadResultRefs(
      ctx,
      req.sessionID,
      projectID,
      projectRoot,
      payload.sandboxSessionID,
    );
    // Resolve the comparison ref BEFORE any spawn so a bad second session
    // fails closed without touching git.
    let comparison: { sessionID: string; result: string } | null = null;
    if (payload.compareSandboxSessionID !== undefined) {
      const other = await resolveReadResultRefs(
        ctx,
        req.sessionID,
        projectID,
        projectRoot,
        payload.compareSandboxSessionID,
      );
      comparison = {
        sessionID: payload.compareSandboxSessionID as string,
        result: other.result,
      };
    }
    const sessionID =
      payload.sandboxSessionID === undefined
        ? req.sessionID
        : (payload.sandboxSessionID as string);
    const readResult = await readSandboxResult(ctx, projectRoot, sessionID, baseline, result, comparison);
    const completePatch = await ctx.git.spawn(buildResultPatchArgv(baseline, result), { cwd: projectRoot, timeoutMs: 60_000, maxOutputBytes: GIT_OUTPUT_MAX_BYTES });
    const patchBytes = Buffer.byteLength(completePatch.stdout, "utf8");
    // The spawn's explicit byte-truncation flag is authoritative (Tier 4 item
    // 56): a complete patch of exactly the cap is NOT truncated, and a
    // non-ASCII patch is never falsely refused on a UTF-16 vs UTF-8 mismatch.
    const patchComplete = completePatch.status === 0 && completePatch.outputTruncated !== true;
    const patchMetrics: SandboxResultPatchMetrics = {
      ...(patchComplete ? { patchBytes } : {}),
      rawPatchTruncated: !patchComplete,
      authoredChangedLines: readResult.changedPaths.reduce(
        (total, change) => total + (change.added ?? 0) + (change.removed ?? 0),
        0,
      ),
    };
    let applyPreviewFiles: ApplyPreviewFiles | undefined;
    if (patchComplete) {
      try {
        applyPreviewFiles = ensureCompleteApplyPreview(ctx.config.stateDir, sessionID, completePatch.stdout);
      } catch {
        // The install approval guard refuses a truncated preview without this artifact.
      }
    }
    // Tier 4 item 57: the inline preview (`readResult.patch`) is read through a
    // SEPARATE spawn of the SAME argv at the SAME cap, so when that spawn
    // dropped a tail the preview lost it too even though `readPatch`'s
    // redaction check cannot observe it. Fold the spawn flag into the signal.
    const patchTruncated = readResult.patchTruncated || completePatch.outputTruncated === true;
    return { ...readResult, patchTruncated, ...patchMetrics, ...(applyPreviewFiles ? { applyPreviewFiles } : {}) };
  };
}

/**
 * True only when every compared path in the worktree has the result's content and
 * mode, and every deleted path is absent. The comparison reads a throwaway index
 * seeded from the result, because an install never stages: against the real index
 * a new file is untracked and `git diff` reports it as deleted.
 */
async function worktreeHoldsResult(
  ctx: OpContext,
  projectRoot: string,
  result: string,
  comparePaths: readonly string[],
  deletePaths: readonly string[],
): Promise<boolean> {
  const deleted = new Set(deletePaths);
  const present = new Set(comparePaths.filter((path) => !deleted.has(path)));
  const kept = (path: string): boolean =>
    deletedPathIsPresent(projectRoot, path, "cannot install result") && !replacedByResultDirectory(projectRoot, path, present);
  if (deletePaths.some(kept)) return false;
  const comparison = await diffWorktreeWithResult(ctx, projectRoot, result, ["--quiet"], comparePaths.map(literalPathspec));
  return comparison.status === 0;
}

/**
 * True when a deleted path is still in the worktree. `git diff` cannot see one that
 * is present but untracked. A directory there also counts; the commit check alone
 * accepts one that holds only new result files.
 */
function deletedPathIsPresent(projectRoot: string, path: string, prefix: string): boolean {
  try {
    lstatSync(join(projectRoot, path));
    return true;
  } catch (error) {
    // ENOTDIR: a file replaced the parent directory, so the path is absent too.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw new StateError(`${prefix}: cannot inspect ${path}`);
  }
}

/** True when a deleted file is now the directory that holds new result files (`present`), and nothing else. */
function replacedByResultDirectory(projectRoot: string, path: string, present: ReadonlySet<string>): boolean {
  const target = join(projectRoot, path);
  return (
    deletedPathIsPresent(projectRoot, path, "cannot inspect the result") &&
    lstatSync(target).isDirectory() &&
    readdirSync(target).length > 0 &&
    !directoryHoldsOther(projectRoot, path, present)
  );
}

/**
 * Refuse a commit when the worktree does not hold the reviewed result at every
 * result path: `git commit -- <paths>` takes the worktree content, so a later
 * edit would land under the result's record. Writes nothing to the repository.
 * Returns the paths that the result deletes.
 */
async function assertWorktreeMatchesResult(
  ctx: OpContext,
  projectID: string,
  projectRoot: string,
  baseline: string,
  result: string,
  changed: readonly string[],
): Promise<string[]> {
  const prefix = "cannot commit";
  const deletePaths = await changedPathsBetween(ctx, projectID, baseline, result, true);
  const differing = await diffWorktreeWithResult(ctx, projectRoot, result, ["--name-only", "-z"], changed.map(literalPathspec), prefix);
  const parsed = parseNulDelimitedPaths(differing.stdout);
  if (differing.status !== 0 || differing.stdoutTruncated || !parsed.complete) {
    throw new StateError(`${prefix}: cannot compare the worktree with the result`);
  }
  const deleted = new Set(deletePaths);
  const present = new Set(changed.filter((path) => !deleted.has(path)));
  const kept = deletePaths.filter((path) => deletedPathIsPresent(projectRoot, path, prefix) && !replacedByResultDirectory(projectRoot, path, present));
  const named = [...new Set([...parsed.paths, ...kept])].sort();
  if (named.length === 0) return deletePaths;
  const more = named.length > 10 ? ` and ${named.length - 10} more` : "";
  throw new StateError(
    `${prefix}: the worktree differs from the result at: ${named.slice(0, 10).join(", ")}${more}. ` +
      "Restore the result content, or export the edits as a new result.",
  );
}

/**
 * `git add` and `git commit -- <paths>` replace the index entry of each result path. Refuse when an entry
 * holds content that is neither in HEAD nor in the result: only the index holds that content.
 */
async function assertNoOtherStagedContent(
  ctx: OpContext,
  projectRoot: string,
  result: string,
  changed: readonly string[],
): Promise<void> {
  const stagedAgainst = async (commit: string): Promise<string[]> => {
    const listed = await runHostStep(
      ctx,
      ["git", "diff", "--cached", "--name-only", "--no-renames", "-z", commit, "--", ...changed.map(literalPathspec)],
      projectRoot,
      60_000,
    );
    const parsed = parseNulDelimitedPaths(listed.stdout);
    if (listed.status !== 0 || listed.stdoutTruncated || !parsed.complete) {
      throw new StateError("cannot commit: cannot compare the index with the result");
    }
    return parsed.paths;
  };
  const notResult = new Set(await stagedAgainst(result));
  const named = (await stagedAgainst("HEAD")).filter((path) => notResult.has(path)).sort();
  if (named.length === 0) return;
  const more = named.length > 10 ? ` and ${named.length - 10} more` : "";
  throw new StateError(
    `cannot commit: the index holds different staged content at: ${named.slice(0, 10).join(", ")}${more}. ` +
      "The owner must commit or unstage that content first.",
  );
}

/** `git diff <options> <result> -- <paths>` against a throwaway index seeded from the result. */
async function diffWorktreeWithResult(
  ctx: OpContext,
  projectRoot: string,
  result: string,
  options: readonly string[],
  paths: readonly string[],
  prefix = "cannot install result",
): Promise<HostStepResult> {
  const tmpDir = join(ctx.config.stateDir, "tmp");
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const index = join(tmpDir, `install-proof-${randomUUID()}.index`);
  // Pin core.fileMode: with the repository value `false`, git ignores a mode difference.
  const env = {
    GIT_INDEX_FILE: index,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.fileMode",
    GIT_CONFIG_VALUE_0: "true",
  };
  try {
    const seeded = await runHostStep(ctx, ["git", "read-tree", result], projectRoot, 60_000, env);
    if (seeded.status !== 0) {
      throw new StateError(
        `${prefix}: cannot read the result tree (${trimErr(seeded.stderr)})`,
      );
    }
    return await runHostStep(
      ctx,
      ["git", "diff", ...options, result, "--", ...paths],
      projectRoot,
      60_000,
      env,
    );
  } finally {
    rmSync(index, { force: true });
  }
}

/**
 * True when a directory holds an entry, at any depth, that is not a listed path.
 * An empty subdirectory is such an entry. Never follows a symlink.
 */
function directoryHoldsOther(projectRoot: string, directory: string, listed: ReadonlySet<string>): boolean {
  return readdirSync(join(projectRoot, directory), { withFileTypes: true }).some((entry) => {
    const path = `${directory}/${entry.name}`;
    if (!entry.isDirectory()) return !listed.has(path);
    return readdirSync(join(projectRoot, path)).length === 0 || directoryHoldsOther(projectRoot, path, listed);
  });
}

/**
 * Refuse an install that would replace host content that the baseline does not
 * have. The baseline check cannot see it: `git diff` does not report an untracked
 * path. `git restore` replaces a file, a whole directory at a new path, and a file
 * or symlink at one of its parents. A file that already has the result's content
 * and mode is not a conflict. Paths that the result deletes passed the baseline check.
 */
async function assertNewPathsFree(
  ctx: OpContext,
  projectRoot: string,
  result: string,
  newPaths: readonly string[],
  deletePaths: readonly string[],
): Promise<void> {
  const deleted = new Set(deletePaths);
  const conflicts = new Set<string>();
  const present: string[] = [];
  for (const path of newPaths) {
    const parts = path.split("/");
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const current = parts.slice(0, depth).join("/");
      const entry = lstatSync(join(projectRoot, current), { throwIfNoEntry: false });
      if (entry === undefined) break;
      const isTarget = depth === parts.length;
      if (entry.isDirectory()) {
        if (isTarget && directoryHoldsOther(projectRoot, current, deleted)) conflicts.add(`${current}/`);
        continue;
      }
      if (isTarget) present.push(current);
      else if (!deleted.has(current)) conflicts.add(current);
      break;
    }
  }
  if (present.length > 0) {
    const differing = await diffWorktreeWithResult(ctx, projectRoot, result, ["--name-only", "-z"], present.map(literalPathspec));
    const parsed = parseNulDelimitedPaths(differing.stdout);
    if (differing.status !== 0 || differing.stdoutTruncated || !parsed.complete) {
      throw new StateError("cannot install result: cannot compare host files at new result paths");
    }
    for (const path of parsed.paths) conflicts.add(path);
  }
  if (conflicts.size === 0) return;
  const named = [...conflicts].sort();
  const more = named.length > 10 ? ` and ${named.length - 10} more` : "";
  throw new StateError(
    `cannot install result: the install would replace host files that are not in the baseline: ${named.slice(0, 10).join(", ")}${more}. ` +
      "Move or remove them, then install again.",
  );
}

/**
 * The ancestor that makes a deleted path's parent absent: a missing directory, or
 * a regular file that the result itself puts there. Undefined for an existing
 * parent, a symlink, or any other entry: the containment guard judges those.
 */
function absentDeleteAncestor(
  projectRoot: string,
  path: string,
  restorePaths: readonly string[],
): string | undefined {
  const parts = path.split("/");
  for (let depth = 1; depth < parts.length; depth += 1) {
    const ancestor = parts.slice(0, depth).join("/");
    const entry = lstatSync(join(projectRoot, ancestor), { throwIfNoEntry: false });
    if (entry === undefined) return ancestor;
    if (!entry.isDirectory()) {
      return entry.isFile() && restorePaths.includes(ancestor) ? ancestor : undefined;
    }
  }
  return undefined;
}

const installLocks = new WeakMap<object, Map<string, Promise<unknown>>>();

/**
 * Run the installs into one project one after the other. The server lock is per
 * caller session, so without this two callers can both pass the baseline check
 * and the second restore then replaces the content of the first.
 */
async function withInstallLock<T>(ctx: OpContext, projectRoot: string, fn: () => Promise<T>): Promise<T> {
  const locks = installLocks.get(ctx.store) ?? new Map<string, Promise<unknown>>();
  installLocks.set(ctx.store, locks);
  const next = (locks.get(projectRoot) ?? Promise.resolve()).then(fn, fn);
  locks.set(projectRoot, next);
  try {
    return await next;
  } finally {
    if (locks.get(projectRoot) === next) locks.delete(projectRoot);
  }
}

/**
 * T2 install (approval-gated host mutation): write exactly the resolved B→C
 * result's own diff paths into the host working tree. The broker derives every
 * path from the persisted baseline/result refs; the caller never supplies a ref
 * or a path list. Fixed argv only: `git restore --source=<result> --worktree`
 * restores the working tree and never stages the index. The single human
 * approval is the manual review, so S17 paths surface through it rather than
 * being rejected (unlike gitCommit, which rejects them). No worker activation.
 */
export function buildSandboxResultInstallOp(ctx: OpContext): OpHandler {
  return async (req) => {
    authorizeHostDispatch(ctx, "sandboxResultInstall", req.sessionID, req.agent);
    const payload = payloadOf(req) as { projectDir?: unknown; expectedResultCommit?: unknown };
    assertExpectedResultCommit(payload.expectedResultCommit);
    const { projectRoot } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    return withInstallLock(ctx, projectRoot, () => sandboxResultInstallOp(ctx, req));
  };
}

/** The install body; ALWAYS runs under the project's install lock. */
async function sandboxResultInstallOp(ctx: OpContext, req: BrokerRequestEnvelope): Promise<unknown> {
    const payload = payloadOf(req) as {
      projectDir?: unknown;
      sandboxSessionID?: unknown;
      expectedResultCommit?: unknown;
    };
    assertExpectedResultCommit(payload.expectedResultCommit);
    const expectedResultCommit = payload.expectedResultCommit;
    const { projectID, projectRoot } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    const { baseline, result: resultRefName } = resolveResultRefs(
      ctx,
      req.sessionID,
      projectID,
      payload.sandboxSessionID,
      RESULT_INSTALL_POLICY,
    );
    const resultSessionID = (payload.sandboxSessionID ?? req.sessionID) as string;
    const resultRecord = recordOr404(ctx.store, resultSessionID);
    if (
      resultRecord.installedCommit !== undefined &&
      resultRecord.installedCommit !== expectedResultCommit
    ) {
      throw new StateError(
        "cannot install result: stored installed commit does not match the requested result commit",
      );
    }
    const resolvedCommit = await runHostStep(
      ctx,
      buildResultCommitArgv(resultRefName),
      projectRoot,
      60_000,
    );
    if (resolvedCommit.status !== 0) {
      throw new StateError(
        `cannot install result: cannot resolve the result ref commit (${trimErr(resolvedCommit.stderr)})`,
      );
    }
    const resultCommit = resolvedCommit.stdout.trim().toLowerCase();
    if (resultCommit !== expectedResultCommit) {
      throw new StateError(
        `cannot install result: the result ref moved since the preview (result-commit-mismatch): expectedResultCommit ${expectedResultCommit}, resolved ${resultCommit}`,
      );
    }
    // The approval is of this commit. The ref can move while the install runs (its
    // writer can finish again), so every later read and write names the commit.
    const result = resultCommit;
    assertStageNotRejected(ctx, resultRecord);
    const changed = await changedPathsBetween(ctx, projectID, baseline, result);
    if (changed.length === 0) {
      throw new StateError("cannot install result: the B→C result is empty");
    }
    const rejectedProtected = checkProtectedPaths(changed, [
      ...ctx.config.protectedPaths, // S7; S17 paths stay installable after the manual review
      ...planRootPatterns(ctx.config),
    ]);
    if (rejectedProtected.length > 0) {
      throw new StateError(
        `cannot install result: result touches protected paths: ${rejectedProtected.join(", ")}`,
      );
    }
    const rawChanges = await rawChangesBetween(ctx, projectID, baseline, result);
    const rawPaths = rawChanges.map((change) => change.path).sort();
    const sortedChanged = [...changed].sort();
    if (
      rawPaths.length !== sortedChanged.length ||
      rawPaths.some((path, index) => path !== sortedChanged[index])
    ) {
      throw new StateError(
        "cannot install result: raw metadata disagrees with the changed-path list",
      );
    }
    const unsafe = rawChanges
      .filter((change) => change.kind === "symlink" || change.kind === "submodule")
      .map((change) => `${change.kind}:${change.path}`);
    if (unsafe.length > 0) {
      throw new StateError(
        `cannot install result: unsafe symlink/submodule changes: ${unsafe.join(", ")}`,
      );
    }
    const { restorePaths, deletePaths } = planSandboxResultInstall(rawChanges);
    const alreadyInstalled = { installed: true, alreadyInstalled: true, resultRef: resultRefName, resultCommit };
    if (resultRecord.installedCommit !== undefined) {
      if (!(await worktreeHoldsResult(ctx, projectRoot, result, changed, deletePaths))) {
        throw new StateError(
          "cannot install result: stored installed marker is stale; worktree does not match the result ref",
        );
      }
      return alreadyInstalled;
    }
    // The result can already be in the worktree without the marker (an interrupted
    // install or an owner restore). Then record the marker and write nothing.
    const recordIfHeld = async (absentAncestors: readonly string[] = []): Promise<boolean> => {
      const compared = [...new Set([...changed, ...absentAncestors])];
      if (!(await worktreeHoldsResult(ctx, projectRoot, result, compared, deletePaths))) return false;
      ctx.store.touch(resultSessionID, { installedCommit: expectedResultCommit });
      return true;
    };
    // The containment guard refuses a deletion with no parent directory. That is
    // the applied state only if the result has nothing else below that directory,
    // so the proof also compares the absent ancestor.
    const absent = new Map<string, string>();
    for (const path of deletePaths) {
      const ancestor = absentDeleteAncestor(projectRoot, path, restorePaths);
      if (ancestor !== undefined) absent.set(path, ancestor);
    }
    // A directory of result files at a deleted path is the applied state or a divergence; the baseline check below decides.
    const present = new Set(restorePaths);
    assertResultDeleteTargetsContained(
      projectRoot,
      deletePaths.filter((path) => !absent.has(path) && !replacedByResultDirectory(projectRoot, path, present)),
    );
    if (absent.size > 0) {
      if (await recordIfHeld([...absent.values()])) return alreadyInstalled;
      assertResultDeleteTargetsContained(projectRoot, [...absent.keys()]);
    }
    const targetPaths = [...new Set([...restorePaths, ...deletePaths])].sort();
    if (targetPaths.length > 0) {
      const baselineCheck = await runHostStep(
        ctx,
        ["git", "diff", "--quiet", baseline, "--", ...targetPaths.map(literalPathspec)],
        projectRoot,
      );
      if (baselineCheck.status === 1) {
        const divergent = await runHostStep(
          ctx,
          ["git", "diff", "--name-only", "-z", baseline, "--", ...targetPaths.map(literalPathspec)],
          projectRoot,
        );
        if (divergent.status !== 0) {
          throw new StateError(
            `cannot install result: cannot identify baseline divergence (${trimErr(divergent.stderr)})`,
          );
        }
        const parsed = parseNulDelimitedPaths(divergent.stdout);
        if (!parsed.complete || parsed.paths.length === 0) {
          throw new StateError("cannot install result: cannot identify baseline divergence");
        }
        if (await recordIfHeld()) return alreadyInstalled;
        throw new StateError(
          `cannot install result: working tree diverged from baseline at: ${parsed.paths.join(", ")}`,
        );
      }
      if (baselineCheck.status !== 0) {
        throw new StateError(
          `cannot install result: baseline check failed (${trimErr(baselineCheck.stderr)})`,
        );
      }
    }
    const newPaths = rawChanges.filter((change) => change.kind === "added").map((change) => change.path);
    await assertNewPathsFree(ctx, projectRoot, result, newPaths, deletePaths);
    // A rejection can land during the checks above. Read the decision again directly before the write.
    assertStageNotRejected(ctx, resultRecord);
    const steps: HostStepResult[] = [];
    // A deleted file that the result replaces with a directory must go first: `git restore` would replace it, and
    // the later `rm` would then fail on the new directory with the install half done.
    const replacedByDirectory = deletePaths.filter((path) => restorePaths.some((other) => other.startsWith(`${path}/`)));
    const removePaths = async (paths: readonly string[]): Promise<void> => {
      if (paths.length === 0) return;
      const deleted = await runHostStep(ctx, buildResultDeleteArgv(paths), projectRoot);
      steps.push(deleted);
      if (deleted.status !== 0) {
        throw new MsbError(`cannot install result: deleting removed paths failed (${trimErr(deleted.stderr)})`);
      }
    };
    await removePaths(replacedByDirectory);
    if (restorePaths.length > 0) {
      const restore = await runHostStep(
        ctx,
        buildResultRestoreArgv(result, restorePaths),
        projectRoot,
      );
      steps.push(restore);
      if (restore.status !== 0) {
        throw new MsbError(`cannot install result: git restore failed (${trimErr(restore.stderr)})`);
      }
    }
    await removePaths(deletePaths.filter((path) => !replacedByDirectory.includes(path)));
    ctx.store.touch(resultSessionID, { installedCommit: expectedResultCommit });
    return {
      installed: true,
      alreadyInstalled: false,
      resultRef: resultRefName,
      resultCommit,
      paths: changed,
      restoredPaths: restorePaths,
      deletedPaths: deletePaths,
      steps,
    };
}

function assertResultDeleteTargetsContained(projectRoot: string, paths: readonly string[]): void { for (const path of paths) { const target = resolve(projectRoot, path); let parentRealPath: string; try { parentRealPath = realpathSync(dirname(target)); } catch { throw new StateError(`cannot install result: result-delete-parent-unavailable: cannot resolve parent for ${path}`); } if (!isWithin(projectRoot, parentRealPath)) throw new StateError(`cannot install result: result-delete-parent-escape: resolved parent for ${path} is outside the project`); try { if (!lstatSync(target).isFile()) throw new StateError(`cannot install result: result-delete-not-regular-file: ${path}`); } catch (error) { if (error instanceof StateError) throw error; if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new StateError(`cannot install result: result-delete-target-unavailable: cannot inspect ${path}`); } } }
/** Clear one session's pending host-commit intent after explicit approval. */
export function buildGitClearCommitIntentOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as { projectDir?: unknown; sandboxSessionID?: unknown };
    authorizeHostDispatch(ctx, "gitClearCommitIntent", req.sessionID, req.agent);
    const { projectID } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    resolveCommitResult(ctx, req.sessionID, projectID, payload.sandboxSessionID);
    const sessionID = (payload.sandboxSessionID ?? req.sessionID) as string;
    const record = recordOr404(ctx.store, sessionID);
    const intent = record.pendingCommit;
    if (!intent) throw new StateError("cannot clear commit intent: session has no pending commit intent");
    ctx.store.touch(sessionID, { pendingCommit: undefined });
    return { cleared: true, resultCommit: intent.resultCommit, parentCommit: intent.parentCommit };
  };
}

/**
 * Guarded push: the broker resolves branch/upstream/ahead itself and refuses
 * every unsafe condition BEFORE spawning the push.
 */
export function buildGitPushOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as {
      projectDir?: unknown;
      remote?: unknown;
      setUpstream?: unknown;
      allowProtectedBranch?: unknown;
      preview?: unknown;
      expectedBranch?: unknown;
      expectedHead?: unknown;
    };
    authorizeHostDispatch(ctx, "gitPush", req.sessionID, req.agent);
    const { projectRoot } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    const remote = payload.remote === undefined ? "origin" : payload.remote;
    if (typeof remote !== "string") {
      throw new ValidationError("remote must be a string");
    }
    if (payload.setUpstream !== undefined && typeof payload.setUpstream !== "boolean") {
      throw new ValidationError("setUpstream must be a boolean");
    }
    if (
      payload.allowProtectedBranch !== undefined &&
      typeof payload.allowProtectedBranch !== "boolean"
    ) {
      throw new ValidationError("allowProtectedBranch must be a boolean");
    }
    if (payload.preview !== undefined && typeof payload.preview !== "boolean") {
      throw new ValidationError("preview must be a boolean");
    }
    const { expectedBranch, expectedHead } = payload;
    if (expectedBranch !== undefined) assertGitBranch(expectedBranch);
    if (expectedHead !== undefined && (typeof expectedHead !== "string" || !/^[0-9a-f]{40}$/.test(expectedHead))) {
      throw new ValidationError("expectedHead must be a full lowercase 40-hex commit id");
    }
    const head = await runHostStep(
      ctx,
      ["git", "symbolic-ref", "--short", "-q", "HEAD"],
      projectRoot,
      60_000,
    );
    const branch = head.status === 0 ? head.stdout.trim() : null;
    let upstream: string | null = null;
    if (branch !== null) {
      const up = await runHostStep(
        ctx,
        ["git", "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
        projectRoot,
        60_000,
      );
      upstream = up.status === 0 ? up.stdout.trim() : null;
    }
    let ahead = 0;
    if (branch !== null) {
      const count = await runHostStep(
        ctx,
        ["git", "rev-list", "--count", upstream !== null ? `${upstream}..HEAD` : "HEAD"],
        projectRoot,
        60_000,
      );
      if (count.status === 0) ahead = Number.parseInt(count.stdout.trim(), 10) || 0;
    }
    const argv = buildGitPushArgv({
      branch,
      upstream,
      ahead,
      remote,
      setUpstream: payload.setUpstream === true,
      allowProtectedBranch: payload.allowProtectedBranch === true,
      ...(expectedHead === undefined ? {} : { commit: expectedHead }),
    });
    // The owner approves one branch at one commit: the preview names both, and the push refuses when either moved.
    if (payload.preview === true || expectedHead !== undefined || expectedBranch !== undefined) {
      const tip = await runHostStep(ctx, ["git", "rev-parse", "--verify", "HEAD^{commit}"], projectRoot, 60_000);
      const commit = tip.stdout.trim();
      if (tip.status !== 0 || !/^[0-9a-f]{40}$/.test(commit)) throw new StateError("cannot push: HEAD does not resolve to a commit");
      if (payload.preview === true) return { preview: true, pushed: false, branch, head: commit, remote, upstream, ahead };
      if ((expectedBranch !== undefined && expectedBranch !== branch) || (expectedHead !== undefined && expectedHead !== commit)) {
        throw new StateError(
          `cannot push: the approval was for ${expectedBranch ?? branch} at ${expectedHead ?? commit}, and the project is now on ${branch} at ${commit}; ask again`,
        );
      }
    }
    const pushed = await runHostStep(ctx, argv, projectRoot);
    if (pushed.status === 0 && expectedHead !== undefined && payload.setUpstream === true && branch !== null) {
      // The same two values that `git push --set-upstream` writes; they need no remote-tracking ref (single-branch clone).
      for (const [key, value] of [["remote", remote], ["merge", `refs/heads/${branch}`]] as const) {
        const tracking = await runHostStep(ctx, ["git", "config", "--local", `branch.${branch}.${key}`, value], projectRoot, 60_000);
        if (tracking.status !== 0) pushed.stderr += `\nthe push succeeded, but the upstream was not set: ${trimErr(tracking.stderr)}`;
      }
    }
    return {
      pushed: pushed.status === 0,
      branch,
      remote,
      upstream,
      ahead,
      stdout: pushed.stdout,
      stderr: pushed.stderr,
      status: pushed.status,
    };
  };
}

/**
 * Create one new local branch at a broker-resolved base commit (fixed argv,
 * orchestrator-only). Authorization runs BEFORE payload validation, so an
 * unauthorized caller cannot even probe the payload surface. An existing
 * branch, an invalid name, an unresolvable or flag-shaped base, and an unknown
 * payload key are refused before any branch mutation; the created ref is then
 * verified against the resolved base commit. Every step runs with the validated
 * GIT_DIR, and a switch onto a protected-path base is refused.
 */
export function buildGitBranchOp(ctx: OpContext): OpHandler {
  return async (req) => {
    authorizeHostDispatch(ctx, "gitBranch", req.sessionID, req.agent);
    const payload = payloadOf(req) as {
      projectDir?: unknown;
      name?: unknown;
      base?: unknown;
      switch?: unknown;
    };
    const { projectRoot } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    // The same validated git dir every other host git handler binds: a `.git`
    // FILE (linked worktree) is trusted only when git's own back-link agrees, so
    // a pointer forged at another repository is refused here, before any spawn.
    const env = { GIT_DIR: gitDirFor(projectRoot) };
    const run = (argv: string[]) => runHostStep(ctx, argv, projectRoot, 60_000, env);
    const name = payload.name;
    assertGitBranch(name);
    const baseRaw = payload.base;
    if (baseRaw !== undefined) {
      if (typeof baseRaw !== "string") {
        throw new ValidationError("base must be a string");
      }
      if (baseRaw.startsWith("-")) {
        throw new ValidationError("base must not start with '-'");
      }
    }
    const switchRaw = payload.switch;
    if (switchRaw !== undefined && typeof switchRaw !== "boolean") {
      throw new ValidationError("switch must be a boolean");
    }
    const switchBranch = switchRaw === true;
    const baseRef = baseRaw === undefined ? "HEAD" : baseRaw;
    const resolved = await run(["git", "rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`]);
    const baseCommit = resolved.stdout.trim().toLowerCase();
    if (resolved.status !== 0 || !/^[0-9a-f]{40}$/.test(baseCommit)) {
      throw new StateError("cannot create branch: base does not resolve to a commit");
    }
    const exists = await run(["git", "show-ref", "--verify", "--quiet", `refs/heads/${name}`]);
    if (exists.status === 0) {
      throw new StateError(`cannot create branch: '${name}' already exists`);
    }
    if (exists.status !== 1) {
      throw new StateError(
        `cannot create branch: branch existence check failed (${capAndRedact(exists.stderr).trim()})`,
      );
    }
    // A switch rewrites the working tree to `base`. Refuse when that transition
    // changes an S7/S17 protected path: the switch would write those bytes with
    // no review, exactly what commit and apply already refuse to do.
    if (switchBranch) {
      const baseDiff = await run(buildChangedPathsArgv("HEAD", baseCommit));
      if (baseDiff.status !== 0) {
        throw new StateError(
          `cannot create branch: base diff failed (${capAndRedact(baseDiff.stderr).trim()})`,
        );
      }
      // The changed-path list is the authority for the protected-path refusal.
      // A byte-capped diff can end exactly on a NUL path boundary and still
      // parse as "complete", hiding every path beyond the cap — including a
      // protected one. Refuse before parsing or any branch/switch mutation.
      if (baseDiff.stdoutTruncated) {
        throw new StateError(
          `cannot create branch: base diff path metadata is truncated (exceeds ${GIT_OUTPUT_MAX_BYTES} bytes)`,
        );
      }
      const changedInBase = parseNulDelimitedPaths(baseDiff.stdout);
      if (!changedInBase.complete) {
        throw new StateError("cannot create branch: base diff path metadata is incomplete");
      }
      const rejected = checkProtectedPaths(changedInBase.paths, [
        ...ctx.config.protectedPaths,
        ...ctx.config.protectedSecurityFiles,
      ]);
      if (rejected.length > 0) {
        throw new StateError(
          `refusing to switch branch onto protected paths (S7/S17): ${rejected.join(", ")}`,
        );
      }
    }
    const argv = buildGitBranchArgv({ name, base: baseCommit, switchBranch });
    const created = await run(argv);
    if (created.status !== 0) {
      throw new MsbError(
        `git branch failed (${gitSubcommand(argv) ?? argv[1]}): ${capAndRedact(created.stderr).trim()}`,
      );
    }
    const verified = await run(["git", "rev-parse", "--verify", `refs/heads/${name}^{commit}`]);
    const verifiedCommit = verified.stdout.trim().toLowerCase();
    if (verified.status !== 0 || verifiedCommit !== baseCommit) {
      throw new StateError(
        "cannot create branch: the created ref does not match the resolved base commit",
      );
    }
    const head = await run(["git", "symbolic-ref", "--short", "-q", "HEAD"]);
    const currentBranch = head.status === 0 ? head.stdout.trim() : null;
    if (switchBranch && currentBranch !== name) {
      throw new StateError(
        "cannot create branch: switch succeeded but HEAD is not on the new branch",
      );
    }
    return {
      created: true,
      name,
      base: baseCommit,
      switched: switchBranch,
      currentBranch,
      stdout: capAndRedact(created.stdout),
      stderr: capAndRedact(created.stderr),
    };
  };
}

/**
 * Create a linked worktree under a canonical, registered worktree root. The
 * destination is checked before the operation can mutate the host repository;
 * a project directory that resolves outside the root is refused.
 *
 * Authorization runs first, before payload validation. Every step binds the
 * validated `gitDirFor(projectRoot)` as `GIT_DIR` (B2), so a worktree's `.git`
 * pointer file is followed only through git's own verified back-link and the
 * spawned git reads exactly the repository the guard inspected. The same
 * repository-local-config refusal the execution-bearing git ops get runs
 * before any spawn (B1), with the environment the child receives. Unexpected
 * or truncated git output fails closed rather than being reported (B3).
 */
export function buildGitWorktreeOp(ctx: OpContext): OpHandler {
  return async (req) => {
    authorizeHostDispatch(ctx, "gitWorktree", req.sessionID, req.agent);
    const payload = payloadOf(req) as { repoDir?: unknown; rootDir?: unknown; project?: unknown; name?: unknown; branch?: unknown; base?: unknown };
    const { projectRoot: repoDir } = resolveCanonicalProjectRoot(ctx, payload.repoDir);
    const repoDotGit = join(repoDir, ".git");
    if (!existsSync(repoDotGit)) throw new ValidationError("repoDir must be a git checkout");
    const repoGitDir = gitDirFor(repoDir);
    const rootID = resolveProjectID(payload.rootDir, ctx.config.projects);
    const rootProject = findProject(ctx.config.projects, rootID);
    if (!rootProject) throw new ValidationError("worktree root is not registered");
    const rootDir = realpathSync(rootProject.path);
    if (realpathSync(payload.rootDir as string) !== rootDir) throw new ValidationError("rootDir must be an exact registered root");
    if (!statSync(rootDir).isDirectory() || existsSync(join(rootDir, ".git"))) {
      throw new ValidationError("rootDir must be a registered directory without .git");
    }
    if (typeof payload.project !== "string" || typeof payload.name !== "string") {
      throw new ValidationError("project and name must be strings");
    }
    const projectDir = join(rootDir, payload.project);
    if (!existsSync(projectDir) || !statSync(projectDir).isDirectory()) {
      throw new ValidationError("worktree project directory is missing or not a directory");
    }
    const target = assertWorktreeTarget(rootDir, payload.project, payload.name);
    assertGitBranch(payload.branch);
    const branch = payload.branch;
    if (payload.base !== undefined && typeof payload.base !== "string") throw new ValidationError("base must be a string");
    const base = (payload.base as string | undefined) ?? "HEAD";
    if (base.startsWith("-")) throw new ValidationError("base must not start with '-'");
    const repoEnv = { GIT_DIR: repoGitDir };
    const run = (argv: string[]) => runHostStep(ctx, argv, repoDir, 60_000, repoEnv);
    const resolved = await run(["git", "rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
    const sha = resolved.stdout.trim().toLowerCase();
    if (resolved.status !== 0 || !/^[0-9a-f]{40}$/.test(sha)) throw new StateError("cannot create worktree: base does not resolve to a commit");
    const exists = await run(["git", "show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    if (exists.status === 0) throw new StateError(`cannot create worktree: branch '${branch}' already exists`);
    if (exists.status !== 1) throw new StateError(`cannot create worktree: branch check failed (${capAndRedact(exists.stderr).trim()})`);
    const argv = buildGitWorktreeArgv({ branch, target, sha });
    const created = await run(argv);
    if (created.status !== 0) throw new MsbError(`git worktree add failed: ${capAndRedact(created.stderr).trim()}`);
    const failCreated = (why: string): never => { throw new StateError(`worktree created at ${target}, but ${why}; cleanup is not automatic`); };
    let targetGitDir: string;
    try {
      targetGitDir = gitDirFor(target);
    } catch {
      failCreated("destination git directory could not be verified");
    }
    const targetEnv = { GIT_DIR: targetGitDir };
    const head = await runHostStep(ctx, ["git", "rev-parse", "--verify", "HEAD"], target, 60_000, targetEnv);
    if (head.status !== 0 || head.stdout.trim().toLowerCase() !== sha) failCreated("HEAD does not match the resolved base");
    const headBranch = await runHostStep(ctx, ["git", "symbolic-ref", "--short", "-q", "HEAD"], target, 60_000, targetEnv);
    if (headBranch.status !== 0 || headBranch.stdout.trim() !== branch) failCreated("HEAD is not on the requested branch");
    const canonicalTarget = realpathSync(target);
    const projectID = resolveProjectID(canonicalTarget, ctx.config.projects);
    const expectedID = `${rootID}~${payload.project}~${payload.name}`;
    if (projectID !== expectedID || findProject(ctx.config.projects, projectID)?.path !== canonicalTarget) failCreated("project routing post-condition failed");
    return { repoDir, rootDir, project: payload.project, name: payload.name, branch, base, sha, target: canonicalTarget, projectID,
      stdout: capAndRedact(created.stdout), stderr: capAndRedact(created.stderr) };
  };
}

/** The canonical root of the approved project that holds `projectDir` (host git reads). */
function gitReadProjectRoot(ctx: OpContext, projectDir: unknown): string {
  const project = findProject(ctx.config.projects, resolveProjectID(projectDir, ctx.config.projects));
  if (!project) throw new ValidationError("project is not in the trusted allowlist");
  try {
    return realpathSync(project.path);
  } catch {
    throw new ValidationError("project root does not resolve on the host");
  }
}

/** Read-only host git views; the argv, limits and content rules are in git-read.ts. */
export function buildGitReadOp(ctx: OpContext): OpHandler {
  return async (req) => {
    authorizeHostDispatch(ctx, "gitRead", req.sessionID, req.agent);
    const payload = payloadOf(req) as Record<string, unknown>;
    return readGitView(payload, {
      projectRoot: gitReadProjectRoot(ctx, payload.projectDir),
      protectedPatterns: ctx.config.protectedPaths,
      spawn: ctx.git.spawn,
    });
  };
}

export function buildGitHeadOp(ctx: OpContext): OpHandler {
  return async (req) => {
    authorizeHostDispatch(ctx, "gitHead", req.sessionID, req.agent);
    const payload = payloadOf(req) as { projectDir?: unknown };
    const projectRoot = gitReadProjectRoot(ctx, payload.projectDir);
    const env = { GIT_DIR: gitDirFor(projectRoot) };
    assertRepositoryLocalConfigSafe(projectRoot, env);
    const run = (argv: string[]) => runHostStep(ctx, argv, projectRoot, 60_000, env);
    const argv = buildGitHeadArgv();
    const branchStep = await run(argv.branch);
    if (branchStep.timedOut) throw new StateError("cannot read git HEAD: branch lookup timed out");
    if (branchStep.stdoutTruncated || branchStep.stderrTruncated) throw new StateError("cannot read git HEAD: branch output is truncated");
    let branch: string | null;
    if (branchStep.status === 0) {
      branch = branchStep.stdout.trim();
      if (!isGitHeadBranchOutput(branch)) throw new StateError("cannot read git HEAD: unexpected branch output");
    } else if (branchStep.status === 1) {
      if (branchStep.stdout.trim().length > 0) throw new StateError("cannot read git HEAD: unexpected detached-HEAD output");
      branch = null;
    } else {
      throw new StateError(`cannot read git HEAD: branch lookup failed (status ${branchStep.status}): ${branchStep.stderr.trim()}`);
    }
    const headStep = await run(argv.head);
    if (headStep.timedOut) throw new StateError("cannot read git HEAD: HEAD lookup timed out");
    if (headStep.stdoutTruncated || headStep.stderrTruncated) throw new StateError("cannot read git HEAD: HEAD output is truncated");
    const head = headStep.stdout.trim().toLowerCase();
    if (headStep.status !== 0 || !/^[0-9a-f]{40}$/.test(head)) throw new StateError(`cannot read git HEAD: HEAD does not resolve to a commit (status ${headStep.status})`);
    return { branch, detached: branch === null, head };
  };
}

/** Fixed-argv GitHub issue creation; values validated by the builder. */
export function buildGhIssueCreateOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as {
      projectDir?: unknown;
      repo?: unknown;
      title?: unknown;
      body?: unknown;
    };
    authorizeHostDispatch(ctx, "ghIssueCreate", req.sessionID, req.agent);
    const { projectRoot } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    const argv = buildGhIssueCreateArgv({
      repo: payload.repo as string,
      title: payload.title as string,
      body: payload.body as string,
    });
    const result = await runHostStep(ctx, argv, projectRoot);
    return {
      created: result.status === 0,
      stdout: result.stdout,
      stderr: result.stderr,
      status: result.status,
    };
  };
}

/** Q171: typed ask outcome; `unconfirmed` means delivery is UNPROVEN. */
interface OrcaAskClassification {
  delivered: boolean;
  answered: boolean;
  askState: "awaiting_reply" | "answered" | "unconfirmed";
  messageId?: string;
  answer?: string;
  refusalReason?: string;
}

/**
 * Classify one `ask --json` send (Q171). The spawn ENVELOPE is the
 * process/deadline truth and the typed receipt is the Orca-side truth:
 *
 * - a killed/timed-out process, an unexpected exit status, or truncated
 *   capture is never delivery, even with a perfectly valid receipt printed
 *   before the hang;
 * - `status 1` + a coherent pending receipt is `awaiting_reply` (the question
 *   was committed to Orca; `delivered` does NOT mean read or answered);
 * - `status 0` + a coherent at-once pending receipt is also `awaiting_reply`
 *   (Q111: Orca returns a new question at once and wakes the asker later);
 * - `status 0` + a coherent answered receipt is `answered`, including `""`;
 * - everything else is `unconfirmed` with diagnostics. `false` means UNPROVEN,
 *   not proof that nothing landed: the caller must not resend.
 *
 * Q111: `resumeId` is set for `read_reply` only. A receipt for another id, or
 * an at-once receipt, does not answer that resume and is `unconfirmed`.
 *
 * The parser's named refusal maps here; an unexpected throw is a bug and
 * propagates. The report's `timedOut` field stays the envelope value — this
 * function never rewrites the process deadline.
 */
function classifyOrcaAskResult(result: SpawnResult, resumeId?: string): OrcaAskClassification {
  const unconfirmed = (refusalReason: string, messageId?: string): OrcaAskClassification => ({
    delivered: false,
    answered: false,
    askState: "unconfirmed",
    ...(messageId !== undefined ? { messageId } : {}),
    refusalReason,
  });
  if (result.timedOut) {
    return unconfirmed("the ask process timed out; delivery is unproven");
  }
  if (result.status !== 0 && result.status !== 1) {
    return unconfirmed(`unexpected ask process status ${String(result.status)}`);
  }
  if (result.outputTruncated === true) {
    return unconfirmed("ask stdout exceeded the capture cap; the receipt is incomplete");
  }
  let receipt: OrcaAskReceipt;
  try {
    receipt = parseOrcaAskResult(result.stdout);
  } catch (err) {
    if (err instanceof OrcaAskResultRefusal) return unconfirmed(err.reason);
    throw err;
  }
  if (resumeId !== undefined) {
    // The other id is not returned: the caller keeps the id it asked with.
    if (receipt.messageId !== resumeId) {
      return unconfirmed("the receipt messageId is not the requested id");
    }
    if (receipt.outcome === "pending" && receipt.timedOut === false) {
      return unconfirmed("an at-once receipt does not answer a read_reply", receipt.messageId);
    }
  }
  if (result.status === 1) {
    if (receipt.outcome === "pending" && receipt.timedOut === true && receipt.answer === null) {
      return {
        delivered: true,
        answered: false,
        askState: "awaiting_reply",
        messageId: receipt.messageId,
      };
    }
    return unconfirmed("status 1 is not a coherent pending receipt", receipt.messageId);
  }
  if (receipt.outcome === "pending" && receipt.timedOut === false && receipt.answer === null) {
    return {
      delivered: true,
      answered: false,
      askState: "awaiting_reply",
      messageId: receipt.messageId,
    };
  }
  if (
    receipt.outcome === "answered" &&
    receipt.timedOut === false &&
    typeof receipt.answer === "string"
  ) {
    return {
      delivered: true,
      answered: true,
      askState: "answered",
      messageId: receipt.messageId,
      // Bounded/redacted AFTER classification; `""` stays a genuine empty answer.
      answer: capAndRedactWithFlag(receipt.answer, 16 * 1024).text,
    };
  }
  return unconfirmed("status 0 is not a coherent answered receipt", receipt.messageId);
}

/**
 * Q195 U1: the registered, caller-restricted stub. It checks the broker-stored
 * caller FIRST, then validates the exact payload, then returns a typed
 * not-implemented refusal. It makes no Orca dispatch and no OS call; later
 * units replace this body with the gate, brief, Run binding and launch.
 */
export function buildCodexReviewOp(ctx: OpContext): OpHandler {
  return async (req) => {
    authorizeHostDispatch(ctx, "codexReview", req.sessionID, req.agent);
    assertCodexReviewPayload(req.payload);
    throw new CodexReviewError("codex_review_not_implemented");
  };
}

/**
 * Orca report bridge (S1–S5): a sandboxed worker has no shell, so the broker
 * runs one FIXED Orca CLI with a FIXED argv on its behalf.
 *
 * Impact is low and the message types are allowlisted, so this operation asks
 * for no per-call human approval: authorization goes through the shared host
 * dispatch path (an open read-access host tool, never a mutation) and the
 * caller can reach nobody but the terminal handle it already holds. The fixed
 * binary and argv are the boundary, and the read-only probe in ./orca.ts
 * refuses a dispatch that is not live for that handle, so one sandboxed
 * session cannot report for another worker.
 */
export function buildOrcaReportOp(
  ctx: OpContext,
  overrides: { binary?: string; spawn?: SpawnFn } = {},
): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as {
      terminal?: unknown;
      taskId?: unknown;
      dispatchId?: unknown;
      type?: unknown;
      subject?: unknown;
      body?: unknown;
      outcome?: unknown;
      options?: unknown;
      phase?: unknown;
      messageId?: unknown;
    };
    authorizeHostDispatch(ctx, "orcaReport", req.sessionID, req.agent);
    const binary = overrides.binary ?? ORCA_BINARY;
    const spawn = overrides.spawn ?? ctx.git.spawn;
    assertOrcaAvailable(binary);
    const terminal = payload.terminal;
    const taskId = payload.taskId;
    const dispatchId = payload.dispatchId;
    const type = payload.type;
    assertOrcaTerminal(terminal);
    assertOrcaTaskId(taskId);
    assertOrcaDispatchId(dispatchId);
    assertOrcaType(type);
    // S4: prove the dispatch is live for THIS terminal before sending. A probe
    // that cannot be made refuses the report; it never falls through.
    const proveLive = async () => {
      const probe = await spawn(buildOrcaDispatchProbeArgv(binary, dispatchId), {
        timeoutMs: ORCA_PROBE_TIMEOUT_MS,
        maxOutputBytes: ORCA_PROBE_MAX_OUTPUT_BYTES,
      });
      if (probe.timedOut) {
        throw new StateError("orcaReport refused: the dispatch liveness probe timed out");
      }
      if (probe.status !== 0) {
        throw new StateError(
          `orcaReport refused: the dispatch liveness probe failed (status ${probe.status}): ${capAndRedact(probe.stderr, 1024).trim()}`,
        );
      }
      return parseOrcaDispatchProbe(probe.stdout, { terminal, taskId, dispatchId });
    };
    const probeState = await proveLive();
    // S1/S2/S3: fixed argv, allowlisted type, validated fields — all decided here.
    const argv = buildOrcaReportArgv(binary, {
      terminal,
      taskId,
      dispatchId,
      type,
      subject: payload.subject,
      body: payload.body,
      outcome: payload.outcome,
      options: payload.options,
      phase: payload.phase,
      messageId: payload.messageId,
    });
    if (type === "read_reply") {
      // Q111: bind the question to the proved live dispatch before the resume.
      const lookup = await spawn(buildOrcaQuestionLookupArgv(binary, probeState.runId), {
        timeoutMs: ORCA_PROBE_TIMEOUT_MS,
        maxOutputBytes: ORCA_PROBE_MAX_OUTPUT_BYTES,
      });
      if (lookup.timedOut) {
        throw new StateError("orcaReport refused: the question lookup timed out");
      }
      if (lookup.status !== 0) {
        throw new StateError(
          `orcaReport refused: the question lookup failed (status ${lookup.status}): ${capAndRedact(lookup.stderr, 1024).trim()}`,
        );
      }
      if (lookup.outputTruncated === true) {
        throw new StateError("orcaReport refused: the question lookup exceeded the capture cap");
      }
      // The argv builder has validated messageId for this type.
      assertOrcaQuestionOwner(lookup.stdout, { messageId: payload.messageId as string, dispatchId });
    }
    const timeoutMs = type === "ask" ? ORCA_ASK_SPAWN_TIMEOUT_MS : ORCA_SEND_TIMEOUT_MS;
    const result = await spawn(argv, { timeoutMs, maxOutputBytes: ORCA_SEND_MAX_OUTPUT_BYTES });
    // Q111: a settled dispatch never becomes live again, so a second live probe
    // proves that the dispatch held the terminal for the whole read.
    if (type === "read_reply") await proveLive();
    // Q171: classify the ask receipt from the RAW captured stdout BEFORE the
    // 16 KiB presentation cap/redaction; a pending/unconfirmed result is DATA,
    // never an exception.
    const classification =
      type === "ask"
        ? classifyOrcaAskResult(result)
        : type === "read_reply"
          ? // The argv builder has validated messageId for this type.
            classifyOrcaAskResult(result, payload.messageId as string)
          : undefined;
    const stdout = capAndRedactWithFlag(result.stdout, 16 * 1024);
    const stderr = capAndRedactWithFlag(result.stderr, 16 * 1024);
    const base = {
      type,
      terminal,
      taskId,
      dispatchId,
      dispatchState: probeState.status,
      status: result.status,
      // Always the process deadline, never the receipt's own timedOut.
      timedOut: result.timedOut,
      stdout: stdout.text,
      stderr: stderr.text,
      ...(stdout.truncated || stderr.truncated || result.outputTruncated === true
        ? { outputTruncated: true }
        : {}),
    };
    if (classification) return { ...base, ...classification };
    return { ...base, delivered: result.status === 0 && !result.timedOut };
  };
}

/** Read-only logs of the listed user services; the argv, limits and redaction are in service-logs.ts. */
export function buildServiceLogsOp(ctx: OpContext): OpHandler {
  return async (req) => {
    authorizeHostDispatch(ctx, "hostServiceLogs", req.sessionID, req.agent);
    const payload = payloadOf(req) as Record<string, unknown>;
    const { serviceLogs, serviceStatus } = ctx.config.hostRead;
    for (const program of [serviceLogs, serviceStatus]) {
      if (!program.enabled || !existsSync(program.binary)) throw new StateError("host read 'hostServiceLogs' is not enabled");
    }
    return readServiceLogs(payload, { journalctl: serviceLogs.binary, systemctl: serviceStatus.binary, spawn: ctx.git.spawn });
  };
}

export function buildHostOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const op = req.operation as Operation;
    if (!ctx.hostRead.has(op)) {
      throw new StateError(`host read '${op}' is not enabled`);
    }
    const result = await ctx.hostRead.execute(
      op,
      payloadOf(req) as Record<string, unknown> | undefined,
    );
    return result;
  };
}

/**
 * Remove EXACTLY the pool allocation OWNED by the record's session.
 *
 * Matching is by worker identity (`sessionID`), never by cpu/mem values: in a
 * homogeneous pool every allocation has the same values, so a repeat release
 * of one session would otherwise debit a DIFFERENT session's allocation
 * (aggregate undercount -> oversubscription). Idempotent — a second release
 * finds no allocation and removes none (S22, Tier 2 item 15).
 */
function removePoolAllocation(ctx: OpContext, record: SessionRecord): void {
  const idx = ctx.pool.allocations.findIndex(
    (a) => a.sessionID === record.sessionID,
  );
  if (idx !== -1) ctx.pool.allocations.splice(idx, 1);
}

/** Outcome of a worker release attempt (Tier 2 item 15). */
export interface WorkerReleaseOutcome {
  released: boolean;
  reason: "removed" | "no-worker" | "remove-failed" | "proof-failed";
  error?: string;
}

/** Written release failures, held for as long as the broker's session store. */
const releaseFailureLogs = new WeakMap<object, RepeatLog>();
function releaseFailures(ctx: OpContext): RepeatLog {
  let log = releaseFailureLogs.get(ctx.store);
  if (!log) releaseFailureLogs.set(ctx.store, (log = new RepeatLog()));
  return log;
}

/**
 * Release a session's transient worker and its pool allocation (S22).
 *
 * This is the SINGLE choke point where allocations are freed — the queue
 * drain lives here so every release path (apply, keep, destroy, reaper)
 * also admits parked ensureWorker requests.
 *
 * The outcome is TYPED so no caller can record `workerState: "DESTROYED"` (or
 * clear `workerName`) without a confirmed removal. A failed removal keeps the
 * record's ownership, the pool allocation, and the config dir, logs
 * `release_worker_failed`, and does NOT drain the queue, so the next sweep
 * retries the same worker instead of orphaning the VM (Tier 2 item 15).
 */
export async function releaseWorker(
  ctx: OpContext,
  record: SessionRecord,
  /** The caller read the exact sandbox list and the VM is not in it: only the cleanup remains. */
  opts: { provenAbsent?: boolean } = {},
): Promise<WorkerReleaseOutcome> {
  // A named FAILED worker is still OWNED (its cleanup was never confirmed).
  // Only DESTROYED — or no name at all — proves there is no VM to remove.
  const hasLiveWorker = !!record.workerName && record.workerState !== "DESTROYED";
  if (!hasLiveWorker) {
    // No VM to remove, but a leaked allocation for this session must still be
    // reconciled (identity-keyed, idempotent), and a freed slot is drained.
    removePoolAllocation(ctx, record);
    drainQueue(ctx);
    return { released: true, reason: "no-worker" };
  }
  const workerName = record.workerName as string;
  // Gate 6 finding: msb remove fails while a guest is still running, so stop
  // first, then remove; retry once in case removal races the stop.
  let lastError: string | undefined;
  let removed = opts.provenAbsent === true;
  if (!removed) await ctx.adapter.stop(workerName).catch(() => undefined);
  for (let attempt = 0; !removed && attempt < 2; attempt++) {
    try {
      await ctx.adapter.remove(workerName);
      removed = true;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (attempt === 0) await new Promise((r) => setTimeout(r, 1500));
    }
  }
  // A failed cleanup is retried until the VM is gone; a VM that is already gone fails every removal.
  if (!removed && record.workerState === "FAILED") removed = await provenAbsent(ctx, workerName);
  if (!removed) {
    const error = lastError ?? "worker removal failed";
    // Logging must never break a release path: several test contexts pass
    // `logger: {}`, and a real logger can throw on a dead sink.
    try {
      // The sweeps retry a retained worker on every tick: log each cause once.
      releaseFailures(ctx).once(record.sessionID, error, () =>
        ctx.logger?.log?.({
          sessionID: record.sessionID,
          operation: "releaseWorker",
          action: "release_worker_failed",
          result: "error",
          error,
        }),
      );
    } catch {
      // A logging failure must not turn a retained worker into a lost one.
    }
    return { released: false, reason: "remove-failed", error };
  }
  await (ctx.adapter as unknown as { removeConfigDir?: (name: string) => Promise<void> }).removeConfigDir?.(workerName)?.catch(() => undefined);
  releaseFailures(ctx).clear(record.sessionID);
  removePoolAllocation(ctx, record);
  // Feature 2: a slot just freed — admit parked requests (fire-and-forget).
  drainQueue(ctx);
  return { released: true, reason: "removed" };
}

// ---------------------------------------------------------------------------
// Verified release (T10 / D3): no worker removal without proven durable export
// ---------------------------------------------------------------------------

/** True = clean, false = dirty, undefined = the status could not be read. */
export type WorktreeStatus = boolean | undefined;

/**
 * The worker's /work cleanliness. The excludes are the broker's transfer
 * artifacts; they are not the session's edits. Anything but `true` is treated
 * as "not provably clean" by every removal decision.
 */
export async function workerWorktreeStatus(
  ctx: Pick<OpContext, "adapter">,
  workerName: string,
): Promise<WorktreeStatus> {
  try {
    const status = await ctx.adapter.exec(
      workerName,
      // No index refresh: the removal proof compares the index before and after this command.
      ["git", "--no-optional-locks", "status", "--porcelain", "--", ".", ":(exclude).broker-tmp", ":(exclude)*.bundle"],
      {
        cwd: "/work",
        timeoutMs: 30_000,
        env: {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "safe.directory",
          GIT_CONFIG_VALUE_0: "/work",
        },
      },
    );
    if (status.status !== 0) return undefined;
    return status.stdout.trim().length === 0;
  } catch {
    return undefined;
  }
}

/** The worker's own HEAD commit, or undefined when it cannot be resolved. */
export async function workerHeadCommit(
  ctx: Pick<OpContext, "adapter">,
  workerName: string,
): Promise<string | undefined> {
  try {
    const res = await ctx.adapter.exec(workerName, ["git", "rev-parse", "--verify", "HEAD"], {
      cwd: "/work",
      timeoutMs: 30_000,
      env: {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "safe.directory",
        GIT_CONFIG_VALUE_0: "/work",
      },
    });
    const sha = res.status === 0 ? res.stdout.trim() : "";
    return /^[0-9a-f]{40}$/.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the HOST-side commit the session's result ref points at. This is the
 * only accepted definition of "the export is durable":
 *   - the imported host ref (real Git mode), resolved with `rev-parse`; or
 *   - the host-side result bundle's own ref (planned mode, where no import
 *     happens), resolved with `ls-remote` against the durable bundle file.
 * A record field, a baseline ref or a matching ref NAME is never proof.
 * Never throws: an unresolvable identity is simply not proof.
 */
export async function resolveExportedCommit(
  ctx: Pick<OpContext, "config" | "git">,
  record: Pick<SessionRecord, "sessionID" | "projectID" | "resultRef">,
): Promise<string | undefined> {
  const refName = record.resultRef;
  if (!refName) return undefined;
  const git = ctx.git;
  if (!git || typeof git.spawn !== "function") return undefined;
  const projects = ctx.config?.projects ?? [];
  const project = record.projectID ? findProject(projects, record.projectID) : undefined;
  if (!project) return undefined;
  const hex = (value: string | undefined): string | undefined => {
    const sha = (value ?? "").trim().split(/\s+/)[0] ?? "";
    return /^[0-9a-f]{40}$/.test(sha) ? sha : undefined;
  };
  try {
    const ref = await git.spawn(
      ["git", "rev-parse", "--verify", "--quiet", `${refName}^{commit}`],
      { cwd: project.path, timeoutMs: 30_000 },
    );
    if (ref.status === 0) {
      const sha = hex(ref.stdout);
      if (sha) return sha;
    }
  } catch {
    /* fall through to the durable bundle */
  }
  try {
    const stateDir = ctx.config?.stateDir;
    if (!stateDir) return undefined;
    const bundle = bundlePathFor(stateDir, record.sessionID);
    if (!existsSync(bundle)) return undefined;
    const listed = await git.spawn(["git", "ls-remote", bundle, refName], {
      cwd: project.path,
      timeoutMs: 30_000,
    });
    return listed.status === 0 ? hex(listed.stdout) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * True only when the worker has no stash, and no ref holds a commit that the exported commit lacks. The export carries
 * HEAD alone, so another branch or a stash is the only copy of its work. The older stash entries are in the reflog
 * alone, so any stash counts. The commit ID comes from the host: the guest can move its own refs.
 */
async function workerRefsExported(ctx: OpContext, workerName: string, exportedCommit: string): Promise<boolean> {
  const empty = async (...args: string[]) => {
    const res = await ctx.adapter.exec(workerName, ["git", ...args], {
      cwd: "/work",
      timeoutMs: 30_000,
      env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "/work" },
    });
    return res.status === 0 && !res.timedOut && res.stdout.trim() === "";
  };
  try {
    return (await empty("for-each-ref", "refs/stash")) && (await empty("rev-list", "--max-count=1", "--all", "--not", exportedCommit, "--"));
  } catch {
    return false;
  }
}

/** Why a removal proof did or did not hold. Typed so callers never guess. */
export type RemovalProofReason =
  | "ok"
  | "no-live-worker"
  | "identity-changed"
  | "dirty"
  | "status-unreadable"
  | "no-worker-head"
  | "no-exported-commit"
  | "tip-mismatch"
  | "unexported-refs"
  | "guest-running"
  | "changed-at-stop"
  | "failed-bootstrap";

export interface WorkerExportProof {
  ok: boolean;
  reason: RemovalProofReason;
  workerName?: string;
  clean?: WorktreeStatus;
  workerHead?: string;
  exportedCommit?: string;
}

/**
 * The single removal-safety proof (D3). Re-reads the record (fresh identity),
 * reads the EFFECTIVE clean status and the worker HEAD, resolves the host-side
 * exported commit, and requires valid IDs, a clean tree and `HEAD === exported`.
 * Nothing here removes anything; a false proof only ever KEEPS the worker.
 */
export async function verifyWorkerExport(
  ctx: OpContext,
  expected: Pick<SessionRecord, "sessionID" | "workerName">,
): Promise<WorkerExportProof> {
  const fresh = ctx.store.get(expected.sessionID);
  if (!fresh) return { ok: false, reason: "identity-changed" };
  const workerName = fresh.workerName;
  if (!workerName || fresh.workerState === "DESTROYED" || fresh.workerState === "FAILED") {
    return { ok: false, reason: "no-live-worker" };
  }
  if (expected.workerName !== undefined && expected.workerName !== workerName) {
    return { ok: false, reason: "identity-changed", workerName };
  }
  const clean = await workerWorktreeStatus(ctx, workerName);
  const workerHead = await workerHeadCommit(ctx, workerName);
  const exportedCommit = await resolveExportedCommit(ctx, fresh);
  const base = { workerName, clean, workerHead, exportedCommit };
  if (clean === undefined) return { ok: false, reason: "status-unreadable", ...base };
  if (clean === false) return { ok: false, reason: "dirty", ...base };
  if (!workerHead) return { ok: false, reason: "no-worker-head", ...base };
  if (!exportedCommit) return { ok: false, reason: "no-exported-commit", ...base };
  if (workerHead !== exportedCommit) return { ok: false, reason: "tip-mismatch", ...base };
  if (!(await workerRefsExported(ctx, workerName, exportedCommit))) {
    return { ok: false, reason: "unexported-refs", ...base };
  }
  return { ok: true, reason: "ok", ...base };
}

/** Outcome of a verified removal: a failed proof keeps ownership and accounting. */
export interface VerifiedRemovalOutcome extends WorkerReleaseOutcome {
  proof: WorkerExportProof;
  exported?: boolean;
}

/**
 * Remove a worker only after the export proof holds (D3), under the caller's
 * lifecycle claim. With `exportFirst`, a worker that is not provably exported
 * from an ACTIVE/RESULT_READY session is exported once and re-proven; if the
 * export or the re-proof fails the worker is KEPT (edits and allocation stay).
 * Never throws for a failed proof or a failed removal: both are typed outcomes.
 */
export async function removeWorkerVerified(
  ctx: OpContext,
  record: SessionRecord,
  opts: { exportFirst?: boolean; prepare?: (ctx: OpContext, sessionID: string) => Promise<string> } = {},
): Promise<VerifiedRemovalOutcome> {
  const named = !!record.workerName && record.workerState !== "DESTROYED";
  if (!named) {
    const outcome = await releaseWorker(ctx, record);
    return { ...outcome, proof: { ok: true, reason: "no-live-worker" } };
  }
  if (record.workerState === "FAILED") {
    // Narrow failed-bootstrap cleanup: the bootstrap never completed, so no
    // export proof can exist. stop+remove is the whole cleanup here; an
    // ordinary live removal still requires the proof below.
    const outcome = await releaseWorker(ctx, record);
    return {
      ...outcome,
      proof: {
        ok: outcome.released,
        reason: "failed-bootstrap",
        workerName: record.workerName,
      },
      exported: false,
    };
  }
  let proof = await verifyWorkerExport(ctx, record);
  let exported = false;
  if (!proof.ok && opts.exportFirst === true) {
    const exportable =
      (record.state === "SANDBOX_ACTIVE" || record.state === "RESULT_READY") &&
      proof.reason !== "no-live-worker" &&
      proof.reason !== "identity-changed" &&
      // An export cannot save another branch or a stash. It only gives an ACTIVE session the result state that
      // the owner's force-release needs.
      (proof.reason !== "unexported-refs" || record.state === "SANDBOX_ACTIVE") &&
      // An unreadable status is never exported blind: the worker may be gone,
      // and a blind export could publish a result nobody can prove.
      proof.reason !== "status-unreadable";
    if (exportable) {
      try {
        // Pin BEFORE the export (T5): a refusal unwinds into the catch below
        // before any result ref exists, so the worker is kept, the record is
        // unchanged and no unpinned result is published. The pair is then fixed
        // in the SAME write as the fresh ref, on BOTH the transition and the
        // plain touch, so records never split-brain.
        const resultBaseline = await exportBaselineCommit(ctx, record.sessionID);
        const ref = await (opts.prepare ?? exportWithoutStage)(ctx, record.sessionID);
        const resultPatch: Partial<SessionRecord> = {
          resultRef: ref,
          resultBaseline,
        };
        if (record.state === "SANDBOX_ACTIVE") {
          ctx.store.transition(record.sessionID, "SANDBOX_ACTIVE", "RESULT_READY", resultPatch);
        } else {
          ctx.store.touch(record.sessionID, resultPatch);
        }
        exported = true;
      } catch (err) {
        // The export failed: keep the worker so the edits survive.
        return {
          released: false,
          reason: "proof-failed",
          error: `export before release failed: ${err instanceof Error ? err.message : String(err)}; worker retained`,
          proof,
          exported,
        };
      }
      proof = await verifyWorkerExport(ctx, record);
    }
  }
  if (proof.ok) {
    // A guest task can outlive its request and write after the proof. Fingerprint /work, prove the export again, and
    // stop each guest process. After the stop no git runs, because git can start worker-controlled programs: the same
    // fingerprint proves that nothing changed since the proof, and the count proves that nothing started again.
    const workerName = proof.workerName as string;
    try {
      const before = await removalFingerprint(ctx, workerName);
      proof = await verifyWorkerExport(ctx, record);
      if (proof.ok) {
        await quiesceUnexportedWorker(ctx, workerName);
        if ((await removalFingerprint(ctx, workerName)) !== before) {
          proof = { ...proof, ok: false, reason: "changed-at-stop" };
        } else if ((await countWorkerProcesses(ctx, workerName)) !== 0) {
          proof = { ...proof, ok: false, reason: "guest-running" };
        }
      }
    } catch {
      proof = { ...proof, ok: false, reason: "guest-running" };
    }
  } else if (proof.reason === "status-unreadable" && (await provenAbsent(ctx, record.workerName as string))) {
    // The broker stopped between the VM removal and the record write: no VM is left, so only the cleanup remains.
    const outcome = await releaseWorker(ctx, record, { provenAbsent: true });
    return { ...outcome, proof, exported };
  }
  if (!proof.ok) {
    return {
      released: false,
      reason: "proof-failed",
      error: `removal not proven safe (${proof.reason}); worker retained`,
      proof,
      exported,
    };
  }
  const outcome = await releaseWorker(ctx, record);
  return { ...outcome, proof, exported };
}

/** A typed refusal-to-remove error for explicit client operations. */
function removalRefused(sessionID: string, outcome: VerifiedRemovalOutcome): MsbError {
  return new MsbError(
    `worker removal refused for session ${sessionID}: ${outcome.error ?? outcome.proof.reason}. ` +
      "No worker is removed without a verified durable export of its HEAD and tree; " +
      "finish the session, or recover it as the owner.",
  );
}

// ---------------------------------------------------------------------------
// Pool reservations (T10 / D5): synchronous capacity accounting
// ---------------------------------------------------------------------------

/**
 * Reserve this session's slot synchronously. The admission check and the push
 * have no await between them, so two concurrent direct creations can never both
 * pass the check and oversubscribe the pool. A reservation counts exactly like
 * a worker for admission and occupancy and is converted in place (or removed
 * exactly once) when the creation settles.
 */
export function tryReserveAllocation(
  ctx: OpContext,
  sessionID: string,
): { reserved: true } | { reserved: false; admission: Admission } {
  const admission = admissionFor(ctx);
  if (!admission.allowed) return { reserved: false, admission };
  const existing = ctx.pool.allocations.find((a) => a.sessionID === sessionID);
  if (existing) {
    existing.reserved = true;
    return { reserved: true };
  }
  ctx.pool.allocations.push({
    cpu: ctx.budget.perWorkerCpu,
    memBytes: ctx.budget.perWorkerMemBytes,
    sessionID,
    reserved: true,
  });
  return { reserved: true };
}

/** Drop a plain reservation for this session exactly once (idempotent). */
export function releaseReservation(ctx: OpContext, sessionID: string): void {
  // ONLY a plain reservation is dropped here. A held allocation (reserved
  // unset) belongs to a worker whose removal was never confirmed; releasing it
  // from a caller's `catch`/`finally` would undercount live capacity.
  const idx = ctx.pool.allocations.findIndex(
    (a) => a.sessionID === sessionID && a.reserved === true,
  );
  if (idx !== -1) ctx.pool.allocations.splice(idx, 1);
}

/** Convert a reservation into the real allocation, or add one (idempotent). */
function ensureAllocationForSession(ctx: OpContext, sessionID: string): boolean {
  const existing = ctx.pool.allocations.find((a) => a.sessionID === sessionID);
  if (existing) {
    const ownsAllocation = existing.reserved === true;
    existing.reserved = false;
    return ownsAllocation;
  }
  ctx.pool.allocations.push({
    cpu: ctx.budget.perWorkerCpu,
    memBytes: ctx.budget.perWorkerMemBytes,
    sessionID,
  });
  return true;
}

/** Drop any reservation or held allocation owned by this confirmed cleanup. */
function releaseAllocationForSession(ctx: OpContext, sessionID: string): void {
  const idx = ctx.pool.allocations.findIndex((a) => a.sessionID === sessionID);
  if (idx !== -1) ctx.pool.allocations.splice(idx, 1);
}

/**
 * Release a result's worker once the result is host-side: the result ref (and,
 * after a commit, HEAD) is the durable copy, so the transient VM has nothing
 * left to give. Never throws: a failed release must not fail an export or a
 * commit that already landed. On failure `releaseWorker` logs
 * `release_worker_failed` and the record keeps `workerName`, so the next sweep
 * retries instead of orphaning the VM. Destruction derives only from a
 * CONFIRMED removal.
 */
async function releaseResultWorker(
  ctx: OpContext,
  sessionID: string,
  operation: string,
  action: string,
): Promise<void> {
  const record = ctx.store.get(sessionID);
  if (!record?.workerName) return;
  if (record.workerState === "DESTROYED" || record.workerState === "FAILED") return;
  try {
    // D3: the export proof is required here too (the result was just exported,
    // so HEAD equals the durable tip and the tree is clean).
    const outcome = await removeWorkerVerified(ctx, record);
    if (!outcome.released) return;
    ctx.store.touch(sessionID, {
      workerName: undefined,
      workerState: "DESTROYED",
    });
  } catch (err) {
    // Not fatal, but not silent either: the state write itself can fail after
    // a successful removal, and the idle sweep recovers that orphaned worker.
    try {
      ctx.logger?.log?.({
        sessionID,
        operation,
        action,
        result: "error",
        error: err instanceof Error ? err.message : String(err),
      });
    } catch {
      // Logging must not fail work that has already landed.
    }
  }
}

/**
 * Release the worker of a result that was just committed and retained: the
 * result is durable in its ref and in HEAD, so the worker has nothing left to
 * give. Runs after the RETAINED transition so the commit markers are persisted
 * first, and never throws: a failed release must not fail a commit that has
 * already landed. A failure is logged, and the idle sweep releases any worker
 * this leaves behind.
 */
async function releaseRetainedWorker(
  ctx: OpContext,
  sessionID: string,
): Promise<void> {
  await releaseResultWorker(ctx, sessionID, "gitCommit", "release_retained_worker");
}

/**
 * Finalize a commit that has ALREADY landed on the host (T11 / C1).
 *
 * The markers are persisted from a FRESH record read — never from the snapshot
 * taken before the host commit — and the durable result's worker is released
 * under that TARGET session's lifecycle claim (never the caller's).
 *
 * Contention is NEVER a commit failure: the landed outcome is still reported,
 * the markers are written synchronously without touching the concurrent
 * lifecycle state, no probe/stop/remove/accounting cleanup runs, a distinct log
 * line records the skip, and the worker stays owned for the next sweep.
 */
async function finalizeLandedCommit(
  ctx: OpContext,
  resultSessionID: string,
  installedCommit: string,
  committedCommit: string,
): Promise<void> {
  const markers: Partial<SessionRecord> = {
    installedCommit,
    committedCommit,
    pendingCommit: undefined,
  };
  // RETAINED only when the CURRENT state allows it: a concurrent rehydration or
  // apply may have moved the record (CREATING_SANDBOX -> RETAINED is illegal)
  // and a landed commit must never force an illegal transition. The markers are
  // written either way, so a landed commit is never forgotten.
  const writeMarkers = (fresh: SessionRecord): void => {
    if (LEGAL_TRANSITIONS[fresh.state]?.includes("RETAINED")) {
      ctx.store.transition(resultSessionID, fresh.state, "RETAINED", markers);
    } else {
      ctx.store.touch(resultSessionID, markers);
    }
  };

  let claim: LifecycleClaim;
  try {
    claim = acquireLifecycleClaim(ctx, resultSessionID, "release");
  } catch (err) {
    if (!(err instanceof StateError) || !/already in flight/.test(err.message)) throw err;
    // Ownership unavailable: preserve the concurrent lifecycle state exactly
    // (a synchronous touch only, never a stale-state transition) and leave the
    // worker for a sweep. The commit itself has landed and is reported as such.
    const fresh = ctx.store.get(resultSessionID);
    if (fresh) ctx.store.touch(resultSessionID, markers);
    safeLogEntry(ctx, {
      sessionID: resultSessionID,
      operation: "gitCommit",
      action: "release_retained_worker_skipped_busy",
      result: "ok",
      detail:
        "worker retained for the next sweep; another lifecycle operation owns the session",
    });
    return;
  }
  try {
    const fresh = ctx.store.get(resultSessionID);
    if (fresh) writeMarkers(fresh);
    // Re-read the worker identity INSIDE ownership: releaseRetainedWorker reads
    // the record again and never trusts the pre-commit snapshot.
    await releaseRetainedWorker(ctx, resultSessionID);
  } finally {
    releaseLifecycleClaim(ctx, resultSessionID, claim);
  }
}

export function buildRegisterProjectOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as {
      path?: unknown;
      dryRun?: unknown;
      createRemote?: unknown;
      makePublic?: unknown;
      worktreeRoot?: unknown;
    };
    authorizeHostDispatch(ctx, "registerProject", req.sessionID, req.agent);
    if (payload.worktreeRoot !== undefined && typeof payload.worktreeRoot !== "boolean") {
      throw new ValidationError("worktreeRoot must be a boolean");
    }
    const worktreeRoot = payload.worktreeRoot === true;
    // Forward the canonical resolved path: the registration script writes this
    // exact value into the sourced launcher conf, never the caller's alias.
    const target = worktreeRoot
      ? assertRegisterableWorktreeTarget(payload.path)
      : assertRegisterableProjectPath(payload.path);
    if (payload.dryRun !== undefined && typeof payload.dryRun !== "boolean") {
      throw new ValidationError("dryRun must be a boolean");
    }
    if (payload.createRemote !== undefined && typeof payload.createRemote !== "boolean") {
      throw new ValidationError("createRemote must be a boolean");
    }
    if (payload.makePublic !== undefined && typeof payload.makePublic !== "boolean") {
      throw new ValidationError("makePublic must be a boolean");
    }
    if (payload.makePublic === true && payload.createRemote !== true) {
      throw new ValidationError("--public requires --create-remote");
    }
    if (worktreeRoot && (payload.createRemote === true || payload.makePublic === true)) {
      throw new ValidationError("worktreeRoot cannot be combined with createRemote or makePublic");
    }
    const repoRoot = resolve(join(import.meta.dir, "../.."));
    const argv: string[] = ["bun", "scripts/register-project.ts"];
    if (payload.dryRun === true) argv.push("--dry-run");
    if (payload.createRemote === true) argv.push("--create-remote");
    if (payload.makePublic === true) argv.push("--public");
    if (worktreeRoot) argv.push("--worktree-root");
    argv.push(target);
    const result = await ctx.git.spawn(argv, {
      cwd: repoRoot,
      timeoutMs: 60_000,
    });
    if (result.status !== 0) {
      throw new MsbError(
        `registerProject failed (status ${result.status}): ${result.stderr.trim()}`,
      );
    }
    return {
      ok: true,
      stdout: result.stdout,
      stderr: result.stderr,
      status: result.status,
    };
  };
}

// ---------------------------------------------------------------------------
// Plan-document mutation (append-only, atomic, orchestrator-only; §31)
// ---------------------------------------------------------------------------

const PLAN_DOC_TEMP_PREFIX = ".plan-doc-";
const PLAN_DOC_ATX_HEADING_RE = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/;

interface PlanDocHeading {
  index: number;
  level: number;
  text: string;
  offset: number;
}

/** Serialize appends by canonical destination (mirrors the session lock chain). */
const planDocLocks = new Map<string, Promise<unknown>>();

async function withPlanDocLock<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
  const previous = planDocLocks.get(key) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  planDocLocks.set(key, next.then(() => undefined, () => undefined));
  return next;
}

function scanPlanDocHeadings(existing: string): PlanDocHeading[] {
  return scanPlanDoc(existing).headings;
}

function scanPlanDoc(existing: string): { headings: PlanDocHeading[]; endsInFence: boolean } {
  const headings: PlanDocHeading[] = [];
  const lines = existing.split("\n");
  let offset = 0;
  let fence: { character: string; length: number } | undefined;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const logicalLine = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (fence) {
      const closing = new RegExp(`^[ \\t]{0,3}${fence.character}{${fence.length},}[ \\t]*$`);
      if (closing.test(logicalLine)) fence = undefined;
    } else {
      const opening = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(logicalLine);
      if (opening) {
        fence = { character: opening[1]![0]!, length: opening[1]!.length };
      } else {
        const match = PLAN_DOC_ATX_HEADING_RE.exec(logicalLine);
        if (match) {
          headings.push({ index, level: match[1]!.length, text: match[2]!.trim(), offset });
        }
      }
    }
    offset += line.length + 1;
  }
  return { headings, endsInFence: fence !== undefined };
}

/**
 * Insert `content` at EOF, or — with `heading` — immediately before the next
 * heading of equal or higher level. Existing bytes are preserved verbatim and
 * ordered; only separators and the new block are added. A missing or ambiguous
 * heading fails closed.
 */
export function computePlanDocAppend(existing: string, content: string, heading?: string): string {
  let insertionIndex = existing.length;
  if (heading !== undefined) {
    insertionIndex = planDocSectionInsertionIndex(existing, heading);
  }
  const before = existing.slice(0, insertionIndex);
  const after = existing.slice(insertionIndex);
  let insert = "";
  if (before.length > 0 && !before.endsWith("\n")) insert += "\n";
  insert += content + "\n";
  if (after.length > 0 && after.startsWith("#")) insert += "\n";
  return before + insert + after;
}

function planDocSectionInsertionIndex(existing: string, heading: string): number {
  const wanted = heading.trim();
  const headings = scanPlanDocHeadings(existing);
  const matches = headings.filter((entry) => entry.text === wanted);
  if (matches.length === 0) {
    throw new ValidationError(`plan document heading not found: ${wanted}`);
  }
  if (matches.length > 1) {
    throw new ValidationError(`plan document heading is ambiguous: ${wanted}`);
  }
  const match = matches[0]!;
  const next = headings.find((entry) => entry.index > match.index && entry.level <= match.level);
  return next ? next.offset : existing.length;
}

/** Ensure a path resolves (via realpath) beneath the canonical project root. */
function assertBeneathProjectRoot(projectRoot: string, target: string): void {
  let canonical: string;
  try {
    canonical = realpathSync(target);
  } catch {
    throw new ValidationError("plan document path does not resolve on the host");
  }
  if (!isWithin(projectRoot, canonical)) {
    throw new ValidationError("plan document escapes the approved project root");
  }
}

function lstatIfExists(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

/** fsync a directory after a rename so the new name is durable (best effort). */
function fsyncPlanDocDirectory(directory: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(directory, constants.O_RDONLY);
    fsyncSync(fd);
  } catch {
    /* directory fsync is not supported on every platform */
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
    }
  }
}

interface PlanDocWriteResult {
  created: boolean;
  bytes: number;
}

/**
 * Atomic, append-only, serialized write of one plan document. Caller must hold
 * the destination lock. Writes a sibling exclusive temp file, fsyncs it,
 * revalidates the destination/parent, renames over the destination, and fsyncs
 * the directory; every failure path removes the temp file.
 */
async function appendPlanDocAtomically(
  projectRoot: string,
  destination: string,
  content: string,
  heading: string | undefined,
): Promise<PlanDocWriteResult> {
  const parent = dirname(destination);
  const existing = lstatIfExists(destination);
  if (existing !== undefined && !existing.isFile()) {
    throw new ValidationError("plan document destination is not a regular file");
  }
  if (existing === undefined) {
    mkdirSync(parent, { recursive: true, mode: 0o755 });
  }
  assertBeneathProjectRoot(projectRoot, parent);
  if (existing !== undefined) assertBeneathProjectRoot(projectRoot, destination);

  const current = existing !== undefined ? readFileSync(destination, "utf8") : "";
  const nextText = computePlanDocAppend(current, content, heading);

  const tempPath = join(parent, `${PLAN_DOC_TEMP_PREFIX}${randomUUID()}.tmp`);
  let tempWritten = false;
  try {
    const fd = openSync(tempPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    try {
      writeFileSync(fd, nextText, { encoding: "utf8" });
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    tempWritten = true;

    // Revalidate immediately before rename (path/symlink drift).
    const currentEntry = lstatIfExists(destination);
    if (currentEntry !== undefined && !currentEntry.isFile()) {
      throw new ValidationError("plan document destination changed to a non-regular file");
    }
    assertBeneathProjectRoot(projectRoot, parent);

    renameSync(tempPath, destination);
    tempWritten = false;
    fsyncPlanDocDirectory(parent);
    return { created: existing === undefined, bytes: Buffer.byteLength(nextText, "utf8") };
  } finally {
    if (tempWritten) {
      try {
        unlinkSync(tempPath);
      } catch {
        /* best-effort cleanup */
      }
    }
  }
}

/** Read a bounded review diff from a run owned by the requesting caller. */
export function buildReviewDiffReadOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as { projectDir?: unknown; runId?: unknown; slice?: unknown };
    authorizeHostDispatch(ctx, "reviewDiffRead", req.sessionID, req.agent);
    if (typeof payload.runId !== "string" || (payload.slice !== undefined && typeof payload.slice !== "string")) {
      throw new ValidationError("reviewDiffRead requires a runId and optional slice string");
    }
    const config = ctx.config;
    const { projectRoot } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    const store = createReviewDiffStore({ ...reviewRunStoreOptions(config), projectRoot });
    return readReviewDiff(payload.runId, payload.slice as string | undefined, req.sessionID, { store });
  };
}

export function buildReviewPipelineRunOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as { projectDir?: unknown; phase?: unknown; reviewer?: unknown; stdin?: unknown; inputRef?: unknown; runId?: unknown };
    authorizeHostDispatch(ctx, "reviewPipelineRun", req.sessionID, req.agent);
    const { projectRoot } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    const store = new ReviewRunStore({ ...reviewRunStoreOptions(ctx.config), projectRoot });
    return runReviewPipeline(payload as { phase: unknown; reviewer?: unknown; stdin?: unknown; inputRef?: unknown; runId: unknown }, ctx.config, undefined, { store, sessionID: req.sessionID });
  };
}

export function buildReviewPersistPreflightOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as { projectDir?: unknown; runId?: unknown; finalizeRef?: unknown; mode?: unknown };
    authorizeHostDispatch(ctx, "reviewPersistPreflight", req.sessionID, req.agent);
    if (typeof payload.runId !== "string" || typeof payload.finalizeRef !== "string") throw new ValidationError("runId and finalizeRef must be strings");
    if (payload.mode !== undefined && payload.mode !== "write" && payload.mode !== "report_only") throw new ValidationError("mode must be write or report_only");
    const { projectRoot } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    const store = ReviewRunStore.readOnly({ ...reviewStoreOptionsForRead(ctx.config), projectRoot });
    return preflightReviewPersist({ projectDir: projectRoot, runId: payload.runId, finalizeRef: payload.finalizeRef, store, sessionID: req.sessionID, maxFileBytes: ctx.config.reviewRunMaxFileBytes });
  };
}

export function buildReviewPersistOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as { projectDir?: unknown; runId?: unknown; finalizeRef?: unknown; mode?: unknown };
    authorizeHostDispatch(ctx, "reviewPersist", req.sessionID, req.agent);
    if (typeof payload.runId !== "string" || typeof payload.finalizeRef !== "string") throw new ValidationError("runId and finalizeRef must be strings");
    if (payload.mode !== undefined && payload.mode !== "write" && payload.mode !== "report_only") throw new ValidationError("mode must be write or report_only");
    const { projectRoot } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    const store = new ReviewRunStore({ ...reviewRunStoreOptions(ctx.config), projectRoot });
    const runDir = store.runDir(req.sessionID, payload.runId);
    const record = store.readRecord(req.sessionID, payload.runId);
    if (record.projectRoot !== projectRoot) {
      throw new ReviewPersistError("review_persist_project_mismatch", "review run is bound to a different canonical project root");
    }
    const provenance = record.finalizeProvenance;
    if (!provenance) {
      throw new ReviewPersistError("review_persist_finalize_provenance_missing", "review run has no finalize phase provenance");
    }
    if (provenance.phase !== "finalize") {
      throw new ReviewPersistError("review_persist_finalize_phase_invalid", "recorded artifact was not published by the finalize phase");
    }
    if (provenance.outcome !== "accepted") {
      throw new ReviewPersistError("review_persist_finalize_outcome_invalid", "recorded finalize phase did not have an accepted outcome");
    }
    if (!provenance.artifact) {
      throw new ReviewPersistError("review_persist_finalize_provenance_missing", "accepted finalize phase has no published artifact");
    }
    if (payload.finalizeRef !== provenance.artifact.name) {
      throw new ReviewPersistError("review_persist_finalize_ref_mismatch", "finalizeRef does not name the recorded finalize artifact");
    }
    const phaseArtifact = readRunArtifact({ runDir, name: payload.finalizeRef, maxFileBytes: ctx.config.reviewRunMaxFileBytes });
    if (phaseArtifact.bytes !== provenance.artifact.bytes || phaseArtifact.sha256 !== provenance.artifact.sha256) {
      throw new ReviewPersistError("review_persist_finalize_digest_mismatch", "finalize artifact bytes no longer match the recorded length and sha256");
    }
    let output: unknown;
    try { output = JSON.parse(phaseArtifact.data.toString("utf8")) as unknown; }
    catch { throw new ValidationError("finalize reference is not valid JSON"); }
    return persistReviewArtifact({
      root: projectRoot,
      runId: payload.runId,
      runDir: join(projectRoot, ".context", "systematic", "ce-review", payload.runId),
      storeRunDir: runDir,
      mode: (payload.mode as "write" | "report_only" | undefined) ?? "write",
      finalize: { outcome: provenance.outcome, output },
      reviewHelperPath: ctx.config.reviewHelperPath,
      reviewHelperSha256: ctx.config.reviewHelperSha256,
      reviewHelperInterpreter: ctx.config.reviewHelperInterpreter,
    });
  };
}

export function buildReviewMaterializeOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as { projectDir?: unknown; baseRef?: unknown; headRef?: unknown; contextLines?: unknown; paths?: unknown };
    authorizeHostDispatch(ctx, "reviewMaterialize", req.sessionID, req.agent);
    if (typeof payload.baseRef !== "string" || payload.baseRef.length === 0) throw new ValidationError("baseRef must be a non-empty string");
    if (payload.headRef !== undefined && typeof payload.headRef !== "string") throw new ValidationError("headRef must be a string");
    if (payload.contextLines !== undefined && (!Number.isInteger(payload.contextLines) || (payload.contextLines as number) < 0 || (payload.contextLines as number) > 100)) throw new ValidationError("contextLines must be an integer from 0 through 100");
    if (payload.paths !== undefined && (!Array.isArray(payload.paths) || payload.paths.some((path) => typeof path !== "string"))) throw new ValidationError("paths must be an array of strings");
    const { projectRoot } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    // This operation publishes only broker-owned run-store artifacts, never project content; unlike planDocAppend, it needs no approval gate.
    const store = new ReviewRunStore({ ...reviewRunStoreOptions(ctx.config), projectRoot });
    return materializeReviewRange({
      baseRef: payload.baseRef,
      ...(payload.headRef === undefined ? {} : { headRef: payload.headRef as string }),
      ...(payload.contextLines === undefined ? {} : { contextLines: payload.contextLines as number }),
      ...(payload.paths === undefined ? {} : { paths: payload.paths as string[] }),
    }, req.sessionID, { projectRoot, store });
  };
}

export function buildPlanDocAppendOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as {
      projectDir?: unknown;
      doc?: unknown;
      content?: unknown;
      heading?: unknown;
    };
    authorizeHostDispatch(ctx, "planDocAppend", req.sessionID, req.agent);
    const { projectRoot } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    assertPlanDocName(payload.doc);
    const relative = PLAN_DOC_TARGETS[payload.doc];
    const destination = resolve(projectRoot, relative);
    if (!isWithin(projectRoot, destination)) {
      throw new ValidationError("plan document escapes the approved project root");
    }
    const rejected = checkProtectedPaths([relative], [
      ...ctx.config.protectedPaths,
      ...ctx.config.protectedSecurityFiles,
    ]);
    if (rejected.length > 0) {
      throw new ValidationError(
        `refusing protected plan document destination (S17): ${rejected.join(", ")}`,
      );
    }
    const content = normalizePlanDocContent(payload.content);
    let heading: string | undefined;
    if (payload.heading !== undefined) {
      assertPlanDocHeading(payload.heading);
      heading = payload.heading;
    }
    const result = await withPlanDocLock(destination, () =>
      appendPlanDocAtomically(projectRoot, destination, content, heading),
    );
    return {
      doc: payload.doc,
      path: relative,
      created: result.created,
      bytes: result.bytes,
    };
  };
}

const testRunLocks = new Map<string, Promise<unknown>>();

async function withTestRunLock<T>(projectRoot: string, run: () => Promise<T>): Promise<T> {
  const previous = testRunLocks.get(projectRoot) ?? Promise.resolve();
  const next = previous.then(run, run);
  testRunLocks.set(projectRoot, next.then(() => undefined, () => undefined));
  return next;
}

function testRunRefusal(code: string, detail: string): ValidationError {
  return new ValidationError(`${code}: ${detail}`);
}

/** Pre-run snapshot only; synchronous provenance is limited to 50 dirty paths and a 5-second total git budget. */
type TestRunProvenance = {
  gitHead: string | null;
  dirtyPaths: string[];
  dirtyPathsTruncated?: true;
  provenanceTruncated?: true;
  worktreeDigest: string | null;
};

const TEST_RUN_PROVENANCE_MAX_PATHS = 50;
const TEST_RUN_PROVENANCE_BUDGET_MS = 5_000;

type ProvenanceGitResult = { status: number | null; stdout: string };
type ProvenanceGitRunner = (args: string[], timeoutMs: number) => ProvenanceGitResult;

export function testRunProvenance(
  projectRoot: string,
  environment: Record<string, string>,
  runGit: ProvenanceGitRunner = (args, timeoutMs) => {
    const result = spawnSync("git", ["-C", projectRoot, ...args], {
      env: environment,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
    });
    return { status: result.status, stdout: result.stdout };
  },
): TestRunProvenance {
  const empty: TestRunProvenance = { gitHead: null, dirtyPaths: [], worktreeDigest: null };
  const startedAt = Date.now();
  let provenanceTruncated = false;
  const git = (args: string[]): ProvenanceGitResult => {
    const remainingMs = TEST_RUN_PROVENANCE_BUDGET_MS - (Date.now() - startedAt);
    if (remainingMs <= 0) {
      provenanceTruncated = true;
      return { status: null, stdout: "" };
    }
    const result = runGit(args, Math.max(1, remainingMs));
    if (result.status === null || Date.now() - startedAt >= TEST_RUN_PROVENANCE_BUDGET_MS) provenanceTruncated = true;
    return result;
  };
  try {
    const headResult = git(["rev-parse", "--verify", "HEAD"]);
    const headText = headResult.status === 0 ? headResult.stdout.trim() : "";
    const gitHead = /^[0-9a-f]{40}$/.test(headText) ? headText : null;
    const status = git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    if (status.status !== 0) return { ...empty, ...(provenanceTruncated ? { provenanceTruncated: true as const } : {}) };
    const records = status.stdout.split("\0").filter(Boolean);
    const paths = new Set<string>();
    for (let index = 0; index < records.length; index++) {
      const record = records[index]!;
      if (record.length < 4) continue;
      paths.add(record.slice(3));
      if (/^(R|C)/.test(record.slice(0, 2)) && records[index + 1]) paths.add(records[++index]!);
    }
    const sortedPaths = [...paths].sort();
    const digest = createHash("sha256");
    digest.update(JSON.stringify([gitHead, sortedPaths]));
    if (sortedPaths.length > TEST_RUN_PROVENANCE_MAX_PATHS) provenanceTruncated = true;
    for (const path of sortedPaths.slice(0, TEST_RUN_PROVENANCE_MAX_PATHS)) {
      if (provenanceTruncated && Date.now() - startedAt >= TEST_RUN_PROVENANCE_BUDGET_MS) break;
      // Hash both the index blob and worktree bytes; NUL framing makes serialization unambiguous.
      const staged = git(["ls-files", "--stage", "-z", "--", path]);
      if (staged.status === null || Date.now() - startedAt >= TEST_RUN_PROVENANCE_BUDGET_MS) break;
      const stagedHash = staged.stdout.split("\0").filter(Boolean).map((line) => line.split(/\s+/)[1] ?? "").sort();
      const worktree = git(["hash-object", "--", path]);
      if (worktree.status === null || Date.now() - startedAt >= TEST_RUN_PROVENANCE_BUDGET_MS) break;
      const worktreeHash = worktree.status === 0 ? worktree.stdout.trim() : "";
      digest.update("\0").update(path).update("\0").update(JSON.stringify(stagedHash)).update("\0").update(worktreeHash);
    }
    return {
      gitHead,
      dirtyPaths: sortedPaths.slice(0, 200),
      ...(sortedPaths.length > 200 ? { dirtyPathsTruncated: true as const } : {}),
      ...(provenanceTruncated ? { provenanceTruncated: true as const } : {}),
      worktreeDigest: `sha256:${digest.digest("hex")}`,
    };
  } catch {
    return { ...empty, ...(provenanceTruncated ? { provenanceTruncated: true as const } : {}) };
  }
}

export interface TestRunLogInput {
  runner: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  truncated: boolean;
  /** Present only on stage-bound evidence (staging-chain.ts): the project and the stage result's tree, written after the flags. */
  binding?: { project: string; tree: string };
  stdout: Buffer;
  stderr: Buffer;
}

/**
 * Write one broker-owned testRun log under <stateDir>/test-runs (0700 directory, 0600 file, temp + rename,
 * never inside the project) and return its path. The header is the one `readTestRunLog` parses: the flags,
 * the optional binding, then a literal backslash-n. Throws when it cannot write.
 */
export function writeTestRunLog(stateDir: string, projectRoot: string, run: TestRunLogInput): string {
  const directory = join(stateDir, "test-runs");
  if (isWithin(projectRoot, directory)) throw new Error("test-run artifact directory is inside the project");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `${randomUUID()}.log`);
  const temporary = `${path}.tmp`;
  const binding = run.binding ? ` project=${run.binding.project} tree=${run.binding.tree}` : "";
  writeFileSync(temporary, Buffer.concat([
    Buffer.from(`runner=${run.runner} exitCode=${String(run.exitCode)} signal=${String(run.signal)} timedOut=${run.timedOut} truncated=${run.truncated}${binding}\\nstdout\\n`),
    run.stdout,
    Buffer.from("\\nstderr\\n"),
    run.stderr,
    ...(run.truncated ? [Buffer.from("\\n[output truncated at configured combined cap]\\n")] : []),
  ]), { mode: 0o600, flag: "wx" });
  renameSync(temporary, path);
  return path;
}

/** Newest test-run logs kept; evidence is re-validated on read, so a pruned log is simply missing evidence. */
export const TEST_RUN_LOG_KEEP = 500;

/** Delete all but the newest `keep` test-run logs (by mtime). Only `<uuid>.log` files are touched; errors are ignored. */
export function pruneTestRunLogs(stateDir: string, keep: number = TEST_RUN_LOG_KEEP): void {
  try {
    const directory = join(stateDir, "test-runs");
    const logs = readdirSync(directory)
      .filter((name) => /^[0-9a-f-]{36}\.log$/.test(name))
      .map((name) => ({ name, mtime: lstatSync(join(directory, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime || (a.name < b.name ? 1 : -1));
    for (const old of logs.slice(Math.max(0, keep))) {
      try { unlinkSync(join(directory, old.name)); } catch { /* best effort */ }
    }
  } catch {
    // A missing or unreadable directory means nothing to prune.
  }
}

export function buildTestRunOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const trustedAgent = ctx.store.get(req.sessionID)?.agent;
    if (!trustedAgent || !ctx.config.readOnlyAgents.includes(trustedAgent)) {
      throw new PolicyError("testRun requires a session-bound read-only orchestrator identity (TEST_EXECUTION_DENIED)");
    }
    const payload = payloadOf(req) as { projectDir?: unknown; runner?: unknown };
    const { projectID, projectRoot } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    if (ctx.config.testRunners.length === 0) {
      throw testRunRefusal("TEST_RUNNERS_UNCONFIGURED", "no test runners are configured");
    }
    const selected = runnersForProject(ctx.config.testRunners, projectID);
    const knownIds = selected.map((r) => r.id).join(", ");
    if (typeof payload.runner !== "string") throw testRunRefusal("TEST_RUNNER_UNKNOWN", `runner must be an id; known ids: ${knownIds}`);
    const runner = selected.find((entry) => entry.id === payload.runner);
    if (!runner) {
      if (ctx.config.testRunners.some((entry) => entry.id === payload.runner)) {
        throw testRunRefusal("TEST_RUNNER_PROJECT_MISMATCH", `runner '${payload.runner}' is not a runner of project '${projectID}'; known ids: ${knownIds}`);
      }
      throw testRunRefusal("TEST_RUNNER_UNKNOWN", `unknown runner '${payload.runner}'; known ids: ${knownIds}`);
    }
    return withTestRunLock(projectRoot, async () => {
      const executable = runner.argv[0]!;
      try {
        const info = statSync(executable);
        accessSync(executable, constants.X_OK);
        if (!info.isFile()) throw new Error("not a regular file");
      } catch {
        throw testRunRefusal("TEST_RUNNER_EXECUTABLE_INVALID", `configured executable is not a regular executable file: ${executable}`);
      }
      const cwd = resolve(projectRoot, runner.cwd);
      if (!isWithin(projectRoot, cwd)) throw testRunRefusal("TEST_RUN_CWD_ESCAPE", `runner cwd escapes the project root: ${runner.cwd}`);
      const realCwd = (() => { try { return realpathSync(cwd); } catch { return cwd; } })();
      if (!isWithin(projectRoot, realCwd)) throw testRunRefusal("TEST_RUN_CWD_ESCAPE", `runner cwd resolves outside the project root: ${runner.cwd}`);
      const gitEnvironment: Record<string, string> = {
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.fsmonitor",
        GIT_CONFIG_VALUE_0: "false",
      };
      for (const key of ["PATH", "HOME", "TMPDIR", "LANG"] as const) {
        if (process.env[key] !== undefined) gitEnvironment[key] = process.env[key]!;
      }
      try {
        if (!statSync(cwd).isDirectory()) throw new Error("not a directory");
      } catch {
        throw testRunRefusal("TEST_RUN_CWD_NOT_DIRECTORY", `runner cwd is not a directory: ${cwd}`);
      }
      const environment: Record<string, string> = { NO_COLOR: "1", CI: "1" };
      for (const key of ["PATH", "HOME", "TMPDIR", "LANG"] as const) {
        if (process.env[key] !== undefined) environment[key] = process.env[key]!;
      }
      const startedAt = Date.now();
      // This snapshot is pre-run by design: it describes the worktree bytes the runner was asked to test.
      const provenance = testRunProvenance(projectRoot, gitEnvironment);
      const result = await runTestCommand(runner.argv, cwd, runner.timeoutMs, runner.maxOutputBytes, environment);
      const stdoutTail = result.stdout.subarray(-8192).toString("utf8");
      const stderrTail = result.stderr.subarray(-8192).toString("utf8");
      let logArtifact: string | null = null;
      try {
        logArtifact = writeTestRunLog(ctx.config.stateDir, projectRoot, {
          runner: runner.id,
          exitCode: result.exitCode,
          signal: result.signal,
          timedOut: result.timedOut,
          truncated: result.truncated,
          stdout: result.stdout,
          stderr: result.stderr,
        });
      } catch {
        // Artifact storage is best-effort; never write test output into the project.
      }
      return {
        runner: runner.id,
        exitCode: result.exitCode,
        signal: result.signal,
        timedOut: result.timedOut,
        truncated: result.truncated,
        durationMs: Date.now() - startedAt,
        stdoutTail,
        stderrTail,
        logArtifact,
        ...provenance,
      };
    });
  };
}

async function runTestCommand(
  argv: readonly string[], cwd: string, timeoutMs: number, maxOutputBytes: number, env: NodeJS.ProcessEnv,
): Promise<{ exitCode: number | null; signal: NodeJS.Signals | null; timedOut: boolean; truncated: boolean; stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolvePromise, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(argv[0]!, argv.slice(1), { cwd, env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)), detached: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) { reject(error); return; }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let captured = 0;
    let timedOut = false;
    let truncated = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const killGroup = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try { process.kill(-child.pid, signal); } catch { /* process already exited */ }
    };
    const terminateGroup = () => {
      // The first cause (timeout or output cap) decides the result and the SIGKILL time.
      clearTimeout(timer);
      if (graceTimer !== undefined) return;
      killGroup("SIGTERM");
      graceTimer = setTimeout(() => killGroup("SIGKILL"), 2000);
    };
    const clearTimers = () => { clearTimeout(timer); clearTimeout(graceTimer); clearTimeout(drainTimer); };
    const settle = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      clearTimers();
      resolvePromise({ exitCode, signal, timedOut, truncated, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
    };
    const collect = (target: Buffer[], chunk: Buffer) => {
      const remaining = Math.max(0, maxOutputBytes - captured);
      const kept = chunk.subarray(0, remaining);
      if (kept.length) { target.push(kept); captured += kept.length; }
      if (kept.length < chunk.length && !truncated) { truncated = true; terminateGroup(); }
    };
    child.stdout.on("data", (chunk: Buffer) => collect(stdout, chunk));
    child.stderr.on("data", (chunk: Buffer) => collect(stderr, chunk));
    child.once("error", (error) => { clearTimers(); reject(error); });
    timer = setTimeout(() => { timedOut = true; terminateGroup(); }, timeoutMs);
    // `close` waits for every holder of the pipes, and a child in another session can hold them for ever.
    child.once("exit", (exitCode, signal) => {
      clearTimeout(timer);
      clearTimeout(graceTimer);
      drainTimer = setTimeout(() => {
        killGroup("SIGKILL");
        child.stdout?.destroy();
        child.stderr?.destroy();
        settle(exitCode, signal);
      }, 2000);
    });
    child.once("close", settle);
  });
}

const PLAN_DOC_WRITE_MAX_BYTES = 256 * 1024;
const PLAN_DOC_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PLAN_DOC_BROKER_SECTIONS = ["Revisions", "Ticks", "Gates"];

function assertPlanDocWriteName(value: unknown): asserts value is string {
  if (typeof value !== "string" || !PLAN_DOC_NAME_RE.test(value)) {
    throw new ValidationError("PLAN_WRITE_NAME_INVALID: name must match ^[a-z0-9][a-z0-9-]{0,63}$");
  }
}

export function assertPlanDocBytesUnchanged(
  destination: string,
  expected: Buffer | undefined,
  current: Buffer | undefined,
): void {
  if (expected === undefined !== (current === undefined) ||
    (expected && current && !current.equals(expected))) {
    throw new ValidationError(`PLAN_WRITE_CONCURRENT_MODIFICATION: ${destination}`);
  }
}

function assertPlanDocWriteNoSymlinks(projectRoot: string, destination: string): void {
  const relative = destination.slice(projectRoot.length).split(/[\\/]/).filter(Boolean);
  let path = projectRoot;
  for (const segment of relative) {
    path = join(path, segment);
    const stat = lstatIfExists(path);
    if (stat?.isSymbolicLink()) {
      throw new ValidationError(`PLAN_WRITE_SYMLINK_REFUSED: ${path}`);
    }
  }
}

/** The broker-owned sections a plan write keeps, or a refusal when a rewrite would lose bytes. */
function planDocCarriedSections(existing: string, destination: string): { ticks: string; gates: string } {
  const { headings, endsInFence } = scanPlanDoc(existing);
  if (endsInFence) {
    throw new ValidationError(`PLAN_WRITE_EXISTING_UNBALANCED_FENCE: ${destination} ends inside a code fence`);
  }
  const owned = (name: string) => {
    const found = headings.filter((heading) => heading.level === 2 && heading.text === name);
    if (found.length > 1) throw new ValidationError(`PLAN_WRITE_MULTIPLE_${name.toUpperCase()}_SECTIONS: ${destination}`);
    return found[0];
  };
  owned("Revisions");
  const ticks = owned("Ticks");
  const gates = owned("Gates");
  const isOwned = (heading: PlanDocHeading) => heading.level === 2 && PLAN_DOC_BROKER_SECTIONS.includes(heading.text);
  const firstOwned = headings.find(isOwned);
  const foreign = firstOwned && headings.find((heading) => heading.index > firstOwned.index && heading.level <= 2 && !isOwned(heading));
  if (foreign) {
    throw new ValidationError(`PLAN_WRITE_BROKER_SECTIONS_NOT_AT_END: ${destination}: move "${foreign.text}" above ## ${firstOwned.text}`);
  }
  const section = (start: PlanDocHeading | undefined) => {
    if (!start) return "";
    const next = headings.find((heading) => heading.index > start.index && heading.level <= 2);
    if (!next) return existing.slice(start.offset);
    return existing.slice(start.offset, next.offset).replace(/\n(?:[ \t\r]*\n)+$/, "\n");
  };
  const ticksText = section(ticks);
  return { ticks: ticksText && !ticksText.endsWith("\n") ? `${ticksText}\n` : ticksText, gates: section(gates) };
}

function planDocRevisionSection(existing: string): { revision: number; lines: string[] } {
  const lines = existing.split("\n");
  const headings = scanPlanDocHeadings(existing);
  const heading = headings.find((entry) => entry.level === 2 && entry.text === "Revisions");
  if (!heading) return { revision: 0, lines: [] };
  const nextHeading = headings.find((entry) => entry.index > heading.index && entry.level <= 2);
  const sectionLines = lines.slice(heading.index + 1, nextHeading?.index ?? lines.length);
  let revision = 0;
  for (const line of sectionLines) {
    const match = /^- r([0-9]+) /.exec(line);
    if (match) revision = Math.max(revision, Number(match[1]));
  }
  return { revision, lines: sectionLines };
}

async function writePlanDocAtomically(
  projectRoot: string,
  destination: string,
  body: string,
  agent: string,
  note: string,
  expectedRevision: number,
): Promise<{ revision: number; created: boolean; bytes: number }> {
  const parent = dirname(destination);
  assertPlanDocWriteNoSymlinks(projectRoot, destination);
  mkdirSync(parent, { recursive: true, mode: 0o755 });
  assertPlanDocWriteNoSymlinks(projectRoot, destination);
  const existingStat = lstatIfExists(destination);
  if (existingStat !== undefined && !existingStat.isFile()) {
    throw new ValidationError(`PLAN_WRITE_NOT_REGULAR: ${destination}`);
  }
  if (existingStat && existingStat.nlink > 1) {
    throw new ValidationError(`PLAN_WRITE_HARDLINK_REFUSED: ${destination} link count=${existingStat.nlink}`);
  }
  const existingBytes = existingStat ? readFileSync(destination) : undefined;
  const existing = existingBytes?.toString("utf8") ?? "";
  const carried = planDocCarriedSections(existing, destination);
  const section = planDocRevisionSection(existing);
  if (section.revision !== expectedRevision) {
    throw new ValidationError(`PLAN_WRITE_STALE_REVISION: current=${section.revision} expected=${expectedRevision}`);
  }
  const revision = section.revision + 1;
  const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const revisionLine = `- r${revision} ${timestamp} ${agent}: ${note.trim()}`;
  const priorLines = [...section.lines];
  while (priorLines.length > 0 && priorLines.at(-1)!.trim() === "") priorLines.pop();
  const revisionsText = `${body}\n\n## Revisions\n${[...priorLines, revisionLine].join("\n")}\n`;
  const nextText = [revisionsText, carried.ticks, carried.gates].filter(Boolean).join("\n");
  const tempPath = join(parent, `.plan-doc-${randomUUID()}.tmp`);
  let tempWritten = false;
  try {
    const fd = openSync(tempPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    tempWritten = true;
    try {
      writeFileSync(fd, nextText, { encoding: "utf8" });
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    assertPlanDocWriteNoSymlinks(projectRoot, destination);
    const currentEntry = lstatIfExists(destination);
    if (currentEntry !== undefined && !currentEntry.isFile()) {
      throw new ValidationError(`PLAN_WRITE_NOT_REGULAR: ${destination}`);
    }
    if (currentEntry && currentEntry.nlink > 1) {
      throw new ValidationError(`PLAN_WRITE_HARDLINK_REFUSED: ${destination} link count=${currentEntry.nlink}`);
    }
    const currentBytes = currentEntry ? readFileSync(destination) : undefined;
    assertPlanDocBytesUnchanged(destination, existingBytes, currentBytes);
    // A concurrent project-tree writer could swap the parent for a symlink after this check; plan-root apply protection is intended to remove that attacker precondition, and Node does not expose the directory-fd renameat needed to close this residual window.
    renameSync(tempPath, destination);
    tempWritten = false;
    fsyncPlanDocDirectory(parent);
    return { revision, created: existingStat === undefined, bytes: Buffer.byteLength(nextText, "utf8") };
  } finally {
    if (tempWritten) {
      try { unlinkSync(tempPath); } catch { /* best-effort cleanup */ }
    }
  }
}

// ---------------------------------------------------------------------------
// Plan document commits
//
// Plan documents under odd/tasks/ and odd/mini/ are broker-owned bytes: workers
// are refused on those roots, so a human should not have to commit every
// broker-written revision by hand. After a plan mutation is durable the broker
// records exactly that revision on the branch side ref `refs/odd/<branch>`;
// HEAD, the real index and the worktree never move.
// ---------------------------------------------------------------------------

/**
 * Plan document commit environment: no system/global config and no optional
 * locks. The broker's fixed sandbox identity is supplied through
 * `GIT_AUTHOR_*`/`GIT_COMMITTER_*`, so a repository with no `user.email` still
 * commits without inheriting the host user's identity. `commit-tree` neither
 * signs nor runs hooks (intentional delta vs `git commit`).
 */
const PLAN_DOC_COMMIT_ENV: Record<string, string> = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_OPTIONAL_LOCKS: "0",
  ...SANDBOX_COMMIT_IDENTITY,
};

const PLAN_DOC_COMMIT_TIMEOUT_MS = 30_000;
const PLAN_DOC_COMMIT_ERROR_MAX = 200;
const PLAN_DOC_COMMIT_PATH_RE = /^odd\/(?:tasks|mini)\/[a-z0-9][a-z0-9-]{0,63}\.md$/;
/** The core recorder also serves archive destinations (`odd/<target>/archive/<name>.md`). */
const PLAN_DOC_SIDE_REF_PATH_RE = /^odd\/(?:tasks|mini)\/(?:archive\/)?[a-z0-9][a-z0-9-]{0,63}\.md$/;
const PLAN_DOC_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const PLAN_DOC_ZERO_COMMIT = "0".repeat(40);
const PLAN_DOC_SIDE_REF_ATTEMPTS = 3;

export interface PlanDocCommitResult {
  committed: boolean;
  /**
   * Non-publication classification: `"not-recorded"` is a proven miss,
   * `"uncertain"` may have landed; `"recorded"` is reserved (success returns
   * `{committed: true, commit, ref}` without it).
   */
  outcome?: "recorded" | "not-recorded" | "uncertain";
  /** Full 40-hex commit id of the side-ref record when `committed` is true. */
  commit?: string;
  /** `refs/odd/...` side ref that received the record when `committed` is true. */
  ref?: string;
  /** First stderr line of the failing git step, bounded to 200 characters. */
  commitError?: string;
}

/**
 * Assert that a repo-relative path is exactly one plan document under
 * `odd/tasks/` or `odd/mini/`. The plan roots are the only documents the broker
 * may commit on its own; every other path is a programming error, not a
 * decision to make silently.
 */
export function assertPlanDocCommitPath(relative: string): string {
  if (typeof relative !== "string" || !PLAN_DOC_COMMIT_PATH_RE.test(relative)) {
    throw new StateError(`PLAN_DOC_COMMIT_PATH_OUTSIDE_PLAN_ROOT: ${String(relative)}`);
  }
  return relative;
}

/** First non-empty stderr line, bounded; never multiline, never unbounded. */
function planDocCommitError(stderr: string): string {
  const firstLine = stderr
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? "";
  return firstLine.slice(0, PLAN_DOC_COMMIT_ERROR_MAX);
}

/**
 * Record exactly one plan document revision after its durable write.
 *
 * - argv only, no shell; cwd is the canonical project root; 30s per step.
 * - Selection is by PATH: only the named document enters the side-ref tree;
 *   unrelated staged or unstaged changes are never included.
 * - The record lands on `refs/odd/<branch>` through plumbing (`hash-object`,
 *   a temp index with `read-tree`/`update-index`, `write-tree`, `commit-tree`,
 *   then a compare-and-swap `update-ref`). HEAD, the real index and the
 *   worktree never move.
 * - An unchanged document (bytes equal to the current side-ref tip) is not
 *   recorded again.
 * - A record failure never rolls back the durable write: it returns
 *   `committed: false` plus a bounded `commitError`. The result is
 *   `outcome: "uncertain"` once any compare-and-swap attempt threw or timed
 *   out, or when the side ref cannot be read after a write attempt: an
 *   earlier attempt may have landed even though a later one cleanly lost.
 */
export async function commitPlanDocRevision(
  ctx: OpContext,
  projectRoot: string,
  relative: string,
  message: string,
): Promise<PlanDocCommitResult> {
  assertPlanDocCommitPath(relative);
  if (!isWithin(projectRoot, resolve(projectRoot, relative))) {
    throw new StateError(`PLAN_DOC_COMMIT_PATH_ESCAPE: ${relative}`);
  }
  return recordPlanDocSideRef(ctx, projectRoot, { add: [relative], remove: [] }, message);
}

/** Conservative git-refname guard: an unsafe branch name degrades to a bounded failure. */
function assertPlanDocSideRefBranch(branch: string): string {
  if (
    !PLAN_DOC_BRANCH_RE.test(branch) ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.endsWith("/") ||
    branch.endsWith(".lock") ||
    branch.split("/").some((segment) => segment.startsWith("."))
  ) {
    throw new StateError(`PLAN_DOC_SIDE_REF_BRANCH_INVALID: ${branch}`);
  }
  return branch;
}

/** `refs/odd/<branch>`; a detached HEAD uses `refs/odd/detached-<sha|unborn>`. */
async function planDocSideRef(
  step: (argv: string[], env?: Record<string, string>) => Promise<HostStepResult>,
): Promise<string> {
  const symbolic = await step(["git", "symbolic-ref", "-q", "HEAD"]);
  if (symbolic.status === 0 && !symbolic.timedOut) {
    const full = symbolic.stdout.trim();
    const branch = full.startsWith("refs/heads/") ? full.slice("refs/heads/".length) : "";
    return `refs/odd/${assertPlanDocSideRefBranch(branch)}`;
  }
  const head = await step(["git", "rev-parse", "HEAD"]);
  const id = head.stdout.trim();
  const suffix = head.status === 0 && !head.timedOut && /^[0-9a-f]{40}$/.test(id) ? id : "unborn";
  return `refs/odd/detached-${suffix}`;
}

/** Current 40-hex side-ref tip, or `undefined` when the ref does not exist yet. */
async function readPlanDocSideRefTip(
  step: (argv: string[], env?: Record<string, string>) => Promise<HostStepResult>,
  ref: string,
): Promise<string | undefined> {
  const result = await step(["git", "rev-parse", "--verify", "--quiet", ref]);
  const id = result.stdout.trim();
  if (result.status === 0 && !result.timedOut && /^[0-9a-f]{40}$/.test(id)) return id;
  if (result.status === 1 && !result.timedOut && id.length === 0) return undefined;
  throw planArchiveFailure("PLAN_DOC_SIDE_REF_UNREADABLE", result);
}

/**
 * Refuse a symbolic target side ref: `rev-parse` follows it and a bare
 * `update-ref` writes THROUGH it, moving the referent. Exit 1 (absent or
 * direct ref) is safe; anything else is unreadable.
 */
async function assertPlanDocSideRefNotSymbolic(
  step: (argv: string[], env?: Record<string, string>) => Promise<HostStepResult>,
  ref: string,
): Promise<void> {
  const result = await step(["git", "symbolic-ref", "-q", ref]);
  if (result.status === 0 && !result.timedOut) {
    throw new StateError(`PLAN_DOC_SIDE_REF_SYMBOLIC: ${ref} is a symbolic ref`);
  }
  if (result.status === 1 && !result.timedOut) return;
  throw planArchiveFailure("PLAN_DOC_SIDE_REF_UNREADABLE", result);
}

/**
 * Record plan-document bytes on the branch side ref. Add/remove paths are
 * validated here (the archive core needs `archive/` destinations), then the
 * tree is built in a temp index and the ref moved by compare-and-swap. Every
 * failure is reported, never thrown; a concurrent side-ref winner is rebuilt
 * on, bounded at three attempts.
 */
async function recordPlanDocSideRef(
  ctx: OpContext,
  projectRoot: string,
  paths: { add: readonly string[]; remove: readonly string[] },
  message: string,
): Promise<PlanDocCommitResult> {
  let tempIndex: string | undefined;
  let writeAttempted = false;
  // Set when a compare-and-swap attempt reported nothing conclusive (a throw or
  // a timeout): that attempt may have landed even if a later one cleanly loses.
  let ambiguous = false;
  try {
    for (const relative of [...paths.add, ...paths.remove]) {
      if (!PLAN_DOC_SIDE_REF_PATH_RE.test(relative) || !isWithin(projectRoot, resolve(projectRoot, relative))) {
        throw new StateError(`PLAN_DOC_COMMIT_PATH_OUTSIDE_PLAN_ROOT: ${relative}`);
      }
    }
    const step = (argv: string[], env?: Record<string, string>) =>
      runHostStep(ctx, argv, projectRoot, PLAN_DOC_COMMIT_TIMEOUT_MS, { ...PLAN_DOC_COMMIT_ENV, ...env });
    const ref = await planDocSideRef(step);
    await assertPlanDocSideRefNotSymbolic(step, ref);
    let tip = await readPlanDocSideRefTip(step, ref);
    const blobs: { path: string; sha: string }[] = [];
    for (const relative of paths.add) {
      const hashed = await step(["git", "hash-object", "--no-filters", "--", relative]);
      const sha = hashed.stdout.trim();
      if (hashed.status !== 0 || hashed.timedOut || !/^[0-9a-f]{40}$/.test(sha)) {
        throw planArchiveFailure("PLAN_DOC_COMMIT_HASH_FAILED", hashed);
      }
      blobs.push({ path: relative, sha });
    }
    if (tip !== undefined) {
      let unchanged = true;
      for (const blob of blobs) {
        const current = await step(["git", "rev-parse", "--verify", "--quiet", `${tip}:${blob.path}`]);
        if (current.status !== 0 || current.stdout.trim() !== blob.sha) { unchanged = false; break; }
      }
      for (const relative of paths.remove) {
        if (!unchanged) break;
        const present = await step(["git", "rev-parse", "--verify", "--quiet", `${tip}:${relative}`]);
        if (present.status === 0) unchanged = false;
      }
      if (unchanged) return { committed: false };
    }
    for (const blob of blobs) {
      const written = await step(["git", "hash-object", "-w", "--no-filters", "--", blob.path]);
      if (written.status !== 0 || written.timedOut) throw planArchiveFailure("PLAN_DOC_COMMIT_HASH_FAILED", written);
    }
    mkdirSync(join(ctx.config.stateDir, "plan-ref"), { recursive: true, mode: 0o700 });
    tempIndex = join(ctx.config.stateDir, "plan-ref", `${randomUUID().replace(/-/g, "")}.index`);
    const indexEnv = { GIT_INDEX_FILE: tempIndex };
    let failure: PlanDocCommitResult = { committed: false, commitError: "git update-ref did not run" };
    // `observed === tip` proves only that THIS attempt did not move the ref; a
    // PREVIOUS ambiguous attempt may already have landed its record, so clean
    // exhaustion is still uncertain.
    const fail = (): PlanDocCommitResult =>
      ambiguous ? { committed: false, outcome: "uncertain", commitError: failure.commitError } : failure;
    for (let attempt = 1; attempt <= PLAN_DOC_SIDE_REF_ATTEMPTS; attempt += 1) {
      const seeded = await step(["git", "read-tree", ...(tip === undefined ? ["--empty"] : [tip])], indexEnv);
      if (seeded.status !== 0 || seeded.timedOut) {
        throw planArchiveFailure("PLAN_DOC_SIDE_REF_READ_TREE_FAILED", seeded);
      }
      for (const blob of blobs) {
        const added = await step(
          ["git", "update-index", "--add", "--cacheinfo", `100644,${blob.sha},${blob.path}`], indexEnv,
        );
        if (added.status !== 0 || added.timedOut) throw planArchiveFailure("PLAN_DOC_SIDE_REF_INDEX_FAILED", added);
      }
      for (const relative of paths.remove) {
        const removed = await step(["git", "update-index", "--force-remove", "--", relative], indexEnv);
        if (removed.status !== 0 || removed.timedOut) throw planArchiveFailure("PLAN_DOC_SIDE_REF_INDEX_FAILED", removed);
      }
      const treeRun = await step(["git", "write-tree"], indexEnv);
      const tree = treeRun.stdout.trim();
      if (treeRun.status !== 0 || treeRun.timedOut || !/^[0-9a-f]{40}$/.test(tree)) {
        throw planArchiveFailure("PLAN_DOC_SIDE_REF_TREE_FAILED", treeRun);
      }
      const commitRun = await step(
        ["git", "commit-tree", tree, ...(tip === undefined ? [] : ["-p", tip]), "-m", message],
      );
      const newCommit = commitRun.stdout.trim();
      if (commitRun.status !== 0 || commitRun.timedOut || !/^[0-9a-f]{40}$/.test(newCommit)) {
        throw planArchiveFailure("PLAN_DOC_SIDE_REF_COMMIT_FAILED", commitRun);
      }
      // Re-check the target on every retry; a write never follows a symbolic
      // ref. `--no-deref` is defence in depth for the check/write race.
      await assertPlanDocSideRefNotSymbolic(step, ref);
      // From here a CAS attempt may have landed: an unreadable reconciliation
      // can no longer prove non-publication.
      writeAttempted = true;
      let updated: HostStepResult | undefined;
      try {
        updated = await step(["git", "update-ref", "--no-deref", "-m", message, ref, newCommit, tip ?? PLAN_DOC_ZERO_COMMIT]);
      } catch (error) {
        // No exit status at all: this attempt may have moved the ref.
        ambiguous = true;
        failure = {
          committed: false,
          outcome: "not-recorded",
          commitError: planDocCommitError(error instanceof Error ? error.message : String(error)),
        };
      }
      if (updated !== undefined && updated.status === 0 && !updated.timedOut) {
        return { committed: true, commit: newCommit, ref };
      }
      if (updated !== undefined) {
        // Only a NUMERIC nonzero exit WITHOUT a timeout proves non-publication.
        // A null status means the child terminated without an exit status (a
        // signal, or a spawn error), so the ref may already have moved.
        const provenNonPublication =
          typeof updated.status === "number" && updated.status !== 0 && !updated.timedOut;
        if (!provenNonPublication) ambiguous = true;
        failure = {
          committed: false,
          outcome: "not-recorded",
          commitError: planDocCommitError(updated.stderr) ||
            (updated.timedOut
              ? "git update-ref timed out"
              : typeof updated.status === "number"
                ? `git update-ref exited ${String(updated.status)}`
                : "git update-ref terminated without an exit status (signal/unknown)"),
        };
      }
      const observed = await readPlanDocSideRefTip(step, ref);
      if (observed === newCommit) return { committed: true, commit: newCommit, ref };
      if (observed === undefined || observed === tip) return fail();
      tip = observed;
    }
    return fail();
  } catch (error) {
    // A spawn/guard failure is reported, never thrown: the document write is
    // already durable and must stand. The result is uncertain once a CAS
    // attempt threw, timed out, or terminated without an exit status, or when a
    // reconciliation AFTER a write attempt cannot be read; every pre-write
    // failure is a plain refusal.
    const commitError = planDocCommitError(error instanceof Error ? error.message : String(error));
    const result: PlanDocCommitResult = { committed: false, commitError };
    if (ambiguous || (writeAttempted && commitError.includes("PLAN_DOC_SIDE_REF_UNREADABLE"))) {
      result.outcome = "uncertain";
    }
    return result;
  } finally {
    if (tempIndex !== undefined) {
      try { unlinkSync(tempIndex); } catch { /* best-effort: a killed process may leave a stale index */ }
    }
  }
}

export interface LatestGateVerdict {
  verdict: "PASS" | "REFINE" | "ESCALATE";
  at: string;
  /** Exact document line the verdict was parsed from, without the trailing newline. */
  line: string;
}

const GATE_TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const GATE_LINE_RE = /^- ([A-Za-z0-9][A-Za-z0-9._-]{0,63}) (PASS|REFINE|ESCALATE) (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ) ([^\s]+)(?: ref=([^\r\n]+))?(?: :: ([^\r\n]+))?\r?$/;
const GATE_REF_RE = /^sha256:[0-9a-f]{64}$/;

/**
 * Hash of the canonical verdict line. The canonical bytes are exactly what
 * `appendGateLine` writes to `## Gates`: the line plus its trailing newline.
 */
export function gateVerdictHash(line: string): string {
  return `sha256:${createHash("sha256").update(`${line}\n`, "utf8").digest("hex")}`;
}

/** Parse the last recorded verdict for a task from its Gates section. */
export function readLatestGateVerdict(document: string, taskId: string): LatestGateVerdict | undefined {
  const lines = document.split("\n");
  const headings = scanPlanDocHeadings(document);
  const heading = headings.filter((entry) => entry.level === 2 && entry.text === "Gates").at(-1);
  if (!heading) return undefined;
  const nextHeading = headings.find((entry) => entry.index > heading.index && entry.level <= 2);
  let latest: LatestGateVerdict | undefined;
  for (let index = heading.index + 1; index < (nextHeading?.index ?? lines.length); index++) {
    const match = GATE_LINE_RE.exec(lines[index]!);
    if (match?.[1] === taskId) {
      latest = { verdict: match[2] as LatestGateVerdict["verdict"], at: match[3]!, line: lines[index]! };
    }
  }
  return latest;
}

function appendGateLine(existing: string, line: string): { text: string; gates: number } {
  const { headings, endsInFence } = scanPlanDoc(existing);
  if (endsInFence) throw new ValidationError("GATE_VERDICT_UNBALANCED_FENCE: the plan document ends inside a code fence");
  const gatesHeading = headings.find((heading) => heading.level === 2 && heading.text === "Gates");
  if (gatesHeading && headings.some((heading) => heading.index > gatesHeading.index && heading.level <= 2)) {
    throw new ValidationError("GATE_VERDICT_GATES_SECTION_NOT_AT_END: ## Gates must be the final section");
  }
  let text: string;
  if (!gatesHeading) {
    text = `${existing}${existing.endsWith("\n") ? "" : "\n"}\n## Gates\n${line}\n`;
  } else {
    text = `${existing}${existing.endsWith("\n") ? "" : "\n"}${line}\n`;
  }
  const section = text.slice(text.lastIndexOf("## Gates"));
  const gates = section.split("\n").filter((entry) => GATE_LINE_RE.test(entry)).length;
  return { text, gates };
}

async function appendGateVerdictAtomically(projectRoot: string, destination: string, line: string): Promise<number> {
  const parent = dirname(destination);
  assertPlanDocWriteNoSymlinks(projectRoot, destination);
  const existingStat = lstatIfExists(destination);
  if (existingStat === undefined) throw new ValidationError("GATE_VERDICT_DOCUMENT_MISSING: plan document must already exist");
  if (!existingStat.isFile()) throw new ValidationError(`GATE_VERDICT_NOT_REGULAR: ${destination}`);
  if (existingStat.nlink > 1) {
    throw new ValidationError(`GATE_VERDICT_HARDLINK_REFUSED: ${destination} link count=${existingStat.nlink}`);
  }
  assertBeneathProjectRoot(projectRoot, parent);
  assertBeneathProjectRoot(projectRoot, destination);
  const current = readFileSync(destination, "utf8");
  const { text, gates } = appendGateLine(current, line);
  const tempPath = join(parent, `${PLAN_DOC_TEMP_PREFIX}${randomUUID()}.tmp`);
  let tempWritten = false;
  try {
    const fd = openSync(tempPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    tempWritten = true;
    try {
      writeFileSync(fd, text, { encoding: "utf8" });
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    assertPlanDocWriteNoSymlinks(projectRoot, destination);
    const currentEntry = lstatIfExists(destination);
    if (currentEntry === undefined || !currentEntry.isFile()) {
      throw new ValidationError("GATE_VERDICT_DESTINATION_CHANGED: plan document is no longer a regular file");
    }
    if (currentEntry.nlink > 1) {
      throw new ValidationError(`GATE_VERDICT_HARDLINK_REFUSED: ${destination} link count=${currentEntry.nlink}`);
    }
    assertBeneathProjectRoot(projectRoot, parent);
    // A concurrent project-tree writer could swap the parent for a symlink after this check; plan-root apply protection is intended to remove that attacker precondition, and Node does not expose the directory-fd renameat needed to close this residual window.
    renameSync(tempPath, destination);
    tempWritten = false;
    fsyncPlanDocDirectory(parent);
    return gates;
  } finally {
    if (tempWritten) {
      try { unlinkSync(tempPath); } catch { /* best-effort cleanup */ }
    }
  }
}

export function buildGateVerdictOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as {
      projectDir?: unknown; name?: unknown; taskId?: unknown; verdict?: unknown;
      refinementPlan?: unknown; evidenceRef?: unknown; agent?: unknown;
    };
    authorizeHostDispatch(ctx, "gateVerdict", req.sessionID, req.agent, "plan-writer");
    const boundIdentity = ctx.store.get(req.sessionID)?.agent;
    if (typeof payload.agent !== "string") {
      throw new ValidationError("GATE_VERDICT_AGENT_NOT_BOUND: agent must match the bound session identity");
    }
    if (!boundIdentity || payload.agent !== boundIdentity) {
      throw new ValidationError("GATE_VERDICT_AGENT_MISMATCH: agent must match the bound session identity");
    }
    assertPlanDocWriteName(payload.name);
    if (typeof payload.taskId !== "string" || !GATE_TASK_ID_RE.test(payload.taskId)) {
      throw new ValidationError("GATE_VERDICT_TASK_ID_INVALID: taskId must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$");
    }
    if (payload.verdict !== "PASS" && payload.verdict !== "REFINE" && payload.verdict !== "ESCALATE") {
      throw new ValidationError("GATE_VERDICT_INVALID: verdict must be PASS, REFINE, or ESCALATE");
    }
    if (payload.verdict === "REFINE") {
      if (typeof payload.refinementPlan !== "string" || payload.refinementPlan.trim().length === 0) {
        throw new ValidationError("GATE_VERDICT_REFINEMENT_REQUIRED: refinementPlan is required for REFINE and must be non-empty");
      }
      if (payload.refinementPlan !== payload.refinementPlan.trim() || payload.refinementPlan.length > 600 || /[\r\n]/.test(payload.refinementPlan)) {
        throw new ValidationError("GATE_VERDICT_REFINEMENT_INVALID: refinementPlan must be at most 600 characters and contain no newline");
      }
    } else if (payload.refinementPlan !== undefined) {
      throw new ValidationError("GATE_VERDICT_REFINEMENT_FORBIDDEN: refinementPlan is only valid for REFINE");
    }
    if (payload.evidenceRef !== undefined && (typeof payload.evidenceRef !== "string" || payload.evidenceRef.trim().length === 0 || payload.evidenceRef !== payload.evidenceRef.trim() || payload.evidenceRef.length > 200 || /[\r\n]/.test(payload.evidenceRef))) {
      throw new ValidationError("GATE_VERDICT_EVIDENCE_INVALID: evidenceRef must be non-empty, at most 200 characters, and contain no newline");
    }
    const allowedAgents = ctx.config.planWriterAgents;
    if (typeof payload.agent !== "string" || !allowedAgents.includes(payload.agent)) {
      throw new ValidationError(`GATE_VERDICT_AGENT_REFUSED: allowed=[${allowedAgents.join(", ")}]`);
    }
    const { projectRoot } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    const relative = `odd/tasks/${payload.name}.md`;
    assertPlanDocCommitPath(relative);
    const destination = resolve(projectRoot, relative);
    if (!isWithin(projectRoot, destination)) throw new ValidationError("GATE_VERDICT_PATH_ESCAPE: destination escapes project root");
    const rejected = checkProtectedPaths([relative], [...ctx.config.protectedPaths, ...ctx.config.protectedSecurityFiles]);
    if (rejected.length > 0) throw new ValidationError(`GATE_VERDICT_PROTECTED_PATH: ${rejected.join(", ")}`);
    const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    const line = `- ${payload.taskId} ${payload.verdict} ${timestamp} ${boundIdentity}` +
      (payload.evidenceRef !== undefined ? ` ref=${payload.evidenceRef}` : "") +
      (payload.refinementPlan !== undefined ? ` :: ${payload.refinementPlan.trim()}` : "");
    const result = await withPlanDocLock(destination, async () => {
      const gates = await appendGateVerdictAtomically(projectRoot, destination, line);
      const commit = await commitPlanDocRevision(ctx, projectRoot, relative, `docs(odd): ${payload.name} gate ${payload.taskId} ${payload.verdict}`);
      return { gates, ...commit };
    });
    return { name: payload.name, taskId: payload.taskId, verdict: payload.verdict, path: relative, verdictHash: gateVerdictHash(line), ...result };
  };
}

// ---------------------------------------------------------------------------
// D22 gateVerdictAuto: code records a PASS for a clear match, and nothing else.
// The identity (gateRouterAgents) is the trust root for the Jev probabilities: the Jev call lives
// outside the broker, which has no network and no API key. The broker re-derives scope, budget and
// test status itself; anything it cannot derive is MISSING and can never route to RECORD_PASS.
// ---------------------------------------------------------------------------

const GATE_CRITERION_ID_RE = /^[A-Za-z][A-Za-z0-9._-]{0,31}$/;
const GATE_CHAIN_ID_RE = /^c[0-9a-f]{12}$/;
const GATE_AUTO_MAX_ITEMS = 64;
const GATE_AUTO_MAX_TEST_REFS = 8;
const TEST_RUN_LOG_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * The header writeTestRunLog writes; its flags are followed by a literal backslash-n. The optional
 * ` project=<id> tree=<sha>` binding is written ONLY for stage-bound evidence (staging-chain.ts,
 * collectStageTestEvidence: runners run in the worker sandbox on the stage content); a host `testRun`
 * log carries none, so it is never evidence for an unapplied stage and the tests check ignores it.
 */
const TEST_RUN_LOG_HEADER_RE = /^runner=(\S+) exitCode=(-?\d+|null) signal=\S+ timedOut=(true|false) truncated=(true|false)(?: project=(\S+) tree=([0-9a-f]{40}|[0-9a-f]{64}))?\\nstdout/;

interface TestRunLog { command: string; exitCode: number; project?: string; tree?: string; mtimeSeconds: number }

/** A broker-written testRun log: the runner id and its exit status (-1 when it timed out, its output was truncated or it had no exit code), plus its optional binding. */
function readTestRunLog(stateDir: string, id: string): TestRunLog | undefined {
  const path = join(stateDir, "test-runs", `${id}.log`);
  try {
    const entry = lstatSync(path);
    if (!entry.isFile()) return undefined;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const buffer = Buffer.alloc(512);
      const read = readSync(fd, buffer, 0, buffer.length, 0);
      const match = TEST_RUN_LOG_HEADER_RE.exec(buffer.subarray(0, read).toString("utf8"));
      if (!match) return undefined;
      return {
        command: match[1]!,
        exitCode: match[3] === "true" || match[4] === "true" || match[2] === "null" ? -1 : Number(match[2]),
        ...(match[5] === undefined ? {} : { project: match[5], tree: match[6]! }),
        mtimeSeconds: Math.floor(entry.mtimeMs / 1000),
      };
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/** Non-fenced lines of a level-2 plan section; undefined when the section is absent. */
function planDocSectionLines(document: string, heading: string): string[] | undefined {
  const headings = scanPlanDocHeadings(document);
  const found = headings.find((entry) => entry.level === 2 && entry.text === heading);
  if (!found) return undefined;
  const next = headings.find((entry) => entry.index > found.index && entry.level <= 2);
  const out: string[] = [];
  let fence: { character: string; length: number } | undefined;
  for (const raw of document.split("\n").slice(found.index + 1, next?.index)) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (fence) {
      if (new RegExp(`^[ \\t]{0,3}${fence.character}{${fence.length},}[ \\t]*$`).test(line)) fence = undefined;
      continue;
    }
    const opening = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
    if (opening) { fence = { character: opening[1]![0]!, length: opening[1]!.length }; continue; }
    out.push(line);
  }
  return out;
}

/** Bullet entries of a level-2 plan section (fenced code is not scope); undefined when the section is absent. */
function planDocSectionBullets(document: string, heading: string): string[] | undefined {
  return planDocSectionLines(document, heading)
    ?.map((line) => /^- `?([^`\s]+)`?\s*$/.exec(line)?.[1])
    .filter((entry): entry is string => entry !== undefined);
}

export function buildGateVerdictAutoOp(ctx: OpContext): OpHandler {
  return async (req) => {
    authorizeHostDispatch(ctx, "gateVerdictAuto", req.sessionID, req.agent);
    const boundIdentity = ctx.store.get(req.sessionID)!.agent as string;
    assertPayloadKeys("gateVerdictAuto", req.payload);
    const payload = payloadOf(req) as Record<string, unknown>;
    assertPlanDocWriteName(payload.name);
    const name = payload.name;
    if (typeof payload.taskId !== "string" || !GATE_TASK_ID_RE.test(payload.taskId)) {
      throw new ValidationError("GATE_VERDICT_TASK_ID_INVALID: taskId must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$");
    }
    const taskId = payload.taskId;
    if (typeof payload.checkpoint !== "string" || !(CHECKPOINTS as readonly string[]).includes(payload.checkpoint)) {
      throw new ValidationError("GATE_AUTO_CHECKPOINT_INVALID: checkpoint must be plan-vs-spec or implementation-vs-spec");
    }
    const checkpoint = payload.checkpoint as (typeof CHECKPOINTS)[number];
    if (typeof payload.chainID !== "string" || !GATE_CHAIN_ID_RE.test(payload.chainID)) {
      throw new ValidationError("GATE_AUTO_CHAIN_INVALID: chainID must be a chain id");
    }
    if (typeof payload.n !== "number" || !Number.isInteger(payload.n) || payload.n < 1) {
      throw new ValidationError("GATE_AUTO_STAGE_INVALID: n must be a positive integer");
    }
    const strings = (value: unknown, what: string, pattern: RegExp, max: number): string[] => {
      if (!Array.isArray(value) || value.length > max || value.some((entry) => typeof entry !== "string" || !pattern.test(entry))) {
        throw new ValidationError(`GATE_AUTO_PAYLOAD_INVALID: ${what} must be an array of at most ${max} valid entries`);
      }
      return value as string[];
    };
    const expectedCriteria = strings(payload.expectedCriteria, "expectedCriteria", GATE_CRITERION_ID_RE, GATE_AUTO_MAX_ITEMS);
    if (expectedCriteria.length === 0) throw new ValidationError("GATE_AUTO_PAYLOAD_INVALID: expectedCriteria must not be empty");
    const testRunRefs = strings(payload.testRunRefs, "testRunRefs", TEST_RUN_LOG_ID_RE, GATE_AUTO_MAX_TEST_REFS);
    if (!Array.isArray(payload.criteria) || payload.criteria.length > GATE_AUTO_MAX_ITEMS) {
      throw new ValidationError("GATE_AUTO_PAYLOAD_INVALID: criteria must be an array of at most 64 entries");
    }
    // An absent p is "unsure" (routes to the spec check); a present p must be a finite probability.
    const criteria = (payload.criteria as unknown[]).map((entry): { id: string; p?: number } => {
      const item = entry as Record<string, unknown> | null;
      if (typeof item !== "object" || item === null || Array.isArray(item) || Object.keys(item).some((key) => key !== "id" && key !== "p")) {
        throw new ValidationError("GATE_AUTO_PAYLOAD_INVALID: every criterion is exactly { id, p? }");
      }
      if (typeof item.id !== "string" || !GATE_CRITERION_ID_RE.test(item.id)) throw new ValidationError("GATE_AUTO_PAYLOAD_INVALID: criterion id is invalid");
      if (item.p === undefined) return { id: item.id };
      if (typeof item.p !== "number" || !Number.isFinite(item.p) || item.p < 0 || item.p > 1) {
        throw new ValidationError(`GATE_AUTO_PROBABILITY_INVALID: p of ${item.id} must be a finite number in [0, 1]`);
      }
      return { id: item.id, p: item.p };
    });

    const { projectID, projectRoot } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    const relative = `odd/tasks/${name}.md`;
    assertPlanDocCommitPath(relative);
    const destination = resolve(projectRoot, relative);
    if (!isWithin(projectRoot, destination)) throw new ValidationError("GATE_VERDICT_PATH_ESCAPE: destination escapes project root");
    const rejected = checkProtectedPaths([relative], [...ctx.config.protectedPaths, ...ctx.config.protectedSecurityFiles]);
    if (rejected.length > 0) throw new ValidationError(`GATE_VERDICT_PROTECTED_PATH: ${rejected.join(", ")}`);

    // Broker-held evidence: the pinned stage (baseline..result), never a caller-named diff.
    const { chain, stage } = await stageShow(ctx, payload.chainID, payload.n);
    if (chain.projectID !== projectID) throw new ValidationError("GATE_AUTO_STAGE_PROJECT: the chain belongs to another project");
    if ((stage.state !== "READY" && stage.state !== "APPROVED") || !stage.result || !stage.changedPaths) {
      throw new ValidationError(`GATE_AUTO_STAGE_STATE: stage ${payload.n} is ${stage.state}; only a READY or APPROVED stage with a result can be gated`);
    }
    const stageResult = stage.result;
    const stagePaths = stage.changedPaths;
    const numstatRun = await runHostStep(ctx, buildNumstatArgv(stage.baseline, stageResult), projectRoot);
    let numstat: ReturnType<typeof parseNumstat> | undefined;
    if (numstatRun.status === 0 && !numstatRun.stdoutTruncated) {
      try { numstat = parseNumstat(numstatRun.stdout); } catch { numstat = undefined; }
    }
    // The line counts must describe exactly the stage's changed paths, or they are unusable.
    if (numstat && numstat.map((entry) => entry.path).sort().join("\0") !== [...stagePaths].sort().join("\0")) numstat = undefined;
    // Test status is read from the broker's own testRun logs, and only a log whose header binds it to THIS
    // project and the stage result's tree, and that is newer than the pinned result, counts as evidence
    // for the staged content. Anything else is dropped, so the tests check is missing (fail closed).
    const treeRun = await runHostStep(ctx, ["git", "rev-parse", "--verify", `${stageResult}^{tree}`], projectRoot);
    const timeRun = await runHostStep(ctx, ["git", "show", "-s", "--format=%ct", stageResult], projectRoot);
    const stageTree = treeRun.status === 0 ? treeRun.stdout.trim() : undefined;
    const stageSeconds = timeRun.status === 0 && /^\d+$/.test(timeRun.stdout.trim()) ? Number(timeRun.stdout.trim()) : undefined;
    const testResults = testRunRefs
      .map((id) => readTestRunLog(ctx.config.stateDir, id))
      .filter((entry): entry is TestRunLog =>
        entry !== undefined && stageTree !== undefined && stageSeconds !== undefined &&
        entry.project === projectID && entry.tree === stageTree && entry.mtimeSeconds >= stageSeconds);

    return withPlanDocLock(destination, async () => {
      const documentStat = lstatIfExists(destination);
      if (documentStat === undefined || !documentStat.isFile()) throw new ValidationError("GATE_VERDICT_DOCUMENT_MISSING: plan document must already exist as a regular file");
      const current = readFileSync(destination, "utf8");
      const gates = scanPlanDocHeadings(current).find((entry) => entry.level === 2 && entry.text === "Gates");
      const specText = gates ? current.slice(0, gates.offset) : current;
      for (const id of expectedCriteria) {
        if (!new RegExp(`(?:^|[^A-Za-z0-9._-])${id.replace(/\./g, "\\.")}(?![A-Za-z0-9._-])`).test(specText)) {
          throw new ValidationError(`GATE_AUTO_CRITERION_UNKNOWN: ${id} does not appear in the plan document`);
        }
      }
      const planTasks = (planDocSectionLines(current, "Tasks") ?? []).join("\n");
      if (!new RegExp(`(?:^|[^A-Za-z0-9._-])${taskId.replace(/\./g, "\\.")}(?![A-Za-z0-9._-])`).test(planTasks)) {
        throw new ValidationError(`GATE_AUTO_TASK_UNKNOWN: ${taskId} is not in the plan's Tasks section`);
      }
      // plan-vs-spec is checked against the plan alone (D29): only its Allowed edit surfaces are derivable.
      const deterministic = runDeterministicChecks({
        checkpoint,
        maxApplyDiffLines: ctx.config.resource.maxApplyDiffLines,
        allowedPaths: planDocSectionBullets(current, "Allowed edit surfaces"),
        protectedPatterns: [...ctx.config.protectedPaths, ...ctx.config.protectedSecurityFiles],
        ...(checkpoint === "implementation-vs-spec" && stagePaths.length > 0
          ? { touchedPaths: stagePaths, testResults, requiredCommands: runnersForProject(ctx.config.testRunners, projectID).map((runner) => runner.id), numstat }
          : {}),
      });
      const route = routeGate({ checkpoint, deterministic, expectedCriteria, criteria });
      const summary = { route, recorded: false, taskId, checkpoint, checks: deterministic.checks as GateCheck[] };
      if (route !== "RECORD_PASS") return summary;

      const canonical = JSON.stringify({
        taskId, checkpoint, chainID: payload.chainID, n: payload.n, baseline: stage.baseline, result: stageResult,
        expected: [...expectedCriteria].sort(),
        criteria: criteria.map((entry) => [entry.id, entry.p]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
        checks: deterministic.checks.map((entry) => [entry.check, entry.passed, entry.detail]),
      });
      const ref = `d22-auto:${checkpoint}:${payload.chainID}.${payload.n}:sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
      const latest = readLatestGateVerdict(current, taskId);
      if (latest) {
        if (latest.verdict !== "PASS") {
          throw new PolicyError(`GATE_AUTO_SUPERSEDE_REFUSED: the latest verdict for ${taskId} is a Planner ${latest.verdict}; code may only record a first PASS`);
        }
        const author = latest.line.split(" ")[4];
        if (latest.line.includes(` ref=${ref} :: `) && author !== undefined && ctx.config.gateRouterAgents.includes(author)) {
          return { ...summary, replayed: true, verdict: "PASS", path: relative, verdictHash: gateVerdictHash(latest.line) };
        }
        throw new PolicyError(`GATE_AUTO_PASS_EXISTS: ${taskId} already has a PASS; code never adds a second or conflicting one`);
      }
      // The stage may have been rejected or replaced since it was read: re-check it under the lock, immediately before the append.
      const again = (await stageShow(ctx, payload.chainID as string, payload.n as number)).stage;
      if ((again.state !== "READY" && again.state !== "APPROVED") || again.result !== stageResult) {
        throw new ValidationError(`GATE_AUTO_STAGE_STATE: stage ${payload.n} changed to ${again.state} before the verdict was recorded`);
      }
      const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
      const probabilities = [...criteria].sort((a, b) => a.id.localeCompare(b.id)).map((entry) => `${entry.id}=${entry.p}`).join(",");
      const line = `- ${taskId} PASS ${timestamp} ${boundIdentity} ref=${ref} :: code-recorded under D22; p=${probabilities}; ` +
        `checks=${deterministic.checks.map((entry) => `${entry.check}:pass`).join(",")}; stage=${stageResult.slice(0, 12)}`;
      const appended = await appendGateVerdictAtomically(projectRoot, destination, line);
      const commit = await commitPlanDocRevision(ctx, projectRoot, relative, `docs(odd): ${name} gate ${taskId} PASS (code-recorded, D22)`);
      return { ...summary, recorded: true, verdict: "PASS", name, path: relative, verdictHash: gateVerdictHash(line), gates: appended, ...commit };
    });
  };
}

function leadingPlanFrontmatter(content: string): string | null {
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  return match?.[1] ?? null;
}

function hasFrontmatterKey(frontmatter: string, key: string): boolean {
  return frontmatter.split(/\r?\n/).some((line) => new RegExp(`^${key}:[ \t]*`).test(line));
}

function frontmatterValue(frontmatter: string, key: string): string | null {
  const line = frontmatter.split(/\r?\n/).find((entry) => new RegExp(`^${key}:[ \t]*`).test(entry));
  if (line === undefined) return null;
  return line.slice(line.indexOf(":") + 1).replace(/\s+#.*$/, "").trim().replace(/^(['"])(.*)\1$/, "$2");
}

export function buildPlanDocWriteOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as {
      projectDir?: unknown; target?: unknown; name?: unknown; content?: unknown;
      expectedRevision?: unknown; note?: unknown; agent?: unknown;
    };
    authorizeHostDispatch(ctx, "planDocWrite", req.sessionID, req.agent, "plan-writer");
    const boundIdentity = ctx.store.get(req.sessionID)?.agent;
    if (typeof payload.agent !== "string") {
      throw new ValidationError("PLAN_WRITE_AGENT_NOT_BOUND: agent must match the bound session identity");
    }
    if (!boundIdentity || payload.agent !== boundIdentity) {
      throw new ValidationError("PLAN_WRITE_AGENT_MISMATCH: agent must match the bound session identity");
    }
    if (payload.target !== "tasks" && payload.target !== "mini") {
      throw new ValidationError("PLAN_WRITE_TARGET_INVALID: target must be tasks or mini");
    }
    assertPlanDocWriteName(payload.name);
    if (typeof payload.content !== "string") throw new ValidationError("PLAN_WRITE_CONTENT_INVALID: content must be a string");
    const contentBytes = Buffer.byteLength(payload.content, "utf8");
    if (contentBytes < 1) throw new ValidationError("PLAN_WRITE_CONTENT_INVALID: content must be at least 1 byte");
    if (contentBytes > PLAN_DOC_WRITE_MAX_BYTES) {
      throw new ValidationError(`PLAN_WRITE_CONTENT_TOO_LARGE: cap=${PLAN_DOC_WRITE_MAX_BYTES} observed=${contentBytes}`);
    }
    const frontmatter = leadingPlanFrontmatter(payload.content);
    const route = frontmatter === null ? null : frontmatterValue(frontmatter, "route");
    const isPmWriter = normalizeRoleKey(boundIdentity) === "pm";
    if (payload.target === "mini" && isPmWriter) {
      // PM-authored mini plans require a frontmatter route other than Sol. The
      // orchestrator, the planner and any other configured plan writer may
      // draft a mini plan without one.
      // The contract does not define a canonical Sol route spelling; refuse the token case-insensitively.
      if (!route || route.toLowerCase() === "sol") {
        throw new ValidationError("PLAN_WRITE_PM_ROUTE_REFUSED: PM mini plans require a frontmatter route other than Sol");
      }
    }
    if (frontmatter !== null) {
      const brokerKeys = ["route", "tier", "gate"].filter((key) => hasFrontmatterKey(frontmatter, key));
      const permittedMiniRoute = payload.target === "mini" && route !== null && route.toLowerCase() !== "sol";
      const refusedKeys = brokerKeys.filter((key) => key !== "route" || !permittedMiniRoute);
      if (refusedKeys.length > 0) {
        throw new ValidationError(`PLAN_WRITE_BROKER_FRONTMATTER_REFUSED: ${refusedKeys.join(", ")}`);
      }
    }
    const scanned = scanPlanDoc(payload.content);
    const embeddedSection = scanned.headings.find((heading) =>
      heading.level === 2 && PLAN_DOC_BROKER_SECTIONS.includes(heading.text),
    );
    if (embeddedSection) {
      throw new ValidationError(`PLAN_WRITE_CONTENT_SECTION_REFUSED: ## ${embeddedSection.text}`);
    }
    if (scanned.endsInFence) {
      throw new ValidationError("PLAN_WRITE_UNBALANCED_FENCE: a code fence is not closed, or a fence starts in a list item on the same line as the list marker");
    }
    if (typeof payload.note !== "string" || payload.note.trim().length === 0 || payload.note.trim().length > 200 || /[\r\n]/.test(payload.note)) {
      throw new ValidationError("PLAN_WRITE_NOTE_INVALID: note must be non-empty, at most 200 characters, and contain no newline");
    }
    if (typeof payload.expectedRevision !== "number" || !Number.isInteger(payload.expectedRevision) || payload.expectedRevision < 0) {
      throw new ValidationError("PLAN_WRITE_REVISION_INVALID: expectedRevision must be an integer >= 0");
    }
    const allowedAgents = payload.target === "tasks"
      ? ctx.config.planWriterAgents
      // Mini drafts admit the plan writers plus the read-only orchestrator
      // identities that `planDocWrite` already authorizes for draft writes.
      : [...new Set([...ctx.config.planWriterAgents, ...ctx.config.planMiniWriterAgents, ...ctx.config.readOnlyAgents])];
    if (typeof payload.agent !== "string" || !allowedAgents.includes(payload.agent)) {
      throw new ValidationError(`PLAN_WRITE_AGENT_REFUSED: target=${payload.target} allowed=[${allowedAgents.join(", ")}]`);
    }
    const { projectRoot } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    const relative = `odd/${payload.target}/${payload.name}.md`;
    assertPlanDocCommitPath(relative);
    const destination = resolve(projectRoot, relative);
    if (!isWithin(projectRoot, destination)) throw new ValidationError("PLAN_WRITE_PATH_ESCAPE: destination escapes project root");
    const rejected = checkProtectedPaths([relative], [...ctx.config.protectedPaths, ...ctx.config.protectedSecurityFiles]);
    if (rejected.length > 0) throw new ValidationError(`PLAN_WRITE_PROTECTED_PATH: ${rejected.join(", ")}`);
    const result = await withPlanDocLock(destination, async () => {
      const written = await writePlanDocAtomically(projectRoot, destination, payload.content as string, boundIdentity, payload.note as string, payload.expectedRevision as number);
      const commit = await commitPlanDocRevision(ctx, projectRoot, relative, `docs(odd): ${payload.name} r${written.revision} plan revision`);
      return { ...written, ...commit };
    });
    return { target: payload.target, path: relative, ...result };
  };
}

// ---------------------------------------------------------------------------
// Plan document archive (fixed same-repository move + side-ref record)
// ---------------------------------------------------------------------------

export function planArchiveRelativePaths(
  target: "tasks" | "mini",
  name: string,
): { source: string; destination: string } {
  return { source: `odd/${target}/${name}.md`, destination: `odd/${target}/archive/${name}.md` };
}

/** Only the two matching archive layouts form a valid pair; never a generic regex. */
export function assertPlanArchivePair(
  target: unknown,
  name: unknown,
  source: unknown,
  destination: unknown,
): void {
  if (target !== "tasks" && target !== "mini") {
    throw new ValidationError("PLAN_ARCHIVE_TARGET_INVALID: target must be tasks or mini");
  }
  const expected = planArchiveRelativePaths(target, String(name));
  if (source !== expected.source || destination !== expected.destination) {
    throw new ValidationError(`PLAN_ARCHIVE_PATH_ESCAPE: ${String(source)} -> ${String(destination)}`);
  }
}

function planArchiveFailure(code: string, result: HostStepResult): StateError {
  const detail = planDocCommitError(result.stderr) ||
    (result.timedOut ? "git step timed out" : `git exited ${String(result.status)}`);
  return new StateError(`${code}: ${detail}`);
}

/** Refuse preexisting staged or conflicted entries on the two participating paths. */
async function assertPlanArchiveIndexClean(
  ctx: OpContext,
  projectRoot: string,
  paths: readonly string[],
): Promise<void> {
  const result = await runHostStep(
    ctx,
    ["git", "status", "--porcelain=v1", "-z", "--", ...paths],
    projectRoot,
    PLAN_DOC_COMMIT_TIMEOUT_MS,
    { ...PLAN_DOC_COMMIT_ENV },
  );
  if (result.status !== 0) throw planArchiveFailure("PLAN_ARCHIVE_INDEX_UNREADABLE", result);
  for (const record of result.stdout.split("\0")) {
    const code = record.slice(0, 2);
    if (!/^[ MADRCUT?!]{2}$/.test(code) || record[2] !== " ") continue;
    if (code === "??" || code === "!!" || code[0] === " " || code[0] === "?") continue;
    throw new ValidationError(`PLAN_ARCHIVE_INDEX_DIRTY: ${record.slice(3)}`);
  }
}

/** Move the archived bytes back; a failure names both relative paths. */
export function rollbackPlanArchiveMove(
  source: string,
  destination: string,
  sourceRelative: string,
  destinationRelative: string,
  rename: (from: string, to: string) => void = renameSync,
): void {
  try {
    rename(destination, source);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    const error = new StateError(
      `PLAN_ARCHIVE_ROLLBACK_FAILED: ${sourceRelative} -> ${destinationRelative}: ${detail}`,
    );
    (error as { cause?: unknown }).cause = cause;
    throw error;
  }
}

export function buildPlanArchiveOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as {
      projectDir?: unknown; target?: unknown; name?: unknown; note?: unknown; agent?: unknown;
    };
    authorizeHostDispatch(ctx, "planArchive", req.sessionID, req.agent, "plan-writer");
    const boundIdentity = ctx.store.get(req.sessionID)?.agent;
    if (typeof payload.agent !== "string") {
      throw new ValidationError("PLAN_ARCHIVE_AGENT_NOT_BOUND: agent must match the bound session identity");
    }
    if (!boundIdentity || payload.agent !== boundIdentity) {
      throw new ValidationError("PLAN_ARCHIVE_AGENT_MISMATCH: agent must match the bound session identity");
    }
    if (payload.target !== "tasks" && payload.target !== "mini") {
      throw new ValidationError("PLAN_ARCHIVE_TARGET_INVALID: target must be tasks or mini");
    }
    assertPlanDocWriteName(payload.name);
    if (
      typeof payload.note !== "string" || payload.note.trim().length === 0 ||
      payload.note.trim().length > 200 || /[\r\n]/.test(payload.note)
    ) {
      throw new ValidationError(
        "PLAN_ARCHIVE_NOTE_INVALID: note must be non-empty, at most 200 characters, and contain no newline",
      );
    }
    const target = payload.target;
    const allowedAgents = target === "tasks"
      ? ctx.config.planWriterAgents
      : [...new Set([...ctx.config.planWriterAgents, ...ctx.config.planMiniWriterAgents, ...ctx.config.readOnlyAgents])];
    if (!allowedAgents.includes(payload.agent)) {
      throw new ValidationError(`PLAN_ARCHIVE_AGENT_REFUSED: target=${target} allowed=[${allowedAgents.join(", ")}]`);
    }
    const { projectRoot } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    const { source, destination } = planArchiveRelativePaths(target, payload.name);
    assertPlanArchivePair(target, payload.name, source, destination);
    const sourceAbsolute = resolve(projectRoot, source);
    const destinationAbsolute = resolve(projectRoot, destination);
    const protectedPatterns = [...ctx.config.protectedPaths, ...ctx.config.protectedSecurityFiles];
    for (const relative of [source, destination]) {
      if (!isWithin(projectRoot, resolve(projectRoot, relative))) {
        throw new ValidationError(`PLAN_ARCHIVE_PATH_ESCAPE: ${relative}`);
      }
    }
    const rejected = checkProtectedPaths([source, destination], protectedPatterns);
    if (rejected.length > 0) throw new ValidationError(`PLAN_ARCHIVE_PROTECTED_PATH: ${rejected.join(", ")}`);

    const [firstKey, secondKey] = [sourceAbsolute, destinationAbsolute].sort() as [string, string];
    return withPlanDocLock(firstKey, () => withPlanDocLock(secondKey, async () => {
      const paths = [source, destination];
      const recheck = () => {
        assertPlanDocWriteNoSymlinks(projectRoot, sourceAbsolute);
        assertPlanDocWriteNoSymlinks(projectRoot, destinationAbsolute);
        const blocked = checkProtectedPaths(paths, protectedPatterns);
        if (blocked.length > 0) throw new ValidationError(`PLAN_ARCHIVE_PROTECTED_PATH: ${blocked.join(", ")}`);
      };

      recheck();
      const sourceStat = lstatIfExists(sourceAbsolute);
      if (sourceStat === undefined) throw new ValidationError(`PLAN_ARCHIVE_SOURCE_MISSING: ${source}`);
      if (!sourceStat.isFile()) throw new ValidationError(`PLAN_ARCHIVE_NOT_REGULAR: ${source}`);
      if (sourceStat.nlink > 1) {
        throw new ValidationError(`PLAN_ARCHIVE_HARDLINK_REFUSED: ${source} link count=${sourceStat.nlink}`);
      }
      if (lstatIfExists(destinationAbsolute) !== undefined) {
        throw new ValidationError(`PLAN_ARCHIVE_DESTINATION_EXISTS: ${destination}`);
      }

      await assertPlanArchiveIndexClean(ctx, projectRoot, paths);

      mkdirSync(dirname(destinationAbsolute), { recursive: true, mode: 0o755 });
      recheck();
      if (lstatIfExists(destinationAbsolute) !== undefined) {
        throw new ValidationError(`PLAN_ARCHIVE_DESTINATION_EXISTS: ${destination}`);
      }
      if (lstatIfExists(sourceAbsolute) === undefined) {
        throw new ValidationError(`PLAN_ARCHIVE_SOURCE_MISSING: ${source}`);
      }

      let moved = false;
      let uncertain = false;
      try {
        renameSync(sourceAbsolute, destinationAbsolute);
        moved = true;
        fsyncPlanDocDirectory(dirname(destinationAbsolute));
        // The same side-ref recorder as plan/gate/tick writes: HEAD, the real
        // index and the worktree stay untouched, so a TRACKED source keeps its
        // index entry and reports ` D <source>` afterwards by design.
        const recorded = await recordPlanDocSideRef(
          ctx, projectRoot, { add: [destination], remove: [source] },
          `docs(odd): archive ${target}/${payload.name}`,
        );
        if (recorded.committed === false && recorded.outcome === "uncertain") {
          // Never undo a move whose record may have landed: the side ref is
          // the proof, not the absence of an error.
          uncertain = true;
          const failure = new StateError(`PLAN_ARCHIVE_COMMIT_UNCERTAIN: ${recorded.commitError ?? "no record id"}`);
          (failure as { cause?: unknown }).cause = recorded;
          throw failure;
        }
        if (recorded.committed === false) {
          const failure = new StateError(`PLAN_ARCHIVE_COMMIT_FAILED: ${recorded.commitError ?? "no record id"}`);
          (failure as { cause?: unknown }).cause = recorded;
          throw failure;
        }
        return {
          target, path: source, archivedPath: destination, committed: true,
          commit: recorded.commit, ref: recorded.ref,
        };
      } catch (error) {
        if (!moved || uncertain) throw error;
        rollbackPlanArchiveMove(sourceAbsolute, destinationAbsolute, source, destination);
        throw error;
      }
    }));
  };
}

const TASK_MARK_COMMIT_RE = /^[0-9a-f]{40}$/;
const TASK_MARK_ASSESS_TIMEOUT_MS = 120_000;

export type ReviewTier = "high" | "medium" | "passive";

/**
 * Pinned envelope -> tier map (P1c-A): explicit `tier`/`assessment.tier` wins; otherwise the real envelope `risk`
 * domain maps high->high, medium->medium, low/passive->passive only with `review_due: false`; no tier and no risk +
 * `review_due: false` stays passive; anything else fails closed to `high`.
 */
export function assessmentTier(value: unknown): ReviewTier {
  if (typeof value !== "object" || value === null) return "high";
  const result = value as { status?: unknown; json?: unknown };
  if (result.status !== 0) return "high";
  const json = result.json;
  if (typeof json !== "object" || json === null) return "high";
  const record = json as { tier?: unknown; assessment?: { tier?: unknown }; risk?: unknown; review_due?: unknown };
  const tier = record.tier ?? record.assessment?.tier;
  if (tier !== undefined) return tier === "high" || tier === "medium" || tier === "passive" ? tier : "high";
  // Real envelopes carry `risk`, not `tier` (tracker Tier-2: risk:medium, no tier key).
  if (record.risk !== undefined) {
    if (record.risk === "high") return "high";
    if (record.risk === "medium") return "medium";
    // Pinned choice: low (older provider) and passive (gentle-ai 5.3.0) are passive only when the envelope
    // explicitly says no review is due; otherwise fail closed.
    if (record.risk === "low" || record.risk === "passive") return record.review_due === false ? "passive" : "high";
    return "high";
  }
  if (record.review_due === false) return "passive";
  return "high";
}

/**
 * P1c-A: the pinned assessment tiers. `assessmentTier` maps the real envelope
 * domain (explicit `tier`/`assessment.tier`, else `risk`) into this set.
 */
export const REVIEW_TIERS: readonly ReviewTier[] = ["high", "medium", "passive"];

/** P1c-A: the ONE refusal message for an assessment that could not be obtained or read. */
export const STAGE_ASSESS_FAILED = "stage review assessment failed: the stage stays READY and no APPROVED event was recorded";
/** P1c-A: an assessment that is due may not be approved by the broker yet (NEEDS_INPUT). */
export const STAGE_REVIEW_DUE = "stage review assessment is due (review_due: true): run the staged native review (host_review_start with chainID and stage) and acknowledge it, then approve the stage again";

const OWN = Object.prototype.hasOwnProperty;
const ownsKey = (value: object, key: string): boolean => OWN.call(value, key);
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * P1c-A/SP-3 (F1): the ONE pure, side-effect-free envelope validator. The
 * approval gate is its production refusal owner; `reviewStageAtClone` also calls
 * it, but ONLY to decide whether to discard the clone that call reserved. The
 * helper returns the envelope as produced and never throws this refusal, so the
 * gate's reason-mapped `StateError` stays the single caller-facing refusal.
 *
 * Refusal order is frozen (error-code precedence), so each guard owns its code:
 * array/status -> tier validity -> risk validity -> `review_due` boolean ->
 * `review_due === true` (review due, NOT a failed assessment) -> usable field.
 * `assessmentTier` stays byte-identical and is consulted only once the shape is
 * known good; the candidate check stays with the caller that knows the pinned
 * result (it takes no expected result).
 *
 * Seam objects are read by OWN property only: an inherited `review_due` or a
 * prototype-injected field must never satisfy a rule.
 */
export function assertAssessmentEnvelope(value: unknown): ReviewTier {
  const own = (target: Record<string, unknown>, key: string): unknown => (ownsKey(target, key) ? target[key] : undefined);
  if (!isPlainObject(value) || own(value, "status") !== 0) throw new StateError(STAGE_ASSESS_FAILED);
  const json = own(value, "json");
  // An array is an object by `typeof`, and `{}` maps to a tier: both are refused.
  if (!isPlainObject(json)) throw new StateError(STAGE_ASSESS_FAILED);
  const assessment = own(json, "assessment");
  if (assessment !== undefined && !isPlainObject(assessment)) throw new StateError(STAGE_ASSESS_FAILED);
  // P1c-A/SP-3 (F3): presence, not `??`, decides. A tier KEY is a claim even when
  // its value is nullish/undefined, so each level is checked only when its own key
  // is present; any present value outside the pinned domain is refused.
  if (ownsKey(json, "tier") && !REVIEW_TIERS.includes(own(json, "tier") as ReviewTier)) throw new StateError(STAGE_ASSESS_FAILED);
  if (assessment !== undefined) {
    const nested = assessment as Record<string, unknown>;
    if (ownsKey(nested, "tier") && !REVIEW_TIERS.includes(own(nested, "tier") as ReviewTier)) throw new StateError(STAGE_ASSESS_FAILED);
  }
  // P1c-A/SP-3: an explicit risk outside the pinned high/medium/low/passive domain is refused here, before it can map to a tier.
  const risk = own(json, "risk");
  if (risk !== undefined && risk !== "high" && risk !== "medium" && risk !== "low" && risk !== "passive") throw new StateError(STAGE_ASSESS_FAILED);
  // A missing, inherited or non-boolean `review_due` is not evidence of anything: refuse it.
  // This IS the usable-field rule: the only pinned-compatible no-tier/no-risk envelope
  // carries `review_due: false`, so `{}` and `{ assessment: { tier } }` fail here, explicitly.
  const reviewDue = own(json, "review_due");
  if (typeof reviewDue !== "boolean") throw new StateError(STAGE_ASSESS_FAILED);
  // NO positive second-approve path in P1c-A: a candidate due for review is never approved here.
  if (reviewDue === true) throw new StateError(STAGE_REVIEW_DUE);
  return assessmentTier(value);
}

/**
 * First parent of the evidence commit, or undefined when the commit is a root
 * commit (or otherwise unresolvable). `git rev-parse <commit>^` is argv-only and
 * never widens the assessed range to a branch name.
 */
async function resolveEvidenceParent(ctx: OpContext, projectRoot: string, evidenceCommit: string): Promise<string | undefined> {
  const parent = await runHostStep(ctx, ["git", "rev-parse", `${evidenceCommit}^`], projectRoot);
  const id = parent.stdout.trim();
  if (parent.status !== 0 || parent.timedOut || parent.stdoutTruncated || !TASK_MARK_COMMIT_RE.test(id)) return undefined;
  return id;
}

/**
 * Tier for a tick, derived from `baseRef..evidenceCommit`. The evidence commit
 * is normally HEAD, so assessing it as its own base is an empty range that fails
 * closed to `high`; the first parent is the base that makes the range real. An
 * explicit `evidenceBaseRef` wins. A root or unresolvable parent, a failed
 * assessment and a missing assessor all keep the fail-closed `high` tier.
 */
async function taskMarkTier(ctx: OpContext, projectRoot: string, evidenceCommit: string, evidenceBaseRef?: string): Promise<ReviewTier> {
  if (!ctx.reviewAssess) return "high";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const baseRef = evidenceBaseRef ?? await resolveEvidenceParent(ctx, projectRoot, evidenceCommit);
    if (baseRef === undefined) return "high";
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("review assessor timed out")), TASK_MARK_ASSESS_TIMEOUT_MS);
    });
    const result = await Promise.race([
      ctx.reviewAssess({ projectDir: projectRoot, baseRef, committedOnly: true }),
      timeout,
    ]);
    return assessmentTier(result);
  } catch {
    return "high";
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function assertTaskMarkFenceClosed(existing: string): void {
  if (scanPlanDoc(existing).endsInFence) {
    throw new ValidationError("TASK_MARK_UNBALANCED_FENCE: the plan document ends inside a code fence");
  }
}

function appendTaskMarkTick(existing: string, taskId: string, status: "passed" | "failed", evidenceCommit: string, gate: string | undefined, tier: ReviewTier, agent: string, note: string): { text: string; revision: number } {
  assertTaskMarkFenceClosed(existing);
  const headings = scanPlanDocHeadings(existing);
  const ticks = headings.filter((entry) => entry.level === 2 && entry.text === "Ticks");
  if (ticks.length > 1) throw new ValidationError("TASK_MARK_MULTIPLE_TICKS_SECTIONS: plan document has ambiguous Ticks sections");
  const gates = headings.filter((entry) => entry.level === 2 && entry.text === "Gates");
  const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const gateField = gate === undefined ? "" : ` gate=${gate}`;
  const tickLine = `${taskId} ${status} evidence=${evidenceCommit}${gateField} tier=${tier} ${timestamp} ${agent}${note.length > 0 ? `: ${note}` : ""}`;
  let text = existing;
  const finalGate = gates[0];
  const tick = ticks[0];
  if (tick) {
    const endOffset = headings.find((entry) => entry.index > tick.index && entry.level <= 2)?.offset ?? existing.length;
    const after = existing.slice(endOffset).replace(/^\s*/, "");
    text = `${existing.slice(0, endOffset).replace(/\s*$/, "")}\n${tickLine}\n${after && `\n${after}`}`;
  } else if (finalGate) {
    const before = existing.slice(0, finalGate.offset).replace(/\s*$/, "");
    text = `${before}\n\n## Ticks\n${tickLine}\n\n${existing.slice(finalGate.offset)}`;
  } else {
    text = `${existing.replace(/\s*$/, "")}\n\n## Ticks\n${tickLine}\n`;
  }

  const section = planDocRevisionSection(text);
  const revision = section.revision + 1;
  const revisionLine = `- r${revision} ${timestamp} ${agent}: task mark ${taskId} ${status}`;
  const revisionHeadings = scanPlanDocHeadings(text).filter((entry) => entry.level === 2 && entry.text === "Revisions");
  if (revisionHeadings.length > 1) throw new ValidationError("TASK_MARK_MULTIPLE_REVISIONS_SECTIONS: plan document has ambiguous Revisions sections");
  if (revisionHeadings.length === 0) {
    text = computePlanDocAppend(text, `## Revisions\n${revisionLine}`, "Ticks");
  } else {
    text = computePlanDocAppend(text, revisionLine, "Revisions");
  }
  return { text, revision };
}

async function writeTaskMarkAtomically(
  projectRoot: string,
  destination: string,
  taskId: string,
  status: "passed" | "failed",
  evidenceCommit: string,
  gate: string | undefined,
  tier: ReviewTier,
  agent: string,
  note: string,
): Promise<{ revision: number; bytes: number }> {
  const parent = dirname(destination);
  assertPlanDocWriteNoSymlinks(projectRoot, destination);
  const existingStat = lstatIfExists(destination);
  if (existingStat === undefined || !existingStat.isFile()) {
    throw new ValidationError("TASK_MARK_DOCUMENT_MISSING: plan document must already exist as a regular file");
  }
  if (existingStat.nlink > 1) throw new ValidationError(`PLAN_WRITE_HARDLINK_REFUSED: ${destination} link count=${existingStat.nlink}`);
  assertBeneathProjectRoot(projectRoot, parent);
  assertBeneathProjectRoot(projectRoot, destination);
  const existingBytes = readFileSync(destination);
  const existing = existingBytes.toString("utf8");
  const next = appendTaskMarkTick(existing, taskId, status, evidenceCommit, gate, tier, agent, note);
  const tempPath = join(parent, `.plan-doc-${randomUUID()}.tmp`);
  let tempWritten = false;
  try {
    const fd = openSync(tempPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    tempWritten = true;
    try { writeFileSync(fd, next.text, { encoding: "utf8" }); fsyncSync(fd); } finally { closeSync(fd); }
    assertPlanDocWriteNoSymlinks(projectRoot, destination);
    const currentEntry = lstatIfExists(destination);
    if (currentEntry === undefined || !currentEntry.isFile()) throw new ValidationError("TASK_MARK_DESTINATION_CHANGED: plan document is no longer a regular file");
    if (currentEntry.nlink > 1) throw new ValidationError(`PLAN_WRITE_HARDLINK_REFUSED: ${destination} link count=${currentEntry.nlink}`);
    const currentBytes = readFileSync(destination);
    assertPlanDocBytesUnchanged(destination, existingBytes, currentBytes);
    renameSync(tempPath, destination);
    tempWritten = false;
    fsyncPlanDocDirectory(parent);
    return { revision: next.revision, bytes: Buffer.byteLength(next.text, "utf8") };
  } finally {
    if (tempWritten) { try { unlinkSync(tempPath); } catch { /* best-effort cleanup */ } }
  }
}

export function buildTaskMarkOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const payload = payloadOf(req) as {
      projectDir?: unknown; target?: unknown; name?: unknown; taskId?: unknown;
      status?: unknown; evidenceCommit?: unknown; evidenceBaseRef?: unknown; note?: unknown; gateRef?: unknown;
    };
    authorizeHostDispatch(ctx, "taskMark", req.sessionID, req.agent, "plan-writer");
    const boundIdentity = ctx.store.get(req.sessionID)?.agent;
    if (!boundIdentity || normalizeRoleKey(boundIdentity) !== "pm") {
      throw new PolicyError("TASK_MARK_PM_ONLY: only PM identities may mark plan tasks");
    }
    if (payload.target !== "tasks" && payload.target !== "mini") throw new ValidationError("TASK_MARK_TARGET_INVALID: target must be tasks or mini");
    assertPlanDocWriteName(payload.name);
    if (typeof payload.taskId !== "string" || !GATE_TASK_ID_RE.test(payload.taskId)) {
      throw new ValidationError("TASK_MARK_TASK_ID_INVALID: taskId must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$");
    }
    if (payload.status !== "passed" && payload.status !== "failed") throw new ValidationError("TASK_MARK_STATUS_INVALID: status must be passed or failed");
    if (typeof payload.evidenceCommit !== "string" || !TASK_MARK_COMMIT_RE.test(payload.evidenceCommit)) {
      throw new ValidationError("TASK_MARK_EVIDENCE_COMMIT_INVALID: evidenceCommit must be a full lowercase 40-hex commit id");
    }
    if (payload.evidenceBaseRef !== undefined && (typeof payload.evidenceBaseRef !== "string" || !TASK_MARK_COMMIT_RE.test(payload.evidenceBaseRef))) {
      throw new ValidationError("TASK_MARK_EVIDENCE_BASE_REF_INVALID: evidenceBaseRef must be a full lowercase 40-hex commit id");
    }
    if (payload.note !== undefined && typeof payload.note !== "string") throw new ValidationError("TASK_MARK_NOTE_INVALID: note must be a string");
    const note = typeof payload.note === "string"
      ? payload.note.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200)
      : "";
    const { projectRoot } = resolveCanonicalProjectRoot(ctx, payload.projectDir);
    const commitCheck = await runHostStep(ctx, ["git", "cat-file", "-e", `${payload.evidenceCommit}^{commit}`], projectRoot);
    if (commitCheck.status !== 0 || commitCheck.timedOut || commitCheck.stdoutTruncated || commitCheck.stderrTruncated) {
      throw new ValidationError("TASK_MARK_EVIDENCE_COMMIT_UNKNOWN: evidenceCommit does not resolve to a commit in the project");
    }
    const relative = `odd/${payload.target}/${payload.name}.md`;
    assertPlanDocCommitPath(relative);
    const destination = resolve(projectRoot, relative);
    if (!isWithin(projectRoot, destination)) throw new ValidationError("TASK_MARK_PATH_ESCAPE: destination escapes project root");
    const rejected = checkProtectedPaths([relative], [...ctx.config.protectedPaths, ...ctx.config.protectedSecurityFiles]);
    if (rejected.length > 0) throw new ValidationError(`TASK_MARK_PROTECTED_PATH: ${rejected.join(", ")}`);
    const assessorTier = await taskMarkTier(ctx, projectRoot, payload.evidenceCommit, payload.evidenceBaseRef);
    const result = await withPlanDocLock(destination, async () => {
      const currentStat = lstatIfExists(destination);
      if (currentStat === undefined || !currentStat.isFile()) throw new ValidationError("TASK_MARK_DOCUMENT_MISSING: plan document must already exist as a regular file");
      const current = readFileSync(destination, "utf8");
      assertTaskMarkFenceClosed(current);
      const frontmatter = leadingPlanFrontmatter(current);
      const route = frontmatter === null ? null : frontmatterValue(frontmatter, "route");
      const gateSectionExists = scanPlanDocHeadings(current).some((heading) => heading.level === 2 && heading.text === "Gates");
      const latest = readLatestGateVerdict(current, payload.taskId);
      const routed = route !== null && route.length > 0;
      let gateHash: string | undefined;
      if (routed || gateSectionExists) {
        if (!latest || latest.verdict !== "PASS") {
          // Preserve the historical no-PASS refusal unless the caller supplied
          // a gate reference that cannot match any PASS verdict.
          if (payload.gateRef !== undefined) {
            throw new ValidationError("TASK_MARK_GATE_REF_MISMATCH: gateRef does not match the latest PASS gate verdict");
          }
          throw new ValidationError("TASK_MARK_GATE_NOT_PASSED: routed plan tasks require a latest PASS gate verdict");
        }
        if (gateSectionExists) {
          if (payload.gateRef === undefined) {
            throw new ValidationError("TASK_MARK_GATE_REF_REQUIRED: a Gates section requires gateRef from the latest PASS verdict");
          }
          if (typeof payload.gateRef !== "string" || !GATE_REF_RE.test(payload.gateRef)) {
            throw new ValidationError("TASK_MARK_GATE_REF_INVALID: gateRef must match ^sha256:[0-9a-f]{64}$");
          }
          const expectedGateRef = gateVerdictHash(latest.line);
          if (payload.gateRef !== expectedGateRef) {
            throw new ValidationError("TASK_MARK_GATE_REF_MISMATCH: gateRef does not match the latest PASS gate verdict");
          }
          gateHash = payload.gateRef;
        }
      }
      const written = await writeTaskMarkAtomically(projectRoot, destination, payload.taskId as string, payload.status as "passed" | "failed", payload.evidenceCommit as string, gateHash, assessorTier, boundIdentity, note);
      const tickMessage = gateHash === undefined
        ? `docs(odd): ${payload.name} tick ${payload.taskId} ${payload.status}`
        : `docs(odd): ${payload.name} tick ${payload.taskId} ${payload.status} gate ${gateHash.slice("sha256:".length, "sha256:".length + 12)}`;
      const commit = await commitPlanDocRevision(ctx, projectRoot, relative, tickMessage);
      return { ...written, ...commit };
    });
    return { target: payload.target, path: relative, tier: assessorTier, ...result };
  };
}

export const registerProjectOperationMap = {
  registerProject: buildRegisterProjectOp,
};

// ---------------------------------------------------------------------------
// Internal shared-clone stage review composition (P1b).
//
// NO handler, public tool or production trigger exists here: P1c owns the
// trigger, gate-failure semantics, cleanup/retention and candidate binding.
// The clone identity is derived from a typed stage record and the trusted
// broker config, never from a request payload.
// ---------------------------------------------------------------------------

export interface StageReviewCloneInput {
  chainID: string;
  n: number;
  /** Test/composition seam; production uses the typed `stageShow` read. */
  acquire?: (chainID: string, n: number) => Promise<{ chain: ChainRecord; stage: StageStatus }>;
}

/** Test-only injection for the Git and review legs; a decision never supplies one (binary and Git adapter are broker-held). */
export interface StageReviewCloneSeams {
  gitSpawn?: ReviewCloneSpawn;
  reviewSpawn?: SpawnFn;
}

export interface StageReviewCloneResult {
  status: number | null;
  json: unknown;
  clonePath: string;
  /** The pinned stage commit the broker materialised and assessed (broker-derived). */
  result: string;
  /**
   * Set ONLY at the single production return, from the materialiser's `created`
   * flag. Absent on seam/stub envelopes, so a stub can never trigger deletion.
   */
  cloneCreated?: boolean;
}

/** Materialise a broker-derived clone for one READY/APPROVED stage and assess it there. */
export async function reviewStageAtClone(
  ctx: OpContext,
  input: StageReviewCloneInput,
  seams: StageReviewCloneSeams = {},
): Promise<StageReviewCloneResult> {
  const acquire = input.acquire ?? ((chainID: string, n: number) => stageShow(ctx, chainID, n));
  const { chain, stage } = await acquire(input.chainID, input.n);
  if (chain.id !== input.chainID) throw new ValidationError("stage review chain does not match the request");
  if (stage.n !== input.n) throw new ValidationError("stage review stage does not match the request");
  if (stage.state !== "READY" && stage.state !== "APPROVED") {
    throw new ValidationError(`stage ${stage.n} is ${stage.state}, not READY or APPROVED`);
  }
  const zeroCommit = "0".repeat(40);
  if (!isFullCommitId(stage.baseline) || stage.baseline === zeroCommit) {
    throw new ValidationError("stage baseline is not a full commit id");
  }
  if (stage.result === undefined || !isFullCommitId(stage.result) || stage.result === zeroCommit) {
    throw new ValidationError("stage has no full result commit");
  }
  // Only an OMITTED attempt means exactly 1 (SPEC-POST-B1): `?? 1` would also
  // accept an explicit null and materialise an unintended attempt.
  const attempt = stage.attempt === undefined ? 1 : stage.attempt;
  if (!Number.isSafeInteger(attempt) || attempt <= 0) throw new ValidationError("stage attempt is invalid");
  // Approved-source allowlist check BEFORE any clone or Git effect.
  projectDirFor(ctx, chain.projectID);

  const clone = await materializeReviewClone(
    {
      stateDir: ctx.config.stateDir,
      projectID: chain.projectID,
      chainID: chain.id,
      stage: stage.n,
      ...(stage.attempt === undefined ? {} : { attempt }),
      baseline: stage.baseline,
      result: stage.result,
    },
    {
      projects: ctx.config.projects,
      ...(seams.gitSpawn === undefined ? {} : { spawn: seams.gitSpawn }),
    },
  );
  // SPEC-POST-B2/SEC-POST-2: the generic runtime `run` keeps its behaviour, so
  // this helper's review-spawn seam refuses a truncated stream itself and never
  // hands a byte-capped prefix to the JSON parse (a truncated body can still be
  // valid JSON, so truncation must be rejected on the flag, not on parse).
  const reviewSpawn: SpawnFn = async (argv, options) => {
    let result: SpawnResult;
    try {
      result = await (seams.reviewSpawn ?? ctx.git.spawn)(argv, options);
    } catch (error) {
      if (error instanceof SddRuntimeError) throw error;
      throw new SddRuntimeError("review assess could not be spawned");
    }
    if (result.outputTruncated === true || result.stderrTruncated === true) {
      throw new SddRuntimeError("review assess output exceeded its bound");
    }
    return result;
  };
  // The clone identity here is broker-derived; a transport/runtime assessment failure
  // removes the clone this call created (a materialisation failure keeps its leaf, P1b).
  // Semantic refusals are NOT decided here: the envelope is returned as produced and the
  // approval gate owns that refusal and the discard of the clone it reserved. The helper
  // ALSO discards when the shared validator declines the envelope (corr-R3-002), because a
  // timed-out gate abandons this call and never observes it.
  const discardOnFailure = () => {
    try {
      removeCreatedReviewClone(ctx.config.stateDir, clone);
    } catch {
      // The refusal stands even if a leftover leaf must be reported instead.
    }
  };
  try {
    // Constructed INSIDE the guard: a throwing constructor would otherwise leak the leaf.
    const executor = new SddRuntimeExecutor({
      binary: ctx.config.sddRuntime.binary,
      projects: ctx.config.projects,
      spawn: reviewSpawn,
      reviewCloneRoot: reviewCloneRoot(ctx.config.stateDir),
    });
    const assessed = await executor.reviewAssess({ projectDir: clone.path, baseRef: stage.baseline, committedOnly: true });
    if (assessed.status !== 0) {
      throw new SddRuntimeError(`review assess exited with status ${assessed.status === null ? "null" : String(assessed.status)}`);
    }
    // Constructed ONCE and returned AS PRODUCED: the approval gate owns the semantic
    // refusal (`assertAssessmentEnvelope` + candidate binding) and the discard of the
    // clone it reserved, so this helper decides no refusal.
    const envelope: StageReviewCloneResult = { status: assessed.status, json: assessed.json, clonePath: clone.path, result: clone.result, cloneCreated: clone.created };
    // corr-R3-002: a gate that TIMED OUT abandoned this call as the race loser and
    // will never observe this envelope, so the helper also discards an invalid envelope
    // best-effort. Once this helper owns that cleanup, clear cloneCreated in the returned
    // envelope so the gate cannot remove a later reservation of the same create-only leaf.
    // Retention honesty (P11): this closes the INVALID-envelope late outcome ONLY. A
    // VALID late envelope that loses the race, a hung helper, the EEXIST leaf and
    // post-leaf materialisation failures all stay retained by design (create-only
    // discipline, P1c).
    try {
      assertAssessmentEnvelope(envelope);
    } catch {
      discardOnFailure();
      return { ...envelope, cloneCreated: false };
    }
    return envelope;
  } catch (error) {
    discardOnFailure();
    throw error;
  }
}

export { formatBytes };
