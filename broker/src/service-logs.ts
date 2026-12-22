/**
 * Read-only logs of the owner's own user services (`hostServiceLogs`).
 *
 * - The service list is a constant; another name is refused before a process starts.
 * - Both programs get a fixed argv. `--reverse` prints the newest entry first, so
 *   the read limit removes only the oldest entries.
 * - Redaction runs before the `contains` filter: a filter cannot confirm a secret value.
 */
import { capAndRedactWithFlag } from "./gitops.ts";
import { redactOutput } from "./logging.ts";
import type { SpawnFn } from "./msb.ts";
import { StateError } from "./state.ts";
import { assertMaxBytes, assertNoControlChars, ValidationError } from "./validation.ts";

export const SERVICE_LOG_NAMES = ["sandbox-broker", "secure-opencode-v2", "secure-opencode-v2-reviewer", "opencode-go-proxy"] as const;
export const SERVICE_LOG_WINDOWS = ["15m", "1h", "6h", "24h", "7d"] as const;
export const SERVICE_LOG_MAX_LINES = 500;
export const SERVICE_LOG_DEFAULT_LINES = 200;
export const SERVICE_LOG_MAX_FILTER_BYTES = 200;
export const SERVICE_LOG_MAX_ENTRY_BYTES = 8 * 1024;
export const SERVICE_LOG_MAX_OUTPUT_BYTES = 64 * 1024;
/** Kept in memory; the spawn wrapper drains and discards the rest. Seven days of broker logs are about 14 MB. */
const MAX_READ_BYTES = 16 * 1024 * 1024;
const STATE_PROPERTIES = ["ActiveState", "SubState", "ActiveEnterTimestamp", "NRestarts", "ExecMainStatus"] as const;
/** The start of one entry in `--output=short-iso`; journalctl indents the other lines of a multi-line entry. */
const ENTRY_START_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:?\d{2} /;

export interface ServiceLogsOptions {
  journalctl: string;
  systemctl: string;
  spawn: SpawnFn;
}

async function run(options: ServiceLogsOptions, argv: string[], what: string, maxOutputBytes: number) {
  const result = await options.spawn(argv, { timeoutMs: 30_000, maxOutputBytes });
  if (result.timedOut) throw new StateError(`${what}: timed out`);
  if (result.status !== 0) throw new StateError(`${what}: ${redactOutput(result.stderr).trim().slice(0, 500)}`);
  return result;
}

async function readState(options: ServiceLogsOptions, unit: string) {
  const what = `cannot read the state of ${unit}`;
  const { stdout, outputTruncated } = await run(options, [options.systemctl, "--user", "show", unit, `--property=${STATE_PROPERTIES.join(",")}`], what, 16 * 1024);
  const pairs = stdout.split("\n").filter(Boolean).map((line) => /^([^=]+)=(.*)$/.exec(line)?.slice(1) ?? []);
  const values = new Map(pairs as [string, string][]);
  const [active, sub, since, restarts, exit] = STATE_PROPERTIES.map((name) => values.get(name));
  if (outputTruncated === true || pairs.length !== STATE_PROPERTIES.length || !active || !sub || since === undefined || !/^\d+$/.test(restarts ?? "") || !/^\d+$/.test(exit ?? "")) {
    throw new StateError(`${what}: unexpected output`);
  }
  // systemd prints an empty start time for a service that did not start since the last boot.
  return { active, sub, activeSince: since === "" ? null : since, restarts: Number(restarts), lastExitStatus: Number(exit) };
}

/** Split journal text into entries. The order stays the same: newest first. */
function splitEntries(text: string): string[] {
  const entries: string[][] = [];
  for (const line of text.replace(/\n$/, "").split("\n")) {
    if (ENTRY_START_RE.test(line)) entries.push([line]);
    else if (entries.length > 0) entries.at(-1)!.push(line);
    else if (line !== "") throw new StateError("cannot read the service log: unexpected output");
  }
  return entries.map((lines) => lines.join("\n"));
}

/**
 * Redact one complete entry. The redactor ends a quoted value at a newline, which is right for a diff but
 * not for one log entry. A vertical tab stands in for the newline: the rules see it as normal space.
 */
function redactEntry(entry: string): string {
  return redactOutput(entry.replaceAll("\n", "\v")).replaceAll("\v", "\n");
}

/** Validate the whole request before the first process starts. */
export async function readServiceLogs(payload: Record<string, unknown>, options: ServiceLogsOptions): Promise<Record<string, unknown>> {
  const { service, since = "1h", lines = SERVICE_LOG_DEFAULT_LINES, contains } = payload;
  if (!(SERVICE_LOG_NAMES as readonly unknown[]).includes(service)) throw new ValidationError(`service must be one of: ${SERVICE_LOG_NAMES.join(", ")}`);
  if (!(SERVICE_LOG_WINDOWS as readonly unknown[]).includes(since)) throw new ValidationError(`since must be one of: ${SERVICE_LOG_WINDOWS.join(", ")}`);
  if (typeof lines !== "number" || !Number.isInteger(lines) || lines < 1 || lines > SERVICE_LOG_MAX_LINES) {
    throw new ValidationError(`lines must be an integer from 1 through ${SERVICE_LOG_MAX_LINES}`);
  }
  if (contains !== undefined) {
    if (typeof contains !== "string" || contains.length === 0) throw new ValidationError("contains must be a non-empty string");
    assertMaxBytes(contains, SERVICE_LOG_MAX_FILTER_BYTES, "contains");
    assertNoControlChars(contains, "contains");
  }

  const unit = `${service}.service`;
  const state = await readState(options, unit);
  const journal = await run(options, [
    options.journalctl, "--user", "--unit", unit, `--since=-${since}`, "--reverse", "--no-pager", "--quiet", "--output=short-iso",
  ], `cannot read the log of ${unit}`, MAX_READ_BYTES);
  const sourceTruncated = journal.outputTruncated === true;
  const entries = splitEntries(journal.stdout);
  // The read limit can cut the last (oldest) entry in the middle of a value.
  if (sourceTruncated) entries.pop();

  const matches = entries.map(redactEntry).filter((entry) => contains === undefined || entry.includes(contains));
  const kept: string[] = [];
  let bytes = 0;
  let entriesCut = 0;
  for (const match of matches.slice(0, lines)) {
    const entry = capAndRedactWithFlag(match, SERVICE_LOG_MAX_ENTRY_BYTES);
    bytes += Buffer.byteLength(entry.text, "utf8") + 1;
    if (bytes > SERVICE_LOG_MAX_OUTPUT_BYTES) break;
    if (entry.truncated) entriesCut++;
    kept.push(entry.text);
  }
  return {
    service, state, since,
    matched: matches.length,
    lines: kept.reverse(),
    linesTruncated: kept.length < matches.length,
    sourceTruncated,
    entriesCut,
  };
}
