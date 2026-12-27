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
import { mkdtempSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildOwnerProof, ensureOwnerCredential, readOwnerCredential } from "../../broker/src/owner-auth.ts";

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

// ---------------------------------------------------------------------------
// S1.7/S1.8/S1.9: the CLI over a CAPTURING fake broker. Every case is a real
// subprocess with an argv vector. The spy records the NDJSON request payload,
// so the integer, note and signed proof that reach the broker are observable.
// No real consent is used; the owner credential lives in a temp state dir.
// ---------------------------------------------------------------------------
interface Captured {
  operation: string;
  payload: Record<string, unknown>;
}
interface Reply {
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

function spyBroker(): {
  path: string;
  captured: Captured[];
  /** Open sockets, counted at accept time — not only sockets that sent a request. */
  readonly connections: number;
  reply(operation: string, value: Reply): void;
  close(): void;
} {
  const dir = mkdtempSync(join(tmpdir(), "sandboxctl-consent-spy-"));
  const socketPath = join(dir, "broker.sock");
  const captured: Captured[] = [];
  let connections = 0;
  const replies = new Map<string, Reply>();
  const partial = new WeakMap<object, string>();
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      open() {
        connections += 1;
      },
      data(sock, chunk) {
        let buffer = (partial.get(sock) ?? "") + chunk.toString("utf8");
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line.trim().length === 0) continue;
          const request = JSON.parse(line) as { id: string; operation: string; payload: Record<string, unknown> };
          captured.push({ operation: request.operation, payload: request.payload });
          const answer = replies.get(request.operation) ?? { ok: true, result: { records: [] } };
          sock.write(`${JSON.stringify({ version: 1, id: request.id, ...answer })}\n`);
        }
        partial.set(sock, buffer);
      },
    },
  });
  return {
    path: socketPath,
    captured,
    get connections() {
      return connections;
    },
    reply(operation, value) {
      replies.set(operation, value);
    },
    close() {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const credentialRoot = mkdtempSync(join(tmpdir(), "sandboxctl-consent-cred-"));
ensureOwnerCredential(credentialRoot);
const ownerSecret = readOwnerCredential(credentialRoot);
afterAll(() => rmSync(credentialRoot, { recursive: true, force: true }));

/**
 * Run the CLI against a live spy, feeding "y" to the owner confirmation.
 * The answer is written AFTER a short delay: with an immediately closed pipe,
 * readline can consume the buffered line before confirm() registers question().
 */
async function runCliAt(
  argv: string[],
  socketPath: string,
  options: { beforeAnswer?: () => void; env?: Record<string, string> } = {},
): Promise<CliRun> {
  const child = Bun.spawn([process.execPath, CLI, ...argv], {
    cwd: repoRoot,
    env: {
      ...process.env,
      BROKER_SOCKET: socketPath,
      BROKER_STATE_DIR: credentialRoot,
      ...(options.env ?? {}),
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  // A caller can change a clock-file fixture here, after the banner is printed
  // but before the owner answers, to exercise the day-agreement guard.
  options.beforeAnswer?.();
  child.stdin.write("y\n");
  const timer = setTimeout(() => child.kill("SIGKILL"), CLI_DEADLINE_MS);
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  clearTimeout(timer);
  return { status, signal: null, stdout, stderr };
}

describe("S1.7 end-to-end: --max-reviews reaches the broker as an integer", () => {
  test("accepted 2: payload integer 2, unchanged note, banner shows 2 PER LABEL", async () => {
    const spy = spyBroker();
    try {
      const run = await runCliAt(
        ["consent-record", repoRoot, "q108,q173", "owner note", "--max-reviews", "2"],
        spy.path,
      );
      assertCompleted(run, "consent-record --max-reviews 2");
      expect(spy.captured).toHaveLength(1);
      const request = spy.captured[0]!;
      expect(request.operation).toBe("reviewConsentRecord");
      expect(request.payload.maxReviews).toBe(2);
      expect(typeof request.payload.maxReviews).toBe("number");
      expect(request.payload.note).toBe("owner note");
      expect(request.payload.labels).toEqual(["q108", "q173"]);
      expect(request.payload.candidate).toBeUndefined();
      // Positive control for S1.7: the day is sent ONLY on the banner-shows-a-day
      // path, alongside the explicit budget and in the pre-Q175 field order.
      expect(Object.keys(request.payload)).toEqual([
        "projectDir",
        "labels",
        "note",
        "maxReviews",
        "expectedDay",
        "ownerProof",
      ]);
      expect(request.payload.expectedDay).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(run.stdout).toContain("2 PER LABEL");
      expect(run.stdout).toContain("q108");
      expect(run.stdout).toContain("q173");
      expect(run.stdout).toMatch(/day 20\d\d-\d\d-\d\d/);
      expect(run.stdout).toContain("end of that day");
      expect(run.stdout).toContain("does not authorize");
      expect(run.stdout).toContain("apply or commit");
    } finally {
      spy.close();
    }
  });

  test("--branch shows the full commit ID to the owner and sends it as expectedTip", async () => {
    const repo = mkdtempSync(join(tmpdir(), "sandboxctl-consent-tip-"));
    const git = (...args: string[]) =>
      spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@local", ...args], { encoding: "utf8" });
    const spy = spyBroker();
    try {
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "base");
      expect(git("branch", "feat").status).toBe(0);
      const tip = git("rev-parse", "refs/heads/feat").stdout.trim();
      expect(tip).toMatch(/^[0-9a-f]{40}$/);
      const run = await runCliAt(["consent-record", repo, "q108", "owner note", "--branch", "feat"], spy.path);
      assertCompleted(run, "consent-record --branch");
      expect(run.stdout).toContain(`branch feat at commit ${tip}`);
      expect(spy.captured[0]!.payload.expectedTip).toBe(tip);
    } finally {
      spy.close();
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("absent flag: the COMPLETE request is byte-identical to the legacy vector", async () => {
    const spy = spyBroker();
    try {
      const run = await runCliAt(["consent-record", repoRoot, "q108", "owner note"], spy.path);
      assertCompleted(run, "consent-record absent flag");
      expect(spy.captured).toHaveLength(1);
      const request = spy.captured[0]!;
      expect(request.operation).toBe("reviewConsentRecord");
      const payload = request.payload;
      // The plain banner shows no day, so the whole request — not just the
      // proof — must be the pre-Q175 shape: four fields, in this exact order.
      expect(Object.keys(payload)).toEqual(["projectDir", "labels", "note", "ownerProof"]);
      expect(payload.projectDir).toBe(repoRoot);
      expect(payload.labels).toEqual(["q108"]);
      expect(payload.note).toBe("owner note");
      expect(Object.hasOwn(payload, "expectedDay")).toBe(false);
      expect(Object.hasOwn(payload, "maxReviews")).toBe(false);
      const proof = payload.ownerProof as string;
      const issuedAt = new Date(Number(proof.split(".")[0]));
      const fields = { projectDir: repoRoot, labels: ["q108"], note: "owner note" };
      expect(proof).toBe(buildOwnerProof(ownerSecret, "reviewConsentRecord", fields, issuedAt));
      expect(proof).not.toBe(buildOwnerProof(ownerSecret, "reviewConsentRecord", { ...fields, maxReviews: 2 }, issuedAt));
      expect(run.stdout).not.toContain("PER LABEL");
      // The plain path prints no day key, so expectedDay has no confirmed value.
      expect(run.stdout).not.toMatch(/day \d{4}-\d{2}-\d{2}/);
    } finally {
      spy.close();
    }
  });

  test("boundary values 1 and 20 reach the broker as integers", async () => {
    for (const value of ["1", "20"]) {
      const spy = spyBroker();
      try {
        const run = await runCliAt(["consent-record", repoRoot, "q108", "owner note", "--max-reviews", value], spy.path);
        assertCompleted(run, `consent-record --max-reviews ${value}`);
        expect(spy.captured).toHaveLength(1);
        expect(spy.captured[0]!.payload.maxReviews).toBe(Number(value));
      } finally {
        spy.close();
      }
    }
  });

  test("every malformed form refuses before a broker request; a valid invocation is the control", async () => {
    const badForms: string[][] = [
      ["--max-reviews"],
      ["--max-reviews", "0"],
      ["--max-reviews", "21"],
      ["--max-reviews", "-1"],
      ["--max-reviews", "1.5"],
      ["--max-reviews", "1e2"],
      ["--max-reviews", "abc"],
      ["--max-reviews", "02"],
      ["--max-reviews", "2", "--max-reviews", "3"],
      ["--max-reviews", "2", "tail"],
      ["--max-reviews", "--commit", SHA40],
    ];
    for (const bad of badForms) {
      const spy = spyBroker();
      try {
        const run = await runCliAt(["consent-record", repoRoot, "q108", "owner note", ...bad], spy.path);
        assertCompleted(run, `consent-record ${bad.join(" ")}`);
        expect(run.status).not.toBe(0);
        expect(spy.captured).toHaveLength(0);
        // A grammar refusal must not even OPEN a socket, not merely avoid a
        // request: count connections at accept time.
        expect(spy.connections).toBe(0);
      } finally {
        spy.close();
      }
    }
    const spy = spyBroker();
    try {
      const run = await runCliAt(["consent-record", repoRoot, "q108", "owner note", "--max-reviews", "2"], spy.path);
      assertCompleted(run, "valid control");
      expect(spy.captured).toHaveLength(1);
    } finally {
      spy.close();
    }
  });

  test("consent-revoke refuses --max-reviews before any broker request", async () => {
    const spy = spyBroker();
    try {
      const run = await runCliAt(["consent-revoke", repoRoot, "q108", "why", "--max-reviews", "2"], spy.path);
      assertCompleted(run, "consent-revoke --max-reviews");
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("CONSENT_MAX_REVIEWS_UNSUPPORTED");
      expect(spy.captured).toHaveLength(0);
      expect(spy.connections).toBe(0);
    } finally {
      spy.close();
    }
  });

  test("--commit/--branch conflicts in both orders refuse as CONSENT_MAX_REVIEWS_CANDIDATE_UNSUPPORTED", async () => {
    const orders: string[][] = [
      ["--max-reviews", "2", "--commit", SHA40],
      ["--commit", SHA40, "--max-reviews", "2"],
      ["--max-reviews", "2", "--branch", "main"],
      ["--branch", "main", "--max-reviews", "2"],
    ];
    for (const order of orders) {
      const spy = spyBroker();
      try {
        const run = await runCliAt(["consent-record", repoRoot, "q108", "owner note", ...order], spy.path);
        assertCompleted(run, order.join(" "));
        expect(run.status).not.toBe(0);
        expect(run.stderr).toContain("CONSENT_MAX_REVIEWS_CANDIDATE_UNSUPPORTED");
        expect(spy.captured).toHaveLength(0);
        expect(spy.connections).toBe(0);
      } finally {
        spy.close();
      }
    }
  });

  test("--help documents the flag, the per-label rule, the range and the revoke exclusion", async () => {
    const run = await runCliAt(["--help"], deadSocket.path);
    assertCompleted(run, "--help");
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("--max-reviews <N>");
    expect(run.stdout).toContain("PER LABEL");
    expect(run.stdout).toContain("1 to 20");
    expect(run.stdout).toContain("does not accept");
  });
});

describe("S1.7 fix: typed refusals open no socket connection", () => {
  test("a missing budget value is CONSENT_MAX_REVIEWS_INVALID with zero connections; a valid value opens one", async () => {
    const spy = spyBroker();
    try {
      const bad = await runCliAt(["consent-record", repoRoot, "q108", "owner note", "--max-reviews"], spy.path);
      assertCompleted(bad, "missing value");
      expect(bad.status).not.toBe(0);
      expect(bad.stderr).toContain("CONSENT_MAX_REVIEWS_INVALID");
      // The spy counts accepted sockets, not just requests: a refusal must open
      // none, while the control below opens exactly one.
      expect(spy.connections).toBe(0);
      expect(spy.captured).toHaveLength(0);
    } finally {
      spy.close();
    }
    const control = spyBroker();
    try {
      const good = await runCliAt(
        ["consent-record", repoRoot, "q108", "owner note", "--max-reviews", "2"],
        control.path,
      );
      assertCompleted(good, "valid control");
      expect(good.status).toBe(0);
      expect(control.connections).toBe(1);
      expect(control.captured).toHaveLength(1);
    } finally {
      control.close();
    }
  });

  test("consent-list refuses --max-reviews before opening a socket", async () => {
    const spy = spyBroker();
    try {
      const run = await runCliAt(["consent-list", repoRoot, "--max-reviews", "2"], spy.path);
      assertCompleted(run, "consent-list --max-reviews");
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("CONSENT_MAX_REVIEWS_UNSUPPORTED");
      expect(spy.connections).toBe(0);
      expect(spy.captured).toHaveLength(0);
    } finally {
      spy.close();
    }
  });

  test("every command except consent-record refuses --max-reviews before opening a socket", async () => {
    const commands: string[][] = [
      ["list", repoRoot],
      ["doctor"],
      ["status", "some-session"],
      ["metrics"],
      ["consent-revoke", repoRoot, "q108", "why"],
    ];
    for (const base of commands) {
      const spy = spyBroker();
      try {
        const run = await runCliAt([...base, "--max-reviews", "2"], spy.path);
        assertCompleted(run, `${base[0]} --max-reviews`);
        expect(run.status).not.toBe(0);
        expect(run.stderr).toContain("CONSENT_MAX_REVIEWS_UNSUPPORTED");
        expect(spy.connections).toBe(0);
        expect(spy.captured).toHaveLength(0);
      } finally {
        spy.close();
      }
    }
  });

  test("--help lists all four typed --max-reviews refusal codes", async () => {
    const run = await runCliAt(["--help"], deadSocket.path);
    assertCompleted(run, "--help");
    expect(run.status).toBe(0);
    for (const code of [
      "CONSENT_MAX_REVIEWS_INVALID",
      "CONSENT_MAX_REVIEWS_DUPLICATE",
      "CONSENT_MAX_REVIEWS_UNSUPPORTED",
      "CONSENT_MAX_REVIEWS_CANDIDATE_UNSUPPORTED",
    ]) {
      expect(run.stdout).toContain(code);
    }
  });
});

describe("SECURITY: the CLI sends the banner day; the broker owns the day", () => {
  const dayInZone = (date: Date, timeZone: string): string => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const part = (type: string): string => parts.find((item) => item.type === type)!.value;
    return `${part("year")}-${part("month")}-${part("day")}`;
  };
  const localDay = (date: Date): string =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  /** A zone whose calendar day differs from the broker host's at this instant. */
  const differingZone = (date: Date, brokerDay: string): string => {
    for (const zone of ["Pacific/Kiritimati", "Etc/GMT+12", "Asia/Tokyo", "America/New_York"]) {
      if (dayInZone(date, zone) !== brokerDay) return zone;
    }
    throw new Error("no test timezone crosses the broker's calendar day");
  };

  test("a CLI/broker day difference sends the banner day and reports CONSENT_DAY_CHANGED", async () => {
    // No test clock in the production CLI: the two processes differ only by TZ,
    // and the zones above span 26 hours, so one always crosses the broker day.
    const now = new Date();
    const brokerDay = localDay(now);
    const zone = differingZone(now, brokerDay);
    const cliDay = dayInZone(now, zone);
    const spy = spyBroker();
    spy.reply("reviewConsentRecord", {
      ok: false,
      error: {
        code: "policy",
        message: `the owner confirmed ${cliDay}, the broker records ${brokerDay} (CONSENT_DAY_CHANGED)`,
      },
    });
    try {
      const run = await runCliAt(
        ["consent-record", repoRoot, "q108", "owner note", "--max-reviews", "2"],
        spy.path,
        { env: { TZ: zone } },
      );
      assertCompleted(run, "CLI/broker day difference");
      expect(cliDay).not.toBe(brokerDay);
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("CONSENT_DAY_CHANGED");
      const bannerDay = /day (\d{4}-\d{2}-\d{2})/.exec(run.stdout)?.[1];
      expect(bannerDay).toBe(cliDay);
      const sent = spy.captured.find((captured) => captured.operation === "reviewConsentRecord");
      expect(sent?.payload.expectedDay).toBe(bannerDay);
    } finally {
      spy.close();
    }
  });

  test("the same day sends the broker's own day as expectedDay and records normally", async () => {
    const spy = spyBroker();
    try {
      const run = await runCliAt(
        ["consent-record", repoRoot, "q108", "owner note", "--max-reviews", "2"],
        spy.path,
      );
      assertCompleted(run, "unchanged day");
      expect(run.status).toBe(0);
      const sent = spy.captured.find((captured) => captured.operation === "reviewConsentRecord");
      expect(sent?.payload.expectedDay).toBe(localDay(new Date()));
      expect(run.stdout).toContain(`day ${localDay(new Date())}`);
    } finally {
      spy.close();
    }
  });
});

describe("S1.8 CLI half: the signed integer is the one the owner saw", () => {
  test("the proof binds exactly the budget shown in the banner", async () => {
    const spy = spyBroker();
    try {
      const run = await runCliAt(["consent-record", repoRoot, "q108", "owner note", "--max-reviews", "2"], spy.path);
      assertCompleted(run, "budget proof");
      expect(run.stdout).toContain("2 PER LABEL");
      const proof = spy.captured[0]!.payload.ownerProof as string;
      const issuedAt = new Date(Number(proof.split(".")[0]));
      const fields = { projectDir: repoRoot, labels: ["q108"], note: "owner note" };
      expect(proof).toBe(buildOwnerProof(ownerSecret, "reviewConsentRecord", { ...fields, maxReviews: 2 }, issuedAt));
      expect(proof).not.toBe(buildOwnerProof(ownerSecret, "reviewConsentRecord", { ...fields, maxReviews: 1 }, issuedAt));
      expect(proof).not.toBe(buildOwnerProof(ownerSecret, "reviewConsentRecord", { ...fields, maxReviews: 3 }, issuedAt));
      expect(proof).not.toBe(buildOwnerProof(ownerSecret, "reviewConsentRecord", fields, issuedAt));
    } finally {
      spy.close();
    }
  });
});

describe("S1.9 end-to-end: record, list, revoke and refusal through the CLI", () => {
  // This list is the observable result of record -> reserve -> finalize on two
  // slots: slot 1 is CONSUMED with stage audit, slot 2 is still pending.
  const lifecycle = {
    projectID: "repo",
    records: [
      {
        label: "q108",
        validUntil: "2026-12-13T23:59:59.999Z",
        events: [
          { event: "RECORDED", at: "2026-12-13T10:00:00.000Z", day: "2026-12-13", note: "owner", maxReviews: 2 },
          { event: "RESERVED", at: "2026-12-13T11:00:00.000Z", arm: 1, slot: 1, chainID: "chain-a", projectID: "repo", label: "q108", target: "reviewStart", day: "2026-12-13" },
          { event: "CONSUMED", at: "2026-12-13T11:05:00.000Z", arm: 1, slot: 1, chainID: "chain-a", projectID: "repo", label: "q108", target: "reviewStart", day: "2026-12-13", lineage: "lin-a", stage: { n: 1, attempt: 1, ref: "refs/opencode-sandbox/chain/c1/stage/1", commit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", baseline: "main" } },
          { event: "RESERVED", at: "2026-12-13T12:00:00.000Z", arm: 1, slot: 2, chainID: "chain-b", projectID: "repo", label: "q108", target: "reviewStart", day: "2026-12-13" },
        ],
        // The broker renders status, expiry and spendable count; the CLI never
        // computes them from its own clock or time zone.
        armStatus: [
          { arm: 1, capacity: 2, used: 2, remaining: 0, spendable: true, status: "active", until: "2026-12-13T23:59:59.999Z" },
        ],
      },
      {
        label: "q173",
        validUntil: "2026-12-13T23:59:59.999Z",
        events: [{ event: "RECORDED", at: "2026-12-13T10:00:00.000Z", day: "2026-12-13", note: "owner", maxReviews: 2 }],
        armStatus: [
          { arm: 1, capacity: 2, used: 0, remaining: 2, spendable: true, status: "active", until: "2026-12-13T23:59:59.999Z" },
        ],
      },
    ],
  };

  test("list shows both labels, capacity, distinct slot chains, pending/success and remaining", async () => {
    const spy = spyBroker();
    spy.reply("reviewConsentList", { ok: true, result: lifecycle });
    try {
      const record = await runCliAt(["consent-record", repoRoot, "q108,q173", "owner note", "--max-reviews", "2"], spy.path);
      assertCompleted(record, "record");
      expect(record.stdout).toContain("2 PER LABEL");
      const list = await runCliAt(["consent-list", repoRoot], spy.path);
      assertCompleted(list, "list");
      expect(list.status).toBe(0);
      expect(list.stdout).toContain("q108");
      expect(list.stdout).toContain("q173");
      expect(list.stdout).toContain("capacity 2");
      expect(list.stdout).toContain("chain-a");
      expect(list.stdout).toContain("chain-b");
      expect(list.stdout).toContain("CONSUMED");
      expect(list.stdout).toContain("pending");
      expect(list.stdout).toContain("used 2/2");
      expect(list.stdout).toContain("remaining 0");
      expect(list.stdout).toContain("remaining 2");
      expect(list.stdout).toContain("stage 1.1");
    } finally {
      spy.close();
    }
  });

  test("revoke runs through the CLI and a later record is refused", async () => {
    const spy = spyBroker();
    try {
      const record = await runCliAt(["consent-record", repoRoot, "q108", "owner note", "--max-reviews", "2"], spy.path);
      assertCompleted(record, "record");
      expect(spy.captured.filter((c) => c.operation === "reviewConsentRecord")).toHaveLength(1);
      const revoke = await runCliAt(["consent-revoke", repoRoot, "q108", "scope revised"], spy.path);
      assertCompleted(revoke, "revoke");
      expect(spy.captured.filter((c) => c.operation === "reviewConsentRevoke")).toHaveLength(1);
      spy.reply("reviewConsentRecord", {
        ok: false,
        error: { code: "policy", message: "consent for q108 is already active (CONSENT_DUPLICATE_ACTIVE)" },
      });
      const refused = await runCliAt(["consent-record", repoRoot, "q108", "owner note", "--max-reviews", "2"], spy.path);
      assertCompleted(refused, "refused record");
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain("CONSENT_DUPLICATE_ACTIVE");
    } finally {
      spy.close();
    }
  });
});

describe("S1.7 fix2: the typed budget refusal precedes the force-release TTY guard", () => {
  test("a noninteractive force-release with --max-reviews reports the budget refusal first", () => {
    const run = runCli(["force-release", "s1", "--max-reviews", "2"]);
    assertCompleted(run, "force-release --max-reviews 2");
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("CONSENT_MAX_REVIEWS_UNSUPPORTED");
    expect(run.stderr).not.toContain("interactive terminal");
  });

  test("a noninteractive force-release without the flag keeps the TTY refusal", () => {
    const run = runCli(["force-release", "s1"]);
    assertCompleted(run, "force-release");
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("interactive terminal");
  });
});

describe("Q201 end-to-end: --paths through the CLI", () => {
  test("the banner shows each pattern and the request carries the signed list", async () => {
    const spy = spyBroker();
    try {
      const run = await runCliAt(
        ["consent-record", repoRoot, "q201", "owner note", "--paths", "src/review-*.ts,tests/**", "--max-reviews", "6"],
        spy.path,
      );
      assertCompleted(run, "consent-record --paths");
      const payload = spy.captured[0]!.payload;
      expect(payload.paths).toEqual(["src/review-*.ts", "tests/**"]);
      expect(run.stdout).toContain("  - src/review-*.ts\n  - tests/**");
      const proof = String(payload.ownerProof);
      expect(
        buildOwnerProof(
          ownerSecret,
          "reviewConsentRecord",
          { projectDir: repoRoot, labels: ["q201"], note: "owner note", maxReviews: 6, paths: payload.paths as string[] },
          new Date(Number(proof.split(".")[0])),
        ),
      ).toBe(proof);
    } finally {
      spy.close();
    }
  });

  test("--paths on another command, or twice, opens no socket", async () => {
    for (const [argv, code] of [
      [["consent-list", repoRoot, "--paths", "a"], "CONSENT_PATHS_UNSUPPORTED"],
      [["consent-revoke", repoRoot, "q201", "n", "--paths", "a"], "CONSENT_PATHS_UNSUPPORTED"],
      [["consent-record", repoRoot, "q201", "n", "--paths", "a", "--paths", "b"], "CONSENT_PATHS_DUPLICATE"],
    ] as const) {
      const spy = spyBroker();
      try {
        const run = await runCliAt([...argv], spy.path);
        expect(run.status).not.toBe(0);
        expect(run.stderr).toContain(code);
        expect(spy.connections).toBe(0);
      } finally {
        spy.close();
      }
    }
  });
});
