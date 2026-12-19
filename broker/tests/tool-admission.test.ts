import { describe, expect, test } from "bun:test";
import { TOOL_CLASSIFICATION_INVENTORY, classifyOperation } from "../src/role-policy.ts";
import { validateEnvelope, ValidationError } from "../src/validation.ts";
import { buildToolAdmissionOp } from "../src/service.ts";

const expectedTools = [
  "read", "grep", "glob", "codegraph_codegraph_explore", "sandbox_read", "sandbox_list", "sandbox_grep", "sandbox_diff",
  "sandbox_write", "sandbox_edit", "sandbox_apply_patch", "sandbox_finish", "sandbox_apply", "sandbox_copy_in", "sandbox_copy_out", "sandbox_discard", "sandbox_bash",
  "bash", "edit", "write", "apply_patch", "patch", "read", "grep", "glob", "list", "task", "question", "skill", "systematic_skill", "systematic_workflow_start", "systematic_workflow_status", "systematic_workflow_complete",
  "host_sandbox_result", "host_sandbox_result_install", "host_review_assess", "host_review_mode_status", "host_review_status", "host_review_lens_context", "host_review_diff_read", "host_review_materialize", "host_review_pipeline_run", "host_review_persist", "host_git_commit", "host_git_clear_commit_intent", "host_git_push", "host_gh_issue_create", "host_plan_append", "host_plan_write", "host_review_start", "host_review_capture_result", "host_review_capture_unachievable", "host_review_acknowledge_approved", "host_review_capture_correction_plan", "host_review_capture_refuter", "host_review_capture_validation", "host_review_validate", "host_review_recover", "host_register_project", "host_sdd_status", "host_sdd_continue", "host_sdd_task_result", "host_sdd_archive_compose", "host_sdd_attempt_grant", "host_test_run", "host_orca_report",
  "aft_outline", "aft_zoom", "aft_search", "aft_callgraph", "aft_inspect", "aft_safety", "aft_import", "ast_grep_replace", "vision-bridge_describe_image", "webfetch", "github",
];

test("tool inventory explicitly classifies expected tools and leaves invented names unclassified", () => {
  for (const tool of expectedTools) {
    expect(TOOL_CLASSIFICATION_INVENTORY[tool], tool).toBeDefined();
    expect(classifyOperation(tool), tool).not.toBeNull();
  }
  expect(classifyOperation("invented_unlisted_tool")).toBeNull();
});

test("AFT read and host-admin tools retain distinct admission classes", () => {
  for (const tool of ["aft_outline", "aft_zoom", "aft_search", "aft_callgraph", "aft_inspect"]) {
    expect(classifyOperation(tool)).toBe("HOST_READ_STRUCTURED");
  }
  for (const tool of ["aft_safety", "aft_import", "ast_grep_replace"]) {
    expect(classifyOperation(tool)).toBe("HOST_ADMIN_STRUCTURED");
  }
});

test("ordinary built-ins remain outside the admitted tool inventory", () => {
  for (const tool of ["sandbox_apply", "sandbox_bash", "sandbox_finish"]) expect(classifyOperation(tool)).not.toBeNull();
  for (const tool of ["bash", "edit", "write", "apply_patch", "patch"]) expect(classifyOperation(tool)).toBe("HOST_ADMIN_STRUCTURED");
});

test("unknown admission request is denied from the session-bound identity without touching state", async () => {
  let touches = 0;
  const ctx = {
    store: {
      get: () => ({ agent: "worker", state: "HOST_READ_ONLY", projectID: "repo" }),
      touch: () => { touches++; throw new Error("must not touch"); },
    },
    config: { readOnlyAgents: [] },
  } as never;
  const result = await buildToolAdmissionOp(ctx)({
    version: 1, id: "req-1", operation: "toolAdmission", sessionID: "session-1", payload: { tool: "unlisted_tool" },
  } as never) as { classification: string; decision: string; reason: string };
  expect(result.classification).toBe("unclassified");
  expect(result.decision).toBe("deny");
  expect(result.reason).toBeTruthy();
  expect(touches).toBe(0);
});

test("AFT reads are allowed pre-activation while host-admin AFT tools are denied", async () => {
  const ctx = {
    store: { get: () => ({ agent: "researcher", state: "HOST_READ_ONLY", projectID: "repo" }) },
    config: { readOnlyAgents: [] },
  } as never;
  const admission = buildToolAdmissionOp(ctx);
  const request = (tool: string) => admission({
    version: 1, id: "req-1", operation: "toolAdmission", sessionID: "session-1", payload: { tool },
  } as never);
  expect((await request("aft_outline") as { decision: string }).decision).toBe("allow");
  expect((await request("aft_safety") as { decision: string }).decision).toBe("deny");
  expect((await request("aft_import") as { decision: string }).decision).toBe("deny");
  expect((await request("ast_grep_replace") as { decision: string }).decision).toBe("deny");
});

test("unbound sessions allow only non-mutating admission classes", async () => {
  const admission = buildToolAdmissionOp({
    store: { get: () => undefined },
    config: { readOnlyAgents: [] },
  } as never);
  const request = (tool: string) => admission({
    version: 1, id: "req-unbound", operation: "toolAdmission", sessionID: "unbound", payload: { tool },
  } as never) as Promise<{ schema: string; decision: string; reason: string }>;

  for (const tool of ["todowrite", "ctx_search"]) {
    const result = await request(tool);
    expect(result.decision, tool).toBe("allow");
    expect(result.reason, tool).toBe("UNBOUND_SESSION_READ_ONLY_CLASS");
  }
  for (const tool of ["bash", "write", "edit", "ast_grep_replace", "aft_safety", "host_sandbox_result_install"]) {
    const result = await request(tool);
    expect(result.decision, tool).toBe("deny");
    expect(result.reason, tool).toBe("UNBOUND_SESSION_MUTATION_DENIED");
  }
  expect((await request("definitely_not_a_tool")).reason).toBe("UNCLASSIFIED_TOOL_DENIED");
});

test("planner and PM identities can request approved host plan writes", async () => {
  for (const [agent, sessionID] of [["planner", "planner-session"], ["pm-odd", "pm-session"]]) {
    const admission = buildToolAdmissionOp({
      store: { get: () => ({ agent, state: "HOST_READ_ONLY", projectID: "repo" }) },
      config: { readOnlyAgents: [] },
    } as never);
    await expect(admission({
      version: 1, id: "req-plan", operation: "toolAdmission", sessionID,
      payload: { tool: "host_plan_write" },
    } as never)).resolves.toMatchObject({ decision: "allow" });
  }
});

test("planner and pm receive pre-activation AFT read access only", async () => {
  const aftReads = ["aft_outline", "aft_zoom", "aft_search", "aft_callgraph", "aft_inspect"];
  for (const agent of ["planner", "pm"]) {
    const admission = buildToolAdmissionOp({
      store: { get: () => ({ agent, state: "HOST_READ_ONLY", projectID: "repo" }) },
      config: { readOnlyAgents: [] },
    } as never);
    for (const tool of aftReads) {
      await expect(admission({
        version: 1, id: `req-${agent}-${tool}`, operation: "toolAdmission", sessionID: `${agent}-session`,
        payload: { tool },
      } as never)).resolves.toMatchObject({
        classification: "HOST_READ_STRUCTURED",
        decision: "allow",
        reason: "PRE_ACTIVATION_PLANNER_PM_AFT_READ_ALLOWED",
      });
    }
    for (const tool of ["metrics", "listWorkers", "reviewAssess", "sddStatus", "host_review_assess"]) {
      await expect(admission({
        version: 1, id: `req-${agent}-${tool}`, operation: "toolAdmission", sessionID: `${agent}-session`,
        payload: { tool },
      } as never)).resolves.toMatchObject({ decision: "deny" });
    }
  }
  const planner = buildToolAdmissionOp({
    store: { get: () => ({ agent: "planner", state: "HOST_READ_ONLY", projectID: "repo" }) },
    config: { readOnlyAgents: [] },
  } as never);
  await expect(planner({
    version: 1, id: "req-planner-aft-safety", operation: "toolAdmission", sessionID: "planner-session",
    payload: { tool: "aft_safety" },
  } as never)).resolves.toMatchObject({
    classification: "HOST_ADMIN_STRUCTURED", decision: "deny", reason: "HOST_ADMIN_DENIED",
  });
  await expect(planner({
    version: 1, id: "req-planner-ast-grep-replace", operation: "toolAdmission", sessionID: "planner-session",
    payload: { tool: "ast_grep_replace" },
  } as never)).resolves.toMatchObject({
    classification: "HOST_ADMIN_STRUCTURED", decision: "deny", reason: "HOST_ADMIN_DENIED",
  });
});

test("pm-odd receives pre-activation AFT read access through its canonical PM role", async () => {
  const admission = buildToolAdmissionOp({
    store: { get: () => ({ agent: "pm-odd", state: "HOST_READ_ONLY", projectID: "repo" }) },
    config: { readOnlyAgents: [] },
  } as never);
  await expect(admission({
    version: 1, id: "req-pm-odd-aft-outline", operation: "toolAdmission", sessionID: "pm-odd-session",
    payload: { tool: "aft_outline" },
  } as never)).resolves.toMatchObject({
    classification: "HOST_READ_STRUCTURED",
    decision: "allow",
    reason: "PRE_ACTIVATION_PLANNER_PM_AFT_READ_ALLOWED",
  });
});

test("planner and pm AFT read access ends after activation", async () => {
  const aftReads = ["aft_outline", "aft_zoom", "aft_search", "aft_callgraph", "aft_inspect"];
  for (const agent of ["planner", "pm"]) {
    const admission = buildToolAdmissionOp({
      store: { get: () => ({ agent, state: "SANDBOX_ACTIVE", projectID: "repo" }) },
      config: { readOnlyAgents: [] },
    } as never);
    for (const tool of aftReads) {
      await expect(admission({
        version: 1, id: `req-${agent}-${tool}`, operation: "toolAdmission", sessionID: `${agent}-session`,
        payload: { tool },
      } as never)).resolves.toMatchObject({ classification: "HOST_READ_STRUCTURED", decision: "deny" });
    }
  }
});

test("other bound roles remain denied pre-activation AFT reads", async () => {
  const aftReads = ["aft_outline", "aft_zoom", "aft_search", "aft_callgraph", "aft_inspect"];
  for (const agent of ["worker", "advisor", "judge", "fresh_eyes"]) {
    const admission = buildToolAdmissionOp({
      store: { get: () => ({ agent, state: "HOST_READ_ONLY", projectID: "repo" }) },
      config: { readOnlyAgents: [] },
    } as never);
    for (const tool of aftReads) {
      await expect(admission({
        version: 1, id: `req-${agent}-${tool}`, operation: "toolAdmission", sessionID: `${agent}-session`,
        payload: { tool },
      } as never)).resolves.toMatchObject({ classification: "HOST_READ_STRUCTURED", decision: "deny" });
    }
  }
});

test("host test execution is denied to planners and unbound sessions", async () => {
  const planner = buildToolAdmissionOp({
    store: { get: () => ({ agent: "planner", state: "HOST_READ_ONLY", projectID: "repo" }) },
    config: { readOnlyAgents: [] },
  } as never);
  await expect(planner({
    version: 1, id: "req-test", operation: "toolAdmission", sessionID: "planner-session",
    payload: { tool: "host_test_run" },
  } as never)).resolves.toMatchObject({ decision: "deny" });

  const unbound = buildToolAdmissionOp({ store: { get: () => undefined }, config: { readOnlyAgents: [] } } as never);
  await expect(unbound({
    version: 1, id: "req-test", operation: "toolAdmission", sessionID: "unbound",
    payload: { tool: "host_test_run" },
  } as never)).resolves.toMatchObject({ decision: "deny", reason: "UNBOUND_SESSION_MUTATION_DENIED" });
});

test("unknown bound identities are denied approved host plan writes", async () => {
  const admission = buildToolAdmissionOp({
    store: { get: () => ({ agent: "some-random-agent", state: "HOST_READ_ONLY", projectID: "repo" }) },
    config: { readOnlyAgents: [] },
  } as never);
  await expect(admission({
    version: 1, id: "req-plan", operation: "toolAdmission", sessionID: "unknown-session",
    payload: { tool: "host_plan_write" },
  } as never)).resolves.toMatchObject({ decision: "deny", reason: "UNKNOWN_ROLE" });
});

test("unbound sessions deny host plan writes", async () => {
  const admission = buildToolAdmissionOp({ store: { get: () => undefined }, config: { readOnlyAgents: [] } } as never);
  await expect(admission({
    version: 1, id: "req-plan", operation: "toolAdmission", sessionID: "unbound-plan",
    payload: { tool: "host_plan_write" },
  } as never)).resolves.toMatchObject({ decision: "deny", reason: "UNBOUND_SESSION_MUTATION_DENIED" });
});

test("unbound structured host reads are denied after activation", async () => {
  const admission = buildToolAdmissionOp({
    store: { get: () => ({ state: "HOST_READ_ONLY" }) },
    config: { readOnlyAgents: [] },
  } as never);
  const request = (tool: string) => admission({
    version: 1, id: "req-unbound", operation: "toolAdmission", sessionID: "unbound", payload: { tool },
  } as never) as Promise<{ decision: string; reason: string }>;
  expect(await request("aft_outline")).toMatchObject({ decision: "allow", reason: "UNBOUND_SESSION_READ_ONLY_CLASS" });

  const activated = buildToolAdmissionOp({
    store: { get: () => ({ state: "SANDBOX_ACTIVE" }) },
    config: { readOnlyAgents: [] },
  } as never);
  await expect(activated({
    version: 1, id: "req-active", operation: "toolAdmission", sessionID: "unbound", payload: { tool: "aft_outline" },
  } as never)).resolves.toMatchObject({ decision: "deny", reason: "UNBOUND_SESSION_POST_ACTIVATION_DENIED" });
});

test("bound orchestrators retain broker policy decisions", async () => {
  const admission = buildToolAdmissionOp({
    store: { get: () => ({ agent: "gentle-orchestrator", state: "HOST_READ_ONLY", projectID: "repo" }) },
    config: { readOnlyAgents: ["gentle-orchestrator"] },
  } as never);
  const request = (tool: string) => admission({
    version: 1, id: "req-bound", operation: "toolAdmission", sessionID: "orchestrator", payload: { tool },
  } as never) as Promise<{ decision: string; reason: string }>;
  expect(await request("bash")).toMatchObject({ decision: "deny", reason: "ORCHESTRATOR_READ_ONLY" });
  expect(await request("todowrite")).toMatchObject({ decision: "allow", reason: "ORCHESTRATOR_READ_ONLY_ALLOWED" });
  expect(await request("aft_outline")).toMatchObject({ decision: "allow", reason: "ORCHESTRATOR_READ_ONLY_ALLOWED" });
  expect(await request("host_sandbox_result_install")).toMatchObject({
    decision: "allow", reason: "ORCHESTRATOR_READ_ONLY_ALLOWED",
  });
  expect(await request("sandbox_write")).toMatchObject({ decision: "deny", reason: "ORCHESTRATOR_READ_ONLY" });
  expect(await request("host_plan_append")).toMatchObject({ decision: "allow" });
  expect(await request("host_test_run")).toMatchObject({ decision: "allow" });
  expect(await request("sandbox_bash")).toMatchObject({ decision: "deny", reason: "ORCHESTRATOR_READ_ONLY" });
});

test("toolAdmission rejects invalid tool names at envelope validation", () => {
  const invalid: unknown[] = [undefined, null, 1, "", "x".repeat(129), "bad/name"];
  for (const tool of invalid) {
    try {
      validateEnvelope({ version: 1, id: "req-1", operation: "toolAdmission", sessionID: "session-1", payload: { tool } });
      throw new Error("expected invalid tool name to be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as Error).message).toMatch(/tool/i);
    }
  }
  for (const payload of [null, [], "not-an-object"]) {
    expect(() => validateEnvelope({ version: 1, id: "req-1", operation: "toolAdmission", sessionID: "session-1", payload })).toThrow(ValidationError);
  }
  try {
    validateEnvelope({ version: 1, id: "req-1", operation: "toolAdmission", sessionID: "session-1", payload: { tool: "valid", extra: true } });
    throw new Error("expected unknown payload key to be rejected");
  } catch (error) {
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as Error).message).toMatch(/unexpected field 'extra'/);
  }
});

describe("Q195 S5 host_codex_review admission uses only the stored orchestrator", () => {
  const request = () => ({
    version: 1, id: "req-codex", operation: "toolAdmission", sessionID: "session-codex",
    payload: { tool: "host_codex_review" },
  } as never);

  test("the configured stored gentle-orchestrator is admitted", async () => {
    const admission = buildToolAdmissionOp({
      store: { get: () => ({ agent: "gentle-orchestrator", state: "HOST_READ_ONLY", projectID: "repo" }) },
      config: { readOnlyAgents: ["gentle-orchestrator"] },
    } as never);
    await expect(admission(request())).resolves.toMatchObject({
      classification: "HOST_APPROVED_MUTATION", decision: "allow",
    });
  });

  test("unbound, other identities, pm roles and an unlisted orchestrator name are denied", async () => {
    const cases: Array<[string | undefined, string[], string]> = [
      [undefined, ["gentle-orchestrator"], "UNBOUND_SESSION_MUTATION_DENIED"],
      ["worker", ["gentle-orchestrator"], "codex_review_orchestrator_only"],
      ["pm-odd", ["gentle-orchestrator"], "codex_review_orchestrator_only"],
      ["pm", ["gentle-orchestrator"], "codex_review_orchestrator_only"],
      ["gentle-orchestrator", [], "codex_review_orchestrator_only"],
    ];
    for (const [agent, readOnlyAgents, reason] of cases) {
      const admission = buildToolAdmissionOp({
        store: { get: () => (agent ? { agent, state: "HOST_READ_ONLY", projectID: "repo" } : undefined) },
        config: { readOnlyAgents },
      } as never);
      await expect(admission(request())).resolves.toMatchObject({
        classification: "HOST_APPROVED_MUTATION",
        decision: "deny",
        reason,
      });
    }
  });

  test("an envelope-only orchestrator claim cannot override the stored identity", async () => {
    const admission = buildToolAdmissionOp({
      store: { get: () => ({ agent: "worker", state: "HOST_READ_ONLY", projectID: "repo" }) },
      config: { readOnlyAgents: ["gentle-orchestrator"] },
    } as never);
    await expect(admission({
      version: 1, id: "req-codex", operation: "toolAdmission", sessionID: "session-codex", agent: "gentle-orchestrator",
      payload: { tool: "host_codex_review" },
    } as never)).resolves.toMatchObject({ decision: "deny", reason: "codex_review_orchestrator_only" });
  });
});
