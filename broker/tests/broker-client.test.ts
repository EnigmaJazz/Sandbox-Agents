import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unlink } from "node:fs/promises";
import { BrokerClientError, createBrokerClient, OPERATION_TIMEOUT_MS } from "../../opencode/plugins/lib/broker-client.ts";
import { ORCA_ASK_SPAWN_TIMEOUT_MS, ORCA_PROBE_TIMEOUT_MS } from "../src/orca.ts";

describe("broker-client NDJSON framing", () => {
  test("testRun client timeout exceeds the broker's maximum runner timeout", () => {
    // broker/src/config.ts:406 validates runner timeouts up to 600000 ms.
    expect(OPERATION_TIMEOUT_MS.testRun).toBeDefined();
    expect(OPERATION_TIMEOUT_MS.testRun).toBeGreaterThan(600_000);
  });

  test("the stage finish waits for the runners: its client timeout exceeds the maximum runner timeout", () => {
    // Q205: prepareResult runs the stage test runners (D30) before it answers. The 30 s default gave a false timeout.
    expect(OPERATION_TIMEOUT_MS.prepareResult).toBeGreaterThan(600_000);
  });

  test("resolves a response fragmented across multiple socket reads", async () => {
    const socketPath = join(tmpdir(), `broker-client-${randomUUID()}.sock`);
    const server = Bun.listen({ unix: socketPath, socket: { data(sock, chunk) {
      const nl = chunk.indexOf(0x0a);
      if (nl < 0) return;
      const req = JSON.parse(chunk.subarray(0, nl).toString("utf8")) as { id: string };
      const frame = Buffer.from(`${JSON.stringify({ version: 1, id: req.id, ok: true, result: "x".repeat(64 * 1024) })}\n`);
      void (async () => { sock.write(frame.subarray(0, 10)); await Bun.sleep(10); sock.write(frame.subarray(10, 40)); await Bun.sleep(10); sock.write(frame.subarray(40)); })();
    } } });
    let client: Awaited<ReturnType<typeof createBrokerClient>> | null = null;
    try {
      client = await createBrokerClient({ socketPath, timeoutMs: 1500 });
      expect((await client.request("echoLarge", "session-1") as string).length).toBe(64 * 1024);
    } finally { client?.close(); server.stop(true); await unlink(socketPath).catch(() => {}); }
  });

  test("resolves a 250 KB frame and preserves UTF-8 split across chunks", async () => {
    const socketPath = join(tmpdir(), `broker-client-${randomUUID()}.sock`);
    const expected = `é-start-${"x".repeat(250 * 1024)}-終-end`;
    const server = Bun.listen({ unix: socketPath, socket: { data(sock, chunk) {
      const nl = chunk.indexOf(0x0a); if (nl < 0) return;
      const req = JSON.parse(chunk.subarray(0, nl).toString("utf8")) as { id: string };
      const frame = Buffer.from(`${JSON.stringify({ version: 1, id: req.id, ok: true, result: expected })}\n`, "utf8");
      const split = frame.indexOf(Buffer.from("é")) + 1;
      if (Buffer.concat([frame.subarray(0, split), frame.subarray(split)]).toString("utf8") !== `${JSON.stringify({ version: 1, id: req.id, ok: true, result: expected })}\n`) throw new Error("test frame splitting changed its bytes");
      void (async () => { sock.write(Buffer.from(frame.subarray(0, split))); await Bun.sleep(10); sock.write(Buffer.from(frame.subarray(split, split + 128 * 1024))); await Bun.sleep(10); sock.write(Buffer.from(frame.subarray(split + 128 * 1024))); })();
    } } });
    let client: Awaited<ReturnType<typeof createBrokerClient>> | null = null;
    try { client = await createBrokerClient({ socketPath, timeoutMs: 1500 }); expect(await client.request("large", "session-large")).toBe(expected); }
    finally { client?.close(); server.stop(true); await unlink(socketPath).catch(() => {}); }
  });

  test("rejects an unparseable response promptly and keeps the socket usable", async () => {
    const socketPath = join(tmpdir(), `broker-client-${randomUUID()}.sock`);
    let count = 0;
    const server = Bun.listen({ unix: socketPath, socket: { data(sock, chunk) {
      const nl = chunk.indexOf(0x0a); if (nl < 0) return;
      const req = JSON.parse(chunk.subarray(0, nl).toString("utf8")) as { id: string };
      count++;
      sock.write(count === 1 ? `{"version":1,"id":"${req.id}","ok":truX}\n` : `${JSON.stringify({ version: 1, id: req.id, ok: true, result: "alive" })}\n`);
    } } });
    let client: Awaited<ReturnType<typeof createBrokerClient>> | null = null;
    try {
      client = await createBrokerClient({ socketPath, timeoutMs: 1500 });
      const started = Date.now();
      await expect(client.request("malformed", "session-1")).rejects.toMatchObject({ name: "BrokerClientError", code: "malformed_response" } satisfies Partial<BrokerClientError>);
      expect(Date.now() - started).toBeLessThan(500);
      await expect(client.request("afterMalformed", "session-1")).resolves.toBe("alive");
    } finally { client?.close(); server.stop(true); await unlink(socketPath).catch(() => {}); }
  });

  test("discards a timed-out partial response so the next response resolves", async () => {
    const socketPath = join(tmpdir(), `broker-client-${randomUUID()}.sock`);
    let count = 0;
    const logs: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => logs.push(args.map((value) => typeof value === "string" ? value : JSON.stringify(value)).join(" "));
    const server = Bun.listen({ unix: socketPath, socket: { data(sock, chunk) {
      const nl = chunk.indexOf(0x0a); if (nl < 0) return;
      const req = JSON.parse(chunk.subarray(0, nl).toString("utf8")) as { id: string };
      count++;
      if (count === 1) {
        sock.write(`{"version":1,"id":"${req.id}","ok":true,"result":"secret`);
      } else {
        sock.write(`${JSON.stringify({ version: 1, id: req.id, ok: true, result: "alive" })}\n`);
      }
    } } });
    let client: Awaited<ReturnType<typeof createBrokerClient>> | null = null;
    try {
      client = await createBrokerClient({ socketPath, timeoutMs: 100 });
      await expect(client.request("partial", "session-1")).rejects.toMatchObject({ code: "timeout" });
      await expect(client.request("afterTimeout", "session-1")).resolves.toBe("alive");
      expect(logs.join("\n")).toContain("residualBytes");
      expect(logs.join("\n")).not.toContain("secret");
    } finally { console.warn = originalWarn; client?.close(); server.stop(true); await unlink(socketPath).catch(() => {}); }
  });

  test("logs unmatched response ids without rejecting unrelated requests", async () => {
    const socketPath = join(tmpdir(), `broker-client-${randomUUID()}.sock`);
    const logs: string[] = []; const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => logs.push(args.map((value) => typeof value === "string" ? value : JSON.stringify(value)).join(" "));
    const server = Bun.listen({ unix: socketPath, socket: { data(sock, chunk) {
      const nl = chunk.indexOf(0x0a); if (nl < 0) return;
      const req = JSON.parse(chunk.subarray(0, nl).toString("utf8")) as { id: string };
      void (async () => { sock.write(`${JSON.stringify({ version: 1, id: "late-or-duplicate-id", ok: true, result: null })}\n`); await Bun.sleep(10); sock.write(`${JSON.stringify({ version: 1, id: req.id, ok: true, result: "matched" })}\n`); })();
    } } });
    let client: Awaited<ReturnType<typeof createBrokerClient>> | null = null;
    try {
      client = await createBrokerClient({ socketPath, timeoutMs: 1500 });
      await expect(client.request("matched", "session-1")).resolves.toBe("matched");
      expect(logs.join("\n")).toContain("late-or-duplicate-id");
      expect(logs.join("\n")).toContain("pendingCount");
    } finally { console.warn = originalWarn; client?.close(); server.stop(true); await unlink(socketPath).catch(() => {}); }
  });
});

describe("Q171: orcaReport client deadline", () => {
  test("the ask budget exceeds the broker probe plus the CLI ask kill net", () => {
    expect(OPERATION_TIMEOUT_MS.orcaReport).toBe(130_000);
    expect(OPERATION_TIMEOUT_MS.orcaReport).toBeGreaterThan(
      ORCA_PROBE_TIMEOUT_MS + ORCA_ASK_SPAWN_TIMEOUT_MS,
    );
    // Only orcaReport gained an entry: the default path and other budgets are unchanged.
    expect(OPERATION_TIMEOUT_MS.exec).toBe(130_000);
    expect(OPERATION_TIMEOUT_MS.reviewDiffRead).toBe(10_000);
    expect(OPERATION_TIMEOUT_MS).not.toHaveProperty("default");
  });

  /**
   * Deterministic clock for the response deadline. The client arms its deadline
   * with `setTimeout(onTimeout, opTimeout)`; this fake records the requested
   * delay and fires callbacks only when the test advances virtual time. No real
   * long sleep and no dependence on the wall clock.
   */
  function installVirtualClock() {
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    let now = 0;
    let nextId = 1;
    const timers = new Map<number, { at: number; run: () => void }>();
    const delays: number[] = [];
    const setTimeoutFake = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      const id = nextId++;
      const wait = Number(delay ?? 0);
      delays.push(wait);
      timers.set(id, { at: now + wait, run: () => callback(...args) });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    const clearTimeoutFake = ((id?: unknown) => {
      if (typeof id === "number") timers.delete(id);
    }) as typeof clearTimeout;
    globalThis.setTimeout = setTimeoutFake;
    globalThis.clearTimeout = clearTimeoutFake;
    return {
      delays,
      advance(ms: number) {
        const target = now + ms;
        for (;;) {
          let next: { id: number; at: number; run: () => void } | undefined;
          for (const [id, timer] of timers) {
            if (timer.at <= target && (next === undefined || timer.at < next.at)) {
              next = { id, at: timer.at, run: timer.run };
            }
          }
          if (next === undefined) break;
          timers.delete(next.id);
          now = next.at;
          next.run();
        }
        now = target;
      },
      pending: () => timers.size,
      restore() {
        globalThis.setTimeout = realSetTimeout;
        globalThis.clearTimeout = realClearTimeout;
      },
    };
  }

  test("orcaReport's 130 s budget, not the 30 s default, governs a reply past 30 s", async () => {
    const socketPath = join(tmpdir(), `broker-client-${randomUUID()}.sock`);
    const pending = {
      type: "ask",
      delivered: true,
      answered: false,
      askState: "awaiting_reply",
      messageId: "msg_0123456789ab",
      status: 1,
      timedOut: false,
    };
    let frames = 0;
    let release: (() => void) | undefined;
    const deliver = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = Bun.listen({ unix: socketPath, socket: { data(sock, chunk) {
      const nl = chunk.indexOf(0x0a); if (nl < 0) return;
      frames += 1;
      const req = JSON.parse(chunk.subarray(0, nl).toString("utf8")) as { id: string };
      void deliver.then(() => {
        sock.write(`${JSON.stringify({ version: 1, id: req.id, ok: true, result: pending })}\n`);
      });
    } } });
    let client: Awaited<ReturnType<typeof createBrokerClient>> | null = null;
    let clock: ReturnType<typeof installVirtualClock> | null = null;
    try {
      client = await createBrokerClient({ socketPath, timeoutMs: 1500 });
      clock = installVirtualClock();
      let settled = 0;
      const request = client.request("orcaReport", "session-1");
      // Capture settlement as data so an early timeout never escapes as an
      // unhandled rejection while the clock is advanced.
      const outcome = request.then(
        (value) => {
          settled += 1;
          return { ok: true as const, value };
        },
        (error: unknown) => {
          settled += 1;
          return { ok: false as const, error };
        },
      );
      // (a) Advance past the OLD 30 s budget: no deadline may fire.
      clock.advance(60_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(settled).toBe(0);
      expect(clock.pending()).toBe(1);
      // (b) ONE response delivered before 130 s.
      release!();
      // (c) Exactly one resolution, no timeout, no retry.
      const result = await outcome;
      expect(result.ok).toBe(true);
      expect(result.ok ? result.value : undefined).toEqual(pending);
      expect(settled).toBe(1);
      // Deadline selection: the orcaReport budget was armed, never the 30 s default.
      expect(clock.delays).toContain(OPERATION_TIMEOUT_MS.orcaReport);
      expect(clock.delays).not.toContain(30_000);
      clock.advance(200_000);
      expect(settled).toBe(1);
      expect(clock.pending()).toBe(0);
      expect(frames).toBe(1);
    } finally {
      clock?.restore();
      client?.close();
      server.stop(true);
      await unlink(socketPath).catch(() => {});
    }
  });

  test("an operation without a budget entry still uses the client default", async () => {
    const socketPath = join(tmpdir(), `broker-client-${randomUUID()}.sock`);
    const server = Bun.listen({ unix: socketPath, socket: { data(sock, chunk) {
      const nl = chunk.indexOf(0x0a); if (nl < 0) return;
      const req = JSON.parse(chunk.subarray(0, nl).toString("utf8")) as { id: string };
      sock.write(`${JSON.stringify({ version: 1, id: req.id, ok: true, result: "default-ok" })}\n`);
    } } });
    let client: Awaited<ReturnType<typeof createBrokerClient>> | null = null;
    try {
      client = await createBrokerClient({ socketPath });
      await expect(client.request("unbudgetedOperation", "session-1")).resolves.toBe("default-ok");
    } finally { client?.close(); server.stop(true); await unlink(socketPath).catch(() => {}); }
  });
});
