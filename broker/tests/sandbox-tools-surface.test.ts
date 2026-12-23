import { afterAll, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CHAIN_LABEL_RE } from "../src/validation.ts";

// Characterization of the V1 plugin surface (P0, docs/upgrades/opencode-v2.md): the registered
// tool names, their order, descriptions and argument keys must not change while the tool logic
// moves into the host-neutral table. Regenerate the fixture only for an intended surface change:
//   SANDBOX_TOOLS_SURFACE_WRITE=1 bun test tests/sandbox-tools-surface.test.ts
const schema = new Proxy({}, { get: () => () => schema });
mock.module("@opencode-ai/plugin", () => ({ tool: (definition: unknown) => definition }));
mock.module("zod", () => ({ z: new Proxy({}, { get: () => () => schema }) }));
afterAll(() => mock.restore());

const FIXTURE = `${import.meta.dir}/fixtures/sandbox-tools-surface.json`;

async function surface() {
  const { default: plugin } = await import("../../opencode/plugins/sandbox-tools.ts");
  const hooks = plugin() as { tool: Record<string, { description: string; args: Record<string, unknown>; execute: unknown }> };
  return {
    hooks: Object.keys(hooks).sort(),
    tools: Object.entries(hooks.tool).map(([name, t]) => ({
      name,
      description: t.description,
      args: Object.keys(t.args),
      execute: typeof t.execute,
      // approval prompts the tool body can raise; a dropped ctx.ask would silently remove a gate
      asks: (String(t.execute).match(/ctx\.ask\(/g) ?? []).length,
    })),
  };
}

test("V1 plugin tool surface matches the recorded baseline", async () => {
  const actual = await surface();
  if (process.env.SANDBOX_TOOLS_SURFACE_WRITE === "1") {
    await Bun.write(FIXTURE, `${JSON.stringify(actual, null, 2)}\n`);
  }
  expect(actual).toEqual(JSON.parse(readFileSync(FIXTURE, "utf-8")));
});

test("positive control: the surface check can see a changed tool", async () => {
  const actual = await surface();
  const mutated = structuredClone(actual);
  mutated.tools[0].description += " x";
  expect(mutated).not.toEqual(actual);
  const dropped = { ...actual, tools: actual.tools.slice(1) };
  expect(dropped.tools.length).toBe(actual.tools.length - 1);
});

test("the recorded baseline lists every expected tool group", () => {
  const names = JSON.parse(readFileSync(FIXTURE, "utf-8")).tools.map((t: { name: string }) => t.name);
  for (const required of ["sandbox_read", "sandbox_apply", "host_git_commit", "host_git_branch", "host_git_head", "host_git_read", "host_service_logs", "host_review_start", "host_register_project", "host_orca_report", "host_stage_list", "host_stage_show", "host_stage_approve", "host_stage_reject", "host_stage_apply", "host_stage_reconcile", "host_gate_verdict_auto", "host_codex_review", "host_chain_create", "host_chain_attach", "host_chain_status"]) {
    expect(names).toContain(required);
  }
  expect(names.length).toBe(60);
  const fixture = JSON.parse(readFileSync(FIXTURE, "utf-8")).tools.find((t: { name: string }) => t.name === "host_git_head");
  expect(fixture).toBeDefined();
  expect(fixture.args).toEqual([]);
  expect(fixture.asks).toBe(0);
});

test("host_git_head is registered allow-not-ask", () => {
  const fixture = JSON.parse(readFileSync(FIXTURE, "utf-8")).tools.find((t: { name: string }) => t.name === "host_git_head");
  expect(fixture.asks).toBe(0);
  expect(fixture.args).toEqual([]);
  for (const path of [
    `${import.meta.dir}/../../opencode/config-fragments/sandbox-permissions.jsonc`,
    `${import.meta.dir}/../../opencode/plugins-v2/config-fragments/sandbox-permissions.jsonc`,
  ]) {
    expect(readFileSync(path, "utf-8")).toContain('"host_git_head": "allow"');
  }
});

test("host_codex_review is a shared, strict, asking tool denied in both fragments", () => {
  const fixture = JSON.parse(readFileSync(FIXTURE, "utf-8")).tools.find((t: { name: string }) => t.name === "host_codex_review");
  expect(fixture).toBeDefined();
  expect(fixture.args).toEqual(["baseCommit", "headCommit", "specPath", "runId"]);
  expect(fixture.asks).toBe(1);
  for (const path of [
    `${import.meta.dir}/../../opencode/config-fragments/sandbox-permissions.jsonc`,
    `${import.meta.dir}/../../opencode/plugins-v2/config-fragments/sandbox-permissions.jsonc`,
  ]) {
    expect(readFileSync(path, "utf-8")).toContain('"host_codex_review": "deny"');
  }
});

test("approval prompts are preserved: 26 ctx.ask call sites (the 20 of the pre-P0 plugin, whose 21st grep hit was a header comment, plus the four stage decisions, plus host_git_branch, plus host_codex_review)", () => {
  const tools = JSON.parse(readFileSync(FIXTURE, "utf-8")).tools as { name: string; asks: number }[];
  expect(tools.reduce((sum, t) => sum + t.asks, 0)).toBe(26);
  const gated = tools.filter((t) => t.asks > 0).map((t) => t.name);
  for (const required of ["sandbox_apply", "sandbox_copy_out", "sandbox_copy_in", "host_git_commit", "host_git_push", "host_git_branch", "host_register_project", "host_codex_review"]) {
    expect(gated).toContain(required);
  }
});

test("host_chain_create gives the agent the same label pattern that the broker applies", () => {
  const source = readFileSync(`${import.meta.dir}/../../opencode/plugins/lib/tool-specs-host-ops.ts`, "utf-8");
  expect(source).toContain(`label: z.string().regex(${String(CHAIN_LABEL_RE)}).optional()`);
});

test("host_review_start tells the agent to give a full commit id as baseRef, as the broker requires (Q192)", async () => {
  const start = (await surface()).tools.find((t) => t.name === "host_review_start")!;
  expect(start.description).toContain("full lowercase 40-hex commit id");
  expect(start.description).not.toContain("origin/main");
});
