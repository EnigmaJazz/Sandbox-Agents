import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// Safety net for the P0 move (docs/upgrades/opencode-v2.md): call every registered tool once with
// a fake broker and assert none fails with a ReferenceError, which is what a helper that did not
// move with its tool would produce. Validation and policy errors are expected and ignored.
// Runs in a subprocess so its module mocks cannot leak into other test files.
async function sweep(): Promise<{ count: number; referenceErrors: string[] }> {
  const source = `
    import { mock } from "bun:test";
    const schema = new Proxy({}, { get: () => () => schema });
    mock.module("@opencode-ai/plugin", () => ({ tool: (definition) => definition }));
    mock.module("zod", () => ({ z: new Proxy({}, { get: () => () => schema }) }));
    mock.module("./opencode/plugins/lib/broker-client.ts", () => ({
      createBrokerClient: async () => ({ request: async () => ({}), close: () => {} }),
      brokerSocketPath: () => "/tmp/unreachable-sweep.sock",
    }));
    const { default: plugin } = await import("./opencode/plugins/sandbox-tools.ts");
    const tools = plugin().tool;
    const ctx = { sessionID: "sweep-session", directory: "/tmp/sweep-project", agent: "sweep-agent", ask: async () => {} };
    const referenceErrors = [];
    for (const name of Object.keys(tools)) {
      try { await tools[name].execute({}, ctx); }
      catch (error) { if (error instanceof ReferenceError) referenceErrors.push(name + ": " + error.message); }
    }
    console.log(JSON.stringify({ count: Object.keys(tools).length, referenceErrors }));
  `;
  const child = Bun.spawn(["bun", "-e", source], { cwd: `${import.meta.dir}/../..`, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`sweep probe failed: ${stderr}`);
  return JSON.parse(stdout.trim().split("\n").pop()!);
}

test("every tool body resolves its helpers (no ReferenceError)", async () => {
  const result = await sweep();
  expect(result.count).toBe(60);
  expect(result.referenceErrors).toEqual([]);
});

/**
 * Q195 S4: one ctx.ask per call, exact scope metadata, no broker call when the
 * ask refuses, and a payload built only from the four model fields plus the
 * host-resolved projectDir. Runs in a subprocess so the module mocks stay local.
 */
async function codexReviewProbe(input: {
  args: Record<string, unknown>;
  askMode: "approve" | "refuse" | "throw";
}): Promise<{ asks: any[]; requests: any[]; result?: unknown; error?: string }> {
  const source = `
    import { mock } from "bun:test";
    const schema = new Proxy({}, { get: () => () => schema });
    mock.module("@opencode-ai/plugin", () => ({ tool: (definition) => definition }));
    mock.module("zod", () => ({ z: new Proxy({}, { get: () => () => schema }) }));
    let asks = [];
    let requests = [];
    mock.module("./opencode/plugins/lib/broker-client.ts", () => ({
      createBrokerClient: async () => ({
        request: async (...args) => { requests.push(args); return { ok: true }; },
        close: () => {},
      }),
      brokerSocketPath: () => "/tmp/unreachable-q195.sock",
    }));
    const { default: plugin } = await import("./opencode/plugins/sandbox-tools.ts");
    const tool = plugin().tool.host_codex_review;
    const ctx = {
      sessionID: "q195-session",
      directory: "/tmp/q195-project",
      agent: "gentle-orchestrator",
      ask: async (request) => {
        asks.push(request);
        if ("${input.askMode}" === "refuse") throw new Error("permission.rejected");
        if ("${input.askMode}" === "throw") throw new Error("boom");
        return undefined;
      },
    };
    try {
      const result = await tool.execute(${JSON.stringify(input.args)}, ctx);
      console.log(JSON.stringify({ asks, requests, result }));
    } catch (error) {
      console.log(JSON.stringify({ asks, requests, error: String(error) }));
    }
  `;
  const child = Bun.spawn(["bun", "-e", source], { cwd: `${import.meta.dir}/../..`, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`codex review probe failed: ${stderr}`);
  return JSON.parse(stdout.trim().split("\n").pop()!);
}

test("host_codex_review asks once with exact scope metadata and forwards a fixed payload", async () => {
  const args = {
    baseCommit: "a".repeat(40),
    headCommit: "b".repeat(40),
    specPath: "docs/specs/q195-host-codex-review-spec.md",
    runId: "run_0123456789ab",
  };
  const probe = await codexReviewProbe({ args, askMode: "approve" });
  expect(probe.error).toBeUndefined();
  expect(probe.asks).toHaveLength(1);
  expect(probe.asks[0].permission).toBe("host_codex_review");
  expect(probe.asks[0].always).toEqual([]);
  expect(probe.asks[0].metadata).toMatchObject(args);
  expect(probe.asks[0].metadata.scope).toBe("one Codex review dispatch; not consent; not native review");
  expect(probe.asks[0].metadata.summary).toContain("one Codex review dispatch; not consent; not native review");
  expect(probe.requests).toHaveLength(1);
  const [operation, sessionID, payload, agent] = probe.requests[0];
  expect(operation).toBe("codexReview");
  expect(sessionID).toBe("q195-session");
  expect(agent).toBe("gentle-orchestrator");
  expect(Object.keys(payload).sort()).toEqual(["baseCommit", "headCommit", "projectDir", "runId", "specPath"]);
  expect(payload.projectDir).toBe("/tmp/q195-project");
  expect(JSON.parse(probe.result)).toEqual({ ok: true });
});

test("host_codex_review refuses extra keys and never calls the broker when the ask is refused", async () => {
  const args = {
    baseCommit: "a".repeat(40),
    headCommit: "b".repeat(40),
    specPath: "docs/specs/q195-host-codex-review-spec.md",
    runId: "run_0123456789ab",
  };
  const extra = await codexReviewProbe({ args: { ...args, projectDir: "/model/controlled", agent: "worker" }, askMode: "approve" });
  expect(extra.error).toBeDefined();
  expect(extra.asks).toHaveLength(0);
  expect(extra.requests).toHaveLength(0);

  const refused = await codexReviewProbe({ args, askMode: "refuse" });
  expect(refused.error).toBeDefined();
  expect(refused.asks).toHaveLength(1);
  expect(refused.requests).toHaveLength(0);

  const thrown = await codexReviewProbe({ args, askMode: "throw" });
  expect(thrown.error).toBeDefined();
  expect(thrown.requests).toHaveLength(0);
});

test("host_codex_review rejects every S3 violation before ctx.ask and before the broker", async () => {
  const args = {
    baseCommit: "a".repeat(40),
    headCommit: "b".repeat(40),
    specPath: "docs/specs/q195-host-codex-review-spec.md",
    runId: "run_0123456789ab",
  };
  const invalid = [
    { ...args, baseCommit: "0".repeat(40) },
    { ...args, headCommit: "0".repeat(40) },
    { ...args, specPath: "docs/spec\u0000.md" },
    { ...args, specPath: "docs/spec\n.md" },
    { ...args, specPath: "docs/spec\u0085.md" },
    { ...args, specPath: "docs/spec\u009f.md" },
    { ...args, specPath: "é".repeat(255) + ".md" },
  ];
  for (const bad of invalid) {
    const probe = await codexReviewProbe({ args: bad, askMode: "approve" });
    expect(probe.error).toBeDefined();
    expect(probe.asks).toHaveLength(0);
    expect(probe.requests).toHaveLength(0);
  }
});

test("host_codex_review zod args carry the shared S3 constraints in source", () => {
  const source = readFileSync(
    new URL("../../opencode/plugins/lib/tool-specs-host-ops.ts", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("  host_codex_review: defineTool({");
  expect(start).toBeGreaterThan(-1);
  const argsBlock = source.slice(start, source.indexOf("    execute:", start));
  expect(argsBlock).toContain("CODEX_REVIEW_COMMIT_RE");
  expect(argsBlock).toContain("CODEX_REVIEW_ZERO_COMMIT");
  expect(argsBlock).toContain("CODEX_REVIEW_RUN_ID_RE");
  expect(argsBlock).toContain("isCodexReviewSpecPath");
  expect(argsBlock).not.toContain("max(512)");
});

test("positive control: a ReferenceError is what the sweep looks for", () => {
  let seen = false;
  try { (0, eval)("notDefinedAnywhere123"); } catch (error) { seen = error instanceof ReferenceError; }
  expect(seen).toBe(true);
});

test("the chain tools forward only their own fields, ask nothing and state the order", async () => {
  const source = `
    import { mock } from "bun:test";
    const schema = new Proxy({}, { get: () => () => schema });
    mock.module("@opencode-ai/plugin", () => ({ tool: (definition) => definition }));
    mock.module("zod", () => ({ z: new Proxy({}, { get: () => () => schema }) }));
    const requests = [];
    let asks = 0;
    mock.module("./opencode/plugins/lib/broker-client.ts", () => ({
      createBrokerClient: async () => ({
        request: async (operation, sessionID, payload) => { requests.push([operation, sessionID, payload]); return {}; },
        close: () => {},
      }),
      brokerSocketPath: () => "/tmp/unreachable-chain.sock",
    }));
    const { default: plugin } = await import("./opencode/plugins/sandbox-tools.ts");
    const tools = plugin().tool;
    const ctx = { sessionID: "orch", directory: "/tmp/sweep-project", agent: "gentle-orchestrator", ask: async () => { asks++; } };
    const forged = { projectDir: "/etc", chainPending: { id: "x" }, extra: 1 };
    await tools.host_chain_create.execute({ lane: "fix", ...forged }, ctx);
    await tools.host_chain_create.execute({ lane: "feature", label: "q108", ...forged }, ctx);
    await tools.host_chain_attach.execute({ chainID: "c0123456789ab", sessionID: "child", ...forged }, ctx);
    await tools.host_chain_status.execute({ chainID: "c0123456789ab", ...forged }, ctx);
    const description = tools.host_chain_create.description + tools.host_chain_attach.description + tools.host_chain_status.description;
    console.log(JSON.stringify({ requests, asks, description }));
  `;
  const child = Bun.spawn(["bun", "-e", source], { cwd: `${import.meta.dir}/../..`, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`chain probe failed: ${stderr}`);
  const { requests, asks, description } = JSON.parse(stdout.trim().split("\n").pop()!);
  expect(requests).toEqual([
    ["chainCreate", "orch", { projectDir: "/tmp/sweep-project", lane: "fix" }],
    ["chainCreate", "orch", { projectDir: "/tmp/sweep-project", lane: "feature", label: "q108" }],
    ["chainAttach", "orch", { chainID: "c0123456789ab", sessionID: "child" }],
    ["chainStatus", "orch", { chainID: "c0123456789ab" }],
  ]);
  expect(asks).toBe(0);
  expect(description).toContain("READY");
  expect(description).toContain("before the colon");
  expect(description).toContain("owner");
});

/**
 * S14: the V2 entry reads the target session from the host and only a direct child of the caller gets
 * `childAgent`. Runs in a subprocess so the module mocks stay local.
 */
test("S14: the V2 host_chain_attach sends childAgent for a direct child only, never a model value", async () => {
  const source = `
    import { mock } from "bun:test";
    const schema = new Proxy({}, { get: () => () => schema });
    mock.module("zod", () => ({ z: new Proxy({}, { get: () => () => schema }) }));
    const requests = [];
    mock.module("./opencode/plugins/lib/broker-client.ts", () => ({
      createBrokerClient: async () => ({
        request: async (operation, sessionID, payload) => { if (operation === "chainAttach") requests.push(payload); return {}; },
        close: () => {},
      }),
      brokerSocketPath: () => "/tmp/unreachable-s14.sock",
    }));
    const sessions = {
      child: { parentID: "orch", agent: "gentle-ai-worker" },
      stranger: { parentID: "other", agent: "gentle-ai-worker" },
      root: { agent: "gentle-ai-worker" },
      noagent: { parentID: "orch" },
      empty: { parentID: "orch", agent: "" },
    };
    const tools = {};
    const { default: plugin } = await import("./opencode/plugins-v2/sandbox-tools.ts");
    await plugin.setup({
      location: { directory: "/tmp/sweep-project" },
      permission: { assert: async () => {} },
      session: { get: async ({ sessionID }) => { if (sessionID === "broken") throw new Error("read failed"); return sessions[sessionID]; } },
      tool: { transform: async (fn) => fn({ add: (tool) => { tools[tool.name] = tool; } }) },
    });
    for (const sessionID of ["child", "stranger", "root", "noagent", "empty", "broken", "absent"]) {
      await tools.host_chain_attach.execute({ chainID: "c0123456789ab", sessionID, childAgent: "forged" }, { sessionID: "orch", agent: "gentle-orchestrator" });
    }
    console.log(JSON.stringify(requests));
  `;
  const child = Bun.spawn(["bun", "-e", source], { cwd: `${import.meta.dir}/../..`, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`S14 probe failed: ${stderr}`);
  const base = { chainID: "c0123456789ab" };
  expect(JSON.parse(stdout.trim().split("\n").pop()!)).toEqual([
    { ...base, sessionID: "child", childAgent: "gentle-ai-worker" },
    ...["stranger", "root", "noagent", "empty", "broken", "absent"].map((sessionID) => ({ ...base, sessionID })),
  ]);
});

test("host_git_push asks for the real branch and commit, then binds the push to them", async () => {
  const source = `
    import { mock } from "bun:test";
    const schema = new Proxy({}, { get: () => () => schema });
    mock.module("@opencode-ai/plugin", () => ({ tool: (definition) => definition }));
    mock.module("zod", () => ({ z: new Proxy({}, { get: () => () => schema }) }));
    const log = [];
    mock.module("./opencode/plugins/lib/broker-client.ts", () => ({
      createBrokerClient: async () => ({
        request: async (_operation, _sessionID, payload) => {
          log.push({ request: payload });
          return { branch: "main", head: "a".repeat(40), upstream: "origin/main", ahead: 2 };
        },
        close: () => {},
      }),
      brokerSocketPath: () => "/tmp/unreachable-sweep.sock",
    }));
    const { default: plugin } = await import("./opencode/plugins/sandbox-tools.ts");
    const run = (refuse) => plugin().tool.host_git_push.execute({ allowProtectedBranch: true }, {
      sessionID: "s", directory: "/tmp/p", agent: "a",
      ask: async (ask) => { log.push({ ask }); if (refuse) throw new Error("refused"); },
    });
    await run(false);
    const approved = log.splice(0);
    await run(true).catch(() => {});
    console.log(JSON.stringify({ approved, refused: log }));
  `;
  const child = Bun.spawn(["bun", "-e", source], { cwd: `${import.meta.dir}/../..`, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`push probe failed: ${stderr}`);
  const { approved, refused } = JSON.parse(stdout.trim().split("\n").pop()!);
  const head = "a".repeat(40);
  expect(approved).toHaveLength(3);
  expect(approved[0].request).toMatchObject({ remote: "origin", allowProtectedBranch: true, preview: true });
  const shown = JSON.stringify(approved[1].ask);
  for (const text of ["Push main to origin (+2)", head, "origin/main", "direct push to protected branch main"]) expect(shown).toContain(text);
  expect(approved[2].request).toMatchObject({ allowProtectedBranch: true, expectedBranch: "main", expectedHead: head });
  expect(approved[2].request.preview).toBeUndefined();
  expect(refused).toHaveLength(2); // a refused question sends no push
});
