import { afterAll, describe, expect, mock, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { buildExecOp, buildGrepOp, type OpContext } from "../src/service.ts";
import type { BrokerRequestEnvelope, SessionRecord } from "../src/types.ts";
import { grepAlternation } from "../src/validation.ts";

const schema = new Proxy({}, { get: () => () => schema });
mock.module("zod", () => ({ z: new Proxy({}, { get: () => () => schema }) }));
afterAll(() => mock.restore());
const { formatResult, tokenizeCommand } = await import("../../opencode/plugins/lib/tool-runtime.ts");

const BACKEND = "\n   • Backend      local\n";
type Spawned = { status: number | null; stdout: string; stderr: string; timedOut: boolean };

/** The agent-visible text of one operation: real broker op, real formatter, fake worker. */
async function run(operation: "exec" | "grep", payload: Record<string, unknown>, worker: (argv: string[]) => Spawned): Promise<string> {
  const record = { sessionID: "session-1", state: "SANDBOX_ACTIVE", workerName: "worker-1", workerState: "ACTIVE" } as SessionRecord;
  const ctx = {
    config: defaultConfig(),
    store: { get: () => record },
    adapter: { exec: async (_worker: string, argv: string[]) => worker(argv) },
  } as unknown as OpContext;
  const request: BrokerRequestEnvelope = { version: 1, id: "request-1", operation, sessionID: "session-1", payload };
  const op = operation === "exec" ? buildExecOp(ctx) : buildGrepOp(ctx);
  return formatResult(operation, await op(request));
}

const result = (status: number | null, stdout = "", stderr = "", timedOut = false) => (): Spawned => ({ status, stdout, stderr, timedOut });

describe("a sandbox command shows how it ended", () => {
  const exec = (worker: () => Spawned) => run("exec", { argv: ["true"] }, worker);

  test("a failed command starts with its exit code", async () => {
    expect(await exec(result(1, "1 fail\n", "boom\n"))).toBe("exit 1\n1 fail\n\nboom");
    expect(await exec(result(127))).toBe("exit 127");
  });

  test("a successful command shows only its output", async () => {
    expect(await exec(result(0, "ok\n"))).toBe("ok\n");
  });

  test("a timeout and a missing exit code are not a success", async () => {
    expect(await exec(result(null, "partial\n", "", true))).toBe("timed out\npartial");
    expect(await exec(result(137, "partial\n", "", true))).toBe("timed out, exit 137\npartial");
    expect(await exec(result(null))).toBe("no exit code");
  });
});

describe("a sandbox search shows its errors", () => {
  const grep = (worker: () => Spawned) => run("grep", { query: "x", path: "." }, worker);

  test("matches, no matches and an error are three different results", async () => {
    expect(await grep(result(0, "a.ts:1:x\n", BACKEND))).toBe("a.ts:1:x\n");
    expect(await grep(result(1, "", BACKEND))).toBe("no matches");
    expect(await grep(result(2, "", `${BACKEND}grep: nope: No such file or directory\n`))).toBe(
      "search failed (exit 2)\ngrep: nope: No such file or directory",
    );
  });

  test("an error of the sandbox runtime with exit 1 is not 'no matches'", async () => {
    expect(await grep(result(1, "", "error: sandbox is not running\n"))).toBe("search failed (exit 1)\nerror: sandbox is not running");
    expect(await grep(result(1, BACKEND))).toBe("no matches");
    expect(formatResult("grep", { matches: "", exitCode: 1 })).toBe("search failed (exit 1)\nthe broker returned no error text");
    expect(await grep(result(1, "runtime error\n", BACKEND))).toBe("search failed (exit 1)\nruntime error");
  });

  test("a partial result keeps its matches, and a timeout is named", async () => {
    expect(await grep(result(2, "a.ts:1:x\n", "grep: b: Permission denied\n"))).toBe(
      "search failed (exit 2)\ngrep: b: Permission denied\na.ts:1:x",
    );
    expect(await grep(result(null, "a.ts:1:x\n", "", true))).toBe("search failed (timed out)\na.ts:1:x");
  });
});

describe("tokenizeCommand", () => {
  test.each([
    [`python3 -c "print('a;b')"`, ["python3", "-c", "print('a;b')"]],
    [`grep -n '"stage-review": {' config.json`, ["grep", "-n", `"stage-review": {`, "config.json"]],
    [`awk 'length($0) < 60 && $1 {print}' f`, ["awk", "length($0) < 60 && $1 {print}", "f"]],
    [`python3 -c "print(\\"ab\\")"`, ["python3", "-c", `print("ab")`]],
    [`python3 -c "print('a\\nb', '\\\\')"`, ["python3", "-c", `print('a\\nb', '\\')`]],
    [`grep "end$" f`, ["grep", "end$", "f"]],
    [`echo "\\$HOME"`, ["echo", "$HOME"]],
    [`git grep a'|'b -- '*.ts'`, ["git", "grep", "a|b", "--", "*.ts"]],
    [`grep "" f`, ["grep", "", "f"]],
  ])("%s", (command, argv) => {
    expect(tokenizeCommand(command)).toEqual(argv);
  });

  test("gives the same argv as a shell for each command that it accepts", () => {
    for (const command of [
      `x "a\\"b" 'c\\d' "e\\f" "g\\\\h" i"j k"l`, `x '' "" a''b`, `x "p$" "q$ r" "\\\`s"`, `x "it's" 'say "hi"'`,
    ]) {
      const shell = spawnSync("/bin/sh", ["-c", `x() { printf '%s\\0' "$@"; }; ${command}`], { encoding: "utf8" });
      expect(tokenizeCommand(command).slice(1)).toEqual(shell.stdout.split("\0").slice(0, -1));
    }
  });

  test.each([
    ["cd broker && bun test", "&"], ["bun test 2>&1 | tail", ">"], ["a | b", "|"], ["a; b", ";"], ["cat < f", "<"],
    ["echo $HOME", "$"], ["echo `id`", "`"], ["sed -i s/step\\ 4/x/ f", "\\"], ["python3 -c print(1);print(2)", ";"],
  ])("refuses an operator outside quotes: %s", (command, char) => {
    expect(() => tokenizeCommand(command)).toThrow(`unquoted ${char} `);
  });

  test.each(["bun test\nbun lint", 'echo "a\\\nb"', "echo 'a\nb'"])("refuses a line break: %j", (command) => {
    expect(() => tokenizeCommand(command)).toThrow("refuses a line break");
  });

  test.each(["FOO=1 bun test", " A+=1 x", "! grep x f"])("refuses a shell prefix: %s", (command) => {
    expect(() => tokenizeCommand(command)).toThrow("a leading NAME=value or ! is refused");
  });

  test("permits NAME=value as an argument", () => {
    expect(tokenizeCommand("env FOO=1 bun test")).toEqual(["env", "FOO=1", "bun", "test"]);
  });

  test.each(['echo "$HOME"', 'echo "${x}"', 'echo "$(id)"', 'echo "`id`"', 'echo "$1"'])(
    "refuses an expansion inside double quotes: %s",
    (command) => {
      expect(() => tokenizeCommand(command)).toThrow("single quotes");
    },
  );
});

describe("grep alternation", () => {
  test.each([
    ["a|b", "a\\|b"], ["a\\|b", "a\\|b"], ["a[|]b|c", "a[|]b\\|c"], ["[]|]|x", "[]|]\\|x"], ["[^]|]|x", "[^]|]\\|x"],
    ["[[:alpha:]|]|x", "[[:alpha:]|]\\|x"], ["[\\]|x", "[\\]\\|x"], ["function render(", "function render("], ["a\\\\|b", "a\\\\\\|b"],
  ])("%s", (query, pattern) => {
    expect(grepAlternation(query)).toBe(pattern);
  });

  test("the broker gives the worker a pattern that finds each alternative", async () => {
    const dir = mkdtempSync(join(tmpdir(), "grep-alt-"));
    try {
      writeFileSync(join(dir, "f"), "foo(a)\nbar|x\nbaz\n");
      const search = async (query: string): Promise<string[]> => {
        const text = await run("grep", { query, path: "." }, (argv) => {
          const res = spawnSync("/usr/bin/grep", argv.slice(1), { cwd: dir, encoding: "utf8" });
          return { status: res.status, stdout: res.stdout, stderr: res.stderr, timedOut: false };
        });
        return text.trim().split("\n");
      };
      expect(await search("foo(|^baz$")).toEqual(["./f:1:foo(a)", "./f:3:baz"]);
      expect(await search("bar[|]x")).toEqual(["./f:2:bar|x"]);
      expect(await search("foo(a)")).toEqual(["./f:1:foo(a)"]);
      expect((await search("foo\\("))[0]).toBe("search failed (exit 2)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
