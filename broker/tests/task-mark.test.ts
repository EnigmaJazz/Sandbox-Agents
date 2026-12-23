import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { buildGateVerdictOp, buildPlanDocWriteOp, buildTaskMarkOp, readLatestGateVerdict } from "../src/service.ts";
import type { BrokerRequestEnvelope, SessionRecord } from "../src/types.ts";

const ORCHESTRATOR = "gentle-orchestrator";

function withProject(run: (root: string, evidenceCommit: string, parentCommit: string) => Promise<void>) {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), "task-mark-"));
    try {
      execFileSync("git", ["init", "-q", root]);
      execFileSync("git", ["-C", root, "config", "user.email", "test@example.invalid"]);
      execFileSync("git", ["-C", root, "config", "user.name", "Test"]);
      writeFileSync(join(root, "seed.txt"), "seed\n");
      execFileSync("git", ["-C", root, "add", "seed.txt"]);
      execFileSync("git", ["-C", root, "commit", "-qm", "seed"]);
      writeFileSync(join(root, "parent.txt"), "parent\n");
      execFileSync("git", ["-C", root, "add", "parent.txt"]);
      execFileSync("git", ["-C", root, "commit", "-qm", "parent"]);
      const parentCommit = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      writeFileSync(join(root, "evidence.txt"), "evidence\n");
      execFileSync("git", ["-C", root, "add", "evidence.txt"]);
      execFileSync("git", ["-C", root, "commit", "-qm", "evidence"]);
      const evidenceCommit = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      await run(root, evidenceCommit, parentCommit);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function makeContext(root: string, identity = "pm-odd", assessor: (args?: unknown) => Promise<unknown> = async () => ({ status: 0, json: { tier: "medium" } })) {
  const config = defaultConfig({
    projects: [{ id: "task-mark-test", path: root }],
    readOnlyAgents: [ORCHESTRATOR],
    stateDir: join(tmpdir(), "task-mark-state"),
  });
  const record: SessionRecord = {
    sessionID: "session-task-mark",
    state: "HOST_READ_ONLY",
    agent: identity,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  return {
    config,
    store: { get: () => record },
    adapter: {}, budget: {}, resources: {}, pool: {}, hostRead: { has: () => false },
    logger: {},
    git: {
      runnerMode: "planned",
      spawn: async (argv: string[], options: { cwd: string; env?: Record<string, string> }) => {
        try {
          const stdout = execFileSync(argv[0]!, argv.slice(1), {
            cwd: options.cwd,
            env: { ...process.env, ...(options.env ?? {}) },
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          });
          return { status: 0, stdout: String(stdout), stderr: "", timedOut: false };
        } catch (error) {
          const failure = error as { status?: number | null; stderr?: string | Buffer };
          return {
            status: typeof failure.status === "number" ? failure.status : 1,
            stdout: "",
            stderr: failure.stderr === undefined ? "" : String(failure.stderr),
            timedOut: false,
          };
        }
      },
    },
    reviewAssess: assessor,
  } as never;
}

function request(root: string, evidenceCommit: string, payload: Record<string, unknown> = {}, identity = "pm-odd"): BrokerRequestEnvelope {
  return {
    version: 1, id: "task-mark", operation: "taskMark", sessionID: "session-task-mark", agent: identity,
    payload: { projectDir: root, target: "tasks", name: "phase-five", taskId: "T5", status: "passed", evidenceCommit, note: "done", ...payload },
  } as BrokerRequestEnvelope;
}

function preparePlan(root: string, text = "# Phase five\n\n## Revisions\n- r1 2026-01-01T00:00:00Z pm-odd: initial\n") {
  const path = join(root, "odd", "tasks", "phase-five.md");
  mkdirSync(join(root, "odd", "tasks"), { recursive: true });
  writeFileSync(path, text);
  return path;
}

function runMark(root: string, evidenceCommit: string, payload: Record<string, unknown> = {}, identity = "pm-odd", assessor?: () => Promise<unknown>) {
  return buildTaskMarkOp(makeContext(root, identity, assessor))(request(root, evidenceCommit, payload, identity));
}

/** Record a real gate verdict through the operation and return its hash. */
async function runGate(
  root: string,
  taskId = "T5",
  verdict: "PASS" | "REFINE" | "ESCALATE" = "PASS",
  payload: Record<string, unknown> = {},
): Promise<string> {
  const gate = buildGateVerdictOp(makeContext(root, "planner"));
  const result = await gate({
    version: 1,
    id: "gate",
    operation: "gateVerdict",
    sessionID: "session-task-mark",
    agent: "planner",
    payload: { projectDir: root, name: "phase-five", taskId, verdict, agent: "planner", ...payload },
  } as BrokerRequestEnvelope) as { verdictHash?: string };
  if (typeof result.verdictHash !== "string") throw new Error("gateVerdict did not return a verdictHash");
  return result.verdictHash;
}

describe("taskMark", () => {
  test("appends one tick, derives tier, bumps revision, and sanitizes the note", withProject(async (root, commit) => {
    const path = preparePlan(root);
    await expect(runMark(root, commit, { note: "finished\nunsafe\u0001 text" })).resolves.toMatchObject({ revision: 2, tier: "medium" });
    const text = readFileSync(path, "utf8");
    expect(text).toContain(`T5 passed evidence=${commit} tier=medium `);
    expect(text).toContain("pm-odd: finished unsafe  text");
    expect(text).toContain("## Ticks");
    expect(text).toContain("- r2 ");
  }));

  test("assessor failure records high tier", withProject(async (root, commit) => {
    const path = preparePlan(root);
    await expect(runMark(root, commit, {}, "pm-odd", async () => { throw new Error("assessment failed"); })).resolves.toMatchObject({ tier: "high" });
    expect(readFileSync(path, "utf8")).toContain(`evidence=${commit} tier=high `);
  }));

  test("missing assessor or unparsable assessor output fails closed to high", withProject(async (root, commit) => {
    const path = preparePlan(root);
    const context = makeContext(root) as { reviewAssess?: unknown };
    delete context.reviewAssess;
    await buildTaskMarkOp(context as never)(request(root, commit));
    expect(readFileSync(path, "utf8")).toContain(`evidence=${commit} tier=high `);
    writeFileSync(path, "# Phase five\n");
    await expect(runMark(root, commit, {}, "pm-odd", async () => ({ status: 0, json: "not-json" }))).resolves.toMatchObject({ tier: "high" });
    expect(readFileSync(path, "utf8")).toContain(`evidence=${commit} tier=high `);
  }));

  test("calls the assessor with the canonical project root and the evidence parent as baseRef", withProject(async (root, commit, parent) => {
    preparePlan(root);
    let assessmentArgs: unknown;
    await runMark(root, commit, {}, "pm-odd", async (args: unknown) => {
      assessmentArgs = args;
      return { status: 0, json: { tier: "passive" } };
    });
    expect(assessmentArgs).toEqual({ projectDir: root, baseRef: parent, committedOnly: true });
  }));

  test("records the tier from the evidence parent range", withProject(async (root, commit, parent) => {
    const path = preparePlan(root);
    let baseRef: unknown;
    await expect(runMark(root, commit, {}, "pm-odd", async (args: unknown) => {
      baseRef = (args as { baseRef?: unknown }).baseRef;
      return { status: 0, json: { tier: "medium" } };
    })).resolves.toMatchObject({ tier: "medium" });
    expect(baseRef).toBe(parent);
    expect(readFileSync(path, "utf8")).toContain(`evidence=${commit} tier=medium `);
  }));

  test("a root evidence commit with no resolvable parent records high tier", withProject(async (root) => {
    const path = preparePlan(root);
    const rootCommit = execFileSync("git", ["-C", root, "rev-list", "--max-parents=0", "HEAD"], { encoding: "utf8" }).trim();
    let called = false;
    await expect(runMark(root, rootCommit, {}, "pm-odd", async () => {
      called = true;
      return { status: 0, json: { tier: "medium" } };
    })).resolves.toMatchObject({ tier: "high" });
    expect(called).toBe(false);
    expect(readFileSync(path, "utf8")).toContain(`evidence=${rootCommit} tier=high `);
  }));

  test("uses an explicit evidenceBaseRef instead of the resolved parent", withProject(async (root, commit, parent) => {
    preparePlan(root);
    const older = execFileSync("git", ["-C", root, "rev-parse", `${parent}^`], { encoding: "utf8" }).trim();
    expect(older).not.toBe(parent);
    let baseRef: unknown;
    await runMark(root, commit, { evidenceBaseRef: older }, "pm-odd", async (args: unknown) => {
      baseRef = (args as { baseRef?: unknown }).baseRef;
      return { status: 0, json: { tier: "passive" } };
    });
    expect(baseRef).toBe(older);
  }));

  test("refuses missing or unresolvable evidence commits", withProject(async (root, commit) => {
    preparePlan(root);
    await expect(runMark(root, "")).rejects.toThrow();
    await expect(runMark(root, commit.slice(0, 7))).rejects.toThrow();
    await expect(runMark(root, "a".repeat(40))).rejects.toThrow();
  }));

  test("accepts gate-shaped task ids and refuses malformed ones", withProject(async (root, commit) => {
    preparePlan(root);
    await expect(runMark(root, commit, { taskId: "ST1" })).resolves.toMatchObject({ revision: 2 });
    await expect(runMark(root, commit, { taskId: "T12.3" })).resolves.toMatchObject({ revision: 3 });
    for (const taskId of ["-bad", "", "a".repeat(65)]) {
      await expect(runMark(root, commit, { taskId })).rejects.toThrow("TASK_MARK_TASK_ID_INVALID");
    }
  }));

  test("refuses planner and orchestrator identities with TASK_MARK_PM_ONLY", withProject(async (root, commit) => {
    preparePlan(root);
    for (const identity of ["planner", ORCHESTRATOR]) {
      await expect(runMark(root, commit, {}, identity)).rejects.toThrow("TASK_MARK_PM_ONLY");
    }
  }));

  test("requires a PASS verdict when a Gates section has no route", withProject(async (root, commit) => {
    preparePlan(root, "# Phase five\n\n## Gates\n\n## Revisions\n- r1 2026-01-01T00:00:00Z pm-odd: initial\n");
    await expect(runMark(root, commit)).rejects.toThrow("TASK_MARK_GATE_NOT_PASSED: routed plan tasks require a latest PASS gate verdict");
  }));

  test("refuses a last FAIL verdict when a Gates section has no route", withProject(async (root, commit) => {
    preparePlan(root, "# Phase five\n\n## Gates\n- T5 FAIL 2026-01-01T00:00:00Z pm-odd\n\n## Revisions\n- r1 2026-01-01T00:00:00Z pm-odd: initial\n");
    await expect(runMark(root, commit)).rejects.toThrow("TASK_MARK_GATE_NOT_PASSED");
  }));

  test("accepts a last PASS verdict when a Gates section has no route", withProject(async (root, commit) => {
    const path = preparePlan(root);
    const gateRef = await runGate(root);
    await expect(runMark(root, commit, { gateRef })).resolves.toMatchObject({ tier: "medium" });
    const text = readFileSync(path, "utf8");
    expect(text).toContain(`T5 passed evidence=${commit} gate=${gateRef}`);
    expect(text).toContain("## Gates");
  }));

  test("allows plans without route or a Gates section", withProject(async (root, commit) => {
    const path = preparePlan(root, "# Phase five\n\n## Revisions\n- r1 2026-01-01T00:00:00Z pm-odd: initial\n");
    await expect(runMark(root, commit)).resolves.toMatchObject({ tier: "medium" });
    const text = readFileSync(path, "utf8");
    expect(text).toContain(`T5 passed evidence=${commit}`);
    expect(text.trimEnd()).toMatch(new RegExp(`## Ticks\\nT5 passed evidence=${commit} tier=medium \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z pm-odd(?:: done)?$`));
    expect(text.match(/^## Ticks$/gm)).toHaveLength(1);
  }));

  test("places one Ticks section immediately before final Gates", withProject(async (root, commit) => {
    const path = preparePlan(root);
    const gateRef = await runGate(root);
    await expect(runMark(root, commit, { gateRef })).resolves.toMatchObject({ tier: "medium" });
    const text = readFileSync(path, "utf8");
    expect(text.match(/^## Ticks$/gm)).toHaveLength(1);
    expect(text.indexOf("## Ticks")).toBeLessThan(text.indexOf("## Gates"));
    expect(text.trimEnd()).toMatch(/## Gates\n- T5 PASS \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ planner$/);
  }));

  test("appends ticks to the existing Ticks section before Gates", withProject(async (root, commit) => {
    const path = preparePlan(root, "# Phase five\n\n## Revisions\n- r1 2026-01-01T00:00:00Z pm-odd: initial\n\n## Ticks\nT5 passed evidence=old tier=medium 2026-01-01T00:00:00Z pm-odd\n");
    const gateRef = await runGate(root);
    await expect(runMark(root, commit, { gateRef })).resolves.toMatchObject({ tier: "medium" });
    const text = readFileSync(path, "utf8");
    expect(text.match(/^## Ticks$/gm)).toHaveLength(1);
    expect(text.indexOf(`evidence=${commit}`)).toBeLessThan(text.indexOf("## Gates"));
    expect(text.trimEnd()).toMatch(/## Gates\n- T5 PASS \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ planner$/);
  }));

  test("allows a gate verdict after tick and reads the latest verdict", withProject(async (root, commit) => {
    const path = preparePlan(root);
    const passRef = await runGate(root);
    await expect(runMark(root, commit, { gateRef: passRef })).resolves.toMatchObject({ tier: "medium" });
    await runGate(root, "T5", "REFINE", { refinementPlan: "Update evidence" });
    expect(readLatestGateVerdict(readFileSync(path, "utf8"), "T5")?.verdict).toBe("REFINE");
  }));

  test("requires PASS for routed plans even without a Gates section", withProject(async (root, commit) => {
    preparePlan(root, "---\nroute: odd\n---\n# Phase five\n\n## Revisions\n- r1 2026-01-01T00:00:00Z pm-odd: initial\n");
    await expect(runMark(root, commit)).rejects.toThrow("TASK_MARK_GATE_NOT_PASSED");
  }));

  test("uses the latest verdict, matching readLatestGateVerdict", withProject(async (root, commit) => {
    const path = preparePlan(root);
    await runGate(root, "T5", "PASS");
    await runGate(root, "T5", "REFINE", { refinementPlan: "Needs another pass" });
    expect(readLatestGateVerdict(readFileSync(path, "utf8"), "T5")?.verdict).toBe("REFINE");
    await expect(runMark(root, commit)).rejects.toThrow("TASK_MARK_GATE_NOT_PASSED");

    writeFileSync(path, "# Phase five\n\n## Revisions\n- r1 2026-01-01T00:00:00Z pm-odd: initial\n");
    await runGate(root, "T5", "REFINE", { refinementPlan: "Needs another pass" });
    const passRef = await runGate(root, "T5", "PASS");
    expect(readLatestGateVerdict(readFileSync(path, "utf8"), "T5")?.verdict).toBe("PASS");
    await expect(runMark(root, commit, { gateRef: passRef })).resolves.toMatchObject({ tier: "medium" });
  }));

  test("requires PASS for routed plans with a Gates section", withProject(async (root, commit) => {
    const path = preparePlan(root, "---\nroute: odd\n---\n# Phase five\n\n## Revisions\n- r1 2026-01-01T00:00:00Z pm-odd: initial\n");
    await runGate(root, "T5", "REFINE", { refinementPlan: "Needs another pass" });
    await expect(runMark(root, commit)).rejects.toThrow("TASK_MARK_GATE_NOT_PASSED");
    const passRef = await runGate(root, "T5", "PASS");
    await expect(runMark(root, commit, { gateRef: passRef })).resolves.toMatchObject({ tier: "medium" });
    expect(readFileSync(path, "utf8")).toContain(`gate=${passRef}`);
  }));

  test("requires a gateRef when a Gates section exists", withProject(async (root, commit) => {
    preparePlan(root);
    await runGate(root);
    await expect(runMark(root, commit)).rejects.toThrow("TASK_MARK_GATE_REF_REQUIRED");
  }));

  test("refuses a stale gateRef when a later PASS exists", withProject(async (root, commit) => {
    preparePlan(root);
    const staleRef = await runGate(root);
    await runGate(root, "T5", "PASS", { evidenceRef: "second-review" });
    await expect(runMark(root, commit, { gateRef: staleRef })).rejects.toThrow("TASK_MARK_GATE_REF_MISMATCH");
  }));

  test("refuses a gateRef belonging to a different task", withProject(async (root, commit) => {
    preparePlan(root);
    const otherTaskRef = await runGate(root, "T4");
    await runGate(root, "T5");
    await expect(runMark(root, commit, { gateRef: otherTaskRef })).rejects.toThrow("TASK_MARK_GATE_REF_MISMATCH");
  }));

  test("accumulates ticks in call order", withProject(async (root, commit) => {
    const path = preparePlan(root);
    await runMark(root, commit, { note: "first" });
    await runMark(root, commit, { note: "second" });
    const text = readFileSync(path, "utf8");
    expect(text.indexOf("pm-odd: first")).toBeLessThan(text.indexOf("pm-odd: second"));
    expect(text.match(/^T5 passed evidence=/gm)).toHaveLength(2);
    expect(text).toContain("- r2 ");
    expect(text).toContain("- r3 ");
  }));

  test("S1 S4 accepts every layout of write, gate, mark, write, mark, gate, write", withProject(async (root, commit) => {
    const path = join(root, "odd", "tasks", "phase-five.md");
    const read = () => readFileSync(path, "utf8");
    const write = (expectedRevision: number) => buildPlanDocWriteOp(makeContext(root, "planner"))({
      version: 1, id: "write", operation: "planDocWrite", sessionID: "session-task-mark", agent: "planner",
      payload: { projectDir: root, target: "tasks", name: "phase-five", content: `# Plan ${expectedRevision}`, expectedRevision, note: "n", agent: "planner" },
    } as BrokerRequestEnvelope);
    const owned = (text: string, heading: string) => new RegExp(`^## ${heading}\\n(?:(?!## ).+\\n)*`, "m").exec(text)?.[0];
    const rewrite = async (expectedRevision: number) => {
      const before = read();
      await write(expectedRevision);
      const after = read();
      expect(owned(after, "Ticks")).toBe(owned(before, "Ticks"));
      expect(owned(after, "Gates")).toBe(owned(before, "Gates"));
      expect(readLatestGateVerdict(after, "T5")).toEqual(readLatestGateVerdict(before, "T5"));
      expect(after).not.toContain("\n\n\n");
      expect(after.indexOf("## Revisions")).toBeLessThan(after.indexOf("## Ticks"));
      expect(after.indexOf("## Ticks")).toBeLessThan(after.indexOf("## Gates"));
    };

    await write(0);
    const first = await runGate(root);
    await runMark(root, commit, { gateRef: first });
    await rewrite(2);
    await runMark(root, commit, { gateRef: first });
    await runGate(root);
    await rewrite(4);
    expect(read().match(/^T5 passed /gm)).toHaveLength(2);
    expect(read().match(/^- T5 PASS /gm)).toHaveLength(2);
  }));

  test("S9 a mark appends to the one Ticks section in each layout", withProject(async (root, commit) => {
    const path = preparePlan(root, "# Plan\n\n## Tasks\n- T5\n");
    await runMark(root, commit);
    await runMark(root, commit);
    let text = readFileSync(path, "utf8");
    expect(text.match(/^## Ticks$/gm)).toHaveLength(1);
    expect(text).toMatch(/\n## Ticks\nT5 [^\n]*\nT5 [^\n]*\n\n## Revisions\n- r1 [^\n]*\n- r2 [^\n]*\n$/);

    preparePlan(root, "# Plan\n\n## Revisions\n- r1 2026-01-01T00:00:00Z planner: a\n");
    const gateRef = await runGate(root);
    writeFileSync(path, `${readFileSync(path, "utf8")}\n## Ticks\nT4 passed\n`);
    await runMark(root, commit, { gateRef });
    text = readFileSync(path, "utf8");
    expect(text).toMatch(/\n## Gates\n- T5 PASS [^\n]*\n\n## Ticks\nT4 passed\nT5 passed [^\n]*\n$/);
    expect(text.match(/^## Ticks$/gm)).toHaveLength(1);
  }));

  test("S5 refuses a document that ends inside a fence before it writes", withProject(async (root, commit) => {
    for (const text of [
      "# Phase five\n\n```\nopen\n",
      "---\nroute: odd\n---\n# Phase five\n\n```\n## Gates\n- T5 PASS 2026-01-01T00:00:00Z planner\n",
    ]) {
      const path = preparePlan(root, text);
      await expect(runMark(root, commit)).rejects.toThrow(/TASK_MARK_UNBALANCED_FENCE/);
      expect(readFileSync(path, "utf8")).toBe(text);
    }
  }));
});
