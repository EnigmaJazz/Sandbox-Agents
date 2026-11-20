/**
 * Q162 q162-4: END-TO-END coverage of the `sandboxctl` consent CLI surface.
 *
 * Why this file exists. The q162-3 red run for the CLI surface was STRUCTURAL
 * only: the parser module did not exist, so the unit file failed to load and
 * zero test bodies executed. Under this repository's standard that is not a
 * valid red — a load error proves the symbol is missing, not that the behaviour
 * is missing. These tests drive the REAL entry point as a subprocess over an
 * argv vector (no shell string anywhere) and assert on observable output, so
 * every assertion below can fail for a behavioural reason on a binary that
 * lacks the selector:
 *
 *   - the refusal is emitted, and the pre-fix CLI instead fails later, at the
 *     client connection, with a different message and an empty stdout;
 *   - `--help` documents the selector and the recording-time pin, and the
 *     pre-fix help simply does not contain those lines (content absence, same
 *     exit code).
 *
 * Hermetic by construction: the socket path points at a path that does not
 * exist inside a fresh temp directory, so no live broker and no owner
 * credential are ever involved. The observable under test is therefore the
 * CLI's own validation and its own output — a client that fails closed after
 * the grammar is the expected, correct outcome here.
 *
 * Every negative assertion carries its positive control in this same file.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..");
const CLI = "cli/sandboxctl";
const CLI_DEADLINE_MS = 15_000;

/** The full lowercase commit id the selector accepts. */
const SHA40 = "0123456789abcdef0123456789abcdef01234567";
/** The same value uppercased: legal git, illegal selector input (never normalized). */
const SHA40_UPPER = SHA40.toUpperCase();

/** A socket path that cannot exist, so every run exercises only the CLI. */
const deadSocket = (() => {
  const dir = mkdtempSync(join(tmpdir(), "sandboxctl-consent-e2e-"));
  return { path: join(dir, "no-broker.sock"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
})();

afterAll(() => deadSocket.cleanup());

interface CliRun {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/** Run the real CLI as a subprocess: argv vector, exact env, no shell. */
function runCli(argv: string[]): CliRun {
  const result = spawnSync(process.execPath, [CLI, ...argv], {
    cwd: repoRoot,
    encoding: "utf8",
    // stdin ignored: no run below may reach the interactive confirmation, and a
    // client that does would time out rather than silently "succeed".
    stdio: ["ignore", "pipe", "pipe"],
    timeout: CLI_DEADLINE_MS,
    env: { ...process.env, BROKER_SOCKET: deadSocket.path },
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

/**
 * The grammar-refusal markers. A run that shows NONE of these got past the
 * selector grammar and failed later (the client's fail-closed connect).
 */
const GRAMMAR_MARKERS = ["lowercase 40-hex", "case is never normalized", "exactly one of --commit or --branch"];
const grammarRefused = (run: CliRun): boolean => GRAMMAR_MARKERS.some((marker) => run.stderr.includes(marker));

/** Premise check shared by every case: the process ran to completion. */
function assertCompleted(run: CliRun, invocation: string): void {
  if (run.status === null) {
    throw new Error(
      `${invocation} did not exit within ${CLI_DEADLINE_MS} ms (signal=${String(run.signal)}) — stderr: ${run.stderr}`,
    );
  }
}

describe("q162 E2E: the CLI refuses a malformed --commit selector", () => {
  test("an UPPERCASE 40-hex value exits nonzero with the lowercase-40-hex refusal and no broker contact", () => {
    const invocation = `${CLI} consent-record <dir> change-a note --commit ${SHA40_UPPER}`;
    const run = runCli(["consent-record", repoRoot, "change-a", "owner confirmed the direct commit", "--commit", SHA40_UPPER]);
    assertCompleted(run, invocation);

    // Behavioural assertion 1: the typed refusal text, naming its own rule.
    expect(run.stderr).toContain("--commit requires the full lowercase 40-hex commit id");
    expect(run.stderr).toContain("case is never normalized");
    // The offending value is echoed so the owner can see what was refused.
    expect(run.stderr).toContain(SHA40_UPPER);
    // Behavioural assertion 2: nonzero exit.
    expect(run.status).not.toBe(0);
    // Behavioural assertion 3: the grammar runs BEFORE any broker contact, so the
    // client's own fail-closed message must be absent. A CLI without the selector
    // has no way to produce this shape: it proceeds and fails at the connection
    // (or, on an exit-0 path, prints the statement with the value as note text).
    expect(run.stderr).not.toContain("Failed to connect");
    expect(run.stdout).not.toContain("Note:");
  });

  test("POSITIVE CONTROL: the same command with the lowercase value passes the grammar and fails only at the client", () => {
    const invocation = `${CLI} consent-record <dir> change-a note --commit ${SHA40}`;
    const run = runCli(["consent-record", repoRoot, "change-a", "owner confirmed the direct commit", "--commit", SHA40]);
    assertCompleted(run, invocation);

    // No grammar refusal: the value is accepted verbatim.
    expect(grammarRefused(run)).toBe(false);
    expect(run.stderr).not.toContain("lowercase 40-hex");
    // It reached the broker-contact stage, which fails closed in this environment.
    expect(run.status).not.toBe(0);
    expect(run.stderr.trim().length).toBeGreaterThan(0);
    // ... and the failure is the client's, not a selector refusal.
    expect(run.stderr).toContain("sandboxctl:");
    expect(run.stderr).toMatch(/Failed to connect|connect/i);
  });
});

describe("q162 E2E: the CLI refuses two selectors on one statement", () => {
  test("--commit X --branch Y exits nonzero with the exactly-one refusal and no broker contact", () => {
    const invocation = `${CLI} consent-record <dir> change-a note --commit ${SHA40} --branch main`;
    const run = runCli([
      "consent-record",
      repoRoot,
      "change-a",
      "owner confirmed the direct commit",
      "--commit",
      SHA40,
      "--branch",
      "main",
    ]);
    assertCompleted(run, invocation);

    expect(run.stderr).toContain("a consent statement accepts exactly one of --commit or --branch, not both");
    expect(run.status).not.toBe(0);
    expect(run.stderr).not.toContain("Failed to connect");
    expect(run.stdout).not.toContain("Note:");
  });

  test("POSITIVE CONTROL: either selector alone is not refused as ambiguous", () => {
    const commitOnly = runCli([
      "consent-record",
      repoRoot,
      "change-a",
      "owner confirmed the direct commit",
      "--commit",
      SHA40,
    ]);
    assertCompleted(commitOnly, `${CLI} consent-record <dir> change-a note --commit <sha40>`);
    expect(commitOnly.stderr).not.toContain("exactly one of --commit or --branch");

    const branchOnly = runCli([
      "consent-record",
      repoRoot,
      "change-a",
      "owner confirmed the branch tip",
      "--branch",
      "main",
    ]);
    assertCompleted(branchOnly, `${CLI} consent-record <dir> change-a note --branch main`);
    expect(branchOnly.stderr).not.toContain("exactly one of --commit or --branch");
  });
});

describe("q162 E2E: the usage text documents the selector and the pin", () => {
  test("--help prints the [--commit <sha40> | --branch <name>] grammar and states recording-time pinning", () => {
    const run = runCli(["--help"]);
    assertCompleted(run, `${CLI} --help`);
    expect(run.status).toBe(0);
    const help = run.stdout;

    // The grammar, for both statement commands.
    const selectorLines = help.split("\n").filter((line) => line.includes("[--commit <sha40> | --branch <name>]"));
    expect(selectorLines).toHaveLength(2);
    expect(help).toContain("consent-record <projectDir>");
    expect(help).toContain("consent-revoke <projectDir>");

    // The pin rule: a branch is resolved at recording, never at consumption.
    expect(help).toContain("CURRENT tip is resolved and pinned at");
    expect(help).toContain("recording");
    // The refusal is documented where the owner reads it, not just in code.
    expect(help).toContain("--commit");
    expect(help).toContain("full lowercase commit id");
  });

  test("POSITIVE CONTROL: the pre-existing command surface is still documented", () => {
    const run = runCli(["--help"]);
    assertCompleted(run, `${CLI} --help`);
    expect(run.status).toBe(0);
    // Lines that must be present both before and after the selector existed: if
    // these vanished, the help assertions above would be meaningless.
    expect(run.stdout).toContain("consent-list <projectDir>");
    expect(run.stdout).toContain("doctor");
    expect(run.stdout).toContain("cleanup");
  });
});

describe("q162 E2E: the run is hermetic", () => {
  test("no broker socket exists at the configured path, so every case above tested the CLI alone", () => {
    // The premise of all three suites: a missing socket is what makes the
    // "failed at the client" outcome observable and deterministic.
    expect(existsSync(deadSocket.path)).toBe(false);
    expect(deadSocket.path).toContain("sandboxctl-consent-e2e-");
    // And an unrelated command over that same dead path really does fail closed
    // with the client message the positive control above keys on: if this text
    // disappeared, "passed the grammar" would stop being observable.
    const run = runCli(["list"]);
    assertCompleted(run, `${CLI} list`);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("sandboxctl:");
    expect(run.stderr).toMatch(/Failed to connect|connect/i);
  });
});
