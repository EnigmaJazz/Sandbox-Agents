import { describe, expect, test } from "bun:test";
import { TOOL_CLASSIFICATION_INVENTORY, classifyOperation } from "../src/role-policy.ts";
import { bindSessionAgent, buildToolAdmissionOp } from "../src/service.ts";

/**
 * R3 U1b (OPEN-4, OPEN-11): the three Engram read tools are RESEARCH_EXTERNAL;
 * every Engram write tool stays absent from the inventory and is denied.
 *
 * `odd/tasks/r3-engram-read/u1-brief.md` U1b.
 */
const READ_TOOLS = ["engram_mem_search", "engram_mem_get_observation", "engram_mem_context", "engram_mem_current_project"];
const WRITE_TOOLS = ["engram_mem_save", "engram_mem_update", "engram_mem_delete", "engram_mem_session_start", "engram_mem_session_end", "engram_mem_session_summary", "mem_save"];

type Admission = { classification: string; decision: string; reason: string };

function admissionFor(record: unknown, readOnlyAgents: string[] = []) {
  const op = buildToolAdmissionOp({
    store: { get: () => record, touch: () => { throw new Error("must not touch"); } },
    config: { readOnlyAgents },
  } as never);
  return (tool: string) => op({
    version: 1, id: "r3-engram", operation: "toolAdmission", sessionID: "s-engram", payload: { tool },
  } as never) as Promise<Admission>;
}

const ORCHESTRATOR = { agent: "gentle-orchestrator", state: "HOST_READ_ONLY", projectID: "repo" };

describe("R3 U1b — classification", () => {
  test("the three Engram read tools are RESEARCH_EXTERNAL", () => {
    for (const tool of READ_TOOLS) {
      expect(TOOL_CLASSIFICATION_INVENTORY[tool], tool).toBe("RESEARCH_EXTERNAL");
      expect(classifyOperation(tool), tool).toBe("RESEARCH_EXTERNAL");
    }
  });

  test("Engram write tools stay unclassified and are denied", () => {
    for (const tool of WRITE_TOOLS) {
      expect(TOOL_CLASSIFICATION_INVENTORY[tool], tool).toBeUndefined();
      expect(classifyOperation(tool), tool).toBeNull();
    }
  });
});

describe("R3 U1b — bound read-only orchestrator", () => {
  test("is allowed each Engram read tool as a read-only class", async () => {
    const admission = admissionFor(ORCHESTRATOR, ["gentle-orchestrator"]);
    for (const tool of READ_TOOLS) {
      expect(await admission(tool), tool).toMatchObject({ decision: "allow", reason: "ORCHESTRATOR_READ_ONLY_ALLOWED" });
    }
  });

  test("positive control: a classified read tool on the same call path is allowed too", async () => {
    const admission = admissionFor(ORCHESTRATOR, ["gentle-orchestrator"]);
    expect(await admission("github_ro_search_issues")).toMatchObject({ decision: "allow" });
  });
});

describe("R3 U1b — unbound explorer session", () => {
  // This is the real explore path. `bindSessionAgent` REFUSES the identities
  // `explore` and `gentle-ai-explore`: neither is a broker role nor a
  // `readOnlyAgents` member, so an explorer session reaches admission unbound.
  test("an explorer identity cannot be bound at all", () => {
    const ctx = { store: { get: () => undefined }, config: { readOnlyAgents: [] } } as never;
    for (const agent of ["explore", "gentle-ai-explore"]) {
      expect(() => bindSessionAgent(ctx, "s-explore", { agent })).toThrow(/neither a host-authoritative identity nor a known role/);
    }
  });

  test("an unbound session is allowed each Engram read tool as a read-only class", async () => {
    const admission = admissionFor(undefined);
    for (const tool of READ_TOOLS) {
      expect(await admission(tool), tool).toMatchObject({ decision: "allow", reason: "UNBOUND_SESSION_READ_ONLY_CLASS" });
    }
  });
});

describe("R3 U1b — Engram writes are denied on both identities", () => {
  test("the bound orchestrator is denied every Engram write tool", async () => {
    const admission = admissionFor(ORCHESTRATOR, ["gentle-orchestrator"]);
    for (const tool of WRITE_TOOLS) {
      expect(await admission(tool), tool).toMatchObject({ decision: "deny", reason: "UNCLASSIFIED_TOOL_DENIED" });
    }
  });

  test("the unbound session is denied every Engram write tool", async () => {
    const admission = admissionFor(undefined);
    for (const tool of WRITE_TOOLS) {
      expect(await admission(tool), tool).toMatchObject({ decision: "deny", reason: "UNCLASSIFIED_TOOL_DENIED" });
    }
  });
});

describe("R3 U1b — least privilege for a worker", () => {
  test("a bound worker session is denied each Engram read tool by role", async () => {
    const admission = admissionFor({ agent: "worker", state: "SANDBOX_ACTIVE", projectID: "repo" });
    for (const tool of READ_TOOLS) {
      expect(await admission(tool), tool).toMatchObject({ decision: "deny", reason: "ROLE_CAPABILITY_DENIED" });
    }
  });
});
