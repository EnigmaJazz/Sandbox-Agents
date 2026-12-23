/**
 * Q195 U3 (S9/S10/S11): build the fixed Tier 4 Codex brief.
 *
 * Pure apart from reading the configured role contract and broker-written
 * test-run logs. No process spawn, no network, no broker state mutation, and
 * no consent or native-review access. Every refusal uses a closed S19 code.
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runnersForProject, type BrokerConfig } from "./config.ts";
import { CodexReviewError } from "./validation.ts";

/** Exactly-at-cap is accepted; larger is refused. */
export const CODEX_ROLE_CONTRACT_MAX_BYTES = 65_536;
export const CODEX_BRIEF_MAX_BYTES = 65_536;

const ROLE_MARKER = "# Tier 4: Codex";
const UUID_LOG_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.log$/;
/**
 * The header written by writeTestRunLog (service.ts). The `\\n` before stdout
 * is a literal backslash-n, not a line feed. Only the header is parsed; the
 * body is never emitted.
 */
const LOG_HEADER_RE =
  /^runner=(\S+) exitCode=(-?\d+|null) signal=\S+ timedOut=(true|false) truncated=(true|false)(?: project=(\S+) tree=([0-9a-f]{40}|[0-9a-f]{64}))?\\nstdout/;

export interface TestEvidenceSummary {
  runnerId: string;
  exitCode: number | null;
  timedOut: boolean;
  truncated: boolean;
  logId: string;
  time: string;
  /** exitCode === 0 with no timeout and no truncation. */
  pass: boolean;
}

export interface CodexReviewBriefInput {
  config: BrokerConfig;
  projectRoot: string;
  /** Project identifier that bound the broker test-run logs. */
  projectId: string;
  baseCommit: string;
  headCommit: string;
  baseTree: string;
  headTree: string;
  /** Project-relative spec path, used only as a label in the brief. */
  specPath: string;
  /**
   * Exact spec file bytes. The digest covers these bytes, with no UTF-8
   * re-encoding, so a BOM or invalid UTF-8 bytes are preserved in the hash.
   */
  specBytes: Buffer | Uint8Array;
  /** Run id from the dispatch preamble, included in the reporting instruction. */
  runId: string;
}

export interface CodexReviewBriefResult {
  brief: string;
  specSha256: string;
  /** Parsed value of the spec's `Risk class:` line, or null when absent. */
  riskClass: string | null;
  /** Verbatim `Risk class:` line, or null when absent. */
  riskLine: string | null;
  effortFlags: string[];
  evidence: TestEvidenceSummary[];
}

const roleRefused = (): CodexReviewError =>
  new CodexReviewError("codex_review_role_contract_missing");

const evidenceRefused = (): CodexReviewError =>
  new CodexReviewError("codex_review_test_evidence_missing");

/**
 * Narrow read seam for deterministic read-failure tests. Production uses the
 * node:fs primitive; a test installs a scoped stub and restores it with null.
 */
let codexReviewReadSync: typeof readSync = readSync;
export function setCodexReviewReadSyncForTests(fn: typeof readSync | null): void {
  codexReviewReadSync = fn ?? readSync;
}

/** Expand a leading "~/" to the home directory; other paths are used as-is. */
function expandRolePath(configured: string): string {
  return configured.startsWith("~/")
    ? join(homedir(), configured.slice(2))
    : configured;
}

/**
 * S9 role contract: a regular, nonblank file of at most 64 KiB holding the
 * `# Tier 4: Codex` marker. The returned text is the verbatim file bytes.
 */
export function readRoleContract(configuredPath: string): string {
  const path = expandRolePath(configuredPath);
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    throw roleRefused();
  }
  if (!stat.isFile() || stat.size > CODEX_ROLE_CONTRACT_MAX_BYTES) {
    throw roleRefused();
  }
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw roleRefused();
  }
  try {
    const buffer = Buffer.alloc(CODEX_ROLE_CONTRACT_MAX_BYTES + 1);
    let read = 0;
    while (read < buffer.length) {
      const count = codexReviewReadSync(fd, buffer, read, buffer.length - read, read);
      if (count === 0) break;
      read += count;
    }
    if (read > CODEX_ROLE_CONTRACT_MAX_BYTES) throw roleRefused();
    const text = buffer.subarray(0, read).toString("utf8");
    if (text.trim().length === 0 || !text.includes(ROLE_MARKER)) {
      throw roleRefused();
    }
    return text;
  } catch (error) {
    // A read failure must not escape as a raw Error: the socket mapper would
    // turn it into `internal` and echo its message and path.
    if (error instanceof CodexReviewError) throw error;
    throw roleRefused();
  } finally {
    try {
      closeSync(fd);
    } catch {
      throw roleRefused();
    }
  }
}

/**
 * S11 effort: derived only from the spec `Risk class:` value and the broker
 * configured model. A caller or native tier has no input here.
 */
export function effortFlagsForRiskClass(
  riskClass: string | null,
  codexModel: string,
): string[] {
  const value = typeof riskClass === "string" ? riskClass.trim().toLowerCase() : "";
  if (value === "medium") return [];
  return [
    "--model",
    codexModel,
    "--effort",
    value === "low" ? "low" : "high",
  ];
}

/**
 * S10 evidence: read only broker-written `<uuid>.log` files under
 * <stateDir>/test-runs that are regular, well formed and bound to this project
 * and head tree. Malformed, unreadable, unbound and foreign records are ignored.
 * Q202: a log counts only when its runner is a configured runner of this project.
 * Only header fields are returned; raw stdout and stderr never enter the brief.
 */
export function collectTestEvidence(
  config: Pick<BrokerConfig, "stateDir" | "testRunners">,
  projectId: string,
  headTree: string,
): TestEvidenceSummary[] {
  const runnerIds = new Set(runnersForProject(config.testRunners, projectId).map((runner) => runner.id));
  if (runnerIds.size === 0) return [];
  const directory = join(config.stateDir, "test-runs");
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return [];
  }
  const found: Array<TestEvidenceSummary & { mtimeMs: number }> = [];
  for (const name of names) {
    if (!UUID_LOG_RE.test(name)) continue;
    const path = join(directory, name);
    let stat;
    try {
      stat = lstatSync(path);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      continue;
    }
    try {
      const buffer = Buffer.alloc(512);
      const count = codexReviewReadSync(fd, buffer, 0, buffer.length, 0);
      const match = LOG_HEADER_RE.exec(buffer.subarray(0, count).toString("utf8"));
      if (!match) continue;
      if (match[5] !== projectId || match[6] !== headTree || !runnerIds.has(match[1]!)) continue;
      const exitCode = match[2] === "null" ? null : Number(match[2]);
      const timedOut = match[3] === "true";
      const truncated = match[4] === "true";
      found.push({
        runnerId: match[1]!,
        exitCode,
        timedOut,
        truncated,
        logId: name.slice(0, -".log".length),
        time: new Date(stat.mtimeMs).toISOString(),
        pass: exitCode === 0 && !timedOut && !truncated,
        mtimeMs: stat.mtimeMs,
      });
    } catch (error) {
      // Malformed records are still ignored above; only a thrown read or close
      // failure becomes a closed S19 code, never a raw Error on the wire.
      if (error instanceof CodexReviewError) throw error;
      throw evidenceRefused();
    } finally {
      try {
        closeSync(fd);
      } catch {
        throw evidenceRefused();
      }
    }
  }
  found.sort(
    (a, b) =>
      b.mtimeMs - a.mtimeMs ||
      (a.logId < b.logId ? -1 : a.logId > b.logId ? 1 : 0),
  );
  return found.map(({ mtimeMs: _mtimeMs, ...summary }) => summary);
}

function evidenceLine(entry: TestEvidenceSummary): string {
  return (
    `runner=${entry.runnerId} exitCode=${
      entry.exitCode === null ? "null" : String(entry.exitCode)
    } timedOut=${entry.timedOut} truncated=${entry.truncated} ` +
    `logId=${entry.logId} time=${entry.time} pass=${entry.pass}`
  );
}

/**
 * Build the inline brief. Refusal codes: role contract ->
 * `codex_review_role_contract_missing`, spec lines or whole-brief cap ->
 * `codex_review_spec_refused`, no bound evidence ->
 * `codex_review_test_evidence_missing`.
 *
 * The closed S19 set has no dedicated brief-size code, so an oversized built
 * brief uses `codex_review_spec_refused`: it is a refusal to produce the brief
 * for this spec, the same code used for spec-line refusals.
 */
export function buildCodexReviewBrief(
  input: CodexReviewBriefInput,
): CodexReviewBriefResult {
  const roleText = readRoleContract(input.config.codexReview.roleContractPath);

  // Hash the exact file bytes. Do not re-encode a decoded string: that would
  // change the digest for a BOM or any byte that is not valid UTF-8.
  const specBytes = Buffer.isBuffer(input.specBytes)
    ? input.specBytes
    : Buffer.from(input.specBytes);
  const specSha256 = createHash("sha256").update(specBytes).digest("hex");

  // Parse only the two selected lines. A leading BOM is removed from the
  // decoded text for line matching only; the hashed bytes are unchanged and
  // no extra text is emitted.
  const decoded = specBytes.toString("utf8");
  const specText = decoded.startsWith("\ufeff") ? decoded.slice(1) : decoded;
  const lines = specText.split(/\r?\n/);
  const threatLines = lines.filter((line) => line.startsWith("Threat model:"));
  if (threatLines.length !== 1) {
    throw new CodexReviewError("codex_review_spec_refused");
  }
  const threatLine = threatLines[0]!;
  const riskLine = lines.find((line) => line.startsWith("Risk class:")) ?? null;
  const riskClass =
    riskLine === null ? null : riskLine.replace(/^Risk class:\s*/, "");

  const evidence = collectTestEvidence(
    input.config,
    input.projectId,
    input.headTree,
  );
  if (evidence.length === 0) {
    throw new CodexReviewError("codex_review_test_evidence_missing");
  }

  const taskText = [
    `Review only the unapplied diff for the approved candidate.`,
    `Project root: ${input.projectRoot}`,
    `Base commit: ${input.baseCommit}`,
    `Head commit: ${input.headCommit}`,
    `Base tree: ${input.baseTree}`,
    `Head tree: ${input.headTree}`,
    `Spec path: ${input.specPath}`,
    `Spec SHA-256: ${specSha256}`,
    ``,
    `Review only the unapplied git diff ${input.baseCommit}..${input.headCommit}.`,
    `Do not edit any file, do not commit, do not run tests, do not build,`,
    `do not install, and do not touch consent records or native review state.`,
    `Report each S# requirement as MET or NOT_MET with file:line findings.`,
    `Then include a SECURITY section listing security findings, or state`,
    `that there are none. The only overall result is the first line of your`,
    `worker_done body: exactly one line, Verdict: PASS or Verdict: FLAWS_FOUND.`,
    `Do not mix PASS or FLAWS_FOUND with the per-S# MET or NOT_MET ratings.`,
  ].join("\n");

  const threatSection = [
    "Threat model (verbatim from spec):",
    "```text",
    threatLine,
    "```",
  ].join("\n");

  const sections = [roleText, "## Task", taskText, threatSection];
  if (riskLine !== null) {
    sections.push(`Risk class (verbatim from spec):\n${riskLine}`);
  }
  sections.push(
    [
      "Bound test evidence (broker test-run logs for this project and head tree):",
      ...evidence.map(evidenceLine),
    ].join("\n"),
  );
  sections.push(
    [
      "Reporting:",
      `Send exactly one report with orca orchestration send --type worker_done,`,
      `using run ID ${input.runId} and the dispatch and task IDs from your`,
      `dispatch preamble. The body must start with exactly one line:`,
      `Verdict: PASS or Verdict: FLAWS_FOUND. Do not send any other message.`,
    ].join("\n"),
  );

  const brief = sections.join("\n\n");
  if (Buffer.byteLength(brief, "utf8") > CODEX_BRIEF_MAX_BYTES) {
    throw new CodexReviewError("codex_review_spec_refused");
  }

  return {
    brief,
    specSha256,
    riskClass,
    riskLine,
    effortFlags: effortFlagsForRiskClass(riskClass, input.config.codexReview.codexModel),
    evidence,
  };
}
