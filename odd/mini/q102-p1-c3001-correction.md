# Plan — q102-p1-c3001-correction (Gate 1 r2 — planner, pre-advice adjudicated)

## Finding and fixed direction (owner; verbatim anchor)

- **R3-001 (CRITICAL, corroborated by the provider refuter):** `broker/src/staging-chain.ts` `stageApply` refuses any APPROVED event whose `reviewedCandidate` is absent, so a stage approved before the P1c-A guard change is permanently un-appliable — and the refusal's stated remedy "re-approve the stage" is impossible because `stageApprove` refuses a stage whose decided state is already APPROVED, before any assessment runs.
- **Direction is fixed by the owner; do not redesign it:** KEEP the `stageApply` `reviewedCandidate` guard. Make the remedy real by letting `stageApprove` re-approve a stage whose newest decided state is APPROVED when the newest APPROVED event for that attempt carries no `reviewedCandidate` (a legacy approval). That re-approval runs the SAME `assessStageForApproval` path and records a NEW APPROVED event carrying `tier` and `reviewedCandidate`. An APPROVED stage whose newest APPROVED event ALREADY carries `reviewedCandidate` is refused exactly as today.

## Verified code sites (observed; locate by content, not line number — slices differ between worktree and scratch)

- `staging-chain.ts:738` — `stageApply` newest-APPROVED lookup: `loadEvents(ctx,id).filter(e => e.n===n && attemptOf(e)===attempt && e.event==="APPROVED").pop()`.
- `staging-chain.ts:741` — the P1c-A guard: `if (approved.reviewedCandidate !== result) throw ... "re-approve the stage"`. KEEP unweakened.
- `staging-chain.ts:659-661` — `stageApprove` refuses any decided stage BEFORE clone/assessment.
- `staging-chain.ts:631-653` — `assessStageForApproval`: envelope shape via the shared pure validator, `envelope.result !== result` → STAGE_CANDIDATE_MISMATCH; returns `{tier, reviewedCandidate: result}`. Re-approval reuses this unchanged.
- `staging-chain.ts:258-262` — `decidedState` maps `APPLY_REFUSED → "APPROVED"` and returns `"APPLYING"` verbatim for APPLYING events. Both mappings are load-bearing for the trigger (see spec-pins 1-3).
- `staging-chain.ts:297-299` — `chainStages` surfaces `tier`/`reviewedCandidate` from the newest APPROVED event per attempt (`.pop()`).
- `staging-chain.ts:269-276` — `recordEvent` loads events fresh (`loadEvents`, :271), runs `guard` on that fresh read (:272), then one `writeFileAtomic` append (:275); synchronous, no interleaving within the process. The guard is the append-time check on the tail actually written.
- `staging-chain.ts:767-769` — `stageApply`'s catch records `APPLY_REFUSED` on every clean refusal (the :739/:741 throws happen before `landing = true`), so the refused legacy apply leaves an APPLY_REFUSED event and `decidedState` stays APPROVED.

## Change spec (single correction, two files only)

- **One shared pure predicate.** Factor the re-approval decision into ONE pure predicate used by both the `stageApprove` precheck and the `recordEvent` guard so they cannot drift. It must be deny-by-default.
- **Predicate (exact):** returns true only when, on the events it is given, `decidedState(events, n, attempt) === "APPROVED"` AND an existing newest APPROVED event for that `(n, attempt)` exists AND that event's `reviewedCandidate === undefined`. It must NEVER fire when no APPROVED event exists (e.g. an APPLY_REFUSED-only history must not mint a first-time approval — security-pre Finding 4).
- **Trigger use in `stageApprove`:** on the precheck, the predicate true ⇒ re-approval proceeds to the SAME `assessStageForApproval(ctx, id, n, result)` with `result` from `decisionTarget` (still pins the result commit; no new payload key; `validation.ts` untouched). The predicate false with a decided state ⇒ the EXACT current refusal `stage ${n} is already ${current}; only a READY stage can be approved`. Every decided state — REJECTED, STALE, APPLIED, and explicitly APPLYING (`decidedState` returns `"APPLYING"` verbatim; security-pre Finding 3: the plan's earlier parenthetical enumeration omitted it) — and any APPROVED whose newest APPROVED event carries a `reviewedCandidate` (including defined-but-different, the corruption signal) is refused exactly as today; no silent remediation of anomalous shapes.
- **Guard use in `recordEvent`:** the guard denies unless, on its OWN append-time fresh read (:271-272), `decidedState === undefined` (the normal fresh-approval path) or the predicate is true. It keeps refusing a concurrent conflicting decision of any kind (REJECTED/STALE/APPLIED/APPLYING, or a concurrent approval bearing `reviewedCandidate`). The precheck→append window is real because `assessStageForApproval` is async; the guard is load-bearing, not cosmetic.
- Re-approval success records a NEW APPROVED event (append-only) with `tier`, `reviewedCandidate`, `by`, and `attemptField(stage)` — byte-shape identical to today's fresh approval; `protectedConfirmed` recomputed per-invocation (legacy flag not inherited; re-approval can only strengthen the S7/S17 boundary).
- Invariants: legacy event stays in history (no rewrite, no backfill of `reviewedCandidate` into old events); the new event becomes what `chainStages` surfaces and what `stageApply`'s newest-APPROVED lookup uses; APPLIED, REJECTED and STALE stages remain refused; `decisionTarget` still pins the result commit; `assertViewComplete` behaves unchanged; a failed assessment on re-approval writes nothing (assessment precedes `recordEvent`) and leaves the legacy event untouched; the clone cleanup already added for post-assess failures still applies.
- Non-goals: do not weaken the guard, do not add a new payload key, do not change `assessmentTier` or the validator, no retention/threat-model work, no provider/review-lineage action of any kind.
- Adjudicated spec-pre CONCERN (APPLY_REFUSED interaction): allowing re-approval of a legacy-approved stage that then had a clean apply-refusal is consistent with the owner direction (the stage remains decided APPROVED; APPLY_REFUSED is not APPLIED); the plan keeps it and test 1 asserts the flow explicitly. No owner re-confirmation needed.

## Tests FIRST (RED before GREEN, in this order; additions sized to the 198-line budget)

1. Legacy APPROVED without `reviewedCandidate` → `stageApply` refused (assert the APPLY_REFUSED event recorded by the clean-refusal catch) → `stageApprove` succeeds and records a new APPROVED with `reviewedCandidate === result` and `tier` present (no new payload keys) → `stageApply` then proceeds. Content assertions folded here (security-pre 7g).
2. APPROVED carrying `reviewedCandidate` → re-approve still refused with the existing "already APPROVED" error.
3. A failed assessment during legacy re-approval leaves the decision history byte-identical (snapshot the serialized decisions file before, deep-equal after — not just status) and the stage still decided APPROVED.
4. Required regression pins (small assertions, budget permitting; in priority order): (a) double-approve refused once the newest APPROVED bears `reviewedCandidate` (audit integrity); (b) REJECTED/STALE/APPLIED refusal regression (one case each or parametrized); (c) attempt scoping: a legacy APPROVED on attempt k neither re-opens nor blocks attempt k±1 — the scan must be `(n, attempt)`-scoped; (d) APPLYING-decided stage refused at the precheck. Non-required (may exceed budget; note if skipped): defined-but-mismatched `reviewedCandidate` refusal, moved-ref variant folded into test 3.
- Method: write the tests first against unmodified A, observe RED, then implement. Keep legacy fixture style (no backfill of `reviewedCandidate` into old events). Test file: `broker/tests/staging-stage-decisions.test.ts` (exists).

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

## Advisory selection and adjudication (recorded per policy)

- `advisor-spec-pre` — compulsory for every code unit. RAW verdict: SATISFIES_SPEC; one CONCERN (APPLY_REFUSED interaction) adjudicated above as consistent with owner intent; one non-required test suggestion noted in the test list.
- `advisor-security-pre` — the single surface advisor: the change sits in the S17 broker decision chain and alters a fail-closed approval/apply invariant. RAW verdict: NO_SECURITY_BLOCKERS; all four required-before-implementation items are folded into this r2 (shared pure predicate; existing-newest-APPROVED-event requirement incl. the APPLY_REFUSED-only-history edge; APPLYING explicitly refused; extended test pins). Its two evidence gaps were closed by direct reads (recordEvent :269-276; stageApply clean-refusal catch :767-769) — both observed, not assumed.
- Others (design/integration/maintainability/testing) skipped: bounded two-file correction, one behaviour change with tests pinned first, no API/UX/integration surface; a second advisor is warranted only when two independent surfaces are materially affected — they are not.


## Revisions
- r1 2026-11-14T21:40:34Z planner: Planner r1: orchestrator draft + PM suggestions a-f merged; code sites verified by direct read; recordEvent-guard pin added.
- r2 2026-11-14T21:46:56Z planner: Planner r2: folded RAW spec-pre and security-pre findings (shared predicate, APPLYING, APPLY_REFUSED-only edge, extended tests); closed both evidence gaps by direct read.
