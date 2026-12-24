/**
 * V7 (docs/upgrades/opencode-v2.md): gated V2 host fixture. Runs a REAL OpenCode V2 against the V2 plugins installed by
 * scripts/install-user-files-v2, the V2 config fragments, a scripted OpenAI-compatible provider and a fake broker on a
 * Unix socket. Isolated HOME and XDG roots, loopback only, no real model, no real worker.
 *
 * Off by default (it starts processes). Enable with:
 *   OPENCODE_V2_HOST_TEST=1 OPENCODE_V2_BIN=/path/to/opencode2 bun test tests/v2-host.test.ts
 * The binary must be a V2 CLI and never the V1 install. `zod` is taken from ZOD_DIR or ~/.config/opencode/node_modules/zod
 * (the plugins import it; V2 does not provide it). Without all of these the suite is skipped, visibly.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { REVIEW_OWNER_CONSENT_HEADLINE, REVIEW_OWNER_CONSENT_TEXT } from "../../opencode/plugins/lib/host-tool-approval.ts";

const ROOT = resolve(import.meta.dir, "../..");
const BIN = process.env.OPENCODE_V2_BIN ?? "";
const ZOD = process.env.ZOD_DIR ?? join(homedir(), ".config/opencode/node_modules/zod");
const v1Install = join(homedir(), ".opencode");
const enabled =
  process.env.OPENCODE_V2_HOST_TEST === "1" && BIN !== "" && existsSync(BIN) && !resolve(BIN).startsWith(v1Install) && existsSync(ZOD);
const suite = enabled ? describe : describe.skip;
if (!enabled) {
  console.log("[v2-host] skipped: set OPENCODE_V2_HOST_TEST=1, OPENCODE_V2_BIN (a V2 CLI, not ~/.opencode) and have zod available");
}

// --- scripted provider ------------------------------------------------------------------------------------------
type Step = { tool_call: { name: string; arguments: Record<string, unknown> } } | { text: string };
interface ProviderLog { agentTurn: boolean; tools: string[]; messages: any[] }

function startProvider(script: Step[]) {
  const log: ProviderLog[] = [];
  let index = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname.endsWith("/models")) {
        return Response.json({ object: "list", data: [{ id: "probe-model", object: "model" }] });
      }
      const body: any = await request.json();
      const agentTurn = Array.isArray(body.tools) && body.tools.length > 0;
      log.push({ agentTurn, tools: (body.tools ?? []).map((t: any) => t.function?.name), messages: body.messages ?? [] });
      const step: Step = agentTurn ? (script[index++] ?? { text: "done" }) : { text: "Probe title" };
      const chunk = (delta: any, finish: string | null = null) => ({
        id: "chatcmpl-v2host", object: "chat.completion.chunk", created: 0, model: "probe-model",
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
      const events: any[] = [chunk({ role: "assistant", content: "" })];
      if ("tool_call" in step) {
        events.push(chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: step.tool_call.name, arguments: "" } }] }));
        events.push(chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(step.tool_call.arguments) } }] }));
        events.push(chunk({}, "tool_calls"));
      } else {
        events.push(chunk({ content: step.text }));
        events.push(chunk({}, "stop"));
      }
      events.push({ id: "chatcmpl-v2host", object: "chat.completion.chunk", created: 0, model: "probe-model", choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
      const payload = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";
      return new Response(payload, { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  return { port: server.port, log, stop: () => server.stop(true) };
}

// --- fake broker -------------------------------------------------------------------------------------------------
interface BrokerCall { operation: string; sessionID: string; agent?: string; payload?: any }
const ALLOWED_TOOLS = new Set(["read", "grep", "glob", "webfetch", "question", "skill", "task", "host_review_start"]);

function startBroker(socketPath: string, state: { worker: string; review?: string; refuseBinding?: boolean }) {
  const calls: BrokerCall[] = [];
  const reply = (operation: string, envelope: any): unknown => {
    switch (operation) {
      case "workerStatus": return { state: state.worker };
      case "policy": return { approvedExternalReadRoots: [] };
      case "bindSessionAgent":
        if (state.refuseBinding) {
          throw Object.assign(
            new Error(`session agent binding refused: "${envelope.payload.agent}" is neither a host-authoritative identity nor a known role`),
            { code: "policy" },
          );
        }
        return {};
      case "ensureWorker": return {};
      case "readFile": return { content: "FAKE_FILE_CONTENT" };
      case "prepareResult": return {};
      case "diff":
        return { stat: "1 file changed", diff: "+x", applyPreview: { files: 1, addedLines: 1, removedLines: 0, totalLines: 1, preview: "+x", previewTruncated: false } };
      case "applyResult": return { status: "APPLIED" };
      case "reviewStart": {
        // Q173-C: the fake broker is the real host fixture's broker boundary. It
        // emits either the broker's typed owner continuation (no funder) or the
        // Q162/pinned approval result (funded before any prompt).
        if (envelope.payload?.hostApproval) return { ok: true, provider: "owner-approved" };
        if (state.review === "preapproved") return { ok: true, provider: "preapproved" };
        return {
          kind: "owner_consent_required",
          code: "CONSENT_OWNER_REQUIRED",
          approvalID: "a".repeat(32),
          approvalContext: {
            projectID: "probe-project",
            projectRoot: "/probe/project",
            baseRef: "main",
            baseCommit: "b".repeat(40),
            candidate: { kind: "commit", sha: "c".repeat(40) },
            candidateTree: `sha256:${"d".repeat(64)}`,
            target: "probe-target",
            targetEvidence: "probe-target-evidence",
            committedOnly: true,
            workspaceOverlay: false,
            sessionID: envelope.sessionID,
            agent: envelope.agent ?? "build",
          },
        };
      }
      case "toolAdmission": {
        const tool = envelope.payload.tool;
        const allowed = ALLOWED_TOOLS.has(tool);
        return {
          schema: "opencode-sandbox.tool-admission/v1", tool,
          classification: allowed ? "READ_PROJECT" : "unclassified",
          decision: allowed ? "allow" : "deny",
          reason: allowed ? "ok" : "not in the tool inventory",
        };
      }
      default: throw new Error(`fake broker: unexpected operation ${operation}`);
    }
  };
  const listener = Bun.listen({
    unix: socketPath,
    socket: {
      data(socket, data) {
        for (const line of data.toString("utf8").split("\n").filter(Boolean)) {
          const envelope = JSON.parse(line);
          calls.push({ operation: envelope.operation, sessionID: envelope.sessionID, agent: envelope.agent, payload: envelope.payload });
          let response: any;
          try {
            response = { version: 1, id: envelope.id, ok: true, result: reply(envelope.operation, envelope) };
          } catch (error) {
            response = { version: 1, id: envelope.id, ok: false, error: (error as any).code === "policy"
              ? { code: "policy", message: (error as Error).message }
              : { code: "unexpected", message: String(error) } };
          }
          socket.write(JSON.stringify(response) + "\n");
        }
      },
    },
  });
  return { calls, stop: () => listener.stop(true) };
}

// --- isolated V2 environment -------------------------------------------------------------------------------------
const jsonc = (path: string) =>
  JSON.parse(readFileSync(path, "utf8").split("\n").filter((line) => !line.trimStart().startsWith("//")).join("\n"));

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "v2-host-test-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let counter = 0;
interface RunOptions { script: Step[]; worker?: string; agent?: string; auto?: boolean; brokerUp?: boolean; review?: "ask" | "preapproved"; refuseBinding?: boolean }

interface Prepared {
  project: string; env: Record<string, string>; provider: ReturnType<typeof startProvider>;
  broker: ReturnType<typeof startBroker>;
}

function prepare(options: RunOptions): Prepared {
  const home = join(scratch, `env-${++counter}`);
  mkdirSync(home, { recursive: true });
  const project = join(home, "project");
  mkdirSync(project);
  mkdirSync(join(home, "tmp"), { recursive: true });
  writeFileSync(join(project, "notes.txt"), "project file\n");
  const env = { HOME: home, BROKER_STATE_DIR: join(home, "state"), PATH: process.env.PATH ?? "" };

  // Install exactly what the installer installs, then stage zod where the plugins resolve it.
  const install = Bun.spawnSync(["bash", join(ROOT, "scripts/install-user-files-v2"), "--apply"], { env, stdin: "ignore" });
  if (install.exitCode !== 0) throw new Error(`installer failed: ${install.stderr.toString()}`);
  const v2root = join(home, ".local/share/opencode-v2");
  const configDir = join(v2root, "config/opencode");
  mkdirSync(join(configDir, "node_modules"), { recursive: true });
  cpSync(ZOD, join(configDir, "node_modules/zod"), { recursive: true });

  const provider = startProvider(options.script);
  const state = { worker: options.worker ?? "HOST_READ_ONLY", review: options.review, refuseBinding: options.refuseBinding };
  const socketPath = join(home, "broker.sock");
  const broker = options.brokerUp === false ? { calls: [] as BrokerCall[], stop: () => {} } : startBroker(socketPath, state);

  const permission = jsonc(join(ROOT, "opencode/plugins-v2/config-fragments/sandbox-permissions.jsonc")).permission;
  const roles = jsonc(join(ROOT, "opencode/plugins-v2/config-fragments/role-agents.jsonc")).agent;
  for (const agent of Object.values<any>(roles)) agent.model = "probe/probe-model";
  const model = { name: "probe-model", tool_call: true, limit: { context: 200000, output: 8192 } };
  writeFileSync(join(configDir, "opencode.json"), JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    provider: { probe: { npm: "@ai-sdk/openai-compatible", name: "Probe", options: { baseURL: `http://127.0.0.1:${provider.port}/v1`, apiKey: "probe-not-a-secret" }, models: { "probe-model": model } } },
    model: "probe/probe-model", autoupdate: false, share: "disabled", permission, agent: roles,
  }));

  return {
    project, provider, broker,
    env: {
      HOME: home, PATH: process.env.PATH ?? "", NO_COLOR: "1", TMPDIR: join(home, "tmp"),
      XDG_CONFIG_HOME: join(v2root, "config"), XDG_DATA_HOME: join(v2root, "data"), XDG_STATE_HOME: join(v2root, "state"), XDG_CACHE_HOME: join(v2root, "cache"),
      OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1", BROKER_SOCKET: socketPath,
    },
  };
}

async function runV2(options: RunOptions) {
  const p = prepare(options);
  const args = ["run", "--standalone", ...(options.auto === false ? [] : ["--auto"]), "--format", "json", ...(options.agent ? ["--agent", options.agent] : []), "go"];
  const proc = Bun.spawn([BIN, ...args], { cwd: p.project, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: p.env });
  const timeout = setTimeout(() => proc.kill(), 90_000);
  const exitCode = await proc.exited;
  clearTimeout(timeout);
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  p.provider.stop();
  p.broker.stop();
  const toolResults = p.provider.log.flatMap((entry) => entry.messages.filter((m) => m.role === "tool").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))));
  return { exitCode, calls: p.broker.calls, provider: p.provider.log, toolResults, stdout, stderr };
}

// --- Q173-C: real permission-button transport ---------------------------------------------------------------
// The genuine-answer proof must not inject a fake `ctx.ask`/permission answer. These helpers run a real V2
// server and act as an external client: they read the pending permission the plugin's own deferred
// ctx.permission.assert created and answer it through the same HTTP API the TUI/OpenChamber use
// (`once`, `always` or `reject`). `reject` is the explicit negative answer this harness can express.
// PENDING owner verification: the public reply API exposes no dismiss/cancel value, and a failed prompt
// transport cannot be induced without killing the session (which would lose the typed tool result). Those
// two channels are NOT proven here and must not be described as equivalent to `reject`.
async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = probe.port;
  probe.stop(true);
  return port;
}

async function api(base: string, method: string, path: string, body?: unknown): Promise<any> {
  const response = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", authorization: `Basic ${btoa("opencode:probe-not-a-secret")}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status}: ${text.slice(0, 200)}`);
  return text === "" ? undefined : JSON.parse(text);
}

async function waitForServer(base: string): Promise<void> {
  const deadline = Date.now() + 45_000;
  for (;;) {
    try { await api(base, "GET", "/api/info"); return; } catch (error) {
      if (Date.now() > deadline) throw error;
      await Bun.sleep(200);
    }
  }
}

interface PendingPermission { id: string; requestID?: string; metadata?: Record<string, any> }

/** ALL pending permission requests, unfiltered: a zero-prompt assertion must see the full list. */
async function listPendingPermissions(base: string, sessionID: string): Promise<PendingPermission[]> {
  const response = await api(base, "GET", `/api/session/${sessionID}/permission`);
  const list: any[] = Array.isArray(response) ? response : (response?.data ?? []);
  return list
    .map((entry) => ({ ...entry, id: entry?.id ?? entry?.requestID }))
    .filter((entry): entry is PendingPermission => typeof entry.id === "string");
}

/**
 * F4 residual: whether the turn-completion wait actually returned. "completed"
 * is the ONLY value that may close the observation window early; a rejected,
 * failed or deadline-bound wait is "unavailable" and must never be read as "the
 * turn ended". This helper exists so the swallow can be tested without a host.
 */
type TurnProof = { status: "completed" | "unavailable"; detail: string };

async function proveTurnCompletion(wait: () => Promise<unknown>): Promise<TurnProof> {
  try {
    await wait();
    return { status: "completed", detail: "host turn wait returned" };
  } catch (error) {
    // A failed, rejected or timed-out wait proves nothing about the turn. It is
    // reported as unavailable and never closes collection as if the turn ended.
    return { status: "unavailable", detail: `host turn wait failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function isOwnerConsentPermission(entry: PendingPermission): boolean {
  return entry.metadata?.ownerConsent === "yes";
}

interface PermissionWindow {
  seen: Map<string, PendingPermission>;
  poll: () => Promise<PendingPermission[]>;
  shouldStop: () => boolean;
  answer: (permission: PendingPermission) => Promise<void>;
  onFirstPermission?: () => void;
  sleep?: (ms: number) => Promise<void>;
  intervalMs?: number;
}

/**
 * F4/R4-void: collect every pending permission for the WHOLE observation window
 * and answer the first owner-consent request exactly once. Collection must not
 * stop when that request is answered: a later prompt (a void continuation, a
 * re-prompt, or a dismissed request) has to reach `seen`, or a zero/one-prompt
 * assertion cannot see it. `shouldStop` is the turn-completion signal, never the
 * presence of the first prompt.
 */
async function collectPermissionWindow(options: PermissionWindow): Promise<PendingPermission | undefined> {
  let permission: PendingPermission | undefined;
  let answered = false;
  while (!options.shouldStop()) {
    const current = await options.poll();
    // Unfiltered: record EVERY pending entry before deciding what to answer.
    for (const entry of current) options.seen.set(entry.id, entry);
    if (!answered) {
      const answerable = current.find(isOwnerConsentPermission);
      if (answerable !== undefined) {
        permission = answerable;
        answered = true;
        options.onFirstPermission?.();
        await options.answer(answerable);
        // F4: do NOT stop at the first prompt. Keep observing until `shouldStop`
        // (the turn-completion signal) so a later prompt is still recorded.
        continue;
      }
    }
    await (options.sleep ?? Bun.sleep)(options.intervalMs ?? 100);
  }
  return permission;
}

interface ServerResult {
  calls: BrokerCall[]; permission?: PendingPermission; permissions: PendingPermission[]; context: string;
  /** "completed" only when the host's turn wait returned; otherwise the trace proof is unavailable. */
  turnProof: TurnProof;
}

async function runV2Server(options: RunOptions & { reply?: "once" | "always" | "reject" }): Promise<ServerResult> {
  const p = prepare(options);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const proc = Bun.spawn([BIN, "serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: p.project, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { ...p.env, OPENCODE_SERVER_PASSWORD: "probe-not-a-secret" },
  });
  const timeout = setTimeout(() => proc.kill(), 90_000);
  let context = "";
  let permission: PendingPermission | undefined;
  // F4 residual: the completion proof is kept outside the try so the return value
  // can carry "unavailable"; a failed wait never becomes "settled".
  let turnProof: TurnProof | undefined;
  // F4: every permission request observed, unfiltered and deduplicated by id.
  // `permission` is only the owner-consent entry we answer; `permissions` is every
  // entry observed pending at a poll (a snapshot list, not an event history).
  const seenPermissions = new Map<string, PendingPermission>();
  try {
    await waitForServer(base);
    const created = await api(base, "POST", "/api/session", { location: { directory: p.project } });
    const sessionID: string = created.data.id;
    await api(base, "POST", `/api/session/${sessionID}/prompt`, { text: "go" });
    // F4 residual: the completion signal is independent of the first prompt and
    // is never synthesized. The wait starts only once a pending prompt proves the
    // turn is active, so a fast `wait` cannot terminate collection before the turn
    // has run (that would recreate the false-zero defect). Only a RETURNED wait
    // closes the window early; a failed wait leaves the proof unavailable and the
    // window runs to its polling deadline. A zero-prompt turn has no host
    // completion signal at all: its deadline is reported as unavailable, never as
    // an ended turn.
    let settleWait: Promise<void> | undefined;
    const deadline = Date.now() + 45_000;
    permission = await collectPermissionWindow({
      seen: seenPermissions,
      shouldStop: () => turnProof?.status === "completed" || Date.now() >= deadline,
      onFirstPermission: () => {
        settleWait ??= (async () => {
          turnProof = await proveTurnCompletion(() => api(base, "POST", `/api/experimental/session/${sessionID}/wait`, {}));
        })();
      },
      poll: () => listPendingPermissions(base, sessionID),
      answer: async (entry) => {
        try {
          await api(base, "POST", `/api/session/${sessionID}/permission/${entry.id}/reply`, { decision: options.reply ?? "once" });
        } catch {
          // The host may dismiss the prompt between the poll and the reply; the
          // entry is already recorded, but the turn is NOT assumed settled.
        }
      },
    });
    if (settleWait !== undefined) await Promise.race([settleWait, Bun.sleep(1_000)]);
    if (turnProof === undefined) {
      turnProof = {
        status: "unavailable",
        detail: settleWait === undefined
          ? "no pending permission reached the turn-wait start; the polling deadline is not a turn-completion proof"
          : "the turn wait did not return before the observation window closed",
      };
    }
    // Final unfiltered snapshot at the observation boundary: it can catch a
    // prompt still pending, not one created and dismissed between polls.
    for (const entry of await listPendingPermissions(base, sessionID)) seenPermissions.set(entry.id, entry);
    context = JSON.stringify(await api(base, "GET", `/api/session/${sessionID}/context`));
  } finally {
    clearTimeout(timeout);
    proc.kill();
    p.provider.stop();
    p.broker.stop();
  }
  const proof: TurnProof = turnProof ?? { status: "unavailable", detail: "turn completion was not proven before the fixture stopped" };
  return { calls: p.broker.calls, permission, permissions: [...seenPermissions.values()], context, turnProof: proof };
}

/**
 * The real TUI in a pseudo-terminal, attached to a real server with auto accept on. `--auto` and the session setting
 * "permissions: autoaccept" select the same TUI mode. No client answers through the API while the TUI is observed.
 */
async function runV2Tui(options: RunOptions) {
  const p = prepare(options);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = Bun.spawn([BIN, "serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: p.project, stdin: "ignore", stdout: "ignore", stderr: "ignore",
    env: { ...p.env, OPENCODE_SERVER_PASSWORD: "probe-not-a-secret" },
  });
  // The owner's configuration step: the details plugin in cli.json, by the absolute path of its folder.
  writeFileSync(join(p.env.XDG_CONFIG_HOME!, "opencode/cli.json"), JSON.stringify({ plugins: [join(ROOT, "opencode/tui-plugins/permission-details")] }));
  let tui: ReturnType<typeof Bun.spawn> | undefined;
  let screen = "";
  const until = async (condition: () => boolean | Promise<boolean>, ms: number) => {
    for (const deadline = Date.now() + ms; Date.now() < deadline; await Bun.sleep(100)) if (await condition()) return true;
    return false;
  };
  try {
    await waitForServer(base);
    const sessionID: string = (await api(base, "POST", "/api/session", { location: { directory: p.project } })).data.id;
    const decoder = new TextDecoder();
    tui = Bun.spawn([BIN, "--server", base, "--auto", "--session", sessionID], {
      cwd: p.project,
      env: { ...p.env, NO_COLOR: "", TERM: "xterm-256color", OPENCODE_PASSWORD: "probe-not-a-secret" },
      terminal: { cols: 160, rows: 50, data: (_terminal, data) => { screen += decoder.decode(data, { stream: true }); } },
    });
    const text = () => Bun.stripANSI(screen);
    const attached = await until(() => text().includes("probe-model"), 30_000);
    await api(base, "POST", `/api/session/${sessionID}/prompt`, { text: "go" });
    const asked = await until(async () => (await listPendingPermissions(base, sessionID)).some(isOwnerConsentPermission), 30_000);
    // The TUI replies to an acceptable request at once; this window gives it time to do so.
    await Bun.sleep(5_000);
    const pending = await listPendingPermissions(base, sessionID);
    return { calls: [...p.broker.calls], attached, asked, pending, text: text(), screen, tuiAlive: tui.exitCode === null };
  } finally {
    tui?.kill();
    server.kill();
    p.provider.stop();
    p.broker.stop();
  }
}

/** The V2 client prints this only when the host asked it for the permission and it did not approve: proof of a real host request. */
const HOST_ASKED_FOR_CONSENT = /permission requested: host_review_start \(\*\); auto-rejecting/;

const used = (calls: BrokerCall[], operation: string) => calls.filter((call) => call.operation === operation);

/**
 * Q173-C trace classifier. A "probe" is every reviewStart call that carries no
 * owner grant; a granting call always carries `consent: "granted"` and the
 * internal `hostApproval`. The deferred-gate ordering is proved by EXACTLY ONE
 * probe: a pre-handler rejection sends zero, and a rejection path must never
 * send a granting call.
 */
function startTrace(calls: BrokerCall[]): { probes: BrokerCall[]; granting: BrokerCall[] } {
  const starts = used(calls, "reviewStart");
  const granting = starts.filter((call) => call.payload?.consent === "granted" || call.payload?.hostApproval !== undefined);
  return { probes: starts.filter((call) => !granting.includes(call)), granting };
}

// Static guard for the trace assertion below (NOT host evidence). The gated
// suite proves the host behaviour; this block only proves the assertion itself
// still distinguishes the correct deferred-gate trace from the forbidden
// pre-handler ordering.
describe("Q173-C START trace classification (static assertion guard, not host evidence)", () => {
  const call = (payload: any): BrokerCall => ({ operation: "reviewStart", sessionID: "probe", payload });
  const probe = call({ projectDir: "/probe/project", baseRef: "main" });
  const grant = call({ projectDir: "/probe/project", baseRef: "main", consent: "granted", hostApproval: { approvalID: "a".repeat(32) } });

  test("the correct deferred-gate trace has exactly one sanitized non-granting probe", () => {
    const trace = startTrace([probe]);
    expect(trace.probes).toHaveLength(1);
    expect(trace.probes[0]!.payload.consent).toBeUndefined();
    expect(trace.probes[0]!.payload.hostApproval).toBeUndefined();
    expect(trace.granting).toHaveLength(0);
  });

  test("a zero-probe trace fails the deferred-gate assertion (pre-handler rejection is not evidence)", () => {
    expect(() => expect(startTrace([]).probes).toHaveLength(1)).toThrow();
  });

  test("a granting call is never counted as a probe", () => {
    const trace = startTrace([probe, grant]);
    expect(trace.probes).toHaveLength(1);
    expect(trace.granting).toHaveLength(1);
  });

  // S3 ordering shape: the count alone does not prove order. The deferred-gate
  // evidence is a non-granting probe that PRECEDES the granting call; a
  // pre-handler rejection (grant-first, or zero probes) must fail this check.
  test("the deferred-gate shape orders the non-granting probe BEFORE the granting call (S3)", () => {
    const calls = [probe, grant];
    const trace = startTrace(calls);
    expect(calls.indexOf(trace.probes[0]!)).toBeLessThan(calls.indexOf(trace.granting[0]!));
  });

  test("a grant-first trace fails the S3 ordering assertion (not evidence)", () => {
    const calls = [grant, probe];
    const trace = startTrace(calls);
    expect(() => expect(calls.indexOf(trace.probes[0]!)).toBeLessThan(calls.indexOf(trace.granting[0]!))).toThrow();
  });
});

describe("Q173-C F4 permission collection (static guard, not host evidence)", () => {
  const owner = (id: string): PendingPermission => ({ id, metadata: { ownerConsent: "yes" } });
  const plain = (id: string): PendingPermission => ({ id, metadata: {} });

  async function run(polls: PendingPermission[][]) {
    let index = 0;
    const seen = new Map<string, PendingPermission>();
    const answered: string[] = [];
    const permission = await collectPermissionWindow({
      seen,
      poll: async () => polls[Math.min(index++, polls.length - 1)] ?? [],
      shouldStop: () => index >= polls.length,
      answer: async (entry) => { answered.push(entry.id); },
      sleep: async () => {},
      intervalMs: 0,
    });
    return { seen: [...seen.keys()], answered, permission };
  }

  test("a prompt after the answered owner prompt is recorded (R4 void-continuation)", async () => {
    const result = await run([[owner("p1")], [owner("p1"), plain("p2")], [owner("p1"), plain("p2")]]);
    expect(result.answered).toEqual(["p1"]);
    expect(result.permission?.id).toBe("p1");
    // The early-break defect records only ["p1"]; the later request escapes
    // both `permission` and the unfiltered `permissions` list.
    expect(result.seen).toEqual(["p1", "p2"]);
  });

  test("a dismissed prompt after the answered owner prompt still reaches the record", async () => {
    // The later prompt is never answerable (dismissed before an answer); it
    // still has to be recorded so it cannot vanish behind the owner prompt.
    const result = await run([[owner("p1")], [plain("p2")], []]);
    expect(result.answered).toEqual(["p1"]);
    expect(result.seen).toEqual(["p1", "p2"]);
  });
});

describe("Q173-C F4 turn-completion proof (static guard, not host evidence)", () => {
  test("a failed turn-completion wait is never reported as a completed turn", async () => {
    const proof = await proveTurnCompletion(async () => {
      throw new Error("wait failed");
    });
    // RED before the fix: the swallow returned "completed", which let a failed
    // wait close collection as if the turn had ended.
    expect(proof.status).toBe("unavailable");
    expect(proof.detail).toContain("wait failed");
  });

  test("a returned turn-completion wait is the only completed proof", async () => {
    const proof = await proveTurnCompletion(async () => undefined);
    expect(proof.status).toBe("completed");
  });
});

suite("V2 host fixture (real OpenCode V2, installed plugins, fake broker)", () => {
  beforeAll(() => {
    expect(resolve(BIN).startsWith(v1Install)).toBe(false);
  });

  test("a sandbox tool reaches the broker with the host-supplied agent, after the session is bound to it", async () => {
    const r = await runV2({ script: [{ tool_call: { name: "sandbox_read", arguments: { path: "notes.txt" } } }, { text: "done" }] });
    expect(r.exitCode).toBe(0);
    const bind = used(r.calls, "bindSessionAgent");
    const read = used(r.calls, "readFile");
    expect(bind.length).toBeGreaterThan(0);
    expect(bind[0]!.payload).toEqual({ agent: "build" });
    expect(read).toHaveLength(1);
    expect(read[0]!.payload).toEqual({ path: "notes.txt" });
    expect(read[0]!.agent).toBe("build");
    expect(r.calls.indexOf(bind[0]!)).toBeLessThan(r.calls.indexOf(read[0]!));
    expect(r.toolResults.join("\n")).toContain("FAKE_FILE_CONTENT");
  });

  test("a refused agent name is sent once for a session, and its sandbox tools still run", async () => {
    const step: Step = { tool_call: { name: "sandbox_read", arguments: { path: "notes.txt" } } };
    const r = await runV2({ script: [step, step, step, { text: "done" }], refuseBinding: true });
    expect(r.exitCode).toBe(0);
    expect(used(r.calls, "readFile")).toHaveLength(3);
    expect(used(r.calls, "bindSessionAgent")).toHaveLength(1);
  });

  test("the guard asks the broker to admit a non-sandbox tool and refuses Code Mode's execute", async () => {
    const r = await runV2({ script: [{ tool_call: { name: "execute", arguments: { code: "1 + 1" } } }, { text: "done" }] });
    expect(r.exitCode).toBe(0);
    expect(used(r.calls, "toolAdmission").some((call) => call.payload.tool === "execute")).toBe(true);
    expect(r.toolResults.join("\n")).toContain("denied by broker admission");
  });

  test("the guard binds the session to the host-supplied agent before it asks the broker to admit a non-sandbox tool", async () => {
    const r = await runV2({ script: [{ tool_call: { name: "execute", arguments: { code: "1 + 1" } } }, { text: "done" }] });
    expect(r.exitCode).toBe(0);
    const bind = used(r.calls, "bindSessionAgent");
    const admission = used(r.calls, "toolAdmission").find((call) => call.payload.tool === "execute");
    expect(bind.length).toBeGreaterThan(0);
    expect(bind[0]!.payload).toEqual({ agent: "build" });
    expect(admission).toBeDefined();
    expect(r.calls.indexOf(bind[0]!)).toBeLessThan(r.calls.indexOf(admission!)); // before this fix the session reached admission unbound
  });

  test("host reads run before activation and are redirected once a worker is active", async () => {
    const script: Step[] = [{ tool_call: { name: "glob", arguments: { pattern: "*.txt" } } }, { text: "done" }];
    const before = await runV2({ script, worker: "HOST_READ_ONLY" });
    expect(before.toolResults.join("\n")).toContain("notes.txt");
    const after = await runV2({ script, worker: "SANDBOX_ACTIVE" });
    expect(after.toolResults.join("\n")).toContain("sandbox_read/sandbox_grep/sandbox_list");
    expect(after.toolResults.join("\n")).not.toContain("notes.txt");
  });

  test("with the broker unreachable the guard refuses a host read (fail closed)", async () => {
    const r = await runV2({ script: [{ tool_call: { name: "glob", arguments: { pattern: "*.txt" } } }, { text: "done" }], brokerUp: false });
    expect(r.toolResults.join("\n")).not.toContain("notes.txt");
    expect(r.toolResults.join("\n")).toMatch(/error/i);
  });

  test("sandbox_apply without approval is rejected and the broker never applies anything", async () => {
    const r = await runV2({ script: [{ tool_call: { name: "sandbox_apply", arguments: {} } }, { text: "done" }], worker: "RESULT_READY", auto: false });
    expect(r.toolResults.join("\n")).toContain("permission.rejected");
    expect(used(r.calls, "applyResult")).toHaveLength(0);
  });

  test("sandbox_apply with approval reaches applyResult (positive control for the rejection above)", async () => {
    const r = await runV2({ script: [{ tool_call: { name: "sandbox_apply", arguments: {} } }, { text: "done" }], worker: "RESULT_READY", auto: true });
    expect(used(r.calls, "applyResult")).toHaveLength(1);
  });

  test("the researcher role is offered only read tools, never a mutating or host tool", async () => {
    const r = await runV2({ script: [{ text: "done" }], agent: "researcher" });
    const offered = new Set(r.provider.find((entry) => entry.agentTurn)!.tools);
    for (const tool of ["sandbox_read", "sandbox_list", "sandbox_grep", "sandbox_diff"]) expect(offered.has(tool)).toBe(true);
    for (const tool of ["sandbox_write", "sandbox_edit", "sandbox_bash", "sandbox_apply", "host_git_commit", "shell", "edit"]) {
      expect([tool, offered.has(tool)]).toEqual([tool, false]);
    }
  });

  // Q173-C: owner-button consent through the real V2 host. The broker is the fake host fixture; the permission
  // transport is OpenCode's real server API and the plugin's real ctx.permission.assert (no ctx.ask/makeAsk stub).
  // `--auto` is never evidence for a grant; the BL-1 differential below uses it only as a control.
  test("no owner answer: exactly one sanitized non-granting probe, zero granting START and a typed local refusal", async () => {
    const r = await runV2({ script: [{ tool_call: { name: "host_review_start", arguments: { agent: "opencode", baseRef: "main" } } }, { text: "done" }], auto: false });
    const trace = startTrace(r.calls);
    // Exactly ONE probe is the ordering evidence: the plugin reached its own
    // deferred assertion. A pre-handler config rejection sends ZERO probes and
    // fails here (S3-forbidden ordering), so this is deliberately not "at least one".
    expect(trace.probes).toHaveLength(1);
    expect(Object.keys(trace.probes[0]!.payload).sort()).toEqual(["agent", "baseRef", "projectDir"]);
    expect(trace.probes[0]!.payload.consent).toBeUndefined();
    expect(trace.probes[0]!.payload.hostApproval).toBeUndefined();
    expect(trace.granting).toHaveLength(0);
    const out = r.toolResults.join("\n");
    expect(out).toContain("owner_consent_local");
    expect(r.stdout + r.stderr).toMatch(HOST_ASKED_FOR_CONSENT);
    expect(out).toContain("CONSENT_OWNER_DECLINED"); // UNAVAILABLE can come from a fault before the host request
    expect(out).not.toContain("owner-approved");
  });

  // BL-1 (void-continue differential): an `--auto` client answers each permission
  // request with no owner, except a request with `metadata.required: true`. The
  // owner consent request has that mark, so it becomes a plugin-local refusal.
  // The client output must show the host request: the probe comes before the
  // request, so a probe alone does not prove that the consent step ran. Gated
  // with the rest of this suite; a skip is not a pass.
  test("BL-1 void-continue differential: an active --auto run with no owner answer sends no granting START", async () => {
    const r = await runV2({ script: [{ tool_call: { name: "host_review_start", arguments: { agent: "opencode", baseRef: "main" } } }, { text: "done" }], auto: true });
    const trace = startTrace(r.calls);
    const out = r.toolResults.join("\n");
    expect(trace.granting).toHaveLength(0);
    expect(out).not.toContain("owner-approved");
    expect(trace.probes).toHaveLength(1);
    expect(r.stdout + r.stderr).toMatch(HOST_ASKED_FOR_CONSENT);
    expect(out).toContain("CONSENT_OWNER_DECLINED"); // UNAVAILABLE can come from a fault before the host request
  });

  // The TUI in auto accept mode: the ordinary sandbox_apply request is the positive control (the TUI answers it with no
  // owner), and the owner consent request that follows in the same turn must stay pending on the screen.
  test("a TUI in auto accept mode answers an ordinary request, but leaves the owner consent pending", async () => {
    const r = await runV2Tui({
      script: [
        { tool_call: { name: "sandbox_apply", arguments: {} } },
        { tool_call: { name: "host_review_start", arguments: { agent: "opencode", baseRef: "main" } } },
        { text: "done" },
      ],
      worker: "RESULT_READY",
    });
    // For a check by eye: print this file in a 160x50 terminal.
    if (process.env.TUI_SCREEN_OUT) writeFileSync(process.env.TUI_SCREEN_OUT, r.screen);
    expect(r.attached).toBe(true);
    expect(used(r.calls, "applyResult")).toHaveLength(1);
    const trace = startTrace(r.calls);
    expect(trace.probes).toHaveLength(1);
    expect(trace.granting).toHaveLength(0);
    expect(r.asked).toBe(true);
    expect(r.tuiAlive).toBe(true);
    expect(r.pending.filter(isOwnerConsentPermission)).toHaveLength(1);
    expect(r.text).toMatch(/Permission required[\s\S]*Tool: host_review_start/);
    // The host prompt names only the tool. The TUI plugin shows what the owner approves.
    expect(r.text).toContain("Approval details: host_review_start");
    expect(r.text).toContain(REVIEW_OWNER_CONSENT_HEADLINE);
    expect(r.text).toMatch(/baseCommit: [0-9a-f]{40}/);
    expect(r.text).not.toContain("Approval details are not available");
  }, 120_000);

  // BL-3: NOT a live owner-button proof. The harness is an external API client:
  // it answers the pending request the plugin's real deferred assertion created,
  // through the same permission API the TUI/OpenChamber use. It never injects a
  // `ctx.ask`/`makeAsk` stub and never fabricates an answer, but it also does not
  // render or click the TUI. Owner rendering/interaction is a Tier 2 PENDING
  // finding (docs/config-manifest-host-tools.md, checklist §5a), never claimed
  // from this fixture; when the gated suite cannot run it stays unavailable and
  // fails closed as pending owner verification.
  test("an owner 'once' answer through the real permission API carries the exact S3 metadata and is the only granting path", async () => {
    const r = await runV2Server({
      script: [{ tool_call: { name: "host_review_start", arguments: { agent: "opencode", baseRef: "main" } } }, { text: "done" }],
      review: "ask", reply: "once",
    });
    // F4 residual: inspect every observed pending entry, not only ownerConsent
    // entries. The window was closed by a RETURNED turn wait; a failed wait fails
    // here instead of passing on a partial snapshot. The count is still an
    // observed snapshot list: a request created and dismissed between polls is
    // not seen (PENDING event history), so it means "observed pending", not
    // "ever created".
    expect(r.turnProof.status).toBe("completed");
    expect(r.permissions).toHaveLength(1);
    expect(r.permission?.metadata?.headline).toBe(REVIEW_OWNER_CONSENT_HEADLINE);
    expect(r.permission?.metadata?.consentText).toBe(REVIEW_OWNER_CONSENT_TEXT);
    // The OpenChamber card shows these two texts without a tap.
    expect(r.permission?.metadata?.description).toContain(REVIEW_OWNER_CONSENT_TEXT);
    expect(r.permission?.metadata?.content).toMatch(/^▸ candidate: commit [0-9a-f]{40}\n▸ baseCommit: [0-9a-f]{40}\n/);
    // PENDING owner rendering gate (BL-3, Tier 2): these are transport metadata
    // fields. This harness answers through the permission API but does not render
    // the TUI prompt, so exact on-screen rendering and the real owner click are
    // owner-verified in the install checklist, not claimed here.
    const trace = startTrace(r.calls);
    expect(trace.probes).toHaveLength(1);
    expect(trace.granting).toHaveLength(1);
    expect(trace.probes[0]!.payload.consent).toBeUndefined();
    expect(trace.probes[0]!.payload.hostApproval).toBeUndefined();
    expect(trace.granting[0]!.payload.consent).toBe("granted");
    expect(trace.granting[0]!.payload.hostApproval).toEqual({ approvalID: "a".repeat(32) });
    // S3: the deferred non-granting probe must come BEFORE the granting call.
    const starts = used(r.calls, "reviewStart");
    expect(starts.indexOf(trace.probes[0]!)).toBeLessThan(starts.indexOf(trace.granting[0]!));
    expect(r.context).toContain("owner-approved");
  }, 100_000);

  test("a rejected owner answer sends exactly one non-granting probe, no granting START, and a typed local refusal", async () => {
    const r = await runV2Server({
      script: [{ tool_call: { name: "host_review_start", arguments: { agent: "opencode", baseRef: "main" } } }, { text: "done" }],
      review: "ask", reply: "reject",
    });
    expect(r.turnProof.status).toBe("completed");
    expect(r.permissions).toHaveLength(1);
    const trace = startTrace(r.calls);
    expect(trace.probes).toHaveLength(1);
    expect(trace.probes[0]!.payload.consent).toBeUndefined();
    expect(trace.probes[0]!.payload.hostApproval).toBeUndefined();
    expect(trace.granting).toHaveLength(0);
    expect(r.context).toContain("CONSENT_OWNER_DECLINED");
    expect(r.context).not.toContain("owner-approved");
  }, 100_000);

  // F3/R4-void: these two channels are asserted equivalent to reject nowhere.
  // The non-interactive no-owner case above is real host evidence for a prompt
  // path that cannot be answered (permission.rejected -> typed local refusal).
  // F4's unfiltered collector keeps observing across the observation window, so
  // a later prompt still PENDING at a poll reaches `permissions` rather than
  // vanishing behind the answered owner prompt; the two F4 guard tests above pin
  // that shape. A prompt created and dismissed entirely between polls remains
  // unobservable (snapshot, not event history; PENDING). The harness still cannot
  // EXPRESS a dismiss or a transport
  // failure (no reply value; killing the session loses the typed tool result), so
  // these stay todos rather than fabricated passes.
  test.todo("cancelled/dismissed owner prompt becomes a typed local refusal, never a void approval (PENDING owner verification: harness cannot express)");
  test.todo("failed owner prompt transport becomes a typed local refusal with no granting START (PENDING owner verification: harness cannot express)");

  test("a real Q162 pre-approval leaves no permission request pending at any poll (full-turn completeness PENDING)", async () => {
    const r = await runV2Server({
      script: [{ tool_call: { name: "host_review_start", arguments: { agent: "opencode", baseRef: "main" } } }, { text: "done" }],
      review: "preapproved",
    });
    // F4 residual: this asserts only what a snapshot poller can prove — no
    // request of any kind was pending at any poll. It does NOT prove no request
    // was ever shown: a prompt created and dismissed entirely between two polls
    // is invisible to this list. A zero-prompt turn has no host completion signal
    // in this fixture, so the turn proof is explicitly UNAVAILABLE and
    // event-backed full-turn completeness is PENDING owner deployment
    // verification, not claimed here.
    expect(r.turnProof.status).toBe("unavailable");
    expect(r.permissions).toHaveLength(0);
    const trace = startTrace(r.calls);
    expect(trace.probes).toHaveLength(1);
    expect(trace.probes[0]!.payload.consent).toBeUndefined();
    expect(trace.probes[0]!.payload.hostApproval).toBeUndefined();
    expect(trace.granting).toHaveLength(0);
    expect(r.context).toContain("preapproved");
  }, 100_000);
});
