/**
 * Broker-side input validation — the front line against §28 argument attacks.
 *
 * Rules enforced here:
 * - allowlist regexes for session/project IDs (never free-form strings);
 * - canonical-path checks (realpath) with symlink-escape rejection (S6, §30);
 * - NUL / control-character rejection everywhere;
 * - size caps on every field;
 * - argv must be an ARRAY of plain strings (never a shell string);
 * - exact-key allowlist on payloads: worker policy fields (image, mounts,
 *   privileged, devices, network, security profile, ...) are REJECTED (§7);
 * - shell metacharacters rejected in host names and tokens. A worker argv may
 *   contain them: it goes to the worker after `--` and no shell reads it.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import {
  FORBIDDEN_WORKER_FIELDS,
  type BrokerResponseEnvelope,
  type CodexReviewPayload,
  OPERATIONS,
} from "./types.ts";

export class ValidationError extends Error {
  readonly code = "validation" as const;
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

/**
 * Q195 S19: a typed Codex-review refusal. The message is always the fixed code
 * itself, so no caller value, path or id can be echoed through `toBrokerError`,
 * which preserves an own `code` property on an `Error`.
 */
export class CodexReviewError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "CodexReviewError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Identifiers (allowlists only — §30)
// ---------------------------------------------------------------------------

/** OpenCode session IDs seen on this host are short base62-ish strings. */
export const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Project IDs: lowercase start, then word chars/dot/dash/underscore. */
export const PROJECT_ID_RE = /^[a-z][a-z0-9._-]{0,63}$/;
/** Agent names: conservative charset, length-capped. */
export const AGENT_NAME_RE = /^[A-Za-z0-9_.-]{0,128}$/;
export const REQUEST_ID_RE = /^[A-Za-z0-9-]{1,128}$/;

export function assertSessionID(id: unknown): asserts id is string {
  if (typeof id !== "string" || !SESSION_ID_RE.test(id)) {
    throw new ValidationError(
      `invalid sessionID: must match ${SESSION_ID_RE}, got ${JSON.stringify(id)}`,
    );
  }
}

export function assertProjectID(id: unknown): asserts id is string {
  if (typeof id !== "string" || !PROJECT_ID_RE.test(id)) {
    throw new ValidationError(
      `invalid projectID: must match ${PROJECT_ID_RE}, got ${JSON.stringify(id)}`,
    );
  }
}

export function assertAgentName(agent: unknown): void {
  if (agent === undefined || agent === null) return;
  if (typeof agent !== "string" || !AGENT_NAME_RE.test(agent) || agent.length > 128) {
    throw new ValidationError("invalid agent name (logging field only)");
  }
}

export function assertRequestID(id: unknown): asserts id is string {
  if (typeof id !== "string" || !REQUEST_ID_RE.test(id)) {
    throw new ValidationError("invalid request id");
  }
}

/** Session ID must also be safe as a git ref component and directory name. */
export function assertRefComponent(id: string): void {
  assertSessionID(id);
  if (
    id.includes("..") ||
    id.startsWith(".") ||
    id.endsWith(".") ||
    id.startsWith("-") ||
    id.includes("@{") ||
    id.includes("/")
  ) {
    throw new ValidationError("sessionID not safe as a git ref component");
  }
}

// ---------------------------------------------------------------------------
// Strings, sizes, control characters
// ---------------------------------------------------------------------------

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function assertNoControlChars(value: string, what: string): void {
  if (CONTROL_CHARS.test(value)) {
    throw new ValidationError(`${what} contains control characters or NUL`);
  }
}

export function assertMaxBytes(value: string, max: number, what: string): void {
  if (Buffer.byteLength(value, "utf8") > max) {
    throw new ValidationError(`${what} exceeds ${max} bytes`);
  }
}

/**
 * P1e: one owner-declared change label, the advance-consent key. Empty,
 * padded, control-carrying, over-long and malformed values are typed refusals.
 * The deferred `chainCreate` label (this unit's remainder) reuses this
 * validator, so a chain and its consent record share one key shape.
 */
export const CHAIN_LABEL_MAX_BYTES = 120;
export const CHAIN_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

export function assertChainLabel(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length === 0 || value.trim() !== value) {
    throw new ValidationError(
      "label must be a non-empty string without leading or trailing whitespace (CHAIN_LABEL_REQUIRED)",
    );
  }
  if (Buffer.byteLength(value, "utf8") > CHAIN_LABEL_MAX_BYTES) {
    throw new ValidationError(`label exceeds ${CHAIN_LABEL_MAX_BYTES} bytes (CHAIN_LABEL_TOO_LONG)`);
  }
  if (!CHAIN_LABEL_RE.test(value)) {
    throw new ValidationError(`label must match ${String(CHAIN_LABEL_RE)} (CHAIN_LABEL_INVALID)`);
  }
}

/** Q196: the tree-bound part of a daily consent label, `<chain label>:<candidate tree id>`. */
const CONSENT_LABEL_TREE_RE = /:[0-9a-f]{40}$/;

/** Q196: true when a consent label names one exact candidate tree. */
export function consentLabelNamesTree(label: string): boolean {
  return CONSENT_LABEL_TREE_RE.test(label);
}

/**
 * Q196: a consent label is a chain label, optionally bound to one candidate tree.
 * A chain label itself never contains `:`, so the two parts cannot be confused.
 */
export function assertConsentLabel(value: unknown): asserts value is string {
  assertChainLabel(typeof value === "string" ? value.replace(CONSENT_LABEL_TREE_RE, "") : value);
}

// ---------------------------------------------------------------------------
// Shell metacharacter rejection (argv, query, service/container names)
// ---------------------------------------------------------------------------

/**
 * Conservative rejection set for names and tokens that go to HOST commands. We
 * spawn directly with argv vectors (no shell), so this is defence in depth
 * (spec §28, §30). Worker argv and grep queries are NOT checked with it: no
 * shell reads them, and they need quoted code and patterns. The plugin's
 * `tokenizeCommand` refuses unquoted shell operators, because it knows the quotes.
 */
export const SHELL_METACHARS = /[;&|<>$`'"\\\n\r]/;

export function assertNoShellMetachars(value: string, what: string): void {
  if (SHELL_METACHARS.test(value)) {
    throw new ValidationError(`${what} contains shell metacharacters`);
  }
}

// ---------------------------------------------------------------------------
// argv (exec payload)
// ---------------------------------------------------------------------------

export interface ArgvLimits {
  itemMaxBytes: number;
  maxItems: number;
  totalMaxBytes: number;
}

export function assertArgv(argv: unknown, limits: ArgvLimits): asserts argv is string[] {
  if (!Array.isArray(argv)) {
    throw new ValidationError("argv must be an array of strings (never a shell string)");
  }
  if (argv.length === 0) {
    throw new ValidationError("argv must not be empty");
  }
  if (argv.length > limits.maxItems) {
    throw new ValidationError(`argv exceeds ${limits.maxItems} items`);
  }
  let total = 0;
  for (const item of argv) {
    if (typeof item !== "string") {
      throw new ValidationError("argv items must be strings");
    }
    assertMaxBytes(item, limits.itemMaxBytes, "argv item");
    assertNoControlChars(item, "argv item");
    total += Buffer.byteLength(item, "utf8");
    if (total > limits.totalMaxBytes) {
      throw new ValidationError(`argv exceeds ${limits.totalMaxBytes} bytes total`);
    }
  }
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * Validate a path that is interpreted INSIDE the worker sandbox.
 * Relative only; no traversal; no absolute escapes; no symlink tricks the
 * broker can check from the host (the worker itself is isolated).
 */
export function assertSandboxPath(path: unknown, maxBytes = 4096): asserts path is string {
  if (typeof path !== "string" || path.length === 0) {
    throw new ValidationError("path must be a non-empty string");
  }
  assertMaxBytes(path, maxBytes, "path");
  assertNoControlChars(path, "path");
  if (path.startsWith("/") || path.startsWith("~") || /^[A-Za-z]:[\\/]/.test(path)) {
    throw new ValidationError("path must be relative to the sandbox project root");
  }
  if (path.includes("\\")) {
    throw new ValidationError("path contains a backslash");
  }
  const normalized = normalize(path);
  if (normalized === ".." || normalized.startsWith(`..${sep}`)) {
    throw new ValidationError("path escapes the sandbox project root (..)");
  }
}

/**
 * Segment-wise path prefix: true when `candidate` sits strictly below `prefix`
 * on a path-separator boundary. Unlike `startsWith(prefix + sep)` this walks
 * segments explicitly, so a raw spelling containing `..` still counts as a
 * namespace claim before any caller normalizes it away.
 */
export function hasPathSegmentPrefix(candidate: string, prefix: string): boolean {
  // Empty and single-dot segments are non-canonical spellings being screened,
  // so they are skipped on BOTH sides of the comparison. The leading empty
  // segment of an absolute path is normal. `..` is deliberately NOT collapsed:
  // a trailing traversal must leave the claim in place and fail the derived
  // identity parser, never escape classification into ordinary resolution.
  const segments = candidate.split(sep).filter((segment) => segment !== "" && segment !== ".");
  const root = prefix.split(sep).filter((segment) => segment !== "" && segment !== ".");
  if (segments.length <= root.length) return false;
  return root.every((segment, index) => segments[index] === segment);
}

/** Length + charset guard for `since` values passed to journalctl. */
export function assertPositiveInt(value: unknown, max: number, what: string): void {
  if (value === undefined || value === null) return;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value <= 0 ||
    value > max
  ) {
    throw new ValidationError(`${what} must be an integer in [1, ${max}]`);
  }
}

export function assertServiceOrContainerName(value: unknown, what: string): asserts value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.:@-]{1,128}$/.test(value)) {
    throw new ValidationError(`invalid ${what} name`);
  }
  if (value.startsWith("-")) {
    throw new ValidationError(`${what} name must not start with '-'`);
  }
  assertNoShellMetachars(value, what);
}

export function assertProcessFilter(filter: unknown): asserts filter is string | undefined {
  if (filter === undefined || filter === null) return;
  if (typeof filter !== "string") {
    throw new ValidationError("filter must be a string");
  }
  assertMaxBytes(filter, 256, "filter");
  assertNoControlChars(filter, "filter");
  if (filter.includes("/")) {
    throw new ValidationError("filter must not contain '/'");
  }
}

export function assertGrepQuery(query: unknown, maxBytes: number): asserts query is string {
  if (typeof query !== "string" || query.length === 0) {
    throw new ValidationError("query must be a non-empty string");
  }
  assertMaxBytes(query, maxBytes, "query");
  assertNoControlChars(query, "query");
}

/** Index after the bracket expression that opens at `start`, or -1 when it is not closed. */
function bracketEnd(query: string, start: number): number {
  let i = start + 1;
  if (query[i] === "^") i++;
  if (query[i] === "]") i++; // a first `]` is a member
  while (i < query.length) {
    if (query[i] === "]") return i + 1;
    if (query[i] === "[" && ":.=".includes(query[i + 1] ?? " ")) {
      const close = query.indexOf(`${query[i + 1]}]`, i + 2);
      if (close === -1) return -1;
      i = close + 2;
    } else i++;
  }
  return -1;
}

/**
 * A grep basic pattern in which an unescaped `|` outside a bracket expression means
 * "or" (GNU `\|`), as agents write it. Every other character keeps its basic meaning.
 */
export function grepAlternation(query: string): string {
  let pattern = "";
  for (let i = 0; i < query.length; ) {
    let end = i + 1;
    if (query[i] === "\\") end = i + 2;
    else if (query[i] === "[") {
      end = bracketEnd(query, i);
      // grep refuses a bracket that is not closed, so the rest needs no translation.
      if (end === -1) return pattern + query.slice(i);
    }
    pattern += query[i] === "|" ? "\\|" : query.slice(i, end);
    i = end;
  }
  return pattern;
}

export function assertContent(content: unknown, maxBytes: number): asserts content is string {
  if (typeof content !== "string") {
    throw new ValidationError("content must be a string");
  }
  assertMaxBytes(content, maxBytes, "content");
}

// ---------------------------------------------------------------------------
// Host tool (SDD runtime / review) canonical validators
// ---------------------------------------------------------------------------

/** Max bytes for a host-tool path argument. */
export const MAX_HOST_PATH_BYTES = 4096;
/** Inclusive upper bound for `--requirements` / `--scenarios` counts. */
export const MAX_HOST_TOOL_COUNT = 100_000;

/** SDD identifiers (change, work unit, evidence goal, phase): conservative charset. */
export const SDD_IDENTIFIER_RE = /^[A-Za-z0-9._-]{1,128}$/;
/** Allowlisted `sdd-status` contracts (fail closed on anything else). */
export const SDD_STATUS_CONTRACTS: readonly string[] = ["gentle-ai.sdd-status/v2"];
/** Lowercase sha256 hex digest for `--evidence-revision`. */
export const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
/** Lowercase runtime identifier for `review status --agent`. */
export const REVIEW_RUNTIME_AGENT_RE = /^[a-z0-9_-]{1,64}$/;
/** Upper bound for `sdd-attempt acquire --intended-untracked` entries. */
export const MAX_INTENDED_UNTRACKED = 256;
/** Opaque acquire token: URL-safe, no shell metacharacters, never flag-like. */
export const SDD_TOKEN_RE = /^[A-Za-z0-9._:+/=-]{1,512}$/;

export function assertSddIdentifier(value: unknown, what: string): asserts value is string {
  if (
    typeof value !== "string" ||
    !SDD_IDENTIFIER_RE.test(value) ||
    value.includes("..") ||
    value.startsWith("-")
  ) {
    throw new ValidationError(`invalid ${what}`);
  }
  assertNoControlChars(value, what);
  assertNoShellMetachars(value, what);
}

/** Allowlisted `sdd-status --contract` value. */
export function assertSddContract(value: unknown): asserts value is string {
  if (
    typeof value !== "string" ||
    !(SDD_STATUS_CONTRACTS as readonly string[]).includes(value)
  ) {
    throw new ValidationError(`unsupported SDD status contract: ${JSON.stringify(value)}`);
  }
}

export function assertSddOutcome(
  value: unknown,
): asserts value is "passed" | "failed" | "interrupted" {
  if (value !== "passed" && value !== "failed" && value !== "interrupted") {
    throw new ValidationError("outcome must be passed, failed, or interrupted");
  }
}

export function assertHarnessDisposition(
  value: unknown,
): asserts value is "reused" | "invalidated" {
  if (value !== "reused" && value !== "invalidated") {
    throw new ValidationError("harnessDisposition must be reused or invalidated");
  }
}

/** Lowercase runtime identifier for `review status --agent` (default applied by the builder). */
export function assertReviewRuntimeAgent(value: unknown): asserts value is string {
  if (typeof value !== "string" || !REVIEW_RUNTIME_AGENT_RE.test(value)) {
    throw new ValidationError("agent must match ^[a-z0-9_-]{1,64}$");
  }
}

/** Attempt-acquire untracked scope; only the two contract values are accepted. */
export function assertUntrackedScope(value: unknown): asserts value is "exclude" | "select" {
  if (value !== "exclude" && value !== "select") {
    throw new ValidationError("untrackedScope must be exclude or select");
  }
}

/** `expectedUntrackedInventory`: `sha256:` + 64 lowercase hex characters. */
export function assertExpectedUntrackedInventory(value: unknown): asserts value is string {
  if (
    typeof value !== "string" ||
    !value.startsWith("sha256:") ||
    !SHA256_HEX_RE.test(value.slice("sha256:".length))
  ) {
    throw new ValidationError("expectedUntrackedInventory must be sha256:<64 lowercase hex>");
  }
}

/**
 * `intendedUntracked`: a bounded array of repo-relative paths, each validated
 * lexically (relative, no traversal, no control chars, at most 4096 bytes). The
 * argv builder resolves every entry beneath the canonical project root.
 */
export function assertIntendedUntracked(value: unknown): asserts value is string[] {
  if (!Array.isArray(value)) {
    throw new ValidationError("intendedUntracked must be an array of repo-relative paths");
  }
  if (value.length > MAX_INTENDED_UNTRACKED) {
    throw new ValidationError(`intendedUntracked exceeds ${MAX_INTENDED_UNTRACKED} entries`);
  }
  for (const entry of value) {
    if (typeof entry !== "string" || entry === "-") {
      throw new ValidationError("intendedUntracked entries must be repo-relative paths");
    }
    assertProjectRelativePath(entry, "intendedUntracked path");
  }
}

export function assertEvidenceRevision(value: unknown): asserts value is string {
  if (typeof value !== "string" || !SHA256_HEX_RE.test(value)) {
    throw new ValidationError("evidenceRevision must be a lowercase sha256 hex digest");
  }
}

/** `expectedRevision`: `sha256:` plus exactly 64 lowercase hex characters. */
export function assertExpectedRevision(value: unknown): asserts value is string {
  if (
    typeof value !== "string" ||
    !value.startsWith("sha256:") ||
    !SHA256_HEX_RE.test(value.slice("sha256:".length))
  ) {
    throw new ValidationError("expectedRevision must be sha256:<64 lowercase hex>");
  }
}

/** Ledger request ids: lowercase start, then lowercase alphanumerics or dashes. */
export const LOWERCASE_REQUEST_ID_RE = /^[a-z0-9][a-z0-9-]{0,127}$/;

export function assertLowercaseRequestId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !LOWERCASE_REQUEST_ID_RE.test(value)) {
    throw new ValidationError("requestId must match ^[a-z0-9][a-z0-9-]{0,127}$");
  }
}

/** Allowlisted `sdd-attempt reset --objective-relation` value. */
export function assertObjectiveRelation(
  value: unknown,
): asserts value is "remediation" | "independent" {
  if (value !== "remediation" && value !== "independent") {
    throw new ValidationError("objectiveRelation must be remediation or independent");
  }
}

/** Upper bound for `sdd-attempt grant --root` entries. */
export const MAX_GRANT_ROOTS = 32;

/**
 * `sdd-attempt grant` roots: 1..32 unique canonical absolute paths, each at
 * most 4096 UTF-8 bytes. `resolve` equality rejects trailing slashes, `.`/`..`
 * segments, and doubled separators, so only canonical lexical forms pass.
 */
export function assertCanonicalRoots(value: unknown): asserts value is string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_GRANT_ROOTS) {
    throw new ValidationError(`roots must contain 1..${MAX_GRANT_ROOTS} canonical absolute paths`);
  }
  const seen = new Set<string>();
  for (const root of value) {
    if (typeof root !== "string" || root.length === 0 || !isAbsolute(root)) {
      throw new ValidationError("each root must be a canonical absolute path");
    }
    assertMaxBytes(root, MAX_HOST_PATH_BYTES, "root");
    assertNoControlChars(root, "root");
    if (root.startsWith("-") || resolve(root) !== root) {
      throw new ValidationError("each root must be a canonical absolute path");
    }
    if (seen.has(root)) {
      throw new ValidationError("roots must be unique");
    }
    seen.add(root);
  }
}

export function assertOpaqueToken(value: unknown): asserts value is string {
  if (typeof value !== "string" || !SDD_TOKEN_RE.test(value) || value.startsWith("-")) {
    throw new ValidationError("invalid settle token");
  }
  assertNoControlChars(value, "token");
}

/**
 * Free-form evidence text passed as a `--flag <value>` argument. Never
 * shell-interpreted (argv spawn), but it must not look like another flag and
 * must stay bounded and control-character free.
 */
export function assertEvidenceText(value: unknown, what: string, maxBytes = 4096): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ValidationError(`${what} must be a non-empty string`);
  }
  assertMaxBytes(value, maxBytes, what);
  assertNoControlChars(value, what);
  if (value.startsWith("-")) {
    throw new ValidationError(`${what} must not start with '-'`);
  }
}

/** Non-negative bounded integer for requirement/scenario counts. */
export function assertCount(value: unknown, max: number, what: string): asserts value is number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
    throw new ValidationError(`${what} must be an integer in [0, ${max}]`);
  }
}

/**
 * A project-relative host-tool path (or the literal `-` for stdin/stdout).
 * Lexical only: existence is not required because archive outputs are new
 * files. Absolute paths, `~`, drive letters, backslashes, and traversal are
 * rejected. Use {@link resolveProjectRelativePath} to bind it beneath a root.
 */
export function assertProjectRelativePath(
  value: unknown,
  what: string,
  maxBytes = MAX_HOST_PATH_BYTES,
): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ValidationError(`${what} must be a non-empty project-relative path`);
  }
  assertMaxBytes(value, maxBytes, what);
  assertNoControlChars(value, what);
  if (value === "-") return;
  if (value.startsWith("/") || value.startsWith("~") || /^[A-Za-z]:[\\/]/.test(value)) {
    throw new ValidationError(`${what} must be relative to the project root`);
  }
  if (value.includes("\\")) {
    throw new ValidationError(`${what} must not contain a backslash`);
  }
  const normalized = normalize(value);
  if (normalized === ".." || normalized.startsWith(`..${sep}`) || isAbsolute(normalized)) {
    throw new ValidationError(`${what} escapes the project root`);
  }
}

/**
 * Resolve a validated project-relative path beneath the canonical root.
 *
 * This is the single containment seam for host-tool paths. `resolve()` only
 * normalizes `..`; it never follows symlinks, so a symlink placed inside the
 * project can still point outside it and pass a purely lexical check. After the
 * lexical guard, canonicalize with realpath and re-check containment:
 * - an existing target resolves through `realpathSync`;
 * - a not-yet-existing leaf (e.g. archive-compose `--output`) canonicalizes its
 *   parent and re-joins the basename;
 * - an unresolvable root or parent is refused, never silently degraded to the
 *   lexical pathname.
 */
export function resolveProjectRelativePath(
  projectRoot: string,
  value: string,
  what: string,
): string {
  if (value === "-") return "-";
  const resolved = resolve(projectRoot, value);
  if (!isWithin(projectRoot, resolved)) {
    throw new ValidationError(`${what} escapes the approved project root`);
  }
  let realRoot: string;
  try {
    realRoot = realpathSync(projectRoot);
  } catch {
    throw new ValidationError(`${what} project root does not resolve on the host`);
  }
  let canonical: string;
  try {
    canonical = realpathSync(resolved);
  } catch {
    let realParent: string;
    try {
      realParent = realpathSync(dirname(resolved));
    } catch {
      throw new ValidationError(`${what} parent directory does not resolve on the host`);
    }
    canonical = join(realParent, basename(resolved));
  }
  if (!isWithin(realRoot, canonical)) {
    throw new ValidationError(`${what} escapes the approved project root`);
  }
  return canonical;
}

// ---------------------------------------------------------------------------
// Plan-document mutation validators (append-only, allowlisted destinations)
// ---------------------------------------------------------------------------

/** Allowlisted plan-document enum -> project-relative destination. */
export const PLAN_DOC_TARGETS: Readonly<Record<"todo" | "plan", string>> = {
  todo: "docs/TODO.md",
  plan: "docs/PLAN.md",
};

/** Maximum trimmed UTF-8 bytes for one appended plan-document block. */
export const PLAN_DOC_CONTENT_MAX_BYTES = 16 * 1024;
/** Maximum UTF-8 bytes for an optional plan-document heading selector. */
export const PLAN_DOC_HEADING_MAX_BYTES = 256;

/** Controls other than LF (`\u000a`) are rejected in plan-document content. */
const PLAN_DOC_CONTENT_CONTROL_RE = /[\u0000-\u0009\u000b-\u001f\u007f]/;

/**
 * `doc` is an enum only: every other value — including absolute paths,
 * traversal, and arbitrary repository paths — is rejected.
 */
export function assertPlanDocName(value: unknown): asserts value is "todo" | "plan" {
  if (value !== "todo" && value !== "plan") {
    throw new ValidationError("doc must be one of: todo, plan");
  }
}

/**
 * Validate and normalize appended content: no control character other than LF
 * in the original input, then a non-empty block of at most 16 KiB after
 * trimming leading and trailing whitespace.
 */
export function normalizePlanDocContent(value: unknown): string {
  if (typeof value !== "string") {
    throw new ValidationError("content must be a string");
  }
  if (PLAN_DOC_CONTENT_CONTROL_RE.test(value)) {
    throw new ValidationError("content contains a control character other than LF");
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new ValidationError("content must be a non-empty block after trimming");
  }
  assertMaxBytes(trimmed, PLAN_DOC_CONTENT_MAX_BYTES, "content");
  return trimmed;
}

/** Optional heading selector: bounded, control-free, and never a marker line. */
export function assertPlanDocHeading(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ValidationError("heading must be a non-empty string");
  }
  assertMaxBytes(value, PLAN_DOC_HEADING_MAX_BYTES, "heading");
  assertNoControlChars(value, "heading");
  if (value.startsWith("#")) {
    throw new ValidationError("heading must be the heading text without '#' markers");
  }
}

// ---------------------------------------------------------------------------
// Project-registration validators (`host_register_project`)
// ---------------------------------------------------------------------------

/** Maximum UTF-8 bytes for a registration target path. */
export const REGISTER_PROJECT_PATH_MAX_BYTES = 4096;

/** System roots a registration target must never be or sit beneath. */
export const REGISTER_PROJECT_BANNED_SYSTEM_ROOTS: readonly string[] = [
  "/etc",
  "/usr",
  "/var",
  "/tmp",
];

/** Per-user credential roots (joined under `$HOME`) that are never registrable. */
export const REGISTER_PROJECT_BANNED_HOME_DIRS: readonly string[] = [
  ".ssh",
  ".config",
  ".local",
  ".cache",
  ".gnupg",
  ".aws",
  ".kube",
];

/**
 * Shell-active bytes a registration target must never contain: the accepted
 * canonical path is written into `scripts/secure-launcher.conf` as
 * `  "${path}"` — a double-quoted assignment in a file BOTH launchers source —
 * so `$`, backticks, `\`, `"`, and `!` would be evaluated by the shell
 * (expansion, command substitution, escaping, history) at launcher start.
 */
export const REGISTER_PROJECT_SHELL_UNSAFE_RE = /[$`\\"!]/;

/** Refuse the filesystem root, `$HOME` itself, and every banned root. */
function assertRegistrationRootAllowed(value: string, home: string): void {
  if (value === "/" || (home.length > 0 && value === home)) {
    throw new ValidationError("refusing to register the filesystem root or $HOME itself");
  }
  const banned = [...REGISTER_PROJECT_BANNED_SYSTEM_ROOTS];
  if (home.length > 0) {
    for (const dir of REGISTER_PROJECT_BANNED_HOME_DIRS) banned.push(join(home, dir));
  }
  for (const root of banned) {
    if (isWithin(root, value)) {
      throw new ValidationError(`refusing to register a path under ${root}`);
    }
  }
}

/**
 * `host_register_project` target: an existing absolute directory that is
 * neither the filesystem root, `$HOME`, nor beneath a credential or system
 * root. Every rejection happens BEFORE the registration script can spawn.
 *
 * The lexical value is checked as defence in depth, then the path is resolved
 * with `realpathSync` and the same bans plus the directory check run again on
 * the canonical target, so a symlink alias cannot smuggle a banned directory
 * past the lexical check. The canonical path is returned because that is the
 * value the registration script must receive and append to the sourced
 * launcher conf — never the caller's lexical alias.
 */
export function assertRegisterableProjectPath(
  value: unknown,
  home: string = process.env.HOME ?? "",
): string {
  if (typeof value !== "string" || value.length === 0 || !isAbsolute(value)) {
    throw new ValidationError("path must be an absolute string");
  }
  assertMaxBytes(value, REGISTER_PROJECT_PATH_MAX_BYTES, "path");
  assertNoControlChars(value, "path");
  assertRegistrationRootAllowed(value, home);
  let canonical: string;
  try {
    canonical = realpathSync(value);
  } catch {
    throw new ValidationError("path does not exist on the host");
  }
  // Only a canonical absolute path may be forwarded into the sourced conf.
  if (!isAbsolute(canonical) || resolve(canonical) !== canonical) {
    throw new ValidationError("path must resolve to a canonical absolute path");
  }
  assertRegistrationRootAllowed(canonical, home);
  if (REGISTER_PROJECT_SHELL_UNSAFE_RE.test(canonical)) {
    throw new ValidationError("path must not contain shell-active characters");
  }
  let isDirectory = false;
  try {
    isDirectory = statSync(canonical).isDirectory();
  } catch {
    throw new ValidationError("path does not exist on the host");
  }
  if (!isDirectory) {
    throw new ValidationError("path is not a directory");
  }
  return canonical;
}

/** Project-folder name rule of worktree-root mode: the same shape as a broker project id. */
const WORKTREE_PROJECT_NAME_RE = /^[a-z][a-z0-9._-]{0,63}$/;

/**
 * `host_register_project` target in worktree-root mode (D36): `<root>/<project>`, where `<project>` is a
 * folder the registration script creates and `<root>` is what gets registered. Neither has to exist yet,
 * but the parent of the root must (only the root and the project folder are ever created), and the same
 * bans as {@link assertRegisterableProjectPath} apply to the lexical and the canonical form. Returns the
 * canonical `<root>/<project>` path, the only value forwarded to the script.
 */
export function assertRegisterableWorktreeTarget(
  value: unknown,
  home: string = process.env.HOME ?? "",
): string {
  if (typeof value !== "string" || value.length === 0 || !isAbsolute(value)) {
    throw new ValidationError("path must be an absolute string");
  }
  assertMaxBytes(value, REGISTER_PROJECT_PATH_MAX_BYTES, "path");
  assertNoControlChars(value, "path");
  const project = basename(value);
  const root = dirname(value);
  if (!WORKTREE_PROJECT_NAME_RE.test(project)) {
    throw new ValidationError(`worktree project folder name must match ${WORKTREE_PROJECT_NAME_RE}`);
  }
  assertRegistrationRootAllowed(root, home);
  assertRegistrationRootAllowed(value, home);
  let canonicalRoot: string;
  try {
    const rootExists = existsSync(root);
    canonicalRoot = rootExists
      ? realpathSync(root)
      : join(realpathSync(dirname(root)), basename(root));
  } catch {
    throw new ValidationError("the parent of the worktree root does not exist on the host");
  }
  if (!isAbsolute(canonicalRoot) || resolve(canonicalRoot) !== canonicalRoot) {
    throw new ValidationError("worktree root must resolve to a canonical absolute path");
  }
  assertRegistrationRootAllowed(canonicalRoot, home);
  const canonical = join(canonicalRoot, project);
  assertRegistrationRootAllowed(canonical, home);
  if (REGISTER_PROJECT_SHELL_UNSAFE_RE.test(canonical)) {
    throw new ValidationError("path must not contain shell-active characters");
  }
  if (existsSync(canonicalRoot) && !statSync(canonicalRoot).isDirectory()) {
    throw new ValidationError("worktree root is not a directory");
  }
  return canonical;
}

// ---------------------------------------------------------------------------
// Host git/GH tool canonical validators (fixed argv, §31)
// ---------------------------------------------------------------------------

/** One `-m` commit message: 1..4096 bytes, never flag-like, no control chars. */
export const GIT_COMMIT_MESSAGE_MAX_BYTES = 4096;

/** A full git object id: 40 hex (sha1) or 64 hex (sha256), lowercase only. */
export const GIT_COMMIT_OID_RE = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

/**
 * `expectedResultCommit`: the exact result commit the caller previewed. A full
 * lowercase object id; anything else fails closed before any git step runs.
 */
export function assertExpectedResultCommit(value: unknown): asserts value is string {
  if (typeof value !== "string" || !GIT_COMMIT_OID_RE.test(value)) {
    throw new ValidationError(
      "expectedResultCommit must be a full lowercase commit id (40 or 64 hex)",
    );
  }
}

/** `gh` value caps: repository slug, title, and body bytes. */
export const GH_REPO_MAX_BYTES = 256;
export const GH_TITLE_MAX_BYTES = 256;
export const GH_BODY_MAX_BYTES = 65536;
/** Allowlisted git remote short name (no refspec/flag/`..` syntax). */
export const GIT_REMOTE_RE = /^(?!.*\.\.)[A-Za-z0-9._][A-Za-z0-9._-]{0,254}$/;
/** Allowlisted git branch (no refspec/flag/`..` syntax). */
export const GIT_BRANCH_RE = /^(?!.*\.\.)[A-Za-z0-9._/][A-Za-z0-9._/-]{0,254}$/;
/** Allowlisted `owner/name` GitHub repository slug. */
export const GH_REPO_RE = /^(?!-)[A-Za-z0-9._-]{1,100}\/(?!-)[A-Za-z0-9._-]{1,100}$/;
/** Body controls rejected while tab/newline and CRLF are permitted. */
const BODY_UNSAFE_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const BARE_CARRIAGE_RETURN_RE = /\r(?!\n)/;

function assertBodyTextControls(value: string, what: string): void {
  if (BODY_UNSAFE_CONTROL_RE.test(value) || BARE_CARRIAGE_RETURN_RE.test(value)) {
    throw new ValidationError(`${what} contains control characters or NUL`);
  }
}

export function assertGitCommitMessage(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ValidationError("message must be a non-empty string");
  }
  assertMaxBytes(value, GIT_COMMIT_MESSAGE_MAX_BYTES, "message");
  // `noUncheckedIndexedAccess` makes the first line `string | undefined`; the
  // explicit fallback keeps the emptiness check honest without widening the type.
  const subject = value.split(/\r?\n/, 1)[0] ?? "";
  if (subject.length === 0) {
    throw new ValidationError("message subject must be a non-empty single line");
  }
  // These values are individual argv elements, never shell input; no shell-metacharacter check applies.
  assertBodyTextControls(value, "message");
  if (value.startsWith("-")) {
    throw new ValidationError("message must not start with '-'");
  }
}

/** Repo-relative paths committed verbatim: no flags, traversal, or git magic. */
export function assertGitPathList(value: unknown): asserts value is string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ValidationError("paths must be a non-empty array");
  }
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0) {
      throw new ValidationError("path entries must be non-empty strings");
    }
    assertMaxBytes(entry, MAX_HOST_PATH_BYTES, "path");
    assertNoControlChars(entry, "path");
    if (entry.startsWith("-")) {
      throw new ValidationError("path must not start with '-'");
    }
    if (entry.startsWith("/") || entry.startsWith("~") || /^[A-Za-z]:[\\/]/.test(entry)) {
      throw new ValidationError("path must be repo-relative");
    }
    if (entry.includes("\\") || entry.includes("..") || entry.includes(":(") || entry.includes(":!")) {
      throw new ValidationError("path contains unsafe traversal or git magic");
    }
  }
}

export function assertGitRemote(value: unknown): asserts value is string {
  if (typeof value !== "string" || !GIT_REMOTE_RE.test(value)) {
    throw new ValidationError("invalid git remote");
  }
}

export function assertGitBranch(value: unknown): asserts value is string {
  if (typeof value !== "string" || !GIT_BRANCH_RE.test(value)) {
    throw new ValidationError("invalid git branch");
  }
}

export function assertGhRepo(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ValidationError("repo must be a non-empty string");
  }
  assertMaxBytes(value, GH_REPO_MAX_BYTES, "repo");
  if (!GH_REPO_RE.test(value)) {
    throw new ValidationError("repo must be an owner/name slug");
  }
}

export function assertGhTitle(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ValidationError("title must be a non-empty string");
  }
  assertMaxBytes(value, GH_TITLE_MAX_BYTES, "title");
  assertNoControlChars(value, "title");
  if (value.startsWith("-")) {
    throw new ValidationError("title must not start with '-'");
  }
}

export function assertGhBody(value: unknown): asserts value is string {
  if (typeof value !== "string") {
    throw new ValidationError("body must be a string");
  }
  assertMaxBytes(value, GH_BODY_MAX_BYTES, "body");
  assertBodyTextControls(value, "body");
  if (value.startsWith("-")) {
    throw new ValidationError("body must not start with '-'");
  }
}

// ---------------------------------------------------------------------------
// Orca report bridge (S3: every field is validated broker-side)
// ---------------------------------------------------------------------------

/** `term_` plus a 36-character [0-9a-f-] handle. */
export const ORCA_TERMINAL_RE = /^term_[0-9a-f-]{36}$/;
/** `task_` plus 12 lowercase hex characters. */
export const ORCA_TASK_ID_RE = /^task_[0-9a-f]{12}$/;
/** `ctx_` plus 12 lowercase hex characters. */
export const ORCA_DISPATCH_ID_RE = /^ctx_[0-9a-f]{12}$/;
/** The only report types a sandboxed worker may send (S2). */
export const ORCA_REPORT_TYPES = ["worker_done", "ask", "heartbeat", "read_reply"] as const;
export type OrcaReportType = (typeof ORCA_REPORT_TYPES)[number];
/** The only outcomes a worker_done may claim (S3): the ones that the Orca CLI accepts. Blocked work is `failed`. */
export const ORCA_OUTCOMES = ["succeeded", "failed"] as const;
export type OrcaOutcome = (typeof ORCA_OUTCOMES)[number];
export const ORCA_SUBJECT_MAX_CHARS = 120;
export const ORCA_BODY_MAX_BYTES = 4096;
export const ORCA_PHASE_MAX_CHARS = 40;
export const ORCA_ASK_OPTIONS_MAX = 8;
export const ORCA_ASK_OPTION_MAX_CHARS = 120;
const ORCA_PHASE_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]*$/;

export function assertOrcaTerminal(value: unknown): asserts value is string {
  if (typeof value !== "string" || !ORCA_TERMINAL_RE.test(value)) {
    throw new ValidationError(`invalid Orca terminal handle: must match ${String(ORCA_TERMINAL_RE)}`);
  }
}

export function assertOrcaTaskId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !ORCA_TASK_ID_RE.test(value)) {
    throw new ValidationError(`invalid Orca task id: must match ${String(ORCA_TASK_ID_RE)}`);
  }
}

export function assertOrcaDispatchId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !ORCA_DISPATCH_ID_RE.test(value)) {
    throw new ValidationError(`invalid Orca dispatch id: must match ${String(ORCA_DISPATCH_ID_RE)}`);
  }
}

/** Q111: the id of an earlier question; no flag or line break can match. */
const ORCA_MESSAGE_ID_RE = /^msg_[0-9a-f]{12}$/;

export function assertOrcaMessageId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !ORCA_MESSAGE_ID_RE.test(value)) {
    throw new ValidationError(`invalid Orca message id: must match ${String(ORCA_MESSAGE_ID_RE)}`);
  }
}

export function assertOrcaType(value: unknown): asserts value is OrcaReportType {
  if (typeof value !== "string" || !(ORCA_REPORT_TYPES as readonly string[]).includes(value)) {
    throw new ValidationError(`invalid Orca report type: must be one of ${ORCA_REPORT_TYPES.join(", ")}`);
  }
}

export function assertOrcaOutcome(value: unknown): asserts value is OrcaOutcome {
  if (typeof value !== "string" || !(ORCA_OUTCOMES as readonly string[]).includes(value)) {
    throw new ValidationError(`invalid Orca report outcome: must be one of ${ORCA_OUTCOMES.join(", ")} (blocked work is failed; give the blocker in the body)`);
  }
}

/** A subject is one bounded line that can never become a CLI flag. */
export function assertOrcaSubject(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ValidationError("Orca report subject is required");
  }
  if (value.length > ORCA_SUBJECT_MAX_CHARS) {
    throw new ValidationError(`Orca report subject exceeds ${ORCA_SUBJECT_MAX_CHARS} characters`);
  }
  assertNoControlChars(value, "Orca report subject");
  if (value.startsWith("-")) {
    throw new ValidationError("Orca report subject must not start with '-'");
  }
}

/** A body is one line of at most 4096 UTF-8 bytes that can never become a CLI flag. */
export function assertOrcaBody(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ValidationError("Orca report body is required");
  }
  assertMaxBytes(value, ORCA_BODY_MAX_BYTES, "Orca report body");
  assertNoControlChars(value, "Orca report body");
  if (value.startsWith("-")) {
    throw new ValidationError("Orca report body must not start with '-'");
  }
}

export function assertOrcaPhase(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ValidationError("Orca heartbeat phase is required");
  }
  if (value.length > ORCA_PHASE_MAX_CHARS || !ORCA_PHASE_RE.test(value)) {
    throw new ValidationError(
      `invalid Orca heartbeat phase: 1..${ORCA_PHASE_MAX_CHARS} characters of letters, digits, space, '_' or '-', starting with a letter or digit`,
    );
  }
}

/**
 * An absent options list is valid (a free-text question). Every option is one
 * bounded label, and none may contain the comma the broker joins with.
 */
export function assertOrcaOptions(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new ValidationError("Orca ask options must be an array of strings");
  }
  if (value.length > ORCA_ASK_OPTIONS_MAX) {
    throw new ValidationError(`Orca ask options exceed ${ORCA_ASK_OPTIONS_MAX} entries`);
  }
  const options: string[] = [];
  for (const option of value) {
    if (typeof option !== "string" || option.length === 0) {
      throw new ValidationError("every Orca ask option must be a non-empty string");
    }
    if (option.length > ORCA_ASK_OPTION_MAX_CHARS) {
      throw new ValidationError(`an Orca ask option exceeds ${ORCA_ASK_OPTION_MAX_CHARS} characters`);
    }
    assertNoControlChars(option, "Orca ask option");
    if (option.includes(",")) {
      throw new ValidationError("an Orca ask option must not contain ','");
    }
    if (option.startsWith("-")) {
      throw new ValidationError("an Orca ask option must not start with '-'");
    }
    options.push(option);
  }
  return options;
}

// ---------------------------------------------------------------------------
// Host tool authorization (per-tool read/mutation policy)
// ---------------------------------------------------------------------------

export type HostToolAccess = "read" | "mutation";

/** Read-only host tools: open to every agent, never prompt. */
export const HOST_READ_OPERATIONS: readonly string[] = [
  "sddStatus",
  "sddContinue",
  "sddTaskResult",
  "reviewAssess",
  "reviewModeStatus",
  "reviewStatus",
  "reviewLensContext",
  "reviewDiffRead",
  // Host git reads: fixed argv, validated GIT_DIR, never mutation.
  "gitHead",
  "gitRead",
  // Logs of a fixed list of user services: fixed argv, redacted, never mutation.
  "hostServiceLogs",
  "reviewPersistPreflight",
  "sandboxResult",
  "advisorGet",
  "advisorList",
  "toolAdmission",
  "orcaReport",
  // Staging chains: the two stage reads are restricted at dispatch (stage-review role, plus the read-only orchestrator's O4 grant); decisions stay reviewer-only.
  "chainStatus",
  "stageList",
  "stageShow",
];

/**
 * The owner's decisions on a stage. Mutations, but deliberately NOT in HOST_MUTATION_OPERATIONS:
 * no orchestrator identity is granted them; only the stage-review role may call them.
 */
export const STAGE_DECISION_OPERATIONS: readonly string[] = ["stageApprove", "stageReject", "stageApply", "stageReconcile"];

/**
 * Q201 U5: the master returns its own stage for rework. Deliberately NOT in HOST_MUTATION_OPERATIONS
 * (no `pm-*` identity) or STAGE_DECISION_OPERATIONS; only the broker-stored read-only orchestrator.
 */
export const STAGE_REWORK_OPERATIONS: readonly string[] = ["stageRework"];

/**
 * D22: operations only a session bound to a `gateRouterAgents` name may call (deny by default).
 * Deliberately NOT in HOST_MUTATION_OPERATIONS: every orchestrator identity subset is a filter of that list.
 */
export const GATE_ROUTER_OPERATIONS: readonly string[] = ["gateVerdictAuto"];

/** The two stage reads also granted to the broker-derived read-only orchestrator identity (O4). */
export const STAGE_ORCHESTRATOR_READ_OPERATIONS: readonly string[] = ["stageList", "stageShow"];

/** Stage operations: the two reads (also admitted for the O4 orchestrator) plus reviewer-only decisions. One source of truth. */
export const STAGE_REVIEW_OPERATIONS: readonly string[] = [...STAGE_ORCHESTRATOR_READ_OPERATIONS, ...STAGE_DECISION_OPERATIONS];

/** Host mutation names; HOST_MUTATION_IDENTITY_OPERATIONS grants each identity its explicit subset. */
export const HOST_MUTATION_OPERATIONS: readonly string[] = [
  "sddArchiveCompose",
  "gitCommit",
  "gitBranch",
  "gitWorktree",
  "gitClearCommitIntent",
  "gitPush",
  "ghIssueCreate",
  "registerProject",
  "sddAttemptGrant",
  "planDocAppend",
  "planDocWrite",
  "planArchive",
  "taskMark",
  "gateVerdict",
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
  "reviewPipelineRun",
  "reviewPersist",
  "sandboxResultInstall",
  "advisorAsk",
  "chainCreate",
  "chainAttach",
];

/**
 * Q195 S5: the Codex review operation is deliberately NOT in
 * HOST_MUTATION_OPERATIONS, so no `pm-*` identity inherits it. Only the dedicated
 * `authorizeHostDispatch` / admission branches may grant it, and both require
 * the broker-stored read-only orchestrator identity.
 */
export const CODEX_REVIEW_OPERATIONS: readonly string[] = ["codexReview"];

/** The exact broker payload shape; the model can never supply another field. */
export const CODEX_REVIEW_PAYLOAD_KEYS = [
  "projectDir", "baseCommit", "headCommit", "specPath", "runId",
] as const;

const CODEX_REVIEW_COMMIT_RE = /^[0-9a-f]{40}$/;
const CODEX_REVIEW_ZERO_OID = "0".repeat(40);
const CODEX_REVIEW_RUN_ID_RE = /^run_[0-9a-f]{12}$/;
const CODEX_REVIEW_SPEC_MAX_BYTES = 512;
const CODEX_REVIEW_SPEC_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Q195 S3: strict validation of the five-key broker payload. Every rejection
 * is one fixed-code typed refusal; no caller value, path or id is echoed.
 */
export function assertCodexReviewPayload(payload: unknown): asserts payload is CodexReviewPayload {
  const refuse = (): never => { throw new CodexReviewError("codex_review_input_invalid"); };
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return refuse();
  const record = payload as Record<string, unknown>;
  if (Object.keys(record).length !== CODEX_REVIEW_PAYLOAD_KEYS.length) return refuse();
  for (const key of CODEX_REVIEW_PAYLOAD_KEYS) {
    if (!Object.hasOwn(record, key) || typeof record[key] !== "string") return refuse();
  }
  const baseCommit = record.baseCommit as string;
  const headCommit = record.headCommit as string;
  const specPath = record.specPath as string;
  const runId = record.runId as string;
  const projectDir = record.projectDir as string;
  if (!CODEX_REVIEW_COMMIT_RE.test(baseCommit) || baseCommit === CODEX_REVIEW_ZERO_OID) return refuse();
  if (!CODEX_REVIEW_COMMIT_RE.test(headCommit) || headCommit === CODEX_REVIEW_ZERO_OID || headCommit === baseCommit) return refuse();
  const specBytes = Buffer.byteLength(specPath, "utf8");
  if (specBytes < 1 || specBytes > CODEX_REVIEW_SPEC_MAX_BYTES) return refuse();
  if (!specPath.endsWith(".md")) return refuse();
  if (specPath.startsWith("/") || specPath.startsWith("-")) return refuse();
  if (specPath.split("/").includes("..")) return refuse();
  if (CODEX_REVIEW_SPEC_CONTROL_RE.test(specPath)) return refuse();
  if (!CODEX_REVIEW_RUN_ID_RE.test(runId)) return refuse();
  if (projectDir.length === 0 || Buffer.byteLength(projectDir, "utf8") > MAX_HOST_PATH_BYTES || CONTROL_CHARS.test(projectDir)) return refuse();
}

export function hostToolAccess(operation: unknown): HostToolAccess {
  if (typeof operation === "string") {
    if ((HOST_READ_OPERATIONS as readonly string[]).includes(operation)) return "read";
    if ((HOST_MUTATION_OPERATIONS as readonly string[]).includes(operation)) return "mutation";
    if (STAGE_DECISION_OPERATIONS.includes(operation)) return "mutation";
    if (STAGE_REWORK_OPERATIONS.includes(operation)) return "mutation";
    if (GATE_ROUTER_OPERATIONS.includes(operation)) return "mutation";
    if ((CODEX_REVIEW_OPERATIONS as readonly string[]).includes(operation)) return "mutation";
  }
  throw new ValidationError(`unknown host tool operation: ${String(operation)}`);
}

export interface HostToolDecision {
  allowed: boolean;
  access: HostToolAccess;
  reasonCode: string;
}

/**
 * Broker-authoritative host-tool authorization. The orchestrator identities are
 * the trusted `readOnlyAgents` allowlist (config); the caller passes the
 * broker-derived trusted agent, never a raw envelope claim.
 */
export const HOST_MUTATION_IDENTITY_OPERATIONS: Readonly<Record<string, readonly string[]>> = {
  pm: ["taskMark"],
  "gentle-orchestrator": HOST_MUTATION_OPERATIONS.filter((operation) => operation !== "taskMark"),
  "pm-odd": HOST_MUTATION_OPERATIONS.filter((operation) => operation !== "registerProject"),
  "pm-systematic": HOST_MUTATION_OPERATIONS.filter((operation) => operation !== "registerProject"),
  "pm-sdd": HOST_MUTATION_OPERATIONS.filter((operation) => operation !== "registerProject"),
  "pm-odd-astra": HOST_MUTATION_OPERATIONS.filter((operation) => operation !== "registerProject"),
  "pm-systematic-astra": HOST_MUTATION_OPERATIONS.filter((operation) => operation !== "registerProject"),
};

export class HostToolPolicy {
  private readonly authorizedAgents: readonly string[];

  constructor(authorizedAgents: readonly string[]) {
    if (!Array.isArray(authorizedAgents)) {
      throw new ValidationError("host tool policy requires an orchestrator agent allowlist");
    }
    this.authorizedAgents = [...authorizedAgents];
  }

  access(operation: unknown): HostToolAccess {
    return hostToolAccess(operation);
  }

  decide(operation: unknown, trustedAgent: string | undefined): HostToolDecision {
    const access = hostToolAccess(operation);
    if (access === "read") {
      return { allowed: true, access, reasonCode: "HOST_READ_OPEN" };
    }
    if (
      typeof trustedAgent === "string" &&
      this.authorizedAgents.includes(trustedAgent) &&
      (HOST_MUTATION_IDENTITY_OPERATIONS[trustedAgent] ?? []).includes(String(operation))
    ) {
      return { allowed: true, access, reasonCode: "HOST_MUTATION_ORCHESTRATOR" };
    }
    return {
      allowed: false,
      access,
      reasonCode: trustedAgent ? "HOST_MUTATION_NOT_ORCHESTRATOR" : "HOST_MUTATION_UNKNOWN_AGENT",
    };
  }
}

// ---------------------------------------------------------------------------
// Payload key allowlists (§7: reject resource-request fields)
// ---------------------------------------------------------------------------

export const ALLOWED_PAYLOAD_KEYS: Record<string, readonly string[]> = {
  ensureWorker: ["projectDir", "snapshot"],
  exec: ["argv", "cwd", "timeoutMs", "env"],
  readFile: ["path"],
  writeFile: ["path", "content"],
  applyPatch: ["patch"],
  listDir: ["path"],
  grep: ["query", "path"],
  diff: ["mode"],
  applyResult: ["confirm"],
  discardResult: ["confirm"],
  keepResult: ["confirm"],
  destroyWorker: [],
  inspectUnexported: [],
  forceReleaseUnexported: ["confirm", "lossDigest"],
  listWorkers: [],
  metrics: [],
  prepareResult: [],
  workerStatus: [],
  sddStatus: ["projectDir", "change", "contract"],
  sddContinue: ["projectDir", "change"],
  sddArchiveCompose: ["projectDir", "canonical", "delta", "output"],
  sddTaskResult: ["projectDir", "phase", "input"],
  reviewAssess: [
    "projectDir",
    "baseRef",
    "committedOnly",
    "untrackedScope",
    "expectedUntrackedInventory",
    "intendedUntracked",
    // Q201 S13: the staged assessment. The broker derives every other value.
    "chainID",
    "stage",
  ],
  reviewModeStatus: ["projectDir"],
  reviewStatus: [
    "projectDir",
    "agent",
    "lineage",
    "repositoryContext",
    "projection",
    "baseRef",
    "committedOnly",
    "intendedUntrackedSelection",
    "lenses",
    "lensesReason",
  ],
  reviewLensContext: [
    "projectDir",
    "repositoryContext",
    "lineage",
    "target",
    "expectedRevision",
    "lens",
  ],
  sddAttemptGrant: [
    "projectDir",
    "change",
    "expectedRevision",
    "roots",
    "changeInstance",
    "requestId",
    "actor",
    "reason",
  ],
  planDocAppend: ["projectDir", "doc", "content", "heading"],
  planDocWrite: ["projectDir", "target", "name", "content", "expectedRevision", "note", "agent"],
  planArchive: ["projectDir", "target", "name", "note", "agent"],
  taskMark: ["projectDir", "target", "name", "taskId", "status", "evidenceCommit", "evidenceBaseRef", "gateRef", "note"],
  testRun: ["projectDir", "runner"],
  gateVerdict: ["projectDir", "name", "taskId", "verdict", "refinementPlan", "evidenceRef", "agent"],
  // D22: no agent, verdict, threshold or deterministic input; the broker derives scope, budget and test status itself.
  gateVerdictAuto: ["projectDir", "name", "taskId", "checkpoint", "chainID", "n", "expectedCriteria", "criteria", "testRunRefs"],
  // Host-authoritative session→agent binding: the host plugin supplies exactly
  // the host-resolved agent. No other key is accepted; this is never a model
  // tool, so `hostToolAccess` deliberately does not classify it.
  bindSessionAgent: ["agent"],
  reviewStart: [
    "projectDir", "agent", "contract", "target", "targetEvidence", "projection", "focus", "lenses", "lensesReason",
    "untrackedScope", "expectedUntrackedInventory", "intendedUntracked",
    "baseRef", "committedOnly", "workspaceOverlay", "lineage", "consent",
    // Q173: plugin-only internal approval evidence, assembled after the trusted
    // host handler awaited the owner assertion. Never a model-schema key; the
    // broker validates its exact shape and one-call correlation itself.
    "hostApproval",
    "locale", "policy", "trace",
    // External advisors (A4): start without a runtime agent and register the lineage.
    "externalLenses",
    // P1e t3: the chain whose STORED label may supply advance consent. Resolved
    // broker-side and never forwarded to the runtime; a payload label is refused.
    "chainID",
    // Q201 S14: with chainID, the staged START. Broker-side; never forwarded.
    "stage",
  ],
  reviewCaptureResult: [
    "projectDir", "agent", "input", "inputJson", "lens", "order", "target", "lineage",
    "expectedRevision", "repositoryContext", "subjectHash", "materialize", "preflight",
    // External advisors (A4): relay a stored advisory response; exclusive with everything above but projectDir.
    "inputFromAdvisorResponse",
  ],
  reviewCaptureUnachievable: [
    "projectDir", "target", "lineage", "expectedRevision", "repositoryContext",
    "requestHash", "reason", "detail", "withdraw",
  ],
  reviewAcknowledgeApproved: ["projectDir", "lineage", "target", "expectedRevision", "token"],
  reviewCaptureCorrectionPlan: [
    "projectDir", "target", "lineage", "expectedRevision", "repositoryContext",
    "requestHash", "correctionLines",
  ],
  reviewCaptureRefuter: [
    "projectDir", "agent", "target", "lineage", "expectedRevision",
    "repositoryContext", "materialize", "execute",
  ],
  reviewCaptureValidation: [
    "projectDir", "agent", "target", "lineage", "expectedRevision",
    "repositoryContext", "requestHash", "materialize", "execute",
  ],
  reviewValidate: [
    "projectDir", "contract", "gate", "baseRef", "lineage", "policy",
    "prePrCiAttestation", "releaseConfiguration", "releaseEvidenceFreshness",
    "releaseGenerated", "releaseProvenance", "releasePublicationBoundary",
  ],
  reviewRecover: [
    "projectDir", "actor", "disposition", "expectedPredecessorRevision",
    "predecessorLineage", "successorLineage", "reason", "maintainerAuthorization",
    "baseRef", "committedOnly", "workspaceOverlay", "releaseScope", "projection",
    "untrackedScope", "expectedUntrackedInventory", "intendedUntracked", "focus", "policy",
  ],
  reviewMaterialize: ["projectDir", "baseRef", "headRef", "contextLines", "paths"],
  reviewDiffRead: ["projectDir", "runId", "slice"],
  reviewPipelineRun: ["projectDir", "phase", "reviewer", "stdin", "inputRef", "inputRefs", "runId", "adjudication", "preparedRef", "mergeRef", "dispatch_records", "validator_lifecycle_results", "plan_assessment", "parent_run_metadata", "prepared", "merge", "screen_results", "selected_dispatches"],
  reviewPersist: ["projectDir", "runId", "finalizeRef", "mode"],
  reviewPersistPreflight: ["projectDir", "runId", "finalizeRef", "mode"],
  gitCommit: ["projectDir", "message", "sandboxSessionID"],
  gitBranch: ["projectDir", "name", "base", "switch"],
  gitWorktree: ["repoDir", "rootDir", "project", "name", "branch", "base"],
  gitHead: ["projectDir"],
  gitRead: ["projectDir", "view", "rev", "base", "head", "staged", "paths", "limit"],
  gitClearCommitIntent: ["projectDir", "sandboxSessionID"],
  gitPush: ["projectDir", "remote", "setUpstream", "allowProtectedBranch"],
  ghIssueCreate: ["projectDir", "repo", "title", "body"],
  sandboxResult: ["projectDir", "sandboxSessionID", "compareSandboxSessionID"],
  resultDiff: ["ref"],
  toolAdmission: ["projectDir", "tool"],
  sandboxResultInstall: ["projectDir", "sandboxSessionID", "expectedResultCommit"],
  hostSystemSummary: [],
  hostMemory: [],
  hostNetworkListeners: [],
  hostTailscaleStatus: [],
  hostDockerList: [],
  hostDiskUsage: ["path"],
  hostProcessList: ["filter"],
  hostServiceStatus: ["service"],
  hostServiceLogs: ["service", "since", "lines", "contains"],
  hostDockerLogs: ["container", "lines"],
  copyOutInfo: ["workerPath", "hostTarget"],
  copyOut: ["workerPath", "hostTarget", "confirm"],
  copyInInfo: ["hostSource", "workerPath"],
  copyIn: ["hostSource", "workerPath", "confirm"],
  policy: [],
  registerProject: ["path", "dryRun", "createRemote", "makePublic", "worktreeRoot"],

  // Orca report bridge: fixed binary/argv; a field the message type cannot carry
  // is refused by broker/src/orca.ts, never dropped.
  orcaReport: ["terminal", "taskId", "dispatchId", "type", "subject", "body", "outcome", "options", "phase", "messageId"],
  // Q195 S3: only the four model fields plus the host-resolved projectDir. No
  // agent, model, effort, argv, shell text, prompt text or test output is accepted.
  codexReview: ["projectDir", "baseCommit", "headCommit", "specPath", "runId"],
  // Staging chains (staging-chain.ts); the broker derives every baseline, so no ref or commit is accepted.
  chainCreate: ["projectDir", "lane", "label"],
  chainStatus: ["chainID"],
  chainAttach: ["chainID", "sessionID", "childAgent"],
  stageList: ["chainID"],
  stageShow: ["chainID", "n"],
  // Q201 U5: the broker derives attempt, lineage, commits and the review result.
  stageRework: ["projectDir", "chainID", "stage", "note"],
  // Owner decisions: each names the stage's pinned result commit, so it cannot land on content the owner did not see.
  stageApprove: ["chainID", "n", "result", "confirmProtected"],
  stageReject: ["chainID", "n", "result", "note"],
  stageApply: ["chainID", "n", "result", "confirm"],
  stageReconcile: ["chainID", "n", "result"],
  // External advisors (advisor-records.ts). No field may carry an acknowledgement token.
  advisorAsk: [
    "projectDir", "kind", "binding", "snapshot", "host", "selection", "group", "parentId",
    "question", "evidenceRefs", "review",
  ],
  advisorGet: ["projectDir", "id"],
  advisorList: ["projectDir", "task", "step", "status"],
  advisorRead: ["id"],
  advisorRespond: ["id", "status", "verdict", "findings", "reviewerResult"],
  evidenceKeep: ["requestId", "paths"],
  // P1e t2: owner-only advance consent (sandboxctl only; never an agent tool). No lineage or chain field
  // is accepted from a request: the broker derives consumption itself.
  // `ownerProof` is the broker-verified request proof (owner-auth.ts); it is never echoed back.
  // Q162: `candidate` binds a statement to one host candidate (commit or branch). It is admitted on the
  // two WRITING operations only, and it is bound into the proof; `reviewConsentList` stays a full dump
  // with no selector, so a list can never be narrowed to one candidate.
  // Fix 2: `expectedDay` is the day the CLI showed in the owner banner. The
  // broker compares it with its own local day at write time and refuses a
  // mismatch (CONSENT_DAY_CHANGED). It is NOT bound into the owner proof.
  reviewConsentRecord: ["projectDir", "labels", "note", "ownerProof", "candidate", "maxReviews", "expectedDay", "paths"],
  reviewConsentList: ["projectDir", "ownerProof"],
  reviewConsentRevoke: ["projectDir", "labels", "note", "ownerProof", "candidate"],
  reviewLineageRelease: ["projectDir", "lineage", "reason", "ownerProof"],
};

export function assertPayloadKeys(operation: string, payload: unknown): void {
  // Owner release refuses a bad shape or an unknown key with ONE fixed token.
  // The generic diagnostic below echoes the supplied key name, which must
  // never leave the broker at this boundary (or from the handler).
  if (operation === "reviewLineageRelease") {
    // An omitted or null payload is invalid too. Refuse both here with the
    // same fixed token so the envelope never forwards them to the handler.
    if (
      payload === undefined || payload === null ||
      typeof payload !== "object" || Array.isArray(payload)
    ) {
      throw new ValidationError("lineage_release_input_invalid");
    }
    const allowed = ALLOWED_PAYLOAD_KEYS.reviewLineageRelease!;
    for (const key of Object.keys(payload as Record<string, unknown>)) {
      if (!allowed.includes(key)) throw new ValidationError("lineage_release_input_invalid");
    }
    return;
  }
  if (operation === "toolAdmission" && (typeof payload !== "object" || payload === null || Array.isArray(payload))) {
    throw new ValidationError("payload must be a JSON object");
  }
  if (payload === undefined || payload === null) return;
  if (typeof payload !== "object" || Array.isArray(payload)) {
    throw new ValidationError("payload must be a JSON object");
  }
  const allowed = ALLOWED_PAYLOAD_KEYS[operation];
  if (!allowed) {
    throw new ValidationError(`unknown operation: ${operation}`);
  }
  const record = payload as Record<string, unknown>;
  if (operation === "toolAdmission" && (typeof record.tool !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(record.tool))) {
    throw new ValidationError("tool must be a 1..128 character tool name using letters, digits, underscore, hyphen, or dot");
  }
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      const isForbidden = (FORBIDDEN_WORKER_FIELDS as readonly string[]).includes(key);
      throw new ValidationError(
        isForbidden
          ? `field '${key}' is broker-side policy and cannot be supplied by a request (§7)`
          : `unexpected field '${key}' in ${operation} payload`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Host read path canonicalization (S6): approved roots + symlink escape
// ---------------------------------------------------------------------------

/** Canonicalize an absolute host path and verify it stays inside an approved root. */
export function canonicalizeWithinRoots(
  path: unknown,
  approvedRoots: readonly string[],
  maxBytes = 4096,
): string {
  if (typeof path !== "string" || path.length === 0 || !isAbsolute(path)) {
    throw new ValidationError("host read path must be an absolute path");
  }
  assertMaxBytes(path, maxBytes, "path");
  assertNoControlChars(path, "path");
  if (path.includes("\u0000")) {
    throw new ValidationError("path contains NUL");
  }
  const canonicalRoots = approvedRoots.map((root) => {
    try {
      return realpathSync(root);
    } catch {
      throw new ValidationError(`approved read root does not exist: ${root}`);
    }
  });
  if (canonicalRoots.length === 0) {
    throw new ValidationError("no approved external read roots configured (S6)");
  }
  let canonical: string;
  try {
    canonical = realpathSync(path);
  } catch {
    throw new ValidationError("path does not resolve to a real file on the host");
  }
  for (const root of canonicalRoots) {
    if (canonical === root || canonical.startsWith(root + sep)) {
      return canonical;
    }
  }
  throw new ValidationError(`path escapes approved read roots (S6): ${canonical}`);
}

/** Validate an absolute host FILE target against an exact allowlist. */
export function assertExternalCopyTarget(target: unknown, allowlist: readonly string[]): string {
  if (typeof target !== "string" || target.length === 0 || !isAbsolute(target)) {
    throw new ValidationError("copy target must be an absolute path");
  }
  assertMaxBytes(target, 4096, "target");
  assertNoControlChars(target, "target");
  const canonicalTarget = (() => {
    try {
      return join(realpathSync(dirname(target)), basename(target));
    } catch {
      throw new ValidationError("copy target parent does not resolve: " + target);
    }
  })();
  const canonicalAllowlist = allowlist.map((entry) => {
    try {
      return join(realpathSync(dirname(entry)), basename(entry));
    } catch {
      throw new ValidationError("copy allowlist entry does not resolve: " + entry);
    }
  });
  if (!canonicalAllowlist.includes(canonicalTarget)) {
    throw new ValidationError("copy target is not in the external copy allowlist (S15)");
  }
  return canonicalTarget;
}

/** Divergence-only helper used by gitops: is `child` inside `parent`? */
export function isWithin(parent: string, child: string): boolean {
  if (child === parent) return true;
  return child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

/**
 * Worktree-root rule (D36). A registered root that is NOT itself a git checkout holds worktrees at exactly
 * `<root>/<project>/<name>`, each with its own `.git`. Returns the canonical worktree path when `canonical`
 * is such a worktree, the root when it is the root, and undefined otherwise. An ordinary project (a git
 * checkout) only ever resolves to its own root, so nested checkouts stay refused.
 */
export function resolveWorktreeAwareRoot(root: string, canonical: string): string | undefined {
  if (canonical === root) return root;
  if (!isWithin(root, canonical) || existsSync(join(root, ".git"))) return undefined;
  const rel = canonical.slice(root.length + 1).split(sep);
  if (rel.length !== 2 || !rel.every((part) => WORKTREE_SEGMENT_RE.test(part))) return undefined;
  const dotGit = join(canonical, ".git");
  if (!existsSync(dotGit)) return undefined;
  return statSync(dotGit).isFile() && verifiedLinkedGitDir(canonical) === undefined ? undefined : canonical;
}

/** One path segment of a worktree under a root; `.` and `..` are excluded by the leading-alphanumeric rule. */
const WORKTREE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Separates `<rootID>~<project>~<name>`; broker project ids never contain it. */
const WORKTREE_ID_SEP = "~";

/**
 * Syntax only: a worktree virtual id `<rootID>~<project>~<name>` with exactly three segments, the root id a
 * broker project id and the other two worktree path segments (so never `.`, `..`, `/` or NUL). The id is a
 * safe single path segment; findProject decides whether it names a live worktree.
 */
export function isWorktreeProjectID(id: unknown): id is string {
  if (typeof id !== "string") return false;
  const parts = id.split(WORKTREE_ID_SEP);
  return parts.length === 3 && PROJECT_ID_RE.test(parts[0]!) &&
    WORKTREE_SEGMENT_RE.test(parts[1]!) && WORKTREE_SEGMENT_RE.test(parts[2]!);
}

/** Validate a worktree destination beneath a registered, non-checkout root. */
export function assertWorktreeTarget(root: string, project: unknown, name: unknown): string {
  if (typeof project !== "string" || !WORKTREE_SEGMENT_RE.test(project) ||
      typeof name !== "string" || !WORKTREE_SEGMENT_RE.test(name)) {
    throw new ValidationError("worktree project and name must be safe path segments");
  }
  const canonicalRoot = realpathSync(root);
  const projectDir = join(canonicalRoot, project);
  if (!existsSync(projectDir)) throw new ValidationError("worktree project directory is missing");
  const canonicalProject = realpathSync(projectDir);
  if (!statSync(canonicalProject).isDirectory()) throw new ValidationError("worktree project path is not a directory");
  if (canonicalProject === canonicalRoot || !isWithin(canonicalRoot, canonicalProject)) {
    throw new ValidationError("worktree project directory escapes the registered root");
  }
  // The destination's routing identity is derived from the literal path segments
  // <root>/<project>/<name>. An alias inside the root resolves to a different
  // path, so the routing post-condition could only fail AFTER `worktree add` had
  // already created the branch and the worktree. Refuse the alias before any spawn.
  if (canonicalProject !== projectDir) {
    throw new ValidationError(
      "worktree project directory resolves through an alias; the destination must be the literal <root>/<project> path",
    );
  }
  for (let directory = canonicalProject; directory !== canonicalRoot; directory = dirname(directory)) {
    if (existsSync(join(directory, ".git"))) {
      throw new ValidationError("worktree project directory is a git checkout; the destination would be inside an existing checkout");
    }
  }
  const target = join(canonicalProject, name);
  if (existsSync(target)) throw new ValidationError("worktree target already exists");
  return target;
}

/**
 * Look a project up by id. A virtual id `<rootID>~<project>~<name>` names a worktree under a worktree root:
 * it resolves to that worktree's canonical path only while the worktree still satisfies the root rule.
 */
export function findProject<T extends { id: string; path: string }>(
  projects: readonly T[],
  id: string,
): { id: string; path: string } | undefined {
  if (!id.includes(WORKTREE_ID_SEP)) return projects.find((p) => p.id === id);
  const [rootID, project, name, ...extra] = id.split(WORKTREE_ID_SEP);
  if (extra.length > 0 || !rootID || !project || !name) return undefined;
  const base = projects.find((p) => p.id === rootID);
  if (!base) return undefined;
  try {
    const root = realpathSync(base.path);
    const canonical = realpathSync(join(root, project, name));
    const resolved = resolveWorktreeAwareRoot(root, canonical);
    return resolved && resolved !== root ? { id, path: resolved } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The verified git directory of a linked worktree whose `.git` is a file, or undefined. The pointer inside
 * that file is writable by whatever works in the worktree, so it is trusted only when git's own back-link
 * agrees: the target must be `<repo>/.git/worktrees/<name>`, outside the worktree, and its `gitdir` file must
 * name THIS worktree's `.git`. A pointer redirected at any other repository fails the back-link.
 * Shared with `gitguard.ts` (host-git guard), so the pointer rule has exactly one implementation.
 */
export function verifiedLinkedGitDir(repoDir: string): string | undefined {
  try {
    const dotGit = join(realpathSync(repoDir), ".git");
    const match = /^gitdir:\s*(.+)$/.exec(readFileSync(dotGit, "utf8").split("\n", 1)[0]?.trim() ?? "");
    if (!match) return undefined;
    const target = match[1]!.trim();
    const entry = realpathSync(isAbsolute(target) ? target : resolve(repoDir, target));
    // The entry must be git's own: `<repo>/.git/worktrees/<name>`, and never inside the worktree itself,
    // because whatever works in the worktree could build a matching entry there (gitdir back-link and a
    // foreign `commondir`) and redirect git at another repository.
    if (!statSync(entry).isDirectory() || basename(dirname(entry)) !== "worktrees") return undefined;
    if (basename(dirname(dirname(entry))) !== ".git" || isWithin(realpathSync(repoDir), entry)) return undefined;
    const backlink = readFileSync(join(entry, "gitdir"), "utf8").trim();
    return realpathSync(backlink) === dotGit ? entry : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The git directory of a checkout. An ordinary checkout has a `.git` directory; a linked worktree has a `.git`
 * FILE, which is followed only when it is verified (see verifiedLinkedGitDir) and refused otherwise.
 */
export function gitDirFor(repoDir: string): string {
  const dotGit = join(repoDir, ".git");
  let stats;
  try {
    stats = statSync(dotGit);
  } catch {
    return dotGit;
  }
  if (!stats.isFile()) return dotGit;
  const verified = verifiedLinkedGitDir(repoDir);
  if (!verified) throw new ValidationError("the worktree's .git does not point at its own linked git directory");
  return verified;
}

/** The registered root's id for any project id, virtual or not (advisor sockets and records are keyed per root). */
export function baseProjectID(id: string): string {
  return id.split(WORKTREE_ID_SEP, 1)[0]!;
}

/** Resolve the allowed project for a directory the agent claims to work in. */
export function resolveProjectID(
  projectDir: unknown,
  projects: readonly { id: string; path: string }[],
): string {
  if (typeof projectDir !== "string" || projectDir.length === 0) {
    throw new ValidationError("projectDir must be a non-empty absolute path");
  }
  assertMaxBytes(projectDir, 4096, "projectDir");
  if (!isAbsolute(projectDir)) {
    throw new ValidationError("projectDir must be absolute");
  }
  let canonical: string;
  try {
    canonical = realpathSync(projectDir);
  } catch {
    throw new ValidationError("projectDir does not resolve on the host");
  }
  for (const project of projects) {
    let root: string;
    try {
      root = realpathSync(project.path);
    } catch (error) {
      // Q203: a removed project folder cannot contain a directory that exists, so it stops no other project.
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
      throw error;
    }
    if (isWithin(root, canonical)) {
      const worktree = resolveWorktreeAwareRoot(root, canonical);
      if (worktree && worktree !== root) {
        return [project.id, ...canonical.slice(root.length + 1).split(sep)].join(WORKTREE_ID_SEP);
      }
      return project.id;
    }
  }
  throw new ValidationError(`directory is not an approved project root: ${projectDir}`);
}

// ---------------------------------------------------------------------------
// Envelope / protocol validation (server.ts)
// ---------------------------------------------------------------------------

export function validateEnvelope(raw: unknown): {
  version: 1;
  id: string;
  operation: string;
  sessionID: string;
  agent?: string;
  payload?: unknown;
} {
  if (typeof raw !== "object" || raw === null) {
    throw new ValidationError("request must be a JSON object");
  }
  const req = raw as Record<string, unknown>;
  if (req.version !== 1) {
    throw new ValidationError("unsupported protocol version");
  }
  assertRequestID(req.id);
  if (typeof req.operation !== "string" || !OPERATIONS.includes(req.operation as never)) {
    throw new ValidationError(`unknown operation: ${String(req.operation)}`);
  }
  assertSessionID(req.sessionID);
  assertAgentName(req.agent);
  assertPayloadKeys(req.operation, req.payload);
  return {
    version: 1,
    id: req.id as string,
    operation: req.operation,
    sessionID: req.sessionID as string,
    agent: req.agent as string | undefined,
    payload: req.payload,
  };
}

/** True when the response is an error (used by tests + client). */
export function isErrorResponse(resp: BrokerResponseEnvelope): boolean {
  return !resp.ok;
}
// ---------------------------------------------------------------------------
// Host review lifecycle validators (fixed argv, provider tokens verbatim)
// ---------------------------------------------------------------------------

/** Allowlisted `review start`/`review recover` projection. */
export function assertReviewProjection(value: unknown): asserts value is "workspace" | "staged" {
  if (value !== "workspace" && value !== "staged") {
    throw new ValidationError("projection must be workspace or staged");
  }
}


/** Allowlisted `review start` focus. */
export function assertReviewFocus(
  value: unknown,
): asserts value is "risk" | "resilience" | "readability" | "reliability" {
  if (
    value !== "risk" &&
    value !== "resilience" &&
    value !== "readability" &&
    value !== "reliability"
  ) {
    throw new ValidationError("focus must be risk, resilience, readability, or reliability");
  }
}

/** Allowlisted `review start` consent. */
export function assertReviewConsent(value: unknown): asserts value is "relay" | "granted" | "declined" {
  if (value !== "relay" && value !== "granted" && value !== "declined") {
    throw new ValidationError("consent must be relay, granted, or declined");
  }
}

/** Allowlisted `review start` locale. */
export function assertReviewLocale(value: unknown): asserts value is "en" | "es" {
  if (value !== "en" && value !== "es") {
    throw new ValidationError("locale must be en or es");
  }
}

/** Allowlisted `review validate` gate. */
export function assertReviewGate(
  value: unknown,
): asserts value is "post-apply" | "pre-commit" | "pre-push" | "pre-pr" | "release" {
  if (
    value !== "post-apply" &&
    value !== "pre-commit" &&
    value !== "pre-push" &&
    value !== "pre-pr" &&
    value !== "release"
  ) {
    throw new ValidationError("gate must be post-apply, pre-commit, pre-push, pre-pr, or release");
  }
}

/** Allowlisted `review recover` disposition. */
export function assertReviewDisposition(
  value: unknown,
): asserts value is "scope_changed" | "invalidated" | "escalated" {
  if (value !== "scope_changed" && value !== "invalidated" && value !== "escalated") {
    throw new ValidationError("disposition must be scope_changed, invalidated, or escalated");
  }
}

/** Maximum bytes for a provider-issued opaque review token. */
export const REVIEW_TOKEN_MAX_BYTES = 4096;
/** Maximum bytes for `reviewRecover.focus`. */
export const REVIEW_FOCUS_MAX_BYTES = 128;
/** Maximum bytes for a review base ref. */
export const REVIEW_BASE_REF_MAX_BYTES = 1024;
/** Maximum bytes for the schema-bound review intended-untracked selection JSON. */
export const REVIEW_INTENDED_UNTRACKED_SELECTION_MAX_BYTES = 65536;

/**
 * The provider's schema-bound `intended-untracked-selection` JSON value
 * (`gentle-ai.review-intended-untracked-selection/v1`), forwarded byte-for-byte.
 *
 * Fail closed: non-empty, valid JSON, within 65536 UTF-8 bytes, free of NUL and
 * control characters, and never flag-like. The JSON shape stays opaque; the
 * broker validates well-formedness and bounds only.
 */
export function assertIntendedUntrackedSelection(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ValidationError("intendedUntrackedSelection must be a non-empty string");
  }
  if (value.startsWith("-")) {
    throw new ValidationError("intendedUntrackedSelection must not start with '-'");
  }
  assertMaxBytes(
    value,
    REVIEW_INTENDED_UNTRACKED_SELECTION_MAX_BYTES,
    "intendedUntrackedSelection",
  );
  assertNoControlChars(value, "intendedUntrackedSelection");
  try {
    JSON.parse(value);
  } catch {
    throw new ValidationError("intendedUntrackedSelection must be valid JSON");
  }
}

/**
 * A provider-issued opaque token (target, lineage, lens, contract, policy,
 * trace, attestation, release values): preserved byte-for-byte, bounded, and
 * never flag-like.
 */
export function assertReviewToken(value: unknown, what: string, maxBytes = REVIEW_TOKEN_MAX_BYTES): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ValidationError(`${what} must be a non-empty string`);
  }
  assertMaxBytes(value, maxBytes, what);
  assertNoControlChars(value, what);
  if (value.startsWith("-")) {
    throw new ValidationError(`${what} must not start with '-'`);
  }
}

/**
 * A base ref: bounded, control-free, not flag-like, and free of traversal and
 * git revision magic (`..`, `@{`, `~`, `^`, `:`, `?`, `*`, `[`, `\`).
 */
export function assertReviewBaseRef(value: unknown): asserts value is string {
  assertReviewToken(value, "baseRef", REVIEW_BASE_REF_MAX_BYTES);
  if (value.includes("..") || value.includes("@{")) {
    throw new ValidationError("baseRef must not contain revision traversal");
  }
  if (/[~^:?*[\]\\]/.test(value)) {
    throw new ValidationError("baseRef must not contain git revision magic");
  }
}

/** `review capture-result --order`: integer 0..32. */
export function assertReviewOrder(value: unknown): asserts value is number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 32) {
    throw new ValidationError("order must be an integer in [0, 32]");
  }
}

/** `review capture-correction-plan --correction-lines`: positive 32-bit int. */
export function assertReviewCorrectionLines(value: unknown): asserts value is number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new ValidationError("correctionLines must be a positive 32-bit integer");
  }
}

/** Provider-issued `sha256:<64 lowercase hex>` token. */
export function assertReviewSha256(value: unknown, what: string): asserts value is string {
  if (
    typeof value !== "string" ||
    !value.startsWith("sha256:") ||
    !SHA256_HEX_RE.test(value.slice("sha256:".length))
  ) {
    throw new ValidationError(`${what} must be sha256:<64 lowercase hex>`);
  }
}

/** Strict boolean flag: `undefined` is allowed, anything else must be boolean. */
export function assertOptionalBoolean(value: unknown, what: string): void {
  if (value === undefined || value === null) return;
  if (typeof value !== "boolean") {
    throw new ValidationError(`${what} must be a boolean`);
  }
}

/** Maximum bytes for the `review recover` maintainer authorization JSON. */
export const MAINTAINER_AUTHORIZATION_MAX_BYTES = 65536;

/**
 * `review recover --maintainer-authorization`: valid JSON, 1..65536 UTF-8
 * bytes, LF-only line endings, no CR or NUL. Forwarded byte-for-byte.
 */
export function assertMaintainerAuthorization(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ValidationError("maintainerAuthorization must be a non-empty JSON string");
  }
  assertMaxBytes(value, MAINTAINER_AUTHORIZATION_MAX_BYTES, "maintainerAuthorization");
  if (value.includes("\r") || value.includes("\u0000")) {
    throw new ValidationError("maintainerAuthorization must not contain CR or NUL");
  }
  try {
    JSON.parse(value);
  } catch {
    throw new ValidationError("maintainerAuthorization must be valid JSON");
  }
}

/** `review` intendedUntracked: 1..256 unique project-relative paths. */
export function assertReviewIntendedUntracked(value: unknown): asserts value is string[] {
  assertIntendedUntracked(value);
  const seen = new Set<string>();
  for (const entry of value) {
    if (seen.has(entry)) {
      throw new ValidationError("intendedUntracked paths must be unique");
    }
    seen.add(entry);
  }
}

/** Allowlisted per-lens reviewer-step identifier (`review lens-context --lens`). */
export function assertReviewLens(
  value: unknown,
): asserts value is
  | "review-risk"
  | "review-resilience"
  | "review-readability"
  | "review-reliability" {
  if (
    value !== "review-risk" &&
    value !== "review-resilience" &&
    value !== "review-readability" &&
    value !== "review-reliability"
  ) {
    throw new ValidationError(
      "lens must be review-risk, review-resilience, review-readability, or review-reliability",
    );
  }
}

/**
 * Inline review-capture body (`inputJson`): a non-empty, bounded, NUL-free
 * string that parses as JSON. LF is allowed inside the body (pretty-printed
 * JSON); the broker stages the exact bytes as a private immutable file.
 */
export function assertReviewInputJson(value: unknown, maxBytes: number): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ValidationError("inputJson must be a non-empty string");
  }
  assertMaxBytes(value, maxBytes, "inputJson");
  if (value.includes("\u0000")) {
    throw new ValidationError("inputJson must not contain NUL");
  }
  try {
    JSON.parse(value);
  } catch {
    throw new ValidationError("inputJson must be valid JSON");
  }
}
