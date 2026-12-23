/**
 * Shared protocol and domain types for the sandbox broker.
 *
 * Security notes:
 * - The broker API is deliberately narrow (SYSTEM_PROMPT.md §7). Requests that
 *   carry worker policy fields (image, mounts, privileged, device, network,
 *   security profile) are REJECTED by validation.ts — those are server-side
 *   policy owned by the trusted broker (§11).
 * - `agent` is free-form human-supplied context from OpenCode and is used for
 *   LOGGING ONLY, except where the broker derives a trusted role from its
 *   allowlisted role/session registry (role-based subagents).
 */

/** Session lifecycle states (SYSTEM_PROMPT.md §10). */
export type SessionState =
  | "HOST_READ_ONLY"
  | "CREATING_SANDBOX"
  | "SANDBOX_ACTIVE"
  | "RESULT_READY"
  | "APPLY_PENDING"
  | "APPLIED"
  | "REJECTED"
  | "RETAINED"
  | "FAILED_CLOSED";

/** Lifecycle of the underlying msb worker, when one exists. */
export type WorkerState =
  | "CREATING"
  | "ACTIVE"
  | "PAUSED"
  | "DESTROYED"
  | "FAILED";

/** Narrow operation surface exposed over the Unix socket. */
export type Operation =
  // §7 worker lifecycle / project ops
  | "ensureWorker"
  | "workerStatus"
  | "exec"
  | "readFile"
  | "writeFile"
  | "applyPatch"
  | "listDir"
  | "grep"
  | "diff"
  | "prepareResult"
  | "applyResult"
  | "discardResult"
  | "keepResult"
  | "destroyWorker"
  // Q145: owner-only, through sandboxctl; never an agent tool.
  | "inspectUnexported"
  | "forceReleaseUnexported"
  // P1e t2: owner-only advance-consent records, through sandboxctl; never an agent tool.
  | "reviewConsentRecord"
  | "reviewConsentList"
  | "reviewConsentRevoke"
  | "reviewLineageRelease"
  | "listWorkers"
  | "metrics"
  // Host-side SDD runtime: fixed argv and trusted project roots only.
  | "sddStatus"
  | "sddContinue"
  | "sddArchiveCompose"
  | "sddTaskResult"
  | "reviewAssess"
  | "reviewModeStatus"
  | "reviewStatus"
  | "reviewLensContext"
  | "sddAttemptGrant"
  | "planDocAppend"
  | "planDocWrite"
  | "planArchive"
  | "taskMark"
  | "testRun"
  | "gateVerdict"
  // D22: the one operation through which code records a gate verdict (PASS only), gateRouterAgents only.
  | "gateVerdictAuto"
  // Host sandbox-result read (T1): fixed argv, read-only, no worker (§31).
  | "sandboxResult"
  // Host sandbox-result install (T2): fixed argv, approval-gated host mutation.
  | "sandboxResultInstall"
  // Host-authoritative session→agent binding (plugin-only; never exposed as a
  // `host_*` or `sandbox_*` tool).
  | "bindSessionAgent"
  // Host review lifecycle: fixed argv, orchestrator-only (§31).
  | "reviewStart"
  | "reviewCaptureResult"
  | "reviewCaptureUnachievable"
  | "reviewAcknowledgeApproved"
  | "reviewCaptureCorrectionPlan"
  | "reviewCaptureRefuter"
  | "reviewCaptureValidation"
  | "reviewValidate"
  | "reviewRecover"
  | "reviewMaterialize"
  | "reviewDiffRead"
  | "reviewPipelineRun"
  | "reviewPersist"
  | "reviewPersistPreflight"
  // Host git/GH mutations: fixed argv, orchestrator-only (§31).
  | "gitCommit"
  | "gitBranch"
  | "gitWorktree"
  | "gitHead"
  | "gitRead"
  | "gitClearCommitIntent"
  | "gitPush"
  | "ghIssueCreate"
  // §8 structured read-only host API (never mutation)
  | "hostSystemSummary"
  | "hostMemory"
  | "hostDiskUsage"
  | "hostNetworkListeners"
  | "hostProcessList"
  | "hostServiceStatus"
  | "hostServiceLogs"
  | "hostTailscaleStatus"
  | "hostDockerList"
  | "hostDockerLogs"
  // copy tool: worker <-> allowlisted host file transfer (S15)
  | "copyOutInfo"
  | "copyOut"
  | "copyInInfo"
  | "copyIn"
  // read-only policy/introspection (used by the routing guard plugin)
  | "policy"
  | "toolAdmission"
  | "registerProject"

  // Orca report bridge: fixed binary + fixed argv, broker-validated fields (S1–S6).
  | "orcaReport"
  // Q195: one Run-bound, orchestrator-only Codex review dispatch (S2).
  | "codexReview"
  // Staging chains (staging-chain.ts, P2 read half): chain records and the stage-review reads.
  | "chainCreate"
  | "chainStatus"
  | "chainAttach"
  | "stageList"
  | "stageShow"
  | "stageApprove"
  | "stageReject"
  | "stageRework"
  | "stageApply"
  | "stageReconcile"
  // External advisors (advisor-records.ts): evidence records, never authority.
  | "resultDiff"
  | "advisorAsk"
  | "advisorGet"
  | "advisorList"
  | "advisorRead"
  | "advisorRespond"
  | "evidenceKeep";

/**
 * Exhaustive guard-policy partition. Labels follow the current dispatch case
 * and handler behavior; this map does not prove handler code matches its label.
 */
export type SandboxGuardClass =
  | "sandbox-dispatch-guard"
  | "sandbox-handler-guard"
  | "exempt-from-sandbox-guard";

export const SANDBOX_GUARD_CLASS = {
  ensureWorker: "sandbox-handler-guard",
  // The routing guard asks this before each host read, for every agent. It only reads the session record.
  workerStatus: "exempt-from-sandbox-guard",
  exec: "sandbox-dispatch-guard",
  readFile: "sandbox-dispatch-guard",
  writeFile: "sandbox-dispatch-guard",
  applyPatch: "sandbox-dispatch-guard",
  listDir: "sandbox-dispatch-guard",
  grep: "sandbox-dispatch-guard",
  diff: "sandbox-dispatch-guard",
  prepareResult: "sandbox-dispatch-guard",
  applyResult: "sandbox-dispatch-guard",
  discardResult: "sandbox-dispatch-guard",
  keepResult: "sandbox-dispatch-guard",
  destroyWorker: "sandbox-dispatch-guard",
  inspectUnexported: "sandbox-dispatch-guard",
  forceReleaseUnexported: "sandbox-dispatch-guard",
  reviewConsentRecord: "exempt-from-sandbox-guard",
  reviewConsentList: "exempt-from-sandbox-guard",
  reviewConsentRevoke: "exempt-from-sandbox-guard",
  reviewLineageRelease: "exempt-from-sandbox-guard",
  listWorkers: "sandbox-dispatch-guard",
  metrics: "exempt-from-sandbox-guard",
  sddStatus: "exempt-from-sandbox-guard",
  sddContinue: "exempt-from-sandbox-guard",
  sddArchiveCompose: "exempt-from-sandbox-guard",
  sddTaskResult: "exempt-from-sandbox-guard",
  reviewAssess: "exempt-from-sandbox-guard",
  reviewModeStatus: "exempt-from-sandbox-guard",
  reviewStatus: "exempt-from-sandbox-guard",
  reviewLensContext: "exempt-from-sandbox-guard",
  sddAttemptGrant: "exempt-from-sandbox-guard",
  planDocAppend: "exempt-from-sandbox-guard",
  planDocWrite: "exempt-from-sandbox-guard",
  planArchive: "exempt-from-sandbox-guard",
  taskMark: "exempt-from-sandbox-guard",
  testRun: "exempt-from-sandbox-guard",
  gateVerdict: "exempt-from-sandbox-guard",
  gateVerdictAuto: "exempt-from-sandbox-guard",
  sandboxResult: "exempt-from-sandbox-guard",
  sandboxResultInstall: "exempt-from-sandbox-guard",
  bindSessionAgent: "exempt-from-sandbox-guard",
  reviewStart: "exempt-from-sandbox-guard",
  reviewCaptureResult: "exempt-from-sandbox-guard",
  reviewCaptureUnachievable: "exempt-from-sandbox-guard",
  reviewAcknowledgeApproved: "exempt-from-sandbox-guard",
  reviewCaptureCorrectionPlan: "exempt-from-sandbox-guard",
  reviewCaptureRefuter: "exempt-from-sandbox-guard",
  reviewCaptureValidation: "exempt-from-sandbox-guard",
  reviewValidate: "exempt-from-sandbox-guard",
  reviewRecover: "exempt-from-sandbox-guard",
  reviewMaterialize: "exempt-from-sandbox-guard",
  reviewDiffRead: "exempt-from-sandbox-guard",
  reviewPipelineRun: "exempt-from-sandbox-guard",
  reviewPersist: "exempt-from-sandbox-guard",
  reviewPersistPreflight: "exempt-from-sandbox-guard",
  gitCommit: "exempt-from-sandbox-guard",
  gitBranch: "exempt-from-sandbox-guard",
  gitWorktree: "exempt-from-sandbox-guard",
  gitHead: "exempt-from-sandbox-guard",
  gitRead: "exempt-from-sandbox-guard",
  gitClearCommitIntent: "exempt-from-sandbox-guard",
  gitPush: "exempt-from-sandbox-guard",
  ghIssueCreate: "exempt-from-sandbox-guard",
  hostSystemSummary: "exempt-from-sandbox-guard",
  hostMemory: "exempt-from-sandbox-guard",
  hostDiskUsage: "exempt-from-sandbox-guard",
  hostNetworkListeners: "exempt-from-sandbox-guard",
  hostProcessList: "exempt-from-sandbox-guard",
  hostServiceStatus: "exempt-from-sandbox-guard",
  hostServiceLogs: "exempt-from-sandbox-guard",
  hostTailscaleStatus: "exempt-from-sandbox-guard",
  hostDockerList: "exempt-from-sandbox-guard",
  hostDockerLogs: "exempt-from-sandbox-guard",
  copyOutInfo: "sandbox-dispatch-guard",
  copyOut: "sandbox-dispatch-guard",
  copyInInfo: "sandbox-dispatch-guard",
  copyIn: "sandbox-dispatch-guard",
  policy: "exempt-from-sandbox-guard",
  toolAdmission: "exempt-from-sandbox-guard",
  registerProject: "exempt-from-sandbox-guard",
  orcaReport: "exempt-from-sandbox-guard",
  codexReview: "exempt-from-sandbox-guard",
  chainCreate: "exempt-from-sandbox-guard",
  chainStatus: "exempt-from-sandbox-guard",
  chainAttach: "exempt-from-sandbox-guard",
  stageList: "exempt-from-sandbox-guard",
  stageShow: "exempt-from-sandbox-guard",
  stageApprove: "exempt-from-sandbox-guard",
  stageReject: "exempt-from-sandbox-guard",
  stageRework: "exempt-from-sandbox-guard",
  stageApply: "exempt-from-sandbox-guard",
  stageReconcile: "exempt-from-sandbox-guard",
  resultDiff: "exempt-from-sandbox-guard",
  advisorAsk: "exempt-from-sandbox-guard",
  advisorGet: "exempt-from-sandbox-guard",
  advisorList: "exempt-from-sandbox-guard",
  advisorRead: "exempt-from-sandbox-guard",
  advisorRespond: "exempt-from-sandbox-guard",
  evidenceKeep: "exempt-from-sandbox-guard",
} as const satisfies Record<Operation, SandboxGuardClass>;

export const SANDBOX_OPERATIONS: readonly Operation[] = Object.entries(SANDBOX_GUARD_CLASS)
  .filter(([, guardClass]) => guardClass === "sandbox-dispatch-guard")
  .map(([operation]) => operation as Operation);

/** Every Operation that exists in the protocol. Immutable; unknown ops fail closed. */
export const OPERATIONS: readonly Operation[] = [
  "ensureWorker",
  "workerStatus",
  "exec",
  "readFile",
  "writeFile",
  "applyPatch",
  "listDir",
  "grep",
  "diff",
  "prepareResult",
  "applyResult",
  "discardResult",
  "keepResult",
  "destroyWorker",
  "inspectUnexported",
  "forceReleaseUnexported",
  "reviewConsentRecord",
  "reviewConsentList",
  "reviewConsentRevoke",
  "reviewLineageRelease",
  "listWorkers",
  "metrics",
  "sddStatus",
  "sddContinue",
  "sddArchiveCompose",
  "sddTaskResult",
  "reviewAssess",
  "reviewModeStatus",
  "reviewStatus",
  "reviewLensContext",
  "sddAttemptGrant",
  "planDocAppend",
  "planDocWrite",
  "planArchive",
  "taskMark",
  "testRun",
  "gateVerdict",
  "gateVerdictAuto",
  "sandboxResult",
  "sandboxResultInstall",
  "bindSessionAgent",
  "reviewStart",
  "reviewCaptureResult",
  "reviewCaptureUnachievable",
  "reviewAcknowledgeApproved",
  "reviewCaptureCorrectionPlan",
  "reviewCaptureRefuter",
  "reviewCaptureValidation",
  "reviewValidate",
  "reviewRecover",
  "reviewMaterialize",
  "reviewDiffRead",
  "reviewPipelineRun",
  "reviewPersist",
  "reviewPersistPreflight",
  "gitCommit",
  "gitBranch",
  "gitWorktree",
  "gitHead",
  "gitRead",
  "gitClearCommitIntent",
  "gitPush",
  "ghIssueCreate",
  "hostSystemSummary",
  "hostMemory",
  "hostDiskUsage",
  "hostNetworkListeners",
  "hostProcessList",
  "hostServiceStatus",
  "hostServiceLogs",
  "hostTailscaleStatus",
  "hostDockerList",
  "hostDockerLogs",
  "copyOutInfo",
  "copyOut",
  "copyInInfo",
  "copyIn",
  "policy",
  "toolAdmission",
  "registerProject",
  "orcaReport",
  "codexReview",
  "chainCreate",
  "chainStatus",
  "chainAttach",
  "stageList",
  "stageShow",
  "stageApprove",
  "stageReject",
  "stageRework",
  "stageApply",
  "stageReconcile",
  "resultDiff",
  "advisorAsk",
  "advisorGet",
  "advisorList",
  "advisorRead",
  "advisorRespond",
  "evidenceKeep",
];

/** Worker policy fields the LLM must NEVER be able to supply (§7, §11). */
export const FORBIDDEN_WORKER_FIELDS = [
  "image",
  "hostMount",
  "mounts",
  "privileged",
  "device",
  "devices",
  "hostNetwork",
  "network",
  "securityProfile",
  "security_profile",
  "fsConf",
  "runtimeConf",
  "secretConf",
  "rawMsbConfig",
] as const;

export interface BrokerRequestEnvelope {
  version: 1;
  /** Client-generated request id, echoed in the response. */
  id: string;
  operation: Operation;
  sessionID: string;
  /** Agent name, if supplied. Logged only — never trusted for authorization except via readOnlyAgents allowlist. */
  agent?: string;
  payload?: unknown;
}

export interface BrokerError {
  code:
    | "validation"
    | "state"
    | "policy"
    | "worker"
    | "snapshot"
    | "divergence"
    | "not_found"
    | "internal"
    | "protocol"
    | "queued_timed_out";
  message: string;
}

export interface BrokerResponseEnvelope {
  version: 1;
  id: string;
  ok: boolean;
  result?: unknown;
  error?: BrokerError;
}

/** Broker-computed receipt metrics for the committed result patch. */
export interface SandboxResultPatchMetrics {
  /** UTF-8 byte length, present only when the raw B→C patch was read complete. */
  patchBytes?: number;
  /** Whether reading the raw patch reached the output cap; distinct from patchTruncated, which describes the bounded preview patch. */
  rawPatchTruncated: boolean;
  /** Numeric additions plus deletions; binary path counts contribute zero. */
  authoredChangedLines: number;
}

// ---------------------------------------------------------------------------
// Per-operation payloads (validated by validation.ts against exact key sets)
// ---------------------------------------------------------------------------

export interface ResultDiffPayload {
  ref: string;
}

export interface EnsureWorkerPayload {
  /** Project directory (from ToolContext.directory); mapped to a projectID via the trusted allowlist. */
  projectDir: string;
}

export interface SddStatusPayload {
  projectDir: string;
  change?: string;
  contract?: string;
}

export interface SddContinuePayload {
  projectDir: string;
  change?: string;
}

/** `grant` registers canonical host roots for a caller token. */
export interface SddAttemptGrantPayload {
  projectDir: string;
  change: string;
  expectedRevision?: string;
  roots: string[];
  changeInstance: string;
  requestId: string;
  actor: string;
  reason: string;
}

/** Orchestrator-only, append-only plan-document mutation. */
export interface PlanDocAppendPayload {
  projectDir: string;
  doc: "todo" | "plan";
  content: string;
  heading?: string;
}

/** Bounded, revision-checked plan-document replacement. */
export interface PlanDocWritePayload {
  projectDir: string;
  target: "tasks" | "mini";
  name: string;
  content: string;
  expectedRevision: number;
  note: string;
  agent: string;
}

/** Fixed move of one finished plan document into its archive directory. */
export interface PlanArchivePayload {
  projectDir: string;
  target: "tasks" | "mini";
  name: string;
  note: string;
  agent: string;
}

/** Fixed move of one finished plan document into its archive directory. */
export interface PlanArchivePayload {
  projectDir: string;
  target: "tasks" | "mini";
  name: string;
  note: string;
  agent: string;
}

/** PM-authored task tick with broker-derived review tier and commit evidence. */
export interface TaskMarkPayload {
  projectDir: string;
  target: "tasks" | "mini";
  name: string;
  taskId: string;
  status: "passed" | "failed";
  evidenceCommit: string;
  /** Optional explicit 40-hex base commit for the tick's review assessment. */
  evidenceBaseRef?: string;
  /** Hash of the latest PASS gate verdict this tick honours (required with a Gates section). */
  gateRef?: string;
  note?: string;
}

/** Planner-authored append-only gate verdict for an existing task document. */
export interface GateVerdictPayload {
  projectDir: string;
  name: string;
  taskId: string;
  verdict: "PASS" | "REFINE" | "ESCALATE";
  refinementPlan?: string;
  evidenceRef?: string;
  agent: string;
}

export type ReviewProjection = "workspace" | "staged";
export type ReviewFocus = "risk" | "resilience" | "readability" | "reliability";
export type ReviewConsent = "relay" | "granted" | "declined";
export type ReviewLocale = "en" | "es";
export type ReviewGate = "post-apply" | "pre-commit" | "pre-push" | "pre-pr" | "release";
export type ReviewDisposition = "scope_changed" | "invalidated" | "escalated";

/** Provider-issued per-lens reviewer-step identifiers (read-only lens context). */
export type ReviewLens =
  | "review-risk"
  | "review-resilience"
  | "review-readability"
  | "review-reliability";

export interface ReviewMaterializePayload {
  projectDir: string;
  baseRef: string;
  headRef?: string;
  contextLines?: number;
  paths?: string[];
}

export interface ReviewPersistPayload {
  projectDir: string;
  runId: string;
  finalizeRef: string;
  mode?: "write" | "report_only";
}

export interface ReviewPersistPreflightPayload extends ReviewPersistPayload {}

export interface ReviewStartPayload {
  projectDir: string;
  agent?: string;
  contract?: string;
  target?: string;
  projection?: ReviewProjection;
  focus?: ReviewFocus;
  /** Comma-separated subset of the four lenses; replaces `focus`, and requires `lensesReason`. */
  lenses?: string;
  lensesReason?: string;
  untrackedScope?: "exclude" | "select";
  expectedUntrackedInventory?: string;
  intendedUntracked?: string[];
  /** Q172: START must name its base explicitly; never derived or omitted. */
  baseRef: string;
  committedOnly?: boolean;
  workspaceOverlay?: boolean;
  lineage?: string;
  consent?: ReviewConsent;
  /**
   * Q173: the plugin-only internal approval evidence assembled AFTER the trusted
   * host handler awaited the OWNER's `host_review_start` assertion. Admitted on
   * the broker wire only; never declared in a model schema. Raw `consent` has no
   * authority without a valid reservation or this field.
   */
  hostApproval?: HostApproval;
  locale?: ReviewLocale;
  policy?: string;
  trace?: string;
  /**
   * P1e t3: the staging chain whose STORED owner-declared label decides whether a
   * day-scoped advance-consent record supplies `consent: "granted"`. Broker-side
   * only: never forwarded to the runtime, and a payload `label` is refused.
   */
  chainID?: string;
  /** Q201: the stage of `chainID` for a staged START. */
  stage?: number;
}

export interface ReviewCaptureResultPayload {
  projectDir: string;
  agent?: string;
  input?: string;
  inputJson?: string;
  lens?: string;
  order?: number;
  target?: string;
  lineage?: string;
  expectedRevision?: string;
  repositoryContext?: string;
  subjectHash?: string;
  materialize?: boolean;
  preflight?: boolean;
}

export interface ReviewCaptureUnachievablePayload {
  projectDir: string;
  target?: string;
  lineage?: string;
  expectedRevision?: string;
  repositoryContext?: string;
  requestHash?: string;
  reason?: string;
  detail?: string;
  withdraw?: boolean;
}

export interface ReviewAcknowledgeApprovedPayload {
  projectDir: string;
  lineage: string;
  target: string;
  expectedRevision: string;
  token: string;
}

export interface ReviewCaptureCorrectionPlanPayload {
  projectDir: string;
  target?: string;
  lineage?: string;
  expectedRevision?: string;
  repositoryContext?: string;
  requestHash?: string;
  correctionLines?: number;
}

export interface ReviewCaptureRefuterPayload {
  projectDir: string;
  agent?: string;
  target?: string;
  lineage?: string;
  expectedRevision?: string;
  repositoryContext?: string;
  materialize?: boolean;
  execute?: boolean;
}

export interface ReviewCaptureValidationPayload extends ReviewCaptureRefuterPayload {
  requestHash?: string;
}

export interface ReviewValidatePayload {
  projectDir: string;
  contract?: string;
  gate?: ReviewGate;
  baseRef?: string;
  lineage?: string;
  policy?: string;
  prePrCiAttestation?: string;
  releaseConfiguration?: string;
  releaseEvidenceFreshness?: string;
  releaseGenerated?: string;
  releaseProvenance?: string;
  releasePublicationBoundary?: string;
}

export interface ReviewRecoverPayload {
  projectDir: string;
  actor?: string;
  disposition?: ReviewDisposition;
  expectedPredecessorRevision?: string;
  predecessorLineage?: string;
  successorLineage?: string;
  reason?: string;
  maintainerAuthorization?: string;
  baseRef?: string;
  committedOnly?: boolean;
  workspaceOverlay?: boolean;
  releaseScope?: boolean;
  projection?: ReviewProjection;
  untrackedScope?: "exclude" | "select";
  expectedUntrackedInventory?: string;
  intendedUntracked?: string[];
  focus?: string;
  policy?: string;
}

export interface SddArchiveComposePayload {
  projectDir: string;
  canonical: string;
  delta: string;
  output: string;
}

export interface SddTaskResultPayload {
  projectDir: string;
  phase: string;
  input: string;
}

export interface ReviewAssessPayload {
  projectDir: string;
  /** Q201: a staged assessment names one stage of one chain. */
  chainID?: string;
  stage?: number;
  baseRef?: string;
  committedOnly?: boolean;
  untrackedScope?: "exclude" | "select";
  expectedUntrackedInventory?: string;
  intendedUntracked?: string[];
}

export interface ReviewModeStatusPayload {
  projectDir: string;
}

export interface ReviewStatusPayload {
  projectDir: string;
  agent?: string;
  lineage?: string;
  repositoryContext?: string;
  projection?: ReviewProjection;
  baseRef?: string;
  committedOnly?: boolean;
  intendedUntrackedSelection?: string;
  lenses?: string;
  lensesReason?: string;
}

/**
 * Q162: the host candidate a day-scoped consent record is bound to, when it is
 * bound to one at all. Exactly two forms exist, and they are never
 * interchangeable: a COMMIT is the full lowercase 40-hex object id, a BRANCH is
 * a conservative branch-name allowlist entry. The `kind` discriminator is part
 * of the identity, so a branch literally named with 40 hex characters can never
 * satisfy a commit record (or vice versa).
 */
export type ConsentCandidate =
  | { kind: "commit"; sha: string }
  | { kind: "branch"; name: string };

/**
 * Q173: owner-button consent decisions.
 *
 * Only CONSENT_OWNER_REQUIRED is a RETURN (`OwnerConsentRequired`); every other
 * broker-terminal code is a typed throw. CONSENT_OWNER_DECLINED and
 * CONSENT_OWNER_UNAVAILABLE are DEFINED here but have no broker producer: this
 * broker slice never returns them, throws them, makes a provider call for them,
 * or claims any ownership over them. They are reserved for the host-approval
 * slice (slice B), whose trusted plugin handler produces one when a rejected or
 * unavailable host assertion must not send a granting request. The broker accepts
 * neither value as authority: approval evidence arrives only as the exact
 * `{ approvalID }` shape, and every other shape is CONSENT_APPROVAL_INVALID.
 *
 * CONSENT_START_REFUSED is the broker's hard refusal for a start that cannot be
 * funded by a valid Q162 reservation and must NOT become an owner prompt:
 * unknown/unlabelled/foreign/exhausted chain records, a moved pinned candidate,
 * and any channel the trusted plugin cannot bind. Store corruption stays a
 * StateError (hard failure), never a prompt.
 *
 * CONSENT_CANDIDATE_TREE_MISMATCH (Q196) is the same hard refusal for a chain
 * start whose label has an active record, but for no tree or for another tree.
 */
export type ConsentDecisionCode =
  | "CONSENT_OWNER_REQUIRED"
  | "CONSENT_OWNER_DECLINED"
  | "CONSENT_OWNER_UNAVAILABLE"
  | "CONSENT_APPROVAL_INVALID"
  | "CONSENT_APPROVAL_STALE"
  | "CONSENT_APPROVAL_OVERFLOW"
  | "CONSENT_CANDIDATE_TREE_MISMATCH"
  // Q201: staged START with a path consent; both are refused before any reservation.
  | "CONSENT_PATHS_UNVERIFIED"
  | "CONSENT_PATHS_OUT_OF_SCOPE"
  | "CONSENT_START_REFUSED";

/**
 * Q173: the plugin-only internal approval evidence for ONE owner assertion.
 * Absent from every model schema and assembled by the trusted host handler after
 * the real `host_review_start` assertion completes. It distinguishes the trusted
 * tool path at this interface; it is NOT a bearer credential and the broker does
 * not cryptographically verify the button.
 */
export interface HostApproval {
  approvalID: string;
}

/**
 * Q173: the immutable, broker-resolved context one owner approval covers. It is
 * returned only as part of `OwnerConsentRequired` and is never copied into tool
 * output from a caller-supplied field. `startArgs` is the exact sanitized public
 * START binding the broker will dispatch; provider-issued opaque values are
 * preserved byte-for-byte.
 */
export interface ApprovalContext {
  projectID: string;
  projectRoot: string;
  /**
   * Q173: the staging chain whose STORED label would fund a chain start. A chain
   * start is never prompted for owner consent (an unfunded one is a typed
   * refusal), so this is defense-in-depth for any future prompting path. It is
   * broker-side only and never forwarded to the provider.
   */
  chainID?: string;
  /** The caller's explicit base ref, exactly as supplied. */
  baseRef: string;
  /** The base ref resolved to its full commit id at approval time. */
  baseCommit: string;
  /** The broker-resolved HEAD commit identity at approval time. */
  candidate: ConsentCandidate;
  /**
   * Q173 F1: the provider-reported candidate tree at approval time. Together
   * with `target`/`targetEvidence` it is the EXACT candidate content the owner
   * approved; a HEAD-only description is not a workspace/staged identity.
   */
  candidateTree?: string;
  /** Q173 F1: the provider-negotiated START target token for that candidate. */
  target?: string;
  /** Q173 F1: the provider-negotiated `--target-evidence` token, byte-for-byte. */
  targetEvidence?: string;
  projection?: ReviewProjection;
  committedOnly: boolean;
  workspaceOverlay: boolean;
  /**
   * Q173 F01: the broker-side start kind. `externalLenses` is never a provider
   * START argument (the frozen argv carries no such flag), but it decides WHICH
   * review the owner is authorizing, so it is bound here and in `startArgs`.
   */
  externalLenses: boolean;
  untrackedScope?: "exclude" | "select";
  expectedUntrackedInventory?: string;
  intendedUntracked?: string[];
  lenses?: string;
  lensesReason?: string;
  /** The originating broker-resolved host session/agent. */
  sessionID: string;
  agent?: string;
  /**
   * The complete sanitized START binding (public wire allowlist) plus the
   * broker-side selectors that decide the authorized review (`chainID`,
   * `externalLenses`). Those selectors are never forwarded to the provider argv.
   */
  startArgs: Record<string, unknown>;
}

/** Q173: a typed refusal to start until the OWNER answers the host prompt. */
export interface OwnerConsentRequired {
  kind: "owner_consent_required";
  code: "CONSENT_OWNER_REQUIRED";
  /** Correlation only; never a bearer credential, never reusable. */
  approvalID: string;
  approvalContext: ApprovalContext;
}

/** Q173: one bounded in-memory pending approval (sdd-service.ts owns the map). */
export interface PendingApproval {
  approvalID: string;
  sessionID: string;
  agent?: string;
  /** Canonical fingerprint of the exact sanitized public START arguments. */
  argsFingerprint: string;
  /**
   * Q173: broker-resolved identity at approval time — HEAD and base commits plus
   * the EXACT provider-negotiated candidate content (target, target evidence and
   * candidate tree). All five are re-verified before dispatch.
   */
  identity: {
    head: string;
    baseCommit: string;
    target: string;
    targetEvidence: string;
    candidateTree: string;
  };
  context: ApprovalContext;
  createdAt: number;
}

/**
 * P1e t2: owner-only advance-consent payloads. One owner statement may name a
 * LIST of owner-declared change labels; there is no project- or lane-level
 * blanket form.
 *
 * Q162: `record` and `revoke` may also name an optional `candidate`, which
 * binds the statement to one host candidate instead of the legacy staging
 * chain. It is part of the owner proof preimage (owner-auth.ts, v3), so a proof
 * issued for one candidate can never authorize another — including the same 40
 * characters under the other kind, or the candidate-less legacy shape. The
 * list payload deliberately has no candidate: it is a full dump.
 *
 * `ownerProof` is the sandboxctl-issued request proof (owner-auth.ts). The broker
 * verifies it against the credential no agent process can read; it is the ONLY
 * authority for these operations and is never echoed in a result or an error.
 */
export interface ReviewConsentRecordPayload {
  projectDir: string;
  labels: string[];
  note: string;
  ownerProof: string;
  candidate?: ConsentCandidate;
  /** S1: explicit per-label budget (1..20), validated at the CLI and the broker. */
  maxReviews?: number;
  /**
   * Fix 2: the day shown in the owner's confirmation banner (`YYYY-MM-DD`).
   * The broker compares it with its own local day at write time and refuses a
   * mismatch with CONSENT_DAY_CHANGED. It is never part of the owner proof.
   */
  expectedDay?: string;
}

export interface ReviewConsentListPayload {
  projectDir: string;
  ownerProof: string;
}

export interface ReviewConsentRevokePayload {
  projectDir: string;
  labels: string[];
  note: string;
  ownerProof: string;
  candidate?: ConsentCandidate;
}

/** Read-only per-lens reviewer context; the broker returns a plain-text block. */
export interface ReviewLensContextPayload {
  projectDir: string;
  repositoryContext: string;
  lineage: string;
  target: string;
  expectedRevision: string;
  lens: ReviewLens;
}

/** Ref-scoped host commit: exactly the session's persisted B→C paths. */
export interface GitCommitPayload {
  projectDir: string;
  message: string;
  /**
   * Optional sandbox session id whose APPLIED result should be committed
   * instead of the caller's own. Omitted preserves the caller's own applied
   * result (existing behaviour). The broker resolves the refs from its own
   * persisted record; this is never an arbitrary commit/tree/branch/path.
   */
  sandboxSessionID?: string;
}

/** Guarded host push: the broker resolves branch/upstream/ahead itself. */
export interface GitPushPayload {
  projectDir: string;
  remote?: string;
  setUpstream?: boolean;
  allowProtectedBranch?: boolean;
}

/** Fixed-argv host GitHub issue creation. */
export interface GhIssueCreatePayload {
  projectDir: string;
  repo: string;
  title: string;
  body: string;
}

export interface ExecPayload {
  argv: string[];
  cwd?: string;
  timeoutMs?: number;
  /** Restrictive env allowlist only — never tokens/keys (S8/S9). */
  env?: Record<string, string>;
}

export interface ReadFilePayload {
  path: string;
}

export interface WriteFilePayload {
  path: string;
  content: string;
}

export interface ApplyPatchPayload {
  patch: string;
}

export interface ListDirPayload {
  path: string;
}

export interface GrepPayload {
  query: string;
  path: string;
}

export interface DiffPayload {
  /** Empty for the active diff; set for a retained result. */
  mode?: "active" | "retained";
}

export interface ApplyResultPayload {
  /** Must be the literal "APPLY"; presence of any other value is rejected. */
  confirm: "APPLY";
}

export interface DiscardResultPayload {
  /** Must be the literal "REJECT" (mirrors §20 REJECT semantics). */
  confirm: "REJECT";
}

export interface KeepResultPayload {
  /** Must be the literal "KEEP" (§20 KEEP semantics). */
  confirm: "KEEP";
}

export interface HostServiceStatusPayload {
  service: string;
}

export interface HostServiceLogsPayload {
  service: string;
  lines?: number;
  since?: string;
}

export interface HostDiskUsagePayload {
  path: string;
}

export interface HostProcessListPayload {
  filter?: string;
}

export interface HostDockerLogsPayload {
  container: string;
  lines?: number;
}

export interface RegisterProjectPayload {
  path: string;
  dryRun?: boolean;
  createRemote?: boolean;
  makePublic?: boolean;
  /** D36: `path` is `<root>/<project>`; create the project folder and register the root. */
  worktreeRoot?: boolean;
}

/** Orca report bridge: fixed binary, fixed argv, broker-validated fields (S1–S6). */
export interface OrcaReportPayload {
  terminal: string;
  taskId: string;
  dispatchId: string;
  type: "worker_done" | "ask" | "heartbeat";
  subject?: string;
  body?: string;
  outcome?: "succeeded" | "failed";
  options?: string[];
  phase?: string;
}

/**
 * Q195 S3: the exact broker payload. The four model fields are validated
 * strictly; `projectDir` is host-supplied by the plugin from the current
 * project directory and is never accepted from the model.
 */
export interface CodexReviewPayload {
  projectDir: string;
  baseCommit: string;
  headCommit: string;
  specPath: string;
  runId: string;
}

/** Q195 S17: the receipt returned after a valid worker-start receipt. */
export interface CodexReviewReceipt {
  schema: "opencode-sandbox.codex-review-receipt/v1";
  candidate: {
    baseCommit: string;
    headCommit: string;
    baseTree: string;
    headTree: string;
    specPath: string;
    specSha256: string;
  };
  nativeReview: { lineage: string; authorityState: string };
  codex: { runId: string; dispatchId: string; taskId: string; effort: string };
}

// ---------------------------------------------------------------------------
// Records returned by the broker
// ---------------------------------------------------------------------------

export interface SessionRecord {
  sessionID: string;
  state: SessionState;
  projectID?: string;
  workerName?: string;
  workerState?: WorkerState;
  /** Durable evidence that this session entered the worker lifecycle, including after worker teardown. */
  workerLifecycleEntered?: boolean;
  agent?: string;
  baselineRef?: string;
  /**
   * Export-time baseline commit written in the same store write as a fresh
   * `resultRef` (q152 T2). It pins the B->C pair the export actually produced,
   * so a later reactivation that repoints the mutable baseline ref cannot
   * change what a read/install/commit diffs. Full lowercase 40- or 64-hex; a
   * present malformed value is a hard refusal, never a silent fallback.
   */
  resultBaseline?: string;
  resultRef?: string;
  /** Staging-chain membership (staging-chain.ts); `baseline` is broker-derived, never worker-supplied. `testRunRefs`: ids of the broker's stage-bound testRun logs (D30), a pointer only. */
  chain?: { id: string; n: number; baseline: string; attempt?: number; testRunRefs?: string[] };
  /** Set only by `chainAttach` on a session with no worker yet; the broker binds it to the chain's next stage when the worker is created. */
  chainPending?: { id: string };
  /** Exact result-ref commit installed into the host worktree. */
  installedCommit?: string;
  /** Host commit intent persisted before git commit; retries if HEAD is unchanged and recovers a proven commit transition. */
  pendingCommit?: { resultCommit: string; parentCommit: string };
  /** Host commit created from this result; enables retry-safe commit responses. */
  committedCommit?: string;
  error?: string;
  /** Set by the idle reaper when it released this session's worker. */
  reapedAt?: string;
  lastOperation?: string;
  resources?: { cpu?: number; memBytes?: number };
  createdAt: string;
  updatedAt: string;
}

export interface WorkerRecord {
  workerName: string;
  sessionID: string;
  projectID: string;
  state: WorkerState;
  cpu: number;
  memBytes: number;
  createdAt: string;
}

export interface MetricsRecord {
  totalCpu: number;
  totalMemBytes: number;
  reservedCpu: number;
  reservedMemBytes: number;
  aggregateCpuInUse: number;
  aggregateMemBytesInUse: number;
  workersActive: number;
  workersMax: number;
  sessionsByState: Record<string, number>;
  droppedLogLines: number;
  droppedReaperTelemetryEvents: number;
  budgetExhausted: boolean;
}

export interface PolicyRecord {
  socketPath: string;
  projects: { id: string; path: string }[];
  approvedExternalReadRoots: string[];
  protectedPaths: string[];
  workerImage: string;
  resourceCaps: {
    perWorkerCpu: number;
    perWorkerMemBytes: number;
    maxWorkers: number;
    maxAggregateCpu: number;
    maxAggregateMemBytes: number;
  };
  network: { mode: "deny-by-default" | "allowlist"; note: string };
  /** Orchestrator read-only agents — authoritative broker view. */
  readOnlyAgents: string[];
  /** Per-role model mapping (policy-independent). */
  roleModels: Record<string, unknown>;
}
