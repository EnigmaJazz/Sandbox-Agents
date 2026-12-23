import { afterAll, describe, expect, mock, test } from "bun:test";
import { classifyOwnerAssertionError, OWNER_ASSERTION_APPROVED } from "../../opencode/plugins/lib/host-tool-approval.ts";

// Q173-B: the V2 adapter now imports the shared owner-consent helper from
// tool-runtime.ts, which also declares zod argument schemas. The broker has no
// zod dependency, so this file supplies a chainable no-op double BEFORE the
// dynamic import. No behaviour under test reads a schema: `toInputSchema` is
// injected by the fakes below.
const schemaNode: any = new Proxy({}, { get: () => () => schemaNode });
mock.module("zod", () => ({ z: new Proxy({}, { get: () => () => schemaNode }) }));

const { adaptToolSpec, askToPermission, resultToV2 } = await import(
  "../../opencode/plugins-v2/lib/v2-adapter.ts"
);
import type { HostToolSpecLike, V2AdapterDeps } from "../../opencode/plugins-v2/lib/v2-adapter.ts";

afterAll(() => mock.restore());

const SESSION = "ses_abc123";
const toolCtx = { sessionID: SESSION, agent: "pm-odd", messageID: "msg_1", id: "call_1", progress: async () => {} };

interface Calls {
  bind: Array<{ sessionID: string; agent: string }>;
  assert: any[];
  executed: Array<{ args: any; ctx: any }>;
}

function deps(overrides: Partial<V2AdapterDeps> = {}): { deps: V2AdapterDeps; calls: Calls } {
  const calls: Calls = { bind: [], assert: [], executed: [] };
  return {
    calls,
    deps: {
      toInputSchema: (args) => ({ wrapped: args }),
      bindSessionAgent: async (sessionID, agent) => void calls.bind.push({ sessionID, agent }),
      assertPermission: async (request) => void calls.assert.push(request),
      sessionDirectory: async () => "/work/project",
      isRootSession: async () => true,
      ...overrides,
    },
  };
}

function spec(execute: HostToolSpecLike["execute"] = async () => "ok"): HostToolSpecLike {
  return { description: "does a thing", args: { path: "a-schema" }, execute };
}

describe("askToPermission", () => {
  test("maps the V1 ask to a V2 permission assertion for the calling session and agent", () => {
    const request = askToPermission(
      { permission: "sandbox_apply", patterns: ["*"], always: ["x"], metadata: { summary: "apply it", totalLines: 3 } },
      SESSION,
      "pm-odd",
    );
    expect(request).toEqual({
      action: "sandbox_apply",
      resources: ["*"],
      metadata: { summary: "apply it", totalLines: 3, description: "apply it.", content: "▸ totalLines: 3" },
      sessionID: SESSION,
      agent: "pm-odd",
    });
  });

  test("never carries 'always': a V2 approval is per call", () => {
    const request = askToPermission({ permission: "p", patterns: ["a"], always: ["a"], metadata: {} }, SESSION, undefined);
    expect("always" in request).toBe(false);
  });

  test("rejects an ask without a permission name instead of asserting something vague", () => {
    expect(() => askToPermission({ patterns: ["*"], metadata: {} } as any, SESSION, "x")).toThrow(/permission/);
  });

  test("defaults patterns to the wildcard and metadata to empty", () => {
    expect(askToPermission({ permission: "p" } as any, SESSION, "x")).toMatchObject({ resources: ["*"], metadata: {} });
  });
});

describe("resultToV2", () => {
  test("a string becomes text content", () => {
    expect(resultToV2("hello")).toEqual({ content: "hello" });
  });
  test("a non-string result is serialised, never dropped", () => {
    expect(resultToV2({ a: 1 })).toEqual({ content: JSON.stringify({ a: 1 }, null, 2) });
    expect(resultToV2(undefined)).toEqual({ content: "" });
  });
});

describe("adaptToolSpec", () => {
  test("defines name, description and input, and turns Code Mode off", () => {
    const { deps: d } = deps();
    const tool = adaptToolSpec("sandbox_write", spec(), d);
    expect(tool.name).toBe("sandbox_write");
    expect(tool.description).toBe("does a thing");
    expect(tool.input).toEqual({ wrapped: { path: "a-schema" } });
    expect(tool.options).toEqual({ codemode: false });
  });

  test("binds the host-supplied agent before the handler runs, then hands it the host context", async () => {
    const { deps: d, calls } = deps();
    const order: string[] = [];
    const tool = adaptToolSpec(
      "t",
      spec(async (args, ctx) => {
        order.push("execute");
        calls.executed.push({ args, ctx });
        return "done";
      }),
      { ...d, bindSessionAgent: async (s, a) => { order.push("bind"); calls.bind.push({ sessionID: s, agent: a }); } },
    );
    const result = await tool.execute({ path: "x" }, toolCtx);
    expect(order).toEqual(["bind", "execute"]);
    expect(calls.bind).toEqual([{ sessionID: SESSION, agent: "pm-odd" }]);
    expect(calls.executed[0]!.args).toEqual({ path: "x" });
    expect(calls.executed[0]!.ctx).toMatchObject({ sessionID: SESSION, agent: "pm-odd", directory: "/work/project" });
    expect(result).toEqual({ content: "done" });
  });

  test("ctx.ask routes to the permission assertion with the host's session and agent", async () => {
    const { deps: d, calls } = deps();
    const tool = adaptToolSpec("sandbox_apply", spec(async (_a, ctx) => {
      await ctx.ask({ permission: "sandbox_apply", patterns: ["*"], always: [], metadata: { summary: "s" } });
      return "applied";
    }), d);
    await tool.execute({}, toolCtx);
    expect(calls.assert).toEqual([{ action: "sandbox_apply", resources: ["*"], metadata: { summary: "s", description: "s." }, sessionID: SESSION, agent: "pm-odd" }]);
  });

  test("a denied approval stops the handler's work: the rejection propagates and nothing is returned", async () => {
    let afterAsk = false;
    const { deps: d } = deps({ assertPermission: async () => { throw new Error("permission.rejected"); } });
    const tool = adaptToolSpec("sandbox_apply", spec(async (_a, ctx) => {
      await ctx.ask({ permission: "sandbox_apply" });
      afterAsk = true;
      return "applied";
    }), d);
    await expect(tool.execute({}, toolCtx)).rejects.toThrow(/permission\.rejected/);
    expect(afterAsk).toBe(false);
  });

  test("a failing bind does not block the tool (the broker then fails host mutations closed)", async () => {
    const { deps: d } = deps({ bindSessionAgent: async () => { throw new Error("broker down"); } });
    const tool = adaptToolSpec("t", spec(async () => "still ran"), d);
    expect(await tool.execute({}, toolCtx)).toEqual({ content: "still ran" });
  });

  test("an unknown directory is passed as undefined, not guessed", async () => {
    const { deps: d, calls } = deps({ sessionDirectory: async () => undefined });
    const tool = adaptToolSpec("t", spec(async (_a, ctx) => { calls.executed.push({ args: {}, ctx }); return ""; }), d);
    await tool.execute({}, toolCtx);
    expect(calls.executed[0]!.ctx.directory).toBeUndefined();
  });

  test("a handler error surfaces unchanged", async () => {
    const { deps: d } = deps();
    const tool = adaptToolSpec("t", spec(async () => { throw new Error("broker said no"); }), d);
    await expect(tool.execute({}, toolCtx)).rejects.toThrow("broker said no");
  });

  test("Q173-B: a marked owner ask normalizes a void assertion to the internal sentinel", async () => {
    const { deps: d } = deps();
    let seen: unknown;
    const tool = adaptToolSpec("host_review_start", spec(async (_a, ctx) => {
      seen = await ctx.ask({ permission: "host_review_start", metadata: { ownerConsent: "yes", summary: "s" } });
      return "done";
    }), d);
    await tool.execute({}, toolCtx);
    expect(seen).toBe(OWNER_ASSERTION_APPROVED);
  });

  test("Q173-B: every other ask keeps the host's raw answer (no unrelated-tool change)", async () => {
    const { deps: d } = deps({ assertPermission: async () => "raw-answer" });
    let seen: unknown;
    const tool = adaptToolSpec("host_git_commit", spec(async (_a, ctx) => {
      seen = await ctx.ask({ permission: "host_git_commit", metadata: { summary: "s" } });
      return "done";
    }), d);
    await tool.execute({}, toolCtx);
    expect(seen).toBe("raw-answer");
  });

  test("Q173-B: a rejected owner assertion propagates unchanged, never a sentinel", async () => {
    const { deps: d } = deps({ assertPermission: async () => { throw new Error("permission.rejected"); } });
    let after = false;
    const tool = adaptToolSpec("host_review_start", spec(async (_a, ctx) => {
      await ctx.ask({ permission: "host_review_start", metadata: { ownerConsent: "yes" } });
      after = true;
      return "done";
    }), d);
    await expect(tool.execute({}, toolCtx)).rejects.toThrow(/permission\.rejected/);
    expect(after).toBe(false);
  });

  test("an owner consent request never reaches the host from a session that can have a parent; other requests do", async () => {
    const { deps: d, calls } = deps({ isRootSession: async () => false });
    const ask = (metadata: Record<string, unknown>) => adaptToolSpec("t", spec(async (_a, ctx) => {
      await ctx.ask({ permission: "p", metadata });
      return "done";
    }), d).execute({}, toolCtx);
    const refusal = await ask({ ownerConsent: "yes" }).then(() => undefined, (error: unknown) => error);
    expect(calls.assert).toHaveLength(0);
    expect(classifyOwnerAssertionError(refusal)).toMatchObject({ kind: "unavailable", detail: expect.stringContaining("main session") });
    expect(await ask({ summary: "s" })).toEqual({ content: "done" });
    expect(calls.assert).toHaveLength(1);
  });

  test("S14: ctx.childAgent reads the target for the calling session only", async () => {
    const reads: string[][] = [];
    const { deps: d } = deps({ childSessionAgent: async (parent, child) => { reads.push([parent, child]); return "gentle-ai-worker"; } });
    let seen: unknown;
    const tool = adaptToolSpec("t", spec(async (_a, ctx) => { seen = await ctx.childAgent!("ses_child"); return ""; }), d);
    await tool.execute({}, toolCtx);
    expect(seen).toBe("gentle-ai-worker");
    expect(reads).toEqual([[SESSION, "ses_child"]]);
  });

  test("S14: without the host read there is no ctx.childAgent", async () => {
    const { deps: d, calls } = deps();
    const tool = adaptToolSpec("t", spec(async (_a, ctx) => { calls.executed.push({ args: {}, ctx }); return ""; }), d);
    await tool.execute({}, toolCtx);
    expect(calls.executed[0]!.ctx.childAgent).toBeUndefined();
  });
});
