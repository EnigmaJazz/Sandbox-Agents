# Plan — q102-p1-c3001-correction (Gate 1 draft r1)

## Finding and fixed direction (owner; verbatim anchor)

- **R3-001 (CRITICAL, corroborated by the provider refuter):** `broker/src/staging-chain.ts` `stageApply` refuses any APPROVED event whose `reviewedCandidate` is absent, so a stage approved before the P1c-A guard change is permanently un-appliable — and the refusal's stated remedy "re-approve the stage" is impossible because `stageApprove` refuses a stage whose decided state is already APPROVED, before any assessment runs.
- **Direction is fixed by the owner; do not redesign it:** KEEP the `stageApply` `reviewedCandidate` guard. Make the remedy real by letting `stageApprove` re-approve a stage whose newest decided state is APPROVED when the newest APPROVED event for that attempt carries no `reviewedCandidate` (a legacy approval). That re-approval runs the SAME `assessStageForApproval` path and records a NEW APPROVED event carrying `tier` and `reviewedCandidate`. An APPROVED stage whose newest APPROVED event ALREADY carries `reviewedCandidate` is refused exactly as today.

## Verified code sites (observed; locate by content, not line number — slices differ between worktree and scratch)

- `staging-chain.ts:738` — `stageApply` newest-APPROVED lookup: `loadEvents(ctx,id).filter(e => e.n===n && attemptOf(e)===attempt && e.event==="APPROVED").pop()`.
- `staging-chain.ts:741` — the P1c-A guard: `if (approved.reviewedCandidate !== result) throw new StateError('stage ${n}: the APPROVED event carries no reviewed candidate ...; re-approve the stage')`. KEEP unweakened.
- `staging-chain.ts:659-661` — `stageApprove` refuses any decided stage BEFORE clone/assessment: `const current = decidedState(loadEvents(ctx,id), n, attemptOf(stage)); if (current) throw ...`.
- `staging-chain.ts:631-653` — `assessStageForApproval`: clone-bound assessment, envelope shape via the shared pure validator, `envelope.result !== result` → STAGE_CANDIDATE_MISMATCH; returns `{tier, reviewedCandidate: result}`. Re-approval reuses this unchanged.
- `staging-chain.ts:258-262` — `decidedState` maps `APPLY_REFUSED → "APPROVED"`; so an approved-then-apply-refused legacy stage still shows decided APPROVED. The re-approval trigger must use this same `decidedState`.
- `staging-chain.ts:297-299` — `chainStages` surfaces `tier`/`reviewedCandidate` from the newest APPROVED event per attempt (`.pop()`), so the new event automatically becomes what is surfaced.

## Change spec (single correction, two files only)

- Trigger (narrow): re-approval is permitted ONLY when `current === "APPROVED"` AND the newest APPROVED event for that `(n, attempt)` has `reviewedCandidate === undefined`. Any present-but-different `reviewedCandidate`, and every REJECTED/STALE/APPLIED decided state, keeps the exact current refusal (`stage ${n} is already ${current}; only a READY stage can be approved`) with unchanged wording.
- Re-approval path: proceed to the SAME `assessStageForApproval(ctx, id, n, result)` with `result` from `decisionTarget` (still pins the decision to the stage's result commit; no new payload key; `validation.ts` untouched). On success record a NEW APPROVED event (append-only; the legacy event stays in history untouched) with `tier`, `reviewedCandidate`, `by`, and `attemptField(stage)` — byte-shape identical to today's fresh approval.
- `recordEvent` guard (`:663-666`) must be updated to mirror the new precheck: it must still refuse a concurrent conflicting decision (REJECTED/STALE/APPLIED, or a concurrent approval that now carries `reviewedCandidate`), but must accept the re-approval when the precheck condition still holds on the events it sees. The current guard unconditionally throws when a decided state exists — leaving it as-is would break the re-approval path.
- Invariants: legacy event stays in history (no rewrite, no backfill of `reviewedCandidate` into old events); the new event becomes what `chainStages` surfaces and what `stageApply`'s newest-APPROVED lookup uses; APPLIED, REJECTED and STALE stages remain refused; `decisionTarget` still pins the result commit; `assertViewComplete` and `protectedConfirmed` behave unchanged; a failed assessment on re-approval writes nothing (assessment runs before `recordEvent`) and leaves the legacy event untouched; the clone cleanup already added for post-assess failures still applies.
- Non-goals: do not weaken the guard, do not add a new payload key, do not change `assessmentTier` or the validator, no retention/threat-model work, no provider/review-lineage action of any kind.

## Tests FIRST (RED before GREEN, in this order)

1. Legacy APPROVED without `reviewedCandidate` → `stageApply` refused → `stageApprove` succeeds and records a new APPROVED with `reviewedCandidate` → `stageApply` then proceeds.
2. APPROVED carrying `reviewedCandidate` → re-approve still refused with the existing "already APPROVED" error.
3. A failed assessment during legacy re-approval leaves the decision history byte-identical (assert on the serialized/deep-equal event list, not just status) and the stage still decided APPROVED.

Method: write the three failing tests first against unmodified A, observe RED, then implement. Keep legacy fixture style (no backfill of `reviewedCandidate` into old events). Test file: `broker/tests/staging-stage-decisions.test.ts` (exists).

## Composition and delivery (hard pins)

1. Author against state A (`0b5da49c`), not the current working tree. Use a scratch copy at `0b5da49c` inside the sandbox; run the RED/GREEN cycle there. The real tree is NEVER the authoring base.
2. BEFORE touching anything, save the slices-2+3 diff as `git diff 0b5da49c -- broker/src broker/tests` from the CURRENT worktree.
3. Emit the patch as an untracked file at the repo root, `q102-p1c-r3001-correction.patch`, generated exactly as `git diff 0b5da49c -- broker/src broker/tests` from the scratch state. The owner will `git apply --cached` it onto HEAD; it MUST be an A→A' patch.
4. Prove composition in scratch copies only: confirm `git apply --check` accepts the patch on a clean `0b5da49c`; then in a clean `0b5da49c` scratch, apply the correction patch, commit as A', then apply the saved slices-2+3 diff with `git apply` and confirm it applies. If it conflicts, move the correction's code and tests to regions that do not collide and retry — the correction must not consume or reorder slice content.
5. Confirm the final tree: applying the correction patch to A and then the slices-2+3 diff must produce exactly state D + correction (empty diff against D+correction).
6. The exported sandbox result must leave the working tree at D + correction (slices 2+3 still uncommitted, plus the correction applied) AND contain the untracked patch file. Report the exported result ref and confirm both.

## Verification (report exact sandbox_bash argv form, cwd broker)

- Focused: `bun test tests/staging-stage-decisions.test.ts` (argv vector, no shell).
- Full: `bun test` — zero new failures vs the known in-sandbox baseline of five (2 `v2-launch` + 3 EACCES `/nonexistent`); measure and report the baseline before the change.
- Build: `bun build --target=bun src/main.ts` green.
- Budget: stay within the provider's 198-line correction budget; report the correction's own authored line count so the owner can check it.

## Allowed edit surfaces and constraints

- ONLY `broker/src/staging-chain.ts` and `broker/tests/staging-stage-decisions.test.ts`. If a third file must change for the tests to run, STOP and return NEEDS_INPUT naming it — do not work around it. `broker/src/**` is S17: never commit it.
- Leave everything UNCOMMITTED: no commit/push/stash/rebase/branch/worktree writes to host; no `host_git_commit`/`host_git_push`/`host_plan_write` from the writer.
- Do NOT acknowledge/correct/withdraw or otherwise drive native-review lineage `review-cb5e25b0110907b5`. Do NOT write `odd/tasks/**`. `candidate_commits=[]`; `metadata_work_unit.status=not-applicable`; `review=not-applicable` (correction uncommitted; lineage stays in correction_required until the owner commits and a re-review runs).

## Advisory selection (recorded per policy)

- `advisor-spec-pre` — compulsory for every code unit; verifies the plan fulfils the owner specification and names missed edge cases.
- `advisor-security-pre` — the single surface advisor: the change sits in the S17 broker decision chain (`staging-chain.ts`) and alters a fail-closed approval/apply invariant; security is the material surface.
- Others (design/integration/maintainability/testing) skipped: bounded two-file correction, one behaviour change with tests pinned first, no API/UX/integration surface; a second advisor is warranted only when two independent surfaces are materially affected — they are not.


## Revisions
- r1 2026-11-14T21:40:34Z planner: Planner r1: orchestrator draft + PM suggestions a-f merged; code sites verified by direct read; recordEvent-guard pin added.
