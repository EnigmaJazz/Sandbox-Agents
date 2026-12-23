import { describe, expect, test } from "bun:test";
import {
  buildGhIssueCreateAsk,
  buildCodexReviewAsk,
  CODEX_REVIEW_SCOPE_PHRASE,
  buildGitBranchAsk,
  buildGitCommitAsk,
  buildReviewAcknowledgeApprovedAsk,
  buildReviewCaptureCorrectionPlanAsk,
  buildReviewCaptureRefuterAsk,
  buildReviewCaptureResultAsk,
  buildReviewCaptureUnachievableAsk,
  buildReviewCaptureValidationAsk,
  buildReviewRecoverAsk,
  buildRegisterProjectAsk,
  buildSandboxResultInstallAsk,
  buildReviewStartAsk,
  buildReviewValidateAsk,
  buildGitPushAsk,
  HostToolAskError,
  buildHostToolAsk,
  buildPlanDocAppendAsk,
  assertReviewPersistPreflightClear,
  buildReviewPersistAsk,
  buildSddArchiveComposeAsk,
  buildSddAttemptGrantAsk,
  buildReviewOwnerConsentAsk,
  OWNER_ASSERTION_APPROVED,
  REVIEW_OWNER_CONSENT_HEADLINE,
  REVIEW_OWNER_CONSENT_TEXT,
  classifyOwnerAssertion,
  classifyOwnerAssertionError,
  isOwnerConsentAsk,
  markOwnerApproval,
} from "../../opencode/plugins/lib/host-tool-approval.ts";
import { OPERATION_TIMEOUT_MS } from "../../opencode/plugins/lib/broker-client.ts";

describe("host tool ask metadata", () => {
  test("base builder keeps approval metadata visible and never auto-approves", () => {
    const ask = buildHostToolAsk({
      permission: "host_example",
      operation: "sddArchiveCompose",
      summary: "compose it",
      details: { a: 1 },
    });
    expect(ask.permission).toBe("host_example");
    expect(ask.patterns).toEqual(["*"]);
    expect(ask.always).toEqual([]);
    expect(ask.metadata).toEqual({
      hostOperation: "sddArchiveCompose",
      summary: "compose it",
      a: 1,
    });
    expect(ask.metadata).not.toHaveProperty("details");
  });

  test("base builder avoids PermissionCard metadata-suppression keys", () => {
    const ask = buildHostToolAsk({
      permission: "host_example",
      operation: "sddArchiveCompose",
      summary: "compose it",
      details: { preview: "visible diff" },
    });
    // PermissionCard's genericContent and description branches suppress the Details dump.
    for (const key of ["command", "content", "action", "operation", "description"]) {
      expect(ask.metadata).not.toHaveProperty(key);
    }
    expect(ask.metadata.hostOperation).toBe("sddArchiveCompose");
  });

  test("base builder rejects malformed input", () => {
    expect(() =>
      buildHostToolAsk({
        permission: "",
        operation: "sddArchiveCompose",
        summary: "s",
        details: {},
      }),
    ).toThrow(HostToolAskError);
    expect(() =>
      buildHostToolAsk({
        permission: "p",
        operation: "sddArchiveCompose",
        summary: "",
        details: {},
      }),
    ).toThrow(HostToolAskError);
    expect(() =>
      buildHostToolAsk({
        permission: "p",
        operation: "sddArchiveCompose",
        summary: "s",
        details: [] as never,
      }),
    ).toThrow(HostToolAskError);
  });

  test("archive ask lists the three project-relative paths", () => {
    const ask = buildSddArchiveComposeAsk({
      canonical: "openspec/specs/x/spec.md",
      delta: "openspec/changes/y/specs/x/spec.md",
      output: "openspec/changes/y/composed.md",
    });
    expect(ask.permission).toBe("host_sdd_archive_compose");
    expect(ask.metadata.hostOperation).toBe("sddArchiveCompose");
    expect(ask.metadata).toMatchObject({
      canonical: "openspec/specs/x/spec.md",
      delta: "openspec/changes/y/specs/x/spec.md",
      output: "openspec/changes/y/composed.md",
    });
  });

  test("git commit ask carries branch/subject/path preview and protected result", () => {
    const ask = buildGitCommitAsk({
      message: "fix: scoped",
      branch: "feature/x",
      subject: "fix: scoped",
      paths: ["a.ts", "b.ts"],
      protectedPaths: [],
    });
    expect(ask.permission).toBe("host_git_commit");
    expect(ask.metadata.hostOperation).toBe("gitCommit");
    expect(ask.metadata).toMatchObject({
      message: "fix: scoped",
      branch: "feature/x",
      subject: "fix: scoped",
      pathCount: 2,
      pathPreview: "a.ts, b.ts",
      protectedRejected: "none",
    });
    expect(() => buildGitCommitAsk({ message: "" })).toThrow(HostToolAskError);
  });

  test("git commit ask surfaces a delegated sandbox session id", () => {
    const ask = buildGitCommitAsk({ message: "fix: delegated", sandboxSessionID: "worker-7" });
    expect(ask.permission).toBe("host_git_commit");
    expect(ask.metadata).toMatchObject({
      message: "fix: delegated",
      sandboxSessionID: "worker-7",
    });
    expect(ask.metadata.pathCount).toBeUndefined();
    expect(() =>
      buildGitCommitAsk({ message: "m", sandboxSessionID: "" }),
    ).toThrow(HostToolAskError);
  });

  test("git push ask carries remote/branch/ahead/upstream and warning", () => {
    const ask = buildGitPushAsk({
      remote: "origin",
      branch: "feature/x",
      ahead: 3,
      upstream: "origin/feature/x",
      setUpstream: false,
      warning: "creates a new commit",
    });
    expect(ask.permission).toBe("host_git_push");
    expect(ask.metadata.hostOperation).toBe("gitPush");
    expect(ask.metadata).toMatchObject({
      remote: "origin",
      branch: "feature/x",
      ahead: 3,
      upstream: "origin/feature/x",
      setUpstream: "no",
      warning: "creates a new commit",
    });
    expect(() => buildGitPushAsk({ remote: "o", branch: "b", ahead: -1, upstream: null, setUpstream: false })).toThrow(HostToolAskError);
  });

  test("git branch ask carries name/base/switch and never auto-approves", () => {
    const ask = buildGitBranchAsk({ name: "feature/x", base: "main", switch: true });
    expect(ask.permission).toBe("host_git_branch");
    expect(ask.metadata.hostOperation).toBe("gitBranch");
    expect(ask.always).toEqual([]);
    expect(ask.patterns).toEqual(["*"]);
    expect(ask.metadata).toMatchObject({ name: "feature/x", base: "main", switch: true });
    expect(ask.metadata.summary).toContain("feature/x");
    expect(ask.metadata.summary).toContain("main");

    // positive control: defaults are explicit in the approval metadata.
    expect(buildGitBranchAsk({ name: "feature/y" }).metadata).toMatchObject({
      name: "feature/y",
      base: "HEAD",
      switch: false,
    });

    expect(() => buildGitBranchAsk({ name: "" })).toThrow(HostToolAskError);
    expect(() => buildGitBranchAsk({ name: "-x" })).toThrow(HostToolAskError);
    expect(() => buildGitBranchAsk({ name: "a..b" })).toThrow(HostToolAskError);
    expect(() => buildGitBranchAsk({ name: "feature/x", base: "-x" })).toThrow(HostToolAskError);
  });

  test("gh issue ask carries repo/title/body preview and byte count", () => {
    const ask = buildGhIssueCreateAsk({ repo: "owner/repo", title: "Bug", body: "line1\nline2" });
    expect(ask.permission).toBe("host_gh_issue_create");
    expect(ask.metadata.hostOperation).toBe("ghIssueCreate");
    expect(ask.metadata).toMatchObject({
      repo: "owner/repo",
      title: "Bug",
      bodyPreview: "line1\nline2",
      bodyBytes: 11,
    });
    expect(() => buildGhIssueCreateAsk({ repo: "", title: "t", body: "b" })).toThrow(HostToolAskError);
  });

  test("grant ask surfaces the root count and caller token", () => {
    const ask = buildSddAttemptGrantAsk({
      change: "agent-host-tools",
      roots: ["/home/james/a", "/home/james/b"],
      changeInstance: "instance-token",
      requestId: "grant-request",
      actor: "gentle-orchestrator",
      reason: "widen",
    });
    expect(ask.permission).toBe("host_sdd_attempt_grant");
    expect(ask.metadata.hostOperation).toBe("sddAttemptGrant");
    expect(ask.metadata).toMatchObject({
      rootCount: 2,
      changeInstance: "instance-token",
      actor: "gentle-orchestrator",
    });
  });

  test("plan append ask surfaces the document, heading, and byte count", () => {
    const ask = buildPlanDocAppendAsk({ doc: "todo", content: "line1\nline2", heading: "Next" });
    expect(ask.permission).toBe("host_plan_append");
    expect(ask.metadata.hostOperation).toBe("planDocAppend");
    expect(ask.metadata).toMatchObject({
      doc: "todo",
      contentBytes: 11,
      heading: "Next",
    });
    expect(ask.always).toEqual([]);
  });

  test("review persist write ask names the checked artifact, verdict, provenance, and publication", () => {
    const ask = buildReviewPersistAsk({
      projectDir: "/work/project",
      runId: "0123456789abcdef0123456789abcdef",
      finalizeRef: "phase-finalize.json",
      mode: "write",
      preflight: {
        finalize: { name: "phase-finalize.json", bytes: 321, sha256: "digest-123" },
        baseObjectId: "base-object",
        headObjectId: "head-object",
        changedPaths: 4,
        verdict: "pass",
        verdictSource: "plan_assessment.verdict",
        counts: { findings_count: 3, findings: 3 },
        finalizeInput: "inputRef",
      },
    });
    expect(ask.permission).toBe("host_review_persist");
    expect(ask.metadata.hostOperation).toBe("reviewPersist");
    for (const detail of [
      "/work/project", "0123456789abcdef0123456789abcdef", "review-summary.json",
      "validation happens after publication", "may replace an existing summary",
      ".context/.gitignore may be created or changed", "digest-123", "pass", "artifact reference phase-finalize.json",
    ]) expect(ask.metadata.summary).toContain(detail);
    expect(ask.metadata.summary).not.toContain("NO project file will be written");
    expect(ask.metadata).toMatchObject({
      projectDir: "/work/project", runId: "0123456789abcdef0123456789abcdef", finalizeRef: "phase-finalize.json",
      artifactName: "phase-finalize.json", artifactBytes: 321, artifactSha256: "digest-123",
      baseObjectId: "base-object", headObjectId: "head-object", changedPaths: 4,
      verdict: "pass", verdictSource: "plan_assessment.verdict", counts: "findings=3; findings_count=3",
      finalizeInput: "artifact reference phase-finalize.json",
    });
    expect(ask.metadata.summary).toContain("counts findings=3; findings_count=3");
  });

  test("review persist counts render as sorted bounded flat text", () => {
    const base = {
      projectDir: "/work/project", runId: "0123456789abcdef0123456789abcdef", finalizeRef: "phase-finalize.json",
      preflight: {
        finalize: { name: "phase-finalize.json", bytes: 1, sha256: "digest" },
        baseObjectId: null, headObjectId: null, changedPaths: 0, verdict: null, verdictSource: null,
        finalizeInput: "unknown" as const,
      },
    };
    expect(buildReviewPersistAsk({ ...base, preflight: { ...base.preflight, counts: {} } }).metadata.counts).toBe("none");
    const counts = Object.fromEntries(Array.from({ length: 80 }, (_, index) => [`count_${String(index).padStart(2, "0")}`, index]));
    const rendered = buildReviewPersistAsk({ ...base, preflight: { ...base.preflight, counts } }).metadata.counts;
    expect(typeof rendered).toBe("string");
    expect(String(rendered).length).toBeLessThanOrEqual(512);
    expect(String(rendered).startsWith("count_00=0; count_01=1")).toBe(true);
  });

  test("review persist blockers refuse before approval with all broker reasons", () => {
    expect(() => assertReviewPersistPreflightClear([
      { code: "review_persist_kind", message: "not writing" },
      { code: "review_persist_finalize_ref_mismatch", message: "wrong ref" },
    ])).toThrow("review_persist_kind: not writing; review_persist_finalize_ref_mismatch: wrong ref");
    try { assertReviewPersistPreflightClear([{ code: "review_persist_kind", message: "not writing" }]); }
    catch (error) { expect(error).toMatchObject({ code: "review_persist_preflight_blocked" }); }
  });

  test("review persist report-only ask states that no project write or validation occurs", () => {
    const ask = buildReviewPersistAsk({
      projectDir: "/work/project",
      runId: "0123456789abcdef0123456789abcdef",
      finalizeRef: "phase-finalize.json",
      mode: "report_only",
      preflight: {
        finalize: { name: "phase-finalize.json", bytes: 321, sha256: "digest-123" },
        baseObjectId: "base-object", headObjectId: "head-object", changedPaths: 4,
        verdict: "pass", verdictSource: "verdict", counts: {}, finalizeInput: "stdin",
      },
    });
    expect(ask.permission).toBe("host_review_persist");
    expect(ask.metadata.hostOperation).toBe("reviewPersist");
    expect(ask.metadata.summary).toContain("NO project file will be written");
    expect(ask.metadata.summary).toContain("validation is not attempted");
    expect(ask.metadata.summary).not.toContain("may replace an existing summary");
  });

  test("plan append ask omits the heading when absent and rejects bad input", () => {
    const ask = buildPlanDocAppendAsk({ doc: "plan", content: "x" });
    expect(ask.metadata).toMatchObject({ doc: "plan", contentBytes: 1 });
    expect(() => buildPlanDocAppendAsk({ doc: "todo", content: "" })).toThrow(HostToolAskError);
    expect(() => buildPlanDocAppendAsk({ doc: "other" as never, content: "x" })).toThrow(HostToolAskError);
    expect(() => buildPlanDocAppendAsk({ doc: "todo", content: "x", heading: "" })).toThrow(
      HostToolAskError,
    );
  });

  test("register project ask carries the path and yes/no flags", () => {
    const ask = buildRegisterProjectAsk({
      path: "/home/james/new-project",
      dryRun: true,
      createRemote: false,
      makePublic: true,
    });
    expect(ask.permission).toBe("host_register_project");
    expect(ask.metadata.hostOperation).toBe("registerProject");
    expect(ask.always).toEqual([]);
    expect(ask.patterns).toEqual(["*"]);
    expect(ask.metadata).toMatchObject({
      path: "/home/james/new-project",
      dryRun: "yes",
      createRemote: "no",
      makePublic: "yes",
    });
    expect(ask.metadata.summary).toContain("/home/james/new-project");
  });

  test("register project ask states worktree-root mode so the approver sees what is registered", () => {
    const ask = buildRegisterProjectAsk({ path: "/home/james/ai-workspace/worktrees/p", worktreeRoot: true });
    expect(ask.metadata).toMatchObject({ worktreeRoot: "yes", dryRun: "no", createRemote: "no", makePublic: "no" });
    expect(ask.metadata.summary).toContain("worktreeRoot=yes");
    expect(buildRegisterProjectAsk({ path: "/home/james/p" }).metadata).toMatchObject({ worktreeRoot: "no" });
  });

  test("register project ask rejects an empty path", () => {
    expect(() => buildRegisterProjectAsk({ path: "" })).toThrow(HostToolAskError);
  });

  describe("host review lifecycle ask metadata", () => {
    test("each review op keeps its permission key and never auto-approves", () => {
      const asks = [
        buildReviewStartAsk({ contract: "Contract-TOKEN", target: "Target-TOKEN", focus: "risk", lineage: "Lineage-TOKEN" }),
        buildReviewCaptureResultAsk({ input: "-", lens: "lens-token", order: 2 }),
        buildReviewCaptureUnachievableAsk({ target: "T", reason: "r" }),
        buildReviewAcknowledgeApprovedAsk({}),
        buildReviewCaptureCorrectionPlanAsk({ target: "T", correctionLines: 4 }),
        buildReviewCaptureRefuterAsk({ target: "T", materialize: true }),
        buildReviewCaptureValidationAsk({ target: "T", requestHash: `sha256:${"a".repeat(64)}`, execute: true }),
        buildReviewValidateAsk({ gate: "pre-pr", lineage: "L" }),
        buildReviewRecoverAsk({ actor: "gentle-orchestrator", disposition: "scope_changed" }),
      ];
      for (const ask of asks) {
        expect(ask.permission.startsWith("host_review_")).toBe(true);
        expect(ask.always).toEqual([]);
        expect(ask.patterns).toEqual(["*"]);
        expect(typeof ask.metadata.summary).toBe("string");
      }
    });

    test("review recover ask never surfaces maintainer authorization content", () => {
      const ask = buildReviewRecoverAsk({
        actor: "gentle-orchestrator",
        disposition: "scope_changed",
        maintainerAuthorization: '{"approve":true}',
        reason: "r",
      });
      expect(JSON.stringify(ask.metadata)).not.toContain("approve");
      expect(ask.metadata).toMatchObject({
        actor: "gentle-orchestrator",
        disposition: "scope_changed",
      });
    });

    test("review ask builders reject invalid enums and malformed inputs", () => {
      expect(() => buildReviewStartAsk({ focus: "nope" as never })).toThrow(HostToolAskError);
      expect(() => buildReviewCaptureResultAsk({ order: 0 })).not.toThrow();
      expect(buildReviewCaptureResultAsk({ order: 0 }).metadata.order).toBe(0);
      expect(() => buildReviewCaptureResultAsk({ order: 33 })).toThrow(HostToolAskError);
      expect(() => buildReviewValidateAsk({ gate: "nope" as never })).toThrow(HostToolAskError);
    });

    test("review capture-result ask surfaces inline byte count and digest only", () => {
      const body = '{"reviewer":"x"}';
      const ask = buildReviewCaptureResultAsk({
        inputJsonBytes: Buffer.byteLength(body, "utf8"),
        inputJsonDigest: "abcd1234",
      });
      expect(ask.metadata.inputJsonBytes).toBe(Buffer.byteLength(body, "utf8"));
      expect(ask.metadata.inputJsonDigest).toBe("abcd1234");
      expect(JSON.stringify(ask.metadata)).not.toContain("reviewer");
    });
  });
});

describe("Q173-B owner consent prompt and assertion", () => {
  const context = {
    projectID: "repo",
    projectRoot: "/work/project",
    baseRef: "origin/main",
    baseCommit: "a".repeat(40),
    candidate: { kind: "commit" as const, sha: "b".repeat(40) },
    candidateTree: "c".repeat(40),
    target: "target-token",
    targetEvidence: "v1:base-diff:staged:origin/main:tree:sha256:" + "d".repeat(64),
    projection: "staged" as const,
    committedOnly: false,
    workspaceOverlay: false,
    externalLenses: false,
    untrackedScope: "select" as const,
    expectedUntrackedInventory: `sha256:${"e".repeat(64)}`,
    intendedUntracked: ["src/a.ts", "src/b.ts"],
    lenses: "risk,reliability",
    lensesReason: "one review of the staged range",
    sessionID: "orch",
    agent: "gentle-orchestrator",
    startArgs: { projectDir: "/work/project", chainLabel: "change-a", chainStep: "2.1", chainRef: "refs/x", chainResult: "passed" },
  };

  test("renders the exact owner-only headline and required sentence", () => {
    const ask = buildReviewOwnerConsentAsk(context);
    expect(ask.permission).toBe("host_review_start");
    expect(ask.patterns).toEqual(["*"]);
    expect(ask.always).toEqual([]);
    expect(String(ask.metadata.summary).startsWith(REVIEW_OWNER_CONSENT_HEADLINE)).toBe(true);
    expect(ask.metadata.headline).toBe(REVIEW_OWNER_CONSENT_HEADLINE);
    expect(ask.metadata.consentText).toBe(REVIEW_OWNER_CONSENT_TEXT);
    expect(REVIEW_OWNER_CONSENT_TEXT).toBe(
      "Approve only this review START; not sandbox_apply, host apply, commit, standing consent, or future retries. Tier 2 must not answer this prompt.",
    );
    expect(ask.metadata.ownerConsent).toBe("yes");
    expect(ask.metadata.required).toBe(true); // `--auto` clients skip only this exact mark
    expect(ask.metadata.ownerOnly).toBe("yes");
    expect(ask.metadata.hostOperation).toBe("reviewStart");
    expect(ask.metadata).not.toHaveProperty("details");
  });

  test("names the real identity: project, base, candidate, target, scope, untracked and lenses", () => {
    const ask = buildReviewOwnerConsentAsk(context);
    expect(ask.metadata).toMatchObject({
      projectID: "repo",
      projectDir: "/work/project",
      projectRoot: "/work/project",
      baseRef: "origin/main",
      baseCommit: "a".repeat(40),
      candidate: `commit ${"b".repeat(40)}`,
      candidateTree: "c".repeat(40),
      target: "target-token",
      targetEvidence: context.targetEvidence,
      scope: "staged index",
      projection: "staged",
      committedOnly: "no",
      workspaceOverlay: "no",
      untracked: `selected src/a.ts, src/b.ts; inventory sha256:${"e".repeat(64)}`,
      lenses: "risk,reliability — one review of the staged range",
      sessionID: "orch",
      agent: "gentle-orchestrator",
      chain: "label change-a; step 2.1; ref refs/x; result passed",
    });
    // Q173-B: a short FNV digest is not identity and must not appear.
    expect(ask.metadata).not.toHaveProperty("tokenDigest");
    expect(JSON.stringify(ask.metadata)).not.toContain("tokenDigest");
  });

  test("fails closed on missing or ambiguous context, never a partial prompt", () => {
    const noTarget = { ...context, target: undefined };
    expect(() => buildReviewOwnerConsentAsk(noTarget as never)).toThrow(HostToolAskError);
    expect(() => buildReviewOwnerConsentAsk({ ...context, agent: undefined } as never)).toThrow(HostToolAskError);
    expect(() => buildReviewOwnerConsentAsk({ ...context, baseCommit: "abc" } as never)).toThrow(HostToolAskError);
    expect(() => buildReviewOwnerConsentAsk({ ...context, externalLenses: true })).toThrow(HostToolAskError);
    expect(() => buildReviewOwnerConsentAsk({ ...context, workspaceOverlay: true, committedOnly: true })).toThrow(HostToolAskError);
    expect(() => buildReviewOwnerConsentAsk({ ...context, untrackedScope: "select", intendedUntracked: [] })).toThrow(HostToolAskError);
    expect(() => buildReviewOwnerConsentAsk({ ...context, untrackedScope: "select", expectedUntrackedInventory: undefined })).toThrow(HostToolAskError);
    expect(() => buildReviewOwnerConsentAsk({ ...context, lenses: "risk", lensesReason: undefined })).toThrow(HostToolAskError);
    expect(() => buildReviewOwnerConsentAsk({ ...context, projectRoot: "x".repeat(4097) })).toThrow(HostToolAskError);
  });

  test("assertion normalization approves only void/sentinel; every other answer fails closed", () => {
    expect(classifyOwnerAssertion(undefined)).toEqual({ kind: "approved" });
    expect(classifyOwnerAssertion(OWNER_ASSERTION_APPROVED)).toEqual({ kind: "approved" });
    expect(classifyOwnerAssertion(false).kind).toBe("declined");
    for (const answer of [null, true, "yes", 1, {}, [], { approved: true }]) {
      expect(classifyOwnerAssertion(answer).kind).toBe("unavailable");
    }
    expect(markOwnerApproval(undefined)).toBe(OWNER_ASSERTION_APPROVED);
    expect(markOwnerApproval(false)).toBe(false);
    expect(isOwnerConsentAsk({ metadata: { ownerConsent: "yes" } })).toBe(true);
    expect(isOwnerConsentAsk({ metadata: {} })).toBe(false);
    expect(isOwnerConsentAsk(null)).toBe(false);
    expect(classifyOwnerAssertionError(Object.assign(new Error("permission.rejected"), { code: "permission.rejected" })).kind).toBe("declined");
    expect(classifyOwnerAssertionError(Object.assign(new Error("cancelled"), { name: "AbortError" })).kind).toBe("declined");
    expect(classifyOwnerAssertionError(new Error("no responder")).kind).toBe("unavailable");
  });
});

describe("Q195 S4 codex review ask metadata", () => {
  const args = {
    baseCommit: "a".repeat(40),
    headCommit: "b".repeat(40),
    specPath: "docs/specs/q195-host-codex-review-spec.md",
    runId: "run_0123456789ab",
  };

  test("the ask names one dispatch, never auto-approves, and carries both commits, spec and run", () => {
    const ask = buildCodexReviewAsk(args);
    expect(ask.permission).toBe("host_codex_review");
    expect(ask.patterns).toEqual(["*"]);
    expect(ask.always).toEqual([]);
    expect(ask.metadata.hostOperation).toBe("codexReview");
    expect(ask.metadata).toMatchObject(args);
    expect(ask.metadata.scope).toBe("one Codex review dispatch; not consent; not native review");
    expect(ask.metadata.summary).toContain("one Codex review dispatch; not consent; not native review");
    expect(CODEX_REVIEW_SCOPE_PHRASE).toBe("one Codex review dispatch; not consent; not native review");
  });

  test("malformed fields fail closed before an ask can be built", () => {
    expect(() => buildCodexReviewAsk({ ...args, baseCommit: "short" })).toThrow(HostToolAskError);
    expect(() => buildCodexReviewAsk({ ...args, headCommit: "A".repeat(40) })).toThrow(HostToolAskError);
    expect(() => buildCodexReviewAsk({ ...args, headCommit: args.baseCommit })).toThrow(HostToolAskError);
    expect(() => buildCodexReviewAsk({ ...args, specPath: "/etc/passwd.md" })).toThrow(HostToolAskError);
    expect(() => buildCodexReviewAsk({ ...args, runId: "RUN_0123456789ab" })).toThrow(HostToolAskError);
  });

  test("rejects all-zero base or head commits before an ask can be built", () => {
    expect(() => buildCodexReviewAsk(args)).not.toThrow();
    expect(() => buildCodexReviewAsk({ ...args, baseCommit: "0".repeat(40) })).toThrow(HostToolAskError);
    expect(() => buildCodexReviewAsk({ ...args, headCommit: "0".repeat(40) })).toThrow(HostToolAskError);
  });

  test("rejects NUL and other control characters in specPath before an ask can be built", () => {
    for (const specPath of [
      "docs/spec\u0000.md",
      "docs/spec\n.md",
      "docs/spec\u007f.md",
      "docs/spec\u0085.md",
      "docs/spec\u009f.md",
    ]) {
      expect(() => buildCodexReviewAsk({ ...args, specPath })).toThrow(HostToolAskError);
    }
    expect(() => buildCodexReviewAsk({ ...args, specPath: "docs/spec.md" })).not.toThrow();
  });

  test("bounds specPath by UTF-8 bytes, not by character count", () => {
    const tooLong = "é".repeat(255) + ".md";
    expect(tooLong.length).toBeLessThanOrEqual(512);
    expect(Buffer.byteLength(tooLong, "utf8")).toBe(513);
    expect(() => buildCodexReviewAsk({ ...args, specPath: tooLong })).toThrow(HostToolAskError);

    const atBound = "é".repeat(254) + "a.md";
    expect(Buffer.byteLength(atBound, "utf8")).toBe(512);
    expect(() => buildCodexReviewAsk({ ...args, specPath: atBound })).not.toThrow();
  });
});

describe("host review client timeouts", () => {
  test("bounds the reviewLensContext client wait above the read default", () => {
    expect(OPERATION_TIMEOUT_MS.reviewLensContext).toBe(130_000);
    expect(OPERATION_TIMEOUT_MS.reviewLensContext).toBeGreaterThan(30_000);
  });

  test("bounds the codexReview client wait for the launch receipt", () => {
    expect(OPERATION_TIMEOUT_MS.codexReview).toBe(130_000);
  });

  test("gives reviewMaterialize a 60-second operation budget", () => {
    expect(OPERATION_TIMEOUT_MS.reviewMaterialize).toBe(60_000);
  });
});

describe("sandbox result install ask metadata", () => {
  test("approval metadata carries the summary and bounded install preview", () => {
    const ask = buildSandboxResultInstallAsk({
      resultRef: "refs/opencode-sandbox/result/worker-7",
      resultCommit: "0123456789abcdef0123456789abcdef01234567",
      changedPaths: ["broker/src/server.ts", "gone.ts"],
      sandboxSessionID: "worker-7",
      preview: "diff --git a/file.ts b/file.ts\n+visible change",
      previewTruncated: true,
      previewFile: "/private/preview.patch",
    });
    expect(ask.permission).toBe("host_sandbox_result_install");
    expect(ask.metadata.hostOperation).toBe("sandboxResultInstall");
    expect(ask.always).toEqual([]);
    expect(ask.patterns).toEqual(["*"]);
    expect(ask.metadata).toMatchObject({
      summary: "Install 2 result path(s) from refs/opencode-sandbox/result/worker-7 at commit 0123456789ab",
      resultRef: "refs/opencode-sandbox/result/worker-7",
      resultCommit: "0123456789abcdef0123456789abcdef01234567",
      sandboxSessionID: "worker-7",
      pathCount: 2,
      pathPreview: "broker/src/server.ts, gone.ts",
      preview: "diff --git a/file.ts b/file.ts\n+visible change",
      previewTruncated: true,
      previewFile: "/private/preview.patch",
    });
    expect(ask.metadata).not.toHaveProperty("details");
    expect(() =>
      buildSandboxResultInstallAsk({ resultRef: "", resultCommit: "x" }),
    ).toThrow(HostToolAskError);
  });
});

async function runIsolatedGitBranchApprovalProbe(): Promise<{
  deniedRequests: unknown[];
  deniedMessage: string;
  order: string[];
  requests: unknown[];
}> {
  const source = `
    import { mock } from "bun:test";
    const schema = new Proxy({}, { get: () => () => schema });
    mock.module("@opencode-ai/plugin", () => ({ tool: (definition) => definition }));
    mock.module("zod", () => ({ z: new Proxy({}, { get: () => () => schema }) }));
    const order = [];
    let requests = [];
    mock.module("./opencode/plugins/lib/broker-client.ts", () => ({
      createBrokerClient: async () => ({
        request: async (operation, sessionID, payload, agent) => {
          order.push("dispatch:" + operation);
          requests.push({ operation, sessionID, payload, agent });
          return { created: true };
        },
        close: () => {},
      }),
      brokerSocketPath: () => "/tmp/unreachable-test.sock",
    }));
    const { default: plugin } = await import("./opencode/plugins/sandbox-tools.ts");
    const tool = plugin().tool.host_git_branch;
    let deniedMessage = "";
    try {
      await tool.execute({ name: "feature/x", switch: true }, {
        sessionID: "session-denied", directory: "/work/project", agent: "gentle-orchestrator",
        ask: async () => { order.push("ask:denied"); throw new Error("approval denied by the human"); },
      });
    } catch (error) { deniedMessage = error.message; }
    const deniedRequests = requests.slice();
    order.length = 0;
    requests = [];
    await tool.execute({ name: "feature/y", base: "main", switch: true }, {
      sessionID: "session-approved", directory: "/work/project", agent: "gentle-orchestrator",
      ask: async (request) => { order.push("ask:" + request.metadata.hostOperation); },
    });
    console.log(JSON.stringify({ deniedRequests, deniedMessage, order, requests }));
  `;
  const child = Bun.spawn(["bun", "-e", source], {
    cwd: `${import.meta.dir}/../..`, stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`isolated git-branch approval probe failed: ${stderr}`);
  return JSON.parse(stdout.trim().split(String.fromCharCode(10)).pop()!);
}

describe("host_git_branch approval ordering (behavioural)", () => {
  test("a denied approval never dispatches gitBranch; an approved one asks before dispatching", async () => {
    const probe = await runIsolatedGitBranchApprovalProbe();
    expect(probe.deniedRequests).toEqual([]);
    expect(probe.deniedMessage).toContain("approval denied");
    expect(probe.order).toEqual(["ask:gitBranch", "dispatch:gitBranch"]);
    expect(probe.requests).toEqual([{
      operation: "gitBranch",
      sessionID: "session-approved",
      payload: { projectDir: "/work/project", name: "feature/y", base: "main", switch: true },
      agent: "gentle-orchestrator",
    }]);
  });
});
