# ODD Task — q152-protected-result-readback

## Route / trigger evidence

- **Route:** `workflow-odd-secure` → `pm-odd`. **Task class:** bug investigation (code unit).
- **rdd_mode:** enabled (source: global). **Native review:** user-owned, separate; not run by this unit.
- **Branch:** `fix/protected-result-readback`. **HEAD:** `18d07a5e59768a8d0a2d0e0c4f5008ea793025b2` (observed branch match, detached false). **last_reviewed_boundary:** `18d07a5e59768a8d0a2d0e0c4f5008ea793025b2`.
- **Trigger:** live journal 2026-11-15: `05:43:14 applyResult refused S7/S17 broker/src/reaper.ts`; `05:43:43 bindSessionAgent refused odd-apply ×2`; `05:43:45 ensureWorker ok exec ok`; `05:45:13 sandboxResult failed` — "cannot read result: sandbox session <ses> has no B→C result" after a protected-path refusal. PM/Planner cannot read back a durable protected-path result without an apply.

## Task IDs

- **T1** — implementation + tests (single writer unit, one initial writer + at most ONE correction). **PASSED.**
- **T2** — correction unit on top of T1 (Codex verdict `msg_f3322e9b2ca5`: FLAWS_FOUND, one MEDIUM, no security flaw): preserve the ORIGINAL baseline/result pair at export; read/install/commit always diff that pair.
- **PC1/PC2/NC1/NC2/NC3/NC4** — named regression controls (below).
- **ADV-PRE** (one pre-advice phase: `advisor-spec-pre` + `advisor-security-pre`), **W1** (writer), **V1** (HIGH-risk independent verifier `gentle-ai-verify` where available), **ADV-POST** (one post-code check: `advisor-spec-post`), **G1/G2** (planner gates).

## Problem

A sandbox writer result touching protected S7/S17 paths (e.g. `broker/src/reaper.ts`) exists on host as `refs/opencode-sandbox/result/<ses>` over baseline, but `sandboxResult` / `host_sandbox_result` fails `cannot read result: sandbox session <ses> has no B→C result` after `applyResult` was refused. The result is durable on disk yet unreadable by the PM/Planner without an apply.

## Confirmed cause (observed against source at HEAD `18d07a5e`; verify during implementation, do not re-derive)

1. **Refusal is NOT the cause.** `applyResultOp` S7/S17 refusal (`broker/src/service.ts:2966-2973`) transitions `APPLY_PENDING→RESULT_READY` with patch `{ error }` only; `Store.transition` merges the patch (`broker/src/state.ts:208-213`, spread `...record, ...patch`), so `resultRef` survives the refusal.
2. **Reactivation forgets the ref.** Later `ensureWorker` re-activation: the state switch (`service.ts:584-608`) falls through `RESULT_READY` when the worker is `DESTROYED`/`FAILED` (or missing), re-snapshots (`runSnapshot` moves the canonical baseline ref, `service.ts:1533`), and the `CREATING_SANDBOX→SANDBOX_ACTIVE` transition sets `resultRef: undefined` (`service.ts:692`, patch object `683-699`). The durable ref stays on disk; the record forgets it.
3. **Read policy then fails closed.** `resolveResultRefs` read path requires the record state ∈ `RESULT_READABLE_STATES` (`RESULT_READY|RETAINED|APPLIED`, `service.ts:4011-4015`) AND `record.resultRef` (`service.ts:4095-4100`), so the read throws the observed error although the ref exists. `ensureWorker` success at 05:43:45 proves the record existed.

## T1 outcome (built on; do not revert)

T1's diff is RESTORED UNCOMMITTED in the working tree: `broker/src/service.ts` + `broker/tests/service-sandbox-result.test.ts`, 2 files, +388/−9, host suite 2192 pass / 0 fail at T1 time. Observed on disk: `isNoReadableResultError` (`service.ts:4361-4370`), `resolveReadResultRefs` SANDBOX_ACTIVE fallback (`4384-4438`), and the CREATING_SANDBOX→SANDBOX_ACTIVE patch no longer clears `resultRef` (`683-698`). T2 corrects the residual Codex MEDIUM: the fallback (and read/install/commit generally) resolves the baseline from the MUTABLE `record.baselineRef ?? baselineRef(sessionID)` (`4081-4083`, `4112-4114`, `4434`), so after reactivation (`runSnapshot` repoints the baseline ref to B′) the diffed range is B′→C, not the exported pair B→C.

## T2 approach (minimal; pair preservation)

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

## Tests

Home: `broker/tests/service-sandbox-result.test.ts` by default; the REAL-lifecycle regression may live in a sibling `broker/tests/service-sandbox-result-lifecycle.test.ts` if the file's stub-spawn ctx conflicts — the writer states the choice in ROUTER-LOG.

- **GREEN BASELINE FIRST:** writer runs the full broker suite BEFORE any edit and records the result. If environment-suspect failures appear (e.g. EACCES `/nonexistent`), they must reproduce identically pre-edit to count as pre-existing; T2's gate is ZERO new failures.
- **T2-R1 (RED FIRST):** REAL ensureWorker lifecycle — real tmp git repo, real `ctx.git.spawn`, real `SessionStore`, real `ensureWorker`/`buildPrepareResultOp`/`buildSandboxResultOp`; ONLY the Msb adapter (`createWorker`/`copyIn`/`exec`/`stop`/`remove`) is stubbed. Pinned sequence: (1) `ensureWorker` → `prepareResult` export over B → read, capture patch text AND `patchBytes`; (2) deterministic host divergence between export and reactivation (host worktree gains a line absent in B and C, so the current tree diffs B′→C ≠ pre-read; or host file set to C's content → empty/C-to-C patch — writer picks the deterministic variant); (3) `ensureWorker` reactivation (worker DESTROYED) so `runSnapshot` repoints the baseline ref to B′; (4) read again: patch text and `patchBytes` must EQUAL the pre-reactivation read exactly and be NON-EMPTY. RED against the current tree (T1 applied) must be observed and recorded VERBATIM before fixing.
- **T2-R2:** post-reactivation read exposes the ORIGINAL baseline identity: payload baseline fields show B; diff content contains a line present only in C; never C→C.
- **T2-R3:** legacy record without `resultBaseline`: exactly-one-parent result reads B→C via parent derivation; merge or root keeps previous behaviour; malformed rev-list outputs (mismatch/multiline/non-zero) keep previous behaviour; the store is unchanged after derivation (never persisted).
- **T2-R4 (BC2):** `keepResultOp` and `removeWorkerVerified` exports persist `resultBaseline` equal to the export-time baseline identity.
- **T2-R5 (BC4):** malformed `resultBaseline` (`""`, uppercase, abbreviated, garbage) on a readable-state record → hard refusal with the distinct message, never silent fallback.
- **T2-R6 (BC5c):** rehydrate→rollback cycle (`811`→`919`) preserves the pair — with the field, the read is still B→C; a legacy record in the same cycle keeps previous behaviour.
- Keep PC1/PC2/NC1-NC4 and every existing assertion green; update ONLY assertions that encoded mutable-baseline pairing.

## Acceptance criteria

1. AC1 `bun test tests/service-sandbox-result.test.ts` + `tests/service-apply.test.ts` green incl. T2-R1 (RED observed before GREEN, verbatim), T2-R2..R6, PC1/PC2/NC1-NC4; full broker suite zero new failures vs the recorded baseline.
2. AC2 S7/S17 refusal byte-identical (order, message, exit unchanged; golden-message matrix green); no gating widening; diffstat confined to `broker/src/service.ts`, `broker/tests/**`, `ROUTER-LOG.md`, and `broker/src/types.ts` (record field + its doc comment only).
3. AC3 writer changed no commit/stage/push/branch state; HEAD stays `03210aa32d8107cda5cbfa85a4ac15f87fdbc2f3` unless Planner metadata acts move it.

## Non-goals

No role-policy or tool-classification change; no `staging-chain.ts`, `review-clone.ts`, `reaper.ts` change; no install/commit policy change; no clone/worktree inside the sandbox worktree; no history archaeology beyond the single one-parent rev-list read; no ancestry `merge-base --is-ancestor` check (queued follow-up); no `resultBaseline === snapshotIdentity` cross-check (rejected — would break post-reactivation reads); no baseline-commit-id payload change beyond what the existing identity fields already expose (queued follow-up).

## Constraints (writer contract)

- COMMIT/STAGE/PUSH NOT AUTHORIZED (coordinator). Planner fixed acts may commit metadata — report HEAD move with evidence, do not block.
- Writer PM dispatches `odd-apply` as a single unit; allowed paths confined to AC-2's list; writer calls `sandbox_finish` only — never `sandbox_apply`; orchestrator installs via `host_sandbox_result_install`. Writer reports its sandbox session id + worker-side result commit for Tier2 recovery.
- No `odd/tasks` edit by the writer; no clone/worktree inside the sandbox worktree.
- Search contract: AFT = navigation; CodeGraph = relationships/impact; AST-grep = structure; `sandbox_grep` = bounded literal fallback; no shell-search bypass. Outside evidence → `EXTERNAL_CONTEXT_REQUIRED` (Purpose / Expected location / Required evidence).
- Budget: one pre-advice phase (this gate), one post-code check (`advisor-spec-post` after writer + verifier evidence), HIGH-risk independent verifier where available; one initial writer + at most ONE correction.

## Advisor selection (rationale)

- **`advisor-spec-pre`** (compulsory for every code unit) — session `ses_e20e21616ffe35Yt59BTWeODqE`. Findings folded: T2-R1 pre/post-read equality + non-empty pinned as an explicit sequence; "real lifecycle" interpretation pinned; 40- vs 64-hex deviation documented; legacy-derivation scope deviation documented with rationale; test home pinned.
- **`advisor-security-pre`** — session `ses_e20e21615ffeU3PC036ys1c6bX`. Blocking conditions folded: BC2 (all three export sites — planner verified `3287` and `5438-5442` in source), BC4 (write+read validation, hard refuse malformed, `""` guard), BC6 (strict rev-list parser, in-memory only), BC8 (golden-message matrix + green baseline first). BC1 resolved by planner reasoning (cross-check rejected — breaks post-reactivation reads; format validation + hard refusal instead). BC3 resolved by sourcing order (snapshotIdentity.commit is broker-attested in the same transition that moved the ref; rev-parse fallback confined to the finish-claimed site). BC7 resolved by direct read: the plugin install ask consumes broker-supplied `changedPaths` (`opencode/plugins/lib/host-tool-approval.ts:712-760`), never re-derives — no plugin change needed.
- **Design/UX, integration, maintainability, testing advisors skipped:** no UI, no cross-system integration, small contained diff, named test controls T2-R1..R6 + PC1-NC4 pin verification. Same rationale as T1.
- **`planner-evidence` not dispatched:** every fact was established by direct planner reads; the security advisor's gatherer claims that mattered (export sites, 919 cycle, plugin ask) were re-verified in source by the planner.
- `advisor-spec-post` runs after code + verifier evidence, before Gate 2.

## Gate 1 verdict

(appended below by the planner gate log)


## Revisions
- r1 2026-11-15T11:04:22Z planner: Initial plan for q152-protected-result-readback (T1): read-policy-scoped durable-ref fallback + stop clearing resultRef on reactivation. Cause verified against source at HEAD 18d07a5e.
- r2 2026-11-15T11:08:55Z planner: Revision 2: folded advisor-spec-pre and advisor-security-pre findings into binding plan amendments (state bound, ref-equality, per-site binding, ordering invariant, NC3/NC4, B-check enumeration).
- r3 2026-11-15T12:32:23Z planner: T2 correction unit plan r3: pair preservation folded with advisor-spec-pre and advisor-security-pre blocking conditions

## Gates
- T1 PASS 2026-11-15T11:09:00Z planner ref=odd/tasks/q152-protected-result-readback.md r2 commit 5de5ed0837a8139b67e1015fe90230b8f5d01bbc; advisor-spec-pre ses_e211dfac8ffenjaB0TXjTFp7bl; advisor-security-pre ses_e211dfac9ffe29DyZ0S0f1kWGZ
- T2 PASS 2026-11-15T12:32:30Z planner ref=odd/tasks/q152-protected-result-readback.md r3 commit 253a2e56879cb121d4db474ed0c02f60107c909b
