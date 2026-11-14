/**
 * `sandboxctl` must exit when the broker refuses a request, never hang.
 *
 * The NDJSON client connects eagerly at startup, so the socket is already open
 * by the time a command runs. A refusal throws out of the command switch while
 * that socket is still open, which keeps the event loop alive forever. The fix
 * closes the client on every exit path (try/finally around the switch); a
 * command that closes before reopening (doctor) is untouched.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..");
const CLI_DEADLINE_MS = 3_000;
const REFUSAL = "broker refused the request (refusal-exit test)";

interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

type Req = { id: string; operation: string };
type Sock = { write(d: string): number };

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

/**
 * A fake broker that answers exactly one newline-delimited JSON line per request
 * and KEEPS THE CONNECTION OPEN, like the real one (no end/close). With
 * `refusal` set, every operation fails with that message.
 */
function fakeBroker(refusal?: string): string {
  const socketPath = join(tmpdir(), `sandboxctl-exit-${randomUUID()}.sock`);
  // The receive buffer belongs to the connection, not to one read: a request
  // frame split across two reads must not be dropped.
  const partial = new WeakMap<object, string>();
  const reply = (sock: Sock, id: string, body: Record<string, unknown>) => {
    sock.write(`${JSON.stringify({ version: 1, id, ...body })}\n`);
  };
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      data(sock, chunk) {
        let buffer = (partial.get(sock) ?? "") + chunk.toString("utf8");
        let nl: number;
        while ((nl = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (line.trim().length === 0) continue;
          const req = JSON.parse(line) as Req;
          if (refusal !== undefined) {
            reply(sock, req.id, { ok: false, error: { code: "refused", message: refusal } });
            continue;
          }
          switch (req.operation) {
            case "listWorkers":
              reply(sock, req.id, {
                ok: true,
                result: {
                  workers: [{ workerName: "w-refusal-test", sessionID: "s1", projectID: "p1", state: "active" }],
                },
              });
              break;
            case "policy":
              reply(sock, req.id, { ok: true, result: { workerImage: "fake-image", socketPath } });
              break;
            case "metrics":
              reply(sock, req.id, {
                ok: true,
                result: { workersActive: 0, workersMax: 4, sessionsByState: {}, budgetExhausted: false },
              });
              break;
            default:
              reply(sock, req.id, {
                ok: false,
                error: { code: "unsupported", message: `unsupported operation: ${req.operation}` },
              });
          }
        }
        partial.set(sock, buffer);
      },
    },
  });
  cleanups.push(async () => {
    server.stop(true);
    await unlink(socketPath).catch(() => {});
  });
  return socketPath;
}

/** Run the real CLI against the fake broker, bounded by a hard deadline. */
async function runCli(argv: string[], socketPath: string): Promise<CliResult> {
  const child = Bun.spawn([process.execPath, "cli/sandboxctl", ...argv], {
    cwd: repoRoot,
    env: { ...process.env, BROKER_SOCKET: socketPath },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      resolve();
    }, CLI_DEADLINE_MS);
  });
  try {
    await Promise.race([child.exited, deadline]);
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exitCode: child.exitCode ?? -1, stdout, stderr, timedOut };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function assertNotHung(result: CliResult, invocation: string): void {
  if (result.timedOut) {
    throw new Error(`${invocation} hung: no exit within ${CLI_DEADLINE_MS} ms (the client socket stayed open)`);
  }
}

describe("sandboxctl exits when the broker refuses a request", () => {
  test("a refusal exits nonzero with the refusal on stderr", async () => {
    const socketPath = fakeBroker(REFUSAL);
    const result = await runCli(["list"], socketPath);
    assertNotHung(result, "sandboxctl list");
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(`sandboxctl: ${REFUSAL}`);
    expect(result.stdout.trim()).toBe("");
  }, 10_000);

  test("a successful list still prints its rows", async () => {
    const socketPath = fakeBroker();
    const result = await runCli(["list"], socketPath);
    assertNotHung(result, "sandboxctl list");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("w-refusal-test");
  }, 10_000);

  test("doctor keeps its own client path and reports OK", async () => {
    const socketPath = fakeBroker();
    const result = await runCli(["doctor"], socketPath);
    assertNotHung(result, "sandboxctl doctor");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("status: OK");
  }, 10_000);
});
