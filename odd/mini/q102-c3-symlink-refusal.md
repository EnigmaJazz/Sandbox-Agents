# Plan — q102-c3-symlink-refusal (Gate 1 r1 — planner, pre-advice to be folded)

Unit: q102-c3-symlink-refusal (task Q102-C3 + corr-R3-002). Base: branch `fix/q102-c3-symlink-refusal`; the R3-001 correction candidate is installed UNCOMMITTED in this tree (observed: gate-owned validation+discard at `staging-chain.ts:665-684`, `cloneCreated` flow at `service.ts:7734`, helper test `review-clone.test.ts:600-623`). corr-R3-002 is the documented residual of that correction (`odd/mini/q102-p1-c3001-correction.md:31`), confirmed by native review lineage `review-53ca29133e9e34c8` at `broker/src/staging-chain.ts:672-676`.

## Verified code sites (observed at this tree by direct read; locate by content, line numbers drift)

- `broker/src/review-clone.ts:81-127` `ensureReviewCloneRoot` — symlink refusals: `:87-88` realpath inequality with generic message `"stateDir or one of its ancestors is a symbolic link"`; `:89` first `assertNoSymlinkAncestors`; root mkdir `:110` sets `created`; POST-CREATION re-checks `:117-126` incl. the SECOND `assertNoSymlinkAncestors(stateDir)` at `:119`. `assertNoSymlinkAncestors` `:130-139` walks segments and holds the offending path in `current`; its fail message `:137` is the same generic text. `fail()` `:17-19` throws a plain `Error` prefixed `review-clone: `; `materializeReviewClone` wraps it into `ReviewCloneError("root", …)` at `:324-325`.
- `broker/src/review-clone.ts:262-356` `materializeReviewClone` — create-only (comment `:315-320`); root ensured `:321-326` and the `created` flag is DISCARDED at `:323` (only `.root` taken); parent dirs `:327-328`; leaf `mkdirSync` `:330` (EEXIST refusal `:332-334`); `verifyReservedLeaf` `:337/342/344/354`; git legs `:339/343/346/350`. Every failure after `:330` keeps the leaf by documented create-only discipline.
- `broker/src/review-clone.ts:363-391` `removeCreatedReviewClone` — created-gate `:364` + five safety checks (escape `:368-369`, symlink/not-dir `:376-377`, unsafe mode `:379-380`, non-canonical realpath `:382-388`), `rmSync force:false` `:389`. Behaviorally UNTOUCHED by this unit.
- `broker/src/service.ts:7650-7739` `reviewStageAtClone` — materialise `:7677-7691` OUTSIDE the guard; `discardOnFailure` `:7713-7719`; guard try `:7720-7738`; `status !== 0` refusal `:7729-7730`; envelope returned AS PRODUCED `:7734` with `cloneCreated: clone.created`.
- `broker/src/service.ts:7355-7398` `assertAssessmentEnvelope` — the ONE pure validator; throws the mapped `StateError` (`STAGE_ASSESS_FAILED` / `STAGE_REVIEW_DUE`); takes the whole envelope-shaped value, returns `ReviewTier`. Its docstring `:7356-7359` is stale (predates the R3-001 move; the "same reason-mapped StateError from the helper" clause is wrong for the discard-and-return shape this unit introduces) — fix that sentence while touching the helper.
- `broker/src/staging-chain.ts:647-684` `assessStageForApproval` — race+timeout `:652-654`: the timeout REJECTS the race while the abandoned `reviewStageAtClone` keeps running; transport-mapping catch `:655-659` maps every non-StateError to `STAGE_ASSESS_FAILED` (do not touch — R1 pin from the prior correction stands); gate-owned validation + discard `:672-684` is SKIPPED entirely when the race timed out.

## B regression (corr-R3-002) — mechanism (observed)

On gate timeout the `Promise.race` at `:654` rejects and the gate throws at `:659`; the abandoned `reviewStageAtClone` keeps running. When it later completes transport-clean, the status-0 envelope is never validated (the `:672-677` block was never reached) and never discarded — the reserved leaf survives and the next `stageApprove` retry hits the EEXIST leaf refusal (`review-clone.ts:332-334`), mapped to `STAGE_ASSESS_FAILED`. This is exactly the residual documented at `q102-p1-c3001-correction.md:31`.

## Change spec

### B — helper discards a declined envelope, still returns it as produced (owner-fixed shape; do not redesign)

1. `service.ts` `reviewStageAtClone`: after the `status === 0` check, validate the envelope it is about to return with the SHARED `assertAssessmentEnvelope`. On refusal: run `discardOnFailure()` (best-effort, same try/catch-swallow shape as today) and STILL return the envelope as produced — no throw, no re-mapping. The helper declines to judge: the approval gate keeps owning the semantic refusal (it re-runs the validator and throws its own mapped `StateError`) and keeps its own discard; both discards are idempotent (`removeCreatedReviewClone` returns false when `created !== true` or the leaf is gone). Construct the return object ONCE, validate that exact object, return it — no drift between the validated and returned values.
2. Do NOT move any refusal into the helper; do NOT weaken `assertAssessmentEnvelope` (body byte-identical); do NOT touch the gate's transport-mapping catch (`:655-659`) or the gate's own refusal + discard (`:672-684`).
3. Comment at the new helper call site naming the corr-R3-002 residual (a timed-out gate's abandoned race loser must not leave its leaf behind, because the gate never observes this envelope). Fix the stale docstring sentence at `:7356-7359` to describe the discard-and-return shape.
4. Scope boundary: a VALID late envelope that loses the race still keeps its leaf — that is the pre-existing timed-out-success window (`q102-p1-c3001-correction.md:31`, first variant), owned by P1c retention; out of scope here, do not redesign.

### C3 — symlinked broker state folder is UNSUPPORTED (owner ruling)

5. KEEP every refusal. Both state-ancestry refusal sites (realpath inequality `:87-88`; ancestry walk `:130-139`) must produce a message that (i) states a symlinked broker state folder is unsupported and (ii) names the offending path. `assertNoSymlinkAncestors` names `current` directly (`:135-137`). The realpath check must never fire with a path-less message where the walk could name the offender: the writer picks the minimal ordering (walk first, or derive the offender through the same walk) that keeps refuse-before-create and preserves the observed missing-stateDir raw-error class; document the choice in the required comment. Keep the phrase "symbolic link" in both messages so existing `/symbolic link/` matchers stay valid.
6. Comment at the refusal site stating the owner ruling (symlinked state folder unsupported) — minimum documentation requirement.
7. Leak-path closure (writer MUST locate the exact path with file:line BEFORE editing and state it in the result, then reconcile with this analysis): observed ordering — every state-ancestry symlink check (once at `:89`, again at `:119`) precedes the leaf `mkdirSync` at `:330` within one call, so at the entry refusal no leaf created by THIS call can exist; the concretely identified same-call creation-then-refusal window is the POST-CREATION region `:117-126` (root created at `:110`, a refusal at `:117-126` leaks it because `materializeReviewClone` discards the `created` flag at `:323`). Close it so that nothing this call created before a refusing check survives the refusal — a created-gated, checked removal of what this call created (or an equivalent minimal close the writer documents), consistent with `removeCreatedReviewClone`'s created-discipline; NO unchecked remover; `removeCreatedReviewClone` behavior untouched. If the writer's exact-path analysis differs, implement the found path and say so.
8. The EEXIST leaf refusal (`:332-334`) names a leaf this call did NOT create — never removed (test (d) pin). Materialise-phase failures after leaf creation keep the leaf (create-only discipline stands); only the symlink refusal gets the ruling's cleanup treatment where the located leak path requires it. The gate maps `ReviewCloneError` to the generic `STAGE_ASSESS_FAILED` — that mapping is NOT extended to forward the named path (R1 pin); the named path is observable at the review-clone layer, which is what test (c) pins.

## Tests FIRST (RED before GREEN per case; RED for (b) must be the EEXIST retry failing)

(a) `broker/tests/review-clone.test.ts`: rewrite the helper-level test `:600-623` — for status-0 envelopes with `{review_due: true}` and `{risk: "medium"}`: `reviewStageAtClone` RESOLVES with the envelope as produced (json verbatim, `cloneCreated: true`) AND the leaf this call created is GONE. This flips today's leaf-EXISTS assertion at `:621`.
(b) `broker/tests/staging-stage-decisions.test.ts` (shapes: F2 test `:654-679`, timeout test `:697-704`): end-to-end — wire `stageReviewAssess` to the REAL `reviewStageAtClone` (reviewSpawn seam), set `stageReviewAssessTimeoutMs` (e.g. 25); the seam's first review call hangs on a deferred; await the first `stageApprove` rejection (timeout); resolve the deferred with an INVALID status-0 envelope (e.g. `{risk: "medium"}`); bounded in-process poll (≈≤2s) for the leaf to disappear; then the retry SUCCEEDS (approved) — not EEXIST. RED today: the leaf survives and the retry rejects with the mapped `STAGE_ASSESS_FAILED` coming from the EEXIST leaf refusal. Deterministic in-process (only the gate timer + poll loop); if the poll proves flaky, drive the discard deterministically and SAY SO in the result.
(c) `broker/tests/review-clone.test.ts`: symlinked state refused with the cause NAMED (offending path in the message, unsupported statement) and nothing the refused call created survives under the real state location; use the `materializeDirs` `realpathSync` pattern (`:218-226`) to avoid tmp-symlink flakiness.
(d) `broker/tests/review-clone.test.ts`: C3 PIN — a pre-existing root/leaf NOT created by the refused call is not removed (symlink refusal with an existing root/leaf leaves them in place).
- RED discipline: write/modify the tests against the unmodified tree, observe RED per case, then implement, then GREEN. Update the message pin at `review-clone.test.ts:169` to the new named-path message (allowed surface).

## Delivery constraints (hard pins)

- Allowed surfaces ONLY: `broker/src/review-clone.ts`, `broker/src/service.ts`, `broker/src/staging-chain.ts`, `broker/tests/review-clone.test.ts`, `broker/tests/staging-stage-decisions.test.ts`, `broker/tests/service-host-tools.test.ts` (the last only if a transport/well-formed fixture is actually affected). Any third file → STOP with NEEDS_INPUT naming it.
- S17 `broker/src/**`: staged in the sandbox result only, never committed by the writer. Everything UNCOMMITTED on `fix/q102-c3-symlink-refusal`; no commit/push/stash/rebase/branch writes; no `host_git_commit`/`host_git_push`; no untracked patch artifact.
- Budget: under 400 authored lines whole unit (forecast ≈150-200). If the honest count exceeds the forecast, report the number rather than shrinking correct code.
- Correction ceiling: ONE consolidated fresh revision maximum across findings + Gate 2 re-run.

## Verification (exact argv, cwd broker; sandbox_bash argv-only, no &&/;/pipes)

- Baseline FIRST: `bun test` before the change; record the known in-sandbox failures (5 known: 2 v2-launch + 3 EACCES/nonexistent); only those may remain.
- RED evidence per case (a)-(d) with failing test names + observed output BEFORE implementation; (b)'s RED must show the EEXIST-driven retry failure.
- GREEN focused per case; then full `bun test` (zero new failures vs baseline); then `bun build --target=bun src/main.ts` green.
- `aft_inspect` / static diagnostics pulled on the SAME initial candidate in the first post-code pass.
- The writer's result states: the exact C3 leak path with file:line (located before editing), the single-production-caller re-verification for `reviewStageAtClone` and `assertAssessmentEnvelope`, and the diff-time check that no production path consumes the helper's returned envelope without passing the gate's validation.

## Advisory selection (recorded per policy)

- `advisor-spec-pre` — compulsory for every code unit; answers whether the plan fulfils the specification strings and which edge cases are missed.
- `advisor-security-pre` — the single surface advisor: the unit moves fail-closed cleanup ownership inside the S17 broker approval chain (reserved-leaf lifecycle under a timed-out gate) and re-shapes the symlink trust-boundary refusal on the state dir. Selected over design/integration/maintainability (no API, integration or UX surface) and over testing (the test surface is owner-pinned by the test-first spec (a)-(d); a second advisor would re-litigate pinned tests).
- `planner-evidence` not used: every fact above was established by direct read (aft_zoom / read / aft_search); none by delegation.


## Revisions
- r1 2026-11-15T11:13:14Z planner: planner r1: draft merged with PM suggestions; code sites verified by direct read; pre-advice pending
