# Q195: Start one Run-bound Codex review after native approval

Base: `651751ba`, branch `plan/q195-host-codex-review`. Sources: the [judged plan](../../odd/tasks/q195-host-codex-review-judged.md), sections 2, 3, 4 and 6, and the [sandbox brief](../../odd/tasks/q195-host-codex-review/brief.md). This specification has 20 requirements.

Risk class: high

Threat model: In scope: a sandboxed agent gains host execution or arbitrary Codex prompt text through the tool; a Codex dispatch lacks a Run binding; review bypasses native approval or owner consent; a call targets another repository, Run or candidate. OUT_OF_SCOPE: hostile models, hostile Orca output, enterprise adversaries.

`gentle-orchestrator` calls `host_codex_review` once for the exact approved post-correction candidate. The broker starts one read-only Tier 4 review of the unapplied diff. The result goes to the master and the same Run inbox. The call does not grant consent or run a native review.

## U0 — Capture real contracts (Tier 2; no code)

**S1. Capture evidence before implementation.** Tier 2 supplies host captures, not invented schemas. The sandbox worker cannot read `/opt/Orca`. Capture:

- Orca: the real Run ID form; the read-only Run probe and JSON fields for open state, live dispatches and worktree path; the `worker-start --run` receipt; settled `worker-show`; and the read path and identity fields for the dispatch's `worker_done`. Confirm what `--from` does to delivery. Keep a single Run-inbox route; do not use `--from` to route the result to the master terminal.
- gentle-ai: approved STATUS for staged and direct lineages, before and after acknowledgement. Identify the recognized envelope and the authoritative approval, candidate-tree and base-tree fields. Accept post-acknowledgement status only if it still proves the same approval and trees. Otherwise the master calls the tool before acknowledgement.
- Wait: confirm whether the OpenCode tool call allows the 35-minute client budget. Use the synchronous contract in S17 if it does. If the tool cap is shorter, Tier 2 revises S17 to return the dispatch receipt; Tier 2 then delivers the verdict to the master. Record the decision before U5.

Acceptance: Tier 2 gives U2 and U4 the captured shapes and commands, confirms the Run ID form in S3, and records the acknowledgement and wait decisions. No implementation unit guesses a field or substitutes a native lifecycle action for missing proof.

## U1 — Register the tool and restrict the caller (~300 authored lines)

Files, S17-protected: `broker/src/types.ts`, `broker/src/validation.ts`, `broker/src/role-policy.ts`, `broker/src/service.ts`, `opencode/plugins/lib/tool-specs-host-ops.ts`, `opencode/plugins/lib/host-tool-approval.ts`, `opencode/plugins/lib/broker-client.ts`, `opencode/config-fragments/sandbox-permissions.jsonc`.

Owner-installed fragment: `opencode/plugins-v2/config-fragments/sandbox-permissions.jsonc`.

Tests in `broker/tests/`: `tool-admission.test.ts`, `operations-parity.test.ts`, `host-tool-approval.test.ts`, `sandbox-tools-surface.test.ts`, `fixtures/sandbox-tools-surface.json`, `sandbox-tools-call-sweep.test.ts`, `v2-config-fragments.test.ts`, `role-policy.test.ts`, `validation.test.ts`.

**S2. Shared registration.** Register tool `host_codex_review` and operation `codexReview`. Add the broker operation, guard class and payload/result types. Both adapters use the one shared host-ops spec. Its execute calls the broker. Set `OPERATION_TIMEOUT_MS.codexReview = 130_000` (launch only; U0 chose the receipt route, S17).

Acceptance: operation parity and the V1/V2 tool tests see one new tool and one operation. The surface fixture and call sweep count 54 tools, previously 53. The V2 fragment scan counts 54 tools and 26 tools that ask in code.

**S3. Exact input.** The tool takes a strict object with these four required string fields and no other keys:

| Field | Rule |
|---|---|
| `baseCommit` | Exactly `^[0-9a-f]{40}$`, not all zeros. No ref name or trimming. |
| `headCommit` | Exactly `^[0-9a-f]{40}$`, not all zeros, and different from `baseCommit`. No ref name or trimming. |
| `specPath` | Project-relative POSIX path, 1–512 bytes, ending in `.md`. No leading `/` or `-`, `..` segment, NUL or control character. |
| `runId` | Exactly `^run_[0-9a-f]{12}$` (confirmed in U0). |

The plugin sets `projectDir` from `currentProjectDirectory(ctx.directory)`. Only the plugin supplies this field to the broker. The broker payload allows exactly `projectDir`, `baseCommit`, `headCommit`, `specPath`, `runId`. It accepts no caller agent, model, effort, argv, shell text, prompt text or test output as a tool input.

Acceptance: the tool and broker boundary tests accept the exact valid shape. Missing and extra keys, wrong field types, invalid commits, path violations and invalid Run IDs fail validation. The broker returns `codex_review_input_invalid` and makes no dispatch. A model-supplied `projectDir` is not accepted by the tool.

**S4. Permission rows.** Apply the following rules. The workflow rows are a separate workflow Tier 2 handoff, not sandbox-repository edits.

| Layer | Required rule |
|---|---|
| Sandbox V1 and V2 fragments | `permission.host_codex_review = "deny"` in both `sandbox-permissions.jsonc` files. |
| Workflow V1 (`global-config/opencode.json`) | Global `permission.host_codex_review = "deny"`; `agent["gentle-orchestrator"].permission.host_codex_review = "ask"` in the existing agent block. |
| Workflow V2 | The same two keys, generated by `scripts/derive-v2-config.py --apply`. An unlisted V2 tool can be silently allowed. |
| Plugin | Use `buildCodexReviewAsk` for one `ctx.ask` per call, with `always: []`. Metadata includes both commits, spec path, Run ID and `one Codex review dispatch; not consent; not native review`. Tier 2 selects Allow once. |
| Broker | `HOST_APPROVED_MUTATION` plus explicit orchestrator-only checks at admission and dispatch. The broker is authoritative. |

Acceptance: check both deny rows and, at workflow handoff, the global deny and sole agent ask in both versions. Check one ask with the exact scope text and metadata; refusal of that ask must not call the broker operation.

**S5. Stored caller only.** Before `decide()` at admission, deny any identity that fails `isReadOnlyOrchestratorAgent`. Use the same check in a dedicated `CODEX_REVIEW_OPERATIONS` branch in `authorizeHostDispatch`. Check the broker-stored session agent, never the envelope `agent`. The stored identity must satisfy both the `gentle-orchestrator` name and membership in `readOnlyAgents`. Do not add the operation to `HOST_MUTATION_OPERATIONS` or grant it to `pm-*` roles.

Acceptance: admit and authorize the configured stored orchestrator. Deny an unbound session, another identity including `pm-*`, a name not in `readOnlyAgents` and an envelope-only claim. At dispatch, return `codex_review_orchestrator_only` for these refusals.

## U2 — Prove repository, candidate and native approval (~330 authored lines)

File, S17-protected: new `broker/src/codex-review-gate.ts`. Test: new `broker/tests/codex-review-gate.test.ts` (throwaway Git repositories and a stub status runtime).

**S6. Check repository, spec and candidate in that order.** Use `resolveCanonicalProjectRoot` to require a registered project root or approved D36 worktree. Resolve `specPath` with realpath and require a regular file inside that root, no larger than 256 KiB. Require exactly one `Threat model:` line of at most 1024 bytes. Use fixed Git argv without a shell. Require each supplied object ID to resolve to itself with `^{commit}`, resolve both trees, prove base ancestry, and require a nonempty diff.

Acceptance: a registered root and approved worktree pass with valid inputs. Check unapproved roots, absent or escaping spec paths, nonregular or oversized specs and invalid threat-model lines. Check missing or wrong-type objects, unavailable trees, unrelated history and empty diff. Assert each refusal code in S19 and no status call after any of these failures.

**S7. Select only an owned lineage and prove both trees.** Read `<stateDir>/advisor/<projectId>/external-lineages/`. Filter by the current project ID and the caller's `sessionID`. For staged review, select records with `clone.result === headCommit` and run STATUS in `clone.path`. For direct review, select records without `clone` and run STATUS at the project root. Use `buildReviewStatusArgv` with `--lineage <id>`, `--base-ref <baseCommit>` and `--committed-only`. Refuse timeout, nonzero exit, truncation, non-JSON and unknown envelopes. Require exactly one lineage with `authority.state` approved and both trees equal to `baseCommit^{tree}` and `headCommit^{tree}`. Use the U0 fields and acknowledgement decision.

Acceptance: owned staged and direct candidates pass with exact trees and their respective STATUS roots. Records for another project or session, or a different staged result, cannot authorize launch. Check no approval, multiple matching lineages, either tree mismatch, and every unavailable-status case against S19.

**S8. No authority mutation.** Do not read or write consent records. Do not create, extend, consume or reuse consent. Do not start, acknowledge, recover or abandon a native review. Native approval is the proof that the owner consent path ran.

Acceptance: compare the consent and lineage state before and after a pass and a refusal. No state changes; the runtime trace contains only the permitted STATUS probe, with no consent access.

## U3 — Build the fixed Tier 4 brief (~280 authored lines)

Files, S17-protected: new `broker/src/codex-review-brief.ts`, `broker/src/config.ts`, `broker/src/main.ts`. Test: new `broker/tests/codex-review-brief.test.ts`.

**S9. Fixed brief and role contract.** Use the broker-configured `codexReview.roleContractPath`. Default: `~/ai-workspace/workflow_optimisation-main/roles/tier-4.md`. Require a regular, nonblank file of at most 64 KiB that contains `# Tier 4: Codex`. Do not pin a digest or add a separate command-policy prefix. Build the inline brief in this order:

1. The role contract's bytes, then `## Task`.
2. The fixed task text: project root, base and head commits, both trees, `specPath` and its SHA-256. Review only the unapplied `git diff <base>..<head>`. Do not edit, commit, test, build, install, or touch consent or native review. Report each `S#`, then `PASS` or `FLAWS_FOUND`, with `file:line` findings and a `SECURITY` section.
3. The verbatim `Threat model:` line in a fenced data block, then the verbatim `Risk class:` line if present.
4. The test evidence in S10.
5. Instructions to send exactly one `orca orchestration send --type worker_done` with the dispatch-preamble IDs. Start its body with `Verdict: PASS` or `Verdict: FLAWS_FOUND` on one line.

Acceptance: compare the rendered brief with the prescribed order and contents, including the digest of the spec bytes and the unchanged selected lines. Check all invalid role-file cases for `codex_review_role_contract_missing`. No tool input supplies prompt text or another role contract.

**S10. Bound test evidence.** Read only broker-written test-run logs bound to this project and to `headCommit^{tree}`. For each runner, include runner ID, exit code, timeout flag, truncation flag, log ID and time. Pass means exit 0 with neither timeout nor truncation. Do not include raw stdout or stderr. The owner requires `codex_review_test_evidence_missing` when no bound test-run log exists.

Acceptance: include matching summaries and ignore records for another project or tree. Verify that a nonzero exit, timeout or truncation cannot appear as a pass. Seed raw output and verify it is absent from the brief. Verify the exact refusal and no Orca launch when no evidence matches.

**S11. Effort and size limits.** Use `Risk class:` to select flags:

| Risk class | Orca flags |
|---|---|
| `low` | `--model <codexModel> --effort low` |
| `medium` | No flags; Codex default. |
| `high`, missing or unknown | `--model <codexModel> --effort high` |

`codexModel` is broker config, default `gpt-6.2-sol`. Do not add a `waitMs` setting: S17 receipt mode returns at launch and does not wait for the verdict. Cap the whole brief at 64 KiB; do not launch with an oversized brief. Pass it as one argv value, not through a shell.

Acceptance: check each effort row, including absent and unknown risk. Check config defaults, a configured model, and the brief byte limit. No caller or native risk tier can override effort.

## U4 — Bind the Run and validate Orca output (~250 authored lines)

File, S17-protected: `broker/src/orca.ts`. Test: new `broker/tests/orca-codex-review.test.ts`.

**S12. Verify the existing Run.** Use the fixed `ORCA_BINARY` and a fixed read-only probe from U0. The Run must exist, be open and hold at least one live `opencode2` worker with an open dispatch, whose worktree path equals the canonical project root (Q207 S1). This is a worktree binding, not a session-to-Run ownership proof.

Acceptance: accept a matching open Run with such a worker in that worktree. Refuse a failed probe, missing or closed Run, no such worker, or matches only in other worktrees. No refusal starts a worker.

**S13. Start with fixed argv.** Use this exact argument layout without a shell:

```text
<ORCA_BINARY> orchestration worker-start --worktree path:<projectRoot> --agent codex --run <runId> --from <master terminal>
--task-title "Q195 Codex review <head short>" --spec <brief> [effort flags] --json
```

`--from` is the terminal that S12 found (Q207, `q207-launch-sender-spec.md`). Do not pass `--terminal`, `--spec-file` or caller flags. Use one attempt. Require a well-formed receipt with the requested Run and the new dispatch and task IDs.

Acceptance: compare the argv vector including the one `--spec` value. Refuse an absent binary, failed command, malformed receipt, no Run or a different Run. Assert no retry or alternative launch.

**S14. Read only the bound settlement.** Use the fixed settle probe and the dispatch's `worker_done` read path from U0. Parse only the known shapes. Ignore messages from a different dispatch, task or Run.

Acceptance: positive fixtures use the captured launch, Run, settle and report shapes. Missing linkage and shape drift fail closed. A message with the wrong dispatch, task or Run cannot settle this request or provide its verdict.

## U5 — Wire and verify the operation (~320 authored lines)

Files, S17-protected: new `broker/src/codex-review.ts`, `broker/src/server.ts`. Tests: new `broker/tests/codex-review.test.ts`, updated `broker/tests/broker-error-code.test.ts`.

**S15. First failure wins.** Wire server `case "codexReview"` to the guarded handler. For a valid envelope, check caller, repository, spec, candidate, native approval, test evidence and Run in that order. Launch only after all checks and successful brief preparation. Reject malformed inputs at the payload boundary. A call starts at most one dispatch and never retries `worker-start`.

Acceptance: record the check and spawn sequence. For each ordered failure, assert that later checks and launch do not run. The success case launches once; a launch failure makes no second attempt.

**S16. Verdict from one line of raw bound report.** (Receipt mode, S17: the broker does not read the verdict. S16 applies to the Tier 2 reader of the Codex `worker_done`; the U4 settlement reader is not wired into the operation.) Parse the bound `worker_done` body before any display cap or redaction. Require exactly one verdict line and enforce the first-line format in S9. Accept only `Verdict: PASS` or `Verdict: FLAWS_FOUND`. Reject absent, malformed, duplicate or conflicting verdict lines. Never promote a refusal to `PASS`.

Acceptance: test both valid verdicts, absent and malformed lines, duplicates including beyond the display cap, and conflicting lines. Seed a wrong-dispatch report and verify it cannot supply a verdict.

**S17. Receipt output (U0 decision, 19/12/26).** U0 chose the receipt route (`odd/tasks/q195-host-codex-review-u0-captures.md`, "Wait decision"). The broker does not wait for the verdict. After a valid `worker-start` receipt, return this shape:

```text
{
  "schema": "opencode-sandbox.codex-review-receipt/v1",
  "candidate": { "baseCommit", "headCommit", "baseTree", "headTree", "specPath", "specSha256" },
  "nativeReview": { "lineage", "authorityState" },
  "codex": { "runId", "dispatchId", "taskId", "effort" }
}
```

The receipt `codex.effort` is the `--effort` value the broker actually sent in worker-start; when no `--effort` flag is sent the receipt effort is `"default"`. Codex sends its own `worker_done` to the Run inbox. The broker sends no message and reads no verdict. The Tier 2 that owns the Run reads the verdict and tells the master. `codex_review_timed_out` covers only the launch call; `codex_review_verdict_invalid` is not used by this route and stays reserved. Acceptance: a test proves the receipt shape for a valid launch and proves that the broker makes no inbox read or send.

Acceptance: check the exact receipt envelope and its candidate, native review and Codex bindings. A launch deadline returns `codex_review_timed_out` with no retry. It does not cancel, relaunch or send a message.

**S18. Master refusal behavior.** On any refusal, stop and report the code to Tier 2. Do not retry the same candidate. On timeout, Tier 2 can still receive the verdict from the original dispatch.

Acceptance: the workflow handoff states the stop rule for all refusal codes, and documents the single inbox route and late verdict on timeout.

**S19. Closed refusal set.** Project every tool refusal with `CodexReviewError extends Error` and an own `code` property. Do not echo caller values, paths, IDs or record contents in refusal text. A refusal carries a dispatch ID only where its row allows it, and only when the broker observed one; no refusal invents an ID. Do not return a `CONSENT_*` code.

| Code | Condition |
|---|---|
| `codex_review_orchestrator_only` | Stored caller fails the orchestrator check or the session is unbound. |
| `codex_review_input_invalid` | Input shape or field fails S3. |
| `codex_review_project_refused` | Root is not registered or an approved worktree. |
| `codex_review_spec_refused` | Spec fails containment, file, size or threat-model checks. |
| `codex_review_candidate_refused` | Candidate fails object, tree, ancestry or nonempty-diff checks. |
| `codex_review_native_unavailable` | STATUS fails, times out, truncates, is not JSON or returns an unknown envelope. |
| `codex_review_native_not_approved` | No owned approved lineage, or more than one approved match. |
| `codex_review_candidate_mismatch` | Approved status does not bind the requested base and head trees. |
| `codex_review_test_evidence_missing` | No broker test-run log binds the project and head tree. |
| `codex_review_role_contract_missing` | Role contract is missing, nonregular, oversized, blank or lacks its marker. |
| `codex_review_run_refused` | Run probe fails, the Run is not open, or no live OpenCode master with an open dispatch uses this worktree. |
| `codex_review_launch_failed` | Orca binary is missing, start fails, or receipt is malformed or has an absent or different Run. |
| `codex_review_timed_out` | Launch call deadline passes before settlement. Carries the dispatch ID only when the broker observed one. |
| `codex_review_verdict_invalid` | Reserved for the settlement/verdict reader; not used by the receipt route. Carries the broker-observed dispatch ID when used. |

Acceptance: compare the closed set and verify `toBrokerError` preserves each exact wire code. Check that diagnostics do not disclose supplied values or raw process output. Check that a broker-observed dispatch ID appears only where allowed, never an invented one, and that there are no consent codes. In receipt mode `codex_review_timed_out` has no observed ID; `codex_review_verdict_invalid` stays reserved for the unused settlement reader.

## U6 — Document the contract and verification (~120 authored lines)

Files: `docs/config-manifest-host-tools.md`; S17-protected: `docs/threat-model.md`. Workflow handoff only: `global-config/opencode.json`, the derived V2 config, `roles/tier-5.md` flow and `roles/tier-2.md` step 4.

**S20. Document the tool and the accepted residual.** Add manifest section 5k and update the count to 54. Add the Q195 threat-model entry. Document the owner-accepted residual: two open Runs with live dispatches in the same worktree cannot be distinguished by stored master-session ownership. No session-to-Run record exists. Tier 2 selects Allow once for the intended Run. Do not claim stronger ownership proof.

Acceptance: inspect the manifest, the named residual, and the separate workflow handoff. Verify the handoff covers both permission versions, V2 derivation and verifier check, and the Tier 5 flow and Tier 2 step. Keep the implementation and tests for each unit under about 400 authored lines. After U0, U1–U4 can run in any order; U5 follows them and U6 is last. Run the affected broker tests per unit. Run the full broker suite on the final candidate at umask `0002`, then `0022`, never in parallel (port `4198`). Tier 4 inspects the unapplied diff and the Tier 5 evidence; Tier 4 does not run tests or builds.
