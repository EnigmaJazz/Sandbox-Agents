import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADVISOR_ALLOWED_OPERATIONS } from "../src/advisor-socket.ts";
import { defaultConfig } from "../src/config.ts";
import type { SpawnFn, SpawnResult } from "../src/msb.ts";
import { buildServiceLogsOp } from "../src/service.ts";
import {
  readServiceLogs,
  SERVICE_LOG_MAX_ENTRY_BYTES,
  SERVICE_LOG_MAX_OUTPUT_BYTES,
  SERVICE_LOG_NAMES,
} from "../src/service-logs.ts";
import { StateError } from "../src/state.ts";
import { HOST_READ_OPERATIONS, ValidationError } from "../src/validation.ts";

const STATE = "NRestarts=2\nExecMainStatus=0\nActiveState=active\nSubState=running\nActiveEnterTimestamp=Tue 2026-12-22 08:47:11 GMT\n";
const at = (second: number, text: string): string =>
  `2026-12-22T08:00:${String(second).padStart(2, "0")}+00:00 host bun[1]: ${text}`;

let calls: { argv: string[]; maxOutputBytes?: number }[] = [];
/** `journal` holds the text as journalctl prints it with --reverse: newest entry first. */
function fakeSpawn(journal: string, over: { journal?: Partial<SpawnResult>; state?: Partial<SpawnResult> } = {}): SpawnFn {
  calls = [];
  return async (argv, opts) => {
    calls.push({ argv, maxOutputBytes: opts.maxOutputBytes });
    const base = { status: 0, stderr: "", timedOut: false, outputTruncated: false };
    return argv[0]!.endsWith("journalctl")
      ? { ...base, stdout: journal, ...over.journal }
      : { ...base, stdout: STATE, ...over.state };
  };
}
// biome-ignore lint: test access to a JSON answer
const read = (payload: Record<string, unknown>, spawn: SpawnFn): Promise<any> =>
  readServiceLogs(payload, { journalctl: "/usr/bin/journalctl", systemctl: "/usr/bin/systemctl", spawn });
const newestFirst = (...entries: string[]): string => `${[...entries].reverse().join("\n")}\n`;

describe("serviceLogs request", () => {
  test("uses one fixed argv for each program", async () => {
    await read({ service: "sandbox-broker" }, fakeSpawn(""));
    expect(calls.map((call) => call.argv)).toEqual([
      ["/usr/bin/systemctl", "--user", "show", "sandbox-broker.service", "--property=ActiveState,SubState,ActiveEnterTimestamp,NRestarts,ExecMainStatus"],
      ["/usr/bin/journalctl", "--user", "--unit", "sandbox-broker.service", "--since=-1h", "--reverse", "--no-pager", "--quiet", "--output=short-iso"],
    ]);
    expect(calls[1]!.maxOutputBytes).toBe(16 * 1024 * 1024);
  });

  test("accepts each listed service and window", async () => {
    expect([...SERVICE_LOG_NAMES]).toEqual(["sandbox-broker", "secure-opencode-v2", "secure-opencode-v2-reviewer", "opencode-go-proxy"]);
    for (const service of SERVICE_LOG_NAMES) {
      for (const since of ["15m", "1h", "6h", "24h", "7d"]) {
        expect(await read({ service, since }, fakeSpawn(""))).toMatchObject({ service, since, lines: [] });
        expect(calls[1]!.argv).toContain(`--since=-${since}`);
      }
    }
  });

  test("refuses every other value before a process starts", async () => {
    const service = "sandbox-broker";
    for (const payload of [
      {}, { service: "ssh" }, { service: "sandbox-broker.service" }, { service: "*" }, { service: ["sandbox-broker"] },
      { service: "toString" }, { service, since: "2h" }, { service, since: "yesterday" }, { service, since: null },
      { service, lines: 0 }, { service, lines: 501 }, { service, lines: 1.5 }, { service, lines: "5" },
      { service, contains: "" }, { service, contains: "x".repeat(201) }, { service, contains: "a\nb" }, { service, contains: 1 },
    ]) {
      const spawn = fakeSpawn("");
      await expect(read(payload, spawn)).rejects.toThrow(ValidationError);
      expect(calls).toEqual([]);
    }
  });
});

describe("serviceLogs answer", () => {
  test("returns the newest entries in time order, with the service state", async () => {
    const result = await read({ service: "sandbox-broker", lines: 2 }, fakeSpawn(newestFirst(at(1, "one"), at(2, "two"), at(3, "three"))));
    expect(result).toEqual({
      service: "sandbox-broker",
      state: { active: "active", sub: "running", activeSince: "Tue 2026-12-22 08:47:11 GMT", restarts: 2, lastExitStatus: 0 },
      since: "1h",
      matched: 3,
      lines: [at(2, "two"), at(3, "three")],
      linesTruncated: true,
      sourceTruncated: false,
      entriesCut: 0,
    });
  });

  test("keeps the lines of a multi-line entry together and in order", async () => {
    const multi = `${at(2, "first")}\n    second\n    third`;
    const result = await read({ service: "sandbox-broker" }, fakeSpawn(newestFirst(at(1, "one"), multi, at(3, "three"))));
    expect(result.lines).toEqual([at(1, "one"), multi, at(3, "three")]);
  });

  test("filters by literal text before it keeps the newest entries", async () => {
    const journal = newestFirst(at(1, "a.b hit"), at(2, "axb"), at(3, "a.b hit"), at(4, "none"));
    const result = await read({ service: "sandbox-broker", contains: "a.b", lines: 1 }, fakeSpawn(journal));
    expect(result).toMatchObject({ matched: 2, lines: [at(3, "a.b hit")], linesTruncated: true });
  });

  test("redacts secrets, and the filter cannot confirm a secret value", async () => {
    const journal = newestFirst(
      at(1, "password=hunter2"), at(2, '{"apiKey":"hunter2 x"}'), at(3, "Authorization: Bearer hunter2"),
      `${at(4, "token:")}\n    hunter2`,
    );
    const all = await read({ service: "sandbox-broker" }, fakeSpawn(journal));
    expect(all.lines.length).toBe(4);
    expect(JSON.stringify(all)).not.toContain("hunter2");
    expect(await read({ service: "sandbox-broker", contains: "hunter2" }, fakeSpawn(journal))).toMatchObject({ matched: 0, lines: [], linesTruncated: false });
  });

  test("redacts the whole of a quoted secret, also with spaces, escapes or no end quote", async () => {
    const cases: [string, string][] = [
      ['password="alpha beta" done', 'password="REDACTED" done'],
      ["db_password = 'alpha beta' done", "db_password = 'REDACTED' done"],
      ['{"apiKey":"alpha \\"beta"} done', '{"apiKey":"REDACTED"} done'],
      [String.raw`{"error":"{\"password\":\"alpha beta\"} done"}`, String.raw`{"error":"{\"password\":\"REDACTED\"} done"}`],
      [String.raw`{"error":"token: \"alpha \\\"beta\" done"}`, String.raw`{"error":"token: REDACTED"REDACTED\" done"}`], // the shared `redact` also takes the backslash
      ['secret="alpha beta', 'secret="REDACTED"'],
      ['authorization: "Bearer alpha beta" done', 'authorization: "REDACTED" done'],
    ];
    for (const [text, expected] of cases) {
      const result = await read({ service: "sandbox-broker" }, fakeSpawn(newestFirst(at(1, text))));
      expect(result.lines).toEqual([at(1, expected)]);
    }
  });

  test("redacts a quoted secret that continues on other lines of its entry", async () => {
    const journal = newestFirst(
      `${at(1, 'password="alpha')}\n    beta\\\n    gamma" done\n    next`,
      `${at(2, String.raw`{"m":"token=\"alpha`)}\n    beta\\" done"}`,
      `${at(3, "secret='alpha")}\n    beta`,
      at(4, "other"),
    );
    const all = await read({ service: "sandbox-broker" }, fakeSpawn(journal));
    expect(JSON.stringify(all)).not.toMatch(/alpha|beta|gamma/);
    expect(all.lines[0]).toBe(`${at(1, 'password="REDACTED" done')}\n    next`);
    expect(all.lines[1]).toContain("done");
    expect(all.lines[3]).toBe(at(4, "other"));
    expect(await read({ service: "sandbox-broker", contains: "beta" }, fakeSpawn(journal))).toMatchObject({ matched: 0 });
  });

  test("drops the partial oldest entry when the read limit cut the journal", async () => {
    const result = await read({ service: "sandbox-broker" }, fakeSpawn(`${at(3, "three")}\n${at(2, "tw")}`, { journal: { outputTruncated: true } }));
    expect(result).toMatchObject({ sourceTruncated: true, matched: 1, lines: [at(3, "three")] });
  });

  test("cuts one long entry and removes the oldest entries above the output cap", async () => {
    const long = await read({ service: "sandbox-broker" }, fakeSpawn(newestFirst(at(1, "é".repeat(SERVICE_LOG_MAX_ENTRY_BYTES)))));
    expect(long.entriesCut).toBe(1);
    expect(Buffer.byteLength(long.lines[0])).toBeLessThanOrEqual(SERVICE_LOG_MAX_ENTRY_BYTES);
    expect(long.lines[0]).not.toContain("\uFFFD");

    const entries = Array.from({ length: 40 }, (_, i) => at(i, "x".repeat(4000)));
    const result = await read({ service: "sandbox-broker" }, fakeSpawn(newestFirst(...entries)));
    expect(result.linesTruncated).toBe(true);
    expect(result.lines.at(-1)).toBe(entries.at(-1));
    expect(result.lines.length).toBeGreaterThan(10);
    expect(result.lines.reduce((sum: number, line: string) => sum + Buffer.byteLength(line) + 1, 0)).toBeLessThanOrEqual(SERVICE_LOG_MAX_OUTPUT_BYTES);
  });

  test("a failed, timed-out or unexpected read is an error, not an empty log", async () => {
    for (const over of [
      { journal: { status: 1, stderr: "password=hunter2 failed" } }, { journal: { timedOut: true, status: null } },
      { journal: { stdout: "no timestamp\n" } }, { state: { status: 1 } }, { state: { stdout: "ActiveState=active\n" } },
      { state: { outputTruncated: true } }, { state: { stdout: `${STATE}garbage\n` } }, { state: { stdout: `${STATE}ActiveState=failed\n` } },
    ]) {
      const error = await read({ service: "sandbox-broker" }, fakeSpawn("", over)).catch((e) => e);
      expect(error).toBeInstanceOf(StateError);
      expect(error.message).not.toContain("hunter2");
    }
  });
});

describe("serviceLogs access", () => {
  // The worker image has no systemd. The operation checks that each program exists, and `spawn` is a fake.
  const bin = mkdtempSync(join(tmpdir(), "service-logs-"));
  for (const name of ["journalctl", "systemctl"]) writeFileSync(join(bin, name), "");
  afterAll(() => rmSync(bin, { recursive: true, force: true }));
  const program = (name: string) => ({ enabled: true, binary: join(bin, name) });
  const ctx = (agent: string | undefined, spawn: SpawnFn) => {
    const defaults = defaultConfig();
    const config = { ...defaults, hostRead: { ...defaults.hostRead, serviceLogs: program("journalctl"), serviceStatus: program("systemctl") } };
    return { config, store: { get: () => (agent ? { agent } : undefined) }, git: { spawn } } as never;
  };
  const request = (payload: unknown) => ({ id: "1", operation: "hostServiceLogs", sessionID: "ses_1", payload }) as never;

  test("is a read operation and is not on the advisor socket", () => {
    expect(HOST_READ_OPERATIONS).toContain("hostServiceLogs");
    expect(ADVISOR_ALLOWED_OPERATIONS.has("hostServiceLogs")).toBe(false);
  });

  test("the operation refuses unknown keys and a disabled program", async () => {
    const spawn = fakeSpawn(newestFirst(at(1, "one")));
    const context = ctx("gentle-orchestrator", spawn);
    expect(await buildServiceLogsOp(context)(request({ service: "sandbox-broker" }))).toMatchObject({ lines: [at(1, "one")] });
    calls = [];
    await expect(buildServiceLogsOp(context)(request({ service: "sandbox-broker", unit: "ssh" }))).rejects.toThrow(ValidationError);
    const off = ctx("gentle-orchestrator", spawn) as unknown as { config: ReturnType<typeof defaultConfig> };
    off.config = { ...off.config, hostRead: { ...off.config.hostRead, serviceLogs: { ...program("journalctl"), enabled: false } } };
    await expect(buildServiceLogsOp(off as never)(request({ service: "sandbox-broker" }))).rejects.toThrow(StateError);
    expect(calls).toEqual([]);
  });
});
