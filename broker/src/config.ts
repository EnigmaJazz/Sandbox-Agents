/**
 * Broker policy — the TRUSTED configuration (SYSTEM_PROMPT.md §7, §21, §22).
 *
 * This file is part of the S17 protected set: agent execution must never
 * silently modify broker policy. Changes require manual review.
 *
 * Gate 1: values below are conservative DEFAULTS derived from the discovery
 * report. They are not authoritative until the manual gates pass (see
 * docs/manual-verification.md). No secrets live here.
 */
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { resolveBrokerStateDir, registerOwnerCredentialAgentRoots } from "./owner-auth.ts";
import { reviewCloneRoot } from "./review-clone.ts";
import { isWorktreeProjectID, PROJECT_ID_RE } from "./validation.ts";
import {
  DEFAULT_REVIEW_RUN_CAPS,
  DEFAULT_REVIEW_RUN_MAX_RUNS,
  DEFAULT_REVIEW_RUN_TTL_MS,
  REVIEW_HELPER_SHA256_RE,
} from "./review-run.ts";

/**
 * Named configuration-parse refusal: a present-but-invalid value aborts startup
 * instead of silently falling back to a different behaviour than the operator
 * asked for.
 */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export const BROKER_VERSION = 1;

export interface ProjectConfig {
  id: string;
  /** Canonical path of the project root on the host. */
  path: string;
}

export interface ResourceConfig {
  /** Reserve at least this fraction of CPU for the host (§22). */
  reserveCpuFraction: number;
  /** Reserve at least this fraction of RAM for the host (§22). */
  reserveMemFraction: number;
  /** Never consume the final N bytes of host RAM (§22). */
  reserveMemBytes: number;
  /** Per-worker vCPU (§21: start 2, cap 4). */
  perWorkerCpu: number;
  /** Per-worker memory bytes (§21: start 2 GiB, cap 4 GiB). */
  perWorkerMemBytes: number;
  maxPerWorkerCpu: number;
  maxPerWorkerMemBytes: number;
  /** Aggregate pool caps (§22). */
  maxWorkers: number;
  maxAggregateCpu: number;
  maxAggregateMemBytes: number;
  /**
   * Fully-visible review line limit for source-code `sandbox_copy_out` targets
   * (see copy-review.ts). It is NOT a cap on what an apply may carry: an apply
   * of any size proceeds as long as the complete B->C diff is written to the
   * plain apply-preview artifact. The in-prompt apply preview text is capped
   * separately by APPLY_PREVIEW_MAX_LINES (service.ts); this value bounds the
   * copy-out review surface, not the apply.
   */
  maxApplyDiffLines: number;
  execTimeoutMsDefault: number;
  execTimeoutMsMax: number;
  contentMaxBytes: number;
  patchMaxBytes: number;
  outputMaxBytes: number;
  argvItemMaxBytes: number;
  argvMaxItems: number;
  argvTotalMaxBytes: number;
  pathMaxBytes: number;
  grepQueryMaxBytes: number;
  logLinesMax: number;
  /** Env keys allowed into worker exec (S8/S9: never credentials). */
  envAllowedKeys: string[];
  /** Guest user for worker commands (S11: non-root denies /dev/kvm — Gate 3). */
  workerUser: string;
}

export interface HostReadToolConfig {
  enabled: boolean;
  binary: string;
}

export interface HostReadConfig {
  systemSummary: HostReadToolConfig;
  memory: HostReadToolConfig;
  diskUsage: HostReadToolConfig;
  networkListeners: HostReadToolConfig;
  processList: HostReadToolConfig;
  serviceStatus: HostReadToolConfig;
  serviceLogs: HostReadToolConfig;
  tailscaleStatus: HostReadToolConfig;
  dockerList: HostReadToolConfig;
  dockerLogs: HostReadToolConfig;
  applyPreview: HostReadToolConfig;
}

export interface TestRunnerConfig {
  id: string;
  language: string;
  argv: string[];
  cwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
  /** Q202: project ids, or id prefixes that end in "~*". A runner without the field applies to all projects. */
  projects?: string[];
}

/** Q202: the runners of one project. "a~*" matches each id that starts with "a~". */
export function runnersForProject(runners: readonly TestRunnerConfig[], projectID: string): TestRunnerConfig[] {
  return runners.filter((runner) =>
    runner.projects === undefined ||
    runner.projects.some((entry) => (entry.endsWith("~*") ? projectID.startsWith(entry.slice(0, -1)) : projectID === entry)));
}

/** Q202 S1: an exact project id, or the prefix of one followed by "~*". */
function isRunnerProjectEntry(entry: unknown): boolean {
  if (typeof entry !== "string") return false;
  if (!entry.endsWith("~*")) return PROJECT_ID_RE.test(entry) || isWorktreeProjectID(entry);
  const stem = entry.slice(0, -2);
  // A two-segment stem is valid when one more segment makes it a worktree id.
  return PROJECT_ID_RE.test(stem) || isWorktreeProjectID(`${stem}~x`);
}

export interface SddRuntimeConfig {
  /** Trusted host executable; never supplied by a request payload. */
  binary: string;
  outputMaxBytes: number;
  /**
   * Whether the five legacy SDD operations may run (legacy-sdd.ts). main.ts
   * resolves it at startup from BROKER_LEGACY_SDD and the installed gentle-ai
   * version; the default is false so any other construction fails closed.
   */
  legacySddEnabled: boolean;
}

/**
 * Q195 S9/S11: broker-only inputs to the Tier 4 Codex brief builder. There is
 * no waitMs: the receipt route (S17) never waits for the Codex verdict.
 */
export interface CodexReviewConfig {
  /**
   * Role-contract path. A leading "~/" is expanded to the home directory when
   * the brief module reads the file; the config stores the literal value.
   */
  roleContractPath: string;
  /** Model used only to form effort flags; never supplied by a tool caller. */
  codexModel: string;
}

// ---------------------------------------------------------------------------
// Role model configuration (role-model R4, delegation-roles R5)
// ---------------------------------------------------------------------------

export type RoleModelEntry = [] | [string, string];

export interface RoleModelsConfig {
  general: RoleModelEntry;
  researcher: RoleModelEntry;
  worker: RoleModelEntry;
  advisor: RoleModelEntry;
  solver: RoleModelEntry;
  challenger: RoleModelEntry;
  judge: RoleModelEntry;
  fresh_eyes: RoleModelEntry;
}

export interface BrokerConfig {
  socketPath: string;
  stateDir: string;
  /** OpenChamber `settings.json`, read for the owner consent guard (openchamber-mode.ts). Empty: no check. */
  openChamberSettingsPath: string;
  /**
   * Broker-private review-run store root (review-run-foundation U1b-1).
   * Defaults to <stateDir>/review-runs, a directory the confined OpenCode
   * profile does NOT grant; see docs/review-run-store.md for the probe that
   * establishes confinement (the broker does not assert it).
   */
  reviewRunRoot: string;
  /**
   * Canonical prefixes a review-run store root must not sit under (mirrors the
   * profile's agent-writable entries); the effective $TMPDIR is always refused
   * independently of this list.
   */
  reviewRunDeniedPrefixes: string[];
  /** Whole-run byte cap; enforced before publication, never truncates. */
  reviewRunMaxBytes: number;
  /** Single-artifact byte cap; exactly-at-cap is accepted. */
  reviewRunMaxFileBytes: number;
  /** Maximum review runs per owning session. */
  reviewRunMaxPerSession: number;
  /**
   * Global review-run bound across every session (distinct from the
   * per-session quota); oldest pruned first, never an open (`publishing`) run.
   */
  reviewRunMaxRuns: number;
  /** Review-run retention TTL in ms; a run older than this is expired. */
  reviewRunTtlMs: number;
  /**
   * Pinned review-helper path (T7). Null means the helper is not pinned; the
   * broker then refuses every helper run rather than resolving any fallback.
   */
  reviewHelperPath: string | null;
  /**
   * Pinned review-helper sha256, lowercase hex (T7). Null means unpinned; a
   * non-null value must match REVIEW_HELPER_SHA256_RE at parse.
   */
  reviewHelperSha256: string | null;
  /** Absolute interpreter path for the pinned, non-executable review helper. */
  reviewHelperInterpreter: string | null;
  /** Optional JSONL log file; defaults to stdout (§26). */
  logPath?: string;
  msbBinary: string;
  /** Single trusted image; the LLM can never choose the image (§11, §21). */
  workerImage: string;
  /**
   * Optional prepared worker root disk (ext4 with git + 0777 /work, Gate 5).
   * When set, createWorker uses `--root-disk <disk>:format=raw,fstype=ext4`
   * instead of `--mkdir /work` (patches conflict with a managed root disk).
   */
  workerRootDisk?: string;
  workerNamePrefix: string;
  projects: ProjectConfig[];
  /** S6: explicit external read roots. Never grant whole-home access. */
  approvedExternalReadRoots: string[];
  /** Explicit absolute host FILE targets sandbox_copy_out/in may use (S15). */
  externalCopyTargets: string[];
  /** Agents permitted to author task plan documents. */
  planWriterAgents: string[];
  /** Agents permitted to author mini plan documents, in addition to planWriterAgents. */
  planMiniWriterAgents: string[];
  /** Agents bound to the stage-review role (staging-chain.ts): read-only stage queries, no worker, no mutation. */
  stageReviewAgents: string[];
  /** D22: trusted non-LLM identities that may call gateVerdictAuto (the trust root for the Jev probabilities). Empty = denied for all. */
  gateRouterAgents: string[];
  /** S7 + S17 protected paths (glob patterns, applied to canonical paths). */
  protectedPaths: string[];
  /** S17: security components agents must never modify. */
  protectedSecurityFiles: string[];
  /** Optional apply-time protection for planner-owned ODD roots; defaults off. */
  planRootProtection: boolean;
  /**
   * Registered project ids that get an external-advisor socket
   * (advisor-socket.ts). Empty means no advisor listener at all.
   */
  advisorProjects: string[];
  /**
   * Idle reaper (Feature 1): sweep interval in ms. Every interval, workers
   * whose records are untouched for reapIdleMs are released.
   */
  reapIntervalMs: number;
  /**
   * Idle reaper (Feature 1): release a worker whose record has been untouched
   * for this long (ms). RESULT_READY keeps its state (result is host-side);
   * SANDBOX_ACTIVE closes as FAILED_CLOSED "idle reaped".
   */
  reapIdleMs: number;
  /**
   * State-dir artifact GC: a bundle or temp index for a terminal/orphan
   * session is removed only after this grace period (ms), so a just-finished
   * session still has its transport artifact during apply. Default 1h.
   */
  artifactGraceMs: number;
  /**
   * Disconnect reap (Feature 2b): if a client disconnects while its session
   * is SANDBOX_ACTIVE with no result and idle past this threshold, the
   * broker releases the worker and closes the session as FAILED_CLOSED.
   * The 1h reapIdleMs remains as safety net for leaks without disconnect.
   */
  disconnectReapMs: number;
  /**
   * Pool queue (Feature 2): how long a pool-exhausted ensureWorker parks for
   * a freed slot before failing with queued_timed_out (ms).
   */
  queueTimeoutMs: number;
  /**
   * Pool queue (Feature 2): maximum parked requests; beyond this, ensureWorker
   * fails immediately with "queue full" instead of parking unboundedly.
   */
  queueMaxLength: number;
  /**
   * Orchestrator sessions that must never enter a sandbox (orchestrator-readonly R2).
   * The broker refuses ensureWorker for these trusted agent identities before any
   * touch/admission side effect.
   */
  readOnlyAgents: string[];
  /** Rethrow unexpected request-processing failures after server-side logging. */
  failLoudUnexpectedErrors: boolean;
  /**
   * Per-role model selection (role-model R4). Changing any entry affects only
   * that role's model — authorization outcomes are unchanged (policy independence).
   */
  roleModels: RoleModelsConfig;
  resource: ResourceConfig;
  hostRead: HostReadConfig;
  sddRuntime: SddRuntimeConfig;
  /** Q195 S9/S11: role contract and model for the Codex brief builder. */
  codexReview: CodexReviewConfig;
  testRunners: TestRunnerConfig[];
  /** Repo-relative paths a stage's test evidence may rely on although git ignores them (e.g. node_modules). Any other ignored file in /work writes no evidence. */
  evidenceIgnoredAllow: string[];
  network: { mode: "deny-by-default"; note: string };
}

export type BrokerConfigOverrides = Omit<
  Partial<BrokerConfig>,
  "resource" | "sddRuntime" | "roleModels" | "codexReview"
> & {
  resource?: Partial<ResourceConfig>;
  sddRuntime?: Partial<SddRuntimeConfig>;
  roleModels?: Partial<RoleModelsConfig>;
  codexReview?: Partial<CodexReviewConfig>;
};

/** S7: sensitive host paths always denied to model/tool access. */
export const DEFAULT_PROTECTED_PATHS: string[] = [
  "**/.ssh/**",
  "**/.gnupg/**",
  "**/.aws/**",
  "**/.kube/**",
  "**/.config/gcloud/**",
  "**/.docker/**",
  "**/.local/share/opencode/auth.json",
  "**/.local/share/opencode/auth.json.*",
  "**/.config/gh/hosts.yml",
  "**/.git-credentials",
  "**/.netrc",
  "**/.env*",
  "**/.secret*/**",
  "**/.credential*/**",
  "**/*.key",
  "**/*.pem",
  "**/*.p12",
  "**/*.pfx",
];

/**
 * S17: paths inside this repository that define the security boundary itself.
 * A result that touches any of these is rejected at apply time without review.
 */
export const DEFAULT_PROTECTED_SECURITY_FILES: string[] = [
  "broker/src/**",
  "broker/package.json",
  "broker/tsconfig.json",
  "nono/profile/**",
  "opencode/plugins/**",
  "opencode/plugins-v2/**",
  "opencode/tui-plugins/**",
  "opencode/config-fragments/**",
  "systemd-user/**",
  "scripts/**",
  "tests/security/**",
  "tests/acceptance/**",
  "docs/threat-model.md",
];

/** Orchestrator read-only agents (orchestrator-readonly R2). */
export const DEFAULT_READ_ONLY_AGENTS: string[] = [
  "gentle-orchestrator",
  "pm-odd",
  "pm-systematic",
  "pm-sdd",
  "pm-odd-astra",
  "pm-systematic-astra",
];

/**
 * Q195 S9/S11 defaults. No waitMs: the receipt route (S17) returns the launch
 * receipt and never waits for the verdict.
 */
export const DEFAULT_CODEX_REVIEW_CONFIG: CodexReviewConfig = {
  roleContractPath: "~/ai-workspace/workflow_optimisation-main/roles/tier-4.md",
  codexModel: "gpt-6.2-sol",
};

/** Role-model defaults per capability-model §6 (model-policy independence). */
export const DEFAULT_ROLE_MODELS: RoleModelsConfig = {
  general: [],
  researcher: ["openai/gpt-5.6-luna", "low"],
  worker: ["kinver/professional", ""],
  advisor: ["openai/gpt-5.6-sol", "high"],
  solver: ["opencode-go/deepseek-v4-flash", ""],
  challenger: ["opencode-go/glm-5.2", "high"],
  judge: ["opencode-go/qwen3.7-plus", "high"],
  fresh_eyes: ["opencode-go/kimi-k2.7-code", ""],
};

/** Default project allowlist (id -> canonical path). Gate 1 placeholder. */
export const DEFAULT_PROJECTS: ProjectConfig[] = [
  // { id: "example", path: "/home/james/example" },
];

/** Default external read roots (S6). Gate 1 placeholder — never whole-home. */
export const DEFAULT_APPROVED_EXTERNAL_READ_ROOTS: string[] = [
  // "/home/james/reference",
];

/** Default external copy targets — empty; filled via BROKER_EXTERNAL_COPY_TARGETS. */
export const DEFAULT_EXTERNAL_COPY_TARGETS: string[] = [];

/** Fixed executables discovered on this host (discovery report §2, §5). */
export const DEFAULT_HOST_READ_CONFIG: HostReadConfig = {
  systemSummary: { enabled: true, binary: "/usr/bin/uname" },
  memory: { enabled: true, binary: "/usr/bin/free" },
  diskUsage: { enabled: true, binary: "/usr/bin/df" },
  networkListeners: { enabled: true, binary: "/usr/bin/ss" },
  processList: { enabled: true, binary: "/usr/bin/ps" },
  serviceStatus: { enabled: true, binary: "/usr/bin/systemctl" },
  serviceLogs: { enabled: true, binary: "/usr/bin/journalctl" },
  tailscaleStatus: { enabled: true, binary: "/usr/bin/tailscale" },
  dockerList: { enabled: false, binary: "/usr/bin/docker" },
  dockerLogs: { enabled: false, binary: "/usr/bin/docker" },
  applyPreview: { enabled: true, binary: "/bin/cat" },
};

const GiB = 1024 * 1024 * 1024;

/**
 * Fail-closed env parsing for positive-integer knobs: an unset/empty var uses
 * the default; a present but invalid value aborts startup (never a silent
 * fallback to a different behavior than the operator asked for).
 */
function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`invalid ${name}: ${raw} (must be a positive integer)`);
  }
  return parsed;
}

/**
 * Read an optional string env knob: unset or empty yields null (the fail-closed
 * "not configured" state), never an empty-string value.
 */
function parseTestRunners(raw: string | undefined): TestRunnerConfig[] {
  if (raw === undefined || raw === "") return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new ConfigError("invalid BROKER_TEST_RUNNERS: expected a JSON array");
  }
  if (!Array.isArray(value)) throw new ConfigError("invalid BROKER_TEST_RUNNERS: expected a JSON array");
  const ids = new Set<string>();
  return value.map((entry, index) => {
    const fail = (field: string): never => { throw new ConfigError(`invalid BROKER_TEST_RUNNERS[${index}].${field}`); };
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) fail("entry");
    const runner = entry as Record<string, unknown>;
    if (typeof runner.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(runner.id)) fail("id");
    if (ids.has(runner.id)) throw new ConfigError(`invalid BROKER_TEST_RUNNERS: duplicate id '${runner.id}'`);
    ids.add(runner.id);
    if (typeof runner.language !== "string" || runner.language.length === 0) fail("language");
    if (!Array.isArray(runner.argv) || runner.argv.length === 0 || runner.argv.some((arg) => typeof arg !== "string" || Buffer.byteLength(arg, "utf8") > 4096)) fail("argv");
    if (!isAbsolute(runner.argv[0] as string)) fail("argv[0] must be absolute");
    if (typeof runner.cwd !== "string" || runner.cwd.length === 0 || (runner.cwd !== "." && (runner.cwd.startsWith("/") || runner.cwd.split(/[\\/]/).includes("..")))) fail("cwd");
    if (!Number.isInteger(runner.timeoutMs) || (runner.timeoutMs as number) < 1000 || (runner.timeoutMs as number) > 600000) fail("timeoutMs");
    if (!Number.isInteger(runner.maxOutputBytes) || (runner.maxOutputBytes as number) < 1024 || (runner.maxOutputBytes as number) > 4194304) fail("maxOutputBytes");
    const projects = runner.projects as unknown[] | undefined;
    if (projects !== undefined && (!Array.isArray(projects) || projects.length === 0 || projects.length > 32 || !projects.every(isRunnerProjectEntry) || new Set(projects).size !== projects.length)) fail("projects");
    return { id: runner.id, language: runner.language, argv: [...runner.argv] as string[], cwd: runner.cwd, timeoutMs: runner.timeoutMs as number, maxOutputBytes: runner.maxOutputBytes as number, ...(projects === undefined ? {} : { projects: [...projects] as string[] }) };
  });
}

/** Literal repo-relative paths (no globs, no traversal); unset = ["node_modules"], "[]" = none. */
function parseEvidenceIgnoredAllow(raw: string | undefined): string[] {
  if (raw === undefined || raw === "") return ["node_modules"];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new ConfigError("invalid BROKER_EVIDENCE_IGNORED_ALLOW: expected a JSON array");
  }
  if (!Array.isArray(value)) throw new ConfigError("invalid BROKER_EVIDENCE_IGNORED_ALLOW: expected a JSON array");
  return value.map((entry, index) => {
    if (typeof entry !== "string" || !/^[A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@-]+)*$/.test(entry) || entry.split("/").some((part) => part === "." || part === "..")) {
      throw new ConfigError(`invalid BROKER_EVIDENCE_IGNORED_ALLOW[${index}]: a literal repo-relative path`);
    }
    return entry;
  });
}

function optionalStringEnv(name: string): string | null {
  const raw = process.env[name];
  return raw === undefined || raw === "" ? null : raw;
}

/** A comma-separated agent-name list: trimmed, empty entries dropped, duplicates removed, first-seen order kept. */
function agentNamesEnv(name: string, fallback: string): string[] {
  return [...new Set((process.env[name] ?? fallback).split(",").map((agent) => agent.trim()).filter(Boolean))];
}

export function defaultConfig(
  overrides: BrokerConfigOverrides = {},
): BrokerConfig {
  const runtimeDir =
    process.env.XDG_RUNTIME_DIR && process.env.XDG_RUNTIME_DIR.length > 0
      ? process.env.XDG_RUNTIME_DIR
      : tmpdir();
  const stateDir = resolveBrokerStateDir();
  const cfg: BrokerConfig = {
    socketPath: join(runtimeDir, "opencode-sandbox-broker.sock"),
    stateDir,
    // A test never reads the settings of the owner; a test of the guard sets the path.
    openChamberSettingsPath:
      process.env.BROKER_OPENCHAMBER_SETTINGS ??
      (process.env.NODE_ENV === "test" ? "" : join(homedir(), ".config/openchamber/settings.json")),
    reviewRunRoot: resolve(
      process.env.BROKER_REVIEW_RUN_ROOT ?? join(stateDir, "review-runs"),
    ),
    reviewRunDeniedPrefixes: [],
    reviewRunMaxBytes: positiveIntEnv(
      "BROKER_REVIEW_RUN_MAX_BYTES",
      DEFAULT_REVIEW_RUN_CAPS.maxBytes,
    ),
    reviewRunMaxFileBytes: positiveIntEnv(
      "BROKER_REVIEW_RUN_MAX_FILE_BYTES",
      DEFAULT_REVIEW_RUN_CAPS.maxFileBytes,
    ),
    reviewRunMaxPerSession: positiveIntEnv(
      "BROKER_REVIEW_RUN_MAX_PER_SESSION",
      DEFAULT_REVIEW_RUN_CAPS.maxPerSession,
    ),
    reviewRunMaxRuns: positiveIntEnv(
      "BROKER_REVIEW_RUN_MAX_RUNS",
      DEFAULT_REVIEW_RUN_MAX_RUNS,
    ),
    reviewRunTtlMs: positiveIntEnv(
      "BROKER_REVIEW_RUN_TTL_MS",
      DEFAULT_REVIEW_RUN_TTL_MS,
    ),
    reviewHelperPath: optionalStringEnv("BROKER_REVIEW_HELPER_PATH"),
    reviewHelperSha256: optionalStringEnv("BROKER_REVIEW_HELPER_SHA256"),
    reviewHelperInterpreter: optionalStringEnv("BROKER_REVIEW_HELPER_INTERPRETER"),
    logPath: process.env.BROKER_LOG_FILE,
    msbBinary: process.env.MSB_BINARY ?? "/home/james/.local/bin/msb",
    workerImage: process.env.MSB_WORKER_IMAGE ?? "debian",
    workerRootDisk: process.env.BROKER_WORKER_ROOT_DISK || undefined,
    workerNamePrefix: "oc-sandbox",
    projects: DEFAULT_PROJECTS,
    testRunners: parseTestRunners(process.env.BROKER_TEST_RUNNERS),
    evidenceIgnoredAllow: parseEvidenceIgnoredAllow(process.env.BROKER_EVIDENCE_IGNORED_ALLOW),
    approvedExternalReadRoots: DEFAULT_APPROVED_EXTERNAL_READ_ROOTS,
    externalCopyTargets: DEFAULT_EXTERNAL_COPY_TARGETS,
    protectedPaths: DEFAULT_PROTECTED_PATHS,
    protectedSecurityFiles: DEFAULT_PROTECTED_SECURITY_FILES,
    planRootProtection: ["1", "true"].includes(
      (process.env.BROKER_PLAN_ROOT_PROTECTION ?? "").toLowerCase(),
    ),
    planWriterAgents: (process.env.BROKER_PLAN_WRITER_AGENTS ?? "planner").split(",").map((agent) => agent.trim()).filter(Boolean),
    planMiniWriterAgents: (process.env.BROKER_PLAN_MINI_WRITER_AGENTS ?? "pm-odd,pm-systematic").split(",").map((agent) => agent.trim()).filter(Boolean),
    stageReviewAgents: agentNamesEnv("BROKER_STAGE_REVIEW_AGENTS", "stage-review"),
    gateRouterAgents: agentNamesEnv("BROKER_GATE_ROUTER_AGENTS", ""),
    advisorProjects: [],
    reapIntervalMs: positiveIntEnv("BROKER_REAP_INTERVAL_MS", 60_000),
    reapIdleMs: positiveIntEnv("BROKER_REAP_IDLE_MS", 3_600_000),
    artifactGraceMs: positiveIntEnv("BROKER_ARTIFACT_GRACE_MS", 3_600_000),
    disconnectReapMs: positiveIntEnv("BROKER_DISCONNECT_REAP_MS", 30_000),
    queueTimeoutMs: positiveIntEnv("BROKER_QUEUE_TIMEOUT_MS", 600_000),
    queueMaxLength: positiveIntEnv("BROKER_QUEUE_MAX_LENGTH", 32),
    readOnlyAgents: [...DEFAULT_READ_ONLY_AGENTS],
    failLoudUnexpectedErrors: process.env.NODE_ENV === "test",
    roleModels: { ...DEFAULT_ROLE_MODELS },
    resource: {
      reserveCpuFraction: 0.25,
      reserveMemFraction: 0.25,
      reserveMemBytes: 4 * GiB,
      perWorkerCpu: 2,
      perWorkerMemBytes: 2 * GiB,
      maxPerWorkerCpu: 4,
      maxPerWorkerMemBytes: 4 * GiB,
      // Operator-settable (T8): the pool cap. It only helps while the
      // aggregate caps below also admit the extra worker; see the config doc.
      maxWorkers: positiveIntEnv("BROKER_MAX_WORKERS", 4),
      maxAggregateCpu: 8,
      maxAggregateMemBytes: 8 * GiB,
      maxApplyDiffLines: 200,
      execTimeoutMsDefault: 120_000,
      execTimeoutMsMax: 600_000,
      contentMaxBytes: 1 * 1024 * 1024,
      patchMaxBytes: 4 * 1024 * 1024,
      outputMaxBytes: 512 * 1024,
      argvItemMaxBytes: 4 * 1024,
      argvMaxItems: 128,
      argvTotalMaxBytes: 64 * 1024,
      pathMaxBytes: 4 * 1024,
      grepQueryMaxBytes: 1024,
      logLinesMax: 500,
      envAllowedKeys: [
        "PATH",
        "HOME",
        "TERM",
        "LANG",
        "LC_ALL",
        "TMPDIR",
        "CI",
        "NO_COLOR",
        // assertWorkerEnv uses exact membership; never add a GIT_* wildcard because GIT_SSH_COMMAND and GIT_EXTERNAL_DIFF execute commands.
        "GIT_INDEX_FILE",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_KEY_0",
        "GIT_CONFIG_VALUE_0",
        "GIT_CONFIG_KEY_1",
        "GIT_CONFIG_VALUE_1",
      ],
      workerUser: "nobody",
    },
    hostRead: DEFAULT_HOST_READ_CONFIG,
    sddRuntime: {
      binary: process.env.BROKER_GENTLE_AI_BINARY ?? "gentle-ai",
      outputMaxBytes: 512 * 1024,
      legacySddEnabled: false,
    },
    codexReview: { ...DEFAULT_CODEX_REVIEW_CONFIG },
    network: {
      mode: "deny-by-default",
      note: "Placeholder: final worker net config (S12) is generated at Gate 3 with allowlist domains only.",
    },
  };
  const merged: BrokerConfig = {
    ...cfg,
    ...dropUndefined(overrides),
    resource: { ...cfg.resource, ...dropUndefined(overrides.resource) },
    sddRuntime: { ...cfg.sddRuntime, ...dropUndefined(overrides.sddRuntime) },
    codexReview: {
      ...cfg.codexReview,
      ...dropUndefined(overrides.codexReview),
    },
    roleModels: { ...cfg.roleModels, ...dropUndefined(overrides.roleModels) },
    readOnlyAgents: overrides.readOnlyAgents ?? cfg.readOnlyAgents,
  };
  // Normalize roleModels keys: hyphen → underscore for fresh-eyes
  if (
    (merged.roleModels as Record<string, unknown>)["fresh-eyes"] !== undefined
  ) {
    const hyphen = (merged.roleModels as Record<string, unknown>)[
      "fresh-eyes"
    ] as RoleModelEntry;
    if (
      !merged.roleModels.fresh_eyes ||
      (merged.roleModels.fresh_eyes as unknown[]).length === 0
    ) {
      merged.roleModels.fresh_eyes = hyphen;
    }
    delete (merged.roleModels as Record<string, unknown>)["fresh-eyes"];
  }
  // Fail closed on a malformed pinned-helper digest, whatever its source
  // (env or override), before any caller can trust it.
  if (
    merged.reviewHelperSha256 !== null &&
    (typeof merged.reviewHelperSha256 !== "string" ||
      !REVIEW_HELPER_SHA256_RE.test(merged.reviewHelperSha256))
  ) {
    throw new ConfigError(
      `invalid reviewHelperSha256: expected 64 lowercase hex characters (got ${JSON.stringify(merged.reviewHelperSha256)})`,
    );
  }
  if (
    merged.reviewHelperInterpreter !== null &&
    (typeof merged.reviewHelperInterpreter !== "string" ||
      merged.reviewHelperInterpreter.length === 0 ||
      !isAbsolute(merged.reviewHelperInterpreter))
  ) {
    throw new ConfigError(
      `invalid reviewHelperInterpreter: expected a non-empty absolute path (got ${JSON.stringify(merged.reviewHelperInterpreter)})`,
    );
  }
  // Q195 S9/S11: codexReview values are broker-only strings. A present-but-invalid
  // value aborts startup rather than silently building a different brief.
  for (const key of ["roleContractPath", "codexModel"] as const) {
    const value = merged.codexReview[key];
    if (
      typeof value !== "string" ||
      value.length === 0 ||
      /[\u0000-\u001f\u007f]/.test(value)
    ) {
      throw new ConfigError(
        `invalid codexReview.${key}: expected a non-empty string without control characters`,
      );
    }
  }
  // F4: the owner credential may never sit in a root the confined agent reads.
  // Register the exact roots this configuration grants — the S6 external read
  // roots, every registered project root, and the review-clone root the installed
  // nono profile grants — so owner-auth refuses to provision or read the
  // credential inside any of them (OWNER_CREDENTIAL_EXPOSED).
  let agentReviewCloneRoot: string;
  try {
    agentReviewCloneRoot = reviewCloneRoot(merged.stateDir);
  } catch (error) {
    throw new ConfigError(`invalid stateDir: ${(error as Error).message}`);
  }
  registerOwnerCredentialAgentRoots(merged.stateDir, {
    approvedExternalReadRoots: merged.approvedExternalReadRoots,
    projectRoots: merged.projects.map((project) => project.path),
    reviewCloneRoot: agentReviewCloneRoot,
  });
  return merged;
}

/** Remove undefined keys so partial overrides never clobber defaults. */
function dropUndefined<T extends object>(obj: T | undefined): Partial<T> {
  const out: Partial<T> = {};
  if (!obj) return out;
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  }
  return out;
}
