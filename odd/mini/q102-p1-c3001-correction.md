# Plan — q102-p1-c3001-correction (Gate 1 r3 — planner, pre-advice dispatched)

Unit: q102-p1c-slice3-r3001-correction (task R3-001). Base: branch feat/q102-p1c-review-trigger @ 57d6fa0d3c3944f12ddaf7f48cd5b05db4b3e4a5 (clean). This revision replaces the previous unit's plan (legacy re-approval correction, delivered per tracker r320-321).

## Finding and fixed direction (owner; verbatim anchor)

- The committed slice-3 put the semantic envelope refusal inside `reviewStageAtClone` (service.ts:7730), so the DIRECT helper refuses the same envelopes the approval gate refuses. Owner-fixed direction, do not redesign: (1) `reviewStageAtClone` returns the assessment AS PRODUCED; remove the `assertAssessmentEnvelope` policy refusal there, keeping transport/runtime refusals (nonzero status, truncation, spawn errors). (2) The approval gate `assessStageForApproval` owns the WHOLE semantic refusal. (3) F2 MANDATORY: the gate's semantic refusal must discard the clone this call reserved. (4) `removeCreatedReviewClone` is narrowed to the structural minimum it reads; all five safety checks stay; no unchecked path remover. (5) `cloneCreated?: boolean` flows to the gate via an OPTIONAL field, set from the materialiser's `created` flag, defaulting to not-created so existing stubs compile and can never trigger deletion; removal is best-effort and never masks the refusal. (6) The `STAGE_CANDIDATE_MISMATCH` refusal discards on the same path. (7) DIRECT helper test fixtures are restored to baseline where the slice-3 edit only served the moved validation.

## Verified code sites (observed at 57d6fa0 by direct read; locate by content, line numbers drift)

- `broker/src/service.ts:7646-7736` `reviewStageAtClone`: validation 7651-7670; materialise 7672-7686; `reviewSpawn` seam refusals (spawn error 7695-7697, truncation 7699-7700); `discardOnFailure` 7709-7715; guard 7716-7735; `assertAssessmentEnvelope(assessed)` at 7730; single production return at 7731.
- `broker/src/service.ts:7637-7643` `StageReviewCloneResult { status, json, clonePath, result }`. Verified: ONE production construction site (the 7731 return); test literals construct it in `staging-stage-decisions.test.ts`.
- `broker/src/staging-chain.ts:646-668` `assessStageForApproval`: seam fallback at 647 — the ONLY production caller of `reviewStageAtClone` (verified: no other production import/use; sdd-runtime.ts:996 is a comment); race+timeout 651-661; StateError rethrow 657; `assertAssessmentEnvelope(envelope)` at 664; `STAGE_CANDIDATE_MISMATCH` at 666. Imports from service.ts at 36-56; the gate needs a NEW import of `removeCreatedReviewClone` from review-clone.ts.
- `broker/src/review-clone.ts:363-391` `removeCreatedReviewClone` reads ONLY `clone.created` (364) and `clone.path` (366). Five safety checks: created-gate, path-escape (368-369), symlink/not-directory (376-377), unsafe mode (379-380), non-canonical realpath (382-388). Narrowing the PARAMETER TYPE to `{ path, created }` changes nothing it reads.
- `broker/src/review-clone.ts:261-356` `materializeReviewClone` is strictly create-only (EEXIST refusal at 332-333): a reserved leaf that is not discarded permanently blocks stageApprove retries with a leaf-phase ReviewCloneError. This is why F2's discard is load-bearing.
- `broker/src/service.ts:7355-7398` `assertAssessmentEnvelope` is UNCHANGED and stays exported; after the move its only production caller is the gate.

## Change spec

1. `service.ts` `reviewStageAtClone`: delete the `assertAssessmentEnvelope` call (7730) and its framing comment; the helper returns `{ status, json, clonePath, result, cloneCreated: clone.created }`. KEEP: the reviewSpawn seam refusals, the `status !== 0` refusal (7725-7726), the executor constructor inside the guard (7717-7723), and `discardOnFailure` + catch for transport/runtime failures.
2. `review-clone.ts` `removeCreatedReviewClone`: narrow the parameter type to a minimal structural interface (`{ path: string; created: boolean }`). NO behavioural change; all five safety checks stay; there is NO unchecked path remover.
3. `service.ts` `StageReviewCloneResult`: add OPTIONAL `cloneCreated?: boolean`, documented as set only from the materialiser's `created` flag. Undefined means not-created: existing stubs compile unchanged and can never trigger deletion (the gate tests `cloneCreated === true` only).
4. `staging-chain.ts` `assessStageForApproval`: after a successful assess call the gate owns the semantic refusal:
   - `assertAssessmentEnvelope(envelope)` refusal → best-effort discard, then rethrow the SAME `StateError` (reason forwarded verbatim).
   - `envelope.result !== result` → `STAGE_CANDIDATE_MISMATCH` refusal → best-effort discard on the same path.
   - Discard: `removeCreatedReviewClone(ctx.config.stateDir, { path: envelope.clonePath, created: envelope.cloneCreated === true })`; a discard failure must never mask the refusal (best-effort, matching the helper's current catch-and-swallow).
   - The transport-mapping catch (654-658) and the StateError rethrow stay exactly as today (a seam-provided StateError and any non-StateError map as before).
5. Invariants: on SUCCESS the leaf is kept (today's invariant); a seam/stub envelope (cloneCreated undefined) never deletes; a clone this call did not create is never removed (`removeCreatedReviewClone` returns false for `created !== true`); the helper's own catch keeps discarding on transport/runtime failure; the validator and `assessmentTier` are byte-identical; no new payload keys; `validation.ts` untouched.
6. Known residual (documented, NOT fixed here): if the gate's assessment race times out but the abandoned in-flight helper call later completes transport-clean with a semantically invalid envelope, no discard runs for it and the reserved leaf persists until the P1c retention path handles it. The window already exists today for a timed-out success (leaf kept, retry hits EEXIST); the move adds only the semantic-invalid late-completion variant. Record it as a P1c retention follow-up in the tracker at delivery.

## Tests FIRST (RED before GREEN, per case)

(a) `broker/tests/review-clone.test.ts`: rewrite the helper-level test 601-641 to the new contract — `reviewStageAtClone` RESOLVES (no StateError) for a status-0 envelope with `review_due: true` and for one with no boolean `review_due`; the resolved envelope carries the json as produced and `cloneCreated === true`; the leaf EXISTS after each (the helper keeps it; the gate discards).
(b) `broker/tests/staging-stage-decisions.test.ts`: the existing F2 test 654-674 already has the correct shape (stageReviewAssess wired to the real `reviewStageAtClone` + reviewSpawn seam); extend it — gate refusal on a semantically invalid assessment discards the created clone end-to-end: stageApprove refused once with the mapped reason, leaf gone, stage still READY, second stageApprove succeeds and recreates the leaf; add a `review_due: true` case if budget allows.
(c) `staging-stage-decisions.test.ts`: `STAGE_CANDIDATE_MISMATCH` refuses AND discards — envelope.result !== pinned result, refusal names the mismatch, leaf gone, retry succeeds.
(d) `staging-stage-decisions.test.ts` (or review-clone.test.ts, whichever is cheaper): a clone this call did NOT create is never removed — an envelope with `cloneCreated` undefined/false never triggers deletion; a pre-existing leaf survives the refusal.
- RED discipline: write/modify the tests against the unmodified tree, observe RED (helper still refuses; gate does not discard), then implement, then GREEN.
- Fixture restoration (7): inspect the committed slice-3 diff (`git show 57d6fa0 -- broker/tests/review-clone.test.ts broker/tests/service-host-tools.test.ts`) and restore DIRECT fixtures to baseline where a slice-3 edit only served the moved validation; gate tests keep well-formed envelopes. service-host-tools.test.ts fixtures are transport or well-formed and need no semantic fixture.

## Delivery constraints (hard pins)

- Allowed surfaces ONLY: broker/src/service.ts, broker/src/review-clone.ts, broker/src/staging-chain.ts, broker/tests/review-clone.test.ts, broker/tests/service-host-tools.test.ts, broker/tests/staging-stage-decisions.test.ts. Any third file → STOP with NEEDS_INPUT naming it.
- S17 `broker/src/**`: staged in the sandbox result only, never committed by the writer. Leave everything UNCOMMITTED on 57d6fa0; no untracked patch artifacts; no commit/push/stash/branch/worktree writes to host.

## Verification (exact argv, cwd broker; sandbox_bash argv-only)

- Baseline FIRST: `bun test` before the change; record the known in-sandbox failures (previous rounds measured 5: 2 v2-launch + 3 EACCES /nonexistent); only those may remain.
- RED evidence per case (a)-(d): failing test name + observed failure output BEFORE implementation; GREEN after.
- Full suite: `bun test` — zero new failures vs the measured baseline.
- Build: `bun build --target=bun src/main.ts` green.
- Budget: 142 authored lines. Forecast (observed basis): src ~25-35 (service −1/+2; staging-chain ~15-20 incl. import; review-clone type ~5); tests ~90-110 (rewrite 601-641 net ~0-15; (c) ~18-22; (d) ~12-16; F2 extension ~8-12). Forecast total ≈ 115-145: it fits 142 only with disciplined additions; (b) is an extension, not a rewrite. If the writer's honest count exceeds 142, report the number rather than shrinking correct code.

## Advisory selection (recorded per policy)

- `advisor-spec-pre` — compulsory for every code unit.
- `advisor-security-pre` — the single surface advisor: the change moves a fail-closed semantic refusal inside the S17 broker approval chain and transfers discard ownership for the reserved clone (leak/refusal invariants). design/integration/maintainability skipped: no API, integration or UX surface. testing advisor skipped: the test surface is owner-pinned by the test-first spec (a)-(d); a second advisor would re-litigate fixed tests, not an independent surface.
- `planner-evidence` not used: every fact above was established by direct read (aft_zoom / aft_search / AST-grep), none by delegation.


## Revisions
- r1 2026-11-14T21:40:34Z planner: Planner r1: orchestrator draft + PM suggestions a-f merged; code sites verified by direct read; recordEvent-guard pin added.
- r2 2026-11-14T21:46:56Z planner: Planner r2: folded RAW spec-pre and security-pre findings (shared predicate, APPLYING, APPLY_REFUSED-only edge, extended tests); closed both evidence gaps by direct read.
- r3 2026-11-15T06:38:23Z planner: r3: new owner-fixed direction (F2 semantic-refusal move) for unit q102-p1c-slice3-r3001-correction; prior r1-r2 content delivered and recorded in tracker r320-321.
