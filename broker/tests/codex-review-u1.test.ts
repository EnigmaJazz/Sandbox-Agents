/**
 * Q195 U1 r1 blocker 1: the LIVE broker dispatch must route `codexReview`
 * through the guarded handler. These tests drive BrokerServer's dispatch path,
 * not a direct handler call. U5 changed the final case from the retired stub
 * code to the first real gate refusal for the unregistered `/repo`.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { Logger } from "../src/logging.ts";
import { BrokerServer, toBrokerError } from "../src/server.ts";
import type { BrokerRequestEnvelope } from "../src/types.ts";

const root = mkdtempSync(join(tmpdir(), "q195-u1-boundary-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const validPayload = {
  projectDir: "/repo",
  baseCommit: "a".repeat(40),
  headCommit: "b".repeat(40),
  specPath: "docs/specs/q195-host-codex-review-spec.md",
  runId: "run_0123456789ab",
};

interface PrivateServer {
  ctx: {
    store: { touch: (sessionID: string, patch: Record<string, unknown>) => unknown };
    git: { spawn: unknown };
  };
  dispatch: (req: BrokerRequestEnvelope) => Promise<unknown>;
}

function serverFor(label: string): { server: BrokerServer; internals: PrivateServer } {
  const server = new BrokerServer(
    defaultConfig({
      stateDir: join(root, `${label}-state`),
      socketPath: join(root, `${label}.sock`),
      readOnlyAgents: ["gentle-orchestrator"],
      failLoudUnexpectedErrors: true,
    }),
    new Logger({ toConsole: false }),
  );
  return { server, internals: server as unknown as PrivateServer };
}

function request(sessionID: string, payload: unknown, agent?: string): BrokerRequestEnvelope {
  return {
    version: 1,
    id: "req-1",
    operation: "codexReview",
    sessionID,
    ...(agent === undefined ? {} : { agent }),
    payload,
  } as BrokerRequestEnvelope;
}

async function refusal(server: BrokerServer, internals: PrivateServer, req: BrokerRequestEnvelope): Promise<Error> {
  try {
    await internals.dispatch.call(server, req);
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected codexReview dispatch to refuse");
}

function expectCode(error: Error, code: string): void {
  expect(error).toBeInstanceOf(Error);
  expect(Object.hasOwn(error, "code")).toBe(true);
  expect((error as Error & { code: unknown }).code).toBe(code);
  expect(error.message).toBe(code);
  expect(toBrokerError(error)).toEqual({ code, message: code });
}

describe("Q195 U1 r1: codexReview through the broker dispatch boundary", () => {
  test("unbound session is refused with codex_review_orchestrator_only before input validation", async () => {
    const { server, internals } = serverFor("unbound");
    const error = await refusal(server, internals, request("unbound-session", { ...validPayload, extra: 1 }));
    expectCode(error, "codex_review_orchestrator_only");
  });

  test("stored non-orchestrator is refused even when the envelope claims the orchestrator", async () => {
    const { server, internals } = serverFor("worker");
    internals.ctx.store.touch("worker-session", { agent: "worker", state: "HOST_READ_ONLY" });
    const error = await refusal(server, internals, request("worker-session", validPayload, "gentle-orchestrator"));
    expectCode(error, "codex_review_orchestrator_only");
  });

  test("stored orchestrator with an invalid payload is refused with codex_review_input_invalid", async () => {
    const { server, internals } = serverFor("invalid");
    internals.ctx.store.touch("invalid-session", { agent: "gentle-orchestrator", state: "HOST_READ_ONLY" });
    const error = await refusal(server, internals, request("invalid-session", { ...validPayload, extra: 1 }));
    expectCode(error, "codex_review_input_invalid");
  });

  test("stored orchestrator with the five-key payload is refused at the project gate with no OS call", async () => {
    // U5 wiring: /repo is not registered, so the guarded handler refuses at
    // the first gate check. No git, STATUS or Orca process is started.
    const { server, internals } = serverFor("valid");
    internals.ctx.store.touch("valid-session", { agent: "gentle-orchestrator", state: "HOST_READ_ONLY" });
    let spawns = 0;
    internals.ctx.git.spawn = () => {
      spawns += 1;
      throw new Error("unexpected OS call");
    };
    const error = await refusal(server, internals, request("valid-session", validPayload));
    expectCode(error, "codex_review_project_refused");
    expect(spawns).toBe(0);
  });
});
