import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { REVIEWER_ORIGIN } from "../../opencode/plugins-v2/lib/reviewer-server-client.ts";

/**
 * V6 (docs/upgrades/opencode-v2.md): confinement and launch for the parallel V2 stack. Everything V1 uses stays
 * untouched: separate binary, XDG roots, port, nono profile, launcher and installer.
 */
const ROOT = resolve(import.meta.dir, "../..");
const V1_PROFILE = JSON.parse(readFileSync(join(ROOT, "nono/profile/opencode-secure.json"), "utf8"));
const V2_PROFILE_PATH = join(ROOT, "nono/profile/opencode-v2-secure.json");
const SECRET = "TESTSECRET-do-not-log-9f3a";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "v2-launch-test-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function run(cmd: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) {
  const proc = Bun.spawnSync(cmd, { cwd: opts.cwd, env: { PATH: process.env.PATH ?? "", ...opts.env }, stdin: "ignore" });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

const grants = (profile: any): string[] => [
  ...(profile.filesystem?.allow ?? []),
  ...(profile.filesystem?.allow_file ?? []),
  ...(profile.filesystem?.read ?? []),
  ...(profile.filesystem?.read_file ?? []),
];

/**
 * Q178 S3b-2: the four documented additions, named once. Every row below derives from these, so a
 * changed value fails here instead of silently passing both the profile and the test.
 */
const ADDED_READINESS_READ = "$HOME/.local/share/opencode-v2-reviewer/readiness";
const ADDED_SEED_READ_FILE = "$HOME/.local/share/opencode-v2-reviewer/secrets/server-password";
const ADDED_OPEN_PORT = 4198;
const BASE_VERSION = "0.1.3";
const PROFILE_VERSION = "0.2.0";
const REVIEWER_ROOT = "$HOME/.local/share/opencode-v2-reviewer";

/** The documented V2-only read roots (plus the S3b readiness addition), named once for every parity row. */
const V2_ONLY_READS = [
  "$HOME/.local/share/opencode-v2/prefix",
  "$HOME/.local/share/opencode-v2/config",
  "$HOME/.local/share/claude",
  ADDED_READINESS_READ,
];

/**
 * The base bytes: the committed profile minus the four additions, built here. Each addition is
 * removed exactly once (asserted by the occurrence counts in P4), so the resulting base is the real
 * pre-slice profile and the delta computed against it is meaningful.
 */
function subtractAdditions(profile: any): any {
  const base = JSON.parse(JSON.stringify(profile));
  base.filesystem.read = base.filesystem.read.filter((path: string) => path !== ADDED_READINESS_READ);
  if (base.filesystem.read_file !== undefined) {
    base.filesystem.read_file = base.filesystem.read_file.filter((path: string) => path !== ADDED_SEED_READ_FILE);
    if (base.filesystem.read_file.length === 0) delete base.filesystem.read_file;
  }
  base.network.open_port = base.network.open_port.filter((port: number) => port !== ADDED_OPEN_PORT);
  base.meta.version = BASE_VERSION;
  return base;
}

const asList = (value: unknown): string[] => (Array.isArray(value) ? [...value] : []);

describe("V2 nono profile", () => {
  const v2 = JSON.parse(readFileSync(V2_PROFILE_PATH, "utf8"));

  // Owner ruling 2026-11-14: the only expected V2 deltas, documented in the profile header.
  const V2_ONLY_HOSTS = ["api.anthropic.com", "platform.claude.com"];
  const V2_ONLY_GIT_GRANTS = ["$HOME/ai-workspace/worktrees/*/*/.git"];

  test("has its own name and does not reuse the V1 profile name", () => {
    expect(v2.meta.name).toBe("opencode-v2-secure");
    expect(v2.meta.name).not.toBe(V1_PROFILE.meta.name);
  });

  test("grants none of the V1 roots (V1 and V2 must not share a config, data or cache root)", () => {
    const v1Roots = ["$HOME/.opencode", "$HOME/.local/share/opencode", "$HOME/.local/state/opencode", "$HOME/.cache/opencode", "$HOME/.config/opencode"];
    for (const grant of grants(v2)) expect(v1Roots).not.toContain(grant);
  });

  test("grants write access to the V2 data, state and cache roots and the control directory", () => {
    const writable = [...v2.filesystem.allow, ...(v2.filesystem.allow_file ?? [])];
    for (const root of ["data", "state", "cache"]) expect(writable).toContain(`$HOME/.local/share/opencode-v2/${root}`);
    expect(writable).toContain("$HOME/.local/share/opencode-sandbox-control");
  });

  test("the V2 config root, which holds the security plugins, is read-only for the confined agent", () => {
    // Landlock cannot carve a read-only subdirectory out of a writable grant (nono refuses a deny overlap), so the
    // whole config root is read-only: a prompt-injected agent cannot overwrite its own routing guard or fragments.
    const configRoot = "$HOME/.local/share/opencode-v2/config";
    const writable = [...v2.filesystem.allow, ...(v2.filesystem.allow_file ?? [])];
    expect(writable.filter((p: string) => p === configRoot || configRoot.startsWith(`${p}/`) || p.startsWith(`${configRoot}/`))).toEqual([]);
    expect(v2.filesystem.read).toContain(configRoot);
  });

  test("grants write access to V1's project .git directories plus the documented worktrees grant (the review transport writes a frozen-git temp dir there)", () => {
    // Found 2026-10-30: with .git read-only the provider could not verify the repository context and refused every lens
    // with binding_mismatch. The grant reopens hook planting by the sandboxed server, accepted for V1 parity.
    // Owner ruling 2026-11-14: the extra worktrees wildcard is ratified because some directories under
    // ~/ai-workspace/worktrees are real clones with their own real .git directories (e.g. workflow_optimisation/pm-only-clone);
    // linked worktrees resolve through their own project grant. Exact equality still rejects any OTHER addition.
    const gitGrants = (profile: any) => [...profile.filesystem.allow].filter((p: string) => /(^|\/)\.git$/.test(p)).sort();
    expect(gitGrants(V1_PROFILE).length).toBeGreaterThan(0); // positive control: this check can fail
    expect(gitGrants(v2)).toEqual([...gitGrants(V1_PROFILE), ...V2_ONLY_GIT_GRANTS].sort());
    expect(gitGrants(v2)).toContain("$HOME/ai-workspace/workflow_optimisation/.git");
    expect(v2.filesystem.read).toContain("$HOME/agent-sandbox-integration");
  });

  test("no writable grant covers the V2 root itself or any of its parents", () => {
    const v2root = "$HOME/.local/share/opencode-v2";
    const writable = [...v2.filesystem.allow, ...(v2.filesystem.allow_file ?? [])];
    for (const parent of ["$HOME", "$HOME/.local", "$HOME/.local/share", v2root]) expect(writable).not.toContain(parent);
  });

  test("denies the sources V2 would otherwise read: ~/.claude and ~/.agents", () => {
    expect(v2.filesystem.deny).toContain("$HOME/.claude");
    expect(v2.filesystem.deny).toContain("$HOME/.agents");
    expect(grants(v2).some((grant: string) => grant.includes("$HOME/.agents"))).toBe(false);
  });

  test("keeps every V1 credential-store denial", () => {
    for (const path of V1_PROFILE.filesystem.deny) expect(v2.filesystem.deny).toContain(path);
  });

  test("listens on the V2 port, never 4096", () => {
    expect(v2.network.listen_port).toEqual([4097]);
    expect(v2.network.open_port).toContain(4097);
    expect(v2.network.open_port).not.toContain(4096);
    expect(v2.network.listen_port).not.toContain(4096);
  });

  test("reaches the same hosts and project roots as V1, with the same isolation", () => {
    // V2 adds api.anthropic.com for the Claude Agent provider (verified 2026-10-31: claude.ai is not needed) and read access to the Claude binary tree. The broker's shared review clones are a write grant (Q204) with its own test below.
    // Owner ruling 2026-11-14: platform.claude.com is a deliberate V2 host (the claude-agent provider needs its console host when required; api.anthropic.com remains the API host). Subtracting exactly these two documented hosts must still equal V1, so any OTHER addition fails.
    expect(v2.network.allow_domain.filter((d: string) => !V2_ONLY_HOSTS.includes(d))).toEqual(V1_PROFILE.network.allow_domain);
    for (const host of V2_ONLY_HOSTS) expect(v2.network.allow_domain).toContain(host);
    const v2Only = V2_ONLY_READS;
    expect(v2.filesystem.read.filter((p: string) => !v2Only.includes(p)).sort()).toEqual(
      V1_PROFILE.filesystem.read.filter((p: string) => p !== "$HOME/.agents/skills").sort(),
    );
    expect(v2.security).toEqual(V1_PROFILE.security);
    expect(v2.workdir).toEqual(V1_PROFILE.workdir);
  });

  test("grants write access to the broker's shared review clones and nothing wider (Q204)", () => {
    const reviewClones = "$HOME/.local/state/opencode-sandbox/review-clones";
    expect(v2.meta.version).toBe(PROFILE_VERSION);
    // Q204, owner 2026-12-23: the reviewer transport reserves each lens in the clone's own review store. With a
    // read grant the provider refused every lens of a staged review with binding_mismatch.
    expect(v2.filesystem.allow.filter((p: string) => p === reviewClones)).toHaveLength(1);
    expect(v2.filesystem.read).not.toContain(reviewClones);
    const writable = [...v2.filesystem.allow, ...(v2.filesystem.allow_file ?? [])];
    // No other entry under the broker state root is writable.
    expect(writable.filter((p: string) => p.includes("/.local/state/opencode-sandbox"))).toEqual([reviewClones]);
    // Only the narrow, disposable clone subtree is granted: neither the broker
    // state root nor any parent may be granted read or write.
    for (const parent of ["$HOME/.local/state", "$HOME/.local/state/opencode-sandbox"]) {
      expect(v2.filesystem.read).not.toContain(parent);
      expect(writable).not.toContain(parent);
    }
  });

  const maybeNono = Bun.which("nono") ? test : test.skip; // skipped visibly when nono is not installed
  maybeNono("P10 CONTROL: is accepted by `nono profile validate` (positive control: a broken profile is rejected)", () => {
    const good = run(["nono", "profile", "validate", V2_PROFILE_PATH]);
    expect(good.code).toBe(0);
    const bad = join(scratch, "bad.json");
    writeFileSync(bad, '{"filesystem": {"allow": "not-a-list"}}');
    expect(run(["nono", "profile", "validate", bad]).code).not.toBe(0);
  });

  // ── Q178 S3b-2: the reviewer read set and its launch parity ──────────────────────────────────
  // The four additions map one-to-one onto the reader's three opens plus its one outbound port.

  test("P1: main read contains the reviewer's published readiness directory, and it is a directory grant", () => {
    expect(v2.filesystem.read).toContain(ADDED_READINESS_READ);
    // Positive control: the same predicate is not trivially true for an unrelated path.
    expect(v2.filesystem.read).not.toContain(`${REVIEWER_ROOT}/readiness-staging`);
    // It names the directory, never a file inside it.
    expect(v2.filesystem.read).not.toContain(`${ADDED_READINESS_READ}/ready.json`);
  });

  test("P2: main read_file is exactly the one reviewer seed path", () => {
    expect(v2.filesystem.read_file).toEqual([ADDED_SEED_READ_FILE]);
    // The secrets DIRECTORY is never granted in any form, so nothing else under it is reachable.
    const secretsDir = "$HOME/.local/share/opencode-v2-reviewer/secrets";
    for (const granted of grants(v2)) expect({ granted, isSecretsDir: granted === secretsDir }).toEqual({ granted, isSecretsDir: false });
    // Positive control: the directory form WOULD be matched by the predicate above.
    expect(grants({ filesystem: { read: [secretsDir] } })).toContain(secretsDir);
  });

  test("P3: main reaches the reviewer port outbound and still listens only on 4097", () => {
    expect(v2.network.open_port).toContain(ADDED_OPEN_PORT);
    expect(v2.network.listen_port).toEqual([4097]);
    // Positive control: the main stack never adopts the reviewer's listen port.
    expect(v2.network.listen_port).not.toContain(ADDED_OPEN_PORT);
  });

  test("P4: the whole-profile delta against the base bytes equals exactly the four additions", () => {
    const base = subtractAdditions(v2);
    // Each addition occurs exactly once in the committed profile, so removing it once is exact, and
    // the base carries NONE of them afterwards.
    expect({ key: "read", count: v2.filesystem.read.filter((path: string) => path === ADDED_READINESS_READ).length }).toEqual({ key: "read", count: 1 });
    expect({ key: "read-base", count: base.filesystem.read.filter((path: string) => path === ADDED_READINESS_READ).length })
      .toEqual({ key: "read-base", count: 0 });
    expect({
      key: "read_file",
      count: asList(v2.filesystem.read_file).filter((path: string) => path === ADDED_SEED_READ_FILE).length,
    }).toEqual({ key: "read_file", count: 1 });
    // The pre-slice profile had no read_file key at all, so subtracting its one entry removes the key.
    expect({ key: "read_file-base", present: Object.hasOwn(base.filesystem, "read_file") })
      .toEqual({ key: "read_file-base", present: false });
    expect({
      key: "open_port",
      count: asList(v2.network.open_port).filter((port: number) => port === ADDED_OPEN_PORT).length,
    }).toEqual({ key: "open_port", count: 1 });
    expect({ key: "open_port-base", count: asList(base.network.open_port).filter((port: number) => port === ADDED_OPEN_PORT).length })
      .toEqual({ key: "open_port-base", count: 0 });

    const added = (after: readonly string[], before: readonly string[]) => after.filter((value) => !before.includes(value)).sort();
    const removed = (after: readonly string[], before: readonly string[]) => before.filter((value) => !after.includes(value)).sort();
    const pairs: Array<[string, string[], string[]]> = [
      ["allow", asList(v2.filesystem.allow), asList(base.filesystem.allow)],
      ["allow_file", asList(v2.filesystem.allow_file), asList(base.filesystem.allow_file)],
      ["read", asList(v2.filesystem.read), asList(base.filesystem.read)],
      ["read_file", asList(v2.filesystem.read_file), asList(base.filesystem.read_file)],
      ["open_port", asList(v2.network.open_port).map(String), asList(base.network.open_port).map(String)],
      ["listen_port", asList(v2.network.listen_port).map(String), asList(base.network.listen_port).map(String)],
    ];
    for (const [key, after, before] of pairs) {
      expect(`${key}:added:${JSON.stringify(added(after, before))}`).toBe(`${key}:added:${JSON.stringify(
        key === "read" ? [ADDED_READINESS_READ]
          : key === "read_file" ? [ADDED_SEED_READ_FILE]
          : key === "open_port" ? [String(ADDED_OPEN_PORT)]
          : [],
      )}`);
      expect(`${key}:removed:${JSON.stringify(removed(after, before))}`).toBe(`${key}:removed:[]`);
    }
    // Version is the fourth addition, and the base carries the pre-slice version.
    expect({ base: base.meta.version, current: v2.meta.version }).toEqual({ base: BASE_VERSION, current: PROFILE_VERSION });
    // Control: an extra addition anywhere is visible to this delta, not only under the reviewer root.
    const widened = JSON.parse(JSON.stringify(v2));
    widened.filesystem.allow.push("$HOME/.local/share/opencode-v2-reviewer/data");
    expect(added(asList(widened.filesystem.allow), asList(base.filesystem.allow))).toEqual(["$HOME/.local/share/opencode-v2-reviewer/data"]);
  });

  test("P5: the profile version is 0.2.0", () => {
    expect(v2.meta.version).toBe(PROFILE_VERSION);
    // Positive control: the pre-slice version is a different value.
    expect(BASE_VERSION).not.toBe(PROFILE_VERSION);
  });

  test("P6: the client origin port equals the profile open_port equals V2R_PORT from the launcher conf", () => {
    // Three independent sources must name ONE endpoint; none of the three is re-hardcoded here.
    const conf = readFileSync(join(ROOT, "scripts/secure-launcher-v2-reviewer.conf"), "utf8");
    const portLine = /^V2R_PORT="(\d+)"$/m.exec(conf);
    expect(portLine).not.toBeNull();
    const confPort = Number(portLine![1]!);
    const clientPort = Number(new URL(REVIEWER_ORIGIN).port);
    // The profile grants exactly that port outbound and never listens on it.
    expect({ client: clientPort, conf: confPort, granted: v2.network.open_port.includes(confPort) })
      .toEqual({ client: confPort, conf: confPort, granted: true });
    expect(v2.network.listen_port).not.toContain(confPort);
    // Control: the pin is not trivially satisfied by an unrelated port from the same conf.
    expect(confPort).not.toBe(4097);
    expect(v2.network.open_port).not.toContain(4096);
  });

  test("P8: the main profile carries the reviewer-root grants and no wider reviewer-root path", () => {
    // The positive half of the absence proof: false at base, true now.
    expect(grants(v2)).toContain(ADDED_READINESS_READ);
    expect(grants(v2)).toContain(ADDED_SEED_READ_FILE);
    // Control: the predicate would match a wider grant if one existed.
    const noGrant = [
      REVIEWER_ROOT,
      `${REVIEWER_ROOT}/readiness-staging`,
      `${REVIEWER_ROOT}/readiness-commit`,
      `${REVIEWER_ROOT}/control`,
      `${REVIEWER_ROOT}/control/warmup`,
      `${REVIEWER_ROOT}/secrets`,
      `${REVIEWER_ROOT}/credential`,
      `${REVIEWER_ROOT}/credential/pool-proxy-key`,
      `${REVIEWER_ROOT}/config`,
      `${REVIEWER_ROOT}/data`,
      `${REVIEWER_ROOT}/state`,
      `${REVIEWER_ROOT}/cache`,
      `${REVIEWER_ROOT}/location`,
      "$HOME/.local/state/opencode-sandbox",
      "$HOME/.config/nono",
    ];
    for (const path of noGrant) expect({ path, granted: grants(v2).includes(path) }).toEqual({ path, granted: false });
  });

  test("P9 CONTROL: the V1 profile carries no reviewer-root grant and parity holds after the documented delta", () => {
    const v1Granted = grants(V1_PROFILE);
    for (const path of [REVIEWER_ROOT, ADDED_READINESS_READ, ADDED_SEED_READ_FILE]) {
      expect({ path, granted: v1Granted.includes(path) }).toEqual({ path, granted: false });
    }
    // V1 has no read_file key at all, so the delta leaves an empty list.
    expect(asList(V1_PROFILE.filesystem.read_file)).toEqual([]);
    // Documented delta on reads: the four v2-only roots plus the readiness addition.
    expect(asList(v2.filesystem.read).filter((path: string) => !V2_ONLY_READS.includes(path) && path !== ADDED_READINESS_READ).sort())
      .toEqual(asList(V1_PROFILE.filesystem.read).filter((path: string) => path !== "$HOME/.agents/skills").sort());
    expect(asList(v2.filesystem.read_file).filter((path: string) => path !== ADDED_SEED_READ_FILE)).toEqual([]);
    // Ports: V1's documented 4096 becomes 4097 on V2, and 4198 is the only further addition.
    const v1PortsMapped = asList(V1_PROFILE.network.open_port).map((port: number) => (port === 4096 ? 4097 : port));
    expect(asList(v2.network.open_port).filter((port: number) => port !== ADDED_OPEN_PORT)).toEqual(v1PortsMapped);
    const v1Listen = asList(V1_PROFILE.network.listen_port).map((port: number) => (port === 4096 ? 4097 : port));
    expect(asList(v2.network.listen_port)).toEqual(v1Listen);
  });

  test("S4a no grant reaches the relay-owner directory (positive control matches one)", () => {
    const dir = "$HOME/.local/share/opencode-v2/state/q178-relay-owner";
    const matches = (grant: string) => grant === dir || grant.startsWith(`${dir}/`);
    for (const grant of grants(v2)) expect({ grant, matches: matches(grant) }).toEqual({ grant, matches: false });
    // Positive control: the predicate would match a grant that exposes the lease.
    expect(matches(`${dir}/lease`)).toBe(true);
  });

  test("S4a listen_port stays [4097] and the four-addition profile delta still holds", () => {
    expect(v2.network.listen_port).toEqual([4097]);
    const base = subtractAdditions(v2);
    const restored = JSON.parse(JSON.stringify(base));
    restored.filesystem.read.push(ADDED_READINESS_READ);
    restored.filesystem.read_file = [ADDED_SEED_READ_FILE];
    restored.network.open_port.push(ADDED_OPEN_PORT);
    restored.meta.version = PROFILE_VERSION;
    const norm = (p: any) => ({
      ...p,
      filesystem: { ...p.filesystem, read: [...p.filesystem.read].sort(), read_file: [...(p.filesystem.read_file ?? [])].sort() },
      network: { ...p.network, open_port: [...p.network.open_port].sort() },
    });
    expect(norm(restored)).toEqual(norm(v2));
    // Positive control: a fifth addition breaks the delta.
    restored.network.listen_port.push(4198);
    expect(norm(restored)).not.toEqual(norm(v2));
  });
});

describe("V2 launcher config", () => {
  const show = (home: string) =>
    run(["bash", "-c", `source "${ROOT}/scripts/secure-launcher-v2.conf"; printf '%s\\n' "$V2_PORT" "$V2_BIN" "$V2_NONO_PROFILE" "$V2_ROOT" "$CONTROL_DIR"`], { env: { HOME: home } });

  test("uses port 4097, a binary outside ~/.opencode, and roots under opencode-v2", () => {
    const home = join(scratch, "home-conf");
    mkdirSync(home);
    const [port, bin, profile, v2root, control] = show(home).out.trim().split("\n");
    expect(port).toBe("4097");
    expect(bin!.startsWith(join(home, ".opencode"))).toBe(false);
    expect(bin).toContain("opencode-v2");
    expect(profile).toBe("opencode-v2-secure");
    expect(v2root).toBe(join(home, ".local/share/opencode-v2"));
    expect(control).toBe(join(home, ".local/share/opencode-sandbox-control"));
  });
});

/**
 * Q178 Opus change 7: the main stack must never load the reviewer's isolation entry or its policy leaf. The main plugin
 * inventory is pinned as an EXACT list (not merely "does not contain"), so any addition — including a hand merge of the
 * isolation module — fails here. The reviewer inventory is a separate list in its own conf.
 *
 * Provenance: this describe block was introduced by the S2 baseline commit (`b5eed9b`), not by S1 (`e437401`), so
 * `broker/tests/v2-launch.test.ts` is an S2-introduced surface and belongs in the S2 owner path list.
 */
describe("Q178 main/reviewer plugin inventory separation", () => {
  const showFiles = (conf: string) =>
    run(["bash", "-c", `source "${ROOT}/scripts/${conf}"; printf '%s\\n' "\${${conf.includes("reviewer") ? "V2R_PLUGIN_FILES" : "V2_PLUGIN_FILES"}[@]}"`], { env: { HOME: join(scratch, "home-files") } });

  /** The pinned main inventory as of Q178; a change to it must be a reviewed decision, not a side effect. */
  const MAIN_PLUGIN_FILES = [
    "opencode/plugins-v2/00-routing-guard.ts|00-routing-guard.ts",
    "opencode/plugins-v2/01-peak-hours-guard.ts|01-peak-hours-guard.ts",
    "opencode/plugins-v2/reviewer-relay-transport.ts|reviewer-relay-transport.ts",
    "opencode/plugins-v2/sandbox-tools.ts|sandbox-tools.ts",
    "opencode/plugins-v2/lib/approval-text.ts|lib/approval-text.ts",
    "opencode/plugins-v2/lib/guard-core.ts|lib/guard-core.ts",
    "opencode/plugins-v2/lib/peak-hours-core.ts|lib/peak-hours-core.ts",
    "opencode/plugins-v2/lib/relay-v2.ts|lib/relay-v2.ts",
    "opencode/plugins-v2/lib/reviewer-host.ts|lib/reviewer-host.ts",
    "opencode/plugins-v2/lib/reviewer-ownership.ts|lib/reviewer-ownership.ts",
    "opencode/plugins-v2/lib/reviewer-production.ts|lib/reviewer-production.ts",
    "opencode/plugins-v2/lib/reviewer-server-client.ts|lib/reviewer-server-client.ts",
    "opencode/plugins-v2/lib/v2-adapter.ts|lib/v2-adapter.ts",
    "opencode/plugins/lib/apply-preview-guard.ts|lib/apply-preview-guard.ts",
    "opencode/plugins/lib/broker-client.ts|lib/broker-client.ts",
    "opencode/plugins/lib/host-tool-approval.ts|lib/host-tool-approval.ts",
    "opencode/plugins/lib/reviewer-relay-core.ts|lib/reviewer-relay-core.ts",
    "opencode/plugins/lib/sandbox-edit-core.ts|lib/sandbox-edit-core.ts",
    "opencode/plugins/lib/session-agent-binding.ts|lib/session-agent-binding.ts",
    "opencode/plugins/lib/tool-runtime.ts|lib/tool-runtime.ts",
    "opencode/plugins/lib/tool-specs-host-ops.ts|lib/tool-specs-host-ops.ts",
    "opencode/plugins/lib/tool-specs-host-register.ts|lib/tool-specs-host-register.ts",
    "opencode/plugins/lib/tool-specs-host-result.ts|lib/tool-specs-host-result.ts",
    "opencode/plugins/lib/tool-specs-review-capture.ts|lib/tool-specs-review-capture.ts",
    "opencode/plugins/lib/tool-specs-review-read.ts|lib/tool-specs-review-read.ts",
    "opencode/plugins/lib/tool-specs-sandbox.ts|lib/tool-specs-sandbox.ts",
  ];

  test("the main V2 inventory matches its pinned list exactly and carries no reviewer isolation module", () => {
    const files = showFiles("secure-launcher-v2.conf").out.trim().split("\n");
    expect(files).toEqual(MAIN_PLUGIN_FILES);
    // Absence-on-purpose: neither the entry nor the leaf may ever enter the main stack.
    expect(files.filter((line) => line.includes("reviewer-server-isolation"))).toEqual([]);
    expect(files.filter((line) => line.includes("reviewer-isolation-policy"))).toEqual([]);
    // Positive control for that absence check: the same predicate DOES match the reviewer inventory.
    const reviewer = showFiles("secure-launcher-v2-reviewer.conf").out.trim().split("\n");
    expect(reviewer.filter((line) => line.includes("reviewer-server-isolation"))).toHaveLength(1);
    expect(reviewer.filter((line) => line.includes("reviewer-isolation-policy"))).toHaveLength(1);
    // The reviewer inventory is exactly those two entries: no main plugin array is mirrored into the reviewer root.
    expect(reviewer).toEqual([
      "opencode/plugins-v2/reviewer-server-isolation.ts|reviewer-server-isolation.ts",
      "opencode/plugins-v2/lib/reviewer-isolation-policy.ts|lib/reviewer-isolation-policy.ts",
    ]);
    // The two inventories are disjoint.
    expect(files.filter((line) => reviewer.includes(line))).toEqual([]);
  });

  test("pins reviewer 4198 apart from the main 4097 and the V1 4096", () => {
    const reviewer = run(["bash", "-c", `source "${ROOT}/scripts/secure-launcher-v2-reviewer.conf"; printf '%s\\n' "$V2R_PORT" "$V2R_HOSTNAME"`], { env: { HOME: join(scratch, "home-port") } }).out.trim().split("\n");
    const main = run(["bash", "-c", `source "${ROOT}/scripts/secure-launcher-v2.conf"; printf '%s\\n' "$V2_PORT"`], { env: { HOME: join(scratch, "home-port") } }).out.trim();
    expect(reviewer[0]).toBe("4198");
    expect(reviewer[1]).toBe("127.0.0.1");
    expect(main).toBe("4097");
    expect(reviewer[0]).not.toBe(main);
    expect([main, reviewer[0]]).not.toContain("4096");
  });
});

describe("start-secure-opencode-v2", () => {
  const LAUNCHER = join(ROOT, "scripts/start-secure-opencode-v2");

  /** A throwaway HOME with a fake V2 binary, a password file and a fake nono that records what it is given. */
  function setup(name: string, options: { passwordMode?: number; noPassword?: boolean; noBinary?: boolean; noServerHome?: boolean } = {}) {
    const home = join(scratch, name);
    const v2root = join(home, ".local/share/opencode-v2");
    const binDir = join(v2root, "prefix/node_modules/.bin");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(home, ".local/share/opencode-sandbox-control"), { recursive: true });
    if (!options.noBinary) {
      writeFileSync(join(binDir, "opencode2"), "#!/bin/sh\nexit 0\n");
      chmodSync(join(binDir, "opencode2"), 0o755);
    }
    if (!options.noPassword) {
      writeFileSync(join(v2root, "server-password"), `${SECRET}\n`);
      chmodSync(join(v2root, "server-password"), options.passwordMode ?? 0o600);
    }
    if (!options.noServerHome) {
      // The server runs with HOME=<config root>/home, which holds only the Systematic overlay (the plugin reads
      // $HOME/.config/opencode and the V2 profile does not grant the V1 tree). The launcher refuses to start without it.
      const overlayDir = join(v2root, "config/home/.config/opencode");
      mkdirSync(overlayDir, { recursive: true });
      writeFileSync(join(overlayDir, "systematic.jsonc"), "{}\n");
    }
    const log = join(home, "nono.log");
    const fakeNono = join(home, "nono");
    writeFileSync(
      fakeNono,
      `#!/bin/sh\ncase "$*" in *validate*|*--dry-run*) exit 0;; esac\n{ echo "ARGS: $*"; env | sort; } > "${log}"\nexit 0\n`,
    );
    chmodSync(fakeNono, 0o755);
    return { home, log, fakeNono, cwd: join(home, ".local/share/opencode-sandbox-control") };
  }

  const launch = (s: ReturnType<typeof setup>, extra: string[] = []) =>
    run(["bash", LAUNCHER, ...extra], { cwd: s.cwd, env: { HOME: s.home, NONO_BIN: s.fakeNono } });

  test("refuses to start from a git checkout (exit 3), before touching anything else", () => {
    const s = setup("refuse-git");
    const checkout = join(s.home, "some-checkout");
    mkdirSync(join(checkout, ".git"), { recursive: true });
    const r = run(["bash", LAUNCHER], { cwd: checkout, env: { HOME: s.home, NONO_BIN: s.fakeNono } });
    expect(r.code).toBe(3);
    expect(existsSync(s.log)).toBe(false);
  });

  test("refuses to start from inside a configured project root (exit 3)", () => {
    const s = setup("refuse-root");
    const project = join(s.home, "projects/app");
    mkdirSync(project, { recursive: true });
    const r = run(["bash", LAUNCHER], { cwd: project, env: { HOME: s.home, NONO_BIN: s.fakeNono, V2_EXTRA_PROJECT_ROOTS: join(s.home, "projects") } });
    expect(r.code).toBe(3);
    expect(existsSync(s.log)).toBe(false);
  });

  test("--control-dir cannot be used to smuggle a project directory past the refusals (exit 3)", () => {
    const s = setup("control-dir-project");
    const project = join(s.home, "projects/app");
    mkdirSync(project, { recursive: true });
    const r = run(["bash", LAUNCHER, "--control-dir", project], { cwd: project, env: { HOME: s.home, NONO_BIN: s.fakeNono, V2_EXTRA_PROJECT_ROOTS: join(s.home, "projects") } });
    expect(r.code).toBe(3);
    expect(existsSync(s.log)).toBe(false);
  });

  test("--control-dir cannot name a git checkout either (exit 3)", () => {
    const s = setup("control-dir-git");
    const checkout = join(s.home, "checkout");
    mkdirSync(join(checkout, ".git"), { recursive: true });
    const r = run(["bash", LAUNCHER, "--control-dir", checkout], { cwd: checkout, env: { HOME: s.home, NONO_BIN: s.fakeNono } });
    expect(r.code).toBe(3);
  });

  test("--control-dir with a safe directory is accepted (positive control)", () => {
    const s = setup("control-dir-ok");
    const control = join(s.home, "elsewhere-control");
    mkdirSync(control, { recursive: true });
    const r = run(["bash", LAUNCHER, "--control-dir", control], { cwd: control, env: { HOME: s.home, NONO_BIN: s.fakeNono } });
    expect(r.code).toBe(0);
  });

  test("refuses when the V2 binary is missing (exit 4)", () => {
    const s = setup("no-binary", { noBinary: true });
    expect(launch(s).code).toBe(4);
  });

  test("refuses when the V2 binary resolves into the V1 install", () => {
    const s = setup("v1-binary");
    const r = run(["bash", "-c", `OPENCODE_V2_BIN="$HOME/.opencode/bin/opencode" bash "${LAUNCHER}"`], { cwd: s.cwd, env: { HOME: s.home, NONO_BIN: s.fakeNono } });
    expect(r.code).toBe(4);
    expect(r.err).toContain("V1");
  });

  test("refuses without a server password file (exit 6)", () => {
    const s = setup("no-password", { noPassword: true });
    const r = launch(s);
    expect(r.code).toBe(6);
    expect(r.err).toContain("server-password");
  });

  test("refuses a password file that others can read (exit 6)", () => {
    const s = setup("loose-password", { passwordMode: 0o644 });
    expect(launch(s).code).toBe(6);
  });

  test("starts nono with the V2 profile, port, binary and isolated roots; the password reaches only the environment", () => {
    const s = setup("ok");
    const r = launch(s);
    expect(r.code).toBe(0);
    const log = readFileSync(s.log, "utf8");
    const args = log.split("\n")[0]!;
    expect(args).toContain("nono/profile/opencode-v2-secure.json");
    expect(args).toContain("serve --hostname 127.0.0.1 --port 4097");
    expect(args).toContain("prefix/node_modules/.bin/opencode2");
    expect(args).not.toContain(SECRET);
    expect(log).toContain(`OPENCODE_SERVER_PASSWORD=${SECRET}`);
    // The V2 roots reach only the server, as an `env` wrapper INSIDE the sandbox. nono itself must not see them: it keeps
    // its own state under $XDG_STATE_HOME/nono, which would then sit inside the profile's writable V2 state grant, and
    // nono refuses to start ("overlaps protected nono state root"). Found on the first real start, 2026-10-30.
    const v2 = join(s.home, ".local/share/opencode-v2");
    for (const [key, dir] of [["XDG_CONFIG_HOME", "config"], ["XDG_DATA_HOME", "data"], ["XDG_STATE_HOME", "state"], ["XDG_CACHE_HOME", "cache"]]) {
      expect(args).toContain(`${key}=${join(v2, dir!)}`);
      expect(log.split("\n").filter((line) => line.startsWith(`${key}=`))).toEqual([]); // not in nono's own environment
    }
    expect(args).toContain("OPENCODE_DISABLE_CLAUDE_CODE=1");
    expect(args).toMatch(/ env [A-Z_]+=/);
  });

  test("makes the review clone root, mode 0700, before nono reads the grants (Q204)", () => {
    // nono drops a grant for a path that does not exist at start, and the broker makes the root only at the first staged review.
    const s = setup("review-clone-root");
    const root = join(s.home, ".local/state/opencode-sandbox/review-clones");
    writeFileSync(s.fakeNono, `#!/bin/sh\n[ -d "${root}" ] || exit 9\nexit 0\n`);
    expect(launch(s).code).toBe(0);
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(statSync(join(root, "..")).mode & 0o777).toBe(0o700);
    writeFileSync(join(root, "kept"), "x");
    expect(launch(s).code).toBe(0); // an existing root and its content stay
    expect(existsSync(join(root, "kept"))).toBe(true);
    chmodSync(root, 0o755);
    expect(launch(s).code).toBe(0); // the broker refuses any other mode, so the launcher corrects it
    expect(statSync(root).mode & 0o777).toBe(0o700);
  });

  test("refuses a review clone root that is a symbolic link (exit 4, Q204)", () => {
    const s = setup("review-clone-link");
    const state = join(s.home, ".local/state/opencode-sandbox");
    mkdirSync(state, { recursive: true });
    mkdirSync(join(s.home, "elsewhere"));
    symlinkSync(join(s.home, "elsewhere"), join(state, "review-clones"));
    const r = launch(s);
    expect(r.code).toBe(4);
    expect(r.err).toContain("review clone root");
    expect(existsSync(s.log)).toBe(false);
  });

  test("runs the server with its own HOME and the routing guard's state root inside the V2 data root", () => {
    const s = setup("server-home");
    expect(launch(s).code).toBe(0);
    const args = readFileSync(s.log, "utf8").split("\n")[0]!;
    const v2 = join(s.home, ".local/share/opencode-v2");
    expect(args).toContain(`HOME=${join(v2, "config/home")}`);
    expect(args).toContain(`SYSTEMATIC_ROUTING_GUARD_STATE_ROOT=${join(v2, "data")}`);
    // They belong to the server inside the sandbox wrapper; nono keeps the caller's HOME.
    expect(readFileSync(s.log, "utf8").split("\n").filter((line) => line.startsWith("HOME="))).toEqual([`HOME=${s.home}`]);
  });

  test("gives the server a writable SQLite temp directory inside the V2 data root (the sandbox grants no other)", () => {
    // Found 2026-10-30: the service has no TMPDIR and the profile grants only $TMPDIR, so SQLite had nowhere to create a
    // temp file. Any query big enough to spill failed with "unable to open database file"; Magic Context treats that as
    // fatal and refused every turn, which V2 recorded as a user interrupt. SQLITE_TMPDIR scopes the fix to SQLite.
    const s = setup("sqlite-tmp");
    expect(launch(s).code).toBe(0);
    const args = readFileSync(s.log, "utf8").split("\n")[0]!;
    const tmp = join(s.home, ".local/share/opencode-v2/data/tmp");
    expect(args).toContain(`SQLITE_TMPDIR=${tmp}`);
    expect(args).not.toMatch(/(^| )TMPDIR=/); // the general TMPDIR is left alone (only SQLite is redirected)
    expect(existsSync(tmp)).toBe(true); // the launcher created it, so SQLite finds it
    expect(readFileSync(s.log, "utf8").split("\n").filter((line) => line.startsWith("SQLITE_TMPDIR="))).toEqual([]); // wrapper only, not nono's own environment
  });

  test("gives the Claude Agent provider its own config folder inside the V2 data root and keeps ~/.claude denied", () => {
    // Verified 2026-10-31 on a nono-confined scratch server: with CLAUDE_CONFIG_DIR set, the Claude Code binary launched, kept its
    // state and login in that folder, and answered a prompt. ~/.claude stays denied, so the provider never sees the owner's login.
    const s = setup("claude-config");
    expect(launch(s).code).toBe(0);
    const args = readFileSync(s.log, "utf8").split("\n")[0]!;
    const dir = join(s.home, ".local/share/opencode-v2/data/claude-config");
    expect(args).toContain(`CLAUDE_CONFIG_DIR=${dir}`);
    expect(existsSync(dir)).toBe(true);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const profile = JSON.parse(readFileSync(V2_PROFILE_PATH, "utf8"));
    expect(profile.filesystem.deny).toContain("$HOME/.claude");
    expect(profile.filesystem.allow).not.toContain("$HOME/.claude");
    expect(profile.filesystem.read).not.toContain("$HOME/.claude");
  });

  test("tells the relay plugin which directory holds the V2 opencode (the binary's own directory has only opencode.exe)", () => {
    const s = setup("runtime-bin-dir");
    expect(launch(s).code).toBe(0);
    const args = readFileSync(s.log, "utf8").split("\n")[0]!;
    expect(args).toContain(`OPENCODE_V2_RELAY_HOME=${s.home}`); // the caller's real home, not the overlay HOME
    expect(args).toMatch(/OPENCODE_V2_RUNTIME_BIN_DIR=\S+\/node_modules\/\.bin( |$)/);
  });

  test("refuses to start without the server home's Systematic overlay (exit 4) instead of running against the wrong HOME", () => {
    const s = setup("no-server-home", { noServerHome: true });
    const r = launch(s);
    expect(r.code).toBe(4);
    expect(r.err).toContain("systematic.jsonc");
    expect(existsSync(s.log)).toBe(false); // nono was never started
  });

  test("never prints the password", () => {
    const s = setup("quiet");
    const r = launch(s);
    expect(r.out + r.err).not.toContain(SECRET);
  });
});

describe("install-user-files-v2 and rollback-v2", () => {
  const INSTALL = join(ROOT, "scripts/install-user-files-v2");
  const ROLLBACK = join(ROOT, "scripts/rollback-v2");

  const env = (home: string) => ({ HOME: home, BROKER_STATE_DIR: join(home, "state") });
  const V2_PLUGINS = (home: string) => join(home, ".local/share/opencode-v2/config/opencode/plugins");

  test("dry-run (the default) installs nothing", () => {
    const home = join(scratch, "inst-dry");
    mkdirSync(home);
    const r = run(["bash", INSTALL], { env: env(home) });
    expect(r.code).toBe(0);
    expect(r.out).toContain("00-routing-guard.ts");
    expect(existsSync(join(home, ".local"))).toBe(false);
  });

  test("--apply installs the V2 entries and libraries into the V2 config root only, and journals them", () => {
    const home = join(scratch, "inst-apply");
    mkdirSync(home);
    const r = run(["bash", INSTALL, "--apply"], { env: env(home) });
    expect(r.code).toBe(0);
    const plugins = V2_PLUGINS(home);
    for (const file of ["00-routing-guard.ts", "sandbox-tools.ts", "reviewer-relay-transport.ts", "lib/v2-adapter.ts", "lib/guard-core.ts", "lib/relay-v2.ts", "lib/tool-runtime.ts", "lib/broker-client.ts", "lib/reviewer-relay-core.ts"]) {
      expect(existsSync(join(plugins, file))).toBe(true);
    }
    expect(existsSync(join(home, ".config/opencode"))).toBe(false); // V1 tree untouched
    expect(existsSync(join(home, ".config/nono/profiles/opencode-v2-secure.json"))).toBe(true);
    expect(readFileSync(join(home, "state/install-journal-v2.tsv"), "utf8")).toContain("00-routing-guard.ts");
  });

  test("the fragments are staged for manual merge, never merged", () => {
    const home = join(scratch, "inst-fragments");
    mkdirSync(home);
    run(["bash", INSTALL, "--apply"], { env: env(home) });
    const staged = join(home, ".local/share/opencode-v2/fragments");
    expect(readdirSync(staged).sort()).toEqual(["reviewer-relay-agents.jsonc", "role-agents.jsonc", "sandbox-permissions.jsonc"]);
    expect(existsSync(join(home, ".local/share/opencode-v2/config/opencode/opencode.json"))).toBe(false);
  });

  test("--apply is idempotent and keeps a .bak when a destination differs", () => {
    const home = join(scratch, "inst-bak");
    mkdirSync(home);
    run(["bash", INSTALL, "--apply"], { env: env(home) });
    const guard = join(V2_PLUGINS(home), "00-routing-guard.ts");
    writeFileSync(guard, "// edited by hand\n");
    const again = run(["bash", INSTALL, "--apply"], { env: env(home) });
    expect(again.code).toBe(0);
    expect(readdirSync(V2_PLUGINS(home)).some((f) => f.startsWith("00-routing-guard.ts.bak"))).toBe(true);
    expect(readFileSync(guard, "utf8")).toContain("routing guard");
  });

  test("two applies in the same second keep both backups", () => {
    const home = join(scratch, "inst-bak2");
    mkdirSync(home);
    run(["bash", INSTALL, "--apply"], { env: env(home) });
    const guard = join(V2_PLUGINS(home), "00-routing-guard.ts");
    writeFileSync(guard, "// first edit\n");
    run(["bash", INSTALL, "--apply"], { env: env(home) });
    writeFileSync(guard, "// second edit\n");
    run(["bash", INSTALL, "--apply"], { env: env(home) });
    const backups = readdirSync(V2_PLUGINS(home)).filter((f) => f.startsWith("00-routing-guard.ts.bak"));
    expect(backups).toHaveLength(2);
    expect(new Set(backups.map((f) => readFileSync(join(V2_PLUGINS(home), f), "utf8"))).size).toBe(2);
  });

  test("a destination that cannot be written is refused before ANY file is installed (no partial install)", () => {
    const home = join(scratch, "inst-partial");
    mkdirSync(join(home, "elsewhere"), { recursive: true });
    mkdirSync(V2_PLUGINS(home), { recursive: true });
    symlinkSync(join(home, "elsewhere"), join(V2_PLUGINS(home), "lib")); // a late destination sits behind a symlink
    const r = run(["bash", INSTALL, "--apply"], { env: env(home) });
    expect(r.code).not.toBe(0);
    expect(existsSync(join(V2_PLUGINS(home), "00-routing-guard.ts"))).toBe(false);
    expect(readdirSync(join(home, "elsewhere"))).toEqual([]);
  });

  test("rollback removes only files that still match the repo copy", () => {
    const home = join(scratch, "rollback");
    mkdirSync(home);
    run(["bash", INSTALL, "--apply"], { env: env(home) });
    const plugins = V2_PLUGINS(home);
    writeFileSync(join(plugins, "sandbox-tools.ts"), "// user edit\n");
    const dry = run(["bash", ROLLBACK], { env: env(home) });
    expect(dry.code).toBe(0);
    expect(existsSync(join(plugins, "00-routing-guard.ts"))).toBe(true); // dry run removes nothing
    const applied = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(applied.code).toBe(4); // the edited file was left in place, so the rollback is not complete
    expect(applied.err).toContain("INCOMPLETE: 1 of ");
    expect(existsSync(join(plugins, "00-routing-guard.ts"))).toBe(false);
    expect(readFileSync(join(plugins, "sandbox-tools.ts"), "utf8")).toBe("// user edit\n");
  });

  const journalOf = (home: string) => join(home, "state/install-journal-v2.tsv");
  /** A first install, then an "upgrade" that replaces only the routing guard (the old guard is `old`). */
  const upgraded = (name: string, old = "// older guard\n") => {
    const home = join(scratch, name);
    mkdirSync(home);
    expect(run(["bash", INSTALL, "--apply"], { env: env(home) }).code).toBe(0);
    const guard = join(V2_PLUGINS(home), "00-routing-guard.ts");
    writeFileSync(guard, old);
    expect(run(["bash", INSTALL, "--apply"], { env: env(home) }).code).toBe(0);
    return { home, guard, library: join(V2_PLUGINS(home), "lib/guard-core.ts") };
  };

  test("rollback reverses only the latest install and keeps files that install did not change", () => {
    const { home, guard, library } = upgraded("rollback-latest");
    const first = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(first.code).toBe(0);
    expect(readFileSync(guard, "utf8")).toBe("// older guard\n");
    expect(existsSync(library)).toBe(true);
    // The next run goes to the install before it.
    const second = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(second.code).toBe(4); // the older guard is not what the first install wrote
    expect(readFileSync(guard, "utf8")).toBe("// older guard\n");
    expect(existsSync(library)).toBe(false);
  });

  test("a reversed entry is never reversed again, also when the owner puts the same bytes back", () => {
    const home = join(scratch, "rollback-twice");
    mkdirSync(home);
    run(["bash", INSTALL, "--apply"], { env: env(home) });
    const guard = join(V2_PLUGINS(home), "00-routing-guard.ts");
    const bytes = readFileSync(guard, "utf8");
    expect(run(["bash", ROLLBACK, "--apply"], { env: env(home) }).code).toBe(0);
    expect(existsSync(guard)).toBe(false);
    writeFileSync(guard, bytes);
    const again = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(again.code).toBe(0);
    expect(again.out).toContain("nothing to reverse for main");
    expect(readFileSync(guard, "utf8")).toBe(bytes);
    // A new install of the same bytes is a new entry and can be reversed.
    rmSync(guard);
    expect(run(["bash", INSTALL, "--apply"], { env: env(home) }).code).toBe(0);
    expect(run(["bash", ROLLBACK, "--apply"], { env: env(home) }).code).toBe(0);
    expect(existsSync(guard)).toBe(false);
  });

  test("a journal that mixes installs without a record of each install is refused", () => {
    const { home, guard, library } = upgraded("rollback-mixed");
    const installed = readFileSync(guard, "utf8");
    const rows = readFileSync(journalOf(home), "utf8").split("\n");
    const refused = () => {
      const r = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
      expect(r.code).toBe(1);
      expect(r.err).toContain("more than one install");
      expect(readFileSync(guard, "utf8")).toBe(installed);
      expect(existsSync(library)).toBe(true);
    };
    // The older journal format: no `begin` rows at all.
    writeFileSync(journalOf(home), rows.filter((row) => !row.startsWith("begin\t")).join("\n"));
    refused();
    // An older installer added its row below the counted rows of the first install: only that row is reversed.
    writeFileSync(journalOf(home), rows.filter((row, i) => !row.startsWith("begin\t") || i === 0).join("\n"));
    expect(run(["bash", ROLLBACK, "--apply"], { env: env(home) }).code).toBe(0);
    expect(readFileSync(guard, "utf8")).toBe("// older guard\n");
    expect(existsSync(library)).toBe(true);
  });

  test("rows of an older installer are never joined to another install, also when no file repeats", () => {
    const home = join(scratch, "rollback-disjoint");
    mkdirSync(home);
    expect(run(["bash", INSTALL, "--apply"], { env: env(home) }).code).toBe(0);
    const [begin, ...installed] = readFileSync(journalOf(home), "utf8").trimEnd().split("\n");
    const files = installed.map((row) => row.split("\t")[2]!);
    // Two older installs without backups that created different files: all rows, no `begin` row.
    writeFileSync(journalOf(home), installed.join("\n") + "\n");
    const mixed = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(mixed.code).toBe(1);
    for (const file of files) expect(existsSync(file)).toBe(true);
    // An older installer added one row below the counted rows: only that one is the latest install.
    const last = installed.length - 1;
    writeFileSync(journalOf(home), [begin!.replace(/\d+$/, String(last)), ...installed].join("\n") + "\n");
    expect(run(["bash", ROLLBACK, "--apply"], { env: env(home) }).code).toBe(0);
    expect(files.map((file) => existsSync(file))).toEqual(files.map((_, i) => i !== last));
    expect(run(["bash", ROLLBACK, "--apply"], { env: env(home) }).code).toBe(0);
    expect(files.some((file) => existsSync(file))).toBe(false);
  });

  test("a torn `reversed` row never retires the same file of an older install", () => {
    const home = join(scratch, "rollback-torn");
    mkdirSync(home);
    expect(run(["bash", INSTALL, "--apply"], { env: env(home) }).code).toBe(0);
    const guard = join(V2_PLUGINS(home), "00-routing-guard.ts");
    rmSync(guard);
    expect(run(["bash", INSTALL, "--apply"], { env: env(home) }).code).toBe(0); // a second install of the same bytes
    expect(run(["bash", ROLLBACK, "--apply"], { env: env(home) }).code).toBe(0);
    const whole = readFileSync(journalOf(home), "utf8");
    const row = whole.trimEnd().split("\n").at(-1)!;
    expect(row).toStartWith("reversed\tmain\t");
    // Cut before the newline, and cut inside the row. In each case the next runs keep the first install open.
    for (const cut of [1, 6]) {
      writeFileSync(journalOf(home), whole.slice(0, -cut));
      const plan = () => run(["bash", ROLLBACK, "--list-plan"], { env: env(home) }).out.trim().split("\n");
      if (cut === 6) {
        expect(plan()).toEqual([guard]);
        expect(run(["bash", ROLLBACK, "--apply"], { env: env(home) }).code).toBe(0);
      }
      expect(plan().length).toBeGreaterThan(1);
      expect(plan()).toContain(guard);
    }
  });

  test("a deleted file that has a recorded backup is not reported as reversed", () => {
    const { home, guard } = upgraded("rollback-deleted");
    rmSync(guard);
    const r = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(r.code).toBe(4);
    expect(r.out).toContain("copy its backup by hand");
    expect(readFileSync(journalOf(home), "utf8")).not.toContain("reversed\t");
    writeFileSync(guard, "// older guard\n");
    expect(run(["bash", ROLLBACK, "--apply"], { env: env(home) }).code).toBe(0);
  });

  test("a missing backup leaves the file in place and rollback reports an incomplete result", () => {
    const { home, guard } = upgraded("rollback-no-backup");
    const installed = readFileSync(guard, "utf8");
    const backup = readdirSync(V2_PLUGINS(home)).find((f) => f.startsWith("00-routing-guard.ts.bak"))!;
    rmSync(join(V2_PLUGINS(home), backup));
    const r = run(["bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(r.code).toBe(4);
    expect(r.out).not.toContain("] done");
    expect(readFileSync(guard, "utf8")).toBe(installed);
  });

  test("a failed restore is reported and stays open in the journal", () => {
    const { home, guard } = upgraded("rollback-cp-fails");
    const shims = join(home, "shims");
    mkdirSync(shims);
    writeFileSync(join(shims, "cp"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(shims, "cp"), 0o755);
    const failed = run(["bash", ROLLBACK, "--apply"], { env: { ...env(home), PATH: `${shims}:${process.env.PATH}` } });
    expect(failed.code).toBe(4);
    expect(readFileSync(journalOf(home), "utf8")).not.toContain("reversed\t");
    expect(run(["bash", ROLLBACK, "--apply"], { env: env(home) }).code).toBe(0);
    expect(readFileSync(guard, "utf8")).toBe("// older guard\n");
  });

  test("a main rollback --apply refuses while another operation holds the shared lock", () => {
    const { home, guard } = upgraded("rollback-main-lock");
    const installed = readFileSync(guard, "utf8");
    const lock = join(home, ".local/state/opencode-sandbox/q178-reviewer-apply.lock");
    expect(existsSync(lock)).toBe(true);
    const held = run(["flock", "-n", lock, "bash", ROLLBACK, "--apply"], { env: env(home) });
    expect(held.code).toBe(3);
    expect(readFileSync(guard, "utf8")).toBe(installed);
    expect(run(["flock", "-n", lock, "bash", ROLLBACK], { env: env(home) }).code).toBe(0); // the dry-run needs no lock
  });

  test("--apply together with --dry-run is refused by both scripts", () => {
    const home = join(scratch, "apply-and-dry-run");
    mkdirSync(home);
    for (const script of [INSTALL, ROLLBACK]) {
      for (const flags of [["--apply", "--dry-run"], ["--dry-run", "--apply"]]) {
        const r = run(["bash", script, ...flags], { env: env(home) });
        expect(r.code).toBe(2);
        expect(r.err).toContain("contradict");
      }
    }
    expect(readdirSync(home)).toEqual([]);
  });

  test("S4a the relay-owner lease is provisioned once in main mode and is idempotent", () => {
    const home = join(scratch, "inst-relay-owner");
    mkdirSync(home);
    const dir = join(home, ".local/share/opencode-v2/state/q178-relay-owner");
    const lease = join(dir, "lease");
    const dry = run(["bash", INSTALL], { env: env(home) });
    expect(dry.code).toBe(0);
    expect(dry.out).toContain(`would create ${dir} (0700)`);
    expect(dry.out).toContain(`would create ${lease} (0600)`);
    expect(existsSync(dir)).toBe(false);
    const listed = run(["bash", INSTALL, "--list-plan"], { env: env(home) });
    expect(listed.code).toBe(0);
    expect(listed.err).toContain(`would create ${dir} (0700)`);
    expect(listed.out).not.toContain("q178-relay-owner"); // rollback's stdout plan stream is unchanged
    const applied = run(["bash", INSTALL, "--apply"], { env: env(home) });
    expect(applied.code).toBe(0);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(lease).mode & 0o777).toBe(0o600);
    expect(statSync(lease).size).toBe(0);
    expect(readdirSync(dir)).toEqual(["lease"]); // nothing else is provisioned here
    const journal = () => readFileSync(join(home, "state/install-journal-v2.tsv"), "utf8");
    expect(journal()).not.toContain("q178-relay-owner"); // no journal row, backup or rollback entry
    const again = run(["bash", INSTALL, "--apply"], { env: env(home) });
    expect(again.code).toBe(0);
    expect(statSync(lease).mode & 0o777).toBe(0o600);
    expect(journal().split("\n").filter((line) => line.includes("q178-relay-owner"))).toEqual([]);
  });

  test("S4a an existing relay-owner dir at 0755 or lease at 0644 is refused, never repaired", () => {
    const dirHome = join(scratch, "inst-relay-dir-0755");
    mkdirSync(dirHome);
    const dir = join(dirHome, ".local/share/opencode-v2/state/q178-relay-owner");
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    chmodSync(dir, 0o755);
    const badDir = run(["bash", INSTALL, "--apply"], { env: env(dirHome) });
    expect(badDir.code).not.toBe(0);
    expect(badDir.err).toContain("q178-relay-owner");
    expect(statSync(dir).mode & 0o777).toBe(0o755);

    const leaseHome = join(scratch, "inst-relay-lease-0644");
    mkdirSync(leaseHome);
    const leaseDir = join(leaseHome, ".local/share/opencode-v2/state/q178-relay-owner");
    mkdirSync(leaseDir, { recursive: true, mode: 0o700 });
    chmodSync(leaseDir, 0o700);
    const lease = join(leaseDir, "lease");
    writeFileSync(lease, "keep-me\n", { mode: 0o644 });
    chmodSync(lease, 0o644);
    const badLease = run(["bash", INSTALL, "--apply"], { env: env(leaseHome) });
    expect(badLease.code).not.toBe(0);
    expect(badLease.err).toContain("mode 0600");
    expect(statSync(lease).mode & 0o777).toBe(0o644);
    expect(readFileSync(lease, "utf8")).toBe("keep-me\n");
  });

  test("R13 RED (fix 3): a hardlinked 0600 lease is refused; its link count and bytes survive", () => {
    // Base failure reason: require_relay_owner_lease checks only regular-file, owner and mode 600,
    // so it accepts a lease with two links that the runtime then refuses at nlink === 1.
    const home = join(scratch, "inst-relay-hardlink");
    mkdirSync(home);
    const dir = join(home, ".local/share/opencode-v2/state/q178-relay-owner");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const lease = join(dir, "lease");
    const bytes = "keep-me\n";
    writeFileSync(lease, bytes, { mode: 0o600 });
    chmodSync(lease, 0o600);
    const twin = join(home, "lease-hardlink");
    linkSync(lease, twin);
    expect(statSync(lease).nlink).toBe(2); // positive control: the fixture really has two links
    const r = run(["bash", INSTALL, "--apply"], { env: env(home) });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain(lease); // stderr names the file
    expect(r.err).toContain("found 2"); // stderr names the found link count
    expect(r.err).toContain("never changes it");
    expect(statSync(lease).nlink).toBe(2);
    expect(statSync(twin).nlink).toBe(2);
    expect(readFileSync(lease, "utf8")).toBe(bytes);
  });

  test("R14 RED (fix 4, source pin): the create branch revalidates the dir after ensure and before the log", () => {
    // A functional row is not deterministic here: the branch is entered only when the path is
    // absent, and there is no injection point between the absence check and
    // the leaf mkdir. The existing 0755 refusal row proves the validator itself refuses;
    // this source pin proves the post-create call and its ordering.
    const source = readFileSync(INSTALL, "utf8");
    const ensure = 'mkdir -m 0700 -- "$RELAY_OWNER_DIR"';
    const require = 'require_relay_owner_dir "$RELAY_OWNER_DIR"';
    const created = 'log "created $RELAY_OWNER_DIR';
    const start = source.indexOf(ensure);
    expect(start).toBeGreaterThan(-1);
    const end = source.indexOf(created, start);
    expect(end).toBeGreaterThan(start);
    const region = source.slice(start, end);
    expect(region.length).toBeGreaterThan(0); // positive control: the extracted region is non-empty
    expect(region).toContain(ensure);
    expect(region).toContain(require);
  });

  test("R15 RED (Codex r2, source pin): the lease is created relative to the validated directory cwd", () => {
    // Same reason as R14: no injection point between validation and create. The pin proves the create
    // runs after cd -P into the directory, after a physical-path recheck, and never through the full path.
    const source = readFileSync(INSTALL, "utf8");
    const start = source.indexOf('cd -P -- "$RELAY_OWNER_DIR"');
    expect(start).toBeGreaterThan(-1);
    const end = source.indexOf('log "created $RELAY_OWNER_LEASE', start);
    expect(end).toBeGreaterThan(start);
    const region = source.slice(start, end);
    expect(region).toContain('require_relay_owner_dir "$(pwd -P)"');
    expect(region.indexOf('require_relay_owner_dir "$(pwd -P)"')).toBeLessThan(region.indexOf(": >lease"));
    expect(region).toContain("set -C");
    expect(source).not.toContain(': >"$RELAY_OWNER_LEASE"');
  });
});
