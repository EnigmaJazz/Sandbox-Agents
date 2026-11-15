# ODD Tasks — q102-p1-shared-clone-review

- **Feature:** `q102-p1-shared-clone-review`
- **Project:** `sandbox-integration`
- **Status:** **P1a committed by the owner (`7828c0a` round 1, `a3ba8c8` round 2) and assessed: both
  candidates are `medium` / `under_budget`, not consumed, `review_due: false` — no review started.**
  OPEN-1 is decided (review before apply, on a host-side shared clone). The profile 0.1.3 read grant is
  INSTALLED and live for the V2 process (owner, 2026-11-10). The D37 trial is consented by the owner
  (2026-11-10, answer 3, "Yes approve both") but is **owner-executed**. Q137 is resolved: `odd-apply` and `gentle-ai-worker` are `hidden:false` on the live V2 config. P1b is implemented and Gate 2 PASS, installed uncommitted for Codex SECURITY review and the owner commit; P1c stays gated on that commit.
- **Created:** 2026-11-10
- **Branch:** `feat/q102-p1-shared-clone-review` (off `master` 2f96020)
- **Parent:** `odd/tasks/staging-chains.md` (Q102; T1 P0 spike), `docs/staging/plan.md`
- **Source:** owner decision relayed in the 2026-11-10 Orca dispatch (OPEN-1); spike evidence in
  `workflow_optimisation` `odd/advice/b0-native-review-on-staged-refs.md`

## Native review boundary (recorded 2026-11-12)

**Last reviewed boundary before this record:** none. No P1 candidate had been assessed against a
boundary, so the two ranges below use the bases Tier 2 named, and both matched the tracker's own
commits.

| # | Candidate | `--base-ref` | risk | changed paths / lines | `candidate.consumed` | `review_due` | `review_due_reason` |
|---|---|---|---|---|---|---|---|
| 1 | `7828c0a` (round 1: module + guard + tests) | `5dbf49d` (tracker r6) | `medium` | 4 paths, 393 lines | `false` | `false` | `under_budget` |
| 2 | `a3ba8c8` (round 2: B1 fix) | `7828c0a` | `medium` | 2 paths, 81 lines | `false` | `false` | `under_budget` |

- Both assessments ran read-only through the reviewed host integration with `committedOnly` and the
  default `--agent opencode`. `reasons[0]` for candidate 1 is `executable_change` on
  `broker/src/gitguard.ts`; for candidate 2 it is `executable_change` on `broker/src/review-clone.ts`.
- **No `next_transition` exists in a `gentle-ai.review-assessment/v1` envelope** (observed: the key is
  absent from both responses). Only `review status --next-transition` emits one, and that was out of
  scope for this assess-only run. No START was run and no transition was executed.
- **Disposition:** a `medium` candidate is `under_budget` regardless of size, so the slice stays
  **pending** and the reviewed boundary is **not advanced**. Nothing is due; no consent request is
  warranted for either candidate.
- Because neither candidate is consumed and neither advanced the boundary, a later high-risk commit in
  the same slice would make the accumulated range review-due; that is the next decision point.

## Sequencing gate (Tier 2, 2026-11-11 — BLOCKING)

No P1b writer starts until **all** of these hold:

1. **P1a Codex re-check recorded.** Codex returned CHANGES REQUESTED on the first candidate; the fix
   round is installed, Gate 2 passed, and the owner has committed both rounds. The re-check outcome
   itself is not recorded in this tracker.
2. **P1a committed.** Done by the owner: `7828c0a` (round 1) and `a3ba8c8` (round 2).
3. **Q137 landed: the PM writer roster unhidden and deployed.** On the live V2 config `odd-apply`,
   `gentle-ai-worker` and `gentle-ai-worker-local` are `hidden:true`, so `pm-odd` can reach only the
   Planner, advisors, `explore` and the verifiers. Tier 2 owns the config fix, the owner deploys and
   restarts; **a broker restart alone does not fix it**.

## Decision recorded (OPEN-1)

Native review runs **before** apply. The candidate is a **host-side** `git clone --shared` of the
project with the stage commit checked out detached; `--base-ref` is the stage's baseline commit and
`--committed-only` is set. The after-apply fallback in `docs/staging/plan.md` is **not** selected.

`review assess` and `review status` are base-to-HEAD only, so the stage commit must be HEAD of the
repository the command runs in. A clone keeps review authority in its own git common directory, so
nothing is written into the host repository; a linked worktree would share the host's `.git`.

## State directory

**Chosen path:** `/home/james/.local/state/opencode-sandbox/review-clones`

- It is the broker's own state root (`BROKER_STATE_DIR`, default in `broker/src/config.ts:455-458`;
  `systemd-user/broker.env` sets no override).
- Outside every project and outside every sandbox grant except the new read entry.
- Per review: `<stateDir>/review-clones/<projectID>/<chainID>/stage-<n>.<attempt>`. A `projectID` may
  be a virtual `<rootID>~<project>~<name>`, so `~` is a legal path segment.
- Create-only, mode 0700, verified with `realpathSync`, and never inside a project.

## Profile grant — status

Installed and live (owner, 2026-11-10). The source is pinned at version 0.1.3 with the read entry at
`nono/profile/opencode-v2-secure.json:110`, and the V2-only divergence is pinned by
`broker/tests/v2-launch.test.ts:96,105-109`.

**Not verified here.** The installed copy at `~/.config/nono/profiles/opencode-v2-secure.json` is not
readable from this session (observed: `Permission denied (os error 13)`), so the installed bytes were
not compared with the repository source. The owner's install statement is the authority.

## P1a — final state of the unit

Two writer rounds, both committed by the owner.

- **Round 1 (`7828c0a`):** `broker/src/review-clone.ts` (new), `broker/src/gitguard.ts` (`clone` added
  to `GIT_EXECUTION_SUBCOMMANDS`), `broker/tests/review-clone.test.ts` (new),
  `broker/tests/host-git-guard-u2.test.ts`. 324 authored lines.
- **Round 2 (`a3ba8c8`):** the B1 fix — `broker/src/review-clone.ts` +14/−5 and
  `broker/tests/review-clone.test.ts` +61/−1. 81 authored lines.
- **B1 (real defect, went RED):** an existing clone root at 0755/0777 was accepted with no mode check,
  and the umask-masked creation mode was unverified. Now an existing root whose `(mode & 0o777) !==
  0o700` is refused **without `chmod`**, and the created mode is verified to be exactly `0o700`.
  `lstatSync` keeps symlink refusal distinct.
- **B2 (false finding):** JavaScript `$` without the `m` flag matches only at end of input, so a
  trailing `\n`/`\r` was already rejected. Two independent observations agree (the pre-change test run
  and Tier 2's node check). The strict end-of-input edit stays as clarity; no live defect was closed.
- **Codex confirmations kept:** `clone` in `GIT_EXECUTION_SUBCOMMANDS` narrows acceptance
  (`broker/src/gitguard.ts:125` with `:207-209`), no argv injection.
- **Non-blocking nits (not actioned):** a redundant ancestor re-walk at `review-clone.ts:114`, and
  umask-test cleanup fragility.

## P1b — ratified design (Tier 2, 2026-11-11)

- **D1:** "the broker forwards a legitimate projectDir; `cwd`, `clonePath` and `projectRoot` extras are
  rejected before any runtime call; only the broker-derived clone identity reaches assess". Added
  test: through the ordinary `host_review_assess` **and** `host_review_status` path (the real service
  op and an unconfigured runtime, not an op-recorder mock), a forged `projectDir` naming an existing
  materialised review-clone path is refused; positive control: the same clone is accepted through the
  internal clone-aware helper.
- **D2:** production trigger deferred to P1c; P1b is a tested internal composition with no
  `buildGateVerdictAutoOp` edit and no gate-behaviour change. An executed real-Git test must drive the
  helper through the materialiser into the real `reviewAssess`.
- **D3 (option B):** clone with the clone's parent as cwd; checkout and post-checks with the clone as
  cwd, so the existing guard inspects the real repository. No `git -C` wrapping; prove it through the
  production replacement-mode spawn with real Git; a guard incompatibility stops the unit; no
  `gitguard.ts` edits, no shell strings, no duplicate unchecked SHA parsing.

## P1d — the D37 trial (consented; owner-executed)

### What is established without host execution (observed)

1. **No host execution surface exists for an agent.** The host-operation inventory
   (`broker/src/role-policy.ts:165-188`) is entirely fixed-purpose tools; `host_test_run` runs only a
   broker-configured runner against a working tree.
2. **Sandbox workers cannot see the host.** `broker/src/msb.ts:332-333` "FS: worker project workdir
   only; host is NOT mounted (S11)"; `:347` "No host mounts".
3. **Direct reads of the state directory fail from this session.** `read` on `/home/james/.local` and
   on the granted `review-clones` subpath both returned `Permission denied (os error 13)`; this is
   **not** evidence that the grant is absent.
4. **The host review tools cannot be aimed at a clone.** `SddRuntimeExecutor.resolveProjectRoot`
   requires the exact approved project root and `host_review_assess` / `host_review_status` accept no
   path or cwd parameter. P1b removes this restriction for a broker-derived root.
5. **The in-process transport needs write, per documented evidence.** The V2 profile header
   (`nono/profile/opencode-v2-secure.json:5`) and `docs/upgrades/opencode-v2-install-checklist.md:23`
   record that the gentle-ai review transport writes a frozen-git temp dir inside `.git`, and that
   without that write every lens refuses with `binding_mismatch`.

### Conclusion (inferred, pending the empirical run)

Read-only is plausibly sufficient for `assess`, `status` and `start`, which run broker-side on the
host and wrote nothing into the clone in the B0 spike. Read-only is **not** sufficient for the lens
phase: the transport needs **write** inside the git directory it freezes, which is `<clone>/.git`.

### Owner runbook (Fish, one paste, after P1b lands)

```fish
set CLONE /home/james/.local/state/opencode-sandbox/review-clones/sandbox-integration/trial/stage-1.0
set STAGE  $(git -C /home/james/agent-sandbox-integration rev-parse refs/opencode-sandbox/chain/<chain>/stage/<n>)
set BASE   $(git -C /home/james/agent-sandbox-integration rev-parse <baseline>)
git clone --shared --no-checkout /home/james/agent-sandbox-integration $CLONE
git -C $CLONE checkout --detach $STAGE
gentle-ai review assess --cwd $CLONE --agent opencode --base-ref $BASE --committed-only --json
gentle-ai review status --cwd $CLONE --contract gentle-ai.review-integration/v2 --agent opencode --base-ref $BASE --committed-only --next-transition
# then follow the returned review.start command verbatim with consent, capture the lenses
# through the installed relay, acknowledge, and delete the clone
```

### Measurements to record

| Question | How |
|---|---|
| `risk`, `review_due`, `review_due_reason` on a real-sized stage | the `assess --json` output |
| where authority was written | `find $CLONE/.git -newer $CLONE/.git/HEAD -type f` before and after each step |
| whether anything lands outside the clone | the same `find` against the host repository's `.git` |
| whether the sandbox can read the clone | one `nono why --profile opencode-v2-secure` probe plus one sandbox read |
| whether the lens transport needed write | the lens run's result, plus the `find` delta during `start`/lens/acknowledge |
| whether acknowledgement burns cleanly | a second `status` after acknowledge: no replayable candidate |
| whether the host lineage listing is unaffected | `gentle-ai review status --cwd /home/james/agent-sandbox-integration` |
| residual authority after acknowledge | `find $CLONE -type f` vs. the recorded baseline, then delete the clone |

### Stop conditions

Any write into the host repository, authority left behind after acknowledgement, or a lens unable to
obtain its context. Record the evidence, do not retry, and return the decision to the owner.

## Tasks

| ID | Unit | Status | Evidence / blocker |
|---|---|---|---|
| P1a | R1: clone materialisation, `clone` guard decision, B1/B2 fix round | **committed by the owner; assessed, not due** | `7828c0a` + `a3ba8c8`; broker-unit 2061 pass / 9 skip / 2 fail (accepted baseline only); Gate 2 PASS; assess `medium` / `under_budget` for both ranges |
| P1b | R2: **composition and refusal proven; production trigger in P1c** | **implemented, Gate 2 PASS, installed UNCOMMITTED — awaiting owner commit** | r3 `f894a9c` Gate 1 PASS (gate `36e1b9e`); writer `6ab3bea2` + correction `97408ff` installed uncommitted; focused 219/0, full 2124/2/10 (only `v2-launch.test.ts:64` and `:94`), build clean; Gate 2 PASS (gate-log `a7b5023`); review-size-exception Single slice (`msg_fdf84391cfad`) |
| P1c | R3: **owns the production trigger**, the effect of an assessment failure on the gate, repeat-call behaviour under create-only (with cleanup and retention), the `stageApprove` reviewed-candidate binding, cleanup after acknowledge/apply/reject, newest-N retention, never removing an in-flight clone, and the threat-model update | blocked | gated on P1b |
| P1d | R4: the D37 trial | blocked: owner-executed | runbook above; no agent-side host execution exists |
| P1e | R5: `docs/staging/plan.md` OPEN-1 update and S79 unblock | blocked | gated on P1a-P1c landing |

## Allowed edit surfaces

- **P1a (done):** `broker/src/review-clone.ts`, `broker/src/gitguard.ts`,
  `broker/tests/review-clone.test.ts`, `broker/tests/host-git-guard-u2.test.ts`.
- **P1b:** the four above plus `broker/src/sdd-runtime.ts`, `broker/src/service.ts`,
  `broker/tests/sdd-runtime.test.ts`, `broker/tests/service-host-tools.test.ts`, and — only if the r2
  plan proves the reject-extras control must live there — `broker/src/sdd-service.ts`,
  `broker/src/validation.ts`.
- **P1c:** `broker/src/staging-chain.ts`, `broker/src/service.ts`, `broker/src/review-clone.ts`,
  their tests, and `docs/threat-model.md` (S17: the owner installs).

## Acceptance criteria (P1a) — observed

- Path builders accept only absolute state directories and allowlisted components; `..`, `.`, empty
  segments, leading/trailing `~`, `/`, wrong chain length, non-hex chain ids, and zero, negative or
  fractional numbers are refused.
- `buildSharedCloneArgv` returns exactly `["git","clone","--shared","--no-checkout","--",source,target]`
  with the `--` separator position pinned; `buildDetachCheckoutArgv` returns exactly
  `["git","checkout","--detach",sha]`.
- `ensureReviewCloneRoot` creates the root 0700, is create-only, refuses a regular file, refuses an
  existing root whose masked mode is not `0o700` (mode asserted unchanged), refuses a created root
  whose masked mode is not `0o700`, refuses a symlink root and a symlinked ancestor, and refuses a root
  inside a configured project root. No `chmod` exists in production code.
- Real-git test: a shared clone detaches at a commit reachable from no branch; HEAD equals the stage
  commit, the baseline resolves, the source gains no branch and no worktree, `objects/info/alternates`
  names the source object directory; a control without the checkout fails the same assertion.
- `"clone"` joins `GIT_EXECUTION_SUBCOMMANDS`, pinned by three guard tests.

## Constraints

- `nono/profile/**`, `scripts/**`, `systemd-user/**`, `opencode/plugins/**`,
  `opencode/config-fragments/**`, `tests/security/**`, `tests/acceptance/**` and
  `docs/threat-model.md` are S17: agents stage, the owner installs and commits. So is `broker/src/**`.
- Never edit or commit in the main checkout `~/agent-sandbox-integration`.
- No profile change beyond the installed read grant; a widening to read+write is a Tier 2 decision.
- One work-unit commit per task, about 400 authored lines at most.

## Log

- 2026-11-11: **Routing correction (Tier 2).** Substantial ODD units go to `pm-odd`; a direct `general`
  writer dispatch is only for tiny fixes. P1a round 1 predates the correction and is kept as evidence.
- 2026-11-11: P1a round 1 exported `refs/opencode-sandbox/result/ses_e3353ee84ffe53rFytbZcWA3T0`
  (`b26c91a`): 4 paths, 324 authored lines. Installed clean.
- 2026-11-11: `host_test_run runner=broker-unit` on that tree (`gitHead 69684eb`): 2052 pass, 9 skip,
  2 fail — `v2-launch.test.ts:64` and `:94`, both confirmed pre-existing by Tier 2 (`nono/` and that
  test are unchanged between `2f96020` and HEAD).
- 2026-11-11: the D37 trial assessed as **not executable from any agent surface**; owner-executed.
- 2026-11-11: **P1b Gate 1 = REFINE** (plan `odd/mini/q102-p1-p1b.md` r1, gate record `7830726`).
- 2026-11-11: **Tier 2 ratified D1/D2/D3** and added the blocking sequencing gate.
- 2026-11-11: **Codex P1a review = CHANGES REQUESTED** (`msg_5609281e0e9b`), P2 findings B1 and B2.
- 2026-11-11: **Sanctioned exception.** `pm-odd` had no writer because `odd-apply`,
  `gentle-ai-worker` and `gentle-ai-worker-local` are `hidden:true` on the live V2 config (the Planner
  had the same defect, fixed in Q105). Tier 2 authorized **one** direct `general` writer for B1/B2
  only. Not the default route: P1b/P1c still go through `pm-odd`, now tracked as **Q137**.
- 2026-11-11: P1a round 2 exported `refs/opencode-sandbox/result/ses_e3313cd93ffeL81oukj03prRbh`
  (`18b856d`): +14/−5 and +61/−1, 81 authored lines. The install first refused with "working tree
  diverged from baseline at" the two new files; the owner staged them and the same result installed.
- 2026-11-11: `host_test_run runner=broker-unit` on the fixed tree (`gitHead ac3d236`, digest
  `sha256:3913b028…`): **2061 pass, 9 skip, 2 fail** (only `v2-launch.test.ts:64` and `:94`), 2072
  tests / 112 files. Focused 39/0. Build clean.
- 2026-11-11: **P1a fix Gate 2 = PASS** (Planner `ses_e3302167affe8DmI04QOxluQX0`; advisor-security-post
  PASS, two non-blocking nits). Planner remarks about a second advisor and a "metadata commit
  `8f3ba02`" are unsupported: one advisor was dispatched and `host_test_run` reported `gitHead
  ac3d236` with no intervening commit.
- 2026-11-12: **Owner commits landed:** `7828c0a` (round 1) and `a3ba8c8` (round 2, B1 fix).
- 2026-11-12: **Read-only native assessment of both candidates** through the reviewed host
  integration, `committedOnly`, default `--agent opencode`, no START and no transition executed:
  - `7828c0a` with `--base-ref 5dbf49d`: `risk: medium`, `reasons: [{code: executable_change, path:
    broker/src/gitguard.ts}]`, `changed_paths: 4`, `changed_lines: 393`, `candidate: {kind:
    base-diff, base_ref: 5dbf49d, consumed: false}`, `review_due: false`,
    `review_due_reason: under_budget`.
  - `a3ba8c8` with `--base-ref 7828c0a`: `risk: medium`, `reasons: [{code: executable_change, path:
    broker/src/review-clone.ts}]`, `changed_paths: 2`, `changed_lines: 81`, `candidate: {kind:
    base-diff, base_ref: 7828c0a, consumed: false}`, `review_due: false`,
    `review_due_reason: under_budget`.
  - Neither envelope contains a `next_transition` key; that field belongs to `review status
    --next-transition`, which was out of scope for this assess-only run.

- 2026-11-13: **Tier 2 revised D3** (`docs/TODO.md` Q102 `2ead236`): clone cwd = the canonical approved source repository root so `assertRepositoryLocalConfigSafe` inspects the source repo; checkout and post-checks cwd = the clone; no `gitguard.ts` edit, no caller `-C`, no shell strings; D1/D2 and the six-file allowlist unchanged; plan r3 `f894a9c`, Gate 1 PASS gate `36e1b9e`.
- 2026-11-13: **Owner review-size-exception "Single slice"** (`msg_fdf84391cfad`) for round `6ab3bea2` (861 authored lines / 44,862 bytes). Post-code advice and the independent verifier found SEC-POST-1 leaf-after-clone, INT-POST-1 null attempt, INT-POST-2 core.editor differential, SEC-POST-2 truncation and spec B1/B2/B3/N1; the single correction `97408ff` (382 lines, 5 paths) reached focused 219/0, full 2124/2/10, build clean.
- 2026-11-13: **Gate 2 PASS** (planner `ses_e2bdb51e4ffeHosI8RUSlrvuuh`, gate-log `a7b5023`): installed files read; corrections resolve the post-code blockers; exception honoured; pre-commit assessment unassessable because the candidate is uncommitted S17 — a limitation, not clearance; no delivery or merge approval.

## Route and delegation evidence

- **Route decision:** `ROUTE: substantial feature | intent: authorized change | route:
  workflow-odd-secure | specialist: pm-odd | basis: WORKFLOW.md:146`.
- **P1a round 1:** `general` (pre-correction), result installed, owner-committed `7828c0a`.
- **P1a round 2:** `general` under the Tier 2 sanctioned exception, result installed, owner-committed
  `a3ba8c8`.
- **P1b planning:** `pm-odd` (session `ses_e333b15bbffelNgrwM6MnECmEH`): Planner reached, Gate 1
  REFINE, zero writer dispatches.
- **P1a fix Gate 2:** `pm-odd` (session `ses_e3316e49affe9u6mtjEMx4bamm`): Planner + advisor, no
  writer, no mutation.
- **Reviewability receipts:** round 1 = 324 lines / 15814 bytes; round 2 = 81 lines. Kept as two
  commits so each stays under the 400-line per-commit cap.

## Next step

1. Tier 2/owner: land **Q137** (unhide and deploy `odd-apply`/`gentle-ai-worker`), then P1b through
   `pm-odd` with a real writer.
2. P1b, then P1c, then the owner's D37 trial.
3. Native review: both P1a candidates stay `under_budget` in a pending slice; the next high-risk
   commit in this slice is the point where consent is requested.




## Revisions
- r1 2026-11-10T17:11:57Z gentle-orchestrator: Q102 OPEN-1: record the decided review-before-apply design, the approved state directory and profile grant, and the P1 shared-clone review plan
- r2 2026-11-11T22:11:32Z gentle-orchestrator: Record D37 trial feasibility evidence, split P1 into P1a-P1e, and start R1
- r3 2026-11-11T22:37:45Z gentle-orchestrator: Record P1a install and suite evidence, the coordinator routing correction, and hand P1b to pm-odd
- r4 2026-11-11T22:38:53Z gentle-orchestrator: Add the Log section recording the Tier 2 routing correction and P1a evidence
- r5 2026-11-11T23:19:17Z gentle-orchestrator: Record the Tier 2 D1/D2/D3 ratification, the blocking sequencing gate, and the ratified P1b/P1c scope split
- r6 2026-11-11T23:46:25Z gentle-orchestrator: Record Codex B1/B2, the Tier 2 sanctioned exception for the hidden PM writer roster, the fixed candidate evidence and Gate 2 PASS
- r7 2026-11-12T00:19:40Z gentle-orchestrator: Record both read-only assessments (medium/under_budget, not consumed, none due), the owner commits, and Q137 as P1b's blocker
- r8 2026-11-13T09:47:54Z planner: P1b Gate 2 PASS; record review-size-exception, revised D3 and evidence

## Gates
- P1b REFINE 2026-11-11T23:12:03Z planner ref=odd/mini/q102-p1-p1b.md@r1 :: Before a writer, ratify D1: broker projectDir is forwarded, while unknown path extras are rejected, not ignored; use honest layered proof. Resolve D2: choose a production stage trigger and repeat-call semantics, or explicitly accept helper-only P1b with hookup deferred to P1c. Resolve D3: sanction checkout cwd/argv composition and prove existing Git-guard compatibility. Apply r1's per-operation clone allowance, replacement-environment spawning and create-only postcondition tests. Preserve the six-file scope, P1a dirty changes and owner-only source commit.
- P1a PASS 2026-11-11T23:44:51Z planner ref=Gate 2 recheck q102-p1-p1a-fix: installed files read; RAW security-post PASS; spec-post ses_e3300eb89ffeQUTZ1hDtgnTNI2 no blockers; relayed focused 39/0, full 2061/9/2 baseline failures, build OK.
- P1b ESCALATE 2026-11-13T07:07:45Z planner ref=odd/mini/q102-p1-p1b.md@r2: static D3 clone-parent/production gitguard conflict; owner disposition required; raw security/integration/spec pre-advice read; no writer or executed compatibility claim
- P1b PASS 2026-11-13T07:53:45Z planner ref=Gate1 technical: odd/mini/q102-p1-p1b.md@r3 f894a9c; RAW security/integration/spec-pre read; revised D3 resolves static conflict; budget/anchor/executable preflight required; execution unverified
- P1b PASS 2026-11-13T09:39:41Z planner ref=Gate2 technical: 6ab3bea2+97408ffa read; blockers resolved; RAW spec-post read; relayed 219/0,buildOK,v2 baseline pair; precommit unassessable=limitation; owner size exception.
- P1b-split REFINE 2026-11-13T11:53:30Z planner ref=Planning-only: tracker r8 lines 216–223,266–268; review-clone.test.ts:1–23,184–517,719–733; review-clone.ts:145–423; draft hunk counts relayed. :: Keep A→B→C→D and retain A≈531; reject the foundation peel because it cuts the contiguous production insertion and still exceeds 400. Authorize selection of unchanged lines within shared test/import hunks: the reported 335-line insertion spans both A and C, so whole-hunk-only selection cannot implement this split. Confirm A's size-exception coverage and exact per-slice line/byte receipts. Include assertReviewCloneGitAvailable in A and production-adapter describe lines 719–733 in D. Require isolated prefix verification; B-alone remains unexecuted.
- P1c-A REFINE 2026-11-14T13:50:37Z planner ref=RAW sec/int/spec-pre; tracker r8 Gates; service.ts 7309-7358,7564-7627; staging-chain.ts 67-82,606-615,685-686; validation.ts 1280; review-clone.test.ts 757-760,780-800 :: REFINE: r2 must pin (1) tier/review_due map (reuse assessmentTier; review_due:false->passive; ignore candidate_commits); (2) reviewed candidate = broker-derived pinned result via existing `result` key, NO new payload key (validation.ts out of scope), absent/wrong via assessor reviewed-commit binding; (3) ALL APPROVED carry tier+reviewedCandidate incl passive, (e) universal + legacy/fixture handling; (4) cleanup ONLY on post-materialise assessment failure, keep P1b leaf-kept invariant, fix create-only ownership flag as A/B interface; (5) assessor timeout; (6) runtimeBinary/spawn source.
- P1c-A REFINE 2026-11-14T14:15:10Z planner ref=tracker:312; RAW 4 pre-advisors; service.ts:7309,7564,182; sdd-runtime.ts:784,607; staging-chain.ts:593,606; review-guidance.ts:26; server.ts:492; tracker:140,169,185 :: R2-7 = NEEDS_INPUT (4 RAW pre-advisors): status envelope lacks any result-bound completed-review signal; D37 unrun; collides with single-shot approve + create-only re-clone. r3: keep fail-closed refusal only, owner decides. NEW pins: R2-1 map (assessmentTier reads json.tier, not review_due); assessor-injection seam (else ~15 tests break); baseline measured 2 fails+10 skip, not assumed 5; A est 450-720 > 400 cap - trim by dropping R2-7 or chain A1/A2; R2-6 delete input seams; legacy no backfill; missing REDs. No dispute: 6 prior adopted.
- P1c-A PASS 2026-11-14T14:59:16Z planner ref=RAW 4 pre-advisors adjudicated; N1-N6/R2-1..8 adopted; tracker:312-313; service.ts:7309,7564; server.ts:492; universal refusal, 5 surfaces, REDs pinned, A<=400 forecast
- P1c-A REFINE 2026-11-14T16:15:54Z planner ref=gate1 32231b4b; RAW advisor-spec-post ses_e252c8978ffe2lxqdMhZam0OI7; owner F1/F2/F3; HEAD 32231b4b 7 paths; host_test_run 2200/2188/9/3, 2 visible v2-launch:64/:94 :: REFINE Gate2 technical. F1/SP-1/2/3 BLOCK: service.ts:7314 assessmentTier tier??assessment.tier??risk; pin risk->tier (high->high,medium->medium,low->passive iff review_due:false else high,unknown->high); review_due:false->passive ONLY if neither tier nor risk; staging-chain.ts:647 reject invalid explicit risk; RED tests. F2/SP-4 BLOCK: review-clone.test.ts:623 chmodSync(unsafe,0o755) after mkdir; log process.umask(). F3/SP-5 split }if + typed SpawnResult. SP-6..9 verify/record. From installed base 32231b4b; 7 paths; threat-model B.
- P1c-A PASS 2026-11-14T16:50:17Z planner ref=Gate2-rerun; base 3b69d4f; corr 55c0eac7; F1/F2/F3+SP1-9 CLOSED; SP7=B follow-up; host 2206/2195/9/2 delta=0; 7 paths; 396+60
- P1c-A-fix REFINE 2026-11-14T17:20:16Z planner ref=plan=Gate1-r1 q102-p1c-a-fix-round (writer brief); RAW spec-pre/security-pre/testing-pre; tracker:312-316; staging-chain.ts:631-672; service.ts:7585-7667; decisions.test.ts:475-582 :: R2 pins: (1) F2 gate retry = stageReviewAssess WRAPPER -> real reviewStageAtClone(...,{reviewSpawn}); 2 tests (review-clone.test.ts, decisions.test.ts); drop 'NOT seam' ban. (2) service-host-tools.test.ts:1659 {risk:'medium'} add review_due:false (breaks 2 tests). (3) SddRuntimeExecutor ctor inside try or P1c-B leak item. (4) gate catch rethrow StateError (real-path STAGE_REVIEW_DUE). (5) pure validator, no expectedResult, mismatch :655, tier/risk before review_due===true. (6) fixture option B. (7) measure full baseline, name 5 fails. (8) timeout decision+reason.
- P1c-A-fix PASS 2026-11-14T17:28:36Z planner ref=plan=r2 (writer brief); R2-1..11 adopted verbatim; RAW spec/security/testing-pre + fresh spec-pre on r2, 5 gaps adjudicated; tracker:312-316; gate-log ba06aa31
- P1c-A-fix PASS 2026-11-14T19:09:38Z planner ref=Gate2 r2 abcd09f1; RAW spec-post ses_e249dab7cffemwxFPHL0MhacTQ; SP-POST-1 adjudicated non-blocker; aft_inspect 5/5 FRESH; 252/3->256/0, 2210 delta0; buildOK; 188/31; precommit unassessable
- R3-001 PASS 2026-11-14T21:47:09Z planner ref=odd/mini/q102-p1-c3001-correction.md@r2 (209cfdce); RAW spec-pre SATISFIES_SPEC; RAW sec-pre NO_SECURITY_BLOCKERS; 2 evidence gaps closed by read
- R3-001 PASS 2026-11-14T22:29:35Z planner ref=odd/mini/q102-p1-c3001-correction.md@r2; RAW spec-post ses_e23d5165effeyMwCwF4h4XLXzP WITH_CONCERNS adjudicated non-blocking; writer relay; diff bytes unobserved
- R3-001 PASS 2026-11-15T06:43:16Z planner ref=plan odd/mini/q102-p1-c3001-correction.md@r4 commit 630860417290db55; RAW spec-pre SATISFIES_SPEC ses_e22118c18ffepbp978tdvKe3wX; RAW sec-pre NO_SECURITY_BLOCKERS ses_e22118c19ffef5M3gcjwQkMNzu
- R3-001 PASS 2026-11-15T09:11:50Z planner ref=plan r4 63086041; frozen result fa4e24d relay-only (S17 uninstalled); RAW spec-post ses_e2187b0cffe WITH_CONCERNS non-blocking; RAW sec-post ses_e2187b0d1ffe WITH_CONCERNS non-blocking
- Q102-C3 PASS 2026-11-15T11:27:18Z planner ref=plan odd/mini/q102-c3-symlink-refusal.md@r2 commit 4ac72fbc; RAW spec-pre SATISFIES_SPEC_WITH_EDGES ses_e2115ce87ffdxJqMNerZWe11Fy; RAW sec-pre NO_SECURITY_BLOCKERS ses_e2115ce87ffefJpDLDcGrYGaKr
- Q102-C3 PASS 2026-11-15T12:10:01Z planner ref=Gate2 PASS initial candidate; RAW spec-post ses_e20e9027fffeWPR9TXiaZvbDvf WITH_CONCERNS non-blocking; result ses_e21091ad5ffeniAD8emvYW0JuC UNINSTALLED; 274L 5files; byte-checks at install
