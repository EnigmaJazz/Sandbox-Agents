import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * V5 (docs/upgrades/opencode-v2.md): the V2 config fragments under opencode/plugins-v2/config-fragments/.
 *
 * The security-relevant difference from V1, proved live on OpenCode V2 2.2.0 (opencode-v2-probe, FINDINGS-2):
 * a plugin tool with NO permission rule is silently allowed (the base rule is `* * allow`), whereas V1 asked by
 * default. So every tool must have an explicit rule, and every tool that asks for approval in code must be `ask`.
 */
const ROOT = resolve(import.meta.dir, "../..");
const V1_DIR = resolve(ROOT, "opencode/config-fragments");
const V2_DIR = resolve(ROOT, "opencode/plugins-v2/config-fragments");
const LIB_DIR = resolve(ROOT, "opencode/plugins/lib");

/** Whole-line `//` comments only (the fragments keep comments on their own lines). */
function parseJsoncText(text: string): any {
  return JSON.parse(text.split("\n").filter((line) => !line.trimStart().startsWith("//")).join("\n"));
}
function parseJsonc(path: string): any {
  return parseJsoncText(readFileSync(path, "utf8"));
}

/** Static scan of the host-neutral tool table: tool name -> does its block ask for approval. */
function scanTools(): Map<string, boolean> {
  const tools = new Map<string, boolean>();
  for (const file of readdirSync(LIB_DIR).filter((f) => /^tool-specs-.*\.ts$/.test(f))) {
    const parts = readFileSync(resolve(LIB_DIR, file), "utf8").split(/\n {2}([a-z_]+): defineTool\(\{/);
    for (let i = 1; i < parts.length; i += 2) tools.set(parts[i]!, /ask\(/.test(parts[i + 1]!));
  }
  return tools;
}

const tools = scanTools();
const v1 = parseJsonc(resolve(V1_DIR, "sandbox-permissions.jsonc")).permission as Record<string, unknown>;
const v2 = parseJsonc(resolve(V2_DIR, "sandbox-permissions.jsonc")).permission as Record<string, unknown>;

describe("tool table scan (positive control: the checks below are not vacuous)", () => {
  test("finds the 60 tools and the 26 that ask for approval", () => {
    expect(tools.size).toBe(60);
    expect([...tools.values()].filter(Boolean).length).toBe(26);
  });
  test("the V1 fragment is known to lack rules for three asking tools", () => {
    const missing = [...tools.keys()].filter((name) => !(name in v1));
    expect(missing.sort()).toEqual(["host_git_clear_commit_intent", "sandbox_copy_in", "sandbox_copy_out"]);
  });
});

describe("V2 permission fragment", () => {
  test("every tool has an explicit rule (no rule means silently allowed on V2)", () => {
    const missing = [...tools.keys()].filter((name) => !(name in v2));
    expect(missing).toEqual([]);
  });

  test("the git read tools are allow in both fragments", () => {
    for (const name of ["host_git_head", "host_git_read"]) {
      expect(v1[name]).toBe("allow");
      expect(v2[name]).toBe("allow");
    }
    expect(tools.get("host_git_read")).toBe(tools.get("host_git_head"));
  });

  test("the service log tool is allow in both fragments and does not ask", () => {
    expect(v1.host_service_logs).toBe("allow");
    expect(v2.host_service_logs).toBe("allow");
    expect(tools.get("host_service_logs")).toBe(false);
  });

  test("the git branch tool is ask in both fragments", () => {
    expect(v1.host_git_branch).toBe("ask");
    expect(v2.host_git_branch).toBe("ask");
  });

  test("host_codex_review is denied in both fragments and asks in code", () => {
    expect(v1.host_codex_review).toBe("deny");
    expect(v2.host_codex_review).toBe("deny");
    expect(tools.get("host_codex_review")).toBe(true);
  });

  test("the chain tools are denied in both fragments and ask nothing in code", () => {
    for (const name of ["host_chain_create", "host_chain_attach", "host_chain_status"]) {
      expect([name, v1[name], v2[name], tools.get(name)]).toEqual([name, "deny", "deny", false]);
    }
  });

  test("every tool that asks for approval in code is `ask` or `deny`", () => {
    const wrong = [...tools].filter(([name, asks]) => asks && !["ask", "deny"].includes(String(v2[name]))).map(([n]) => n);
    expect(wrong).toEqual([]);
  });

  test("shared tool rules match V1 exactly, except the three V1 left to the old default", () => {
    const added = new Set(["host_git_clear_commit_intent", "sandbox_copy_in", "sandbox_copy_out"]);
    for (const [name, effect] of Object.entries(v1)) {
      if (!/^(sandbox|host)_/.test(name)) continue;
      expect([name, v2[name]]).toEqual([name, effect]);
    }
    for (const name of added) expect(v2[name]).toBe("ask");
  });

  test("the retired SDD tools stay denied", () => {
    const retired = Object.keys(v1).filter((name) => /^host_sdd_/.test(name));
    expect(retired.length).toBeGreaterThan(0);
    for (const name of retired) expect(v2[name]).toBe("deny");
  });

  test("host shell and file mutation are denied under V2's native names", () => {
    expect(v2.shell).toBe("deny");
    expect(v2.edit).toBe("deny");
  });

  test("secret reads are denied through a pattern map (the V1 allow/deny object form is invalid config)", () => {
    const read = v2.read as Record<string, string>;
    expect(typeof read).toBe("object");
    expect(Object.values(read).every((effect) => effect === "deny")).toBe(true);
    // Q178 S4-1a-1: V2 adds exactly the relay-owner state denies (lease and fence), which V1 has no use for.
    const v2OnlyDenies = [
      "**/.local/share/opencode-v2/state/q178-relay-owner",
      "**/.local/share/opencode-v2/state/q178-relay-owner/**",
    ];
    const v1Denies = ((v1.read as any).deny as string[]).slice();
    expect(Object.keys(read).sort()).toEqual([...v1Denies, ...v2OnlyDenies].sort());
  });

  test("it does not carry V1-only keys that V2 would have to translate", () => {
    for (const key of ["bash", "write", "apply_patch"]) expect(key in v2).toBe(false);
  });
});

describe("V2 role agents fragment", () => {
  const v1Roles = parseJsonc(resolve(V1_DIR, "role-agents.jsonc"));
  const v2Roles = parseJsonc(resolve(V2_DIR, "role-agents.jsonc"));

  test("declares the same agents, models and tool allowlists as V1", () => {
    expect(v2Roles.roleModels).toEqual(v1Roles.roleModels);
    expect(v2Roles.agent).toEqual(v1Roles.agent);
  });

  test("agents stay hidden subagents that cannot spawn subagents, and the allowlist denies everything else", () => {
    for (const [name, agent] of Object.entries<any>(v2Roles.agent)) {
      expect([name, agent.hidden, agent.mode]).toEqual([name, true, "subagent"]);
      expect(agent.tools["*"]).toBe(false);
      expect(agent.permission.task).toEqual({ "*": "deny" });
    }
  });

  test("only the worker holds mutation tools", () => {
    const mutating = ["sandbox_write", "sandbox_edit", "sandbox_apply_patch", "sandbox_bash", "sandbox_apply"];
    expect(mutating.some((t) => v2Roles.agent.researcher.tools[t])).toBe(false);
    expect(mutating.every((t) => v2Roles.agent.worker.tools[t])).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Q173-C: the owner START rule must be `ask` EFFECTIVELY, not just textually.
//
// This is a STATIC model of the V2 rule set, not runtime proof. V2 combines an
// ordered base policy (`* * allow`), global rules, and agent rules appended
// last; later rules win and a tool with no matching rule is silently allowed
// (`docs/opencode-v2-discovery.md:27-32`, `docs/opencode-v2-discovery.md:29`).
// `--auto` answers an `ask` without an owner, so it is a control in this model,
// never owner evidence. The real host fixture (`v2-host.test.ts`) is the only
// runtime evidence; this file is the static regression that refuses a config
// that would bypass the prompt before runtime.
//
// The three staged fragments are read in the install order declared by
// `scripts/secure-launcher-v2.conf` (`V2_FRAGMENT_FILES`). Mutations are made
// on temporary in-memory copies; no live config file is written.
// ---------------------------------------------------------------------------
type Effect = "allow" | "deny" | "ask";
interface PermissionRule { action: string; resource: string; effect: Effect }
interface Request { action: string; resource: string }
const START_REQUEST: Request = { action: "host_review_start", resource: "*" };
const STAGED_FILES = ["sandbox-permissions.jsonc", "role-agents.jsonc", "reviewer-relay-agents.jsonc"] as const;
const V1_ACTION_NAMES: Record<string, string> = { bash: "shell", write: "edit", apply_patch: "edit", task: "subagent" };
const normaliseAction = (action: string): string => V1_ACTION_NAMES[action] ?? action;

/** Convert a V1-style permission map (accepted by V2) into ordered rules. */
function mapRules(map: Record<string, unknown>): PermissionRule[] {
  const rules: PermissionRule[] = [];
  for (const [rawName, value] of Object.entries(map)) {
    const action = normaliseAction(rawName);
    if (typeof value === "string") {
      rules.push({ action, resource: "*", effect: value as Effect });
      continue;
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.every(([key]) => key === "allow" || key === "deny")) {
      for (const pattern of ((value as { deny?: unknown[] }).deny ?? [])) rules.push({ action, resource: String(pattern), effect: "deny" });
      for (const pattern of ((value as { allow?: unknown[] }).allow ?? [])) rules.push({ action, resource: String(pattern), effect: "allow" });
      continue;
    }
    for (const [pattern, effect] of entries) rules.push({ action, resource: pattern, effect: effect as Effect });
  }
  return rules;
}

/** V2 turns an agent's `tools` map into rules (`false` -> deny, `true` -> allow), appended last. */
function agentRules(agent: any): PermissionRule[] {
  if (!agent) return [];
  const rules: PermissionRule[] = [];
  for (const [tool, allowed] of Object.entries(agent.tools ?? {})) {
    rules.push({ action: normaliseAction(tool), resource: "*", effect: allowed ? "allow" : "deny" });
  }
  rules.push(...mapRules(agent.permission ?? {}));
  if (Array.isArray(agent.permissions)) rules.push(...(agent.permissions as PermissionRule[]));
  return rules;
}

/** Whole-value wildcard match (`*` zero or more characters including `/`, `?` exactly one). */
function patternMatches(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`).test(value);
}

/**
 * Derive the effective effect for one request. `auto` models `--auto`: it only
 * converts a config `ask` into an allow; `autoAnswered` records that no owner
 * answered, so that path must never be cited as consent evidence.
 */
function effective(rules: PermissionRule[], request: Request, options: { auto?: boolean } = {}): { effect: Effect; autoAnswered: boolean } {
  let effect: Effect = "allow"; // base `* * allow`; no later match keeps the silent allow
  for (const rule of rules) {
    if (rule.action !== "*" && rule.action !== request.action) continue;
    if (!patternMatches(rule.resource, request.resource)) continue;
    effect = rule.effect;
  }
  const autoAnswered = effect === "ask" && options.auto === true;
  return { effect: autoAnswered ? "allow" : effect, autoAnswered };
}

function documentRules(doc: any): PermissionRule[] {
  if (doc === undefined || doc === null || typeof doc !== "object") return [];
  const rules = doc.permission ? mapRules(doc.permission) : [];
  // Native V2 rules are appended after the accepted V1 map: the conservative
  // "later wins" order for a config that carries both.
  if (Array.isArray(doc.permissions)) rules.push(...(doc.permissions as PermissionRule[]));
  return rules;
}

/**
 * Q173-C: ONE predicate answers the only question that matters — does this
 * staged ruleset effectively allow `host_review_start` in ANY scope? Scopes are
 * the global config plus every agent declared in EVERY staged fragment, not just
 * `gentle-orchestrator`. The accepted precedence, later wins, is:
 *
 *   base `* * allow`
 *   -> each fragment's global `permission` map and `permissions` array, in
 *      install order (`scripts/secure-launcher-v2.conf` V2_FRAGMENT_FILES)
 *   -> an agent's `tools` map
 *   -> that agent's `permission` map
 *   -> that agent's native `permissions` array
 *
 * A missing rule keeps the silent base allow, so a deletion is an allow too.
 * This predicate is used by the positive control and by every mutation; a
 * mutation the model fails to see returns false and fails the suite.
 */
function globalRules(docs: Record<string, any>): PermissionRule[] {
  const rules: PermissionRule[] = [];
  for (const name of STAGED_FILES) rules.push(...documentRules(docs[name]));
  return rules;
}

function agentNames(docs: Record<string, any>): string[] {
  const names = new Set<string>();
  for (const name of STAGED_FILES) {
    for (const agent of Object.keys(docs[name]?.agent ?? {})) names.add(agent);
  }
  return [...names].sort();
}

/** Effective rules for one scope: the global rules, then that agent's rules. */
function scopeRules(docs: Record<string, any>, agent?: string): PermissionRule[] {
  const rules = globalRules(docs);
  if (agent !== undefined) {
    for (const name of STAGED_FILES) {
      const entry = docs[name]?.agent?.[agent];
      if (entry !== undefined) rules.push(...agentRules(entry));
    }
  }
  return rules;
}

interface ScopeEffect { scope: string; effect: Effect }

/** Every scope the host evaluates, with its effective `host_review_start` effect. */
function scopeEffects(docs: Record<string, any>): ScopeEffect[] {
  const one = (scope: string, agent?: string): ScopeEffect => ({
    scope,
    effect: effective(scopeRules(docs, agent), START_REQUEST, { auto: false }).effect,
  });
  return [one("global"), ...agentNames(docs).map((agent) => one(`agent:${agent}`, agent))];
}

/** THE rejecting predicate: true when any scope effectively allows the START. */
function effectivelyAllowsHostReviewStart(docs: Record<string, any>): boolean {
  return scopeEffects(docs).some((entry) => entry.effect === "allow");
}

function realDocs(): Record<string, any> {
  return Object.fromEntries(STAGED_FILES.map((name) => [name, parseJsonc(resolve(V2_DIR, name))]));
}

/**
 * S3 ordering shape: the static model evaluates the three fragments in the order
 * the launcher declares (`V2_FRAGMENT_FILES`). If that order changes, the model
 * must not silently keep its own hardcoded order and still claim the same proof.
 */
describe("Q173-C staged install order (static)", () => {
  test("the model reads the fragments in the launcher's declared order", () => {
    const conf = readFileSync(resolve(ROOT, "scripts/secure-launcher-v2.conf"), "utf8");
    const block = conf.match(/V2_FRAGMENT_FILES=\(([\s\S]*?)\n\)/);
    expect(block).not.toBeNull();
    const declared = [...block![1]!.matchAll(/"([^"]+)"/g)].map((match) => match[1]!.split("/").pop()!);
    expect(declared).toEqual([...STAGED_FILES]);
  });
});

describe("Q173-C owner START effective rule (static model; runtime proof lives in v2-host)", () => {
  const scratch = mkdtempSync(join(tmpdir(), "q173-config-"));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  test("both fragments put host_review_start at exactly ask", () => {
    expect(v1.host_review_start).toBe("ask");
    expect(v2.host_review_start).toBe("ask");
  });

  test("positive control (not vacuous): unmutated staged data asks globally and allows in no scope", () => {
    const live = realDocs();
    const before = STAGED_FILES.map((name) => readFileSync(resolve(V2_DIR, name), "utf8"));
    const copies = Object.fromEntries(STAGED_FILES.map((name, i) => {
      writeFileSync(join(scratch, name), before[i]!);
      return [name, readFileSync(join(scratch, name), "utf8")];
    }));
    expect(parseJsoncText(copies["sandbox-permissions.jsonc"]!)).toEqual(live["sandbox-permissions.jsonc"]);
    // The global scope asks; every declared agent is enumerated too (2 role
    // agents + 6 relay agents), and none of them resolves to allow.
    const effects = scopeEffects(live);
    expect(effects.find((entry) => entry.scope === "global")!.effect).toBe("ask");
    expect(agentNames(live).length).toBe(8);
    expect(effects.length).toBe(1 + agentNames(live).length);
    expect(effects.filter((entry) => entry.effect === "allow")).toEqual([]);
    expect(effectivelyAllowsHostReviewStart(live)).toBe(false);
    // The copies were data only: the repository files did not move.
    expect(STAGED_FILES.map((name) => readFileSync(resolve(V2_DIR, name), "utf8"))).toEqual(before);
  });

  test("--auto is a control, not owner evidence: it answers the config ask with no owner", () => {
    const rules = scopeRules(realDocs());
    const manual = effective(rules, START_REQUEST, { auto: false });
    const auto = effective(rules, START_REQUEST, { auto: true });
    expect(manual).toEqual({ effect: "ask", autoAnswered: false });
    expect(auto).toEqual({ effect: "allow", autoAnswered: true });
    expect(auto.autoAnswered).toBe(true); // no owner answer exists on this path
  });

  const mutations: Array<[string, (docs: Record<string, any>) => void]> = [
    ["allow value", (docs) => { docs["sandbox-permissions.jsonc"].permission.host_review_start = "allow"; }],
    ["deletion (missing rule -> silent allow)", (docs) => { delete docs["sandbox-permissions.jsonc"].permission.host_review_start; }],
    ["later same-scope allow", (docs) => { docs["sandbox-permissions.jsonc"].permissions = [{ action: "host_review_start", resource: "*", effect: "allow" }]; }],
    ["wildcard allow", (docs) => { docs["sandbox-permissions.jsonc"].permissions = [{ action: "*", resource: "*", effect: "allow" }]; }],
    ["per-agent allow (orchestrator permissions array)", (docs) => { docs["role-agents.jsonc"].agent["gentle-orchestrator"] = { permissions: [{ action: "host_review_start", resource: "*", effect: "allow" }] }; }],
    ["per-resource allow", (docs) => { docs["sandbox-permissions.jsonc"].permissions = [{ action: "host_review_start", resource: "**", effect: "allow" }]; }],
    ["witness: non-orchestrator worker permissions array", (docs) => { docs["role-agents.jsonc"].agent.worker.permissions = [{ action: "host_review_start", resource: "*", effect: "allow" }]; }],
    ["non-orchestrator worker permission map", (docs) => { docs["role-agents.jsonc"].agent.worker.permission.host_review_start = "allow"; }],
    ["non-orchestrator worker tools map", (docs) => { docs["role-agents.jsonc"].agent.worker.tools.host_review_start = true; }],
    ["global permissions array in a later fragment", (docs) => { docs["reviewer-relay-agents.jsonc"].permissions = [{ action: "host_review_start", resource: "*", effect: "allow" }]; }],
    ["global permission map in a later fragment", (docs) => { docs["role-agents.jsonc"].permission = { host_review_start: "allow" }; }],
    ["reviewer agent wildcard permission", (docs) => { docs["reviewer-relay-agents.jsonc"].agent["asi-review-risk"].permission["*"] = "allow"; }],
  ];
  for (const [name, mutate] of mutations) {
    test(`mutation is caught by the one predicate: ${name}`, () => {
      const docs = realDocs();
      mutate(docs);
      // An escaping mutation leaves the predicate false and fails this test.
      expect(effectivelyAllowsHostReviewStart(docs)).toBe(true);
    });
  }
});
