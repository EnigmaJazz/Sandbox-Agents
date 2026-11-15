# q153-odd-side-ref-commits — T4: proven non-publication requires a conclusive nonzero exit (correction 3)

**Unit:** q153-odd-side-ref-commits · **Task:** T4 · **Unit:** q153-odd-side-ref-commits-u4 · **Branch:** `feat/odd-side-ref-commits` @ `59833f1fea51c32e0724fa4b6a175589b1659a20` (PM-verified via host_git_head) · **RDD:** on · **Plan rev:** r6

**T3 record (on file):** sticky-ambiguous correction landed on the installed bytes; writer ses_e1f19f56affe; RED/GREEN/FULL/build green; suite baseline 2234 pass / 9 skip / 0 fail on this branch (PM brief — writer re-verifies). Byte-verify of the installed candidate carries into T4's Gate 2. This T4 plan supersedes the T3 plan body; correction-only: one classification defect + one regression test.

## 1. Objective (orchestrator intent — authoritative)

Invert the post-`update-ref` classification at `broker/src/service.ts` :6659-6669 to require a **numeric nonzero non-timeout** status for PROVEN non-publication. A status of `null` (signal-terminated run), a non-numeric status, or a timeout sets the sticky `ambiguous = true`; the success path (`status 0 && !timedOut`) and the throw branch are unchanged; the `commitError` for a missing status becomes honest; two stale comments are updated. ONE regression test in `broker/tests/plan-archive.test.ts` models the signal-terminated shape `{ status: null, timedOut: false }` after a concurrent advance, then clean CAS losses, asserting `PLAN_ARCHIVE_COMMIT_UNCERTAIN` with the move NOT reversed. RED first, then GREEN. No wider refactor. Writer edits installed files in place, single lifecycle; NOTHING committed/staged/pushed by the writer.

## 2. Verified facts (observed — direct on-disk reads this session unless labelled)

| Fact | Evidence |
|---|---|
| `HostStepResult.status: number \| null` (:3968-3979): a step killed by a signal ends with `status: null`; `timedOut` is a separate flag | observed |
| Defect: post-write branch :6659-6669 sets `ambiguous` only when `updated.timedOut` (:6662); a defined result with `status: null, timedOut: false` is classified `not-recorded` (proven failure) with `commitError` `git update-ref exited ${String(updated.status)}` → dishonest `exited null` (:6663-6668) | observed |
| Success path :6656-6657 (`status === 0 && !timedOut` → `committed: true`) — unchanged by T4 | observed |
| T3 fix already installed: sticky `ambiguous` :6564, `fail()` helper :6609-6610, catch condition `ambiguous \|\| (writeAttempted && …UNREADABLE…)` :6683 — T4 only widens WHEN `ambiguous` is set; helper shape, declaration, catch condition, attempt bound untouched | observed |
| Archive tail :7330-7346 (T3 shifted the r4 numbers): `committed===false && outcome==="uncertain"` → `PLAN_ARCHIVE_COMMIT_UNCERTAIN`, move kept (:7334-7341); plain `committed===false` → `PLAN_ARCHIVE_COMMIT_FAILED` + rollback (:7342-7346; rollback executes in the catch below :7350) | observed |
| Test harness admits the shape: `SpawnResultLike.status: number \| null` (plan-archive.test.ts :22); ast-grep across `broker/tests` finds ZERO existing `status: null` stubs; both `spawnRealGit` helpers coerce a null spawn status to 1 (plan-archive.test.ts :35, plan-doc-commit.test.ts :60) → GREEN cannot break an existing stub, the new branch is exercised only by the new test | observed |
| Recorder callers `commitPlanDocRevision` :6474-6485 and the archive core :7330; the four spread consumers (planDocWrite/gateVerdict/gateVerdictAuto/taskMark) do not branch on `outcome` (T3-verified, integration-pre re-verified this session) | observed |
| Test models: rollback-on-status-1 :212-232; unreadable-uncertain :234-261 (assertion shape :254-259); T3 sticky-uncertain test :263-280+ (distinct decoy advanced on EVERY update-ref; attempt 1 throws; later attempts `status: 1` stale info → exhaustion; asserts updateRefs-style call count at :291); plan-doc-commit exhaustion mechanics :496-517 | observed |
| `planDocCommitError("")` returns `""` (:6447-6454), so with empty stderr the honest fallback message is what a `status: null` run reports; with non-empty stderr the stderr line wins (intended precedence) | observed |

## 3. Design contract (implement exactly; wording refinements allowed, semantics not)

### 3.1 Fix A — invert the proven-failure classification (:6659-6669)
Inside `if (updated !== undefined)`, replace `if (updated.timedOut) ambiguous = true;` with:
```ts
const proven = typeof updated.status === "number" && updated.status !== 0 && !updated.timedOut;
if (!proven) ambiguous = true;
```
Only a cleanly exited process reporting a nonzero status proves THIS attempt did not move the ref. `status: null` (signal termination), a non-numeric status (defensive; the type already narrows to `number | null`), and a timeout leave the attempt unproven → sticky `ambiguous`. `status: 0` without a timeout never reaches this branch (success :6656); `status: 0` WITH a timeout reaches it and becomes ambiguous (proven=false). Monotonic set-once, never reset. Do NOT widen `!== 0` to `> 0`: negative statuses do not occur on this runtime (spawn reports null or 0-255) and the orchestrator's wording is "numeric nonzero".

### 3.2 Fix B — honest commitError for a missing status (:6666-6667)
Keep the `planDocCommitError(updated.stderr) ||` precedence. The fallback becomes a three-way:
- `updated.timedOut` → `"git update-ref timed out"` (unchanged);
- numeric status → `` `git update-ref exited ${String(updated.status)}` `` (unchanged for real numbers);
- otherwise → `"git update-ref terminated without an exit status"` (new; replaces the dishonest `exited null`).
The honest message surfaces only when stderr is empty (the new test's call 1); a real signal-terminated git that emitted stderr reports the stderr line — intended precedence, not a defect.

### 3.3 Fix C — two stale comments
1. :6660-6661 branch comment → new wording stating the inverted rule: a nonzero exit without a timeout is the ONLY proof of non-publication; a timeout, a signal-terminated run (no exit status) or any other inconclusive outcome stays ambiguous even though later CAS losses are clean.
2. Recorder docstring bullet :6468-6472 — extend the uncertain-trigger list with a compare-and-swap run that ended without a conclusive exit status (minimal rewording; keep the bounded-failure and no-rollback guarantees verbatim).

Explicitly NOT touched (PM): `fail()` helper shape (:6609-6610), `ambiguous` declaration AND its comment (:6562-6564 — the "a throw or a timeout" phrasing is an incomplete enumeration, not falsified), outer catch condition AND comment (:6677-6685, same reasoning), attempt bound, ref name, F1 guard, F3.

### 3.4 No ancestry detection (explicitly skipped, decision on record)
Same rationale as T3 §3.4: `uncertain` already prevents destructive rollback at :7334-7341; a second read inside the race window adds no safety.

### 3.5 Accepted conservative edge (decision on record)
Unchanged from T3 §3.5: after an ambiguous attempt the sticky flag reports `uncertain` even where deeper analysis could prove non-publication; a retry then hits `PLAN_ARCHIVE_DESTINATION_EXISTS` — recovery stays manual. The T4 inversion strictly GROWS the uncertain set in the safe direction.

## 4. Test plan (TDD: RED before GREEN)

### 4.1 RED phase
Add the test of §4.2 FIRST and run the targeted suite against the installed bytes. It MUST fail today: attempt 1 `{status: null, timedOut: false}` → no `ambiguous` → clean CAS losses → exhaustion returns plain `not-recorded` → `PLAN_ARCHIVE_COMMIT_FAILED` + rollback (source restored, destination gone). Capture the failing test name + ≥1 failure line (expected `PLAN_ARCHIVE_COMMIT_UNCERTAIN`, got `PLAN_ARCHIVE_COMMIT_FAILED`, and/or `existsSync(source)` true). GREEN only after RED is recorded.

### 4.2 New regression test (broker/tests/plan-archive.test.ts, modelled on :263-280 with the assertion shape of :254-259)
- `seed(root, "odd/tasks/alpha.md", "# alpha\n")`; record `headOf(root)`.
- Stub `update-ref` on the archive message (same argv filter as :218/:241/:270). EVERY call advances `refs/odd/<branch>` with a DISTINCT decoy (real `commit-tree` of `HEAD^{tree}` + real `update-ref` — required to model "concurrent advance then clean CAS losses"; the decoys differ from each other and from the recorder's own commits because the message is inside the commit object, so `observed === newCommit` at :6671 can never fire), then:
  - call 1 returns `{ status: null, stdout: "", stderr: "", timedOut: false }` (the signal-terminated shape);
  - calls 2 and 3 return `{ status: 1, stdout: "", stderr: "stale info\n", timedOut: false }`.
- All `rev-parse` reads stay real (readable reconciliation throughout; the ambiguity comes only from call 1's missing exit status).
- Assert: rejects with /PLAN_ARCHIVE_COMMIT_UNCERTAIN/ and NOT /PLAN_ARCHIVE_COMMIT_FAILED/; `cause.committed === false`; `cause.outcome === "uncertain"`; source GONE (move NOT reversed); destination EXISTS with the archived bytes; HEAD unchanged; AND `updateRefs === 3` (integration-pre SHOULD-FIX 1, adopted: makes the sticky-survival claim load-bearing — an implementation that returns early after attempt 1 must FAIL this test, as the T3 model does at :291).
- This flow returns at :6675 (exhaustion). Accepted coverage gap (decision on record): the :6672 ambiguous arm stays untested; the PM's one-test shape is kept — do NOT add a second scenario.
- Existing tests pass UNCHANGED: :212-232 (status 1 → proven → FAILED + rollback), :234-261 (throw + unreadable → uncertain), :263-280+ (throw → catch path), :298-315 (real update landed → `committed:true` at :6671), :184-210; plan-doc-commit.test.ts CAS/boundary/no-op tests unchanged (six-file GREEN gate covers; zero `status: null` stubs exist today).

### 4.3 GREEN + verification (writer + verifier evidence)
1. GREEN targeted: `bun --cwd broker test tests/plan-doc-commit.test.ts tests/plan-archive.test.ts tests/plan-doc-write.test.ts tests/plan-gate-verdict.test.ts tests/task-mark.test.ts tests/plan-root-protection.test.ts --reporter=dot` (the last four run UNCHANGED — inert coverage).
2. FULL: `bun --cwd broker test --reporter=dot` — baseline 2234 pass / 9 skip / 0 fail on this branch (PM-reported; writer records actual). Any failure is a regression.
3. BUILD: `bun build --target=bun broker/src/main.ts`.
4. Proof: `git diff --stat` + `git diff --check`; correction-only authored-line count vs §6; the new test's RED and GREEN output quoted in evidence.

## 5. Edit surface
1. `broker/src/service.ts` — recorder region only: :6659-6669 (inversion + honest message + branch comment) and :6468-6472 (docstring bullet). Line numbers re-verified against on-disk bytes this session; the codegraph index is frozen — re-verify each hunk before editing.
2. `broker/tests/plan-archive.test.ts` — one new test.
Nothing else. `docs/config-manifest-host-tools.md` (:348-350) and `opencode/plugins/lib/tool-specs-host-ops.ts` (:257 — "a commit failure rolls the move back" was already imprecise after T3's timeout case; T4 widens the gap) are OUT of scope (report-only): the T4 inversion only grows the uncertain set, so "a proven record failure restores the source; an uncertain record outcome leaves the move in place" remains true — no edit; a later doc unit should qualify "proven commit failure" in the plugin spec text.

## 6. Budget
Code + comments ≈10-14 authored lines; test ≈21-26 (incl the adopted `updateRefs === 3` line); total forecast ≈33-39. STOP and report if the combined authored count exceeds 40 — never trim correct code or delete a control to fit.

## 7. Off-limits (writer brief)
The fix stays strictly inside `recordPlanDocSideRef` plus the one test. Do NOT touch the `fail()` helper shape beyond the inversion, the `ambiguous` declaration (incl. its comment), the outer catch condition, the attempt bound, the ref name, F1 guard, or F3. No Q152 (`service.ts` :683 and :4011-4434) or C3 (:7738 at plan r4; shifted by the T3 insert — re-verify on-disk before any touch); no new op/record/validation/role change; S17 paths beyond `broker/src/service.ts` + `broker/tests/plan-archive.test.ts` report-only; no commit/stage/push/worktree/restart/host-config/gitignore/doc/plugin changes. Writer: odd-apply or gentle-ai-worker (DeepSeek family) ONLY, never general; single lifecycle; English artifacts; AGENTS.md absolute constraints. Order: complete edits → RED recorded → targeted GREEN → FULL + BUILD → `sandbox_finish` → `sandbox_apply`. On S17 refusal do NOT retry or bypass — `sandbox_finish` and report the result ref (orchestrator lands the frozen result via `host_sandbox_result_install`; owner commits the exact paths by hand).

## 8. Advisor selection (recorded) and pre-code findings adopted
- `advisor-spec-pre` (compulsory for every code unit; ses_e1ef53491ffe1eXTL416M73RcF) — RAW read. Verdict: spec-faithful 1:1, no element dropped/added/reinterpreted; 12-item edge table all COVERED (status null+timedOut, status null then later success returning committed:true at :6656 correctly unpoisoned by the early return, all-throw exhaustion, read-tree throw after ambiguous, numeric-nonzero+timedOut, status 0+timedOut, stderr precedence, status-1 rollback preserved, pre-write throws out of scope, RED trace confirmed step-by-step, no accidental :6671 success). No misleading wording; budget forecast within the hard cap.
- `advisor-integration-pre` (single surface advisor, per PM: git-state record contract → archive reversal, same surface as T2/T3; ses_e1ef53492ffez4S0iSTdDzgvoK) — RAW read. Verdict: SAFE TO IMPLEMENT; only the archive tail branches on `outcome` (full ast-grep consumer sweep). Adopted: SHOULD-FIX 1 — `updateRefs === 3` assertion added to §4.2 (sticky survival becomes load-bearing). NOT adopted with reason: SHOULD-FIX 2 (also refreshing the `ambiguous`-declaration comment :6562-6563 and outer-catch comment :6677-6680) — both sit inside the PM's do-not-touch list ("ambiguous declaration", "outer catch condition"); the phrasing is an incomplete enumeration, not falsified. Notes adopted: full exhaustion trace recorded (RED: `exited null` → FAILED + rollback; GREEN: `terminated without an exit status`/stale-info → UNCERTAIN + move kept); decoy-safety confirmed (distinct decoys, `observed === newCommit` impossible); honest-message precedence note (§3.2); tool-specs-host-ops.ts :257 wording gap widened, report-only with follow-up recorded (§5); no BLOCKING finding (the T3-style advance-on-every-call is in the plan).
- Skipped with reasons: `advisor-design-pre` (no UX surface), `advisor-security-pre` (no permission/policy/auth surface; S17 constraints carried verbatim in §7), `advisor-maintainability-pre` (correction-only localized change following the T3-installed pattern), `advisor-testing-pre` (test contract fully specified by unit + PM; no second independent surface materially affected).
- `advisor-spec-post` runs after the writer's output + verifier evidence, before Gate 2 (compulsory).

## 9. Review-size exception
T4 stays within the default review budget (forecast ≈33-39 authored lines); no exception requested.


## Revisions
- r1 2026-11-15T13:27:01Z planner: T1 plan r2: side-ref recorder via plumbing, CAS rebuild fix, archive conversion; advisor findings adopted
- r2 2026-11-15T17:14:09Z gentle-orchestrator: T1: owner granted the 857-line review-size exception (option a); record 857 authored lines and the host suite result
- r3 2026-11-15T17:55:16Z planner: T2 plan r3: Codex correction F1/F2/F3 finalised; both pre-code advisors RAW read, findings adopted
- r4 2026-11-15T20:28:09Z planner: T3 plan r4: sticky ambiguous record outcome; spec-pre + integration-pre RAW read, findings adopted
- r5 2026-11-15T21:06:49Z planner: T4 correction plan r5: signal-terminated CAS outcome misclassified as proven non-publication; inversion + honest status message + one regression test; RED-first TDD
- r6 2026-11-15T21:19:40Z planner: T4 plan r6: adopted integration-pre SHOULD-FIX 1 (updateRefs===3 assertion); spec-pre 1:1 verdict recorded; finding 2 not adopted per PM do-not-touch

## Gates
- T1 PASS 2026-11-15T13:27:09Z planner ref=plan r2 (odd/tasks/q153-odd-side-ref-commits.md rev1, commit 3cb517be); RAW advisor-spec-pre ses_e20a8f18effewUpEt15tpjbyRv + advisor-integration-pre ses_e20a8f18fffeUctx1X5VGhvm02; findings adopted
- T2 PASS 2026-11-15T17:55:26Z planner ref=plan r3 10ca795893af18310375751251347299361dd347; RAW spec-pre ses_e1fbc0f7dffedtpPyszyQ4FVcX + integration-pre ses_e1fbc0f7cffeBkGrN5X9zM8wP1
- T2 PASS 2026-11-15T19:27:51Z planner ref=T2 candidate c55a522e RAW-verified hunk-by-hunk; spec-post RAW re-read ses_e1f60c3e5ffe; plan r3 10ca795; GREEN/FULL/BUILD in PM brief
- q153-odd-side-ref-commits.T3 PASS 2026-11-15T20:28:15Z planner ref=sha256 commit 8a0d54bb93c72bf578542e87c124588fc9c6593d (plan r4); RAW advisor-spec-pre ses_e1f24d5dcffeT8Qv7PV4eHgr94 + advisor-integration-pre ses_e1f24d5dbffeSWhJEd1OwQWL7C
- q153-odd-side-ref-commits.T3 PASS 2026-11-15T20:51:20Z planner ref=plan r4 8a0d54b; Gate1 18362179; writer ses_e1f19f56affe; spec-post RAW ses_e1f0c7ed5ffe; RED/GREEN/FULL/build green; diagnostics fallback-noise; byte-verify owed on installed candidate
- q153-odd-side-ref-commits-u4 PASS 2026-11-15T21:19:54Z planner ref=plan r6 f57ea2ddbe47a36a2f558f863d364297451c9322; RAW spec-pre ses_e1ef53491ffe1eXTL416M73RcF (1:1, 12/12 edges); RAW integration-pre ses_e1ef53492ffez4S0iSTdDzgvoK (SAFE; SF1 adopted, SF2 PM-blocked)
