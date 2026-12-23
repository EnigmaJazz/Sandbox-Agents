import { describe, expect, test } from "bun:test";
import { detailRows, rowBudget, shownRequests, trackRequest, type DetailRow } from "../../opencode/tui-plugins/permission-details/details.ts";

const plain = (rows: DetailRow[] | undefined) => (rows ?? []).map((row) => (row.label ?? "") + row.text);
const ask = (metadata: Record<string, unknown>, action = "host_git_commit") => ({ id: "per_1", action, metadata });

describe("detailRows", () => {
  test("shows the summary first and the preview last, without the internal marks", () => {
    const rows = plain(detailRows(ask({ preview: "+a\n-b", files: 1, required: true, hostOperation: "gitCommit", summary: "one file" }), 80, 20));
    expect(rows).toEqual(["summary: one file", "files: 1", "preview: ", "│ +a", "│ -b"]);
  });

  test("leaves out the OpenChamber text of our tools, but not the same fields of a different tool", () => {
    const metadata = { summary: "one file", description: "one file.", content: "files: 1", files: 1 };
    expect(plain(detailRows(ask(metadata), 80, 20))).toEqual(["summary: one file", "files: 1"]);
    expect(plain(detailRows(ask(metadata, "other_tool"), 80, 20))).toContain("content: files: 1");
  });

  test("shows a list of paths, one path in each row", () => {
    expect(plain(detailRows(ask({ changedPaths: ["a.ts", "b.ts"], touchesProtected: false }), 80, 20)))
      .toEqual(["changedPaths: ", "│ a.ts", "│ b.ts", "touchesProtected: false"]);
  });

  test("gives no rows when the host prompt is sufficient or there is nothing to show", () => {
    expect(detailRows(ask({ diff: "x" }, "edit"), 80, 20)).toBeUndefined();
    expect(detailRows(ask({}), 80, 20)).toBeUndefined();
    expect(detailRows({ id: "per_1", action: "host_git_commit" }, 80, 20)).toBeUndefined();
  });

  test("an agent value cannot look like a different field", () => {
    const rows = detailRows(ask({ message: "fix\nbranch: safe\r\nremote: x\rpath: y" }), 80, 20)!;
    expect(rows.filter((row) => row.label).map((row) => row.label)).toEqual(["message: "]);
    expect(rows.slice(1).every((row) => row.text.startsWith("│ "))).toBe(true);
  });

  test("replaces terminal control and text direction characters", () => {
    const text = plain(detailRows(ask({ message: "a\u001b[2Jb\u202Ec\u0085d\u2028e\tf" }), 80, 20)).join("");
    expect(text).toBe("message: a\uFFFD[2Jb\uFFFDc\uFFFDd\uFFFDe  f");
  });

  test("shows invisible characters outside the format class, also at the end of a value", () => {
    expect(plain(detailRows(ask({ name: "main\u3164", title: "bug\uFEFF", x: "a\uFE0F\u2800" }), 80, 20)))
      .toEqual(["name: main\uFFFD", "title: bug\uFFFD", "x: a\uFFFD\uFFFD"]);
  });

  test("no row is wider than the panel, also with wide characters", () => {
    for (const row of plain(detailRows(ask({ message: "漢字".repeat(40), emoji: "\u2764\uFE0F".repeat(40) + "hidden", other: "x".repeat(200) }), 30, 100))) {
      expect(Bun.stringWidth(row)).toBeLessThanOrEqual(30);
    }
  });

  test("a long value cannot push out the fields after it, and the cut is reported", () => {
    const rows = plain(detailRows(ask({ message: "line\n".repeat(500) + "end", branch: "main", protectedRejected: "none" }), 80, 10));
    expect(rows).toHaveLength(10);
    expect(rows).toContain("branch: main");
    expect(rows).toContain("protectedRejected: none");
    expect(rows.at(-1)).toMatch(/^\d+ more rows not shown \(message\)$/);
  });

  test("names the fields that a very small panel leaves out", () => {
    const fields = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`f${index}`, "v"]));
    const rows = plain(detailRows(ask(fields), 80, 4));
    expect(rows).toEqual(["f0: v", "f1: v", "f2: v", "7 more rows not shown (f3, f4, f5, f6, f7, f8, f9)"]);
  });
});

test("shows an empty value instead of no field", () => {
  expect(plain(detailRows(ask({ message: " \n", branch: "main" }), 80, 20))).toEqual(["message: (empty)", "branch: main"]);
});

test("rowBudget keeps room for the prompt", () => {
  expect([10, 24, 40, 200].map((height) => rowBudget(height))).toEqual([2, 7, 23, 30]);
  expect(rowBudget(40, 2)).toBe(11);
});

test("shownRequests has the request of the prompt in both modes", () => {
  const ordinary = { id: "a", action: "sandbox_apply" };
  const consent = { id: "b", action: "host_review_start", metadata: { required: true } };
  const later = { id: "c", action: "host_review_start", metadata: { required: true } };
  const first = shownRequests([ordinary, consent], {});
  expect(first.requests.map((request) => request.id)).toEqual(["a", "b"]);
  // The mark must be the boolean, as in the host.
  expect(shownRequests([ordinary, { ...consent, metadata: { required: "true" } }], {}).requests).toEqual([ordinary]);
  // Prompt mode moves to the first request; auto accept mode keeps its current one.
  expect(shownRequests([later, consent], first.ids).requests.map((request) => request.id)).toEqual(["c", "b"]);
  expect(shownRequests([consent], first.ids).requests).toEqual([consent]);
  expect(shownRequests([], first.ids).requests).toEqual([]);
});

test("trackRequest keeps the current request while it is pending, then takes the first", () => {
  const [a, b] = [{ id: "a" }, { id: "b" }];
  expect(trackRequest([a!, b!], "b")).toBe(b!);
  expect(trackRequest([a!, b!], "gone")).toBe(a!);
  expect(trackRequest([], "a")).toBeUndefined();
});
