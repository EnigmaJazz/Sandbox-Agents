# q153-odd-side-ref-commits — T5: gate closure on the cumulative candidate (plan r7)

**Unit:** q153-odd-side-ref-commits · **Task:** T5 (gate closure) · **Unit:** q153-odd-side-ref-commits-u5 · **Branch:** `feat/odd-side-ref-commits` @ `d9879f7230c401ee56ad8a04f571f853f531c961` · **RDD:** on · **Plan rev:** r7 (r7 summary: T5 gate-closure finalisation — folded Gate 2 record, spec-post RAW results, integration-post skip, follow-ups, odd/ consequence)

## 1. Objective (orchestrator intent — authoritative)

Gate closure ONLY on the cumulative installed candidate: four rounds (T1 recorder, T2 F1/F2/F3, T3 sticky ambiguous, T4 proven-non-publication inversion) folded into ONE T5 Gate 2 verdict. No writer, no mutation beyond plan revision + the gate verdict. The T5 Gate 2 record SUPERSEDES the T2/T3 Gate 2 entries (their bytes have since evolved) and CLOSES the T4 debt (T4 Gate 2 + spec-post were never run: broker EMFILE).

## 2. Verified facts (observed — direct on-disk reads this session)

| Fact | Evidence |
|---|---|
| Cumulative HEAD is `d9879f7230c401ee56ad8a04f571f853f531c961`; six dirty paths; suite 2235 pass / 9 skip / 0 fail at HEAD (PM brief — verifier evidence, not re-executed) | brief |
| Recorder region installed: docstring + `assertPlanDocSideRefNotSymbolic` :6530-6545, `recordPlanDocSideRef` :6554-6700, `fail()` :6609-6610, sticky `ambiguous` :6564, catch :6683-6694, temp-index cleanup finally :6695-6699 | observed |
| Archive tail installed: `uncertain` → `PLAN_ARCHIVE_COMMIT_UNCERTAIN` + move kept :7342-7349; plain `committed===false` → `PLAN_ARCHIVE_COMMIT_FAILED` + rollback :7350-7363 | observed |
| T4 inversion installed: `provenNonPublication = typeof status==="number" && status!==0 && !timedOut` :6663-6665; honest three-way commitError :6666-6674 | observed |
| Tests installed: rollback-on-status-1 :212-232; unreadable-uncertain :234-261; earlier-ambiguous (throw, decoys, `updateRefs===3`) :263-296; signal-killed (`status:null`, `updateRefs===3`) :298-332; never-undo control :334-351; rollback-naming :353-358 | observed |
| plan-doc-commit controls: hash-failure plain :354-367; unsafe-branch bounded :369-382; symbolic refusal + positive control :384-411; classification (a)/(b)/(c) :413-469; CAS rebuild-once :471-494; three-attempt exhaustion :496-512+ | observed |
| F3: aft_search over `broker/` for `ensurePlanIgnoreEntries|PLAN_DOC_IGNORE|update-index --info` → no definitions found | observed |
| Only the archive tail branches on `outcome` in broker/src (exact-pattern consumer sweep); plan-doc-write/gate-verdict(-auto)/task-mark do not | observed |
| `docs/config-manifest-host-tools.md` :341-353 matches installed behaviour (no HEAD/index/worktree movement; proven failure restores; uncertain keeps) | observed |

## 3. Per-round presence confirmation (installed bytes)

- **T1** — plumbing recorder on `refs/odd/<branch>` with CAS + rebuild: `commitPlanDocRevision` :6474-6485; path-scoped temp index :6602-6634; unchanged no-op :6585-6597; bounded rebuild :6611-6682; HEAD/real-index/worktree never touched (tests: plan-doc-commit :471-512, plan-archive :212-351). PRESENT.
- **T2** — F1: `--no-deref` :6646 + symbolic guard before every write :6574/:6640 (tests :384-411). F2: three-way outcome union :6418-6432, `not-recorded`/`uncertain` classification :6609-6610/:6647-6675, archive reversal only on proven non-publication :7350-7363, UNCERTAIN keeps the move :7342-7349. F3: no ignore-helper remnants (search evidence §2). PRESENT.
- **T3** — sticky `ambiguous` :6564/:6649/:6665, `fail()` :6609-6610, catch condition `ambiguous || (writeAttempted && …UNREADABLE…)` :6691, archive uncertain branch :7342-7349 (tests :234-261, :263-296). PRESENT.
- **T4** — inverted classification :6663-6665, honest three-way message :6666-6674, docstring comment updated :6683-6688, signal-killed regression :298-332 with `updateRefs===3`. PRESENT.

## 4. Advisor selection (recorded) and RAW post-code findings

- `advisor-spec-post` (COMPULSORY, ran this session): session `ses_e1e8d0daeffeTzeyfYn5OdH592`, RAW output read. Verdict: **SPEC-FAITHFUL, BLOCKERS: NONE**, all four rounds fulfilled 1:1. Key confirmations: message precedence correct (stderr wins; honest signal fallback only on empty stderr); never-undo control passes via reconciliation (:6678) — throw treated as ambiguous, publication proven by re-read, no retry-after-post-write-throw exercised (nuance, not violation); sticky flag never reset; unchanged no-op unclassified is spec-literal; ` D <source>` tracked-file consequence is by-design. Edge table: 9 findings, all NON-BLOCKING (conservative edges, coverage gaps, suggestions) — folded into §6.
- `advisor-integration-post` — SKIPPED with reason: no distinct integration surface. The archive tail remains the ONLY consumer branching on `outcome` (exact consumer sweep this session, confirming T3/T4 integration-pre); T4's inversion only widens the uncertain set in the safe direction and the same recorder→archive contract was RAW-verified by integration-pre in three consecutive sessions (T2 ses_e1fbc0f7cffeBkGrN5X9zM8wP1, T3, T4 ses_e1ef53492ffez4S0iSTdDzgvoK); the six installed archive controls cover the contract behaviourally. A second pass would re-verify the same surface.
- Historical pre-code records stand (T4 r6): spec-pre `ses_e1ef53491ffe1eXTL416M73RcF` (1:1, 12/12 edges); integration-pre `ses_e1ef53492ffez4S0iSTdDzgvoK` (SAFE; SF1 adopted, SF2 PM-blocked). Skips unchanged (design/security/maintainability/testing: no matching surface).

## 5. Gate 2 (folded T5) record

Gate 2 issued ONCE on the cumulative candidate at `d9879f7230c401ee56ad8a04f571f853f531c961` (pre-commit assessment of installed bytes): **PASS**. Basis: all four rounds' requirements present in installed bytes (§3); archive guarantees hold (uncertain keeps, plain failure rolls back, never-undo control); HEAD/real index/worktree untouched by the recorder; tests control behaviour (positive + negative + never-undo + symbolic-regression + signal-killed); spec-post SPEC-FAITHFUL with zero blockers; suite 2235/9/0. This record SUPERSEDES the T2/T3 Gate 2 entries (candidate bytes c55a522e/8a0d54b have evolved) and CLOSES the T4 debt (T4 Gate 2 + spec-post never ran: broker EMFILE). Gate 2 is a TECHNICAL verdict only — never approval of delivery, merge, or release; PM completes/ticks the unit.

## 6. Follow-ups (non-blocking; later work)

1. Three accepted T4 test gaps (decision on record, r6): the `timedOut` arm of the honest-message fallback :6670-6671 is unasserted (the ETIMEDOUT test exercises the catch arm, not the timedOut arm); a retry AFTER a post-write throw is never exercised (never-undo control :334-351 passes on attempt 1 via reconciliation); ambiguous-then-later-success (ambiguous attempt, then a later attempt lands `committed:true`) is untested.
2. From spec-post edge table: archive of an already-recorded destination (unchanged no-op → plain `committed:false` → move rolled back) is spec-literal but untested; exhaustion via three CLEAN CAS losses without prior ambiguity is untested; detached-HEAD ref naming (`refs/odd/detached-<sha|unborn>`) is untested.
3. Stale S17 ask-text, report-only: `opencode/plugins/lib/tool-specs-host-ops.ts:250-258` ("a commit failure rolls the move back" predates the T3 timeout case and T4's widened uncertain set); a later doc unit should qualify "proven commit failure".
4. Owner work (not agent-reachable): `git rm -r --cached odd/tasks odd/mini` + `.gitignore` entries for the odd/ trees.

## 7. odd/ tracking consequence (expected, not a defect)

The recorder never moved HEAD and removed no tracked index entries: with the exclude helper gone (F3) and the owner's untrack + `.gitignore` work not yet done, tracked plan docs still appear modified and newly written docs appear untracked in git status until the owner runs §6.4. This is by design (side ref is the audit record) and matches the ` D <source>` behaviour documented in the manifest.

## 8. Deviations from the orchestrator draft

None material. The draft's "six dirty paths" and suite numbers are carried as PM/verifier evidence (not re-executed — no host Bash); advisor-integration-post skipped per the draft's own conditional, with the reason recorded in §4.


## Revisions
- r1 2026-11-15T13:27:01Z planner: T1 plan r2: side-ref recorder via plumbing, CAS rebuild fix, archive conversion; advisor findings adopted
- r2 2026-11-15T17:14:09Z gentle-orchestrator: T1: owner granted the 857-line review-size exception (option a); record 857 authored lines and the host suite result
- r3 2026-11-15T17:55:16Z planner: T2 plan r3: Codex correction F1/F2/F3 finalised; both pre-code advisors RAW read, findings adopted
- r4 2026-11-15T20:28:09Z planner: T3 plan r4: sticky ambiguous record outcome; spec-pre + integration-pre RAW read, findings adopted
- r5 2026-11-15T21:06:49Z planner: T4 correction plan r5: signal-terminated CAS outcome misclassified as proven non-publication; inversion + honest status message + one regression test; RED-first TDD
- r6 2026-11-15T21:19:40Z planner: T4 plan r6: adopted integration-pre SHOULD-FIX 1 (updateRefs===3 assertion); spec-pre 1:1 verdict recorded; finding 2 not adopted per PM do-not-touch
- r7 2026-11-15T23:12:46Z planner: r7: T5 gate-closure finalisation — folded Gate 2 record, spec-post RAW results, follow-ups, odd/ consequence

## Gates
- T1 PASS 2026-11-15T13:27:09Z planner ref=plan r2 (odd/tasks/q153-odd-side-ref-commits.md rev1, commit 3cb517be); RAW advisor-spec-pre ses_e20a8f18effewUpEt15tpjbyRv + advisor-integration-pre ses_e20a8f18fffeUctx1X5VGhvm02; findings adopted
- T2 PASS 2026-11-15T17:55:26Z planner ref=plan r3 10ca795893af18310375751251347299361dd347; RAW spec-pre ses_e1fbc0f7dffedtpPyszyQ4FVcX + integration-pre ses_e1fbc0f7cffeBkGrN5X9zM8wP1
- T2 PASS 2026-11-15T19:27:51Z planner ref=T2 candidate c55a522e RAW-verified hunk-by-hunk; spec-post RAW re-read ses_e1f60c3e5ffe; plan r3 10ca795; GREEN/FULL/BUILD in PM brief
- q153-odd-side-ref-commits.T3 PASS 2026-11-15T20:28:15Z planner ref=sha256 commit 8a0d54bb93c72bf578542e87c124588fc9c6593d (plan r4); RAW advisor-spec-pre ses_e1f24d5dcffeT8Qv7PV4eHgr94 + advisor-integration-pre ses_e1f24d5dbffeSWhJEd1OwQWL7C
- q153-odd-side-ref-commits.T3 PASS 2026-11-15T20:51:20Z planner ref=plan r4 8a0d54b; Gate1 18362179; writer ses_e1f19f56affe; spec-post RAW ses_e1f0c7ed5ffe; RED/GREEN/FULL/build green; diagnostics fallback-noise; byte-verify owed on installed candidate
- q153-odd-side-ref-commits-u4 PASS 2026-11-15T21:19:54Z planner ref=plan r6 f57ea2ddbe47a36a2f558f863d364297451c9322; RAW spec-pre ses_e1ef53491ffe1eXTL416M73RcF (1:1, 12/12 edges); RAW integration-pre ses_e1ef53492ffez4S0iSTdDzgvoK (SAFE; SF1 adopted, SF2 PM-blocked)
- q153-odd-side-ref-commits-u5 PASS 2026-11-15T23:12:51Z planner ref=commit d9879f7230c401ee56ad8a04f571f853f531c961; spec-post ses_e1e8d0daeffeTzeyfYn5OdH592 SPEC-FAITHFUL 0 blockers; suite 2235/9/0; supersedes T2/T3 G2, closes T4 debt
