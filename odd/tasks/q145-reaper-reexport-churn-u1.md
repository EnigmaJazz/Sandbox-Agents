PLAN q145-reaper-reexport-churn-u1 — v2 (finalised by Planner after full re-verification + pre-code advisor review)

## Objective
RESULT_READY sessions whose result is already exported and whose worker HEAD equals the host-side exported commit must NOT re-export on later idle sweeps. The worker stays held (unproven-clean worker kept); a genuinely new commit is still exported. All other release/retain semantics unchanged.

## Verified cause (observed; every cited range re-checked this pass)
1. reaper.ts sweepIdle (385-482): RESULT_READY branch 436-453 sends every live RESULT_READY record to releaseResultReadyWorker on EVERY sweep with no HEAD check (call 443-448).
2. reaper.ts releaseResultReadyWorker (616-632) → guardedRelease (495-521) → finishOrReleaseGuarded with fromState "RESULT_READY".
3. reaper.ts finishOrReleaseGuarded (652-719): releasableRecord revalidation at 667; removeWorkerVerified(ctx, fresh, { exportFirst: true, prepare }) UNCONDITIONAL at 675; the {released:false, exported:true} outcome emits auto_finished_retained and keeps the worker (692-701) → the same worker is re-exported on every sweep.
4. service.ts removeWorkerVerified (5316-5386, exported): verifyWorkerExport at 5341; proof fails + exportFirst===true + SANDBOX_ACTIVE/RESULT_READY + live worker + readable status (5343-5350) → prepare/export + resultRef write (5351-5361) → re-proof at 5372 → {released:false, exported:true} on failed re-proof (5375-5383). exportFirst!==true → straight proof-or-retain (existing, exercised mode).
5. service.ts verifyWorkerExport (5272-5301) is EXPORTED at 5278: fresh re-read, clean status + worker HEAD via throw-safe adapter probes (workerWorktreeStatus 5153-5176, workerHeadCommit 5179-5198), exportedCommit via resolveExportedCommit (5209-5249, throw-safe; host rev-parse of resultRef else ls-remote of the durable bundle). verifyWorkerExport never throws.
6. Production runPrepare (service.ts:2721-2907): git add -A → diff --cached --quiet → commit → update-ref → bundle → copyOut → host verify+import — the full churn cost per sweep.
7. Owner commands refuse during an in-flight export: StateError "a result export is already in flight for this session; retry after it finishes" at service.ts:3378, :3710, :3727.
8. Import direction: reaper.ts:61 already imports from "./service.ts"; service.ts:142 imports releaseUnderPressure from "./reaper.ts"; service.ts:138-141 documents the intentional cycle (runtime-only, live bindings). Adding verifyWorkerExport to the EXISTING import adds no new edge.
9. Test harness (reaper.test.ts): heads[id] = exported[id] = shaFor(id) for every seeded record (51-62) — "already exported at HEAD" is the DEFAULT seed; record() (186-202) defaults to RESULT_READY + worker-<id> ACTIVE + resultRef refs/opencode-sandbox/result/<id>; execStatus (177-181) replaces only the status answer, rev-parse stays truthful; exportedShaForRef (67-75) maps <id> and <id>-* refs to the same sha.

## Falsified draft assumptions and resolution (observed)
The draft paired an UNCONDITIONAL in-guard decision with "releaseUnderPressure EXACTLY as-is (test :1135-1170)" and claimed dirty-export coverage REMAINS in the pressure tests. Both cannot hold:
(i) :1135-1170 seeds dirty-ready with harness-default heads==exported → an unconditional guard retains instead of re-exporting → its expectations (prepared==["dirty-ready"], pressure_release, released==1) FAIL.
(ii) :1172-1213 (mid-export) gates exactly ONE status probe; an unconditional guard adds a second, never-released probe at service.ts:5341 → the test HANGS.
(iii) Semantics: an unconditional guard would make pressure RETAIN a dirty-at-HEAD RESULT_READY, so the slot never frees — contradicting the T7/D3 intent :1135 encodes.
RESOLUTION (the only variant honoring every explicit non-goal): the decision logic stays in finishOrReleaseGuarded exactly as drafted, activated only for the idle-sweep path via an explicit caller-supplied optional flag (default false = today's behavior). releaseUnderPressure (775-931), its releaseResultReadyWorker call (868-873), and tests :1135-1170 and :1172-1213 stay byte-identical and green. sweepUnfinished (933-981) and reapOnDisconnect (983-1027) are SANDBOX_ACTIVE-only (state checks at 958 and 1005) and unaffected. advisor-spec-pre reviewed this resolution: faithful to the objective's intent; no better variant exists.

## Contract (edit surfaces: broker/src/reaper.ts + broker/tests/reaper.test.ts ONLY)
1. finishOrReleaseGuarded gains an optional trailing parameter releaseProofOnly = false. After releasableRecord (667) and BEFORE removeWorkerVerified (675):

    let exportFirst = true;
    if (releaseProofOnly && fromState === "RESULT_READY") {
      // Re-export churn guard (idle sweep only): when the worker HEAD already
      // equals the durable exported commit, the result is already published -
      // skip the full export.
      // (a) SAFE: a wrong "already exported" can only KEEP the worker, never
      //     release it, because removeWorkerVerified still requires a clean tree
      //     AND HEAD === exportedCommit before any release.
      // (b) COST: one extra verifyWorkerExport probe pair (worker status 30s +
      //     rev-parse 30s + host ref resolve, worst case) per held RESULT_READY
      //     per sweep - far cheaper than the full git add/commit/bundle/import.
      const proof = await verifyWorkerExport(ctx, fresh);
      if (!!proof.exportedCommit && proof.workerHead === proof.exportedCommit) {
        exportFirst = false;
      }
    }
    const removal = await removeWorkerVerified(ctx, fresh, { exportFirst, prepare });

   The predicate is exactly as specified: !!proof.exportedCommit && proof.workerHead === proof.exportedCommit (explicit !! guard; no clean check — dirty-at-HEAD opts out of the export and is retained by the removal proof). It uses the ALREADY-EXPORTED verifyWorkerExport added to the EXISTING reaper.ts:61 import (no new module, no cycle change). The record passed is fresh (the releasableRecord revalidation). The fromState check is retained as a belt even though the only flag-true caller passes RESULT_READY.
2. releaseResultReadyWorker (623-632) gains the same optional trailing parameter and forwards it.
3. sweepIdle's RESULT_READY branch (443-448) passes true.
4. No other call site changes: finishOrReleaseActive (639-650) and releaseUnderPressure's call (868-873) use the default (false).
5. Comments — ONLY now-false ones change (each verified): finishOrReleaseGuarded doc block 652-657 states the new sweep rule; inline comment 671-674 gets the carve-out; file header lines 11-15 ("a dirty one is re-exported first" for the RESULT_READY branch) get the at-HEAD carve-out; sweepIdle branch comment 437-442 same; releaseResultReadyWorker doc 616-622 mentions the flag. NOT changed (verified still true under the flag): releaseUnderPressure doc 775-803 and inline 862-867; sweepUnfinished doc 933-941; reapOnDisconnect doc 983-991.

## Accepted tradeoffs (explicit, per advisor-integration-pre)
- Dirty-at-HEAD held RESULT_READY is retained on the idle sweep (release_skipped_dirty; slot NOT freed) instead of re-exported+released. This matches the objective's retention clause ("unproven-clean worker kept"); the published result at HEAD is already host-side, so nothing is at risk; the slot is still freed by the unchanged pressure path or an owner command. The divergence from releaseUnderPressure (which still exports the identical state) is deliberate and comment-documented.
- Claim hold: the sweep-path guard adds one verifyWorkerExport probe pair per held RESULT_READY per sweep on top of removeWorkerVerified's own pair (worst case ~+120s claim extension, typically sub-second); accepted because it replaces a full export whose bundle step alone has a 120s timeout. Recorded in inline comment (b).

## Non-goals (hard)
- releaseUnderPressure (775-931): byte-identical; tests :1135-1170 and :1172-1213 pass untouched.
- sweepUnfinished as-is; SANDBOX_ACTIVE path unchanged (guard requires fromState==RESULT_READY AND the sweep-only flag).
- No session/record type change; no new option/module/state field (the flag is a plain parameter of two private reaper functions).
- broker/src/service.ts READ-ONLY — any need to edit it is STOP + BLOCKED. Same for staging-chain.ts, review-clone.ts, v2-launch files.
- server-reaper-log-seam.test.ts: no edits (exercises the SANDBOX_ACTIVE disconnect path; verified unaffected).

## Tests (broker/tests/reaper.test.ts; RED first against unmodified reaper.ts, then implement, then GREEN)
- T1 (new): seed record({sessionID:"held-ready"}); h.ctx.adapter.exec = h.execStatus(() => dirtyStatus()); prepare stub pushes to prepared[] and returns refs/opencode-sandbox/result/${id}-new; sweepIdle twice; assert prepared==[], worker retained (workerName worker-held-ready, workerState ACTIVE), allocation kept, resultRef UNCHANGED (refs/opencode-sandbox/result/held-ready), every log action release_skipped_dirty, NO auto_finished_retained, reaped 0. RED: prepared==["held-ready","held-ready"] + auto_finished_retained on current code.
- T2 (new, positive control; passes in RED too): seed record({sessionID:"new-tip"}); h.heads.set("new-tip", "f".repeat(40)); default clean status; prepare stub sets h.heads.set(id, h.exported.get(id)!) and returns refs/opencode-sandbox/result/${id}; one sweep; assert prepared==["new-tip"], removed==["worker-new-tip"], auto_finished logged, reaped 1.
- T3 (rewrite :338-378): title becomes "a dirty RESULT_READY whose HEAD already equals the exported tip is retained without an export; a clean one is released without an export". dirty-ready row (harness-default HEAD==exported; dirty): prepared==[], worker kept, resultRef UNCHANGED, release_skipped_dirty logged, reaped contribution 0. KEEP the clean-ready half unchanged (released without export, reaped_result_ready); do NOT delete it. Comment noting supersession: dirty-RESULT_READY export coverage remains in the untouched pressure test :1135-1170 and in the SANDBOX_ACTIVE dirty tests (:542-574, :706-730, :771-789); sweep-path dirty-NOT-at-HEAD RESULT_READY still takes the export branch T2 exercises.
- T4 (adjust :423-465 BEFORE the implementation lands; breakage discovered by advisor-integration-pre, re-verified by the Planner): the owner now issues TWO status probes on the sweep path (guard + removal proof). Keep every existing assertion (stop/remove exactly once; the losing pressure pass never probes). Make the exec stub gate ONLY the first status probe (any probe issued after the first is released returns cleanStatus() immediately) and count owner status calls; keep :447/:450 (probes==1 while pressure runs) and, after the sweep settles, assert the owner probed exactly twice while the pressure pass added none. Must stay green in BOTH the RED run (unmodified reaper.ts issues a single gated probe) and the GREEN run.
- Must stay green untouched: :301, :380, :467, :888, :1215, :1247 (RESULT_READY sweep paths with identical observable outcomes), :1135-1170 and :1172-1213 (pressure), all SANDBOX_ACTIVE suites, server-reaper-log-seam.

## Verification (writer runs; sandbox_bash argv-only, one command per call, no pipes/redirects/&&/;/ $())
1. RED: bun --cwd broker test tests/reaper.test.ts --reporter=dot → T1 and T3 fail on unmodified reaper.ts (T2/T4 stay green — controls).
2. GREEN: bun --cwd broker test tests/reaper.test.ts --reporter=dot → all pass.
3. Focused: bun --cwd broker test tests/reaper.test.ts tests/server-reaper-log-seam.test.ts
4. Full: bun --cwd broker test --reporter=dot → expect ONLY pre-existing failures (v2-launch :64/:94 profile drift; sandbox EACCES mkdir /nonexistent from staging-stage-ops/gate-verdict-auto). Anything else is a regression.
5. Build: bun build --target=bun broker/src/main.ts
6. git diff --stat and git diff --check clean; NOTHING committed/staged/pushed.

## Constraints
Allowed edit surfaces: broker/src/reaper.ts, broker/tests/reaper.test.ts ONLY. NOTHING committed/staged/pushed (no add/commit/push/stash/ref mutation); sandbox_apply landing expected, commit NOT; record the flag-gating resolution in the result description. No worktree create/move/remove/clone; no broker restart; no host config edits; English artifacts; AGENTS.md rules (no sudo/installs, no edits outside repo). Sandbox writer is single-lifecycle: land the result, sandbox_finish, sandbox_apply.

## Advisor selection rationale (recorded in the plan)
- advisor-spec-pre (compulsory for code units): verdict for Gate 1 — plan fulfils the specification's intent; the flag-gating deviation is the necessary, minimal, documented resolution of a genuine draft contradiction; no missed edge cases; tests T1-T3 sufficient.
- advisor-integration-pre (selected, single surface — the reaper↔service release/export integration): no cycle/bundling hazard; flag threading verified against all callers; claim discipline holds; found the :423-465 double-probe breakage (→ T4) and requested the explicit tradeoff acceptance and wording fixes — all incorporated above.
- Skipped: design/UX (no user-facing surface), security (fail-safe retain-only logic; no authz/secret surface), testing (TDD steps + spec-pre cover test sufficiency), maintainability (single-function change, comment-only collateral). planner-evidence not needed: all facts established by direct reads.

## Revisions
- r1 2026-11-14T21:48:18Z planner: Planner-finalised plan v2 for Gate 1. Gate log required an existing plan document; no draft existed per brief — first authoritative write.

## Gates
- q145-reaper-reexport-churn-u1 PASS 2026-11-14T21:48:45Z planner ref=odd/tasks/q145-reaper-reexport-churn-u1.md rev1 commit b9226d66cd75eac6b691aca093e252cd8cdcbc4e; advisors ses_e2401ed2affeWXirjPYo0ZAMTb (spec-pre), ses_e2401ed29ffeOlnceCJSoWCR71 (integration-pre)
- q145-reaper-reexport-churn-u1 PASS 2026-11-14T22:26:11Z planner ref=frozen 10792060c373d3f59d34e5b4aedf70e449966d36 S17-unapplied; spec-post ses_e23d7bab5ffepb3cr6HoyyCreZ; plan rev1 b9226d66cd75eac6b691aca093e252cd8cdcbc4e
