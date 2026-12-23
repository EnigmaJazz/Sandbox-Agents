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
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatConsentList, parseConsentStatementArgs } from "../../cli/sandboxctl";
import { defaultConfig } from "../src/config.ts";
import { reviewConsentList, reviewConsentRecord } from "../src/review-consent.ts";
import type { OpContext } from "../src/service.ts";
import { SessionStore } from "../src/state.ts";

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

// ---------------------------------------------------------------------------
// S1.7: the final --max-reviews flag. Every refusal carries a valid invocation
// as its positive control, so a failure cannot be blamed on the fixture.
// ---------------------------------------------------------------------------
describe("S1.7 consent --max-reviews grammar", () => {
  const valid = (tokens: string[], command = "consent-record") => parseConsentStatementArgs(tokens, command);

  test("accepted --max-reviews 2 is an integer, leaves the note unchanged and adds no candidate", () => {
    expect(valid(["feat/x", "owner note", "--max-reviews", "2"])).toEqual({
      labels: ["feat/x"],
      note: "owner note",
      maxReviews: 2,
    });
    expect(typeof valid(["feat/x", "owner note", "--max-reviews", "2"]).maxReviews).toBe("number");
  });

  test("boundary values 1 and 20 are accepted", () => {
    expect(valid(["feat/x", "note", "--max-reviews", "1"]).maxReviews).toBe(1);
    expect(valid(["feat/x", "note", "--max-reviews", "20"]).maxReviews).toBe(20);
  });

  test("the absent flag keeps the legacy shape with no maxReviews field", () => {
    expect(valid(["feat/x", "note"])).toEqual({ labels: ["feat/x"], note: "note" });
  });

  test("invalid values are refused as CONSENT_MAX_REVIEWS_INVALID before any side effect", () => {
    const bad = ["", "0", "21", "-1", "1.5", "1e2", "abc", "02", "+2", "2.0", "1 2", "999999999999999999999"];
    for (const value of bad) {
      expect(refusal(["feat/x", "note", "--max-reviews", value])).toContain("CONSENT_MAX_REVIEWS_INVALID");
    }
    expect(valid(["feat/x", "note", "--max-reviews", "2"]).maxReviews).toBe(2);
  });

  test("a duplicate flag is refused", () => {
    expect(refusal(["feat/x", "note", "--max-reviews", "2", "--max-reviews", "3"])).toContain(
      "CONSENT_MAX_REVIEWS_DUPLICATE",
    );
    expect(valid(["feat/x", "note", "--max-reviews", "2"]).maxReviews).toBe(2);
  });

  test("a trailing token after the value is refused; the flag is final", () => {
    expect(refusal(["feat/x", "note", "--max-reviews", "2", "tail"])).toContain("unexpected token");
    expect(valid(["feat/x", "note", "--max-reviews", "2"]).maxReviews).toBe(2);
  });

  test("the flag before the note is refused", () => {
    expect(refusal(["feat/x", "--max-reviews", "2", "note"])).toContain("unexpected token");
    expect(valid(["feat/x", "note", "--max-reviews", "2"]).maxReviews).toBe(2);
  });

  test("a missing value is refused as CONSENT_MAX_REVIEWS_INVALID", () => {
    expect(refusal(["feat/x", "note", "--max-reviews"])).toContain("CONSENT_MAX_REVIEWS_INVALID");
    expect(refusal(["feat/x", "note", "--max-reviews", "--commit", SHA])).toContain(
      "CONSENT_MAX_REVIEWS_INVALID",
    );
    expect(valid(["feat/x", "note", "--max-reviews", "2"]).maxReviews).toBe(2);
  });

  test("budget cannot combine with --commit or --branch in either order", () => {
    const conflict = "CONSENT_MAX_REVIEWS_CANDIDATE_UNSUPPORTED";
    expect(refusal(["feat/x", "note", "--max-reviews", "2", "--commit", SHA])).toContain(conflict);
    expect(refusal(["feat/x", "note", "--commit", SHA, "--max-reviews", "2"])).toContain(conflict);
    expect(refusal(["feat/x", "note", "--max-reviews", "2", "--branch", "main"])).toContain(conflict);
    expect(refusal(["feat/x", "note", "--branch", "main", "--max-reviews", "2"])).toContain(conflict);
    // Controls: each flag alone is valid.
    expect(valid(["feat/x", "note", "--max-reviews", "2"]).maxReviews).toBe(2);
    expect(valid(["feat/x", "note", "--commit", SHA]).candidate).toEqual({ kind: "commit", sha: SHA });
  });

  test("--max-reviews is refused on consent-revoke and every other command", () => {
    expect(refusal(["feat/x", "why", "--max-reviews", "2"], "consent-revoke")).toContain(
      "CONSENT_MAX_REVIEWS_UNSUPPORTED",
    );
    expect(refusal(["feat/x", "why", "--max-reviews", "2"], "consent-list")).toContain(
      "CONSENT_MAX_REVIEWS_UNSUPPORTED",
    );
    expect(valid(["feat/x", "why"], "consent-revoke")).toEqual({ labels: ["feat/x"], note: "why" });
  });
});

// ---------------------------------------------------------------------------
// S1.9: the list renders each arm's budget and every spend.
// ---------------------------------------------------------------------------
describe("S1.9 consent list renders budget capacity and spends", () => {
  const DAY = "2026-12-13";
  const identity = (chainID: string) => ({
    chainID,
    projectID: "repo",
    label: "feat/x",
    target: "reviewStart",
    day: DAY,
  });
  const stage = {
    n: 1,
    attempt: 1,
    ref: "refs/opencode-sandbox/chain/c1/stage/1",
    commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    baseline: "main",
  };
  const budgetedRecord = {
    label: "feat/x",
    validUntil: "2026-12-13T23:59:59.999Z",
    events: [
      { event: "RECORDED", at: `${DAY}T10:00:00.000Z`, day: DAY, note: "owner", maxReviews: 2 },
      { event: "RESERVED", at: `${DAY}T11:00:00.000Z`, arm: 1, slot: 1, ...identity("chain-1") },
      {
        event: "CONSUMED",
        at: `${DAY}T11:05:00.000Z`,
        arm: 1,
        slot: 1,
        lineage: "lineage-1",
        stage,
        ...identity("chain-1"),
      },
      { event: "RESERVED", at: `${DAY}T12:00:00.000Z`, arm: 1, slot: 2, ...identity("chain-2") },
      {
        event: "CONSUME_FAILED",
        at: `${DAY}T12:05:00.000Z`,
        arm: 1,
        slot: 2,
        reason: "runtime failed",
        ...identity("chain-2"),
      },
    ],
    // A paired broker always supplies armStatus; the CLI only renders it.
    armStatus: [
      { arm: 1, capacity: 2, used: 2, remaining: 0, spendable: true, status: "active", until: "2026-12-13T23:59:59.999Z" },
    ],
  };
  const now = new Date(`${DAY}T18:00:00.000Z`);

  test("shows capacity, used slots incl. failed, remaining, status and expiry", () => {
    const rendered = formatConsentList({ projectID: "repo", records: [budgetedRecord] }).join("\n");
    expect(rendered).toContain("arm 1");
    expect(rendered).toContain("capacity 2");
    expect(rendered).toContain("used 2/2");
    expect(rendered).toContain("remaining 0");
    expect(rendered).toContain("2026-12-13T23:59:59.999Z");
    expect(rendered).toContain("active until");
  });

  test("each spend shows slot, chainID, time, terminal outcome and stage audit", () => {
    const rendered = formatConsentList({ projectID: "repo", records: [budgetedRecord] }).join("\n");
    expect(rendered).toContain("slot 1");
    expect(rendered).toContain("chain-1");
    expect(rendered).toContain("CONSUMED");
    expect(rendered).toContain("lineage-1");
    expect(rendered).toContain("stage 1.1");
    expect(rendered).toContain("aaaaaaaa");
    expect(rendered).toContain("slot 2");
    expect(rendered).toContain("chain-2");
    expect(rendered).toContain("CONSUME_FAILED");
    expect(rendered).toContain("runtime failed");
  });

  test("pending reservations count as used and are labelled pending", () => {
    const pending = {
      ...budgetedRecord,
      events: [
        { event: "RECORDED", at: `${DAY}T10:00:00.000Z`, day: DAY, note: "owner", maxReviews: 2 },
        { event: "RESERVED", at: `${DAY}T11:00:00.000Z`, arm: 1, slot: 1, ...identity("chain-1") },
      ],
      armStatus: [
        { arm: 1, capacity: 2, used: 1, remaining: 1, spendable: true, status: "active", until: "2026-12-13T23:59:59.999Z" },
      ],
    };
    const rendered = formatConsentList({ projectID: "repo", records: [pending] }).join("\n");
    expect(rendered).toContain("used 1/2");
    expect(rendered).toContain("remaining 1");
    expect(rendered).toContain("pending");
  });

  test("revoked capacity is not spendable even when unused count is nonzero", () => {
    const revoked = {
      ...budgetedRecord,
      events: [{ event: "RECORDED", at: `${DAY}T10:00:00.000Z`, day: DAY, note: "owner", maxReviews: 2 }],
      revokedAt: `${DAY}T13:00:00.000Z`,
      armStatus: [
        { arm: 1, capacity: 2, used: 0, remaining: 0, spendable: false, status: "revoked", until: "2026-12-13T23:59:59.999Z", revokedAt: `${DAY}T13:00:00.000Z` },
      ],
    };
    const rendered = formatConsentList({ projectID: "repo", records: [revoked] }).join("\n");
    expect(rendered).toContain("capacity 2");
    expect(rendered).toContain("remaining 0");
    expect(rendered).toContain("not spendable");
    expect(rendered).toContain("revoked");
  });

  test("expired capacity is not spendable even when unused count is nonzero", () => {
    const expiredRecord = {
      ...budgetedRecord,
      armStatus: [
        { arm: 1, capacity: 2, used: 0, remaining: 0, spendable: false, status: "expired", until: "2026-12-13T23:59:59.999Z" },
      ],
    };
    const rendered = formatConsentList({ projectID: "repo", records: [expiredRecord] }).join("\n");
    expect(rendered).toContain("remaining 0");
    expect(rendered).toContain("not spendable");
    expect(rendered).toContain("expired");
  });

  test("the arm summary is the broker's, not the CLI clock's", () => {
    // The broker says the arm is active with one slot left, while the CLI's
    // own clock is a week past the recorded day. Rendering must follow the
    // broker summary; an expired verdict from the CLI clock is the bug.
    const fromBroker = {
      ...budgetedRecord,
      events: [
        { event: "RECORDED", at: `${DAY}T10:00:00.000Z`, day: DAY, note: "owner", maxReviews: 2 },
        { event: "RESERVED", at: `${DAY}T11:00:00.000Z`, arm: 1, slot: 1, ...identity("chain-1") },
      ],
      armStatus: [
        { arm: 1, capacity: 2, used: 1, remaining: 1, spendable: true, status: "active", until: "2026-12-13T23:59:59.999Z" },
      ],
    };
    const active = formatConsentList({ projectID: "repo", records: [fromBroker] }).join("\n");
    expect(active).toContain("remaining 1");
    expect(active).not.toContain("not spendable");

    // Conversely the broker can mark an arm expired while the CLI clock is
    // still inside that day; its unused slots must stay unspendable.
    const denied = {
      ...budgetedRecord,
      armStatus: [
        { arm: 1, capacity: 2, used: 0, remaining: 0, spendable: false, status: "expired", until: "2026-12-13T23:59:59.999Z" },
      ],
    };
    const expired = formatConsentList({ projectID: "repo", records: [denied] }).join("\n");
    expect(expired).toContain("remaining 0");
    expect(expired).toContain("not spendable (expired)");
    expect(expired).toContain("2 unused");
  });

  const armLine = (rendered: string, arm: number): string =>
    rendered.split("\n").find((line) => line.trim().startsWith(`arm ${arm}\t`)) ?? "";

  test("a revoked historical arm is not spendable after the record is re-armed", () => {
    const historical = {
      label: "q108",
      validUntil: "2026-12-13T23:59:59.999Z",
      events: [
        { event: "RECORDED", at: "2026-12-13T09:00:00.000Z", day: "2026-12-13", note: "owner", maxReviews: 2 },
        { event: "RESERVED", at: "2026-12-13T10:00:00.000Z", arm: 1, slot: 1, chainID: "chain-old", ...identity("chain-old") },
        { event: "REVOKED", at: "2026-12-13T13:00:00.000Z", day: "2026-12-13", note: "revised", arm: 1 },
        { event: "RECORDED", at: "2026-12-13T14:00:00.000Z", day: "2026-12-13", note: "owner", maxReviews: 2 },
      ],
      armStatus: [
        { arm: 1, capacity: 2, used: 1, remaining: 0, spendable: false, status: "revoked", until: "2026-12-13T23:59:59.999Z", revokedAt: "2026-12-13T13:00:00.000Z" },
        { arm: 2, capacity: 2, used: 0, remaining: 2, spendable: true, status: "active", until: "2026-12-13T23:59:59.999Z" },
      ],
    };
    const rendered = formatConsentList({ projectID: "repo", records: [historical] }).join("\n");
    // The top-level revokedAt is cleared by the re-record; the old arm must
    // still read revoked from its own REVOKED event and refuse its unused slot.
    expect(armLine(rendered, 1)).toContain("not spendable (revoked)");
    expect(armLine(rendered, 1)).toContain("1 unused");
    expect(armLine(rendered, 2)).toContain("remaining 2");
    expect(armLine(rendered, 2)).not.toContain("not spendable");
  });

  test("the broker expires an older arm when a later day re-arms the same label", () => {
    // No hand-built summary: record on day D, re-arm on D+1, then let the
    // BROKER compute both arms' status from its own injected `now` clock.
    const root = mkdtempSync(join(tmpdir(), "consent-args-expiry-"));
    try {
      const stateDir = join(root, "state");
      const config = defaultConfig({ stateDir, projects: [{ id: "repo", path: root }] });
      const ctx = { config, store: new SessionStore(stateDir) } as unknown as OpContext;
      const dayD = new Date(2026, 11, 12, 9, 0, 0);
      const dayNext = new Date(2026, 11, 13, 9, 0, 0);
      reviewConsentRecord(ctx, "repo", { labels: ["q108"], note: "owner", maxReviews: 2, now: dayD });
      reviewConsentRecord(ctx, "repo", { labels: ["q108"], note: "owner", maxReviews: 2, now: dayNext });

      const listed = reviewConsentList(ctx, "repo", new Date(2026, 11, 13, 10, 0, 0));
      const statuses = listed.armStatus[0]!;
      expect(statuses).toHaveLength(2);
      const oldArm = statuses[0]!;
      const newArm = statuses[1]!;
      // The old arm's expiry is its OWN recorded day, never the re-arm's day.
      expect(oldArm.until).toBe(new Date(2026, 11, 12, 23, 59, 59, 999).toISOString());
      expect(oldArm.spendable).toBe(false);
      expect(oldArm.remaining).toBe(0);
      expect(newArm.spendable).toBe(true);
      expect(newArm.remaining).toBe(2);

      const rendered = formatConsentList(listed).join("\n");
      expect(armLine(rendered, 1)).toContain("not spendable (expired)");
      expect(armLine(rendered, 1)).toContain("2 unused");
      expect(armLine(rendered, 2)).toContain("remaining 2");
      expect(armLine(rendered, 2)).not.toContain("not spendable");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Q201 consent --paths grammar", () => {
  const parse = (tokens: string[], command = "consent-record") => parseConsentStatementArgs(tokens, command);

  test("--paths and --max-reviews are accepted in either order after the note", () => {
    const expected = { labels: ["q201"], note: "owner note", maxReviews: 6, paths: ["src/**", "a.ts"] };
    expect(parse(["q201", "owner", "note", "--paths", "src/**,a.ts", "--max-reviews", "6"])).toEqual(expected);
    expect(parse(["q201", "owner", "note", "--max-reviews", "6", "--paths", "src/**,a.ts"])).toEqual(expected);
  });

  test("the list is not repaired: spaces and empty items reach the broker", () => {
    expect(parse(["q201", "n", "--paths", "a, b,", "--max-reviews", "1"]).paths).toEqual(["a", " b", ""]);
  });

  test("each bad combination is a typed refusal", () => {
    const sha = "a".repeat(40);
    const cases: Array<[string[], RegExp]> = [
      [["q201", "n", "--paths", "a", "--paths", "b", "--max-reviews", "1"], /CONSENT_PATHS_DUPLICATE/],
      [["q201", "n", "--paths", "a", "--max-reviews", "1", "--paths", "b"], /CONSENT_PATHS_DUPLICATE/],
      [["q201", "n", "--paths", "a", "--max-reviews", "1", "--max-reviews", "1"], /CONSENT_MAX_REVIEWS_DUPLICATE/],
      [["q201", "n", "--paths", "a", "--commit", sha], /CONSENT_PATHS_CANDIDATE_UNSUPPORTED/],
      [["q201", "n", "--commit", sha, "--paths", "a"], /CONSENT_PATHS_CANDIDATE_UNSUPPORTED/],
      [["q201", "n", "--paths", "a"], /CONSENT_PATHS_BUDGET_REQUIRED/],
      [["q201", "n", "--paths"], /--paths requires a value/],
      [["q201", "n", "--paths", "--max-reviews", "1"], /--paths requires a value/],
      [["q201", "n", "--paths", "a", "late"], /unexpected token "late"/],
      [["q201", "n", "--paths", "a", "--max-reviews", "1", "late"], /unexpected token "late"/],
      [["--paths", "a"], /before "--paths"/],
    ];
    for (const [tokens, refusal] of cases) expect(() => parse(tokens), tokens.join(" ")).toThrow(refusal);
    expect(() => parse(["q201", "n", "--paths", "a"], "consent-revoke")).toThrow(/CONSENT_PATHS_UNSUPPORTED/);
  });

  test("consent-list output shows each pattern of each arm", () => {
    const events = [{ event: "RECORDED", at: "t", maxReviews: 2, paths: ["src/**", "a.ts"] }];
    const lines = formatConsentList({
      projectID: "repo",
      records: [{ label: "q201", validUntil: "u", events }],
      armStatus: [[{ arm: 1, capacity: 2, used: 0, remaining: 2, spendable: true, status: "active", until: "u" }]],
    });
    expect(lines).toContain("      path src/**");
    expect(lines).toContain("      path a.ts");
  });
});
