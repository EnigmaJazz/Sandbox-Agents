/**
 * Q178 S4-1a-1: the reviewer ownership gate seam (docs/upgrades/opencode-v2-operations.md).
 *
 * THE GOVERNING RULE FOR THIS SLICE: every reviewer path refuses. The lease (S4-1a-2) and the
 * attested sweep (S4-1b-1) do not exist yet, so `admit` always refuses `cleanup_blocked`. The
 * owned reviewer execution path (HTTP create/prompt/readback) is S4-1b-2 and does not exist
 * either, so even a granted decision never runs a reviewer.
 *
 * This module holds no state, reads no file and imports no filesystem or child-process module.
 * Production supplies exactly one sweep value: the frozen `UNAVAILABLE_SWEEP` below.
 *
 * Gate 1: NOT installed. Delivery is manual (S17): the USER reviews this diff and installs the
 * exact bytes by hand.
 */

/** The closed set of refusal codes this slice can emit. No free strings. */
export type ClosedCode = "cleanup_blocked" | "local_reviewer_refused";

/** The ownership gate's admission decision. */
export type DispatchDecision = { ok: true } | { ok: false; code: ClosedCode };

/** The seam later slices implement with the lease, enum, fence and sweep. */
export interface OwnershipGate {
  admit(request: { agent: string; sessionID?: string }): Promise<DispatchDecision>;
}

/**
 * The only sweep value production may supply, and it means "the sweep could not be proved".
 * It is frozen so no caller can mutate it into a clean sweep, and it is not a clean sweep.
 */
export const UNAVAILABLE_SWEEP: Readonly<{ proved: false }> = Object.freeze({ proved: false as const });

/**
 * Build the ownership gate.
 *
 * In this slice `admit` ALWAYS returns `{ ok: false, code: "cleanup_blocked" }`: the lease and
 * the attested sweep are S4-1a-2 and S4-1b-1, so ownership can never be proved. The injected
 * `sweep` is recorded for the later seam only. A caller-supplied sweep MUST NOT make `admit`
 * succeed in this slice, so the recorded value is never consulted to admit.
 */
export function createOwnershipGate(deps: { sweep?: unknown } = {}): OwnershipGate {
  // Recorded for the S4-1a-2 / S4-1b-1 seam. Deliberately not read by `admit` in this slice.
  const recordedSweep = deps.sweep;
  void recordedSweep;
  return {
    async admit(_request: { agent: string; sessionID?: string }): Promise<DispatchDecision> {
      return { ok: false, code: "cleanup_blocked" };
    },
  };
}
