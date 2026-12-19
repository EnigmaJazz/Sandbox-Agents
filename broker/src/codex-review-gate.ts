/**
 * Q195 U2 (S6/S8/S19): read-only authorization gate for host_codex_review.
 *
 * Order is fixed: registered root -> contained spec -> exact candidate ->
 * owned native approval. The first failure wins. Nothing is written: no state
 * directory is created, no consent record is read, and no native review is
 * started, acknowledged or recovered. Every refusal is a fixed S19 code with
 * the code as its entire message, so no caller value can leak through it.
 *
 * S7 lives in codex-review-approval.ts; it is called only after every S6
 * check passes, so no STATUS probe can run for a refused repository, spec or
 * candidate.
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { SpawnFn, SpawnResult } from "./msb.ts";
import { resolveCanonicalProjectRoot } from "./service.ts";
import { CodexReviewError } from "./validation.ts";
import {
  checkCodexReviewApproval,
  type CodexReviewApprovalContext,
} from "./codex-review-approval.ts";

export type {
  CodexReviewApprovalContext,
  CodexReviewApprovalDeps,
  CodexReviewApprovalParams,
  CodexReviewApprovalResult,
} from "./codex-review-approval.ts";

/** Narrow context so U5 can pass a full OpContext and tests a minimal one. */
export type CodexReviewGateContext = CodexReviewApprovalContext;

export interface CodexReviewGateInput {
  projectDir: string;
  baseCommit: string;
  headCommit: string;
  /** Project-relative POSIX path; validated again here (S6). */
  specPath: string;
  /** Accepted but unused by the gate; the Run is bound in U4. */
  runId?: string;
  sessionID: string;
}

export interface CodexReviewGateDeps {
  /** Test seam / U5 STATUS runtime. Git always uses ctx.git.spawn. */
  statusSpawn?: SpawnFn;
}

export interface CodexReviewGateResult {
  projectID: string;
  projectRoot: string;
  baseCommit: string;
  headCommit: string;
  baseTree: string;
  headTree: string;
  specPath: string;
  /** Exact file bytes, retained for the U3 brief digest. */
  specBytes: Buffer;
  specSha256: string;
  lineage: string;
  authorityState: "approved";
}

type GateCode =
  | "codex_review_project_refused"
  | "codex_review_spec_refused"
  | "codex_review_candidate_refused";

const COMMIT_RE = /^[0-9a-f]{40}$/;
const ZERO_COMMIT = "0".repeat(40);
const CONTROL = /[\u0000-\u001f\u007f]/;
const SPEC_MAX_BYTES = 262_144;
const THREAT_MAX_BYTES = 1024;
const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_OUTPUT_BYTES = 64 * 1024;

function refuse(code: GateCode): never {
  throw new CodexReviewError(code);
}

/** Strict containment: equality and every parent spelling are refused. */
function strictWithin(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate);
  return (
    rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
  );
}

function readSpec(
  projectRoot: string,
  specPath: unknown,
): { bytes: Buffer; specSha256: string } {
  try {
    if (
      typeof specPath !== "string" ||
      specPath.length === 0 ||
      Buffer.byteLength(specPath, "utf8") > 512 ||
      CONTROL.test(specPath) ||
      specPath.startsWith("/") ||
      specPath.startsWith("-") ||
      !specPath.endsWith(".md") ||
      specPath.split("/").includes("..")
    ) {
      throw new Error("spec path");
    }
    const lexical = resolve(projectRoot, specPath);
    if (!strictWithin(projectRoot, lexical)) throw new Error("spec lexical root");
    const real = realpathSync(lexical);
    if (!strictWithin(projectRoot, real)) throw new Error("spec real root");
    const stat = lstatSync(real);
    if (!stat.isFile() || stat.size > SPEC_MAX_BYTES) throw new Error("spec file");
    const fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const buffer = Buffer.alloc(SPEC_MAX_BYTES + 1);
      let read = 0;
      while (read < buffer.length) {
        const count = readSync(fd, buffer, read, buffer.length - read, read);
        if (count === 0) break;
        read += count;
      }
      if (read > SPEC_MAX_BYTES) throw new Error("spec bytes");
      const bytes = buffer.subarray(0, read);
      const decoded = bytes.toString("utf8");
      const text = decoded.startsWith("\ufeff") ? decoded.slice(1) : decoded;
      const threats = text.split(/\r?\n/).filter((line) => line.startsWith("Threat model:"));
      if (
        threats.length !== 1 ||
        Buffer.byteLength(threats[0]!, "utf8") > THREAT_MAX_BYTES
      ) {
        throw new Error("threat model line");
      }
      return { bytes, specSha256: createHash("sha256").update(bytes).digest("hex") };
    } finally {
      closeSync(fd);
    }
  } catch {
    return refuse("codex_review_spec_refused");
  }
}

/** One fixed git vector. Any failure is the same candidate refusal. */
async function gitRun(
  ctx: CodexReviewGateContext,
  projectRoot: string,
  args: readonly string[],
): Promise<SpawnResult | null> {
  try {
    const result = await ctx.git.spawn(["git", ...args], {
      cwd: projectRoot,
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutputBytes: GIT_MAX_OUTPUT_BYTES,
    });
    if (result.timedOut || result.outputTruncated === true || result.stdoutLossy === true) {
      return null;
    }
    return result;
  } catch {
    return null;
  }
}

async function checkCandidate(
  ctx: CodexReviewGateContext,
  projectRoot: string,
  baseCommit: unknown,
  headCommit: unknown,
): Promise<{ baseTree: string; headTree: string }> {
  const bad = (): never => refuse("codex_review_candidate_refused");
  if (
    typeof baseCommit !== "string" ||
    typeof headCommit !== "string" ||
    !COMMIT_RE.test(baseCommit) ||
    !COMMIT_RE.test(headCommit) ||
    baseCommit === ZERO_COMMIT ||
    headCommit === ZERO_COMMIT ||
    baseCommit === headCommit
  ) {
    bad();
  }
  const base = baseCommit as string;
  const head = headCommit as string;
  const resolveId = async (id: string, kind: "commit" | "tree"): Promise<string> => {
    const result = await gitRun(ctx, projectRoot, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${id}^{${kind}}`,
    ]);
    if (result === null || result.status !== 0) bad();
    const value = result.stdout.trim();
    if (kind === "commit" ? value !== id : !COMMIT_RE.test(value)) bad();
    return value;
  };
  if ((await resolveId(base, "commit")) !== base) bad();
  if ((await resolveId(head, "commit")) !== head) bad();
  const baseTree = await resolveId(base, "tree");
  const headTree = await resolveId(head, "tree");

  const ancestor = await gitRun(ctx, projectRoot, [
    "merge-base",
    "--is-ancestor",
    base,
    head,
  ]);
  if (ancestor === null || ancestor.status !== 0) bad();

  const diff = await gitRun(ctx, projectRoot, [
    "diff",
    "--quiet",
    "--no-ext-diff",
    "--no-textconv",
    base,
    head,
    "--",
  ]);
  if (diff === null || diff.status !== 1) bad();
  return { baseTree, headTree };
}

/**
 * Run the full read-only gate. No write, no consent access, no native
 * lifecycle call. `runId` is accepted for shape compatibility only.
 */
export async function checkCodexReviewGate(
  ctx: CodexReviewGateContext,
  input: CodexReviewGateInput,
  deps?: CodexReviewGateDeps,
): Promise<CodexReviewGateResult> {
  let projectID: string;
  let projectRoot: string;
  try {
    const resolved = resolveCanonicalProjectRoot(ctx, input.projectDir);
    projectID = resolved.projectID;
    projectRoot = resolved.projectRoot;
    // The canonical helper compares realpaths, so a symlink alias of the
    // registered root would otherwise pass. The claimed path itself must be
    // the real directory, never an alias.
    if (
      typeof input.projectDir !== "string" ||
      resolve(input.projectDir) !== realpathSync(input.projectDir) ||
      !lstatSync(input.projectDir).isDirectory()
    ) {
      return refuse("codex_review_project_refused");
    }
  } catch {
    return refuse("codex_review_project_refused");
  }

  const { bytes, specSha256 } = readSpec(projectRoot, input.specPath);
  const { baseTree, headTree } = await checkCandidate(
    ctx,
    projectRoot,
    input.baseCommit,
    input.headCommit,
  );

  // S7 runs only after every S6 check has passed. A repository, spec or
  // candidate refusal therefore cannot reach the STATUS runtime.
  const approval = await checkCodexReviewApproval(
    ctx,
    {
      projectID,
      projectRoot,
      baseCommit: input.baseCommit,
      headCommit: input.headCommit,
      baseTree,
      headTree,
      sessionID: input.sessionID,
    },
    deps === undefined ? undefined : { statusSpawn: deps.statusSpawn },
  );

  return {
    projectID,
    projectRoot,
    baseCommit: input.baseCommit,
    headCommit: input.headCommit,
    baseTree,
    headTree,
    specPath: input.specPath,
    specBytes: bytes,
    specSha256,
    lineage: approval.lineage,
    authorityState: approval.authorityState,
  };
}
