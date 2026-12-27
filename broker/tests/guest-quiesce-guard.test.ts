/**
 * The guest stop command addresses every process of the calling user. On 27/12/26 a test adapter ran it on the host
 * and ended the owner's desktop session. These tests never start the real command: `kill` is replaced by `echo`.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { GUEST_QUIESCE_SCRIPT, MsbAdapter, spawnArgv } from "../src/msb.ts";
import { guestProcessReply } from "./helpers/guest-processes.ts";

const DISARMED = GUEST_QUIESCE_SCRIPT.replace("kill -KILL -1", "echo WOULD-KILL");
// Without this, a changed script would leave the real command in place and the tests below would run it.
if (/kill/.test(DISARMED)) throw new Error("the stop command is not disarmed; refusing to run any test in this file");

describe("the guest stop command never runs on the host", () => {
  test("outside the guest's /work it stops nothing", () => {
    const res = Bun.spawnSync(["bash", "-c", DISARMED], { cwd: tmpdir(), stdout: "pipe" });
    expect(res.stdout.toString()).toBe("");
    expect(res.exitCode).toBe(3);
  });

  test("POSITIVE CONTROL: the location check is the only thing that holds it back", () => {
    const here = DISARMED.replace("= /work ]", '= "$(pwd -P)" ]');
    const res = Bun.spawnSync(["bash", "-c", here], { cwd: tmpdir(), stdout: "pipe" });
    expect(res.stdout.toString()).toBe("WOULD-KILL\n");
  });

  test("the host spawner has the refusal before its only spawn call", () => {
    const source = readFileSync(join(import.meta.dir, "../src/msb.ts"), "utf8");
    const refusal = source.indexOf("argv.includes(GUEST_QUIESCE_SCRIPT)");
    expect(refusal).toBeGreaterThan(0);
    expect(refusal).toBeLessThan(source.indexOf("spawn(binary, args"));
  });

  test("the host spawner refuses the command; the VM adapter passes it to its runner, whatever the name of that is", async () => {
    // `echo` prints its arguments and starts nothing, so the real text is safe here.
    await expect(spawnArgv(["echo", GUEST_QUIESCE_SCRIPT], {})).rejects.toThrow(/must never run on the host/);
    // A host caller cannot claim to be the VM adapter, whatever options it gives.
    await expect(spawnArgv(["echo", GUEST_QUIESCE_SCRIPT], { inGuest: true } as object)).rejects.toThrow(/must never run on the host/);
    const adapter = new MsbAdapter(defaultConfig({ msbBinary: "echo" }));
    expect((await adapter.exec("w", ["x", GUEST_QUIESCE_SCRIPT], {})).stdout).toContain("kill -KILL -1");
  });

  test("the broker source holds the command in one place only", () => {
    const src = join(import.meta.dir, "../src");
    const holders = readdirSync(src).filter((f) => /kill -(KILL|9|s KILL) -1/.test(readFileSync(join(src, f), "utf8")));
    expect(holders).toEqual(["msb.ts"]);
  });

  test("an emulated VM answers the command and does not run it", () => {
    expect(guestProcessReply(["/bin/bash", "-c", GUEST_QUIESCE_SCRIPT])).toMatchObject({ status: 0, stdout: "" });
    expect(guestProcessReply(["git", "status"])).toBeUndefined();
  });
});
