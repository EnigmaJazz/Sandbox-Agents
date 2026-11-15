# q153-odd-side-ref-commits — T3: sticky ambiguous record outcome across CAS attempts

**Unit:** q153-odd-side-ref-commits · **Task:** T3 · **Branch:** `feat/odd-side-ref-commits` @ `2ad60ec882f4bd1998c48d8603cf027ed5e7a8f5` (PM-verified anchor) · **RDD:** on · **Plan rev:** r4

**T2 record (on file):** F1/F2/F3 correction landed on the installed bytes; T2 candidate c55a522e; suite baseline 2233 pass / 9 skip / 0 fail (PM brief — writer re-verifies). T2 Gate PASS 2026-11-15T19:27:51Z. This T3 plan supersedes the T2 plan body; correction-only: one defect + one regression test.

## 1. Objective (orchestrator intent — authoritative)

`recordPlanDocSideRef` keeps ONE `failure` variable reassigned per CAS retry. An update-ref throw/timeout is recorded `not-recorded`; a later clean CAS loss advances tip; the exhaustion return hands back the last failure `not-recorded`, forgetting an earlier ambiguous attempt that may have landed. `buildPlanArchiveOp` sees `committed:false` without `uncertain` and reverses the move while the record may exist — destruction, not conservatism, is the failure mode. Fix with a sticky `ambiguous` flag (exact fixes A–D below) plus ONE regression test. No wider refactor. Writer edits installed files in place, single lifecycle; nothing committed/staged/pushed by the writer.

## 2. Verified facts (observed — direct on-disk reads this session unless labelled)

| Fact | Evidence |
|---|---|
| Recorder :6552-6674; single `let failure` :6600 reassigned in the update-ref throw catch :6638-6642 and the nonzero/timeout branch :6648-6653; :6657 and :6660 return the last `failure` | observed |
| Ambiguity: a throw leaves `updated === undefined` (:6634-6643); a timeout sets `updated.timedOut` (:6652); neither proves non-publication, yet both record `outcome:"not-recorded"`. A nonzero exit WITHOUT timeout (stale-info CAS loss) IS provable via the readable reconciliation :6655 | observed |
| Attempt loop :6601; `PLAN_DOC_SIDE_REF_ATTEMPTS = 3` :6416; success returns :6645 (status 0 && !timedOut) and :6656 (observed === newCommit); tip advance :6658 | observed |
| Outer catch :6661-6668: uncertain iff `writeAttempted && commitError.startsWith("PLAN_DOC_SIDE_REF_UNREADABLE")`; `planArchiveFailure` :7177-7181 emits `${code}: ${detail}` | observed |
| Archive tail :7303-7337: `committed===false && outcome==="uncertain"` → `PLAN_ARCHIVE_COMMIT_UNCERTAIN` + cause=recorded, `uncertain` guard bypasses rollback (:7333-7337); plain `committed===false` → `PLAN_ARCHIVE_COMMIT_FAILED` + `rollbackPlanArchiveMove` | observed |
| Recorder callers: `commitPlanDocRevision` :6482 and the archive core :7312 (codegraph blast radius). Commit-result spread consumers: planDocWrite :7144, gateVerdict :6826, gateVerdictAuto :7049-7050, taskMark :7639 — none branch on `outcome`; only the recorder and the archive tail do | observed (codegraph) + advisor-observed (spread lines) |
| Tests: rollback-on-status-1 :212-232; unreadable-uncertain :234-261 (cause pinned); landed-under-throw :263-280 (real update then EBUSY → `committed:true` via the :6656 short-circuit); mechanical model for the new test: plan-doc-commit.test.ts :496-517 advances a distinct decoy on EVERY update-ref then status 1 | observed |
| No-op exact equality plan-doc-commit.test.ts :347 `toEqual({committed:false})` — no-op path stays outcome-less, untouched | advisor-observed |

## 3. Design contract (implement exactly; wording refinements allowed, semantics not)

### 3.1 Fix A — sticky ambiguous flag
`let ambiguous = false;` beside `writeAttempted` (:6559). Set `ambiguous = true` ONLY in:
1. the update-ref throw catch (:6637-6643), alongside the existing failure assignment (`updated` stays undefined);
2. the :6647 branch, when `updated.timedOut === true`.
A nonzero exit WITHOUT timeout must NEVER set it — the readable reconciliation at :6655 proves non-publication. Monotonic set-once (never resets).

### 3.2 Fix B — fail() helper at BOTH miss returns
Declare immediately after the `failure` declaration (:6600), before the attempt loop — the only placement visible to both the in-loop return :6657 and the post-loop return :6660 (integration advisor: a const at :6657 is invisible at :6660; one after the loop is TDZ at :6657):
`const fail = (): PlanDocCommitResult => ambiguous ? { committed: false, outcome: "uncertain" as const, commitError: failure.commitError } : failure;`
Call it at the :6657 return (`observed === undefined || observed === tip`) and the :6660 exhaustion return. Required rationale comment: `observed === tip` proves THIS attempt did not move the ref, but a PREVIOUS ambiguous attempt may have landed; the sticky flag must survive later clean failures.

### 3.3 Fix C — outer catch condition
:6667 becomes: `if (ambiguous || (writeAttempted && commitError.includes("PLAN_DOC_SIDE_REF_UNREADABLE"))) result.outcome = "uncertain";`
- `ambiguous` alone suffices: any error after an ambiguous attempt leaves that attempt's publication unproven (later attempt's read-tree failure, or a retry symbolic-check UNREADABLE — this intentionally supersedes the T2 "retry symbolic refusal is always plain" narrow rule when an earlier attempt was ambiguous).
- `includes()`, not `startsWith()` (PM choice; safe widening — planArchiveFailure emits `CODE: detail`).
- Update the catch comment (:6662-6664) and the recorder docstring line (:6468-6470) to the broadened rule — minimal rewording (integration advisor finding 4).

### 3.4 Fix D — no ancestry detection (explicitly skipped, reason on record)
`uncertain` already prevents destructive rollback at :7316-7323/:7334. Detecting whether an ambiguous write landed via ancestry would add a second read inside the race window for no added safety.

### 3.5 Accepted conservative edge (decision on record)
After an ambiguous attempt, a later readable reconciliation strictly proves only the LAST attempt missed; the sticky flag still reports `uncertain` even where deeper analysis could prove non-publication. Safe direction (move never undone; no false "proven failure"). Consequence: a retry after an uncertain archive outcome hits `PLAN_ARCHIVE_DESTINATION_EXISTS` — recovery stays manual, which is the T2-installed uncertain posture. Minimal-diff choice per PM.

## 4. Test plan (TDD: RED before GREEN)

### 4.1 RED phase
Add the test below FIRST and run the targeted suite against the installed bytes; it MUST fail today with `PLAN_ARCHIVE_COMMIT_FAILED` + rollback (the last failure is `not-recorded`). Capture the failing test name + ≥1 failure line into evidence. GREEN only after RED is recorded.

### 4.2 New regression test (broker/tests/plan-archive.test.ts, modelled on :234-261 with the mechanics of plan-doc-commit.test.ts :496-517)
- `seed(root, "odd/tasks/alpha.md", ...)`; record `headOf(root)`.
- Stub `update-ref` on the archive message (same argv filter as :218/:241: `argv[1] === "update-ref" && message includes "archive tasks/alpha"`):
  - call 1: advance `refs/odd/<branch>` with a DISTINCT decoy (real `commit-tree` of `HEAD^{tree}` + `update-ref` — the concurrent-writer advance), THEN throw (spawn EIO style). The advance on the THROWING call is REQUIRED (integration advisor BLOCKING finding 1): without it the attempt-1 reconciliation reads `undefined` and the recorder returns at :6657 after one attempt — exhaustion never runs.
  - calls 2 and 3: advance a NEW distinct decoy each, then return `{ status: 1, stdout: "", stderr: "stale info\n", timedOut: false }`.
  - all `rev-parse` reads stay real (readable reconciliation throughout; the ambiguity comes only from attempt 1's throw).
- Assert: rejects with /PLAN_ARCHIVE_COMMIT_UNCERTAIN/ and NOT /PLAN_ARCHIVE_COMMIT_FAILED/; `cause.committed === false`; `cause.outcome === "uncertain"`; destination EXISTS with the archived bytes; source GONE (move NOT reversed); HEAD unchanged.
- This flow returns at :6660 (exhaustion). Accepted coverage gap (decision on record): the :6657 ambiguous arm (`observed === tip` after an ambiguous attempt) is the same one-expression helper and stays untested; the PM's one-test shape is kept — do NOT add a second scenario.
- Existing tests pass UNCHANGED: :212-232 (no throw/timeout → plain not-recorded → FAILED + rollback), :234-261 (throw + unreadable → uncertain; both arms of fix C fire), :263-280 (real update landed → :6656 `committed:true` before fail()), :184-210. plan-doc-commit.test.ts CAS/boundary/no-op tests unchanged (six-file GREEN gate covers).

### 4.3 GREEN + verification (writer + verifier evidence)
1. GREEN targeted: `bun --cwd broker test tests/plan-doc-commit.test.ts tests/plan-archive.test.ts tests/plan-doc-write.test.ts tests/plan-gate-verdict.test.ts tests/task-mark.test.ts tests/plan-root-protection.test.ts --reporter=dot` (the last four run UNCHANGED — inert coverage).
2. FULL: `bun --cwd broker test --reporter=dot` — baseline 2233 pass / 9 skip / 0 fail (PM-reported; writer records actual). Any failure is a regression.
3. BUILD: `bun build --target=bun broker/src/main.ts`.
4. Proof: `git diff --stat` + `git diff --check`; correction-only authored-line count vs §6; the new test's RED and GREEN output quoted in evidence.

## 5. Edit surface
1. `broker/src/service.ts` — recorder region only: :6559 (flag), :6600 (helper), :6637-6643 + :6647 (flag sets), :6657 + :6660 (fail() calls), :6667 (catch condition), comments :6468-6470 and :6662-6664. Line numbers re-verified against on-disk bytes this session; the codegraph index is frozen — re-verify each hunk before editing.
2. `broker/tests/plan-archive.test.ts` — one new test.
Nothing else. `docs/config-manifest-host-tools.md` and `opencode/plugins/lib/tool-specs-host-ops.ts` are OUT of scope (report-only): the T3 broadening does not falsify their installed wording ("proven record failure restores the source; an uncertain record outcome leaves the move in place" remains true for proven failures) — recorded as report-only notes, no edit.

## 6. Budget
Target ~25-45 authored lines incl test (flag ~1; flag-set ~2; helper + comment ~5; two return swaps ~0-2; catch condition ~1; comment updates ~4; test ~25-30). If the live count nears 80: STOP and report — never trim correct code or delete a control to fit.

## 7. Off-limits (writer brief)
Non-goals verbatim from the orchestrator: no ref name/temp-index/no-op/attempt-bound/ancestry/F1/F3/caller-shape changes; no Q152 (`service.ts` :683 and :4011-4434) or C3 (:7738); no new op/record/validation/role change; S17 paths beyond `broker/src/service.ts` + `broker/tests/plan-archive.test.ts` report-only; no commit/stage/push/worktree/restart/host-config/gitignore/doc/plugin changes. Writer: odd-apply single-lifecycle, English artifacts, AGENTS.md absolute constraints; complete edits → targeted GREEN → `sandbox_finish` → `sandbox_apply`. On S17 refusal do NOT retry or bypass — `sandbox_finish` and report the result ref (orchestrator lands the frozen result via `host_sandbox_result_install`; owner commits the exact paths by hand).

## 8. Advisor selection (recorded) and pre-code findings adopted
- `advisor-spec-pre` (compulsory; ses_e1f24d5dcffeT8Qv7PV4eHgr94) — RAW read. Verdict: spec-faithful 1:1, no missed edge cases (12-item edge table: ambiguous+later-throw, ambiguous+later-success, all-throw, conservative edge, pre-write boundary, all four existing archive tests, stub exhaustion trace, consumer routing, helper closure, budget).
- `advisor-integration-pre` (single surface advisor; git-state record contract → archive reversal, same surface as T2; ses_e1f24d5dbffeSWhJEd1OwQWL7C) — RAW read. Adopted: BLOCKING 1 — the throwing call must ALSO advance the ref or the loop never exhausts (§4.2); SHOULD-FIX — helper declared before the loop next to `failure` (§3.2); SHOULD-FIX — gateVerdictAuto :7049-7050 is a fourth spread consumer, recorded in §2 (no branch on `outcome`); SHOULD-FIX — stale comments :6468-6470/:6662-6664 updated to the broadened rule (§3.3). Notes adopted: spread-only consumers, no destructive action possible; conservative-edge consequence recorded (§3.5); doc/plugin texts remain true for proven failures, report-only (§5); T2 tracker §3.1.4 wording drift is historical tracker text only; `includes()` retained per PM.
- Skipped with reasons: `advisor-design-pre` (no UX surface), `advisor-security-pre` (no permission/policy/auth surface; S17 constraints carried verbatim), `advisor-maintainability-pre` (correction-only localised change following installed patterns), `advisor-testing-pre` (test contract fully specified by unit + PM; no second independent surface materially affected).
- `advisor-spec-post` runs after the writer's output + verifier evidence, before Gate 2 (compulsory).

## 9. Review-size exception
T3 stays within the default review budget (forecast ≈25-45 authored lines); no exception requested.


## Revisions
- r1 2026-11-15T13:27:01Z planner: T1 plan r2: side-ref recorder via plumbing, CAS rebuild fix, archive conversion; advisor findings adopted
- r2 2026-11-15T17:14:09Z gentle-orchestrator: T1: owner granted the 857-line review-size exception (option a); record 857 authored lines and the host suite result
- r3 2026-11-15T17:55:16Z planner: T2 plan r3: Codex correction F1/F2/F3 finalised; both pre-code advisors RAW read, findings adopted
- r4 2026-11-15T20:28:09Z planner: T3 plan r4: sticky ambiguous record outcome; spec-pre + integration-pre RAW read, findings adopted

## Gates
- T1 PASS 2026-11-15T13:27:09Z planner ref=plan r2 (odd/tasks/q153-odd-side-ref-commits.md rev1, commit 3cb517be); RAW advisor-spec-pre ses_e20a8f18effewUpEt15tpjbyRv + advisor-integration-pre ses_e20a8f18fffeUctx1X5VGhvm02; findings adopted
- T2 PASS 2026-11-15T17:55:26Z planner ref=plan r3 10ca795893af18310375751251347299361dd347; RAW spec-pre ses_e1fbc0f7dffedtpPyszyQ4FVcX + integration-pre ses_e1fbc0f7cffeBkGrN5X9zM8wP1
- T2 PASS 2026-11-15T19:27:51Z planner ref=T2 candidate c55a522e RAW-verified hunk-by-hunk; spec-post RAW re-read ses_e1f60c3e5ffe; plan r3 10ca795; GREEN/FULL/BUILD in PM brief
- q153-odd-side-ref-commits.T3 PASS 2026-11-15T20:28:15Z planner ref=sha256 commit 8a0d54bb93c72bf578542e87c124588fc9c6593d (plan r4); RAW advisor-spec-pre ses_e1f24d5dcffeT8Qv7PV4eHgr94 + advisor-integration-pre ses_e1f24d5dbffeSWhJEd1OwQWL7C
- q153-odd-side-ref-commits.T3 PASS 2026-11-15T20:51:20Z planner ref=plan r4 8a0d54b; Gate1 18362179; writer ses_e1f19f56affe; spec-post RAW ses_e1f0c7ed5ffe; RED/GREEN/FULL/build green; diagnostics fallback-noise; byte-verify owed on installed candidate
