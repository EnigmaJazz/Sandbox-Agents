import { describe, expect, test } from "bun:test";
import {
  isDeepSeek,
  parsePeakConfig,
  peakRefusal,
  peakStatus,
} from "../../opencode/plugins-v2/lib/peak-hours-core.ts";

const at = (iso: string) => new Date(iso);
const none = parsePeakConfig(null);
const DS = { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "high" };

describe("peakStatus", () => {
  test.each([
    ["2026-11-25T00:59:59Z", false], // Wednesday, before the first window
    ["2026-11-25T01:00:00Z", true],
    ["2026-11-25T03:59:59Z", true],
    ["2026-11-25T04:00:00Z", false],
    ["2026-11-25T05:59:59Z", false],
    ["2026-11-25T06:00:00Z", true],
    ["2026-11-25T09:59:59Z", true],
    ["2026-11-25T10:00:00Z", false],
    ["2026-11-28T08:00:00Z", false], // Saturday
    ["2026-11-29T02:00:00Z", false], // Sunday
  ])("%s -> peak %p", (iso, peak) => {
    expect(peakStatus(at(iso), none).peak).toBe(peak);
  });

  test("a listed holiday is off-peak", () => {
    const cfg = parsePeakConfig(JSON.stringify({ holidays: ["2026-11-25"] }));
    expect(peakStatus(at("2026-11-25T08:00:00Z"), cfg).peak).toBe(false);
  });

  test("an exception holds until it expires, then the rule applies again", () => {
    const cfg = parsePeakConfig(JSON.stringify({ exceptionUntil: "2026-11-25T09:00:00Z" }));
    expect(peakStatus(at("2026-11-25T08:59:00Z"), cfg).peak).toBe(false);
    expect(peakStatus(at("2026-11-25T09:00:00Z"), cfg).peak).toBe(true);
  });
});

describe("parsePeakConfig never weakens the rule", () => {
  test.each([
    ["not json"],
    ["[]"],
    ["null"],
    [JSON.stringify({ exceptionUntil: "2026-11-25T23:00:00" })], // no zone: ambiguous, ignored
    [JSON.stringify({ exceptionUntil: "soon" })],
    [JSON.stringify({ holidays: ["25/11/2026", 7] })],
  ])("%s keeps peak in force", (raw) => {
    expect(peakStatus(at("2026-11-25T08:00:00Z"), parsePeakConfig(raw)).peak).toBe(true);
  });
});

describe("peakRefusal", () => {
  test("refuses a DeepSeek model in peak", () => {
    expect(peakRefusal(at("2026-11-25T08:00:00Z"), none, DS)).toStartWith("peak_hours_refused:");
  });

  test("allows DeepSeek off-peak", () => {
    expect(peakRefusal(at("2026-11-25T11:00:00Z"), none, DS)).toBeNull();
  });

  test.each([
    [{ providerID: "google", id: "gemini-4-neon", variant: "medium" }],
    [{ providerID: "opencode-go", id: "glm-5.3" }],
    [null],
    [undefined],
    ["deepseek"],
  ])("never refuses a non-DeepSeek or absent model: %p", (model) => {
    expect(peakRefusal(at("2026-11-25T08:00:00Z"), none, model)).toBeNull();
  });

  test("matches DeepSeek by provider as well as model id", () => {
    expect(isDeepSeek({ providerID: "deepseek", id: "chat" })).toBe(true);
    expect(isDeepSeek({ providerID: "x", modelID: "DeepSeek-V4" })).toBe(true);
  });
});
