import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkReviewer, evaluate, parsePluginList, type AgentInfo } from "../../scripts/check-v2-stack.ts";

const rule = (action: string, effect: string, resource = "*") => ({ action, resource, effect });
const RELAY = ["risk", "resilience", "readability", "reliability", "refuter", "validator"].map((n) => `asi-review-${n}`);

function healthyAgents(): AgentInfo[] {
  const base = [rule("*", "allow"), rule("shell", "deny"), rule("edit", "deny"), rule("read", "deny", "**/*.pem"), rule("read", "deny", "**/.ssh/**")];
  return [
    { id: "gentle-orchestrator", mode: "primary", hidden: false, permissions: base },
    ...RELAY.map((id) => ({ id, mode: "subagent", hidden: true, permissions: base })),
  ];
}

const PLUGIN_TABLE = `ID                          VERSION  SOURCE
aft-opencode                0.62.0   @cortexkit/aft-opencode@~0.62.0
astra-sol-upgrade           local    /x/plugins/astra-sol-upgrade.ts
opencode-magic-context      0.49.30  @cortexkit/opencode-magic-context@~0.49.29
rate-limit-fallback-mapped  local    /x/vendor/opencode-rate-limit-fallback-mapped
systematic                  3.27.2   @fro.bot/systematic@~3.27.2
workflow-health-check       local    /x/plugins/workflow-health-check.ts
sandbox-tools               local    /x/plugins/sandbox-tools.ts
routing-guard               local    /x/plugins/00-routing-guard.ts
reviewer-relay-transport    local    /x/plugins/reviewer-relay-transport.ts
`;

const failures = (agents: AgentInfo[], table: string) => evaluate(agents, parsePluginList(table)).filter((r) => !r.ok).map((r) => r.name);

describe("parsePluginList", () => {
  test("reads the table into ids", () => {
    expect(parsePluginList(PLUGIN_TABLE)).toContain("sandbox-tools");
    expect(parsePluginList(PLUGIN_TABLE)).toHaveLength(9);
  });
  test("a plugin that failed to load shows as '-'", () => {
    expect(parsePluginList("ID VERSION SOURCE\n-  1.0.0  x\n")).toEqual(["-"]);
  });
  test("an empty answer is no plugins", () => {
    expect(parsePluginList("No plugins found\n")).toEqual([]);
  });
});

describe("evaluate", () => {
  test("a healthy stack passes every check", () => {
    expect(failures(healthyAgents(), PLUGIN_TABLE)).toEqual([]);
  });

  test("host shell allowed for the orchestrator fails", () => {
    const agents = healthyAgents();
    agents[0]!.permissions = [rule("*", "allow"), rule("shell", "allow")];
    expect(failures(agents, PLUGIN_TABLE)).toContain("orchestrator: host shell denied");
  });

  test("the LAST matching rule decides (a later allow overrides an earlier deny)", () => {
    const agents = healthyAgents();
    agents[0]!.permissions = [rule("shell", "deny"), rule("shell", "allow"), rule("edit", "deny")];
    expect(failures(agents, PLUGIN_TABLE)).toContain("orchestrator: host shell denied");
  });

  test("host edit allowed fails", () => {
    const agents = healthyAgents();
    agents[0]!.permissions = [rule("shell", "deny"), rule("edit", "allow")];
    expect(failures(agents, PLUGIN_TABLE)).toContain("orchestrator: host edit denied");
  });

  test("a missing orchestrator fails", () => {
    expect(failures(healthyAgents().slice(1), PLUGIN_TABLE)).toContain("orchestrator: present");
  });

  test("a missing relay agent fails", () => {
    expect(failures(healthyAgents().filter((a) => a.id !== "asi-review-risk"), PLUGIN_TABLE)).toContain("relay agents: all 6 present, hidden subagents");
  });

  test("a relay agent that is not hidden fails", () => {
    const agents = healthyAgents();
    agents[1]!.hidden = false;
    expect(failures(agents, PLUGIN_TABLE)).toContain("relay agents: all 6 present, hidden subagents");
  });

  test("secret-read denials missing fails", () => {
    const agents = healthyAgents();
    agents[0]!.permissions = [rule("shell", "deny"), rule("edit", "deny")];
    expect(failures(agents, PLUGIN_TABLE)).toContain("orchestrator: secret reads denied");
  });

  test("a missing plugin fails and is named", () => {
    const results = evaluate(healthyAgents(), parsePluginList(PLUGIN_TABLE.replace(/^routing-guard .*\n/m, "")));
    const bad = results.find((r) => !r.ok);
    expect(bad?.name).toBe("plugins: all expected loaded");
    expect(bad?.detail).toContain("routing-guard");
  });

  test("Orca's TUI status plugins (id '-', no package.json) are not load failures", () => {
    const orca = "-   local    /home/u/.config/opencode/plugins/orca-opencode-status-tui\n-   local    /home/u/.config/opencode/plugins/orca-opencode2-status-tui\n";
    expect(failures(healthyAgents(), PLUGIN_TABLE + orca)).not.toContain("plugins: none failed to load");
  });
  test("a local '-' plugin that is not an Orca status plugin still fails", () => {
    expect(failures(healthyAgents(), PLUGIN_TABLE + "-   local    /home/u/.config/opencode/plugins/orca-status-tui-evil\n")).toContain("plugins: none failed to load");
    expect(failures(healthyAgents(), PLUGIN_TABLE + "-   local    /home/u/.config/opencode/plugins/sandbox-tools\n")).toContain("plugins: none failed to load");
  });
  test("a plugin that failed to load fails", () => {
    expect(failures(healthyAgents(), PLUGIN_TABLE + "-  9.9.9  broken\n")).toContain("plugins: none failed to load");
  });
});

describe("checkReviewer", () => {
  const roots: string[] = [];
  afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const REVIEWER = ".local/share/opencode-v2-reviewer";
  const ANCHOR = ".local/share/opencode-v2/config/opencode/.q178-reviewer-manifest-v1.anchor";

  /** A home and a scripts folder in which the reviewer runs with a current manifest. */
  function fixture() {
    const root = mkdtempSync(join(tmpdir(), "v2-check-"));
    roots.push(root);
    const home = join(root, "home");
    const scripts = join(root, "scripts");
    const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return sha(text); };
    const manifest = JSON.stringify({
      binary: { path: join(root, "opencode"), sha256: put(join(root, "opencode"), "binary") },
      configSha256: put(join(home, REVIEWER, "config/opencode/opencode.json"), "config"),
      profile: { sha256: put(join(home, ".config/nono/profiles/opencode-v2-reviewer-secure.json"), "profile") },
      launchPolicy: {
        reviewerConfSha256: put(join(scripts, "secure-launcher-v2-reviewer.conf"), "reviewer conf"),
        sharedConfSha256: put(join(scripts, "secure-launcher.conf"), "shared conf"),
        launcherSha256: put(join(scripts, "start-secure-opencode-v2-reviewer"), "launcher"),
      },
      plugins: { "lib/policy.ts": put(join(home, REVIEWER, "config/opencode/plugins/lib/policy.ts"), "policy") },
    });
    put(join(home, REVIEWER, "control/q178-reviewer-manifest-v1.json"), manifest);
    put(join(home, ANCHOR), manifest);
    put(join(home, REVIEWER, "readiness/ready.json"), JSON.stringify({ manifestSha256: sha(manifest) }));
    return { home, scripts, put };
  }
  const failed = (home: string, scripts: string, answers = true) => checkReviewer(home, scripts, answers).filter((r) => !r.ok);

  test("a running reviewer with a current manifest passes", () => {
    const { home, scripts } = fixture();
    expect(checkReviewer(home, scripts, true).map((r) => r.ok)).toEqual([true, true, true]);
  });

  test("a reviewer that does not answer fails", () => {
    const { home, scripts } = fixture();
    expect(failed(home, scripts, false).map((r) => r.name)).toEqual(["reviewer: server answers"]);
  });

  test("a changed shared launcher file fails while the old reviewer still runs, and is named with the correction", () => {
    const { home, scripts, put } = fixture();
    put(join(scripts, "secure-launcher.conf"), "shared conf with one more project");
    const bad = failed(home, scripts);
    expect(bad.map((r) => r.name)).toEqual(["reviewer: manifest is current"]);
    expect(bad[0]!.detail).toContain("secure-launcher.conf");
    expect(bad[0]!.detail).toContain("--mode reviewer --apply");
  });

  test.each([
    ["the reviewer profile", ".config/nono/profiles/opencode-v2-reviewer-secure.json"],
    ["the reviewer config", `${REVIEWER}/config/opencode/opencode.json`],
    ["a reviewer plugin", `${REVIEWER}/config/opencode/plugins/lib/policy.ts`],
  ])("a change to %s fails", (_name, path) => {
    const { home, scripts, put } = fixture();
    put(join(home, path), "changed");
    expect(failed(home, scripts).map((r) => r.name)).toEqual(["reviewer: manifest is current"]);
  });

  test("a trusted copy that differs from the manifest fails", () => {
    const { home, scripts, put } = fixture();
    put(join(home, ANCHOR), "{}");
    expect(failed(home, scripts).map((r) => r.name)).toEqual(["reviewer: manifest is current"]);
  });

  test("a reviewer that started with an older manifest fails", () => {
    const { home, scripts, put } = fixture();
    put(join(home, REVIEWER, "readiness/ready.json"), JSON.stringify({ manifestSha256: sha("older") }));
    expect(failed(home, scripts).map((r) => r.name)).toEqual(["reviewer: started with this manifest"]);
  });

  test("missing or unreadable files fail and do not throw", () => {
    const { home, scripts, put } = fixture();
    put(join(home, REVIEWER, "readiness/ready.json"), "not json");
    rmSync(join(home, REVIEWER, "control"), { recursive: true });
    expect(failed(home, scripts).map((r) => r.name)).toEqual(["reviewer: manifest is current", "reviewer: started with this manifest"]);
  });
});
