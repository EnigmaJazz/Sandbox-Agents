/**
 * Q195 U2 (S7/S8/S19): read-only native-approval proof for host_codex_review.
 *
 * Select only an owned lineage, bind a staged record to its exact derived
 * clone identity, run one STATUS probe, and require exactly one approved
 * lineage whose projection binds both candidate trees. This module never
 * writes state and never reads consent; approval is proved by the owner's
 * native status, not created here. Every refusal is a fixed S19 code with
 * the code as its entire message, so no caller value can leak through it.
 */
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { assertRepositorySafeForHostTool } from "./gitguard.ts";
import type { SpawnFn, SpawnResult } from "./msb.ts";
import type { OpContext } from "./service.ts";
import { buildReviewStatusArgv } from "./sdd-runtime.ts";
import { parseReviewClonePath, reviewCloneRoot } from "./review-clone.ts";
import { baseProjectID, CodexReviewError, PROJECT_ID_RE } from "./validation.ts";

/** Narrow context so U5 can pass a full OpContext and tests a minimal one. */
export type CodexReviewApprovalContext = Pick<OpContext, "config" | "git">;

/** The already-validated S6 facts the approval check binds against. */
export interface CodexReviewApprovalParams {
  projectID: string;
  projectRoot: string;
  baseCommit: string;
  headCommit: string;
  baseTree: string;
  headTree: string;
  sessionID: string;
}

export interface CodexReviewApprovalDeps {
  /** Test seam / U5 STATUS runtime. Never a caller-supplied runtime in U5. */
  statusSpawn?: SpawnFn;
}

export interface CodexReviewApprovalResult {
  lineage: string;
  authorityState: "approved";
}

type ApprovalCode =
  | "codex_review_native_unavailable"
  | "codex_review_native_not_approved"
  | "codex_review_candidate_mismatch";

const COMMIT_RE = /^[0-9a-f]{40}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
export const LINEAGE_RE = /^review-[A-Za-z0-9]{1,64}$/;
const OWNER_SCHEMA = "advisor-lineage-owner/v1";
const OWNER_SUFFIX = ".owner";
const OWNER_MAX_BYTES = 4096;
const STATUS_TIMEOUT_MS = 120_000;
const STATUS_SCHEMAS = new Set([
  "gentle-ai.review-integration.status/v1",
  "gentle-ai.review-integration.status/v2",
  "gentle-ai.review-integration.status/v9",
]);
const CLONE_KEYS = [
  "root", "path", "projectID", "chainID", "n", "attempt", "ref", "result",
] as const;
const CLONE_REF_RE =
  /^refs\/opencode-sandbox\/chain\/c[0-9a-f]{12}\/stage\/[1-9][0-9]*(\.[1-9][0-9]*)?$/;

function refuse(code: ApprovalCode): never {
  throw new CodexReviewError(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface CloneRecord {
  root: string;
  path: string;
  projectID: string;
  chainID: string;
  n: number;
  attempt: number;
  ref: string;
  result: string;
}
interface OwnerRecord {
  schema: string;
  sessionID: string;
  agent: string | null;
  projectId: string;
  clone?: CloneRecord;
}

function validClone(value: unknown): value is CloneRecord {
  if (!isRecord(value) || Object.keys(value).length !== CLONE_KEYS.length) return false;
  if (!CLONE_KEYS.every((key) => Object.hasOwn(value, key))) return false;
  const absolute = (v: unknown): boolean =>
    typeof v === "string" && v.length > 0 && isAbsolute(v) && !CONTROL.test(v);
  return (
    absolute(value.root) &&
    absolute(value.path) &&
    typeof value.projectID === "string" && value.projectID.length > 0 &&
    typeof value.chainID === "string" && value.chainID.length > 0 &&
    Number.isSafeInteger(value.n) && (value.n as number) > 0 &&
    Number.isSafeInteger(value.attempt) && (value.attempt as number) > 0 &&
    typeof value.ref === "string" && CLONE_REF_RE.test(value.ref) &&
    typeof value.result === "string" && COMMIT_RE.test(value.result)
  );
}

/** Read one owner record. Missing, corrupt, oversized and symlinked are absent. */
function readOwner(path: string): OwnerRecord | undefined {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > OWNER_MAX_BYTES) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (
      !isRecord(parsed) ||
      parsed.schema !== OWNER_SCHEMA ||
      typeof parsed.sessionID !== "string" ||
      parsed.sessionID.length === 0 ||
      typeof parsed.projectId !== "string" ||
      !(parsed.agent === null || typeof parsed.agent === "string")
    ) {
      return undefined;
    }
    if (parsed.clone !== undefined && !validClone(parsed.clone)) return undefined;
    return {
      schema: OWNER_SCHEMA,
      sessionID: parsed.sessionID,
      agent: parsed.agent as string | null,
      projectId: parsed.projectId,
      ...(parsed.clone === undefined ? {} : { clone: parsed.clone }),
    };
  } catch {
    return undefined;
  }
}

interface SelectedLineage {
  lineage: string;
  sessionID: string;
  statusRoot: string;
  /** Present for a staged record whose path revalidated; absent for a plain root. */
  clone?: CloneRecord;
}

/** Without `sessionID`, the records of all sessions. */
function selectLineages(
  ctx: CodexReviewApprovalContext,
  projectID: string,
  projectRoot: string,
  headCommit: string,
  sessionID?: string,
): SelectedLineage[] {
  // Broker owner records are keyed by the registered root's id, including for
  // virtual D36 worktree ids; this directory read never creates anything.
  const stateProjectID = baseProjectID(projectID);
  if (!PROJECT_ID_RE.test(stateProjectID)) return [];
  const dir = join(ctx.config.stateDir, "advisor", stateProjectID, "external-lineages");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  // Same pure, state-derived identity the broker uses in sdd-runtime's
  // resolveVerifiedRoot. No mkdir, no chmod, no fallback to an ordinary root.
  let cloneRoot: string | undefined;
  try {
    cloneRoot = reviewCloneRoot(ctx.config.stateDir);
  } catch {
    return [];
  }
  const selected: SelectedLineage[] = [];
  for (const name of names) {
    if (!name.endsWith(OWNER_SUFFIX)) continue;
    const lineage = name.slice(0, -OWNER_SUFFIX.length);
    if (!LINEAGE_RE.test(lineage)) continue;
    const owner = readOwner(join(dir, name));
    if (owner === undefined) continue;
    if (owner.projectId !== stateProjectID || (sessionID !== undefined && owner.sessionID !== sessionID)) continue;
    if (owner.clone === undefined) {
      selected.push({ lineage, sessionID: owner.sessionID, statusRoot: projectRoot });
      continue;
    }
    const clone = owner.clone;
    if (clone.result !== headCommit) continue;
    if (clone.projectID !== stateProjectID && clone.projectID !== projectID) continue;
    // A staged record is used only when its path revalidates to the exact
    // identity derived from stateDir and its own root/project/chain/stage/
    // attempt fields. A mismatch is ignored, so no STATUS runs for it.
    const parsed = parseReviewClonePath(cloneRoot, clone.path);
    if (
      parsed === undefined ||
      parsed.root !== clone.root ||
      parsed.path !== clone.path ||
      parsed.projectID !== clone.projectID ||
      parsed.chainID !== clone.chainID ||
      parsed.n !== clone.n ||
      parsed.attempt !== clone.attempt
    ) {
      continue;
    }
    try {
      if (!lstatSync(parsed.path).isDirectory()) continue;
    } catch {
      continue;
    }
    selected.push({ lineage, sessionID: owner.sessionID, statusRoot: parsed.path, clone });
  }
  selected.sort((a, b) => (a.lineage < b.lineage ? -1 : a.lineage > b.lineage ? 1 : 0));
  return selected;
}

interface StatusProof {
  state: string;
  lineage: unknown;
  projection: Record<string, unknown>;
}

async function readStatus(
  ctx: CodexReviewApprovalContext,
  deps: CodexReviewApprovalDeps | undefined,
  selected: SelectedLineage,
  baseCommit: string,
): Promise<StatusProof> {
  const unavailable = (): never => refuse("codex_review_native_unavailable");
  const argv = buildReviewStatusArgv({
    binary: ctx.config.sddRuntime.binary,
    projectRoot: selected.statusRoot,
    lineage: selected.lineage,
    baseRef: baseCommit,
    committedOnly: true,
  });
  let result: SpawnResult;
  try {
    // This start does not go through SddRuntimeExecutor, so it needs the same check for repository-local commands.
    assertRepositorySafeForHostTool(selected.statusRoot);
    result = await (deps?.statusSpawn ?? ctx.git.spawn)(argv, {
      cwd: selected.statusRoot,
      timeoutMs: STATUS_TIMEOUT_MS,
      maxOutputBytes: ctx.config.sddRuntime.outputMaxBytes,
      env: { NO_COLOR: "1" },
    });
  } catch {
    unavailable();
  }
  if (
    result.status !== 0 ||
    result.timedOut ||
    result.outputTruncated === true ||
    result.stderrTruncated === true ||
    result.stdoutLossy === true
  ) {
    unavailable();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    unavailable();
  }
  // Strict: no String() coercion. An array whose only element is a known
  // schema would otherwise stringify into an accepted envelope.
  if (
    !isRecord(parsed) ||
    typeof parsed.schema !== "string" ||
    !STATUS_SCHEMAS.has(parsed.schema)
  ) {
    unavailable();
  }
  const authority = parsed.authority;
  if (!isRecord(authority) || typeof authority.state !== "string") unavailable();
  const projection = parsed.projection;
  if (!isRecord(projection)) unavailable();
  return { state: authority.state, lineage: authority.lineage_id, projection };
}

/**
 * Prove native approval for an already-validated candidate. No write, no
 * consent access, no native lifecycle call.
 */
export async function checkCodexReviewApproval(
  ctx: CodexReviewApprovalContext,
  params: CodexReviewApprovalParams,
  deps?: CodexReviewApprovalDeps,
): Promise<CodexReviewApprovalResult> {
  const selected = selectLineages(
    ctx,
    params.projectID,
    params.projectRoot,
    params.headCommit,
    params.sessionID,
  );
  let approvedLineage: string | undefined;
  let approvedCount = 0;
  for (const candidate of selected) {
    // A failed STATUS is never masked by another lineage's approval.
    const proof = await readStatus(ctx, deps, candidate, params.baseCommit);
    if (proof.state !== "approved") continue;
    const tree = proof.projection.base_tree;
    const candidateTree = proof.projection.current_candidate_tree;
    if (
      typeof tree !== "string" || !COMMIT_RE.test(tree) || tree !== params.baseTree ||
      typeof candidateTree !== "string" ||
      !COMMIT_RE.test(candidateTree) ||
      candidateTree !== params.headTree
    ) {
      refuse("codex_review_candidate_mismatch");
    }
    approvedCount += 1;
    approvedLineage = candidate.lineage;
  }
  if (approvedCount !== 1 || approvedLineage === undefined) {
    refuse("codex_review_native_not_approved");
  }
  return { lineage: approvedLineage, authorityState: "approved" };
}

/** Q201 U5: the exact stage attempt, from broker facts only. */
export interface StageCorrectionParams {
  projectID: string;
  chainID: string;
  n: number;
  attempt: number;
  result: string;
  baseCommit: string;
  baseTree: string;
  headTree: string;
  sessionID: string;
}

export type StageCorrectionProof =
  | { kind: "proven"; lineage: string }
  | { kind: "missing" }
  | { kind: "unreadable" }
  | { kind: "no_correction"; states: string[] };

/**
 * Q201 U5 (S6-S8): prove that the native review of one exact stage attempt asks
 * for a correction. Only a record of this session with that clone identity is a
 * proof, never a plain root. An `approved` review by any session refuses. One
 * invalid STATUS result makes the whole proof unreadable. Read-only, as `checkCodexReviewApproval`.
 */
export async function checkStageCorrection(
  ctx: CodexReviewApprovalContext,
  params: StageCorrectionParams,
): Promise<StageCorrectionProof> {
  const selected = selectLineages(ctx, params.projectID, "", params.result).filter(
    ({ clone }) =>
      clone !== undefined &&
      clone.projectID === params.projectID &&
      clone.chainID === params.chainID &&
      clone.n === params.n &&
      clone.attempt === params.attempt,
  );
  if (!selected.some(({ sessionID }) => sessionID === params.sessionID)) return { kind: "missing" };
  const states: string[] = [];
  let proven: string | undefined;
  for (const candidate of selected) {
    let proof: StatusProof;
    try {
      proof = await readStatus(ctx, undefined, candidate, params.baseCommit);
    } catch {
      return { kind: "unreadable" };
    }
    if (
      proof.lineage !== candidate.lineage ||
      proof.projection.base_tree !== params.baseTree ||
      proof.projection.current_candidate_tree !== params.headTree
    ) {
      return { kind: "unreadable" };
    }
    states.push(proof.state);
    if (proof.state === "correction_required" && candidate.sessionID === params.sessionID) proven ??= candidate.lineage;
  }
  if (proven === undefined || states.includes("approved")) return { kind: "no_correction", states };
  return { kind: "proven", lineage: proven };
}
