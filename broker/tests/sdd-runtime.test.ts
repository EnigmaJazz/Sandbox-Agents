import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { SpawnFn } from "../src/msb.ts";
import { REVIEW_CLONE_DIR_NAME, reviewClonePathFor } from "../src/review-clone.ts";
import { ValidationError } from "../src/validation.ts";
import {
  SddRuntimeError,
  SddRuntimeExecutor,
  buildReviewAssessArgv,
  buildReviewAcknowledgeApprovedArgv,
  buildReviewCaptureCorrectionPlanArgv,
  buildReviewCaptureRefuterArgv,
  buildReviewCaptureResultArgv,
  buildReviewCaptureUnachievableArgv,
  buildReviewCaptureValidationArgv,
  buildReviewLensContextArgv,
  buildReviewRecoverArgv,
  buildReviewStartArgv,
  buildReviewValidateArgv,
  buildReviewModeStatusArgv,
  buildReviewStatusArgv,
  buildSddArchiveComposeArgv,
  buildSddAttemptGrantArgv,
  buildSddContinueArgv,
  buildSddStatusArgv,
  buildSddTaskResultArgv,
  cleanupStaleReviewInputs,
} from "../src/sdd-runtime.ts";
import { makeFakeGitDir } from "./helpers/fake-git-dir.ts";

const projectRoot = realpathSync(resolve(import.meta.dir, "../.."));
const configuredProjectRoot = `${projectRoot}/broker/..`;

const revision = "a".repeat(64);

/** Model the real byte cap + overflow flags over any injected fake (item 58). */
function capSpawn(
  result: Awaited<ReturnType<SpawnFn>>,
  opts: { maxOutputBytes?: number },
): Awaited<ReturnType<SpawnFn>> {
  const cap = opts.maxOutputBytes ?? Number.POSITIVE_INFINITY;
  const stdoutBytes = Buffer.byteLength(result.stdout, "utf8");
  const stderrBytes = Buffer.byteLength(result.stderr, "utf8");
  return {
    ...result,
    stdout: stdoutBytes > cap ? Buffer.from(result.stdout, "utf8").subarray(0, cap).toString("utf8") : result.stdout,
    stderr: stderrBytes > cap ? Buffer.from(result.stderr, "utf8").subarray(0, cap).toString("utf8") : result.stderr,
    outputTruncated: stdoutBytes > cap,
    stderrTruncated: stderrBytes > cap,
  };
}

function makeExecutor(spawn: SpawnFn): SddRuntimeExecutor {
  return new SddRuntimeExecutor({
    binary: "gentle-ai",
    projects: [{ id: "repo", path: configuredProjectRoot }],
    spawn: (args, opts) => spawn(args, opts).then((result) => capSpawn(result, opts ?? {})),
  });
}

describe("host-side SDD runtime argv", () => {
  test("builds the exact status argv for a configured project root", () => {
    expect(
      buildSddStatusArgv({ binary: "gentle-ai", projectRoot }),
    ).toEqual([
      "gentle-ai",
      "sdd-status",
      "--cwd",
      projectRoot,
      "--json",
      "--instructions",
    ]);
  });

  test("status accepts an optional change and allowlisted contract", () => {
    expect(
      buildSddStatusArgv({
        binary: "gentle-ai",
        projectRoot,
        change: "agent-host-tools",
        contract: "gentle-ai.sdd-status/v2",
      }),
    ).toEqual([
      "gentle-ai",
      "sdd-status",
      "agent-host-tools",
      "--cwd",
      projectRoot,
      "--json",
      "--instructions",
      "--contract",
      "gentle-ai.sdd-status/v2",
    ]);
  });

  test("status rejects an unknown contract and unsafe change", () => {
    expect(() =>
      buildSddStatusArgv({ binary: "gentle-ai", projectRoot, contract: "evil/v9" }),
    ).toThrow(ValidationError);
    expect(() =>
      buildSddStatusArgv({ binary: "gentle-ai", projectRoot, change: "../escape" }),
    ).toThrow(ValidationError);
  });

  test("continue never emits --json", () => {
    expect(buildSddContinueArgv({ binary: "gentle-ai", projectRoot })).toEqual([
      "gentle-ai",
      "sdd-continue",
      "--cwd",
      projectRoot,
    ]);
    expect(
      buildSddContinueArgv({ binary: "gentle-ai", projectRoot, change: "agent-host-tools" }),
    ).toEqual([
      "gentle-ai",
      "sdd-continue",
      "agent-host-tools",
      "--cwd",
      projectRoot,
    ]);
  });

  test("archive compose resolves project-relative paths beneath the root", () => {
    expect(
      buildSddArchiveComposeArgv({
        binary: "gentle-ai",
        projectRoot,
        canonical: "openspec/specs/host-review-tools/spec.md",
        delta: "openspec/changes/agent-host-tools/specs/host-sdd-runtime-tools/spec.md",
        output: "openspec/changes/agent-host-tools/archive-composed.md",
      }),
    ).toEqual([
      "gentle-ai",
      "sdd-archive-compose",
      "--canonical",
      `${projectRoot}/openspec/specs/host-review-tools/spec.md`,
      "--delta",
      `${projectRoot}/openspec/changes/agent-host-tools/specs/host-sdd-runtime-tools/spec.md`,
      "--output",
      `${projectRoot}/openspec/changes/agent-host-tools/archive-composed.md`,
    ]);
    expect(() =>
      buildSddArchiveComposeArgv({
        binary: "gentle-ai",
        projectRoot,
        canonical: "/etc/passwd",
        delta: "../delta.md",
        output: "out.md",
      }),
    ).toThrow(ValidationError);
  });

  test("task-result carries phase, cwd, and a resolved input", () => {
    expect(
      buildSddTaskResultArgv({
        binary: "gentle-ai",
        projectRoot,
        phase: "apply",
        input: "openspec/changes/agent-host-tools/task-result.json",
      }),
    ).toEqual([
      "gentle-ai",
      "sdd-task-result",
      "--phase",
      "apply",
      "--cwd",
      projectRoot,
      "--input",
      `${projectRoot}/openspec/changes/agent-host-tools/task-result.json`,
    ]);
  });

  test("review assess keeps --cwd and --json", () => {
    expect(buildReviewAssessArgv({ binary: "gentle-ai", projectRoot })).toEqual([
      "gentle-ai",
      "review",
      "assess",
      "--cwd",
      projectRoot,
      "--json",
    ]);
  });

  test("review mode status has no --cwd and no --json", () => {
    expect(buildReviewModeStatusArgv({ binary: "gentle-ai" })).toEqual([
      "gentle-ai",
      "review",
      "mode",
      "status",
    ]);
    expect(() => buildReviewModeStatusArgv({ binary: "gentle-ai", extra: true } as never)).toThrow(
      ValidationError,
    );
  });
});

describe("host-side SDD runtime executor", () => {
  test("resolves only an exact configured project root", () => {
    const spawn: SpawnFn = async () => ({
      status: 0,
      stdout: "{}",
      stderr: "",
      timedOut: false,
    });
    const executor = makeExecutor(spawn);

    expect(executor.resolveProjectRoot(configuredProjectRoot)).toBe(projectRoot);
    expect(() => executor.resolveProjectRoot("/etc")).toThrow(ValidationError);
  });

  test("passes exact argv and canonical cwd, parsing JSON despite a nonzero exit", async () => {
    const calls: Array<{ argv: string[]; cwd: string | undefined }> = [];
    const spawn: SpawnFn = async (argv, options) => {
      calls.push({ argv: [...argv], cwd: options.cwd });
      return {
        status: 17,
        stdout: JSON.stringify({ state: "blocked", reason: "attempt-held" }),
        stderr: "attempt already held",
        timedOut: false,
      };
    };
    const executor = makeExecutor(spawn);

    const result = await executor.status(configuredProjectRoot);

    expect(calls).toEqual([
      {
        argv: [
          "gentle-ai",
          "sdd-status",
          "--cwd",
          projectRoot,
          "--json",
          "--instructions",
        ],
        cwd: projectRoot,
      },
    ]);
    expect(result).toEqual({
      status: 17,
      json: { state: "blocked", reason: "attempt-held" },
      stderr: "attempt already held",
    });
  });

  test("rejects non-JSON stdout instead of returning an unstructured result", async () => {
    const spawn: SpawnFn = async () => ({
      status: 1,
      stdout: "not JSON",
      stderr: "command failed",
      timedOut: false,
    });
    const executor = makeExecutor(spawn);

    await expect(executor.status(configuredProjectRoot)).rejects.toThrow(/JSON/);
  });

  test("review mode status tolerates non-JSON stdout without failing", async () => {
    const spawn: SpawnFn = async () => ({
      status: 0,
      stdout: "review mode: passive\n",
      stderr: "",
      timedOut: false,
    });
    const executor = makeExecutor(spawn);

    const result = await executor.reviewModeStatus({ projectDir: configuredProjectRoot });

    expect(result.status).toBe(0);
    expect(result.json).toBeUndefined();
    expect(result.text).toContain("passive");
  });

  test("review mode status parses JSON when the binary emits it", async () => {
    const spawn: SpawnFn = async () => ({
      status: 0,
      stdout: JSON.stringify({ mode: "passive" }),
      stderr: "",
      timedOut: false,
    });
    const executor = makeExecutor(spawn);

    const result = await executor.reviewModeStatus({ projectDir: configuredProjectRoot });
    expect(result.json).toEqual({ mode: "passive" });
  });

});

describe("host-side attempt ledger grant argv", () => {
  const objective = {
    binary: "gentle-ai",
    projectRoot: "/home/james/peak-redir",
    change: "peak-hour-routing",
    expectedRevision: `sha256:${revision}`,
    requestId: "ledger-request",
    workUnit: "slice-1-proof-policy",
    evidenceGoal: "proof-policy-implementation",
    maxAttempts: 1,
    maxChangedLines: 300,
  };

  test("grant repeats --root in order, keeps initial revision optional, and bounds roots", () => {
    const compact = {
      binary: "gentle-ai",
      projectRoot: "/home/james/peak-redir",
      change: "peak-hour-routing",
      roots: ["/home/james/a", "/home/james/b"],
      changeInstance: "instance-token",
      requestId: "grant-request",
      actor: "gentle-orchestrator",
      reason: "widen roots",
    };
    expect(buildSddAttemptGrantArgv(compact)).toEqual([
      "gentle-ai",
      "sdd-attempt",
      "grant",
      "--cwd",
      "/home/james/peak-redir",
      "--change",
      "peak-hour-routing",
      "--root",
      "/home/james/a",
      "--root",
      "/home/james/b",
      "--change-instance",
      "instance-token",
      "--request-id",
      "grant-request",
      "--actor",
      "gentle-orchestrator",
      "--reason",
      "widen roots",
    ]);
    const withRevision = buildSddAttemptGrantArgv({
      ...compact,
      expectedRevision: `sha256:${revision}`,
    });
    expect(withRevision.indexOf("--expected-revision")).toBeGreaterThan(
      withRevision.indexOf("--change"),
    );
    expect(withRevision[withRevision.indexOf("--expected-revision") + 1]).toBe(
      `sha256:${revision}`,
    );
    const badRoots: string[][] = [
      [],
      ["/home/james/a", "/home/james/a"],
      ["relative/path"],
      ["/home/james/../etc"],
      ["/home/james/a/"],
      [`/home/james/${"x".repeat(4097)}`],
      Array.from({ length: 33 }, (_, i) => `/home/james/r${i}`),
    ];
    for (const roots of badRoots) {
      expect(() => buildSddAttemptGrantArgv({ ...compact, roots } as never)).toThrow(
        ValidationError,
      );
    }
    expect(() => buildSddAttemptGrantArgv({ ...compact, changeInstance: "" } as never)).toThrow(
      ValidationError,
    );
    expect(() => buildSddAttemptGrantArgv({ ...compact, reason: "" } as never)).toThrow(
      ValidationError,
    );
    expect(() =>
      buildSddAttemptGrantArgv({ ...compact, actor: "a".repeat(129) } as never),
    ).toThrow(ValidationError);
  });

});

describe("host-side review status forwarding", () => {
  test("review status builds the exact argv and defaults the agent to opencode", () => {
    expect(buildReviewStatusArgv({ binary: "gentle-ai", projectRoot })).toEqual([
      "gentle-ai",
      "review",
      "status",
      "--cwd",
      projectRoot,
      "--contract",
      "gentle-ai.review-integration/v2",
      "--agent",
      "opencode",
      "--next-transition",
    ]);
    expect(
      buildReviewStatusArgv({ binary: "gentle-ai", projectRoot, agent: "opencode-sandbox" }),
    ).toEqual([
      "gentle-ai",
      "review",
      "status",
      "--cwd",
      projectRoot,
      "--contract",
      "gentle-ai.review-integration/v2",
      "--agent",
      "opencode-sandbox",
      "--next-transition",
    ]);
    expect(() =>
      buildReviewStatusArgv({ binary: "gentle-ai", projectRoot, agent: "Bad Agent" }),
    ).toThrow(ValidationError);
    expect(() =>
      buildReviewStatusArgv({ binary: "gentle-ai", projectRoot, extra: true } as never),
    ).toThrow(ValidationError);
  });

  test("review status emits the bound passthrough flags in order", () => {
    expect(
      buildReviewStatusArgv({
        binary: "gentle-ai",
        projectRoot,
        lineage: "Lineage-TOKEN",
        repositoryContext: "Repo-Context!",
        projection: "staged",
      }),
    ).toEqual([
      "gentle-ai",
      "review",
      "status",
      "--cwd",
      projectRoot,
      "--contract",
      "gentle-ai.review-integration/v2",
      "--agent",
      "opencode",
      "--lineage",
      "Lineage-TOKEN",
      "--repository-context",
      "Repo-Context!",
      "--projection",
      "staged",
      "--next-transition",
    ]);
    expect(() =>
      buildReviewStatusArgv({ binary: "gentle-ai", projectRoot, projection: "sideways" as never }),
    ).toThrow(ValidationError);
    expect(() =>
      buildReviewStatusArgv({ binary: "gentle-ai", projectRoot, lineage: "-flag" }),
    ).toThrow(ValidationError);
  });

  test("review status emits the intended untracked selection and forwards it verbatim", async () => {
    const selection =
      '{"schema":"gentle-ai.review-intended-untracked-selection/v1","paths":["openspec/changes/x/new.md"]}';
    const expected = [
      "gentle-ai",
      "review",
      "status",
      "--cwd",
      projectRoot,
      "--contract",
      "gentle-ai.review-integration/v2",
      "--agent",
      "opencode",
      "--projection",
      "workspace",
      "--intended-untracked-selection",
      selection,
      "--next-transition",
    ];
    expect(
      buildReviewStatusArgv({
        binary: "gentle-ai",
        projectRoot,
        projection: "workspace",
        intendedUntrackedSelection: selection,
      }),
    ).toEqual(expected);

    // Verbatim bytes: unusual spacing is JSON-validated, never re-serialized.
    const spaced =
      '{ "schema" : "gentle-ai.review-intended-untracked-selection/v1" , "paths" : [ "a.md" ] }';
    const calls: string[][] = [];
    const spawn: SpawnFn = async (argv) => {
      calls.push([...argv]);
      return {
        status: 0,
        stdout: JSON.stringify({ next_transition: { kind: "collect" } }),
        stderr: "",
        timedOut: false,
      };
    };
    const result = await makeExecutor(spawn).reviewStatus({
      projectDir: configuredProjectRoot,
      intendedUntrackedSelection: spaced,
    });
    expect(result.json).toEqual({ next_transition: { kind: "collect" } });
    expect(calls).toEqual([
      [
        "gentle-ai",
        "review",
        "status",
        "--cwd",
        projectRoot,
        "--contract",
        "gentle-ai.review-integration/v2",
        "--agent",
        "opencode",
        "--intended-untracked-selection",
        spaced,
        "--next-transition",
      ],
    ]);

    // Fail closed before any spawn.
    for (const bad of [
      "",
      "not json",
      "{",
      "-5",
      '"ok"\n',
      '{"a":"b' + String.fromCharCode(0) + '"}',
      '"' + "a".repeat(70_000) + '"',
    ]) {
      expect(() =>
        buildReviewStatusArgv({ binary: "gentle-ai", projectRoot, intendedUntrackedSelection: bad }),
      ).toThrow(ValidationError);
    }
  });

  test("review status executor passes the exact argv and parses the envelope", async () => {
    const calls: string[][] = [];
    const spawn: SpawnFn = async (argv) => {
      calls.push([...argv]);
      return {
        status: 0,
        stdout: JSON.stringify({ eligible_untracked_inventory: `sha256:${"b".repeat(64)}` }),
        stderr: "",
        timedOut: false,
      };
    };
    const executor = makeExecutor(spawn);

    const result = await executor.reviewStatus({ projectDir: configuredProjectRoot });

    expect(calls).toEqual([
      [
        "gentle-ai",
        "review",
        "status",
        "--cwd",
        projectRoot,
        "--contract",
        "gentle-ai.review-integration/v2",
        "--agent",
        "opencode",
        "--next-transition",
      ],
    ]);
    expect(result.json).toEqual({ eligible_untracked_inventory: `sha256:${"b".repeat(64)}` });
  });

  test("review status adds guidance only to the terminal correction-required envelope", async () => {
    const terminal = {
      schema: "gentle-ai.review-integration.status/v2",
      next_transition: { kind: "stop", reason_code: "corrupted_or_unverifiable_authority" },
      authority: { state: "correction_required" },
    };
    const terminalSpawn: SpawnFn = async () => ({
      status: 0,
      stdout: JSON.stringify(terminal),
      stderr: "",
      timedOut: false,
    });
    const terminalResult = await makeExecutor(terminalSpawn).reviewStatus({
      projectDir: configuredProjectRoot,
    });
    expect(
      (terminalResult.json as { operator_guidance?: { condition?: string } }).operator_guidance?.condition,
    ).toBe("correction_required_unreachable");

    const healthy = {
      ...terminal,
      next_transition: { kind: "collect" },
    };
    const healthySpawn: SpawnFn = async () => ({
      status: 0,
      stdout: JSON.stringify(healthy),
      stderr: "",
      timedOut: false,
    });
    const healthyResult = await makeExecutor(healthySpawn).reviewStatus({
      projectDir: configuredProjectRoot,
    });
    expect(healthyResult.json).toEqual(healthy);
    expect(healthyResult.json).not.toHaveProperty("operator_guidance");
  });

  test("surfaces bounded stderr when stdout is empty or not JSON", async () => {
    const emptySpawn: SpawnFn = async () => ({
      status: 1,
      stdout: "",
      stderr: "Error: untracked files require an explicit declaration",
      timedOut: false,
    });
    await expect(makeExecutor(emptySpawn).status(configuredProjectRoot)).rejects.toThrow(
      /untracked files require an explicit declaration/,
    );

    const nonJsonSpawn: SpawnFn = async () => ({
      status: 1,
      stdout: "not JSON",
      stderr: "Error: review status failed: bad contract",
      timedOut: false,
    });
    await expect(makeExecutor(nonJsonSpawn).status(configuredProjectRoot)).rejects.toThrow(
      /review status failed/,
    );

    const hugeSpawn: SpawnFn = async () => ({
      status: 1,
      stdout: "",
      stderr: "x".repeat(10_000),
      timedOut: false,
    });
    try {
      await makeExecutor(hugeSpawn).status(configuredProjectRoot);
      throw new Error("expected rejection");
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain("stderr:");
      expect(Buffer.byteLength(message, "utf8")).toBeLessThan(5 * 1024);
    }
  });

describe("host-side review lifecycle argv", () => {
  const rev = `sha256:${revision}`;
  const base = { binary: "gentle-ai", projectRoot };

  test("review start emits the exact fixed argv with verbatim provider tokens", () => {
    const digest = `sha256:${"b".repeat(64)}`;
    const argv = buildReviewStartArgv({
      ...base,
      agent: "opencode",
      contract: "Contract-TOKEN.:v2",
      target: "Target-TOKEN.:/x",
      projection: "workspace",
      focus: "risk",
      untrackedScope: "select",
      expectedUntrackedInventory: digest,
      intendedUntracked: ["broker/src/validation.ts", "AGENTS.md"],
      baseRef: "refs/heads/main",
      committedOnly: true,
      workspaceOverlay: true,
      lineage: "Lineage-TOKEN:abc",
      consent: "relay",
      locale: "es",
      policy: "Policy-TOKEN!",
      trace: "Trace-TOKEN#1",
    });
    expect(argv).toEqual([
      "gentle-ai", "review", "start", "--cwd", projectRoot,
      "--agent", "opencode",
      "--contract", "Contract-TOKEN.:v2",
      "--target", "Target-TOKEN.:/x",
      "--projection", "workspace",
      "--focus", "risk",
      "--untracked-scope", "select",
      "--expected-untracked-inventory", digest,
      "--intended-untracked", "broker/src/validation.ts",
      "--intended-untracked", "AGENTS.md",
      "--base-ref", "refs/heads/main",
      "--committed-only",
      "--workspace-overlay",
      "--lineage", "Lineage-TOKEN:abc",
      "--consent", "relay",
      "--locale", "es",
      "--policy", "Policy-TOKEN!",
      "--trace", "Trace-TOKEN#1",
    ]);
    expect(argv[argv.indexOf("--contract") + 1]).toBe("Contract-TOKEN.:v2");
    expect(argv[argv.indexOf("--target") + 1]).toBe("Target-TOKEN.:/x");
    expect(argv[argv.indexOf("--policy") + 1]).toBe("Policy-TOKEN!");
  });

  test("review start rejects invalid enums, flags, and untracked coupling", () => {
    const digest = `sha256:${"b".repeat(64)}`;
    for (const payload of [
      { ...base, projection: "nope" },
      { ...base, focus: "smartness" },
      { ...base, consent: "maybe" },
      { ...base, locale: "fr" },
      { ...base, committedOnly: "yes" },
      { ...base, workspaceOverlay: 1 },
      { ...base, untrackedScope: "select", expectedUntrackedInventory: digest },
      { ...base, expectedUntrackedInventory: digest },
      { ...base, untrackedScope: "select", expectedUntrackedInventory: digest, intendedUntracked: ["x", "x"] },
      { ...base, untrackedScope: "exclude", expectedUntrackedInventory: digest, intendedUntracked: ["x"] },
      { ...base, baseRef: "-x" },
      { ...base, baseRef: "refs/../evil" },
      { ...base, target: "-flag" },
      { ...base, extra: true },
    ]) {
      expect(() => buildReviewStartArgv(payload as never)).toThrow(ValidationError);
    }
  });

  test("review capture-result emits the staged input and optional flags", () => {
    const argv = buildReviewCaptureResultArgv({
      ...base,
      agent: "opencode",
      input: "/var/lib/broker/review-input/abc.input",
      lens: "Lens-TOKEN:./x",
      order: 3,
      target: "Target-TOKEN",
      lineage: "Lineage-TOKEN",
      expectedRevision: rev,
      repositoryContext: "Repo-Context!",
      subjectHash: `sha256:${"d".repeat(64)}`,
      materialize: true,
      preflight: true,
    });
    expect(argv).toEqual([
      "gentle-ai", "review", "capture-result", "--cwd", projectRoot,
      "--agent", "opencode",
      "--input", "/var/lib/broker/review-input/abc.input",
      "--lens", "Lens-TOKEN:./x",
      "--order", "3",
      "--target", "Target-TOKEN",
      "--lineage", "Lineage-TOKEN",
      "--expected-revision", rev,
      "--repository-context", "Repo-Context!",
      "--subject-hash", `sha256:${"d".repeat(64)}`,
      "--materialize",
      "--preflight",
    ]);
    expect(buildReviewCaptureResultArgv({ ...base, input: "-" })).toEqual([
      "gentle-ai", "review", "capture-result", "--cwd", projectRoot, "--input", "-",
    ]);
    expect(buildReviewCaptureResultArgv({ ...base, order: 0 }).slice(-2)).toEqual(["--order", "0"]);
    for (const payload of [
      { ...base, order: -1 },
      { ...base, order: 33 },
      { ...base, input: "relative.md" },
      { ...base, subjectHash: "deadbeef" },
      { ...base, materialize: "yes" },
      { ...base, extra: 1 },
    ]) {
      expect(() => buildReviewCaptureResultArgv(payload as never)).toThrow(ValidationError);
    }
  });

  test("review capture-unachievable and correction-plan emit exact argv with bounds", () => {
    expect(buildReviewCaptureUnachievableArgv({
      ...base,
      target: "T",
      lineage: "L",
      expectedRevision: rev,
      repositoryContext: "R",
      requestHash: rev,
      reason: "r",
      detail: "d",
      withdraw: true,
    })).toEqual([
      "gentle-ai", "review", "capture-unachievable", "--cwd", projectRoot,
      "--target", "T",
      "--lineage", "L",
      "--expected-revision", rev,
      "--repository-context", "R",
      "--request-hash", rev,
      "--reason", "r",
      "--detail", "d",
      "--withdraw",
    ]);
    expect(() => buildReviewCaptureUnachievableArgv({ ...base, reason: "x".repeat(4097) })).toThrow(ValidationError);
    expect(() => buildReviewCaptureUnachievableArgv({ ...base, detail: "x".repeat(16385) })).toThrow(ValidationError);
    expect(() => buildReviewCaptureUnachievableArgv({ ...base, reason: "-flag" })).toThrow(ValidationError);
    expect(buildReviewCaptureCorrectionPlanArgv({
      ...base,
      target: "T",
      lineage: "L",
      expectedRevision: rev,
      repositoryContext: "R",
      requestHash: rev,
      correctionLines: 7,
    })).toEqual([
      "gentle-ai", "review", "capture-correction-plan", "--cwd", projectRoot,
      "--target", "T",
      "--lineage", "L",
      "--expected-revision", rev,
      "--repository-context", "R",
      "--request-hash", rev,
      "--correction-lines", "7",
    ]);
    expect(() => buildReviewCaptureCorrectionPlanArgv({ ...base, correctionLines: 0 })).toThrow(ValidationError);
  });

  test("review acknowledge-approved forwards the four required provider flags", async () => {
    const calls: Array<{ argv: string[]; cwd: string | undefined }> = [];
    const spawn: SpawnFn = async (argv, options) => {
      calls.push({ argv: [...argv], cwd: options.cwd });
      return { status: 0, stdout: JSON.stringify({ approved: true }), stderr: "", timedOut: false };
    };
    await makeExecutor(spawn).reviewAcknowledgeApproved({
      projectDir: configuredProjectRoot,
      lineage: "Lineage-TOKEN",
      target: "Target-TOKEN",
      expectedRevision: rev,
      token: "Approved-ACK-TOKEN",
    });
    expect(calls).toEqual([
      {
        argv: [
          "gentle-ai", "review", "acknowledge-approved",
          "--lineage", "Lineage-TOKEN",
          "--target", "Target-TOKEN",
          "--expected-revision", rev,
          "--token", "Approved-ACK-TOKEN",
        ],
        cwd: projectRoot,
      },
    ]);
    expect(() => buildReviewAcknowledgeApprovedArgv({ binary: "gentle-ai", extra: 1 } as never)).toThrow(ValidationError);
  });

  test("review refuter and validation emit materialize/execute only when requested", () => {
    expect(buildReviewCaptureRefuterArgv({
      ...base,
      agent: "opencode",
      target: "T",
      lineage: "L",
      expectedRevision: rev,
      repositoryContext: "R",
      materialize: true,
    })).toEqual([
      "gentle-ai", "review", "capture-refuter", "--cwd", projectRoot,
      "--agent", "opencode",
      "--target", "T",
      "--lineage", "L",
      "--expected-revision", rev,
      "--repository-context", "R",
      "--materialize",
    ]);
    expect(buildReviewCaptureValidationArgv({
      ...base,
      target: "T",
      expectedRevision: rev,
      requestHash: rev,
      execute: true,
    })).toEqual([
      "gentle-ai", "review", "capture-validation", "--cwd", projectRoot,
      "--target", "T",
      "--expected-revision", rev,
      "--request-hash", rev,
      "--execute",
    ]);
    for (const payload of [
      { ...base, execute: "yes" },
      { ...base, materialize: "no" },
      { ...base, extra: true },
    ]) {
      expect(() => buildReviewCaptureRefuterArgv(payload as never)).toThrow(ValidationError);
    }
  });

  test("review validate emits the exact gate and release tokens", () => {
    expect(buildReviewValidateArgv({
      ...base,
      contract: "Contract-TOKEN",
      gate: "pre-pr",
      baseRef: "main",
      lineage: "L",
      policy: "P",
      prePrCiAttestation: "Attest-TOKEN",
      releaseConfiguration: "RC",
      releaseEvidenceFreshness: "Fresh",
      releaseGenerated: "Gen",
      releaseProvenance: "Prov",
      releasePublicationBoundary: "Bound",
    })).toEqual([
      "gentle-ai", "review", "validate", "--cwd", projectRoot,
      "--contract", "Contract-TOKEN",
      "--gate", "pre-pr",
      "--base-ref", "main",
      "--lineage", "L",
      "--policy", "P",
      "--pre-pr-ci-attestation", "Attest-TOKEN",
      "--release-configuration", "RC",
      "--release-evidence-freshness", "Fresh",
      "--release-generated", "Gen",
      "--release-provenance", "Prov",
      "--release-publication-boundary", "Bound",
    ]);
    expect(() => buildReviewValidateArgv({ ...base, gate: "whenever" } as never)).toThrow(ValidationError);
  });

  test("review recover preserves maintainerAuthorization bytes and the opaque focus", () => {
    const auth = '{\n  "approve": true,\n  "note": "line1\\nline2"\n}';
    const digest = `sha256:${"e".repeat(64)}`;
    const argv = buildReviewRecoverArgv({
      ...base,
      actor: "gentle-orchestrator",
      disposition: "scope_changed",
      expectedPredecessorRevision: rev,
      predecessorLineage: "Pred",
      successorLineage: "Succ",
      reason: "why",
      maintainerAuthorization: auth,
      baseRef: "main",
      committedOnly: true,
      workspaceOverlay: true,
      releaseScope: true,
      projection: "staged",
      untrackedScope: "exclude",
      expectedUntrackedInventory: digest,
      focus: "Opaque-Focus:1",
      policy: "Pol",
    });
    expect(argv).toEqual([
      "gentle-ai", "review", "recover", "--cwd", projectRoot,
      "--actor", "gentle-orchestrator",
      "--disposition", "scope_changed",
      "--expected-predecessor-revision", rev,
      "--predecessor-lineage", "Pred",
      "--successor-lineage", "Succ",
      "--reason", "why",
      "--maintainer-authorization", auth,
      "--base-ref", "main",
      "--committed-only",
      "--workspace-overlay",
      "--release-scope",
      "--projection", "staged",
      "--untracked-scope", "exclude",
      "--expected-untracked-inventory", digest,
      "--focus", "Opaque-Focus:1",
      "--policy", "Pol",
    ]);
    expect(argv[argv.indexOf("--maintainer-authorization") + 1]).toBe(auth);
    for (const payload of [
      { ...base, disposition: "nope" },
      { ...base, maintainerAuthorization: "{\r\n}" },
      { ...base, maintainerAuthorization: "not json" },
      { ...base, maintainerAuthorization: "{}" + " ".repeat(65536) },
      { ...base, focus: "f".repeat(129) },
      { ...base, expectedPredecessorRevision: "nope" },
    ]) {
      expect(() => buildReviewRecoverArgv(payload as never)).toThrow(ValidationError);
    }
  });

describe("host-side review capture-result staging", () => {
  function tempDirs() {
    return {
      root: mkdtempSync(join(tmpdir(), "review-proj-")),
      inputDir: mkdtempSync(join(tmpdir(), "review-in-")),
    };
  }

  test("stages a private 0600 snapshot and deletes it after the run", async () => {
    const { root, inputDir } = tempDirs();
    try {
      writeFileSync(join(root, "result.json"), '{"reviewer":"x"}');
      let observed: { path: string; mode: number; content: string } | null = null;
      const spawn: SpawnFn = async (argv) => {
        const staged = argv[argv.indexOf("--input") + 1]!;
        const stat = statSync(staged);
        observed = { path: staged, mode: stat.mode & 0o777, content: readFileSync(staged, "utf8") };
        return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: "", timedOut: false };
      };
      const executor = new SddRuntimeExecutor({
        binary: "gentle-ai",
        projects: [{ id: "tmp", path: root }],
        spawn,
        reviewInputDir: inputDir,
      });
      await executor.reviewCaptureResult({ projectDir: root, input: "result.json" });
      expect(observed).not.toBeNull();
      expect(observed!.path.startsWith(inputDir)).toBe(true);
      expect(observed!.mode).toBe(0o600);
      expect(observed!.content).toBe('{"reviewer":"x"}');
      expect(existsSync(observed!.path)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(inputDir, { recursive: true, force: true });
    }
  });

  test("forwards the literal '-' without staging and leaves the input dir empty", async () => {
    const { root, inputDir } = tempDirs();
    try {
      writeFileSync(join(root, "result.json"), "x");
      let staged = "";
      const spawn: SpawnFn = async (argv) => {
        staged = argv[argv.indexOf("--input") + 1]!;
        return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: "", timedOut: false };
      };
      const executor = new SddRuntimeExecutor({
        binary: "gentle-ai",
        projects: [{ id: "tmp", path: root }],
        spawn,
        reviewInputDir: inputDir,
      });
      await executor.reviewCaptureResult({ projectDir: root, input: "-" });
      expect(staged).toBe("-");
      expect(readdirSync(inputDir)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(inputDir, { recursive: true, force: true });
    }
  });

  test("rejects absolute, escaping, oversized, and non-regular inputs before spawn", async () => {
    const { root, inputDir } = tempDirs();
    try {
      writeFileSync(join(root, "big.json"), "x".repeat(512 * 1024 + 1));
      let spawned = 0;
      const spawn: SpawnFn = async () => {
        spawned += 1;
        return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: "", timedOut: false };
      };
      const executor = new SddRuntimeExecutor({
        binary: "gentle-ai",
        projects: [{ id: "tmp", path: root }],
        spawn,
        reviewInputDir: inputDir,
      });
      for (const input of ["/etc/passwd", "../escape.json", "big.json", "."]) {
        await expect(executor.reviewCaptureResult({ projectDir: root, input })).rejects.toThrow(
          ValidationError,
        );
      }
      expect(spawned).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(inputDir, { recursive: true, force: true });
    }
  });

  test("rejects an in-project symlink that resolves outside the approved root", async () => {
    const { root, inputDir } = tempDirs();
    const outsideDir = mkdtempSync(join(tmpdir(), "review-outside-"));
    try {
      writeFileSync(join(outsideDir, "secret.json"), '{"secret":true}');
      try {
        symlinkSync(join(outsideDir, "secret.json"), join(root, "link.json"));
      } catch {
        return; // symlinks unsupported on this filesystem
      }
      let spawned = 0;
      const spawn: SpawnFn = async () => {
        spawned += 1;
        return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: "", timedOut: false };
      };
      const executor = new SddRuntimeExecutor({
        binary: "gentle-ai",
        projects: [{ id: "tmp", path: root }],
        spawn,
        reviewInputDir: inputDir,
      });
      await expect(
        executor.reviewCaptureResult({ projectDir: root, input: "link.json" }),
      ).rejects.toThrow(ValidationError);
      expect(spawned).toBe(0);
      expect(readdirSync(inputDir)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
      rmSync(inputDir, { recursive: true, force: true });
    }
  });

  test("cleanupStaleReviewInputs removes leftover snapshots", () => {
    const inputDir = mkdtempSync(join(tmpdir(), "review-stale-"));
    try {
      const stale = join(inputDir, "stale.input");
      writeFileSync(stale, "x");
      cleanupStaleReviewInputs(inputDir);
      expect(existsSync(stale)).toBe(false);
    } finally {
      rmSync(inputDir, { recursive: true, force: true });
    }
  });

  test("review mutations preserve stdout verbatim, redact stderr, surface timeouts, and enforce the root", async () => {
    const redactSpawn: SpawnFn = async () => ({
      status: 0,
      stdout: JSON.stringify({ ok: true, note: "token=abc123" }),
      stderr: "secret=hunter2",
      timedOut: false,
    });
    const result = await makeExecutor(redactSpawn).reviewValidate({ projectDir: configuredProjectRoot });
    expect(result.json).toEqual({ ok: true, note: "token=abc123" });
    expect(result.stderr).toBe("secret=REDACTED");

    const timeoutSpawn: SpawnFn = async () => ({ status: null, stdout: "", stderr: "", timedOut: true });
    await expect(
      makeExecutor(timeoutSpawn).reviewValidate({ projectDir: configuredProjectRoot }),
    ).rejects.toThrow(/timed out/);
    await expect(
      makeExecutor(redactSpawn).reviewValidate({ projectDir: "/etc" }),
    ).rejects.toThrow(ValidationError);
  });

  test("review stdout JSON with a provider token is returned byte-for-byte", async () => {
    const stdout = JSON.stringify({ next_transition: { lineage: "authorization=abc123" } });
    const verbatimSpawn: SpawnFn = async () => ({
      status: 0,
      stdout,
      stderr: "",
      timedOut: false,
    });
    const result = await makeExecutor(verbatimSpawn).reviewValidate({
      projectDir: configuredProjectRoot,
    });
    expect(JSON.stringify(result.json)).toBe(stdout);
    expect(result.json).toEqual({ next_transition: { lineage: "authorization=abc123" } });
  });

  test("review stderr is still redacted and capped at 512 KiB", async () => {
    const redactSpawn: SpawnFn = async () => ({
      status: 0,
      stdout: JSON.stringify({ ok: true }),
      stderr: `secret=hunter2\n${"y".repeat(600_000)}`,
      timedOut: false,
    });
    const result = await makeExecutor(redactSpawn).reviewValidate({
      projectDir: configuredProjectRoot,
    });
    expect(result.json).toEqual({ ok: true });
    expect(result.stderr).toContain("secret=REDACTED");
    expect(Buffer.byteLength(result.stderr, "utf8")).toBe(512 * 1024);
  });
});
});
});

describe("host-side review lens-context and inline capture", () => {
  const rev = `sha256:${revision}`;
  const lensBase = { binary: "gentle-ai", projectRoot };

  test("review lens-context builds the exact fixed argv with verbatim tokens", () => {
    const argv = buildReviewLensContextArgv({
      ...lensBase,
      repositoryContext: "Repo-Context!:/x",
      lineage: "Lineage-TOKEN:abc",
      target: "Target-TOKEN./y",
      expectedRevision: rev,
      lens: "review-risk",
    });
    expect(argv).toEqual([
      "gentle-ai", "review", "lens-context", "--cwd", projectRoot,
      "--repository-context", "Repo-Context!:/x",
      "--lineage", "Lineage-TOKEN:abc",
      "--target", "Target-TOKEN./y",
      "--expected-revision", rev,
      "--lens", "review-risk",
    ]);
    expect(argv[argv.indexOf("--repository-context") + 1]).toBe("Repo-Context!:/x");
  });

  test("review lens-context rejects bad lens, revision, flag tokens, and extra keys", () => {
    for (const payload of [
      { ...lensBase, repositoryContext: "R", lineage: "L", target: "T", expectedRevision: rev, lens: "review-nonsense" },
      { ...lensBase, repositoryContext: "R", lineage: "L", target: "T", expectedRevision: "sha256:short", lens: "review-risk" },
      { ...lensBase, repositoryContext: "-flag", lineage: "L", target: "T", expectedRevision: rev, lens: "review-risk" },
      { ...lensBase, repositoryContext: "R", lineage: "L", target: "T", expectedRevision: rev, lens: "review-risk", extra: 1 },
    ]) {
      expect(() => buildReviewLensContextArgv(payload as never)).toThrow(ValidationError);
    }
    for (const lens of ["review-risk", "review-resilience", "review-readability", "review-reliability"]) {
      expect(() =>
        buildReviewLensContextArgv({ ...lensBase, repositoryContext: "R", lineage: "L", target: "T", expectedRevision: rev, lens: lens as never }),
      ).not.toThrow();
    }
  });

  test("review lens-context executor returns the plain-text block without JSON parsing", async () => {
    const block = "repository binding: repo\nGENTLE_AI_REVIEW_CONTEXT\nline A\nline B\nEND\n";
    const calls: Array<{ argv: string[]; cwd: string | undefined }> = [];
    const spawn: SpawnFn = async (argv, options) => {
      calls.push({ argv: [...argv], cwd: options.cwd });
      return { status: 0, stdout: block, stderr: "", timedOut: false };
    };
    const result = await makeExecutor(spawn).reviewLensContext({
      projectDir: configuredProjectRoot,
      repositoryContext: "Repo-Context!:/x",
      lineage: "Lineage-TOKEN:abc",
      target: "Target-TOKEN./y",
      expectedRevision: rev,
      lens: "review-resilience",
    });
    expect(result.text).toBe(block);
    expect(result.json).toBeUndefined();
    expect(calls).toEqual([
      {
        argv: [
          "gentle-ai", "review", "lens-context", "--cwd", projectRoot,
          "--repository-context", "Repo-Context!:/x",
          "--lineage", "Lineage-TOKEN:abc",
          "--target", "Target-TOKEN./y",
          "--expected-revision", rev,
          "--lens", "review-resilience",
        ],
        cwd: projectRoot,
      },
    ]);
  });

  test("inline inputJson stages private bytes, supports LF, and deletes them after the run", async () => {
    const root = mkdtempSync(join(tmpdir(), "review-json-proj-"));
    const inputDir = mkdtempSync(join(tmpdir(), "review-json-in-"));
    try {
      const body = '{\n  "reviewer": "x",\n  "verdict": "pass"\n}';
      let observed: { path: string; mode: number; content: string } | null = null;
      const spawn: SpawnFn = async (argv) => {
        const staged = argv[argv.indexOf("--input") + 1]!;
        const stat = statSync(staged);
        observed = { path: staged, mode: stat.mode & 0o777, content: readFileSync(staged, "utf8") };
        return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: "", timedOut: false };
      };
      const executor = new SddRuntimeExecutor({
        binary: "gentle-ai",
        projects: [{ id: "tmp", path: root }],
        spawn,
        reviewInputDir: inputDir,
      });
      await executor.reviewCaptureResult({ projectDir: root, inputJson: body });
      expect(observed).not.toBeNull();
      expect(observed!.path.startsWith(inputDir)).toBe(true);
      expect(observed!.mode).toBe(0o600);
      expect(observed!.content).toBe(body);
      expect(existsSync(observed!.path)).toBe(false);
      expect(readdirSync(inputDir)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(inputDir, { recursive: true, force: true });
    }
  });

  test("inline inputJson rejects both-present, empty, non-JSON, NUL, and oversized bodies before spawn", async () => {
    const root = mkdtempSync(join(tmpdir(), "review-json-proj-"));
    const inputDir = mkdtempSync(join(tmpdir(), "review-json-in-"));
    try {
      writeFileSync(join(root, "result.json"), "{}");
      let spawned = 0;
      const spawn: SpawnFn = async () => {
        spawned += 1;
        return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: "", timedOut: false };
      };
      const executor = new SddRuntimeExecutor({
        binary: "gentle-ai",
        projects: [{ id: "tmp", path: root }],
        spawn,
        reviewInputDir: inputDir,
      });
      const bad: Array<Record<string, unknown>> = [
        { projectDir: root, input: "result.json", inputJson: "{}" },
        { projectDir: root, inputJson: "" },
        { projectDir: root, inputJson: "not json" },
        { projectDir: root, inputJson: '{a:' + String.fromCharCode(0) + '}' },
        { projectDir: root, inputJson: '"' + "a".repeat(512 * 1024) + '"' },
      ];
      for (const payload of bad) {
        await expect(executor.reviewCaptureResult(payload)).rejects.toThrow(ValidationError);
      }
      expect(spawned).toBe(0);
      expect(readdirSync(inputDir)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(inputDir, { recursive: true, force: true });
    }
  });
});

describe("closure guidance on review captures", () => {
  const closure = {
    schema: "gentle-ai.review-last-event-closure/v1",
    state: "correction_required",
    status_continuation: { token: "status-token" },
  };

  test("adds closure guidance to refuter and result captures without changing status or stderr", async () => {
    const spawn: SpawnFn = async () => ({
      status: 17,
      stdout: JSON.stringify(closure),
      stderr: "provider stderr",
      timedOut: false,
    });
    const executor = makeExecutor(spawn);

    const refuter = await executor.reviewCaptureRefuter({ projectDir: configuredProjectRoot });
    const result = await executor.reviewCaptureResult({ projectDir: configuredProjectRoot });

    for (const capture of [refuter, result]) {
      expect((capture.json as Record<string, unknown>).operator_guidance).toMatchObject({
        condition: "correction_required_reached",
      });
      expect(capture.status).toBe(17);
      expect(capture.stderr).toBe("provider stderr");
    }
  });

  test("does not add guidance to approved closure capture", async () => {
    const spawn: SpawnFn = async () => ({
      status: 0,
      stdout: JSON.stringify({ ...closure, state: "approved" }),
      stderr: "",
      timedOut: false,
    });
    const result = await makeExecutor(spawn).reviewCaptureResult({
      projectDir: configuredProjectRoot,
    });

    expect(result.json).not.toHaveProperty("operator_guidance");
  });
});

describe("review-clone project roots", () => {
  const chainID = "c0123456789ab";
  const baseline = "a".repeat(40);
  const stateDirs: string[] = [];
  afterAll(() => {
    for (const dir of stateDirs) rmSync(dir, { recursive: true, force: true });
  });

  interface SpawnCall {
    argv: string[];
    cwd?: string;
  }

  function recordingSpawn(calls: SpawnCall[]): SpawnFn {
    return async (argv, opts) => {
      calls.push({ argv, ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }) });
      return { status: 0, stdout: JSON.stringify({ ok: true }), stderr: "", timedOut: false };
    };
  }

  function cloneFixture() {
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "sdd-review-clone-")));
    stateDirs.push(stateDir);
    const root = join(stateDir, REVIEW_CLONE_DIR_NAME);
    const leaf = reviewClonePathFor(stateDir, "repo", chainID, 1, 1);
    for (const path of [leaf, join(root, "repo", chainID, "stage-1.0"), join(root, "repo", "chain", "stage-1.1"), join(leaf, "nested")]) {
      // Create the leaf itself: a missing directory would be refused by the
      // realpath step and mask the identity check each case is meant to hit.
      mkdirSync(path, { recursive: true, mode: 0o700 });
      makeFakeGitDir(path);
    }
    return { stateDir, root, leaf };
  }

  function cloneExecutor(root: string, calls: SpawnCall[]): SddRuntimeExecutor {
    return new SddRuntimeExecutor({
      binary: "gentle-ai",
      projects: [{ id: "repo", path: configuredProjectRoot }],
      spawn: recordingSpawn(calls),
      reviewCloneRoot: root,
    });
  }

  test("assess and status accept a broker-derived clone path", async () => {
    const calls: SpawnCall[] = [];
    const { root, leaf } = cloneFixture();
    const executor = cloneExecutor(root, calls);
    await executor.reviewAssess({ projectDir: leaf, baseRef: baseline, committedOnly: true });
    await executor.reviewStatus({ projectDir: leaf });
    expect(calls).toEqual([
      {
        argv: ["gentle-ai", "review", "assess", "--cwd", leaf, "--base-ref", baseline, "--committed-only", "--json"],
        cwd: leaf,
      },
      {
        argv: ["gentle-ai", "review", "status", "--cwd", leaf, "--contract", "gentle-ai.review-integration/v2", "--agent", "opencode", "--next-transition"],
        cwd: leaf,
      },
    ]);
  });

  test("assess and status refuse a clone with unsafe git metadata before any provider call (Q204)", async () => {
    const calls: SpawnCall[] = [];
    const { root, leaf } = cloneFixture();
    writeFileSync(join(leaf, ".git", "config"), '[filter "example"]\n\tclean = cat\n');
    const executor = cloneExecutor(root, calls);
    await expect(executor.reviewAssess({ projectDir: leaf })).rejects.toThrow("git metadata is not safe");
    await expect(executor.reviewStatus({ projectDir: leaf })).rejects.toThrow("git metadata is not safe");
    expect(calls).toHaveLength(0);
  });

  test("an approved project root still uses ordinary resolution, and no clone root refuses the clone", async () => {
    const calls: SpawnCall[] = [];
    const { root, leaf } = cloneFixture();
    await cloneExecutor(root, calls).reviewAssess({ projectDir: configuredProjectRoot });
    expect(calls[0]?.cwd).toBe(projectRoot);
    const unconfigured = new SddRuntimeExecutor({
      binary: "gentle-ai",
      projects: [{ id: "repo", path: configuredProjectRoot }],
      spawn: recordingSpawn(calls),
    });
    await expect(unconfigured.reviewAssess({ projectDir: leaf })).rejects.toThrow(ValidationError);
    expect(calls).toHaveLength(1);
  });

  test.each([
    // Created on disk so the refusal is the prefix decision, not a missing path:
    // `review-clones2` shares the root's text prefix but is not inside it.
    ["a sibling of the clone root", (root: string) => {
      const sibling = `${root}2/repo/${chainID}/stage-1.1`;
      mkdirSync(sibling, { recursive: true, mode: 0o700 });
      return sibling;
    }],
    ["the clone root itself", (root: string) => root],
    ["an intermediate project path", (root: string) => join(root, "repo")],
    ["a deeper path", (root: string, leaf: string) => join(leaf, "nested")],
    // Raw `..` text, NOT join(): join() normalises it away and would test a
    // different (merely malformed) path instead of a traversal attempt.
    ["a raw traversal", (root: string) => `${root}/repo/${chainID}/../stage-1.1`],
    ["a malformed stage number", (root: string) => join(root, "repo", chainID, "stage-1.0")],
    ["a malformed chain id", (root: string) => join(root, "repo", "chain", "stage-1.1")],
    ["a symlink alias", (root: string, leaf: string) => {
      symlinkSync(leaf, join(root, "alias"));
      return join(root, "alias");
    }],
  ] as const)("refuses %s before spawning", async (label, pathFor) => {
    const calls: SpawnCall[] = [];
    const { root, leaf } = cloneFixture();
    const refusal = cloneExecutor(root, calls).reviewAssess({ projectDir: pathFor(root, leaf) });
    await expect(refusal).rejects.toThrow(ValidationError);
    const expectedMessage: Record<string, RegExp> = {
      "a sibling of the clone root": /directory is not an approved project root/,
      "a deeper path": /must name project\/chain\/stage/,
      "a malformed stage number": /stage component is invalid/,
      "a malformed chain id": /identity is invalid/,
    };
    if (expectedMessage[label]) await expect(refusal).rejects.toThrow(expectedMessage[label]);
    expect(calls).toHaveLength(0);
  });

  test("rejects clone-prefixed traversal to an approved root for assess and status", async () => {
    const calls: SpawnCall[] = [];
    const { root } = cloneFixture();
    // Raw text: `<clone root>/../..` that lexically lands on the approved root.
    const escape = `${root}/${relative(root, configuredProjectRoot)}`;
    expect(escape.split("/")).toContain("..");
    expect(resolve(escape)).toBe(resolve(configuredProjectRoot));
    const executor = cloneExecutor(root, calls);
    await expect(executor.reviewAssess({ projectDir: escape })).rejects.toThrow(/must not contain a '\.\.' segment/);
    await expect(executor.reviewStatus({ projectDir: escape })).rejects.toThrow(/must not contain a '\.\.' segment/);
    expect(calls).toHaveLength(0);
  });

  test("rejects dot-segment-disguised clone-prefixed traversal for assess and status", async () => {
    const calls: SpawnCall[] = [];
    const { root } = cloneFixture();
    // `/a/./<root name>/../..`: the `.` segment hides the clone-root prefix from raw text checks.
    const escape = `${dirname(root)}/./${basename(root)}/${relative(root, configuredProjectRoot)}`;
    expect(escape.startsWith(`${root}/`)).toBe(false);
    expect(escape.split("/")).toContain(".");
    expect(resolve(escape)).toBe(resolve(configuredProjectRoot));
    const executor = cloneExecutor(root, calls);
    await expect(executor.reviewAssess({ projectDir: escape })).rejects.toThrow(/must not contain a '\.\.' segment/);
    await expect(executor.reviewStatus({ projectDir: escape })).rejects.toThrow(/must not contain a '\.\.' segment/);
    expect(calls).toHaveLength(0);
  });

  // Allow-list classification: every spelling or symlink route of "enter the
  // clone root, then leave it" must be refused, and no alias of an approved
  // root may reach ordinary resolution through assess or status.
  function aliasOf(target: string): string {
    // A sibling symlink at the SAME depth as the target, so lexical `..` counts
    // from the alias land exactly where they would from the real path.
    const alias = `${target}-alias`;
    symlinkSync(target, alias);
    stateDirs.push(alias);
    return alias;
  }

  async function expectRefused(executor: SddRuntimeExecutor, projectDir: string, message: RegExp, calls: SpawnCall[]) {
    await expect(executor.reviewAssess({ projectDir })).rejects.toThrow(message);
    await expect(executor.reviewStatus({ projectDir })).rejects.toThrow(message);
    expect(calls).toHaveLength(0);
  }

  test("rejects symlinked-prefix traversal to an approved root for assess and status", async () => {
    const calls: SpawnCall[] = [];
    const { stateDir, root } = cloneFixture();
    const alias = aliasOf(stateDir);
    const escape = `${alias}/${REVIEW_CLONE_DIR_NAME}/${relative(root, configuredProjectRoot)}`;
    // The symlink route, not a lexical one: no raw or lexical clone-root prefix.
    expect(escape.startsWith(`${root}/`)).toBe(false);
    expect(resolve(escape)).toBe(resolve(configuredProjectRoot));
    await expectRefused(cloneExecutor(root, calls), escape, /must not contain a '\.\.' segment/, calls);
  });

  test("rejects a symlink from an ordinary directory into the clone root followed by '..'", async () => {
    const calls: SpawnCall[] = [];
    const { stateDir, root } = cloneFixture();
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "sdd-review-outside-")));
    stateDirs.push(outside);
    symlinkSync(join(root, "repo"), join(outside, "into"));
    const escape = `${outside}/into/../..`;
    expect(resolve(escape)).toBe(dirname(outside));
    expect(resolve(escape).startsWith(stateDir)).toBe(false);
    await expectRefused(cloneExecutor(root, calls), escape, /must not contain a '\.\.' segment/, calls);
  });

  test("an aliased clone leaf with no '..' takes the clone branch and is refused as non-canonical", async () => {
    const calls: SpawnCall[] = [];
    const { stateDir, root, leaf } = cloneFixture();
    const alias = aliasOf(stateDir);
    const aliased = `${alias}/${relative(stateDir, leaf)}`;
    expect(realpathSync(aliased)).toBe(leaf);
    await expectRefused(cloneExecutor(root, calls), aliased, /must be a canonical path inside the review clone root/, calls);
  });

  test("a clone root configured through a symlink still commits real-root traversal to the clone branch", async () => {
    const calls: SpawnCall[] = [];
    const { stateDir, root } = cloneFixture();
    const alias = aliasOf(stateDir);
    const executor = cloneExecutor(join(alias, REVIEW_CLONE_DIR_NAME), calls);
    const escape = `${root}/${relative(root, configuredProjectRoot)}`;
    await expectRefused(executor, escape, /must not contain a '\.\.' segment/, calls);
    // Control: the ordinary approved alias is untouched by the symlinked root.
    await executor.reviewAssess({ projectDir: configuredProjectRoot });
    expect(calls[0]?.cwd).toBe(projectRoot);
  });

  test("F3: a symlink inside a clone leaf pointing at the approved root is refused", async () => {
    const calls: SpawnCall[] = [];
    const { root, leaf } = cloneFixture();
    symlinkSync(projectRoot, join(leaf, "out"));
    const escape = `${leaf}/out`;
    expect(escape.split("/")).not.toContain("..");
    expect(realpathSync(escape)).toBe(projectRoot);
    await expectRefused(cloneExecutor(root, calls), escape, /must be a canonical path inside the review clone root/, calls);
  });

  test("F4: an outside link to an in-leaf link (a hidden clone hop) is refused", async () => {
    const calls: SpawnCall[] = [];
    const { root, leaf } = cloneFixture();
    symlinkSync(projectRoot, join(leaf, "out"));
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "sdd-review-hop-")));
    stateDirs.push(outside);
    symlinkSync(join(leaf, "out"), join(outside, "hop"));
    const escape = `${outside}/hop`;
    expect(escape.startsWith(root)).toBe(false);
    expect(realpathSync(escape)).toBe(projectRoot);
    await expectRefused(cloneExecutor(root, calls), escape, /must be a canonical path inside the review clone root/, calls);
  });

  test("assess and status accept only the exact configured or canonical root; other methods keep aliases", async () => {
    const calls: SpawnCall[] = [];
    const { root } = cloneFixture();
    const executor = cloneExecutor(root, calls);
    for (const alias of [`${projectRoot}/`, `${projectRoot}/.`, `${projectRoot}//`]) {
      await expect(executor.reviewAssess({ projectDir: alias })).rejects.toThrow(ValidationError);
      await expect(executor.reviewStatus({ projectDir: alias })).rejects.toThrow(ValidationError);
    }
    expect(calls).toHaveLength(0);
    // Narrowing applies to assess/status only: an ordinary method still accepts the alias.
    await executor.reviewModeStatus({ projectDir: `${projectRoot}/` });
    expect(calls.length).toBeGreaterThan(0);
    // Controls: the configured string and the canonical root both resolve.
    calls.length = 0;
    await executor.reviewAssess({ projectDir: configuredProjectRoot });
    await executor.reviewStatus({ projectDir: projectRoot });
    expect(calls.map((call) => call.cwd)).toEqual([projectRoot, projectRoot]);
  });

  test("every other method on the same executor keeps ordinary root resolution", async () => {
    const calls: SpawnCall[] = [];
    const { root, leaf } = cloneFixture();
    const executor = cloneExecutor(root, calls);
    const attempts = [
      () => executor.status(leaf),
      () => executor.sddContinue({ projectDir: leaf }),
      () => executor.archiveCompose({ projectDir: leaf, canonical: "canonical.md", delta: "delta.md", output: "out" }),
      () => executor.taskResult({ projectDir: leaf, phase: "apply", input: "task.json" }),
      () => executor.reviewModeStatus({ projectDir: leaf }),
      () => executor.reviewStart({ projectDir: leaf, baseRef: baseline }),
      () => executor.reviewCaptureUnachievable({ projectDir: leaf }),
      () => executor.reviewCaptureCorrectionPlan({ projectDir: leaf }),
      () => executor.reviewCaptureRefuter({ projectDir: leaf }),
      () => executor.reviewCaptureValidation({ projectDir: leaf }),
      () => executor.reviewValidate({ projectDir: leaf }),
      () => executor.reviewRecover({ projectDir: leaf }),
      () => executor.reviewCaptureResult({ projectDir: leaf }),
      () => executor.reviewAcknowledgeApproved({ projectDir: leaf }),
      () => executor.reviewLensContext({ projectDir: leaf, repositoryContext: "R", lineage: "L", target: "T", expectedRevision: `sha256:${revision}`, lens: "review-risk" }),
      () => executor.attemptGrant({ projectDir: leaf, change: "c", roots: [projectRoot], changeInstance: "i", requestId: "r", actor: "a", reason: "r" }),
    ];
    for (const attempt of attempts) {
      await expect(attempt()).rejects.toThrow(ValidationError);
      await expect(attempt()).rejects.toThrow(/directory is not an approved project root/);
    }
    expect(calls).toHaveLength(0);
    // Control: the same executor still resolves the approved root for these methods.
    await executor.reviewModeStatus({ projectDir: projectRoot });
    expect(calls[0]?.cwd).toBe(projectRoot);
  });

  test("a configured clone root not named review-clones is refused for assess and status", async () => {
    const calls: SpawnCall[] = [];
    const { stateDir } = cloneFixture();
    const executor = cloneExecutor(join(stateDir, "other-clones"), calls);
    await expect(executor.reviewAssess({ projectDir: projectRoot })).rejects.toThrow("configured review clone root is invalid");
    await expect(executor.reviewStatus({ projectDir: projectRoot })).rejects.toThrow("configured review clone root is invalid");
    expect(calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Q162 AC3: the review head is pinned at the runtime boundary
// ---------------------------------------------------------------------------

/**
 * The broker resolves HEAD for a committed-only direct review before it grants
 * consent. The executor binds provider START to negotiated target evidence.
 * This binds content, not commit provenance when two commits have equal trees.
 */
describe("Q162 AC3: reviewStart pins the committed review head", () => {
  const PINNED = "b".repeat(40);
  const TARGET = `sha256:${"d".repeat(64)}`;
  const BASE = "a".repeat(40);
  // S4-3h: gentle-ai 5.2.0 evidence carries the BASE TREE in field 3, not the base-ref commit.
  const BASE_TREE = "f".repeat(40);
  const EVIDENCE = `v1:base-diff:workspace:${BASE_TREE}:${PINNED}:sha256:${"e".repeat(64)}`;
  const preflight = {
    target_identity: TARGET,
    projection: { current_candidate_tree: PINNED },
    next_transition: {
      kind: "execute",
      execute: {
        operation: "review.start",
        arguments: [
          { name: "cwd", value: "/negotiated/cwd" },
          { name: "target", value: TARGET },
          { name: "target-evidence", value: EVIDENCE },
          { name: "base-ref", value: BASE },
          { name: "contract", value: "gentle-ai.review-integration/v2" },
          { name: "projection", value: "workspace" },
          { name: "lineage", value: "review-0123456789abcdef" },
          { name: "committed-only", value: "true" },
          { name: "agent", value: "opencode" },
          { name: "consent", value: "relay" },
        ],
      },
    },
  };

  /** S4-3h: base revisions whose `^{tree}` resolves to BASE_TREE. */
  const BASE_REVS = new Set([`${BASE}^{tree}`, "main^{tree}"]);
  /** S4-3h: the requested base resolves to BASE once, as a commit, before any tree read. */
  const baseAnswer = (rev: string): string | undefined =>
    BASE_REVS.has(rev) ? BASE_TREE : rev === `${BASE}^{commit}` || rev === "main^{commit}" ? BASE : undefined;

  /** Routes each spawn by argv so the pin probe and the start are distinguishable. */
  function pinningSpawn(head: string | null, calls: SpawnCall[]): SpawnFn {
    return async (argv, opts) => {
      calls.push({ argv, ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }) });
      if (argv[0] === "git" && head !== null && baseAnswer(argv.at(-1)!) !== undefined) {
        return { status: 0, stdout: `${baseAnswer(argv.at(-1)!)}\n`, stderr: "", timedOut: false };
      }
      if (argv[0] === "git") {
        return head === null
          ? { status: 128, stdout: "", stderr: "fatal: ambiguous argument", timedOut: false }
          : { status: 0, stdout: `${head}\n`, stderr: "", timedOut: false };
      }
      if (argv[2] === "status") {
        return { status: 0, stdout: JSON.stringify(preflight), stderr: "", timedOut: false };
      }
      return { status: 0, stdout: JSON.stringify({ lineage_id: "review-lineage1" }), stderr: "", timedOut: false };
    };
  }

  function pinExecutor(spawn: SpawnFn): SddRuntimeExecutor {
    return new SddRuntimeExecutor({
      binary: "gentle-ai",
      projects: [{ id: "repo", path: configuredProjectRoot }],
      spawn,
    });
  }

  /** The START call's argv; the Q167 post-START HEAD read follows it. */
  function startArgv(calls: Array<{ argv: string[] }>): string[] {
    const call = calls.find((entry) => entry.argv[2] === "start");
    expect(call).toBeDefined();
    return call!.argv;
  }

  test("a matching HEAD forwards negotiated target evidence, not the internal pinnedHead field", async () => {
    const calls: SpawnCall[] = [];
    const result = await pinExecutor(pinningSpawn(PINNED, calls)).reviewStart({
      projectDir: configuredProjectRoot,
      committedOnly: true,
      consent: "granted",
      pinnedHead: PINNED,
      baseRef: BASE,
    });
    expect(result.status).toBe(0);
    // HEAD probe, immutable tree resolution, preflight, S4-3h base-tree
    // resolution, bound START, then the Q167 post-START probe that confirms the
    // consented commit is still HEAD.
    expect(calls[0]!.argv).toEqual(["git", "rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"]);
    expect(calls[0]!.cwd).toBe(projectRoot);
    expect(calls).toHaveLength(7);
    expect(calls[1]!.argv).toEqual(["git", "rev-parse", "--verify", "--end-of-options", `${PINNED}^{tree}`]);
    expect(calls[3]!.argv).toEqual(["git", "rev-parse", "--verify", "--end-of-options", `${BASE}^{commit}`]);
    expect(calls[4]!.argv).toEqual(["git", "rev-parse", "--verify", "--end-of-options", `${BASE}^{tree}`]);
    expect(calls[4]!.cwd).toBe(projectRoot);
    expect(calls[5]!.argv).toEqual([
      "gentle-ai", "review", "start", "--cwd", projectRoot,
      "--contract", "gentle-ai.review-integration/v2",
      "--target", TARGET, "--target-evidence", EVIDENCE, "--projection", "workspace",
      "--base-ref", BASE, "--committed-only", "--lineage", "review-0123456789abcdef", "--consent", "granted",
    ]);
    expect(calls[5]!.argv).not.toContain("--pinned-head");
    expect(calls[6]!.argv).toEqual(["git", "rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"]);
    expect(calls[6]!.cwd).toBe(projectRoot);
  });

  /** S4-3h: the pinning spawn with a replaced evidence base field and base-tree answer. */
  function evidenceSpawn(baseField: string, baseTree: string | "fail", calls: SpawnCall[]): SpawnFn {
    const evidence = `v1:base-diff:workspace:${baseField}:${PINNED}:sha256:${"e".repeat(64)}`;
    const shaped = {
      ...preflight,
      next_transition: {
        kind: "execute",
        execute: {
          operation: "review.start",
          arguments: [
            { name: "cwd", value: "/negotiated/cwd" },
            { name: "target", value: TARGET },
            { name: "target-evidence", value: evidence },
            { name: "base-ref", value: BASE },
            { name: "contract", value: "gentle-ai.review-integration/v2" },
            { name: "projection", value: "workspace" },
            { name: "lineage", value: "review-0123456789abcdef" },
            { name: "committed-only", value: "true" },
            { name: "agent", value: "opencode" },
            { name: "consent", value: "relay" },
          ],
        },
      },
    };
    return async (argv, opts) => {
      calls.push({ argv, ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }) });
      if (argv[0] === "git") {
        if (argv.at(-1) === `${BASE}^{commit}`) return { status: 0, stdout: `${BASE}\n`, stderr: "", timedOut: false };
        if (argv.at(-1) === `${BASE}^{tree}`) {
          return baseTree === "fail"
            ? { status: 128, stdout: "", stderr: "fatal: bad revision", timedOut: false }
            : { status: 0, stdout: `${baseTree}\n`, stderr: "", timedOut: false };
        }
        return { status: 0, stdout: `${PINNED}\n`, stderr: "", timedOut: false };
      }
      if (argv[2] === "status") return { status: 0, stdout: JSON.stringify(shaped), stderr: "", timedOut: false };
      return { status: 0, stdout: JSON.stringify({ lineage_id: "review-lineage1" }), stderr: "", timedOut: false };
    };
  }

  const pinnedPayload = { projectDir: configuredProjectRoot, committedOnly: true, consent: "granted", pinnedHead: PINNED, baseRef: BASE };
  const starts = (calls: SpawnCall[]) => calls.filter((call) => call.argv[2] === "start");

  test("S4-3h: the 5.2.0 evidence shape (base tree in field 3) starts once", async () => {
    const calls: SpawnCall[] = [];
    const result = await pinExecutor(evidenceSpawn(BASE_TREE, BASE_TREE, calls)).reviewStart(pinnedPayload);
    expect(result.status).toBe(0);
    expect(starts(calls)).toHaveLength(1);
  });

  test("S4-3h: a base field that names the base commit, not its tree, refuses before START", async () => {
    const calls: SpawnCall[] = [];
    await expect(pinExecutor(evidenceSpawn(BASE, BASE_TREE, calls)).reviewStart(pinnedPayload))
      .rejects.toThrow("negotiated START evidence does not bind the requested base tree");
    expect(starts(calls)).toHaveLength(0);
  });

  test("S4-3h: a base field naming a different tree refuses before START", async () => {
    const calls: SpawnCall[] = [];
    await expect(pinExecutor(evidenceSpawn("1".repeat(40), BASE_TREE, calls)).reviewStart(pinnedPayload))
      .rejects.toThrow("negotiated START evidence does not bind the requested base tree");
    expect(starts(calls)).toHaveLength(0);
  });

  test("S4-3h: a non-raw base field refuses with no base-tree resolution and no START", async () => {
    for (const field of [BASE_TREE.toUpperCase(), BASE_TREE.slice(1), "main", ""]) {
      const calls: SpawnCall[] = [];
      await expect(pinExecutor(evidenceSpawn(field, BASE_TREE, calls)).reviewStart(pinnedPayload))
        .rejects.toThrow("negotiated START evidence does not bind the pinned tree");
      expect(calls.some((call) => call.argv.at(-1) === `${BASE}^{tree}`)).toBe(false);
      expect(starts(calls)).toHaveLength(0);
    }
  });

  test("S4-3h: an unresolvable requested base tree refuses fail-closed before START", async () => {
    const calls: SpawnCall[] = [];
    await expect(pinExecutor(evidenceSpawn(BASE_TREE, "fail", calls)).reviewStart(pinnedPayload))
      .rejects.toThrow("cannot resolve review base");
    expect(starts(calls)).toHaveLength(0);
  });

  /**
   * S4-3h r1: a selector spawn. The negotiated base-ref is `negotiated`; `main`
   * resolves to BASE as a commit, but its `^{tree}` answers MOVED_TREE (a ref
   * update between reads). `^{commit}` on `treeOnly` fails (a non-commit base).
   */
  /** S4-3i: the base fixture with the negotiated START arguments replaced by `edit`. */
  function argsSpawn(edit: (args: Array<{ name: string; value: string }>) => Array<{ name: string; value: string }>, calls: SpawnCall[]): SpawnFn {
    const base = preflight.next_transition.execute.arguments as Array<{ name: string; value: string }>;
    const shaped = { ...preflight, next_transition: { kind: "execute", execute: { operation: "review.start", arguments: edit(base.map((a) => ({ ...a }))) } } };
    const inner = pinningSpawn(PINNED, calls);
    return async (argv, opts) => {
      if (argv[0] !== "git" && argv[2] === "status") {
        calls.push({ argv, ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }) });
        return { status: 0, stdout: JSON.stringify(shaped), stderr: "", timedOut: false };
      }
      return inner(argv, opts);
    };
  }
  const without = (name: string) => (args: Array<{ name: string; value: string }>) => args.filter((a) => a.name !== name);
  const withValue = (name: string, value: string) => (args: Array<{ name: string; value: string }>) =>
    args.map((a) => (a.name === name ? { ...a, value } : a));
  const pinnedStart = (spawn: SpawnFn, extra: Record<string, unknown> = {}) => pinExecutor(spawn).reviewStart({
    projectDir: configuredProjectRoot, committedOnly: true, consent: "granted", pinnedHead: PINNED, baseRef: BASE, ...extra,
  });

  test("S4-3i: START carries the negotiated contract, projection and lineage (5.2.0 rejects --target without --contract)", async () => {
    for (const contract of ["gentle-ai.review-integration/v1", "gentle-ai.review-integration/v2"]) {
      const calls: SpawnCall[] = [];
      const result = await pinnedStart(argsSpawn(withValue("contract", contract), calls));
      expect(result.status).toBe(0);
      const argv = startArgv(calls);
      expect(argv.slice(argv.indexOf("--contract"), argv.indexOf("--contract") + 2)).toEqual(["--contract", contract]);
      expect(argv.slice(argv.indexOf("--projection"), argv.indexOf("--projection") + 2)).toEqual(["--projection", "workspace"]);
      expect(argv.slice(argv.indexOf("--lineage"), argv.indexOf("--lineage") + 2)).toEqual(["--lineage", "review-0123456789abcdef"]);
      expect(argv.filter((x) => x === "--contract" || x === "--projection" || x === "--lineage")).toHaveLength(3);
    }
    // Caller values equal to the negotiated ones are accepted and not duplicated.
    const calls: SpawnCall[] = [];
    const same = await pinnedStart(argsSpawn((a) => a, calls), {
      contract: "gentle-ai.review-integration/v2", projection: "workspace", lineage: "review-0123456789abcdef",
    });
    expect(same.status).toBe(0);
    expect(startArgv(calls).filter((x) => x === "--contract" || x === "--projection" || x === "--lineage")).toHaveLength(3);
  });

  test("S4-3i: a missing, duplicate, unknown or contradicted contract, projection or lineage refuses before START", async () => {
    const cases: Array<[string, (args: Array<{ name: string; value: string }>) => Array<{ name: string; value: string }>, Record<string, unknown>, string]> = [
      ["no contract", without("contract"), {}, "missing or duplicate negotiated contract"],
      ["two contracts", (a) => [...a, { name: "contract", value: "gentle-ai.review-integration/v2" }], {}, "missing or duplicate negotiated contract"],
      ["unknown contract", withValue("contract", "gentle-ai.review-integration/v9"), {}, "not a supported review integration contract"],
      ["caller contract differs", (a) => a, { contract: "gentle-ai.review-integration/v1" }, "not a supported review integration contract"],
      ["no projection", without("projection"), {}, "missing or duplicate negotiated projection"],
      ["staged projection", withValue("projection", "staged"), {}, "not the committed workspace projection"],
      ["caller projection differs", (a) => a, { projection: "staged" }, "not the committed workspace projection"],
      ["no lineage", without("lineage"), {}, "missing or duplicate negotiated lineage"],
      ["caller lineage differs", (a) => a, { lineage: "review-ffffffffffffffff" }, "lineage does not match the requested lineage"],
      ["two projections", (a) => [...a, { name: "projection", value: "workspace" }], {}, "missing or duplicate negotiated projection"],
      ["two lineages", (a) => [...a, { name: "lineage", value: "review-0123456789abcdef" }], {}, "missing or duplicate negotiated lineage"],
      ["lineage without prefix", withValue("lineage", "0123456789abcdef"), {}, "not a canonical review lineage"],
      ["lineage with a path", withValue("lineage", "review-a/b"), {}, "not a canonical review lineage"],
      ["lineage too long", withValue("lineage", "review-" + "a".repeat(65)), {}, "not a canonical review lineage"],
    ];
    for (const [label, edit, extra, message] of cases) {
      const calls: SpawnCall[] = [];
      let error: unknown;
      try { await pinnedStart(argsSpawn(edit, calls), extra); } catch (e) { error = e; }
      expect({ label, message: (error as Error | undefined)?.message?.includes(message) }).toEqual({ label, message: true });
      expect({ label, started: calls.some((c) => c.argv[2] === "start") }).toEqual({ label, started: false });
    }
  });

  function selectorSpawn(negotiated: string, calls: SpawnCall[]): SpawnFn {
    const MOVED_TREE = "2".repeat(40);
    const shaped = {
      ...preflight,
      next_transition: {
        kind: "execute",
        execute: {
          operation: "review.start",
          arguments: [
            { name: "cwd", value: "/negotiated/cwd" },
            { name: "target", value: TARGET },
            { name: "target-evidence", value: EVIDENCE },
            { name: "base-ref", value: negotiated },
            { name: "contract", value: "gentle-ai.review-integration/v2" },
            { name: "projection", value: "workspace" },
            { name: "lineage", value: "review-0123456789abcdef" },
            { name: "committed-only", value: "true" },
            { name: "agent", value: "opencode" },
            { name: "consent", value: "relay" },
          ],
        },
      },
    };
    return async (argv, opts) => {
      calls.push({ argv, ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }) });
      if (argv[0] === "git") {
        const rev = argv.at(-1)!;
        const ok = (out: string) => ({ status: 0, stdout: `${out}\n`, stderr: "", timedOut: false });
        if (rev === "main^{commit}" || rev === `${BASE}^{commit}`) return ok(BASE);
        if (rev === "main^{tree}") return ok(MOVED_TREE);
        if (rev === `${BASE}^{tree}`) return ok(BASE_TREE);
        if (rev === "treeOnly^{commit}") return { status: 128, stdout: "", stderr: "fatal: not a commit", timedOut: false };
        if (rev === "treeOnly^{tree}") return ok(BASE_TREE);
        return ok(PINNED);
      }
      if (argv[2] === "status") return { status: 0, stdout: JSON.stringify(shaped), stderr: "", timedOut: false };
      return { status: 0, stdout: JSON.stringify({ lineage_id: "review-lineage1" }), stderr: "", timedOut: false };
    };
  }

  test("S4-3h r1: the base tree is read from the validated commit id, never the moving selector", async () => {
    // Differing selectors (Q168 branch) and equal selectors (no Q168 branch) both
    // read the tree of BASE, the commit `main` named when it was first resolved.
    for (const negotiated of [BASE, "main"]) {
      const calls: SpawnCall[] = [];
      const result = await pinExecutor(selectorSpawn(negotiated, calls)).reviewStart({ ...pinnedPayload, baseRef: "main" });
      expect(result.status).toBe(0);
      expect(calls.some((call) => call.argv.at(-1) === "main^{tree}")).toBe(false);
      expect(calls.filter((call) => call.argv.at(-1) === `${BASE}^{tree}`)).toHaveLength(1);
      expect(calls.filter((call) => call.argv.at(-1) === "main^{commit}").length).toBeGreaterThanOrEqual(1);
      expect(starts(calls)).toHaveLength(1);
    }
  });

  test("S4-3h r1: a non-commit requested base refuses before any tree read and before START", async () => {
    // Equal selectors skip the Q168 comparison; the single commit resolution still refuses.
    for (const negotiated of ["treeOnly", BASE]) {
      const calls: SpawnCall[] = [];
      await expect(
        pinExecutor(selectorSpawn(negotiated, calls)).reviewStart({ ...pinnedPayload, baseRef: "treeOnly" }),
      ).rejects.toThrow("cannot resolve review base");
      expect(calls.some((call) => call.argv.at(-1)!.endsWith("^{tree}") && call.argv.at(-1) !== `${PINNED}^{tree}`)).toBe(false);
      expect(starts(calls)).toHaveLength(0);
    }
  });

  test("Q172: reviewStart refuses an omitted baseRef before any spawn", async () => {
    const calls: SpawnCall[] = [];
    const executor = pinExecutor(pinningSpawn(PINNED, calls));
    // Ordinary start, pinned start, and the exported argv builder all refuse.
    for (const payload of [
      { projectDir: configuredProjectRoot, committedOnly: true },
      { projectDir: configuredProjectRoot, committedOnly: true, consent: "granted", pinnedHead: PINNED },
    ]) {
      await expect(executor.reviewStart(payload)).rejects.toThrow(ValidationError);
      await expect(executor.reviewStart(payload)).rejects.toThrow("baseRef must be a non-empty string");
    }
    expect(() =>
      buildReviewStartArgv({ binary: "gentle-ai", projectRoot }),
    ).toThrow("baseRef must be a non-empty string");
    // Zero provider spawns: no preflight, no HEAD probe, no consent envelope.
    expect(calls).toHaveLength(0);

    // Empty / non-string bases keep the existing validator rejection.
    for (const baseRef of ["", 7, null, true]) {
      await expect(
        executor.reviewStart({ projectDir: configuredProjectRoot, committedOnly: true, baseRef: baseRef as never }),
      ).rejects.toThrow("baseRef must be a non-empty string");
    }
    expect(calls).toHaveLength(0);
  });

  test("Q172 positive control: an explicit base is forwarded verbatim on both starts", async () => {
    // Ordinary start: exactly one --base-ref, unchanged value.
    const ordinaryCalls: SpawnCall[] = [];
    const ordinary = await pinExecutor(pinningSpawn(PINNED, ordinaryCalls)).reviewStart({
      projectDir: configuredProjectRoot, committedOnly: true, baseRef: "origin/main",
    });
    expect(ordinary.status).toBe(0);
    const start = ordinaryCalls.at(-1)!.argv;
    expect(start.filter((arg) => arg === "--base-ref")).toHaveLength(1);
    expect(start[start.indexOf("--base-ref") + 1]).toBe("origin/main");

    // Pinned start: identical and alias-equal bases both forward the negotiated base.
    for (const baseRef of [BASE, "main"]) {
      const calls: SpawnCall[] = [];
      const result = await pinExecutor(baseSpawn({ main: BASE, [BASE]: BASE }, calls)).reviewStart({
        projectDir: configuredProjectRoot, committedOnly: true, consent: "granted", pinnedHead: PINNED, baseRef,
      });
      expect(result.status).toBe(0);
      const pinned = startArgv(calls);
      expect(pinned.filter((arg) => arg === "--base-ref")).toHaveLength(1);
      expect(pinned[pinned.indexOf("--base-ref") + 1]).toBe(BASE);
    }
  });

  test("a HEAD move after the final probe refuses review and history; the unbound control records the moved HEAD", async () => {
    const moved = "c".repeat(40);
    let head = PINNED;
    const reviewed: string[] = [];
    const history: string[] = [];
    const calls: SpawnCall[] = [];
    const ordinary = pinningSpawn(PINNED, calls);
    const spawn: SpawnFn = async (argv, opts) => {
      if (argv[0] === "git" || argv[2] === "status") return ordinary(argv, opts);
      // The final broker check already returned A. B lands at provider entry.
      head = moved;
      const evidenceIndex = argv.indexOf("--target-evidence");
      const expectedTree = evidenceIndex < 0 ? undefined : argv[evidenceIndex + 1]!.split(":")[4];
      if (expectedTree !== undefined && expectedTree !== head) {
        return { status: 1, stdout: JSON.stringify({ action: "refused" }), stderr: "", timedOut: false };
      }
      reviewed.push(head);
      history.push(head);
      return { status: 0, stdout: JSON.stringify({ lineage_id: "review-lineage1", commit: head }), stderr: "", timedOut: false };
    };
    const executor = pinExecutor(spawn);
    const result = await executor.reviewStart({
      projectDir: configuredProjectRoot, committedOnly: true, consent: "granted", pinnedHead: PINNED, baseRef: BASE,
    });
    expect(head).toBe(moved);
    expect(head).not.toBe(PINNED);
    expect(result.status).toBe(1);
    expect(reviewed).toEqual([]);
    expect(history).toEqual([]);
    // Same provider seam without binding: this MUST review and record B.
    const unbound = await executor.reviewStart({ projectDir: configuredProjectRoot, committedOnly: true, baseRef: BASE });
    expect(unbound.status).toBe(0);
    expect(reviewed).toEqual([moved]);
    expect(history).toEqual([moved]);
  });

  test("collect renegotiates exclusion once; missing inventory or a second collect refuses", async () => {
    const inventory = `sha256:${"f".repeat(64)}`;
    const selection = (value?: string) => ({
      target_identity: TARGET,
      next_transition: {
        kind: "collect", reason_code: "intended_untracked_selection_required",
        collect: { inputs: [{
          name: "intended_untracked_selection",
          arguments: value === undefined ? [] : [{ name: "expected_untracked_inventory", value }],
        }] },
      },
    });
    for (const mode of ["success", "missing", "repeat"]) {
      const calls: SpawnCall[] = [];
      let statuses = 0;
      const ordinary = pinningSpawn(PINNED, calls);
      const spawn: SpawnFn = async (argv, opts) => {
        if (argv[2] !== "status") return ordinary(argv, opts);
        statuses += 1;
        if (statuses === 2) {
          expect(argv.slice(-4)).toEqual(["--untracked-scope", "exclude", "--expected-untracked-inventory", inventory]);
        }
        const json = mode === "success" && statuses === 2
          ? preflight : selection(mode === "missing" ? undefined : inventory);
        return { status: 0, stdout: JSON.stringify(json), stderr: "", timedOut: false };
      };
      const started = pinExecutor(spawn).reviewStart({
        projectDir: configuredProjectRoot, committedOnly: true, pinnedHead: PINNED, baseRef: BASE,
      });
      if (mode === "success") {
        expect((await started).status).toBe(0);
        expect(statuses).toBe(2);
        const argv = startArgv(calls);
        expect(argv).toContain("--target-evidence");
        expect(argv).toContain(inventory);
        expect(argv).not.toContain("--intended-untracked");
      } else {
        await expect(started).rejects.toThrow();
        expect(statuses).toBe(mode === "missing" ? 1 : 2);
        expect(calls.some((call) => call.argv[2] === "start")).toBe(false);
      }
    }
  });

  test("missing negotiated evidence or a different candidate tree refuses before START", async () => {
    for (const json of [
      { ...preflight, next_transition: { kind: "collect" } },
      { ...preflight, projection: { current_candidate_tree: "c".repeat(40) } },
    ]) {
      const calls: SpawnCall[] = [];
      const ordinary = pinningSpawn(PINNED, calls);
      const spawn: SpawnFn = async (argv, opts) => argv[2] === "status"
        ? { status: 0, stdout: JSON.stringify(json), stderr: "", timedOut: false }
        : ordinary(argv, opts);
      await expect(pinExecutor(spawn).reviewStart({
        projectDir: configuredProjectRoot, committedOnly: true, pinnedHead: PINNED, baseRef: BASE,
      })).rejects.toThrow();
      expect(calls.some((call) => call.argv[2] === "start")).toBe(false);
    }
  });

  /** Q168: resolves `<rev>^{commit}` from a table; any other git call answers with the pinned tree. */
  function baseSpawn(commits: Record<string, string>, calls: SpawnCall[]): SpawnFn {
    const ordinary = pinningSpawn(PINNED, calls);
    return async (argv, opts) => {
      const rev = argv[0] === "git" ? argv.at(-1)! : "";
      if (rev.endsWith("^{commit}") && rev !== "HEAD^{commit}") {
        calls.push({ argv, ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }) });
        const sha = commits[rev.slice(0, -"^{commit}".length)];
        return sha === undefined
          ? { status: 128, stdout: "", stderr: "fatal: bad revision", timedOut: false }
          : { status: 0, stdout: `${sha}\n`, stderr: "", timedOut: false };
      }
      return ordinary(argv, opts);
    };
  }

  test("Q168: a negotiated base different from the requested base refuses before START", async () => {
    const other = "9".repeat(40);
    const calls: SpawnCall[] = [];
    const started = pinExecutor(baseSpawn({ main: other, [BASE]: BASE }, calls)).reviewStart({
      projectDir: configuredProjectRoot, committedOnly: true, consent: "granted", pinnedHead: PINNED, baseRef: "main",
    });
    await expect(started).rejects.toThrow(SddRuntimeError);
    await expect(started).rejects.toThrow(/negotiated START base does not match the requested base/);
    expect(calls.some((call) => call.argv[2] === "start")).toBe(false);
  });

  test("Q168: an unresolvable requested or negotiated base refuses before START", async () => {
    for (const commits of [{ [BASE]: BASE }, { main: BASE }]) {
      const calls: SpawnCall[] = [];
      await expect(pinExecutor(baseSpawn(commits, calls)).reviewStart({
        projectDir: configuredProjectRoot, committedOnly: true, pinnedHead: PINNED, baseRef: "main",
      })).rejects.toThrow(SddRuntimeError);
      expect(calls.some((call) => call.argv[2] === "start")).toBe(false);
    }
  });

  test("Q168: a base resolver that rejects becomes a typed refusal before START", async () => {
    const calls: SpawnCall[] = [];
    const table = baseSpawn({ main: BASE, [BASE]: BASE }, calls);
    const rejecting: SpawnFn = async (argv, opts) => {
      const rev = argv[0] === "git" ? argv.at(-1)! : "";
      if (rev === "main^{commit}") throw new Error("resolver unavailable");
      return table(argv, opts);
    };
    const started = pinExecutor(rejecting).reviewStart({
      projectDir: configuredProjectRoot, committedOnly: true, pinnedHead: PINNED, baseRef: "main",
    });
    await expect(started).rejects.toThrow(SddRuntimeError);
    await expect(started).rejects.toThrow(/cannot resolve review base/);
    expect(calls.some((call) => call.argv[2] === "start")).toBe(false);
  });

  test("Q168 positive control: a requested base equal to, or resolving to, the negotiated base starts", async () => {
    for (const baseRef of [BASE, "main"]) {
      const calls: SpawnCall[] = [];
      const result = await pinExecutor(baseSpawn({ main: BASE, [BASE]: BASE }, calls)).reviewStart({
        projectDir: configuredProjectRoot, committedOnly: true, consent: "granted", pinnedHead: PINNED, baseRef,
      });
      expect(result.status).toBe(0);
      const start = startArgv(calls);
      expect(start[2]).toBe("start");
      expect(start[start.indexOf("--base-ref") + 1]).toBe(BASE);
      // Identical strings need no resolution; differing forms are resolved at the pinned root.
      const resolutions = calls.filter((call) => call.argv.at(-1)!.endsWith("^{commit}") && call.argv.at(-1) !== "HEAD^{commit}");
      // S4-3h: the requested base always resolves once; a differing selector adds the negotiated one.
      expect(resolutions.length).toBe(baseRef === BASE ? 1 : 2);
      for (const call of resolutions) expect(call.cwd).toBe(projectRoot);
    }
  });

  test("a MOVED head is a typed refusal and the provider is never spawned", async () => {
    const calls: SpawnCall[] = [];
    const executor = pinExecutor(pinningSpawn("c".repeat(40), calls));
    await expect(
      executor.reviewStart({ projectDir: configuredProjectRoot, committedOnly: true, consent: "granted", pinnedHead: PINNED, baseRef: BASE }),
    ).rejects.toThrow(/pinned review head is no longer the repository HEAD/);
    expect(calls).toHaveLength(1); // the probe only
    expect(calls.some((call) => call.argv[0] === "gentle-ai")).toBe(false);
  });

  test("any HEAD resolution failure is a refusal, never a pass", async () => {
    const calls: SpawnCall[] = [];
    const executor = pinExecutor(pinningSpawn(null, calls));
    await expect(
      executor.reviewStart({ projectDir: configuredProjectRoot, committedOnly: true, pinnedHead: PINNED, baseRef: BASE }),
    ).rejects.toThrow(/pinned review head is no longer the repository HEAD/);
    expect(calls.some((call) => call.argv[0] === "gentle-ai")).toBe(false);
  });

  test("a malformed pinned id is refused before any spawn", async () => {
    const calls: SpawnCall[] = [];
    const executor = pinExecutor(pinningSpawn(PINNED, calls));
    for (const bad of [PINNED.toUpperCase(), PINNED.slice(0, 39), "", 7]) {
      await expect(
        executor.reviewStart({ projectDir: configuredProjectRoot, committedOnly: true, pinnedHead: bad as never }),
      ).rejects.toThrow(ValidationError);
    }
    expect(calls).toHaveLength(0);
  });

  test("positive control: without pinnedHead no probe runs and the argv is unchanged", async () => {
    const calls: SpawnCall[] = [];
    await pinExecutor(pinningSpawn(PINNED, calls)).reviewStart({
      projectDir: configuredProjectRoot, committedOnly: true, baseRef: BASE,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.argv).toEqual([
      "gentle-ai", "review", "start", "--cwd", projectRoot, "--base-ref", BASE, "--committed-only",
    ]);
  });

  // -------------------------------------------------------------------------
  // Q167: after a pinned START, HEAD must still be the consented commit
  // -------------------------------------------------------------------------

  interface Q167Call {
    argv: string[];
    cwd?: string;
  }

  const Q167_TREE = "d".repeat(40);
  const Q167_EVIDENCE = `v1:base-diff:workspace:${BASE_TREE}:${Q167_TREE}:sha256:${"e".repeat(64)}`;
  const Q167_HEAD = ["git", "rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"];
  const Q167_PREFLIGHT = {
    target_identity: TARGET,
    projection: { current_candidate_tree: Q167_TREE },
    next_transition: {
      kind: "execute",
      execute: {
        operation: "review.start",
        arguments: [
          { name: "cwd", value: "/negotiated/cwd" },
          { name: "target", value: TARGET },
          { name: "target-evidence", value: Q167_EVIDENCE },
          { name: "base-ref", value: BASE },
          { name: "contract", value: "gentle-ai.review-integration/v2" },
          { name: "projection", value: "workspace" },
          { name: "lineage", value: "review-0123456789abcdef" },
          { name: "committed-only", value: "true" },
          { name: "agent", value: "opencode" },
          { name: "consent", value: "relay" },
        ],
      },
    },
  };

  type Q167PostRead = "ok" | "throw" | "nonzero" | "truncated" | "timeout" | "short";

  /**
   * Emulates the provider seam. Every pre-START HEAD read reports `preHead`; the
   * provider START then succeeds and `postRead` selects what the post-START read
   * reports. `^{tree}` answers the same Q167_TREE for either commit, so the
   * preflight and target-evidence checks cannot distinguish committed content.
   */
  function frozenSpawn(
    preHead: string,
    postHead: string,
    postRead: Q167PostRead,
    calls: Q167Call[],
    startStatus = 0,
  ): SpawnFn {
    let started = false;
    return async (argv, opts) => {
      calls.push({ argv, ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }) });
      if (argv[0] === "git") {
        const rev = argv.at(-1)!;
        if (rev === "HEAD^{commit}") {
          if (started) {
            if (postRead === "throw") throw new Error("git disappeared");
            if (postRead === "nonzero") return { status: 128, stdout: "", stderr: "fatal", timedOut: false };
            if (postRead === "truncated") {
              return { status: 0, stdout: postHead.slice(0, 20), stderr: "", timedOut: false, outputTruncated: true };
            }
            if (postRead === "timeout") return { status: null, stdout: "", stderr: "", timedOut: true };
            if (postRead === "short") return { status: 0, stdout: "not-a-commit\n", stderr: "", timedOut: false };
          }
          return { status: 0, stdout: `${started ? postHead : preHead}\n`, stderr: "", timedOut: false };
        }
        if (rev === `${preHead}^{tree}`) {
          return { status: 0, stdout: `${Q167_TREE}\n`, stderr: "", timedOut: false };
        }
        if (baseAnswer(rev) !== undefined) return { status: 0, stdout: `${baseAnswer(rev)}\n`, stderr: "", timedOut: false };
        return { status: 128, stdout: "", stderr: "unexpected git call", timedOut: false };
      }
      if (argv[2] === "status") {
        return { status: 0, stdout: JSON.stringify(Q167_PREFLIGHT), stderr: "", timedOut: false };
      }
      started = true;
      return startStatus === 0
        ? { status: 0, stdout: JSON.stringify({ lineage_id: "review-lineage1" }), stderr: "", timedOut: false }
        : { status: startStatus, stdout: JSON.stringify({ action: "refused" }), stderr: "", timedOut: false };
    };
  }

  const pinnedStartPayload = (head: string) => ({
    projectDir: configuredProjectRoot,
    committedOnly: true,
    consent: "granted" as const,
    pinnedHead: head,
    baseRef: BASE,
  });
  const headReads = (calls: Q167Call[]) =>
    calls.filter((call) => call.argv[0] === "git" && call.argv.at(-1) === "HEAD^{commit}");
  const startCalls = (calls: Q167Call[]) => calls.filter((call) => call.argv[2] === "start");

  test("Q167 Test 1: a persistent A to B move with identical trees refuses after START", async () => {
    const commitA = "b".repeat(40);
    const commitB = "c".repeat(40);
    expect(commitA).not.toBe(commitB);
    // Both commits resolve to Q167_TREE; the preflight and evidence checks below
    // passed (START ran), so only a commit-object check can refuse this move.
    const trees = new Map([
      [commitA, Q167_TREE],
      [commitB, Q167_TREE],
    ]);
    expect(trees.get(commitA)).toBe(trees.get(commitB));
    const calls: Q167Call[] = [];
    const started = pinExecutor(frozenSpawn(commitA, commitB, "ok", calls)).reviewStart(pinnedStartPayload(commitA));
    await expect(started).rejects.toThrow(SddRuntimeError);
    await expect(started).rejects.toThrow("frozen review commit does not match the consented commit");
    // The provider froze B and exited 0; the broker refused after that.
    expect(startCalls(calls)).toHaveLength(1);
    expect(headReads(calls)).toHaveLength(2);
  });

  test("Q167 Test 2: freezing the consented commit starts once with unchanged negotiated values", async () => {
    const commitA = "b".repeat(40);
    const calls: Q167Call[] = [];
    const result = await pinExecutor(frozenSpawn(commitA, commitA, "ok", calls)).reviewStart(pinnedStartPayload(commitA));
    expect(result.status).toBe(0);
    expect(startCalls(calls)).toHaveLength(1);
    expect(startCalls(calls)[0]!.argv).toEqual([
      "gentle-ai", "review", "start", "--cwd", projectRoot,
      "--contract", "gentle-ai.review-integration/v2",
      "--target", TARGET, "--target-evidence", Q167_EVIDENCE, "--projection", "workspace",
      "--base-ref", BASE, "--committed-only", "--lineage", "review-0123456789abcdef", "--consent", "granted",
    ]);
    expect(headReads(calls)).toHaveLength(2);
    expect(headReads(calls)[1]!.cwd).toBe(projectRoot);
  });

  test("Q167 Test 4: an unreadable post-START HEAD refuses fail-closed", async () => {
    for (const postRead of ["throw", "nonzero", "truncated", "timeout", "short"] as const) {
      const commitA = "b".repeat(40);
      const calls: Q167Call[] = [];
      const started = pinExecutor(frozenSpawn(commitA, commitA, postRead, calls)).reviewStart(pinnedStartPayload(commitA));
      await expect(started, postRead).rejects.toThrow(SddRuntimeError);
      await expect(started, postRead).rejects.toThrow("cannot establish frozen review commit identity");
      // Never a duplicate provider START while deciding the frozen identity.
      expect(startCalls(calls), postRead).toHaveLength(1);
    }
  });

  test("Q167: a non-zero provider START is returned as-is and performs no post-check", async () => {
    const commitA = "b".repeat(40);
    const calls: Q167Call[] = [];
    const result = await pinExecutor(
      frozenSpawn(commitA, "c".repeat(40), "ok", calls, 1),
    ).reviewStart(pinnedStartPayload(commitA));
    expect(result.status).toBe(1);
    expect(headReads(calls)).toHaveLength(1); // the pre-dispatch probe only
  });

  test("Q167 Test 3 RESIDUAL: A to B to A is accepted by this mitigation", async () => {
    // Parked provider prerequisite: only a gentle-ai contract that freezes or
    // reports the commit object can reject this sequence; the post-START HEAD
    // read sees A again and passes. A future provider fix flips this test.
    const commitA = "b".repeat(40);
    const commitB = "c".repeat(40);
    let frozen = "";
    let started = false;
    const calls: Q167Call[] = [];
    const spawn: SpawnFn = async (argv, opts) => {
      calls.push({ argv, ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }) });
      if (argv[0] === "git") {
        if (argv.at(-1) === "HEAD^{commit}") {
          return { status: 0, stdout: `${commitA}\n`, stderr: "", timedOut: false };
        }
        if (argv.at(-1) === `${commitA}^{tree}`) {
          return { status: 0, stdout: `${Q167_TREE}\n`, stderr: "", timedOut: false };
        }
        if (baseAnswer(argv.at(-1)!) !== undefined) return { status: 0, stdout: `${baseAnswer(argv.at(-1)!)}\n`, stderr: "", timedOut: false };
        return { status: 128, stdout: "", stderr: "unexpected git call", timedOut: false };
      }
      if (argv[2] === "status") {
        return { status: 0, stdout: JSON.stringify(Q167_PREFLIGHT), stderr: "", timedOut: false };
      }
      started = true;
      frozen = commitB; // the provider froze B, then an independent writer restored A
      return { status: 0, stdout: JSON.stringify({ lineage_id: "review-lineage1" }), stderr: "", timedOut: false };
    };
    const result = await pinExecutor(spawn).reviewStart(pinnedStartPayload(commitA));
    expect(started).toBe(true);
    expect(frozen).toBe(commitB);
    expect(frozen).not.toBe(commitA);
    expect(result.status).toBe(0);
    expect(headReads(calls)).toHaveLength(2); // both reads reported A
  });

  test("Q167 Test 5: capture, materialize and acknowledge never resolve HEAD", async () => {
    const calls: Q167Call[] = [];
    const spawn: SpawnFn = async (argv, opts) => {
      calls.push({ argv, ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }) });
      return { status: 0, stdout: "{}", stderr: "", timedOut: false };
    };
    const executor = pinExecutor(spawn);
    const revision = `sha256:${"a".repeat(64)}`;
    await executor.reviewCaptureResult({
      projectDir: configuredProjectRoot, input: "-", lineage: "review-lineage1", expectedRevision: revision,
    });
    await executor.reviewCaptureRefuter({
      projectDir: configuredProjectRoot, lineage: "review-lineage1", expectedRevision: revision, materialize: true,
    });
    await executor.reviewAcknowledgeApproved({
      projectDir: configuredProjectRoot, lineage: "review-lineage1",
      target: TARGET, expectedRevision: revision, token: "Approved-TOKEN",
    });
    expect(calls.every((call) => call.argv[0] === "gentle-ai")).toBe(true);
    expect(calls.some((call) => call.argv.includes("HEAD^{commit}"))).toBe(false);
  });
});
