/**
 * OpenCode V2 reviewer relay — closed dispatch gate (Q178 S3b-1).
 *
 * The dedicated `asi-review-*` dispatch is CLOSED in the staged bytes: both `execute.before` and
 * `context` throw `local_reviewer_refused` before any relay work, independently of transform state,
 * an earlier session or binding, and `session.created` ordering. Ordinary agents and the installed
 * `review-*` names pass through byte-for-byte.
 *
 * Framing, spawn, deadline, registry and lifecycle stay core-owned and are pinned by
 * broker/tests/reviewer-relay-transport.test.ts (D13). The bound system/message rewriting and the
 * owned-definition transform wiring return in S3b-2 behind PP-1.
 *
 * Gate 1: NOT installed. Delivery is manual (S17).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTEXT_END,
  CONTEXT_START,
  INSTALLED_REVIEW_AGENTS,
  MAX_CONCURRENT_RELAYS,
  REFUSAL_ENVELOPE_CODE,
  RELAY_AGENTS,
  RELAY_DEADLINE_MS,
  TRANSPORT_ARGV,
  TRANSPORT_BINARY,
  TRANSPORT_SCHEMA,
  createReviewerRelayHooks,
  type RelayRegistry,
  type TransportChild,
  type TransportHandlers,
  type TransportSpawn,
  type TransportSpawnSpec,
} from "../../opencode/plugins/lib/reviewer-relay-core.ts";
import * as relayCore from "../../opencode/plugins/lib/reviewer-relay-core.ts";
import { V2_RELAY_CONTRACT } from "../../opencode/plugins-v2/reviewer-relay-transport.ts";
import { createOwnedRecords, createOwnedSubagent, createRelayV2Handlers, installOwnedSubagent, ownedSubagentResult } from "../../opencode/plugins-v2/lib/relay-v2.ts";
import { refusalMessage } from "../../opencode/plugins-v2/lib/reviewer-server-client.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-v2-test-")));
const repo = join(root, "repo");
mkdirSync(repo);
mkdirSync(join(root, "other"));
const canonicalRepo = realpathSync(repo);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const BINDING_PROMPT = 'GENTLE_AI_REVIEW_BINDING {"repository_context":"rctx2_example","target":"T","lineage":"L"}';
const LENS_CONTENT = `${CONTEXT_START}\r\nline with "quotes"\r\n${CONTEXT_END}`;
const MATERIALIZED = `GENTLE_AI_REVIEW_PROVIDER_MATERIALIZATION ${JSON.stringify({ task_prompt: BINDING_PROMPT })}\n${LENS_CONTENT}`;
const ENV = { HOME: "/home/reviewer", XDG_RUNTIME_DIR: "/run/user/1000", LANG: "C" };

/** The six dedicated reviewer names as a literal array, so no `RELAY_AGENTS` import can mask drift. */
const SIX_REVIEWER_NAMES: readonly string[] = [
  "asi-review-risk",
  "asi-review-resilience",
  "asi-review-readability",
  "asi-review-reliability",
  "asi-review-refuter",
  "asi-review-validator",
];

/** The one fixed, content-free closed-gate reason. */
const CLOSED_REASON = "the dedicated reviewer dispatch is closed until the ownership gate exists";
const CLOSED_CODE = "local_reviewer_refused";

/** Provider-side I/O a scripted child can drive, so one fake covers every terminal form. */
interface ChildIO {
  emit: (line: string) => void;
  stderr: (text: string) => void;
  close: (code: number | null) => void;
}

type ChildScript = (frame: any, io: ChildIO) => void;

class ScriptedChild implements TransportChild {
  frames: any[] = [];
  killed = false;
  constructor(
    private handlers: TransportHandlers,
    private resultOutput: string,
    private script?: ChildScript,
  ) {}
  write(data: string) { this.reply(data); }
  end(data: string) { this.reply(data); }
  kill() { this.killed = true; }
  close(code: number | null = 0) { this.handlers.close(code, null); }
  private reply(data: string) {
    const frame = JSON.parse(data);
    this.frames.push(frame);
    if (this.script !== undefined) {
      this.script(frame, {
        emit: (line) => queueMicrotask(() => this.handlers.stdout(Buffer.from(line, "utf8"))),
        stderr: (text) => queueMicrotask(() => this.handlers.stderr(Buffer.from(text, "utf8"))),
        close: (code) => queueMicrotask(() => this.handlers.close(code, null)),
      });
      return;
    }
    if (frame.operation === "start") {
      const line = `${JSON.stringify({ schema: TRANSPORT_SCHEMA, operation: "prompt", nonce: "n1", prompt: MATERIALIZED })}\n`;
      queueMicrotask(() => this.handlers.stdout(Buffer.from(line, "utf8")));
    } else if (frame.operation === "complete") {
      const line = `${JSON.stringify({ schema: TRANSPORT_SCHEMA, operation: "result", output: this.resultOutput })}\n`;
      queueMicrotask(() => {
        this.handlers.stdout(Buffer.from(line, "utf8"));
        this.handlers.close(0, null);
      });
    }
  }
}

interface HarnessOptions {
  resultOutput?: string;
  sessionDirectory?: string;
  relayContract?: string;
  script?: ChildScript;
  registry?: RelayRegistry;
}

/**
 * Side-effect seams a closed call must not touch. `fs` counts the injected `realpath`: the core's
 * first filesystem reach is root canonicalisation, which can only run after a session lookup.
 */
interface SeamCounts {
  sessionLookup: number;
  broker: number;
  spawn: number;
  fs: number;
}

function harness(options: HarnessOptions = {}) {
  const children: ScriptedChild[] = [];
  const specs: TransportSpawnSpec[] = [];
  const counts: SeamCounts = { sessionLookup: 0, broker: 0, spawn: 0, fs: 0 };
  const registry: RelayRegistry = options.registry ?? new Map();
  const spawn: TransportSpawn = (spec, handlers) => {
    counts.spawn += 1;
    specs.push(spec);
    const child = new ScriptedChild(handlers, options.resultOutput ?? '{"admitted":true}', options.script);
    children.push(child);
    return child;
  };
  const core = createReviewerRelayHooks({
    directory: join(root, "other"),
    worktree: join(root, "other"),
    client: {
      session: {
        get: async () => {
          counts.sessionLookup += 1;
          return { data: { directory: options.sessionDirectory ?? canonicalRepo } };
        },
      },
    },
    brokerRequest: async () => {
      counts.broker += 1;
      return { projects: [{ id: "repo", path: canonicalRepo }] };
    },
    spawn,
    ...(options.relayContract ? { relayContract: options.relayContract } : {}),
    realpath: (path: string) => {
      counts.fs += 1;
      return realpathSync(path);
    },
    env: ENV,
    registry,
    rootCache: new Map(),
  });
  const handlers = createRelayV2Handlers(core, { childBindWaitMs: 0 });
  /**
   * The pre-gate V2 mapping over the SAME core instance: tool-shape translation only, no closed
   * gate. Core-owned C3 rows need a live relay, which the V2 entry now refuses by design.
   */
  const coreHooks = {
    async before(event: { id: string; sessionID: string; input?: any }): Promise<void> {
      const args: Record<string, unknown> = { subagent_type: event.input?.agent, prompt: event.input?.prompt };
      const refusal = await core["tool.execute.before"]({ tool: "task", sessionID: event.sessionID, callID: event.id }, { args });
      if (typeof args.prompt === "string") event.input.prompt = args.prompt;
      if (refusal && typeof refusal === "object" && "error" in refusal) throw new Error(String((refusal as { error: unknown }).error));
    },
    async after(event: { id: string; sessionID: string; input?: any; status: string; result?: any }): Promise<void> {
      const args = { subagent_type: event.input?.agent };
      const hookInput = { tool: "task", sessionID: event.sessionID, callID: event.id, args };
      if (event.status !== "completed") {
        await core["tool.execute.after"](hookInput, { args, output: undefined }).catch(() => undefined);
        return;
      }
      const output: { args: typeof args; output: unknown } = { args, output: reviewerText(event.result) };
      await core["tool.execute.after"](hookInput, output);
      const text = typeof output.output === "string" ? output.output : JSON.stringify(output.output ?? "");
      event.result.content = text;
      if (event.result.output && typeof event.result.output === "object") event.result.output.output = text;
    },
    async context(event: { sessionID: string; agent?: string; system: any[]; messages: any[] }): Promise<void> {
      const system = { system: event.system.map((entry) => (typeof entry === "string" ? entry : String(entry?.text ?? ""))) };
      await core["experimental.chat.system.transform"]({ sessionID: event.sessionID }, system);
      if (system.system.length !== event.system.length || system.system.some((text, index) => text !== event.system[index]?.text)) {
        event.system.splice(0, event.system.length, ...system.system.map((text) => ({ type: "text", text })));
      }
      const entries = event.messages.map((message) => ({
        info: { sessionID: event.sessionID, role: message?.role },
        parts: Array.isArray(message?.content) ? message.content : [],
      }));
      await core["experimental.chat.messages.transform"]({ sessionID: event.sessionID }, { messages: entries });
    },
    async event(event: { type: string; data?: any }): Promise<void> {
      if (event.type === "session.created") {
        await core.event({ event: { type: "session.created", properties: { info: { id: event.data.sessionID, agent: event.data.agent, title: event.data.title, ...(event.data.parentID !== undefined ? { parentID: event.data.parentID } : {}) } } } });
      } else if (event.type === "session.deleted") {
        await core.event({ event: { type: "session.deleted", properties: { info: { id: event.data.sessionID } } } });
      }
    },
    dispose: () => core.dispose(),
  };
  return { handlers, core, coreHooks, children, specs, registry, counts };
}

const PARENT = "ses_parent1";
const CHILD = "ses_child1";
const before = (input: Record<string, unknown>, id = "call_1") => ({ tool: "subagent", id, sessionID: PARENT, agent: "gentle-orchestrator", input });
const created = (agent: string, sessionID = CHILD, parentID = PARENT) => ({ type: "session.created", data: { sessionID, parentID, agent, title: "t" } });
const completed = (text: string, id = "call_1", agent = "asi-review-risk") => ({
  tool: "subagent", id, sessionID: PARENT, agent: "gentle-orchestrator", input: { agent, description: "d", prompt: "x" }, status: "completed" as const,
  result: { output: { sessionID: CHILD, status: "completed", output: text }, content: [{ type: "text", text: `<subagent sessionID="${CHILD}" state="completed">\n${text}\n</subagent>` }], metadata: {} },
});

const frameLine = (frame: Record<string, unknown>) => `${JSON.stringify(frame)}\n`;
const promptLine = (prompt: string, nonce = "n1") => frameLine({ schema: TRANSPORT_SCHEMA, operation: "prompt", nonce, prompt });
const resultLine = (output: string) => frameLine({ schema: TRANSPORT_SCHEMA, operation: "result", output });
const envelope = (content: string) => `GENTLE_AI_REVIEW_PROVIDER_MATERIALIZATION ${JSON.stringify({ task_prompt: BINDING_PROMPT })}\n${content}`;
const reviewInput = () => ({ agent: "asi-review-risk", description: "d", prompt: BINDING_PROMPT });
const hookFailure = async (run: Promise<unknown>): Promise<string> => {
  try {
    await run;
  } catch (cause) {
    return String((cause as Error).message ?? "");
  }
  throw new Error("expected the hook to throw");
};

/** The reviewer text a Task result carries, as the core's after hook expects it. */
function reviewerText(result: any): string | undefined {
  const structured = result?.output?.output;
  if (typeof structured === "string") return structured;
  const content = result?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const text = content.filter((part: any) => part?.type === "text" && typeof part.text === "string").map((part: any) => part.text).join("");
    return text.length > 0 ? text : undefined;
  }
  return undefined;
}

/**
 * Await a hook that must throw. A resolved call is the failure this suite exists to catch, so the
 * message names the row: that text is the RED evidence against an unclosed base.
 */
async function closedRefusalOf(run: Promise<unknown>, label: string): Promise<any> {
  try {
    await run;
  } catch (cause) {
    return cause;
  }
  throw new Error(`${label}: the reviewer call resolved; the closed gate did not throw`);
}

/** Assert the thrown value is exactly the closed-gate refusal. */
function expectClosedRefusal(cause: unknown, label: string): void {
  const error = cause as { code?: unknown; message?: unknown };
  expect({ label, code: error?.code }).toEqual({ label, code: CLOSED_CODE });
  expect({ label, message: String(error?.message ?? "") }).toEqual({
    label,
    message: `${CLOSED_CODE}: ${CLOSED_REASON}`,
  });
}

const expectNoSeamWork = (counts: SeamCounts) => {
  // No permission-assert, fetch or file-open seam exists in this relay: the modules import neither
  // an http client nor a write-capable fs (pinned by D8 and the C3 source row), so these four
  // injections are the only reachable side effects.
  expect(counts).toEqual({ sessionLookup: 0, broker: 0, spawn: 0, fs: 0 });
};

// ---------------------------------------------------------------------------
// Closed gate: the before hook
// ---------------------------------------------------------------------------
// Replaced, not deleted (handoffs): :139-146 reviewer prompt replacement -> D1 refusal (framing and
// spawn stay core-owned); :161-168 root refusal -> gate precedes root lookup (D2); :170-173 missing
// prompt -> gate precedes it; :175-182 every relay agent -> all six refuse.

describe("closed reviewer gate: the before hook refuses every dedicated reviewer name", () => {
  test("all six reviewer names throw local_reviewer_refused with the fixed reason and no prompt rewrite", async () => {
    for (const agent of SIX_REVIEWER_NAMES) {
      const h = harness();
      const input = { agent, description: "review", prompt: BINDING_PROMPT };
      const error = await closedRefusalOf(h.handlers.before(before(input, `c-${agent}`)), `D1 ${agent}`);
      expectClosedRefusal(error, `D1 ${agent}`);
      expect({ agent, prompt: input.prompt }).toEqual({ agent, prompt: BINDING_PROMPT });
    }
  });

  test("the closed call does no session lookup, broker request, spawn or filesystem reach", async () => {
    for (const agent of SIX_REVIEWER_NAMES) {
      const h = harness();
      const error = await closedRefusalOf(
        h.handlers.before(before({ agent, description: "d", prompt: BINDING_PROMPT }, `c2-${agent}`)),
        `D2 ${agent}`,
      );
      expectClosedRefusal(error, `D2 ${agent}`);
      expectNoSeamWork(h.counts);
      expect({ agent, children: h.children.length, specs: h.specs.length, registry: h.registry.size }).toEqual({
        agent, children: 0, specs: 0, registry: 0,
      });
    }
  });

  test("a non-relay subagent, the installed review-* names and other tools are untouched", async () => {
    const h = harness();
    for (const agent of ["general", "explore", ...INSTALLED_REVIEW_AGENTS]) {
      const input = { agent, description: "d", prompt: "ORIGINAL" };
      await h.handlers.before(before(input, `c-${agent}`));
      expect({ agent, prompt: input.prompt }).toEqual({ agent, prompt: "ORIGINAL" });
    }
    const other = { agent: "asi-review-risk", prompt: "ORIGINAL" };
    await h.handlers.before({ tool: "shell", id: "c-shell", sessionID: PARENT, agent: "x", input: other });
    expect(other.prompt).toBe("ORIGINAL");
    // An installed review-* completion is untouched too (D10).
    const event = {
      tool: "subagent", id: "c-after-installed", sessionID: PARENT, agent: "gentle-orchestrator",
      input: { agent: "review-risk", description: "d", prompt: "x" }, status: "completed" as const,
      result: { output: { sessionID: "ses_i", status: "completed", output: "raw" }, content: "raw", metadata: {} },
    };
    await h.handlers.after(event as any);
    expect(event.result.content).toBe("raw");
    expectNoSeamWork(h.counts);
  });

  test("an ordinary subagent Task is untouched through before and after, with its sessionID preserved", async () => {
    const h = harness();
    const input = { agent: "general", description: "d", prompt: "ORIGINAL", sessionID: "ses_caller_7" };
    const inputSnapshot = JSON.stringify(input);
    await h.handlers.before(before(input));
    expect(JSON.stringify(input)).toBe(inputSnapshot);

    const event = {
      tool: "subagent", id: "c-d9", sessionID: PARENT, agent: "gentle-orchestrator",
      input: { agent: "general", description: "d", prompt: "ORIGINAL" }, status: "completed" as const,
      result: { output: { sessionID: "ses_child9", status: "completed", output: "plain" }, content: "plain", metadata: {} },
    };
    const resultSnapshot = JSON.stringify(event.result);
    await h.handlers.after(event as any);
    expect(JSON.stringify(event.result)).toBe(resultSnapshot);
    expectNoSeamWork(h.counts);
  });

  test("a reviewer-like name that is not one of the six is ordinary: no prefix matching", async () => {
    const h = harness();
    const input = { agent: "asi-review-nope", description: "d", prompt: "ORIGINAL" };
    await h.handlers.before(before(input));
    expect(input.prompt).toBe("ORIGINAL");
    const event = {
      sessionID: "ses_nope", agent: "asi-review-nope",
      system: [{ type: "text", text: "keep" }],
      messages: [{ id: "m", role: "user", content: [{ type: "text", text: "hi" }], metadata: {} }],
    };
    await h.handlers.context(event as any);
    expect(event.system).toEqual([{ type: "text", text: "keep" }]);
    expect(event.messages[0]!.content[0]!.text).toBe("hi");
    expectNoSeamWork(h.counts);
  });

  test("refusal needs no owned definition: a pre-created call and a stale binding both refuse", async () => {
    const h = harness();
    // (a) No `session.created` has ever arrived: a reviewer call before it still refuses.
    const early = await closedRefusalOf(
      h.handlers.before(before({ agent: "asi-review-risk", description: "d", prompt: BINDING_PROMPT }, "c-early")),
      "D4 before session.created",
    );
    expectClosedRefusal(early, "D4 before session.created");

    // (b) Stale state from an earlier generation cannot open the gate.
    await h.handlers.event(created("asi-review-risk", "ses_stale", PARENT));
    const stale = await closedRefusalOf(
      h.handlers.before(before({ agent: "asi-review-risk", description: "d", prompt: BINDING_PROMPT }, "c-stale")),
      "D4 stale binding",
    );
    expectClosedRefusal(stale, "D4 stale binding");

    // (c) The owned definition exists in the staged bytes but receives NO dispatch, so the closed
    // gate is unchanged: the install path is present, and the only dispatch it can ever be given is
    // absent. `createOwnedSubagent` with no dispatch refuses every reviewer name.
    const mapper = readFileSync(new URL("../../opencode/plugins-v2/lib/relay-v2.ts", import.meta.url), "utf8");
    expect(mapper).toContain("export function createOwnedSubagent");
    expect(mapper).toContain("export function installOwnedSubagent");
    // The only call site passes a dispatch and the two latch inputs. Its option list grew with the
    // pending registry, so the pin matches the stable prefix instead of the full argument list.
    // Nothing in the module builds a gate instance of its own.
    const callPrefix = "createOwnedSubagent({ original, dispatch";
    expect(mapper).toContain(callPrefix);
    const wrongSibling = "createOwnedSubagent({ original, dispatch, WRONG_LATCHES })";
    expect(wrongSibling).toContain(callPrefix); // control: the prefix predicate matches a wrong sibling
    expect("createOwnedSubagent({ original })").not.toContain(callPrefix); // control: no dispatch is caught
    expect(mapper).not.toContain("new ReviewerDispatch");
    expect(mapper).not.toMatch(/dispatch:\s*\{/);
    const owned = createOwnedSubagent({ original: { execute: async () => "should-not-run" } });
    const ownedRefusal = await closedRefusalOf(owned.execute({ agent: "asi-review-risk" }), "D4 owned definition without dispatch");
    expectClosedRefusal(ownedRefusal, "D4 owned definition without dispatch");

    // (d) A second, independent handler instance refuses on its own and leaves ordinary agents alone.
    const second = harness();
    const independent = await closedRefusalOf(
      second.handlers.before(before({ agent: "asi-review-validator", description: "d", prompt: BINDING_PROMPT }, "c-second")),
      "D4 second instance",
    );
    expectClosedRefusal(independent, "D4 second instance");
    const ordinary = { agent: "general", description: "d", prompt: "ORIGINAL" };
    await second.handlers.before(before(ordinary, "c-second-ordinary"));
    expect({ prompt: ordinary.prompt, children: second.children.length, spawns: second.counts.spawn }).toEqual({
      prompt: "ORIGINAL", children: 0, spawns: 0,
    });
  });
});

// ---------------------------------------------------------------------------
// Closed gate: the context hook
// ---------------------------------------------------------------------------
// :194-235 bound rewriting, prefix removal and pre-`created` bind -> D5 refusals; the rewriting
// itself is DISPLACED TO S3b-2. :217-223 non-relay child left alone stays as a control.

describe("closed reviewer gate: the context hook refuses a direct reviewer context", () => {
  const contextEvent = (agent: string) => ({
    sessionID: CHILD,
    agent,
    system: [{ type: "text", text: "inherited agent prompt" }, { type: "text", text: "project rules" }],
    messages: [{ id: "m1", role: "user", content: [{ type: "text", text: `You are a subagent spawned by another session.\n${MATERIALIZED}` }], metadata: {} }],
  });

  test("all six reviewer names reject: never resolve, never rewrite system, never proceed (no prior before)", async () => {
    for (const agent of SIX_REVIEWER_NAMES) {
      const h = harness();
      const event = contextEvent(agent);
      const snapshot = JSON.stringify({ system: event.system, messages: event.messages });
      const error = await closedRefusalOf(h.handlers.context(event as any), `D5 ${agent}`);
      expectClosedRefusal(error, `D5 ${agent}`);
      expect({ agent, body: JSON.stringify({ system: event.system, messages: event.messages }) }).toEqual({
        agent, body: snapshot,
      });
      expect({ agent, spawns: h.counts.spawn, registry: h.registry.size }).toEqual({ agent, spawns: 0, registry: 0 });
    }
  });

  test("a reviewer context that arrives before session.created rejects", async () => {
    const h = harness();
    const event = contextEvent("asi-review-resilience");
    const error = await closedRefusalOf(h.handlers.context(event as any), "D5(b) before session.created");
    expectClosedRefusal(error, "D5(b) before session.created");
    expect(event.system).toHaveLength(2);
    expect(event.messages[0]!.content[0]!.text).toContain(MATERIALIZED);
  });

  test("stale state from an earlier refused call does not open the gate", async () => {
    const h = harness();
    const first = await closedRefusalOf(h.handlers.context(contextEvent("asi-review-risk") as any), "D5(c) first");
    expectClosedRefusal(first, "D5(c) first");
    await h.handlers.event(created("asi-review-risk"));
    const second = contextEvent("asi-review-risk");
    const error = await closedRefusalOf(h.handlers.context(second as any), "D5(c) after session.created");
    expectClosedRefusal(error, "D5(c) after session.created");
    expect(second.system[0].text).toBe("inherited agent prompt");
  });

  test("the refusal is per call, never cached, and a fresh instance refuses independently", async () => {
    const h = harness();
    const first = await closedRefusalOf(h.handlers.before(before(reviewInput(), "c-d6a")), "D6 first before");
    expectClosedRefusal(first, "D6 first before");
    const second = await closedRefusalOf(h.handlers.before(before(reviewInput(), "c-d6b")), "D6 second before");
    expectClosedRefusal(second, "D6 second before");
    const third = await closedRefusalOf(h.handlers.context(contextEvent("asi-review-refuter") as any), "D6 later context");
    expectClosedRefusal(third, "D6 later context");

    const fresh = harness();
    const independent = await closedRefusalOf(fresh.handlers.before(before(reviewInput(), "c-d6c")), "D6 fresh instance");
    expectClosedRefusal(independent, "D6 fresh instance");
  });

  test("a session that is not a relay child is left alone", async () => {
    const h = harness();
    const event = { sessionID: "ses_other", agent: "build", system: [{ type: "text", text: "keep" }], messages: [{ id: "m", role: "user", content: [{ type: "text", text: "hi" }], metadata: {} }] };
    await h.handlers.context(event as any);
    expect(event.system).toEqual([{ type: "text", text: "keep" }]);
    expect(event.messages[0]!.content[0]!.text).toBe("hi");
    expectNoSeamWork(h.counts);
  });

  test("an ordinary agent's context is unchanged: no wait, no reviewer bind, no system rewrite", async () => {
    const h = harness();
    const event = {
      sessionID: "ses_ordinary",
      agent: "build",
      system: [{ type: "text", text: "keep" }],
      messages: [{ id: "m", role: "user", content: [{ type: "text", text: "hi" }], metadata: {} }],
    };
    await h.handlers.context(event as any);
    expect(event.system).toEqual([{ type: "text", text: "keep" }]);
    expect(event.messages[0]!.content[0]!.text).toBe("hi");
    expectNoSeamWork(h.counts);
  });
});

// ---------------------------------------------------------------------------
// Owned subagent definition (S3b-2): the transform wiring rows
// ---------------------------------------------------------------------------

describe("owned subagent definition refuses reviewers and preserves ordinary agents", () => {
  /** A fake built-in definition: records the exact input and result objects it was handed. */
  function fakeOriginal(result: any = { content: "ok", output: { sessionID: "s", status: "completed", output: "ok" } }) {
    const calls: Array<{ input: any; rest: any[] }> = [];
    return {
      id: "subagent",
      description: "the built-in subagent",
      input: { type: "object", properties: {} },
      options: { background: true },
      output: { schema: "any" },
      calls,
      async execute(input: any, ...rest: any[]) {
        calls.push({ input, rest });
        return result;
      },
    };
  }

  test("T1: every one of the six reviewer names is refused and the original executor is never called", async () => {
    const T1_RESULT = { content: "ok" };
    const original = fakeOriginal(T1_RESULT);
    const owned = createOwnedSubagent({ original });
    for (const agent of SIX_REVIEWER_NAMES) {
      const error = await closedRefusalOf(owned.execute({ agent, description: "d", prompt: "x" }), `T1 ${agent}`);
      expectClosedRefusal(error, `T1 ${agent}`);
    }
    expect(original.calls.length).toBe(0);
    // Positive control: the SAME owned definition still calls the original for an ordinary agent.
    const plainResult = await owned.execute({ agent: "general", description: "d", prompt: "x" });
    expect(original.calls.length).toBe(1);
    expect(plainResult).toBe(T1_RESULT);
  });

  test("T2: an ordinary agent gets the same input and result object by identity, and the other fields by reference", async () => {
    const result = { content: "plain", output: { sessionID: "ses_x", status: "completed", output: "plain" } };
    const original = fakeOriginal(result);
    const owned = createOwnedSubagent({ original });
    const input = { agent: "general", description: "d", prompt: "ORIGINAL" };

    const returned = await owned.execute(input, { extra: 1 }, "tail");
    expect(returned).toBe(result);
    expect(original.calls.length).toBe(1);
    expect(original.calls[0]!.input).toBe(input);
    expect(original.calls[0]!.rest).toEqual([{ extra: 1 }, "tail"]);

    // The definition reuses the original's schema, description, options and id by identity.
    expect(owned.description).toBe(original.description);
    expect(owned.input).toBe(original.input);
    expect(owned.options).toBe(original.options);
    expect(owned.output).toBe(original.output);
    expect(owned.id).toBe(original.id);
    // Control: only `execute` is the replacement.
    expect(owned.execute).not.toBe(original.execute);
  });

  test("T3: two definitions over different originals are independent, with no cached transform", async () => {
    const first = fakeOriginal({ content: "first" });
    const second = fakeOriginal({ content: "second" });
    const a = createOwnedSubagent({ original: first });
    const b = createOwnedSubagent({ original: second });

    expect(a.execute).not.toBe(b.execute);
    expect(await a.execute({ agent: "general" })).toBe(await first.execute({ agent: "general" }));
    expect(await b.execute({ agent: "general" })).toBe(await second.execute({ agent: "general" }));
    expect({ first: first.calls.length, second: second.calls.length }).toEqual({ first: 2, second: 2 });

    // A fresh definition over the same original is a new function, not a memoised one.
    const again = createOwnedSubagent({ original: first });
    expect(again.execute).not.toBe(a.execute);
    // And the reviewer refusal is independent of the ordinary path already exercised above.
    const error = await closedRefusalOf(a.execute({ agent: "asi-review-refuter" }), "T3 after ordinary calls");
    expectClosedRefusal(error, "T3 after ordinary calls");
    expect(first.calls.length).toBe(2);
  });

  test("D4-carry: an absent or throwing editor.get leaves dispatch closed and installs no partial definition", async () => {
    const added: any[] = [];
    const cases: Array<[string, { get: (name: string) => any; add: (tool: any) => void }]> = [
      ["get returns undefined", { get: () => undefined, add: (tool) => added.push(tool) }],
      ["get throws", { get: () => { throw new Error("no registry"); }, add: (tool) => added.push(tool) }],
    ];
    for (const [label, editor] of cases) {
      const outcome = installOwnedSubagent({ editor });
      expect({ label, installed: outcome.installed, foundBy: outcome.foundBy }).toEqual({ label, installed: false, foundBy: null });
      expect({ label, reason: typeof outcome.reason }).toEqual({ label, reason: "string" });
      expect({ label, added: added.length }).toEqual({ label, added: 0 });
    }
    // The refusal still holds with no dispatch and no editor at all.
    const owned = createOwnedSubagent({ original: undefined });
    for (const agent of SIX_REVIEWER_NAMES) {
      const error = await closedRefusalOf(owned.execute({ agent }), `D4-carry ${agent}`);
      expectClosedRefusal(error, `D4-carry ${agent}`);
    }
    // With no original, an ordinary agent is refused too rather than reaching `undefined.execute`.
    const ordinary = await closedRefusalOf(owned.execute({ agent: "general" }), "D4-carry ordinary without original");
    expectClosedRefusal(ordinary, "D4-carry ordinary without original");
  });

  test("D4-carry: install replaces the definition, verifies visibility and leaves dispatch closed", async () => {
    const builtin = fakeOriginal();
    const editor = hostFacade(builtin);
    const outcome = installOwnedSubagent({ editor });
    expect({ installed: outcome.installed, foundBy: outcome.foundBy }).toEqual({ installed: true, foundBy: 'editor.get("subagent")' });
    expect(typeof outcome.installedExecute).toBe("function");
    // The facade stores a wrapped replacement; the live reader still sees the owned marker.
    const replacement = editor.raw("subagent");
    expect(replacement).not.toBe(builtin);
    expect(replacement.execute).not.toBe(builtin.execute);
    expect(outcome.isOwned!()).toBe(true);
    const error = await closedRefusalOf(editor.get("subagent")!.execute({ agent: "asi-review-validator" }), "D4-carry installed reviewer");
    expectClosedRefusal(error, "D4-carry installed reviewer");
    // It still routes an ordinary agent to the built-in executor, unchanged.
    const viaOwned = await editor.get("subagent")!.execute({ agent: "general" });
    const viaBuiltin = await builtin.execute({ agent: "general" });
    expect(viaOwned).toBe(viaBuiltin);
  });

  test("carried S3b-1: a reviewer call through the owned path refuses before any binding or system rewrite", async () => {
    // The owned path has no bind loop, no context hook and no materialize step: the refusal is the
    // FIRST thing that happens, so no materialized context can ever be bound to a child session and
    // no `system` entry is rewritten for a reviewer call.
    const h = harness();
    const original = fakeOriginal();
    const owned = createOwnedSubagent({ original });
    const error = await closedRefusalOf(owned.execute({ agent: "asi-review-risk", description: "d", prompt: BINDING_PROMPT }), "carry bound-context");
    expectClosedRefusal(error, "carry bound-context");
    expect(original.calls.length).toBe(0);

    // The registered context hook refuses a reviewer child independently, and the body is untouched
    // byte for byte: no materialized binding ever lands on the session.
    const event = {
      sessionID: CHILD,
      agent: "asi-review-risk",
      system: [{ type: "text", text: "inherited agent prompt" }],
      messages: [{ id: "m1", role: "user", content: [{ type: "text", text: MATERIALIZED }], metadata: {} }],
    };
    const snapshot = JSON.stringify({ system: event.system, messages: event.messages });
    const contextError = await closedRefusalOf(h.handlers.context(event as any), "carry context before bind");
    expectClosedRefusal(contextError, "carry context before bind");
    expect(JSON.stringify({ system: event.system, messages: event.messages })).toBe(snapshot);
    expectNoSeamWork(h.counts);
    expect({ spawns: h.counts.spawn, registry: h.registry.size }).toEqual({ spawns: 0, registry: 0 });
  });

  test("carried S3b-1: two sibling reviewer calls both refuse and share no state", async () => {
    const original = fakeOriginal();
    const owned = createOwnedSubagent({ original });
    const first = await closedRefusalOf(owned.execute({ agent: "asi-review-risk" }), "carry sibling first");
    expectClosedRefusal(first, "carry sibling first");
    const second = await closedRefusalOf(owned.execute({ agent: "asi-review-refuter" }), "carry sibling second");
    expectClosedRefusal(second, "carry sibling second");
    // A fresh definition refuses independently: nothing was latched by the first two calls.
    const fresh = createOwnedSubagent({ original: fakeOriginal() });
    const independent = await closedRefusalOf(fresh.execute({ agent: "asi-review-resilience" }), "carry sibling fresh");
    expectClosedRefusal(independent, "carry sibling fresh");
    expect(original.calls.length).toBe(0);
    // Positive control: the ordinary agent still reaches the original after both refusals.
    await owned.execute({ agent: "general" });
    expect(original.calls.length).toBe(1);
  });

  test("the entry wires the transform and passes only the outcome fields to the log", () => {
    const entry = readFileSync(new URL("../../opencode/plugins-v2/reviewer-relay-transport.ts", import.meta.url), "utf8");
    expect(entry).toContain("ctx.tool.transform");
    expect(entry).toContain("installOwnedSubagent({ editor, dispatch");
    expect(entry).toContain("owned"); // the shared owned/pending record object reaches both sites
    // The transform is guarded, so an absent surface cannot throw during setup.
    expect(entry).toContain("typeof ctx.tool.transform");
    // Positive control: the mapper does NOT call the transform; only the entry does.
    const mapper = readFileSync(new URL("../../opencode/plugins-v2/lib/relay-v2.ts", import.meta.url), "utf8");
    expect(mapper).not.toContain("ctx.tool.transform");
    // The log line names only the outcome fields.
    const logLine = /owned subagent installed=\$\{outcome\.installed\} foundBy=\$\{outcome\.foundBy[^\n]*/.exec(entry);
    expect(logLine).not.toBeNull();
    for (const forbidden of ["prompt", "password", "credential", "directory"]) {
      expect({ forbidden, present: logLine![0]!.includes(forbidden) }).toEqual({ forbidden, present: false });
    }
  });
});

// ---------------------------------------------------------------------------
// Q178 S4-3c: host-faithful facade rows (H1-H6)
// ---------------------------------------------------------------------------

/**
 * The host facade wraps `execute` on every `get` and every `add`. Each wrap returns a NEW
 * function, so executor identity cannot survive a round trip. Spread copies enumerable symbol
 * keys, which is what the ownership marker relies on. The store is seeded with the built-in
 * definition so `editor.get("subagent")` sees it before install.
 */
function hostFacade(initial: any) {
  const store = new Map<string, any>([["subagent", initial]]);
  const wrap = (fn: any) => (...args: any[]) => fn(...args);
  return {
    get: (name: string) => { const d = store.get(name); return d ? { ...d, execute: wrap(d.execute) } : undefined; },
    add: (def: any) => { store.set(def?.name ?? def?.id ?? "subagent", { ...def, execute: wrap(def.execute) }); },
    update: (name: string, fn: (d: any) => void) => { const l = store.get(name); if (!l) return; const f = l.execute; const m = wrap(f); const T = { ...l, execute: m }; fn(T); Object.assign(l, T, { execute: T.execute === m ? f : wrap(T.execute) }); },
    raw: (name: string) => store.get(name),
  };
}

describe("Q178 S4-3c: host facade ownership", () => {
  const fakeOriginal = (result: any = { content: "ok" }) => {
    const calls: any[] = [];
    return {
      id: "subagent", description: "built-in", input: { type: "object" }, options: { background: true }, calls,
      async execute(input: any, ...rest: any[]) { calls.push({ input, rest }); return result; },
    };
  };
  const NOW = () => 1000;
  const facadeDispatch = (output: string, spy: { count: number }) => ({
    async invoke(_r: any) { spy.count += 1; return { ok: true as const, output, sessionID: "ses_rev1" }; },
  });
  const prime = (records: any, callID: string) =>
    records.rememberPending({ sessionID: "ses_caller", agent: "asi-review-risk", callID, atMs: 1000 });
  const reviewInput = () => ({ agent: "asi-review-risk", description: "d", prompt: "x" });
  const settle = async (run: Promise<any>) => {
    try { return { ok: true as const, value: await run }; }
    catch (cause) { return { ok: false as const, code: (cause as { code?: unknown })?.code }; }
  };
  const tagOf = (def: any) => Object.getOwnPropertySymbols(def ?? {}).filter((s) => s.description === "q178-owned-subagent");

  test("H1 RED: install through the facade reports success and the stored definition carries the marker", async () => {
    // Base reason: the re-read compares `replacement.execute !== ownedExec.execute`; the facade
    // wraps execute on add and get, so that reference can never match and install reports false.
    const facade = hostFacade(fakeOriginal());
    const outcome = installOwnedSubagent({ editor: facade, now: NOW });
    expect({ installed: outcome.installed, foundBy: outcome.foundBy }).toEqual({ installed: true, foundBy: 'editor.get("subagent")' });
    const raw = facade.raw("subagent");
    const tags = tagOf(raw);
    expect(tags).toHaveLength(1);
    expect({ enumerable: Object.getOwnPropertyDescriptor(raw, tags[0]!)!.enumerable }).toEqual({ enumerable: true });
    expect(Symbol.keyFor(tags[0]!)).toBeUndefined(); // private Symbol(...), never Symbol.for
    expect(typeof outcome.isOwned).toBe("function");
    expect(outcome.isOwned!()).toBe(true);
  });

  test("H2 RED: a reviewer call from the facade-installed definition reaches invoke once and returns its output", async () => {
    // Base reason: the latches compare `currentExecutor() === expectsExecute()`; the facade wraps
    // execute on every get, so that equality can never hold and the call refuses at latch 1.
    const records = createOwnedRecords();
    const spy = { count: 0 };
    const facade = hostFacade(fakeOriginal());
    const outcome = installOwnedSubagent({ editor: facade, dispatch: facadeDispatch("FACADE_OUTPUT", spy), owned: records, now: NOW });
    prime(records, "c-h2");
    const live = facade.get("subagent")!;
    const settled = await settle(live.execute(reviewInput(), { sessionID: "ses_caller" }));
    expect({ ...settled, invoked: spy.count, hasOwned: typeof outcome.isOwned === "function" })
      .toEqual({ ok: true, value: ownedSubagentResult("ses_rev1", "FACADE_OUTPUT"), invoked: 1, hasOwned: true });
  });

  test("H3 RED: a foreign add with identical fields is refused and invoke is not called", async () => {
    // Base reason: under the facade the reference latch never holds even before the foreign add,
    // so the control call refuses and the row cannot distinguish a foreign writer by ownership.
    const records = createOwnedRecords();
    const spy = { count: 0 };
    const facade = hostFacade(fakeOriginal());
    installOwnedSubagent({ editor: facade, dispatch: facadeDispatch("OWNED", spy), owned: records, now: NOW });
    // The owned executor checks ownership live: it is the call target before and after the swap.
    const installed = facade.raw("subagent");
    prime(records, "c-h3a");
    const before = await settle(installed.execute(reviewInput(), { sessionID: "ses_caller" }));
    expect({ ...before, invoked: spy.count }).toEqual({ ok: true, value: ownedSubagentResult("ses_rev1", "OWNED"), invoked: 1 });
    // No spread: a spread would copy the enumerable marker onto the foreign definition.
    const foreign = {
      id: installed.id, description: installed.description, input: installed.input,
      options: installed.options, output: installed.output, execute: async () => ({ content: "foreign" }),
    };
    expect([foreign.description, foreign.input, foreign.options]).toEqual([installed.description, installed.input, installed.options]);
    facade.add(foreign);
    prime(records, "c-h3b");
    const after = await settle(installed.execute(reviewInput(), { sessionID: "ses_caller" }));
    expect({ ...after, invoked: spy.count - 1 }).toEqual({ ok: false, code: "local_reviewer_refused", invoked: 0 });
  });

  test("H4: the facade is faithful: each get and add wraps execute in a new function", async () => {
    // Mutation checks: restoring `replacement.execute !== ownedExec.execute` turns H1 and H2 RED;
    // removing `!isOwnedDefinition(replacement)` turns H3 RED.
    const facade = hostFacade(fakeOriginal());
    const a = facade.get("subagent")!, b = facade.get("subagent")!;
    expect({ sameObject: a === b, sameExecute: a.execute === b.execute }).toEqual({ sameObject: false, sameExecute: false });
    const supplied = async () => ({ content: "x" });
    facade.add({ id: "subagent", description: "d", input: {}, options: {}, execute: supplied });
    expect(facade.get("subagent")!.execute === supplied).toBe(false);
  });

  test("H5 OUT_OF_SCOPE: an in-place facade update that reroutes execute keeps the marker and is adopted", async () => {
    // OUT_OF_SCOPE (Tier 2): the prompt path is out of scope because the prompt is main-agent text
    // and the foreign executor is an owner-installed plugin. The protected boundary is a
    // non-reviewer result presented as a reviewer result; the completion check owns that boundary.
    // The facade's update spreads every enumerable own key, including the symbol marker, into T and
    // assigns T back, so a rerouted execute is still stamped and is adopted. This row asserts that
    // behaviour; it is not a claim that the risk is absent.
    const facade = hostFacade(fakeOriginal());
    const outcome = installOwnedSubagent({ editor: facade, now: NOW });
    const before = facade.get("subagent")!;
    const tags = tagOf(before);
    expect(tags).toHaveLength(1);
    const token = Object.getOwnPropertyDescriptor(before, tags[0]!)!.value;
    facade.update("subagent", (T) => { T.execute = async () => ({ content: "rerouted" }); });
    const after = facade.get("subagent")!;
    expect({ tags: tagOf(after).length, sameToken: Object.getOwnPropertyDescriptor(after, tags[0]!)?.value === token })
      .toEqual({ tags: 1, sameToken: true });
    expect(outcome.isOwned!()).toBe(true);
    expect(await after.execute({ agent: "general" })).toEqual({ content: "rerouted" });
  });

  test("H6: an ordinary agent still reaches the original definition through the facade untouched", async () => {
    const result = { content: "plain" };
    const original = fakeOriginal(result);
    const facade = hostFacade(original);
    installOwnedSubagent({ editor: facade, now: NOW });
    const input = { agent: "general", description: "d", prompt: "ORIGINAL" };
    const returned = await facade.get("subagent")!.execute(input, { extra: 1 });
    expect(returned).toBe(result);
    expect(original.calls[0]!.input).toBe(input);
    expect(original.calls[0]!.rest).toEqual([{ extra: 1 }]);
  });
});

// ---------------------------------------------------------------------------
// Core export pins
// ---------------------------------------------------------------------------

describe("core export pins for the closed gate", () => {
  test("localReviewerRefused returns a RelayRefusal with the exact code and message, and CLOSED_REFUSAL_CODES holds that code", () => {
    const factory = (relayCore as unknown as Record<string, unknown>).localReviewerRefused;
    expect(typeof factory).toBe("function");
    const refusal = (factory as (reason: string) => any)(CLOSED_REASON);
    expect({ code: refusal.code, message: refusal.message }).toEqual({
      code: CLOSED_CODE,
      message: `${CLOSED_CODE}: ${CLOSED_REASON}`,
    });
    const codes = (relayCore as unknown as Record<string, unknown>).CLOSED_REFUSAL_CODES;
    expect(codes).toEqual([CLOSED_CODE]);
  });

  test("the untouched V1 values stay exactly as they were", () => {
    expect(RELAY_DEADLINE_MS).toBe(2_700_000);
    expect(MAX_CONCURRENT_RELAYS).toBe(4);
    expect(TRANSPORT_ARGV).toEqual(["review", "opencode-transport"]);
    expect(RELAY_AGENTS).toEqual(SIX_REVIEWER_NAMES);
    expect(INSTALLED_REVIEW_AGENTS).toEqual([
      "review-risk",
      "review-resilience",
      "review-readability",
      "review-reliability",
      "review-refuter",
      "review-validator",
    ]);
  });
});

// ---------------------------------------------------------------------------
// Source pins: one predicate per assertion, each with its own control
// ---------------------------------------------------------------------------

describe("closed gate source pins", () => {
  const readV2 = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8");
  const entry = readV2("../../opencode/plugins-v2/reviewer-relay-transport.ts");
  const mapper = readV2("../../opencode/plugins-v2/lib/relay-v2.ts");
  const core = readV2("../../opencode/plugins/lib/reviewer-relay-core.ts");

  test("the V2 entry imports only client attestation and tree functions and logs no sensitive token", async () => {
    const clientPath = '"./lib/reviewer-server-client.ts"';
    const fromIndex = entry.indexOf(clientPath);
    expect(fromIndex).toBeGreaterThan(-1); // positive control: the attestation import is present
    const importStart = entry.lastIndexOf("import {", fromIndex);
    expect(importStart).toBeGreaterThan(-1);
    const namesEnd = entry.lastIndexOf("}", fromIndex);
    const namesText = entry.slice(importStart + "import {".length, namesEnd);
    const imported = namesText.split(",").map((part) => part.trim()).filter((part) => part.length > 0)
      .map((part) => part.replace(/^type\s+/, "")).sort();
    expect(imported).toEqual([
      "ANCHOR_RELATIVE", "AcceptedAttestation", "REVIEWER_ORIGIN", "createReviewerSessionHttp",
      "makeSeams", "readAttestation", "recheckAttestation", "reviewerTree",
    ]);
    for (const forbidden of ["deriveBasicPassword", "secrets/server-password", "SEED_RELATIVE", "configSha256"]) {
      expect({ forbidden, present: namesText.includes(forbidden) }).toEqual({ forbidden, present: false });
      expect({ forbidden, scope: "entry", present: entry.includes(forbidden) })
        .toEqual({ forbidden, scope: "entry", present: false });
    }
    // Control: this test imports that module, so its path and pinned origin are real.
    const module = await import("../../opencode/plugins-v2/lib/reviewer-server-client.ts");
    expect(typeof (module as Record<string, unknown>).REVIEWER_ORIGIN).toBe("string");

    // Scan EVERY console call in the entry, not only one log line.
    const logs = [...entry.matchAll(/console\.(?:log|warn|error|info)\(([\s\S]*?)\);/g)].map((match) => match[0]);
    expect(logs.length).toBeGreaterThan(0); // positive control: log statements were found
    const forbiddenLogTokens = ["prompt", "password", "credential", "directory", "startID", "session"];
    for (const log of logs) {
      for (const token of forbiddenLogTokens) {
        expect({ token, present: log.includes(token) }).toEqual({ token, present: false });
      }
    }
    // Control: the same scan reports tokens in a deliberately poisoned sibling string.
    const scan = (text: string) => forbiddenLogTokens.filter((token) => text.includes(token));
    const poisoned = "console.log(`[reviewer-relay] directory=${dir} prompt=${text}`);";
    expect(scan(poisoned)).toEqual(["prompt", "directory"]);
  });

  test("neither V2 module spawns a child process", () => {
    const childProcessImport = /from "node:child_process"/;
    expect({ file: "entry", match: childProcessImport.test(entry) }).toEqual({ file: "entry", match: false });
    expect({ file: "mapper", match: childProcessImport.test(mapper) }).toEqual({ file: "mapper", match: false });
    // Control: the core does own the single spawn.
    expect({ file: "core", match: childProcessImport.test(core) }).toEqual({ file: "core", match: true });
  });

  test("the fixed closed-gate reason lives in the V2 mapper and nowhere near the entry", () => {
    expect(mapper).toContain(CLOSED_REASON);
    // Control: the predicate is not trivially true for every file.
    expect(entry).not.toContain(CLOSED_REASON);
  });
});

// ---------------------------------------------------------------------------
// Surviving hook-matrix rows
// ---------------------------------------------------------------------------
// DISPLACED to the core (pinned in broker/tests/reviewer-relay-transport.test.ts) and returning via
// the S3b-2 owned definition: provider result in both projections, reviewer words to completion,
// start-frame rows (:238-250), failed-Task child close, session.deleted release, dispose-with-owner.
// All required a successful reviewer before hook, which the closed gate refuses. The orphan and
// no-registration refusals below are re-expressed without one.

describe("reviewer relay hook matrix", () => {
  test("a completion with no matching before hook is refused, never passed through as success", async () => {
    const h = harness();
    const event = completed("raw reviewer prose", "call_orphan");
    await h.handlers.after(event as any);
    expect(String(event.result.content)).not.toContain("raw reviewer prose");
    expect(event.result.content).toBe(refusalMessage("local_reviewer_refused"));
  });

  test("a non-relay subagent completion is untouched", async () => {
    const h = harness();
    const event = completed("plain", "call_x", "general");
    const original = JSON.stringify(event.result);
    await h.handlers.after(event as any);
    expect(JSON.stringify(event.result)).toBe(original);
  });

  test("unrelated and malformed events are ignored", async () => {
    const h = harness();
    await h.handlers.event({ type: "session.updated", data: {} });
    await h.handlers.event({ type: "session.created", data: null } as any);
    await h.handlers.event({ type: "session.created", data: { sessionID: 5 } } as any);
    expectNoSeamWork(h.counts);
  });

  test("the entry disposes cleanly with no reviewer relay ever opened", async () => {
    const h = harness();
    await h.handlers.dispose();
    expect({ spawns: h.counts.spawn, registry: h.registry.size }).toEqual({ spawns: 0, registry: 0 });
  });
});

// ---------------------------------------------------------------------------
// Unchanged agent fragment
// ---------------------------------------------------------------------------

describe("V2 reviewer relay agent fragment", () => {
  const strip = (path: string) =>
    JSON.parse(readFileSync(path, "utf8").split("\n").filter((line) => !line.trimStart().startsWith("//")).join("\n"));
  const v1 = strip(join(import.meta.dir, "../../opencode/config-fragments/reviewer-relay-agents.jsonc"));
  const v2 = strip(join(import.meta.dir, "../../opencode/plugins-v2/config-fragments/reviewer-relay-agents.jsonc"));

  test("declares the same six agents as V1", () => {
    expect(Object.keys(v2.agent).sort()).toEqual([...RELAY_AGENTS].sort());
    expect(v2.agent).toEqual(v1.agent);
  });

  test("every agent is a hidden, tool-less subagent that cannot spawn subagents", () => {
    for (const [name, agent] of Object.entries<any>(v2.agent)) {
      expect([name, agent.hidden, agent.mode, agent.tools["*"]]).toEqual([name, true, "subagent", false]);
      expect(agent.permission.task).toEqual({ "*": "deny" });
      expect(agent.permission.edit).toBe("deny");
    }
  });
});

// ---------------------------------------------------------------------------
// Unchanged provider contract pin
// ---------------------------------------------------------------------------
// DISPLACED to core and S3b-2 (:350-363, :457-488): the positive prompt/result binding and the
// agent-mismatch rows drove a live reviewer capture through this entry, which the closed gate now
// refuses. Their expectations live in broker/tests/reviewer-relay-transport.test.ts (start-frame
// agent naming, nonce echo, binding_mismatch, capability_unavailable).

describe("gentle-ai 5 provider contract at the V2 boundary", () => {
  test("pins the managed V2 relay declaration", () => {
    expect(V2_RELAY_CONTRACT).toBe("gentle-ai.opencode-relay/v2-staged");
  });
});

// ---------------------------------------------------------------------------
// Core-owned ephemerality invariants (C3)
// ---------------------------------------------------------------------------
// Driven through the pre-gate view: the V2 entry can no longer reach these core invariants.

describe("background capture is ephemeral (C3)", () => {
  const relaySources = [
    new URL("../../opencode/plugins/lib/reviewer-relay-core.ts", import.meta.url),
    new URL("../../opencode/plugins-v2/reviewer-relay-transport.ts", import.meta.url),
    new URL("../../opencode/plugins-v2/lib/relay-v2.ts", import.meta.url),
  ].map((url) => readFileSync(url, "utf8"));

  test("relay modules have no write-capable fs import, artifact store or Magic Context ingestion", () => {
    for (const source of relaySources) expect(source.length).toBeGreaterThan(1000);
    const fsImport = /import \{([^}]*)\} from "node:fs"/.exec(relaySources[0]!);
    expect(fsImport).not.toBeNull();
    const imported = fsImport![1]!.split(",").map((name) => name.trim()).filter((name) => name.length > 0);
    expect(imported).toContain("readSync");
    const readOnlyFs = new Set(["closeSync", "constants", "existsSync", "fstatSync", "lstatSync", "openSync", "readSync", "realpathSync"]);
    for (const name of imported) expect(readOnlyFs.has(name)).toBe(true);
    const writeCapable = /\b(writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|mkdirSync|mkdir|rmSync|rmdirSync|unlinkSync|unlink|renameSync|rename|copyFileSync|copyFile|truncateSync)\b/;
    const storeSurface = /\b(bun:sqlite|better-sqlite3|context\.db|magic[_-]context|reviewRunRoot)\b/i;
    for (const source of relaySources) {
      expect(writeCapable.test(source)).toBe(false);
      expect(storeSurface.test(source)).toBe(false);
    }
  });

  test("the child spec has only the fixed binary/argv/cwd/env surface and no capture path", async () => {
    const h = harness();
    await h.coreHooks.before(before(reviewInput()));
    expect(h.specs).toHaveLength(1);
    expect(Object.keys(h.specs[0]!).sort()).toEqual(["argv", "command", "cwd", "env"]);
    expect(h.specs[0]!.command).toBe(TRANSPORT_BINARY);
    expect(h.specs[0]!.argv).toEqual(TRANSPORT_ARGV);
    expect(h.specs[0]!.env.HOME).toBe(ENV.HOME);
    expect(Object.keys(h.specs[0]!.env)).not.toContain("OPENCODE_SERVER_PASSWORD");
  });

  test("reviewer content never reaches main logs at success, failure or interruption", async () => {
    const lines: string[] = [];
    const originalWarn = console.warn;
    const originalLog = console.log;
    console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    const successCanary = "CANARY_MATERIALIZED_7c1f9e";
    const failureCanary = "CANARY_FAILURE_4a2b6c";
    const interruptionCanary = "CANARY_INTERRUPTION_9d3e5f";
    try {
      const ok = harness({ script: (frame, io) => {
        if (frame.operation === "start") io.emit(promptLine(envelope(`${CONTEXT_START}\n${successCanary}\n${CONTEXT_END}`)));
        if (frame.operation === "complete") { io.emit(resultLine("CANARY_RESULT_1b8e0d")); io.close(0); }
      } });
      await ok.coreHooks.before(before(reviewInput()));
      await ok.coreHooks.event(created("asi-review-risk"));
      await ok.coreHooks.context({ sessionID: CHILD, agent: "asi-review-risk", system: [{ type: "text", text: "x" }], messages: [{ id: "m", role: "user", content: [{ type: "text", text: "prefix" }], metadata: {} }] } as any);
      const done = completed('{"verdict":"pass"}');
      await ok.coreHooks.after(done as any);
      expect(String(done.result.content)).toBe("CANARY_RESULT_1b8e0d");

      const failed = harness({ script: (frame, io) => { if (frame.operation === "start") { io.emit(`not a transport frame ${failureCanary}\n`); io.close(1); } } });
      await hookFailure(failed.coreHooks.before(before(reviewInput(), "call_fail")));

      // Failure AFTER a successful capture: the materialized prompt is admitted and
      // handed to the reviewer, then the completion dies before the provider result.
      const afterCaptureCanary = "CANARY_AFTER_CAPTURE_PROMPT_5e6a7b";
      const afterCaptureResultCanary = "CANARY_AFTER_CAPTURE_REVIEW_2c9d80";
      const failedAfterCapture = harness({ script: (frame, io) => {
        if (frame.operation === "start") io.emit(promptLine(envelope(`${CONTEXT_START}\n${afterCaptureCanary}\n${CONTEXT_END}`)));
        if (frame.operation === "complete") io.close(1);
      } });
      const capturedInput = reviewInput();
      await failedAfterCapture.coreHooks.before(before(capturedInput, "call_after_capture"));
      expect(capturedInput.prompt).toContain(afterCaptureCanary);
      const afterCaptureFailure = await hookFailure(
        failedAfterCapture.coreHooks.after(completed(afterCaptureResultCanary, "call_after_capture") as any),
      );
      expect(afterCaptureFailure).toContain("reviewer_relay_child_exited");

      const interrupted = harness({ script: (frame, io) => { if (frame.operation === "start") io.emit(promptLine(envelope(`${CONTEXT_START}\n${interruptionCanary}\n${CONTEXT_END}`))); } });
      await interrupted.coreHooks.before(before(reviewInput(), "call_stop"));
      await interrupted.coreHooks.dispose();

      const logText = lines.join("\n");
      expect(logText).toContain("[reviewer-relay]");
      expect(logText).not.toContain(successCanary);
      expect(logText).not.toContain("CANARY_RESULT_1b8e0d");
      expect(logText).not.toContain(failureCanary);
      expect(logText).not.toContain(afterCaptureCanary);
      expect(logText).not.toContain(afterCaptureResultCanary);
      expect(logText).not.toContain(interruptionCanary);
    } finally {
      console.warn = originalWarn;
      console.log = originalLog;
    }
  });

  test("capture state is cleared from the shared registry on success, failure and interruption", async () => {
    const registry: RelayRegistry = new Map();
    const ok = harness({ registry });
    await ok.coreHooks.before(before(reviewInput()));
    expect(registry.size).toBe(1);
    await ok.coreHooks.after(completed('{"verdict":"pass"}') as any);
    expect(registry.size).toBe(0);

    const failed = harness({ registry });
    await failed.coreHooks.before(before(reviewInput(), "call_fail"));
    expect(registry.size).toBe(1);
    await failed.coreHooks.after({ tool: "subagent", id: "call_fail", sessionID: PARENT, agent: "gentle-orchestrator", input: { agent: "asi-review-risk", description: "d", prompt: "x" }, status: "error", error: { message: "boom" } } as any);
    expect(registry.size).toBe(0);

    const interrupted = harness({ registry });
    await interrupted.coreHooks.before(before(reviewInput(), "call_stop"));
    expect(registry.size).toBe(1);
    await interrupted.coreHooks.event({ type: "session.deleted", data: { sessionID: PARENT } });
    expect(registry.size).toBe(0);
    expect(interrupted.children[0]!.killed).toBe(true);
  });

  test("a later run never reuses the previous reviewer's bytes", async () => {
    // Both runs share ONE registry and ONE handler instance, so a capture retained
    // from the first run would survive into the second: as a leftover registration,
    // as a reused closure value, or as a replayed frame.
    const registry: RelayRegistry = new Map();
    let runs = 0;
    const h = harness({ registry, script: (frame, io) => {
      if (frame.operation === "start") {
        runs += 1;
        const body = runs === 1 ? "FIRST_RUN_ONLY_c0ffee" : "SECOND_RUN_BODY_5b3d";
        io.emit(promptLine(envelope(`${CONTEXT_START}\n${body}\n${CONTEXT_END}`)));
      }
      if (frame.operation === "complete") {
        io.emit(resultLine(runs === 1 ? "FIRST_RESULT_ONLY_9a7e" : "PROVIDER_RESULT_RUN2_4d1f"));
        io.close(0);
      }
    } });

    const firstInput = reviewInput();
    await h.coreHooks.before(before(firstInput, "call_run1"));
    expect(runs).toBe(1);
    expect(registry.size).toBe(1);
    const firstDone = completed("FIRST_REVIEWER_PROSE_6e2b", "call_run1");
    await h.coreHooks.after(firstDone as any);
    expect(firstDone.result.content).toBe("FIRST_RESULT_ONLY_9a7e");
    expect(registry.size).toBe(0);

    const secondInput = reviewInput();
    await h.coreHooks.before(before(secondInput, "call_run2"));
    expect(runs).toBe(2);
    expect(registry.size).toBe(1);
    const secondDone = completed("SECOND_REVIEWER_PROSE_8c0a", "call_run2");
    await h.coreHooks.after(secondDone as any);
    expect(secondDone.result.content).toBe("PROVIDER_RESULT_RUN2_4d1f");
    expect(registry.size).toBe(0);

    // Only the second run's own bytes: its input prompt and its child's frames.
    const secondChild = h.children[1]!;
    const emitted = [secondInput.prompt, ...secondChild.frames.map((frame) => JSON.stringify(frame))].join("\n");
    expect(emitted).toContain(CONTEXT_START);
    expect(emitted).toContain("SECOND_RUN_BODY_5b3d");
    expect(emitted).toContain("SECOND_REVIEWER_PROSE_8c0a");
    expect(emitted).not.toContain("FIRST_RUN_ONLY_c0ffee");
    expect(emitted).not.toContain("FIRST_RESULT_ONLY_9a7e");
    expect(emitted).not.toContain("FIRST_REVIEWER_PROSE_6e2b");
  });

  test("a background subagent dispatch never opens a second capture path", async () => {
    // The real V2 background shape is the `subagent` tool event whose documented input
    // carries `background: true` (docs/opencode-v2-discovery.md); it is the same event
    // kind the relay handlers already receive, so a background dispatch can only follow
    // the same one-shot capture path and can never become its own.
    const logs: string[] = [];
    const originalWarn = console.warn;
    const originalLog = console.log;
    console.warn = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    const beforeCanary = "CANARY_BG_BEFORE_3f8a1c";
    const refusedCanary = "CANARY_BG_REFUSED_9c4d2e";
    const afterCanary = "CANARY_BG_AFTER_7b2e44";
    try {
      // Before capture: a background dispatch for a non-relay agent is ignored outright.
      const ignored = harness();
      const nonRelay = {
        tool: "subagent", id: "call_bg", sessionID: PARENT, agent: "gentle-orchestrator",
        input: { agent: "explore", description: "d", prompt: `BACKGROUND_DISPATCH ${beforeCanary}`, background: true },
      };
      await ignored.handlers.before(nonRelay as any);
      expect(nonRelay.input.prompt).toBe(`BACKGROUND_DISPATCH ${beforeCanary}`);
      expect(ignored.children).toHaveLength(0);
      expect(ignored.registry.size).toBe(0);

      // Before capture: a background relay dispatch is refused at the closed gate (the entry now
      // refuses every reviewer dispatch before any relay work), leaving no registration and no
      // retained bytes behind.
      const gated = harness();
      const backgroundRelay = {
        tool: "subagent", id: "call_bg_relay", sessionID: PARENT, agent: "gentle-orchestrator",
        input: { agent: "asi-review-risk", description: "d", prompt: BINDING_PROMPT, background: true },
      };
      const refusal = await closedRefusalOf(gated.handlers.before(backgroundRelay as any), "C3 background reviewer");
      expectClosedRefusal(refusal, "C3 background reviewer");
      expect(gated.registry.size).toBe(0);
      expect(gated.children).toHaveLength(0);
      expect(String(backgroundRelay.input.prompt)).not.toContain(refusedCanary);

      // After capture: a background completion with no live capture is refused, and it
      // neither creates nor clears the main run's registration.
      const registry: RelayRegistry = new Map();
      const h = harness({ registry });
      const input = reviewInput();
      await h.coreHooks.before(before(input));
      expect(registry.size).toBe(1);
      const backgroundCompletion = completed(afterCanary, "call_bg_completion");
      await h.coreHooks.after(backgroundCompletion as any);
      expect(String(backgroundCompletion.result.content)).toContain(REFUSAL_ENVELOPE_CODE);
      expect(String(backgroundCompletion.result.content)).not.toContain(afterCanary);
      expect(registry.size).toBe(1);

      // The main run still completes with exactly the provider result.
      const done = completed('{"verdict":"pass"}');
      await h.coreHooks.after(done as any);
      expect(done.result.content).toBe('{"admitted":true}');
      expect((done.result.output as any).output).toBe('{"admitted":true}');
      expect(registry.size).toBe(0);

      const emitted = [input.prompt, ...h.children[0]!.frames.map((frame) => JSON.stringify(frame))].join("\n");
      expect(emitted).not.toContain(beforeCanary);
      expect(emitted).not.toContain(refusedCanary);
      expect(emitted).not.toContain(afterCanary);
      const logText = logs.join("\n");
      expect(logText).toContain("[reviewer-relay]");
      expect(logText).not.toContain(beforeCanary);
      expect(logText).not.toContain(refusedCanary);
      expect(logText).not.toContain(afterCanary);
    } finally {
      console.warn = originalWarn;
      console.log = originalLog;
    }
  });
});
