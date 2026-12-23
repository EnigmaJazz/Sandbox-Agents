/**
 * Q195 U3 (S9/S10/S11): brief builder, bound test evidence and effort selection.
 *
 * Tests are self-contained: temporary directories, no network, no git, no spawn.
 * Test-run logs are produced with the broker's real `writeTestRunLog` so the
 * header format is the one the builder must parse.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCodexReviewBrief,
  collectTestEvidence,
  CODEX_BRIEF_MAX_BYTES,
  CODEX_ROLE_CONTRACT_MAX_BYTES,
  effortFlagsForRiskClass,
  readRoleContract,
  type CodexReviewBriefInput,
} from "../src/codex-review-brief.ts";
import { defaultConfig } from "../src/config.ts";
import { writeTestRunLog } from "../src/service.ts";
import { CodexReviewError } from "../src/validation.ts";

const ROLE_MARKER = "# Tier 4: Codex";
const DEFAULT_ROLE_PATH =
  "~/ai-workspace/workflow_optimisation-main/roles/tier-4.md";
const DEFAULT_MODEL = "gpt-6.2-sol";
const SPEC_TEXT = [
  "# Q195 spec",
  "",
  "Risk class: high",
  "",
  "Threat model: In scope: brief tampering. OUT_OF_SCOPE: hostile models.",
  "",
  "S1. Check the diff.",
  "S2. Report findings.",
].join("\n") + "\n";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "q195-brief-"));
  dirs.push(dir);
  return dir;
}

function writeRole(body: string): string {
  const dir = tempDir();
  const path = join(dir, "tier-4.md");
  writeFileSync(path, body, "utf8");
  return path;
}

function goodRole(): string {
  return writeRole(`You are Tier 4 Codex.\n${ROLE_MARKER}\nFollow the policy.\n`);
}

/** Every runner id that a test in this file writes, so only the binding or the project decides. */
const RUNNERS = [
  "bun-test",
  "cut",
  "failed",
  "good",
  "new",
  "nullcode",
  "old",
  "other-project",
  "other-tree",
  "tie-a",
  "tie-b",
  "timed",
  "unbound",
  "unit",
].map((id) => ({ id, language: "ts", argv: ["/usr/local/bin/bun"], cwd: ".", timeoutMs: 1000, maxOutputBytes: 1024 }));

function baseInput(
  overrides: Partial<CodexReviewBriefInput> = {},
): CodexReviewBriefInput {
  const stateDir = tempDir();
  const projectRoot = tempDir();
  const cfg = defaultConfig({
    stateDir,
    testRunners: RUNNERS,
    codexReview: { roleContractPath: goodRole() },
  });
  return {
    config: cfg,
    projectRoot,
    projectId: "proj-a",
    baseCommit: "1".repeat(40),
    headCommit: "2".repeat(40),
    baseTree: "3".repeat(40),
    headTree: "4".repeat(40),
    specPath: "docs/specs/q195.md",
    specBytes: Buffer.from(SPEC_TEXT, "utf8"),
    runId: "run_abcdef123456",
    ...overrides,
  };
}

interface LogOpts {
  runner?: string;
  exitCode?: number | null;
  timedOut?: boolean;
  truncated?: boolean;
  /** undefined = default binding, null = unbound, object = custom binding. */
  binding?: { project: string; tree: string } | null;
  stdout?: string;
  stderr?: string;
  mtimeMs?: number;
}

function addLog(input: CodexReviewBriefInput, opts: LogOpts = {}): string {
  const binding =
    opts.binding === undefined
      ? { binding: { project: input.projectId, tree: input.headTree } }
      : opts.binding === null
        ? {}
        : { binding: opts.binding };
  const path = writeTestRunLog(input.config.stateDir, input.projectRoot, {
    runner: opts.runner ?? "bun-test",
    exitCode: opts.exitCode === undefined ? 0 : opts.exitCode,
    signal: null,
    timedOut: opts.timedOut ?? false,
    truncated: opts.truncated ?? false,
    ...binding,
    stdout: Buffer.from(opts.stdout ?? "SEED_STDOUT_SENTINEL_9f3a"),
    stderr: Buffer.from(opts.stderr ?? "SEED_STDERR_SENTINEL_7c1b"),
  });
  if (opts.mtimeMs !== undefined) {
    utimesSync(path, new Date(opts.mtimeMs), new Date(opts.mtimeMs));
  }
  return path;
}

function expectCodexError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(CodexReviewError);
    expect((error as CodexReviewError).code).toBe(code);
    return;
  }
  throw new Error(`expected CodexReviewError with code ${code}`);
}

describe("U3 config (S11)", () => {
  test("default config exposes codexReview defaults and no waitMs", () => {
    const cfg = defaultConfig();
    expect(cfg.codexReview.roleContractPath).toBe(DEFAULT_ROLE_PATH);
    expect(cfg.codexReview.codexModel).toBe(DEFAULT_MODEL);
    expect("waitMs" in cfg.codexReview).toBe(false);
    expect("waitMs" in cfg).toBe(false);
  });

  test("a partial codexReview override deep-merges", () => {
    const cfg = defaultConfig({ codexReview: { codexModel: "other-model" } });
    expect(cfg.codexReview.codexModel).toBe("other-model");
    expect(cfg.codexReview.roleContractPath).toBe(DEFAULT_ROLE_PATH);
    expect("waitMs" in cfg.codexReview).toBe(false);
  });

  test("configured values fail closed on control characters and empty strings", () => {
    expect(() =>
      defaultConfig({ codexReview: { codexModel: "bad\u0000model" } }),
    ).toThrow();
    expect(() =>
      defaultConfig({ codexReview: { roleContractPath: "" } }),
    ).toThrow();
  });
});

describe("U3 effort flags (S11)", () => {
  test("low/medium/high/missing/unknown risk classes", () => {
    expect(effortFlagsForRiskClass("low", DEFAULT_MODEL)).toEqual([
      "--model", DEFAULT_MODEL, "--effort", "low",
    ]);
    expect(effortFlagsForRiskClass("medium", DEFAULT_MODEL)).toEqual([]);
    expect(effortFlagsForRiskClass("high", DEFAULT_MODEL)).toEqual([
      "--model", DEFAULT_MODEL, "--effort", "high",
    ]);
    expect(effortFlagsForRiskClass(null, DEFAULT_MODEL)).toEqual([
      "--model", DEFAULT_MODEL, "--effort", "high",
    ]);
    expect(effortFlagsForRiskClass("unknown", DEFAULT_MODEL)).toEqual([
      "--model", DEFAULT_MODEL, "--effort", "high",
    ]);
  });

  test("the configured model, never a caller value, drives flags", () => {
    expect(effortFlagsForRiskClass("low", "custom-model")).toEqual([
      "--model", "custom-model", "--effort", "low",
    ]);
    const input = baseInput({
      config: defaultConfig({
        stateDir: baseInput().config.stateDir,
        testRunners: RUNNERS,
        codexReview: { roleContractPath: goodRole(), codexModel: "custom-model" },
      }),
    });
    addLog(input);
    expect(buildCodexReviewBrief(input).effortFlags).toEqual([
      "--model", "custom-model", "--effort", "high",
    ]);
  });
});

describe("U3 role contract (S9)", () => {
  test("a valid role contract is returned verbatim", () => {
    const text = `Line one\n${ROLE_MARKER}\nTail line\n`;
    expect(readRoleContract(writeRole(text))).toBe(text);
  });

  test("role contract size boundary is inclusive at 64 KiB", () => {
    const dir = tempDir();
    const prefix = `${ROLE_MARKER}\n`;
    const exact =
      prefix + "x".repeat(CODEX_ROLE_CONTRACT_MAX_BYTES - Buffer.byteLength(prefix));
    expect(Buffer.byteLength(exact, "utf8")).toBe(CODEX_ROLE_CONTRACT_MAX_BYTES);
    const okPath = join(dir, "exact.md");
    writeFileSync(okPath, exact);
    expect(readRoleContract(okPath)).toBe(exact);
    const overPath = join(dir, "over.md");
    writeFileSync(overPath, exact + "y");
    expectCodexError(
      () => readRoleContract(overPath),
      "codex_review_role_contract_missing",
    );
  });

  test("missing, directory, symlink, blank and markerless roles are refused", () => {
    const dir = tempDir();
    expectCodexError(
      () => readRoleContract(join(dir, "missing.md")),
      "codex_review_role_contract_missing",
    );
    expectCodexError(
      () => readRoleContract(dir),
      "codex_review_role_contract_missing",
    );
    const real = writeRole(`${ROLE_MARKER}\n`);
    const link = join(tempDir(), "link.md");
    symlinkSync(real, link);
    expectCodexError(
      () => readRoleContract(link),
      "codex_review_role_contract_missing",
    );
    expectCodexError(
      () => readRoleContract(writeRole("   \n\t\n")),
      "codex_review_role_contract_missing",
    );
    expectCodexError(
      () => readRoleContract(writeRole("no marker here\n")),
      "codex_review_role_contract_missing",
    );
  });
});

describe("U3 brief content and order (S9/S10)", () => {
  test("brief follows the prescribed order and includes every fact", () => {
    const input = baseInput();
    addLog(input);
    const result = buildCodexReviewBrief(input);
    const role = readRoleContract(input.config.codexReview.roleContractPath);
    expect(result.brief.startsWith(role)).toBe(true);

    const digest = createHash("sha256")
      .update(Buffer.from(SPEC_TEXT, "utf8"))
      .digest("hex");
    expect(result.specSha256).toBe(digest);
    const brief = result.brief;
    expect(brief).toContain("## Task");
    expect(brief).toContain(input.projectRoot);
    expect(brief).toContain(input.baseCommit);
    expect(brief).toContain(input.headCommit);
    expect(brief).toContain(input.baseTree);
    expect(brief).toContain(input.headTree);
    expect(brief).toContain(input.specPath);
    expect(brief).toContain(digest);
    expect(brief).toContain(
      `git diff ${input.baseCommit}..${input.headCommit}`,
    );
    expect(brief).toContain("S#");
    expect(brief).toContain("PASS");
    expect(brief).toContain("FLAWS_FOUND");
    expect(brief).toContain("file:line");
    expect(brief).toContain("SECURITY");
    expect(brief).toContain("Threat model: In scope");
    expect(brief).toContain("Risk class: high");
    expect(brief).toContain("```");
    expect(brief).toContain("orca orchestration send --type worker_done");
    expect(brief).toContain(input.runId);
    expect(brief).toContain("Verdict: PASS");
    expect(brief).toContain("Verdict: FLAWS_FOUND");

    expect(brief.indexOf("Threat model:")).toBeLessThan(
      brief.indexOf("Risk class:"),
    );
    expect(brief.indexOf("Risk class:")).toBeLessThan(
      brief.indexOf("Bound test evidence"),
    );
    expect(brief.indexOf("Bound test evidence")).toBeLessThan(
      brief.indexOf("orca orchestration send"),
    );
    expect(result.effortFlags).toEqual([
      "--model", DEFAULT_MODEL, "--effort", "high",
    ]);
    expect(Buffer.byteLength(brief, "utf8")).toBeLessThanOrEqual(
      CODEX_BRIEF_MAX_BYTES,
    );
  });

  test("an absent Risk class line is omitted and selects high effort", () => {
    const input = baseInput({
      specBytes: Buffer.from("# Spec\nThreat model: only line\nS1. x\n", "utf8"),
    });
    addLog(input);
    const result = buildCodexReviewBrief(input);
    expect(result.brief).not.toContain("Risk class:");
    expect(result.riskClass).toBeNull();
    expect(result.effortFlags).toEqual([
      "--model", DEFAULT_MODEL, "--effort", "high",
    ]);
  });

  test("zero or multiple Threat model lines are refused", () => {
    const none = baseInput({
      specBytes: Buffer.from("# Spec\nS1. x\n", "utf8"),
    });
    addLog(none);
    expectCodexError(
      () => buildCodexReviewBrief(none),
      "codex_review_spec_refused",
    );
    const many = baseInput({
      specBytes: Buffer.from("Threat model: a\nThreat model: b\nS1. x\n", "utf8"),
    });
    addLog(many);
    expectCodexError(
      () => buildCodexReviewBrief(many),
      "codex_review_spec_refused",
    );
  });
});

describe("U3 test evidence (S10)", () => {
  test("a matching log is summarised with all required fields", () => {
    const input = baseInput();
    addLog(input, { runner: "unit", mtimeMs: 1_700_000_000_000 });
    const result = buildCodexReviewBrief(input);
    expect(result.evidence).toHaveLength(1);
    const entry = result.evidence[0]!;
    expect(entry.runnerId).toBe("unit");
    expect(entry.exitCode).toBe(0);
    expect(entry.timedOut).toBe(false);
    expect(entry.truncated).toBe(false);
    expect(entry.logId).toMatch(/^[0-9a-f-]{36}$/);
    expect(entry.time).toBeTruthy();
    expect(entry.pass).toBe(true);
    expect(result.brief).toContain("runner=unit");
    expect(result.brief).toContain(`logId=${entry.logId}`);
    expect(result.brief).toContain("pass=true");
  });

  test("other project, other tree and unbound logs are ignored", () => {
    const input = baseInput();
    addLog(input, {
      runner: "other-project",
      binding: { project: "proj-b", tree: input.headTree },
    });
    addLog(input, {
      runner: "other-tree",
      binding: { project: input.projectId, tree: "9".repeat(40) },
    });
    addLog(input, { runner: "unbound", binding: null });
    expect(
      collectTestEvidence(
        input.config,
        input.projectId,
        input.headTree,
      ),
    ).toHaveLength(0);
    expectCodexError(
      () => buildCodexReviewBrief(input),
      "codex_review_test_evidence_missing",
    );
  });

  test("Q202: a bound log counts only from a configured runner of this project", () => {
    const input = baseInput();
    addLog(input, { runner: "bun-test" });
    const only = (projects?: string[]) => ({
      stateDir: input.config.stateDir,
      testRunners: [{ ...RUNNERS.find((runner) => runner.id === "bun-test")!, ...(projects ? { projects } : {}) }],
    });
    const count = (config: Parameters<typeof collectTestEvidence>[0]) =>
      collectTestEvidence(config, input.projectId, input.headTree).length;
    expect(count(only())).toBe(1);
    expect(count(only([input.projectId]))).toBe(1);
    expect(count(only(["proj-b"]))).toBe(0);
    // A runner that the configuration no longer names, and no runner at all.
    expect(count({ ...only(), testRunners: [{ ...only().testRunners[0]!, id: "other" }] })).toBe(0);
    expect(count({ ...only(), testRunners: [] })).toBe(0);
    input.config.testRunners = only(["proj-b"]).testRunners;
    expectCodexError(() => buildCodexReviewBrief(input), "codex_review_test_evidence_missing");
  });

  test("nonzero exit, timeout and truncation cannot be a pass", () => {
    const input = baseInput();
    addLog(input, { runner: "failed", exitCode: 3 });
    addLog(input, { runner: "timed", exitCode: 0, timedOut: true });
    addLog(input, { runner: "cut", exitCode: 0, truncated: true });
    addLog(input, { runner: "nullcode", exitCode: null });
    const result = buildCodexReviewBrief(input);
    expect(result.evidence.every((entry) => entry.pass === false)).toBe(true);
    expect(result.brief).not.toContain("pass=true");
    expect(result.brief).toContain("pass=false");
    expect(
      result.evidence.find((entry) => entry.runnerId === "nullcode")!.exitCode,
    ).toBeNull();
  });

  test("seeded raw stdout and stderr never enter the brief", () => {
    const input = baseInput();
    addLog(input, {
      stdout: "RAW_STDOUT_SECRET_4d2e",
      stderr: "RAW_STDERR_SECRET_6b8f",
    });
    const brief = buildCodexReviewBrief(input).brief;
    expect(brief).not.toContain("RAW_STDOUT_SECRET_4d2e");
    expect(brief).not.toContain("RAW_STDERR_SECRET_6b8f");
  });

  test("matching logs sort newest first then by log id, deterministically", () => {
    const input = baseInput();
    addLog(input, { runner: "old", mtimeMs: 1_000_000_000_000 });
    addLog(input, { runner: "new", mtimeMs: 2_000_000_000_000 });
    addLog(input, { runner: "tie-a", mtimeMs: 3_000_000_000_000 });
    addLog(input, { runner: "tie-b", mtimeMs: 3_000_000_000_000 });
    const first = collectTestEvidence(
      input.config,
      input.projectId,
      input.headTree,
    );
    const second = collectTestEvidence(
      input.config,
      input.projectId,
      input.headTree,
    );
    expect(first).toEqual(second);
    const tieIds = first.slice(0, 2).map((entry) => entry.logId);
    expect(tieIds).toEqual([...tieIds].sort());
    expect(new Set(first.slice(0, 2).map((entry) => entry.runnerId))).toEqual(
      new Set(["tie-a", "tie-b"]),
    );
    expect(first[2]!.runnerId).toBe("new");
    expect(first[3]!.runnerId).toBe("old");
  });

  test("malformed and symlink logs are ignored", () => {
    const input = baseInput();
    const dir = join(input.config.stateDir, "test-runs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "00000000-1111-1111-1111-000000000000.log"),
      "garbage header\nRAW_MALFORMED_STDOUT",
    );
    const good = addLog(input, { runner: "good" });
    symlinkSync(
      good,
      join(dir, "00000000-2222-2222-2222-000000000000.log"),
    );
    const evidence = collectTestEvidence(
      input.config,
      input.projectId,
      input.headTree,
    );
    expect(evidence).toHaveLength(1);
    expect(evidence[0]!.runnerId).toBe("good");
  });

  test("no matching log refuses with the exact evidence code", () => {
    const input = baseInput();
    expectCodexError(
      () => buildCodexReviewBrief(input),
      "codex_review_test_evidence_missing",
    );
  });
});

describe("U3 whole-brief byte cap (S11)", () => {
  test("an oversized brief is refused", () => {
    const input = baseInput();
    const prefix = `${ROLE_MARKER}\n`;
    const big =
      prefix + "R".repeat(CODEX_ROLE_CONTRACT_MAX_BYTES - Buffer.byteLength(prefix));
    expect(Buffer.byteLength(big, "utf8")).toBe(CODEX_ROLE_CONTRACT_MAX_BYTES);
    writeFileSync(input.config.codexReview.roleContractPath, big);
    addLog(input);
    expectCodexError(
      () => buildCodexReviewBrief(input),
      "codex_review_spec_refused",
    );
  });

  test("a brief within the cap is accepted", () => {
    const input = baseInput();
    const large = `${ROLE_MARKER}\n${"z".repeat(60_000)}`;
    writeFileSync(input.config.codexReview.roleContractPath, large);
    addLog(input);
    const brief = buildCodexReviewBrief(input).brief;
    expect(Buffer.byteLength(brief, "utf8")).toBeLessThanOrEqual(
      CODEX_BRIEF_MAX_BYTES,
    );
  });

  test("no waitMs appears in the config or brief API", () => {
    const input = baseInput();
    addLog(input);
    const result = buildCodexReviewBrief(input);
    expect(Object.keys(defaultConfig().codexReview).sort()).toEqual([
      "codexModel",
      "roleContractPath",
    ]);
    expect("waitMs" in result).toBe(false);
    expect("waitMs" in input).toBe(false);
  });
});

describe("U3 brief scope and exact-byte digest (S9 r1)", () => {
  test("no spec requirement text or requirement block enters the brief", () => {
    const first = "S9. DISTINCTIVE_REQUIREMENT_7c2a MUST_NOT_LEAK";
    const second = "S11. SECOND_DISTINCTIVE_REQUIREMENT_b9e4";
    const spec = [
      "# Q195 spec",
      "Risk class: high",
      "Threat model: In scope: only this line is copied.",
      first,
      second,
    ].join("\n") + "\n";
    const input = baseInput({ specBytes: Buffer.from(spec, "utf8") });
    addLog(input);
    const result = buildCodexReviewBrief(input);

    expect(result.brief).not.toContain("DISTINCTIVE_REQUIREMENT_7c2a");
    expect(result.brief).not.toContain("SECOND_DISTINCTIVE_REQUIREMENT_b9e4");
    expect(result.brief).not.toContain("Requirements in this spec:");
    expect(result.brief).not.toContain(first);
    expect(result.brief).not.toContain(second);
    expect(result.brief).toContain(input.specPath);
    expect(result.brief).toContain(result.specSha256);
    expect(result.brief).toContain("Threat model: In scope: only this line is copied.");
    expect(result.brief).toContain("Risk class: high");

    const expected = createHash("sha256")
      .update(Buffer.from(spec, "utf8"))
      .digest("hex");
    expect(result.specSha256).toBe(expected);
  });

  test("verdict wording separates per-S# ratings from the overall verdict", () => {
    const input = baseInput();
    addLog(input);
    const brief = buildCodexReviewBrief(input).brief;

    expect(brief).toContain("MET or NOT_MET");
    expect(brief).toContain("file:line findings");
    expect(brief).toContain("SECURITY section");
    expect(brief).toContain("only overall result is the first line");
    expect(brief).toContain("Verdict: PASS");
    expect(brief).toContain("Verdict: FLAWS_FOUND");

    expect(brief).not.toContain("report the S# and then PASS or");
    expect(brief).not.toContain("FLAWS_FOUND. Give every finding");
    expect(brief).not.toContain("Requirements in this spec:");
  });

  function digestOnDisk(bytes: Buffer): { bytes: Buffer; digest: string } {
    const path = join(tempDir(), "spec.md");
    writeFileSync(path, bytes);
    const read = readFileSync(path);
    return {
      bytes: read,
      digest: createHash("sha256").update(read).digest("hex"),
    };
  }

  test("spec digest hashes exact bytes for a BOM and for invalid UTF-8", () => {
    const bomSource = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("Threat model: bom scope\nRisk class: low\nS1. x\n", "utf8"),
    ]);
    const bom = digestOnDisk(bomSource);
    const bomInput = baseInput({ specBytes: bom.bytes });
    addLog(bomInput);
    const bomResult = buildCodexReviewBrief(bomInput);
    expect(bomResult.specSha256).toBe(bom.digest);
    expect(bomResult.riskClass).toBe("low");
    expect(bomResult.effortFlags).toEqual([
      "--model", DEFAULT_MODEL, "--effort", "low",
    ]);
    expect(bomResult.brief).toContain("Threat model: bom scope");
    expect(bomResult.brief).not.toContain("\ufeff");

    const rawSource = Buffer.concat([
      Buffer.from("Threat model: raw scope\nRisk class: medium\nS1. x\n", "utf8"),
      Buffer.from([0xff, 0xfe, 0x80]),
    ]);
    const raw = digestOnDisk(rawSource);
    const rawInput = baseInput({ specBytes: raw.bytes });
    addLog(rawInput);
    const rawResult = buildCodexReviewBrief(rawInput);
    expect(rawResult.specSha256).toBe(raw.digest);
    expect(rawResult.riskClass).toBe("medium");
    expect(rawResult.brief).toContain("Threat model: raw scope");
  });
});
