/** The owner consent guard for the permission modes of OpenChamber (broker/src/openchamber-mode.ts). */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openChamberAnswersFor } from "../src/openchamber-mode.ts";

const dir = mkdtempSync(join(tmpdir(), "openchamber-mode-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const file = join(dir, "settings.json");
const answers = (settings: unknown, sessionID = "ses_1") => {
  writeFileSync(file, typeof settings === "string" ? settings : JSON.stringify(settings));
  return openChamberAnswersFor(file, sessionID);
};
const withMode = (mode: unknown, permissionDefaultMode?: unknown) => ({ permissionAutoAccept: { sessions: { ses_1: mode } }, permissionDefaultMode });

describe("openChamberAnswersFor", () => {
  test("only the owner answers in the ask mode, also when the default is a different mode", () => {
    for (const mode of ["ask", false]) expect(answers(withMode(mode, "auto"))).toBeUndefined();
  });

  test("the auto and safety modes, an old boolean and an unknown mode are refused, and the reason tells the owner what to do", () => {
    for (const mode of ["auto", "safety", true, "new-mode", 1]) expect(answers(withMode(mode, "ask"))).toMatch(/"ask" permission mode/);
    expect(answers(withMode("safety"))).toContain('permission mode "safety"');
  });

  test("a session with no mode takes the default", () => {
    expect(answers({ permissionDefaultMode: "ask" })).toBeUndefined();
    expect(answers({})).toBeUndefined();
    expect(answers(withMode("auto"), "ses_2")).toBeUndefined();
    expect(answers({ permissionDefaultMode: "auto" })).toContain('default permission mode "auto"');
    expect(answers(withMode(null, "safety"))).toContain('default permission mode "safety"');
    expect(answers({ permissionAutoAccept: { sessions: {} } }, "constructor")).toBeUndefined();
  });

  test("no file means that OpenChamber is not in use; a file that cannot be read is refused", () => {
    expect(openChamberAnswersFor(join(dir, "none.json"), "ses_1")).toBeUndefined();
    expect(openChamberAnswersFor(dir, "ses_1")).toMatch(/cannot be read/);
    for (const text of ["{", "[]", "null"]) expect(answers(text)).toMatch(/cannot be read/);
    for (const policy of [[], "auto", true, { sessions: [] }, { sessions: "auto" }]) {
      expect(answers({ permissionAutoAccept: policy, permissionDefaultMode: "ask" })).toMatch(/cannot be read/);
    }
  });
});
