import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join, basename, dirname, relative, resolve, sep } from "node:path";
import type { ProjectConfig } from "./config.ts";
import { hasSafeCloneMetadata, parseReviewClonePath, REVIEW_CLONE_DIR_NAME, reviewClonePathFor, type ReviewCloneIdentity } from "./review-clone.ts";
import { addClosureGuidance, addOperatorGuidance } from "./review-guidance.ts";
import type { SpawnFn } from "./msb.ts";
import type { ReviewLens } from "./types.ts";
import { capAndRedact } from "./gitops.ts";
import { assertRepositorySafeForHostTool } from "./gitguard.ts";
import {
  assertEvidenceText,
  assertExpectedUntrackedInventory,
  assertIntendedUntracked,
  assertReviewIntendedUntracked,
  assertUntrackedScope,
  assertCanonicalRoots,
  assertExpectedRevision,
  assertLowercaseRequestId,
  assertIntendedUntrackedSelection,
  assertReviewRuntimeAgent,
  assertMaintainerAuthorization,
  assertOptionalBoolean,
  assertReviewBaseRef,
  assertReviewCorrectionLines,
  assertReviewInputJson,
  assertReviewLens,
  assertReviewOrder,
  assertReviewProjection,
  assertReviewSha256,
  assertReviewToken,
  REVIEW_FOCUS_MAX_BYTES,
  assertMaxBytes,
  assertNoControlChars,
  assertPositiveInt,
  assertProjectRelativePath,
  assertSddContract,
  assertSddIdentifier,
  isWithin,
  resolveProjectID,
  resolveProjectRelativePath,
  ValidationError,
  findProject,
} from "./validation.ts";

const DEFAULT_OUTPUT_MAX_BYTES = 512 * 1024;
const STATUS_TIMEOUT_MS = 120_000;

export interface SddRuntimeResult {
  status: number | null;
  json: unknown;
  stderr: string;
}

/**
 * Tolerant result for read-only commands whose stdout is not guaranteed to be
 * JSON (e.g. `review mode status`): the raw text is preserved and `json` is set
 * only when stdout actually parses.
 */
export interface SddRawResult {
  status: number | null;
  text: string;
  stderr: string;
  json?: unknown;
}

/**
 * Q173 F1: the provider-issued candidate identity a pending owner approval binds,
 * read from the read-only STATUS/next-transition negotiation. Every value is
 * preserved byte-for-byte; the broker never synthesizes one.
 */
export interface ReviewStartCandidateEvidence {
  /** The negotiated `review.start` target token. */
  target: string;
  /** The negotiated `--target-evidence` token for the same transition. */
  targetEvidence: string;
  /** The provider-reported candidate tree the evidence names. */
  candidateTree: string;
  /** The provider-negotiated base-tree field the evidence names (a 40-hex tree the broker verifies). */
  baseTree: string;
  /**
   * The provider-negotiated `base-ref` argument token from the same transition.
   * Broker-internal: `negotiateStartCandidate` requests it explicitly, and a
   * stand-in runtime that omits it cannot claim a selector binding.
   */
  baseSelector?: string;
  /** The negotiated values that START needs with `--target` (S4-3i). Broker-internal, on request only. */
  startIdentity?: NegotiatedStartIdentity & { committedOnly: true };
}

export interface NegotiatedStartIdentity {
  contract: string;
  projection: string;
  lineage: string;
}

export interface SddStatusArgvInput {
  binary: string;
  projectRoot: string;
  change?: string;
  contract?: string;
}

export interface SddContinueArgvInput {
  binary: string;
  projectRoot: string;
  change?: string;
}

export interface SddArchiveComposeArgvInput {
  binary: string;
  projectRoot: string;
  canonical: string;
  delta: string;
  output: string;
}

export interface SddTaskResultArgvInput {
  binary: string;
  projectRoot: string;
  phase: string;
  input: string;
}

export interface ReviewAssessArgvInput {
  binary: string;
  projectRoot: string;
  baseRef?: string;
  committedOnly?: boolean;
  untrackedScope?: "exclude" | "select";
  expectedUntrackedInventory?: string;
  intendedUntracked?: string[];
}

export interface ReviewModeStatusArgvInput {
  binary: string;
}

export interface ReviewStatusArgvInput {
  binary: string;
  projectRoot: string;
  agent?: string;
  lineage?: string;
  repositoryContext?: string;
  projection?: "workspace" | "staged";
  baseRef?: string;
  committedOnly?: boolean;
  intendedUntrackedSelection?: string;
  lenses?: string;
  lensesReason?: string;
}

export interface ReviewLensContextArgvInput {
  binary: string;
  projectRoot: string;
  repositoryContext: string;
  lineage: string;
  target: string;
  expectedRevision: string;
  lens: ReviewLens;
}

export interface SddAttemptGrantArgvInput {
  binary: string;
  projectRoot: string;
  change: string;
  expectedRevision?: string;
  roots: string[];
  changeInstance: string;
  requestId: string;
  actor: string;
  reason: string;
}

export interface SddRuntimeExecutorOptions {
  binary: string;
  projects: readonly ProjectConfig[];
  spawn: SpawnFn;
  outputMaxBytes?: number;
  reviewInputDir?: string;
  /**
   * Trusted broker review-clone root (never a request/config field). Only a
   * dedicated internal executor sets it; `reviewAssess`/`reviewStatus` then
   * accept a broker-derived clone path inside it, while every other method and
   * every non-clone path keep ordinary approved-root resolution.
   */
  reviewCloneRoot?: string;
}

/**
 * D5: one verified review binding for a lifecycle dispatch. `projectRoot` is the
 * root the provider runs in: the clone path when `clone` is present, else the
 * trusted project root. It is never derived from a request payload.
 */
export interface CheckedBinding {
  projectID: string;
  projectRoot: string;
  clone?: ReviewCloneIdentity;
}

/** Optional per-call dispatch options; no key is ever read from a payload. */
export interface ReviewDispatchOptions {
  verifiedReviewClone?: CheckedBinding;
  /** Trusted broker-derived namespace, supplied per call from broker config. */
  reviewCloneRoot?: string;
}

export class SddRuntimeError extends Error {
  readonly code = "internal" as const;

  constructor(message: string) {
    super(message);
    this.name = "SddRuntimeError";
  }
}

function assertRecord(value: unknown, what: string): asserts value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError(`${what} must be an object`);
  }
}

/**
 * Q173 F1: read the single provider token named by a negotiated transition
 * argument. Duplicate or missing names are ambiguous, so they fail closed.
 */
function negotiatedArgumentToken(args: unknown, name: string): string {
  if (!Array.isArray(args)) throw new SddRuntimeError("missing negotiated arguments");
  const matches = args.filter((arg: unknown) => {
    if (typeof arg !== "object" || arg === null || Array.isArray(arg)) {
      throw new SddRuntimeError("malformed negotiated review argument");
    }
    return (arg as Record<string, unknown>).name === name;
  });
  if (matches.length !== 1) throw new SddRuntimeError(`missing or duplicate negotiated ${name}`);
  const arg = matches[0] as Record<string, unknown>;
  assertReviewToken(arg.value, name);
  return arg.value;
}

/**
 * S4-3i: gentle-ai 5.2.0 accepts `--target` only in the negotiated form, so START carries the provider's own
 * contract, projection and lineage. Each must be a known value and agree with any value the caller sent.
 */
function negotiatedStartIdentity(
  read: (name: string) => string,
  caller: { contract?: unknown; projection?: unknown; lineage?: unknown },
): NegotiatedStartIdentity {
  const contract = read("contract");
  if (!PINNED_START_CONTRACTS.has(contract) || (caller.contract !== undefined && caller.contract !== contract)) {
    throw new SddRuntimeError("negotiated START contract is not a supported review integration contract");
  }
  const projection = read("projection");
  if (projection !== "workspace" || (caller.projection !== undefined && caller.projection !== projection)) {
    throw new SddRuntimeError("negotiated START projection is not the committed workspace projection");
  }
  const lineage = read("lineage");
  // The lineage START creates must be one the broker's capture and recovery paths can name later.
  if (!PINNED_START_LINEAGE_RE.test(lineage)) {
    throw new SddRuntimeError("negotiated START lineage is not a canonical review lineage");
  }
  if (caller.lineage !== undefined && caller.lineage !== lineage) {
    throw new SddRuntimeError("negotiated START lineage does not match the requested lineage");
  }
  return { contract, projection, lineage };
}

/** Q203: a negotiated base-diff START requires `--committed-only`, so a caller `false` can never start. */
function negotiatedCommittedOnly(args: unknown, caller: unknown): true {
  if (negotiatedArgumentToken(args, "committed-only") !== "true" || (caller !== undefined && caller !== true)) {
    throw new SddRuntimeError("negotiated START is not the committed-only candidate");
  }
  return true;
}

function assertProjectRootInput(projectRoot: unknown): asserts projectRoot is string {
  if (typeof projectRoot !== "string" || projectRoot.length === 0 || !isAbsolute(projectRoot)) {
    throw new ValidationError("project root must be a non-empty absolute path");
  }
  assertMaxBytes(projectRoot, 4096, "project root");
  assertNoControlChars(projectRoot, "project root");
}

function assertBinary(binary: unknown): asserts binary is string {
  if (typeof binary !== "string" || binary.length === 0) {
    throw new ValidationError("SDD runtime binary must be a non-empty string");
  }
  assertMaxBytes(binary, 4096, "SDD runtime binary");
  assertNoControlChars(binary, "SDD runtime binary");
}

function assertBoundedPositiveInt(value: unknown, max: number, what: string): asserts value is number {
  if (value === undefined || value === null) {
    throw new ValidationError(`${what} is required`);
  }
  assertPositiveInt(value, max, what);
}

function assertExactKeys(value: Record<string, unknown>, expected: readonly string[]): void {
  const allowed = new Set(expected);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new ValidationError(`unexpected SDD runtime field '${key}'`);
  }
}

/**
 * `gentle-ai sdd-status [change] --cwd <root> --json --instructions`
 * with an optional allowlisted `--contract`.
 */
export function buildSddStatusArgv(input: SddStatusArgvInput): string[] {
  assertRecord(input, "status input");
  assertExactKeys(input, ["binary", "projectRoot", "change", "contract"]);
  assertBinary(input.binary);
  assertProjectRootInput(input.projectRoot);
  const argv = [input.binary, "sdd-status"];
  if (input.change !== undefined) {
    assertSddIdentifier(input.change, "change");
    argv.push(input.change);
  }
  argv.push("--cwd", input.projectRoot, "--json", "--instructions");
  if (input.contract !== undefined) {
    assertSddContract(input.contract);
    argv.push("--contract", input.contract);
  }
  return argv;
}

/** `gentle-ai sdd-continue [change] --cwd <root>` (no `--json`). */
export function buildSddContinueArgv(input: SddContinueArgvInput): string[] {
  assertRecord(input, "continue input");
  assertExactKeys(input, ["binary", "projectRoot", "change"]);
  assertBinary(input.binary);
  assertProjectRootInput(input.projectRoot);
  const argv = [input.binary, "sdd-continue"];
  if (input.change !== undefined) {
    assertSddIdentifier(input.change, "change");
    argv.push(input.change);
  }
  argv.push("--cwd", input.projectRoot);
  return argv;
}

/**
 * Bound a subprocess stderr tail for an error message. The CLI often prints the
 * actionable reason (e.g. a required untracked declaration) only to stderr, so
 * it must survive into the thrown error instead of being discarded.
 */
function boundedStderrSuffix(stderr: string): string {
  const trimmed = stderr.trim();
  if (trimmed.length === 0) return "";
  const bounded = Buffer.from(trimmed, "utf8")
    .subarray(0, MAX_ERROR_STDERR_BYTES)
    .toString("utf8");
  return `; stderr: ${bounded}`;
}

/** Paths resolve beneath the approved root; `-` is preserved verbatim. */
export function buildSddArchiveComposeArgv(input: SddArchiveComposeArgvInput): string[] {
  assertRecord(input, "archive compose input");
  assertExactKeys(input, ["binary", "projectRoot", "canonical", "delta", "output"]);
  assertBinary(input.binary);
  assertProjectRootInput(input.projectRoot);
  assertProjectRelativePath(input.canonical, "canonical");
  assertProjectRelativePath(input.delta, "delta");
  assertProjectRelativePath(input.output, "output");
  return [
    input.binary,
    "sdd-archive-compose",
    "--canonical",
    resolveProjectRelativePath(input.projectRoot, input.canonical, "canonical"),
    "--delta",
    resolveProjectRelativePath(input.projectRoot, input.delta, "delta"),
    "--output",
    resolveProjectRelativePath(input.projectRoot, input.output, "output"),
  ];
}

export function buildSddTaskResultArgv(input: SddTaskResultArgvInput): string[] {
  assertRecord(input, "task result input");
  assertExactKeys(input, ["binary", "projectRoot", "phase", "input"]);
  assertBinary(input.binary);
  assertProjectRootInput(input.projectRoot);
  assertSddIdentifier(input.phase, "phase");
  assertProjectRelativePath(input.input, "input");
  return [
    input.binary,
    "sdd-task-result",
    "--phase",
    input.phase,
    "--cwd",
    input.projectRoot,
    "--input",
    resolveProjectRelativePath(input.projectRoot, input.input, "input"),
  ];
}

/**
 * `gentle-ai review assess --cwd <root> [--base-ref <ref>] [--committed-only]
 * --json`.
 *
 * The upstream `review assess` scoping flags are optional: omitting both keeps
 * the unscoped argv byte-for-byte unchanged. Each supplied flag is forwarded
 * exactly; the upstream command owns the committed-range pairing rule.
 */
export function buildReviewAssessArgv(input: ReviewAssessArgvInput): string[] {
  assertRecord(input, "review assess input");
  assertExactKeys(input, [
    "binary",
    "projectRoot",
    "baseRef",
    "committedOnly",
    "untrackedScope",
    "expectedUntrackedInventory",
    "intendedUntracked",
  ]);
  assertBinary(input.binary);
  assertProjectRootInput(input.projectRoot);
  const argv = [input.binary, "review", "assess", "--cwd", input.projectRoot];
  if (input.baseRef !== undefined) {
    assertReviewBaseRef(input.baseRef);
    argv.push("--base-ref", input.baseRef);
  }
  if (input.committedOnly !== undefined) {
    assertOptionalBoolean(input.committedOnly, "committedOnly");
    if (input.committedOnly) argv.push("--committed-only");
  }
  if (input.untrackedScope !== undefined) {
    assertUntrackedScope(input.untrackedScope);
    argv.push(`--untracked-scope=${input.untrackedScope}`);
  }
  if (input.expectedUntrackedInventory !== undefined) {
    assertExpectedUntrackedInventory(input.expectedUntrackedInventory);
    argv.push(`--expected-untracked-inventory=${input.expectedUntrackedInventory}`);
  }
  if (input.intendedUntracked !== undefined) {
    assertIntendedUntracked(input.intendedUntracked);
    for (const path of input.intendedUntracked) {
      argv.push(`--intended-untracked=${path}`);
    }
  }
  argv.push("--json");
  return argv;
}

/** `gentle-ai review mode status` (no `--cwd`, no `--json`). */
export function buildReviewModeStatusArgv(input: ReviewModeStatusArgvInput): string[] {
  assertRecord(input, "review mode status input");
  assertExactKeys(input, ["binary"]);
  assertBinary(input.binary);
  return [input.binary, "review", "mode", "status"];
}

/**
 * `gentle-ai review status --cwd <root>
 * --contract gentle-ai.review-integration/v2 --agent <agent>
 * [--base-ref <ref>] [--committed-only] --next-transition`.
 *
 * The broker returns the raw JSON envelope unchanged; it never reshapes it.
 * `agent` defaults to `opencode` and must be a lowercase runtime identifier.
 */
export function buildReviewStatusArgv(input: ReviewStatusArgvInput): string[] {
  assertRecord(input, "review status input");
  assertExactKeys(input, [
    "binary",
    "projectRoot",
    "agent",
    "lineage",
    "repositoryContext",
    "projection",
    "baseRef",
    "committedOnly",
    "intendedUntrackedSelection",
    "lenses",
    "lensesReason",
  ]);
  assertBinary(input.binary);
  assertProjectRootInput(input.projectRoot);
  const agent = input.agent ?? DEFAULT_REVIEW_AGENT;
  assertReviewRuntimeAgent(agent);
  const argv = [
    input.binary,
    "review",
    "status",
    "--cwd",
    input.projectRoot,
    "--contract",
    "gentle-ai.review-integration/v2",
    "--agent",
    agent,
  ];
  if (input.lineage !== undefined) {
    assertReviewToken(input.lineage, "lineage");
    argv.push("--lineage", input.lineage);
  }
  if (input.repositoryContext !== undefined) {
    assertReviewToken(input.repositoryContext, "repositoryContext");
    argv.push("--repository-context", input.repositoryContext);
  }
  if (input.projection !== undefined) {
    assertReviewProjection(input.projection);
    argv.push("--projection", input.projection);
  }
  if (input.baseRef !== undefined) {
    assertReviewBaseRef(input.baseRef);
    argv.push("--base-ref", input.baseRef);
  }
  if (input.committedOnly !== undefined) {
    assertOptionalBoolean(input.committedOnly, "committedOnly");
    if (input.committedOnly) argv.push("--committed-only");
  }
  if (input.intendedUntrackedSelection !== undefined) {
    assertIntendedUntrackedSelection(input.intendedUntrackedSelection);
    argv.push(
      "--intended-untracked-selection",
      input.intendedUntrackedSelection,
    );
  }
  assertReviewLensSelection(input.lenses, input.lensesReason, undefined);
  if (input.lenses !== undefined) argv.push("--lenses", input.lenses, "--lenses-reason", input.lensesReason as string);
  argv.push("--next-transition");
  return argv;
}

/** The four review lenses a START may select. */
const REVIEW_LENSES = ["risk", "resilience", "readability", "reliability"] as const;

/**
 * Validate a lens selection: `lenses` is a comma-separated, duplicate-free subset of the four lenses, `lensesReason` is one
 * short line and is required with it (and refused without it), and a selection replaces `focus`, so the two never mix.
 */
function assertReviewLensSelection(lenses: unknown, lensesReason: unknown, focus: unknown): void {
  if (lenses === undefined) {
    if (lensesReason !== undefined) throw new ValidationError("lensesReason requires lenses");
    return;
  }
  if (typeof lenses !== "string" || lenses.length === 0) throw new ValidationError("lenses must be a non-empty string");
  const parts = lenses.split(",");
  if (parts.length > REVIEW_LENSES.length || new Set(parts).size !== parts.length || !parts.every((p) => (REVIEW_LENSES as readonly string[]).includes(p))) {
    throw new ValidationError(`lenses must be a comma-separated, duplicate-free subset of: ${REVIEW_LENSES.join(", ")}`);
  }
  if (focus !== undefined) throw new ValidationError("lenses replaces focus; pass only one of them");
  if (typeof lensesReason !== "string" || lensesReason.trim().length === 0) throw new ValidationError("lensesReason is required with lenses");
  assertMaxBytes(lensesReason, 512, "lensesReason");
  assertNoControlChars(lensesReason, "lensesReason");
  if (lensesReason.startsWith("-")) throw new ValidationError("lensesReason must not start with '-'");
}

/**
 * `gentle-ai review lens-context --cwd <root> --repository-context <h>
 * --lineage <l> --target <t> --expected-revision <r> --lens <lens>`.
 *
 * Read-only: it returns the multi-line reviewer block (binding line plus the
 * GENTLE_AI_REVIEW_CONTEXT ... END delimiters) as plain text, so the executor
 * returns it through the tolerant raw path and never parses it as JSON.
 */
export function buildReviewLensContextArgv(input: ReviewLensContextArgvInput): string[] {
  assertRecord(input, "review lens context input");
  assertExactKeys(input, [
    "binary",
    "projectRoot",
    "repositoryContext",
    "lineage",
    "target",
    "expectedRevision",
    "lens",
  ]);
  assertBinary(input.binary);
  assertProjectRootInput(input.projectRoot);
  assertReviewToken(input.repositoryContext, "repositoryContext");
  assertReviewToken(input.lineage, "lineage");
  assertReviewToken(input.target, "target");
  assertReviewSha256(input.expectedRevision, "expectedRevision");
  assertReviewLens(input.lens);
  return [
    input.binary,
    "review",
    "lens-context",
    "--cwd",
    input.projectRoot,
    "--repository-context",
    input.repositoryContext,
    "--lineage",
    input.lineage,
    "--target",
    input.target,
    "--expected-revision",
    input.expectedRevision,
    "--lens",
    input.lens,
  ];
}

const RESET_REASON_MAX_BYTES = 500;
const LEDGER_ACTOR_MAX_BYTES = 128;

/**
 * `gentle-ai sdd-attempt grant ... [--expected-revision] --root <path>...
 * --change-instance <token> --request-id <id> --actor <actor> --reason <text>`.
 * Roots are preserved in order; an initial grant may omit the CAS revision.
 */
export function buildSddAttemptGrantArgv(input: SddAttemptGrantArgvInput): string[] {
  assertRecord(input, "attempt grant input");
  assertExactKeys(input, [
    "binary",
    "projectRoot",
    "change",
    "expectedRevision",
    "roots",
    "changeInstance",
    "requestId",
    "actor",
    "reason",
  ]);
  assertBinary(input.binary);
  assertProjectRootInput(input.projectRoot);
  assertSddIdentifier(input.change, "change");
  if (input.expectedRevision !== undefined) assertExpectedRevision(input.expectedRevision);
  assertCanonicalRoots(input.roots);
  assertEvidenceText(input.changeInstance, "changeInstance", LEDGER_ACTOR_MAX_BYTES);
  assertLowercaseRequestId(input.requestId);
  assertEvidenceText(input.actor, "actor", LEDGER_ACTOR_MAX_BYTES);
  assertEvidenceText(input.reason, "reason", RESET_REASON_MAX_BYTES);
  const argv = [
    input.binary,
    "sdd-attempt",
    "grant",
    "--cwd",
    input.projectRoot,
    "--change",
    input.change,
  ];
  if (input.expectedRevision !== undefined) {
    argv.push("--expected-revision", input.expectedRevision);
  }
  for (const root of input.roots) {
    argv.push("--root", root);
  }
  argv.push(
    "--change-instance",
    input.changeInstance,
    "--request-id",
    input.requestId,
    "--actor",
    input.actor,
    "--reason",
    input.reason,
  );
  return argv;
}

export class SddRuntimeExecutor {
  private readonly outputMaxBytes: number;

  private readonly options: SddRuntimeExecutorOptions;

  constructor(options: SddRuntimeExecutorOptions) {
    assertBinary(options.binary);
    // The runtime runs git itself, out of reach of the `-c` neutralization at the spawn choke point. Every runtime
    // call goes through this one check, so repository-local commands are refused before the runtime starts.
    this.options = {
      ...options,
      spawn: async (argv, opts) => {
        if (argv[0] === options.binary && opts?.cwd !== undefined) assertRepositorySafeForHostTool(opts.cwd);
        return options.spawn(argv, opts);
      },
    };
    const outputMaxBytes = options.outputMaxBytes ?? DEFAULT_OUTPUT_MAX_BYTES;
    if (!Number.isInteger(outputMaxBytes) || outputMaxBytes <= 0) {
      throw new ValidationError("SDD runtime output cap must be a positive integer");
    }
    this.outputMaxBytes = outputMaxBytes;
    if (options.reviewInputDir !== undefined) {
      cleanupStaleReviewInputs(options.reviewInputDir);
    }
  }

  resolveProjectRoot(projectDir: unknown): string {
    const projectID = resolveProjectID(projectDir, this.options.projects);
    const project = findProject(this.options.projects, projectID);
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
      throw new ValidationError("SDD runtime requires the exact approved project root");
    }
    return canonicalRoot;
  }

  /**
   * D5: revalidate a broker-owned binding before any lifecycle dispatch. The
   * supplied directory is checked against the record BEFORE substitution, and a
   * clone binding must parse back to its exact derived identity. Dormant until
   * S0-b supplies a verified binding at a lifecycle call site.
   */
  private resolveVerifiedRoot(projectDir: unknown, binding: CheckedBinding, root: string | undefined): string {
    assertProjectRootInput(projectDir);
    if (projectDir !== binding.projectRoot) {
      throw new ValidationError("the supplied projectDir does not match the verified review binding");
    }
    let canonical: string;
    try {
      canonical = realpathSync(projectDir);
    } catch {
      throw new ValidationError("the verified review clone does not resolve on the host");
    }
    if (canonical !== projectDir) throw new ValidationError("the verified review clone is not a canonical path");
    if (binding.clone === undefined) return this.resolveProjectRoot(projectDir);
    if (root === undefined || root.length === 0) throw new ValidationError("the review clone root is not configured");
    const parsed = parseReviewClonePath(root, canonical);
    if (
      parsed === undefined ||
      parsed.root !== binding.clone.root ||
      parsed.path !== binding.clone.path ||
      parsed.projectID !== binding.clone.projectID ||
      parsed.chainID !== binding.clone.chainID ||
      parsed.n !== binding.clone.n ||
      parsed.attempt !== binding.clone.attempt
    ) {
      throw new ValidationError("the verified review clone does not revalidate to its canonical derived identity");
    }
    return canonical;
  }

  /**
   * Private clone-aware resolver for `reviewAssess`/`reviewStatus` only.
   *
   * A path outside the trusted review-clone root keeps ordinary approved-root
   * resolution. A path inside it is prefix-committed: it is reconstructed
   * through `reviewClonePathFor` (project/chain/stage-N.M) and must be canonical,
   * so a malformed identity can never fall back to an ordinary root.
   */
  private resolveReviewProjectRoot(projectDir: unknown): string {
    const cloneRoot = this.options.reviewCloneRoot;
    if (cloneRoot === undefined) return this.resolveProjectRoot(projectDir);
    assertProjectRootInput(projectDir);
    const requested = projectDir as string;
    const root = resolve(cloneRoot);
    if (basename(root) !== REVIEW_CLONE_DIR_NAME) {
      throw new ValidationError("configured review clone root is invalid");
    }
    // Allow-list by construction (owner decision 2026-11-13: assess/status
    // accept only the exact configured or canonical project form). Ordinary
    // resolution is reached ONLY by a string equal to a configured project path,
    // or by a canonical path (realpath === input: no symlink, `.`, `..`, `//` or
    // trailing slash) outside the clone root. Every other input goes to the
    // clone branch, which demands a canonical derived clone identity, so no
    // spelling or symlink route can reach an approved root from the clone side.
    // Assumptions this guard cannot enforce: broker-owned ancestors that no
    // agent can swap between this check and the spawn, no bind-mount aliases,
    // and a case-sensitive filesystem namespace.
    let rootReal = root;
    try {
      rootReal = realpathSync(root);
    } catch {
      // A missing root has no physical alias; the lexical form stands.
    }
    const configured = this.options.projects.some((project) => project.path === requested);
    let canonicalOutside = false;
    if (!configured) {
      try {
        const real = realpathSync(requested);
        canonicalOutside = real === requested && !isWithin(root, real) && !isWithin(rootReal, real);
      } catch {
        canonicalOutside = false;
      }
    }
    if (configured || canonicalOutside) return this.resolveProjectRoot(requested);
    // Clone branch: raw traversal is refused before normalisation.
    if (requested.split(sep).includes("..")) {
      throw new ValidationError("review clone path must not contain a '..' segment");
    }

    let canonical: string;
    try {
      canonical = realpathSync(requested);
    } catch {
      throw new ValidationError("review clone path does not resolve on the host");
    }
    if (canonical !== requested || !isWithin(root, canonical)) {
      throw new ValidationError("review clone path must be a canonical path inside the review clone root");
    }
    const parts = relative(root, canonical).split(sep);
    if (parts.length !== 3) {
      throw new ValidationError("review clone path must name project/chain/stage");
    }
    const stage = /^stage-([1-9][0-9]*)\.([1-9][0-9]*)$/.exec(parts[2]!);
    if (!stage) throw new ValidationError("review clone stage component is invalid");
    let expected: string;
    try {
      expected = reviewClonePathFor(dirname(root), parts[0]!, parts[1]!, Number(stage[1]), Number(stage[2]));
    } catch {
      throw new ValidationError("review clone identity is invalid");
    }
    if (expected !== canonical) throw new ValidationError("review clone path is not a derived clone identity");
    if (!hasSafeCloneMetadata(canonical)) throw new ValidationError("review clone git metadata is not safe");
    return canonical;
  }

  async status(
    projectDir: unknown,
    options: { change?: unknown; contract?: unknown } = {},
  ): Promise<SddRuntimeResult> {
    const projectRoot = this.resolveProjectRoot(projectDir);
    return this.run(
      buildSddStatusArgv({
        binary: this.options.binary,
        projectRoot,
        ...(options.change !== undefined ? { change: options.change as string } : {}),
        ...(options.contract !== undefined ? { contract: options.contract as string } : {}),
      }),
      projectRoot,
    );
  }

  async sddContinue(payload: { projectDir: unknown; change?: unknown }): Promise<SddRuntimeResult> {
    const projectRoot = this.resolveProjectRoot(payload.projectDir);
    return this.run(
      buildSddContinueArgv({
        binary: this.options.binary,
        projectRoot,
        ...(payload.change !== undefined ? { change: payload.change as string } : {}),
      }),
      projectRoot,
    );
  }

  async archiveCompose(payload: {
    projectDir: unknown;
    canonical: unknown;
    delta: unknown;
    output: unknown;
  }): Promise<SddRuntimeResult> {
    const projectRoot = this.resolveProjectRoot(payload.projectDir);
    return this.run(
      buildSddArchiveComposeArgv({
        binary: this.options.binary,
        projectRoot,
        canonical: payload.canonical as string,
        delta: payload.delta as string,
        output: payload.output as string,
      }),
      projectRoot,
    );
  }

  async taskResult(payload: {
    projectDir: unknown;
    phase: unknown;
    input: unknown;
  }): Promise<SddRuntimeResult> {
    const projectRoot = this.resolveProjectRoot(payload.projectDir);
    return this.run(
      buildSddTaskResultArgv({
        binary: this.options.binary,
        projectRoot,
        phase: payload.phase as string,
        input: payload.input as string,
      }),
      projectRoot,
    );
  }

  async reviewAssess(payload: {
    projectDir: unknown;
    baseRef?: unknown;
    committedOnly?: unknown;
    untrackedScope?: unknown;
    expectedUntrackedInventory?: unknown;
    intendedUntracked?: unknown;
  }): Promise<SddRuntimeResult> {
    const projectRoot = this.resolveReviewProjectRoot(payload.projectDir);
    return this.run(
      buildReviewAssessArgv({
        binary: this.options.binary,
        projectRoot,
        ...(payload.baseRef !== undefined ? { baseRef: payload.baseRef as string } : {}),
        ...(payload.committedOnly !== undefined
          ? { committedOnly: payload.committedOnly as boolean }
          : {}),
        ...(payload.untrackedScope !== undefined
          ? { untrackedScope: payload.untrackedScope as "exclude" | "select" }
          : {}),
        ...(payload.expectedUntrackedInventory !== undefined
          ? { expectedUntrackedInventory: payload.expectedUntrackedInventory as string }
          : {}),
        ...(payload.intendedUntracked !== undefined
          ? { intendedUntracked: payload.intendedUntracked as string[] }
          : {}),
      }),
      projectRoot,
    );
  }

  /**
   * Read-only `review mode status`. Its stdout is not contractually JSON, so a
   * non-JSON body is preserved as text instead of failing the command.
   */
  async reviewModeStatus(payload: { projectDir: unknown }): Promise<SddRawResult> {
    const projectRoot = this.resolveProjectRoot(payload.projectDir);
    return this.runRaw(
      buildReviewModeStatusArgv({ binary: this.options.binary }),
      projectRoot,
    );
  }

  /**
   * Read-only `review status`. The command emits a JSON envelope; the broker
   * returns it via the standard SDD result shape without reshaping it.
   */
  async reviewStatus(payload: {
    projectDir: unknown;
    agent?: unknown;
    lineage?: unknown;
    repositoryContext?: unknown;
    projection?: unknown;
    baseRef?: unknown;
    committedOnly?: unknown;
    intendedUntrackedSelection?: unknown;
    lenses?: unknown;
    lensesReason?: unknown;
  }, options: ReviewDispatchOptions = {}): Promise<SddRuntimeResult> {
    // The one-argument path keeps `resolveReviewProjectRoot` byte-for-byte:
    // reviewAssess/status have always accepted broker-derived clone paths.
    const projectRoot = options.verifiedReviewClone === undefined
      ? this.resolveReviewProjectRoot(payload.projectDir)
      : this.resolveVerifiedRoot(payload.projectDir, options.verifiedReviewClone, options.reviewCloneRoot);
    const result = await this.run(
      buildReviewStatusArgv({
        binary: this.options.binary,
        projectRoot,
        ...(payload.agent !== undefined ? { agent: payload.agent as string } : {}),
        ...(payload.lineage !== undefined ? { lineage: payload.lineage as string } : {}),
        ...(payload.repositoryContext !== undefined
          ? { repositoryContext: payload.repositoryContext as string }
          : {}),
        ...(payload.projection !== undefined
          ? { projection: payload.projection as "workspace" | "staged" }
          : {}),
        ...(payload.baseRef !== undefined ? { baseRef: payload.baseRef as string } : {}),
        ...(payload.committedOnly !== undefined
          ? { committedOnly: payload.committedOnly as boolean }
          : {}),
        ...(payload.intendedUntrackedSelection !== undefined
          ? {
              intendedUntrackedSelection:
                payload.intendedUntrackedSelection as string,
            }
          : {}),
        ...(payload.lenses !== undefined ? { lenses: payload.lenses as string } : {}),
        ...(payload.lensesReason !== undefined ? { lensesReason: payload.lensesReason as string } : {}),
      }),
      projectRoot,
    );
    return { ...result, json: addOperatorGuidance(result.json) };
  }

  /**
   * Q173 F1: read-only candidate preflight for a pending owner-approved START.
   *
   * Runs the contract's own STATUS/next-transition negotiation — the same
   * read-only source the pinned committed-only path uses — for the requested
   * START selectors, and returns ONLY the provider-issued candidate tokens that
   * transition carries. It never spawns START and writes nothing. A scope the
   * contract cannot negotiate into exactly one matching `review.start` execute
   * transition is a typed refusal: HEAD is not the candidate of a workspace or
   * staged review, so the caller must not fall back to it.
   */
  async reviewStartCandidate(payload: {
    projectDir: unknown;
    agent?: unknown;
    baseRef?: unknown;
    projection?: unknown;
    committedOnly?: unknown;
    untrackedScope?: unknown;
    expectedUntrackedInventory?: unknown;
    intendedUntracked?: unknown;
    lenses?: unknown;
    lensesReason?: unknown;
    target?: unknown;
    targetEvidence?: unknown;
    /** Broker-internal: request the provider's base-ref selector token for binding. */
    includeBaseSelector?: unknown;
    contract?: unknown;
    lineage?: unknown;
    /** Broker-internal: request and check the S4-3i values; `contract` and `lineage` are only compared. */
    includeStartIdentity?: unknown;
  }, options: ReviewDispatchOptions = {}): Promise<ReviewStartCandidateEvidence> {
    const projectRoot = options.verifiedReviewClone === undefined
      ? this.resolveReviewProjectRoot(payload.projectDir)
      : this.resolveVerifiedRoot(payload.projectDir, options.verifiedReviewClone, options.reviewCloneRoot);
    const argv = buildReviewStatusArgv({
      binary: this.options.binary,
      projectRoot,
      ...(payload.agent === undefined ? {} : { agent: payload.agent as string }),
      ...(payload.baseRef === undefined ? {} : { baseRef: payload.baseRef as string }),
      ...(payload.projection === undefined
        ? {}
        : { projection: payload.projection as "workspace" | "staged" }),
      ...(payload.committedOnly === undefined
        ? {}
        : { committedOnly: payload.committedOnly as boolean }),
      ...(payload.lenses === undefined ? {} : { lenses: payload.lenses as string }),
      ...(payload.lensesReason === undefined ? {} : { lensesReason: payload.lensesReason as string }),
    });
    appendUntrackedDeclaration(
      argv,
      {
        projectRoot,
        ...(payload.untrackedScope === undefined
          ? {}
          : { untrackedScope: payload.untrackedScope as "exclude" | "select" }),
        ...(payload.expectedUntrackedInventory === undefined
          ? {}
          : { expectedUntrackedInventory: payload.expectedUntrackedInventory as string }),
        ...(payload.intendedUntracked === undefined
          ? {}
          : { intendedUntracked: payload.intendedUntracked as string[] }),
      },
      { unique: true },
    );
    const status = await this.options.spawn(argv, {
      cwd: projectRoot,
      timeoutMs: STATUS_TIMEOUT_MS,
      maxOutputBytes: this.outputMaxBytes,
      env: { NO_COLOR: "1" },
    });
    if (status.status !== 0 || status.timedOut || status.outputTruncated) {
      throw new SddRuntimeError("review candidate preflight failed");
    }
    let json: unknown;
    try {
      json = JSON.parse(status.stdout);
    } catch {
      throw new SddRuntimeError("review candidate preflight returned no usable envelope");
    }
    assertRecord(json, "review candidate preflight");
    const transition = json.next_transition;
    if (typeof transition !== "object" || transition === null || Array.isArray(transition)) {
      throw new SddRuntimeError("the review candidate preflight carried no usable transition");
    }
    if ((transition as Record<string, unknown>).kind !== "execute") {
      throw new SddRuntimeError("the requested scope has no negotiated review.start candidate");
    }
    const execute = (transition as Record<string, unknown>).execute;
    if (
      typeof execute !== "object" ||
      execute === null ||
      Array.isArray(execute) ||
      (execute as Record<string, unknown>).operation !== "review.start" ||
      !Array.isArray((execute as Record<string, unknown>).arguments)
    ) {
      throw new SddRuntimeError("the requested scope has no negotiated review.start candidate");
    }
    const executeArguments = (execute as Record<string, unknown>).arguments;
    const projection = json.projection;
    if (typeof projection !== "object" || projection === null || Array.isArray(projection)) {
      throw new SddRuntimeError("the review candidate preflight reported no projection");
    }
    const candidateTree = (projection as Record<string, unknown>).current_candidate_tree;
    if (typeof candidateTree !== "string" || !/^[0-9a-f]{40}$/.test(candidateTree)) {
      throw new SddRuntimeError("the preflight reported no exact candidate tree");
    }
    const target = negotiatedArgumentToken(executeArguments, "target");
    const targetEvidence = negotiatedArgumentToken(executeArguments, "target-evidence");
    if (target !== json.target_identity) {
      throw new SddRuntimeError("the negotiated target does not name the reported candidate");
    }
    const fields = targetEvidence.split(":");
    const tool = payload.projection === "staged" ? "staged" : "workspace";
    if (
      fields.length !== 7 ||
      fields[0] !== "v1" ||
      fields[1] !== "base-diff" ||
      fields[2] !== tool ||
      fields[3] === undefined ||
      fields[3].length === 0 ||
      fields[4] !== candidateTree ||
      fields[5] !== "sha256" ||
      !/^[0-9a-f]{64}$/.test(fields[6]!)
    ) {
      throw new SddRuntimeError("the negotiated candidate evidence does not bind the reported tree");
    }
    if (payload.target !== undefined && payload.target !== target) {
      throw new SddRuntimeError("the requested target does not match the negotiated candidate");
    }
    if (payload.targetEvidence !== undefined && payload.targetEvidence !== targetEvidence) {
      throw new SddRuntimeError("the requested target evidence does not match the negotiated candidate");
    }
    return {
      target,
      targetEvidence,
      candidateTree,
      baseTree: fields[3]!,
      ...(payload.includeBaseSelector === true
        ? { baseSelector: negotiatedArgumentToken(executeArguments, "base-ref") }
        : {}),
      ...(payload.includeStartIdentity === true
        ? {
            startIdentity: {
              ...negotiatedStartIdentity((name) => negotiatedArgumentToken(executeArguments, name), payload),
              committedOnly: negotiatedCommittedOnly(executeArguments, payload.committedOnly),
            },
          }
        : {}),
    };
  }

  /**
   * Read-only per-lens reviewer context. The command prints a multi-line
   * plain-text block (binding line plus the GENTLE_AI_REVIEW_CONTEXT ... END
   * delimiters), so it uses the tolerant raw path and is never JSON-parsed.
   */
  async reviewLensContext(payload: {
    projectDir: unknown;
    repositoryContext: unknown;
    lineage: unknown;
    target: unknown;
    expectedRevision: unknown;
    lens: unknown;
  }, options: ReviewDispatchOptions = {}): Promise<SddRawResult> {
    const projectRoot = options.verifiedReviewClone === undefined
      ? this.resolveProjectRoot(payload.projectDir)
      : this.resolveVerifiedRoot(payload.projectDir, options.verifiedReviewClone, options.reviewCloneRoot);
    return this.runRaw(
      buildReviewLensContextArgv({
        binary: this.options.binary,
        projectRoot,
        repositoryContext: payload.repositoryContext as string,
        lineage: payload.lineage as string,
        target: payload.target as string,
        expectedRevision: payload.expectedRevision as string,
        lens: payload.lens as ReviewLens,
      }),
      projectRoot,
    );
  }

  async attemptGrant(payload: {
    projectDir: unknown;
    change: unknown;
    expectedRevision?: unknown;
    roots: unknown;
    changeInstance: unknown;
    requestId: unknown;
    actor: unknown;
    reason: unknown;
  }): Promise<SddRuntimeResult> {
    const projectRoot = this.resolveProjectRoot(payload.projectDir);
    return this.run(
      buildSddAttemptGrantArgv({
        binary: this.options.binary,
        projectRoot,
        change: payload.change as string,
        ...(payload.expectedRevision !== undefined
          ? { expectedRevision: payload.expectedRevision as string }
          : {}),
        roots: payload.roots as string[],
        changeInstance: payload.changeInstance as string,
        requestId: payload.requestId as string,
        actor: payload.actor as string,
        reason: payload.reason as string,
      }),
      projectRoot,
      true,
    );
  }

  private async runReview(
    operation: string,
    payload: Record<string, unknown>,
    startOptions: { pinnedHead?: string; verifiedPinnedHead?: string } = {},
    options: ReviewDispatchOptions = {},
  ): Promise<SddRuntimeResult> {
    const projectRoot = options.verifiedReviewClone === undefined
      ? this.resolveProjectRoot(payload.projectDir)
      : this.resolveVerifiedRoot(payload.projectDir, options.verifiedReviewClone, options.reviewCloneRoot);
    // One shared pin for both START arms. The early probe and the post-start
    // frozen check are identical; only the legacy binder is arm-specific.
    const pin = startOptions.verifiedPinnedHead ?? startOptions.pinnedHead;
    // The probe is only an early refusal. Provider target evidence below binds
    // content at START's own freeze, including moves AFTER this check.
    if (pin !== undefined && !(await this.headMatches(projectRoot, pin))) {
      throw new SddRuntimeError("pinned review head is no longer the repository HEAD");
    }
    // The staged arm already verified evidence and both trees in the service;
    // its legacy binder would demand field 2 "workspace" and a selector in
    // field 3 and would burn consent on a valid staged envelope.
    if (startOptions.verifiedPinnedHead === undefined && startOptions.pinnedHead !== undefined) {
      payload = await this.bindPinnedReviewStart(projectRoot, payload, startOptions.pinnedHead);
    }
    const result = await this.run(
      buildReviewArgv(operation, {
        binary: this.options.binary,
        projectRoot,
        ...withoutProjectDir(payload),
      }),
      projectRoot,
      true,
    );
    // Q167 (mitigation): on the advance-granted pinned path, a provider START
    // that succeeded must still see the consented commit at HEAD once it has
    // frozen its candidate. This runs BEFORE the service records ownership
    // or appends CONSUMED, so a refusal yields
    // exactly one CONSUME_FAILED for the burned arm, with no refund.
    //
    // It is NOT provenance: an A->B->A sequence across the provider freeze passes
    // both reads. Full refusal needs a provider contract that freezes or reports
    // the commit object (Q167 parked prerequisite).
    if (pin !== undefined && result.status === 0) {
      const frozen = await this.resolveHeadCommit(projectRoot);
      if (frozen !== pin) {
        throw new SddRuntimeError("frozen review commit does not match the consented commit");
      }
    }
    return result;
  }

  /**
   * Bind START to provider-issued content evidence, never a reconstructed token.
   * Equal-tree commits remain indistinguishable: this is NOT a provenance lock.
   */
  private async bindPinnedReviewStart(
    projectRoot: string,
    payload: Record<string, unknown>,
    pinned: string,
  ): Promise<Record<string, unknown>> {
    // Validate before negotiation; this path must never include workspace bytes.
    buildReviewArgv("reviewStart", { binary: this.options.binary, projectRoot, ...withoutProjectDir(payload) });
    if (payload.committedOnly !== true || (payload.workspaceOverlay !== undefined && payload.workspaceOverlay !== false)) {
      throw new ValidationError("pinned review requires committedOnly without a workspace overlay");
    }
    const tree = await this.options.spawn(
      ["git", "rev-parse", "--verify", "--end-of-options", `${pinned}^{tree}`],
      { cwd: projectRoot, timeoutMs: 30_000, maxOutputBytes: 4096 },
    );
    if (tree.status !== 0 || tree.timedOut || tree.outputTruncated || !/^[0-9a-f]{40}$/.test(tree.stdout.trim())) {
      throw new SddRuntimeError("cannot resolve pinned review tree");
    }
    const statusArgv = buildReviewStatusArgv({
      binary: this.options.binary, projectRoot,
      agent: payload.agent as string | undefined,
      baseRef: payload.baseRef as string | undefined,
      projection: payload.projection as "workspace" | "staged" | undefined,
      committedOnly: true,
    });
    appendUntrackedDeclaration(statusArgv, {
      projectRoot,
      untrackedScope: payload.untrackedScope as "exclude" | "select" | undefined,
      expectedUntrackedInventory: payload.expectedUntrackedInventory as string | undefined,
      intendedUntracked: payload.intendedUntracked as string[] | undefined,
    }, { unique: true });
    const token = (args: unknown, name: string): string => {
      if (!Array.isArray(args)) throw new SddRuntimeError("missing negotiated arguments");
      const matches = args.filter((arg: unknown) => {
        assertRecord(arg, "pinned review argument");
        return arg.name === name;
      });
      if (matches.length !== 1) throw new SddRuntimeError(`missing or duplicate negotiated ${name}`);
      const arg = matches[0] as Record<string, unknown>;
      assertReviewToken(arg.value, name);
      return arg.value;
    };
    const readStatus = async (): Promise<Record<string, unknown>> => {
      const status = await this.options.spawn(statusArgv, {
        cwd: projectRoot, timeoutMs: STATUS_TIMEOUT_MS, maxOutputBytes: this.outputMaxBytes, env: { NO_COLOR: "1" },
      });
      if (status.status !== 0 || status.timedOut || status.outputTruncated) {
        throw new SddRuntimeError("pinned review preflight failed");
      }
      const json: unknown = JSON.parse(status.stdout);
      assertRecord(json, "pinned review preflight");
      return json;
    };
    let json = await readStatus();
    assertRecord(json.next_transition, "pinned review transition");
    if (json.next_transition.kind === "collect" &&
        json.next_transition.reason_code === "intended_untracked_selection_required" &&
        payload.untrackedScope === undefined) {
      // Committed-only consent permits exclusion, never selection of new bytes.
      assertRecord(json.next_transition.collect, "pinned review collection");
      const inputs = json.next_transition.collect.inputs;
      if (!Array.isArray(inputs)) throw new SddRuntimeError("missing untracked selection input");
      const selections = inputs.filter((input: unknown) => {
        assertRecord(input, "pinned review input");
        return input.name === "intended_untracked_selection";
      });
      if (selections.length !== 1) throw new SddRuntimeError("ambiguous untracked selection input");
      const selection = selections[0] as Record<string, unknown>;
      const inventory = token(selection.arguments, "expected_untracked_inventory");
      assertExpectedUntrackedInventory(inventory);
      payload = { ...payload, untrackedScope: "exclude", expectedUntrackedInventory: inventory };
      appendUntrackedDeclaration(statusArgv, { projectRoot, untrackedScope: "exclude", expectedUntrackedInventory: inventory });
      json = await readStatus(); // One retry only; another collect fails closed.
    }
    assertRecord(json.projection, "pinned review projection");
    assertRecord(json.next_transition, "pinned review transition");
    const transition = json.next_transition;
    assertRecord(transition.execute, "pinned review execute");
    const execute = transition.execute;
    if (transition.kind !== "execute" || execute.operation !== "review.start" ||
        json.projection.current_candidate_tree !== tree.stdout.trim() || !Array.isArray(execute.arguments)) {
      throw new SddRuntimeError("pinned review has no matching negotiated START");
    }
    const target = token(execute.arguments, "target");
    const evidence = token(execute.arguments, "target-evidence");
    const baseRef = token(execute.arguments, "base-ref");
    // Check evidence against the immutable pinned tree, not mutable HEAD.
    // S4-3h (Q177 parity): field 3 is the BASE TREE, a raw lowercase 40-hex id,
    // never the base-ref token. It is bound to the requested base below.
    const fields = evidence.split(":");
    if (target !== json.target_identity || (payload.target !== undefined && payload.target !== target) ||
        fields.length !== 7 || fields[0] !== "v1" || fields[1] !== "base-diff" ||
        fields[2] !== "workspace" || !/^[0-9a-f]{40}$/.test(fields[3]!) || fields[4] !== tree.stdout.trim() ||
        fields[5] !== "sha256" || !/^[0-9a-f]{64}$/.test(fields[6]!)) {
      throw new SddRuntimeError("negotiated START evidence does not bind the pinned tree");
    }
    const resolveAt = async (rev: string, kind: "commit" | "tree"): Promise<string> => {
      let resolved: Awaited<ReturnType<SpawnFn>>;
      try {
        resolved = await this.options.spawn(
          ["git", "rev-parse", "--verify", "--end-of-options", `${rev}^{${kind}}`],
          { cwd: projectRoot, timeoutMs: 30_000, maxOutputBytes: 4096 },
        );
      } catch {
        throw new SddRuntimeError("cannot resolve review base");
      }
      const sha = resolved.stdout.trim();
      if (resolved.status !== 0 || resolved.timedOut || resolved.outputTruncated || !/^[0-9a-f]{40}$/.test(sha)) {
        throw new SddRuntimeError("cannot resolve review base");
      }
      return sha;
    };
    // Q168: the provider may not substitute the caller's base. Differing forms
    // (ref name vs commit id) are compared as commits at the pinned root.
    // S4-3h: the requested base is resolved to a commit ONCE; that commit id is
    // the only object later reads use, so a ref update between reads cannot
    // split the base check from the tree check, and a non-commit base refuses.
    const requestedBase = payload.baseRef !== undefined ? (payload.baseRef as string) : baseRef;
    const baseCommit = await resolveAt(requestedBase, "commit");
    if (payload.baseRef !== undefined && payload.baseRef !== baseRef) {
      if (baseCommit !== (await resolveAt(baseRef, "commit"))) {
        throw new SddRuntimeError("negotiated START base does not match the requested base");
      }
    }
    // The broker derives the base tree from the validated commit id itself; the
    // provider's evidence base field must equal it byte for byte.
    if (fields[3] !== (await resolveAt(baseCommit, "tree"))) {
      throw new SddRuntimeError("negotiated START evidence does not bind the requested base tree");
    }
    const identity = negotiatedStartIdentity((name) => token(execute.arguments, name), payload);
    negotiatedCommittedOnly(execute.arguments, payload.committedOnly);
    if (payload.targetEvidence !== undefined && payload.targetEvidence !== evidence) {
      throw new SddRuntimeError("the requested target evidence does not match the negotiated candidate");
    }
    return { ...payload, ...identity, target, targetEvidence: evidence, baseRef };
  }

  /**
   * The ONE argv source for resolving HEAD to its commit object. Both the early
   * pinned-head probe and the Q167 post-START check use it.
   */
  private headCommitArgv(): string[] {
    return ["git", "rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"];
  }

  /**
   * Resolve HEAD^{commit}. The Q167 post-START read is fail-closed: any spawn
   * failure, timeout, truncation, non-zero status or non-object-id answer throws
   * the frozen-identity refusal instead of passing.
   */
  private async resolveHeadCommit(projectRoot: string): Promise<string> {
    let result: Awaited<ReturnType<SpawnFn>>;
    try {
      result = await this.options.spawn(this.headCommitArgv(), {
        cwd: projectRoot, timeoutMs: 30_000, maxOutputBytes: 4096,
      });
    } catch {
      throw new SddRuntimeError("cannot establish frozen review commit identity");
    }
    const sha = result.stdout.trim();
    if (result.status !== 0 || result.timedOut || result.outputTruncated || !/^[0-9a-f]{40}$/.test(sha)) {
      throw new SddRuntimeError("cannot establish frozen review commit identity");
    }
    return sha;
  }

  /**
   * Resolve HEAD at the runtime's own root with the shared argv vector and
   * compare it to the broker's pinned commit. Any read failure is a MISMATCH
   * (fail closed), never a pass.
   */
  private async headMatches(projectRoot: string, pinned: string): Promise<boolean> {
    if (!/^[0-9a-f]{40}$/.test(pinned)) {
      throw new ValidationError("pinned review head must be a full lowercase 40-hex commit id");
    }
    try {
      return (await this.resolveHeadCommit(projectRoot)) === pinned;
    } catch {
      return false;
    }
  }

  async reviewCaptureResult(payload: Record<string, unknown>, options: ReviewDispatchOptions = {}): Promise<SddRuntimeResult> {
    const projectRoot = options.verifiedReviewClone === undefined
      ? this.resolveProjectRoot(payload.projectDir)
      : this.resolveVerifiedRoot(payload.projectDir, options.verifiedReviewClone, options.reviewCloneRoot);
    const rawInput = payload.input;
    const rawInputJson = payload.inputJson;
    if (rawInput !== undefined && rawInputJson !== undefined) {
      throw new ValidationError("input and inputJson are mutually exclusive");
    }
    const { inputJson: _inputJson, ...rest } = withoutProjectDir(payload);
    let stagedInput: string | undefined;
    if (rawInput !== undefined) {
      stagedInput =
        rawInput === "-"
          ? "-"
          : stageReviewInputFile(this.requireReviewInputDir(), projectRoot, rawInput as string);
    } else if (rawInputJson !== undefined) {
      assertReviewInputJson(rawInputJson, REVIEW_INPUT_MAX_BYTES);
      stagedInput = stageReviewInputJson(this.requireReviewInputDir(), rawInputJson);
    }
    try {
      const result = await this.run(
        buildReviewArgv("reviewCaptureResult", {
          binary: this.options.binary,
          projectRoot,
          ...rest,
          ...(stagedInput !== undefined ? { input: stagedInput } : {}),
        }),
        projectRoot,
        true,
      );
      return { ...result, json: addClosureGuidance(result.json) };
    } finally {
      if (stagedInput !== undefined && stagedInput !== "-") {
        try {
          unlinkSync(stagedInput);
        } catch {
          /* best-effort cleanup */
        }
      }
    }
  }

  async reviewAcknowledgeApproved(payload: Record<string, unknown>, options: ReviewDispatchOptions = {}): Promise<SddRuntimeResult> {
    const projectRoot = options.verifiedReviewClone === undefined
      ? this.resolveProjectRoot(payload.projectDir)
      : this.resolveVerifiedRoot(payload.projectDir, options.verifiedReviewClone, options.reviewCloneRoot);
    return this.run(
      buildReviewAcknowledgeApprovedArgv({
        binary: this.options.binary,
        ...withoutProjectDir(payload),
      }),
      projectRoot,
      true,
    );
  }

  async reviewStart(payload: Record<string, unknown>, options: ReviewDispatchOptions = {}): Promise<SddRuntimeResult> {
    // Q172: the base is a REQUIRED, caller-supplied input. Validated at the entry so
    // neither the pinned-head probe, bindPinnedReviewStart (git/preflight spawn), nor
    // any consent-envelope construction can run without one. Reuses the one
    // assertReviewBaseRef validator; no new error class, code, or validator.
    assertReviewBaseRef(payload.baseRef);
    // Q162 AC3: `pinnedHead` is a BROKER-INTERNAL argument (never a reviewStart
    // wire payload key: validation.ts's allowlist does not admit it), so it is
    // removed before argv construction and converted to negotiated tree evidence.
    // Both pin fields are broker-internal: strip them before argv construction.
    const { pinnedHead, verifiedPinnedHead, ...rest } = payload;
    if (pinnedHead !== undefined && typeof pinnedHead !== "string") {
      throw new ValidationError("pinnedHead must be a commit id string");
    }
    if (verifiedPinnedHead !== undefined && typeof verifiedPinnedHead !== "string") {
      throw new ValidationError("verifiedPinnedHead must be a commit id string");
    }
    return this.runReview("reviewStart", rest, {
      ...(pinnedHead === undefined ? {} : { pinnedHead }),
      ...(verifiedPinnedHead === undefined ? {} : { verifiedPinnedHead }),
    }, options);
  }
  async reviewCaptureUnachievable(payload: Record<string, unknown>, options: ReviewDispatchOptions = {}): Promise<SddRuntimeResult> {
    return this.runReview("reviewCaptureUnachievable", payload, {}, options);
  }
  async reviewCaptureCorrectionPlan(payload: Record<string, unknown>, options: ReviewDispatchOptions = {}): Promise<SddRuntimeResult> {
    return this.runReview("reviewCaptureCorrectionPlan", payload, {}, options);
  }
  async reviewCaptureRefuter(payload: Record<string, unknown>, options: ReviewDispatchOptions = {}): Promise<SddRuntimeResult> {
    const result = await this.runReview("reviewCaptureRefuter", payload, {}, options);
    return { ...result, json: addClosureGuidance(result.json) };
  }
  async reviewCaptureValidation(payload: Record<string, unknown>, options: ReviewDispatchOptions = {}): Promise<SddRuntimeResult> {
    return this.runReview("reviewCaptureValidation", payload, {}, options);
  }
  async reviewValidate(payload: Record<string, unknown>): Promise<SddRuntimeResult> {
    return this.runReview("reviewValidate", payload);
  }
  async reviewRecover(payload: Record<string, unknown>): Promise<SddRuntimeResult> {
    return this.runReview("reviewRecover", payload);
  }

  private requireReviewInputDir(): string {
    const dir = this.options.reviewInputDir;
    if (!dir) throw new SddRuntimeError("review input staging is not configured");
    return dir;
  }

  private async run(
    argv: string[],
    projectRoot: string,
    redactOutput = false,
  ): Promise<SddRuntimeResult> {
    const result = await this.options.spawn(argv, {
      cwd: projectRoot,
      timeoutMs: STATUS_TIMEOUT_MS,
      maxOutputBytes: this.outputMaxBytes,
      env: { NO_COLOR: "1" },
    });
    if (result.timedOut) throw new SddRuntimeError("SDD runtime command timed out");
    // stdout carries provider-issued lifecycle tokens that later argv
    // positions must receive verbatim, so it is returned exactly as emitted.
    // The spawn already enforces `maxOutputBytes` (512 KiB); only
    // stderr/diagnostics are redacted and capped here. Truncation is NOT
    // rejected on this generic path: `reviewStageAtClone` (service.ts) wraps
    // its review spawn and refuses a truncated stream on the flag
    // (SPEC-POST-B2, covered by its D1 and review-clone tests), and ordinary
    // assess/status callers keep their existing semantics.
    const stdout = result.stdout;
    const stderr = redactOutput ? capAndRedact(result.stderr) : result.stderr;
    if (stdout.trim().length === 0) {
      throw new SddRuntimeError(
        `SDD runtime returned empty stdout; expected JSON${boundedStderrSuffix(stderr)}`,
      );
    }
    let json: unknown;
    try {
      json = JSON.parse(stdout);
    } catch {
      throw new SddRuntimeError(
        `SDD runtime returned non-JSON stdout${boundedStderrSuffix(stderr)}`,
      );
    }
    return { status: result.status, json, stderr };
  }

  private async runRaw(argv: string[], projectRoot: string): Promise<SddRawResult> {
    const result = await this.options.spawn(argv, {
      cwd: projectRoot,
      timeoutMs: STATUS_TIMEOUT_MS,
      maxOutputBytes: this.outputMaxBytes,
      env: { NO_COLOR: "1" },
    });
    if (result.timedOut) throw new SddRuntimeError("SDD runtime command timed out");
    const text = result.stdout;
    const trimmed = text.trim();
    let json: unknown;
    if (trimmed.length > 0) {
      try {
        json = JSON.parse(trimmed);
      } catch {
        json = undefined;
      }
    }
    return { status: result.status, text, stderr: result.stderr, json };
  }
}
const DEFAULT_REVIEW_AGENT = "opencode";
const MAX_ERROR_STDERR_BYTES = 4096;

// ---------------------------------------------------------------------------
// Host review lifecycle fixed-argv builders (provider tokens verbatim)
// ---------------------------------------------------------------------------

/** Payload key reserved for the shared untracked declaration. */
const REVIEW_UNTRACKED_KEY = "__untracked";

/** How one optional review payload field is validated and emitted. */
type ReviewFieldKind =
  | "agent"
  | "token"
  | "focus"
  | "lenses"
  | "lensesReason"
  | "baseRef"
  | "sha256"
  | "order"
  | "correctionLines"
  | "boolean"
  | "enum"
  | "reason"
  | "detail"
  | "actor"
  | "maintainerAuth"
  | "stagedInput"
  | "untracked";

interface ReviewFlagSpec {
  key: string;
  flag?: string;
  kind: ReviewFieldKind;
  values?: readonly string[];
  /** When true the value must be present and non-empty; refusal names the flag. */
  required?: boolean;
}

interface ReviewCommandSpec {
  command: readonly string[];
  needsRoot: boolean;
  emitCwd: boolean;
  untracked?: boolean;
  fields: readonly ReviewFlagSpec[];
}

/** S4-3i: the negotiated review integration contracts a pinned START may carry. */
const PINNED_START_CONTRACTS: ReadonlySet<string> = new Set(["gentle-ai.review-integration/v1", "gentle-ai.review-integration/v2"]);
/** S4-3i: the canonical review lineage shape, the same as the broker's capture lineage check (sdd-service.ts). */
const PINNED_START_LINEAGE_RE = /^review-[A-Za-z0-9]{1,64}$/;

const REVIEW_COMMANDS: Record<string, ReviewCommandSpec> = {
  reviewStart: {
    command: ["review", "start"],
    needsRoot: true,
    emitCwd: true,
    untracked: true,
    fields: [
      { key: "agent", flag: "--agent", kind: "agent" },
      { key: "contract", flag: "--contract", kind: "token" },
      { key: "target", flag: "--target", kind: "token" },
      // Provider-issued evidence, admitted by the wire schema; the pinned path re-derives it.
      { key: "targetEvidence", flag: "--target-evidence", kind: "token" },
      { key: "projection", flag: "--projection", kind: "enum", values: ["workspace", "staged"] },
      { key: "focus", flag: "--focus", kind: "enum", values: ["risk", "resilience", "readability", "reliability"] },
      { key: "lenses", flag: "--lenses", kind: "lenses" },
      { key: "lensesReason", flag: "--lenses-reason", kind: "lensesReason" },
      { key: REVIEW_UNTRACKED_KEY, kind: "untracked" },
      { key: "baseRef", flag: "--base-ref", kind: "baseRef" },
      { key: "committedOnly", flag: "--committed-only", kind: "boolean" },
      { key: "workspaceOverlay", flag: "--workspace-overlay", kind: "boolean" },
      { key: "lineage", flag: "--lineage", kind: "token" },
      { key: "consent", flag: "--consent", kind: "enum", values: ["relay", "granted", "declined"] },
      { key: "locale", flag: "--locale", kind: "enum", values: ["en", "es"] },
      { key: "policy", flag: "--policy", kind: "token" },
      { key: "trace", flag: "--trace", kind: "token" },
    ],
  },
  reviewCaptureResult: {
    command: ["review", "capture-result"],
    needsRoot: true,
    emitCwd: true,
    fields: [
      { key: "agent", flag: "--agent", kind: "agent" },
      { key: "input", flag: "--input", kind: "stagedInput" },
      { key: "lens", flag: "--lens", kind: "token" },
      { key: "order", flag: "--order", kind: "order" },
      { key: "target", flag: "--target", kind: "token" },
      { key: "lineage", flag: "--lineage", kind: "token" },
      { key: "expectedRevision", flag: "--expected-revision", kind: "sha256" },
      { key: "repositoryContext", flag: "--repository-context", kind: "token" },
      { key: "subjectHash", flag: "--subject-hash", kind: "sha256" },
      { key: "materialize", flag: "--materialize", kind: "boolean" },
      { key: "preflight", flag: "--preflight", kind: "boolean" },
    ],
  },
  reviewCaptureUnachievable: {
    command: ["review", "capture-unachievable"],
    needsRoot: true,
    emitCwd: true,
    fields: [
      { key: "target", flag: "--target", kind: "token" },
      { key: "lineage", flag: "--lineage", kind: "token" },
      { key: "expectedRevision", flag: "--expected-revision", kind: "sha256" },
      { key: "repositoryContext", flag: "--repository-context", kind: "token" },
      { key: "requestHash", flag: "--request-hash", kind: "sha256" },
      { key: "reason", flag: "--reason", kind: "reason" },
      { key: "detail", flag: "--detail", kind: "detail" },
      { key: "withdraw", flag: "--withdraw", kind: "boolean" },
    ],
  },
  reviewAcknowledgeApproved: {
    command: ["review", "acknowledge-approved"],
    needsRoot: false,
    emitCwd: false,
    fields: [
      { key: "lineage", flag: "--lineage", kind: "token", required: true },
      { key: "target", flag: "--target", kind: "token", required: true },
      { key: "expectedRevision", flag: "--expected-revision", kind: "sha256", required: true },
      { key: "token", flag: "--token", kind: "token", required: true },
    ],
  },
  reviewCaptureCorrectionPlan: {
    command: ["review", "capture-correction-plan"],
    needsRoot: true,
    emitCwd: true,
    fields: [
      { key: "target", flag: "--target", kind: "token" },
      { key: "lineage", flag: "--lineage", kind: "token" },
      { key: "expectedRevision", flag: "--expected-revision", kind: "sha256" },
      { key: "repositoryContext", flag: "--repository-context", kind: "token" },
      { key: "requestHash", flag: "--request-hash", kind: "sha256" },
      { key: "correctionLines", flag: "--correction-lines", kind: "correctionLines" },
    ],
  },
  reviewCaptureRefuter: {
    command: ["review", "capture-refuter"],
    needsRoot: true,
    emitCwd: true,
    fields: [
      { key: "agent", flag: "--agent", kind: "agent" },
      { key: "target", flag: "--target", kind: "token" },
      { key: "lineage", flag: "--lineage", kind: "token" },
      { key: "expectedRevision", flag: "--expected-revision", kind: "sha256" },
      { key: "repositoryContext", flag: "--repository-context", kind: "token" },
      { key: "materialize", flag: "--materialize", kind: "boolean" },
      { key: "execute", flag: "--execute", kind: "boolean" },
    ],
  },
  reviewCaptureValidation: {
    command: ["review", "capture-validation"],
    needsRoot: true,
    emitCwd: true,
    fields: [
      { key: "agent", flag: "--agent", kind: "agent" },
      { key: "target", flag: "--target", kind: "token" },
      { key: "lineage", flag: "--lineage", kind: "token" },
      { key: "expectedRevision", flag: "--expected-revision", kind: "sha256" },
      { key: "repositoryContext", flag: "--repository-context", kind: "token" },
      { key: "requestHash", flag: "--request-hash", kind: "sha256" },
      { key: "materialize", flag: "--materialize", kind: "boolean" },
      { key: "execute", flag: "--execute", kind: "boolean" },
    ],
  },
  reviewValidate: {
    command: ["review", "validate"],
    needsRoot: true,
    emitCwd: true,
    fields: [
      { key: "contract", flag: "--contract", kind: "token" },
      { key: "gate", flag: "--gate", kind: "enum", values: ["post-apply", "pre-commit", "pre-push", "pre-pr", "release"] },
      { key: "baseRef", flag: "--base-ref", kind: "baseRef" },
      { key: "lineage", flag: "--lineage", kind: "token" },
      { key: "policy", flag: "--policy", kind: "token" },
      { key: "prePrCiAttestation", flag: "--pre-pr-ci-attestation", kind: "token" },
      { key: "releaseConfiguration", flag: "--release-configuration", kind: "token" },
      { key: "releaseEvidenceFreshness", flag: "--release-evidence-freshness", kind: "token" },
      { key: "releaseGenerated", flag: "--release-generated", kind: "token" },
      { key: "releaseProvenance", flag: "--release-provenance", kind: "token" },
      { key: "releasePublicationBoundary", flag: "--release-publication-boundary", kind: "token" },
    ],
  },
  reviewRecover: {
    command: ["review", "recover"],
    needsRoot: true,
    emitCwd: true,
    untracked: true,
    fields: [
      { key: "actor", flag: "--actor", kind: "actor" },
      { key: "disposition", flag: "--disposition", kind: "enum", values: ["scope_changed", "invalidated", "escalated"] },
      { key: "expectedPredecessorRevision", flag: "--expected-predecessor-revision", kind: "sha256" },
      { key: "predecessorLineage", flag: "--predecessor-lineage", kind: "token" },
      { key: "successorLineage", flag: "--successor-lineage", kind: "token" },
      { key: "reason", flag: "--reason", kind: "reason" },
      { key: "maintainerAuthorization", flag: "--maintainer-authorization", kind: "maintainerAuth" },
      { key: "baseRef", flag: "--base-ref", kind: "baseRef" },
      { key: "committedOnly", flag: "--committed-only", kind: "boolean" },
      { key: "workspaceOverlay", flag: "--workspace-overlay", kind: "boolean" },
      { key: "releaseScope", flag: "--release-scope", kind: "boolean" },
      { key: "projection", flag: "--projection", kind: "enum", values: ["workspace", "staged"] },
      { key: REVIEW_UNTRACKED_KEY, kind: "untracked" },
      { key: "focus", flag: "--focus", kind: "focus" },
      { key: "policy", flag: "--policy", kind: "token" },
    ],
  },
};

/** The staged argv value: literal `-` or a broker-private absolute path. */
function assertStagedReviewInput(value: unknown): asserts value is string {
  if (value === "-") return;
  if (typeof value !== "string" || value.length === 0 || !isAbsolute(value)) {
    throw new ValidationError("input must be '-' or a broker-staged absolute path");
  }
  assertMaxBytes(value, 4096, "input");
  assertNoControlChars(value, "input");
  if (value.startsWith("-")) {
    throw new ValidationError("input must not start with '-'");
  }
}

/** Validate and emit one optional review field, preserving its exact bytes. */
function applyReviewField(argv: string[], field: ReviewFlagSpec, value: unknown): void {
  switch (field.kind) {
    case "agent":
      assertReviewRuntimeAgent(value);
      argv.push(field.flag!, value as string);
      return;
    case "token":
      assertReviewToken(value, field.key);
      argv.push(field.flag!, value as string);
      return;
    case "focus":
      assertReviewToken(value, field.key, REVIEW_FOCUS_MAX_BYTES);
      argv.push(field.flag!, value as string);
      return;
    case "lenses":
    case "lensesReason":
      // Validated together in buildReviewArgv (they depend on each other and on focus); emitted verbatim here.
      argv.push(field.flag!, value as string);
      return;
    case "baseRef":
      assertReviewBaseRef(value);
      argv.push(field.flag!, value as string);
      return;
    case "sha256":
      assertReviewSha256(value, field.key);
      argv.push(field.flag!, value as string);
      return;
    case "order":
      assertReviewOrder(value);
      argv.push(field.flag!, String(value));
      return;
    case "correctionLines":
      assertReviewCorrectionLines(value);
      argv.push(field.flag!, String(value));
      return;
    case "boolean":
      assertOptionalBoolean(value, field.key);
      if (value === true) argv.push(field.flag!);
      return;
    case "enum":
      if (field.values === undefined || !field.values.includes(value as string)) {
        throw new ValidationError(`${field.key} must be one of: ${(field.values ?? []).join(", ")}`);
      }
      argv.push(field.flag!, value as string);
      return;
    case "reason":
      assertEvidenceText(value, field.key, 4096);
      argv.push(field.flag!, value as string);
      return;
    case "detail":
      assertEvidenceText(value, field.key, 16384);
      argv.push(field.flag!, value as string);
      return;
    case "actor":
      assertEvidenceText(value, field.key, 128);
      argv.push(field.flag!, value as string);
      return;
    case "maintainerAuth":
      assertMaintainerAuthorization(value);
      argv.push(field.flag!, value as string);
      return;
    case "stagedInput":
      assertStagedReviewInput(value);
      argv.push(field.flag!, value as string);
      return;
    default:
      throw new ValidationError("unknown review field kind");
  }
}

/** Shared untracked-declaration input for review commands. */
interface UntrackedDeclarationInput {
  projectRoot: string;
  untrackedScope?: "exclude" | "select";
  expectedUntrackedInventory?: string;
  intendedUntracked?: string[];
}

/**
 * Append the untracked declaration flags. `untrackedScope` and
 * `expectedUntrackedInventory` must be supplied together; `select` requires at
 * least one repo-relative `intendedUntracked` path, and `exclude` forbids them.
 */
function appendUntrackedDeclaration(argv: string[], input: UntrackedDeclarationInput, options: { unique?: boolean } = {}): void {
  const { untrackedScope, expectedUntrackedInventory, intendedUntracked } = input;
  if (untrackedScope === undefined) {
    if (expectedUntrackedInventory !== undefined) {
      throw new ValidationError("expectedUntrackedInventory requires untrackedScope");
    }
    if (intendedUntracked !== undefined) {
      throw new ValidationError("intendedUntracked requires untrackedScope 'select'");
    }
    return;
  }
  assertUntrackedScope(untrackedScope);
  assertExpectedUntrackedInventory(expectedUntrackedInventory);
  argv.push("--untracked-scope", untrackedScope);
  argv.push("--expected-untracked-inventory", expectedUntrackedInventory);
  if (untrackedScope === "exclude") {
    if (intendedUntracked !== undefined) {
      throw new ValidationError("untrackedScope 'exclude' must not carry intendedUntracked");
    }
    return;
  }
  if (options.unique) {
    assertReviewIntendedUntracked(intendedUntracked);
  } else {
    assertIntendedUntracked(intendedUntracked);
  }
  if (intendedUntracked.length === 0) {
    throw new ValidationError("untrackedScope 'select' requires at least one intendedUntracked path");
  }
  for (const path of intendedUntracked) {
    resolveProjectRelativePath(input.projectRoot, path, "intendedUntracked path");
    argv.push("--intended-untracked", path);
  }
}

/** Build one review argv from the frozen command spec; never reconstruct tokens. */
function buildReviewArgv(operation: string, input: Record<string, unknown>): string[] {
  const spec = REVIEW_COMMANDS[operation];
  if (!spec) throw new ValidationError(`unknown review operation: ${operation}`);
  const allowedKeys = ["binary"];
  for (const field of spec.fields) {
    if (field.key !== REVIEW_UNTRACKED_KEY) allowedKeys.push(field.key);
  }
  if (spec.needsRoot) allowedKeys.push("projectRoot");
  if (spec.untracked) {
    allowedKeys.push("untrackedScope", "expectedUntrackedInventory", "intendedUntracked");
  }
  assertRecord(input, `${operation} input`);
  assertExactKeys(input, allowedKeys);
  assertBinary(input.binary);
  if (operation === "reviewStart") {
    // Q172: the exported argv builder must refuse an omitted base too, so no caller
    // path can reach the provider without naming its explicit base.
    assertReviewBaseRef(input.baseRef);
    assertReviewLensSelection(input.lenses, input.lensesReason, input.focus);
  }
  const argv = [input.binary as string, ...spec.command];
  if (spec.needsRoot) {
    assertProjectRootInput(input.projectRoot);
    if (spec.emitCwd) argv.push("--cwd", input.projectRoot as string);
  }
  for (const field of spec.fields) {
    if (field.key === REVIEW_UNTRACKED_KEY) {
      appendUntrackedDeclaration(
        argv,
        {
          projectRoot: input.projectRoot as string,
          untrackedScope: input.untrackedScope as "exclude" | "select" | undefined,
          expectedUntrackedInventory: input.expectedUntrackedInventory as string | undefined,
          intendedUntracked: input.intendedUntracked as string[] | undefined,
        },
        { unique: true },
      );
      continue;
    }
    const value = input[field.key];
    if (value === undefined) {
      if (field.required) throw new ValidationError(`${field.flag} is required`);
      continue;
    }
    if (field.required && value === "") {
      throw new ValidationError(`${field.flag} is required`);
    }
    applyReviewField(argv, field, value);
  }
  return argv;
}

/** Drop the caller-facing `projectDir`, which the executor resolves separately. */
function withoutProjectDir(payload: Record<string, unknown>): Record<string, unknown> {
  const { projectDir: _projectDir, ...rest } = payload;
  return rest;
}

export function buildReviewStartArgv(input: Record<string, unknown>): string[] {
  return buildReviewArgv("reviewStart", input);
}
export function buildReviewCaptureResultArgv(input: Record<string, unknown>): string[] {
  return buildReviewArgv("reviewCaptureResult", input);
}
export function buildReviewCaptureUnachievableArgv(input: Record<string, unknown>): string[] {
  return buildReviewArgv("reviewCaptureUnachievable", input);
}
export function buildReviewAcknowledgeApprovedArgv(input: Record<string, unknown>): string[] {
  return buildReviewArgv("reviewAcknowledgeApproved", input);
}
export function buildReviewCaptureCorrectionPlanArgv(input: Record<string, unknown>): string[] {
  return buildReviewArgv("reviewCaptureCorrectionPlan", input);
}
export function buildReviewCaptureRefuterArgv(input: Record<string, unknown>): string[] {
  return buildReviewArgv("reviewCaptureRefuter", input);
}
export function buildReviewCaptureValidationArgv(input: Record<string, unknown>): string[] {
  return buildReviewArgv("reviewCaptureValidation", input);
}
export function buildReviewValidateArgv(input: Record<string, unknown>): string[] {
  return buildReviewArgv("reviewValidate", input);
}
export function buildReviewRecoverArgv(input: Record<string, unknown>): string[] {
  return buildReviewArgv("reviewRecover", input);
}

/** Broker-private directory name for staged review-capture inputs. */
export const REVIEW_INPUT_DIR_NAME = "review-input";
/** Hard cap for a staged review-capture input snapshot. */
export const REVIEW_INPUT_MAX_BYTES = 512 * 1024;

/** Remove every leftover staged review-input snapshot in a broker-private dir. */
export function cleanupStaleReviewInputs(dir: string): number {
  let removed = 0;
  try {
    for (const entry of readdirSync(dir)) {
      try {
        unlinkSync(join(dir, entry));
        removed += 1;
      } catch {
        /* best-effort */
      }
    }
  } catch {
    /* directory absent: nothing to clean */
  }
  return removed;
}

/**
 * Snapshot one validated regular project file into a private, immutable 0600
 * copy OUTSIDE the project tree (a sibling of the broker state).
 */
function stageReviewInputFile(inputDir: string, projectRoot: string, relative: string): string {
  const resolved = resolveProjectRelativePath(projectRoot, relative, "input");
  // The lexical resolver above only checks the pathname; a symlink inside the
  // project can still resolve outside it, so canonicalize and re-check
  // containment before any stat or read follows the link.
  let realRoot: string;
  let real: string;
  try {
    realRoot = realpathSync(projectRoot);
    real = realpathSync(resolved);
  } catch {
    throw new ValidationError("review input does not resolve to a file on the host");
  }
  if (!isWithin(realRoot, real)) {
    throw new ValidationError("review input escapes the approved project root");
  }
  let stat;
  try {
    stat = statSync(real);
  } catch {
    throw new ValidationError("review input does not resolve to a file on the host");
  }
  if (!stat.isFile()) {
    throw new ValidationError("review input must be a regular file");
  }
  if (stat.size > REVIEW_INPUT_MAX_BYTES) {
    throw new ValidationError(`review input exceeds ${REVIEW_INPUT_MAX_BYTES} bytes`);
  }
  return writeStagedReviewInput(inputDir, readFileSync(real));
}

/**
 * Stage an inline review-capture body (`inputJson`) as the same private 0600
 * snapshot used for file inputs, so no repository temp file is ever written.
 */
function stageReviewInputJson(inputDir: string, body: string): string {
  return writeStagedReviewInput(inputDir, Buffer.from(body, "utf8"));
}

/** Write bytes to a fresh private `${inputDir}/<random>.input` snapshot. */
function writeStagedReviewInput(inputDir: string, bytes: Buffer): string {
  mkdirSync(inputDir, { recursive: true, mode: 0o700 });
  for (;;) {
    const candidate = join(inputDir, `${randomBytes(16).toString("hex")}.input`);
    let fd: number;
    try {
      fd = openSync(candidate, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    try {
      writeSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return candidate;
  }
}
