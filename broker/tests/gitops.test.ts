/**
 * Git snapshot / result boundary unit tests (SYSTEM_PROMPT.md §17-§20, S16).
 *
 * Gate 1 scope: only the PURE parts are exercised — ref naming, plan argv
 * construction (no shell strings), raw-diff classification, protected-path
 * rejection (S7/S17), symlink/submodule rejection, and the divergence
 * comparison. Nothing here touches a real repository's git state.
 */
import { describe, expect, test } from "bun:test";
import { ValidationError } from "../src/validation.ts";
import {
  BASELINE_REF_PREFIX,
  RESULT_REF_PREFIX,
  baselineRef,
  resultRef,
  buildSnapshotPlan,
  buildResultImportPlan,
  buildDiffArgv,
  buildApplyArgv,
  buildCheckArgv,
  classifyRawDiff,
  checkProtectedPaths,
  buildGitCommitArgv,
  buildGitPushArgv,
  buildGitBranchArgv,
  buildGitWorktreeArgv,
  buildGitHeadArgv,
  buildGhIssueCreateArgv,
  capAndRedact,
  GIT_OUTPUT_MAX_BYTES,
  globMatch,
  computeDivergence,
  exemptUntrackedOutsideDelta,
  parseNulDelimitedPaths,
  parseLsTreeLines,
  parseLsFilesLines,
  patchPathFor,
  bundlePathFor,
} from "../src/gitops.ts";
import { DEFAULT_PROTECTED_PATHS, DEFAULT_PROTECTED_SECURITY_FILES } from "../src/config.ts";

describe("ref naming (§17-§18)", () => {
  test("baseline and result refs live in the sandbox namespace", () => {
    expect(baselineRef("sess123")).toBe(`${BASELINE_REF_PREFIX}/sess123`);
    expect(resultRef("sess123")).toBe(`${RESULT_REF_PREFIX}/sess123`);
  });

  test("rejects unsafe session IDs as ref components", () => {
    for (const bad of ["a/b", "a..b", "a b", "@{x}", "-x", "a~b", "a^b", "a:b", "-"]) {
      expect(() => baselineRef(bad)).toThrow(ValidationError);
      expect(() => resultRef(bad)).toThrow(ValidationError);
    }
  });
});

describe("snapshot plan (§17) — never touches the user's index/branch", () => {
  const plan = buildSnapshotPlan("/repo/.git", "/tmp/index", "sess123", "opencode-sandbox <sandbox@local>");

  test("uses a temporary GIT_INDEX_FILE", () => {
    expect(plan.env.GIT_INDEX_FILE).toBe("/tmp/index");
    expect(plan.env.GIT_DIR).toBe("/repo/.git");
  });

  test("every step is an argv vector with no shell strings", () => {
    for (const step of plan.argvSteps) {
      expect(Array.isArray(step)).toBe(true);
      for (const token of step) {
        expect(token.includes(";") || token.includes("&&") || token.includes("|")).toBe(false);
      }
    }
  });

  test("stages with `git add -A` into the temp index and commit-tree with HEAD parent", () => {
    const add = plan.argvSteps[0];
    expect(add).toEqual(["git", "add", "-A", "--"]);
    const commitTree = plan.argvSteps[2];
    expect(commitTree[0]).toBe("git");
    expect(commitTree[1]).toBe("commit-tree");
    expect(commitTree).toContain("-p");
    expect(commitTree).toContain("HEAD");
  });

  test("publishes under refs/opencode-sandbox/baseline and bundles it", () => {
    const update = plan.argvSteps[3];
    expect(update[0]).toBe("git");
    expect(update[1]).toBe("update-ref");
    expect(update[2]).toBe(`${BASELINE_REF_PREFIX}/sess123`);
    const bundle = plan.argvSteps[4];
    expect(bundle[1]).toBe("bundle");
    expect(bundle[2]).toBe("create");
  });

  test("result import verifies and fetches only into the sandbox namespace", () => {
    const imp = buildResultImportPlan("/repo/.git", "/tmp/r.bundle", "sess123");
    expect(imp.argvSteps[0]).toEqual(["git", "bundle", "verify", "/tmp/r.bundle"]);
    const fetch = imp.argvSteps[1];
    expect(fetch[1]).toBe("fetch");
    expect(fetch).toEqual([
      "git",
      "fetch",
      "--no-tags",
      "/tmp/r.bundle",
      `+${RESULT_REF_PREFIX}/sess123:${RESULT_REF_PREFIX}/sess123`,
    ]);
    // The user's branch must never appear in the plan.
    const all = imp.argvSteps.flat().join(" ");
    expect(all).not.toMatch(/\s(master|main|HEAD:)\b/);
  });

  test("apply plan is working-tree only (git apply, no index/branch ops)", () => {
    const applySteps = buildApplyArgv(`${BASELINE_REF_PREFIX}/sess123`, `${RESULT_REF_PREFIX}/sess123`, "/tmp/p.patch");
    const flat = applySteps.flat();
    expect(flat).toContain("apply");
    expect(flat).toContain("--check");
    expect(flat.join(" ")).not.toMatch(/\b(checkout|reset|merge|stash|branch)\b/);
    expect(buildCheckArgv("/tmp/p.patch")).toEqual(["git", "apply", "--check", "--whitespace=nowarn", "/tmp/p.patch"]);
    expect(() => buildCheckArgv("a\u0000b")).toThrow(ValidationError);
  });

  test("state-dir artifact paths are session-scoped", () => {
    expect(patchPathFor("/state", "s1")).toBe("/state/patches/s1.patch");
    expect(bundlePathFor("/state", "s1")).toBe("/state/bundles/s1.bundle");
  });

  test("diff path discovery is NUL-safe and disables rename detection", () => {
    expect(buildDiffArgv(`${BASELINE_REF_PREFIX}/sess123`, `${RESULT_REF_PREFIX}/sess123`)).toContainEqual([
      "git",
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      `${BASELINE_REF_PREFIX}/sess123`,
      `${RESULT_REF_PREFIX}/sess123`,
      "--",
      ".",
    ]);
  });
});

describe("raw diff classification (§19.2-5)", () => {
  test("classifies added/modified/deleted", () => {
    const changes = classifyRawDiff([
      ":000000 100644 0000000000000000000000000000000000000000 3f2c1e8a8a A\tnewfile.ts",
      ":100644 100644 1111111111111111111111111111111111111111 222222222222 M\tmod.ts",
      ":100644 000000 3333333333333333333333333333333333333333 000000000000 D\tgone.ts",
    ]);
    expect(changes.map((c) => c.path)).toEqual(["newfile.ts", "mod.ts", "gone.ts"]);
    expect(changes[0]?.kind).toBe("added");
    expect(changes[1]?.kind).toBe("modified");
    expect(changes[2]?.kind).toBe("deleted");
  });

  test("flags symlink and submodule changes for rejection", () => {
    const changes = classifyRawDiff([
      ":000000 120000 0000000000000000000000000000000000000000 111111111111 A\tlink",
      ":000000 160000 0000000000000000000000000000000000000000 222222222222 A\tsub",
    ]);
    expect(changes[0]?.kind).toBe("symlink");
    expect(changes[1]?.kind).toBe("submodule");
  });
});

describe("protected paths (S7/S17, §19.3)", () => {
  test("rejects S7 credential paths", () => {
    const rejected = checkProtectedPaths(
      ["src/app.ts", ".ssh/id_rsa", ".local/share/opencode/auth.json", "aws/credentials"],
      DEFAULT_PROTECTED_PATHS,
    );
    expect(rejected).toEqual([".ssh/id_rsa", ".local/share/opencode/auth.json"]);
  });

  test("rejects S17 security components", () => {
    const rejected = checkProtectedPaths(
      ["broker/src/server.ts", "nono/profile/opencode-secure.json", "src/main.ts", "docs/readme.md"],
      DEFAULT_PROTECTED_SECURITY_FILES,
    );
    expect(rejected).toEqual([
      "broker/src/server.ts",
      "nono/profile/opencode-secure.json",
    ]);
  });

  test("glob matching: ** crosses directories, * does not", () => {
    expect(globMatch("**/.ssh/**", "a/b/.ssh/x")).toBe(true);
    expect(globMatch("**/.ssh/**", ".ssh/id_rsa")).toBe(true);
    expect(globMatch("**/*.key", "certs/private.key")).toBe(true);
    expect(globMatch("broker/src/**", "broker/src/server.ts")).toBe(true);
    expect(globMatch("broker/src/**", "broker/other.ts")).toBe(false);
    expect(globMatch("**/.env*", ".env.local")).toBe(true);
    // A line break is a legal character in a file name.
    expect(globMatch("**/*.key", "certs/a\nb.key")).toBe(true);
    expect(globMatch("broker/src/**", "broker/src/a\nb.ts")).toBe(true);
  });
});

describe("host git commit argv (§31) — ref-scoped, never sweeps", () => {
  const paths = ["broker/src/a.ts", "opencode/plugins/b.ts"];

  test("stages and commits ONLY the given paths with explicit `-- <paths>`", () => {
    const steps = buildGitCommitArgv({ paths, message: "fix: scoped" });
    expect(steps).toEqual([
      ["git", "add", "--", ...paths],
      [
        "git",
        "-c",
        "user.name=opencode-sandbox",
        "-c",
        "user.email=sandbox@local",
        "commit",
        "-m",
        "fix: scoped",
        "--",
        ...paths,
      ],
    ]);
    const flat = steps.flat();
    expect(steps[1]!.filter((t) => t === "-m")).toHaveLength(1);
    expect(flat).not.toContain("-A");
    expect(flat).not.toContain("-a");
  });

  test("leaves a deleted path out of the commit when a present path is below it (item 90)", () => {
    const steps = buildGitCommitArgv({
      paths: ["a", "a/b/c.ts", "d", "d.ts", "gone"],
      deleted: ["a", "d", "gone"],
      message: "m",
    });
    expect(steps[0]).toEqual(["git", "add", "--", "a/b/c.ts", "d.ts"]);
    expect(steps[1]!.slice(steps[1]!.indexOf("--") + 1)).toEqual(["a/b/c.ts", "d", "d.ts", "gone"]);
  });

  test("rejects an empty path set (empty B→C result)", () => {
    expect(() => buildGitCommitArgv({ paths: [], message: "m" })).toThrow(ValidationError);
  });

  test("rejects unsafe paths (absolute/traversal/magic/flag-like)", () => {
    const bad = [["/etc/passwd"], ["../x"], ["a/../../b"], ["--all"], [":(glob)*"], ["a\\b"]];
    for (const entry of bad) {
      expect(() => buildGitCommitArgv({ paths: entry, message: "m" })).toThrow(ValidationError);
    }
  });

  test("message is bounded, flag-safe, control-free", () => {
    expect(() => buildGitCommitArgv({ paths, message: "" })).toThrow(ValidationError);
    expect(() => buildGitCommitArgv({ paths, message: "-x" })).toThrow(ValidationError);
    expect(() => buildGitCommitArgv({ paths, message: "a\nb" })).not.toThrow();
    expect(() => buildGitCommitArgv({ paths, message: "x".repeat(4097) })).toThrow(ValidationError);
  });
});

describe("host git push argv (§31) — guarded", () => {
  const base = {
    branch: "feature/x",
    upstream: "origin/feature/x",
    ahead: 2,
    remote: "origin",
    setUpstream: false,
    allowProtectedBranch: false,
  };

  test("emits only `git push <remote> <branch>`", () => {
    expect(buildGitPushArgv(base)).toEqual(["git", "push", "origin", "feature/x"]);
  });

  test("adds --set-upstream only when requested", () => {
    expect(buildGitPushArgv({ ...base, setUpstream: true })).toEqual([
      "git",
      "push",
      "--set-upstream",
      "origin",
      "feature/x",
    ]);
  });

  test("refuses detached HEAD", () => {
    expect(() => buildGitPushArgv({ ...base, branch: null })).toThrow(ValidationError);
  });

  test("refuses a missing upstream without setUpstream, allows it with", () => {
    expect(() => buildGitPushArgv({ ...base, upstream: null })).toThrow(ValidationError);
    expect(buildGitPushArgv({ ...base, upstream: null, setUpstream: true })).toEqual([
      "git",
      "push",
      "--set-upstream",
      "origin",
      "feature/x",
    ]);
  });

  test("refuses direct main/master without allowProtectedBranch", () => {
    for (const branch of ["main", "master"]) {
      expect(() => buildGitPushArgv({ ...base, branch })).toThrow(ValidationError);
      expect(buildGitPushArgv({ ...base, branch, allowProtectedBranch: true })).toEqual([
        "git",
        "push",
        "origin",
        branch,
      ]);
    }
  });

  test("refuses force/force-with-lease/delete/+refspec shapes", () => {
    for (const remote of ["--force", "+origin", ":origin", "origin:main"]) {
      expect(() => buildGitPushArgv({ ...base, remote })).toThrow(ValidationError);
    }
    for (const branch of ["--force-with-lease", "--delete", "+main", ":main", "a..b"]) {
      expect(() => buildGitPushArgv({ ...base, branch })).toThrow(ValidationError);
    }
  });
});

describe("host git branch argv (§31) — create-only, fixed argv", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";

  test("emits exactly `git branch <name> <sha>` by default", () => {
    expect(buildGitBranchArgv({ name: "feature/x", base: sha, switchBranch: false })).toEqual([
      "git",
      "branch",
      "feature/x",
      sha,
    ]);
  });

  test("emits exactly `git switch -c <name> <sha>` when switching", () => {
    expect(buildGitBranchArgv({ name: "feature/x", base: sha, switchBranch: true })).toEqual([
      "git",
      "switch",
      "-c",
      "feature/x",
      sha,
    ]);
  });

  test("positive control: a fresh branch name still builds a create argv", () => {
    const argv = buildGitBranchArgv({ name: "feature/fresh", base: sha, switchBranch: false });
    expect(argv).toEqual(["git", "branch", "feature/fresh", sha]);
    expect(argv).toContain("feature/fresh");
  });

  test("rejects empty/flag-shaped/traversal names and flag-shaped bases", () => {
    for (const name of ["", "-x", "--force", "a..b", "-f"]) {
      expect(() => buildGitBranchArgv({ name, base: sha, switchBranch: false })).toThrow(
        ValidationError,
      );
    }
    for (const base of ["", "-x", "--force", "a..b"]) {
      expect(() =>
        buildGitBranchArgv({ name: "feature/x", base, switchBranch: false }),
      ).toThrow(ValidationError);
    }
  });

  test("rejects whitespace, control-character and refspec branch names", () => {
    for (const name of [
      "feature x",
      `feature${String.fromCharCode(9)}x`,
      `a${String.fromCharCode(1)}b`,
      "feature:main",
      "+main",
      "feature~1",
      "feature^",
      "feature?",
      "feature*",
      "feature[",
      "@{upstream}",
    ]) {
      expect(() => buildGitBranchArgv({ name, base: sha, switchBranch: false })).toThrow(ValidationError);
      expect(() => buildGitBranchArgv({ name, base: sha, switchBranch: true })).toThrow(ValidationError);
    }
  });

  test("no argv element is a shell metacharacter or a force flag", () => {
    for (const switchBranch of [false, true]) {
      const argv = buildGitBranchArgv({ name: "feature/x", base: sha, switchBranch });
      for (const element of argv) {
        expect(element).not.toMatch(/[;&|<>$`'"\\\n\r]/);
        expect(element).not.toBe("-f");
        expect(element).not.toBe("--force");
      }
    }
  });
});

describe("host git worktree argv — fixed creation vector", () => {
  test("emits the exact branch, target and resolved SHA vector", () => {
    expect(buildGitWorktreeArgv({ branch: "feature/new", target: "/tmp/root/project/new", sha: "0123456789abcdef0123456789abcdef01234567" })).toEqual([
      "git", "worktree", "add", "-b", "feature/new", "/tmp/root/project/new", "0123456789abcdef0123456789abcdef01234567",
    ]);
  });
});

describe("host git HEAD argv — fixed read-only vectors", () => {
  test("returns exactly the fixed HEAD reads with no caller-controlled token", () => {
    const argv = buildGitHeadArgv();
    expect(argv).toEqual({
      branch: ["git", "symbolic-ref", "--short", "-q", "HEAD"],
      head: ["git", "rev-parse", "--verify", "HEAD"],
    });
    expect(Object.values(argv).flat()).not.toContain("revision");
  });
});

describe("host gh issue argv (§31) — fixed argv and caps", () => {
  test("emits exactly `gh issue create --repo --title --body`", () => {
    expect(
      buildGhIssueCreateArgv({ repo: "owner/repo", title: "Bug", body: "line1\nline2" }),
    ).toEqual([
      "gh",
      "issue",
      "create",
      "--repo",
      "owner/repo",
      "--title",
      "Bug",
      "--body",
      "line1\nline2",
    ]);
  });

  test("rejects malformed or oversized values", () => {
    expect(() => buildGhIssueCreateArgv({ repo: "noslash", title: "t", body: "b" })).toThrow(ValidationError);
    expect(() => buildGhIssueCreateArgv({ repo: "-x/y", title: "t", body: "b" })).toThrow(ValidationError);
    expect(() => buildGhIssueCreateArgv({ repo: "o/r", title: "-t", body: "b" })).toThrow(ValidationError);
    expect(() => buildGhIssueCreateArgv({ repo: "o/r", title: "x".repeat(257), body: "b" })).toThrow(ValidationError);
    expect(() => buildGhIssueCreateArgv({ repo: "o/r", title: "t", body: "x".repeat(65537) })).toThrow(ValidationError);
    expect(() => buildGhIssueCreateArgv({ repo: "o/r", title: "t", body: "bad\u0000body" })).toThrow(ValidationError);
  });
});

describe("host git/gh output cap and redaction (§26)", () => {
  test("redacts secret-shaped data and caps at 512 KiB", () => {
    expect(capAndRedact("x token=abcdef123456")).toContain("token=REDACTED");
    const huge = "a".repeat(GIT_OUTPUT_MAX_BYTES + 10);
    expect(Buffer.byteLength(capAndRedact(huge), "utf8")).toBeLessThanOrEqual(GIT_OUTPUT_MAX_BYTES);
  });
});

describe("S16 divergence detection", () => {
  const baseline = new Map([
    ["src/a.ts", "aaa"],
    ["src/b.ts", "bbb"],
    ["README.md", "rrr"],
  ]);

  test("identical trees produce no divergence", () => {
    const current = new Map(baseline);
    expect(computeDivergence(baseline, current)).toEqual([]);
  });

  test("content change is detected", () => {
    const current = new Map(baseline);
    current.set("src/a.ts", "a2");
    expect(computeDivergence(baseline, current)).toEqual(["src/a.ts"]);
  });

  test("added/removed files are detected", () => {
    const current = new Map(baseline);
    current.delete("src/b.ts");
    current.set("NEW.md", "new");
    expect(computeDivergence(baseline, current)).toEqual(["NEW.md", "src/b.ts"]);
  });

  test("parses git ls-tree / ls-files output shapes", () => {
    const tree = parseLsTreeLines(["100644 blob aaa\tREADME.md", "100644 blob bbb\tsrc/a.ts"]);
    expect(tree.get("README.md")).toBe("100644 aaa");
    const files = parseLsFilesLines(["100644 bbb 0\tsrc/a.ts"]);
    expect(files.get("src/a.ts")).toBe("100644 bbb");
  });
});

test("S16: a changed executable permission with the same content is a divergence", () => {
  const tree = parseLsTreeLines(["100644 blob aaa\trun.sh", "100644 blob bbb\tb.ts"]);
  const files = parseLsFilesLines(["100755 aaa 0\trun.sh", "100644 bbb 0\tb.ts"]);
  expect(computeDivergence(tree, files)).toEqual(["run.sh"]);
});

describe("S16 untracked exemption (Q163)", () => {
  const baseline = new Map([
    ["src/a.ts", "aaa"],
    ["src/b.ts", "bbb"],
  ]);
  /** The listing shape `git ls-files -o --exclude-standard -z` produces. */
  const listing = (output: string) => parseNulDelimitedPaths(output);

  test("an untracked, non-ignored file outside the delta is not divergence", () => {
    const current = new Map(baseline);
    current.set("AGENTS.md", "untracked");
    const diverged = computeDivergence(baseline, current);
    // Positive control: without the exemption the file IS reported.
    expect(diverged).toEqual(["AGENTS.md"]);
    expect(
      exemptUntrackedOutsideDelta(diverged, {
        baseline: new Set(baseline.keys()),
        untracked: new Set(["AGENTS.md"]),
        delta: new Set(["src/a.ts"]),
      }),
    ).toEqual([]);
  });

  test("a path tracked at the baseline but absent from the real index is divergence, never exempt", () => {
    // `git rm --cached f.txt` plus a worktree edit: the path is in the baseline
    // tree (tracked), the snapshot index reports a diverged OID, and the real
    // index no longer holds it, so `ls-files -o` lists it as untracked. Baseline
    // presence is what makes it a TRACKED change: the exemption must not reach it.
    const base = new Map([...baseline, ["f.txt", "aaa"]]);
    const current = new Map(base);
    current.set("f.txt", "edited after rm --cached");
    const diverged = computeDivergence(base, current);
    expect(diverged).toEqual(["f.txt"]);
    expect(
      exemptUntrackedOutsideDelta(diverged, {
        baseline: new Set(base.keys()),
        untracked: new Set(["f.txt"]),
        delta: new Set([]),
      }),
    ).toEqual(["f.txt"]);
  });

  test("an untracked file INSIDE the delta is still divergence", () => {
    const current = new Map(baseline);
    current.set("notes.md", "untracked at a delta path");
    const scope = { baseline: new Set(baseline.keys()), untracked: new Set(["notes.md"]), delta: new Set(["notes.md"]) };
    expect(exemptUntrackedOutsideDelta(computeDivergence(baseline, current), scope)).toEqual(["notes.md"]);
  });

  test("tracked modifications, deletions and index additions are all reported through the composition", () => {
    const current = new Map(baseline);
    current.set("src/a.ts", "edited"); // tracked, modified
    current.delete("src/b.ts"); // tracked, deleted
    // `git rm --cached` + an edit: present in the snapshot index, absent from
    // the baseline, and NOT untracked (it is in the real index), so the
    // listing below does not contain it.
    current.set("removed-from-index.ts", "bytes");
    const diverged = computeDivergence(baseline, current);
    expect(diverged).toEqual(["removed-from-index.ts", "src/a.ts", "src/b.ts"]);
    expect(
      exemptUntrackedOutsideDelta(diverged, {
        baseline: new Set(baseline.keys()),
        untracked: new Set(["a-scratch-file.md"]),
        delta: new Set([]),
      }),
    ).toEqual(["removed-from-index.ts", "src/a.ts", "src/b.ts"]);
  });

  test("an empty listing is a complete empty set, so nothing is exempted", () => {
    const parsed = listing("");
    expect(parsed).toEqual({ paths: [], complete: true });
    const current = new Map(baseline);
    current.set("scratch.md", "untracked");
    // No `-o` entry names the file: it is exempted by nothing (fail closed).
    expect(
      exemptUntrackedOutsideDelta(computeDivergence(baseline, current), {
        baseline: new Set(baseline.keys()),
        untracked: new Set(parsed.paths),
        delta: new Set([]),
      }),
    ).toEqual(["scratch.md"]);
  });

  test("refuses a missing or malformed scope instead of exempting", () => {
    expect(() =>
      exemptUntrackedOutsideDelta(["x.md"], undefined as never),
    ).toThrow(ValidationError);
    expect(() =>
      exemptUntrackedOutsideDelta(["x.md"], null as never),
    ).toThrow(ValidationError);
    expect(() =>
      exemptUntrackedOutsideDelta(["x.md"], { untracked: new Set(), delta: new Set() } as never),
    ).toThrow(ValidationError);
    expect(() =>
      exemptUntrackedOutsideDelta(["x.md"], { baseline: new Set(), untracked: new Set() } as never),
    ).toThrow(ValidationError);
    expect(() =>
      exemptUntrackedOutsideDelta(["x.md"], { baseline: new Set(), delta: new Set() } as never),
    ).toThrow(ValidationError);
    // Arrays are not Sets: a caller passing a path list must not be excused.
    expect(() =>
      exemptUntrackedOutsideDelta(["x.md"], { baseline: [], untracked: ["x.md"], delta: [] } as never),
    ).toThrow(ValidationError);
    // ...including a baseline given as an array while the other two are Sets.
    expect(() =>
      exemptUntrackedOutsideDelta(["x.md"], { baseline: ["x.md"], untracked: new Set(), delta: new Set() } as never),
    ).toThrow(ValidationError);
  });
});
