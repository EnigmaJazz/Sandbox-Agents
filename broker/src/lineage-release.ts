/**
 * Owner-only release of an abandoned review lineage (lineage-owner-release).
 *
 * NOT INSTALLED: S17 security component (broker/src/**). The owner reviews the
 * diff and installs it by hand. No session, agent tool, plugin bridge or
 * provider call is involved: the broker-provisioned owner proof is the only
 * authority, and the typed confirmation belongs to sandboxctl.
 *
 * Guard order is fixed: input shape, owner proof, project binding, then the
 * filesystem primitive. Every refusal is a fixed token with no path, session
 * id, project id, lineage, supplied key name, record content or proof.
 */
import { isAbsolute } from "node:path";
import { releaseLineageOwner } from "./advisor-lineages.ts";
import { assertOwnerProof, OWNER_PROOF_WINDOW_MS } from "./owner-auth.ts";
import { PolicyError } from "./policy.ts";
import { classifyProjectDir } from "./sdd-service.ts";
import type { OpContext, OpHandler } from "./service.ts";
import {
  assertPayloadKeys,
  baseProjectID,
  resolveProjectID,
  ValidationError,
} from "./validation.ts";

const LINEAGE_RE = /^review-[A-Za-z0-9]{1,64}$/;
const PROJECT_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;
const REASON_MAX_BYTES = 256;

// Only these exact, path-free verifier messages keep their proof token. A
// credential diagnostic can contain token-like text inside a path, so matching
// arbitrary message content would forward that path to the caller.
const VERIFIER_PROOF_MESSAGES = new Set([
  "review consent requires the owner proof issued by sandboxctl (OWNER_PROOF_REQUIRED)",
  "owner proof is malformed (OWNER_PROOF_INVALID)",
  `owner proof is outside the ${OWNER_PROOF_WINDOW_MS} ms window (OWNER_PROOF_STALE)`,
  "owner proof does not authorize this operation and payload (OWNER_PROOF_INVALID)",
]);

interface ReleaseInput {
  projectDir: string;
  lineage: string;
  reason: string;
  ownerProof: unknown;
}

function assertInput(payload: unknown): ReleaseInput {
  // The envelope boundary and this handler both use the same fixed shape check;
  // the generic unknown-key diagnostic would echo the supplied key name.
  assertPayloadKeys("reviewLineageRelease", payload);
  const p = (payload ?? {}) as Record<string, unknown>;
  const { projectDir, lineage, reason } = p;
  if (
    typeof projectDir !== "string" || projectDir.length === 0 || !isAbsolute(projectDir) ||
    typeof lineage !== "string" || !LINEAGE_RE.test(lineage) ||
    typeof reason !== "string" || reason.length === 0 ||
    Buffer.byteLength(reason, "utf8") > REASON_MAX_BYTES || CONTROL_CHARACTERS.test(reason)
  ) {
    throw new ValidationError("lineage_release_input_invalid");
  }
  return { projectDir, lineage, reason, ownerProof: p.ownerProof };
}

function assertReleaseProof(ctx: OpContext, input: ReleaseInput): void {
  try {
    assertOwnerProof(
      ctx.config.stateDir,
      "reviewLineageRelease",
      { projectDir: input.projectDir, labels: [input.lineage], note: input.reason },
      input.ownerProof,
    );
  } catch (err) {
    // Preserve the verifier's three proof cases by exact message only. All other
    // failures (notably credential-access diagnostics with a path) become one
    // fixed refusal, so no path or secret reaches this operation's caller.
    if (err instanceof PolicyError && VERIFIER_PROOF_MESSAGES.has(err.message)) {
      throw err;
    }
    throw new PolicyError("owner proof could not be verified (OWNER_PROOF_INVALID)");
  }
}

function resolveReleaseProject(ctx: OpContext, projectDir: string): string {
  if (classifyProjectDir(ctx.config.stateDir, projectDir) === "inside") {
    throw new PolicyError("lineage_release_project_refused");
  }
  let projectId: string;
  try {
    projectId = baseProjectID(resolveProjectID(projectDir, ctx.config.projects));
  } catch {
    throw new PolicyError("lineage_release_project_refused");
  }
  if (!PROJECT_ID_RE.test(projectId)) throw new PolicyError("lineage_release_project_refused");
  return projectId;
}

export function buildReviewLineageReleaseOp(ctx: OpContext): OpHandler {
  return async (req) => {
    const input = assertInput(req.payload);
    assertReleaseProof(ctx, input);
    const projectId = resolveReleaseProject(ctx, input.projectDir);
    return releaseLineageOwner(ctx, projectId, input.lineage, input.reason);
  };
}
