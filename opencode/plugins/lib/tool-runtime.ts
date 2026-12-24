/**
 * Host-neutral runtime shared by the sandbox tool table (P0, docs/upgrades/opencode-v2.md).
 *
 * Nothing here depends on an OpenCode plugin API: broker access, argument schemas, result
 * formatting and the orchestrator read-only guard. The V1 adapter (sandbox-tools.ts) and a later
 * V2 adapter both consume these through the tool table.
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { z } from "zod";
import {
  createBrokerClient,
  brokerSocketPath,
  type BrokerClient,
} from "./broker-client.ts";

/** Per-call context a tool receives. Hosts supply it: V1 passes opencode's own context. */
export interface HostToolContext {
  sessionID: string;
  agent?: string;
  directory?: string;
  ask: (request: any) => Promise<unknown>;
}

/** A host-neutral tool definition: what V1 passes to tool() and a V2 adapter maps to ctx.tool.transform. */
export interface HostToolSpec {
  description: string;
  args: Record<string, unknown>;
  execute: (args: any, ctx: HostToolContext) => Promise<any>;
}

export function defineTool(spec: HostToolSpec): HostToolSpec {
  return spec;
}

export const READ_ONLY_AGENTS: readonly string[] = [
  "gentle-orchestrator",
  "pm-odd",
  "pm-systematic",
  "pm-sdd",
  "pm-odd-astra",
  "pm-systematic-astra",
];

export function assertNotOrchestrator(agent: string | undefined, toolName: string): void {
  if (agent && READ_ONLY_AGENTS.includes(agent)) {
    throw new Error(`orchestrator agent "${agent}" is not allowed to use sandbox operation "${toolName}" (orchestrator-readonly)`);
  }
}

let clientPromise: Promise<BrokerClient> | null = null;

export function client(): Promise<BrokerClient> {
  if (!clientPromise) {
    clientPromise = createBrokerClient({ socketPath: brokerSocketPath() }).catch((err) => {
      clientPromise = null; // allow retry on the next call
      throw err;
    });
  }
  return clientPromise;
}

/** Map an opencode session to a worker; reuses an existing one (§13, §28). */
export async function ensureWorker(sessionID: string, directory: string | undefined): Promise<unknown> {
  const c = await client();
  return await c.request("ensureWorker", sessionID, { projectDir: directory ?? process.cwd() });
}

export function notActiveError(): Error {
  return new Error(
    "This session has no active sandbox worker yet. The FIRST sandbox mutation (sandbox_write / sandbox_edit / sandbox_apply_patch / sandbox_bash) opens the worker automatically - no separate activation step. Until then use the host read/grep tools. All sandbox_* file paths are RELATIVE to the project root (e.g. broker/src/service.ts) - never absolute.",
  );
}

const UNQUOTED_OPERATORS = ";&|<>$`\\";

/**
 * Minimal, safe command tokenizer: splits on whitespace and honors quotes as a
 * shell does. NO shell semantics — no expansion, globbing, redirection, pipes or
 * environment interpolation. Text that a shell would act on is refused here and
 * not passed on as a plain argument, because the command would then do something
 * else with no error. Only this function knows the quotes; the broker sees argv.
 */
export function tokenizeCommand(command: string): string[] {
  if (/[\n\r]/.test(command)) {
    throw new Error("sandbox_bash refuses a line break, also inside quotes. Run one command on one line for each call.");
  }
  if (/^[ \t]*(?:[A-Za-z_]\w*\+?=|!(?:[ \t]|$))/.test(command)) {
    throw new Error(
      "sandbox_bash is not a shell: a leading NAME=value or ! is refused. Use env NAME=value command to set a variable.",
    );
  }
  const tokens: string[] = [];
  // null: no token open. An empty quoted argument opens one, as in a shell.
  let current: string | null = null;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const next = command[i + 1] ?? "";
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === "\\" && next !== "" && '"\\$`'.includes(next)) {
        current += next;
        i++;
      } else if (quote === '"' && (ch === "`" || (ch === "$" && /[\w{(@*#?$!-]/.test(next)))) {
        throw new Error(
          `sandbox_bash is not a shell: ${ch} inside double quotes does not expand. Use single quotes for literal text.`,
        );
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current ??= "";
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (current !== null) tokens.push(current);
      current = null;
      continue;
    }
    if (UNQUOTED_OPERATORS.includes(ch)) {
      throw new Error(
        `sandbox_bash is not a shell: unquoted ${ch} is refused. Put literal text in single quotes, and run one command for each call.`,
      );
    }
    current = (current ?? "") + ch;
  }
  if (quote) {
    throw new Error("unterminated quote in command");
  }
  if (current !== null) tokens.push(current);
  if (tokens.length === 0) {
    throw new Error("empty command");
  }
  return tokens;
}

export const pathArg = z.string().min(1).max(4096);
export const sessionIdArg = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const contentArg = z.string().max(1024 * 1024);
export const untrackedInventoryArg = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const reviewAgentArg = z.string().regex(/^[a-z0-9_-]{1,64}$/);

export function currentProjectDirectory(directory: string | undefined): string {
  if (!directory) throw new Error("host-side SDD runtime requires the current project directory");
  return directory;
}

/** How a worker command ended. A missing exit code is never reported as a success. */
function commandEnd(r: Record<string, unknown>): string {
  const exit = typeof r.exitCode === "number" ? `exit ${r.exitCode}` : "";
  if (r.timedOut === true) return exit === "" ? "timed out" : `timed out, ${exit}`;
  return exit || "no exit code";
}

/**
 * Format a broker response as an opencode ToolResult string.
 *
 * opencode 1.18 tool.execute MUST return a string (or {output: string});
 * returning the raw broker object crashed the plugin runtime with
 * "undefined is not an object (evaluating 'c.split')" (Gate 5 live finding).
 */
export function formatResult(operation: string, result: unknown): string {
  const r = (result ?? {}) as Record<string, unknown>;
  switch (operation) {
    case "readFile":
      return String(r.content ?? "");
    case "exec": {
      const stdout = String(r.stdout ?? "");
      const stderr = String(r.stderr ?? "");
      const body = stderr.length > 0 ? `${stdout}\n${stderr}`.trim() : stdout;
      const end = commandEnd(r);
      return end === "exit 0" ? body : `${end}\n${body}`.trim();
    }
    case "listDir":
      return String(r.listing ?? "");
    case "grep": {
      const matches = String(r.matches ?? "");
      const end = commandEnd(r);
      if (end === "exit 0") return matches;
      // msb writes its own backend line on every call, to stderr or stdout; anything else is an error.
      const withoutBackend = (text: string) => text.replace(/^\s*•\s*Backend\s+\S+\s*$/gm, "").trim();
      // A broker from before this field cannot tell "no matches" from an error.
      const errors = typeof r.stderr === "string" ? withoutBackend(r.stderr) : "the broker returned no error text";
      const found = withoutBackend(matches);
      if (end === "exit 1" && errors === "" && found === "") return "no matches";
      return [`search failed (${end})`, errors, found].filter((part) => part !== "").join("\n");
    }
    case "diff": {
      const diff = r.diff;
      const stat = r.stat;
      if (typeof diff === "string" && diff.length > 0) return diff;
      if (typeof stat === "string" && stat.length > 0) return stat;
      return JSON.stringify(r, null, 2);
    }
    case "writeFile":
      return `wrote ${String(r.path ?? "?")}`;
    case "applyPatch":
      return `patch applied${r.changedLines !== undefined ? ` (${String(r.changedLines)} lines changed)` : ""}`;
    case "ensureWorker":
      return `worker ${String(r.worker ?? "?")} ${r.reused ? "reused" : "created"} (state ${String(r.state ?? "?")})`;
    case "workerStatus":
      return `state: ${String(r.state ?? "?")}`;
    case "prepareResult":
      return `result ready: ${String(r.resultRef ?? "?")}`;
    case "applyResult":
      return `applied to host: ${String(r.resultRef ?? "?")}`;
    case "discardResult":
      return `discarded; worker ${String(r.state ?? "?")}`;
    case "copyOutInfo":
      return JSON.stringify(r, null, 2);
    case "copyOut":
      return `copied to host: ${String(r.target ?? "?")}`;
    case "copyInInfo":
      return JSON.stringify(r, null, 2);
    case "copyIn":
      return `copied to worker: ${String(r.path ?? "?")}`;
    default:
      return JSON.stringify(r, null, 2);
  }
}

export const reviewTokenArg = z.string().min(1).max(4096);
export const reviewShaArg = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const reviewProjectionArg = z.enum(["workspace", "staged"]);
export const reviewFocusArg = z.enum(["risk", "resilience", "readability", "reliability"]);
/** A comma-separated lens selection (replaces `focus`); the broker also refuses duplicates and a missing reason. */
export const reviewLensesArg = z.string().regex(/^(risk|resilience|readability|reliability)(,(risk|resilience|readability|reliability)){0,3}$/);
export const reviewLensesReasonArg = z.string().min(1).max(512);
export const reviewConsentArg = z.enum(["relay", "granted", "declined"]);
export const reviewLocaleArg = z.enum(["en", "es"]);
export const reviewGateArg = z.enum(["post-apply", "pre-commit", "pre-push", "pre-pr", "release"]);
export const reviewDispositionArg = z.enum(["scope_changed", "invalidated", "escalated"]);
export const reviewOrderArg = z.number().int().min(0).max(32);
export const reviewReasonArg = z.string().min(1).max(4096);
export const reviewDetailArg = z.string().min(1).max(16384);
export const reviewPipelineEnvelopeArg = z.unknown().refine((value) => {
  try { const text = JSON.stringify(value); return text !== undefined && Buffer.byteLength(text, "utf8") <= 32 * 1024; }
  catch { return false; }
}).optional();
export const reviewActorArg = z.string().min(1).max(128);
export const reviewBaseRefArg = z.string().min(1).max(1024);
export const reviewCorrectionLinesArg = z.number().int().positive();

/** Is `child` equal to or beneath `parent`? Mirrors broker validation.isWithin. */
export function isWithinPath(parent: string, child: string): boolean {
  if (child === parent) return true;
  return child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

/** Best-effort host-side size/digest preview for a review-capture input file. */
export function describeReviewInput(
  projectDir: string,
  input: string | undefined,
): { inputBytes?: number; inputDigest?: string } {
  if (input === undefined || input === "-") return {};
  try {
    // Canonicalize before reading: the project-relative resolver is lexical
    // only, so a symlink inside the project could still resolve outside it.
    const root = realpathSync(projectDir);
    const candidate = resolve(root, input);
    if (!isWithinPath(root, candidate)) return {};
    const real = realpathSync(candidate);
    if (!isWithinPath(root, real)) return {};
    const stat = statSync(real);
    if (!stat.isFile()) return {};
    const digest = createHash("sha256")
      .update(readFileSync(real))
      .digest("hex")
      .slice(0, 16);
    return { inputBytes: stat.size, inputDigest: digest };
  } catch {
    return {};
  }
}

/** Best-effort size/digest preview for an inline review-capture JSON body. */
export function describeInlineReviewInput(
  inputJson: string | undefined,
): { inputJsonBytes?: number; inputJsonDigest?: string } {
  if (inputJson === undefined) return {};
  return {
    inputJsonBytes: Buffer.byteLength(inputJson, "utf8"),
    inputJsonDigest: createHash("sha256").update(inputJson).digest("hex").slice(0, 16),
  };
}

// ---------------------------------------------------------------------------
// Q173-B: the shared two-phase owner consent plumbing. Both the V1 and V2
// adapters consume these through the one `host_review_start` spec, so the
// snapshot, the continuation parser, the prompt classifier and the local
// refusal are defined exactly once. The prompt itself is built by
// `buildReviewOwnerConsentAsk` in ./host-tool-approval.ts.
// ---------------------------------------------------------------------------

export {
  OWNER_ASSERTION_APPROVED,
  REVIEW_OWNER_CONSENT_HEADLINE,
  REVIEW_OWNER_CONSENT_TEXT,
  classifyOwnerAssertion,
  classifyOwnerAssertionError,
  isOwnerConsentAsk,
  OwnerConsentUnavailableError,
  markOwnerApproval,
  type OwnerApprovalContext,
  type OwnerAssertionOutcome,
  type OwnerConsentCandidate,
  type OwnerConsentRequired,
} from "./host-tool-approval.ts";
import type {
  OwnerApprovalContext,
  OwnerConsentRequired,
  OwnerAssertionOutcome,
} from "./host-tool-approval.ts";

/** Q201: the staged selectors of `host_review_assess` and `host_review_start`. */
export const stagedChainArg = z.string().regex(/^c[0-9a-f]{12}$/);
export const stagedStageArg = z.number().int().min(1).max(99);

/**
 * Q173-B: the explicit public START allowlist. `consent` is absent because caller
 * consent is never authority; `hostApproval` is absent because it is assembled
 * by this handler only after the owner assertion; `externalLenses` is absent
 * because the model schema never declares it, so a direct-execute call must not
 * smuggle a broker selector through a public tool. `chainID` and `stage` select a
 * staged start and go only together (Q201): a plain-root chain start stays dead.
 */
export const REVIEW_START_PUBLIC_KEYS = [
  "agent",
  "contract",
  "target",
  "targetEvidence",
  "projection",
  "focus",
  "lenses",
  "lensesReason",
  "untrackedScope",
  "expectedUntrackedInventory",
  "intendedUntracked",
  "baseRef",
  "committedOnly",
  "workspaceOverlay",
  "lineage",
  "locale",
  "policy",
  "trace",
  "chainID",
  "stage",
] as const;

export type ReviewStartPublicArgs = Partial<Record<(typeof REVIEW_START_PUBLIC_KEYS)[number], unknown>>;

/**
 * Q173-B: snapshot ONLY the public START keys. Every other key — including
 * caller `consent`, the internal `hostApproval`, broker selectors and any
 * direct-execute extra — is dropped before the first broker call.
 */
export function snapshotReviewStartArgs(args: unknown): ReviewStartPublicArgs {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw new Error("host_review_start arguments must be an object");
  }
  const source = args as Record<string, unknown>;
  const snapshot: Record<string, unknown> = {};
  for (const key of REVIEW_START_PUBLIC_KEYS) {
    if (source[key] !== undefined) snapshot[key] = source[key];
  }
  if (typeof snapshot.baseRef !== "string" || snapshot.baseRef.length === 0) {
    throw new Error("host_review_start requires baseRef");
  }
  if ((snapshot.chainID === undefined) !== (snapshot.stage === undefined)) {
    throw new Error("host_review_start requires chainID and stage together");
  }
  return snapshot as ReviewStartPublicArgs;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Q173-B: parse the ONE continuation that may prompt. Any other result is the
 * broker's normal answer and is returned untouched. A malformed
 * `owner_consent_required` is a hard refusal (throw, no prompt); every other
 * CONSENT_* code never enters the prompt path.
 */
export function parseOwnerConsentContinuation(result: unknown): OwnerConsentRequired | undefined {
  if (!isRecord(result) || result.kind !== "owner_consent_required") return undefined;
  if (result.code !== "CONSENT_OWNER_REQUIRED") {
    throw new Error("owner_consent_required continuation carried an unexpected consent code");
  }
  if (typeof result.approvalID !== "string" || !/^[0-9a-f]{32}$/.test(result.approvalID)) {
    throw new Error("owner_consent_required continuation carried no valid approvalID");
  }
  const context = result.approvalContext;
  if (!isRecord(context)) throw new Error("owner_consent_required continuation carried no approval context");
  for (const key of ["projectID", "projectRoot", "baseRef", "baseCommit", "sessionID"]) {
    if (typeof context[key] !== "string" || (context[key] as string).length === 0) {
      throw new Error(`owner_consent_required context is missing ${key}`);
    }
  }
  if (!/^[0-9a-f]{40}$/.test(context.baseCommit as string)) {
    throw new Error("owner_consent_required context does not carry a full base commit");
  }
  const candidate = context.candidate;
  if (!isRecord(candidate) || (candidate.kind !== "commit" && candidate.kind !== "branch")) {
    throw new Error("owner_consent_required context does not carry a candidate identity");
  }
  for (const key of ["committedOnly", "workspaceOverlay", "externalLenses"]) {
    if (typeof context[key] !== "boolean") throw new Error(`owner_consent_required context is missing ${key}`);
  }
  return {
    kind: "owner_consent_required",
    code: "CONSENT_OWNER_REQUIRED",
    approvalID: result.approvalID,
    approvalContext: context as unknown as OwnerApprovalContext,
  };
}

/**
 * Q173-B: a plugin-LOCAL typed refusal. The broker wire has no producer for
 * CONSENT_OWNER_DECLINED / CONSENT_OWNER_UNAVAILABLE (broker/src/types.ts:756-762
 * reserves them for this handler), so this object is returned directly and the
 * handler sends NO second reviewStart. It is deliberately not shaped like a
 * broker result, and it deliberately carries NO approvalID: a live correlation
 * ID returned to the model could be resubmitted as `hostApproval` in the same
 * session and the broker would dispatch a declined start. The pending entry is
 * left to its 10-minute TTL and is never disclosed.
 */
export interface OwnerConsentLocalResult {
  kind: "owner_consent_local";
  code: "CONSENT_OWNER_DECLINED" | "CONSENT_OWNER_UNAVAILABLE";
  source: "plugin";
  detail: string;
}

export function localOwnerConsentRefusal(
  outcome: Exclude<OwnerAssertionOutcome, { kind: "approved" }>,
): OwnerConsentLocalResult {
  return {
    kind: "owner_consent_local",
    code: outcome.kind === "declined" ? "CONSENT_OWNER_DECLINED" : "CONSENT_OWNER_UNAVAILABLE",
    source: "plugin",
    detail: `${outcome.detail}; no granting reviewStart was sent, no pending correlation ID is disclosed, and the pending approval expires after its 10-minute TTL`,
  };
}
