import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTEXT_END,
  CONTEXT_START,
  REFUSAL_ENVELOPE_CODE,
  RELAY_AGENTS,
  TRANSPORT_ARGV,
  TRANSPORT_BINARY,
  TRANSPORT_ISOLATION_SYSTEM,
  TRANSPORT_SCHEMA,
  createReviewerRelayHooks,
  type RelayRegistry,
  type TransportChild,
  type TransportHandlers,
  type TransportSpawn,
  type TransportSpawnSpec,
} from "../../opencode/plugins/lib/reviewer-relay-core.ts";
import { V2_RELAY_CONTRACT } from "../../opencode/plugins-v2/reviewer-relay-transport.ts";
import { createRelayV2Handlers } from "../../opencode/plugins-v2/lib/relay-v2.ts";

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

function harness(options: HarnessOptions = {}) {
  const children: ScriptedChild[] = [];
  const specs: TransportSpawnSpec[] = [];
  const registry: RelayRegistry = options.registry ?? new Map();
  const spawn: TransportSpawn = (spec, handlers) => {
    specs.push(spec);
    const child = new ScriptedChild(handlers, options.resultOutput ?? '{"admitted":true}', options.script);
    children.push(child);
    return child;
  };
  const core = createReviewerRelayHooks({
    directory: join(root, "other"),
    worktree: join(root, "other"),
    client: { session: { get: async () => ({ data: { directory: options.sessionDirectory ?? canonicalRepo } }) } },
    brokerRequest: async () => ({ projects: [{ id: "repo", path: canonicalRepo }] }),
    spawn,
    ...(options.relayContract ? { relayContract: options.relayContract } : {}),
    realpath: realpathSync,
    env: ENV,
    registry,
    rootCache: new Map(),
  });
  const handlers = createRelayV2Handlers(core, { childBindWaitMs: 0 });
  return { handlers, children, specs, registry };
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
const refusedLine = (error: string, cause?: string) => frameLine({ schema: TRANSPORT_SCHEMA, operation: "refused", error, ...(cause !== undefined ? { cause } : {}) });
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

describe("before hook (subagent -> provider prompt)", () => {
  test("replaces the Task prompt of a relay agent with the provider-materialized prompt", async () => {
    const h = harness();
    const input = { agent: "asi-review-risk", description: "review", prompt: BINDING_PROMPT };
    await h.handlers.before(before(input));
    expect(input.prompt).toBe(MATERIALIZED);
    expect(h.children).toHaveLength(1);
  });

  test("a non-relay subagent, the installed review-* names and other tools are untouched", async () => {
    const h = harness();
    for (const agent of ["general", "explore", "review-risk"]) {
      const input = { agent, description: "d", prompt: "ORIGINAL" };
      await h.handlers.before(before(input, `c-${agent}`));
      expect(input.prompt).toBe("ORIGINAL");
    }
    const other = { agent: "asi-review-risk", prompt: "ORIGINAL" };
    await h.handlers.before({ tool: "shell", id: "c-shell", sessionID: PARENT, agent: "x", input: other });
    expect(other.prompt).toBe("ORIGINAL");
    expect(h.children).toHaveLength(0);
  });

  test("a refusal is thrown so the model sees the typed text, and nothing is spawned for an unbound session root", async () => {
    const h = harness({ sessionDirectory: join(root, "elsewhere") });
    const input = { agent: "asi-review-risk", description: "d", prompt: BINDING_PROMPT };
    const error = await h.handlers.before(before(input)).catch((e) => e as Error);
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).toMatch(/relay|root|allowlist/i);
    expect(h.children).toHaveLength(0);
  });

  test("an input with no prompt is refused", async () => {
    const h = harness();
    await expect(h.handlers.before(before({ agent: "asi-review-risk" }))).rejects.toThrow(/prompt/);
  });

  test("every relay agent is handled", async () => {
    for (const agent of RELAY_AGENTS) {
      const h = harness();
      const input = { agent, description: "d", prompt: BINDING_PROMPT };
      await h.handlers.before(before(input));
      expect(input.prompt).toBe(MATERIALIZED);
    }
  });
});

describe("child session context", () => {
  async function started() {
    const h = harness();
    const input = { agent: "asi-review-risk", description: "d", prompt: BINDING_PROMPT };
    await h.handlers.before(before(input));
    await h.handlers.event(created("asi-review-risk"));
    return h;
  }

  test("a bound child gets only the transport boundary as system and the provider payload as its user message", async () => {
    const h = await started();
    const event = {
      sessionID: CHILD,
      agent: "asi-review-risk",
      system: [{ type: "text", text: "inherited agent prompt" }, { type: "text", text: "project rules" }],
      messages: [{ id: "m1", role: "user", content: [{ type: "text", text: `You are a subagent spawned by another session.\n${MATERIALIZED}` }], metadata: {} }],
    };
    await h.handlers.context(event as any);
    expect(event.system).toEqual([{ type: "text", text: TRANSPORT_ISOLATION_SYSTEM }]);
    expect(event.messages[0]!.content[0]!.text).toBe(MATERIALIZED);
  });

  test("the V2 'You are a subagent' prefix never reaches the reviewer", async () => {
    const h = await started();
    const event = {
      sessionID: CHILD, agent: "asi-review-risk", system: [{ type: "text", text: "x" }],
      messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "You are a subagent spawned by another session.\nOTHER" }], metadata: {} }],
    };
    await h.handlers.context(event as any);
    expect(event.messages[0]!.content[0]!.text).not.toContain("You are a subagent");
  });

  test("a session that is not a relay child is left alone", async () => {
    const h = await started();
    const event = { sessionID: "ses_other", agent: "build", system: [{ type: "text", text: "keep" }], messages: [{ id: "m", role: "user", content: [{ type: "text", text: "hi" }], metadata: {} }] };
    await h.handlers.context(event as any);
    expect(event.system).toEqual([{ type: "text", text: "keep" }]);
    expect(event.messages[0]!.content[0]!.text).toBe("hi");
  });

  test("a context that arrives before the session.created event still binds the child", async () => {
    const h = harness();
    await h.handlers.before(before({ agent: "asi-review-risk", description: "d", prompt: BINDING_PROMPT }));
    const event = {
      sessionID: CHILD, agent: "asi-review-risk", system: [{ type: "text", text: "x" }],
      messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "prefix\nX" }], metadata: {} }],
    };
    await h.handlers.context(event as any);
    expect(event.system).toEqual([{ type: "text", text: TRANSPORT_ISOLATION_SYSTEM }]);
    expect(event.messages[0]!.content[0]!.text).toBe(MATERIALIZED);
  });
});

describe("start frame (V2 provider binding)", () => {
  test("names the provider role (review-*) of the dispatched asi-review agent when the V2 contract is declared", async () => {
    const h = harness({ relayContract: "gentle-ai.opencode-relay/v2-staged" });
    await h.handlers.before(before({ agent: "asi-review-resilience", description: "d", prompt: BINDING_PROMPT }));
    expect(h.children[0]!.frames[0]).toMatchObject({ operation: "start", agent: "review-resilience" });
  });

  test("sends no agent without the contract", async () => {
    const h = harness();
    await h.handlers.before(before({ agent: "asi-review-risk", description: "d", prompt: BINDING_PROMPT }));
    expect(h.children[0]!.frames[0]).not.toHaveProperty("agent");
  });
});

describe("after hook (provider result replaces the reviewer's prose)", () => {
  const completed = (text: string, id = "call_1", agent = "asi-review-risk") => ({
    tool: "subagent", id, sessionID: PARENT, agent: "gentle-orchestrator", input: { agent, description: "d", prompt: "x" }, status: "completed" as const,
    result: { output: { sessionID: CHILD, status: "completed", output: text }, content: [{ type: "text", text: `<subagent sessionID="${CHILD}" state="completed">\n${text}\n</subagent>` }], metadata: {} },
  });

  test("returns the provider result unchanged in both projections", async () => {
    const h = harness({ resultOutput: '{"admitted":true}' });
    await h.handlers.before(before({ agent: "asi-review-risk", description: "d", prompt: BINDING_PROMPT }));
    const event = completed('{"verdict":"pass"}');
    await h.handlers.after(event as any);
    expect(event.result.content).toBe('{"admitted":true}');
    expect((event.result.output as any).output).toBe('{"admitted":true}');
    expect(h.children[0]!.frames.map((f) => f.operation)).toEqual(["start", "complete"]);
  });

  test("the reviewer's own words are what the provider is given to complete", async () => {
    const h = harness();
    await h.handlers.before(before({ agent: "asi-review-risk", description: "d", prompt: BINDING_PROMPT }));
    await h.handlers.after(completed("REVIEWER_JSON") as any);
    expect(h.children[0]!.frames.find((f) => f.operation === "complete")!.output).toBe("REVIEWER_JSON");
  });

  test("a completion with no matching before hook is refused, never passed through as success", async () => {
    const h = harness();
    const event = completed("raw reviewer prose", "call_orphan");
    await h.handlers.after(event as any);
    expect(String(event.result.content)).not.toContain("raw reviewer prose");
    expect(String(event.result.content)).toMatch(/relay|before hook/i);
  });

  test("a non-relay subagent completion is untouched", async () => {
    const h = harness();
    const event = completed("plain", "call_x", "general");
    const original = JSON.stringify(event.result);
    await h.handlers.after(event as any);
    expect(JSON.stringify(event.result)).toBe(original);
  });

  test("a failed reviewer Task still closes the relay child", async () => {
    const h = harness();
    await h.handlers.before(before({ agent: "asi-review-risk", description: "d", prompt: BINDING_PROMPT }));
    await h.handlers.after({
      tool: "subagent", id: "call_1", sessionID: PARENT, agent: "gentle-orchestrator",
      input: { agent: "asi-review-risk", description: "d", prompt: "x" }, status: "error", error: { message: "boom" },
    } as any);
    expect(h.children[0]!.killed || h.children[0]!.frames.some((f) => f.operation === "complete")).toBe(true);
  });
});

describe("events", () => {
  test("session.deleted releases the relay for that parent", async () => {
    const h = harness();
    await h.handlers.before(before({ agent: "asi-review-risk", description: "d", prompt: BINDING_PROMPT }));
    await h.handlers.event({ type: "session.deleted", data: { sessionID: PARENT } });
    expect(h.children[0]!.killed).toBe(true);
  });

  test("unrelated and malformed events are ignored", async () => {
    const h = harness();
    await h.handlers.event({ type: "session.updated", data: {} });
    await h.handlers.event({ type: "session.created", data: null } as any);
    await h.handlers.event({ type: "session.created", data: { sessionID: 5 } } as any);
  });

  test("dispose closes everything it owns", async () => {
    const h = harness();
    await h.handlers.before(before({ agent: "asi-review-risk", description: "d", prompt: BINDING_PROMPT }));
    await h.handlers.dispose();
    expect(h.children[0]!.killed).toBe(true);
  });
});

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

describe("gentle-ai 5 provider contract at the V2 boundary", () => {
  test("pins the managed V2 relay declaration", () => {
    expect(V2_RELAY_CONTRACT).toBe("gentle-ai.opencode-relay/v2-staged");
  });

  test("a positive prompt/result binds at the V2 boundary and echoes the provider nonce exactly once", async () => {
    const h = harness({ relayContract: V2_RELAY_CONTRACT });
    const input = reviewInput();
    await h.handlers.before(before(input));
    expect(input.prompt).toBe(MATERIALIZED);
    const done = completed('{"verdict":"pass"}');
    await h.handlers.after(done as any);
    const frames = h.children[0]!.frames;
    expect(frames.map((frame) => frame.operation)).toEqual(["start", "complete"]);
    expect(frames[0]).toMatchObject({ agent: "review-risk", prompt: BINDING_PROMPT });
    expect(frames[1]).toMatchObject({ nonce: "n1", output: '{"verdict":"pass"}' });
    expect(done.result.content).toBe('{"admitted":true}');
    expect((done.result.output as any).output).toBe('{"admitted":true}');
  });

  test("a malformed provider frame refuses before the materialized prompt is delivered", async () => {
    const h = harness({ script: (frame, io) => { if (frame.operation === "start") { io.emit("not a transport frame\n"); io.close(1); } } });
    const input = reviewInput();
    const message = await hookFailure(h.handlers.before(before(input)));
    expect(message).toContain("reviewer_relay_frame_malformed");
    expect(input.prompt).toContain(REFUSAL_ENVELOPE_CODE);
    expect(input.prompt).not.toBe(MATERIALIZED);
    expect(h.children[0]!.killed).toBe(true);
  });

  test("a wrong-agent provider refusal is typed and never materializes", async () => {
    const h = harness({
      relayContract: V2_RELAY_CONTRACT,
      script: (frame, io) => {
        if (frame.operation !== "start") return;
        io.emit(refusedLine("binding_mismatch", "role_mismatch"));
        io.stderr("Error: opencode_review_transport_binding_invalid: start agent does not match the review binding\n");
        io.close(1);
      },
    });
    const input = reviewInput();
    const message = await hookFailure(h.handlers.before(before(input)));
    expect(message).toContain("binding_mismatch");
    expect(message).toContain("role_mismatch");
    expect(message).toContain("opencode_review_transport_binding_invalid");
    expect(input.prompt).toContain(REFUSAL_ENVELOPE_CODE);
    expect(h.children[0]!.frames[0]).toMatchObject({ operation: "start", agent: "review-risk" });
  });

  test("a missing capability refusal is typed and never materializes", async () => {
    const h = harness({
      script: (frame, io) => {
        if (frame.operation !== "start") return;
        io.emit(refusedLine("capability_unavailable"));
        io.stderr("Error: opencode_review_transport_capability_unavailable\n");
        io.close(1);
      },
    });
    const input = reviewInput();
    const message = await hookFailure(h.handlers.before(before(input)));
    expect(message).toContain("capability_unavailable");
    expect(input.prompt).toContain(REFUSAL_ENVELOPE_CODE);
  });

  test("a materialization-envelope-missing prompt is refused distinctly from a hash mismatch", async () => {
    const h = harness({ script: (frame, io) => { if (frame.operation === "start") io.emit(promptLine(`${CONTEXT_START}\nreview body\n${CONTEXT_END}`)); } });
    const input = reviewInput();
    const message = await hookFailure(h.handlers.before(before(input)));
    expect(message).toContain("GENTLE_AI_REVIEW_PROVIDER_MATERIALIZATION");
    expect(message).not.toMatch(/sha-?256|hash/i);
    expect(input.prompt).toContain(REFUSAL_ENVELOPE_CODE);
  });

  test("a materialized lens prompt missing the END delimiter is refused", async () => {
    const h = harness({ script: (frame, io) => { if (frame.operation === "start") io.emit(promptLine(envelope(`${CONTEXT_START}\ntruncated patch`))); } });
    const input = reviewInput();
    const message = await hookFailure(h.handlers.before(before(input)));
    expect(message).toContain(CONTEXT_END);
    expect(input.prompt).toContain(REFUSAL_ENVELOPE_CODE);
  });

  test("a premature EOF without a result refuses the completion", async () => {
    const h = harness({ script: (frame, io) => { if (frame.operation === "start") io.emit(promptLine(MATERIALIZED)); } });
    await h.handlers.before(before(reviewInput()));
    const pending = hookFailure(h.handlers.after(completed('{"verdict":"pass"}') as any));
    h.children[0]!.close(0);
    expect(await pending).toContain("reviewer_relay_child_exited");
    expect(h.children[0]!.frames.map((frame) => frame.operation)).toEqual(["start", "complete"]);
  });

  test("a nonzero exit before the prompt refuses the Task boundary", async () => {
    const h = harness({ script: (frame, io) => { if (frame.operation === "start") { io.stderr("boom\n"); io.close(1); } } });
    const input = reviewInput();
    const message = await hookFailure(h.handlers.before(before(input)));
    expect(message).toContain("reviewer_relay_child_exited");
    expect(message).toContain("(1)");
    expect(input.prompt).toContain(REFUSAL_ENVELOPE_CODE);
  });

  test("a completion is single-use: a replay cannot resend the provider nonce", async () => {
    const h = harness();
    await h.handlers.before(before(reviewInput()));
    await h.handlers.after(completed('{"verdict":"pass"}') as any);
    const framesAfterFirst = h.children[0]!.frames.length;
    const replay = completed("REPLAY_ATTEMPT");
    await h.handlers.after(replay as any);
    expect(String(replay.result.content)).toContain(REFUSAL_ENVELOPE_CODE);
    expect(String(replay.result.content)).not.toContain("REPLAY_ATTEMPT");
    expect(h.children[0]!.frames).toHaveLength(framesAfterFirst);
  });
});

describe("agent mismatch at the V2 session binding", () => {
  const contextFor = (agent: string, text: string) => ({
    sessionID: CHILD,
    agent,
    system: [{ type: "text", text: "inherited agent prompt" }],
    messages: [{ id: "m1", role: "user", content: [{ type: "text", text }], metadata: {} }],
  });

  test("a child created for a sibling relay agent never receives the dispatched agent's prompt", async () => {
    const h = harness();
    await h.handlers.before(before(reviewInput()));
    await h.handlers.event(created("asi-review-resilience"));
    const event = contextFor("asi-review-resilience", "You are a subagent spawned by another session.\nOTHER");
    await h.handlers.context(event as any);
    expect(event.system).toEqual([{ type: "text", text: TRANSPORT_ISOLATION_SYSTEM }]);
    expect(event.messages[0]!.content[0]!.text).not.toBe(MATERIALIZED);
    expect(event.messages[0]!.content[0]!.text).toContain("OTHER");
    const done = completed('{"verdict":"pass"}');
    await h.handlers.after(done as any);
    expect(done.result.content).toBe('{"admitted":true}');
  });

  test("a matching child binding receives exactly the provider payload (positive control)", async () => {
    const h = harness();
    await h.handlers.before(before(reviewInput()));
    await h.handlers.event(created("asi-review-risk"));
    const event = contextFor("asi-review-risk", "You are a subagent spawned by another session.\nOTHER");
    await h.handlers.context(event as any);
    expect(event.system).toEqual([{ type: "text", text: TRANSPORT_ISOLATION_SYSTEM }]);
    expect(event.messages[0]!.content[0]!.text).toBe(MATERIALIZED);
  });
});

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
    await h.handlers.before(before(reviewInput()));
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
      await ok.handlers.before(before(reviewInput()));
      await ok.handlers.event(created("asi-review-risk"));
      await ok.handlers.context({ sessionID: CHILD, agent: "asi-review-risk", system: [{ type: "text", text: "x" }], messages: [{ id: "m", role: "user", content: [{ type: "text", text: "prefix" }], metadata: {} }] } as any);
      const done = completed('{"verdict":"pass"}');
      await ok.handlers.after(done as any);
      expect(String(done.result.content)).toBe("CANARY_RESULT_1b8e0d");

      const failed = harness({ script: (frame, io) => { if (frame.operation === "start") { io.emit(`not a transport frame ${failureCanary}\n`); io.close(1); } } });
      await hookFailure(failed.handlers.before(before(reviewInput(), "call_fail")));

      // Failure AFTER a successful capture: the materialized prompt is admitted and
      // handed to the reviewer, then the completion dies before the provider result.
      const afterCaptureCanary = "CANARY_AFTER_CAPTURE_PROMPT_5e6a7b";
      const afterCaptureResultCanary = "CANARY_AFTER_CAPTURE_REVIEW_2c9d80";
      const failedAfterCapture = harness({ script: (frame, io) => {
        if (frame.operation === "start") io.emit(promptLine(envelope(`${CONTEXT_START}\n${afterCaptureCanary}\n${CONTEXT_END}`)));
        if (frame.operation === "complete") io.close(1);
      } });
      const capturedInput = reviewInput();
      await failedAfterCapture.handlers.before(before(capturedInput, "call_after_capture"));
      expect(capturedInput.prompt).toContain(afterCaptureCanary);
      const afterCaptureFailure = await hookFailure(
        failedAfterCapture.handlers.after(completed(afterCaptureResultCanary, "call_after_capture") as any),
      );
      expect(afterCaptureFailure).toContain("reviewer_relay_child_exited");

      const interrupted = harness({ script: (frame, io) => { if (frame.operation === "start") io.emit(promptLine(envelope(`${CONTEXT_START}\n${interruptionCanary}\n${CONTEXT_END}`))); } });
      await interrupted.handlers.before(before(reviewInput(), "call_stop"));
      await interrupted.handlers.dispose();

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
    await ok.handlers.before(before(reviewInput()));
    expect(registry.size).toBe(1);
    await ok.handlers.after(completed('{"verdict":"pass"}') as any);
    expect(registry.size).toBe(0);

    const failed = harness({ registry });
    await failed.handlers.before(before(reviewInput(), "call_fail"));
    expect(registry.size).toBe(1);
    await failed.handlers.after({ tool: "subagent", id: "call_fail", sessionID: PARENT, agent: "gentle-orchestrator", input: { agent: "asi-review-risk", description: "d", prompt: "x" }, status: "error", error: { message: "boom" } } as any);
    expect(registry.size).toBe(0);

    const interrupted = harness({ registry });
    await interrupted.handlers.before(before(reviewInput(), "call_stop"));
    expect(registry.size).toBe(1);
    await interrupted.handlers.event({ type: "session.deleted", data: { sessionID: PARENT } });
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
    await h.handlers.before(before(firstInput, "call_run1"));
    expect(runs).toBe(1);
    expect(registry.size).toBe(1);
    const firstDone = completed("FIRST_REVIEWER_PROSE_6e2b", "call_run1");
    await h.handlers.after(firstDone as any);
    expect(firstDone.result.content).toBe("FIRST_RESULT_ONLY_9a7e");
    expect(registry.size).toBe(0);

    const secondInput = reviewInput();
    await h.handlers.before(before(secondInput, "call_run2"));
    expect(runs).toBe(2);
    expect(registry.size).toBe(1);
    const secondDone = completed("SECOND_REVIEWER_PROSE_8c0a", "call_run2");
    await h.handlers.after(secondDone as any);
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

      // Before capture: a background relay dispatch is refused by the provider and
      // leaves no registration and no retained bytes behind.
      const registry: RelayRegistry = new Map();
      const refused = harness({ registry, script: (frame, io) => {
        if (frame.operation === "start") { io.emit(`not a transport frame ${refusedCanary}\n`); io.close(1); }
      } });
      const backgroundRelay = {
        tool: "subagent", id: "call_bg_relay", sessionID: PARENT, agent: "gentle-orchestrator",
        input: { agent: "asi-review-risk", description: "d", prompt: BINDING_PROMPT, background: true },
      };
      const refusal = await hookFailure(refused.handlers.before(backgroundRelay as any));
      expect(refusal).toContain("reviewer_relay_frame_malformed");
      expect(registry.size).toBe(0);
      expect(refused.children).toHaveLength(1);
      expect(String(backgroundRelay.input.prompt)).not.toContain(refusedCanary);

      // After capture: a background completion with no live capture is refused, and it
      // neither creates nor clears the main run's registration.
      const h = harness({ registry });
      const input = reviewInput();
      await h.handlers.before(before(input));
      expect(registry.size).toBe(1);
      const backgroundCompletion = {
        tool: "subagent", id: "call_bg_completion", sessionID: PARENT, agent: "gentle-orchestrator",
        input: { agent: "asi-review-risk", description: "d", prompt: "x", background: true },
        status: "completed" as const,
        result: {
          output: { sessionID: "ses_bg", status: "completed", output: afterCanary },
          content: [{ type: "text", text: afterCanary }],
          metadata: {},
        },
      };
      await h.handlers.after(backgroundCompletion as any);
      expect(String(backgroundCompletion.result.content)).toContain(REFUSAL_ENVELOPE_CODE);
      expect(String(backgroundCompletion.result.content)).not.toContain(afterCanary);
      expect(registry.size).toBe(1);

      // The main run still completes with exactly the provider result.
      const done = completed('{"verdict":"pass"}');
      await h.handlers.after(done as any);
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
