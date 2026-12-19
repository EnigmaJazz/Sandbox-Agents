import { describe, expect, test } from "bun:test";
import { OPERATIONS, SANDBOX_GUARD_CLASS } from "../src/types.ts";
import {
  ALLOWED_PAYLOAD_KEYS,
  CODEX_REVIEW_OPERATIONS,
  CodexReviewError,
  HOST_MUTATION_OPERATIONS,
  HOST_READ_OPERATIONS,
  HostToolPolicy,
  hostToolAccess,
} from "../src/validation.ts";
import { buildCodexReviewOp } from "../src/service.ts";
import { toBrokerError } from "../src/server.ts";

describe("operation registry parity", () => {
  test("OPERATIONS exactly matches the sandbox guard registry without duplicates", () => {
    const operations = new Set<string>(OPERATIONS);
    const guardedOperations = new Set(Object.keys(SANDBOX_GUARD_CLASS));

    expect(operations.size).toBe(OPERATIONS.length);
    expect([...operations].filter((operation) => !guardedOperations.has(operation))).toEqual([]);
    expect([...guardedOperations].filter((operation) => !operations.has(operation))).toEqual([]);
  });

  test("reviewPipelineRun is registered as a host mutation with a payload allowlist", () => {
    expect(OPERATIONS).toContain("reviewPipelineRun");
    expect(SANDBOX_GUARD_CLASS).toHaveProperty("reviewPipelineRun", "exempt-from-sandbox-guard");
    expect(HOST_MUTATION_OPERATIONS).toContain("reviewPipelineRun");
    expect(ALLOWED_PAYLOAD_KEYS).toHaveProperty("reviewPipelineRun", ["projectDir", "phase", "reviewer", "stdin", "inputRef", "inputRefs", "runId", "adjudication", "preparedRef", "mergeRef", "dispatch_records", "validator_lifecycle_results", "plan_assessment", "parent_run_metadata", "prepared", "merge", "screen_results", "selected_dispatches"]);
  });

  test("reviewDiffRead is a host read with only runId and optional slice", () => {
    expect(OPERATIONS).toContain("reviewDiffRead");
    expect(SANDBOX_GUARD_CLASS).toHaveProperty("reviewDiffRead", "exempt-from-sandbox-guard");
    expect(HOST_READ_OPERATIONS).toContain("reviewDiffRead");
    expect(HOST_MUTATION_OPERATIONS).not.toContain("reviewDiffRead");
    expect(new HostToolPolicy([]).decide("reviewDiffRead", undefined)).toEqual({
      allowed: true, access: "read", reasonCode: "HOST_READ_OPEN",
    });
    expect(ALLOWED_PAYLOAD_KEYS).toHaveProperty("reviewDiffRead", ["projectDir", "runId", "slice"]);
  });

  test("reviewPersist is registered as a host mutation without artifact content", () => {
    expect(OPERATIONS).toContain("reviewPersist");
    expect(SANDBOX_GUARD_CLASS).toHaveProperty("reviewPersist", "exempt-from-sandbox-guard");
    expect(HOST_MUTATION_OPERATIONS).toContain("reviewPersist");
    expect(ALLOWED_PAYLOAD_KEYS).toHaveProperty("reviewPersist", ["projectDir", "runId", "finalizeRef", "mode"]);
  });

  test("codexReview is registered but never in the mutation allowlist", () => {
    expect(OPERATIONS).toContain("codexReview");
    expect(SANDBOX_GUARD_CLASS).toHaveProperty("codexReview", "exempt-from-sandbox-guard");
    expect(HOST_MUTATION_OPERATIONS).not.toContain("codexReview");
    expect(CODEX_REVIEW_OPERATIONS).toEqual(["codexReview"]);
    expect(hostToolAccess("codexReview")).toBe("mutation");
    expect(ALLOWED_PAYLOAD_KEYS).toHaveProperty("codexReview", ["projectDir", "baseCommit", "headCommit", "specPath", "runId"]);
  });

  test("codexReview handler stub checks caller first, then input, and never dispatches", async () => {
    const base = "a".repeat(40);
    const head = "b".repeat(40);
    const valid = {
      projectDir: "/repo",
      baseCommit: base,
      headCommit: head,
      specPath: "docs/specs/q195-host-codex-review-spec.md",
      runId: "run_0123456789ab",
    };
    const request = (payload: unknown) => ({
      version: 1, id: "req-1", operation: "codexReview", sessionID: "session-1", payload,
    } as never);
    const handler = (agent: string | undefined, readOnlyAgents: string[]) => buildCodexReviewOp({
      store: { get: () => (agent ? { agent, state: "HOST_READ_ONLY", projectID: "repo" } : undefined) },
      config: { readOnlyAgents },
    } as never);

    let refusal: unknown;
    try { await handler(undefined, []) (request(valid)); } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(CodexReviewError);
    expect((refusal as CodexReviewError).code).toBe("codex_review_orchestrator_only");
    expect((refusal as Error).message).toBe("codex_review_orchestrator_only");

    refusal = undefined;
    try { await handler("worker", []) (request(valid)); } catch (error) { refusal = error; }
    expect((refusal as CodexReviewError).code).toBe("codex_review_orchestrator_only");

    refusal = undefined;
    try { await handler("gentle-orchestrator", ["gentle-orchestrator"]) (request({ ...valid, extra: 1 })); } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(CodexReviewError);
    expect((refusal as CodexReviewError).code).toBe("codex_review_input_invalid");
    expect((refusal as Error).message).toBe("codex_review_input_invalid");

    refusal = undefined;
    try { await handler("gentle-orchestrator", ["gentle-orchestrator"]) (request(valid)); } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(CodexReviewError);
    expect((refusal as CodexReviewError).code).toBe("codex_review_not_implemented");
    expect((refusal as Error).message).toBe("codex_review_not_implemented");

    for (const code of ["codex_review_orchestrator_only", "codex_review_input_invalid", "codex_review_not_implemented"]) {
      expect(toBrokerError(new CodexReviewError(code))).toEqual({ code, message: code });
    }
  });
});
