/** Q201 U1 (S1-S7): path consent record, owner proof, reload gate and the no-spend guard. */
import { afterAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { assertOwnerProof, buildOwnerProof, ensureOwnerCredential, readOwnerCredential } from "../src/owner-auth.ts";
import {
  buildReviewConsentRecordOp,
  buildReviewConsentRevokeOp,
  reserveDirectReviewConsent,
  reserveReviewConsent,
  reviewConsentList,
  reviewConsentRecord,
  reviewConsentRevoke,
} from "../src/review-consent.ts";
import type { OpContext } from "../src/service.ts";
import { SessionStore } from "../src/state.ts";
import type { BrokerRequestEnvelope } from "../src/types.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function harness() {
  const base = mkdtempSync(join(tmpdir(), "consent-paths-"));
  roots.push(base);
  const repo = join(base, "repo");
  const stateDir = join(base, "state");
  for (const dir of [repo, stateDir]) mkdirSync(dir, { recursive: true });
  const ctx = {
    config: defaultConfig({ stateDir, projects: [{ id: "repo", path: repo }] }),
    store: new SessionStore(stateDir),
  } as unknown as OpContext;
  ensureOwnerCredential(stateDir);
  const storePath = join(stateDir, "review-consent", "repo.json");
  return { repo, stateDir, ctx, storePath, secret: readOwnerCredential(stateDir) };
}
type Harness = ReturnType<typeof harness>;

const PATHS = ["broker/src/review-*.ts", "broker/tests/**"];
const TREE = "b".repeat(40);

function ownerCall(h: Harness, operation: "reviewConsentRecord" | "reviewConsentRevoke", fields: Record<string, unknown>) {
  const signed = { projectDir: h.repo, labels: ["q201"], note: "owner note", ...fields };
  const build = operation === "reviewConsentRecord" ? buildReviewConsentRecordOp : buildReviewConsentRevokeOp;
  const payload = { ...signed, ownerProof: buildOwnerProof(h.secret, operation, signed as never) };
  return build(h.ctx)({ version: 1, id: operation, operation, sessionID: "owner", payload } as BrokerRequestEnvelope);
}

const record = (h: Harness, extra: Record<string, unknown> = {}) =>
  reviewConsentRecord(h.ctx, "repo", { labels: ["q201"], note: "owner note", paths: PATHS, maxReviews: 3, ...extra });
const reserve = (h: Harness, label = "q201") =>
  reserveReviewConsent(h.ctx, { projectID: "repo", chainID: "c0123456789ab", label });
const listed = (h: Harness) => reviewConsentList(h.ctx, "repo").records;

describe("T1: record, list and revoke a path consent", () => {
  test("the owner operation stores the paths on the RECORDED event only", async () => {
    const h = harness();
    await ownerCall(h, "reviewConsentRecord", { paths: PATHS, maxReviews: 6 });
    const [stored] = listed(h);
    expect(stored!.label).toBe("q201");
    expect(Object.keys(stored!)).not.toContain("paths");
    expect(stored!.events).toHaveLength(1);
    expect(stored!.events[0]).toMatchObject({ event: "RECORDED", maxReviews: 6, paths: PATHS });
    await ownerCall(h, "reviewConsentRevoke", {});
    expect(listed(h)[0]!.events.map((e) => e.event)).toEqual(["RECORDED", "REVOKED"]);
    expect(listed(h)[0]!.events[1]!.paths).toBeUndefined();
  });

  const BAD: unknown[][] = [
    ["**"], ["*/**"], ["**/x"], ["s*/**"], ["*.md"], ["./a"], ["a/"], ["/a"], ["a/../b"], [".."], ["."], [""],
    ["a//b"], ["a,b"], ["a\nb"], ["a\u007f"], ["a?"], ["a[1]"], ["a{b}"], ["!a"], ["a\\b"],
    ["a/" + "x".repeat(255)], ["src/**", "src/**"], ["src/**", ""], [], [1],
    Array.from({ length: 65 }, (_, i) => `src/f${i}`),
  ];

  test("each bad pattern list is refused and nothing is written", async () => {
    const h = harness();
    for (const paths of BAD) {
      await expect(ownerCall(h, "reviewConsentRecord", { paths, maxReviews: 1 }), JSON.stringify(paths)).rejects.toThrow(
        /CONSENT_PATHS_INVALID/,
      );
      expect(() => record(h, { paths }), JSON.stringify(paths)).toThrow(/CONSENT_PATHS_INVALID/);
    }
    for (const paths of ["src/**", null]) {
      expect(() => record(h, { paths })).toThrow(/CONSENT_PATHS_INVALID/);
    }
    expect(existsSync(h.storePath)).toBe(false);
  });

  test("good patterns are accepted up to both limits, byte for byte", async () => {
    const h = harness();
    const paths = ["src/**", "src/*.ts", "README.md", "a/" + "x".repeat(254)];
    await ownerCall(h, "reviewConsentRecord", { paths, maxReviews: 1 });
    expect(listed(h)[0]!.events[0]!.paths).toEqual(paths);
    record(h, { labels: ["other"], paths: Array.from({ length: 64 }, (_, i) => `src/f${i}`) });
    expect(listed(h)).toHaveLength(2);
  });

  test("S3 and S4: tree label, missing budget and candidate are refused; without paths F1 stands", async () => {
    const h = harness();
    const candidate = { kind: "commit", sha: "a".repeat(40) };
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ paths: PATHS, maxReviews: 1, labels: [`q201:${TREE}`] }, /CONSENT_PATHS_TREE_LABEL/],
      [{ paths: PATHS, maxReviews: 1, labels: ["ok", `q201:${TREE}`] }, /CONSENT_PATHS_TREE_LABEL/],
      [{ paths: PATHS }, /CONSENT_PATHS_BUDGET_REQUIRED/],
      [{ paths: PATHS, candidate }, /CONSENT_PATHS_CANDIDATE_UNSUPPORTED/],
      [{ paths: PATHS, maxReviews: 1, candidate }, /CONSENT_PATHS_CANDIDATE_UNSUPPORTED/],
      [{ maxReviews: 1 }, /CONSENT_LABEL_TREE_REQUIRED/],
    ];
    for (const [fields, refusal] of cases) {
      await expect(ownerCall(h, "reviewConsentRecord", fields), String(refusal)).rejects.toThrow(refusal);
      if (!("maxReviews" in fields && !("paths" in fields))) {
        expect(() => record(h, { maxReviews: undefined, paths: undefined, ...fields })).toThrow(refusal);
      }
    }
    expect(existsSync(h.storePath)).toBe(false);
  });
});

describe("T2: the owner proof", () => {
  const secret = Buffer.alloc(32, 7);
  const now = new Date(1_800_000_000_000);
  const legacy = { projectDir: "/p", labels: ["q201"], note: "n" };
  const tag = (...extra: unknown[]) =>
    `${now.getTime()}.${createHmac("sha256", secret)
      .update(JSON.stringify(["opencode-sandbox-owner-proof-v3", "reviewConsentRecord", "/p", ["q201"], "n", now.getTime(), ...extra]))
      .digest("hex")}`;
  const sign = (fields: object) => buildOwnerProof(secret, "reviewConsentRecord", fields as never, now);

  test("proofs without paths keep their exact bytes; paths are the last element", () => {
    const candidate = { kind: "commit" as const, sha: "a".repeat(40) };
    expect(sign(legacy)).toBe(tag());
    expect(sign({ ...legacy, candidate })).toBe(tag(candidate));
    expect(sign({ ...legacy, maxReviews: 3 })).toBe(tag("3"));
    expect(sign({ ...legacy, maxReviews: 3, paths: PATHS })).toBe(tag("3", { paths: PATHS }));
  });

  test("a proof for one path list fails for another list, order or budget", () => {
    const h = harness();
    const fields = { ...legacy, maxReviews: 3, paths: PATHS };
    const proof = buildOwnerProof(h.secret, "reviewConsentRecord", fields);
    const check = (other: object) => () => assertOwnerProof(h.stateDir, "reviewConsentRecord", other as never, proof);
    expect(check(fields)).not.toThrow();
    for (const other of [
      { ...fields, paths: [PATHS[0]!] },
      { ...fields, paths: [...PATHS].reverse() },
      { ...fields, paths: undefined },
      { ...fields, maxReviews: 4 },
    ]) {
      expect(check(other)).toThrow(/OWNER_PROOF_INVALID/);
    }
  });
});

describe("T3: arms and the reload gate", () => {
  test("a second arm uses only its own paths", () => {
    const h = harness();
    record(h);
    reviewConsentRevoke(h.ctx, "repo", { labels: ["q201"], note: "re-plan" });
    record(h, { paths: ["docs/**"] });
    const openings = listed(h)[0]!.events.filter((e) => e.event === "RECORDED");
    expect(openings.map((e) => e.paths)).toEqual([PATHS, ["docs/**"]]);
    reviewConsentRevoke(h.ctx, "repo", { labels: ["q201"], note: "re-plan" });
    reviewConsentRecord(h.ctx, "repo", { labels: ["q201"], note: "no paths" });
    expect(listed(h)[0]!.events.at(-1)!.paths).toBeUndefined();
    // Positive control: the arm without paths is funded again; the earlier paths do not carry over.
    expect(reserve(h)).toMatchObject({ arm: 3 });
  });

  test("a tree-bound file written before paths loads unchanged", () => {
    const h = harness();
    const at = "2026-11-16T10:00:00.000Z";
    const bytes = JSON.stringify(
      {
        records: [
          {
            projectID: "repo",
            label: `q201:${TREE}`,
            validUntil: "2026-11-16T23:59:59.999Z",
            createdAt: at,
            note: "n",
            events: [{ event: "RECORDED", at, note: "n", day: "2026-11-16", maxReviews: 2 }],
          },
        ],
      },
      null,
      2,
    );
    mkdirSync(dirname(h.storePath), { recursive: true });
    writeFileSync(h.storePath, bytes);
    expect(listed(h)).toEqual(JSON.parse(bytes).records);
    expect(readFileSync(h.storePath, "utf8")).toBe(bytes);
  });

  test("paths on a wrong event, without a budget, with a candidate, on a tree label or bad make the store corrupt", () => {
    const h = harness();
    record(h);
    reviewConsentRevoke(h.ctx, "repo", { labels: ["q201"], note: "re-plan" });
    const good = readFileSync(h.storePath, "utf8");
    const candidate = { kind: "commit", sha: "a".repeat(40) };
    const corruptions: Array<[string, (r: any) => void]> = [
      ["on REVOKED", (r) => (r.events[1].paths = PATHS)],
      ["on RESERVED", (r) =>
        r.events.push({ event: "RESERVED", at: r.createdAt, day: r.events[0].day, chainID: "c0123456789ab",
          projectID: "repo", label: "q201", target: "reviewStart", arm: 1, slot: 1, paths: PATHS })],
      ["no maxReviews", (r) => delete r.events[0].maxReviews],
      ["event candidate", (r) => {
        r.candidate = candidate;
        r.events[0].candidate = candidate;
        delete r.events[0].maxReviews;
      }],
      ["record candidate", (r) => (r.candidate = candidate)],
      ["tree label", (r) => (r.label = `q201:${TREE}`)],
      ["bad pattern", (r) => (r.events[0].paths = ["**"])],
      ["null", (r) => (r.events[0].paths = null)],
    ];
    for (const [name, corrupt] of corruptions) {
      const parsed = JSON.parse(good);
      corrupt(parsed.records[0]);
      writeFileSync(h.storePath, JSON.stringify(parsed));
      expect(() => listed(h), name).toThrow(/corrupt review-consent record/);
    }
    writeFileSync(h.storePath, good);
    expect(listed(h)).toHaveLength(1);
  });
});

describe("U1 guard: nothing can spend a path record", () => {
  test("the plain chain label, the tree label and a direct identity fund nothing and write nothing", () => {
    const h = harness();
    record(h);
    const before = readFileSync(h.storePath, "utf8");
    expect(reserve(h)).toBeUndefined();
    expect(reserve(h, `q201:${TREE}`)).toBeUndefined();
    expect(
      reserveDirectReviewConsent(h.ctx, { projectID: "repo", identities: [{ kind: "commit", sha: "a".repeat(40) }] }),
    ).toBeUndefined();
    expect(readFileSync(h.storePath, "utf8")).toBe(before);
    // Positive control: the same call funds a plain-label record that has no paths.
    reviewConsentRecord(h.ctx, "repo", { labels: ["plain"], note: "n", maxReviews: 3 });
    expect(reserve(h, "plain")).toMatchObject({ label: "plain", slot: 1 });
  });
});
