/**
 * Q102 R1b: the reviewer's pinned stage content diff, its cap, and the O4 grant of the two
 * stage reads to the broker-derived read-only orchestrator. Real git fixture; no worker runs.
 *
 * Every refusal row asserts the exact message and a positive control: a generic throw is never
 * accepted as proof that the named guard ran.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { spawnArgv } from "../src/msb.ts";
import { BrokerServer } from "../src/server.ts";
import { buildToolAdmissionOp, type OpContext } from "../src/service.ts";
import { STAGE_DIFF_MAX_BYTES, chainCreate, stageShow } from "../src/staging-chain.ts";
import type { BrokerRequestEnvelope } from "../src/types.ts";
import { ALLOWED_PAYLOAD_KEYS } from "../src/validation.ts";

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const ORCH = "gentle-orchestrator";
const REVIEWER = "stage-review";
const DIFF_REFUSAL = (n: number) =>
  `stage ${n}'s content diff is larger than the reviewer can be shown (over ${STAGE_DIFF_MAX_BYTES} bytes); reject it and rebuild it smaller`;
const OPAQUE_REFUSAL = (n: number) =>
  `stage ${n}'s content diff includes a binary or opaque change the reviewer cannot be shown; the stage cannot be approved or applied through the review path`;
const REVIEW_ONLY = (op: string) => `host read tool "${op}" is stage-review-only (STAGE_REVIEW_ONLY)`;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }).trim();
const REF = (id: string) => `refs/opencode-sandbox/chain/${id}`;

interface Env {
  ctx: OpContext & { store: { touch(id: string, patch: Record<string, unknown>): unknown } };
  repo: string;
  stateDir: string;
  base: string;
  s1: string;
  s2: string;
  chain: string;
  dispatch(operation: string, sessionID: string, payload?: unknown, agent?: string): Promise<any>;
  decide(operation: string, n: number, extra?: Record<string, unknown>, session?: string): Promise<any>;
}

/**
 * Host = main at `base`; stage 1 adds b.txt (small), stage 2 adds one file bigger than the diff cap.
 * An optional stage 3 is a binary file, a secret-shaped line whose raw patch exceeds the review
 * cap but shrinks below it after redaction, or a text file with invalid UTF-8 bytes.
 */
function fixture(readOnlyAgents: readonly string[] = [ORCH], extra: "none" | "binary" | "binary-two" | "secret" | "invalid-utf8" = "none"): Env {
  const root = mkdtempSync(join(tmpdir(), "q102-stage-diff-"));
  roots.push(root);
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "user.email", "t@local");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  const base = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "-b", "side");
  writeFileSync(join(repo, "b.txt"), "b\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "stage 1");
  const s1 = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "big.txt"), "x".repeat(STAGE_DIFF_MAX_BYTES + 4096));
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "stage 2");
  const s2 = git(repo, "rev-parse", "HEAD");
  let s3: string | undefined;
  if (extra === "binary") {
    // NUL makes git classify it as binary; 1024 bytes give a long base85 body.
    writeFileSync(join(repo, "blob.bin"), Buffer.from(Array.from({ length: 1024 }, (_, i) => (i * 37) % 256)));
  } else if (extra === "binary-two") {
    // Two binary files in one commit: a stale or missing label would break the row below.
    // A leading NUL makes git classify each as binary; 1024 bytes give a real base85 body.
    const bytes = (fill: number) => {
      const b = Buffer.alloc(1024, fill);
      b[0] = 0;
      return b;
    };
    writeFileSync(join(repo, "alpha.bin"), bytes(0x41));
    writeFileSync(join(repo, "zeta.bin"), bytes(0x5a));
  } else if (extra === "invalid-utf8") {
    // No NUL: git renders this as text. 0x80/0x81 are invalid UTF-8, so decoding is lossy.
    writeFileSync(join(repo, "weird.txt"), Buffer.from([0x66, 0x6f, 0x80, 0x81, 0x0a]));
  } else if (extra === "secret") {
    writeFileSync(join(repo, "secret.txt"), `token=${"A".repeat(100 * 1024)}\nnormal one\nnormal two\nnormal three\n`);
  }
  if (extra !== "none") {
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "stage 3 extra");
    s3 = git(repo, "rev-parse", "HEAD");
  }
  git(repo, "checkout", "-q", "main");

  const stateDir = join(root, "state");
  const server = new BrokerServer(
    defaultConfig({
      stateDir,
      projects: [{ id: "repo", path: repo }],
      readOnlyAgents: [...readOnlyAgents],
      stageReviewAgents: [REVIEWER],
    }),
  );
  const internals = server as unknown as { ctx: Env["ctx"]; dispatch(req: BrokerRequestEnvelope): Promise<unknown> };
  (internals.ctx as { git: unknown }).git = { runnerMode: "real", spawn: spawnArgv };
  const ctx = internals.ctx;
  // Assessor seam: these rows prove the gate, not clone composition.
  (ctx as unknown as { stageReviewAssess?: (chainID: string, n: number) => Promise<unknown> }).stageReviewAssess = async (chainID: string, n: number) => {
    const { stage } = await stageShow(ctx, chainID, n);
    return { status: 0, json: { review_due: false }, clonePath: "", result: stage.result };
  };
  ctx.store.touch("orch", { agent: ORCH });
  ctx.store.touch("rev", { agent: REVIEWER });
  ctx.store.touch("wrk", { agent: "worker" });
  ctx.store.touch("pm", { agent: "pm-odd" });
  const chain = chainCreate(ctx, { projectID: "repo", lane: "feature" }).id;
  git(repo, "update-ref", `${REF(chain)}/base`, base);
  git(repo, "update-ref", `${REF(chain)}/stage/1`, s1);
  git(repo, "update-ref", `${REF(chain)}/stage/2`, s2);
  if (s3 !== undefined) {
    git(repo, "update-ref", `${REF(chain)}/stage/3`, s3);
    ctx.store.touch("w3", { projectID: "repo", state: "RESULT_READY", chain: { id: chain, n: 3, baseline: s2 } });
  }
  ctx.store.touch("w1", { projectID: "repo", state: "RESULT_READY", chain: { id: chain, n: 1, baseline: base } });
  ctx.store.touch("w2", { projectID: "repo", state: "RESULT_READY", chain: { id: chain, n: 2, baseline: s1 } });

  const dispatch = (operation: string, sessionID: string, payload?: unknown, agent?: string) =>
    internals.dispatch({ version: 1, id: `t-${operation}`, operation, sessionID, payload, ...(agent === undefined ? {} : { agent }) } as BrokerRequestEnvelope) as Promise<any>;
  const results: Record<number, string> = s3 === undefined ? { 1: s1, 2: s2 } : { 1: s1, 2: s2, 3: s3 };
  const decide: Env["decide"] = (operation, n, extra = {}, session = "rev") => {
    const body: Record<string, unknown> = { chainID: chain, n, result: results[n] };
    if (operation === "stageApply") body.confirm = "APPLY";
    if (operation === "stageReject") body.note = "please split this";
    return dispatch(operation, session, { ...body, ...extra });
  };
  return { ctx, repo, stateDir, base, s1, s2, chain, dispatch, decide };
}

const decisionsFile = (e: Env) => join(e.stateDir, "chains", `${e.chain}.decisions.json`);
const history = async (e: Env, n: number): Promise<any[]> => (await stageShow(e.ctx, e.chain, n)).stage.history ?? [];

/** Everything an apply could change on the host, byte for byte. */
function hostFingerprint(repo: string): string {
  const h = createHash("sha256")
    .update(git(repo, "rev-parse", "HEAD"))
    .update(git(repo, "for-each-ref", "refs/heads", "refs/tags"))
    .update(git(repo, "status", "--porcelain=v1", "--untracked-files=all"))
    .update(readFileSync(join(repo, ".git", "index")));
  const walk = (dir: string) => {
    for (const name of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (name.name === ".git") continue;
      const p = join(dir, name.name);
      h.update(p);
      if (name.isDirectory()) walk(p);
      else h.update(readFileSync(p));
    }
  };
  walk(repo);
  return h.digest("hex");
}

/** Prove the promise refused with THIS message: any other throw fails the row. */
async function expectExactRefusal(promise: Promise<unknown>, expected: string): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught, `expected refusal: ${expected}`).toBeInstanceOf(Error);
  expect((caught as Error).message).toBe(expected);
}

function admit(e: Env, tool: string, session = "orch"): Promise<{ decision: string }> {
  return buildToolAdmissionOp(e.ctx)({ version: 1, id: "a", operation: "toolAdmission", sessionID: session, payload: { tool } } as BrokerRequestEnvelope) as Promise<{ decision: string }>;
}

/** Seed valid APPROVED events so an apply refusal can only come from the diff guard. */
function seedApprovals(e: Env): void {
  mkdirSync(join(e.stateDir, "chains"), { recursive: true });
  const at = new Date().toISOString();
  const by = { sessionID: "rev", agent: REVIEWER };
  writeFileSync(
    decisionsFile(e),
    JSON.stringify({
      events: [
        { n: 1, event: "APPROVED", result: e.s1, at, by, tier: "passive", reviewedCandidate: e.s1 },
        { n: 2, event: "APPROVED", result: e.s2, at, by, tier: "passive", reviewedCandidate: e.s2 },
      ],
    }),
  );
}

describe("the reviewer's pinned stage diff", () => {
  test("the diff equals the pinned delta and three-argument callers keep their exact shape", async () => {
    const e = fixture();
    expect(ALLOWED_PAYLOAD_KEYS.stageShow).toEqual(["chainID", "n"]); // the diff is never a request field
    const shown = await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 1 });
    expect(shown.stage).toMatchObject({ n: 1, state: "READY", result: e.s1, changedPaths: ["b.txt"] });
    expect(shown.diff.truncated).toBe(false);
    expect(shown.diff.maxBytes).toBe(STAGE_DIFF_MAX_BYTES);
    expect(shown.diff.text.trimEnd()).toBe(git(e.repo, "diff", e.base, e.s1, "--", ".").trimEnd());
    const direct = await stageShow(e.ctx, e.chain, 1);
    expect(Object.keys(direct).sort()).toEqual(["chain", "stage"]);
  });

  test("only the broker-bound reviewer gets a diff; the envelope agent claim does not", async () => {
    const e = fixture();
    const orch = await e.dispatch("stageShow", "orch", { chainID: e.chain, n: 1 });
    expect("diff" in orch).toBe(false);
    expect(orch.stage).toMatchObject({ n: 1, result: e.s1, changedPaths: ["b.txt"] }); // the read succeeded
    expect(orch.chain.id).toBe(e.chain);
    const claimed = await e.dispatch("stageShow", "orch", { chainID: e.chain, n: 1 }, REVIEWER);
    expect("diff" in claimed).toBe(false);
    expect(claimed.stage.result).toBe(e.s1); // positive control: it really was the orchestrator's read
    const reviewer = await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 1 });
    expect(reviewer.diff.truncated).toBe(false); // positive control: the diff is available to the bound reviewer
  });

  test("a BUILDING stage has no diff even for the reviewer", async () => {
    const e = fixture();
    git(e.repo, "update-ref", "-d", `${REF(e.chain)}/stage/2`);
    const shown = await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 2 });
    expect(shown.stage.state).toBe("BUILDING");
    expect(shown.stage.result).toBeUndefined();
    expect("diff" in shown).toBe(false);
  });

  test("an over-cap one-file diff is marked truncated; the small stage is the complete control", async () => {
    const e = fixture();
    const small = await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 1 });
    expect(small.diff.truncated).toBe(false);
    expect(Buffer.byteLength(small.diff.text, "utf8")).toBeLessThanOrEqual(STAGE_DIFF_MAX_BYTES);
    const big = await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 2 });
    expect(big.diff.truncated).toBe(true);
    expect(Buffer.byteLength(big.diff.text, "utf8")).toBeLessThanOrEqual(STAGE_DIFF_MAX_BYTES);
    expect(git(e.repo, "diff", e.s1, e.s2, "--", ".").startsWith(big.diff.text.trimEnd())).toBe(true); // a prefix of the pinned patch
  });

  test("a patch that fits only after redaction is complete and shows the redacted secret", async () => {
    const e = fixture([ORCH], "secret");
    const shown = await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 3 });
    expect(shown.diff.truncated).toBe(false);
    expect(Buffer.byteLength(shown.diff.text, "utf8")).toBeLessThan(STAGE_DIFF_MAX_BYTES);
    expect(shown.diff.text).toContain("token=REDACTED"); // also the redaction check on the diff field (N2)
    expect(shown.diff.text).not.toContain("A".repeat(1024));
    const overCap = await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 2 });
    expect(overCap.diff.truncated).toBe(true); // control: a genuinely over-cap stage still reports truncation
  });
});

describe("a truncated diff can neither be approved nor applied", () => {
  test("stageApprove refuses with the exact sentence, records nothing and leaves the stage READY", async () => {
    const e = fixture();
    expect(existsSync(decisionsFile(e))).toBe(false); // control: no event file yet
    await expectExactRefusal(e.decide("stageApprove", 2), DIFF_REFUSAL(2));
    expect(existsSync(decisionsFile(e))).toBe(false);
    const shown = await stageShow(e.ctx, e.chain, 2);
    expect(shown.stage.state).toBe("READY");
    expect(shown.stage.history).toBeUndefined();
    expect((await e.decide("stageApprove", 1)).state).toBe("APPROVED"); // control: the assessor and approval work
  });

  test("stageApply refuses with the exact sentence: host unchanged, no APPLYING event", async () => {
    const e = fixture();
    seedApprovals(e);
    expect((await history(e, 2)).map((x) => x.event)).toEqual(["APPROVED"]); // control: apply has an approval to act on
    const before = hostFingerprint(e.repo);
    writeFileSync(join(e.repo, "a.txt"), "temporary\n");
    expect(hostFingerprint(e.repo)).not.toBe(before); // control: the fingerprint can see a host change
    writeFileSync(join(e.repo, "a.txt"), "a\n");
    expect(hostFingerprint(e.repo)).toBe(before);
    await expectExactRefusal(e.decide("stageApply", 2), DIFF_REFUSAL(2));
    expect(hostFingerprint(e.repo)).toBe(before);
    expect((await history(e, 2)).map((x) => x.event)).toEqual(["APPROVED"]);
  });
});

describe("an undecodable diff is incomplete", () => {
  test("a valid-UTF-8 text stage is the complete control", async () => {
    const e = fixture();
    const shown = await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 1 });
    expect(shown.diff.truncated).toBe(false);
    expect(shown.diff.opaque).toBe(false);
    expect(shown.diff.text).toContain("+b");
  });

  test("a non-UTF-8 text patch is truncated and cannot be approved", async () => {
    const e = fixture([ORCH], "invalid-utf8");
    const shown = await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 3 });
    expect(shown.diff.text).toMatch(/^\+/m); // git rendered it as TEXT, not as a binary patch
    expect(shown.diff.text).not.toContain("GIT binary patch");
    expect(shown.diff.text).not.toMatch(/^Binary files .* differ$/m);
    expect(shown.diff.opaque).toBe(false);
    expect(shown.diff.truncated).toBe(true);
    await expectExactRefusal(e.decide("stageApprove", 3), DIFF_REFUSAL(3));
    expect(existsSync(decisionsFile(e))).toBe(false);
  });
});

describe("an opaque diff cannot be approved", () => {
  test("stageApprove refuses a binary change with the opaque sentence, not the size sentence", async () => {
    const e = fixture([ORCH], "binary");
    const shown = await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 3 });
    expect(shown.stage.changedPaths).toContain("blob.bin");
    expect(shown.diff.opaque).toBe(true);
    expect(shown.diff.truncated).toBe(false);
    expect(shown.diff.text).not.toContain("GIT binary patch");
    expect(shown.diff.text).not.toContain("literal ");
    expect(shown.diff.text).not.toContain("delta ");
    expect(shown.diff.text).not.toMatch(/^[A-Za-z0-9!#$%&()*+;<=>?@^_`{|}~-]{40,}$/m); // no base85 body line
    expect(shown.diff.text).toContain("[binary content omitted:");
    expect(shown.diff.text).toContain("blob.bin");
    expect(shown.diff.text).not.toMatch(/^Binary files .* differ$/m); // no bare summary as the whole content
    await expectExactRefusal(e.decide("stageApprove", 3), OPAQUE_REFUSAL(3));
    expect(existsSync(decisionsFile(e))).toBe(false);
    expect((await stageShow(e.ctx, e.chain, 3)).stage.state).toBe("READY");
    const small = await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 1 });
    expect(small.diff.opaque).toBe(false); // control: a text-only diff is showable
  });

  test("two binary files each name their own path; a stale label cannot pass", async () => {
    const e = fixture([ORCH], "binary-two");
    const shown = await e.dispatch("stageShow", "rev", { chainID: e.chain, n: 3 });
    const text: string = shown.diff.text;
    const alpha = "[binary content omitted: alpha.bin]";
    const zeta = "[binary content omitted: zeta.bin]";
    const times = (needle: string) => text.split(needle).length - 1;
    expect(times(alpha)).toBe(1);
    expect(times(zeta)).toBe(1);
    const labels = [...text.matchAll(/\[binary content omitted: ([^\]]+)\]/g)].map((m) => m[1]);
    expect(labels).toEqual(["alpha.bin", "zeta.bin"]); // the second label is not the first path
    expect(text).not.toContain("[binary content omitted: unknown path]");
    expect(shown.diff.opaque).toBe(true);
    expect(shown.diff.truncated).toBe(false);
    expect(text).not.toContain("GIT binary patch");
    expect(text).not.toContain("literal ");
    expect(text).not.toContain("delta ");
    expect(text).not.toMatch(/^[A-Za-z0-9!#$%&()*+;<=>?@^_`{|}~-]{40,}$/m);
    await expectExactRefusal(e.decide("stageApprove", 3), OPAQUE_REFUSAL(3));
    expect(existsSync(decisionsFile(e))).toBe(false);
  });
});

describe("O4: the orchestrator's two stage reads", () => {
  test("both reads are admitted through the dispatcher and tool admission", async () => {
    const e = fixture();
    const listed = await e.dispatch("stageList", "orch", { chainID: e.chain });
    expect(listed.stages).toHaveLength(2);
    const shown = await e.dispatch("stageShow", "orch", { chainID: e.chain, n: 1 });
    expect(shown.stage).toMatchObject({ n: 1, result: e.s1, changedPaths: ["b.txt"] });
    expect("diff" in shown).toBe(false);
    for (const tool of ["host_stage_list", "host_stage_show"]) expect((await admit(e, tool)).decision).toBe("allow");
    expect((await admit(e, "host_stage_approve", "orch")).decision).toBe("deny"); // control: decisions stay denied
  });

  test("the read fails closed when the orchestrator name is absent from readOnlyAgents", async () => {
    const e = fixture([]);
    expect((await e.dispatch("stageList", "rev", { chainID: e.chain })).stages).toHaveLength(2); // control: the fixture reads
    await expectExactRefusal(e.dispatch("stageList", "orch", { chainID: e.chain }), REVIEW_ONLY("stageList"));
    await expectExactRefusal(e.dispatch("stageShow", "orch", { chainID: e.chain, n: 1 }), REVIEW_ONLY("stageShow"));
  });

  test("a PM read-only agent is refused both reads while gentle-orchestrator is admitted", async () => {
    const e = fixture([ORCH, "pm-odd"]);
    await expectExactRefusal(e.dispatch("stageList", "pm", { chainID: e.chain }), REVIEW_ONLY("stageList"));
    await expectExactRefusal(e.dispatch("stageShow", "pm", { chainID: e.chain, n: 1 }), REVIEW_ONLY("stageShow"));
    expect((await e.dispatch("stageList", "orch", { chainID: e.chain })).stages).toHaveLength(2); // positive control: same server, fixed identity admitted
    expect((await e.dispatch("stageShow", "orch", { chainID: e.chain, n: 1 })).stage.result).toBe(e.s1);
  });

  test("all four decisions are refused for the orchestrator; the reviewer's approval succeeds", async () => {
    const e = fixture();
    const approve: Record<string, unknown> = { chainID: e.chain, n: 1, result: e.s1 };
    const payloads: Array<[string, Record<string, unknown>]> = [
      ["stageApprove", approve],
      ["stageReject", { chainID: e.chain, n: 1, result: e.s1, note: "please split this" }],
      ["stageApply", { chainID: e.chain, n: 1, result: e.s1, confirm: "APPLY" }],
      ["stageReconcile", { chainID: e.chain, n: 1, result: e.s1 }],
    ];
    for (const [op, payload] of payloads) {
      // A valid payload: every field is in the operation's allowlist (optional fields may be absent).
      const allowed = (ALLOWED_PAYLOAD_KEYS as Record<string, readonly string[]>)[op];
      for (const key of Object.keys(payload)) expect(allowed, `${op}: ${key}`).toContain(key);
      await expectExactRefusal(e.dispatch(op, "orch", payload), REVIEW_ONLY(op));
    }
    await expectExactRefusal(e.dispatch("stageApprove", "orch", approve, REVIEWER), REVIEW_ONLY("stageApprove")); // envelope claim cannot decide
    expect((await e.dispatch("stageApprove", "rev", approve)).state).toBe("APPROVED"); // positive control on the same payload
  });
});

describe("binary marker labels reset at each file header", () => {
  test("a binary file after a text file names its own path, not the text file's", async () => {
    const { stripBinaryBodies } = await import("../src/sandbox-result.ts");
    const patch = [
      "diff --git a/notes.txt b/notes.txt",
      "--- a/notes.txt",
      "+++ b/notes.txt",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "diff --git a/blob.bin b/blob.bin",
      "index 0000000..1111111 100644",
      "GIT binary patch",
      "literal 4",
      "LcmZQzWMT#Y01f~L",
      "",
    ].join("\n");
    const out = stripBinaryBodies(patch);
    expect(out).toContain("[binary content omitted: blob.bin]");
    expect(out).not.toContain("[binary content omitted: notes.txt]");
    expect(out).not.toContain("LcmZQzWMT#Y01f~L");
  });
});
