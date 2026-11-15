# PLAN q145-reaper-reexport-churn-u2 — v1 (finalised by Planner; Gate 1 input)

## Objective
Restore the dirty-tree export inside the Q145 churn guard (R3-001, CRITICAL). Skip the idle-sweep export ONLY when the worker HEAD equals the exported commit AND the worktree is clean. A dirty-at-HEAD RESULT_READY worker must export and release exactly as on the pre-u1 baseline. Owner decision, verbatim contract below.

## Verified facts (observed; every range re-read this session at HEAD c734dc5a)
1. reaper.ts:691-697: guard inside `if (releaseProofOnly && fromState === "RESULT_READY")`, predicate `!!proof.exportedCommit && proof.workerHead === proof.exportedCommit` — no clean conjunct (exactly what R3-001 flags). u1's churn behavior is at HEAD.
2. WorkerExportProof (service.ts:5263-5270): `clean?: boolean|undefined`, `workerHead?: string`, `exportedCommit?: string`. verifyWorkerExport (5278-5301) never throws; clean undefined → "status-unreadable", false → "dirty". Proposed predicate typechecks; clean === true is load-bearing.
3. removeWorkerVerified (service.ts:5316-5386): unreadable status NEVER exported blind; export failure or re-proof failure → typed {released:false, exported}; removal proof still requires clean + HEAD===exported before release. Never throws.
4. releaseWorker retries adapter.remove twice (service.ts:5107-5132); remove-failed only when BOTH attempts fail. reaper.ts ordering: removal.released (:705) → removal.exported → auto_finished_retained (:721-731) → remove-failed (:732).
5. Flag threading (advisor-verified): releaseProofOnly=true at exactly one call site (sweepIdle :447-453); releaseUnderPressure and finishOrReleaseActive use default false; releaseTerminalWorker never reaches the guard. Pressure/terminal/unfinished/disconnect paths are outside the predicate.
6. Comment sites false under the new predicate: finishOrReleaseGuarded doc :665-667, guard comment :683-690, inline :698-703 ("even dirty"), releaseResultReadyWorker doc :627-628, sweepIdle branch comment :439-445 (advisor-found u1 text), file header :13-15.
7. Harness (reaper.test.ts): default seed heads[id]=exported[id]=shaFor(id) (:59-62); exportedShaForRef maps <id> and <id>-* to the same sha (:67-75); execStatus replaces only the status answer; existing patterns — two-shot remove failure :561-566, dirty→clean flip :630-633, post-export heads update :432-436.
8. T4 claim/racy test :492-549 already tolerates statusCalls 1-or-2 and documents the churn-guard probe → unchanged. Unreadable sweep test :449-490 stays green unedited (clean undefined keeps exportFirst=true; status-unreadable not exportable).
9. Pressure tests (:1135-1217, :1219-1240+) exercise releaseUnderPressure only → guard inactive → byte-identical and green.

## Contract (edit surfaces: broker/src/reaper.ts + broker/tests/reaper.test.ts ONLY)
1. reaper.ts:694 predicate → `if (proof.clean === true && !!proof.exportedCommit && proof.workerHead === proof.exportedCommit) { exportFirst = false; }`. Explicit conjunction, NOT proof.ok shorthand. One short comment: clean is load-bearing (undefined unreadable, false dirty → exportFirst stays true).
2. Guard comment :683-690 rewritten ≤8 lines with TRUE premise: only a CLEAN tree at exactly the exported tip has nothing left to publish; uncommitted edits ARE unpublished work; after export commits them a later sweep sees clean-at-new-tip and skips re-export, so no churn loop (tie the no-loop claim to export-commits semantics). Keep both rationale parts: (a) SAFE — wrong "already exported" can only KEEP a worker, never release one, because removeWorkerVerified still requires clean + tip equality; (b) COST — one extra verifyWorkerExport probe pair per held RESULT_READY per sweep.
3. Comment edits, line-neutral or shrinking, in-place word edits preferred: :665-667, :627-628, :698-703, :439-445, header :13-15 → all say "clean AND at the exported tip".
4. Byte-identical zones: releaseUnderPressure, sweepUnfinished, reapOnDisconnect, the SANDBOX_ACTIVE path, releaseProofOnly flag threading, service.ts (READ-ONLY — any need to edit it is STOP + BLOCKED).

## Tests (broker/tests/reaper.test.ts; RED first, edit-in-place only, prefer editing over adding)
- T1 rewrite :389-418: dirty-at-HEAD exports once, then a following sweep sees clean-at-new-tip and does not re-export; total prepare calls across both sweeps === 1. RETAINED shape (reachable, advisor-verified): sweep 1 status dirty through guard+proof probes; prepare stub flips status clean + sets heads[id]=exported[id] + returns <id>-new ref; removal failure must be TWO-SHOT (removeCalls<=2 → {released:false, remove-failed, exported:true} → auto_finished_retained; a one-shot remove failure is retried and succeeds) — delay-free variant: one-shot unreadable probe on the re-proof → same typed outcome. Sweep 2: guard sees clean-at-new-tip → exportFirst=false → reaped_result_ready. Both variants authorized; writer picks the smaller diff. Fallback shape NOT needed.
- T2 :420-447 unchanged (new tip exported before release).
- T3 rewrite :338-387: title states BOTH directions; dirty-at-HEAD → exported+released (auto_finished, prepared includes "dirty-ready", record DESTROYED, resultRef updated, heads/status flip inside prepare stub); clean-at-HEAD → released WITHOUT export (reaped_result_ready), kept as-is. DELETE the now-false supersession comment :363-368 (dirty sweep-path coverage is restored by this test).
- T4 :492-549 unchanged. Unreadable :449-490 unedited.
- Must stay green: pressure tests, every SANDBOX_ACTIVE test, server-reaper-log-seam.test.ts, plus sweepIdle caller suites (queue/state-artifacts/service-git-commit-session/lifecycle-claim/worker-release-outcome — advisor-cleared).

## Verification (writer runs; sandbox_bash argv-only, one command per call, no pipes/redirects/&&/;/ $())
1. RED: bun --cwd broker test tests/reaper.test.ts --reporter=dot → T1 and T3 fail on unmodified reaper.ts; T2/T4 stay green.
2. GREEN: same command → all pass. 3. Focused: + server-reaper-log-seam.test.ts. 4. Full: bun --cwd broker test --reporter=dot → expect ONLY pre-existing failures. 5. Build: bun build --target=bun broker/src/main.ts. 6. git diff --numstat per file vs c734dc5a and git diff --check clean; NOTHING committed/staged/pushed.

## Budget (hard)
Whole correction ≤ 84 authored changed lines (additions+deletions) vs c734dc5a. Discipline: minimal in-place edits; no comment expansion; keep surviving test lines. Measure git diff --numstat per file. If the cap is unreachable after all legitimate trimming, STOP and report BLOCKED with the count (never shrink correct code to fit).

## Constraints
No new module/record/type/state-field/option. No commit/stage/push by the writer; no host_review_* calls in this unit; no worktree/restart/host-config actions; English artifacts; AGENTS.md rules. broker/src/reaper.ts is S17-listed: the writer result lands via sandbox_apply as an uncommitted working-tree state (or frozen ref) and the OWNER commits the correction. Gate 2 is the pre-commit technical verdict on the installed candidate. Sandbox writer is single-lifecycle: sandbox_finish then sandbox_apply.

## Advisor selection rationale (recorded per contract)
- advisor-integration-pre: SELECTED — single affected surface, the reaper↔service release/export integration (predicate touches export/release interplay, flag threading, probe counts, harness fit). Findings incorporated: +:439-445 comment site; two-shot remove-failure correction; threading/zones cleared; budget AT RISK → trimming discipline + BLOCKED hatch. Session ses_e237edd14ffeBwGEdGZbK7WbiR.
- advisor-spec-pre: COMPULSORY for every code unit (PM's skip suggestion noted; non-binding against the fixed contract — its rationale, spec fixed by R3-001, makes the check cheap). Verdict: plan fulfils the specification; one refinement — the churn-loop mechanism sentence must be explicit in the guard comment — incorporated. Session ses_e237edd13ffejx6AtLOoLXAF0x.
- Skipped: design/UX (no user-facing surface), security (change strictly widens export coverage — fail-safe direction; no authz/secret/permission surface), maintainability (single-function bounded edit, comment-only collateral), testing (RED-first TDD plan + spec-pre sufficiency check cover it). planner-evidence not needed: all facts established by direct reads.

## Provenance
r1 2026-11-15 planner: Finalised plan v1 for Gate 1. The brief said "no extra plan documents", but the gate log requires an existing plan document (u1 precedent); this doc is the unit's authoritative plan, not an extra artifact — first authoritative write for u2.

## Revisions
- r1 2026-11-15T00:09:44Z planner: Finalised u2 plan incorporating advisor-integration-pre and advisor-spec-pre findings; Gate 1 document per gate-log requirement (u1 precedent).

## Gates
- q145-reaper-reexport-churn-u2 PASS 2026-11-15T00:10:37Z planner ref=odd/tasks/q145-reaper-reexport-churn-u2.md rev1 commit 7b999d538a080dd2b3bfcb9f9b5afcc4d0b02980; advisors ses_e237edd14ffeBwGEdGZbK7WbiR (integration-pre), ses_e237edd13ffejx6AtLOoLXAF0x (spec-pre)
