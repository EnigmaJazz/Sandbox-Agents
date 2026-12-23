# Q201 U5 — The master returns its own stage for rework

Status: ACCEPTED by Tier 2 (23/12/26). Date 23/12/26. Base: U1 to U4 of `q201-staged-review-spec.md` ("the parent spec"). Provider: gentle-ai 5.3.0.

**Outcome (owner approval, 23/12/26).** After a native review finds that a stage needs a correction, the master
(`gentle-orchestrator`) returns that stage with `host_stage_rework {chainID, stage, note}`. The broker checks the review
result, writes `REJECTED` for that attempt, and permits the rebuild. Each new attempt needs its own review, and that review
spends the consent of the owner. Stage approval, apply and commit stay with the owner.

Threat model: in scope: a confused agent that discards good work, avoids an owner decision, starts more reviews than approved, or acts on a stage of another project, worktree or chain. Out of scope: hostile local users, a compromised broker, races that need a hostile process.

**Risk.** High (stage decision guard, S17 paths). **Review.** Gemini diff review, then one Codex review with a SECURITY section.

## 1. Facts
"Read" means read in the code. "Tested" means a run of gentle-ai 5.3.0 on a throwaway repository and `--shared` clone, 23/12/26.
Broker lines are from worktree `q201-staged-review-u4`. Lines in `service.ts`, `validation.ts` and `sdd-service.ts` can move.
Provider lines are from the v5.0.0 source, below `internal/`.

- **F1 (tested).** STATUS at the clone, with the lineage, gives `authority.state: "correction_required"` after a deterministic
  CRITICAL finding that the candidate introduced. It also gives `applicability: "current_target"`, `projection.base_tree` and
  `projection.current_candidate_tree`. The trees are equal to the baseline tree and the result tree. The state is the same
  after a correction plan. The test passed with `--agent opencode` and the `PATH` and relay contract of the broker unit.
- **F2 (tested).** Other results give other states: no finding or a WARNING gives `approved`; a CRITICAL finding with
  insufficient evidence gives `escalated`; an open review or an inferential CRITICAL finding without a refuter gives
  `reviewing`. After the acknowledgement there is no `authority` block. A lineage from another clone also has none.
- **F3 (read).** The provider sets this state only for findings that need a fix (`reviewtransaction/compact.go:1904-1907`).
  STATUS emits `authority` only for the current target (`cli/review_status_contract.go:276-282`).
- **F4 (read).** The broker already makes this check for approval. `selectLineages` finds the owner records of the session and
  verifies the clone identity (`broker/src/codex-review-approval.ts:143`). `readStatus` runs STATUS strictly (`:215`). It
  sends the default agent `opencode`.
- **F5 (tested).** A second START on the same clone is possible. It makes a second lineage, and the first keeps its state. Thus
  one attempt can have more than one lineage.
- **F6 (read).** `stageReject` writes `REJECTED` and, in the same write, `STALE` for each later stage that is not APPLIED
  (`staging-chain.ts:965-993`). It also accepts an APPROVED stage and marks a later APPROVED stage `STALE`. A rework must not.
- **F7 (read).** `nextTarget` permits a rebuild only when the previous stage is APPROVED or APPLIED (`:430-437`). A first build
  already starts from a READY previous stage (`:439-442`). Stage 1 has no previous stage and starts from the worktree.
- **F8 (read).** Order is enforced at apply: each earlier stage must be APPLIED (`:1012`), and the baseline must be the pinned
  result of the newest previous attempt (`:1024`). A rejection of the previous stage makes the later stage `STALE`.
- **F9 (read).** Each event stores `by: {sessionID, agent}` from the broker session record, not from the request (`:1243-1250`).
  The event reader ignores an unknown field (`:341-346`).
- **F10 (read).** The clone path contains the attempt (`review-clone.ts:53`), and the review authority is in the Git directory
  of the clone (tested). A new attempt thus has a new clone and no old lineage.
- **F11 (read).** A staged START takes the newest attempt, which must be READY or APPROVED (parent S12).
- **F12 (read).** An operation in `HOST_MUTATION_OPERATIONS` is also granted to the `pm-*` identities (`validation.ts:1241-1249`).
  `codexReview` avoids this with its own list and `isReadOnlyOrchestratorAgent` (`service.ts:261`).
- **F13 (read).** A session that holds a stage of the chain cannot decide on that chain (`staging-chain.ts:875`).

## 2. Requirements
- **S1.** The tool is `host_stage_rework {chainID, stage, note}`. The plugin adds the session directory as `projectDir`. The
  broker operation is `stageRework`, with exactly the keys `projectDir`, `chainID`, `stage`, `note`. A request cannot give a
  lineage, commit, attempt, path or review result.
- **S2.** Only the broker-stored read-only orchestrator can call it, at tool admission and at dispatch. Use a separate operation
  list, as for `codexReview`. Do not add it to `HOST_MUTATION_OPERATIONS` or to `STAGE_DECISION_OPERATIONS`.
- **S3.** The resolved id of `projectDir` must equal `chain.projectID`. The check runs before stage git work. F13 also applies.
- **S4.** `note` has the rules of `stageReject`: not empty, and at most 4000 characters.
- **S5.** The broker takes the newest attempt of the stage. It must be READY: a pinned result and no decision.
- **S6.** The broker selects the lineage owner records with this session and the exact clone identity: project id, chain,
  stage, attempt and pinned result. No record is a refusal. A plain-root lineage never counts. The broker also selects the
  records of other sessions with the same clone identity, for the refusals of S7 and S8 only.
- **S7.** The broker runs one STATUS for each selected lineage, at its clone, with the pinned baseline and `--committed-only`.
  A result is valid only when the strict checks of `readStatus` pass, `authority.lineage_id` is the selected lineage, and both
  trees equal the pinned trees. If one result is not valid, the broker refuses.
- **S8.** The rework continues only when at least one lineage of this session is `correction_required` and no lineage of any session is `approved`. The states
  `reviewing` and `escalated` do not prove a correction, but they do not cancel a proven one.
- **S9.** The write uses the body of `stageReject`, in one shared function. The rework adds these guards, in the same
  synchronous step as the write: the attempt is the one that S7 checked; it has no decision; and no later stage is APPROVED,
  APPLYING or APPLIED. Thus an owner decision that arrives during STATUS always wins.
- **S10.** Later READY or BUILDING stages become `STALE`, as today. Their baseline is the returned content. Their refs stay.
  The reply lists them in `stale`.
- **S11.** The `REJECTED` event and its `STALE` events have a new optional field `reworkLineage`: the lineage that proved the
  correction. `by` names `gentle-orchestrator` and its session. The `STALE` reason is `stage <n> was returned for rework by the
  master`. The reader accepts the field only on these two events and only with a valid lineage id.
- **S12.** The reply is `{chainID, n, state: "REJECTED", result, stale?}`. The operation writes no approval, runs no apply or
  commit, makes no clone, and does not read or change a consent.
- **S13.** `nextTarget` also permits a READY previous stage, but only when the newest decision of the dead stage has
  `reworkLineage`. A stage that the owner rejected, or that became `STALE` from an owner rejection, keeps the present rule.
- **S14.** The rebuild starts from the pinned commit of the previous stage (`:452`, no change). The attach checks do not change.

## 3. Decisions and reasons
- **READY previous stage.** S13 gives a rebuild the same start as a first build (F7). It does not go around the owner: F8 still
  needs an approval and apply of the previous stage first. If the owner rejects that stage, the rebuilt stage becomes `STALE`.
- **Why the `STALE` events have the field.** Without it, a rework of stage 1 would block stage 2 until the owner approves stage 1.
- **Old clone and old lineage.** They stay as evidence. Nothing deletes them. The old attempt cannot start another review (F11),
  and its lineage cannot affect the new clone (F10).
- **Loop limit.** No new limit. A rework needs a review result for that exact attempt, so there is at most one rework for each
  started review. The consent limits the reviews (`maxReviews`, 1 to 20) and ends at the end of the local day. After that, a
  START needs the owner. A rework itself spends nothing.
- **No approval prompt.** The tool is `allow`, as for `host_chain_attach`. The provider state is the gate.
- **Rollback.** An old broker reads the events, ignores `reworkLineage`, and needs an approved previous stage. It fails closed.

## 4. Refusal codes

| Code | Condition |
|---|---|
| `STAGE_REWORK_ORCHESTRATOR_ONLY` | S2 |
| `STAGE_REWORK_PROJECT_MISMATCH` | S3, also for an unknown chain |
| `STAGE_REWORK_NOT_READY` | S5, or a decision or new attempt that arrives before the write (S9) |
| `STAGE_REWORK_REVIEW_MISSING` | S6: no review of this attempt by this session |
| `STAGE_REWORK_REVIEW_UNREADABLE` | S7. The text tells the master to stop and report to the owner |
| `STAGE_REWORK_NO_CORRECTION` | S8. The text gives the state |
| `STAGE_REWORK_LATER_STAGE_DECIDED` | S9 |

A refusal writes nothing. `STAGE_DECISION_NOT_WORKER` (F13) and the payload validation errors do not change.

## 5. Files to change
- `broker/src/staging-chain.ts`: the operation, the shared reject body, the event field, `nextTarget`.
- `broker/src/codex-review-approval.ts`: one exported read-only check that reuses `selectLineages` and `readStatus`. The
  behaviour of `checkCodexReviewApproval` must not change.
- `broker/src/{service,server,types,validation,role-policy}.ts`: registration, dispatch and admission (add to `CHAIN_TOOLS`).
- `opencode/plugins/lib/tool-specs-host-ops.ts`; `opencode/plugins/lib/broker-client.ts` (`OPERATION_TIMEOUT_MS`).
- Both `sandbox-permissions.jsonc` fragments: `"host_stage_rework": "deny"`. `broker/tests/fixtures/sandbox-tools-surface.json`.
- `docs/staging/plan.md`: line 142 says that only a human operation gives `REJECTED`; also line 28. `docs/threat-model.md`: the
  staged work section says that decisions come only from the stage-review role.

## 6. Tests
Write each test first, in a new file `broker/tests/q201-stage-rework.test.ts`. Use real git and a STATUS stand-in with the
JSON of F1 and F2. Each refusal leaves the decision file bytes unchanged.

- **T1 (positive control).** READY stage, own lineage, `correction_required`: `REJECTED` is written. Then attach, finish and
  see attempt 2 as READY. The negative tests below change one item of this case.
- **T2 (S2, S3, F13).** Refuse stage-review, `pm-odd`, a worker, an unbound session and a false `agent` claim. Refuse the root project
  for a worktree chain, another worktree and an unknown chain. The orchestrator still cannot call `stageReject` or `stageApprove`.
- **T3 (S5).** Refuse BUILDING, APPROVED, APPLYING, APPLIED, REJECTED and STALE.
- **T4 (S6).** Refuse: no record; a record of another session, chain, stage or attempt; and a plain-root record with the same
  commit. No STATUS runs in these cases.
- **T5 (S7, S8).** Refuse `reviewing`, `approved`, `escalated`, no `authority`, a wrong lineage id, each wrong tree, a non-zero
  exit, cut output and a timeout. With two lineages: `correction_required` with `reviewing` passes; with `approved` is refused.
- **T6 (S9).** During STATUS, record an owner approval, then in another case an owner rejection. The rework is refused, and the
  owner event stays. Refuse a later APPROVED stage. Control: the owner `stageReject` still accepts these cases.
- **T7 (S10, S11, S13).** Three READY stages: rework of 2 makes 3 `STALE`; both rebuild while 1 is READY. Control: the same
  chain with an owner rejection still needs stage 1 APPROVED. After a rework of 2, an owner rejection of 1 makes attempt 2.2
  `STALE`, and 2.3 then needs stage 1.2 APPROVED. Apply of stage 2 before stage 1 is refused.
- **T8 (S11).** The event has `by.agent`, the session, `note` and `reworkLineage`. A bad value, or the field on `APPROVED`, is corrupt.
- **T9 (loop).** With `maxReviews: 2`: review, rework, review, rework. The third START is refused. The reworks change no consent bytes.
- **T10 (tool).** The tool sends only the four keys, and a model value for another key is dropped. Both fragments deny it.
- **T11 (live, owner present).** One staged review with a real blocking finding, then a rework and a new review.

Also run the present `staging-*`, `sandbox-tools-*` and `codex-review*` tests.

## 7. Work unit
One unit, about 320 authored lines (about 120 code, 200 tests). It comes after U4, because it needs the staged START. It needs
an owner commit (S17), a broker restart and the V2 plugin deployment.

## 8. Workflow repository
- `global-config/opencode.json`: global `"host_stage_rework": "deny"`; `gentle-orchestrator` `"host_stage_rework": "allow"`.
  `stage-review` needs no entry, because its `"host_*": "deny"` applies.
- `tests/test_orchestrator_only_grants.py`: add the tool to `TOOLS`. `verify/checkers/check-runtime-agents.cjs`: no change is
  expected, because `STAGE_REVIEW_HOST_STAGE_TOOLS` is a fixed list. Run the checker to confirm.
- `global-config/prompts/gentle-orchestrator/{overlay,assembled}.md`, after "Never call a stage decision tool (...)", add:
  "Exception: when the native review of your own READY stage ends in `correction_required`, call `host_stage_rework` with a note
  that lists the findings. Later unapproved stages become STALE. Then create a new writer session and attach it with
  `host_chain_attach`. Each attempt spends one review. After any refusal, stop and report. Never call it for another reason."
- `roles/tier-5.md` steps 3 and 4: the same rule. A stage that the master returned does not need an owner rejection first.
- Deploy the prompt and the permission after the broker and the plugin.

## 9. Limits
- **Proof.** The broker proves the provider state, not that the finding is correct. The master can submit a review result with
  the capture tools, so a false finding can return a stage. The cost is one review and one rebuild. The old commit stays pinned.
- **Other corrections stay with the owner.** Examples: `escalated`, a Codex finding after a native approval, a failed test, a
  stage without a due review, and a review that another master session started.
- **No content is carried over.** The rebuild starts from the previous stage. The master must give the writer the findings and
  the necessary content of the old attempt.
- **Time.** Give `stageRework` 130 s in `OPERATION_TIMEOUT_MS`, as for `reviewStart` (the default is 30 s). After a client
  timeout, the broker can still complete the write. Read `host_chain_status` before a second call.

**Open questions for the owner:** none.
