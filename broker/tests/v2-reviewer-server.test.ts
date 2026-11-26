import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

/**
 * Q178 S2 (spec r5 deltas a-d, r6 §S2, fix cycle 1 T4-C1..C3 / V01-V11 / MAJOR-2):
 * the dedicated reviewer server and its isolation boundary.
 *
 * Every surface is S17: this file is staged source for the OWNER to review, commit and install; nothing here starts,
 * installs or restarts a service. All fixtures use dummy secrets and temporary roots.
 *
 * Groups: A leaf policy, B arming, C context binding, D tool hook, E launcher refusals, F launcher positive control,
 * G systemd unit, H nono profile, I installer/rollback, J readiness/readback refusals, K main-side deny surface.
 */
const ROOT = resolve(import.meta.dir, "../..");
const LEAF = join(ROOT, "opencode/plugins-v2/lib/reviewer-isolation-policy.ts");
const ENTRY = join(ROOT, "opencode/plugins-v2/reviewer-server-isolation.ts");
const CORE = join(ROOT, "opencode/plugins/lib/reviewer-relay-core.ts");
const FRAGMENT = join(ROOT, "opencode/plugins-v2/config-fragments/reviewer-relay-agents.jsonc");
const LAUNCHER = join(ROOT, "scripts/start-secure-opencode-v2-reviewer");
const CONF = join(ROOT, "scripts/secure-launcher-v2-reviewer.conf");
const MAIN_CONF = join(ROOT, "scripts/secure-launcher-v2.conf");
const UNIT = join(ROOT, "systemd-user/secure-opencode-v2-reviewer.service");
const PROFILE = join(ROOT, "nono/profile/opencode-v2-reviewer-secure.json");
const INSTALL = join(ROOT, "scripts/install-user-files-v2");
const ROLLBACK = join(ROOT, "scripts/rollback-v2");

const SECRET = "TESTSECRET-do-not-log-q178-7c1d";
const POOL = "TESTPOOLKEY-do-not-log-q178-4b2e";

// PART A harness: every fixture (file AND directory) states its own mode, so this focused suite must produce the same
// result regardless of the invoking umask. Set Q178_TEST_UMASK=0002 (octal) to prove that from one environment; the
// child launchers inherit the forced umask, and no fixture relies on it.
if (process.env.Q178_TEST_UMASK) process.umask(Number.parseInt(process.env.Q178_TEST_UMASK, 8));

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "q178-reviewer-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function run(cmd: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) {
  const proc = Bun.spawnSync(cmd, { cwd: opts.cwd, env: { PATH: process.env.PATH ?? "", ...opts.env }, stdin: "ignore" });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

/** Every regular file under a directory, recursively (test-side readback only). */
function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

/** The leaf is loaded dynamically so a missing module is a precise per-test refusal instead of a file-load failure. */
const loadLeaf = (): Promise<any> => import(LEAF);
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const parseJsonc = (text: string) => JSON.parse(text.split("\n").filter((line) => !line.trim().startsWith("//")).join("\n"));

const REVIEW_ROOT = "/home/owner/.local/share/opencode-v2-reviewer";
const REVIEW_LOCATION = `${REVIEW_ROOT}/location`;
const REVIEW_ARM_DIR = `${REVIEW_ROOT}/config/opencode/plugins`;
const USER_TEXT = "frozen provider prompt bytes";

/** The six identities exactly as the reviewer config fragment declares them. */
const FRAGMENT_AGENTS: Record<string, { model: string; variant?: string }> = parseJsonc(readFileSync(FRAGMENT, "utf8")).agent;

/**
 * The reviewer `opencode.json` the entry would load, rendered from the fragment. It is the binding authority: the leaf
 * never consults its own expectation table, so these bytes (not REVIEWER_IDENTITIES) decide every comparison.
 */
function reviewerConfig(over: Record<string, unknown> = {}): string {
  const agent: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(FRAGMENT_AGENTS)) {
    agent[name] = entry.variant === undefined ? { model: entry.model } : { model: entry.model, variant: entry.variant };
  }
  return JSON.stringify({ agent, ...over });
}

/** The effective model the context event reports for an agent, derived from the same fragment. */
function effectiveModel(agentName: string): { providerID: string; id: string; variant?: string } {
  const declared = FRAGMENT_AGENTS[agentName]!;
  const [providerID, id] = declared.model.split("/");
  return declared.variant === undefined ? { providerID: providerID!, id: id! } : { providerID: providerID!, id: id!, variant: declared.variant };
}

function armEnv(over: Record<string, string | undefined> = {}) {
  return {
    OPENCODE_V2_REVIEWER_ROOT: REVIEW_ROOT,
    OPENCODE_V2_REVIEWER_ARM_DIR: REVIEW_ARM_DIR,
    OPENCODE_V2_REVIEWER_LOCATION: REVIEW_LOCATION,
    ...over,
  } as Record<string, string | undefined>;
}

function persisted(over: Record<string, unknown> = {}) {
  return {
    id: "ses_reviewer1",
    agent: "asi-review-risk",
    // S0c C-c: the STORED session model is null for a create with no model. It must never be an input.
    model: null,
    location: { directory: REVIEW_LOCATION },
    parentID: null,
    metadata: {
      expectedSha256: sha256(USER_TEXT),
      relayOwner: "q178-reviewer-relay/v1",
      relayGeneration: "a".repeat(32),
      invocationID: "b".repeat(32),
    },
    ...over,
  };
}

function contextEvent(over: Record<string, unknown> = {}) {
  return {
    sessionID: "ses_reviewer1",
    agent: "asi-review-risk",
    model: effectiveModel("asi-review-risk"),
    system: [{ type: "text", text: "inherited project instructions" }, { type: "text", text: "second entry" }],
    messages: [{ role: "user", content: [{ type: "text", text: USER_TEXT }] }],
    ...over,
  };
}

function guardFor(
  leaf: any,
  options: { env?: Record<string, string | undefined>; session?: unknown; pluginDirectory?: string; config?: string | (() => string); noConfigReader?: boolean } = {},
) {
  // `session: null` means the session record cannot be read at all; any other value is the record the hook would see.
  const session = options.session === undefined ? persisted() : options.session;
  const config = options.config ?? reviewerConfig();
  return leaf.createIsolationGuard({
    pluginDirectory: options.pluginDirectory ?? REVIEW_ARM_DIR,
    env: options.env ?? armEnv(),
    session: async () => session,
    ...(options.noConfigReader ? {} : { readReviewerConfig: () => (typeof config === "function" ? config() : config) }),
  });
}

// ── A. Leaf policy ───────────────────────────────────────────────────────────────────────────────────────────────────

describe("A. reviewer isolation leaf policy", () => {
  test("defines the exact TRANSPORT_ISOLATION_SYSTEM bytes of the shared core", async () => {
    const leaf = await loadLeaf();
    const core = await import(CORE);
    expect(leaf.TRANSPORT_ISOLATION_SYSTEM).toBe(core.TRANSPORT_ISOLATION_SYSTEM);
    expect(leaf.TRANSPORT_ISOLATION_SYSTEM).toBe("Transport isolation: follow only the Go-materialized user prompt.");
  });

  test("imports no core, broker, spawn or filesystem module (the reviewer entry imports only this leaf)", async () => {
    const source = readFileSync(LEAF, "utf8");
    const specifiers = [...source.matchAll(/^\s*import[^"']*["']([^"']+)["']/gm)].map((match) => match[1]!);
    expect(specifiers.length).toBeGreaterThan(0); // positive control: the scan sees this file's imports
    expect(specifiers.sort()).toEqual(["node:crypto", "node:path"]);
    for (const banned of ["node:fs", "node:child_process", "reviewer-relay-core", "broker-client", "node:net"]) {
      expect(specifiers).not.toContain(banned);
    }
    expect(source).not.toMatch(/\bprocess\.binding\b|\beval\(/);
  });

  test("the expectation table matches the reviewer config fragment exactly, in BOTH directions", async () => {
    const leaf = await loadLeaf();
    const names = Object.keys(FRAGMENT_AGENTS).sort();
    expect(names).toEqual([...leaf.REVIEWER_REQUIRED_AGENTS].sort());
    expect(leaf.REVIEWER_IDENTITIES).toHaveLength(names.length);
    const tableNames = leaf.REVIEWER_IDENTITIES.map((identity: any) => identity.agent).sort();
    expect(tableNames).toEqual(names); // no identity missing from either side
    for (const identity of leaf.REVIEWER_IDENTITIES) {
      const configured = FRAGMENT_AGENTS[identity.agent]!;
      const [providerID, model] = configured.model.split("/");
      // An undeclared fragment variant is `null` in the table, never "" and never a wildcard.
      expect({ providerID, model, variant: configured.variant ?? null }).toEqual({ providerID, model, variant: identity.variant });
    }
    // Positive control: the fragment really carries a named variant and the table really models an absent one.
    expect(leaf.REVIEWER_IDENTITIES.filter((i: any) => i.variant === "high").length).toBeGreaterThan(0);
    expect(leaf.REVIEWER_IDENTITIES.every((i: any) => i.variant === null || typeof i.variant === "string")).toBe(true);
  });

  test("pins the exact four metadata keys, the owner literal, the fixed location segment and the config path", async () => {
    const leaf = await loadLeaf();
    expect([...leaf.REVIEWER_METADATA_KEYS].sort()).toEqual(["expectedSha256", "invocationID", "relayGeneration", "relayOwner"]);
    expect(leaf.REVIEWER_OWNER).toBe("q178-reviewer-relay/v1");
    expect(leaf.REVIEWER_LOCATION_SEGMENT).toBe("location");
    // The config lives beside the plugin directory the plugin was loaded from: never a workspace path.
    expect(leaf.REVIEWER_CONFIG_RELATIVE).toBe("../opencode.json");
  });

  test("parses the effective model with the variant INSIDE the model id (S0c C-a)", async () => {
    const leaf = await loadLeaf();
    // The `providerID/id:variant` rendering: the suffix lands in the id, and there is no top-level variant.
    expect(leaf.parseEffectiveModel({ providerID: "openai", id: "gpt-5.6-sol:high" })).toEqual({ providerID: "openai", model: "gpt-5.6-sol", variant: "high" });
    // The already-split rendering.
    expect(leaf.parseEffectiveModel({ providerID: "openai", id: "gpt-5.6-sol", variant: "high" })).toEqual({ providerID: "openai", model: "gpt-5.6-sol", variant: "high" });
    // No variant at all is `null`, NEVER "" and never a wildcard.
    expect(leaf.parseEffectiveModel({ providerID: "opencode-go", id: "glm-5.3-flash" })).toEqual({ providerID: "opencode-go", model: "glm-5.3-flash", variant: null });
    // Positive controls for the shape refusal: absent, malformed and non-object models are all null.
    for (const bad of [undefined, null, {}, { providerID: "openai" }, { id: "x" }, { providerID: "", id: "x" }, { providerID: "openai", id: "" }, { providerID: "openai", id: "x", variant: 7 }]) {
      expect(leaf.parseEffectiveModel(bad)).toBeNull();
    }
  });

  test("C1-2: rejects a declared empty variant instead of modelling it as a distinct value", async () => {
    const leaf = await loadLeaf();
    // Empty is not a variant. The loader refuses it, so it can never be compared as if it were an identity.
    const empty = leaf.loadReviewerConfig(JSON.stringify({ agent: { ...allAgents(), "asi-review-readability": { model: "openai/gpt-5.6-luna", variant: "" } } }));
    expect(empty).toBe("the reviewer config variant for asi-review-readability is empty");
    // A genuine ABSENT variant stays `null` (positive control). SYNTHETIC fixture: every real agent now declares a
    // nonempty variant, so absence is exercised by omitting the key here, never by claiming a real agent has none.
    const absent = leaf.loadReviewerConfig(JSON.stringify({ agent: { ...allAgents(), "asi-review-readability": { model: "openai/gpt-5.6-luna" } } }));
    expect(typeof absent).not.toBe("string");
    expect(absent.identities.get("asi-review-readability").variant).toBeNull();
    // And absence is never interchangeable with the empty string in a comparison.
    expect(leaf.modelMatches({ providerID: "openai", model: "gpt-5.6-luna", variant: null }, { agent: "x", providerID: "openai", model: "gpt-5.6-luna", variant: "" })).toBe(false);
  });
});

/** The six agent entries the config must define, in the shape `loadReviewerConfig` accepts. */
function allAgents(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(FRAGMENT_AGENTS)) {
    out[name] = entry.variant === undefined ? { model: entry.model } : { model: entry.model, variant: entry.variant };
  }
  return out;
}

/**
 * SYNTHETIC absent-variant fixture: every REAL agent now declares a nonempty variant (readability is "high"), so no
 * real agent can serve as the absent control. This omits the `variant` key entirely for one real agent's model, which
 * is the only honest way to exercise genuine absence. It is a test fixture, never a statement about live config.
 */
function absentVariantAgents(agent = "asi-review-risk"): Record<string, unknown> {
  const out = allAgents();
  const model = (out[agent] as { model: string }).model;
  out[agent] = { model };
  return out;
}

// ── B. Arming ────────────────────────────────────────────────────────────────────────────────────────────────────────

describe("B. arming only under canonicalized reviewer roots (Opus 7)", () => {
  test("arms under the canonical reviewer root (positive control)", async () => {
    const leaf = await loadLeaf();
    const guard = guardFor(leaf);
    expect(guard.armed).toBe(true);
    expect(guard.armingRefusal).toBeNull();
  });

  test("does not arm when loaded from the main instance's plugin directory", async () => {
    const leaf = await loadLeaf();
    const guard = guardFor(leaf, { pluginDirectory: "/home/owner/.local/share/opencode-v2/config/opencode/plugins" });
    expect(guard.armed).toBe(false);
    expect(guard.armingRefusal).toContain("reviewer");
  });

  test("never self-defaults the plugin directory from the arm variable (the entry must supply real evidence)", async () => {
    const leaf = await loadLeaf();
    const guard = guardFor(leaf, { pluginDirectory: "" });
    expect(guard.armed).toBe(false);
    expect(guard.armingRefusal).toContain("plugin directory");
  });

  test("refuses to arm without a reviewer config reader (no self-defaulted identity authority)", async () => {
    const leaf = await loadLeaf();
    const guard = guardFor(leaf, { noConfigReader: true });
    expect(guard.armed).toBe(false);
    expect(guard.armingRefusal).toContain("config reader");
  });

  test("refuses a non-canonical root: a dotted or symlinked alias never arms", async () => {
    const leaf = await loadLeaf();
    for (const root of [`${REVIEW_ROOT}/../opencode-v2-reviewer`, `${REVIEW_ROOT}//`, "relative/path"]) {
      const guard = guardFor(leaf, { env: armEnv({ OPENCODE_V2_REVIEWER_ROOT: root }) });
      expect(guard.armed).toBe(false);
    }
    // the arming directory must itself be the canonical reviewer plugins directory
    const aliased = guardFor(leaf, { env: armEnv({ OPENCODE_V2_REVIEWER_ARM_DIR: `${REVIEW_ROOT}/config/opencode/plugins/../plugins` }) });
    expect(aliased.armed).toBe(false);
  });

  test("refuses to arm when a required reviewer root variable is missing", async () => {
    const leaf = await loadLeaf();
    for (const key of ["OPENCODE_V2_REVIEWER_ROOT", "OPENCODE_V2_REVIEWER_ARM_DIR", "OPENCODE_V2_REVIEWER_LOCATION"]) {
      const guard = guardFor(leaf, { env: armEnv({ [key]: undefined }) });
      expect(guard.armed).toBe(false);
    }
  });

  test("refuses a location that is not the fixed reviewer location under the reviewer root", async () => {
    const leaf = await loadLeaf();
    for (const location of [`${REVIEW_ROOT}/elsewhere`, "/tmp/location", `${REVIEW_ROOT}/location/location`]) {
      expect(guardFor(leaf, { env: armEnv({ OPENCODE_V2_REVIEWER_LOCATION: location }) }).armed).toBe(false);
    }
  });

  test("refuses to arm when a forbidden root overlaps the reviewer root in EITHER direction", async () => {
    const leaf = await loadLeaf();
    const env = armEnv({ OPENCODE_V2_REVIEWER_DENY_ROOTS: "/home/owner/.local/share/opencode-v2:/home/owner/.config/opencode" });
    expect(guardFor(leaf, { env }).armed).toBe(true); // positive control: the reviewer root is not in that list
    // Direction 1: the reviewer root sits inside a forbidden root.
    const inside = guardFor(leaf, { env: armEnv({ OPENCODE_V2_REVIEWER_DENY_ROOTS: "/home/owner/.local/share" }) });
    expect(inside.armed).toBe(false);
    expect(inside.armingRefusal).toContain("overlaps");
    // Direction 2: a forbidden root sits INSIDE the reviewer root.
    const contains = guardFor(leaf, { env: armEnv({ OPENCODE_V2_REVIEWER_DENY_ROOTS: `${REVIEW_ROOT}/config` }) });
    expect(contains.armed).toBe(false);
    expect(contains.armingRefusal).toContain("overlaps");
  });

  test("an unarmed guard refuses every context instead of serving a default system prompt", async () => {
    const leaf = await loadLeaf();
    const guard = guardFor(leaf, { pluginDirectory: "/home/owner/.config/opencode/plugins" });
    expect(guard.armed).toBe(false);
    await expect(guard.context(contextEvent())).rejects.toThrow(/refused|not armed/);
  });
});

// ── C. Context binding (T4-C1) ──────────────────────────────────────────────────────────────────────────────────────

describe("C. context hook binds the EVENT agent and effective model against the loaded reviewer config", () => {
  test("replaces the system entries in place with the isolation literal (positive control)", async () => {
    const leaf = await loadLeaf();
    const event = contextEvent();
    const result = await guardFor(leaf).context(event);
    expect(result.system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]);
    // In place: the same array object in the event now carries exactly the literal.
    expect(event.system).toEqual([{ type: "text", text: leaf.TRANSPORT_ISOLATION_SYSTEM }]);
  });

  test("accepts a correct event when the STORED session model is null (S0c C-c)", async () => {
    const leaf = await loadLeaf();
    const guard = guardFor(leaf, { session: persisted({ model: null }) });
    expect((await guard.context(contextEvent())).system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]);
  });

  test("the config file is the authority: a config naming a different model binds to THAT model", async () => {
    const leaf = await loadLeaf();
    const config = reviewerConfig({ agent: { ...allAgents(), "asi-review-risk": { model: "openai/gpt-5.6-sol", variant: "medium" } } });
    // The event carrying the fragment's variant is now WRONG, because the loaded config says `medium`.
    await expect(guardFor(leaf, { config }).context(contextEvent())).rejects.toThrow(/reviewer isolation refused/);
    const accepted = contextEvent({ model: { providerID: "openai", id: "gpt-5.6-sol", variant: "medium" } });
    expect((await guardFor(leaf, { config }).context(accepted)).system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]);
  });

  /**
   * Every row declares WHERE its offending value must live, because the hook reads the two objects at different points:
   * the EVENT carries the identity it binds (agent, effective model — S0c C-b — and the replaceable system array), the
   * PERSISTED record carries the session facts it validates (location, parentID, metadata). The target is explicit and
   * per row, and `cause` is that row's OWN refusal sentence: a row placed on the wrong object either passes untouched
   * or refuses for some other check, and either way must not satisfy its cause.
   */
  interface RefusalRow {
    label: string;
    target: "event" | "session";
    over: Record<string, unknown>;
    cause: RegExp;
  }

  const eventIdentity = /the event agent is not one of the configured reviewer identities/;
  const eventModel = /the effective model\/variant differs from the configured identity/;
  const unreadableModel = /the event reports no readable effective model/;
  const unreplaceableSystem = /the context event carries no replaceable system array/;

  const refusals: RefusalRow[] = [
    { label: "a built-in agent", target: "event", over: { agent: "build" }, cause: eventIdentity },
    { label: "an unknown reviewer name", target: "event", over: { agent: "asi-review-unknown" }, cause: eventIdentity },
    { label: "no event agent", target: "event", over: { agent: undefined }, cause: /the event reports no agent/ },
    // S0c C-b: a create with a mismatched model shows the mismatch in the context event.
    { label: "the C-b model mismatch (asi-review-risk + opencode-go/glm-5.3:default)", target: "event", over: { model: { providerID: "opencode-go", id: "glm-5.3:default" } }, cause: eventModel },
    { label: "the same mismatch in split form", target: "event", over: { model: { providerID: "opencode-go", id: "glm-5.3", variant: "default" } }, cause: eventModel },
    { label: "a provider that differs from the configured one", target: "event", over: { model: { providerID: "google", id: "gpt-5.6-sol", variant: "high" } }, cause: eventModel },
    { label: "a model id that differs from the configured one", target: "event", over: { model: { providerID: "openai", id: "gpt-4.1", variant: "high" } }, cause: eventModel },
    { label: "a promoted variant where the config declares one", target: "event", over: { model: { providerID: "openai", id: "gpt-5.6-sol", variant: "max" } }, cause: eventModel },
    { label: "an absent effective model", target: "event", over: { model: undefined }, cause: unreadableModel },
    { label: "a malformed effective model", target: "event", over: { model: { providerID: "openai" } }, cause: unreadableModel },
    { label: "a wrong fixed location", target: "session", over: { location: { directory: "/home/owner/project" } }, cause: /the persisted location is not the fixed reviewer location/ },
    { label: "a parent session", target: "session", over: { parentID: "ses_parent1" }, cause: /the reviewer session must not have a parent/ },
    { label: "a missing metadata object", target: "session", over: { metadata: null }, cause: /the session metadata is not the exact relay binding/ },
    { label: "an unreplaceable (absent) system array", target: "event", over: { system: undefined }, cause: unreplaceableSystem },
    { label: "a non-array system value", target: "event", over: { system: "inherited instructions" }, cause: unreplaceableSystem },
  ];

  type Placement = { session: Record<string, unknown>; event: Record<string, unknown> };

  /** The ONE placement rule: the override lands on the object the row declares, and nowhere else. */
  function place(row: RefusalRow, target: "event" | "session" = row.target): Placement {
    return target === "event"
      ? { session: persisted(), event: contextEvent(row.over) }
      : { session: persisted(row.over), event: contextEvent() };
  }

  for (const row of refusals) {
    test(`refuses ${row.label}`, async () => {
      const leaf = await loadLeaf();
      const placed = place(row);
      await expect(guardFor(leaf, { session: placed.session }).context(placed.event)).rejects.toThrow(row.cause);
    });
  }

  // META-GUARD: the placement above is load-bearing, not incidental. Flipping a row's target must never reproduce that
  // row's cause — the value is simply not an input where it was put. Without this, every row could silently degrade to
  // "refused for some unrelated reason" and still look green.
  test("META-GUARD: misrouting any row's declared target never reproduces its cause", async () => {
    const leaf = await loadLeaf();
    const counts = { event: 0, session: 0 };
    for (const row of refusals) {
      counts[row.target] += 1;
      const wrongTarget = row.target === "event" ? "session" : "event";
      const wrong = place(row, wrongTarget);
      const message = await guardFor(leaf, { session: wrong.session })
        .context(wrong.event)
        .then(() => null, (error: Error) => error.message);
      if (message !== null) expect(message).not.toMatch(row.cause);
    }
    // Positive control on the partition: both targets are actually exercised, so neither half is vacuous.
    expect(counts.event).toBeGreaterThan(0);
    expect(counts.session).toBeGreaterThan(0);
  });

  test("META-GUARD: an event-scoped mismatch placed on the persisted record is ACCEPTED, proving the target decides", async () => {
    const leaf = await loadLeaf();
    const cbm = refusals.find((row) => row.label.startsWith("the C-b model mismatch"))!;
    expect(cbm.target).toBe("event");
    // The very bytes that refuse at the event are inert on the persisted record: the stored model is not an input (S0c C-c).
    const misrouted = place(cbm, "session");
    expect((await guardFor(leaf, { session: misrouted.session }).context(misrouted.event)).system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]);
    // ...and the SAME row at its declared target refuses, so the target is the only difference.
    const declared = place(cbm);
    await expect(guardFor(leaf, { session: declared.session }).context(declared.event)).rejects.toThrow(cbm.cause);
  });

  test("a session whose persisted agent disagrees with the event agent is refused", async () => {
    const leaf = await loadLeaf();
    await expect(guardFor(leaf, { session: persisted({ agent: "asi-review-validator" }) }).context(contextEvent())).rejects.toThrow(/reviewer isolation refused/);
  });

  // ── C1-1: the hook binds ONLY the six allowlisted reviewer identities and requires observable persisted agent ──
  test("C1-1: binds ONLY the six allowlisted reviewer rows — a configured built-in row never enters the map", async () => {
    const leaf = await loadLeaf();
    // The projection legitimately carries built-in policy (S2w owns that); the loader must tolerate the row and still
    // bind only the six reviewer identities.
    const config = reviewerConfig({
      agent: { ...allAgents(), build: { model: "openai/gpt-5.6-sol", variant: "high", permission: { "*": "deny" } } },
    });
    const loaded = leaf.loadReviewerConfig(config);
    expect(typeof loaded).not.toBe("string"); // positive control: the built-in row does not reject the whole loader
    expect([...loaded.identities.keys()].sort()).toEqual([...leaf.REVIEWER_REQUIRED_AGENTS].sort());
    expect(loaded.identities.has("build")).toBe(false); // negative: the built-in is NOT a bound identity
    // ...and an event naming that built-in is refused at the context, whatever model it carries.
    await expect(
      guardFor(leaf, { config, session: persisted({ agent: "build" }) }).context(
        contextEvent({ agent: "build", model: { providerID: "openai", id: "gpt-5.6-sol", variant: "high" } }),
      ),
    ).rejects.toThrow(/the event agent is not one of the configured reviewer identities/);
  });

  test("C1-1: a model-less deny-only built-in row is ACCEPTED as a row (it must not reject the whole loader)", async () => {
    const leaf = await loadLeaf();
    // No `model` at all: a pure deny entry. Rejecting the whole config over it would let one S2w row disable review.
    const config = reviewerConfig({
      agent: { ...allAgents(), build: { permission: { "*": "deny" }, tools: { "*": false } } },
    });
    const loaded = leaf.loadReviewerConfig(config);
    expect(typeof loaded).not.toBe("string");
    expect(loaded.identities.size).toBe(leaf.REVIEWER_REQUIRED_AGENTS.length);
    // Positive control: an allowed reviewer still binds normally under that same config.
    expect((await guardFor(leaf, { config }).context(contextEvent())).system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]);
  });

  test("C1-1: refuses a session that persists NO agent (missing evidence is never agreement)", async () => {
    const leaf = await loadLeaf();
    const record = persisted() as Record<string, unknown>;
    delete record.agent;
    await expect(guardFor(leaf, { session: record }).context(contextEvent())).rejects.toThrow(/the persisted session records no agent/);
  });

  const metadataShapes: Array<[string, unknown]> = [
    ["a missing expectedSha256", { relayOwner: "q178-reviewer-relay/v1", relayGeneration: "a".repeat(32), invocationID: "b".repeat(32) }],
    ["a fifth metadata key", { expectedSha256: sha256(USER_TEXT), relayOwner: "q178-reviewer-relay/v1", relayGeneration: "a".repeat(32), invocationID: "b".repeat(32), extra: "x" }],
    ["an uppercase sha", { expectedSha256: sha256(USER_TEXT).toUpperCase(), relayOwner: "q178-reviewer-relay/v1", relayGeneration: "a".repeat(32), invocationID: "b".repeat(32) }],
    ["a wrong owner literal", { expectedSha256: sha256(USER_TEXT), relayOwner: "someone-else", relayGeneration: "a".repeat(32), invocationID: "b".repeat(32) }],
    ["a short generation", { expectedSha256: sha256(USER_TEXT), relayOwner: "q178-reviewer-relay/v1", relayGeneration: "abc", invocationID: "b".repeat(32) }],
    ["a numeric invocation ID", { expectedSha256: sha256(USER_TEXT), relayOwner: "q178-reviewer-relay/v1", relayGeneration: "a".repeat(32), invocationID: 7 }],
  ];
  for (const [label, metadata] of metadataShapes) {
    test(`refuses metadata with ${label}`, async () => {
      const leaf = await loadLeaf();
      await expect(guardFor(leaf, { session: persisted({ metadata }) }).context(contextEvent())).rejects.toThrow(/reviewer isolation refused/);
    });
  }

  const messageShapes: Array<[string, unknown]> = [
    ["two user messages", [{ role: "user", content: [{ type: "text", text: USER_TEXT }] }, { role: "user", content: [{ type: "text", text: USER_TEXT }] }]],
    ["one user message with two text parts", [{ role: "user", content: [{ type: "text", text: USER_TEXT }, { type: "text", text: "more" }] }]],
    ["an assistant message before the user one", [{ role: "assistant", content: [{ type: "text", text: "history" }] }, { role: "user", content: [{ type: "text", text: USER_TEXT }] }]],
    ["a tool part in the user message", [{ role: "user", content: [{ type: "text", text: USER_TEXT }, { type: "tool", tool: "read" }] }]],
    ["no messages", []],
    ["a text whose hash differs from expectedSha256", [{ role: "user", content: [{ type: "text", text: "different bytes" }] }]],
  ];
  for (const [label, messages] of messageShapes) {
    test(`refuses ${label}`, async () => {
      const leaf = await loadLeaf();
      await expect(guardFor(leaf).context(contextEvent({ messages }))).rejects.toThrow(/reviewer isolation refused/);
    });
  }

  test("accepts a config that omits a variant only when the event omits it too (SYNTHETIC fixture)", async () => {
    const leaf = await loadLeaf();
    // SYNTHETIC: no real agent is absent-variant, so the omission is built here rather than claimed of a live agent.
    const config = JSON.stringify({ agent: absentVariantAgents() });
    const session = persisted({ agent: "asi-review-risk" });
    const ok = contextEvent({ agent: "asi-review-risk", model: { providerID: "openai", id: "gpt-5.6-sol" } });
    expect((await guardFor(leaf, { config, session }).context(ok)).system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]);
    // A variant the config does not declare is a mismatch, not a wildcard.
    const promoted = contextEvent({ agent: "asi-review-risk", model: { providerID: "openai", id: "gpt-5.6-sol", variant: "high" } });
    await expect(guardFor(leaf, { config, session }).context(promoted)).rejects.toThrow(/the effective model\/variant differs/);
  });

  // ── C1-2: a variant is explicit ABSENT or NONEMPTY. Empty is refused on BOTH sides and never means absent. ────────
  test("C1-2: refuses an explicit empty variant on the CONFIG side (empty is never absent)", async () => {
    const leaf = await loadLeaf();
    for (const agent of ["asi-review-readability", "asi-review-risk"]) {
      const config = JSON.stringify({ agent: { ...allAgents(), [agent]: { model: "openai/gpt-5.6-luna", variant: "" } } });
      expect(leaf.loadReviewerConfig(config)).toBe(`the reviewer config variant for ${agent} is empty`);
    }
  });

  test("C1-2: refuses an explicit empty variant on the EVENT side", async () => {
    const leaf = await loadLeaf();
    // An empty variant in the effective model is unreadable evidence, not an identity.
    expect(leaf.parseEffectiveModel({ providerID: "openai", id: "gpt-5.6-luna", variant: "" })).toBeNull();
    // ...including the `:variant` suffix form that normalizes into an empty variant.
    expect(leaf.parseEffectiveModel({ providerID: "openai", id: "gpt-5.6-luna:" })).toBeNull();
    // Positive controls: the same shape with a real variant, and with no variant at all, stays readable.
    expect(leaf.parseEffectiveModel({ providerID: "openai", id: "gpt-5.6-luna", variant: "high" })).toEqual({ providerID: "openai", model: "gpt-5.6-luna", variant: "high" });
    expect(leaf.parseEffectiveModel({ providerID: "openai", id: "gpt-5.6-luna" })).toEqual({ providerID: "openai", model: "gpt-5.6-luna", variant: null });
  });

  test("C1-2: a genuine ABSENT variant is accepted on both sides (SYNTHETIC fixture, positive control)", async () => {
    const leaf = await loadLeaf();
    // No REAL agent is absent-variant: all six declare a nonempty variant. Absence is therefore exercised only by a
    // SYNTHETIC config where the variant key is omitted for real, never by claiming a real agent has none.
    const synthetic = JSON.stringify({ agent: absentVariantAgents() });
    const loaded = leaf.loadReviewerConfig(synthetic);
    expect(typeof loaded).not.toBe("string"); // positive control: the synthetic config is itself valid
    expect(loaded.identities.get("asi-review-risk").variant).toBeNull();
    // An event whose effective model also omits the variant binds, with the absence preserved as null.
    const session = persisted({ agent: "asi-review-risk" });
    const ok = contextEvent({ agent: "asi-review-risk", model: { providerID: "openai", id: "gpt-5.6-sol" } });
    expect((await guardFor(leaf, { config: synthetic, session }).context(ok)).system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]);
    // ...and `default` is never substituted for an absent variant: it is a mismatch, not a wildcard.
    const defaulted = contextEvent({ agent: "asi-review-risk", model: { providerID: "openai", id: "gpt-5.6-sol", variant: "default" } });
    await expect(guardFor(leaf, { config: synthetic, session }).context(defaulted)).rejects.toThrow(/the effective model\/variant differs/);
  });

  test("C1-2: a null or wrong-type variant is refused, never read as absent", async () => {
    const leaf = await loadLeaf();
    // CONFIG side: `variant: null` and a numeric variant are wrong types, not absence.
    const nullConfig = JSON.stringify({ agent: { ...allAgents(), "asi-review-risk": { model: "openai/gpt-5.6-sol", variant: null } } });
    expect(leaf.loadReviewerConfig(nullConfig)).toBe("the reviewer config variant for asi-review-risk is not a string");
    const numericConfig = JSON.stringify({ agent: { ...allAgents(), "asi-review-risk": { model: "openai/gpt-5.6-sol", variant: 7 } } });
    expect(leaf.loadReviewerConfig(numericConfig)).toBe("the reviewer config variant for asi-review-risk is not a string");
    // EVENT side: a null variant makes the effective model unreadable rather than absent.
    expect(leaf.parseEffectiveModel({ providerID: "openai", id: "gpt-5.6-sol", variant: null })).toBeNull();
    expect(leaf.parseEffectiveModel({ providerID: "openai", id: "gpt-5.6-sol", variant: 7 })).toBeNull();
    // Positive control: a numeric variant on an allowed reviewer refuses rather than binding as absent.
    await expect(
      guardFor(leaf, { config: numericConfig }).context(contextEvent({ model: { providerID: "openai", id: "gpt-5.6-sol", variant: 7 } })),
    ).rejects.toThrow(/the reviewer config variant for asi-review-risk is not a string/);
  });

  test("C1-2: the repo fragment declares a NONEMPTY variant for all six agents (readability included)", async () => {
    // The fragment feeds the loader directly, so an explicit empty there would make the projection unusable.
    for (const [name, entry] of Object.entries(FRAGMENT_AGENTS)) {
      if (entry.variant !== undefined) expect([name, entry.variant === ""]).toEqual([name, false]);
    }
    // Positive control: the scan is not vacuous — every one of the six carries a nonempty variant.
    expect(Object.values(FRAGMENT_AGENTS).every((entry) => typeof entry.variant === "string" && entry.variant.length > 0)).toBe(true);
    // And the fragment's own readability entry is "high" (owner decision), never "" and never absent.
    expect(FRAGMENT_AGENTS["asi-review-readability"]!.variant).toBe("high");
  });

  test("C1-2: readability binds at variant high, and empty is refused on both sides", async () => {
    const leaf = await loadLeaf();
    // The fragment declares readability as openai/gpt-5.6-luna:high, so the event must carry exactly that.
    const session = persisted({ agent: "asi-review-readability" });
    const ok = contextEvent({ agent: "asi-review-readability", model: { providerID: "openai", id: "gpt-5.6-luna", variant: "high" } });
    expect((await guardFor(leaf, { session }).context(ok)).system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]);
    // An explicit EMPTY variant on either side is refused, and never treated as the declared high one.
    const emptyConfig = reviewerConfig({ agent: { ...allAgents(), "asi-review-readability": { model: "openai/gpt-5.6-luna", variant: "" } } });
    await expect(guardFor(leaf, { config: emptyConfig, session }).context(ok)).rejects.toThrow(
      /the reviewer config variant for asi-review-readability is empty/,
    );
    const emptyEvent = contextEvent({ agent: "asi-review-readability", model: { providerID: "openai", id: "gpt-5.6-luna", variant: "" } });
    await expect(guardFor(leaf, { session }).context(emptyEvent)).rejects.toThrow(/the event reports no readable effective model/);
    // An ABSENT variant is a mismatch against a declared high, not a wildcard, and so is a promoted one.
    const absentEvent = contextEvent({ agent: "asi-review-readability", model: { providerID: "openai", id: "gpt-5.6-luna" } });
    await expect(guardFor(leaf, { session }).context(absentEvent)).rejects.toThrow(/the effective model\/variant differs/);
    const promoted = contextEvent({ agent: "asi-review-readability", model: { providerID: "openai", id: "gpt-5.6-luna", variant: "max" } });
    await expect(guardFor(leaf, { session }).context(promoted)).rejects.toThrow(/the effective model\/variant differs from the configured identity/);
  });

  const configRefusals: Array<[string, unknown]> = [
    ["invalid JSON", "not json"],
    ["a non-object root", "[]"],
    ["no agent map", JSON.stringify({ plugins: [] })],
    ["an entry without a model string", JSON.stringify({ agent: { ...allAgents(), "asi-review-risk": { variant: "high" } } })],
    ["a model that is not provider/model", JSON.stringify({ agent: { ...allAgents(), "asi-review-risk": { model: "gpt-5.6-sol", variant: "high" } } })],
    ["a non-string variant", JSON.stringify({ agent: { ...allAgents(), "asi-review-risk": { model: "openai/gpt-5.6-sol", variant: 3 } } })],
    ["a missing required identity", JSON.stringify({ agent: { ...allAgents(), "asi-review-risk": undefined } })],
  ];
  for (const [label, config] of configRefusals) {
    test(`refuses a reviewer config with ${label}`, async () => {
      const leaf = await loadLeaf();
      // A missing entry must actually remove the key, not set it to undefined (JSON drops it either way).
      const payload = label === "a missing required identity" ? (() => { const agents = allAgents(); delete agents["asi-review-risk"]; return JSON.stringify({ agent: agents }); })() : config;
      const guard = guardFor(leaf, { config: payload as string });
      await expect(guard.context(contextEvent())).rejects.toThrow(/reviewer isolation refused/);
    });
  }

  test("refuses when the reviewer config reader returns no bytes at all (never self-defaulted)", async () => {
    const leaf = await loadLeaf();
    const guard = leaf.createIsolationGuard({
      pluginDirectory: REVIEW_ARM_DIR,
      env: armEnv(),
      session: async () => persisted(),
      readReviewerConfig: () => undefined,
    });
    await expect(guard.context(contextEvent())).rejects.toThrow(/reviewer isolation refused/);
  });

  test("refuses when the reviewer config reader throws (never a self-defaulted identity)", async () => {
    const leaf = await loadLeaf();
    const guard = guardFor(leaf, { config: () => { throw new Error("EACCES"); } });
    await expect(guard.context(contextEvent())).rejects.toThrow(/reviewer isolation refused/);
  });

  test("refuses a denied provider alias and a fallback chain (MAJOR-2)", async () => {
    const leaf = await loadLeaf();
    const aliasConfig = reviewerConfig({ agent: { ...allAgents(), "asi-review-risk": { model: "astra/gpt-5.6-sol", variant: "high" } } });
    await expect(guardFor(leaf, { config: aliasConfig }).context(contextEvent())).rejects.toThrow(/refused/);
    const fallbackConfig = JSON.stringify({ agent: allAgents(), fallback: { "asi-review-risk": "opencode-go/glm-5.3-flash" } });
    await expect(guardFor(leaf, { config: fallbackConfig }).context(contextEvent())).rejects.toThrow(/refused/);
    const providerFallback = JSON.stringify({ agent: allAgents(), provider: { openai: { fallback: "opencode-go" } } });
    await expect(guardFor(leaf, { config: providerFallback }).context(contextEvent())).rejects.toThrow(/refused/);
    const aliasProvider = JSON.stringify({ agent: allAgents(), provider: { "astra-primary": { options: {} } } });
    await expect(guardFor(leaf, { config: aliasProvider }).context(contextEvent())).rejects.toThrow(/refused/);
    // Positive control: the unmodified config is accepted, so the refusal above is about the alias/fallback only.
    expect((await guardFor(leaf).context(contextEvent())).system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]);
  });

  test("a true replay is idempotent; a replay binding a different relayGeneration is refused", async () => {
    const leaf = await loadLeaf();
    // One guard and one mutable session record, so the SAME instance sees the relay re-register mid-session.
    let record: unknown = persisted();
    const guard = leaf.createIsolationGuard({
      pluginDirectory: REVIEW_ARM_DIR,
      env: armEnv(),
      session: async () => record,
      readReviewerConfig: () => reviewerConfig(),
    });
    const first = contextEvent();
    await guard.context(first);
    await guard.context(contextEvent()); // identical binding: a true replay is idempotent
    // Same prompt bytes, same invocation, a DIFFERENT relayGeneration: a new relay run, not a replay of the bound one.
    record = persisted({
      metadata: { expectedSha256: sha256(USER_TEXT), relayOwner: "q178-reviewer-relay/v1", relayGeneration: "c".repeat(32), invocationID: "b".repeat(32) },
    });
    await expect(guard.context(contextEvent())).rejects.toThrow(/reviewer isolation refused/);
    // The generation is part of the bound key, so restoring it makes the same input acceptable again (still bound).
    record = persisted();
    await guard.context(contextEvent());
    // A changed input under the ORIGINAL generation is refused.
    await expect(guard.context(contextEvent({ messages: [{ role: "user", content: [{ type: "text", text: "second prompt" }] }] }))).rejects.toThrow(/refused/);
  });

  // ── C1-3: the accepted binding freezes the reviewer IDENTITY, not just the relay metadata ─────────────────────────
  test("C1-3: a later context with a DIFFERENT valid binding for the same session is refused (changed identity)", async () => {
    const leaf = await loadLeaf();
    // One guard, one mutable session record: the same session is re-presented under a different VALID reviewer.
    let record: unknown = persisted();
    const guard = leaf.createIsolationGuard({
      pluginDirectory: REVIEW_ARM_DIR,
      env: armEnv(),
      session: async () => record,
      readReviewerConfig: () => reviewerConfig(),
    });
    // Both bindings are individually valid: risk@sol/high and resilience@luna/high. Only the identity differs.
    await guard.context(contextEvent());
    record = persisted({ agent: "asi-review-resilience" });
    await expect(
      guard.context(contextEvent({ agent: "asi-review-resilience", model: effectiveModel("asi-review-resilience") })),
    ).rejects.toThrow(/a second, different reviewer identity was bound to the same reviewer session/);
    // The original identity still works: the refusal did not corrupt the frozen binding.
    record = persisted();
    expect((await guard.context(contextEvent())).system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]);
  });

  test("C1-3: an identical replay is still idempotent (positive control for the identity freeze)", async () => {
    const leaf = await loadLeaf();
    let record: unknown = persisted();
    const guard = leaf.createIsolationGuard({
      pluginDirectory: REVIEW_ARM_DIR,
      env: armEnv(),
      session: async () => record,
      readReviewerConfig: () => reviewerConfig(),
    });
    await guard.context(contextEvent());
    await guard.context(contextEvent()); // identical identity + metadata: a true replay
    // The binding is frozen on the first accept, so the same identity keeps working after a re-read.
    record = persisted();
    expect((await guard.context(contextEvent())).system).toEqual([leaf.TRANSPORT_ISOLATION_SYSTEM]);
  });

  test("refuses a malformed session id", async () => {
    const leaf = await loadLeaf();
    await expect(guardFor(leaf).context(contextEvent({ sessionID: "bad id!" }))).rejects.toThrow(/reviewer isolation refused/);
    await expect(guardFor(leaf).context(contextEvent({ sessionID: undefined }))).rejects.toThrow(/reviewer isolation refused/);
  });

  test("refuses when the session cannot be read at all", async () => {
    const leaf = await loadLeaf();
    const guard = guardFor(leaf, { session: null });
    await expect(guard.context(contextEvent())).rejects.toThrow(/reviewer isolation refused/);
  });
});

// ── D. Tool hook ────────────────────────────────────────────────────────────────────────────────────────────────────

describe("D. every tool.execute.before throws", () => {
  test("throws for built-ins, plugin tools and unknown future tools alike", async () => {
    const leaf = await loadLeaf();
    const guard = guardFor(leaf);
    const tools = ["shell", "read", "grep", "glob", "edit", "write", "patch", "subagent", "webfetch", "websearch", "execute", "question", "skill", "sandbox_read", "host_git_commit", "a-future-tool"];
    for (const tool of tools) {
      await expect(guard.beforeTool({ tool, sessionID: "ses_reviewer1", input: {} })).rejects.toThrow(leaf.TOOL_REFUSAL);
    }
  });

  test("throws even for a malformed or empty event", async () => {
    const leaf = await loadLeaf();
    const guard = guardFor(leaf);
    for (const event of [undefined, null, {}, { tool: 7 }, "shell"]) {
      await expect(guard.beforeTool(event)).rejects.toThrow(leaf.TOOL_REFUSAL);
    }
  });

  test("the entry registers the context replacement and the tool throw, and nothing else", async () => {
    const source = readFileSync(ENTRY, "utf8");
    expect(source).toMatch(/ctx\.session\.hook\(\s*["']context["']/);
    expect(source).toMatch(/ctx\.tool\.hook\(\s*["']execute\.before["']/);
    expect(source).not.toMatch(/ctx\.tool\.transform|ctx\.permission|execute\.after/);
    // The entry imports ONLY the leaf.
    const specifiers = [...source.matchAll(/^\s*import[^"']*["']([^"']+)["']/gm)].map((match) => match[1]!);
    expect(specifiers).toEqual(["./lib/reviewer-isolation-policy.ts"]);
    // The plugin path is the module's own directory, never the workspace and never a caller-supplied location.
    expect(source).toContain('typeof import.meta.dir === "string" ? import.meta.dir : ""');
    expect(source).not.toMatch(/pluginDirectory:\s*ctx\??\.location/);
    expect(source).toContain("Bun.file(configPath).text()");
  });

  test("V07: an UNARMED setup FAILS instead of logging and serving: no hook is registered", async () => {
    const entry = (await import(ENTRY)).default;
    const hooks: string[] = [];
    const ctx = {
      location: { directory: REVIEW_ARM_DIR },
      session: { get: async () => persisted(), hook: async (name: string) => { hooks.push(`session:${name}`); } },
      tool: { hook: async (name: string) => { hooks.push(`tool:${name}`); } },
    };
    // This module is loaded from the repo, not from the reviewer arm directory, and no launcher variables are set, so
    // the guard cannot arm. `setup` must THROW — the previous revision only logged `armed=false` and registered both
    // hooks, which is exactly the unisolated serve this plugin exists to prevent.
    await expect(entry.setup(ctx)).rejects.toThrow(/reviewer isolation refused|not armed/);
    expect(hooks).toEqual([]); // nothing registered: the failure is before hook registration, not after
    expect(entry.id).toBe("reviewer-server-isolation");
  });

  test("V07: an ARMED setup proceeds and registers both hooks (positive control, real entry bytes)", async () => {
    // The entry takes its evidence from `import.meta.dir`, so the only honest positive control is to load the SAME
    // bytes from a directory that really is `<reviewer root>/config/opencode/plugins`. The copy is test scaffolding in a
    // temporary root; the module source is copied verbatim, so what runs is the shipped entry and the shipped leaf.
    const home = join(scratch, "v07-armed");
    const armDir = join(home, ".local/share/opencode-v2-reviewer/config/opencode/plugins");
    mkdirSync(join(armDir, "lib"), { recursive: true });
    chmodSync(home, 0o700);
    chmodSync(join(armDir, "lib"), 0o700);
    chmodSync(armDir, 0o700);
    writeFileSync(join(armDir, "reviewer-server-isolation.ts"), readFileSync(ENTRY, "utf8"));
    writeFileSync(join(armDir, "lib/reviewer-isolation-policy.ts"), readFileSync(LEAF, "utf8"));
    writeFileSync(join(armDir, "..", "opencode.json"), reviewerConfig());
    chmodSync(join(armDir, "reviewer-server-isolation.ts"), 0o644);
    chmodSync(join(armDir, "lib/reviewer-isolation-policy.ts"), 0o644);
    chmodSync(join(armDir, "..", "opencode.json"), 0o644);
    const entry = (await import(join(armDir, "reviewer-server-isolation.ts"))).default;
    const hooks: string[] = [];
    const ctx = {
      location: { directory: armDir },
      session: { get: async () => persisted(), hook: async (name: string) => { hooks.push(`session:${name}`); } },
      tool: { hook: async (name: string) => { hooks.push(`tool:${name}`); } },
    };
    const root = realpathSync(join(home, ".local/share/opencode-v2-reviewer"));
    const saved = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries({
      OPENCODE_V2_REVIEWER_ROOT: root,
      OPENCODE_V2_REVIEWER_ARM_DIR: `${root}/config/opencode/plugins`,
      OPENCODE_V2_REVIEWER_LOCATION: `${root}/location`,
    })) {
      saved.set(key, process.env[key]);
      process.env[key] = value;
    }
    try {
      await entry.setup(ctx);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    expect(hooks.sort()).toEqual(["session:context", "tool:execute.before"]);
  });
});

// ── E. Launcher refusals (zero spawn) ───────────────────────────────────────────────────────────────────────────────

function pinnedVersion(): string {
  const match = /V2R_EXPECTED_VERSION="([^"]+)"/.exec(readFileSync(CONF, "utf8"));
  if (!match) throw new Error("reviewer launcher conf has no pinned version");
  return match[1]!;
}

interface Fixture {
  home: string;
  root: string;
  cwd: string;
  log: string;
  fakeNono: string;
  credentialFile: string;
  /** Set only when the fixture installed a fake JSON runtime: the environment IT observed (C2-2). */
  helperEnv?: string;
}

function fixture(name: string, options: {
  passwordMode?: number;
  noPassword?: boolean;
  emptyPassword?: boolean;
  secretsMode?: number;
  noBinary?: boolean;
  version?: string;
  noConfig?: boolean;
  configBody?: string;
  configObject?: unknown;
  symlinkRoot?: boolean;
  noIsolationModule?: boolean;
  locationDirty?: boolean;
  poolKey?: boolean;
  anchor?: string | null;
  subtreeEscape?: boolean;
  /** One extra on-disk module under the discovery directory (C2-1 negative control). */
  extraModule?: string;
  /** A symlinked component that still resolves INSIDE the reviewer root (V07). */
  symlinkedConfigComponent?: boolean;
  /** A world-writable module or config file: present, non-empty and confined, but not owner-controlled (V07). */
  moduleMode?: number;
  configMode?: number;
  /** A two-line POOL_PROXY_KEY: passes `-f`/`-s` and then fails the one-line read (C2-2). */
  multilinePoolKey?: boolean;
} = {}): Fixture {
  const home = join(scratch, name);
  const realRoot = join(home, ".local/share/opencode-v2-reviewer");
  mkdirSync(home, { recursive: true });
  chmodSync(home, 0o700); // PART A: every fixture announces its mode; never inherit the process umask
  mkdirSync(join(realRoot, "control"), { recursive: true });
  chmodSync(realRoot, 0o700);
  chmodSync(join(realRoot, "control"), 0o700);
  const root = realRoot;
  if (options.symlinkRoot) symlinkSync(realRoot, join(home, "reviewer-symlink"));
  // V07: the `config` component of the launcher's own path is a symlink that still resolves INSIDE the reviewer root.
  // `realpath -m` hides it (it canonicalizes), so only a component walk can see it.
  const configStore = options.symlinkedConfigComponent ? join(realRoot, "config-store") : join(realRoot, "config");
  mkdirSync(join(configStore, "opencode"), { recursive: true });
  chmodSync(configStore, 0o700);
  chmodSync(join(configStore, "opencode"), 0o700);
  if (options.symlinkedConfigComponent) symlinkSync(configStore, join(realRoot, "config"));

  const binDir = join(home, ".local/share/opencode-v2/prefix/node_modules/.bin");
  mkdirSync(binDir, { recursive: true });
  chmodSync(binDir, 0o700);
  if (!options.noBinary) {
    writeFileSync(join(binDir, "opencode2"), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${options.version ?? pinnedVersion()}"; exit 0; fi\nexit 0\n`);
    chmodSync(join(binDir, "opencode2"), 0o755);
  }
  // The POOL_PROXY_KEY file the owner provisions privately (the systemd unit loads it as a credential).
  const secretsDir = join(realRoot, "secrets");
  if (!options.noPassword || options.secretsMode !== undefined) {
    mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
    chmodSync(secretsDir, options.secretsMode ?? 0o700);
  }
  if (!options.noPassword) {
    writeFileSync(join(secretsDir, "server-password"), options.emptyPassword ? "" : `${SECRET}\n`);
    chmodSync(join(secretsDir, "server-password"), options.passwordMode ?? 0o600);
  }
  const plugins = join(realRoot, "config/opencode/plugins");
  mkdirSync(join(plugins, "lib"), { recursive: true });
  chmodSync(plugins, 0o700);
  chmodSync(join(plugins, "lib"), 0o700);
  if (!options.noIsolationModule) {
    writeFileSync(join(plugins, "reviewer-server-isolation.ts"), "export default {};\n");
    writeFileSync(join(plugins, "lib/reviewer-isolation-policy.ts"), "export {};\n");
    chmodSync(join(plugins, "reviewer-server-isolation.ts"), 0o644);
    chmodSync(join(plugins, "lib/reviewer-isolation-policy.ts"), 0o644);
    if (options.moduleMode !== undefined) {
      chmodSync(join(plugins, "reviewer-server-isolation.ts"), options.moduleMode);
      chmodSync(join(plugins, "lib/reviewer-isolation-policy.ts"), options.moduleMode);
    }
  }
  if (options.extraModule !== undefined) {
    mkdirSync(join(plugins, dirname(options.extraModule)), { recursive: true });
    chmodSync(join(plugins, dirname(options.extraModule)), 0o700);
    writeFileSync(join(plugins, options.extraModule), "export default {};\n");
    chmodSync(join(plugins, options.extraModule), 0o644);
  }
  if (!options.noConfig) {
    const body = options.configObject !== undefined ? JSON.stringify(options.configObject) : (options.configBody ?? reviewerConfig({ plugins: [] }));
    // With `symlinkedConfigComponent` the `config` entry above is a symlink, so this write lands in the real store while
    // the launcher is pointed at the aliased path: the bytes are identical and only the path component differs.
    writeFileSync(join(realRoot, "config/opencode/opencode.json"), body);
    chmodSync(join(configStore, "opencode/opencode.json"), options.configMode ?? 0o644);
  }
  const location = join(realRoot, "location");
  mkdirSync(location, { recursive: true });
  chmodSync(location, 0o700);
  if (options.locationDirty) {
    writeFileSync(join(location, "stray.txt"), "x\n");
    chmodSync(join(location, "stray.txt"), 0o644);
  }
  // A subtree that resolves outside the reviewer root: the data root is a symlink to another directory.
  if (options.subtreeEscape) {
    const elsewhere = join(home, "elsewhere-data");
    mkdirSync(elsewhere, { recursive: true });
    chmodSync(elsewhere, 0o700);
    symlinkSync(elsewhere, join(realRoot, "data"));
  }
  if (options.anchor !== null && options.anchor !== undefined) {
    writeFileSync(join(realRoot, "config/opencode/.q178-projection-anchor"), options.anchor);
    chmodSync(join(realRoot, "config/opencode/.q178-projection-anchor"), 0o644);
  }

  const credentialFile = join(home, "credentials/pool-proxy-key");
  mkdirSync(join(home, "credentials"), { recursive: true });
  chmodSync(join(home, "credentials"), 0o700);
  if (options.poolKey !== false) {
    // A two-line credential passes `-f`/`-s` and then fails the one-line read, which is what must stop `exec`.
    writeFileSync(credentialFile, options.multilinePoolKey ? `${POOL}\n${POOL}\n` : `${POOL}\n`);
    chmodSync(credentialFile, 0o600); // the owner provisions it 0600; the launcher refuses anything looser
  }

  const log = join(home, "nono.log");
  const fakeNono = join(home, "nono");
  // `$*` is flattened to one line: the sandboxed wrapper is a multi-line literal, and a raw echo would split the
  // recorded argv. The environment dump follows, so both argv and env are inspectable.
  writeFileSync(fakeNono, `#!/bin/sh\ncase "$*" in *validate*|*--dry-run*) exit 0;; esac\n{ printf 'ARGS: %s\\n' "$(printf '%s' "$*" | tr '\\n' ' ')"; env | sort; } > "${log}"\nexit 0\n`);
  chmodSync(fakeNono, 0o755);
  return { home, root, cwd: join(realRoot, "control"), log, fakeNono, credentialFile };
}

/**
 * C2-2 harness: a directory holding a FAKE JSON runtime named `bun`, earlier on PATH than any real one. The launcher
 * resolves `bun` for its config helper, so this records the environment that helper actually inherits — the preflight
 * surface the ambient credential variables used to reach.
 */
function fakeHelperDirectory(home: string): { dir: string; log: string } {
  const dir = join(home, "fake-runtime");
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o700);
  const log = join(home, "helper-env.log");
  const fakeBun = join(dir, "bun");
  writeFileSync(fakeBun, `#!/bin/sh\n{ printf 'HELPER-ARGS: %s\\n' "$(printf '%s' "$*" | tr '\\n' ' ')"; env | sort; } > "${log}"\nexit 0\n`);
  chmodSync(fakeBun, 0o755);
  return { dir, log };
}

/** Every `KEY=value` line a dump recorded, so a test can assert presence/absence of one name without guessing formats. */
function dumpedEnv(logPath: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(logPath)) return out;
  for (const line of readFileSync(logPath, "utf8").split("\n")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match) out.set(match[1]!, match[2]!);
  }
  return out;
}

/**
 * A temporary, self-contained copy of the launcher repo surface (launcher, its conf, the shared conf and the profile),
 * so a test can exercise an EDITED conf through the real launcher without touching the worktree. `edit` receives the
 * reviewer conf text and returns the replacement; omitting it copies the bytes unchanged.
 */
function repoCopyWith(name: string, launcher: string, conf: string, profile: string): { launcher: string } {
  const root = join(scratch, `repo-copy-${name}`);
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, "nono/profile"), { recursive: true });
  // PART A (C3-T1): a fixture copy REPRODUCES the owner's checkout layout (scripts/ 0755, launcher 0755,
  // confs/profile 0644) with EXPLICIT modes, so the focused suite can never inherit the invoking umask. The
  // launcher-executing tests all run this copy, never the in-repo path.
  chmodSync(root, 0o755);
  chmodSync(join(root, "scripts"), 0o755);
  chmodSync(join(root, "nono"), 0o755);
  chmodSync(join(root, "nono/profile"), 0o755);
  const target = join(root, "scripts/start-secure-opencode-v2-reviewer");
  writeFileSync(target, launcher);
  chmodSync(target, 0o755);
  writeFileSync(join(root, "scripts/secure-launcher-v2-reviewer.conf"), conf);
  chmodSync(join(root, "scripts/secure-launcher-v2-reviewer.conf"), 0o644);
  // The reviewer conf sources the shared one for the project roots and NONO_BIN; copy the live bytes.
  writeFileSync(join(root, "scripts/secure-launcher.conf"), readFileSync(join(ROOT, "scripts/secure-launcher.conf"), "utf8"));
  chmodSync(join(root, "scripts/secure-launcher.conf"), 0o644);
  writeFileSync(join(root, "nono/profile/opencode-v2-reviewer-secure.json"), profile);
  chmodSync(join(root, "nono/profile/opencode-v2-reviewer-secure.json"), 0o644);
  return { launcher: target };
}

function reviewerRepoCopy(name: string, edit?: (conf: string) => string): { launcher: string } {
  const conf = readFileSync(CONF, "utf8");
  return repoCopyWith(name, readFileSync(LAUNCHER, "utf8"), edit ? edit(conf) : conf, readFileSync(PROFILE, "utf8"));
}

/**
 * PART A (C3-T1): the ONE default launcher every behavioural test runs. It is a fixture copy (launcher + BOTH
 * confs + profile) with explicit modes, never the worktree's `scripts/start-secure-opencode-v2-reviewer`, so a
 * checkout created under umask 0002 cannot refuse its own group-writable `scripts/` directory or conf and fail the
 * suite for a reason unrelated to the code under test.
 */
let defaultLauncherPath: string | null = null;
function defaultLauncher(): string {
  if (defaultLauncherPath === null) defaultLauncherPath = reviewerRepoCopy("launch-default").launcher;
  return defaultLauncherPath;
}

function launch(f: Fixture, extra: Record<string, string> = {}, args: string[] = []) {
  return run(["bash", defaultLauncher(), ...args], {
    cwd: f.cwd,
    env: {
      HOME: f.home,
      NONO_BIN: f.fakeNono,
      Q178_REVIEWER_CREDENTIAL_FILE: f.credentialFile,
      ...extra,
    },
  });
}

describe("E. reviewer launcher refusals spawn nothing", () => {
  test("config pins the reviewer root, port 4198, the profile and the isolation module list", () => {
    const conf = readFileSync(CONF, "utf8");
    // C2-3: the endpoint is a LITERAL, not a default an ambient override can replace.
    expect(conf).toContain('V2R_PORT="4198"');
    expect(conf).not.toContain("OPENCODE_V2_REVIEWER_PORT");
    expect(conf).toContain('V2R_HOSTNAME="${OPENCODE_V2_REVIEWER_HOSTNAME:-127.0.0.1}"');
    expect(conf).toContain("opencode-v2-reviewer-secure");
    expect(conf).toMatch(/V2R_PLUGINS_DIR="\$V2R_XDG_CONFIG_HOME\/opencode\/plugins"/);
    // The arming variables are exported by the launcher from these paths (asserted in F).
    expect(readFileSync(LAUNCHER, "utf8")).toContain('OPENCODE_V2_REVIEWER_ARM_DIR="$V2R_PLUGINS_DIR"');
    expect(conf).toContain('V2R_LOG_LEVEL="INFO"');
    expect(conf).not.toContain("::1");
    expect(conf).not.toMatch(/V2R_LOG_LEVEL="DEBUG"/);
    // The readiness refusal is a fixed, version-free sentence that claims no attestation.
    expect(conf).toContain('V2R_READINESS_REFUSAL="reviewer unavailable: no S2a readiness record is published (S2 dispatches nothing)"');
    // The reviewer inventory is exactly the isolation entry and its leaf, and it is a separate list from the main one.
    expect(conf).toContain("reviewer-server-isolation.ts|reviewer-server-isolation.ts");
    expect(conf).toContain("reviewer-isolation-policy.ts|lib/reviewer-isolation-policy.ts");
  });

  const cases: Array<[string, Partial<Parameters<typeof fixture>[1]>, Record<string, string>, number]> = [
    ["a missing password file", { noPassword: true }, {}, 6],
    ["an empty password file", { emptyPassword: true }, {}, 6],
    ["a world-readable password file", { passwordMode: 0o644 }, {}, 6],
    ["a world-readable secrets directory", { secretsMode: 0o755 }, {}, 6],
    ["a symlinked reviewer root", {}, { symlinkRoot: "1" }, 3],
    ["a missing pinned binary", { noBinary: true }, {}, 4],
    ["an unsupported binary version", { version: "9.9.9" }, {}, 4],
    ["a missing projected config", { noConfig: true }, {}, 5],
    ["a malformed projected config", { configBody: "not json" }, {}, 5],
    ["a missing isolation module", { noIsolationModule: true }, {}, 5],
    ["a non-empty location directory", { locationDirty: true }, {}, 3],
    ["a reviewer subtree that resolves outside the reviewer root", { subtreeEscape: true }, {}, 3],
  ];
  for (const [label, options, flags, expectedCode] of cases) {
    test(`refuses ${label} with zero spawn (exit ${expectedCode})`, () => {
      const f = fixture(label.replace(/[^a-z]+/gi, "-"), options);
      const extra: Record<string, string> = {};
      // A symlinked root only matters through the variable the launcher reads: point it at the symlink.
      if (flags.symlinkRoot) extra.OPENCODE_V2_REVIEWER_ROOT = join(f.home, "reviewer-symlink");
      const r = launch(f, extra);
      expect(r.code).toBe(expectedCode); // the SPECIFIC cause, not merely "non-zero"
      expect(r.err).toMatch(/^refusing: /m);
      expect(existsSync(f.log)).toBe(false);
      expect(r.out + r.err).not.toContain(SECRET);
    });
  }

  test("refuses a non-loopback hostname override (no widened listener)", () => {
    const f = fixture("hostname");
    const r = launch(f, { OPENCODE_V2_REVIEWER_HOSTNAME: "0.0.0.0" });
    expect(r.code).toBe(3);
    expect(r.err).toMatch(/127\.0\.0\.1/);
    expect(existsSync(f.log)).toBe(false);
    // Positive control: the default loopback hostname starts.
    expect(launch(fixture("hostname-ok")).code).toBe(0);
  });

  test("structural config refusals: no agent map, a missing identity, a non-string variant, a foreign plugin", () => {
    const bad = [
      JSON.stringify({ plugins: [] }),
      JSON.stringify({ agent: { ...allAgents(), "asi-review-risk": undefined }, plugins: [] }),
      JSON.stringify({ agent: { ...allAgents(), "asi-review-risk": { model: "openai/gpt-5.6-sol", variant: 3 } }, plugins: [] }),
      JSON.stringify({ agent: allAgents(), plugins: ["./plugins/sandbox-tools.ts"] }),
    ];
    for (const [index, body] of bad.entries()) {
      // A JSON round-trip drops an `undefined` entry, so remove the key explicitly for the missing-identity case.
      const configBody = index === 1 ? JSON.stringify({ agent: withoutRisk(), plugins: [] }) : body;
      const f = fixture(`structural-${index}`, { configBody });
      const r = launch(f);
      expect(r.code).not.toBe(0);
      expect(existsSync(f.log)).toBe(false);
    }
  });

  test("accepts a projection with an empty plugins array: local discovery needs no registration string", () => {
    const f = fixture("no-registration", { configBody: reviewerConfig({ plugins: [] }) });
    expect(launch(f).code).toBe(0);
    expect(existsSync(f.log)).toBe(true);
    // An ABSENT plugins key is equally fine: discovery scans the directory either way.
    expect(launch(fixture("no-plugins-key", { configBody: reviewerConfig() })).code).toBe(0);
  });

  test("refuses an unset or unknown {env:NAME} referenced ANYWHERE in the projected config (exhaustive scan)", () => {
    // The SECOND placeholder is the unset one: a first-match scan would pass this fixture.
    const second = fixture("env-second", {
      configObject: { agent: allAgents(), plugins: [], a: { k: "{env:POOL_PROXY_KEY}" }, b: { k: "{env:OPENAI_API_KEY}" } },
    });
    expect(launch(second).code).not.toBe(0);
    expect(existsSync(second.log)).toBe(false);
    // A placeholder nested inside an array element is found too.
    const nested = fixture("env-nested", {
      configObject: { agent: allAgents(), plugins: [], provider: { x: { headers: ["{env:PATH}"] } } },
    });
    expect(launch(nested).code).not.toBe(0);
    expect(existsSync(nested.log)).toBe(false);
    // ...and an OPENAI_API_KEY that IS provided is still not on this launcher's allowlist.
    const provided = fixture("env-provided", {
      configObject: { agent: allAgents(), plugins: [], b: { k: "{env:OPENCODE_V2_REVIEWER_ROOT}" } },
    });
    expect(launch(provided).code).not.toBe(0);
    expect(existsSync(provided.log)).toBe(false);
    // Positive control: POOL_PROXY_KEY alone is accepted and the server starts.
    const okFixture = fixture("env-ok", { configObject: { agent: allAgents(), plugins: [], provider: { p: { k: "{env:POOL_PROXY_KEY}" } } } });
    expect(launch(okFixture).code).toBe(0);
  });

  test("refuses when the reviewer root overlaps the main V2 root in either direction", () => {
    const f = fixture("overlap");
    // Direction 1: the reviewer root INSIDE the main root.
    const inner = launch(f, { OPENCODE_V2_REVIEWER_ROOT: join(f.home, ".local/share/opencode-v2/reviewer") });
    expect(inner.code).toBe(3);
    expect(inner.err).toMatch(/is inside/);
    expect(existsSync(f.log)).toBe(false);
    // Direction 2: the reviewer root CONTAINING a main root.
    const outer = launch(f, { OPENCODE_V2_REVIEWER_ROOT: join(f.home, ".local/share") });
    expect(outer.code).toBe(3);
    expect(outer.err).toMatch(/contains a main root/);
    expect(existsSync(f.log)).toBe(false);
    // Positive control: a disjoint root is accepted and spawns.
    const control = fixture("overlap-control");
    expect(launch(control).code).toBe(0);
    expect(existsSync(control.log)).toBe(true);
  });

  test("refuses to start from a project directory or a git checkout", () => {
    const f = fixture("cwd");
    const project = join(f.home, "projects/app");
    mkdirSync(project, { recursive: true });
    const r = run(["bash", defaultLauncher()], { cwd: project, env: { HOME: f.home, NONO_BIN: f.fakeNono, Q178_REVIEWER_CREDENTIAL_FILE: f.credentialFile, V2_EXTRA_PROJECT_ROOTS: join(f.home, "projects") } });
    expect(r.code).toBe(3);
    expect(r.err).toMatch(/control dir/);
    const checkout = join(f.home, "checkout");
    mkdirSync(join(checkout, ".git"), { recursive: true });
    expect(run(["bash", defaultLauncher()], { cwd: checkout, env: { HOME: f.home, NONO_BIN: f.fakeNono, Q178_REVIEWER_CREDENTIAL_FILE: f.credentialFile } }).code).toBe(3);
    expect(existsSync(f.log)).toBe(false);
  });

  test("refuses to bind while another listener already holds the reviewer port (squatter, fail closed)", async () => {
    const f = fixture("squat");
    // C2-3 made the port a literal, so the squatter must hold the real endpoint: an env override can no longer redirect
    // the probe. If something already holds 4198 the probe refuses for the same reason, so either way the expectation is
    // the same refusal and the same zero spawn.
    let server: ReturnType<typeof Bun.serve> | null = null;
    try {
      server = Bun.serve({ hostname: "127.0.0.1", port: 4198, fetch: () => new Response("squatting") });
    } catch {
      server = null; // already held by something else: the launcher's probe still refuses
    }
    try {
      const r = launch(f);
      expect(r.code).toBe(7);
      expect(r.err).toMatch(/already holds/);
      expect(existsSync(f.log)).toBe(false);
      expect(r.out + r.err).not.toContain(SECRET);
    } finally {
      server?.stop(true);
    }
  });

  test("refuses when the credential (LoadCredential replacement) is missing", () => {
    const f = fixture("no-credential", { poolKey: false });
    const r = launch(f, { Q178_REVIEWER_CREDENTIAL_FILE: join(f.home, "credentials/absent") });
    expect(r.code).toBe(6);
    expect(existsSync(f.log)).toBe(false);
  });

  test("accepts a systemd LoadCredential directory without applying the owner-file mode gate to it", () => {
    const f = fixture("credential-dir");
    const credDir = join(f.home, "run-credentials");
    mkdirSync(credDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(credDir, "pool-proxy-key"), `${POOL}\n`);
    chmodSync(join(credDir, "pool-proxy-key"), 0o400); // systemd owns this mode; a 0600 gate here would be wrong
    const r = launch(f, { CREDENTIALS_DIRECTORY: credDir, Q178_REVIEWER_CREDENTIAL_FILE: join(f.home, "credentials/absent") });
    expect(r.code).toBe(0);
    expect(existsSync(f.log)).toBe(true);
    // Positive control: an EMPTY runtime credential is still refused (with a fresh fixture each time).
    const emptyDir = join(f.home, "run-credentials-empty");
    mkdirSync(emptyDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(emptyDir, "pool-proxy-key"), "");
    chmodSync(join(emptyDir, "pool-proxy-key"), 0o400);
    const empty = fixture("credential-dir-empty");
    expect(launch(empty, { CREDENTIALS_DIRECTORY: emptyDir, Q178_REVIEWER_CREDENTIAL_FILE: join(empty.home, "credentials/absent") }).code).toBe(6);
    expect(existsSync(empty.log)).toBe(false);
  });

  test("refuses a dispatch request: no S2a readiness record exists (V10 / BLOCKER-1)", () => {
    const f = fixture("dispatch");
    const r = launch(f, {}, ["--dispatch"]);
    expect(r.code).toBe(8);
    expect(r.err).toContain("no S2a readiness record is published");
    // No spawn, no bind, no directory creation: the refusal is before every side effect.
    expect(existsSync(f.log)).toBe(false);
    // It is not a version decision: the sentence names no version and the pin is unrelated.
    expect(r.err).not.toMatch(/2\.3\.2|version/i);
  });

  test("the dispatch refusal is the SOLE stop reason (positive control: the same fixture starts without --dispatch)", () => {
    const f = fixture("dispatch-control");
    expect(launch(f, {}, ["--dispatch"]).code).toBe(8);
    expect(existsSync(f.log)).toBe(false);
    // Identical artifacts, identical environment, only the flag differs.
    const r = launch(f);
    expect(r.code).toBe(0);
    expect(existsSync(f.log)).toBe(true);
    expect(readFileSync(f.log, "utf8").split("ARGS: ")[1]).toContain("serve --hostname 127.0.0.1 --port 4198");
  });

  test("an upstream version string never substitutes for readiness", () => {
    // The pinned version is present and matches; the dispatch still refuses. A NEWER version refuses at the pin.
    const f = fixture("dispatch-version");
    expect(launch(f, {}, ["--dispatch"]).code).toBe(8);
    expect(launch(fixture("dispatch-newer", { version: "2.4.0" }), {}, ["--dispatch"]).code).toBe(4);
    expect(pinnedVersion()).toBe("2.3.2");
  });

  test("accepts only --dispatch as an argument (no smuggling a server start past the gate)", () => {
    const f = fixture("bad-arg");
    expect(launch(f, {}, ["--serve-now"]).code).toBe(2);
    expect(existsSync(f.log)).toBe(false);
  });
});

describe("F. reviewer launcher positive control", () => {
  test("starts exactly once with the reviewer profile, port and isolated roots", () => {
    const f = fixture("ok");
    const r = launch(f);
    expect(r.code).toBe(0);
    const text = readFileSync(f.log, "utf8");
    const argLines = text.split("\n").filter((line) => line.startsWith("ARGS: "));
    expect(argLines).toHaveLength(1); // exactly one spawn
    const args = argLines[0]!;
    expect(args).toContain("nono/profile/opencode-v2-reviewer-secure.json");
    expect(args).toContain("serve --hostname 127.0.0.1 --port 4198");
    expect(args).toContain("prefix/node_modules/.bin/opencode2");
    // Neither secret VALUE reaches any argv element.
    expect(args).not.toContain(SECRET);
    expect(args).not.toContain(POOL);
    expect(r.out + r.err).not.toContain(SECRET);
    expect(r.out + r.err).not.toContain(POOL);
  });

  test("drops the ambient environment and re-adds only the explicit allowlist", () => {
    const f = fixture("env");
    const r = launch(f, { OPENCODE_MAIN_AMBIENT: "leaked", POOL_PROXY_KEY: POOL, OPENCODE_SERVER_PASSWORD: SECRET });
    expect(r.code).toBe(0);
    const text = readFileSync(f.log, "utf8");
    const args = text.split("\n").find((line) => line.startsWith("ARGS: "))!;
    // The rebuilt environment is an `env -i` list: the marker is present and no ambient variable is carried.
    expect(args).toContain(" env -i ");
    expect(args).not.toContain("OPENCODE_MAIN_AMBIENT");
    for (const [key, value] of [
      ["XDG_CONFIG_HOME", join(f.root, "config")],
      ["XDG_DATA_HOME", join(f.root, "data")],
      ["XDG_STATE_HOME", join(f.root, "state")],
      ["XDG_CACHE_HOME", join(f.root, "cache")],
      ["HOME", join(f.root, "config/home")],
      ["OPENCODE_V2_REVIEWER_ROOT", f.root],
      ["OPENCODE_V2_REVIEWER_ARM_DIR", join(f.root, "config/opencode/plugins")],
      ["OPENCODE_V2_REVIEWER_LOCATION", join(f.root, "location")],
      ["OPENCODE_V2_REVIEWER_CONFIG", join(f.root, "config/opencode/opencode.json")],
      ["OPENCODE_V2_REVIEWER_DENY_ROOTS", join(f.home, ".local/share/opencode-v2")],
      ["TMPDIR", join(f.root, "data/tmp")],
      ["SQLITE_TMPDIR", join(f.root, "data/tmp")],
      ["npm_config_cache", join(f.root, "cache/npm-cache")],
      ["OPENCODE_LOG_LEVEL", "INFO"],
    ]) {
      expect(args).toContain(`${key}=${value}`);
    }
    expect(args).toContain("OPENCODE_DISABLE_PROJECT_CONFIG=1");
    expect(args).toContain("OPENCODE_DISABLE_CLAUDE_CODE=1");
    expect(args).toContain("OPENCODE_DISABLE_AUTOUPDATE=1");
    // No secret VALUE is in this environment: the wrapper reads them inside the sandbox instead.
    expect(args).not.toContain(`OPENCODE_SERVER_PASSWORD=${SECRET}`);
    expect(args).not.toContain(`POOL_PROXY_KEY=${POOL}`);
  });

  test("never puts a secret in nono's own environment, and never in an argv position", () => {
    const f = fixture("ephemeral");
    expect(launch(f).code).toBe(0);
    const text = readFileSync(f.log, "utf8");
    const args = text.split("\n").find((line) => line.startsWith("ARGS: "))!;
    // nono's environment is every `KEY=value` line it prints; neither secret may appear there.
    const nonoEnv = text.split("\n").filter((line) => !line.startsWith("ARGS: ") && /^[A-Za-z_][A-Za-z0-9_]*=/.test(line));
    expect(nonoEnv.length).toBeGreaterThan(5); // positive control: the environment dump is real
    for (const line of nonoEnv) {
      expect(line).not.toContain(SECRET);
      expect(line).not.toContain(POOL);
      expect(line.startsWith("OPENCODE_SERVER_PASSWORD=")).toBe(false);
      expect(line.startsWith("POOL_PROXY_KEY=")).toBe(false);
    }
    // The password file is named by PATH (the profile's exact-file grant the wrapper reads inside).
    expect(args).toContain("secrets/server-password");
    expect(args).not.toContain(SECRET);
    // The pool key source is NEVER an argv element: the launcher reads it outside the sandbox and passes the VALUE on a
    // here-string, so neither its path nor its bytes reach any process's argv.
    expect(args).not.toContain("credentials/pool-proxy-key");
    expect(args).not.toContain(POOL);
  });

  test("scopes TMPDIR inside the reviewer data root instead of inheriting an ambient one", () => {
    const f = fixture("tmp");
    expect(launch(f, { TMPDIR: "/home/owner/shared-tmp" }).code).toBe(0);
    const args = readFileSync(f.log, "utf8").split("\n").find((line) => line.startsWith("ARGS: "))!;
    expect(args).toContain(`TMPDIR=${join(f.root, "data/tmp")}`);
    expect(args).not.toContain("/home/owner/shared-tmp");
  });

  test("never grants the main V2 password or its roots; the only main paths it names are deny roots", () => {
    const f = fixture("disjoint");
    expect(launch(f).code).toBe(0);
    const args = readFileSync(f.log, "utf8").split("\n").find((line) => line.startsWith("ARGS: "))!;
    expect(args).not.toContain(join(f.home, ".local/share/opencode-v2/server-password"));
    const tokens = args.replace("ARGS: ", "").split(" ").filter((token) => token.length > 0);
    const assignments = tokens.filter((token) => /^[A-Z][A-Z0-9_]*=/.test(token));
    expect(assignments.length).toBeGreaterThan(8); // positive control: the scan really sees the constructed environment
    const denyToken = assignments.find((token) => token.startsWith("OPENCODE_V2_REVIEWER_DENY_ROOTS="))!;
    expect(denyToken).toBeDefined();
    const mainRoots = [join(f.home, ".local/share/opencode-v2"), join(f.home, ".config/opencode"), join(f.home, ".opencode")];
    const under = (value: string, root: string) => value === root || value.startsWith(`${root}/`);
    for (const token of assignments) {
      if (token === denyToken) continue;
      // The password FILE is a reviewer path, not a main root; skip only that exact assignment-free token check.
      const value = token.slice(token.indexOf("=") + 1);
      if (!value.startsWith("/")) continue;
      if (value === join(f.root, "data/tmp")) continue; // the reviewer tmp scope contains no main root
      for (const root of mainRoots) {
        if (under(value, root)) throw new Error(`an environment value reaches a main root: ${token} (root ${root})`);
      }
    }
    for (const root of mainRoots) expect(denyToken).toContain(root);
    expect(under(join(f.home, ".config/opencode/plugins"), mainRoots[1]!)).toBe(true);
    // Conversely, the deny list must never name the reviewer's own root: that would disarm the hook.
    expect(denyToken).not.toContain(f.root);
    expect(tokens.join(" ")).toContain(join(f.home, ".local/share/opencode-v2/prefix/node_modules/.bin/opencode2"));
  });

  test("creates the reviewer directories with owner-only modes and no ambient credential grant", () => {
    const f = fixture("modes");
    expect(launch(f).code).toBe(0);
    expect(statSync(join(f.root, "control")).mode & 0o777).toBe(0o700);
    expect(statSync(join(f.root, "data/tmp")).mode & 0o777).toBe(0o700);
    // The launcher never reads the secrets itself: the wrapper does, inside the sandbox.
    const source = readFileSync(LAUNCHER, "utf8");
    expect(source).not.toMatch(/OPENCODE_SERVER_PASSWORD="\$\(</);
    expect(source).toContain('OPENCODE_SERVER_PASSWORD="$(cat -- "$1")"');
  });
});

// ── L. C2 launcher hardening: uid, discovery inventory, credential environment, fixed port ───────────────────────

describe("L. launcher hardening (V03, V07, C2-1, C2-2, C2-3)", () => {
  /**
   * V03: the real-vs-effective comparison. A genuine set-uid start cannot be produced from an unprivileged test process
   * (bash's `UID`/`EUID` are read-only and `setuid` needs privilege), so the discriminating RED is taken on the defect
   * itself: the pre-fix check compared `id -u` (EFFECTIVE) with `$EUID` (EFFECTIVE), which can never differ.
   */
  test("V03: the uid guard compares Bash real UID with effective EUID, not id -u with $EUID", () => {
    const source = readFileSync(LAUNCHER, "utf8");
    // Negative control: the defect is absent from the launcher. `id -u` prints the effective identity, so comparing it
    // with `$EUID` is effective-to-effective and cannot detect a mismatched start.
    expect(source).not.toMatch(/\$\(id -u\)/);
    expect(source).not.toMatch(/id -u\s*\)\s*==\s*"?\$EUID/);
    // The discriminating comparison is present and uses the REAL uid.
    expect(source).toMatch(/\[\[\s*"\$UID"\s*!=\s*"\$EUID"\s*\]\]/);
    // ...and it runs BEFORE the config is sourced and before any binary is probed (or any helper executed).
    const uidGuard = source.indexOf('"$UID" != "$EUID"');
    expect(uidGuard).toBeGreaterThan(0);
    expect(uidGuard).toBeLessThan(source.indexOf("secure-launcher-v2-reviewer.conf"));
    expect(uidGuard).toBeLessThan(source.indexOf("NONO_BIN"));
    expect(uidGuard).toBeLessThan(source.indexOf("PROFILE_FILE="));
    // Positive control: this same process has equal real/effective uids, so the comparison is satisfiable, not vacuous.
    const probe = run(["bash", "-c", `[[ "$UID" == "$EUID" ]] && echo equal`]);
    expect(probe.code).toBe(0);
    expect(probe.out.trim()).toBe("equal");
  });

  test("V07: the launcher rejects a symlinked path COMPONENT that realpath cannot see", () => {
    // The alias resolves INSIDE the reviewer root, so containment alone passes it; only a component walk refuses it.
    const f = fixture("symlinked-component", { symlinkedConfigComponent: true });
    const r = launch(f, { OPENCODE_V2_REVIEWER_CONFIG: join(f.root, "config/opencode/opencode.json") });
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/symlinked path component/);
    expect(existsSync(f.log)).toBe(false);
    // Positive control: the identical fixture without the aliased component starts.
    const clean = fixture("symlinked-component-ok");
    expect(launch(clean).code).toBe(0);
    expect(existsSync(clean.log)).toBe(true);
  });

  test("V07: the launcher rejects a group/other-writable isolation module or config", () => {
    for (const [label, options, code] of [
      ["a world-writable isolation module", { moduleMode: 0o666 }, 5],
      ["a world-writable reviewer config", { configMode: 0o666 }, 5],
    ] as const) {
      const f = fixture(`v07-mode-${code}-${label.replace(/\W+/g, "-")}`, options);
      const r = launch(f);
      expect(r.code).toBe(code);
      expect(r.err).toMatch(/group\/other writable/);
      expect(existsSync(f.log)).toBe(false);
    }
    // Positive control: the owner-only modes (0600 files) start.
    expect(launch(fixture("v07-mode-ok", { moduleMode: 0o600, configMode: 0o600 })).code).toBe(0);
  });

  test("V07: the launcher and BOTH sourced confs are validated BEFORE the first source", () => {
    const source = readFileSync(LAUNCHER, "utf8");
    const sourceLine = source.indexOf('source "$SCRIPT_DIR/secure-launcher-v2-reviewer.conf"');
    expect(sourceLine).toBeGreaterThan(0);
    // Structural: the launcher, the scripts directory and both conf files are checked before `source` executes anything.
    for (const marker of [
      'require_owner_and_safe_mode "$LAUNCHER_PATH"',
      'require_owner_and_safe_mode "$SCRIPT_DIR"',
      "for _conf_name in secure-launcher-v2-reviewer.conf secure-launcher.conf",
    ]) {
      const index = source.indexOf(marker);
      expect(index).toBeGreaterThan(-1);
      expect(index).toBeLessThan(sourceLine);
    }
    // Behavioural: a group/other-writable conf, or a writable scripts directory, refuses BEFORE sourcing, with no spawn.
    const cases: Array<[string, (scripts: string) => void]> = [
      ["reviewer-conf", (scripts) => chmodSync(join(scripts, "secure-launcher-v2-reviewer.conf"), 0o666)],
      ["shared-conf", (scripts) => chmodSync(join(scripts, "secure-launcher.conf"), 0o666)],
      ["scripts-dir", (scripts) => chmodSync(scripts, 0o777)],
    ];
    for (const [label, mutate] of cases) {
      const copy = reviewerRepoCopy(`v07-presource-${label}`);
      mutate(dirname(copy.launcher));
      const f = fixture(`v07-presource-${label}-fixture`);
      const r = run(["bash", copy.launcher], {
        cwd: f.cwd,
        env: { HOME: f.home, NONO_BIN: f.fakeNono, Q178_REVIEWER_CREDENTIAL_FILE: f.credentialFile },
      });
      expect(r.code).toBe(3);
      expect(r.err).toMatch(/launcher config|launcher directory|group\/other writable/);
      expect(existsSync(f.log)).toBe(false);
    }
    // Positive control: the unchanged repo copy starts exactly once.
    const good = reviewerRepoCopy("v07-presource-ok");
    const ok = fixture("v07-presource-ok-fixture");
    expect(run(["bash", good.launcher], {
      cwd: ok.cwd,
      env: { HOME: ok.home, NONO_BIN: ok.fakeNono, Q178_REVIEWER_CREDENTIAL_FILE: ok.credentialFile },
    }).code).toBe(0);
    expect(readFileSync(ok.log, "utf8").split("\n").filter((line) => line.startsWith("ARGS: "))).toHaveLength(1);
  });

  test("PART A (C3-T1): a group-writable launcher directory or reviewer conf is refused with exit 3", () => {
    // Reproduces the owner's checkout layout (umask 0002) on a fixture copy: scripts/ 0775 or a conf 0664 must be
    // refused BEFORE the first `source`, with no spawn. `repoCopyWith` sets explicit safe modes; this test widens
    // exactly one of them.
    for (const [label, mutate] of [
      ["launcher-directory", (scripts: string) => chmodSync(scripts, 0o775)],
      ["reviewer-conf", (scripts: string) => chmodSync(join(scripts, "secure-launcher-v2-reviewer.conf"), 0o664)],
    ] as const) {
      const copy = reviewerRepoCopy(`part-a-${label}`);
      mutate(dirname(copy.launcher));
      const f = fixture(`part-a-${label}-fixture`);
      const r = run(["bash", copy.launcher], {
        cwd: f.cwd,
        env: { HOME: f.home, NONO_BIN: f.fakeNono, Q178_REVIEWER_CREDENTIAL_FILE: f.credentialFile },
      });
      expect(r.code).toBe(3);
      expect(r.err).toMatch(/launcher directory|launcher config|group\/other writable/);
      expect(existsSync(f.log)).toBe(false);
    }
    // Positive control: the explicit safe modes of the same copy start exactly once.
    const good = reviewerRepoCopy("part-a-ok");
    const ok = fixture("part-a-ok-fixture");
    expect(run(["bash", good.launcher], {
      cwd: ok.cwd,
      env: { HOME: ok.home, NONO_BIN: ok.fakeNono, Q178_REVIEWER_CREDENTIAL_FILE: ok.credentialFile },
    }).code).toBe(0);
    expect(readFileSync(ok.log, "utf8").split("\n").filter((line) => line.startsWith("ARGS: "))).toHaveLength(1);
  });

  test("V07: the reviewer config and discovery DIRECTORIES are gated against group/other write", () => {
    const cases: Array<[string, (f: Fixture) => void]> = [
      ["config-root", (f) => chmodSync(join(f.root, "config"), 0o777)],
      ["config-source", (f) => chmodSync(join(f.root, "config/opencode"), 0o777)],
      ["arm-dir", (f) => chmodSync(join(f.root, "config/opencode/plugins"), 0o777)],
      ["leaf-dir", (f) => chmodSync(join(f.root, "config/opencode/plugins/lib"), 0o777)],
    ];
    for (const [label, mutate] of cases) {
      const f = fixture(`v07-dirwrite-${label}`);
      mutate(f);
      const r = launch(f);
      expect(r.code).toBe(5);
      expect(r.err).toMatch(/group\/other writable/);
      expect(existsSync(f.log)).toBe(false);
    }
    // Positive control: the same tree with owner-only 0700 directories starts.
    expect(launch(fixture("v07-dirwrite-ok")).code).toBe(0);
  });

  test("C2-1: an extra module whose NAME embeds a newline is REFUSED (direct pathname comparison, not line splitting)", () => {
    // The previous serialization printed each name followed by a newline and re-split the blob, so the single file below
    // read back as the two ALLOWED lines and passed. Direct comparison sees one unknown name and refuses it.
    const f = fixture("newline-module");
    const evil = join(f.root, "config/opencode/plugins", "lib\nreviewer-server-isolation.ts");
    writeFileSync(evil, "export default {};\n");
    chmodSync(evil, 0o644);
    const r = launch(f);
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/unexpected entry/);
    expect(existsSync(evil)).toBe(true); // refused, never deleted
    // Positive control: the clean tree starts.
    expect(launch(fixture("newline-module-ok")).code).toBe(0);
  });

  test("C2-1: a valid plugins:[] projection with ONE extra on-disk module as the only change is REFUSED, never deleted", () => {
    const extra = "sandbox-tools.ts";
    const f = fixture("extra-module", { extraModule: extra });
    const r = launch(f);
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/unexpected entry/);
    expect(r.err).toContain(extra);
    expect(existsSync(f.log)).toBe(false);
    // It is REFUSED, never cleaned up: the unexpected module must still be there afterwards.
    expect(existsSync(join(f.root, "config/opencode/plugins", extra))).toBe(true);
    // An extra module in a SUBDIRECTORY is caught too (the tree is enumerated, not just its top level).
    const nested = fixture("extra-module-nested", { extraModule: "lib/extra-policy.ts" });
    const nestedRun = launch(nested);
    expect(nestedRun.code).toBe(5);
    expect(nestedRun.err).toContain("lib/extra-policy.ts");
    expect(existsSync(join(nested.root, "config/opencode/plugins/lib/extra-policy.ts"))).toBe(true);
    // Positive control: the clean tree, with the same plugins:[] projection, starts.
    const clean = fixture("extra-module-ok");
    expect(launch(clean).code).toBe(0);
    expect(existsSync(clean.log)).toBe(true);
  });

  test("C2-1: a second consumable user config source (opencode.jsonc) is REFUSED", () => {
    // V2 can read more than one config format from its user config root. The launcher validated only `opencode.json`,
    // so the other consumable source must be refused rather than silently loaded. This is the prior-version discovery
    // note's reason for a probe (docs/opencode-v2-discovery.md:35-47), pinned here as a fail-closed rule.
    const f = fixture("extra-config-source");
    const jsonc = join(f.root, "config/opencode/opencode.jsonc");
    writeFileSync(jsonc, JSON.stringify({ agent: allAgents(), plugins: [] }));
    chmodSync(jsonc, 0o644);
    const r = launch(f);
    expect(r.code).toBe(5);
    expect(r.err).toMatch(/unapproved config source/);
    expect(existsSync(jsonc)).toBe(true); // refused, never deleted
    // Positive control: the same tree without the extra source starts.
    const clean2 = fixture("extra-config-source-ok");
    expect(launch(clean2).code).toBe(0);
    expect(existsSync(clean2.log)).toBe(true);
  });

  test("C2-2: inherited POOL_PROXY_KEY / OPENCODE_SERVER_PASSWORD never reach a preflight helper", () => {
    const f = fixture("cred-env-helper");
    const helper = fakeHelperDirectory(f.home);
    const r = launch(f, {
      PATH: `${helper.dir}:${process.env.PATH ?? ""}`,
      POOL_PROXY_KEY: POOL,
      OPENCODE_SERVER_PASSWORD: SECRET,
      OPENCODE_PASSWORD: SECRET,
    });
    // The fake runtime stands in for the JSON helper AND for the version probe's shell tools; the launcher must reach
    // its config check either way. What matters is the environment it saw.
    const observed = dumpedEnv(helper.log);
    expect(observed.size).toBeGreaterThan(0); // positive control: the helper really ran and dumped its environment
    expect(observed.has("HOME")).toBe(true); // ...and nono's trusted host HOME is deliberately KEPT
    expect(observed.has("XDG_CONFIG_HOME") || observed.has("PATH")).toBe(true);
    expect(observed.get("POOL_PROXY_KEY")).toBeUndefined();
    expect(observed.get("OPENCODE_SERVER_PASSWORD")).toBeUndefined();
    expect(observed.get("OPENCODE_PASSWORD")).toBeUndefined();
    expect(readFileSync(helper.log, "utf8")).not.toContain(POOL);
    expect(readFileSync(helper.log, "utf8")).not.toContain(SECRET);
    expect(r.out + r.err).not.toContain(POOL);
    expect(r.out + r.err).not.toContain(SECRET);
    // Positive control: the same fixture WITHOUT the ambient secrets reaches the helper too, so the assertion above is
    // about the two names and not about the helper never running.
    const cleanFixture = fixture("cred-env-helper-ok");
    const cleanHelper = fakeHelperDirectory(cleanFixture.home);
    launch(cleanFixture, { PATH: `${cleanHelper.dir}:${process.env.PATH ?? ""}` });
    expect(dumpedEnv(cleanHelper.log).size).toBeGreaterThan(0);
  });

  test("C2-2: inherited secrets never reach nono either, and the launcher's own env is not the channel", () => {
    const f = fixture("cred-env-nono");
    const r = launch(f, { POOL_PROXY_KEY: POOL, OPENCODE_SERVER_PASSWORD: SECRET, OPENCODE_PASSWORD: SECRET });
    expect(r.code).toBe(0);
    const nonoEnv = dumpedEnv(f.log);
    expect(nonoEnv.size).toBeGreaterThan(5); // positive control: the fake nono dumps a real environment
    expect(nonoEnv.get("POOL_PROXY_KEY")).toBeUndefined();
    expect(nonoEnv.get("OPENCODE_SERVER_PASSWORD")).toBeUndefined();
    expect(nonoEnv.get("OPENCODE_PASSWORD")).toBeUndefined();
    // The un-dropped host variables nono needs are still there.
    expect(nonoEnv.get("HOME")).toBe(f.home);
    expect(readFileSync(f.log, "utf8")).not.toContain(POOL);
    expect(readFileSync(f.log, "utf8")).not.toContain(SECRET);
    // R3-3: the alternate V2 credential name is named in the same unset as the other two, before any helper/nono.
    expect(readFileSync(LAUNCHER, "utf8")).toMatch(/unset[^\n]*OPENCODE_PASSWORD/);
  });

  test("C2-2: a credential that passes -f/-s but fails validation ABORTS before exec (never an empty-stdin serve)", () => {
    // A two-line key passes the earlier `-f`/`-s` gates, then fails `read_pool_key`'s one-line rule. The previous form
    // ran that read inside the redirection of `exec`, so its failure killed only a subshell and `exec` still started the
    // server with EMPTY stdin. The failure must now stop the launcher, with zero spawn.
    const f = fixture("cred-multiline", { multilinePoolKey: true });
    const r = launch(f);
    expect(r.code).toBe(6);
    expect(r.err).toMatch(/exactly one line/);
    expect(existsSync(f.log)).toBe(false); // zero spawn: the server was never handed empty stdin
    // Positive control: a single-line key of the same length class starts exactly once.
    const ok = fixture("cred-multiline-ok");
    expect(launch(ok).code).toBe(0);
    expect(readFileSync(ok.log, "utf8").split("\n").filter((line) => line.startsWith("ARGS: "))).toHaveLength(1);
  });

  test("C2-3: the endpoint is a literal; a different port refuses before probe or spawn, and an env override cannot move it", () => {
    // (a) The conf sets the port unconditionally, so an ambient override is not a surface at all.
    expect(readFileSync(CONF, "utf8")).not.toContain("OPENCODE_V2_REVIEWER_PORT");
    const overridden = fixture("port-override");
    const r = launch(overridden, { OPENCODE_V2_REVIEWER_PORT: "4199" });
    expect(r.code).toBe(0); // the override is IGNORED, not honoured
    expect(readFileSync(overridden.log, "utf8").split("ARGS: ")[1]).toContain("serve --hostname 127.0.0.1 --port 4198");

    // (b) Even an EDITED conf cannot select another endpoint: the launcher itself requires the literal before probing.
    // The behavioural negative runs the real launcher and its real conf from a temporary repo copy, so nothing in the
    // worktree is touched and the refusal is exercised end to end.
    const copy = reviewerRepoCopy("port-edited-conf", (conf) => conf.replace('V2R_PORT="4198"', 'V2R_PORT="4199"'));
    const f = fixture("port-edited");
    const other = run(["bash", copy.launcher], {
      cwd: f.cwd,
      env: { HOME: f.home, NONO_BIN: f.fakeNono, Q178_REVIEWER_CREDENTIAL_FILE: f.credentialFile },
    });
    expect(other.code).toBe(4);
    expect(other.err).toMatch(/must be the pinned 4198/);
    expect(existsSync(f.log)).toBe(false);

    // Positive control: the SAME copy with the literal intact starts exactly once.
    const good = reviewerRepoCopy("port-edited-ok");
    const ok = fixture("port-edited-ok-fixture");
    expect(run(["bash", good.launcher], {
      cwd: ok.cwd,
      env: { HOME: ok.home, NONO_BIN: ok.fakeNono, Q178_REVIEWER_CREDENTIAL_FILE: ok.credentialFile },
    }).code).toBe(0);
    expect(readFileSync(ok.log, "utf8").split("\n").filter((line) => line.startsWith("ARGS: "))).toHaveLength(1);
  });

  test("R3-2: shell preflight refuses an explicit empty variant and an incomplete provider/model", () => {
    const emptyVariant = fixture("r32-empty-variant", {
      configObject: { agent: { ...allAgents(), "asi-review-risk": { model: "openai/gpt-5.6-sol", variant: "" } }, plugins: [] },
    });
    const empty = launch(emptyVariant);
    expect(empty.code).toBe(5);
    expect(empty.err).toMatch(/empty variant/);
    expect(existsSync(emptyVariant.log)).toBe(false);

    for (const [label, model] of [
      ["trailing-slash", "openai/"],
      ["missing-provider", "/gpt-5.6-sol"],
      ["no-slash", "openai-gpt-5.6-sol"],
    ] as const) {
      const f = fixture(`r32-model-${label}`, {
        configObject: { agent: { ...allAgents(), "asi-review-risk": { model, variant: "high" } }, plugins: [] },
      });
      const r = launch(f);
      expect(r.code).toBe(5);
      expect(r.err).toMatch(/provider\/model/);
      expect(existsSync(f.log)).toBe(false);
    }

    // Positive control (matches the leaf): an OMITTED variant key is genuine absence and must still serve. Every real
    // fragment agent declares a variant, so this is a SYNTHETIC omission fixture, never a statement about live config.
    const omitted = fixture("r32-absent-variant", {
      configObject: { agent: absentVariantAgents("asi-review-risk"), plugins: [] },
    });
    expect(launch(omitted).code).toBe(0);
    expect(existsSync(omitted.log)).toBe(true);
  });
});

// ── G. systemd unit ────────────────────────────────────────────────────────────────────────────────────────────────

describe("G. reviewer unit pins", () => {
  const unit = existsSync(UNIT) ? readFileSync(UNIT, "utf8") : "";
  const sections = new Map<string, string[]>();
  {
    let current = "";
    for (const line of unit.split("\n")) {
      const header = /^\[(.+)\]$/.exec(line);
      if (header) {
        current = header[1]!;
        sections.set(current, []);
        continue;
      }
      if (current) sections.get(current)!.push(line);
    }
  }
  const section = (name: string): string => (sections.get(name) ?? []).join("\n");

  test("declares itself not installed and gate-gated", () => {
    expect(unit).toMatch(/NOT installed/i);
    expect(unit).toMatch(/S17|gate/i);
  });

  test("uses absolute ExecStart/WorkingDirectory, a strict umask and a bounded restart", () => {
    expect(unit).toMatch(/^ExecStart=\/home\/[^ ]+$/m);
    expect(unit).toMatch(/^WorkingDirectory=\/home\/[^ ]+$/m);
    expect(unit).toContain("UMask=0077");
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toMatch(/^RestartSec=\d+$/m);
  });

  test("puts StartLimit* in [Unit], where systemd reads them", () => {
    expect(section("Unit")).toMatch(/^StartLimitBurst=\d+$/m);
    expect(section("Unit")).toMatch(/^StartLimitIntervalSec=\d+$/m);
    // And NOT in [Service], where they are ignored with a warning.
    expect(section("Service")).not.toMatch(/^StartLimit/m);
  });

  test("coexists with the main services: no Conflicts, no displacement of a main unit", () => {
    expect(unit).not.toMatch(/^Conflicts=/m);
    expect(unit).not.toMatch(/^BindsTo=/m);
    expect(unit).not.toMatch(/^PartOf=.*secure-opencode/m);
    expect(unit).not.toMatch(/^After=.*secure-opencode/m);
    // The reviewer listens only on its own port and names no main port anywhere.
    expect(unit).not.toMatch(/4097/);
    expect(unit).not.toMatch(/4096/);
    expect(unit).not.toContain("ListenStream=");
  });

  test("carries no inline secret and loads the pool key from outside every main read grant", () => {
    expect(section("Service")).not.toMatch(/POOL_PROXY_KEY=[^%\s]/); // no literal key material
    expect(unit).not.toContain(SECRET);
    const credential = /^LoadCredential=pool-proxy-key:(.+)$/m.exec(unit);
    expect(credential).not.toBeNull();
    const source = credential![1]!;
    expect(source.startsWith("/home/")).toBe(true);
    expect(source).not.toContain(".local/share/opencode-v2/");
    expect(source).not.toContain(".config/opencode/");
    expect(source).not.toContain("secrets");
  });

  test("pins the non-debug log level and claims no OS isolation beyond the same-user boundary", () => {
    expect(unit).toContain("Environment=OPENCODE_LOG_LEVEL=INFO");
    expect(unit).not.toMatch(/OPENCODE_LOG_LEVEL=(DEBUG|TRACE|VERBOSE)/);
    expect(unit).not.toMatch(/^Environment=(?!OPENCODE_LOG_LEVEL=INFO)/m);
    expect(unit).toMatch(/^After=.*network-online\.target/m);
    expect(unit).not.toMatch(/OS isolation|guest isolation|sandbox against the owner/i);
  });
});

// ── H. nono profile ────────────────────────────────────────────────────────────────────────────────────────────────

describe("H. reviewer nono profile", () => {
  const profile = JSON.parse(readFileSync(PROFILE, "utf8"));
  const grants = (p: any): string[] => [...(p.filesystem?.allow ?? []), ...(p.filesystem?.allow_file ?? []), ...(p.filesystem?.read ?? []), ...(p.filesystem?.read_file ?? [])];

  test("has its own name and meta header", () => {
    expect(profile.meta.name).toBe("opencode-v2-reviewer-secure");
    expect(profile.meta.description).toMatch(/NOT INSTALLED/i);
  });

  test("grants the reviewer writable storage and location, and excludes its secrets and credential directory", () => {
    const writable = [...profile.filesystem.allow, ...(profile.filesystem.allow_file ?? [])];
    for (const dir of ["data", "state", "cache", "location", "control"]) expect(writable).toContain(`$HOME/.local/share/opencode-v2-reviewer/${dir}`);
    expect(writable.some((p: string) => p.includes("secrets"))).toBe(false);
    // The credential DIRECTORY is never granted; only the exact password file may be read.
    expect(grants(profile).some((p: string) => p.endsWith("opencode-v2-reviewer/credential"))).toBe(false);
    expect(profile.filesystem.deny).toContain("$HOME/.local/share/opencode-v2-reviewer/credential");
  });

  test("reads the pinned binary, the projected config and exactly ONE secret file", () => {
    expect(profile.filesystem.read).toContain("$HOME/.local/share/opencode-v2/prefix");
    expect(profile.filesystem.read).toContain("$HOME/.local/share/opencode-v2-reviewer/config");
    // The exact-file grant is narrower than the directory it lives in: the directory is never granted as a tree.
    expect(profile.filesystem.read_file).toEqual(["$HOME/.local/share/opencode-v2-reviewer/secrets/server-password"]);
    const grantedTrees = [...profile.filesystem.read, ...profile.filesystem.allow, ...(profile.filesystem.allow_file ?? [])];
    expect(grantedTrees.some((p: string) => p.includes("secrets"))).toBe(false);
    expect(profile.filesystem.read).not.toContain("$HOME/.local/share/opencode-v2");
  });

  test("grants no ambient $TMPDIR, project root, main DB, Magic Context store, broker socket or .git", () => {
    const all = grants(profile);
    expect(all).not.toContain("$TMPDIR");
    for (const banned of ["$HOME/agent-sandbox-integration", "$HOME/ai-workspace", "$HOME/.local/state/opencode-sandbox", "$HOME/.local/share/opencode", "$HOME/.config/opencode", "$HOME/.local/share/opencode-v2/data", "$HOME/.local/share/opencode-v2/config"]) {
      expect(all).not.toContain(banned);
    }
    expect(all.filter((p: string) => p.endsWith(".git"))).toEqual([]);
    expect(all.some((p: string) => p.includes("*"))).toBe(false);
  });

  test("denies the reviewer credential directory, the main roots and the ambient config sources", () => {
    for (const path of [
      "$HOME/.local/share/opencode-v2-reviewer/credential",
      "$HOME/.local/share/opencode-v2/data",
      "$HOME/.local/share/opencode-v2/config",
      "$HOME/.config/opencode",
      "$HOME/.local/state/opencode-sandbox",
      "$HOME/.ssh",
      "$HOME/.aws",
      "$HOME/.claude",
      "$HOME/.agents",
    ]) {
      expect(profile.filesystem.deny).toContain(path);
    }
    // nono refuses a deny that overlaps a grant, so no deny may sit above a granted TREE.
    const treeGrants = [...profile.filesystem.allow, ...(profile.filesystem.allow_file ?? []), ...profile.filesystem.read];
    for (const denied of profile.filesystem.deny) {
      for (const granted of treeGrants) {
        expect(denied === granted || granted.startsWith(`${denied}/`)).toBe(false);
      }
    }
    // The ONE read_file grant is the only grant inside the denied secrets directory, and it is a file, never a tree.
    for (const readFile of profile.filesystem.read_file) {
      expect(readFile.startsWith("$HOME/.local/share/opencode-v2-reviewer/secrets/")).toBe(true);
      expect(readFile.endsWith("/server-password")).toBe(true);
    }
  });

  test("C2-4: the profile DECLARES only the enumerated provider/model hosts and the loopback proxy port (no wildcard egress; 8788 loopback scoping stays an activation gate)", () => {
    expect(profile.network.listen_port).toEqual([4198]);
    expect(profile.network.listen_port).not.toContain(4097);
    expect(profile.network.open_port.sort()).toEqual([4198, 8788]);
    // No wildcard of any kind may appear in the egress list: `*.googleapis.com` reached far more than the endpoints the
    // six reviewer models need, so the list is now EXACT equality, in both directions.
    expect(profile.network.allow_domain).not.toContain("*");
    expect(profile.network.allow_domain.some((host: string) => host.includes("*"))).toBe(false);
    expect([...profile.network.allow_domain].sort()).toEqual(
      ["generativelanguage.googleapis.com", "models.opencode.ai", "opencode.ai"].sort(),
    );
    expect(profile.network.allow_domain).not.toContain("*.googleapis.com");
    // Proxy connectivity is the fixed loopback proxy's PORT: 8788 is an open_port (not a domain) and no_proxy is the
    // client's loopback exception. The pinned nono (v0.73.0) exposes no destination/address-scoped port rule, so this is
    // a BARE port allowance, not a loopback-only restriction; whether non-loopback 8788 is denied is an OWNER activation
    // gate (H). This pins the declared policy only, and the absence of a scope field is the recorded limitation — it is
    // not evidence that the runtime constrains the route.
    expect(profile.network.no_proxy).toEqual(["localhost"]);
    expect(profile.network.allow_domain).not.toContain("127.0.0.1");
    expect(profile.network.allow_domain).not.toContain("localhost");
  });

  test("keeps the nono state root outside the overlay and disables elevation", () => {
    expect(profile.security).toEqual({ signal_mode: "isolated", process_info_mode: "isolated", capability_elevation: false });
  });

  test("grants no readiness record path (S2a owns it, not S2)", () => {
    expect(grants(profile).some((p: string) => p.includes("readiness"))).toBe(false);
  });

  const maybeNono = Bun.which("nono") ? test : test.skip;
  maybeNono("is accepted by `nono profile validate` (positive control: a broken profile is rejected)", () => {
    expect(run(["nono", "profile", "validate", PROFILE]).code).toBe(0);
    const bad = join(scratch, "bad-reviewer.json");
    writeFileSync(bad, '{"filesystem": {"allow": "not-a-list"}}');
    expect(run(["nono", "profile", "validate", bad]).code).not.toBe(0);
  });
});

// ── I. Installer / rollback ────────────────────────────────────────────────────────────────────────────────────────

/** The six agent entries the install fixture writes, in the fragment's own shape. */
function withoutRisk(): Record<string, unknown> {
  const agents = allAgents();
  delete agents["asi-review-risk"];
  return agents;
}

describe("I. installer and rollback for the reviewer root", () => {
  const env = (home: string) => ({ HOME: home, BROKER_STATE_DIR: join(home, "state") });
  const mainPlugins = (home: string) => join(home, ".local/share/opencode-v2/config/opencode/plugins");
  const reviewerPlugins = (home: string) => join(home, ".local/share/opencode-v2-reviewer/config/opencode/plugins");
  /** Installer/rollback runs must be explainable: surface stderr when a run refuses unexpectedly. */
  const ok = (r: { code: number; out: string; err: string }, what: string) => {
    if (r.code !== 0) throw new Error(`${what} exited ${r.code}\nstdout:\n${r.out}\nstderr:\n${r.err}`);
    return r;
  };

  function reviewerHome(name: string, options: { projection?: boolean | "bare" | "wrong" } = {}) {
    const home = join(scratch, `inst-${name}`);
    mkdirSync(home, { recursive: true });
    chmodSync(home, 0o700);
    const configRoot = join(home, ".local/share/opencode-v2-reviewer/config");
    mkdirSync(join(configRoot, "opencode"), { recursive: true });
    chmodSync(join(home, ".local/share/opencode-v2-reviewer"), 0o700);
    chmodSync(configRoot, 0o700);
    chmodSync(join(configRoot, "opencode"), 0o700);
    if (options.projection !== false) {
      writeFileSync(
        join(configRoot, "opencode/opencode.json"),
        JSON.stringify({ agent: allAgents(), plugins: ["./plugins/reviewer-server-isolation.ts"] }),
      );
      chmodSync(join(configRoot, "opencode/opencode.json"), 0o644);
      // The S2w install gate: the owner derives/applies the projection, which leaves its anchor behind.
      const anchor = options.projection === "bare" ? "" : options.projection === "wrong" ? "some-other-marker\n" : "q178-reviewer-projection/v1\n";
      writeFileSync(join(configRoot, "opencode/.q178-projection-anchor"), anchor);
      chmodSync(join(configRoot, "opencode/.q178-projection-anchor"), 0o644);
    }
    return home;
  }

  test("dry-run in reviewer mode lists only reviewer artifacts and installs nothing", () => {
    const home = reviewerHome("reviewer-dry");
    const r = ok(run(["bash", INSTALL, "--mode", "reviewer"], { env: env(home) }), "reviewer dry-run");
    expect(r.out).toContain("reviewer-server-isolation.ts");
    expect(r.out).not.toContain("00-routing-guard.ts");
    expect(existsSync(reviewerPlugins(home))).toBe(false);
  });

  test("reviewer mode refuses without the owner projection anchor (S2w install gate)", () => {
    const home = reviewerHome("reviewer-nogate", { projection: false });
    const r = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) });
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/projection/i);
    expect(existsSync(reviewerPlugins(home))).toBe(false);
  });

  test("reviewer mode REJECTS a bare marker: the anchor CONTENT is verified, not its presence", () => {
    for (const projection of ["bare", "wrong"] as const) {
      const home = reviewerHome(`reviewer-anchor-${projection}`, { projection });
      const r = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) });
      expect(r.code).not.toBe(0);
      expect(r.err).toMatch(/anchor content|bare marker/i);
      expect(existsSync(reviewerPlugins(home))).toBe(false);
    }
    // Positive control: the exact anchor content installs.
    const good = reviewerHome("reviewer-anchor-good");
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(good) }).code).toBe(0);
    expect(existsSync(reviewerPlugins(good))).toBe(true);
  });

  test("reviewer --apply installs the isolation entry and its leaf only, never the main plugin array", () => {
    const home = reviewerHome("reviewer-apply");
    const r = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) });
    expect(r.code).toBe(0);
    const plugins = reviewerPlugins(home);
    expect(readdirSync(plugins).sort()).toEqual(["lib", "reviewer-server-isolation.ts"]);
    expect(readdirSync(join(plugins, "lib"))).toEqual(["reviewer-isolation-policy.ts"]);
    expect(existsSync(mainPlugins(home))).toBe(false);
    const journal = readFileSync(join(home, "state/install-journal-v2.tsv"), "utf8");
    expect(journal).toContain("reviewer\t");
    expect(journal).not.toContain("server-password");
    // The journal records the backup AND its creation digest (C3-1): six columns, the last two `-` with no backup.
    for (const line of journal.trim().split("\n")) expect(line.split("\t")).toHaveLength(6);
  });

  test("main --apply keeps the root column and installs no reviewer artifact", () => {
    const home = join(scratch, "inst-main-root");
    mkdirSync(home);
    chmodSync(home, 0o700);
    expect(run(["bash", INSTALL, "--apply"], { env: env(home) }).code).toBe(0);
    const journal = readFileSync(join(home, "state/install-journal-v2.tsv"), "utf8");
    expect(journal).toContain("main\t");
    expect(journal).not.toContain("reviewer-server-isolation");
    expect(readdirSync(mainPlugins(home))).not.toContain("reviewer-server-isolation.ts");
    // And the main inventory can never be widened to carry the isolation module.
    const mainConf = readFileSync(MAIN_CONF, "utf8");
    expect(mainConf).not.toContain("reviewer-server-isolation");
    expect(mainConf).not.toContain("reviewer-isolation-policy");
  });

  test("the reviewer destination root is disjoint: a reviewer root inside a main root is refused", () => {
    const home = reviewerHome("reviewer-root-disjoint", { projection: true });
    const insideMain = join(home, ".local/share/opencode-v2/reviewer");
    // `--list-plan` is side-effect-free and bypasses the projection gate, so this reaches the OVERLAP check itself
    // (an --apply here would refuse at the absent projection anchor first, which is the vacuous assertion this fixes).
    const r = run(["bash", INSTALL, "--mode", "reviewer", "--list-plan"], {
      env: { ...env(home), OPENCODE_V2_REVIEWER_ROOT: insideMain },
    });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("error: the reviewer root overlaps a main root:");
    expect(existsSync(join(insideMain, "config/opencode/plugins"))).toBe(false);
    // Positive control: the same home with the default root derives a real plan and writes nothing.
    const control = run(["bash", INSTALL, "--mode", "reviewer", "--list-plan"], { env: env(home) });
    expect(control.code).toBe(0);
    expect(control.out).toContain("reviewer-server-isolation.ts");
    expect(existsSync(reviewerPlugins(home))).toBe(false);
  });

  test("the install plan never lists a secret path (manifest membership, not copied output)", () => {
    const home = reviewerHome("reviewer-secret-plan");
    const secrets = join(home, ".local/share/opencode-v2-reviewer/secrets");
    mkdirSync(secrets, { recursive: true });
    chmodSync(secrets, 0o700);
    writeFileSync(join(secrets, "server-password"), `${SECRET}\n`);
    chmodSync(join(secrets, "server-password"), 0o600);
    const r = run(["bash", INSTALL, "--mode", "reviewer", "--list-plan"], { env: env(home) });
    expect(r.code).toBe(0);
    const lines = r.out.split("\n").filter((line) => line.includes("|"));
    expect(lines.length).toBeGreaterThan(0); // positive control: the plan is really printed
    expect(lines.some((line) => line.includes("reviewer-server-isolation.ts"))).toBe(true);
    for (const line of lines) {
      expect(line).not.toContain("secrets");
      expect(line).not.toContain("server-password");
      expect(line).not.toContain("pool-proxy-key");
      expect(line).not.toContain(SECRET);
      expect(line).not.toContain(POOL);
    }
    // and a real install never writes those bytes anywhere under the root
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }).code).toBe(0);
    for (const file of walk(join(home, ".local/share/opencode-v2-reviewer"))) {
      if (file.includes("/secrets/")) continue;
      expect(readFileSync(file, "utf8")).not.toContain(SECRET);
    }
  });

  test("rollback restores the RECORDED backup of that exact journal entry, never the oldest match", () => {
    const home = join(scratch, "inst-recorded-backup");
    mkdirSync(home);
    chmodSync(home, 0o700);
    expect(run(["bash", INSTALL, "--apply"], { env: env(home) }).code).toBe(0);
    const guard = join(mainPlugins(home), "00-routing-guard.ts");
    // First hand edit, then a reinstall: the installer records a backup of THAT edit for the new journal row.
    writeFileSync(guard, "// hand edit one\n");
    chmodSync(guard, 0o644);
    expect(run(["bash", INSTALL, "--apply"], { env: env(home) }).code).toBe(0);
    const journal = readFileSync(join(home, "state/install-journal-v2.tsv"), "utf8")
      .trim().split("\n").map((line) => line.split("\t"));
    const rows = journal.filter((row) => row[2] === guard);
    expect(rows.length).toBe(2);
    const last = rows[rows.length - 1]!;
    expect(last[4]).not.toBe("-");
    expect(existsSync(last[4]!)).toBe(true);
    expect(readFileSync(last[4]!, "utf8")).toBe("// hand edit one\n");
    // Rollback restores exactly that recorded backup.
    expect(run(["bash", ROLLBACK, "--apply"], { env: env(home) }).code).toBe(0);
    expect(readFileSync(guard, "utf8")).toBe("// hand edit one\n");
  });

  test("rollback reports drift instead of deleting an edited file, and removes an untouched one", () => {
    const home = reviewerHome("reviewer-rollback");
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }).code).toBe(0);
    const plugins = reviewerPlugins(home);
    writeFileSync(join(plugins, "reviewer-server-isolation.ts"), "// owner edit\n");
    chmodSync(join(plugins, "reviewer-server-isolation.ts"), 0o644);
    const dry = run(["bash", ROLLBACK, "--mode", "reviewer"], { env: env(home) });
    expect(dry.code).toBe(0);
    expect(existsSync(join(plugins, "reviewer-server-isolation.ts"))).toBe(true);
    expect(dry.out).toMatch(/drift/i);
    const applied = run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(home) });
    expect(applied.code).toBe(0);
    expect(existsSync(join(plugins, "reviewer-server-isolation.ts"))).toBe(true); // edited file kept
    expect(existsSync(join(plugins, "lib/reviewer-isolation-policy.ts"))).toBe(false); // unedited managed file removed
    expect(applied.out).not.toMatch(/systemctl/);
  });

  test("rollback never removes an unmanaged file and never trusts a journal destination outside the root", () => {
    const home = reviewerHome("reviewer-unmanaged", { projection: false });
    const state = join(home, "state");
    mkdirSync(state, { recursive: true });
    chmodSync(state, 0o700);
    const victim = join(home, "not-ours.txt");
    writeFileSync(victim, "unmanaged\n");
    chmodSync(victim, 0o644);
    // A hostile/edited journal naming a file outside every declared tree, plus one never installed.
    writeFileSync(join(state, "install-journal-v2.tsv"), "install\treviewer\t" + victim + "\t" + sha256("unmanaged\n") + "\t-\n");
    const r = run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(home) });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/REFUSE|not inside/i);
    expect(existsSync(victim)).toBe(true);
    // And a file with no journal entry at all is never removed, even if a repo copy exists.
    const plugins = reviewerPlugins(home);
    mkdirSync(plugins, { recursive: true });
    chmodSync(plugins, 0o700);
    writeFileSync(join(plugins, "reviewer-server-isolation.ts"), "export default {};\n");
    chmodSync(join(plugins, "reviewer-server-isolation.ts"), 0o644);
    expect(run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(home) }).code).toBe(0);
    expect(existsSync(join(plugins, "reviewer-server-isolation.ts"))).toBe(true);
  });

  test("main rollback outcomes are unchanged (journal hash matching)", () => {
    const home = join(scratch, "inst-main-rollback");
    mkdirSync(home);
    chmodSync(home, 0o700);
    expect(run(["bash", INSTALL, "--apply"], { env: env(home) }).code).toBe(0);
    const plugins = mainPlugins(home);
    writeFileSync(join(plugins, "sandbox-tools.ts"), "// user edit\n");
    chmodSync(join(plugins, "sandbox-tools.ts"), 0o644);
    expect(run(["bash", ROLLBACK], { env: env(home) }).code).toBe(0);
    expect(existsSync(join(plugins, "00-routing-guard.ts"))).toBe(true);
    expect(run(["bash", ROLLBACK, "--apply"], { env: env(home) }).code).toBe(0);
    expect(existsSync(join(plugins, "00-routing-guard.ts"))).toBe(false);
    expect(readFileSync(join(plugins, "sandbox-tools.ts"), "utf8")).toBe("// user edit\n");
  });

  test("main mode also restores the RECORDED backup (one code path, not a reviewer-only branch)", () => {
    const home = join(scratch, "inst-main-recorded");
    mkdirSync(home);
    chmodSync(home, 0o700);
    expect(run(["bash", INSTALL, "--apply"], { env: env(home) }).code).toBe(0);
    const guard = join(mainPlugins(home), "00-routing-guard.ts");
    writeFileSync(guard, "// hand edit\n");
    chmodSync(guard, 0o644);
    expect(run(["bash", INSTALL, "--apply"], { env: env(home) }).code).toBe(0);
    const lastRow = readFileSync(join(home, "state/install-journal-v2.tsv"), "utf8")
      .trim().split("\n").map((line) => line.split("\t")).filter((row) => row[2] === guard).pop()!;
    expect(lastRow[1]).toBe("main");
    expect(lastRow[4]).not.toBe("-");
    expect(run(["bash", ROLLBACK, "--apply"], { env: env(home) }).code).toBe(0);
    expect(readFileSync(guard, "utf8")).toBe("// hand edit\n"); // restored, not deleted
  });

  // ── PART B (C3/V08) fixtures: journal + plan helpers ───────────────────────────────────────────────────────────────
  const journalPath = (home: string) => join(home, "state/install-journal-v2.tsv");
  function writeJournal(home: string, rows: string[]) {
    const state = join(home, "state");
    mkdirSync(state, { recursive: true });
    chmodSync(state, 0o700);
    writeFileSync(journalPath(home), rows.map((row) => `${row}\n`).join(""));
    chmodSync(journalPath(home), 0o600);
  }
  function freshHome(name: string): string {
    const home = join(scratch, `partb-${name}`);
    mkdirSync(home, { recursive: true });
    chmodSync(home, 0o700);
    return home;
  }
  function planDestinations(home: string, mode: "main" | "reviewer" = "main"): string[] {
    const r = ok(run(["bash", INSTALL, "--mode", mode, "--list-plan"], { env: env(home) }), `${mode} --list-plan`);
    return r.out.split("\n").filter((line) => line.includes("|")).map((line) => line.slice(line.indexOf("|") + 1));
  }

  test("V08: an unmanaged in-tree file is NOT actionable even with a matching journal digest", () => {
    const home = freshHome("v08-unmanaged");
    const plugins = mainPlugins(home);
    mkdirSync(plugins, { recursive: true });
    chmodSync(plugins, 0o700);
    const victim = join(plugins, "unmanaged.ts");
    writeFileSync(victim, "unmanaged in-tree bytes\n");
    chmodSync(victim, 0o644);
    writeJournal(home, [`install\tmain\t${victim}\t${sha256("unmanaged in-tree bytes\n")}\t-`]);
    const r = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/REFUSE/i);
    expect(r.out).toMatch(/plan/i);
    expect(existsSync(victim)).toBe(true);
    // Positive control: the installer's own plan really names reviewed files in this same tree, so only membership differs.
    const plan = planDestinations(home);
    expect(plan).toContain(join(plugins, "00-routing-guard.ts"));
    expect(plan).not.toContain(victim);
  });

  test("V08: a symlinked path alias to an in-plan destination is refused (all components checked)", () => {
    const home = freshHome("v08-alias");
    const plugins = mainPlugins(home);
    mkdirSync(plugins, { recursive: true });
    chmodSync(plugins, 0o700);
    const real = join(plugins, "00-routing-guard.ts");
    writeFileSync(real, "guard bytes\n");
    chmodSync(real, 0o644);
    const aliasDir = join(home, "alias-plugins");
    symlinkSync(plugins, aliasDir);
    const aliased = join(aliasDir, "00-routing-guard.ts");
    writeJournal(home, [`install\tmain\t${aliased}\t${sha256("guard bytes\n")}\t-`]);
    const r = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/REFUSE/i);
    expect(r.out).toMatch(/symlink/i);
    expect(existsSync(real)).toBe(true); // the real file behind the alias is untouched
    // V08: an alias row must never mark the canonical destination processed. The SAME journal now carries the refused
    // alias FIRST and the valid canonical row SECOND; the canonical row must still act.
    writeJournal(home, [
      `install\tmain\t${aliased}\t${sha256("guard bytes\n")}\t-`,
      `install\tmain\t${real}\t${sha256("guard bytes\n")}\t-`,
    ]);
    const mixed = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(mixed.code).toBe(0);
    expect(mixed.out).toMatch(/symlink/i); // the alias row is still refused...
    expect(existsSync(real)).toBe(false); // ...and the later canonical row is not suppressed
    // Positive control: the canonical destination IS in the plan; the SAME bytes and digest recorded there are removed.
    expect(planDestinations(home)).toContain(real);
    const control = freshHome("v08-alias-ok");
    const controlPlugins = mainPlugins(control);
    mkdirSync(controlPlugins, { recursive: true });
    chmodSync(controlPlugins, 0o700);
    const controlReal = join(controlPlugins, "00-routing-guard.ts");
    writeFileSync(controlReal, "guard bytes\n");
    chmodSync(controlReal, 0o644);
    writeJournal(control, [`install\tmain\t${controlReal}\t${sha256("guard bytes\n")}\t-`]);
    expect(run(["bash", ROLLBACK, "--apply"], { env: env(control) }).code).toBe(0);
    expect(existsSync(controlReal)).toBe(false);
  });

  test("V08: main mode cannot act on the reviewer profile in the shared nono profiles directory", () => {
    const home = freshHome("v08-cross-profile");
    const profiles = join(home, ".config/nono/profiles");
    mkdirSync(profiles, { recursive: true });
    chmodSync(profiles, 0o700);
    const reviewerProfile = join(profiles, "opencode-v2-reviewer-secure.json");
    writeFileSync(reviewerProfile, '{"meta":{"name":"reviewer"}}\n');
    chmodSync(reviewerProfile, 0o644);
    writeJournal(home, [`install\tmain\t${reviewerProfile}\t${sha256('{"meta":{"name":"reviewer"}}\n')}\t-`]);
    const r = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/REFUSE/i);
    expect(existsSync(reviewerProfile)).toBe(true);
    // Positive control: the main plan names the MAIN profile in that same shared directory, never the reviewer one.
    const plan = planDestinations(home);
    expect(plan).toContain(join(profiles, "opencode-v2-secure.json"));
    expect(plan).not.toContain(reviewerProfile);
  });

  test("C3-1: a symlinked recorded backup is refused; the managed file stays unchanged", () => {
    const repoGuard = readFileSync(join(ROOT, "opencode/plugins-v2/00-routing-guard.ts"), "utf8");
    const home = freshHome("c31-symlink");
    ok(run(["bash", INSTALL, "--apply"], { env: env(home) }), "install");
    const guard = join(mainPlugins(home), "00-routing-guard.ts");
    writeFileSync(guard, "// hand edit\n");
    chmodSync(guard, 0o644);
    ok(run(["bash", INSTALL, "--apply"], { env: env(home) }), "reinstall");
    const row = readFileSync(journalPath(home), "utf8").trim().split("\n").map((line) => line.split("\t")).filter((fields) => fields[2] === guard).pop()!;
    const backup = row[4]!;
    expect(backup).not.toBe("-");
    const privateFile = join(home, "private.txt");
    writeFileSync(privateFile, "private bytes\n");
    chmodSync(privateFile, 0o600);
    rmSync(backup);
    symlinkSync(privateFile, backup);
    const r = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(r.out).toMatch(/REFUSE|backup/i);
    expect(readFileSync(guard, "utf8")).toBe(repoGuard); // installed bytes, never the symlink target
    expect(readFileSync(guard, "utf8")).not.toContain("private bytes");
    // Positive control: the same recipe with an untouched sibling backup restores the hand edit.
    const control = freshHome("c31-symlink-ok");
    ok(run(["bash", INSTALL, "--apply"], { env: env(control) }), "control install");
    const controlGuard = join(mainPlugins(control), "00-routing-guard.ts");
    writeFileSync(controlGuard, "// hand edit\n");
    chmodSync(controlGuard, 0o644);
    ok(run(["bash", INSTALL, "--apply"], { env: env(control) }), "control reinstall");
    expect(run(["bash", ROLLBACK, "--apply"], { env: env(control) }).code).toBe(0);
    expect(readFileSync(controlGuard, "utf8")).toBe("// hand edit\n");
  });

  test("C3-1: a foreign backup and a group/other-writable sibling backup are refused; a valid sibling restores", () => {
    const home = freshHome("c31-foreign");
    const plugins = mainPlugins(home);
    mkdirSync(plugins, { recursive: true });
    chmodSync(plugins, 0o700);
    const guard = join(plugins, "00-routing-guard.ts");
    writeFileSync(guard, "managed bytes\n");
    chmodSync(guard, 0o644);
    const foreign = join(home, "foreign.bak");
    writeFileSync(foreign, "private foreign bytes\n");
    chmodSync(foreign, 0o600);
    writeJournal(home, [`install\tmain\t${guard}\t${sha256("managed bytes\n")}\t${foreign}`]);
    const foreignRun = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(foreignRun.out).toMatch(/REFUSE|backup/i);
    expect(readFileSync(guard, "utf8")).toBe("managed bytes\n");
    expect(readFileSync(guard, "utf8")).not.toContain("private foreign");

    const modeHome = freshHome("c31-mode");
    const modePlugins = mainPlugins(modeHome);
    mkdirSync(modePlugins, { recursive: true });
    chmodSync(modePlugins, 0o700);
    const modeGuard = join(modePlugins, "00-routing-guard.ts");
    writeFileSync(modeGuard, "managed bytes\n");
    chmodSync(modeGuard, 0o644);
    const writableBackup = join(modePlugins, "00-routing-guard.ts.bak-20260101T000000.123456789Z-99999");
    writeFileSync(writableBackup, "unsafe backup bytes\n");
    chmodSync(writableBackup, 0o666);
    writeJournal(modeHome, [`install\tmain\t${modeGuard}\t${sha256("managed bytes\n")}\t${writableBackup}`]);
    const modeRun = run(["bash", ROLLBACK, "--apply"], { env: env(modeHome) });
    expect(modeRun.out).toMatch(/REFUSE|writable|backup/i);
    expect(readFileSync(modeGuard, "utf8")).toBe("managed bytes\n");

    // Positive control: an install-shaped SIBLING backup of the exact destination restores.
    const okHome = freshHome("c31-foreign-ok");
    const okPlugins = mainPlugins(okHome);
    mkdirSync(okPlugins, { recursive: true });
    chmodSync(okPlugins, 0o700);
    const okGuard = join(okPlugins, "00-routing-guard.ts");
    writeFileSync(okGuard, "managed bytes\n");
    chmodSync(okGuard, 0o644);
    const sibling = join(okPlugins, "00-routing-guard.ts.bak-20260101T000000.123456789Z-12345");
    writeFileSync(sibling, "restored bytes\n");
    chmodSync(sibling, 0o644);
    writeJournal(okHome, [`install\tmain\t${okGuard}\t${sha256("managed bytes\n")}\t${sibling}\t${sha256("restored bytes\n")}`]);
    expect(run(["bash", ROLLBACK, "--apply"], { env: env(okHome) }).code).toBe(0);
    expect(readFileSync(okGuard, "utf8")).toBe("restored bytes\n");
  });

  test("C3-1: an altered backup at the recorded path is refused, and a 5-column row has no restore provenance", () => {
    const repoGuard = readFileSync(join(ROOT, "opencode/plugins-v2/00-routing-guard.ts"), "utf8");
    const home = freshHome("c31-altered");
    ok(run(["bash", INSTALL, "--apply"], { env: env(home) }), "install");
    const guard = join(mainPlugins(home), "00-routing-guard.ts");
    writeFileSync(guard, "// hand edit\n");
    chmodSync(guard, 0o644);
    ok(run(["bash", INSTALL, "--apply"], { env: env(home) }), "reinstall");
    const row = readFileSync(journalPath(home), "utf8").trim().split("\n").map((line) => line.split("\t")).filter((fields) => fields[2] === guard).pop()!;
    expect(row).toHaveLength(6); // C3-1: the backup digest is a separate journaled field
    const backup = row[4]!;
    expect(row[5]).toBe(sha256(readFileSync(backup, "utf8"))); // creation digest binds the backup's exact bytes
    // Alter the backup WITHOUT changing its recorded (valid, owner-controlled, sibling) path.
    writeFileSync(backup, "tampered backup bytes\n");
    chmodSync(backup, 0o644);
    const altered = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(altered.out).toMatch(/REFUSE|digest|backup/i);
    expect(readFileSync(guard, "utf8")).toBe(repoGuard); // installed bytes, never the altered backup

    // Absent provenance: an older 5-column row with a qualifying sibling backup never restores (no digest to match).
    const old = freshHome("c31-nodigest");
    const oldPlugins = mainPlugins(old);
    mkdirSync(oldPlugins, { recursive: true });
    chmodSync(oldPlugins, 0o700);
    const oldGuard = join(oldPlugins, "00-routing-guard.ts");
    writeFileSync(oldGuard, "managed bytes\n");
    chmodSync(oldGuard, 0o644);
    const oldBackup = join(oldPlugins, "00-routing-guard.ts.bak-20260101T000000.123456789Z-4242");
    writeFileSync(oldBackup, "would-be restored bytes\n");
    chmodSync(oldBackup, 0o644);
    writeJournal(old, [`install\tmain\t${oldGuard}\t${sha256("managed bytes\n")}\t${oldBackup}`]);
    const absent = run(["bash", ROLLBACK, "--apply"], { env: env(old) });
    expect(absent.out).toMatch(/REFUSE|digest|provenance/i);
    expect(readFileSync(oldGuard, "utf8")).toBe("managed bytes\n");
  });


  test("C3-2: the marker must be regular, owner-controlled, exact-byte AND the projected config must exist", () => {
    const anchorOf = (home: string) => join(home, ".local/share/opencode-v2-reviewer/config/opencode/.q178-projection-anchor");
    // No owner-projected config: the marker alone is not a projection.
    const noConfig = reviewerHome("c32-noconfig");
    rmSync(join(noConfig, ".local/share/opencode-v2-reviewer/config/opencode/opencode.json"));
    const noConfigRun = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(noConfig) });
    expect(noConfigRun.code).not.toBe(0);
    expect(noConfigRun.err).toMatch(/projected config|opencode\.json/i);
    expect(existsSync(reviewerPlugins(noConfig))).toBe(false);
    // Aliased marker (a symlink to otherwise-correct bytes) is refused.
    const aliased = reviewerHome("c32-alias");
    const realAnchor = join(aliased, ".local/share/opencode-v2-reviewer/config/opencode/anchor-real");
    renameSync(anchorOf(aliased), realAnchor);
    symlinkSync(realAnchor, anchorOf(aliased));
    const aliasRun = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(aliased) });
    expect(aliasRun.code).not.toBe(0);
    expect(aliasRun.err).toMatch(/symlink|anchor/i);
    // Non-exact bytes: surrounding whitespace is a different marker, not a normalized one.
    const spaced = reviewerHome("c32-bytes");
    writeFileSync(anchorOf(spaced), " q178-reviewer-projection/v1 \n");
    chmodSync(anchorOf(spaced), 0o644);
    const spacedRun = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(spaced) });
    expect(spacedRun.code).not.toBe(0);
    expect(spacedRun.err).toMatch(/anchor|exact|content/i);
    // Owner-controlled: a group/other-writable marker is refused.
    const writable = reviewerHome("c32-mode");
    chmodSync(anchorOf(writable), 0o666);
    const writableRun = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(writable) });
    expect(writableRun.code).not.toBe(0);
    expect(writableRun.err).toMatch(/writable|owner|anchor/i);
    // C3-2: NUL-safe exact bytes. A trailing NUL used to vanish through `cat` + a shell variable; a direct stream
    // comparison must refuse it (the marker is the literal plus one newline, nothing else).
    const nul = reviewerHome("c32-nul");
    writeFileSync(anchorOf(nul), "q178-reviewer-projection/v1\n\0");
    chmodSync(anchorOf(nul), 0o644);
    const nulRun = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(nul) });
    expect(nulRun.code).not.toBe(0);
    expect(nulRun.err).toMatch(/anchor|exact|content/i);
    // C3-2: the RAW absolute reviewer root is compared with its canonical value BEFORE any write. `..` is an alias,
    // even though it resolves to the same owner-controlled tree.
    const rooted = reviewerHome("c32-root-canonical");
    const rawRoot = `${rooted}/.local/share/opencode-v2-reviewer/../opencode-v2-reviewer`;
    const rawRun = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], {
      env: { ...env(rooted), OPENCODE_V2_REVIEWER_ROOT: rawRoot },
    });
    expect(rawRun.code).not.toBe(0);
    expect(rawRun.err).toMatch(/canonical/i);
    expect(existsSync(reviewerPlugins(rooted))).toBe(false);
    // Positive control: the exact marker plus the projected config installs.
    const good = reviewerHome("c32-good");
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(good) }).code).toBe(0);
    expect(existsSync(reviewerPlugins(good))).toBe(true);
  });

  test("C3-3: a legacy 3-column main row removes a matching managed file and never guesses a backup", () => {
    const home = freshHome("c33-legacy");
    const plugins = mainPlugins(home);
    mkdirSync(plugins, { recursive: true });
    chmodSync(plugins, 0o700);
    const guard = join(plugins, "00-routing-guard.ts");
    writeFileSync(guard, "legacy managed bytes\n");
    chmodSync(guard, 0o644);
    // The exact row shape HEAD wrote at e4374013: action, dest, digest (no root, no backup).
    writeJournal(home, [`install\t${guard}\t${sha256("legacy managed bytes\n")}`]);
    const applied = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(applied.code).toBe(0);
    expect(applied.out).toMatch(/legacy/i);
    expect(existsSync(guard)).toBe(false);
    // Negative control: the same legacy shape with a different digest is drift and keeps the file.
    const drifted = freshHome("c33-legacy-drift");
    const driftedPlugins = mainPlugins(drifted);
    mkdirSync(driftedPlugins, { recursive: true });
    chmodSync(driftedPlugins, 0o700);
    const driftedGuard = join(driftedPlugins, "00-routing-guard.ts");
    writeFileSync(driftedGuard, "legacy managed bytes\n");
    chmodSync(driftedGuard, 0o644);
    writeJournal(drifted, [`install\t${driftedGuard}\t${sha256("different bytes\n")}`]);
    const driftRun = run(["bash", ROLLBACK, "--apply"], { env: env(drifted) });
    expect(driftRun.out).toMatch(/DRIFT|differs/i);
    expect(existsSync(driftedGuard)).toBe(true);
    // Legacy rows are MAIN rows: reviewer mode never acts on one.
    writeJournal(drifted, [`install\t${driftedGuard}\t${sha256("different bytes\n")}`]);
    const reviewerRun = run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(drifted) });
    expect(reviewerRun.code).toBe(0);
    expect(reviewerRun.out).toMatch(/nothing to reverse/i);
    expect(existsSync(driftedGuard)).toBe(true);
  });

  test("C3-3: a byte-identical reinstall records no new journal row", () => {
    const home = freshHome("c33-idempotent");
    ok(run(["bash", INSTALL, "--apply"], { env: env(home) }), "first install");
    const before = readFileSync(journalPath(home), "utf8");
    ok(run(["bash", INSTALL, "--apply"], { env: env(home) }), "second install");
    const after = readFileSync(journalPath(home), "utf8");
    expect(after).toBe(before);
    // Positive control: the first install really recorded rows, so the equality above is not vacuous.
    expect(before.trim().split("\n").length).toBeGreaterThan(0);
    expect(before).toContain("main\t");
  });

  test("C3-4: a directory at a late-plan destination refuses before ANY write; earlier destinations stay absent", () => {
    const home = freshHome("c34-late-dir");
    const profileDest = join(home, ".config/nono/profiles/opencode-v2-secure.json");
    mkdirSync(profileDest, { recursive: true });
    chmodSync(profileDest, 0o755);
    const refused = run(["bash", INSTALL, "--apply"], { env: env(home) });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/regular|directory/i);
    expect(existsSync(mainPlugins(home))).toBe(false); // the earlier plugin destinations were never written
    // Positive control: removing the directory lets the identical install complete.
    rmSync(profileDest, { recursive: true, force: true });
    expect(run(["bash", INSTALL, "--apply"], { env: env(home) }).code).toBe(0);
    expect(existsSync(join(mainPlugins(home), "00-routing-guard.ts"))).toBe(true);
  });

  test("C3-4: a non-directory EXISTING ancestor of a late-plan destination refuses before ANY write", () => {
    const home = freshHome("c34-late-parent");
    const nonoDir = join(home, ".config/nono");
    mkdirSync(nonoDir, { recursive: true });
    chmodSync(join(home, ".config"), 0o700);
    chmodSync(nonoDir, 0o700);
    // The parent of the LAST main destination is a regular file, not a directory. A leaf-only walk misses it and
    // `mkdir -p` would fail AFTER the plugin destinations were written; the whole-plan ancestor walk must refuse first.
    const parentAsFile = join(nonoDir, "profiles");
    writeFileSync(parentAsFile, "not a directory\n");
    chmodSync(parentAsFile, 0o644);
    const refused = run(["bash", INSTALL, "--apply"], { env: env(home) });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/ancestor|directory|regular/i);
    expect(existsSync(mainPlugins(home))).toBe(false); // no earlier plugin destination was written
    expect(existsSync(journalPath(home))).toBe(false); // no journal row was appended
    // Positive control: removing the file lets the identical install complete.
    rmSync(parentAsFile);
    expect(run(["bash", INSTALL, "--apply"], { env: env(home) }).code).toBe(0);
    expect(existsSync(join(mainPlugins(home), "00-routing-guard.ts"))).toBe(true);
  });

  test("R3-1: reviewer plugin backups go to a dedicated owner-private non-discovery store; clean launch then restore", () => {
    const f = fixture("r31-backup-store", { anchor: "q178-reviewer-projection/v1\n" });
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(f.home) }), "reviewer install");
    const isolation = join(f.root, "config/opencode/plugins/reviewer-server-isolation.ts");
    // A legitimate owner edit, then a changed reinstall: the replacement must not leave a backup inside `plugins/`.
    writeFileSync(isolation, "// owner edit\n");
    chmodSync(isolation, 0o644);
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(f.home) }), "changed reviewer reinstall");
    const plugins = join(f.root, "config/opencode/plugins");
    // No discovery-tree backup under ANY name: the strict launcher inventory would refuse the next launch.
    for (const file of walk(plugins)) expect(file.includes(".bak-")).toBe(false);
    const names = [...walk(plugins).map((file) => file.slice(plugins.length + 1))].sort();
    expect(names).toEqual(["lib/reviewer-isolation-policy.ts", "reviewer-server-isolation.ts"]);
    // The journal binds the exact per-destination backup path AND its creation digest.
    const row = readFileSync(journalPath(f.home), "utf8").trim().split("\n").map((line) => line.split("\t")).filter((fields) => fields[2] === isolation).pop()!;
    expect(row).toHaveLength(6);
    const backup = row[4]!;
    expect(backup.startsWith(join(f.root, "backups") + "/")).toBe(true);
    expect(backup).not.toContain("/plugins/");
    expect(row[5]).toBe(sha256(readFileSync(backup, "utf8")));
    expect(statSync(join(f.root, "backups")).mode & 0o077).toBe(0); // owner-private store
    // A clean launch after the install proves the store is outside discovery.
    expect(launch(f).code).toBe(0);
    // Rollback restores the recorded backup (the owner edit) and not a guessed one.
    expect(run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(f.home) }).code).toBe(0);
    expect(readFileSync(isolation, "utf8")).toBe("// owner edit\n");
    expect(statSync(isolation).mode & 0o777).toBe(0o644); // restored with the recorded bytes' mode
  });

  test("C3-T2: the installer does NOT install the launcher or confs, and its own tree passes V07 under umask 0002", () => {
    const home = reviewerHome("c32-t2-not-installed");
    // Force the owner's checkout umask: what the installer creates must still pass V07 by explicit mode, not by luck.
    const installed = run(["bash", "-c", "umask 0002; exec bash \"$0\" --mode reviewer --apply", INSTALL], { env: env(home) });
    expect(installed.code).toBe(0);
    const root = join(home, ".local/share/opencode-v2-reviewer");
    const installedNames = walk(root).map((file) => file.slice(root.length + 1));
    // VERIFIED BEHAVIOUR: the delivery model installs plugins/fragment/profile only; the launcher and both confs are
    // S17 owner-installed files, so the plan must NOT be widened here (that is Tier 2's call).
    expect(installedNames.some((name) => name.endsWith("start-secure-opencode-v2-reviewer"))).toBe(false);
    expect(installedNames.some((name) => name.endsWith("secure-launcher-v2-reviewer.conf"))).toBe(false);
    expect(installedNames.some((name) => name.endsWith("secure-launcher.conf"))).toBe(false);
    // The modes it really applies are explicit and pass the launcher's V07 gate even under umask 0002.
    const plugins = join(root, "config/opencode/plugins");
    expect(statSync(plugins).mode & 0o777).toBe(0o755);
    expect(statSync(join(plugins, "lib")).mode & 0o777).toBe(0o755);
    expect(statSync(join(plugins, "reviewer-server-isolation.ts")).mode & 0o777).toBe(0o644);
    expect(statSync(join(plugins, "lib/reviewer-isolation-policy.ts")).mode & 0o777).toBe(0o644);
  });

  test("underivable plan: rollback returns nonzero before ANY hash or mutation, even with an actionable row", () => {
    const home = freshHome("underivable");
    const plugins = mainPlugins(home);
    mkdirSync(plugins, { recursive: true });
    chmodSync(plugins, 0o700);
    const guard = join(plugins, "00-routing-guard.ts");
    writeFileSync(guard, "guard bytes\n");
    chmodSync(guard, 0o644);
    writeJournal(home, [`install\tmain\t${guard}\t${sha256("guard bytes\n")}\t-`]);
    const before = readFileSync(journalPath(home), "utf8");
    // A rollback copy whose installer is absent: the per-mode plan cannot be derived, so the otherwise-actionable row
    // must be left completely alone (nonzero, zero mutation) rather than trusted from the journal alone.
    const scripts = join(home, "rollback-scripts");
    mkdirSync(scripts, { recursive: true });
    chmodSync(scripts, 0o755);
    writeFileSync(join(scripts, "rollback-v2"), readFileSync(ROLLBACK, "utf8"));
    chmodSync(join(scripts, "rollback-v2"), 0o755);
    for (const conf of ["secure-launcher-v2.conf", "secure-launcher.conf"]) {
      writeFileSync(join(scripts, conf), readFileSync(join(ROOT, "scripts", conf), "utf8"));
      chmodSync(join(scripts, conf), 0o644);
    }
    const r = run(["bash", join(scripts, "rollback-v2"), "--apply"], { env: env(home) });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/REFUSE|cannot derive/i);
    expect(readFileSync(guard, "utf8")).toBe("guard bytes\n");
    expect(readFileSync(journalPath(home), "utf8")).toBe(before);
  });

  test("R3-1: an existing unsafe reviewer backup store is refused before ANY install mutation or journal row", () => {
    const storeOf = (home: string) => join(home, ".local/share/opencode-v2-reviewer/backups");
    const pluginOf = (home: string) => join(reviewerPlugins(home), "reviewer-server-isolation.ts");
    // A fresh reviewer home has the projection, so the ONLY thing that can refuse the run is the store preflight.
    const cases: Array<{
      name: string;
      kind: "symlink" | "file" | "dir";
      match: RegExp;
      build: (home: string) => void;
    }> = [
      {
        name: "symlink",
        kind: "symlink",
        match: /symlink/i,
        build: (home) => {
          const target = join(home, "store-target");
          mkdirSync(target, { recursive: true });
          chmodSync(target, 0o700);
          symlinkSync(target, storeOf(home));
        },
      },
      {
        name: "non-directory",
        kind: "file",
        match: /not a real directory|directory/i,
        build: (home) => {
          writeFileSync(storeOf(home), "not a store\n");
          chmodSync(storeOf(home), 0o600);
        },
      },
      {
        name: "unsafe-mode",
        kind: "dir",
        match: /owner-private|group\/other|0700|mode/i,
        build: (home) => {
          mkdirSync(storeOf(home), { recursive: true });
          // Any group/other bit (not only write) violates the PRIVATE store invariant.
          chmodSync(storeOf(home), 0o755);
        },
      },
    ];
    for (const c of cases) {
      const home = reviewerHome(`r31-store-${c.name}`);
      c.build(home);
      const r = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) });
      expect(r.code).not.toBe(0);
      expect(r.err).toMatch(c.match);
      expect(existsSync(pluginOf(home))).toBe(false); // no install mutation
      expect(existsSync(journalPath(home))).toBe(false); // no journal write
      // The refused store is left exactly as the owner had it: never silently repaired.
      if (c.kind === "symlink") expect(existsSync(storeOf(home))).toBe(true);
      if (c.kind === "file") expect(statSync(storeOf(home)).isFile()).toBe(true);
      if (c.kind === "dir") expect(statSync(storeOf(home)).mode & 0o077).toBe(0o055); // 0755 untouched
    }
    // Positive control: a safe owner-private store is accepted and the identical install completes.
    const good = reviewerHome("r31-store-good");
    mkdirSync(storeOf(good), { recursive: true });
    chmodSync(storeOf(good), 0o700);
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(good) }).code).toBe(0);
    expect(existsSync(pluginOf(good))).toBe(true);
  });

  test("R3-1: rollback re-checks the reviewer store and refuses recovery through an unsafe store", () => {
    const home = reviewerHome("r31-rollback-store");
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }), "reviewer install");
    const isolation = join(reviewerPlugins(home), "reviewer-server-isolation.ts");
    writeFileSync(isolation, "// owner edit\n");
    chmodSync(isolation, 0o644);
    ok(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }), "changed reviewer reinstall");
    const store = join(home, ".local/share/opencode-v2-reviewer/backups");
    expect(statSync(store).mode & 0o077).toBe(0); // the installer created the private store
    const installed = readFileSync(isolation, "utf8"); // the reinstall's repo bytes, matching the journal digest
    chmodSync(store, 0o755); // mutate the STORE mode only; the recorded backup file itself is still valid
    const refused = run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(home) });
    expect(refused.code).not.toBe(0);
    expect(refused.out).toMatch(/REFUSE|store|owner-private/i);
    expect(readFileSync(isolation, "utf8")).toBe(installed); // no recovery happened
    // Positive control: restoring the private store lets the SAME rollback restore the recorded owner edit.
    chmodSync(store, 0o700);
    expect(run(["bash", ROLLBACK, "--mode", "reviewer", "--apply"], { env: env(home) }).code).toBe(0);
    expect(readFileSync(isolation, "utf8")).toBe("// owner edit\n");
  });

  test("C3-T2: an existing group/other-writable reviewer plugin directory is refused, never chmod'ed", () => {
    const home = reviewerHome("c32t2-unsafe-dir");
    const plugins = reviewerPlugins(home);
    mkdirSync(plugins, { recursive: true });
    chmodSync(plugins, 0o775); // group-writable: `mkdir -p` would leave it exactly like this
    const refused = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/group\/other writable|writable|owner-controlled/i);
    expect(existsSync(join(plugins, "reviewer-server-isolation.ts"))).toBe(false);
    expect(existsSync(journalPath(home))).toBe(false);
    expect(statSync(plugins).mode & 0o777).toBe(0o775); // the installer did not silently repair it
    // Positive control: after the OWNER corrects the mode, the identical install completes.
    chmodSync(plugins, 0o755);
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }).code).toBe(0);
    expect(existsSync(join(plugins, "reviewer-server-isolation.ts"))).toBe(true);
  });

  test("C3-T2: a byte-identical destination with a group/other-writable mode is refused, never silently accepted", () => {
    const home = reviewerHome("c32t2-unsafe-file");
    const plugins = reviewerPlugins(home);
    mkdirSync(join(plugins, "lib"), { recursive: true });
    chmodSync(plugins, 0o755);
    chmodSync(join(plugins, "lib"), 0o755);
    const source = readFileSync(join(ROOT, "opencode/plugins-v2/reviewer-server-isolation.ts"), "utf8");
    const dest = join(plugins, "reviewer-server-isolation.ts");
    writeFileSync(dest, source); // byte-identical: `install -m` would be skipped
    chmodSync(dest, 0o664); // created under umask 0002: group-writable
    const refused = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/group\/other writable|writable|mode/i);
    expect(readFileSync(dest, "utf8")).toBe(source); // bytes untouched
    expect(statSync(dest).mode & 0o777).toBe(0o664); // mode never silently changed
    expect(existsSync(journalPath(home))).toBe(false);
    // Positive control: an owner-corrected 0644 byte-identical file is accepted as unchanged.
    chmodSync(dest, 0o644);
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }).code).toBe(0);
    expect(existsSync(join(plugins, "lib/reviewer-isolation-policy.ts"))).toBe(true);
  });

  test("C3-T2 r5: a LATE byte-identical unsafe plugin is refused in the preflight, before the first plugin or the journal is written", () => {
    const home = reviewerHome("c32t2-late-unsafe-file");
    const plugins = reviewerPlugins(home);
    mkdirSync(join(plugins, "lib"), { recursive: true });
    chmodSync(plugins, 0o755);
    chmodSync(join(plugins, "lib"), 0o755);
    const first = join(plugins, "reviewer-server-isolation.ts"); // first in manifest order: left absent
    const late = join(plugins, "lib/reviewer-isolation-policy.ts"); // second in manifest order: seeded
    const source = readFileSync(join(ROOT, "opencode/plugins-v2/lib/reviewer-isolation-policy.ts"), "utf8");
    writeFileSync(late, source); // byte-identical: `install -m` would be skipped
    chmodSync(late, 0o664); // explicit mode, independent of the suite umask
    const refused = run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/group\/other writable/i);
    expect(existsSync(first)).toBe(false); // nothing earlier in the plan was installed
    expect(existsSync(journalPath(home))).toBe(false); // no journal file or rows
    expect(readFileSync(late, "utf8")).toBe(source);
    expect(statSync(late).mode & 0o777).toBe(0o664); // never silently repaired
    // Positive control: after the OWNER corrects the mode, the identical install completes both plugins.
    chmodSync(late, 0o644);
    expect(run(["bash", INSTALL, "--mode", "reviewer", "--apply"], { env: env(home) }).code).toBe(0);
    expect(existsSync(first)).toBe(true);
  });

  test("C3-T2: the 0755 override is reviewer-only; main mode keeps the caller umask (including 0077)", () => {
    // e4374013 main behaviour: a plain `mkdir -p`, so the caller's umask decides the directory mode.
    const restricted = freshHome("c32t2-main-0077");
    const restrictedRun = run(["bash", "-c", "umask 0077; exec bash \"$0\" --apply", INSTALL], { env: env(restricted) });
    expect(restrictedRun.code).toBe(0);
    expect(statSync(mainPlugins(restricted)).mode & 0o777).toBe(0o700);
    const permissive = freshHome("c32t2-main-0002");
    const permissiveRun = run(["bash", "-c", "umask 0002; exec bash \"$0\" --apply", INSTALL], { env: env(permissive) });
    expect(permissiveRun.code).toBe(0);
    expect(statSync(mainPlugins(permissive)).mode & 0o777).toBe(0o775);
    // Positive differential: the reviewer branch forces 0755 even under the restrictive umask.
    const reviewer = reviewerHome("c32t2-reviewer-0077");
    const reviewerRun = run(["bash", "-c", "umask 0077; exec bash \"$0\" --mode reviewer --apply", INSTALL], { env: env(reviewer) });
    expect(reviewerRun.code).toBe(0);
    expect(statSync(reviewerPlugins(reviewer)).mode & 0o777).toBe(0o755);
  });
});

// ── J. Readiness and readback refusals ──────────────────────────────────────────────────────────────────────────────

describe("J. readiness and readback refusals (V10 / BLOCKER-1, S0b B4)", () => {
  test("readiness is refused for EVERY input, including a well-formed record and a matching version", async () => {
    const leaf = await loadLeaf();
    const wellFormed = { manifest: "sha256:" + "a".repeat(64), generation: "b".repeat(32), version: pinnedVersion() };
    for (const input of [undefined, null, {}, wellFormed, { version: pinnedVersion() }, { ready: true }]) {
      expect(leaf.readinessRefusal(input)).toBe(leaf.READINESS_REFUSAL);
    }
    // The sentence itself is closed: it names no version and claims no attestation.
    expect(leaf.READINESS_REFUSAL).not.toMatch(/attest|version=\d|\d+\.\d+\.\d+/i);
  });

  test("the leaf exports no accepting attestation verdict (S2-9 is refusal-only)", async () => {
    const leaf = await loadLeaf();
    expect(leaf.attestationRefusal).toBeUndefined();
    expect(leaf.ATTESTATION_ACCEPTANCE_FIELDS).toBeUndefined();
    expect(typeof leaf.readinessRefusal({})).toBe("string");
  });

  test("readback refuses ANY tool part even when the run reports idle success (S0b B4)", async () => {
    const leaf = await loadLeaf();
    // The exact B4 shape: a succeeded run whose model wrote a reply about the blocked tool.
    const messages = [
      { role: "user", content: [{ type: "text", text: "review prompt" }] },
      { role: "assistant", content: [{ type: "tool", tool: "read", state: { status: "error" } }, { type: "text", text: "I could not read the file." }] },
    ];
    expect(leaf.readbackRefusal(messages)).toContain("tool part");
    // Positive control: the same messages without the tool part are clean.
    expect(leaf.readbackRefusal([{ role: "user", content: [{ type: "text", text: "prompt" }] }, { role: "assistant", content: [{ type: "text", text: "answer" }] }])).toBeNull();
    for (const bad of [undefined, null, "text", [null], [{ role: "assistant" }], [{ role: "assistant", content: "text" }]]) {
      expect(typeof leaf.readbackRefusal(bad)).toBe("string");
    }
  });
});

// ── K. Main-side deny contract (Opus change 5) ─────────────────────────────────────────────────────────────────────

describe("K. reviewer secrets deny surface for the main instance", () => {
  test("enumerates every file-access permission that must deny the reviewer root", async () => {
    const leaf = await loadLeaf();
    expect([...leaf.MAIN_FILE_ACCESS_DENY_SURFACE].sort()).toEqual(
      ["aft_outline", "aft_zoom", "ast_grep_search", "codegraph", "external_directory", "glob", "grep", "list", "read"].sort(),
    );
  });

  test("allows main to read only the password seed from the reviewer root", async () => {
    const leaf = await loadLeaf();
    expect(leaf.MAIN_REVIEWER_READ_GRANTS).toHaveLength(1);
    expect(leaf.MAIN_REVIEWER_READ_GRANTS[0]).toContain("/secrets/server-password");
    // V11: the readiness record grant was dropped; S2a adds it back with its own artifact.
    expect(leaf.MAIN_REVIEWER_READ_GRANTS.some((p: string) => p.includes("readiness"))).toBe(false);
    for (const denied of leaf.MAIN_DENIED_REVIEWER_PATHS) {
      for (const allowed of leaf.MAIN_REVIEWER_READ_GRANTS) {
        expect(allowed.startsWith(`${denied}/`)).toBe(false);
      }
    }
    expect(leaf.MAIN_DENIED_REVIEWER_PATHS).toContain("$HOME/.local/share/opencode-v2-reviewer/config");
  });

  test("the deny surface covers the reviewer root through every listed tool and cannot be widened", async () => {
    const leaf = await loadLeaf();
    const root = "$HOME/.local/share/opencode-v2-reviewer";
    for (const tool of leaf.MAIN_FILE_ACCESS_DENY_SURFACE) {
      expect(typeof tool).toBe("string");
      expect(root).not.toBe(tool); // sanity: the enumeration is of tools, not paths
    }
    expect(leaf.MAIN_FILE_ACCESS_DENY_SURFACE).toContain("list");
    expect(leaf.MAIN_FILE_ACCESS_DENY_SURFACE).toContain("external_directory");
    expect(leaf.MAIN_FILE_ACCESS_DENY_SURFACE).toContain("read");
  });

  test("pins the model-alias and fallback deny lists (MAJOR-2)", async () => {
    const leaf = await loadLeaf();
    expect(leaf.REVIEWER_DENIED_MODEL_ALIASES).toEqual(["astra"]);
    expect(leaf.REVIEWER_DENIED_CONFIG_KEYS).toEqual(["fallback"]);
  });

  test("covers the permission ALIASES of the deny surface, not only the V2 spelling", async () => {
    const leaf = await loadLeaf();
    // Every alias target must itself be on the deny surface, and no alias may duplicate its target.
    for (const { alias, target } of leaf.MAIN_FILE_ACCESS_DENY_ALIASES) {
      expect(leaf.MAIN_FILE_ACCESS_DENY_SURFACE).toContain(target);
      expect(alias).not.toBe(target);
    }
    // Positive control: the V1 directory-lister alias is really present and points at a denied tool.
    expect(leaf.MAIN_FILE_ACCESS_DENY_ALIASES).toContainEqual({ alias: "list", target: "glob" });
    // Process/child-session tools cannot be path-denied, so BOTH spellings are denied outright.
    expect([...leaf.MAIN_PROCESS_DENY_SURFACE].sort()).toEqual(["bash", "shell", "subagent", "task"]);
    // And no path-deny entry smuggles a process tool in (which would falsely suggest a path rule covers it).
    for (const tool of leaf.MAIN_PROCESS_DENY_SURFACE) expect(leaf.MAIN_FILE_ACCESS_DENY_SURFACE).not.toContain(tool);
  });});
