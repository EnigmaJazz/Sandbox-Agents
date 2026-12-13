/**
 * Q178 S4-3q — register-project commits the tracked registration files it wrote (owner decision 13/12/26).
 * Only those files are committed (`commit --only`); a file that was dirty before the registration, or other staged
 * work, is never included.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  acquireRegistrationLock,
  commitRegistration,
  dirtyRegistrationFiles,
  recordTrackedContent,
  reviewerInstallStep,
  REGISTRATION_TRACKED_FILES,
  shellQuote,
} from "../../scripts/register-project.ts";
import * as registration from "../../scripts/register-project.ts";

const git = (repo: string, ...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

describe("S4-3q register-project auto-commit", () => {
  let repo: string;
  beforeEach(() => {
    repo = mkdtempSync(join("/dev/shm", "s43q-"));
    git(repo, "init", "-q", "-b", "master");
    git(repo, "config", "user.name", "t");
    git(repo, "config", "user.email", "t@example.invalid");
    git(repo, "config", "commit.gpgsign", "false");
    for (const f of REGISTRATION_TRACKED_FILES) {
      mkdirSync(join(repo, f, ".."), { recursive: true });
      writeFileSync(join(repo, f), "v0\n");
    }
    writeFileSync(join(repo, "other.txt"), "o0\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "base");
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  test("commits exactly the changed registration files with the project names", () => {
    const pre = dirtyRegistrationFiles(repo);
    expect(pre).toEqual([]);
    writeFileSync(join(repo, "scripts/secure-launcher.conf"), "v1\n");
    writeFileSync(join(repo, "nono/profile/opencode-v2-secure.json"), "v1\n");
    writeFileSync(join(repo, "other.txt"), "o1\n");
    git(repo, "add", "other.txt"); // unrelated staged work must stay out of the commit
    const record = recordTrackedContent(repo);
    const out = commitRegistration(repo, pre, record, ["q73-review"]);
    expect(out).toStartWith("committed ");
    expect(git(repo, "log", "-1", "--format=%s")).toBe("chore(nono): register q73-review");
    expect(git(repo, "show", "--name-only", "--format=", "HEAD").split("\n").sort()).toEqual(
      ["nono/profile/opencode-v2-secure.json", "scripts/secure-launcher.conf"],
    );
    expect(git(repo, "status", "--porcelain")).toBe("M  other.txt");
  });

  test("does not commit when a registration file was already dirty before registration", () => {
    writeFileSync(join(repo, "scripts/secure-launcher.conf"), "owner edit\n");
    const pre = dirtyRegistrationFiles(repo);
    expect(pre).toEqual(["scripts/secure-launcher.conf"]);
    writeFileSync(join(repo, "nono/profile/opencode-secure.json"), "v1\n");
    const record = recordTrackedContent(repo);
    const head = git(repo, "rev-parse", "HEAD");
    expect(commitRegistration(repo, pre, record, ["p"])).toContain("not committed (already uncommitted before registration");
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
  });

  test("reports nothing to commit for an idempotent re-registration", () => {
    const head = git(repo, "rev-parse", "HEAD");
    const record = recordTrackedContent(repo);
    expect(commitRegistration(repo, [], record, ["p"])).toBe("nothing to commit");
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
  });

  test("refuses to commit when the pre-registration status was unknown", () => {
    writeFileSync(join(repo, "scripts/secure-launcher.conf"), "v1\n");
    const record = recordTrackedContent(repo);
    expect(commitRegistration(repo, null, record, ["p"])).toContain("not committed (git status failed before registration)");
  });

  test("refuses to commit a file changed by another writer after the record", () => {
    const pre = dirtyRegistrationFiles(repo);
    expect(pre).toEqual([]);
    writeFileSync(join(repo, "scripts/secure-launcher.conf"), "v1\n");
    const record = recordTrackedContent(repo);
    // A concurrent owner edit lands after the record but before the commit.
    writeFileSync(join(repo, "scripts/secure-launcher.conf"), "owner edit\n");
    const head = git(repo, "rev-parse", "HEAD");
    const out = commitRegistration(repo, pre, record, ["p"]);
    expect(out).toStartWith("not committed (changed by another writer during registration: ");
    expect(out).toContain("scripts/secure-launcher.conf");
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
  });

  test("does not commit an edit made after the write and before the commit", () => {
    const pre = dirtyRegistrationFiles(repo);
    expect(pre).toEqual([]);
    writeFileSync(join(repo, "scripts/secure-launcher.conf"), "recorded\n");
    const record = recordTrackedContent(repo);
    // The owner edits the file after the record but before the commit.
    writeFileSync(join(repo, "scripts/secure-launcher.conf"), "owner edit\n");
    const head = git(repo, "rev-parse", "HEAD");
    const out = commitRegistration(repo, pre, record, ["p"]);
    expect(out).toStartWith("not committed (changed by another writer during registration: ");
    expect(out).toContain("scripts/secure-launcher.conf");
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
  });

  test("the commit holds the recorded bytes even when the file changed after the check", () => {
    const path = "scripts/secure-launcher.conf";
    const recorded = "recorded A\n";
    const ownerEdit = "worker B\n";
    writeFileSync(join(repo, path), recorded);
    const record = recordTrackedContent(repo);
    // The byte on disk changes after the record; the blob must still be A.
    writeFileSync(join(repo, path), ownerEdit);
    const out = registration.commitRecordedWrites(repo, record, ["p"]);
    expect(out).toStartWith("committed ");
    expect(git(repo, "show", `HEAD:${path}`)).toBe("recorded A");
    expect(readFileSync(join(repo, path), "utf8")).toBe(ownerEdit);
    expect(git(repo, "status", "--porcelain")).toBe("M scripts/secure-launcher.conf");
  });

  test("the owner's index is unchanged for other paths", () => {
    const path = "scripts/secure-launcher.conf";
    writeFileSync(join(repo, path), "v1\n");
    writeFileSync(join(repo, "other.txt"), "o1\n");
    git(repo, "add", "other.txt"); // unrelated staged work must survive the commit
    const stagedBefore = git(repo, "ls-files", "--stage", "other.txt");
    const record = recordTrackedContent(repo);
    const out = commitRegistration(repo, [], record, ["p"]);
    expect(out).toStartWith("committed ");
    expect(git(repo, "ls-files", "--stage", "other.txt")).toBe(stagedBefore);
    expect(git(repo, "show", "HEAD:other.txt")).toBe("o0");
    expect(git(repo, "status", "--porcelain")).toBe("M  other.txt");
  });

  test("refuses to commit when a recorded file was restored to HEAD before the check", () => {
    const pre = dirtyRegistrationFiles(repo);
    expect(pre).toEqual([]);
    writeFileSync(join(repo, "scripts/secure-launcher.conf"), "v1\n");
    writeFileSync(join(repo, "nono/profile/opencode-secure.json"), "v1\n");
    const record = recordTrackedContent(repo);
    // The owner restores one recorded file to HEAD: it is no longer dirty, but it was written.
    execFileSync("git", ["-C", repo, "restore", "--source=HEAD", "--", "nono/profile/opencode-secure.json"]);
    const head = git(repo, "rev-parse", "HEAD");
    const out = commitRegistration(repo, pre, record, ["p"]);
    expect(out).toStartWith("not committed (changed by another writer during registration: ");
    expect(out).toContain("nono/profile/opencode-secure.json");
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
  });
});

describe("S4-3q r1 registration lock", () => {
  test("a second registration is refused while the first holds the lock, and release frees it", () => {
    const dir = mkdtempSync(join("/dev/shm", "s43q-lock-"));
    const lockPath = join(dir, "state", "register-project.lock");
    try {
      const first = acquireRegistrationLock(lockPath);
      expect(typeof first).toBe("function");
      expect(existsSync(lockPath)).toBe(true);
      const second = acquireRegistrationLock(lockPath);
      expect(typeof second).toBe("string");
      expect(second as string).toContain("another registration holds");
      (first as () => void)();
      (first as () => void)(); // idempotent
      expect(existsSync(lockPath)).toBe(false);
      const third = acquireRegistrationLock(lockPath);
      expect(typeof third).toBe("function");
      (third as () => void)();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("S4-3q r2 next-steps recovery command", () => {
  test("reviewer install step quotes the path and recovers from an installer failure", () => {
    const repoRoot = "/home/james/it's repo";
    const quoted = shellQuote(join(resolve(repoRoot), "scripts", "install-user-files-v2"));
    expect(quoted).toBe("'/home/james/it'\\''s repo/scripts/install-user-files-v2'");
    const step = reviewerInstallStep(repoRoot);
    expect(step).toContain(quoted);
    expect(step).toStartWith("systemctl --user stop secure-opencode-v2-reviewer.service; ");
    expect(step).not.toContain("&&");
    expect(step).toContain("|| echo");
  });

  test("the next-steps text states the reviewer stays stopped", () => {
    const repoRoot = "/home/james/it's repo";
    const step = reviewerInstallStep(repoRoot);
    expect(step).toStartWith("systemctl --user stop secure-opencode-v2-reviewer.service; ");
    expect(step).not.toContain("&&");
    expect(step).toContain(shellQuote(join(resolve(repoRoot), "scripts", "install-user-files-v2")));
    expect(step).toContain('|| echo "');
    expect(step).toContain("stale");
    expect(step).toContain("manifest");
    expect(step).toContain("secure-opencode-v2-reviewer.service stays stopped");
    expect(step).toContain("rerun");
    expect(step).toContain("start");
  });
});
