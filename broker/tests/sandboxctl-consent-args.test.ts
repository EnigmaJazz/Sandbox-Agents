/**
 * q162-3: the sandboxctl consent-statement grammar (pure parser) and the
 * read-only list rendering.
 *
 * The parser is the CLI's local mirror of the broker's candidate validation: it
 * refuses a malformed selector BEFORE any broker contact, while the broker stays
 * the authoritative gate (review-consent.ts assertConsentCandidate +
 * CONSENT_BRANCH_UNRESOLVED at pinning). Deliberately no broker, no socket and
 * no credential are touched here: every case is a pure function call.
 *
 * Every refusal below carries a positive control — the same invocation without
 * the defect — so the test proves the defect (not the shape of the fixture) is
 * what the parser refuses.
 */
import { describe, expect, test } from "bun:test";
import { formatConsentList, parseConsentStatementArgs } from "../../cli/sandboxctl";

const SHA = "0123456789abcdef0123456789abcdef01234567";

/** The refusal message of a statement the parser must reject. */
function refusal(tokens: string[], command = "consent-record"): string {
  try {
    parseConsentStatementArgs(tokens, command);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error(`expected a refusal for ${JSON.stringify(tokens)}`);
}

describe("q162 Q4 consent statement grammar", () => {
  test("no selector keeps the legacy chain-label statement", () => {
    expect(parseConsentStatementArgs(["feat/x", "owner", "note"], "consent-record")).toEqual({
      labels: ["feat/x"],
      note: "owner note",
    });
  });

  test("--commit binds the canonical commit candidate object", () => {
    const parsed = parseConsentStatementArgs(
      ["feat/x,a,b", "shipped", "by hand", "--commit", SHA],
      "consent-record",
    );
    expect(parsed).toEqual({
      labels: ["feat/x", "a", "b"],
      note: "shipped by hand",
      candidate: { kind: "commit", sha: SHA },
    });
    // The CLI signs this object, so its JSON form must equal the broker's
    // canonical object byte for byte ({kind, sha} in that order).
    expect(JSON.stringify(parsed.candidate)).toBe(`{"kind":"commit","sha":"${SHA}"}`);
  });

  test("--branch binds the SELECTOR object, never a resolved tip", () => {
    const parsed = parseConsentStatementArgs(
      ["feat/x", "note", "--branch", "release/2026.11"],
      "consent-record",
    );
    expect(parsed.candidate).toEqual({ kind: "branch", name: "release/2026.11" });
    expect(JSON.stringify(parsed.candidate)).toBe('{"kind":"branch","name":"release/2026.11"}');
  });

  test("a note token starting with -- stays note text, as in the baseline", () => {
    expect(parseConsentStatementArgs(["feat/x", "note", "--oops"], "consent-record")).toEqual({
      labels: ["feat/x"],
      note: "note --oops",
    });
  });

  test("both selectors are refused; each one alone succeeds", () => {
    expect(refusal(["feat/x", "note", "--commit", SHA, "--branch", "main"])).toContain("exactly one");
    expect(
      parseConsentStatementArgs(["feat/x", "note", "--commit", SHA], "consent-record").candidate,
    ).toEqual({ kind: "commit", sha: SHA });
    expect(
      parseConsentStatementArgs(["feat/x", "note", "--branch", "main"], "consent-record").candidate,
    ).toEqual({ kind: "branch", name: "main" });
  });

  test("an unknown -- token is note text, not a selector; --commit with the same value selects", () => {
    const parsed = parseConsentStatementArgs(["feat/x", "note", "--sha", SHA], "consent-record");
    expect(parsed.candidate).toBeUndefined();
    expect(parsed.note).toBe(`note --sha ${SHA}`);
    expect(
      parseConsentStatementArgs(["feat/x", "note", "--commit", SHA], "consent-record").candidate,
    ).toEqual({ kind: "commit", sha: SHA });
  });

  test("a selector with no value is refused; the same selector with a value succeeds", () => {
    expect(refusal(["feat/x", "note", "--commit"])).toContain("value");
    expect(refusal(["feat/x", "note", "--branch", "--commit", SHA])).toContain("--branch");
    expect(
      parseConsentStatementArgs(["feat/x", "note", "--branch", "main"], "consent-record").candidate,
    ).toEqual({ kind: "branch", name: "main" });
  });

  test("a token after the selector value is refused; the same statement without it succeeds", () => {
    expect(refusal(["feat/x", "note", "--commit", SHA, "trailing"])).toContain("trailing");
    expect(
      parseConsentStatementArgs(["feat/x", "note", "--commit", SHA], "consent-record").candidate,
    ).toEqual({ kind: "commit", sha: SHA });
  });

  test("--commit must be exactly 40 lowercase hex; a 40-hex lowercase value succeeds", () => {
    const bad = [SHA.toUpperCase(), SHA.slice(0, 39), `${SHA}a`, `0x${SHA.slice(2)}`, SHA.replace(/^0/, "g")];
    for (const value of bad) {
      expect(refusal(["feat/x", "note", "--commit", value])).toContain("--commit");
    }
    expect(
      parseConsentStatementArgs(["feat/x", "note", "--commit", SHA], "consent-record").candidate,
    ).toEqual({ kind: "commit", sha: SHA });
  });

  test("--branch mirrors the broker allowlist; legal names succeed", () => {
    const bad = ["a..b", "main/", "main.lock", "main.", "-main", "main~1", "main x", "a".repeat(256)];
    for (const value of bad) {
      expect(refusal(["feat/x", "note", "--branch", value])).toContain("--branch");
    }
    for (const value of ["main", "release/2026.11", "v1.0.0", "a_b-c/d.e"]) {
      expect(
        parseConsentStatementArgs(["feat/x", "note", "--branch", value], "consent-record").candidate,
      ).toEqual({ kind: "branch", name: value });
    }
  });

  test("the existing empty-note and empty-label refusals are kept; valid forms succeed", () => {
    expect(refusal(["feat/x"])).toBe(
      "consent-record requires an owner note: sandboxctl consent-record <projectDir> <label[,label]> <note>",
    );
    expect(refusal(["feat/x"], "consent-revoke")).toBe(
      "consent-revoke requires a reason: sandboxctl consent-revoke <projectDir> <label[,label]> <note>",
    );
    expect(refusal([",", "note"])).toBe("at least one change label is required");
    expect(refusal([])).toBe("at least one change label is required");
    expect(parseConsentStatementArgs(["feat/x", "note"], "consent-record")).toEqual({
      labels: ["feat/x"],
      note: "note",
    });
  });

  test("the revoke grammar is the same grammar", () => {
    expect(refusal(["feat/x", "why", "--commit", SHA.toUpperCase()], "consent-revoke")).toContain("--commit");
    expect(
      parseConsentStatementArgs(["feat/x", "why", "--commit", SHA], "consent-revoke").candidate,
    ).toEqual({ kind: "commit", sha: SHA });
  });
});

describe("q162 Q4 consent list rendering", () => {
  test("each record names its candidate, the retained branch name and its status", () => {
    const rendered = formatConsentList({
      projectID: "proj",
      records: [
        { label: "chainy", validUntil: "2026-11-19T03:59:59.999Z" },
        {
          label: "pinned",
          candidate: { kind: "commit", sha: SHA },
          branchName: "release/2026.11",
          validUntil: "2026-11-19T03:59:59.999Z",
        },
        {
          label: "revoked",
          candidate: { kind: "branch", name: "main" },
          validUntil: "2026-11-19T03:59:59.999Z",
          revokedAt: "2026-11-18T10:00:00.000Z",
        },
        {
          label: "spent",
          candidate: { kind: "commit", sha: SHA },
          validUntil: "2026-11-19T03:59:59.999Z",
          consumedAt: "2026-11-18T11:00:00.000Z",
        },
      ],
    }).join("\n");
    expect(rendered).toContain("chain consent (no candidate)");
    expect(rendered).toContain(`commit ${SHA}`);
    expect(rendered).toContain("branch release/2026.11");
    expect(rendered).toContain("revoked");
    expect(rendered).toContain("consumed");
    expect(rendered).toContain("active until");
  });

  test("positive control: an empty store renders a distinguishable empty dump", () => {
    expect(formatConsentList({ projectID: "proj", records: [] }).join("\n")).toContain("no consent records");
  });
});
