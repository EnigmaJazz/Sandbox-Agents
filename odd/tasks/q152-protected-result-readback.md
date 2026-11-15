# ODD Task — q152-protected-result-readback

## Route / trigger evidence

- **Route:** `workflow-odd-secure` → `pm-odd`. **Task class:** bug investigation (code unit).
- **rdd_mode:** enabled (source: global). **Native review:** user-owned, separate; not run by this unit.
- **Branch:** `fix/protected-result-readback`. **T2 boundary / last_reviewed_boundary:** `18d07a5e59768a8d0a2d0e0c4f5008ea793025b2`. **T3 start HEAD:** `e827d483673153a740ed7eea58bdffe53407786a` (orchestrator-reported).
- **Review-size exception:** OWNER GRANTED for this unit (see AC5-T3) — reason: `broker/src/**` is S17, so results land through the approval-gated host install and the owner commits by hand; T2's baseline is already 787 authored lines.
- **Trigger (T1/T2):** live journal 2026-11-15: `05:43:14 applyResult refused S7/S17 broker/src/reaper.ts`; `05:43:43 bindSessionAgent refused odd-apply ×2`; `05:43:45 ensureWorker ok exec ok`; `05:45:13 sandboxResult failed` — "cannot read result: sandbox session <ses> has no B→C result" after a protected-path refusal. PM/Planner cannot read back a durable protected-path result without an apply.
- **Trigger (T3):** Codex review of T2 reported flaw F1 MEDIUM — the legacy parent-guess (`git rev-list --parents` derivation) is unnecessary inference (PM-reported; no security flaw per the T2 brief).
- **Trigger (T4):** Codex review of T3 reported flaw F2 MEDIUM — unpinned fresh export on the legacy rehydrate path (PM-reported).
- **Trigger (T5):** Codex review of T4 reported flaws F2 (unpinned C on the RESULT_READY re-export path) and F3 (refusal fires after the ref moves) (PM-reported).

## Task IDs

- **T1** — implementation + tests (single writer unit). **PASSED.**
- **T2** — correction unit on top of T1 (Codex verdict `msg_f3322e9b2ca5`: FLAWS_FOUND, one MEDIUM, no security flaw): preserve the ORIGINAL baseline/result pair at export; read/install/commit always diff that pair. **PASSED.**
- **PC1/PC2/NC1/NC2/NC3/NC4** — named regression controls.
- **T3** — correction unit on top of T2 (Codex F1 MEDIUM, parent-guess YAGNI): remove the legacy parent-guess derivation; keep the pre-T2 read behaviour for records without `resultBaseline`; NO new refusal. **PASSED.**
- **T4** — correction unit on top of T3 (Codex F2 MEDIUM, unpinned fresh export): `exportBaselineCommit` always resolves the record's baseline ref and REFUSES an unpinned fresh export; legacy read fallback unchanged. **PASSED (after one Gate-2 REFINE correction).**
- **T5** — correction unit on top of T4 (Codex F2/F3 MEDIUM): pin resolved BEFORE any export publication at all three sites; `prepareResult` pins every re-exporting state. **See T5 plan below.**
- **ADV-PRE-T5** (`advisor-spec-pre` only), **W1** (writer, one initial + at most ONE correction), **ADV-POST** (`advisor-spec-post`), **G1/G2** (planner gates).

## Problem

A sandbox writer result touching protected S7/S17 paths (e.g. `broker/src/reaper.ts`) exists on host as `refs/opencode-sandbox/result/<ses>` over baseline, but `sandboxResult` / `host_sandbox_result` fails `cannot read result: sandbox session <ses> has no B→C result` after `applyResult` was refused. The result is durable on disk yet unreadable by the PM/Planner without an apply.

## Confirmed cause (observed against source at HEAD `18d07a5e`; verify during implementation, do not re-derive)

1. **Refusal is NOT the cause.** `applyResultOp` S7/S17 refusal (`broker/src/service.ts:2966-2973`) transitions `APPLY_PENDING→RESULT_READY` with patch `{ error }` only; `Store.transition` merges the patch (`broker/src/state.ts:208-213`, spread `...record, ...patch`), so `resultRef` survives the refusal.
2. **Reactivation forgets the ref.** Later `ensureWorker` re-activation: the state switch (`service.ts:584-608`) falls through `RESULT_READY` when the worker is `DESTROYED`/`FAILED` (or missing), re-snapshots (`runSnapshot` moves the canonical baseline ref, `service.ts:1533`), and the `CREATING_SANDBOX→SANDBOX_ACTIVE` transition sets `resultRef: undefined` (`service.ts:692`, patch object `683-699`). The durable ref stays on disk; the record forgets it.
3. **Read policy then fails closed.** `resolveResultRefs` read path requires the record state ∈ `RESULT_READABLE_STATES` (`RESULT_READY|RETAINED|APPLIED`, `service.ts:4011-4015`) AND `record.resultRef` (`service.ts:4095-4100`), so the read throws the observed error although the ref exists. `ensureWorker` success at 05:43:45 proves the record existed.

## T1 outcome (built on; do not revert)

T1's diff is RESTORED UNCOMMITTED in the working tree: `broker/src/service.ts` + `broker/tests/service-sandbox-result.test.ts`, 2 files, +388/−9, host suite 2192 pass / 0 fail at T1 time. Observed on disk: `isNoReadableResultError` (`service.ts:4361-4370`), `resolveReadResultRefs` SANDBOX_ACTIVE fallback (`4384-4438`), and the CREATING_SANDBOX→SANDBOX_ACTIVE patch no longer clears `resultRef` (`683-698`). T2 corrects the residual Codex MEDIUM: the fallback (and read/install/commit generally) resolves the baseline from the MUTABLE `record.baselineRef ?? baselineRef(sessionID)` (`4081-4083`, `4112-4114`, `4434`), so after reactivation (`runSnapshot` repoints the baseline ref to B′) the diffed range is B′→C, not the exported pair B→C.

## T2 outcome (observed on disk, 2026-11-15, planner reads)

- Five T2 files present with T2 content markers: `broker/src/types.ts` (`resultBaseline` field, :849-856), `broker/src/service.ts` (`resultBaselineRevision` :4064-4085, `exportBaselineCommit` :4098-4126, `deriveLegacyReadBaseline` :4448-4490, field-absent derivation branch at :4553-4561), `broker/tests/service-sandbox-result.test.ts` (T2-R3..R4 block :774-1005), `broker/tests/service-sandbox-result-lifecycle.test.ts` (T2-R1/R2/R4 :249-380), `ROUTER-LOG.md` T2 row (line 36, status "pending owner commit").
- Per the ROUTER-LOG row (observed): focused suites 36 pass / 0 fail; full suite 2200 tests / 3 pre-existing EACCES `/nonexistent` failures / 10 skipped; `bun build --target=bun src/main.ts` exit 0.
- Byte-identity to Tier-2 result `ses_e20cda2a7ffeO4QE3keqnhyNVO` is the orchestrator's Tier-2 recovery confirmation (the planner cannot read broker state refs). The writer works ON TOP and must NOT revert; if T2 content is observed missing at writer start, STOP and report rather than reconstruct.

## T2 approach (historical record; r3)

`broker/src/service.ts` is also edited by unmerged `feat/q102-p1c-review-trigger` — keep the diff tight, no unrelated refactor, rebase-aware.

**A. Persist the export baseline with EVERY export.** New immutable `resultBaseline?: string` field on `SessionRecord` (`broker/src/types.ts` — allowed surface). Written in the SAME store write that persists a fresh `resultRef`, at ALL THREE export sites (advisory BC2, verified in source):
1. `buildPrepareResultOp` transition `SANDBOX_ACTIVE→RESULT_READY` (`service.ts:2694-2701`);
2. `keepResultOp` transition (`service.ts:3283-3288`);
3. `removeWorkerVerified` export (`service.ts:5434-5443`) — both the transition AND the bare `store.touch({ resultRef })` at `5442` must carry the field, or records split-brain (some pinned, some ref-based).
Sourcing order, identical at every site: (1) a fresh store read → `record.snapshotIdentity.commit` (broker-attested at snapshot time; written by the same transition that moved the ref — no race, no spawn); (2) only in `buildPrepareResultOp`, which runs under `withFinishGuard`: read-only `git rev-parse --verify <record.baselineRef ?? baselineRef(sessionID)>^{commit}` via the existing capped spawn; (3) if neither yields a commit, the export proceeds WITHOUT `resultBaseline` (previous behaviour; the legacy derivation in C still covers reads). NEVER sourced from a later read of the mutable ref. Value validated lowercase `^[0-9a-f]{40}$|^[0-9a-f]{64}$` at write. (Spec string said "40-hex"; 64-hex is accepted to match the T1 probe precedent in this same file (`4427`) and SHA-256 repo fixtures — deviation documented here, planner-owned.)

**B. Prefer the pair everywhere the result is diffed.** Baseline selection becomes `record.resultBaseline ?? record.baselineRef ?? baselineRef(...)` in BOTH branches of `resolveResultRefs` (`4052-4115`; affects install via `4529` and commit via `4128`) and in `resolveReadResultRefs`' fallback return (`4433-4436`). All fail-closed ordering, state/ref (`!states.includes(record.state) && !commitEligible`) `|| !record.resultRef` gate, projectID binding, namespace and ref-equality checks, and every message stay BYTE-IDENTICAL; the preference applies only in the final return. The only behaviour delta is the diffed RANGE when the baseline ref target moved after export (plain reactivation; the RESULT_READY→CREATING_SANDBOX→RESULT_READY rollback cycle at `service.ts:811-820`/`889-898`/`919`) — that delta IS the fix and is owned explicitly here.
Advisory BC1 resolution (planner-owned, reasoned): NO read-time `resultBaseline === snapshotIdentity.commit` cross-check — after a legitimate reactivation `snapshotIdentity` is repointed to B′ while `resultBaseline` correctly pins B, so that cross-check would hard-refuse exactly the readback this unit restores. Tamper stance instead: the record store is broker-managed outside project worktrees (stateDir dir 0o700 / file 0o600, atomic temp+fsync+rename — gatherer-observed `state.ts:86-147`), the field is format-validated at write AND read, and a PRESENT-but-malformed value (`""` counts as present — guard the `??` explicitly; uppercase, abbreviated, non-hex) HARD-REFUSES with a distinct new message and NEVER silently falls back to `baselineRef` (fail-closed against the pinning intent).

**C. Legacy derivation (records without `resultBaseline` — the four live churn sessions).** ONLY in the async SANDBOX_ACTIVE fallback of `resolveReadResultRefs` (never in sync `resolveResultRefs`): read-only `git rev-list --parents -n 1 <resultCommit>` via the existing capped spawn, argv vector, single spawn, no retry. Strict output validation: exit 0; stdout exactly one line; exactly two whitespace tokens; token0 === the requested full-length lowercase result commit (catches ref-move TOCTOU); token1 `^[0-9a-f]{40}$|^[0-9a-f]{64}$` → use that parent as the read baseline. Any other shape — merge (3+ tokens), root (1 token), multiline, mismatch, non-zero exit — keeps previous behaviour (current `baselineRef`) byte-identically, with the limitation documented in a comment and visible via the payload's baseline identity fields. The derived parent is in-memory only and NEVER persisted. Scope note (planner-owned deviation from literal spec C): install/commit for legacy records keep previous behaviour (`baselineRef`) because making the sync `resolveResultRefs` async would touch commit/install fail-closed paths (D risk) for a case where previous behaviour is preserved, not widened.

**D. No security/refusal change.** `applyResultOp` untouched; S7/S17 refusal byte-identical; install/commit/keep/discard gating and messages unchanged; `RESULT_READABLE_STATES` unchanged; `authorizeHostDispatch` unchanged; no install/commit policy widening. Verifiability: golden-message tests (BC8 matrix) across legacy record (no field), field==ref-resolved record, 919-cycle record, empty-diff export, commit-eligible `installedCommit` path, RETAINED/APPLIED, and one disallowed state — for the S7 install refusal, S17 commit refusal, read-policy messages and the applied variant.

## Tests (T2, historical)

Home: `broker/tests/service-sandbox-result.test.ts` by default; the REAL-lifecycle regression may live in a sibling `broker/tests/service-sandbox-result-lifecycle.test.ts` if the file's stub-spawn ctx conflicts — the writer states the choice in ROUTER-LOG.

- **GREEN BASELINE FIRST:** writer runs the full broker suite BEFORE any edit and records the result. If environment-suspect failures appear (e.g. EACCES `/nonexistent`), they must reproduce identically pre-edit to count as pre-existing; T2's gate is ZERO new failures.
- **T2-R1 (RED FIRST):** REAL ensureWorker lifecycle — real tmp git repo, real `ctx.git.spawn`, real `SessionStore`, real `ensureWorker`/`buildPrepareResultOp`/`buildSandboxResultOp`; ONLY the Msb adapter (`createWorker`/`copyIn`/`exec`/`stop`/`remove`) is stubbed. Pinned sequence: (1) `ensureWorker` → `prepareResult` export over B → read, capture patch text AND `patchBytes`; (2) deterministic host divergence between export and reactivation; (3) `ensureWorker` reactivation (worker DESTROYED) so `runSnapshot` repoints the baseline ref to B′; (4) read again: patch text and `patchBytes` must EQUAL the pre-reactivation read exactly and be NON-EMPTY. RED against the current tree (T1 applied) must be observed and recorded VERBATIM before fixing.
- **T2-R2:** post-reactivation read exposes the ORIGINAL baseline identity: payload baseline fields show B; diff content contains a line present only in C; never C→C.
- **T2-R3:** legacy record without `resultBaseline`: exactly-one-parent result reads B→C via parent derivation; merge or root keeps previous behaviour; malformed rev-list outputs (mismatch/multiline/non-zero) keep previous behaviour; the store is unchanged after derivation (never persisted). *(Removed by T3 — see the T3 plan below.)*
- **T2-R4 (BC2):** `keepResultOp` and `removeWorkerVerified` exports persist `resultBaseline` equal to the export-time baseline identity.
- **T2-R5 (BC4):** malformed `resultBaseline` (`""`, uppercase, abbreviated, garbage) on a readable-state record → hard refusal with the distinct message, never silent fallback.
- **T2-R6 (BC5c):** rehydrate→rollback cycle (`811`→`919`) preserves the pair — with the field, the read is still B→C; a legacy record in the same cycle keeps previous behaviour.
- Keep PC1/PC2/NC1-NC4 and every existing assertion green; update ONLY assertions that encoded mutable-baseline pairing.

## T3 correction plan (r5, historical)

### Approach — `broker/src/service.ts` only

1. DELETE `deriveLegacyReadBaseline` and its doc comment (service.ts:4448-4490, observed). It is the ONLY `git rev-list` in broker/src (observed) and has exactly ONE caller (observed via call graph: the `resolveReadResultRefs` fallback at :4553-4561).
2. At that sole call site: the field-absent branch becomes `record.baselineRef ?? baselineRef(sessionID)` — the pre-T2 read behaviour. The surrounding comment MUST document the limitation (advisor-pinned): a field-absent record — pre-T2 export, or a post-T2 export whose sourcing yielded no commit (option 3) — diffs against the mutable baseline ref, so a repointed ref yields B′→C; the limitation stays visible via the payload's baseline identity fields. Remove the derivation wording.
3. `resultBaselineRevision` (service.ts:4064-4085) stays BYTE-IDENTICAL: absent field → `record.baselineRef ?? baselineRef(...)` (pre-T2 documented behaviour for legacy records, NOT T2 inference); present-but-malformed → the existing hard refusal, message unchanged.
4. `buildResultDiffOp` (:4369-4430) and every gating/message/refusal stay untouched.

**Planner-owned deviation from the orchestrator draft (observed evidence):** the draft's item 1 — "make `resultBaselineRevision` refuse instead of falling back to mutable baseline" with message `<prefix>: result baseline unavailable; re-export the result` for the read/install/commit prefixes, and AC5-T3's "pre-T2 records … become unreadable until re-export" — is REJECTED for this unit:
- **Observed blast radius:** `broker/tests/service-git-commit-session.test.ts` (`appliedResultRecord` :34-49 has no field; ~40 commit tests), ALL of `broker/tests/service-sandbox-result-install.test.ts` (`readableRecord` :59-73 has no field), 6 real-git tests in `broker/tests/sandbox-result-patch-bytes.test.ts`, and ~8 pre-T2 read tests in the home file (`readableRecord` :52-66 has no field) would newly refuse. Two of those files are OUTSIDE the unit's allowed paths, so the draft's AC1 ("full suite green") and AC4 (diffstat confinement) are unachievable as drafted, and the required edits contradict "update only tests encoding removed inference" (those tests encode pre-T2 legacy readability, not the derivation).
- **The refusal re-breaks exactly the records T1/T2 fixed:** the four live churn sessions are SANDBOX_ACTIVE records without the field; their durable-result readback would refuse until re-export.
- **The confirmed flaw (F1 MEDIUM, parent-guess YAGNI) is fully fixed by removing the derivation alone.** If the owner later wants the fail-closed absent-field policy, it is a SEPARATE unit with widened allowed paths (`service-sandbox-result-install.test.ts`, `service-git-commit-session.test.ts`, `sandbox-result-patch-bytes.test.ts`) and its own advisory phase.

### Approach — tests (`broker/tests/service-sandbox-result.test.ts` only)

1. DELETE the two T2-R3 derivation tests (observed :797-822 and :824-855), the now-unused `revListRule` helper (:788-793), and the now-unused constants `PARENT_COMMIT`, `RESULT_COMMIT`, `OTHER_COMMIT` (:774-776) — verify unused by reading before removal.
2. ADD ONE regression (RED-first) in their place: a legacy record (no `resultBaseline`), `SANDBOX_ACTIVE`, durable ref resolving through the read-only probe → the read SUCCEEDS with baseline = `record.baselineRef ?? baselineRef(...)`. Assertions (advisor-pinned): (a) scan the recorded spawn calls for `argv[1] === "rev-list"` and expect ZERO; (b) additionally assert the EXACT full spawn-call list (the probe argv plus the read argv, exact lengths and order) so the fallback provably produces the baseline by no other means. RED: against the current tree the fallback spawns the (unstubbed) rev-list derivation, so the zero-rev-list assertion fails verbatim; record the RED before fixing.
3. PC2 (field-absent variant, :582-617) and T2-R6 field=false (:905-957) are expected GREEN UNCHANGED under the fallback (advisor-verified walk: PC2's field-absent variant → fallback → `record.baselineRef` → BASELINE_7; T2-R6's field=false record is RESULT_READY → sync read → mutable baseline). Do NOT edit either; if the writer finds an edit necessary, STOP and report so the plan is revised first.
4. T2-R4 (:963-1005), T2-R5 (:857-898) and the entire lifecycle suite stay untouched and green.
5. Update the section comment (:767-771) and the describe title if they still name the derivation.
6. Delete the extra blank line at EOF (line 1007 observed; the file ends `});` at :1005-:1006).

### `ROUTER-LOG.md`

Determine whether the T2 row (observed line 36, "pending owner commit") has landed. If pending: amend that row's description to the final behaviour. If landed: append a new T3 row in the existing row format. Never falsify a landed row. State the determination with evidence in the unit return. Recommended factual wording (advisor-pinned): "T3: remove deriveLegacyReadBaseline (parent-guess YAGNI, F1); retain the mutable-baseline fallback for absent-field records (pre-T2 behaviour); no new refusals."

## Acceptance criteria (T3, binding)

1. **AC1 GREEN BASELINE FIRST:** run the FULL broker suite before any edit and record it. Focused green: `bun test tests/service-sandbox-result.test.ts tests/service-sandbox-result-lifecycle.test.ts tests/service-sandbox-result-install.test.ts tests/service-apply.test.ts tests/service-git-commit-session.test.ts tests/sandbox-result-patch-bytes.test.ts`. Full suite zero new failures vs the recorded baseline (pre-existing EACCES `/nonexistent` config failures excepted, identical names); `bun build --target=bun src/main.ts` exit 0.
2. **AC2 by reading:** `deriveLegacyReadBaseline` and every `rev-list` argv gone from broker/src; `resultBaselineRevision`, the malformed-refusal message, and all gating/messages byte-identical; the SANDBOX_ACTIVE fallback keeps ref RESOLUTION + the read-only probe and produces the baseline ONLY from `record.baselineRef ?? baselineRef(...)`.
3. **AC3** the new regression observed RED verbatim before GREEN (zero-rev-list assertion fails against the current tree); pinned-field paths unchanged (T2-R1/R2 lifecycle equality, T2-R4, T2-R5 green verbatim).
4. **AC4** diffstat confined to `broker/src/service.ts`, `broker/tests/service-sandbox-result.test.ts`, `ROUTER-LOG.md`. The lifecycle test must NOT be edited.
5. **AC5** record the owner-granted review-size exception (reason: `broker/src/**` is S17 host-install route; T2 baseline already 787 authored lines); note that pre-T2 records WITHOUT `resultBaseline` keep the pre-T2 read behaviour (mutable baseline ref) with the documented limitation — no re-export required, no new refusal introduced.

## Non-goals (T3)

No new refusal message; no golden matrix change; no schema/persistence change; no gating widening; `buildResultDiffOp` untouched; no `resultBaseline` field-semantics change; no history archaeology; no `resultBaseline === snapshotIdentity` cross-check.

## T4 correction plan (r7, historical)

### Confirmed flaw (Codex F2 MEDIUM; observed against source on disk at HEAD `4dad50a585795b6aa8f88909196beb36e03e51b2`)

- `exportBaselineCommit` (`broker/src/service.ts:4098-4126`): line 4109 returns `undefined` when `snapshotIdentity.commit` is absent AND `resolveBaselineRef` is false.
- Exactly THREE call sites (observed via literal search): prepare site `:2698` (`true`), `keepResultOp` `:3291` (`false`), `removeWorkerVerified` `:5526` (`false`).
- A legacy `RESULT_READY` record (pre-T2 export, or a post-T2 export whose sourcing yielded no commit) carries no `snapshotIdentity`; `rehydrateReleasedWorker` preserves it only when present (`:758`, `:819`, `:865`), so the rehydrated worker never re-snapshots and `snapshotIdentity` stays absent. When that worker's result is later exported via keep or verified removal, `exportBaselineCommit` yields `undefined` at `:4109`, so the FRESH `resultRef` publishes with NO `resultBaseline` — unpinned export; reads then diff the mutable baseline ref (B′→C) and the T3-documented limitation never drains.
- Tier 2 has ruled on the design. If any part is unsound, the planner returns an objection as a QUESTION to the coordinator BEFORE any writer; the planner never PASSes a plan that contradicts the Tier-2 ruling (route escape).

### Approach — `broker/src/service.ts` only

1. `exportBaselineCommit` MUST NEVER return `undefined` on the fresh-export path. Drop the `resolveBaselineRef` boolean parameter entirely (internal-only signature change; the three call sites observed above are its complete caller set). When `snapshotIdentity.commit` is absent, ALWAYS attempt the read-only resolve of the record's baseline ref — the existing capped `runHostStep` `git rev-parse --verify <fresh.baselineRef ?? baselineRef(sessionID)>^{commit}`, project-bound via `projectDirFor` — regardless of export site, so `keepResult` and `removeWorkerVerified` get the same sourcing as the prepare site. KEEP diff minimal exact: no redesign of sourcing, messages, or the legacy read fallback.
2. REFUSE instead of unpinned: if the resolve cannot produce a lowercase 40/64-hex commit (missing record, `projectID` undefined, non-zero exit, malformed output, timeout, or any throw), throw a typed `StateError` whose message contains `refusing to publish an unpinned result` plus the concrete reason. No best-effort `undefined` survives on the fresh-export path.
   - Failure handling at each site is already fail-closed: `keepResultOp` — the throw propagates, the keep fails, NO transition occurs, record/worker unchanged; `removeWorkerVerified` — the existing catch wraps the ENTIRE try block (both the SANDBOX_ACTIVE transition branch AND the RESULT_READY `store.touch` branch, advisor-confirmed), returning `released: false`, so the worker is kept and the edits survive; the refusal blocks release instead of publishing unpinned.
3. **Planner-owned behaviour-delta note (advisor-confirmed justified deviation):** spec item 1 (drop the boolean, same sourcing at every site) explicitly overrides spec item 3's general "nothing else changes" for the PREPARE site: with the refusal, the prepare site now REFUSES instead of returning `undefined` when the resolve fails — previously it could export unpinned in exactly that case. This is fail-closed refuse-more and is owned explicitly here.
4. Nothing else changes: `resultBaselineRevision`, the malformed-value refusal, the legacy READ fallback (mutable baseline ref, T3 sentence), and the accepted-limitation comment at the `resolveReadResultRefs` call site stay byte-identical; `types.ts` untouched; lifecycle gating, install/commit gating and S7/S17 refusals untouched. The sourcing-order doc comment above `exportBaselineCommit` MUST be updated to describe the new always-resolve + refuse behaviour (comment-only, same file).
5. `ROUTER-LOG.md`: determine whether the T2 row is still "pending owner commit"; if landed, append a T4 row in the existing row format; never falsify a landed row. Factual wording (pinned): "T4: exportBaselineCommit always resolves the record's baseline ref and refuses an unpinned fresh export (F2); every fresh export is pinned or refused; legacy read fallback unchanged."

### Tests — `broker/tests/service-sandbox-result-lifecycle.test.ts` (existing real-git harness)

ONE regression, RED FIRST, using the existing real-tmp-git harness:
- Scenario: LEGACY `RESULT_READY` with released/DESTROYED worker + bundle present, deliberately WITHOUT `snapshotIdentity`; rehydrated via the `ensureWorker` → `rehydrateReleasedWorker` path (no re-snapshot, so `snapshotIdentity` stays absent); edit in the worker; export via **`keepResult`** (advisor-pinned export entry; after the fix both `keepResult` and `removeWorkerVerified` share identical sourcing, so one entry is sufficient for RED/GREEN).
- Assert: the export publishes `resultBaseline` that is a 40-hex commit equal to the resolved baseline-ref commit, and a subsequent read diffs that pinned pair (B→C, non-empty). The RED assertion must check `resultBaseline` is absent AT EXPORT TIME.
- RED against the current tree: `resultBaseline` is `undefined` — record the failure verbatim before fixing. Then GREEN.
- Refusal control in the SAME test (advisor-confirmed cheap, INCLUDE it): a session whose baseline ref does not resolve refuses the export (`StateError`, message contains the pinned substring), publishes no new `resultRef`, and leaves the record unchanged.
- Every existing lifecycle scenario (T2-R1/R2/R4 and the T3 state) stays green untouched; edit only what this regression requires.
- Writer guard: the scenario depends on `ensureWorker` re-activation NOT re-snapshotting the rehydrated worker before the export. If implementation shows it does re-snapshot (so `snapshotIdentity` becomes present and the test cannot be RED), STOP and report — the scenario must be re-verified, never weakened.

### Acceptance criteria (T4, binding)

1. **AC1 GREEN BASELINE FIRST:** run the FULL broker suite before any edit and record it; pre-existing failures must reproduce identically pre-edit. Focused (advisor-amended — the install/commit suites added): `bun test tests/service-sandbox-result.test.ts tests/service-sandbox-result-lifecycle.test.ts tests/service-apply.test.ts tests/service-sandbox-result-install.test.ts tests/service-git-commit-session.test.ts` from `broker/` green; full suite zero new failures (pre-existing EACCES `/nonexistent` failures excepted, identical names); `bun build --target=bun src/main.ts` exit 0. (Advisor note: if any install/commit test performs a fresh export whose baseline cannot resolve, it would regress — the full suite requirement catches this; report any such hit in the unit return.)
2. **AC2:** the RED run observed verbatim (`resultBaseline` undefined at export time) before GREEN.
3. **AC3 by reading:** no fresh-export path can return an unpinned result — read the three call sites and state in the unit return that each is pinned or refused.
4. **AC4:** diffstat confined to `broker/src/service.ts`, `broker/tests/service-sandbox-result-lifecycle.test.ts`, `ROUTER-LOG.md`; no commit/stage/push/branch change by the writer.

### Constraints (writer contract, T4)

- Writer dispatched as `odd-apply`, single unit; `sandbox_finish` ONLY — never `sandbox_apply`; report the sandbox session id + worker-side result commit for Tier2 recovery.
- Allowed paths: `broker/src/service.ts`, `broker/tests/service-sandbox-result-lifecycle.test.ts`, `ROUTER-LOG.md` ONLY. No `odd/tasks` edit by the writer.
- T2+T3 are RESTORED UNCOMMITTED in the working tree (host suite 2199 pass / 0 fail reported); work ON TOP, no revert. HEAD stays on `fix/protected-result-readback` unless Planner metadata acts move it.
- Tracker verified at unit start (MATCH observed).
- Search contract: AFT = navigation; CodeGraph = relationships/impact; AST-grep = structure; `sandbox_grep` = bounded literal fallback; no shell-search bypass. Outside evidence → `EXTERNAL_CONTEXT_REQUIRED` (Purpose / Expected location / Required evidence).
- Budget: one pre-advice phase (`advisor-spec-pre`; `advisor-security-pre` judged NOT material with recorded rationale), one post-code check (`advisor-spec-post` after writer + verifier evidence, before Gate 2); one initial writer + at most ONE correction.

### Advisor selection (T4)

- **`advisor-spec-pre`** (compulsory) — session `ses_e1ff358cfffeEyXO2yn3n7RIhQ`, RAW verdict **FULFILS** (no deviations, no objections). Findings folded into r7: (1) AC1 focused list extended with `service-sandbox-result-install.test.ts` and `service-git-commit-session.test.ts`; (2) the RED-first export entry pinned to `keepResult` with the RED assertion scoped to export time; (3) the prepare-site refusal confirmed as a justified consequence of spec item 1, owned explicitly in approach item 3; (4) `removeWorkerVerified` catch confirmed to wrap BOTH branches — no refusal-handling gap; (5) refusal control confirmed cheap — included.
- **`advisor-security-pre` SKIPPED:** the change is fail-closed refuse-more on the export path. The only new execution surface is the existing capped, read-only, project-bound `rev-parse` already reviewed in T2 at the prepare site, now reused byte-identically at two more sites; no new permission, no install/commit widening, no gating change; the refusal throws an existing typed error class and blocks release rather than widening any surface; T2 had no security flaw (PM-reported). Rationale recorded per the PM's instruction.
- **Design/UX, integration, maintainability, testing advisors skipped:** no UI, no cross-system integration, small contained diff, named regression controls pin verification. Same rationale as T1/T2/T3.
- **`planner-evidence` not dispatched:** every fact established by direct planner reads.
- **`advisor-spec-post`** runs after code + verifier evidence, before Gate 2.

### Risk (T4)

Codex F2 MEDIUM (unpinned fresh export on the legacy rehydrate path, PM-reported); no security boundary touched; no Task Size items 1-6 named → if Gate 2 owes a verifier, default routine tier.

## T4 correction scope (r8, Gate 2 REFINE — historical, closed)

Gate 2 finding (F3): the initial T4 writer result (worker `ses_e1ff01b00ffeYiOH7BQiA77FfI`, result commit `69c66ee59b09f3b3032750936bde247828652cdd`, base `7c590e5`) is behaviourally correct against approaches 1–3, but AC1 is affirmatively unmet: 11 NEW failures in `broker/tests/reaper.test.ts` export-before-release cases (2200 tests / 14 failures = 3 pre-existing EACCES `/nonexistent` + 11 new). Root cause (planner read): the reaper harness `ctx.git.spawn` answered `rev-parse --verify` only for `refs/opencode-sandbox/result/*`; a record's `refs/opencode-sandbox/baseline/<id>^{commit}` got no answer, so the intended refusal fired and the worker was retained. Test-stub under-modeling, NOT a production regression. `advisor-spec-post` (`ses_e1fc10746ffeMo7X6OtJeTjw6I`, raw read) confirms REFINE.

Single consolidated correction scope (ONE correction ceiling; fresh `odd-apply` writer session atop the initial result, `sandbox_finish` ONLY):
1. **Allowed-path widening (owned here):** `broker/tests/reaper.test.ts` added to the allowed surface for THIS correction ONLY.
2. **Test-stub fix only in reaper.test.ts:** extend the harness `ctx.git.spawn` stub so `refs/opencode-sandbox/baseline/<id>^{commit}` resolves to the deterministic identity the harness already models. NO assertion edits, NO scenario edits, NO weakening.
3. **Re-run and record:** full `bun test` from `broker/` — only the 3 pre-existing EACCES `/nonexistent` failures; focused suites green; `bun build --target=bun src/main.ts` exit 0.
4. **Re-evidence in the correction return:** AC2 refusal control, AC3 three-site pinned-or-refused, approach-4 byte-identity + updated doc comment, ROUTER-LOG T4 row verbatim.
5. **NOT in this correction (recorded observations, non-blocking):** refusal modes other than non-zero exit not individually behaviourally evidenced; 64-hex (SHA-256) export path unexercised; prepare-site refusal has no dedicated test; reaper pressure release against a missing/GC'd baseline ref retains the worker by design (fail-closed, accepted). These stay recorded as later work.
6. **Separate flag for the orchestrator (outside the correction writer's scope):** the initial result also deleted tracked scratch files `broker/junit-scan.ts` and `broker/junit-baseline.xml` (landed in `eab4053`). Handle as a separate orchestrator act.

Gate 2 re-run after the correction: PASS — correction commit `9931dbf6aac6cbbc73d7e34eac8899c05312505f`; `advisor-spec-post` `ses_e1fa2a5d4ffe2ju0IXJsLwikEt` closed F3-C1.

## T5 correction plan (r9, binding)

### Confirmed flaws (observed against source on disk at HEAD `4ee7cc0880a44e0d6221afad5aa0549a77f4e858`, planner reads 2026-11-15)

- **F2 MEDIUM (unpinned RESULT_READY re-export).** `buildPrepareResultOp` (`broker/src/service.ts:2670-2722`): the short-circuit at `:2690` (`record.state === "RESULT_READY" && record.resultRef && !hasLiveWorker` → return unchanged, `imported: false`) is correct and stays untouched; `runPrepare` at `:2693` publishes the fresh result ref (worker-side `git update-ref` :2803-2818 ALWAYS; host-side bundle verify/ls-remote/fetch/expected-old-tip `git update-ref` :2842-2900 under `runnerMode === "real"`); the pin gate at `:2694` fires ONLY for `record.state === "SANDBOX_ACTIVE"`. A RESULT_READY record with a LIVE worker falls through `:2690` (hasLiveWorker true), re-exports via `runPrepare`, and then performs NO store write at all on that path: the record keeps `resultBaseline` undefined (legacy) or a stale pin while the ref moved to a new C.
- **F3 MEDIUM (refusal fires after the ref moves).** `keepResultOp`: `runPrepare` at `:3291` publishes the ref BEFORE `exportBaselineCommit` at `:3294` can refuse. `removeWorkerVerified`: `runPrepare` at `:5548` before the pin at `:5553`, inside the try whose catch (`:5564-5573`) keeps the worker but the host ref was already published and the record write never happened. Same ordering at the prepare site (`:2693` before `:2699`). After such a refusal the durable ref points at the new C while the record holds no pin (or a stale one) — the F2 harm reintroduced through the refusal path itself.
- **Exactly THREE export sites (observed).** `runPrepare`'s only src callers are `buildPrepareResultOp` :2693, `keepResultOp` :3291, `removeWorkerVerified` :5548 (call graph + direct reads); the reaper's export delegates through `removeWorkerVerified` (`reaper.ts:675`, `finishOrReleaseGuarded`), so there is no fourth site.
- **`exportBaselineCommit` (`:4105-4151`) is UNTOUCHED by T5** (fresh store read → `snapshotIdentity.commit`, else capped project-bound rev-parse of `fresh.baselineRef ?? baselineRef(sessionID)`; typed refusal `refusing to publish an unpinned result`; regex `^(?:[0-9a-f]{40}|[0-9a-f]{64})$`). Value identity of pin-before-runPrepare (planner-verified, advisor-confirmed): the baseline ref moves ONLY at `runSnapshot` during reactivation, never during export; `snapshotIdentity` is written by the snapshot transition, not by `runPrepare`; so resolving before vs after `runPrepare` returns the IDENTICAL commit — only the failure TIMING changes.

### Approach — `broker/src/service.ts` only

**ONE RULE: resolve the baseline pin BEFORE any export is published.**

1. **At ALL THREE export sites, call `exportBaselineCommit` immediately BEFORE the `runPrepare` call; refusal propagates BEFORE any export.** After a refusal: no new result ref (worker-side or host-side), worker/record/chain evidence unchanged.
   - `buildPrepareResultOp`: keep the `:2690` short-circuit BYTE-IDENTICAL (it publishes nothing and must not newly refuse); AFTER it and immediately BEFORE `:2693`, call `exportBaselineCommit`, then `runPrepare`.
   - `keepResultOp`: `exportBaselineCommit` before `runPrepare` (both under the already-held lifecycle claim).
   - `removeWorkerVerified`: `exportBaselineCommit` before `(opts.prepare ?? runPrepare)`; a refusal still unwinds into the existing catch → `released: false`, worker retained, and (new) no ref published. The comment at `:5549-5552` may be adjusted to describe the new ordering (comment-only).
2. **`buildPrepareResultOp` pins for EVERY re-exporting state, not only SANDBOX_ACTIVE:** the SANDBOX_ACTIVE branch keeps the existing transition `{resultRef, resultBaseline}` (`:2700-2705`), now with the value sourced before `runPrepare`; the RESULT_READY re-export path persists `{resultRef, resultBaseline}` via `ctx.store.touch(req.sessionID, { resultRef: ref, resultBaseline })`, mirroring `removeWorkerVerified`'s RESULT_READY branch (`:5558-5562`) — the correct write because no state transition occurs on that path. No new states, no new policies.
3. **No other behaviour:** `exportBaselineCommit` sourcing/messages, `resultBaselineRevision`, the malformed-value refusal, the legacy READ fallback and the T3 accepted-limitation sentence stay BYTE-IDENTICAL; `types.ts` untouched; gating, install/commit gating, S7/S17 refusals untouched.

### Tests — `broker/tests/service-sandbox-result-lifecycle.test.ts` ONLY (existing real-git harness, `ctx.git = { runnerMode: "real", spawn }` at :199)

- **T5-R1 — strengthen the T4-R1 refusal control (`:405-432`):** after the refused export, ADD: (a) `git rev-parse --verify refs/opencode-sandbox/result/worker-1` FAILS in the harness repo (no result ref published — host side); (b) the worker is unchanged (no worker-side result ref and the edit remains uncommitted — writer states the exact mechanism in ROUTER-LOG); (c) the record is unchanged including `resultRef` undefined and `resultBaseline` undefined (existing assertions at `:430-431` retained). RED against the current tree (`observed` reasoning, advisor-confirmed): with the current `keepResultOp` ordering and `runnerMode: "real"`, `runPrepare` DOES publish the host ref before the pin refuses, so the ref-exists check fails verbatim — record the RED before GREEN. Post-fix GREEN: the refusal precedes all publication (worker-side AND host-side).
- **T5-R2 — ONE new case, RED FIRST:** RESULT_READY + LIVE worker re-exported via `prepareResult` pins a 40-hex `resultBaseline` equal to the resolved baseline-ref commit, and a subsequent read diffs the pinned pair (non-empty). RED on the current tree: `resultBaseline` is `undefined` after the re-export (the `:2694` gate skips the pin for RESULT_READY). Construction (planner-owned, advisor-confirmed legitimate): reach RESULT_READY-with-live-worker via a REAL store transition `SANDBOX_ACTIVE→RESULT_READY` while the worker is live (the state is legitimately produced in production by export-before-release where removal failed — reaper `auto_finished_retained`), then call `buildPrepareResultOp`; state the construction in ROUTER-LOG. The RED assertion checks `resultBaseline` is undefined AT EXPORT TIME, then the read-pair assertions complete the case. Do NOT weaken the T4-R1 rehydration guard.
- **Keep green untouched:** T2-R1/R2, T4-R1 (including its pinned path), T2-R4 (lifecycle file); T2-R1/R2/R4/R5/R6, T3-R1, PC1/PC2/NC1-NC4 (`service-sandbox-result.test.ts`); reaper.test.ts. The T4-correction stub widening in reaper.test.ts (`exportedShaForRef` resolving baseline refs, `:74-82`, comment cites q152 T4) is VERIFIED PRESENT (planner read); if the writer observes it absent, treat as a restore gap: report, never re-add.

### `ROUTER-LOG.md`

Determine whether the T2 row is still "pending owner commit"; if landed, append a T5 row in the existing row format; never falsify a landed row. Factual wording (pinned): "T5: prepareResult pins every re-exporting state (not only SANDBOX_ACTIVE) and all three export sites resolve the baseline BEFORE publishing (F2/F3); a refusal now publishes no ref; exportBaselineCommit sourcing and the legacy read fallback unchanged."

### Acceptance criteria (T5, binding)

1. **AC1 GREEN BASELINE FIRST:** run the FULL broker suite before any edit and record it; pre-existing failures must reproduce identically pre-edit (pre-fix baseline carried forward: 2200 tests / 2180 pass / 9 skip / 11 fail, all 11 in reaper.test.ts export cases — the stub widening is verified present, so the writer re-observes GREEN BASELINE FIRST; if the reaper export failures still reproduce with the widening present, report as a possible restore gap, do NOT fix reaper.test.ts outside this plan). Focused: `bun test tests/service-sandbox-result.test.ts tests/service-sandbox-result-lifecycle.test.ts tests/reaper.test.ts tests/service-apply.test.ts tests/service-sandbox-result-install.test.ts tests/service-git-commit-session.test.ts` from `broker/` green; full suite zero new failures; `bun build --target=bun src/main.ts` exit 0.
2. **AC2 RED verbatim:** BOTH T5-R2 (`resultBaseline` undefined after the RESULT_READY re-export) and the T5-R1 strengthening (result ref present after refusal) observed RED before GREEN.
3. **AC3 by reading:** after a refusal at any of the three sites, `git rev-parse --verify refs/opencode-sandbox/result/<worker>` finds NO ref (host side), no worker-side ref was published, and no record write occurred; state the three-site read in the unit return.
4. **AC4:** diffstat confined to `broker/src/service.ts`, `broker/tests/service-sandbox-result-lifecycle.test.ts`, `ROUTER-LOG.md`; the writer must NOT edit `odd/tasks` and must NOT commit/stage/push.
5. **AC5:** one initial writer + at most ONE correction, only on a true blocker.

### Writer contract (T5)

- Writer dispatched as `odd-apply`, single unit; `sandbox_finish` ONLY — never `sandbox_apply`; report the sandbox session id + worker-side result commit for Tier2 recovery.
- Allowed paths: `broker/src/service.ts`, `broker/tests/service-sandbox-result-lifecycle.test.ts`, `ROUTER-LOG.md` ONLY.
- T2+T3+T4 are RESTORED UNCOMMITTED in the working tree; work ON TOP, reverts nothing. HEAD stays `4ee7cc0880a44e0d6221afad5aa0549a77f4e858` on `fix/protected-result-readback` unless Planner metadata acts move it.
- Tracker verified at unit start: 199 lines, last line `- T4 PASS 2026-11-15T18:03:00Z planner ref=spec-post ses_e1fa2a5d4ffe2ju0IXJsLwikEt F3-C1 closed; corr commit 9931dbf6aac6cbbc73d7e34eac8899c05312505f; refine 23959f73516753c6701a7ddcfaade21d124b864c79bf6092f77c8e5767518189` (MATCH observed against the corrected anchor).
- Search contract: AFT = navigation; CodeGraph = relationships/impact; AST-grep = structure; `sandbox_grep` = bounded literal fallback; no shell-search bypass. Outside evidence → `EXTERNAL_CONTEXT_REQUIRED` (Purpose / Expected location / Required evidence).

### Advisor selection (T5)

- **`advisor-spec-pre`** (compulsory) — session `ses_e1f82424affeUVsLwoh3y36T6G`, RAW verdict **FULFILS** (no deviations, no objections, no missed edge cases). Findings folded into r9: (1) value identity of pin-before-runPrepare confirmed (the baseline ref and snapshotIdentity never move during export — only failure timing changes); (2) pin placement AFTER the `:2690` short-circuit confirmed (the no-export return path must not newly refuse); (3) `store.touch` confirmed as the correct RESULT_READY write (no transition occurs; mirrors `removeWorkerVerified` :5561); (4) T5-R2 construction via a real SANDBOX_ACTIVE→RESULT_READY transition with a live worker confirmed legitimate; (5) T5-R1 RED mechanics confirmed (with `runnerMode: "real"` the current ordering publishes the host ref before the refusal, so the ref-absence assertion is RED; no hidden early-failure path in runPrepare for the refusal scenario).
- **`advisor-security-pre` SKIPPED (not material), rationale:** the change is strictly smaller in surface than T4 (judged not material at r7 with recorded rationale): no new spawn (the pin reuse is the existing capped, read-only, project-bound `rev-parse` reviewed in T2/T4, called unchanged), no new refusal semantics (fail-closed refuse-EARLIER only — the same typed `StateError`, thrown before publication instead of after), no gating/permission/install/commit widening, no new field, no new policy; `broker/src/**` is S17 and lands through the approval-gated host install regardless. Rationale recorded per the PM's instruction.
- **Design/UX, integration, maintainability, testing advisors skipped:** no UI, no cross-system integration, contained ordering diff, named regression controls pin verification. Same rationale as T1–T4.
- **`planner-evidence` not dispatched:** every fact established by direct planner reads (regions observed: service.ts `:2650-2900`, `:3270-3320`, `:4090-4180`, `:5495-5600`; reaper.ts `:616-719`; lifecycle test `:1-467`; reaper.test.ts `:1-160`; runPrepare caller set via call graph).
- **`advisor-spec-post`** runs after code + verifier evidence, before Gate 2.

### Risk (T5)

Codex F2/F3 MEDIUM (unpinned re-export; late refusal, PM-reported); no security boundary widened; no Task Size items 1-6 named → if Gate 2 owes a verifier, default routine tier.

## T5 Gate 2 record (r10, PASS — pre-commit assessment of the initial candidate)

Candidate: worker `ses_e1f79f4bfffe0PQCXAMn2on73r`, worker-side result commit `40b04e2f3835f77d883a33458eb894ebbe4e4f76`, ref `refs/opencode-sandbox/result/ses_e1f79f4bfffe0PQCXAMn2on73r`; `sandbox_finish` only, no apply/commit; base = the T4 tree (verified this session: host reads show T4 ordering at all three sites).

- **`advisor-spec-post`** — session `ses_e1f6766bfffeTOZBrXmdRWKQ8R`, RAW read: Q1 **FULFILLED as evidenced**; Q2 **no true blocker**; Q3 guards **acceptable, own-able** (option a). RAW output read in full; findings folded below.
- **Verification limitation (owned, labelled):** the retained result diff is NOT planner-readable this cycle (`host_sandbox_result` denied ROLE_DENIED_FOR_AFT_READ; `sandbox_diff` requires an active worker). Candidate-code facts below are writer-reported, bounded by (a) the base-tree reads the planner performed (T4 ordering, `requireActiveWorker` semantics :357-375, `exportable` gate :5539-5545, reaper delegation :675) and (b) the behavioural suite evidence.
- **AC status:** AC1 full suite 2201 tests / 2188 pass / 3 fail (same 3 pre-existing EACCES `/nonexistent` names) / 10 skip + `bun build` exit 0 + focused 85/0 — the writer's focused list omitted `service-sandbox-result-install.test.ts` / `service-git-commit-session.test.ts`; NON-BLOCKING because the binding AC1 requirement is the FULL suite (zero new failures), which covers both (writer-reported). AC2 RED verbatim for BOTH controls, pre-fix with an EMPTY service.ts diff: T5-R1 `Expected not 0` (pre-fix runPrepare created the ref), T5-R2 `Received value must be a string: undefined`. AC3 refusal leaves no host ref (rev-parse fails) + worker/record unchanged (keep site; three-site ordering pattern shared; `removeWorkerVerified` site exercised via keepResult AND the reaper path, both green). AC4 diffstat confined to the three allowed paths (`service.ts +29/−11`, lifecycle `+70`, ROUTER-LOG `+1`; 100+/11−), no `odd/tasks`, no commit/stage/push. AC5 one initial writer, no correction consumed. Full suite 2200→2201 = exactly the ONE new case (T5-R2).
- **`requireActiveWorker` reconciliation OWNED (planner; advisor-concurred) — necessary, not scope widening:** without the guards, pin-first ordering would INVERT T4's canonical error precedence for workerless records (T4 hit `runPrepare`'s `requireActiveWorker` first via :2727; pin-first would surface the baseline refusal first). The guards are pure checks (no ref publication, no state change, no new refusal condition for records WITH a live worker) reusing the existing `requireActiveWorker` (:357-375); they sit AFTER the `:2690` short-circuit — behaviourally pinned by the green retained-apply suite, whose re-finish path (`RESULT_READY` + `resultRef` + no live worker) would otherwise newly refuse — and preserve NC4 + the stranded case. Correctly ABSENT at `removeWorkerVerified`: its `exportable` gate (`:5539-5545`) already excludes `no-live-worker`/`identity-changed`/`status-unreadable` and non-exportable states, so a guard there would be a no-op. PAUSED/DESTROYED-after-claim/stranded walks: no new behaviour (advisor-confirmed).
- **Security advisor SKIPPED post-code (not material), same rationale as Gate 1:** no new execution surface; the guards are existing pure checks; the pin reuse is the existing read-only capped spawn; refuse-EARLIER only; S17 approval-gated host install applies regardless.
- **Non-blocking follow-ups (later work):** (1) byte-identity of the untouched strings (T3 accepted-limitation sentence, `exportBaselineCommit` messages, `resultBaselineRevision`, malformed-value refusal, legacy READ fallback, `:2690` short-circuit) and the exact T5-R1/R2 assertion text are verifiable only at install/owner-commit — native review remains the final byte-level check; (2) `keepResultOp` may pin twice (once in its SANDBOX_ACTIVE branch, again via `removeWorkerVerified` `exportFirst`) — read-only, harmless, spec-consistent (all three sites pin); (3) worker-side ref-absence after refusal is implied (runPrepare never runs) rather than directly asserted; (4) carried from T4: 64-hex export path and refusal modes other than non-zero exit remain unexercised.

### Revision history (planner writes r1–r9; host appends later rows)

- r1 2026-11-15T11:04:22Z planner: Initial plan for q152-protected-result-readback (T1): read-policy-scoped durable-ref fallback + stop clearing resultRef on reactivation. Cause verified against source at HEAD 18d07a5e.
- r2 2026-11-15T11:08:55Z planner: Revision 2: folded advisor-spec-pre and advisor-security-pre findings into binding plan amendments (state bound, ref-equality, per-site binding, ordering invariant, NC3/NC4, B-check enumeration).
- r3 2026-11-15T12:32:23Z planner: T2 correction unit plan r3: pair preservation folded with advisor-spec-pre and advisor-security-pre blocking conditions
- r4 2026-11-15T15:43:59Z planner: T3 correction plan r4: derivation-only removal (Codex F1), planner-owned deviation rejects the draft's absent-field refusal on observed test blast radius; no new refusal.
- r5 2026-11-15T15:46:55Z planner: r5: folded advisor-spec-pre (ses_e201e020effegCrgxoXjn7ZPlQ, FULFILS) — exact call-list assertion, call-site limitation documentation, PC2/T2-R6 green confirmation.
- r6 2026-11-15T16:30:29Z planner: T4 correction plan r6: exportBaselineCommit always resolves + refuses unpinned fresh exports (Codex F2); advisor-spec-pre pending.
- r7 2026-11-15T16:34:07Z planner: T4 plan r7: folded advisor-spec-pre (ses_e1ff358cfffeEyXO2yn3n7RIhQ, FULFILS) — AC1 extended, export entry pinned, prepare-site refusal owned; Gate 1 next.
- r8 2026-11-15T17:37:46Z planner: r8: fold T4 Gate 2 REFINE correction scope — reaper.test.ts stub widening, one correction ceiling
- r9 2026-11-15T18:43:25Z planner: T5 correction plan r9: pin resolved before any export publication at all three sites; prepareResult pins every re-exporting state (F2/F3)

## Revisions
- r1 2026-11-15T11:04:22Z planner: Initial plan for q152-protected-result-readback (T1): read-policy-scoped durable-ref fallback + stop clearing resultRef on reactivation. Cause verified against source at HEAD 18d07a5e.
- r2 2026-11-15T11:08:55Z planner: Revision 2: folded advisor-spec-pre and advisor-security-pre findings into binding plan amendments (state bound, ref-equality, per-site binding, ordering invariant, NC3/NC4, B-check enumeration).
- r3 2026-11-15T12:32:23Z planner: T2 correction unit plan r3: pair preservation folded with advisor-spec-pre and advisor-security-pre blocking conditions
- r4 2026-11-15T15:43:59Z planner: T3 correction plan r4: derivation-only removal (Codex F1), planner-owned deviation rejects the draft's absent-field refusal on observed test blast radius; no new refusal.
- r5 2026-11-15T15:46:55Z planner: r5: folded advisor-spec-pre (ses_e201e020effegCrgxoXjn7ZPlQ, FULFILS) — exact call-list assertion, call-site limitation documentation, PC2/T2-R6 green confirmation.
- r6 2026-11-15T16:30:29Z planner: T4 correction plan r6: exportBaselineCommit always resolves + refuses unpinned fresh exports (Codex F2); advisor-spec-pre pending.
- r7 2026-11-15T16:34:07Z planner: T4 plan r7: folded advisor-spec-pre (ses_e1ff358cfffeEyXO2yn3n7RIhQ, FULFILS) — AC1 extended, export entry pinned, prepare-site refusal owned; Gate 1 next.
- r8 2026-11-15T17:37:46Z planner: r8: fold T4 Gate 2 REFINE correction scope — reaper.test.ts stub widening, one correction ceiling
- r9 2026-11-15T18:43:25Z planner: T5 correction plan r9: pin resolved before any export publication at all three sites; prepareResult pins every re-exporting state (F2/F3)
- r10 2026-11-15T19:15:16Z planner: T5 Gate 2 record r10: PASS pre-commit; advisor-spec-post ses_e1f6766bfffeTOZBrXmdRWKQ8R FULFILLED/no blocker; requireActiveWorker guards owned as necessary

## Gates
- T1 PASS 2026-11-15T11:09:00Z planner ref=odd/tasks/q152-protected-result-readback.md r2 commit 5de5ed0837a8139b67e1015fe90230b8f5d01bbc; advisor-spec-pre ses_e211dfac8ffenjaB0TXjTFp7bl; advisor-security-pre ses_e211dfac9ffe29DyZ0S0f1kWGZ
- T2 PASS 2026-11-15T12:32:30Z planner ref=odd/tasks/q152-protected-result-readback.md r3 commit 253a2e56879cb121d4db474ed0c02f60107c909b
- T3 PASS 2026-11-15T15:47:00Z planner ref=odd/tasks/q152-protected-result-readback.md r5 commit 16f90a61d36e4d0d535b0a212cf439aebb64341d
- T4 PASS 2026-11-15T16:34:29Z planner ref=odd/tasks/q152-protected-result-readback.md r7 commit f2c4eeebc7e5ead1c24bea771fbc49ced82a4da3; advisor-spec-pre ses_e1ff358cfffeEyXO2yn3n7RIhQ FULFILS (raw read, findings folded r7)
- T4 REFINE 2026-11-15T17:38:04Z planner ref=odd/tasks/q152-protected-result-readback.md r8 commit 02ba5fb9609ea940418bfe0cc9a9b099e30b87bc :: W1 correction (the ONE permitted): fresh odd-apply session atop result 69c66ee, sandbox_finish only. Widen allowed paths to include broker/tests/reaper.test.ts ONLY: extend its ctx.git.spawn stub so refs/opencode-sandbox/baseline/<id>^{commit} resolves to the harness's modeled identity; NO assertion/scenario edits. Re-run full bun test (only 3 pre-existing EACCES /nonexistent), focused 5 suites green, bun build exit 0. Re-evidence: AC2 refusal control, AC3 three sites, approach-4 byte-identity, ROUTER-LOG T4 row. Scratch deletions stay a separate orchestrator flag.
- T4 PASS 2026-11-15T18:03:00Z planner ref=spec-post ses_e1fa2a5d4ffe2ju0IXJsLwikEt F3-C1 closed; corr commit 9931dbf6aac6cbbc73d7e34eac8899c05312505f; refine 23959f73516753c6701a7ddcfaade21d124b864c79bf6092f77c8e5767518189
- T5 PASS 2026-11-15T18:43:40Z planner ref=r9 commit cfbad5fbfade229f3e17a4c0eea7e2cfdb6ceb26; spec-pre ses_e1f82424affeUVsLwoh3y36T6G FULFILS; planner reads service.ts/reaper.ts/test regions
- T5 PASS 2026-11-15T19:15:23Z planner ref=r10 commit f72a07aa19b29e3751d36705963cfd15e1ab9887; spec-post ses_e1f6766bfffeTOZBrXmdRWKQ8R FULFILLED no blocker; guards owned necessary
