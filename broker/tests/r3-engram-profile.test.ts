import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * R3 U1 (OPEN-4, OPEN-11): read-only Engram behind the V2 nono profile.
 *
 * The grant must be `filesystem.allow` (read-write), not `filesystem.read` or
 * `filesystem.allow_file`: Engram takes `$dir/.instance-id.lock` before it
 * serves a read, so a read grant alone fails with "permission denied"
 * (odd/tasks/r3-engram-read/u1-brief.md; plan r4 U1).
 */
const ROOT = resolve(import.meta.dir, "../..");
const PROFILE_PATH = join(ROOT, "nono/profile/opencode-v2-secure.json");
const ENGRAM_ROOT = "/home/james/.engram";
/** The profile spells its grants with `$HOME`; `nono why` expands it from the environment. */
const TEST_HOME = "/home/james";

/** Read-only DENIED probes of paths the host already has; nothing here is created. */
const DENIED_TARGETS = [TEST_HOME, join(TEST_HOME, ".claude"), join(TEST_HOME, ".ssh"), join(TEST_HOME, ".engram-other")];

/**
 * A fixed temp root. `tmpdir()` follows `$TMPDIR`, which can point under the
 * live home, so this test never derives a path from it (AGENTS.md:8).
 */
const TMP_ROOT = "/tmp/r3-engram-";

const scratch = mkdtempSync(TMP_ROOT);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function occurrences(list: string[], value: string): number {
  return list.filter((entry) => entry === value).length;
}

describe("R3 U1 — the profile grants $HOME/.engram read-write and nothing else", () => {
  const profile = JSON.parse(readFileSync(PROFILE_PATH, "utf8")) as {
    filesystem: { allow: string[]; allow_file?: string[]; read: string[]; deny: string[] };
    network: { open_port: number[] };
  };

  test("is valid JSON and grants the engram root exactly once in filesystem.allow", () => {
    expect(Array.isArray(profile.filesystem.allow)).toBe(true);
    expect(occurrences(profile.filesystem.allow, ENGRAM_ROOT)).toBe(1);
  });

  test("does not rely on a read-only grant: not in filesystem.read and not in filesystem.allow_file", () => {
    // A read grant alone fails: Engram creates $dir/.instance-id.lock.
    expect(profile.filesystem.read).not.toContain(ENGRAM_ROOT);
    expect(profile.filesystem.allow_file ?? []).not.toContain(ENGRAM_ROOT);
  });

  test("does not open the Engram HTTP port 7437", () => {
    expect(profile.network.open_port).not.toContain(7437);
    // Positive control inside the row: the same assertion form does contain a real port.
    expect(profile.network.open_port).toContain(4097);
  });

  test("the new grant did not widen a denial", () => {
    expect(profile.filesystem.deny).toContain("$HOME/.ssh");
    expect(profile.filesystem.deny).toContain("$HOME/.claude");
  });
});

// ---------------------------------------------------------------------------
// Behavioural rows: `nono why`
//
// The worker sandbox has no nono binary, so these rows skip visibly here; the
// owner runs them on the host after installing the profile. The invocation
// shape is the one recorded in the plan evidence
// (odd/tasks/r3-engram-read/r3-plan.md: `nono why --profile ... --path ...`).
// ---------------------------------------------------------------------------

const nonoBin = Bun.which("nono") ?? (existsSync("/home/james/.local/bin/nono") ? "/home/james/.local/bin/nono" : null);

/**
 * A verdict is read from ONE whole line that starts with the token and is
 * followed by whitespace or end of line. A substring anywhere in the output
 * (an explanatory "denied: 0", a count, a path in a denial list) never decides
 * it, so a CLI error or a noisy report can never satisfy a row.
 */
const VERDICT_LINE = /^(ALLOWED|DENIED)(\s|$)/;

function verdictOf(text: string): "allowed" | "denied" | "unknown" {
  const verdicts = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => VERDICT_LINE.test(line));
  // Zero verdict lines or several is ambiguous: never guess, never resolve by order.
  if (verdicts.length !== 1) return "unknown";
  return verdicts[0]!.startsWith("ALLOWED") ? "allowed" : "denied";
}

function why(profilePath: string, target: string): { code: number; text: string; verdict: "allowed" | "denied" | "unknown" } {
  const proc = Bun.spawnSync([nonoBin as string, "why", "--profile", profilePath, "--path", target], {
    env: { PATH: process.env.PATH ?? "", HOME: TEST_HOME },
    stdin: "ignore",
  });
  const text = `${proc.stdout.toString()}\n${proc.stderr.toString()}`;
  return { code: proc.exitCode, text, verdict: verdictOf(text) };
}

// The parser runs even without the CLI, so its rows always execute.
describe("R3 U1 — the verdict parser reads one anchored line, never a substring", () => {
  test("a line-anchored verdict is read from the token alone", () => {
    expect(verdictOf("ALLOWED\n")).toBe("allowed");
    expect(verdictOf("DENIED\n")).toBe("denied");
    expect(verdictOf("DENIED because path_not_granted\n")).toBe("denied");
  });

  test("an explanatory mention before the real verdict does not decide it", () => {
    // The defect: a whole-blob search sees "denied" here and reports a false deny.
    expect(verdictOf("denied: 0\nALLOWED\n")).toBe("allowed");
  });

  test("no verdict line yields unknown, never a guess", () => {
    expect(verdictOf("some error\n")).toBe("unknown");
    expect(verdictOf("")).toBe("unknown");
  });

  test("two verdict lines are ambiguous and yield unknown, never resolved by order", () => {
    expect(verdictOf("ALLOWED\nDENIED\n")).toBe("unknown");
  });
});

// `nono why` denies a granted path that does not exist, so a grant row needs a
// real directory at assertion time. These rows need no CLI.
/**
 * Run `run` with `path` existing, then remove it only if this call created it.
 * A directory that existed before the call is never deleted.
 */
function withExistingDir<T>(path: string, run: () => T): T {
  const preexisting = existsSync(path);
  if (!preexisting) mkdirSync(path, { recursive: true });
  try {
    return run();
  } finally {
    if (!preexisting) rmSync(path, { recursive: true, force: true });
  }
}

describe("R3 U1 — withExistingDir provides a real path and cleans up after itself", () => {
  test("creates the directory for the callback and removes it afterwards", () => {
    const path = join(scratch, "helper-created");
    expect(existsSync(path)).toBe(false);
    withExistingDir(path, () => expect(existsSync(path)).toBe(true));
    expect(existsSync(path)).toBe(false);
  });

  test("never removes a directory it did not create", () => {
    const path = join(scratch, "helper-preexisting");
    mkdirSync(path);
    try {
      withExistingDir(path, () => expect(existsSync(path)).toBe(true));
      expect(existsSync(path)).toBe(true);
    } finally {
      rmSync(path, { recursive: true, force: true });
    }
  });

  test("the value returned by the callback is returned", () => {
    expect(withExistingDir(join(scratch, "helper-value"), () => "verdict")).toBe("verdict");
  });
});

describe("R3 U1 — `nono why` decisions under the candidate profile", () => {
  const maybeNono = nonoBin ? test : test.skip; // skipped visibly when nono is not installed

  if (nonoBin) {
    test("the resolved nono answers `why` at all (the rows below are meaningless otherwise)", () => {
      const help = Bun.spawnSync([nonoBin, "why", "--help"], { env: { PATH: process.env.PATH ?? "" }, stdin: "ignore" });
      const text = `${help.stdout.toString()}\n${help.stderr.toString()}`;
      expect(text.trim().length).toBeGreaterThan(0);
    });
  }

  for (const name of ["engram.db", "engram.db-wal", "engram.db-shm", ".instance-id.lock"]) {
    maybeNono(`allows ${name} inside the engram root`, () => {
      const target = join(ENGRAM_ROOT, name);
      const answer = why(PROFILE_PATH, target);
      expect({ path: target, verdict: answer.verdict, text: answer.text }).toEqual({ path: target, verdict: "allowed", text: answer.text });
    });
  }

  for (const target of DENIED_TARGETS) {
    maybeNono(`denies ${target}`, () => {
      const answer = why(PROFILE_PATH, target);
      expect({ path: target, verdict: answer.verdict, text: answer.text }).toEqual({ path: target, verdict: "denied", text: answer.text });
    });
  }

  maybeNono("positive control: a fixture without the grant denies engram.db", () => {
    const candidate = JSON.parse(readFileSync(PROFILE_PATH, "utf8")) as { filesystem: { allow: string[] } };
    const fixture = join(scratch, "no-engram-grant.json");
    writeFileSync(
      fixture,
      JSON.stringify({ ...candidate, filesystem: { ...candidate.filesystem, allow: candidate.filesystem.allow.filter((p) => p !== ENGRAM_ROOT) } }, null, 2),
    );
    const removed = why(fixture, join(ENGRAM_ROOT, "engram.db"));
    expect({ verdict: removed.verdict, text: removed.text }).toEqual({ verdict: "denied", text: removed.text });
    // The control is only meaningful if the same row is allowed under the real profile.
    expect(why(PROFILE_PATH, join(ENGRAM_ROOT, "engram.db")).verdict).toBe("allowed");
  });

  // `r3-plan.md:50` requires DENIED on `~/.engram-other`: the grant for
  // `~/.engram` must not extend to a sibling by prefix. `nono why` denies a
  // missing path whatever the grant list says, so both directories exist here.
  // The candidate profile grants "$TMPDIR" (usually `/tmp`), so every fixture
  // strips it; keeping it would grant the whole tree and the DENIED assert
  // would pass only by accident. Nothing here touches /home/james.
  maybeNono("positive control: the engram grant does not extend to its sibling path", () => {
    const realProfile = JSON.parse(readFileSync(PROFILE_PATH, "utf8")) as { filesystem: { allow: string[] } };
    // Records the trap above, and fails if the profile ever stops granting $TMPDIR.
    expect(realProfile.filesystem.allow).toContain("$TMPDIR");

    const root = mkdtempSync(TMP_ROOT);
    try {
      const grantedDir = join(root, ".engram");
      const siblingDir = join(root, ".engram-other");
      mkdirSync(grantedDir);
      mkdirSync(siblingDir);
      expect(existsSync(grantedDir) && existsSync(siblingDir)).toBe(true);

      const baseAllow = realProfile.filesystem.allow.filter((p) => p !== "$TMPDIR" && p !== "/tmp" && !root.startsWith(p + "/") && p !== root);
      // The sibling is genuinely ungranted under baseAllow, so the row cannot pass hollow.
      expect(baseAllow).not.toContain("$TMPDIR");
      expect(baseAllow.some((p) => siblingDir === p || siblingDir.startsWith(p + "/"))).toBe(false);

      const deniedFixture = join(scratch, "sibling-denied.json");
      writeFileSync(deniedFixture, JSON.stringify({ ...realProfile, filesystem: { ...realProfile.filesystem, allow: [...baseAllow, grantedDir] } }, null, 2));
      // The grant WORKS on this fixture, so the DENIED below cannot come from a broken fixture.
      const granted = why(deniedFixture, join(grantedDir, "engram.db"));
      expect({ path: join(grantedDir, "engram.db"), verdict: granted.verdict, text: granted.text }).toEqual({ path: join(grantedDir, "engram.db"), verdict: "allowed", text: granted.text });
      // No prefix match: `.engram` does not grant `.engram-other`.
      const denied = why(deniedFixture, siblingDir);
      expect({ path: siblingDir, verdict: denied.verdict, text: denied.text }).toEqual({ path: siblingDir, verdict: "denied", text: denied.text });

      const allowedFixture = join(scratch, "sibling-allowed.json");
      writeFileSync(allowedFixture, JSON.stringify({ ...realProfile, filesystem: { ...realProfile.filesystem, allow: [...baseAllow, grantedDir, siblingDir] } }, null, 2));
      // The same path flips once granted: the DENIED above tracks the grant, not a fixed shape.
      const flipped = why(allowedFixture, siblingDir);
      expect({ path: siblingDir, verdict: flipped.verdict, text: flipped.text }).toEqual({ path: siblingDir, verdict: "allowed", text: flipped.text });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
