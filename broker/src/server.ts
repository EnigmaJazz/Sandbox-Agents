/*
 * NDJSON-over-Unix-socket transport for the sandbox broker
 * (SYSTEM_PROMPT.md §6-§10, §20, §26).
 *
 * - Unix socket, chmod 0600, inside the user's runtime dir (0700): the
 *   socket is user-only by construction (§6).
 * - NDJSON request/response framing with per-line size caps; oversized lines
 *   fail closed.
 * - Dispatch is an explicit allowlist of handlers. ANY error — validation,
 *   state, policy, worker, snapshot — fails the request (S14). There is no
 *   fallback path from sandbox execution to host execution, ever.
 * - Per-session serialization via a promise chain so concurrent calls for
 *   one session cannot interleave state transitions.
 * - Feature 2 (pool queue): each NDJSON line is dispatched fire-and-forget,
 *   so a blocked (parked) ensureWorker never blocks other sessions' ops.
 *   When a client socket closes, its parked queue entries are cancelled so
 *   dead sessions cannot leak queue slots or spawn workers later.
 */
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import type { BrokerConfig } from "./config.ts";
import { computeBudget, discoverHostResources } from "./policy.ts";
import { SessionStore, StateError } from "./state.ts";
import { MsbAdapter, MsbError, spawnArgv, type SpawnFn } from "./msb.ts";
import { HostReadExecutor, buildHostReadOps } from "./hostread.ts";
import { REVIEW_INPUT_DIR_NAME, REVIEW_INPUT_MAX_BYTES, SddRuntimeExecutor } from "./sdd-runtime.ts";
import {
  buildReviewAcknowledgeApprovedOp,
  buildReviewAssessOp,
  buildReviewCaptureCorrectionPlanOp,
  buildReviewCaptureRefuterOp,
  buildReviewCaptureResultOp,
  buildReviewCaptureUnachievableOp,
  buildReviewCaptureValidationOp,
  buildReviewLensContextOp,
  buildReviewModeStatusOp,
  buildReviewRecoverOp,
  buildReviewStartOp,
  buildReviewStatusOp,
  buildReviewValidateOp,
  buildSddArchiveComposeOp,
  buildSddAttemptGrantOp,
  buildSddContinueOp,
  buildSddStatusOp,
  buildSddTaskResultOp,
} from "./sdd-service.ts";
import { Logger, durationMs, startTimer } from "./logging.ts";
import {
  buildAdvisorAskOp,
  buildAdvisorGetOp,
  buildAdvisorEvidenceKeepOp,
  buildAdvisorListOp,
  buildAdvisorReadOp,
  buildAdvisorRespondOp,
} from "./advisor-records.ts";
import {
  advisorSocketPath,
  bindAdvisorRequest,
  newAdvisorSessionID,
  refuseAdvisorSessionOnMain,
  type AdvisorBinding,
} from "./advisor-socket.ts";
import { HOST_MUTATION_IDENTITY_OPERATIONS, ValidationError, assertPayloadKeys, findProject } from "./validation.ts";
import { isRole, normalizeRoleKey } from "./role-policy.ts";
import { PolicyError } from "./policy.ts";
import { PendingQueue, QueuedTimedOutError } from "./queue.ts";
import { reapOnDisconnect, startReaper, toReaperLogEntry, type ReaperHandle } from "./reaper.ts";
import { cancelQueuedEntry, drainQueue, restoreCleanupAllocations, sandboxLifecycleKindForOperation, withLifecycleClaim } from "./service.ts";
import { buildCodexReviewHandler, type CodexReviewDeps } from "./codex-review.ts";
import { buildChainAttachOp, buildChainCreateOp, buildChainStatusOp, buildStageApplyOp, buildStageApproveOp, buildStageListOp, buildStageReconcileOp, buildStageRejectOp, buildStageReworkOp, buildStageShowOp } from "./staging-chain.ts";
import { buildReviewConsentListOp, buildReviewConsentRecordOp, buildReviewConsentRevokeOp } from "./review-consent.ts";
import { buildReviewLineageReleaseOp } from "./lineage-release.ts";
import { ensureOwnerCredential } from "./owner-auth.ts";
import { SANDBOX_OPERATIONS } from "./types.ts";
import {
  buildApplyOp,
  buildApplyResultOp,
  buildBindSessionAgentOp,
  buildCopyInInfoOp,
  buildCopyInOp,
  buildCopyOutInfoOp,
  buildCopyOutOp,
  buildDestroyWorkerOp,
  buildForceReleaseUnexportedOp,
  buildInspectUnexportedOp,
  buildDiffOp,
  buildDiscardResultOp,
  buildEnsureWorkerOp,
  buildExecOp,
  buildGrepOp,
  buildGhIssueCreateOp,
  buildOrcaReportOp,
  refuseStageReviewWorker,
  buildGitCommitOp,
  buildGitBranchOp,
  buildGitWorktreeOp,
  buildGitHeadOp,
  buildGitReadOp,
  buildServiceLogsOp,
  buildGitClearCommitIntentOp,
  buildGitPushOp,
  buildHostOp,
  buildKeepResultOp,
  buildListDirOp,
  buildListWorkersOp,
  buildMetricsOp,
  buildPolicyOp,
  buildToolAdmissionOp,
  buildTestRunOp,
  buildPlanDocAppendOp,
  buildPlanDocWriteOp,
  buildPlanArchiveOp,
  buildGateVerdictAutoOp,
  buildGateVerdictOp,
  buildTaskMarkOp,
  buildReviewMaterializeOp,
  buildReviewDiffReadOp,
  buildReviewPipelineRunOp,
  buildReviewPersistOp,
  buildReviewPersistPreflightOp,
  buildPrepareResultOp,
  buildReadFileOp,
  buildResultDiffOp,
  buildRegisterProjectOp,
  buildSandboxResultInstallOp,
  buildSandboxResultOp,
  buildWorkerStatusOp,
  buildWriteFileOp,
  type OpContext,
} from "./service.ts";
import type {
  BrokerError,
  BrokerRequestEnvelope,
  BrokerResponseEnvelope,
  Operation,
} from "./types.ts";

/** JSON escapes a byte to at most 6 bytes (`\u0000`); content may hold any character. */
const JSON_ESCAPE_WORST_CASE = 6;
/** Allowance for the request envelope and every non-payload field. */
const REQUEST_ENVELOPE_ALLOWANCE = 64 * 1024;
/** Bytes of an oversize line kept to recover its request id. */
const OVERSIZE_ID_PREFIX_BYTES = 512;
/** Maximum time to wait for owed responses before forcing a framer-failed socket closed. */
const FRAMER_FAILURE_DRAIN_TIMEOUT_MS = 5_000;
const SOCKET_PROBE_TIMEOUT_MS = 2_000;
/** 128 chars is over 4x the longest Operation name (27 chars). */
const MAX_OPERATION_NAME_LENGTH = 128;
const OVERSIZE_ID_RE = /"id"\s*:\s*"([A-Za-z0-9-]{1,128})"/;

export class SocketInUseError extends Error {
  readonly code = "SOCKET_IN_USE";

  constructor(
    readonly socketPath: string,
    readonly reason: "connected" | "probe-timeout" = "connected",
  ) {
    super(`socket is already served by a live broker (${reason}): ${socketPath}`);
    this.name = "SocketInUseError";
  }
}

export async function raceProbeTimeout<T>(
  probe: Promise<T>,
  timeoutMs: number,
): Promise<T | "probe-timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      probe,
      new Promise<"probe-timeout">((resolve) => {
        timer = setTimeout(() => resolve("probe-timeout"), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function recoverStaleSocket(socketPath: string): Promise<void> {
  let details;
  try {
    details = lstatSync(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!details.isSocket()) {
    throw new Error(`refusing to replace existing path that is not a socket: ${socketPath}`);
  }

  let outcome: "connected" | "probe-timeout";
  try {
    outcome = await raceProbeTimeout(new Promise<"connected">((resolve, reject) => {
      const probe = connect(socketPath);
      probe.once("connect", () => {
        probe.destroy();
        resolve("connected");
      });
      probe.once("error", reject);
    }), SOCKET_PROBE_TIMEOUT_MS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ECONNREFUSED" && code !== "ENOENT") {
      throw new Error(`unable to verify socket listener at ${socketPath} (${code ?? "unknown error"})`, { cause: error });
    }
    try {
      unlinkSync(socketPath);
    } catch (unlinkError) {
      if ((unlinkError as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkError;
    }
    return;
  }
  throw new SocketInUseError(socketPath, outcome);
}

/**
 * The largest request line the broker accepts: the largest payload any
 * operation allows, JSON-escaped in the worst case, plus the envelope. Kept
 * derived from config so a raised payload limit can never be silently
 * undercut by the transport (TODO Tier 2 item 13).
 */
export function maxRequestLineBytes(resource: { contentMaxBytes: number; patchMaxBytes: number }): number {
  const largestPayload = Math.max(resource.contentMaxBytes, resource.patchMaxBytes, REVIEW_INPUT_MAX_BYTES);
  return largestPayload * JSON_ESCAPE_WORST_CASE + REQUEST_ENVELOPE_ALLOWANCE;
}

export type FramedRequest =
  | { kind: "line"; line: string }
  | { kind: "oversize"; id: string | undefined; bytes: number };

/**
 * Splits one connection's byte stream into newline-delimited request lines and
 * caps each line on its own. An oversize line is discarded up to its newline
 * and reported once, with the request id recovered from its first bytes, so
 * the connection (shared by every plugin session) stays usable.
 */
export class RequestLineFramer {
  private pending = Buffer.alloc(0);
  private discarding = false;
  private discardedBytes = 0;
  private discardPrefix = Buffer.alloc(0);

  constructor(private readonly maxLineBytes: number) {}

  push(chunk: Buffer): FramedRequest[] {
    const events: FramedRequest[] = [];
    let data = chunk;
    let offset = 0;
    if (this.discarding) {
      const nl = data.indexOf(0x0a);
      if (nl === -1) {
        this.discardedBytes += data.length;
        return events;
      }
      this.discardedBytes += nl;
      events.push(this.oversize(this.discardPrefix, this.discardedBytes));
      this.discarding = false;
      this.discardedBytes = 0;
      this.discardPrefix = Buffer.alloc(0);
      offset = nl + 1;
    } else if (this.pending.length > 0) {
      data = Buffer.concat([this.pending, chunk]);
    }
    let nl: number;
    while ((nl = data.indexOf(0x0a, offset)) !== -1) {
      const line = data.subarray(offset, nl);
      offset = nl + 1;
      events.push(
        line.length > this.maxLineBytes
          ? this.oversize(line, line.length)
          : { kind: "line", line: line.toString("utf8") },
      );
    }
    const rest = data.subarray(offset);
    if (rest.length > this.maxLineBytes) {
      this.discarding = true;
      this.discardedBytes = rest.length;
      this.discardPrefix = Buffer.from(rest.subarray(0, OVERSIZE_ID_PREFIX_BYTES));
      this.pending = Buffer.alloc(0);
    } else {
      this.pending = Buffer.from(rest);
    }
    return events;
  }

  private oversize(line: Buffer, bytes: number): FramedRequest {
    const prefix = line.subarray(0, OVERSIZE_ID_PREFIX_BYTES).toString("utf8");
    return { kind: "oversize", id: OVERSIZE_ID_RE.exec(prefix)?.[1], bytes };
  }
}
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9-]{1,128}$/;

/**
 * Operations that must never create or persist a session record.
 *
 * - resultDiff is a strict read.
 * - workerStatus is a strict read that the routing guard sends before each host read.
 * - reviewPersistPreflight/toolAdmission are probes.
 * - P1e t2 (F2): the three owner-only consent operations authorize ONLY by the
 *   broker-provisioned owner proof (owner-auth.ts), never by session identity.
 *   Touching the fixed `sandboxctl` identity would persist a record that then
 *   blocks the next request and survives a restart, so these ops stay out of the
 *   touch path entirely.
 */
const NO_SESSION_TOUCH_OPERATIONS: ReadonlySet<Operation> = new Set<Operation>([
  "resultDiff",
  "workerStatus",
  "reviewPersistPreflight",
  "toolAdmission",
  "reviewConsentRecord",
  "reviewConsentList",
  "reviewConsentRevoke",
  "reviewLineageRelease",
]);

interface SocketLike {
  write(data: string | Uint8Array): number;
  end?(): void;
  close(): void;
}

class UnexpectedRequestError extends Error {
  override readonly cause: unknown;

  constructor(readonly envelope: BrokerRequestEnvelope | undefined, cause: unknown) {
    super(cause instanceof Error ? cause.message : "unexpected broker error processing request");
    this.name = "UnexpectedRequestError";
    this.cause = cause;
  }
}

interface QueuedSocketWrite {
  data: Buffer;
  offset: number;
  id?: string;
}

/** Per-connection FIFO: never write a later frame until its predecessor drains. */
export class SocketWriteQueue {
  private readonly writes: QueuedSocketWrite[] = [];
  private onDrained?: () => void;
  private terminationRequested = false;

  constructor(
    private readonly socket: SocketLike,
    private readonly onFailure: (error: unknown, id?: string) => void,
  ) {}

  get hasPendingWrites(): boolean {
    return this.writes.length > 0;
  }

  enqueue(data: string, id?: string): number {
    const write = { data: Buffer.from(data), offset: 0, id };
    this.writes.push(write);
    this.flush();
    return write.offset;
  }

  drain(): void {
    this.flush();
  }

  terminate(onDrained: () => void): void {
    if (this.terminationRequested) return;
    this.terminationRequested = true;
    if (!this.hasPendingWrites) {
      onDrained();
      return;
    }
    this.onDrained = onDrained;
  }

  private notifyDrained(): void {
    if (this.hasPendingWrites || !this.onDrained) return;
    const deferredTermination = this.onDrained;
    this.onDrained = undefined;
    deferredTermination();
  }

  private flush(): void {
    while (this.writes.length > 0) {
      const write = this.writes[0]!;
      try {
        const remaining = write.data.subarray(write.offset);
        const writtenBytes = this.socket.write(remaining);
        if (!Number.isInteger(writtenBytes) || writtenBytes < 0 || writtenBytes > remaining.length) {
          throw new Error(`invalid socket write result: ${writtenBytes}`);
        }
        write.offset += writtenBytes;
        if (write.offset < write.data.length) return;
        this.writes.shift();
      } catch (error) {
        this.writes.length = 0;
        try {
          this.onFailure(error, write.id);
        } finally {
          this.notifyDrained();
        }
        return;
      }
      this.notifyDrained();
    }
  }
}

type ServerContext = OpContext & { sddRuntime: SddRuntimeExecutor };

export class BrokerServer {
  private readonly logger: Logger;
  private readonly ctx: ServerContext;
  private readonly sessionLocks = new Map<string, Promise<unknown>>();
  private readonly activeLocks = new Map<string, number>();
  private readonly framers = new WeakMap<SocketLike, RequestLineFramer>();
  private readonly socketWrites = new WeakMap<SocketLike, SocketWriteQueue>();
  private readonly deadSockets = new WeakSet<SocketLike>();
  /** Sessions each socket has dispatched requests for (disconnect cleanup). */
  private readonly sessionsBySocket = new WeakMap<SocketLike, Set<string>>();
  /** Advisor connections and the one session each is bound to (advisor-socket.ts). */
  private readonly advisorBindings = new WeakMap<SocketLike, AdvisorBinding>();
  private readonly advisorListeners: Array<{ stop(closeActive?: boolean): void }> = [];
  private readonly advisorSocketPaths: string[] = [];
  private listener: { stop(): void } | null = null;
  private reaper: ReaperHandle | null = null;

  private readonly config: BrokerConfig;

  constructor(
    rawConfig: BrokerConfig,
    logger?: Logger,
    private readonly options: { framerFailureDrainTimeoutMs?: number } = {},
  ) {
    // A hand-built config that predates gateRouterAgents starts with the gate router denied (deny by default), not a crash.
    const config: BrokerConfig = rawConfig.gateRouterAgents === undefined ? { ...rawConfig, gateRouterAgents: [] } : rawConfig;
    this.config = config;
    if (typeof config.failLoudUnexpectedErrors !== "boolean") {
      throw new TypeError("BrokerConfig.failLoudUnexpectedErrors must be a boolean");
    }
    if (
      !Array.isArray(config.readOnlyAgents) ||
      config.readOnlyAgents.some((agent) => typeof agent !== "string" || agent.length === 0)
    ) {
      throw new TypeError(
        "BrokerConfig.readOnlyAgents must be an array of non-empty agent names",
      );
    }
    // The stage-review role holds the owner's stage decisions: it is disjoint from every other authority, so no other grant rides on its name.
    const planAuthors = [...(config.planWriterAgents ?? []), ...(config.planMiniWriterAgents ?? [])];
    if (
      !Array.isArray(config.stageReviewAgents) ||
      new Set(config.stageReviewAgents).size !== config.stageReviewAgents.length ||
      config.stageReviewAgents.some(
        (agent) =>
          typeof agent !== "string" ||
          !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(agent) ||
          config.readOnlyAgents.includes(agent) ||
          planAuthors.includes(agent) ||
          isRole(normalizeRoleKey(agent)) ||
          Object.hasOwn(HOST_MUTATION_IDENTITY_OPERATIONS, agent),
      )
    ) {
      throw new TypeError(
        "BrokerConfig.stageReviewAgents must be an array of unique plain agent names disjoint from readOnlyAgents, plan writers, roles and orchestrator identities",
      );
    }
    // D22: the gate router is deny-by-default and disjoint from every other authority, so no other grant rides on its name.
    if (
      !Array.isArray(config.gateRouterAgents) ||
      new Set(config.gateRouterAgents).size !== config.gateRouterAgents.length ||
      config.gateRouterAgents.some(
        (agent) =>
          typeof agent !== "string" ||
          !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(agent) ||
          config.readOnlyAgents.includes(agent) ||
          config.stageReviewAgents.includes(agent) ||
          planAuthors.includes(agent) ||
          isRole(normalizeRoleKey(agent)) ||
          Object.hasOwn(HOST_MUTATION_IDENTITY_OPERATIONS, agent),
      )
    ) {
      throw new TypeError(
        "BrokerConfig.gateRouterAgents must be an array of unique plain agent names disjoint from readOnlyAgents, stageReviewAgents, plan writers, roles and orchestrator identities",
      );
    }
    this.logger =
      logger ?? new Logger({ file: config.logPath, toConsole: config.logPath === undefined });
    const store = new SessionStore(config.stateDir);
    const adapter = new MsbAdapter(config);
    const resources = discoverHostResources();
    const budget = computeBudget(resources, config.resource);
    const spawn: SpawnFn = (argv, opts) => spawnArgv(argv, opts);
    const hostRead = new HostReadExecutor({
      spawn,
      ops: buildHostReadOps(config.hostRead),
      approvedReadRoots: config.approvedExternalReadRoots,
      logLinesMax: config.resource.logLinesMax,
      outputMaxBytes: config.resource.outputMaxBytes,
    });
    const sddRuntime = new SddRuntimeExecutor({
      binary: config.sddRuntime.binary,
      projects: config.projects,
      outputMaxBytes: config.sddRuntime.outputMaxBytes,
      reviewInputDir: join(config.stateDir, REVIEW_INPUT_DIR_NAME),
      spawn,
    });
    this.ctx = {
      config,
      store,
      adapter,
      budget,
      resources,
      pool: { allocations: [] },
      queue: new PendingQueue(),
      sessionLocks: this.sessionLocks,
      activeLocks: this.activeLocks,
      hostRead,
      sddRuntime,
      reviewAssess: (payload) => sddRuntime.reviewAssess(payload),
      logger: this.logger,
      git: {
        spawn,
        runnerMode: process.env.BROKER_GIT_MODE === "real" ? "real" : "planned",
      },
    };
    restoreCleanupAllocations(this.ctx);
  }

  /** Bind the Unix socket and start serving. Resolves once listening. */
  async start(): Promise<void> {
    // Provision the owner credential BEFORE the socket exists: the consent
    // operations fail closed without it, and a symlinked/unsafe credential path
    // must abort startup rather than leave a listener that cannot authorize.
    ensureOwnerCredential(this.config.stateDir);
    const socketPath = this.config.socketPath;
    mkdirSync(join(socketPath, ".."), { recursive: true, mode: 0o700 });
    await recoverStaleSocket(socketPath);
    const listener = await Bun.listen({
      unix: socketPath,
      socket: {
        open: () => {
          /* nothing per-connection */
        },
        data: (socket, data: Buffer) => this.onData(socket as unknown as SocketLike, data),
        drain: (socket) => {
          this.drainSocketWrites(socket as unknown as SocketLike);
        },
        close: (socket) => {
          this.onSocketClose(socket as unknown as SocketLike);
        },
        error: (socket, err) => {
          this.logger.log({
            operation: "connection",
            result: "error",
            error: String(err?.message ?? err),
          });
          this.onSocketClose(socket as unknown as SocketLike);
        },
      },
    });
    this.listener = listener;
    chmodSync(socketPath, 0o600);
    await this.startAdvisorListeners();
    this.logger.log({ operation: "broker.start", result: "ok" });
  }

  /**
   * One 0600 listener per configured advisor project. Each connection is bound
   * at open to a fresh broker-assigned session; see advisor-socket.ts.
   */
  private async startAdvisorListeners(): Promise<void> {
    for (const projectId of this.config.advisorProjects) {
      const project = findProject(this.config.projects, projectId);
      if (!project) {
        throw new ValidationError(`advisor project '${projectId}' is not a registered project`);
      }
      const path = advisorSocketPath(this.config.socketPath, projectId);
      await recoverStaleSocket(path);
      const listener = await Bun.listen({
        unix: path,
        socket: {
          open: (socket) => {
            const sessionID = newAdvisorSessionID(projectId);
            this.advisorBindings.set(socket as unknown as SocketLike, {
              projectId,
              projectPath: project.path,
              sessionID,
            });
            this.logger.log({ operation: "advisor.connect", sessionID, result: "ok" });
          },
          data: (socket, data: Buffer) => this.onData(socket as unknown as SocketLike, data),
          drain: (socket) => {
            this.drainSocketWrites(socket as unknown as SocketLike);
          },
          close: (socket) => this.onSocketClose(socket as unknown as SocketLike),
          error: (socket, err) => {
            this.logger.log({ operation: "advisor.connection", result: "error", error: String(err?.message ?? err) });
            this.onSocketClose(socket as unknown as SocketLike);
          },
        },
      });
      this.advisorListeners.push(listener);
      this.advisorSocketPaths.push(path);
      chmodSync(path, 0o600);
    }
  }

  /**
   * Start the idle reaper (Feature 1). Call after start(): the sweeper
   * releases workers whose records are untouched past reapIdleMs.
   */
  startReaper(): void {
    if (this.reaper) return;
    this.reaper = startReaper(this.ctx, {
      intervalMs: this.config.reapIntervalMs,
      idleMs: this.config.reapIdleMs,
      artifactGraceMs: this.config.artifactGraceMs,
      onLog: (entry) => this.logger.log(toReaperLogEntry(entry)),
      onDrop: () => this.logger.noteReaperTelemetryDrop(),
    });
  }

  /** Close the socket listener and stop the reaper (used by main.ts shutdown). */
  shutdown(): void {
    this.reaper?.stop();
    this.reaper = null;
    const ownsMainSocket = this.listener !== null;
    try {
      this.listener?.stop();
    } catch {
      /* already closed */
    }
    this.listener = null;
    for (const listener of this.advisorListeners.splice(0)) {
      try {
        listener.stop();
      } catch {
        /* already closed */
      }
    }
    if (ownsMainSocket) {
      try {
        unlinkSync(this.config.socketPath);
      } catch {
        /* best-effort cleanup */
      }
    }
    for (const path of this.advisorSocketPaths.splice(0)) {
      try {
        unlinkSync(path);
      } catch {
        /* one advisor socket must not prevent the rest of shutdown */
      }
    }
  }

  private drainSocketWrites(socket: SocketLike): void {
    const queue = this.socketWrites.get(socket);
    // A dead socket may drain only bytes already owed before termination.
    if (!this.deadSockets.has(socket) || queue?.hasPendingWrites) queue?.drain();
  }

  private onData(socket: SocketLike, data: Buffer): void {
    if (this.deadSockets.has(socket)) return;
    const maxLineBytes = maxRequestLineBytes(this.config.resource);
    let framer = this.framers.get(socket);
    if (!framer) {
      framer = new RequestLineFramer(maxLineBytes);
      this.framers.set(socket, framer);
    }
    let events: FramedRequest[];
    try {
      events = framer.push(data);
    } catch (err) {
      this.deadSockets.add(socket);
      this.framers.delete(socket);
      this.logUnexpected(err);
      // The framer may be partially mutated after an allocation failure; do not trust it or send a response.
      let terminated = false;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const terminateOnce = (action: () => void) => {
        if (terminated) return;
        terminated = true;
        if (timeout) clearTimeout(timeout);
        action();
      };
      const endSocket = () => terminateOnce(() => {
        try {
          if (socket.end) socket.end();
          else socket.close();
        } catch {
          try { socket.close(); } catch { /* best-effort terminal fallback */ }
        }
      });
      const forceCloseSocket = () => terminateOnce(() => {
        try { socket.close(); } catch { /* best-effort forced close */ }
        try {
          this.logger.log({
            operation: "connection",
            result: "framer_failure_drain_timeout",
            detail: "forced socket close after framer-failure drain deadline",
          });
        } catch {
          /* Logging must not escape the drain-deadline timer callback. */
        }
      });
      const queue = this.socketWrites.get(socket);
      if (queue?.hasPendingWrites) {
        timeout = setTimeout(forceCloseSocket, this.options.framerFailureDrainTimeoutMs ?? FRAMER_FAILURE_DRAIN_TIMEOUT_MS);
        timeout.unref?.();
        queue.terminate(endSocket);
      } else {
        endSocket();
      }
      return;
    }
    for (const event of events) {
      if (event.kind === "line") {
        void this.dispatchLine(socket, event.line).catch((err) => {
          if (!(err instanceof UnexpectedRequestError)) this.logUnexpected(err);
          this.safeRespond(socket, this.safetyResponse(
            err instanceof UnexpectedRequestError ? err.envelope : undefined,
          ));
        });
        continue;
      }
      // Refuse this request alone; the connection carries other sessions' work.
      if (this.deadSockets.has(socket)) return;
      this.safeRespond(socket, {
        version: 1,
        id: event.id ?? "0",
        ok: false,
        error: {
          code: "protocol",
          message: `request line of ${event.bytes} bytes exceeds the ${maxLineBytes}-byte cap`,
        },
      });
    }
  }

  private async dispatchLine(socket: SocketLike, line: string): Promise<void> {
    const t0 = startTimer();
    let envelope: BrokerRequestEnvelope | undefined;
    let finalWritten = false;
    const writeFinal = (response: BrokerResponseEnvelope) => {
      if (finalWritten) return;
      finalWritten = true;
      // This guarantees at most one final-response attempt, not one successful write: a partial write cannot be retracted.
      try {
        this.respond(socket, response);
      } catch (err) {
        try { this.logUnexpected(err); } catch { /* Logging must not escape after the response attempt. */ }
      }
    };
    try {
      const parsed = this.parseRequest(line);
      if ("error" in parsed) {
        writeFinal(this.errorResponse(parsed.id ?? "0", parsed.error));
        return;
      }
      envelope = parsed.envelope;
      // The connection, not the request, decides an advisor's session and agent.
      try {
        const advisor = this.advisorBindings.get(socket);
        envelope = advisor ? bindAdvisorRequest(envelope, advisor) : refuseAdvisorSessionOnMain(envelope);
      } catch (err) {
        writeFinal(this.errorResponse(envelope.id, err));
        try {
          this.logger.log({ sessionID: envelope.sessionID, operation: envelope.operation, result: "error", error: String((err as Error).message) });
        } catch { /* Logging failure must not change the response. */ }
        return;
      }
      // Track the session on this socket so a close can cancel parked entries.
      const sessions = this.sessionsBySocket.get(socket) ?? new Set<string>();
      sessions.add(envelope.sessionID);
      this.sessionsBySocket.set(socket, sessions);
      try {
        const sendProgress = (position: number) => {
          if (finalWritten) return;
          this.respond(socket, { version: 1, id: envelope!.id, progress: { queued: true, position } } as unknown as BrokerResponseEnvelope);
        };
        const result = await this.withSessionLock(envelope.sessionID, () =>
          this.dispatch(envelope!, sendProgress),
        );
        // Ops in NO_SESSION_TOUCH_OPERATIONS are strict reads/probes or authorize
        // ONLY by the owner proof: they must not create/touch session state.
        if (!NO_SESSION_TOUCH_OPERATIONS.has(envelope.operation)) {
          try { this.ctx.store.touch(envelope.sessionID, { lastOperation: envelope.operation }, envelope.operation); } catch {}
        }

        writeFinal({ version: 1, id: envelope.id, ok: true, result });
        try {
          this.logger.log({
            sessionID: envelope.sessionID,
            agent: envelope.agent,
            operation: envelope.operation,
            result: "ok",
            durationMs: durationMs(t0),
          });
        } catch { /* Logging failure must not change the response. */ }
      } catch (err) {
        const error = toBrokerError(err);
        writeFinal({ version: 1, id: envelope.id, ok: false, error });
        try {
          this.logger.log({
            sessionID: envelope.sessionID,
            agent: envelope.agent,
            operation: envelope.operation,
            result: "error",
            error: error.message,
            durationMs: durationMs(t0),
          });
        } catch { /* Logging failure must not change the response. */ }
      }
    } catch (err) {
      this.logUnexpected(err);
      // Fail-loud surfaces unexpected errors only if no final response was emitted; once it is on the wire, protocol integrity takes precedence over rejection.
      if (this.config.failLoudUnexpectedErrors && !finalWritten) {
        throw new UnexpectedRequestError(envelope, err);
      }
      // Once a final response was written, resolve even in fail-loud mode so onData cannot send a third envelope.
      if (!finalWritten) {
        this.safeRespond(socket, this.safetyResponse(envelope));
        finalWritten = true;
      }
    }
  }

  private safetyResponse(envelope: BrokerRequestEnvelope | undefined): BrokerResponseEnvelope {
    return {
      version: 1,
      id: envelope?.id ?? "0",
      ok: false,
      error: { code: "internal", message: "unexpected broker error processing request" },
    };
  }

  private logUnexpected(err: unknown): void {
    try {
      this.logger.log({
        operation: "request.processing",
        result: "error",
        error: err instanceof Error ? err.stack ?? String(err) : String(err),
      });
    } catch {
      // Logging must not prevent a protocol-level failure response.
    }
  }

  private safeRespond(socket: SocketLike, response: BrokerResponseEnvelope): void {
    if (this.deadSockets.has(socket)) return;
    try {
      this.respond(socket, response);
    } catch {
      try {
        if (socket.end) socket.end();
        else socket.close();
      } catch {
        try { socket.close(); } catch { /* best-effort terminal fallback */ }
      }
    }
  }

  /** Feature 2 disconnect cleanup: cancel queue entries and reap idle SANDBOX_ACTIVE workers. */
  private onSocketClose(socket: SocketLike): void {
    const sessions = this.sessionsBySocket.get(socket);
    if (!sessions) return;
    for (const sessionID of sessions) {
      // D5: mark the side metadata first, then cancel: a drain that is already
      // in flight can never create a worker for a disconnected requester.
      const cancelled = cancelQueuedEntry(
        this.ctx,
        sessionID,
        "client disconnected while queued for a worker slot",
      );
      if (cancelled) {
        try {
          drainQueue(this.ctx);
        } catch {
          /* drain is best-effort */
        }
      }
      void reapOnDisconnect(this.ctx, sessionID, this.config.disconnectReapMs, (entry) =>
        this.logger.log(toReaperLogEntry(entry)),
        () => this.logger.noteReaperTelemetryDrop(),
      ).catch((err) =>
        this.logger.log(
          toReaperLogEntry({
            sessionID,
            action: "error",
            detail: err instanceof Error ? err.message : String(err),
          }),
        ),
      );
    }
    this.sessionsBySocket.delete(socket);
  }

  private parseRequest(line: string):
    | { envelope: BrokerRequestEnvelope }
    | { id?: string; error: unknown } {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return { error: new ValidationError("malformed JSON request") };
    }
    if (typeof raw !== "object" || raw === null) {
      return { error: new ValidationError("request must be a JSON object") };
    }
    const req = raw as Record<string, unknown>;
    if (req.version !== 1) return { error: new ValidationError("unsupported protocol version") };
    if (typeof req.id !== "string" || !REQUEST_ID_RE.test(req.id)) {
      return { error: new ValidationError("invalid request id") };
    }
    if (typeof req.sessionID !== "string" || !SESSION_ID_RE.test(req.sessionID)) {
      return { id: req.id, error: new ValidationError("invalid sessionID") };
    }
    if (typeof req.operation !== "string") {
      return { id: req.id, error: new ValidationError("missing operation") };
    }
    if (req.operation.length > MAX_OPERATION_NAME_LENGTH) {
      return { id: req.id, error: new ValidationError("operation name exceeds 128 characters") };
    }
    // The live socket path builds its envelope directly instead of going through
    // validateEnvelope. Check the release shape here too, with one fixed token:
    // the generic unknown-key diagnostic would echo the supplied field name.
    if (req.operation === "reviewLineageRelease") {
      try {
        assertPayloadKeys("reviewLineageRelease", req.payload);
      } catch {
        return { id: req.id, error: new ValidationError("lineage_release_input_invalid") };
      }
    }
    return {
      envelope: {
        version: 1,
        id: req.id,
        operation: req.operation as Operation,
        sessionID: req.sessionID,
        agent: typeof req.agent === "string" && req.agent.length <= 128 ? req.agent : undefined,
        payload: req.payload,
      },
    };
  }

  /**
   * Enforce bound-identity restrictions for sandbox operations. ensureWorker
   * also keeps its handler-level refusal for an allowlisted envelope claim
   * before any store touch; unbound sessions remain eligible under handler policy.
   * workerStatus only reads the session record, so every agent may ask it.
   * metrics, sandboxResult, and sandboxResultInstall intentionally use separate
   * dispatch policy paths and are not members of SANDBOX_OPERATIONS.
   */
  private async dispatch(req: BrokerRequestEnvelope, sendProgress?: (position: number) => void): Promise<unknown> {
    const op = req.operation as Operation;
    if (op !== "ensureWorker" && SANDBOX_OPERATIONS.includes(op as (typeof SANDBOX_OPERATIONS)[number])) {
      const agent = this.ctx.store.get(req.sessionID)?.agent;
      const readOnly = this.ctx.config.readOnlyAgents;
      if (agent && readOnly.includes(agent)) {
        throw new PolicyError(
          `orchestrator agent "${agent}" is not allowed to use sandbox operation "${op}" (orchestrator-readonly)`,
        );
      }
      refuseStageReviewWorker(this.ctx.config, agent, undefined);
    }
    // D4: every worker-using operation runs under the SAME per-session
    // lifecycle claim as the finish and every release path, so no write, exec
    // or read can interleave with a stop/remove (and a reaper release is a
    // quiet skip while a client operation owns the session). Operations that
    // own the claim themselves (finish/apply/keep/discard/destroy) are absent
    // from the map: reentrancy is never implicit.
    const claimKind = sandboxLifecycleKindForOperation(op);
    if (claimKind) {
      return withLifecycleClaim(this.ctx, req.sessionID, claimKind, () =>
        this.dispatchOp(op, req, sendProgress),
      );
    }
    return this.dispatchOp(op, req, sendProgress);
  }

  private async dispatchOp(
    op: Operation,
    req: BrokerRequestEnvelope,
    sendProgress?: (position: number) => void,
  ): Promise<unknown> {
    switch (op) {
      case "ensureWorker":
        return buildEnsureWorkerOp(this.ctx)(req, sendProgress);
      case "workerStatus":
        return buildWorkerStatusOp(this.ctx)(req);
      case "exec":
        return buildExecOp(this.ctx)(req);
      case "readFile":
        return buildReadFileOp(this.ctx)(req);
      case "writeFile":
        return buildWriteFileOp(this.ctx)(req);
      case "applyPatch":
        return buildApplyOp(this.ctx)(req);
      case "listDir":
        return buildListDirOp(this.ctx)(req);
      case "grep":
        return buildGrepOp(this.ctx)(req);
      case "diff":
        return buildDiffOp(this.ctx)(req);
      case "prepareResult":
        return buildPrepareResultOp(this.ctx)(req);
      case "applyResult":
        return buildApplyResultOp(this.ctx)(req);
      case "discardResult":
        return buildDiscardResultOp(this.ctx)(req);
      case "keepResult":
        return buildKeepResultOp(this.ctx)(req);
      case "destroyWorker":
        return buildDestroyWorkerOp(this.ctx)(req);
      case "inspectUnexported":
        return buildInspectUnexportedOp(this.ctx)(req);
      case "forceReleaseUnexported":
        return buildForceReleaseUnexportedOp(this.ctx)(req);
      case "reviewConsentRecord":
        return buildReviewConsentRecordOp(this.ctx)(req);
      case "reviewConsentList":
        return buildReviewConsentListOp(this.ctx)(req);
      case "reviewConsentRevoke":
        return buildReviewConsentRevokeOp(this.ctx)(req);
      case "reviewLineageRelease":
        return buildReviewLineageReleaseOp(this.ctx)(req);
      case "listWorkers":
        return buildListWorkersOp(this.ctx)(req);
      case "hostSystemSummary":
      case "hostMemory":
      case "hostDiskUsage":
      case "hostNetworkListeners":
      case "hostProcessList":
      case "hostServiceStatus":
      case "hostTailscaleStatus":
      case "hostDockerList":
      case "hostDockerLogs":
        return buildHostOp(this.ctx)(req);
      case "hostServiceLogs":
        return buildServiceLogsOp(this.ctx)(req);
      case "metrics":
        return buildMetricsOp(this.ctx)(req);
      case "sddStatus":
        return buildSddStatusOp(this.ctx)(req);
      case "sddContinue":
        return buildSddContinueOp(this.ctx)(req);
      case "sddAttemptGrant":
        return buildSddAttemptGrantOp(this.ctx)(req);
      case "sddArchiveCompose":
        return buildSddArchiveComposeOp(this.ctx)(req);
      case "sddTaskResult":
        return buildSddTaskResultOp(this.ctx)(req);
      case "reviewAssess":
        return buildReviewAssessOp(this.ctx)(req);
      case "reviewModeStatus":
        return buildReviewModeStatusOp(this.ctx)(req);
      case "reviewStatus":
        return buildReviewStatusOp(this.ctx)(req);
      case "reviewLensContext":
        return buildReviewLensContextOp(this.ctx)(req);
      case "gitCommit":
        return buildGitCommitOp(this.ctx)(req);
      case "gitClearCommitIntent":
        return buildGitClearCommitIntentOp(this.ctx)(req);
      case "gitPush":
        return buildGitPushOp(this.ctx)(req);
      case "gitBranch":
        return buildGitBranchOp(this.ctx)(req);
      case "gitWorktree":
        return buildGitWorktreeOp(this.ctx)(req);
      case "gitHead":
        return buildGitHeadOp(this.ctx)(req);
      case "gitRead":
        return buildGitReadOp(this.ctx)(req);
      case "ghIssueCreate":
        return buildGhIssueCreateOp(this.ctx)(req);
      case "resultDiff":
        return buildResultDiffOp(this.ctx)(req);
      case "sandboxResult":
        return buildSandboxResultOp(this.ctx)(req);
      case "sandboxResultInstall":
        return buildSandboxResultInstallOp(this.ctx)(req);
      case "policy":
        return buildPolicyOp(this.ctx)(req);
      case "toolAdmission":
        return buildToolAdmissionOp(this.ctx)(req);
      case "planDocAppend":
        return buildPlanDocAppendOp(this.ctx)(req);
      case "planDocWrite":
        return buildPlanDocWriteOp(this.ctx)(req);
      case "planArchive":
        return buildPlanArchiveOp(this.ctx)(req);
      case "taskMark":
        return buildTaskMarkOp(this.ctx)(req);
      case "testRun":
        return buildTestRunOp(this.ctx)(req);
      case "gateVerdict":
        return buildGateVerdictOp(this.ctx)(req);
      case "gateVerdictAuto":
        return buildGateVerdictAutoOp(this.ctx)(req);
      case "bindSessionAgent":
        return buildBindSessionAgentOp(this.ctx)(req);
      case "reviewStart":
        return buildReviewStartOp(this.ctx)(req);
      case "reviewCaptureResult":
        return buildReviewCaptureResultOp(this.ctx)(req);
      case "reviewCaptureUnachievable":
        return buildReviewCaptureUnachievableOp(this.ctx)(req);
      case "reviewAcknowledgeApproved":
        return buildReviewAcknowledgeApprovedOp(this.ctx)(req);
      case "reviewCaptureCorrectionPlan":
        return buildReviewCaptureCorrectionPlanOp(this.ctx)(req);
      case "reviewCaptureRefuter":
        return buildReviewCaptureRefuterOp(this.ctx)(req);
      case "reviewCaptureValidation":
        return buildReviewCaptureValidationOp(this.ctx)(req);
      case "reviewValidate":
        return buildReviewValidateOp(this.ctx)(req);
      case "reviewRecover":
        return buildReviewRecoverOp(this.ctx)(req);
      case "reviewMaterialize":
        return buildReviewMaterializeOp(this.ctx)(req);
      case "reviewDiffRead":
        return buildReviewDiffReadOp(this.ctx)(req);
      case "reviewPipelineRun":
        return buildReviewPipelineRunOp(this.ctx)(req);
      case "reviewPersist":
        return buildReviewPersistOp(this.ctx)(req);
      case "reviewPersistPreflight":
        return buildReviewPersistPreflightOp(this.ctx)(req);
      case "copyOutInfo":
        return buildCopyOutInfoOp(this.ctx)(req);
      case "copyOut":
        return buildCopyOutOp(this.ctx)(req);
      case "copyInInfo":
        return buildCopyInInfoOp(this.ctx)(req);
      case "copyIn":
        return buildCopyInOp(this.ctx)(req);
      case "registerProject":
        return buildRegisterProjectOp(this.ctx)(req);
      case "orcaReport":
        return buildOrcaReportOp(this.ctx)(req);
      case "codexReview": {
        // Narrow test seam: production leaves this unset, so the handler keeps
        // the pinned binary and the ctx.git.spawn Orca boundary.
        const deps = (this.ctx as unknown as { codexReviewDeps?: CodexReviewDeps }).codexReviewDeps;
        return buildCodexReviewHandler(this.ctx, deps)(req);
      }
      case "chainCreate":
        return buildChainCreateOp(this.ctx)(req);
      case "chainStatus":
        return buildChainStatusOp(this.ctx)(req);
      case "chainAttach":
        return buildChainAttachOp(this.ctx)(req);
      case "stageList":
        return buildStageListOp(this.ctx)(req);
      case "stageShow":
        return buildStageShowOp(this.ctx)(req);
      case "stageApprove":
        return buildStageApproveOp(this.ctx)(req);
      case "stageRework":
        return buildStageReworkOp(this.ctx)(req);
      case "stageReject":
        return buildStageRejectOp(this.ctx)(req);
      case "stageApply":
        return buildStageApplyOp(this.ctx)(req);
      case "stageReconcile":
        return buildStageReconcileOp(this.ctx)(req);
      case "advisorAsk":
        return buildAdvisorAskOp(this.ctx)(req);
      case "advisorGet":
        return buildAdvisorGetOp(this.ctx)(req);
      case "advisorList":
        return buildAdvisorListOp(this.ctx)(req);
      case "advisorRead":
        return buildAdvisorReadOp(this.ctx)(req);
      case "advisorRespond":
        return buildAdvisorRespondOp(this.ctx)(req);
      case "evidenceKeep":
        return buildAdvisorEvidenceKeepOp(this.ctx)(req);
      default: {
        const exhaustive: never = op;
        throw new ValidationError(`unsupported operation '${exhaustive}'`);
      }
    }
  }

  private withSessionLock<T>(sessionID: string, fn: () => Promise<T>): Promise<T> {
    this.activeLocks.set(sessionID, (this.activeLocks.get(sessionID) ?? 0) + 1);
    const prev = this.sessionLocks.get(sessionID) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.sessionLocks.set(sessionID, next.then(() => undefined, () => undefined));
    return next.finally(() => { const n = (this.activeLocks.get(sessionID) ?? 1) - 1; if (n <= 0) this.activeLocks.delete(sessionID); else this.activeLocks.set(sessionID, n); });
  }

  private respond(socket: SocketLike, resp: BrokerResponseEnvelope): void {
    if (this.deadSockets.has(socket)) return;
    const data = `${JSON.stringify(resp)}\n`;
    let queue = this.socketWrites.get(socket);
    const newQueue = !queue;
    if (!queue) {
      queue = new SocketWriteQueue(socket, (err, id) => {
        console.warn("broker response write failed", {
          id,
          error: String(err).slice(0, 160),
        });
        // Closing fails all pending client requests promptly with unavailable.
        socket.close();
      });
    }
    const expectedBytes = Buffer.byteLength(data);
    const writtenBytes = queue.enqueue(data, resp.id);
    if (newQueue) this.socketWrites.set(socket, queue);
    if (writtenBytes < expectedBytes) {
      console.warn("broker response write was short", {
        id: resp.id,
        expectedBytes,
        writtenBytes,
      });
    }
  }

  private errorResponse(id: string, err: unknown): BrokerResponseEnvelope {
    return { version: 1, id, ok: false, error: toBrokerError(err) };
  }
}

export function toBrokerError(err: unknown): BrokerError {
  if (err instanceof ValidationError) {
    return { code: "validation", message: err.message };
  }
  if (err instanceof StateError) {
    return { code: "state", message: err.message };
  }
  if (err instanceof QueuedTimedOutError) {
    // Must precede the PolicyError check (subclass): parked too long.
    return { code: "queued_timed_out", message: err.message };
  }
  if (err instanceof PolicyError) {
    return { code: "policy", message: err.message };
  }
  if (err instanceof MsbError) {
    return { code: "worker", message: err.message };
  }
  if (err instanceof Error) {
    // Ignore inherited codes so prototype pollution cannot shadow an ordinary error.
    if (Object.hasOwn(err, "code")) {
      const code = (err as Error & { readonly code?: unknown }).code;
      // Only bounded lowercase identifier tokens are safe protocol codes; this excludes
      // whitespace, paths, punctuation, and free-form text that could carry caller input.
      if (typeof code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(code)) {
        return { code: code as BrokerError["code"], message: err.message };
      }
    }
  }
  if (err instanceof Error) {
    return { code: "internal", message: err.message };
  }
  return { code: "internal", message: String(err) };
}
