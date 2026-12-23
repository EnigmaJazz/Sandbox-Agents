/** Text of the OpenChamber permission card (opencode/plugins-v2/lib/approval-text.ts). */
import { describe, expect, test } from "bun:test";
import { withApprovalText } from "../../opencode/plugins-v2/lib/approval-text.ts";

describe("withApprovalText", () => {
  test("keeps the original fields and the boolean mark that stops auto accept", () => {
    const metadata = { summary: "Commit 2 paths", required: true, branch: "main", paths: ["a", "b"] };
    expect(withApprovalText(metadata)).toMatchObject(metadata);
  });

  test("the paragraph holds the summary and the consent text; the block holds every other field", () => {
    const out = withApprovalText({
      headline: "CONSENT", consentText: "Approve only this.", hostOperation: "reviewStart", baseRef: "main",
      preview: "+x", baseCommit: "b".repeat(40), summary: "CONSENT for main",
    });
    expect(out.description).toBe("CONSENT for main. Approve only this.");
    expect(out.content).toBe([`▸ baseCommit: ${"b".repeat(40)}`, "▸ baseRef: main", "▸ hostOperation: reviewStart", "▸ preview: +x"].join("\n"));
  });

  test("a summary that the paragraph cannot show exactly stays in the block", () => {
    const out = withApprovalText({ summary: "one\ntwo" });
    expect(out.description).toBe("one two.");
    expect(out.content).toBe("▸ summary:\n│ one\n│ two");
  });

  test("a value cannot look like a different field, and invisible characters are visible", () => {
    const out = withApprovalText({ message: "fix\nbaseCommit: 123", subject: "a\u202Eb\u2028c", "x\ny": 1 });
    expect(out.content).toBe("▸ message:\n│ fix\n│ baseCommit: 123\n▸ subject: a\uFFFDb\uFFFDc\n▸ x\uFFFDy: 1");
  });

  test("invisible characters at the end of a value or outside the format class are visible", () => {
    const out = withApprovalText({ summary: "fix\uFEFF\u000B", name: "main\u3164", title: "bug\u2028", x: "\uFEFF", y: "a\uFE0F\u2800" });
    expect(out.description).toBe("fix\uFFFD\uFFFD.");
    expect(out.content).toBe("▸ summary: fix\uFFFD\uFFFD\n▸ name: main\uFFFD\n▸ title: bug\uFFFD\n▸ x: \uFFFD\n▸ y: a\uFFFD\uFFFD");
  });

  test("a value cannot carry the field mark, so a wrapped row cannot look like a field", () => {
    expect(withApprovalText({ message: "fix          ▸ baseCommit: 123" }).content).toBe("▸ message: fix          \uFFFD baseCommit: 123");
  });

  test("a headline that the summary contains but does not start with stays in the block", () => {
    expect(withApprovalText({ headline: "apply", summary: "Do not apply" }).content).toBe("▸ headline: apply");
  });

  test("a tool value under a key of the card is renamed, never lost and never shown in place of the text", () => {
    const out = withApprovalText({ command: "echo ok", description: "harmless", content: "c", action: "a", operation: "o" });
    for (const key of ["command", "action", "operation", "description"]) expect(out).not.toHaveProperty(key);
    expect(out.content).toBe("▸ tool_command: echo ok\n▸ tool_description: harmless\n▸ tool_content: c\n▸ tool_action: a\n▸ tool_operation: o");
  });

  test("no metadata gives no text", () => {
    expect(withApprovalText({})).toEqual({});
    expect(withApprovalText({ a: undefined, b: null })).toEqual({});
  });
});
