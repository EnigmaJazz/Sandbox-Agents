/**
 * Q178-S4-3t: a successful review recover transfers lineage ownership to the
 * successor lineage the runtime reports, and only the predecessor's owner may
 * trigger the transfer. All identity comes from the broker session store.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  CAPTURE_LINEAGE_NON_OWNER,
  CAPTURE_LINEAGE_UNKNOWN,
  CaptureBindingError,
  readLineageOwner,
  recordLineageOwner,
  type LineageCloneRecord,
} from "../src/advisor-lineages.ts";
import { defaultConfig } from "../src/config.ts";
import { PolicyError } from "../src/policy.ts";
import { buildReviewRecoverOp, type SddOpContext } from "../src/sdd-service.ts";
import type { BrokerRequestEnvelope, SessionRecord } from "../src/types.ts";

const ORCH = "gentle-orchestrator";
const OWNER = "session-owner";
const OTHER = "session-other";
const PREDECESSOR = "review-aaaa1111bbbb2222";
const SUCCESSOR = "review-bbbb2222cccc3333";
const OTHER_SUCCESSOR = "review-cccc3333dddd4444";
const UNOWNED_PREDECESSOR = "review-dddd4444eeee5555";

const CLONE: LineageCloneRecord = {
  root: "/state/root",
  path: "/state/root/project/stage-1",
  projectID: "repo",
  chainID: "chain-1",
  n: 1,
  attempt: 1,
  ref: "refs/opencode-sandbox/chain/cabcdef123456/stage/1",
  result: "a".repeat(40),
};

/** A live-style recover result: the successor plus the returned predecessor. */
function recoveredResult(predecessor?: string): { status: number | null; json: unknown; stderr: string } {
  return {
    status: 0,
    json: {
      lineage_id: SUCCESSOR,
      ...(predecessor === undefined ? {} : { recovery: { predecessor_lineage_id: predecessor } }),
    },
    stderr: "",
  };
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface RecordedCall {
  method: string;
  payload: unknown;
}

interface Harness {
  ctx: SddOpContext;
  projectDir: string;
  stateDir: string;
  calls: RecordedCall[];
  req: (sessionID: string, extra?: Record<string, unknown>) => BrokerRequestEnvelope;
  setResult: (result: { status: number | null; json: unknown; stderr: string }) => void;
}

function setup(): Harness {
  const root = mkdtempSync(join(tmpdir(), "q178-recover-owner-"));
  roots.push(root);
  const projectDir = join(root, "repo");
  const stateDir = join(root, "state");
  mkdirSync(projectDir);
  const config = defaultConfig({
    stateDir,
    projects: [{ id: "repo", path: projectDir }],
    readOnlyAgents: [ORCH],
    sddRuntime: { legacySddEnabled: true },
  });
  const calls: RecordedCall[] = [];
  let result = recoveredResult(PREDECESSOR);
  const session = (sessionID: string): SessionRecord => ({
    sessionID,
    state: "HOST_READ_ONLY",
    agent: ORCH,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  const ctx = {
    config,
    store: {
      get: (sessionID: string) => (sessionID === OWNER || sessionID === OTHER ? session(sessionID) : undefined),
    },
    sddRuntime: {
      reviewRecover: (payload: unknown) => {
        calls.push({ method: "reviewRecover", payload });
        return Promise.resolve(result);
      },
    },
    pool: { allocations: [] },
    hostRead: { has: () => false },
    logger: {},
    resources: {},
    budget: {},
    adapter: {},
    git: { runnerMode: "planned", spawn: async () => ({ status: 0, stdout: "", stderr: "", timedOut: false }) },
  } as unknown as SddOpContext;
  const req = (sessionID: string, extra: Record<string, unknown> = {}): BrokerRequestEnvelope => ({
    version: 1,
    id: "req-reviewRecover",
    operation: "reviewRecover",
    sessionID,
    payload: { projectDir, ...extra },
  });
  const setResult = (next: { status: number | null; json: unknown; stderr: string }): void => {
    result = next;
  };
  return { ctx, projectDir, stateDir, calls, req, setResult };
}

function ownerPath(h: Harness, lineage: string): string {
  return join(h.stateDir, "advisor", "repo", "external-lineages", `${lineage}.owner`);
}

async function refusal(promise: Promise<unknown>): Promise<CaptureBindingError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(CaptureBindingError);
    return error as CaptureBindingError;
  }
  throw new Error("expected a CaptureBindingError refusal");
}

async function thrown(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return error as Error;
  }
  throw new Error("expected a rejection");
}

describe("review recover lineage ownership", () => {
  test("the predecessor's owner records the successor with its project and clone", async () => {
    const h = setup();
    recordLineageOwner(h.ctx, "repo", PREDECESSOR, OWNER, ORCH, CLONE);
    await buildReviewRecoverOp(h.ctx)(h.req(OWNER, { predecessorLineage: PREDECESSOR }));
    expect(h.calls.filter((call) => call.method === "reviewRecover")).toHaveLength(1);
    expect(readLineageOwner(h.ctx, "repo", SUCCESSOR)).toEqual({
      schema: "advisor-lineage-owner/v1",
      sessionID: OWNER,
      agent: ORCH,
      projectId: "repo",
      clone: CLONE,
    });
  });

  test("a different session is refused and reviewRecover is never called", async () => {
    const h = setup();
    recordLineageOwner(h.ctx, "repo", PREDECESSOR, OWNER, ORCH, CLONE);
    const error = await refusal(
      buildReviewRecoverOp(h.ctx)(h.req(OTHER, { predecessorLineage: PREDECESSOR })),
    );
    expect(error.code).toBe(CAPTURE_LINEAGE_NON_OWNER);
    expect(h.calls).toEqual([]);
  });

  test("an unreadable predecessor owner record refuses before dispatch", async () => {
    const h = setup();
    mkdirSync(dirname(ownerPath(h, PREDECESSOR)), { recursive: true });
    writeFileSync(ownerPath(h, PREDECESSOR), "not json at all");
    const error = await refusal(
      buildReviewRecoverOp(h.ctx)(h.req(OWNER, { predecessorLineage: PREDECESSOR })),
    );
    expect(error.code).toBe(CAPTURE_LINEAGE_UNKNOWN);
    expect(h.calls).toEqual([]);
  });

  test("a replay by the same session with the same clone leaves the record unchanged", async () => {
    const h = setup();
    recordLineageOwner(h.ctx, "repo", PREDECESSOR, OWNER, ORCH, CLONE);
    recordLineageOwner(h.ctx, "repo", SUCCESSOR, OWNER, "audit-agent", CLONE);
    const before = readFileSync(ownerPath(h, SUCCESSOR), "utf8");
    await buildReviewRecoverOp(h.ctx)(h.req(OWNER, { predecessorLineage: PREDECESSOR }));
    expect(readFileSync(ownerPath(h, SUCCESSOR), "utf8")).toBe(before);
    expect(h.calls.filter((call) => call.method === "reviewRecover")).toHaveLength(1);
  });

  test("a successor bound to another session throws with applied and already bound to another session", async () => {
    const h = setup();
    recordLineageOwner(h.ctx, "repo", PREDECESSOR, OWNER, ORCH, CLONE);
    recordLineageOwner(h.ctx, "repo", SUCCESSOR, OTHER, ORCH, CLONE);
    const error = await thrown(
      buildReviewRecoverOp(h.ctx)(h.req(OWNER, { predecessorLineage: PREDECESSOR })),
    );
    expect(error).toBeInstanceOf(PolicyError);
    expect(error.message).toContain("applied");
    expect(error.message).toContain("already bound to another session");
    expect(h.calls.filter((call) => call.method === "reviewRecover")).toHaveLength(1);
  });

  test("a predecessor without an owner record still recovers under the request's project", async () => {
    const h = setup();
    await buildReviewRecoverOp(h.ctx)(h.req(OWNER, { predecessorLineage: PREDECESSOR }));
    expect(h.calls.filter((call) => call.method === "reviewRecover")).toHaveLength(1);
    expect(readLineageOwner(h.ctx, "repo", SUCCESSOR)).toEqual({
      schema: "advisor-lineage-owner/v1",
      sessionID: OWNER,
      agent: ORCH,
      projectId: "repo",
    });
  });

  test("a result without a usable successor id is refused as applied without an owner record", async () => {
    const h = setup();
    recordLineageOwner(h.ctx, "repo", PREDECESSOR, OWNER, ORCH, CLONE);
    h.setResult({ status: 0, json: { state: "recovered", recovery: { predecessor_lineage_id: PREDECESSOR } }, stderr: "ok" });
    const error = await refusal(
      buildReviewRecoverOp(h.ctx)(h.req(OWNER, { predecessorLineage: PREDECESSOR })),
    );
    expect(error.code).toBe(CAPTURE_LINEAGE_UNKNOWN);
    expect(error.message).toContain("review recover applied");
    expect(error.message).toContain("has no owner record");
    expect(error.message).toContain("provider result:");
    expect(error.message).toContain("recovered");
    expect(readLineageOwner(h.ctx, "repo", SUCCESSOR)).toBeUndefined();
  });

  test("a returned predecessor different from the checked predecessor names the provider successor", async () => {
    const h = setup();
    recordLineageOwner(h.ctx, "repo", PREDECESSOR, OWNER, ORCH, CLONE);
    h.setResult(recoveredResult(OTHER_SUCCESSOR));
    const error = await refusal(
      buildReviewRecoverOp(h.ctx)(h.req(OWNER, { predecessorLineage: PREDECESSOR })),
    );
    expect(error.code).toBe(CAPTURE_LINEAGE_UNKNOWN);
    const subject = error.message.split("; provider result:")[0]!;
    expect(subject).toContain("predecessor lineage");
    expect(subject).toContain("applied");
    expect(subject).toContain(`lineage ${SUCCESSOR} has no owner record`);
    expect(subject).not.toContain(`lineage ${OTHER_SUCCESSOR}`);
    expect(error.message).toContain("provider result:");
    expect(readLineageOwner(h.ctx, "repo", SUCCESSOR)).toBeUndefined();
  });

  test("without a named predecessor, a result with no predecessor lineage is an applied refusal", async () => {
    const h = setup();
    h.setResult(recoveredResult());
    const error = await refusal(buildReviewRecoverOp(h.ctx)(h.req(OWNER)));
    expect(error.code).toBe(CAPTURE_LINEAGE_UNKNOWN);
    expect(error.message).toContain("review recover applied");
    expect(error.message).toContain("no usable predecessor lineage");
    expect(error.message).toContain("has no owner record");
    expect(error.message).toContain("provider result:");
    expect(h.calls.filter((call) => call.method === "reviewRecover")).toHaveLength(1);
    expect(readLineageOwner(h.ctx, "repo", SUCCESSOR)).toBeUndefined();
  });

  test("without a predecessor, a returned predecessor owned by another session is refused", async () => {
    const h = setup();
    recordLineageOwner(h.ctx, "repo", PREDECESSOR, OTHER, ORCH, CLONE);
    const error = await refusal(buildReviewRecoverOp(h.ctx)(h.req(OWNER)));
    expect(error.code).toBe(CAPTURE_LINEAGE_NON_OWNER);
    expect(error.message).toContain("applied");
    expect(error.message).toContain("provider result:");
    expect(readLineageOwner(h.ctx, "repo", SUCCESSOR)).toBeUndefined();
  });

  test("without a predecessor, a returned predecessor owned by this session records under its project and clone", async () => {
    const h = setup();
    recordLineageOwner(h.ctx, "repo", PREDECESSOR, OWNER, ORCH, CLONE);
    await buildReviewRecoverOp(h.ctx)(h.req(OWNER));
    expect(readLineageOwner(h.ctx, "repo", SUCCESSOR)).toEqual({
      schema: "advisor-lineage-owner/v1",
      sessionID: OWNER,
      agent: ORCH,
      projectId: "repo",
      clone: CLONE,
    });
  });

  test("without a predecessor, an unowned returned predecessor stays under the request's project", async () => {
    const h = setup();
    h.setResult(recoveredResult(UNOWNED_PREDECESSOR));
    await buildReviewRecoverOp(h.ctx)(h.req(OWNER));
    expect(readLineageOwner(h.ctx, "repo", SUCCESSOR)).toEqual({
      schema: "advisor-lineage-owner/v1",
      sessionID: OWNER,
      agent: ORCH,
      projectId: "repo",
    });
  });

  test("contradictory successor values in the result are refused", async () => {
    const h = setup();
    recordLineageOwner(h.ctx, "repo", PREDECESSOR, OWNER, ORCH, CLONE);
    h.setResult({
      status: 0,
      json: {
        lineage_id: SUCCESSOR,
        successorLineage: OTHER_SUCCESSOR,
        recovery: { predecessor_lineage_id: PREDECESSOR },
      },
      stderr: "",
    });
    const error = await refusal(
      buildReviewRecoverOp(h.ctx)(h.req(OWNER, { predecessorLineage: PREDECESSOR })),
    );
    expect(error.message).toContain("contradictory successor lineages");
    expect(readLineageOwner(h.ctx, "repo", SUCCESSOR)).toBeUndefined();
  });

  test("a result that disagrees with the requested successor is an applied refusal naming the provider successor", async () => {
    const h = setup();
    recordLineageOwner(h.ctx, "repo", PREDECESSOR, OWNER, ORCH, CLONE);
    const error = await refusal(
      buildReviewRecoverOp(h.ctx)(
        h.req(OWNER, { predecessorLineage: PREDECESSOR, successorLineage: OTHER_SUCCESSOR }),
      ),
    );
    expect(error.code).toBe(CAPTURE_LINEAGE_UNKNOWN);
    const subject = error.message.split("; provider result:")[0]!;
    expect(subject).toContain("disagrees with the requested successor lineage");
    expect(subject).toContain("applied");
    expect(subject).toContain(`lineage ${SUCCESSOR} has no owner record`);
    expect(subject).not.toContain(`lineage ${OTHER_SUCCESSOR}`);
    expect(error.message).toContain("provider result:");
    expect(readLineageOwner(h.ctx, "repo", OTHER_SUCCESSOR)).toBeUndefined();
    expect(readLineageOwner(h.ctx, "repo", SUCCESSOR)).toBeUndefined();
  });

  test("a recover without a predecessor on a clone namespace path throws applied without an owner record", async () => {
    const h = setup();
    const clonePath = join(h.stateDir, "review-clones", "repo");
    mkdirSync(clonePath, { recursive: true });
    h.setResult(recoveredResult());
    const error = await refusal(buildReviewRecoverOp(h.ctx)(h.req(OWNER, { projectDir: clonePath })));
    expect(error.code).toBe(CAPTURE_LINEAGE_UNKNOWN);
    expect(error.message).toContain("review recover applied");
    expect(error.message).toContain("has no owner record");
    expect(error.message).toContain("provider result:");
    expect(h.calls.filter((call) => call.method === "reviewRecover")).toHaveLength(1);
    expect(readLineageOwner(h.ctx, "repo", SUCCESSOR)).toBeUndefined();
  });
});
