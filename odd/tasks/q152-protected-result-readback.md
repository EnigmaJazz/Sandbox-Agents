# ODD Task — q152-protected-result-readback

## Route / trigger evidence

- **Route:** `workflow-odd-secure` → `pm-odd`. **Task class:** bug investigation (code unit).
- **rdd_mode:** enabled (source: global). **Native review:** user-owned, separate; not run by this unit.
- **Branch:** `fix/protected-result-readback`. **T2 boundary / last_reviewed_boundary:** `18d07a5e59768a8d0a2d0e0c4f5008ea793025b2`. **T3 start HEAD:** `e827d483673153a740ed7eea58bdffe53407786a` (orchestrator-reported).
- **Review-size exception:** OWNER GRANTED for this unit (see AC5-T3) — reason: `broker/src/**` is S17, so results land through the approval-gated host install and the owner commits by hand; T2's baseline is already 787 authored lines.
- **Trigger (T1/T2):** live journal 2026-11-15: `05:43:14 applyResult refused S7/S17 broker/src/reaper.ts`; `05:43:43 bindSessionAgent refused odd-apply ×2`; `05:43:45 ensureWorker ok exec ok`; `05:45:13 sandboxResult failed` — "cannot read result: sandbox session <ses> has no B→C result" after a protected-path refusal. PM/Planner cannot read back a durable protected-path result without an apply.
- **Trigger (T3):** Codex review of T2 reported flaw F1 MEDIUM — the legacy parent-guess (`git rev-list --parents` derivation) is unnecessary inference (PM-reported; no security flaw per the T2 brief).

## Task IDs

- **T1** — implementation + tests (single writer unit). **PASSED.**
- **T2** — correction unit on top of T1 (Codex verdict `msg_f3322e9b2ca5`: FLAWS_FOUND, one MEDIUM, no security flaw): preserve the ORIGINAL baseline/result pair at export; read/install/commit always diff that pair. **PASSED.**
- **PC1/PC2/NC1/NC2/NC3/NC4** — named regression controls.
- **T3** — correction unit on top of T2 (Codex F1 MEDIUM, parent-guess YAGNI): remove the legacy parent-guess derivation; keep the pre-T2 read behaviour for records without `resultBaseline`; NO new refusal.
- **ADV-PRE-T3** (`advisor-spec-pre` only), **W1** (writer, one initial + at most ONE correction), **ADV-POST** (`advisor-spec-post`), **G1/G2** (planner gates).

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

## T3 correction plan (r5, binding)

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

## Constraints (writer contract)

- COMMIT/STAGE/PUSH NOT AUTHORIZED (coordinator). Planner fixed acts may commit metadata — report HEAD moves with evidence, do not block.
- Writer PM dispatches `odd-apply` as a single unit; allowed paths: `broker/src/service.ts`, `broker/tests/service-sandbox-result.test.ts`, `ROUTER-LOG.md` ONLY; writer calls `sandbox_finish` only — never `sandbox_apply`; orchestrator installs via `host_sandbox_result_install`. Writer reports its sandbox session id + worker-side result commit for Tier2 recovery.
- No `odd/tasks` edit by the writer; no clone/worktree inside the sandbox worktree; work ON TOP of T2, no revert; HEAD stays `e827d483673153a740ed7eea58bdffe53407786a` unless Planner metadata acts move it (planner metadata commits since T3 start: `6cf97ff5e86b6536f2a360cd8354fbec00df9385` and this revision).
- Search contract: AFT = navigation; CodeGraph = relationships/impact; AST-grep = structure; `sandbox_grep` = bounded literal fallback; no shell-search bypass. Outside evidence → `EXTERNAL_CONTEXT_REQUIRED` (Purpose / Expected location / Required evidence).
- Budget: one pre-advice phase (`advisor-spec-pre`), one post-code check (`advisor-spec-post` after writer + verifier evidence), verifier only if Gate 2 requires (default routine tier — no Task Size items 1-6 named); one initial writer + at most ONE correction.

## Advisor selection (T2, historical)

- **`advisor-spec-pre`** (compulsory for every code unit) — session `ses_e20e21616ffe35Yt59BTWeODqE`. Findings folded: T2-R1 pre/post-read equality + non-empty pinned as an explicit sequence; "real lifecycle" interpretation pinned; 40- vs 64-hex deviation documented; legacy-derivation scope deviation documented with rationale; test home pinned.
- **`advisor-security-pre`** — session `ses_e20e21615ffeU3PC036ys1c6bX`. Blocking conditions folded: BC2 (all three export sites), BC4 (write+read validation, hard refuse malformed, `""` guard), BC6 (strict rev-list parser, in-memory only), BC8 (golden-message matrix + green baseline first). BC1 resolved by planner reasoning. BC3 resolved by sourcing order. BC7 resolved by direct read: the plugin install ask consumes broker-supplied `changedPaths` (`opencode/plugins/lib/host-tool-approval.ts:712-760`), never re-derives — no plugin change needed.
- **Design/UX, integration, maintainability, testing advisors skipped:** no UI, no cross-system integration, small contained diff, named test controls T2-R1..R6 + PC1-NC4 pin verification. Same rationale as T1.
- **`planner-evidence` not dispatched:** every fact was established by direct planner reads; the security advisor's gatherer claims that mattered were re-verified in source by the planner.
- `advisor-spec-post` runs after code + verifier evidence, before Gate 2.

## Advisor selection (T3 rationale)

- **`advisor-spec-pre`** (compulsory) — session `ses_e201e020effegCrgxoXjn7ZPlQ`, RAW verdict **FULFILS** (with the deviation from the draft spec strings). Raw findings folded into r5: (1) refusal-design blast radius confirmed unachievable within allowed paths and budget; (2) the regression must ALSO assert the exact full spawn-call list, not only zero rev-list; (3) the call-site comment must document the mutable-fallback limitation for field-absent records including post-T2 option-3 exports; (4) PC2 and T2-R6 field=false confirmed green without edits; (5) malformed-field handling in the SANDBOX_ACTIVE fallback confirmed byte-identical and correct under the deviation; (6) EOF blank-line removal confirmed safe; (7) ROUTER-LOG wording pinned; (8) all AC measurable.
- **`advisor-security-pre` SKIPPED:** no new refusal surface — the change deletes one spawn and one inference branch and strictly narrows behaviour; T2 had no security flaw (PM-reported) and the PM's default (spec-only) applies. No bypass surface found in planner reads (the fallback still fails closed on state/binding/namespace and rethrows the original error on any probe failure).
- **Design/UX, integration, maintainability, testing advisors skipped:** no UI, no cross-system integration, small contained diff, named regression controls pin verification. Same rationale as T1/T2.
- **`planner-evidence` not dispatched:** every fact was established by direct planner reads (line ranges observed on disk; caller relationship observed via the code graph).
- `advisor-spec-post` runs after code + verifier evidence, before Gate 2.

## Risk (T3)

Codex F1 MEDIUM (parent-guess YAGNI, PM-reported); no security boundary touched; no Task Size items 1-6 named → if Gate 2 owes a verifier, default routine tier.

## Gate 1 verdict

(appended below by the planner gate log)


## Revisions
- r1 2026-11-15T11:04:22Z planner: Initial plan for q152-protected-result-readback (T1): read-policy-scoped durable-ref fallback + stop clearing resultRef on reactivation. Cause verified against source at HEAD 18d07a5e.
- r2 2026-11-15T11:08:55Z planner: Revision 2: folded advisor-spec-pre and advisor-security-pre findings into binding plan amendments (state bound, ref-equality, per-site binding, ordering invariant, NC3/NC4, B-check enumeration).
- r3 2026-11-15T12:32:23Z planner: T2 correction unit plan r3: pair preservation folded with advisor-spec-pre and advisor-security-pre blocking conditions
- r4 2026-11-15T15:43:59Z planner: T3 correction plan r4: derivation-only removal (Codex F1), planner-owned deviation rejects the draft's absent-field refusal on observed test blast radius; no new refusal.
- r5 2026-11-15T15:46:55Z planner: r5: folded advisor-spec-pre (ses_e201e020effegCrgxoXjn7ZPlQ, FULFILS) — exact call-list assertion, call-site limitation documentation, PC2/T2-R6 green confirmation.

## Gates
- T1 PASS 2026-11-15T11:09:00Z planner ref=odd/tasks/q152-protected-result-readback.md r2 commit 5de5ed0837a8139b67e1015fe90230b8f5d01bbc; advisor-spec-pre ses_e211dfac8ffenjaB0TXjTFp7bl; advisor-security-pre ses_e211dfac9ffe29DyZ0S0f1kWGZ
- T2 PASS 2026-11-15T12:32:30Z planner ref=odd/tasks/q152-protected-result-readback.md r3 commit 253a2e56879cb121d4db474ed0c02f60107c909b
- T3 PASS 2026-11-15T15:47:00Z planner ref=odd/tasks/q152-protected-result-readback.md r5 commit 16f90a61d36e4d0d535b0a212cf439aebb64341d
