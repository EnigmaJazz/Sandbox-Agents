/** Q201 U4 (T10): the two review tools send `chainID` and `stage`, and nothing a caller invents. */
import { expect, test } from "bun:test";

const CHILD = `
  import { mock } from "bun:test";
  const schema = new Proxy({}, { get: () => () => schema });
  mock.module("@opencode-ai/plugin", () => ({ tool: (definition) => definition }));
  mock.module("zod", () => ({ z: new Proxy({}, { get: () => () => schema }) }));
  const requests = [];
  mock.module("./opencode/plugins/lib/broker-client.ts", () => ({
    createBrokerClient: async () => ({
      request: async (operation, sessionID, payload) => { requests.push({ operation, payload }); return { status: 0, json: {} }; },
      close: () => {},
    }),
    brokerSocketPath: () => "/tmp/unreachable-test.sock",
  }));
  const { default: plugin } = await import("./opencode/plugins/sandbox-tools.ts");
  const tools = plugin().tool;
  const context = { sessionID: "orch", directory: "/work/project", agent: "gentle-orchestrator", ask: async () => {} };
  const chainID = "c0123456789ab";
  const forged = { label: "x", paths: ["**"], candidateTree: "t", tree: "t", clonePath: "/c", projectDir: "/c", externalLenses: true };
  const run = async (name, args) => {
    requests.length = 0;
    try { await tools[name].execute(args, context); return { sent: [...requests] }; }
    catch (error) { return { sent: [...requests], error: String(error.message) }; }
  };
  const base = { baseRef: "b".repeat(40), committedOnly: true };
  console.log(JSON.stringify({
    declared: {
      start: Object.keys(tools.host_review_start.args),
      assess: Object.keys(tools.host_review_assess.args),
    },
    start: await run("host_review_start", { ...base, ...forged, chainID, stage: 2 }),
    assess: await run("host_review_assess", { ...forged, chainID, stage: 2 }),
    noStage: await run("host_review_start", { ...base, chainID }),
    noChain: await run("host_review_start", { ...base, stage: 2 }),
    plain: await run("host_review_start", base),
  }));
`;

test("T10: the review tools forward chainID and stage only", async () => {
  const child = Bun.spawn(["bun", "-e", CHILD], { cwd: `${import.meta.dir}/../..`, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  if (exitCode !== 0) throw new Error(stderr);
  const out = JSON.parse(stdout.trim().split("\n").pop()!);
  for (const name of ["start", "assess"]) {
    expect(out.declared[name]).toContain("chainID");
    expect(out.declared[name]).toContain("stage");
    for (const forged of ["label", "paths", "candidateTree", "tree", "clonePath", "projectDir"]) {
      expect(out.declared[name]).not.toContain(forged);
    }
  }
  expect(out.start.sent).toEqual([{
    operation: "reviewStart",
    payload: { projectDir: "/work/project", baseRef: "b".repeat(40), committedOnly: true, chainID: "c0123456789ab", stage: 2 },
  }]);
  expect(out.assess.sent).toEqual([{
    operation: "reviewAssess",
    payload: { projectDir: "/work/project", chainID: "c0123456789ab", stage: 2 },
  }]);
  expect(out.noStage).toEqual({ sent: [], error: "host_review_start requires chainID and stage together" });
  expect(out.noChain).toEqual({ sent: [], error: "host_review_start requires chainID and stage together" });
  expect(out.plain.sent[0].payload).toEqual({ projectDir: "/work/project", baseRef: "b".repeat(40), committedOnly: true });
});
