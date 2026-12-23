# Q201 — Staged native review with one consent at the start

Status: ACCEPTED by Tier 2 (23/12/26). Base `20814e13`. Date 23/12/26. Provider: installed gentle-ai 5.3.0 (source read at v5.0.0).

**Outcome.** The owner records one consent before staged work starts. The master (`gentle-orchestrator`) then finishes
chain stages and completes the native review of each stage with its fixed `host_*` tools. Stage approval, host apply and
commit stay with the owner.

**Owner decision (23/12/26).** The consent names the chain label, the permitted paths and the number of reviews. The broker
refuses a stage that changes another path. This replaces the exact tree (Q196) for consent that is given at the start.

Threat model: in scope: a confused agent that starts a review on content outside the approved work, starts more reviews than approved, or uses a consent of another project, worktree or chain label. Out of scope: hostile local users, a compromised broker, races that need a hostile process.

**Risk.** High (consent guard, S17 paths). **Review.** A Gemini diff review, then one Codex review with a SECURITY section, for U1 to U4 (Q200).

## 1. Design

1. A chain consent has one of two scopes: an exact tree (Q196, not changed) or a list of permitted paths (new).
2. The agent gives a chain id and a stage number. The broker derives the project, attempt, clone, label, baseline and paths.
3. The broker reads the changed paths from the pinned commits and compares them with the paths that the owner signed.
4. After START, the lineage owner record gives the clone. Later review tools need no new argument.
5. Owner approval needs no new approval record. The provider stores "already reviewed" evidence in the clone. The broker
   must keep and reuse that clone.

## 2. Facts

- **F1.** A consent label without a tree is refused: `CONSENT_LABEL_TREE_REQUIRED`, `broker/src/review-consent.ts:1551`.
  `reserveTreeBoundConsent` spends only `<label>:<tree>` (`broker/src/sdd-service.ts:703`).
- **F2.** `host_review_start` drops `chainID` (`opencode/plugins/lib/tool-runtime.ts:327-346`). It always sends the session
  directory (`tool-specs-review-capture.ts:88`). No live tool can start a staged review.
- **F3.** `sdd-service.ts:1086` refuses a virtual worktree id. Commit `6bd0b1f1` (Q174 S0-a) added the condition. The commit
  body, specs and tests give no reason. The code comment only says that the chain record uses the registered root id. That is
  not true for a D36 worktree: its chain record has the virtual id. The other conditions at lines 1078-1085 bind the exact
  project, chain and label. Thus the condition adds no protection for this threat model.
- **F4.** `materializeReviewClone` finds the project with a plain id comparison (`broker/src/review-clone.ts:385`), and
  `reviewStageAtClone` passes only the registered roots (`broker/src/service.ts:8788`). A throwaway test confirmed the refusal
  `project is not in the trusted allowlist` for a virtual id. Thus `stageApprove` on a worktree chain stops with
  `STAGE_ASSESS_FAILED` before the assessment. `STAGE_REVIEW_DUE` is not reached.
- **F5.** The clone is create-only. A second call is refused (`review-clone.ts:440`; confirmed by test). A clone that a native
  review uses would therefore block a later owner approval.
- **F6.** Only a high-risk candidate is due. For medium risk, gentle-ai returns `review_due: false`, `under_budget` (confirmed
  on 5.3.0). `assertAssessmentEnvelope` then permits the approval (`service.ts:8496` refuses only `true`).
- **F7.** After the acknowledgement, `review assess` returns `review_due: false`, `already_reviewed` for the same candidate
  (`docs/advisor/interface-contract.md`, "Progression"). gentle-ai keeps this evidence for each repository root and target.
  A new clone does not have it.
- **F8.** Review operations accept a clone path with a bound lineage (`gateCapture`, `sdd-service.ts:502`). They
  refuse the plain root for that lineage (`:565`; STATUS `:197`). The tools always send the plain root.
- **F9.** STATUS at a clone needs a lineage (`:217`). START does its own candidate negotiation at the clone
  (`negotiateStartCandidate`, `:1382`). Thus a STATUS preflight is not necessary.
- **F10.** The reviewer relay runs in the session worktree. For OpenCode, the provider gives an `rctx3` context that names its
  own repository root (gentle-ai `internal/reviewtransaction/repository_locator.go:454-467`). No relay change is planned.
- **F11.** `reviewConsentRecord` uses the exact id of the directory that the owner gives, also for a worktree. The chain does
  not need to exist, because the match uses the stored chain label. The consent ends at the end of the local day.
- **F12.** A rebuilt stage needs REJECTED or STALE first. Its previous stage must be APPROVED or APPLIED
  (`broker/src/staging-chain.ts:430-437`). Only a stage-review identity can reject.
- **F13.** `buildChangedPathsArgv` (`broker/src/gitops.ts:112`) uses `--no-renames`: a rename gives the old and new path. It
  also lists deletions and mode changes. It does not list a submodule change when `.gitmodules` has `ignore = all`
  (confirmed by test). `--ignore-submodules=none` corrects this.
- **F14.** `checkSurfaces` (`broker/src/gate-checks.ts`) refuses `**`, `*/**`, absolute paths and `..`. It accepts
  `**/x`, `s*/**` and `./src/a`. The first two are too wide, and the last one never matches a git path.
- **F15.** `host_codex_review` accepts a stage commit pair and a virtual id (`codex-review-gate.ts`,
  `codex-review-approval.ts`). It needs test evidence for the exact tree (`codex-review.ts:80`). The tracker says that live
  D30 stage test runs do not pass.

## 3. Route, call by call

| # | Call | Present behaviour that stops the route | Smallest change |
|---|---|---|---|
| 1 | Owner: `sandboxctl consent-record` (section 4) | F1; the CLI has no path flag and permits one flag | S1-S7 |
| 2 | `host_chain_create {lane, label}`, then `host_chain_attach {chainID, sessionID}` | None | None |
| 3 | Writer: `sandbox_finish`. It registers the stage and pins its commit | None | None |
| 4 | `host_chain_status {chainID}`: gives stage, baseline and result | None | None |
| 5 | `host_review_assess {baseRef, committedOnly, ...}` | It assesses the worktree HEAD, not the stage | S13: add `chainID`, `stage` |
| 6 | `host_review_start {baseRef, committedOnly, agent, lenses, lensesReason, ...}`. The broker makes the clone | F2, F3, F4, F5 | S8-S12, S14-S18: add `chainID`, `stage` |
| 7 | `host_review_status {lineage, repositoryContext, baseRef, committedOnly, agent}` | `:197` refuses the plain root | S19 |
| 8 | Lens dispatch to `asi-review-*`. The provider relay captures each result | None expected (F10). Verify it live | None |
| 9 | `host_review_capture_*`, `host_review_lens_context` (when the provider asks) | `:565` refuses the plain root | S19, S20 |
| 10 | Finalize: the last capture closes the review. There is no separate tool | None | None |
| 11 | Correction: new attempt, new clone, new START | F12. It spends one more review | Owner question 1 |
| 12 | `host_codex_review {baseCommit, headCommit, specPath, runId}`, before step 13. Tier 2 answers its prompt | Test evidence (F15) | None here; see section 9 |
| 13 | `host_review_acknowledge_approved {lineage, target, expectedRevision, token}` | `:565` | S19 |
| 14 | Owner: `host_stage_approve {chainID, n, result}` | F4, F5 | S8-S10, S21 |
| 15 | Owner: `host_stage_apply`. For S17 paths: apply by hand, then `host_stage_reconcile` | None | None |

The Codex review must come before the acknowledgement, because the acknowledgement ends the approval that the gate reads.
The acknowledgement must come before the owner approval, because it writes the evidence of F7.

## 4. Requirements

**Consent record (U1)**

- **S1.** The owner command is:
  `sandboxctl consent-record <worktree dir> <chain label> "<note>" --paths 'broker/src/review-*.ts,broker/tests/**' --max-reviews 6`
- **S2.** `--paths` takes one comma-separated list. The CLI accepts `--paths` and `--max-reviews` in any order after the note.
  It refuses a repeated flag, and `--paths` on another command, before it opens the socket.
- **S3.** With `paths`, each label must be a chain label without a tree. Without `paths`, F1 does not change.
- **S4.** A statement with `paths` must have an explicit `maxReviews` and no candidate.
- **S5.** Path grammar: `checkSurfaces(paths, [])` must pass. In addition, the first segment must have no `*`. A pattern must
  not start with `./`, end with `/`, contain `//`, a comma, a control character or one of `?[]{}!\`. The limits are 64 patterns
  and 256 bytes for each pattern. Duplicates are refused. The broker refuses a bad pattern and does not repair it.
- **S6.** The broker stores `paths` on the `RECORDED` event of the arm, next to `maxReviews`. A new arm has its own paths. An
  arm never uses the paths of an earlier arm.
- **S7.** The owner proof adds `{"paths":[...]}` as the last element, only when `paths` is present. Proofs without `paths` keep
  their exact bytes. The CLI banner and `consent-list` show each pattern.

**Clone (U2)**

- **S8.** `materializeReviewClone` finds the project with `findProject`. A virtual worktree id resolves to its worktree path.
- **S9.** If the clone path exists, the broker uses it only when all these conditions are true: the leaf check passes (canonical
  path, no symlink, mode 0700), HEAD is the pinned result, and the baseline commit resolves. It returns `created: false`.
  Otherwise it refuses as today and deletes nothing.
- **S10.** A reused clone is never deleted by an assessment refusal. `removeCreatedReviewClone` already needs `created: true`.
- **S11.** `resolveReviewStartBinding` no longer has the condition of F3. All other conditions stay.

**Staged assessment and START (U4)**

- **S12.** The broker accepts `chainID` with `stage` (integer, 1 to 99) and the plain project directory. It requires that the
  resolved project id equals the stored `chain.projectID`. It takes the latest attempt, which must be READY or APPROVED. It
  derives the clone path. `stage` without `chainID` is refused.
- **S13.** `host_review_assess` with `chainID` and `stage` runs `reviewStageAtClone` and returns the provider envelope. It
  refuses `baseRef` and all untracked arguments. The orchestrator guard and the project check of S12 apply.
- **S14.** `host_review_start` accepts `chainID` and `stage`. `baseRef` stays mandatory (Q172), and `committedOnly` must be
  `true`. `baseRef` is a check, not an authority: the present code refuses a value that is not the pinned baseline.
- **S15.** With `chainID` and no `stage`, the plugin refuses the call. The present plain-root chain start does not become live.
- **S16.** Before the reservation, the broker runs `git diff --name-only --no-renames --ignore-submodules=none -z <baseline>
  <result> -- .` in the clone. A failed, cut, incomplete or empty list is refused (`CONSENT_PATHS_UNVERIFIED`).
- **S17.** The reservation order is: (a) an active record for the exact tree; (b) an active record with the exact chain label
  and an open arm with `paths`; (c) refusal. For (b), `checkScope(changed, paths)` must pass. Otherwise the broker refuses with
  `CONSENT_PATHS_OUT_OF_SCOPE` and names at most 10 escaped paths. The check and the `RESERVED` write have no `await` between
  them. A refusal writes nothing and spends no review.
- **S18.** Only a staged START can use a path record. A plain-root start and a direct start cannot. Each START that reaches
  the reservation spends one review, also when the provider then fails.

**Later review calls (U3)**

- **S19.** When a request names the plain project directory and a lineage with a clone record, the broker uses the clone path.
  All these conditions must be true: the session owns the lineage, `clone.projectID` equals the resolved id of the request
  directory, and the clone path parses back to the same identity. Otherwise the present refusal applies. This covers STATUS,
  lens context and all operations that use `gateCapture`, with the acknowledgement. A request never supplies the path.
- **S20.** On this route, `host_review_capture_result` refuses `input` with a file path, because the path would resolve in the
  clone and not in the worktree. `inputJson` works. The code is `capture_input_path_unsupported`, in the form of the other capture codes.

**Owner approval (U2)**

- **S21.** `stageApprove` does not get a new exception. It reuses the clone (S9) and assesses again. After an acknowledged
  review, the envelope has `review_due: false`, and the approval continues. Without that review, a high-risk stage stays
  refused with `STAGE_REVIEW_DUE`. The text of that message must name the staged review route.

## 5. Decisions and reasons

- **Protected paths.** A consent can name S17 paths, for example `broker/src/**`. A review writes nothing to the project. The
  owner must still give `confirmProtected`, and `stageApply` refuses S17 paths. A refusal here would exclude this repository.
- **Scope of the check.** Each stage is compared with its own pinned baseline. The refusal is at START, not at finish. A stage
  outside the paths can exist, but it cannot use the consent. The owner sees all its paths at approval.
- **Refusal codes.** New record codes: `CONSENT_PATHS_INVALID` (S5), `CONSENT_PATHS_TREE_LABEL` (S3),
  `CONSENT_PATHS_BUDGET_REQUIRED`, `CONSENT_PATHS_CANDIDATE_UNSUPPORTED` (S4). New CLI codes: `CONSENT_PATHS_DUPLICATE`,
  `CONSENT_PATHS_UNSUPPORTED` (S2). New START codes: `CONSENT_PATHS_UNVERIFIED`, `CONSENT_PATHS_OUT_OF_SCOPE`.
  `CONSENT_CANDIDATE_TREE_MISMATCH` stays for a consent that names another tree, or a plain label without paths.
- **Stored records.** Tree-bound records load and work as before. An old plain-label record has no `paths`, so it funds nothing.
- **Reload gate.** `isConsentEvent` accepts `paths` only on `RECORDED`, only with `maxReviews`, without a candidate and only
  when S5 passes. `isConsentRecord` refuses `paths` on a record whose label names a tree. A bad value makes the store corrupt,
  as for other fields.
- **Rollback.** The old broker loads the new file, because its gate ignores an unknown event field. It cannot spend a
  plain-label record, so it fails closed. It keeps the field when it writes. An old broker refuses a request with `paths`,
  because the key is not in its allowlist.

## 6. Files to change

| Unit | Files |
|---|---|
| U1 | `broker/src/{review-consent,owner-auth,validation,gate-checks}.ts`, `cli/sandboxctl`, `docs/recovery.md`, `docs/staging/plan.md` |
| U2 | `broker/src/{review-clone,service,sdd-service}.ts` |
| U3 | `broker/src/sdd-service.ts` and the capture code type |
| U4 | `broker/src/{sdd-service,review-consent,validation,types,gitops}.ts`, `opencode/plugins/lib/{tool-runtime,tool-specs-review-capture,tool-specs-review-read,tool-specs-host-ops}.ts` (the last one: label description only), `docs/threat-model.md` |

## 7. Tests

Write each test first. Each negative test needs the matching positive control.

- **T1 (S1-S7).** Record, list and revoke a path consent. Refuse each bad pattern: `**`, `*/**`, `**/x`, `s*/**`, `./a`, `a/`,
  `/a`, `a/../b`, an empty item and a duplicate. Accept `src/**`, `src/*.ts` and `README.md`.
- **T2 (S7).** Old proof vectors keep their bytes. A proof for one path list fails for another list, order or budget.
- **T3 (S6, reload).** Tree-bound files load unchanged. `paths` on a wrong event, with a candidate or on a tree label is
  refused. A second arm uses only its own paths.
- **T4 (S8-S10).** A virtual id makes a clone from a real linked worktree. A second call reuses it. Refuse a wrong HEAD, a
  symlink leaf and a wrong mode. A due assessment keeps a reused clone and deletes a new one.
- **T5 (S11, S12).** A worktree chain starts. Refuse a chain of the root project from a worktree session, a chain of another
  worktree, an unknown stage, a stage that is BUILDING or REJECTED, and `stage` without `chainID`.
- **T6 (S16-S18).** Use real git commits. In scope: add, edit, delete, mode change. Refuse a rename from outside the paths, a
  rename to outside, a deletion outside, a mode change outside, and a submodule change with `ignore = all`. Each refusal leaves
  the store bytes unchanged. Check that attempt 2 spends a second review and that review N+1 is refused.
- **T7 (S17).** A consent for another label or another worktree funds nothing. An exact-tree record is used before a path
  record. A plain-root chain start cannot use a path record.
- **T8 (S19, S20).** Each operation reaches the clone from the plain root. Refuse another session, another worktree and a
  changed clone record before a provider call. Change the existing Q174 tests `B2`, `B3b`: they expect the old refusal for the
  owner session.
- **T9 (S21).** With a provider stand-in that returns `already_reviewed` only at the same path, approval passes after the
  review. It is refused before the review and with a new clone.
- **T10 (tools).** The two tools send `chainID` and `stage`. A caller cannot send `label`, `paths`, a tree or a clone path.
- **T11 (live, owner present).** One small worktree chain: steps 1 to 14. This is the only check of F7 and F10 on 5.3.0 in a
  shared clone. Do it before the workflow prompts say that the route works.

## 8. Work units

Order: U1, U2, U3, U4. Sizes are authored lines with tests.

| Unit | Content | Size | Safe alone because |
|---|---|---|---|
| U1 | Path consent record, CLI, proof, reload gate | about 380 | No start can spend a plain-label record |
| U2 | Virtual ids, clone reuse, owner approval | about 260 | It gives the agent no new call. It repairs owner approval on worktrees |
| U3 | Lineage to clone routing | about 280 | No live tool can make a clone-bound lineage yet |
| U4 | Staged assess and START, path check, tool arguments | about 390 | The full route exists when START becomes possible |

U1 to U3 can be installed together. Do not install U4 before U3: a START without U3 spends a review that cannot be completed.
All units need an owner commit (S17), a broker restart and, for U4, the V2 plugin deployment.

## 9. Workflow repository

- **Permissions.** No change. `global-config/opencode.json` already permits the chain, assess, status, capture and
  acknowledge tools for `gentle-orchestrator`. `host_review_start` stays `ask`: a consented start does not call the prompt.
- **Prompts.** Change `roles/tier-1.md` (start-of-day consent), `roles/tier-2.md` step 10, `roles/tier-5.md` step 3, and the same text in
  `global-config/prompts/gentle-orchestrator/{overlay,assembled}.md`. State the `--paths` command, the order Codex,
  acknowledgement, approval, and that the broker checks the paths. Remove the tree comparison for path consent.
- **Tests.** `tests/test_q108_daily_review_consent.py:71,79` pins the tree text. Update it.
- **Not in this change.** Without D30 evidence, `host_codex_review` refuses with `codex_review_test_evidence_missing`. Until
  D30 is corrected, Tier 2 dispatches Codex.

## 10. Limits

- If git fails while it makes a clone, the leaf stays and that attempt cannot be reviewed. The owner removes the leaf or
  rejects the stage. This is the present create-only rule.
- `host_review_validate` and `host_review_recover` stay without staged support.

## 11. Open questions for the owner

1. **Corrections.** After a blocking finding, only the owner can reject the stage (F12), so the work stops there. May the
   master return its own stage for rework? Recommended: yes, as a later unit U5 (about 250 lines). A new tool
   `host_stage_rework {chainID, stage, note}` would act only on an undecided READY stage whose native review requires a
   correction. It would write REJECTED for that attempt and let the rebuild start from a READY previous stage. Each new
   attempt spends one review. U1 to U4 do not depend on the answer.
2. **Duration.** The consent ends at 23:59:59 local time. Work on the next day needs a new record. Recommended: keep this rule.
