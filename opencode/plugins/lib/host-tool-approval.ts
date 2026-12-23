/**
 * Pure, dependency-free ask-metadata builders for host mutation tools.
 *
 * Host mutations (`host_sdd_attempt_grant`, `host_sdd_archive_compose`, and the
 * git/GH tools) require TWO approval layers, mirroring the `sandbox_apply`
 * precedent:
 *
 *   1. `opencode/config-fragments/sandbox-permissions.jsonc` marks the tool
 *      `ask`, so opencode prompts before the tool runs at all;
 *   2. the tool calls `ctx.ask(buildHostToolAsk(...))` with a human-readable
 *      summary and the exact arguments that materially affect the host.
 *
 * This module is intentionally PURE: it performs no I/O, imports no runtime
 * dependency, and never touches the broker. Keeping it dependency-free lets the
 * broker test suite (`broker/tests/host-tool-approval.test.ts`) exercise the
 * approval metadata without loading the opencode plugin runtime.
 */

/** Host mutation operations that require explicit human approval. */
export type HostMutationOperation =
  | "sddAttemptGrant"
  | "gitCommit"
  | "gitPush"
  | "ghIssueCreate"
  | "planDocAppend"
  | "reviewPersist"
  | "reviewStart"
  | "reviewCaptureResult"
  | "reviewCaptureUnachievable"
  | "reviewAcknowledgeApproved"
  | "reviewCaptureCorrectionPlan"
  | "reviewCaptureRefuter"
  | "reviewCaptureValidation"
  | "reviewValidate"
  | "reviewRecover"
  | "sddArchiveCompose"
  | "registerProject"
  | "sandboxResultInstall"
  | "codexReview";

export interface HostToolAskMetadata {
  hostOperation: HostMutationOperation;
  /** One-line human summary of the host mutation. */
  summary: string;
  /** Flat, human-auditable fields rendered by the approval harness. */
  [key: string]: string | number;
}

export interface HostToolAsk {
  /** Permission key; must match the config-fragment tool entry. */
  permission: string;
  patterns: string[];
  always: string[];
  metadata: HostToolAskMetadata;
}

export class HostToolAskError extends Error {
  readonly code = "validation" as const;

  constructor(message: string) {
    super(message);
    this.name = "HostToolAskError";
  }
}

function assertNonEmpty(value: unknown, what: string): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new HostToolAskError(`${what} must be a non-empty string`);
  }
}

/**
 * Base builder. `always` is deliberately empty: a metadata-rich ask must never
 * be silently auto-approved for the session (`sandbox_apply` uses the same
 * shape). `patterns: ["*"]` matches the existing sandbox ask contract.
 */
export function buildHostToolAsk(input: {
  permission: string;
  operation: HostMutationOperation;
  summary: string;
  details: Record<string, string | number | boolean>;
}): HostToolAsk {
  assertNonEmpty(input.permission, "permission");
  assertNonEmpty(input.operation, "operation");
  assertNonEmpty(input.summary, "summary");
  if (
    input.details === null ||
    typeof input.details !== "object" ||
    Array.isArray(input.details)
  ) {
    throw new HostToolAskError("details must be an object");
  }
  return {
    permission: input.permission,
    patterns: ["*"],
    always: [],
    metadata: {
      ...input.details,
      hostOperation: input.operation,
      summary: input.summary,
    },
  };
}

export interface SddAttemptGrantAskArgs {
  change: string;
  roots: readonly string[];
  changeInstance: string;
  requestId: string;
  actor: string;
  reason: string;
}

/** Approval metadata for `host_sdd_attempt_grant`. */
export function buildSddAttemptGrantAsk(args: SddAttemptGrantAskArgs): HostToolAsk {
  assertNonEmpty(args.change, "change");
  assertRepoRelativePaths(args.roots, "roots");
  assertNonEmpty(args.changeInstance, "changeInstance");
  assertNonEmpty(args.requestId, "requestId");
  assertNonEmpty(args.actor, "actor");
  assertNonEmpty(args.reason, "reason");
  return buildHostToolAsk({
    permission: "host_sdd_attempt_grant",
    operation: "sddAttemptGrant",
    summary: `Grant ${args.roots.length} canonical host root(s) for change ${args.change}`,
    details: {
      change: args.change,
      rootCount: args.roots.length,
      roots: args.roots.join(", "),
      changeInstance: args.changeInstance,
      requestId: args.requestId,
      actor: args.actor,
      reason: args.reason,
    },
  });
}

function assertRepoRelativePaths(value: unknown, what: string): asserts value is string[] {
  if (!Array.isArray(value)) {
    throw new HostToolAskError(`${what} must be an array of paths`);
  }
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0) {
      throw new HostToolAskError(`${what} entries must be non-empty strings`);
    }
  }
}

export interface GitCommitAskArgs {
  message: string;
  sandboxSessionID?: string;
  branch?: string;
  subject?: string;
  paths?: readonly string[];
  protectedPaths?: readonly string[];
}

/** Approval metadata for `host_git_commit` (branch/subject/path preview/protected). */
export function buildGitCommitAsk(args: GitCommitAskArgs): HostToolAsk {
  assertNonEmpty(args.message, "message");
  const details: Record<string, string | number | boolean> = { message: args.message };
  if (args.sandboxSessionID !== undefined) {
    assertNonEmpty(args.sandboxSessionID, "sandboxSessionID");
    details.sandboxSessionID = args.sandboxSessionID;
  }
  if (args.branch !== undefined) {
    assertNonEmpty(args.branch, "branch");
    details.branch = args.branch;
  }
  if (args.subject !== undefined) {
    assertNonEmpty(args.subject, "subject");
    details.subject = args.subject;
  }
  if (args.paths !== undefined) {
    assertRepoRelativePaths(args.paths, "paths");
    details.pathCount = args.paths.length;
    details.pathPreview = args.paths.slice(0, 20).join(", ");
  }
  if (args.protectedPaths !== undefined) {
    assertRepoRelativePaths(args.protectedPaths, "protectedPaths");
    details.protectedRejected =
      args.protectedPaths.length > 0 ? args.protectedPaths.join(", ") : "none";
  }
  return buildHostToolAsk({
    permission: "host_git_commit",
    operation: "gitCommit",
    summary: `Commit ${details.pathCount ?? 0} result path(s) on ${args.branch ?? "the current branch"}`,
    details,
  });
}

export interface GitPushAskArgs {
  remote: string;
  branch: string;
  ahead: number;
  upstream: string | null;
  setUpstream: boolean;
  warning?: string;
}

/** Approval metadata for `host_git_push` (remote/branch/ahead/upstream/warning). */
export function buildGitPushAsk(args: GitPushAskArgs): HostToolAsk {
  assertNonEmpty(args.remote, "remote");
  assertNonEmpty(args.branch, "branch");
  if (!Number.isInteger(args.ahead) || args.ahead < 0) {
    throw new HostToolAskError("ahead must be a non-negative integer");
  }
  const details: Record<string, string | number | boolean> = {
    remote: args.remote,
    branch: args.branch,
    ahead: args.ahead,
    upstream: args.upstream ?? "none",
    setUpstream: args.setUpstream ? "yes" : "no",
  };
  if (args.warning !== undefined) {
    assertNonEmpty(args.warning, "warning");
    details.warning = args.warning;
  }
  return buildHostToolAsk({
    permission: "host_git_push",
    operation: "gitPush",
    summary: `Push ${args.branch} to ${args.remote} (+${args.ahead})`,
    details,
  });
}

export interface GitBranchAskArgs {
  name: string;
  base?: string;
  switch?: boolean;
}

/** Approval metadata for `host_git_branch` (branch name, base, switch intent). */
export function buildGitBranchAsk(args: GitBranchAskArgs): HostToolAsk {
  assertNonEmpty(args.name, "name");
  if (args.name.startsWith("-")) {
    throw new HostToolAskError("name must not start with '-'");
  }
  if (args.name.includes("..")) {
    throw new HostToolAskError("name must not contain '..'");
  }
  if (args.base !== undefined) {
    assertNonEmpty(args.base, "base");
    if (args.base.startsWith("-")) {
      throw new HostToolAskError("base must not start with '-'");
    }
  }
  const base = args.base ?? "HEAD";
  const switching = args.switch === true;
  return buildHostToolAsk({
    permission: "host_git_branch",
    operation: "gitBranch",
    summary: `Create branch ${args.name} at ${base}${switching ? " and switch to it" : ""}`,
    details: { name: args.name, base, switch: switching },
  });
}

export interface GhIssueCreateAskArgs {
  repo: string;
  title: string;
  body: string;
}

/** Approval metadata for `host_gh_issue_create` (repo/title/body preview). */
export function buildGhIssueCreateAsk(args: GhIssueCreateAskArgs): HostToolAsk {
  assertNonEmpty(args.repo, "repo");
  assertNonEmpty(args.title, "title");
  if (typeof args.body !== "string") {
    throw new HostToolAskError("body must be a string");
  }
  const preview = args.body.length > 280 ? `${args.body.slice(0, 280)}…` : args.body;
  return buildHostToolAsk({
    permission: "host_gh_issue_create",
    operation: "ghIssueCreate",
    summary: `Create issue in ${args.repo}: ${args.title}`,
    details: {
      repo: args.repo,
      title: args.title,
      bodyPreview: preview,
      bodyBytes: Buffer.byteLength(args.body, "utf8"),
    },
  });
}

/** The exact scope sentence shown in the Codex review approval prompt. */
export const CODEX_REVIEW_SCOPE_PHRASE = "one Codex review dispatch; not consent; not native review";

export interface CodexReviewAskArgs {
  baseCommit: string;
  headCommit: string;
  specPath: string;
  runId: string;
}

/**
 * Q195 S3: one rule set shared by the ask builder and the host tool's zod
 * schema. Length is measured in UTF-8 BYTES, never characters, and every
 * control character (including NUL) is rejected before any approval prompt.
 */
export const CODEX_REVIEW_COMMIT_RE = /^[0-9a-f]{40}$/;
export const CODEX_REVIEW_ZERO_COMMIT = "0".repeat(40);
export const CODEX_REVIEW_SPEC_MAX_BYTES = 512;
export const CODEX_REVIEW_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
export const CODEX_REVIEW_RUN_ID_RE = /^run_[0-9a-f]{12}$/;

export function isCodexReviewCommit(value: unknown): value is string {
  return (
    typeof value === "string" &&
    CODEX_REVIEW_COMMIT_RE.test(value) &&
    value !== CODEX_REVIEW_ZERO_COMMIT
  );
}

export function isCodexReviewSpecPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  if (Buffer.byteLength(value, "utf8") > CODEX_REVIEW_SPEC_MAX_BYTES) return false;
  if (!value.endsWith(".md")) return false;
  if (value.startsWith("/") || value.startsWith("-")) return false;
  if (value.split("/").includes("..")) return false;
  if (CODEX_REVIEW_CONTROL_RE.test(value)) return false;
  return true;
}

export function isCodexReviewRunId(value: unknown): value is string {
  return typeof value === "string" && CODEX_REVIEW_RUN_ID_RE.test(value);
}

/**
 * Q195 S4: approval metadata for `host_codex_review`. Pure and dependency-free;
 * it leaves `always` empty, so the one dispatch can never be silently approved.
 */
export function buildCodexReviewAsk(args: CodexReviewAskArgs): HostToolAsk {
  if (!isCodexReviewCommit(args.baseCommit)) {
    throw new HostToolAskError("baseCommit must be a nonzero full lowercase 40-hex commit id");
  }
  if (!isCodexReviewCommit(args.headCommit)) {
    throw new HostToolAskError("headCommit must be a nonzero full lowercase 40-hex commit id");
  }
  if (args.headCommit === args.baseCommit) throw new HostToolAskError("headCommit must differ from baseCommit");
  if (!isCodexReviewSpecPath(args.specPath)) {
    throw new HostToolAskError("specPath must be a project-relative markdown path of at most 512 UTF-8 bytes");
  }
  if (!isCodexReviewRunId(args.runId)) throw new HostToolAskError("runId must match run_[0-9a-f]{12}");
  const { baseCommit, headCommit, specPath, runId } = args;
  return buildHostToolAsk({
    permission: "host_codex_review",
    operation: "codexReview",
    summary: `Codex review of ${baseCommit.slice(0, 12)}..${headCommit.slice(0, 12)}: ${CODEX_REVIEW_SCOPE_PHRASE}`,
    details: { baseCommit, headCommit, specPath, runId, scope: CODEX_REVIEW_SCOPE_PHRASE },
  });
}

export interface PlanDocAppendAskArgs {
  doc: "todo" | "plan";
  content: string;
  heading?: string;
}

/** Approval metadata for `host_plan_append` (document, heading, byte count). */
export function buildPlanDocAppendAsk(args: PlanDocAppendAskArgs): HostToolAsk {
  if (args.doc !== "todo" && args.doc !== "plan") {
    throw new HostToolAskError("doc must be one of: todo, plan");
  }
  assertNonEmpty(args.content, "content");
  if (args.heading !== undefined) {
    assertNonEmpty(args.heading, "heading");
  }
  const details: Record<string, string | number | boolean> = {
    doc: args.doc,
    contentBytes: Buffer.byteLength(args.content, "utf8"),
  };
  if (args.heading !== undefined) details.heading = args.heading;
  const headingNote = args.heading !== undefined ? ` under heading "${args.heading}"` : "";
  return buildHostToolAsk({
    permission: "host_plan_append",
    operation: "planDocAppend",
    summary: `Append ${details.contentBytes} byte(s) to the ${args.doc} plan document${headingNote}`,
    details,
  });
}

function renderReviewPersistCounts(counts: Record<string, number>): string {
  const entries = Object.entries(counts).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  if (entries.length === 0) return "none";
  let output = "";
  for (const [key, value] of entries) {
    const entry = `${key}=${value}`;
    const next = output.length === 0 ? entry : `${output}; ${entry}`;
    if (next.length > 512) return output.length === 0 ? entry.slice(0, 512) : output;
    output = next;
  }
  return output;
}

export function assertReviewPersistPreflightClear(blockers: readonly { code: string; message: string }[]): void {
  if (blockers.length === 0) return;
  const refusal = new Error(`host_review_persist preflight refused: ${blockers.map(({ code, message }) => `${code}: ${message}`).join("; ")}`);
  Object.assign(refusal, { code: "review_persist_preflight_blocked" });
  throw refusal;
}

export interface ReviewPersistPreflightFacts {
  finalize: { name: string | null; bytes: number | null; sha256: string | null };
  baseObjectId: string | null;
  headObjectId: string | null;
  changedPaths: number;
  verdict: string | null;
  verdictSource: string | null;
  counts: Record<string, number>;
  finalizeInput: "stdin" | "inputRef" | "inputRefs" | "unknown";
}

export interface ReviewPersistAskArgs {
  projectDir: string;
  runId: string;
  finalizeRef: string;
  mode?: "write" | "report_only";
  preflight: ReviewPersistPreflightFacts;
}

/** Approval metadata for publishing and validating a review artifact in a project. */
export function buildReviewPersistAsk(args: ReviewPersistAskArgs): HostToolAsk {
  assertNonEmpty(args.projectDir, "projectDir");
  assertNonEmpty(args.runId, "runId");
  assertNonEmpty(args.finalizeRef, "finalizeRef");
  const mode = args.mode ?? "write";
  const reportOnly = mode === "report_only";
  const artifactName = args.preflight.finalize.name ?? "unknown";
  const inputForm = args.preflight.finalizeInput === "stdin" ? "inline stdin" :
    args.preflight.finalizeInput === "unknown" ? "unknown input source" : `artifact reference ${artifactName}`;
  const verdict = args.preflight.verdict === null ? "no verdict" : `${args.preflight.verdict} (${args.preflight.verdictSource ?? "unknown source"})`;
  const counts = renderReviewPersistCounts(args.preflight.counts);
  const summary = reportOnly
    ? `Report-only for ${args.finalizeRef} from review run ${args.runId} in ${args.projectDir}; artifact ${artifactName} sha256 ${args.preflight.finalize.sha256 ?? "unknown"}; verdict ${verdict}; counts ${counts}; finalize input ${inputForm}; NO project file will be written and validation is not attempted.`
    : `Publish ${args.finalizeRef} from review run ${args.runId} into ${args.projectDir}/.context/systematic/ce-review/${args.runId}/review-summary.json; artifact ${artifactName} sha256 ${args.preflight.finalize.sha256 ?? "unknown"}; verdict ${verdict}; counts ${counts}; finalize input ${inputForm}; validation happens after publication, this may replace an existing summary, and .context/.gitignore may be created or changed.`;
  return buildHostToolAsk({
    permission: "host_review_persist",
    operation: "reviewPersist",
    summary,
    details: {
      projectDir: args.projectDir,
      runId: args.runId,
      artifact: "review-summary.json",
      finalizeRef: args.finalizeRef,
      mode,
      artifactName,
      artifactBytes: args.preflight.finalize.bytes ?? 0,
      artifactSha256: args.preflight.finalize.sha256 ?? "unknown",
      baseObjectId: args.preflight.baseObjectId ?? "unknown",
      headObjectId: args.preflight.headObjectId ?? "unknown",
      changedPaths: args.preflight.changedPaths,
      verdict: args.preflight.verdict ?? "none",
      verdictSource: args.preflight.verdictSource ?? "none",
      counts,
      finalizeInput: inputForm,
      validation: reportOnly ? "not attempted" : "after publication",
      replacement: reportOnly ? "none" : "may replace an existing summary",
      ignoreFile: reportOnly ? "not written" : ".context/.gitignore may be created or changed",
    },
  });
}

export interface RegisterProjectAskArgs {
  path: string;
  dryRun?: boolean;
  createRemote?: boolean;
  makePublic?: boolean;
  worktreeRoot?: boolean;
}

/** Approval metadata for `host_register_project` (path + yes/no flag summary). */
export function buildRegisterProjectAsk(args: RegisterProjectAskArgs): HostToolAsk {
  assertNonEmpty(args.path, "path");
  const details: Record<string, string | number | boolean> = {
    path: args.path,
    dryRun: args.dryRun ? "yes" : "no",
    createRemote: args.createRemote ? "yes" : "no",
    makePublic: args.makePublic ? "yes" : "no",
    worktreeRoot: args.worktreeRoot ? "yes" : "no",
  };
  return buildHostToolAsk({
    permission: "host_register_project",
    operation: "registerProject",
    summary: `Register project ${args.path} (dryRun=${details.dryRun}, createRemote=${details.createRemote}, makePublic=${details.makePublic}, worktreeRoot=${details.worktreeRoot})`,
    details,
  });
}

export interface SddArchiveComposeAskArgs {
  canonical: string;
  delta: string;
  output: string;
}

/** Approval metadata for `host_sdd_archive_compose`. */
export function buildSddArchiveComposeAsk(args: SddArchiveComposeAskArgs): HostToolAsk {
  assertNonEmpty(args.canonical, "canonical");
  assertNonEmpty(args.delta, "delta");
  assertNonEmpty(args.output, "output");
  return buildHostToolAsk({
    permission: "host_sdd_archive_compose",
    operation: "sddArchiveCompose",
    summary: `Compose archive delta ${args.delta} into ${args.canonical} -> ${args.output}`,
    details: {
      canonical: args.canonical,
      delta: args.delta,
      output: args.output,
    },
  });
}

/** Short non-cryptographic digest so opaque provider tokens are never echoed. */
function reviewTokenDigest(values: readonly (string | undefined)[]): string {
  const input = values
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .join("\u0000");
  if (input.length === 0) return "";
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function assertReviewEnum(value: unknown, values: readonly string[], what: string): void {
  if (typeof value !== "string" || !values.includes(value)) {
    throw new HostToolAskError(`${what} must be one of: ${values.join(", ")}`);
  }
}

function reviewAskDetails(
  fields: Record<string, string | number | boolean | undefined>,
): Record<string, string | number | boolean> {
  const details: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    details[key] = typeof value === "boolean" ? (value ? "yes" : "no") : value;
  }
  return details;
}

export interface ReviewStartAskArgs {
  agent?: string;
  contract?: string;
  target?: string;
  projection?: string;
  focus?: string;
  lenses?: string;
  untrackedScope?: string;
  intendedUntracked?: string[];
  baseRef?: string;
  lineage?: string;
  consent?: string;
  locale?: string;
  policy?: string;
  trace?: string;
  committedOnly?: boolean;
  workspaceOverlay?: boolean;
}

/** Approval metadata for `host_review_start`. */
export function buildReviewStartAsk(args: ReviewStartAskArgs = {}): HostToolAsk {
  if (args.projection !== undefined) assertReviewEnum(args.projection, ["workspace", "staged"], "projection");
  if (args.focus !== undefined) assertReviewEnum(args.focus, ["risk", "resilience", "readability", "reliability"], "focus");
  if (args.consent !== undefined) assertReviewEnum(args.consent, ["relay", "granted", "declined"], "consent");
  if (args.locale !== undefined) assertReviewEnum(args.locale, ["en", "es"], "locale");
  if (args.untrackedScope !== undefined) assertReviewEnum(args.untrackedScope, ["exclude", "select"], "untrackedScope");
  return buildHostToolAsk({
    permission: "host_review_start",
    operation: "reviewStart",
    summary: `Start a review lifecycle${args.focus ? ` (focus ${args.focus})` : ""}${args.lenses ? ` (lenses ${args.lenses})` : ""}${args.projection ? ` [${args.projection}]` : ""}`,
    details: reviewAskDetails({
      projection: args.projection,
      focus: args.focus,
      consent: args.consent,
      locale: args.locale,
      untrackedScope: args.untrackedScope,
      untrackedCount: args.intendedUntracked?.length,
      committedOnly: args.committedOnly,
      workspaceOverlay: args.workspaceOverlay,
      tokenDigest: reviewTokenDigest([args.agent, args.contract, args.target, args.baseRef, args.lineage, args.policy, args.trace]) || undefined,
    }),
  });
}

export interface ReviewCaptureResultAskArgs {
  agent?: string;
  input?: string;
  inputBytes?: number;
  inputDigest?: string;
  inputJsonBytes?: number;
  inputJsonDigest?: string;
  lens?: string;
  order?: number;
  target?: string;
  lineage?: string;
  repositoryContext?: string;
  materialize?: boolean;
  preflight?: boolean;
}

/** Approval metadata for `host_review_capture_result`. */
export function buildReviewCaptureResultAsk(args: ReviewCaptureResultAskArgs = {}): HostToolAsk {
  if (args.order !== undefined && (!Number.isInteger(args.order) || args.order < 0 || args.order > 32)) {
    throw new HostToolAskError("order must be an integer in [0, 32]");
  }
  return buildHostToolAsk({
    permission: "host_review_capture_result",
    operation: "reviewCaptureResult",
    summary: `Capture a review result${args.lens ? ` (lens ${args.lens})` : ""}${args.order !== undefined ? ` #${args.order}` : ""}`,
    details: reviewAskDetails({
      lens: args.lens,
      order: args.order,
      input: args.input,
      inputBytes: args.inputBytes,
      inputDigest: args.inputDigest,
      inputJsonBytes: args.inputJsonBytes,
      inputJsonDigest: args.inputJsonDigest,
      materialize: args.materialize,
      preflight: args.preflight,
      tokenDigest: reviewTokenDigest([args.agent, args.target, args.lineage, args.repositoryContext]) || undefined,
    }),
  });
}

export interface ReviewCaptureUnachievableAskArgs {
  target?: string;
  lineage?: string;
  repositoryContext?: string;
  reason?: string;
  withdraw?: boolean;
}

/** Approval metadata for `host_review_capture_unachievable`. */
export function buildReviewCaptureUnachievableAsk(args: ReviewCaptureUnachievableAskArgs = {}): HostToolAsk {
  return buildHostToolAsk({
    permission: "host_review_capture_unachievable",
    operation: "reviewCaptureUnachievable",
    summary: `Record an unachievable review outcome${args.withdraw ? " (withdraw)" : ""}`,
    details: reviewAskDetails({
      reason: args.reason,
      withdraw: args.withdraw,
      tokenDigest: reviewTokenDigest([args.target, args.lineage, args.repositoryContext]) || undefined,
    }),
  });
}

export interface ReviewAcknowledgeApprovedAskArgs {
  target?: string;
  lineage?: string;
  expectedRevision?: string;
  token?: string;
}

/** Approval metadata for `host_review_acknowledge_approved`. */
export function buildReviewAcknowledgeApprovedAsk(args: ReviewAcknowledgeApprovedAskArgs = {}): HostToolAsk {
  return buildHostToolAsk({
    permission: "host_review_acknowledge_approved",
    operation: "reviewAcknowledgeApproved",
    summary: "Acknowledge the approved review authority",
    details: reviewAskDetails({
      tokenDigest: reviewTokenDigest([args.target, args.lineage, args.expectedRevision, args.token]) || undefined,
    }),
  });
}

export interface ReviewCaptureCorrectionPlanAskArgs {
  target?: string;
  lineage?: string;
  repositoryContext?: string;
  correctionLines?: number;
}

/** Approval metadata for `host_review_capture_correction_plan`. */
export function buildReviewCaptureCorrectionPlanAsk(args: ReviewCaptureCorrectionPlanAskArgs = {}): HostToolAsk {
  if (args.correctionLines !== undefined && (!Number.isInteger(args.correctionLines) || args.correctionLines < 1)) {
    throw new HostToolAskError("correctionLines must be a positive integer");
  }
  return buildHostToolAsk({
    permission: "host_review_capture_correction_plan",
    operation: "reviewCaptureCorrectionPlan",
    summary: `Capture a review correction plan${args.correctionLines !== undefined ? ` (${args.correctionLines} lines)` : ""}`,
    details: reviewAskDetails({
      correctionLines: args.correctionLines,
      tokenDigest: reviewTokenDigest([args.target, args.lineage, args.repositoryContext]) || undefined,
    }),
  });
}

export interface ReviewCaptureRefuterAskArgs {
  agent?: string;
  target?: string;
  lineage?: string;
  repositoryContext?: string;
  materialize?: boolean;
  execute?: boolean;
}

/** Approval metadata for `host_review_capture_refuter`. */
export function buildReviewCaptureRefuterAsk(args: ReviewCaptureRefuterAskArgs = {}): HostToolAsk {
  const mode = args.execute ? "execute" : args.materialize ? "materialize" : "capture";
  return buildHostToolAsk({
    permission: "host_review_capture_refuter",
    operation: "reviewCaptureRefuter",
    summary: `Capture a refuter result (${mode})`,
    details: reviewAskDetails({
      mode,
      tokenDigest: reviewTokenDigest([args.agent, args.target, args.lineage, args.repositoryContext]) || undefined,
    }),
  });
}

export interface ReviewCaptureValidationAskArgs extends ReviewCaptureRefuterAskArgs {
  requestHash?: string;
}

/** Approval metadata for `host_review_capture_validation`. */
export function buildReviewCaptureValidationAsk(args: ReviewCaptureValidationAskArgs = {}): HostToolAsk {
  const mode = args.execute ? "execute" : args.materialize ? "materialize" : "capture";
  return buildHostToolAsk({
    permission: "host_review_capture_validation",
    operation: "reviewCaptureValidation",
    summary: `Capture a validation result (${mode})`,
    details: reviewAskDetails({
      mode,
      tokenDigest: reviewTokenDigest([args.agent, args.target, args.lineage, args.repositoryContext, args.requestHash]) || undefined,
    }),
  });
}

export interface ReviewValidateAskArgs {
  contract?: string;
  gate?: string;
  baseRef?: string;
  lineage?: string;
  policy?: string;
}

/** Approval metadata for `host_review_validate`. */
export function buildReviewValidateAsk(args: ReviewValidateAskArgs = {}): HostToolAsk {
  if (args.gate !== undefined) {
    assertReviewEnum(args.gate, ["post-apply", "pre-commit", "pre-push", "pre-pr", "release"], "gate");
  }
  return buildHostToolAsk({
    permission: "host_review_validate",
    operation: "reviewValidate",
    summary: `Validate the review lifecycle${args.gate ? ` (gate ${args.gate})` : ""}`,
    details: reviewAskDetails({
      gate: args.gate,
      tokenDigest: reviewTokenDigest([args.contract, args.baseRef, args.lineage, args.policy]) || undefined,
    }),
  });
}

export interface ReviewRecoverAskArgs {
  actor?: string;
  disposition?: string;
  reason?: string;
  maintainerAuthorization?: string;
}

/** Approval metadata for `host_review_recover` (authorization JSON is redacted). */
export function buildReviewRecoverAsk(args: ReviewRecoverAskArgs = {}): HostToolAsk {
  if (args.disposition !== undefined) {
    assertReviewEnum(args.disposition, ["scope_changed", "invalidated", "escalated"], "disposition");
  }
  return buildHostToolAsk({
    permission: "host_review_recover",
    operation: "reviewRecover",
    summary: `Recover the review lifecycle${args.disposition ? ` (${args.disposition})` : ""}`,
    details: reviewAskDetails({
      actor: args.actor,
      disposition: args.disposition,
      reason: args.reason,
      maintainerAuthorization: args.maintainerAuthorization !== undefined ? "present (redacted)" : undefined,
    }),
  });
}

export interface SandboxResultInstallAskArgs {
  resultRef: string;
  resultCommit: string;
  changedPaths?: readonly string[];
  deletionPaths?: readonly string[];
  sandboxSessionID?: string;
  preview?: string;
  previewTruncated?: boolean;
  previewFile?: string;
}

/** Approval metadata for `host_sandbox_result_install` (ref, commit, paths). */
export function buildSandboxResultInstallAsk(args: SandboxResultInstallAskArgs): HostToolAsk {
  assertNonEmpty(args.resultRef, "resultRef");
  assertNonEmpty(args.resultCommit, "resultCommit");
  const details: Record<string, string | number | boolean> = {
    resultRef: args.resultRef,
    resultCommit: args.resultCommit,
  };
  if (args.sandboxSessionID !== undefined) {
    assertNonEmpty(args.sandboxSessionID, "sandboxSessionID");
    details.sandboxSessionID = args.sandboxSessionID;
  }
  if (args.changedPaths !== undefined) {
    assertRepoRelativePaths(args.changedPaths, "changedPaths");
    details.pathCount = args.changedPaths.length;
    details.pathPreview = args.changedPaths.slice(0, 20).join(", ");
  }
  if (args.deletionPaths !== undefined) {
    assertRepoRelativePaths(args.deletionPaths, "deletionPaths");
    details.deletionCount = args.deletionPaths.length;
    details.deletionPreview = args.deletionPaths.slice(0, 20).join(", ");
  }
  if (args.previewTruncated && !args.previewFile) throw new HostToolAskError("truncated install preview requires a complete previewFile artifact");
  if (args.preview !== undefined) {
    const truncationNote = "\n(... approval preview truncated; inspect previewFile)";
    details.preview = args.preview.length > 12_000
      ? `${args.preview.slice(0, 12_000 - truncationNote.length)}${truncationNote}`
      : args.preview;
  }
  if (args.previewTruncated !== undefined) details.previewTruncated = args.previewTruncated;
  if (args.previewFile !== undefined) { assertNonEmpty(args.previewFile, "previewFile"); details.previewFile = args.previewFile; }
  return buildHostToolAsk({
    permission: "host_sandbox_result_install",
    operation: "sandboxResultInstall",
    summary: `Install ${details.pathCount ?? 0} result path(s) from ${args.resultRef} at commit ${args.resultCommit.slice(0, 12)}`,
    details,
  });
}

// ---------------------------------------------------------------------------
// Q173-B: the bounded owner consent prompt. This is deliberately PURE, like the
// rest of this module: it renders a broker-resolved context and never reads the
// caller's args, the broker, or the host. The V1/V2 shared handler passes ONLY
// the `approvalContext` returned by the broker's `owner_consent_required`
// continuation; a caller-supplied field can never become prompt text.
// ---------------------------------------------------------------------------

/** The owner prompt's first line must begin with exactly this prefix. */
export const REVIEW_OWNER_CONSENT_HEADLINE = "REVIEW CONSENT — OWNER ONLY — host_review_start";
/** Required owner prompt sentence: one START, no standing consent, Tier 2 excluded. */
export const REVIEW_OWNER_CONSENT_TEXT =
  "Approve only this review START; not sandbox_apply, host apply, commit, standing consent, or future retries. Tier 2 must not answer this prompt.";
const REVIEW_OWNER_LENSES_RE =
  /^(risk|resilience|readability|reliability)(,(risk|resilience|readability|reliability)){0,3}$/;
const REVIEW_OWNER_INVENTORY_RE = /^sha256:[a-f0-9]{64}$/;

/** The broker-selected candidate identity. */
export type OwnerConsentCandidate =
  | { kind: "commit"; sha: string }
  | { kind: "branch"; name: string };

/**
 * Q173-B: the immutable context the broker returns on `owner_consent_required`.
 * Mirrors `ApprovalContext` (broker/src/types.ts) structurally; this module stays
 * dependency-free, so the handler validates the wire shape and passes it here.
 */
export interface OwnerApprovalContext {
  projectID: string;
  projectRoot: string;
  chainID?: string;
  baseRef: string;
  baseCommit: string;
  candidate: OwnerConsentCandidate;
  candidateTree?: string;
  target?: string;
  targetEvidence?: string;
  projection?: "workspace" | "staged";
  committedOnly: boolean;
  workspaceOverlay: boolean;
  externalLenses: boolean;
  untrackedScope?: "exclude" | "select";
  expectedUntrackedInventory?: string;
  intendedUntracked?: string[];
  lenses?: string;
  lensesReason?: string;
  sessionID: string;
  agent?: string;
  startArgs?: Record<string, unknown>;
}

/** Q173-B: the typed continuation the broker returns instead of a provider START. */
export interface OwnerConsentRequired {
  kind: "owner_consent_required";
  code: "CONSENT_OWNER_REQUIRED";
  approvalID: string;
  approvalContext: OwnerApprovalContext;
}

/**
 * Q173-B: the internal sentinel produced ONLY after a real host assertion
 * resolved. A V2 adapter maps a void `permission.assert` result to this value so
 * the shared classifier never has to guess from truthiness.
 */
export const OWNER_ASSERTION_APPROVED: unique symbol = Symbol.for("odd.owner-assertion.approved");

/** Normalized owner assertion. `approved` is the ONLY path that may send a grant. */
export type OwnerAssertionOutcome =
  | { kind: "approved" }
  | { kind: "declined"; detail: string }
  | { kind: "unavailable"; detail: string };

/**
 * Q173-B: map a resolved host answer to the internal sentinel. ONLY `undefined`
 * (the V1/V2 "nothing was thrown" answer) becomes approval. `false`, `null`,
 * `true`, strings, objects and every other answer are returned unchanged so the
 * classifier fails them closed. Never called from a catch block.
 */
export function markOwnerApproval(answer: unknown): unknown {
  return answer === undefined ? OWNER_ASSERTION_APPROVED : answer;
}

/**
 * Q173-B: classify a resolved host answer. There is no truthiness: only the
 * sentinel or `undefined` approves; explicit `false` is a decline; anything else
 * (including an answer-shaped object) is unavailable and must not grant.
 */
export function classifyOwnerAssertion(answer: unknown): OwnerAssertionOutcome {
  if (answer === OWNER_ASSERTION_APPROVED || answer === undefined) return { kind: "approved" };
  if (answer === false) return { kind: "declined", detail: "the owner declined the review START" };
  return { kind: "unavailable", detail: "the owner assertion returned an unexpected answer; no approval is inferred" };
}

/** Q173-B: the adapter sends an owner-consent ask only through this marker. */
export function isOwnerConsentAsk(request: unknown): boolean {
  if (request === null || typeof request !== "object") return false;
  const metadata = (request as { metadata?: unknown }).metadata;
  return metadata !== null && typeof metadata === "object" &&
    (metadata as Record<string, unknown>).ownerConsent === "yes";
}

/** The adapter throws this instead of an owner consent request that a client could answer with the mode of a parent session. */
export class OwnerConsentUnavailableError extends Error {
  readonly code = "OWNER_CONSENT_UNAVAILABLE" as const;
}

/**
 * Q173-B: classify a thrown host assertion. A recognized rejection/cancellation
 * is a decline; everything else is unavailable. This is used ONLY to build a
 * local refusal — a catch here can never return `approved`.
 */
export function classifyOwnerAssertionError(error: unknown): Exclude<OwnerAssertionOutcome, { kind: "approved" }> {
  if (error instanceof OwnerConsentUnavailableError) return { kind: "unavailable", detail: error.message };
  const record = (error ?? {}) as { code?: unknown; name?: unknown; message?: unknown };
  const text = [record.code, record.name, record.message]
    .filter((value): value is string => typeof value === "string")
    .join(" ")
    .toLowerCase();
  if (text.includes("permission.rejected") || text.includes("rejected") || text.includes("declined") ||
      text.includes("denied") || text.includes("abort") || text.includes("cancel")) {
    return { kind: "declined", detail: "the host owner prompt rejected or cancelled the request" };
  }
  return { kind: "unavailable", detail: "the host owner prompt could not be answered" };
}

function boundedText(value: unknown, what: string, max = 4096): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new HostToolAskError(`${what} must be a non-empty string`);
  }
  if (value.length > max) throw new HostToolAskError(`${what} exceeds the ${max}-character prompt bound`);
  return value;
}

function fullCommit(value: unknown, what: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{40}$/.test(value)) {
    throw new HostToolAskError(`${what} must be a full lowercase 40-hex commit id`);
  }
  return value;
}

function yesNo(value: unknown, what: string): string {
  if (typeof value !== "boolean") throw new HostToolAskError(`${what} must be a boolean`);
  return value ? "yes" : "no";
}

function boundedOptional(value: unknown, what: string, max = 4096): string | undefined {
  if (value === undefined) return undefined;
  return boundedText(value, what, max);
}

function listPreview(values: unknown, what: string): string {
  if (!Array.isArray(values) || values.length === 0) {
    throw new HostToolAskError(`${what} must be a non-empty array`);
  }
  const items = values.map((entry) => boundedText(entry, what));
  const text = items.join(", ");
  if (text.length > 4096) throw new HostToolAskError(`${what} preview exceeds the 4096-character prompt bound`);
  return text;
}

function chainStep(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return String(value);
  if (typeof value === "string" && /^[0-9]{1,4}(\.[0-9]{1,4})?$/.test(value)) return value;
  throw new HostToolAskError("chain step must be N or N.M");
}

/**
 * Q173-B: build the owner prompt from the broker-resolved context. Every field
 * is required unless the broker itself may omit it; a missing field, an
 * out-of-bound value or an over-size prompt is a typed refusal, never a
 * partially rendered ask. `tokenDigest` is deliberately absent: an FNV digest is
 * not an identity and must never stand in for the real project/base/candidate
 * fields below.
 */
export function buildReviewOwnerConsentAsk(context: OwnerApprovalContext): HostToolAsk {
  if (context === null || typeof context !== "object" || Array.isArray(context)) {
    throw new HostToolAskError("owner approval context must be an object");
  }
  const projectID = boundedText(context.projectID, "projectID", 256);
  const projectRoot = boundedText(context.projectRoot, "projectRoot");
  const projectDir = boundedText(
    context.startArgs !== null && typeof context.startArgs === "object" &&
      typeof (context.startArgs as Record<string, unknown>).projectDir === "string"
      ? (context.startArgs as Record<string, unknown>).projectDir
      : context.projectRoot,
    "projectDir",
  );
  const baseRef = boundedText(context.baseRef, "baseRef", 1024);
  const baseCommit = fullCommit(context.baseCommit, "baseCommit");
  let candidate: string;
  if (context.candidate !== null && typeof context.candidate === "object" && context.candidate.kind === "commit") {
    candidate = `commit ${fullCommit(context.candidate.sha, "candidate.sha")}`;
  } else if (context.candidate !== null && typeof context.candidate === "object" && context.candidate.kind === "branch") {
    candidate = `branch ${boundedText(context.candidate.name, "candidate.name", 1024)}`;
  } else {
    throw new HostToolAskError("candidate must be a commit or branch identity");
  }
  const candidateTree = boundedText(context.candidateTree, "candidateTree");
  const target = boundedText(context.target, "target");
  const targetEvidence = boundedText(context.targetEvidence, "targetEvidence");
  const sessionID = boundedText(context.sessionID, "sessionID", 64);
  const agent = boundedText(context.agent, "agent", 128);
  if (context.externalLenses === true) {
    throw new HostToolAskError("an agentless external-lens start has no owner prompt");
  }
  if (context.workspaceOverlay && context.committedOnly) {
    throw new HostToolAskError("review scope must not be both committed-only and a workspace overlay");
  }
  const scope = context.workspaceOverlay
    ? "workspace overlay"
    : context.projection === "staged"
      ? "staged index"
      : context.committedOnly
        ? "committed range"
        : "workspace";
  const projected = context.projection === undefined ? "none" : boundedText(context.projection, "projection", 16);
  if (projected !== "none" && projected !== "workspace" && projected !== "staged") {
    throw new HostToolAskError("projection must be workspace or staged");
  }
  const untracked = (() => {
    if (context.untrackedScope === undefined) return "not specified (provider default)";
    if (context.untrackedScope === "exclude") {
      return context.expectedUntrackedInventory === undefined
        ? "excluded"
        : `excluded; inventory ${boundedText(context.expectedUntrackedInventory, "expectedUntrackedInventory", 128)}`;
    }
    if (context.untrackedScope !== "select") throw new HostToolAskError("untrackedScope must be exclude or select");
    const preview = listPreview(context.intendedUntracked, "intendedUntracked");
    const inventory = boundedText(context.expectedUntrackedInventory, "expectedUntrackedInventory", 128);
    if (!REVIEW_OWNER_INVENTORY_RE.test(inventory)) {
      throw new HostToolAskError("expectedUntrackedInventory must be a sha256 inventory digest");
    }
    return `selected ${preview}; inventory ${inventory}`;
  })();
  const lenses = context.lenses === undefined
    ? "provider default (no lenses named)"
    : (() => {
        const selected = boundedText(context.lenses, "lenses", 128);
        if (!REVIEW_OWNER_LENSES_RE.test(selected)) throw new HostToolAskError("lenses must be a comma list of risk|resilience|readability|reliability");
        const reason = boundedText(context.lensesReason, "lensesReason", 512);
        return `${selected} — ${reason}`;
      })();
  const start = context.startArgs ?? {};
  const chain: string[] = [];
  if (context.chainID !== undefined) chain.push(`chain ${boundedText(context.chainID, "chainID", 256)}`);
  const chainLabel = boundedOptional(start.chainLabel, "chainLabel", 256);
  const chainStepText = chainStep(start.chainStep ?? start.n);
  const chainRef = boundedOptional(start.chainRef, "chainRef", 1024);
  const chainResult = boundedOptional(start.chainResult, "chainResult", 1024);
  if (chainLabel !== undefined) chain.push(`label ${chainLabel}`);
  if (chainStepText !== undefined) chain.push(`step ${chainStepText}`);
  if (chainRef !== undefined) chain.push(`ref ${chainRef}`);
  if (chainResult !== undefined) chain.push(`result ${chainResult}`);
  const chainScope = chain.length === 0 ? "none (direct review start)" : chain.join("; ");
  const details: Record<string, string | number | boolean> = {
    headline: REVIEW_OWNER_CONSENT_HEADLINE,
    consentText: REVIEW_OWNER_CONSENT_TEXT,
    ownerConsent: "yes",
    ownerOnly: "yes",
    // OpenCode V2 clients never auto-approve a request with this mark (`--auto`, TUI "auto accept"). It must be the boolean.
    required: true,
    host_review_start: "one call",
    projectID,
    projectDir,
    projectRoot,
    baseRef,
    baseCommit,
    candidate,
    candidateTree,
    target,
    targetEvidence,
    scope,
    projection: projected,
    committedOnly: yesNo(context.committedOnly, "committedOnly"),
    workspaceOverlay: yesNo(context.workspaceOverlay, "workspaceOverlay"),
    untracked,
    chain: chainScope,
    lenses,
    oneCall: "This approval covers exactly one START call; changed arguments, expiry, or a retry require the owner again.",
    sessionID,
    agent,
  };
  if (Buffer.byteLength(JSON.stringify(details), "utf8") > 16 * 1024) {
    throw new HostToolAskError("owner consent prompt exceeds the 16 KiB bound");
  }
  return buildHostToolAsk({
    permission: "host_review_start",
    operation: "reviewStart",
    summary: `${REVIEW_OWNER_CONSENT_HEADLINE} — one-call owner approval for ${projectID}`,
    details,
  });
}
