# ODD Task — q152-protected-result-readback

## Route / trigger evidence

- **Route:** `workflow-odd-secure` → `pm-odd`. **Task class:** bug investigation (code unit).
- **rdd_mode:** enabled (source: global). **Native review:** user-owned, separate; not run by this unit.
- **Branch:** `fix/protected-result-readback`. **HEAD:** `18d07a5e59768a8d0a2d0e0c4f5008ea793025b2` (observed branch match, detached false). **last_reviewed_boundary:** `18d07a5e59768a8d0a2d0e0c4f5008ea793025b2`.
- **Trigger:** live journal 2026-11-15: `05:43:14 applyResult refused S7/S17 broker/src/reaper.ts`; `05:43:43 bindSessionAgent refused odd-apply ×2`; `05:43:45 ensureWorker ok exec ok`; `05:45:13 sandboxResult failed` — "cannot read result: sandbox session <ses> has no B→C result" after a protected-path refusal. PM/Planner cannot read back a durable protected-path result without an apply.

## Task IDs

- **T1** — implementation + tests (single writer unit, one initial writer + at most ONE correction).
- **PC1/PC2/NC1/NC2/NC3/NC4** — named regression controls (below).
- **ADV-PRE** (one pre-advice phase: `advisor-spec-pre` + `advisor-security-pre`), **W1** (writer), **V1** (HIGH-risk independent verifier `gentle-ai-verify` where available), **ADV-POST** (one post-code check: `advisor-spec-post`), **G1/G2** (planner gates).

## Problem

A sandbox writer result touching protected S7/S17 paths (e.g. `broker/src/reaper.ts`) exists on host as `refs/opencode-sandbox/result/<ses>` over baseline, but `sandboxResult` / `host_sandbox_result` fails `cannot read result: sandbox session <ses> has no B→C result` after `applyResult` was refused. The result is durable on disk yet unreadable by the PM/Planner without an apply.

## Confirmed cause (observed against source at HEAD `18d07a5e`; verify during implementation, do not re-derive)

1. **Refusal is NOT the cause.** `applyResultOp` S7/S17 refusal (`broker/src/service.ts:2966-2973`) transitions `APPLY_PENDING→RESULT_READY` with patch `{ error }` only; `Store.transition` merges the patch (`broker/src/state.ts:208-213`, spread `...record, ...patch`), so `resultRef` survives the refusal.
2. **Reactivation forgets the ref.** Later `ensureWorker` re-activation: the state switch (`service.ts:584-608`) falls through `RESULT_READY` when the worker is `DESTROYED`/`FAILED` (or missing), re-snapshots (`runSnapshot` moves the canonical baseline ref, `service.ts:1533`), and the `CREATING_SANDBOX→SANDBOX_ACTIVE` transition sets `resultRef: undefined` (`service.ts:692`, patch object `683-699`). The durable ref stays on disk; the record forgets it.
3. **Read policy then fails closed.** `resolveResultRefs` read path requires the record state ∈ `RESULT_READABLE_STATES` (`RESULT_READY|RETAINED|APPLIED`, `service.ts:4011-4015`) AND `record.resultRef` (`service.ts:4095-4100`), so the read throws the observed error although the ref exists. `ensureWorker` success at 05:43:45 proves the record existed.

## Approach (minimal; read-policy-scoped)

`broker/src/service.ts` is also edited by unmerged `feat/q102-p1c-review-trigger` — keep the diff tight, no unrelated refactor, rebase-aware.

**A. READ-ONLY durable-ref fallback for `RESULT_READ_POLICY` only.**
In `buildSandboxResultOp` (`service.ts:4357`), wrap the two `RESULT_READ_POLICY` resolution sites (primary `:4366`, compare `:4377`) with one shared helper. Conditions, evaluated PER SITE against the target session of that site (primary: `payload.sandboxSessionID ?? req.sessionID`; compare: `payload.compareSandboxSessionID` — its own record, its own binding):

1. Standard resolution threw the read-policy "no B→C result" `StateError`.
2. Target record exists AND `record.projectID === projectID`. An undefined `record.projectID` means the fallback does NOT fire (fail closed, mirroring the primary's "project not in allowlist" treatment).
3. **State-bounded (no state creep):** the fallback fires ONLY when `record.state === "SANDBOX_ACTIVE"` — the reactivation target state that is the bug's scope. Records in any other non-readable state (`HOST_READ_ONLY`, `CREATING_SANDBOX`, `FAILED_CLOSED`, `REJECTED`, ...) with a surviving durable ref must rethrow the ORIGINAL error verbatim (NC3). This keeps the fallback from turning e.g. a failed/discarded-adjacent record readable again.
4. **No corrupted-ref healing:** fires only when `record.resultRef === undefined || record.resultRef === resultRef(sessionID)`. A stored ref that differs from the canonical derived ref (tampered/out-of-namespace/corrupt) is never silently healed — rethrow the original error.
5. The read ref is always the canonical broker-derived `resultRef(sessionID)` (gitops; `assertRefComponent` inside; fixed `RESULT_REF_PREFIX` namespace) — never a caller-supplied ref string.
6. The durable ref resolves via the existing fixed argv `buildResultCommitArgv` (`broker/src/sandbox-result.ts:66-68`, `git rev-parse --verify <ref>^{commit}` — a non-commit object fails the peel) spawned read-only through the EXISTING capped spawn helper (`runHostStep` pattern), with project binding strictly checked BEFORE any git spawn (ordering invariant — no cross-project ref-existence probe). Git stderr/stdout of the rev-parse is discarded, never stringified into the rethrown error.

On success return `{ baseline: record.baselineRef ?? baselineRef(sessionID), result: resultRef(sessionID) }` and proceed into the unchanged `readSandboxResult`. If the rev-parse fails, rethrow the ORIGINAL `StateError` verbatim so a no-result session still fails with the precise wording (NC2). If the resolved baseline ref fails to resolve in the subsequent diff step, that step's existing fail-closed `StateError` surfaces — never an empty or partial diff. **Baseline caveat (explicit limitation, do not "fix"):** after reactivation the canonical baseline ref points at the re-snapshot B′. In the protected-refusal scenario the host worktree is untouched, so `tree(B′) == tree(B)` and the B′→C patch is byte-identical to B→C. If the host has since diverged, the readback reflects the current baseline→result diff; the payload already exposes what was diffed (`baseline: { ref }`, `result: { ref, commit, ... }` identity fields in `SandboxResultReadPayload`), so the reader can see it. The writer must NOT attempt old-baseline history archaeology. (Non-blocking follow-up, NOT this unit: expose the baseline commit id alongside the ref name.)

**B. Root-cause hygiene: stop clearing `resultRef` on reactivation** — drop `resultRef: undefined` from the reactivation patch (`service.ts:692`) so the record never forgets a durable result. Required checks, enumerated (not left vague):
- Impact-enumerate `prepareResult` / `keepResult` / `discardResult` and every branch on `record.resultRef` presence: confirm none relies on the field being cleared in `SANDBOX_ACTIVE`, and that their transition lists do not admit `SANDBOX_ACTIVE` (they operate from result-family states via `assertLegalTransition`).
- Enumerate the state lists of `RESULT_INSTALL_POLICY` (`:4445`), `resolveCommitResult` (`:4129`), apply (`RESULT_READY` gate `:2924`), keep/discard: confirm the reactivation state is absent everywhere, so a retained `resultRef` can never make install/commit/apply/keep/discard act on a pre-reactivation result.
With B alone the state gate still fails the primary read, so A is still required; B alone widens nothing.

**C. No widening.** No S7/S17 check order, message, or exit change; no `applyResultOp` edit; no install/commit policy widening (sites above untouched; `RESULT_READABLE_STATES` list unchanged — the fallback lives in the read op, not in the shared state list, precisely so install/commit cannot inherit it); `authorizeHostDispatch` unchanged.

## Tests (`broker/tests/service-sandbox-result.test.ts`; has `readableRecord()` :39, `makeCtx()` :55, `spawnStub()` :81) — named, with exact assertions

- **PC1** — protected-path result after a refused apply remains readable: state `RESULT_READY`, `resultRef` set, durable ref resolves; read returns non-empty patch text and `patchBytes` present and equal to the full diff byte length (use a small fixture patch so the raw read is complete — `patchBytes` is intentionally omitted and `rawPatchTruncated: true` when the raw patch hits the cap).
- **PC2** — after reactivation (record in `SANDBOX_ACTIVE`, `resultRef` cleared/absent — test BOTH: cleared under current code, and retained under approach B) the same durable ref is STILL readable: same non-empty patch text and byte equality as PC1.
- **NC1** — `applyResult` on the protected result still refuses with the S7/S17 message prefix `result touches protected paths (S7/S17):` and the protected file remains untouched on the host (worktree unchanged).
- **NC2** — a no-result session (durable ref absent; rev-parse fails) still fails with the exact wording `cannot read result: sandbox session <id> has no B→C result` — the fallback must not fabricate a result.
- **NC3** — a record in a NON-eligible non-readable state (e.g. `FAILED_CLOSED`) with a surviving durable ref rethrows the original error verbatim — the fallback's state bound holds; no state creep.
- **NC4** — after reactivation with `resultRef` retained (approach B), install, commit, apply, keep and discard all still refuse on state grounds with unchanged messages — retained ref enables no stale-result action.
- Keep existing assertions green (or update only those that encoded the buggy `resultRef` clearing).

## Acceptance criteria

1. Focused `bun test tests/service-sandbox-result.test.ts` green incl. PC1/PC2/NC1/NC2/NC3/NC4 + `tests/service-apply.test.ts` green.
2. S7/S17 refusal byte-identical (order, message, exit unchanged).
3. Diffstat confined to `broker/src/service.ts` (+ `broker/src/sandbox-result.ts` only if genuinely needed), `broker/tests/**`, and `ROUTER-LOG.md`.
4. Writer changed no commit/stage/push/branch state.

## Non-goals

No role-policy or tool-classification change; no `staging-chain.ts`, `review-clone.ts`, `reaper.ts`, install/commit change; no `odd/tasks` edit by the sandbox writer (Planner owns the tracker); no clone/worktree inside the sandbox worktree; no old-baseline archaeology; no baseline-commit-id payload change (queued follow-up only).

## Constraints (writer contract)

- COMMIT/STAGE/PUSH NOT AUTHORIZED (coordinator). Planner fixed acts may commit metadata — report HEAD move with evidence, do not block.
- Writer PM dispatches `odd-apply` as a single unit; allowed paths confined to AC-3's list; writer calls `sandbox_finish` only — never `sandbox_apply`; orchestrator installs via `host_sandbox_result_install`.
- No `odd/tasks` edit by the writer; no clone/worktree inside the sandbox worktree.
- Search contract: AFT = navigation; CodeGraph = relationships/impact; AST-grep = structure; `sandbox_grep` = bounded literal fallback; no shell-search bypass. Outside evidence → `EXTERNAL_CONTEXT_REQUIRED` (Purpose / Expected location / Required evidence).
- Budget: one pre-advice phase, one post-code check, HIGH-risk independent verifier where available; one initial writer + at most ONE correction.

## Advisor selection (rationale)

- **`advisor-spec-pre` + `advisor-security-pre`** (one pre-advice phase): code unit touching a protected-path security boundary; spec advisor is compulsory for every code unit; security is the single materially affected surface. Design/UX, integration, maintainability, and testing advisors skipped: no UI, no cross-system integration, diff is small and contained, and named test controls PC1–NC4 already pin verification. `advisor-spec-post` runs after code + verifier evidence, before Gate 2.
- Pre-advice executed: `advisor-spec-pre` (session `ses_e211dfac8ffenjaB0TXjTFp7bl`: 22 PASS / 4 MISS / 5 RISK — all folded in as the per-site binding, undefined-projectID fail-closed, concrete impact-check wording, read-only-scope verification, and TEXT+BYTES semantics above) and `advisor-security-pre` (session `ses_e211dfac9ffe29DyZ0S0f1kWGZ`: blocking items folded in as conditions 3–6, NC3/NC4, and the B-check enumeration; non-blocking items recorded as follow-ups). `planner-evidence` not dispatched: all facts established by direct reads.
- Confirmed for the writer from source: the "no B→C result" wording is unique to the readable-state/missing-ref failure path in `resolveResultRefs` (`service.ts:4068-4072, 4096-4100`), so the fallback's trigger-error identification is unambiguous.

## Gate 1 verdict

(appended below by the planner gate log)


## Revisions
- r1 2026-11-15T11:04:22Z planner: Initial plan for q152-protected-result-readback (T1): read-policy-scoped durable-ref fallback + stop clearing resultRef on reactivation. Cause verified against source at HEAD 18d07a5e.
- r2 2026-11-15T11:08:55Z planner: Revision 2: folded advisor-spec-pre and advisor-security-pre findings into binding plan amendments (state bound, ref-equality, per-site binding, ordering invariant, NC3/NC4, B-check enumeration).

## Gates
- T1 PASS 2026-11-15T11:09:00Z planner ref=odd/tasks/q152-protected-result-readback.md r2 commit 5de5ed0837a8139b67e1015fe90230b8f5d01bbc; advisor-spec-pre ses_e211dfac8ffenjaB0TXjTFp7bl; advisor-security-pre ses_e211dfac9ffe29DyZ0S0f1kWGZ
