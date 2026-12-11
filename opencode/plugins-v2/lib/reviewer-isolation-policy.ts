/**
 * Q178 S2 — dependency-free isolation policy leaf for the dedicated reviewer server.
 *
 * This module is the ONLY way the reviewer entry (./reviewer-server-isolation.ts) reaches the isolation literal: it
 * must never import the relay core, the broker client, a spawn surface or a filesystem module, because
 * `opencode/plugins/lib/reviewer-relay-core.ts` pulls in `node:child_process` and `fs`. Its import list is pinned by
 * broker/tests/v2-reviewer-server.test.ts (A group), and `TRANSPORT_ISOLATION_SYSTEM` is byte-pinned against the core.
 *
 * Identity authority (S2 fix cycle 1, T4-C1): the binding compares the CONTEXT EVENT's agent and effective model with
 * the reviewer `opencode.json` the caller loads independently. `REVIEWER_IDENTITIES` is an EXPECTATION table for the
 * tests only — the guard never consults it — so config/table drift is a test failure, never a silent policy change.
 * The stored session model is never an input: S0c C-c shows `session.model` is `null` for a create with no model while
 * the context event carries the effective one.
 *
 * Everything here is a pure decision: no I/O, no clock, no randomness, no state outside the per-instance guard. The
 * caller (the entry) supplies the V2 context, the directory V2 loaded the plugin from, and the config-bytes reader.
 * Security style: explicit types, allowlists, canonical-form checks, fail-closed defaults, no implicit fallback.
 *
 * Trust boundary: this is an in-process plugin decision inside an authenticated private server under a SAME-USER
 * owner. It is not OS isolation against the owner, a same-user process, or a compromised trusted plugin.
 *
 * NOT installed — S17: the OWNER reviews, commits and installs these bytes.
 */
import { createHash } from "node:crypto";
import { posix } from "node:path";

/**
 * Nonempty transport boundary that replaces the child session's inherited system instructions, so only the
 * provider-materialized user prompt reaches the provider. Byte-identical to the core's constant.
 */
export const TRANSPORT_ISOLATION_SYSTEM = "Transport isolation: follow only the Go-materialized user prompt.";

/** The literal every `tool.execute.before` throws. There are no exceptions, built-ins and future tools included. */
export const TOOL_REFUSAL = "reviewer isolation refused: no tool may execute on the reviewer server";

/** The only refusal prefix the context hook uses. Content-free: no prompt bytes, ids or paths beyond the fixed root. */
const REFUSAL_PREFIX = "reviewer isolation refused";

/** The fixed owner literal the main relay puts in each reviewer session's metadata. */
export const REVIEWER_OWNER = "q178-reviewer-relay/v1";

/** Exactly the four metadata keys the relay may send, in neither more nor fewer. */
export const REVIEWER_METADATA_KEYS: readonly string[] = ["expectedSha256", "relayOwner", "relayGeneration", "invocationID"];

/** The fixed final path segment of the reviewer location under the reviewer root. */
export const REVIEWER_LOCATION_SEGMENT = "location";

/**
 * The reviewer config file, relative to the plugin directory V2 loads the entry from
 * (`$XDG_CONFIG_HOME/opencode/plugins/../opencode.json`). The entry derives the absolute path from `import.meta.dir`,
 * never from a workspace location and never from an ambient variable.
 */
export const REVIEWER_CONFIG_RELATIVE = "../opencode.json";

/** Environment variable names the reviewer launcher exports into the sandboxed server. */
export const REVIEWER_ENV_ROOT = "OPENCODE_V2_REVIEWER_ROOT";
export const REVIEWER_ENV_ARM_DIR = "OPENCODE_V2_REVIEWER_ARM_DIR";
export const REVIEWER_ENV_LOCATION = "OPENCODE_V2_REVIEWER_LOCATION";
export const REVIEWER_ENV_DENY_ROOTS = "OPENCODE_V2_REVIEWER_DENY_ROOTS";
/** Optional cross-check: the launcher's declared reviewer config path, which must agree with the derived one. */
export const REVIEWER_ENV_CONFIG = "OPENCODE_V2_REVIEWER_CONFIG";
/**
 * S2A-4b: the three generation variables the launcher exports into the reviewer server. Each is validated against the
 * control manifest before the isolation entry arms: the start ID for shape, the manifest digest for equality with the
 * bytes on disk, the version for equality with the manifest's measured `binary.version`.
 */
export const REVIEWER_ENV_START_ID = "OPENCODE_V2_REVIEWER_START_ID";
export const REVIEWER_ENV_MANIFEST_SHA256 = "OPENCODE_V2_REVIEWER_MANIFEST_SHA256";
export const REVIEWER_ENV_VERSION = "OPENCODE_V2_REVIEWER_VERSION";

/**
 * The six reviewer agent names the reviewer config MUST define before the server may bind. A config with a different
 * set is a refusal, never a wildcard: an undefined identity has no expected model to bind against.
 */
export const REVIEWER_REQUIRED_AGENTS: readonly string[] = [
  "asi-review-readability",
  "asi-review-refuter",
  "asi-review-reliability",
  "asi-review-resilience",
  "asi-review-risk",
  "asi-review-validator",
];

/**
 * The COMPLETE main-side file-access surface that must deny the reviewer root and its secrets (Opus change 5) — the
 * contract S2w's projection must satisfy, per tool and including per-agent overrides. `external_directory` is the
 * escape hatch that would otherwise reach the same files, and `list` is listed because V1 exposes it even though the
 * V2 pin has no such tool: withholding a tool that cannot enforce a path deny is the safe outcome.
 */
export const MAIN_FILE_ACCESS_DENY_SURFACE: readonly string[] = [
  "read",
  "grep",
  "glob",
  "list",
  "aft_zoom",
  "aft_outline",
  "ast_grep_search",
  "codegraph",
  "external_directory",
];

/**
 * Capability ALIASES of the deny surface (V1 -> V2 renames). A deny list that names only the V2 spelling leaves the
 * alias able to reach the same files, so every alias here must be denied by the SAME rule as its target.
 */
export const MAIN_FILE_ACCESS_DENY_ALIASES: ReadonlyArray<{ alias: string; target: string }> = [
  { alias: "list", target: "glob" },
];

/**
 * Tools that reach paths THROUGH a process or a child session rather than a path argument, so a path deny cannot cover
 * them: they are denied outright for the reviewer. V1 spells two of them `bash` and `task`; V2 spells the same
 * capabilities `shell` and `subagent`. Both spellings are listed, because either one reaching the reviewer root is the
 * same escape.
 */
export const MAIN_PROCESS_DENY_SURFACE: readonly string[] = ["shell", "bash", "subagent", "task"];

/**
 * What main may still read from the reviewer: the password seed only. The readiness record is S2a's artifact and is
 * read through S3's own contract, so no S2 grant names it (V11).
 */
export const MAIN_REVIEWER_READ_GRANTS: readonly string[] = [
  "$HOME/.local/share/opencode-v2-reviewer/secrets/server-password",
];

/** Paths under the reviewer root that main must never be granted, in any form. */
export const MAIN_DENIED_REVIEWER_PATHS: readonly string[] = [
  "$HOME/.local/share/opencode-v2-reviewer/config",
  "$HOME/.local/share/opencode-v2-reviewer/data",
  "$HOME/.local/share/opencode-v2-reviewer/cache",
  "$HOME/.local/share/opencode-v2-reviewer/location",
  "$HOME/.local/share/opencode-v2-reviewer/credential",
];

/**
 * Model aliases and fallback devices that must never appear in the reviewer config (MAJOR-2): an alias would route a
 * reviewer identity to a different model than the one the binding pins, and a fallback chain would let a provider
 * substitution stand in for the pinned identity.
 */
export const REVIEWER_DENIED_MODEL_ALIASES: readonly string[] = ["astra"];
export const REVIEWER_DENIED_CONFIG_KEYS: readonly string[] = ["fallback"];

/**
 * The ONE closed refusal for a dispatch attempt: Q178 S2 publishes no readiness record, so no dispatch is ever
 * authorized here. The text is fixed and version-free on purpose — an upstream `/api/info` version is not readiness
 * (V10 / BLOCKER-1) and no S2 sentence may state or imply attestation.
 */
export const READINESS_REFUSAL = "reviewer unavailable: no S2a readiness record is published (S2 dispatches nothing)";

export interface ReviewerIdentity {
  agent: string;
  providerID: string;
  model: string;
  /** `null` means "the config declares no variant" — distinct from the empty string, never a wildcard. */
  variant: string | null;
}

/**
 * The six pinned reviewer identities, extracted from
 * `opencode/plugins-v2/config-fragments/reviewer-relay-agents.jsonc`. EXPECTATION ONLY: the guard binds against the
 * independently loaded reviewer `opencode.json`, and the tests pin this table to that file in both directions.
 */
export const REVIEWER_IDENTITIES: readonly ReviewerIdentity[] = [
  { agent: "asi-review-risk", providerID: "opencode-go", model: "minimax-m4", variant: null },
  { agent: "asi-review-resilience", providerID: "opencode-go", model: "glm-5.3", variant: "high" },
  { agent: "asi-review-readability", providerID: "opencode-go", model: "muse-spark-1.3-contributor", variant: "high" },
  { agent: "asi-review-reliability", providerID: "opencode-go", model: "qwen3.7-plus", variant: "high" },
  { agent: "asi-review-refuter", providerID: "opencode-go", model: "grok-4.7", variant: "high" },
  { agent: "asi-review-validator", providerID: "opencode-go", model: "hy4", variant: null },
];

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const GENERATION_HEX_RE = /^[a-f0-9]{32}$/;

/**
 * The exact NON-reviewer agent rows the pinned reviewer policy projection must DISABLE (S2w). The set is measured, never
 * re-derived from a second source: the installer and launcher both bind it, and a manifest naming any other set is refused
 * before the isolation entry arms.
 */
export const PINNED_DENIED_BUILTINS: readonly string[] = ["build", "compaction", "explore", "general", "plan", "summary", "title"];

/** A session record as the V2 `ctx.session.get` returns it (only the fields the binding reads). */
export interface PersistedReviewerSession {
  agent?: unknown;
  location?: { directory?: unknown } | unknown;
  parentID?: unknown;
  metadata?: unknown;
  /** S0e-w: the recorded one-element deny list; the warm-up branch requires exactly it. */
  permissions?: unknown;
}

export interface SystemEntry {
  type: string;
  text: string;
}

export interface ContextEvent {
  sessionID?: unknown;
  agent?: unknown;
  model?: unknown;
  system?: unknown;
  messages?: unknown;
}

/** The effective model the context event reports: `{providerID, id|modelID}` with the variant inside `model`. */
export interface EffectiveModel {
  providerID: string;
  model: string;
  /** `null` means the event model carries no variant — distinct from an empty variant string. */
  variant: string | null;
}

export interface ContextDecision {
  /** The plain-text system entries the hook installed (one entry). */
  system: string[];
  /** The same replacement as the live V2 entry objects, spliced into `event.system` in place. */
  entries: SystemEntry[];
  agent: string;
  invocationID: string;
}

/**
 * S2A-5: the synchronous verdict the normal relay path must supply. Exactly one of the two shapes: `ok: true` accepts,
 * `ok: false` carries a fixed refusal sentence. There is no third "skip" outcome, so an absent check is never silent.
 */
export type ReadinessVerdict = { ok: true } | { ok: false; refusal: string };

export interface IsolationGuardOptions {
  /** The directory V2 loaded this plugin from. REQUIRED: a missing path is a refusal, never a default. */
  pluginDirectory?: string;
  /** The constructed launcher environment (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
  /** Reads the persisted session record; a refusal when it cannot be read. */
  session?: (sessionID: string) => Promise<unknown> | unknown;
  /** Reads the reviewer `opencode.json` bytes. REQUIRED: the identity authority is never self-defaulted. */
  readReviewerConfig?: () => string | Promise<string>;
  /**
   * Resolves symlinks. The leaf cannot import `node:fs` (dependency-freedom ban), so the default is a lexical
   * canonical-form check and the launcher's `realpath` validation is the enforcement point for symlinked roots.
   */
  realpath?: (path: string) => string;
  /**
   * S2A-5: the synchronous readiness gate. Called inside `context()` AFTER the last await (the config read) and
   * BEFORE the binding update and the system replacement, with the guard's own validated session ID. A guard with no
   * gate refuses every event: an absent check is never "no gate".
   */
  readiness?: (sessionID: string) => ReadinessVerdict;
}

export interface IsolationGuard {
  readonly armed: boolean;
  readonly armingRefusal: string | null;
  /** Binds one context event, replaces the system entries in place, or throws a refusal. */
  context(event: ContextEvent): Promise<ContextDecision>;
  /** Throws for every tool, unconditionally. */
  beforeTool(event: unknown): Promise<never>;
}

const refuse = (detail: string): Error => new Error(`${REFUSAL_PREFIX}: ${detail}`);

/**
 * Lexical canonical form: absolute, no empty, `.` or `..` segment, no trailing separator. Returns null for anything
 * else rather than normalizing it, so an alias can never be silently accepted as the reviewer root.
 */
function canonicalForm(value: string): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) return null;
  if (!posix.isAbsolute(value)) return null;
  if (value === "/") return "/";
  if (value.endsWith("/")) return null;
  const segments = value.split("/").slice(1);
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") return null;
  }
  return posix.normalize(value);
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Reads the EFFECTIVE model from a context event: `{providerID, id|modelID}` with the variant inside `model` (S0c
 * C-a). A `providerID/model:variant` rendering arrives as an `id` carrying the `:variant` suffix with no separate
 * `variant` field, so that suffix is normalized into the variant. Anything else is null: an absent or malformed
 * effective model is a refusal, never an assumption.
 *
 * C1-2: an EXPLICIT EMPTY variant is a refusal (null), on both the property and the `:suffix` form. Empty is never a
 * variant and is never equated with absence: absence is `null`, and only `null` may compare against a config row that
 * omits the variant.
 */
export function parseEffectiveModel(value: unknown): EffectiveModel | null {
  if (!isRecord(value)) return null;
  const providerID = value.providerID;
  let id = typeof value.id === "string" ? value.id : typeof value.modelID === "string" ? value.modelID : undefined;
  if (typeof providerID !== "string" || providerID.length === 0 || id === undefined || id.length === 0) return null;
  let variant: string | null = null;
  if (Object.hasOwn(value, "variant")) {
    if (typeof value.variant !== "string" || value.variant.length === 0) return null;
    variant = value.variant;
  } else {
    const colon = id.lastIndexOf(":");
    if (colon > 0) {
      variant = id.slice(colon + 1);
      id = id.slice(0, colon);
      // An empty suffix (`model:`) and an emptied model id are both unreadable, not an absent variant.
      if (id.length === 0 || variant.length === 0) return null;
    }
  }
  return { providerID, model: id, variant };
}

/**
 * MAJOR-2: refuses a reviewer config that routes an identity through a denied provider alias or declares a fallback
 * chain. Structural, not textual: it reads `agent.*.model`, the top-level keys and `provider.*`, so a comment or an
 * unrelated string can neither satisfy nor defeat it.
 */
export function deniedAliasRefusal(config: unknown): string | null {
  if (!isRecord(config)) return "the reviewer config is not a JSON object";
  for (const key of REVIEWER_DENIED_CONFIG_KEYS) {
    if (Object.hasOwn(config, key)) return `the reviewer config declares a ${key} chain`;
  }
  const providers = config.provider;
  if (isRecord(providers)) {
    for (const [name, entry] of Object.entries(providers)) {
      if (REVIEWER_DENIED_MODEL_ALIASES.some((alias) => name === alias || name.startsWith(`${alias}-`))) {
        return `the reviewer config declares a denied provider alias: ${name}`;
      }
      if (isRecord(entry) && Object.hasOwn(entry, "fallback")) return `the reviewer provider ${name} declares a fallback`;
    }
  }
  const agents = config.agent;
  if (isRecord(agents)) {
    for (const [agent, raw] of Object.entries(agents)) {
      if (!isRecord(raw) || typeof raw.model !== "string") continue;
      const slash = raw.model.indexOf("/");
      if (slash <= 0) continue;
      const providerID = raw.model.slice(0, slash);
      if (REVIEWER_DENIED_MODEL_ALIASES.some((alias) => providerID === alias || providerID.startsWith(`${alias}-`))) {
        return `the reviewer identity ${agent} is routed through a denied alias: ${providerID}`;
      }
    }
  }
  return null;
}

export interface ReviewerConfig {
  /** The identities the config actually declares, keyed by agent name. */
  identities: Map<string, ReviewerIdentity>;
  /** The parsed config object, so a caller can apply further structural checks without a second parse. */
  raw: Record<string, unknown>;
}

/**
 * Loads the reviewer identities from the reviewer `opencode.json` bytes. A non-string input, invalid JSON, a missing
 * `agent` map, a missing required identity, a malformed reviewer row, a declared `variant` that is not a nonempty
 * string, a denied alias or a fallback chain all return a refusal string — never a default, never a wildcard.
 *
 * Selection (C1-1): ONLY the six allowlisted reviewer rows (`REVIEWER_REQUIRED_AGENTS`) enter the identity map. The
 * reviewer projection legitimately carries built-in agent policy — a deny-only `build` row needs no model — and that
 * policy is S2w's, not this guard's. Such a row is accepted as a row and is never a bound identity, so a built-in
 * session can never pass the binding. Rejecting the whole config over it would let one projection row disable review.
 *
 * A declared reviewer variant must be NONEMPTY (C1-2): an omitted variant is `null` (genuine absence), and an explicit
 * `""` is refused, because empty is neither an identity nor an absence.
 */
export function loadReviewerConfig(text: unknown): ReviewerConfig | string {
  if (typeof text !== "string") return "the reviewer config bytes are missing";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "the reviewer config is not valid JSON";
  }
  if (!isRecord(parsed)) return "the reviewer config is not a JSON object";
  const aliasRefusal = deniedAliasRefusal(parsed);
  if (aliasRefusal) return aliasRefusal;
  const agents = parsed.agent;
  if (!isRecord(agents)) return "the reviewer config declares no agent map";
  const identities = new Map<string, ReviewerIdentity>();
  for (const [agent, raw] of Object.entries(agents)) {
    // C1-1: a non-reviewer row (a built-in such as `build`) is ignored ENTIRELY — never bound and never shape-judged,
    // so one S2w projection row can neither add an identity nor make the whole reviewer config unusable.
    if (!REVIEWER_REQUIRED_AGENTS.includes(agent)) continue;
    if (!isRecord(raw)) return `the reviewer config entry for ${agent} is not an object`;
    const model = raw.model;
    if (typeof model !== "string") return `the reviewer config entry for ${agent} carries no model string`;
    const slash = model.indexOf("/");
    if (slash <= 0 || slash === model.length - 1) return `the reviewer config model for ${agent} is not provider/model`;
    let variant: string | null = null;
    if (Object.hasOwn(raw, "variant")) {
      if (typeof raw.variant !== "string") return `the reviewer config variant for ${agent} is not a string`;
      // C1-2: an explicit empty variant is refused. Absence is modelled as `null`, never as "".
      if (raw.variant.length === 0) return `the reviewer config variant for ${agent} is empty`;
      variant = raw.variant;
    }
    identities.set(agent, { agent, providerID: model.slice(0, slash), model: model.slice(slash + 1), variant });
  }
  for (const required of REVIEWER_REQUIRED_AGENTS) {
    if (!identities.has(required)) return `the reviewer config does not define the required identity ${required}`;
  }
  return { identities, raw: parsed };
}

/** Exact three-field equality, with `null` (absent) never equal to `""` (declared empty). */
/**
 * The ONE runtime variant comparison. OpenCode 2.5.1 reports `"default"` for a session created without a variant (measured
 * 11/12/26 on the pinned binary), so a configured ABSENT variant (`null`) matches an absent runtime variant or exactly the
 * runtime label `"default"`, and nothing else (owner decision B, 11/12/26). A declared variant still requires byte equality,
 * so `"default"` never matches a declared `"high"`, and no other label stands in for absence.
 */
export const RUNTIME_ABSENT_VARIANT_LABEL = "default";
export function variantMatches(actual: string | null, expected: string | null): boolean {
  if (expected === null) return actual === null || actual === RUNTIME_ABSENT_VARIANT_LABEL;
  return actual === expected;
}

export function modelMatches(actual: EffectiveModel, expected: ReviewerIdentity): boolean {
  return actual.providerID === expected.providerID && actual.model === expected.model && variantMatches(actual.variant, expected.variant);
}

/**
 * V10 / BLOCKER-1: S2 publishes no readiness record, so this returns the same closed refusal for EVERY input,
 * including a well-formed S2a record and any `/api/info` version. There is no accepting branch that can drift open.
 */
export function readinessRefusal(_readiness: unknown): string {
  return READINESS_REFUSAL;
}

/**
 * S0b B4: a hook throw blocks a tool but leaves the run `idle.outcome: succeeded`, and the model then writes a reply
 * about the failure. A result carrying ANY tool part is therefore inadmissible whatever the outcome. Returns a
 * content-free refusal, or null for a clean message list.
 */
export function readbackRefusal(messages: unknown): string | null {
  if (!Array.isArray(messages)) return "reviewer readback refused: no message list";
  for (const message of messages) {
    if (!isRecord(message)) return "reviewer readback refused: a message is not an object";
    const content = message.content;
    if (!Array.isArray(content)) return "reviewer readback refused: a message carries no content array";
    for (const part of content) {
      if (isRecord(part) && part.type === "tool") return "reviewer readback refused: the result carries a tool part";
    }
  }
  return null;
}

/** Exactly the four metadata keys, each with its pinned type and shape. */
function bindingMetadata(value: unknown): { expectedSha256: string; relayGeneration: string; invocationID: string } | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value).sort();
  if (keys.length !== REVIEWER_METADATA_KEYS.length) return null;
  for (const key of REVIEWER_METADATA_KEYS) if (!keys.includes(key)) return null;
  const { expectedSha256, relayOwner, relayGeneration, invocationID } = value;
  if (typeof expectedSha256 !== "string" || !SHA256_HEX_RE.test(expectedSha256)) return null;
  if (relayOwner !== REVIEWER_OWNER) return null;
  if (typeof relayGeneration !== "string" || !GENERATION_HEX_RE.test(relayGeneration)) return null;
  if (typeof invocationID !== "string" || !GENERATION_HEX_RE.test(invocationID)) return null;
  return { expectedSha256, relayGeneration, invocationID };
}

/** Exactly one user message with exactly one text part; nothing else may be present. */
function soleUserText(messages: unknown): string | null {
  if (!Array.isArray(messages) || messages.length !== 1) return null;
  const message = messages[0];
  if (!isRecord(message) || message.role !== "user") return null;
  const content = message.content;
  if (!Array.isArray(content) || content.length !== 1) return null;
  const part = content[0];
  if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") return null;
  return part.text;
}

/**
 * S0e-w: the recorded NO-PARENT state is KEY ABSENCE on both surfaces (the HTTP `data` object and the persisted plugin
 * session). The recorded plugin session has no parent key at all (`f-hook-bound.json`: `parent.present:false`, `getKeys`
 * without `parentID`), so the old `parentID !== null` test saw `undefined` and refused the real no-parent session — that
 * was the B4 defect in the guard. A PRESENT key refuses even when it carries `null`, because only absence is recorded.
 */
export function hasAbsentParent(record: unknown): boolean {
  return isRecord(record) && !Object.hasOwn(record, "parentID");
}

/**
 * S0e-w: the persisted warm-up policy is EXACTLY the recorded one-element deny list — one rule, exactly the keys
 * `{action,resource,effect}`, exactly the values `*`,`*`,`deny`. An absent value, `effect:"allow"`, a second rule, an
 * extra key or a wrong action/resource is not the measured policy and refuses.
 */
export function isExactDenyOnlyPolicy(value: unknown): boolean {
  if (!Array.isArray(value) || value.length !== 1) return false;
  const rule = value[0];
  if (!isRecord(rule)) return false;
  const keys = Object.keys(rule).sort();
  if (keys.length !== 3 || keys[0] !== "action" || keys[1] !== "effect" || keys[2] !== "resource") return false;
  return rule.action === "*" && rule.resource === "*" && rule.effect === "deny";
}

/**
 * Builds one guard instance for a loaded reviewer plugin. Arming is decided once, at construction, from the launcher's
 * constructed environment and the directory V2 loaded the plugin from; an unarmed guard refuses every context.
 */
export function createIsolationGuard(options: IsolationGuardOptions = {}): IsolationGuard {
  const env = options.env ?? (process.env as Record<string, string | undefined>);
  const resolve = options.realpath ?? canonicalForm;

  const root = env[REVIEWER_ENV_ROOT] ? resolve(env[REVIEWER_ENV_ROOT]!) : null;
  const armDir = env[REVIEWER_ENV_ARM_DIR] ? resolve(env[REVIEWER_ENV_ARM_DIR]!) : null;
  const location = env[REVIEWER_ENV_LOCATION] ? resolve(env[REVIEWER_ENV_LOCATION]!) : null;
  // No self-default: the plugin directory is evidence the entry supplies from `import.meta.dir`. Falling back to the
  // arm dir would let a plugin loaded from an unexpected place arm itself from the launcher's own variable.
  const pluginDirectory =
    typeof options.pluginDirectory === "string" && options.pluginDirectory.length > 0 ? resolve(options.pluginDirectory) : null;

  let armingRefusal: string | null = null;
  if (!root) armingRefusal = `not armed: ${REVIEWER_ENV_ROOT} is missing or not canonical`;
  else if (!armDir) armingRefusal = `not armed: ${REVIEWER_ENV_ARM_DIR} is missing or not canonical`;
  else if (!location) armingRefusal = `not armed: ${REVIEWER_ENV_LOCATION} is missing or not canonical`;
  else if (location !== `${root}/${REVIEWER_LOCATION_SEGMENT}`) armingRefusal = "not armed: the reviewer location is not the fixed one under the reviewer root";
  else if (armDir !== `${root}/config/opencode/plugins`) armingRefusal = "not armed: the plugin directory is not the reviewer root's plugin directory";
  else if (!pluginDirectory) armingRefusal = "not armed: the plugin directory evidence is missing";
  else if (pluginDirectory !== armDir && !pluginDirectory.startsWith(`${armDir}/`)) {
    armingRefusal = "not armed: this plugin was loaded from outside the reviewer root";
  } else if (typeof options.readReviewerConfig !== "function") {
    armingRefusal = "not armed: no reviewer config reader was supplied";
  } else {
    const denyRoots = (env[REVIEWER_ENV_DENY_ROOTS] ?? "")
      .split(":")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
      .map((entry) => resolve(entry))
      .filter((entry): entry is string => entry !== null);
    for (const denied of denyRoots) {
      // Both directions: the reviewer root inside a forbidden root, and a forbidden root inside the reviewer root.
      if (root === denied || root.startsWith(`${denied}/`) || denied.startsWith(`${root}/`)) {
        armingRefusal = "not armed: the reviewer root overlaps a forbidden root";
        break;
      }
    }
  }

  const armed = armingRefusal === null;
  const fixedLocation = location;
  const readConfig = options.readReviewerConfig;
  const readiness = options.readiness;
  // One binding per session: the first accepted input fixes it — the relay metadata AND the reviewer identity — and a
  // later event that changes either part refuses.
  const bound = new Map<
    string,
    { expectedSha256: string; relayGeneration: string; invocationID: string; agent: string; providerID: string; model: string; variant: string | null }
  >();

  return {
    armed,
    armingRefusal,

    async context(event: ContextEvent): Promise<ContextDecision> {
      if (!armed || fixedLocation === null || readConfig === undefined) throw refuse("this instance is not armed in the reviewer roots");
      if (!isRecord(event)) throw refuse("malformed context event");
      const { sessionID } = event;
      if (typeof sessionID !== "string" || !SESSION_ID_RE.test(sessionID)) throw refuse("malformed session id");

      let record: unknown;
      try {
        record = options.session ? await options.session(sessionID) : null;
      } catch {
        throw refuse("the persisted session could not be read");
      }
      if (!isRecord(record)) throw refuse("the persisted session could not be read");
      const persisted = record as PersistedReviewerSession;

      // Identity authority: the event's agent and effective model against the independently loaded reviewer config.
      let configText: unknown;
      try {
        configText = await readConfig();
      } catch {
        throw refuse("the reviewer config could not be read");
      }
      const loaded = loadReviewerConfig(configText);
      if (typeof loaded === "string") throw refuse(loaded);

      if (typeof event.agent !== "string") throw refuse("the event reports no agent");
      // C1-1: membership in the six-agent allowlist is enforced here, independently of what the loader selected.
      if (!REVIEWER_REQUIRED_AGENTS.includes(event.agent)) {
        throw refuse("the event agent is not one of the configured reviewer identities");
      }
      const expected = loaded.identities.get(event.agent);
      if (!expected) throw refuse("the event agent is not one of the configured reviewer identities");

      const actual = parseEffectiveModel(event.model);
      if (!actual) throw refuse("the event reports no readable effective model");
      if (!modelMatches(actual, expected)) {
        throw refuse("the effective model/variant differs from the configured identity for this reviewer");
      }
      // C1-1: the persisted agent must be OBSERVABLE and equal the event agent. The stored model is still not an input
      // (S0c C-c), but a missing agent is missing evidence, which is a refusal — never silent agreement.
      if (typeof persisted.agent !== "string") throw refuse("the persisted session records no agent");
      if (persisted.agent !== event.agent) throw refuse("the persisted agent differs from the event agent");

      // Fixed location and no parent (S0e-w: no-parent is KEY ABSENCE, never `null`).
      const locationValue = isRecord(persisted.location) ? persisted.location.directory : undefined;
      if (locationValue !== fixedLocation) throw refuse("the persisted location is not the fixed reviewer location");
      if (!hasAbsentParent(persisted)) throw refuse("the reviewer session must not have a parent");

      // The exact four metadata keys, then the frozen single input.
      const metadata = bindingMetadata(persisted.metadata);
      if (!metadata) throw refuse("the session metadata is not the exact relay binding");
      const text = soleUserText(event.messages);
      if (text === null) throw refuse("exactly one user message with exactly one text part is required");
      if (sha256(text) !== metadata.expectedSha256) throw refuse("the user input does not match expectedSha256");

      // S2A-5 (D1): the readiness gate is the LAST check before any acceptance state changes, and it is synchronous:
      // the last await above is the config read, so no record or binding can change between this verdict and the
      // binding freeze and system replacement below. A missing gate refuses rather than skipping.
      if (typeof readiness !== "function") throw refuse("the normal relay path supplies no readiness check");
      const verdict = readiness(sessionID);
      if (!isRecord(verdict) || verdict.ok !== true) {
        const detail = isRecord(verdict) && typeof verdict.refusal === "string" ? verdict.refusal : "the readiness check returned no verdict";
        throw refuse(detail);
      }

      // C1-3 (r4:141-146): the accepted binding freezes the reviewer IDENTITY as well as the relay metadata, so a later
      // event for the same session cannot arrive under a different — individually valid — agent/model/variant.
      const previous = bound.get(sessionID);
      if (previous) {
        if (
          previous.expectedSha256 !== metadata.expectedSha256 ||
          previous.relayGeneration !== metadata.relayGeneration ||
          previous.invocationID !== metadata.invocationID
        ) {
          throw refuse("a second, different input was bound to the same reviewer session");
        }
        if (
          previous.agent !== expected.agent ||
          previous.providerID !== expected.providerID ||
          previous.model !== expected.model ||
          previous.variant !== expected.variant
        ) {
          throw refuse("a second, different reviewer identity was bound to the same reviewer session");
        }
      } else {
        bound.set(sessionID, {
          expectedSha256: metadata.expectedSha256,
          relayGeneration: metadata.relayGeneration,
          invocationID: metadata.invocationID,
          agent: expected.agent,
          providerID: expected.providerID,
          model: expected.model,
          variant: expected.variant,
        });
      }

      // In-place replacement of the inherited system entries. A system value this hook cannot replace is a refusal:
      // leaving it untouched would serve the default instructions the isolation exists to remove.
      if (!Array.isArray(event.system)) throw refuse("the context event carries no replaceable system array");
      const entries: SystemEntry[] = [{ type: "text", text: TRANSPORT_ISOLATION_SYSTEM }];
      event.system.splice(0, event.system.length, ...entries.map((entry) => ({ ...entry })));
      return { system: [TRANSPORT_ISOLATION_SYSTEM], entries, agent: expected.agent, invocationID: metadata.invocationID };
    },

    async beforeTool(_event: unknown): Promise<never> {
      throw new Error(TOOL_REFUSAL);
    },
  };
}

// ── S2A-4: launcher warm-up and staged readiness (pure, UNWIRED) ────────────────────────────────────────────────────
// These helpers only PARSE, BUILD and COMPARE: no environment, filesystem, clock or network, and no entry point calls
// them yet (S2A-4a). The three generation fields always arrive as caller-validated arguments, never re-derived here.

/** The ONE warm-up prompt literal, byte-equal to what the trusted launcher sends. */
export const WARMUP_MARKER = "q178-reviewer-warm-up/v1";

/**
 * The ONE configured warm-up agent: one exact ID out of the six measured bindings. The launcher's
 * `V2R_WARMUP_AGENT` must be this literal (S2A-4b-2 asserts the conf value equals it), so the guard's expectation is
 * never "the binding of whichever agent the event names".
 */
export const WARMUP_AGENT = "asi-review-risk";

/** Lowercase hex SHA-256 of the exact bytes (a string is hashed as UTF-8). The entry's only hashing primitive. */
export function sha256Hex(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes as any).digest("hex");
}

/** The launcher-written generation binding a warm-up session is authenticated against. */
export interface WarmupBindingRecord { schemaVersion: 1; startID: string; manifestSha256: string; sessionID: string }

/** One measured reviewer agent as the staged record states it; `null` variant means the config declares none. */
export interface ReadinessAgentBinding { providerID: string; id: string; variant: string | null; promptSha256: string }

/** One complete staged readiness record (`readiness-staging/<startID>.json`), closed v1 key set. */
export interface ReadinessRecord {
  schemaVersion: 1; startID: string; manifestSha256: string; opencodeVersion: string; configSha256: string;
  plugins: Record<string, string>; agents: Record<string, ReadinessAgentBinding>; deniedBuiltins: string[];
}

/** The three generation fields, supplied from CALLER-VALIDATED values (handoff, launcher env), never from here. */
export interface ReadinessGeneration { startID: string; manifestSha256: string; opencodeVersion: string }

/** The measured body of a staged record: copied from the validated manifest, never re-derived. */
export interface ReadinessBody {
  configSha256: string; plugins: Record<string, string>;
  agents: Record<string, ReadinessAgentBinding>; deniedBuiltins: readonly string[];
}

/**
 * The MEASURED contract a staged record is validated against: the exact plugin relative path set, the six reviewer
 * agent IDs and the exact denied built-in ID set, as the installer and launcher independently bind them. It is an
 * explicit parameter, never a default derived here — the validator has no ambient inventory of its own, so a record can
 * only be accepted against an inventory the caller states.
 */
export interface ReadinessContract {
  plugins: readonly string[];
  agents: readonly string[];
  deniedBuiltins: readonly string[];
}

const WARMUP_BINDING_KEYS: readonly string[] = ["manifestSha256", "schemaVersion", "sessionID", "startID"];
const READINESS_KEYS: readonly string[] = [
  "agents", "configSha256", "deniedBuiltins", "manifestSha256", "opencodeVersion", "plugins", "schemaVersion", "startID",
];
const READINESS_AGENT_KEYS: readonly string[] = ["id", "promptSha256", "providerID", "variant"];
const READINESS_MAX_BYTES = 65536;

/**
 * Structural scan of the raw bytes for every object key at each depth: `JSON.parse` silently keeps only the last of two
 * identical keys, so a duplicate is visible only here. It also flags any key written with a backslash escape and reports
 * the top-level key list. Returns null for text it cannot walk (defensive; it runs after a successful parse).
 *
 * v1 CONTRACT — CANONICAL KEY SPELLING (S2A-4a fix-1, BLOCKER 2): only our own launcher and plugin write these records,
 * and both emit keys through `JSON.stringify`, which never escapes a plain ASCII key. A key carrying a backslash escape
 * is therefore out-of-contract at ANY depth and is refused rather than decoded. With that rule the raw spelling IS the
 * decoded name, so the duplicate comparison is exact instead of comparing two spellings of one name.
 */
function scanJsonObjectKeys(text: string): { topLevel: string[]; duplicate: boolean; escapedKey: boolean } | null {
  const stack: Array<{ object: boolean; keys: Set<string> }> = [];
  const topLevel: string[] = [];
  let duplicate = false;
  let escapedKey = false;
  let expectKey = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"') {
      let end = index + 1;
      let value = "";
      let escaped = false;
      while (end < text.length && text[end] !== '"') {
        if (text[end] === "\\") escaped = true;
        const step = text[end] === "\\" ? 2 : 1;
        value += text.slice(end, end + step);
        end += step;
      }
      if (end >= text.length) return null;
      const top = stack[stack.length - 1];
      if (expectKey && top?.object) {
        if (escaped) escapedKey = true;
        if (top.keys.has(value)) duplicate = true;
        top.keys.add(value);
        if (stack.length === 1) topLevel.push(value);
        expectKey = false;
      }
      index = end;
    } else if (char === "{" || char === "[") {
      stack.push({ object: char === "{", keys: new Set() });
      expectKey = char === "{";
    } else if (char === "}" || char === "]") {
      stack.pop();
      expectKey = false;
    } else if (char === "," && stack.length > 0) {
      expectKey = stack[stack.length - 1]!.object;
    }
  }
  return { topLevel, duplicate, escapedKey };
}

/** Closed key set, with escapes and duplicates refused at EVERY depth: an extra, repeated or re-spelled key is never ignored. */
function closedKeySetRefusal(text: string, expected: readonly string[], what: string): string | null {
  const scan = scanJsonObjectKeys(text);
  if (scan === null) return `${what} cannot be scanned`;
  if (scan.escapedKey) return `${what} carries a key with a backslash escape (v1 keys are canonical spellings)`;
  if (scan.duplicate) return `${what} carries a duplicate key`;
  if (JSON.stringify(scan.topLevel.slice().sort()) !== JSON.stringify(expected.slice().sort())) return `${what} does not carry the exact v1 key set`;
  return null;
}

/**
 * Names that JavaScript treats specially on an object, so a map entry with one of them would either mutate the rebuilt
 * object's prototype or collide with a built-in member. They are refused outright at every map position of a record.
 */
const RESERVED_MAP_KEYS: readonly string[] = ["__proto__", "constructor", "prototype"];

/**
 * EXACT SET equality: every measured member present, no extra, no missing. Order carries no meaning, so both sides are
 * de-duplicated and sorted; membership is exact. An empty measured set is a contract refusal before it reaches here.
 */
function exactSetRefusal(actual: readonly string[], expected: readonly string[], what: string): string | null {
  const left = Array.from(new Set(actual)).sort();
  const right = Array.from(new Set(expected)).sort();
  return JSON.stringify(left) === JSON.stringify(right) ? null : `${what} is not the measured exact set`;
}

/**
 * The measured contract itself must be usable: three nonempty string lists, each free of empties, reserved map keys and
 * duplicates. A malformed contract is a refusal, never an empty allowlist that would accept an empty record.
 */
function contractRefusal(contract: unknown): string | null {
  if (!isRecord(contract)) return "the measured readiness contract is missing";
  for (const field of ["plugins", "agents", "deniedBuiltins"] as const) {
    const members = contract[field];
    if (!Array.isArray(members) || members.length === 0) return `the measured readiness contract ${field} set is empty`;
    for (const member of members) {
      if (typeof member !== "string" || member.length === 0) return `the measured readiness contract ${field} set carries an empty member`;
      if (RESERVED_MAP_KEYS.includes(member)) return `the measured readiness contract ${field} set carries a reserved map key`;
    }
    if (new Set(members).size !== members.length) return `the measured readiness contract ${field} set carries a duplicate`;
  }
  return null;
}

/** A rebuilt map whose own members can never reach an object prototype, whatever key the record used. */
function nullPrototypeMap<V>(entries: ReadonlyArray<readonly [string, V]>): Record<string, V> {
  const out = Object.create(null) as Record<string, V>;
  for (const [key, value] of entries) out[key] = value;
  return out;
}

/**
 * A lowercase hex string of exactly `width` characters (null otherwise), and a nonempty string (null otherwise).
 */
const hexOfWidth = (value: unknown, width: number): string | null =>
  typeof value === "string" && value.length === width && /^[a-f0-9]+$/.test(value) ? value : null;
const nonEmptyString = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);

/**
 * Canonical RELATIVE path: nonempty, not absolute, no backslash, already normalized. Anything else is null rather than
 * normalized, so `../x`, `/x`, `./x` and `a//b` can never be accepted as distinct aliases of one file.
 */
function relativePathForm(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) return null;
  if (posix.isAbsolute(value) || value.includes("\\")) return null;
  if (posix.normalize(value) !== value) return null;
  return value.split("/").some((segment) => segment === "" || segment === "." || segment === "..") ? null : value;
}

/**
 * Parses the launcher's binding record bytes: the typed value or a refusal string, never a default and never a throw.
 * The record is rebuilt field by field, so a prototype or extra key cannot reach the caller.
 */
export function parseWarmupBindingRecord(bytes: unknown): WarmupBindingRecord | string {
  if (typeof bytes !== "string") return "the warm-up binding record bytes are missing";
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes);
  } catch {
    return "the warm-up binding record is not valid JSON";
  }
  if (!isRecord(parsed)) return "the warm-up binding record is not a JSON object";
  const keyRefusal = closedKeySetRefusal(bytes, WARMUP_BINDING_KEYS, "the warm-up binding record");
  if (keyRefusal) return keyRefusal;
  if (parsed.schemaVersion !== 1) return "the warm-up binding record is not schema version 1";
  const startID = hexOfWidth(parsed.startID, 32);
  const manifestSha256 = hexOfWidth(parsed.manifestSha256, 64);
  const sessionID = typeof parsed.sessionID === "string" && SESSION_ID_RE.test(parsed.sessionID) ? parsed.sessionID : null;
  if (startID === null) return "the warm-up binding start ID is not 32 lowercase hex";
  if (manifestSha256 === null) return "the warm-up binding manifest digest is not 64 lowercase hex";
  if (sessionID === null) return "the warm-up binding session ID is not 1-64 [A-Za-z0-9_-] characters";
  return { schemaVersion: 1, startID, manifestSha256, sessionID };
}

/**
 * Validates a staged readiness record given either its BYTES or an already-parsed object, against the MEASURED contract
 * (`contract`). Both forms are serialized and re-parsed, so the duplicate-key scan and the 64 KiB BYTE cap apply
 * identically — an object can never smuggle a field the bytes could not express.
 *
 * Inventory (S2A-4a fix-1, BLOCKER 1): the three measured inventories are compared for EXACT SET equality against the
 * contract — every member present, none missing, none extra — and that comparison happens BEFORE the record is rebuilt.
 * An empty map or an empty denied set therefore refuses, and an unmeasured plugin path, agent row or built-in ID never
 * passes just because it happens to be well formed. Reserved map keys (`__proto__`, `constructor`, `prototype`) are
 * refusals at every map position, and the rebuilt maps have a null prototype so no supplied key can reach one.
 */
export function validateReadinessRecord(value: unknown, contract: ReadinessContract): ReadinessRecord | string {
  const contractFailure = contractRefusal(contract);
  if (contractFailure) return contractFailure;
  let text: string | undefined;
  if (typeof value === "string") text = value;
  else {
    try {
      text = JSON.stringify(value);
    } catch {
      return "the staged readiness record cannot be serialized";
    }
  }
  if (typeof text !== "string" || text.length === 0) return "the staged readiness record bytes are missing";
  if (Buffer.byteLength(text, "utf8") > READINESS_MAX_BYTES) return "the staged readiness record exceeds 64 KiB";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "the staged readiness record is not valid JSON";
  }
  if (!isRecord(parsed)) return "the staged readiness record is not a JSON object";
  const keyRefusal = closedKeySetRefusal(text, READINESS_KEYS, "the staged readiness record");
  if (keyRefusal) return keyRefusal;
  if (parsed.schemaVersion !== 1) return "the staged readiness record is not schema version 1";
  const startID = hexOfWidth(parsed.startID, 32);
  const manifestSha256 = hexOfWidth(parsed.manifestSha256, 64);
  const configSha256 = hexOfWidth(parsed.configSha256, 64);
  const opencodeVersion = nonEmptyString(parsed.opencodeVersion);
  if (startID === null) return "the staged readiness start ID is not 32 lowercase hex";
  if (manifestSha256 === null) return "the staged readiness manifest digest is not 64 lowercase hex";
  if (configSha256 === null) return "the staged readiness config digest is not 64 lowercase hex";
  if (opencodeVersion === null) return "the staged readiness OpenCode version is empty";
  if (!isRecord(parsed.plugins)) return "the staged readiness plugin map is not an object";
  const pluginPairs: Array<readonly [string, string]> = [];
  for (const [path, digest] of Object.entries(parsed.plugins)) {
    if (RESERVED_MAP_KEYS.includes(path)) return "a staged readiness plugin key is a reserved map key";
    const canonical = relativePathForm(path);
    if (canonical === null) return "a staged readiness plugin path is not an exact relative path";
    const sha = hexOfWidth(digest, 64);
    if (sha === null) return "a staged readiness plugin digest is not 64 lowercase hex";
    pluginPairs.push([canonical, sha]);
  }
  if (!isRecord(parsed.agents)) return "the staged readiness agent map is not an object";
  const agentPairs: Array<readonly [string, ReadinessAgentBinding]> = [];
  for (const [agent, raw] of Object.entries(parsed.agents)) {
    // The agent key is an exact configured reviewer ID, never a wildcard, a reserved map key or an unknown row.
    if (RESERVED_MAP_KEYS.includes(agent)) return "a staged readiness agent key is a reserved map key";
    if (!REVIEWER_REQUIRED_AGENTS.includes(agent)) return "a staged readiness agent key is not a reviewer identity";
    if (!isRecord(raw)) return "a staged readiness agent entry is not an object";
    const entryKeys = Object.keys(raw).sort();
    if (JSON.stringify(entryKeys) !== JSON.stringify(READINESS_AGENT_KEYS.slice().sort())) {
      return "a staged readiness agent entry is not the exact v1 set";
    }
    const providerID = nonEmptyString(raw.providerID);
    const id = nonEmptyString(raw.id);
    const promptSha256 = hexOfWidth(raw.promptSha256, 64);
    const variant = raw.variant;
    if (providerID === null) return "a staged readiness agent provider is empty";
    if (id === null) return "a staged readiness agent model id is empty";
    // Absence has exactly ONE encoding: `null`. A missing key and an explicit "" are both refusals.
    if (!(variant === null || (typeof variant === "string" && variant.length > 0))) return "a staged readiness agent variant is neither null nor a nonempty string";
    if (promptSha256 === null) return "a staged readiness agent prompt digest is not 64 lowercase hex";
    agentPairs.push([agent, { providerID, id, variant, promptSha256 }]);
  }
  if (!Array.isArray(parsed.deniedBuiltins)) return "the staged readiness built-in set is not an array";
  const builtinNames: string[] = [];
  for (const name of parsed.deniedBuiltins) {
    const builtin = nonEmptyString(name);
    if (builtin === null) return "a staged readiness built-in name is empty";
    if (RESERVED_MAP_KEYS.includes(builtin)) return "a staged readiness built-in name is a reserved map key";
    if (builtinNames.includes(builtin)) return "the staged readiness built-in set carries a duplicate";
    builtinNames.push(builtin);
  }
  // BLOCKER 1: the closed v1 inventory is an EXACT SET equality against the measured contract, checked before any of it
  // is rebuilt into the returned record. A missing member and an extra member are the same refusal.
  const pluginRefusal = exactSetRefusal(pluginPairs.map(([path]) => path), contract.plugins, "the staged readiness plugin set");
  if (pluginRefusal) return pluginRefusal;
  const agentRefusal = exactSetRefusal(agentPairs.map(([agent]) => agent), contract.agents, "the staged readiness agent set");
  if (agentRefusal) return agentRefusal;
  const builtinRefusal = exactSetRefusal(builtinNames, contract.deniedBuiltins, "the staged readiness built-in set");
  if (builtinRefusal) return builtinRefusal;
  return {
    schemaVersion: 1, startID, manifestSha256, opencodeVersion, configSha256,
    plugins: nullPrototypeMap(pluginPairs),
    agents: nullPrototypeMap(agentPairs),
    deniedBuiltins: builtinNames,
  };
}
/**
 * Builds one staged readiness record from the three CALLER-VALIDATED generation fields and the measured body, then
 * validates it THROUGH the same contract check the validator applies — so the builder cannot produce a record the
 * validator would refuse. The builder never reads `process.env`, so no ambient variable can supply a generation field.
 */
export function buildReadinessRecord(
  generation: ReadinessGeneration,
  body: ReadinessBody,
  contract: ReadinessContract,
): ReadinessRecord | string {
  return validateReadinessRecord({
    schemaVersion: 1,
    startID: generation.startID,
    manifestSha256: generation.manifestSha256,
    opencodeVersion: generation.opencodeVersion,
    configSha256: body.configSha256,
    plugins: body.plugins,
    agents: body.agents,
    deniedBuiltins: body.deniedBuiltins,
  }, contract);
}

/** The configured warm-up agent and ITS measured binding. `promptSha256` is declarative: no event carries it. */
export interface WarmupIdentityExpectation {
  agent: string;
  binding: { providerID: string; id: string; variant: string | null; promptSha256?: string };
}

/**
 * Exact warm-up identity: the event's agent MUST equal the configured agent AND its effective model must equal THAT
 * agent's measured binding — never "the binding of whichever agent the event names", or another of the six would
 * qualify. An absent event variant is `null` and never matches a nonempty expected variant; malformed input is false.
 */
export function matchesWarmupIdentity(event: unknown, expected: unknown): boolean {
  if (!isRecord(event) || !isRecord(expected)) return false;
  if (typeof expected.agent !== "string") return false;
  const binding = expected.binding;
  if (!isRecord(binding)) return false;
  const { providerID, id, variant } = binding;
  if (typeof providerID !== "string" || typeof id !== "string") return false;
  if (!(variant === null || typeof variant === "string")) return false;
  if (event.agent !== expected.agent) return false;
  const actual = parseEffectiveModel(event.model);
  if (!actual) return false;
  return actual.providerID === providerID && actual.model === id && variantMatches(actual.variant, variant);
}

// ── S2A-4b: the measured contract, extracted from a VALIDATED manifest copy ─────────────────────────────────────────

/** The validated part of a control manifest the staged record's body is copied from. */
export interface MeasuredManifest {
  binary?: unknown;
  configSha256?: unknown;
  plugins?: unknown;
  agents?: unknown;
  deniedBuiltins?: unknown;
}

/**
 * The measured body plus the measured version, extracted from a VALIDATED control manifest — never re-derived from a
 * second source and never read from the ambient environment. Refuses (returns a string) a manifest whose binary version,
 * config digest, plugin map, agent bindings or denied built-in set is not exactly the measured contract:
 *
 *  - `binary.version` is a nonempty string (the entry compares it with `OPENCODE_V2_REVIEWER_VERSION`);
 *  - `configSha256` is 64 lowercase hex;
 *  - `plugins` is a nonempty map of canonical relative paths to 64-lowercase-hex digests, and its key set is exactly the
 *    two pinned plugin relative paths (a manifest naming any other closure is refused);
 *  - `agents` carries EXACTLY the six reviewer IDs, each with providerID/id nonempty, a `null` or nonempty variant and a
 *    64-lowercase-hex promptSha256;
 *  - `deniedBuiltins` is exactly `PINNED_DENIED_BUILTINS`, without duplicates.
 *
 * Pure: no I/O, no environment, no clock. The returned maps are normal objects rebuilt from measured fields, so no
 * supplied key can reach a prototype.
 */
export function measuredReadinessBody(manifest: unknown): { body: ReadinessBody; opencodeVersion: string; contract: ReadinessContract } | string {
  if (!isRecord(manifest)) return "the control manifest is not a JSON object";
  const binary = manifest.binary;
  if (!isRecord(binary)) return "the control manifest carries no measured binary";
  const opencodeVersion = nonEmptyString(binary.version);
  if (opencodeVersion === null) return "the control manifest carries no measured binary version";
  const configSha256 = hexOfWidth(manifest.configSha256, 64);
  if (configSha256 === null) return "the control manifest config digest is not 64 lowercase hex";

  const plugins = manifest.plugins;
  if (!isRecord(plugins)) return "the control manifest carries no plugin map";
  const pluginEntries: Array<readonly [string, string]> = [];
  for (const [path, digest] of Object.entries(plugins)) {
    if (RESERVED_MAP_KEYS.includes(path)) return "a control manifest plugin key is a reserved map key";
    const canonical = relativePathForm(path);
    if (canonical === null) return "a control manifest plugin path is not an exact relative path";
    const sha = hexOfWidth(digest, 64);
    if (sha === null) return "a control manifest plugin digest is not 64 lowercase hex";
    pluginEntries.push([canonical, sha]);
  }
  const pinnedPlugins = ["reviewer-server-isolation.ts", "lib/reviewer-isolation-policy.ts"];
  const pluginSetRefusal = exactSetRefusal(pluginEntries.map(([path]) => path), pinnedPlugins, "the control manifest plugin set");
  if (pluginSetRefusal) return pluginSetRefusal;

  const agents = manifest.agents;
  if (!isRecord(agents)) return "the control manifest carries no agent map";
  const agentEntries: Array<readonly [string, ReadinessAgentBinding]> = [];
  for (const [agent, raw] of Object.entries(agents)) {
    if (RESERVED_MAP_KEYS.includes(agent)) return "a control manifest agent key is a reserved map key";
    if (!REVIEWER_REQUIRED_AGENTS.includes(agent)) return "a control manifest agent key is not a reviewer identity";
    if (!isRecord(raw)) return "a control manifest agent entry is not an object";
    const providerID = nonEmptyString(raw.providerID);
    const id = nonEmptyString(raw.id);
    const variant = raw.variant;
    const promptSha256 = hexOfWidth(raw.promptSha256, 64);
    if (providerID === null) return "a control manifest agent provider is empty";
    if (id === null) return "a control manifest agent model id is empty";
    if (!(variant === null || (typeof variant === "string" && variant.length > 0))) return "a control manifest agent variant is neither null nor a nonempty string";
    if (promptSha256 === null) return "a control manifest agent prompt digest is not 64 lowercase hex";
    agentEntries.push([agent, { providerID, id, variant, promptSha256 }]);
  }
  const agentSetRefusal = exactSetRefusal(agentEntries.map(([agent]) => agent), REVIEWER_REQUIRED_AGENTS, "the control manifest agent set");
  if (agentSetRefusal) return agentSetRefusal;

  const denied = manifest.deniedBuiltins;
  if (!Array.isArray(denied)) return "the control manifest built-in set is not an array";
  const builtinNames: string[] = [];
  for (const name of denied) {
    const builtin = nonEmptyString(name);
    if (builtin === null) return "a control manifest built-in name is empty";
    if (RESERVED_MAP_KEYS.includes(builtin)) return "a control manifest built-in name is a reserved map key";
    if (builtinNames.includes(builtin)) return "the control manifest built-in set carries a duplicate";
    builtinNames.push(builtin);
  }
  const builtinRefusal = exactSetRefusal(builtinNames, PINNED_DENIED_BUILTINS, "the control manifest built-in set");
  if (builtinRefusal) return builtinRefusal;

  return {
    opencodeVersion,
    body: {
      configSha256,
      plugins: nullPrototypeMap(pluginEntries),
      agents: nullPrototypeMap(agentEntries),
      deniedBuiltins: builtinNames,
    },
    // The contract BLOCKER 1's exact-set comparison runs against: the same measured sets this function just proved.
    contract: {
      plugins: pluginEntries.map(([path]) => path),
      agents: agentEntries.map(([agent]) => agent),
      deniedBuiltins: builtinNames.slice(),
    },
  };
}
