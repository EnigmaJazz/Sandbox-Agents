import { describe, expect, test } from "bun:test";
import { toBrokerError } from "../src/server.ts";
import { MsbError } from "../src/msb.ts";
import { ReviewMaterializeError } from "../src/review-materialize.ts";
import { ReviewRunError } from "../src/review-run.ts";
import { StateError } from "../src/state.ts";
import { CodexReviewError, ValidationError } from "../src/validation.ts";

// The end-to-end dispatch round trip is deliberately deferred to U2-2, where
// the review-materialize operation exists. This suite exercises the mapper.
describe("broker error code mapping", () => {
  test.each([
    ["review_range_ref_unresolvable", "missing ref"],
    ["review_range_diff_failed", "diff failed"],
  ])("preserves materialize code %s", (code, message) => {
    expect(toBrokerError(new ReviewMaterializeError(code, message)).code).toBe(code);
  });

  test.each([
    ["review_run_not_owned", "not owned"],
    ["review_run_byte_cap", "too large"],
  ])("preserves store code %s", (code, message) => {
    expect(toBrokerError(new ReviewRunError(code, message)).code).toBe(code);
  });

  test("keeps established mappings ahead of typed-code propagation", () => {
    const validation = new ValidationError("invalid") as ValidationError & { code: string };
    const state = new StateError("bad state") as StateError & { code: string };
    const worker = new MsbError("worker failed") as MsbError & { code: string };
    Object.defineProperty(validation, "code", { value: "custom_validation" });
    Object.defineProperty(state, "code", { value: "custom_state" });
    Object.defineProperty(worker, "code", { value: "custom_worker" });
    expect(toBrokerError(validation).code).toBe("validation");
    expect(toBrokerError(state).code).toBe("state");
    expect(toBrokerError(worker).code).toBe("worker");
  });

  test("maps an inherited typed code to internal", () => {
    // Keep the pollution local to this test; never mutate Error.prototype or Object.prototype.
    const prototype = Object.assign(new Error("boom"), { code: "review_range_ref_unresolvable" });
    const error = Object.create(prototype) as Error;
    expect(Object.hasOwn(error, "code")).toBe(false);
    expect(toBrokerError(error).code).toBe("internal");
  });

  test("propagates an own typed code", () => {
    const error = Object.assign(new Error("typed error"), { code: "review_range_ref_unresolvable" });
    expect(Object.hasOwn(error, "code")).toBe(true);
    expect(toBrokerError(error).code).toBe("review_range_ref_unresolvable");
  });

  test("maps an ordinary Error without a typed code to internal", () => {
    expect(toBrokerError(new Error("unexpected"))).toEqual({ code: "internal", message: "unexpected" });
  });

  test.each([
    ["non-string", 42],
    ["empty", ""],
    ["uppercase", "Review_Error"],
    ["space", "review error"],
    ["path separator", "review/error"],
  ])("fails closed for %s codes", (_label, code) => {
    const error = new Error("untrusted code") as Error & { code: unknown };
    error.code = code;
    expect(toBrokerError(error).code).toBe("internal");
  });

  // Q195 S19: the closed set survives the wire mapping byte-for-byte.
  const CODEX_REVIEW_CODES = [
    "codex_review_orchestrator_only",
    "codex_review_input_invalid",
    "codex_review_project_refused",
    "codex_review_spec_refused",
    "codex_review_candidate_refused",
    "codex_review_native_unavailable",
    "codex_review_native_not_approved",
    "codex_review_candidate_mismatch",
    "codex_review_test_evidence_missing",
    "codex_review_role_contract_missing",
    "codex_review_run_refused",
    "codex_review_launch_failed",
    "codex_review_timed_out",
    "codex_review_verdict_invalid",
  ];

  test.each(CODEX_REVIEW_CODES)("preserves codex-review code %s", (code) => {
    const error = new CodexReviewError(code);
    expect(error.code).toBe(code);
    expect(error.message).toBe(code);
    expect(toBrokerError(error)).toEqual({ code, message: code });
    expect(code.startsWith("CONSENT_")).toBe(false);
  });

  test("the codex-review refusal set is exactly 14 closed codes", () => {
    expect(CODEX_REVIEW_CODES).toHaveLength(14);
    expect(new Set(CODEX_REVIEW_CODES).size).toBe(14);
  });
});
