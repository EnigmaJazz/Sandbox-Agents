import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Q205: the runner that gives the stage test evidence of this repository. A false pass is a false gate. */
const SCRIPT = join(import.meta.dir, "..", "..", "scripts", "stage-tests");
const root = mkdtempSync(join(tmpdir(), "stage-tests-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PASS = 'import { test } from "bun:test"; test("ok", () => {});\n';
const FAIL = 'import { test } from "bun:test"; test("bad", () => { throw new Error("broken here"); });\n';
let n = 0;

function run(files: Record<string, string>, bun = process.execPath, limit = "120", bin = "") {
  const repo = join(root, String(n++));
  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(join(repo, "broker", "tests"), { recursive: true });
  copyFileSync(SCRIPT, join(repo, "scripts", "stage-tests"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, "broker", "tests", `${name}.test.ts`), text);
  const result = Bun.spawnSync(["/bin/sh", join(repo, "scripts", "stage-tests")], {
    env: { PATH: [bin, process.env.PATH].filter(Boolean).join(":"), TMPDIR: root, STAGE_TESTS_BUN: bun, STAGE_TESTS_LIMIT_S: limit },
  });
  return { code: result.exitCode, out: result.stdout.toString() };
}

describe("scripts/stage-tests", () => {
  test("passes only when each file passes", () => {
    const good = run({ a: PASS, b: PASS });
    expect(good.out).toContain("files passed: 2 of 2");
    expect(good.code).toBe(0);
  });

  test("one failed file fails the run and shows its output", () => {
    const bad = run({ a: PASS, b: FAIL, c: PASS });
    expect(bad.code).not.toBe(0);
    expect(bad.out).toContain("FAIL ./tests/b.test.ts (exit 1)");
    expect(bad.out).toContain("broken here");
    expect(bad.out).toContain("files passed: 2 of 3");
  });

  test("no test file, or no bun program, is not a pass", () => {
    expect(run({}).code).not.toBe(0);
    expect(run({ a: PASS }, "/nonexistent/bun").code).not.toBe(0);
  });

  test.each(["find", "sort"])("a partial list from %s is not a pass", (tool) => {
    const bin = mkdtempSync(join(root, "bin-"));
    writeFileSync(join(bin, tool), "#!/bin/sh\nprintf './tests/a.test.ts\\0'\nexit 1\n");
    chmodSync(join(bin, tool), 0o755);
    expect(run({ a: PASS, b: FAIL }, process.execPath, "120", bin).code).toBe(2);
  });

  test("a file name with quotes, spaces or a line break runs as itself", () => {
    const quoted = run({ qa: PASS, 'q"a"': FAIL });
    expect(quoted.code).not.toBe(0);
    expect(quoted.out).toContain("files passed: 1 of 2");
    const odd = run({ "a b": PASS, "c\nd": PASS, "-e": PASS, "$(x)": PASS });
    expect(odd.out).toContain("files passed: 4 of 4");
    expect(odd.code).toBe(0);
  });

  test("a file that ignores SIGTERM is stopped and fails", () => {
    const stuck = 'process.on("SIGTERM", () => {}); const end = Date.now() + 20_000; while (Date.now() < end) {}\n';
    const started = Date.now();
    const result = run({ stuck, a: PASS }, process.execPath, "1");
    expect(result.code).not.toBe(0);
    expect(result.out).toContain("files passed: 1 of 2");
    expect(Date.now() - started).toBeLessThan(12_000);
  }, 30_000);

  test("the host-only file does not run, and the output names it", () => {
    const skipped = run({ a: PASS, "v2-reviewer-server": FAIL });
    expect(skipped.code).toBe(0);
    expect(skipped.out).toContain("NOT RUN HERE: tests/v2-reviewer-server.test.ts");
    expect(skipped.out).toContain("files passed: 1 of 1");
  });
});
