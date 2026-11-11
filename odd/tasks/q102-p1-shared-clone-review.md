# ODD Tasks — q102-p1-shared-clone-review

- **Feature:** `q102-p1-shared-clone-review`
- **Project:** `sandbox-integration`
- **Status:** **P1a (R1) fix round installed; Gate 2 PASS; awaiting Codex re-check and the owner commit.**
  OPEN-1 is decided (review before apply, on a host-side shared clone). The profile 0.1.3 read grant is
  INSTALLED and live for the V2 process (owner, 2026-11-10). The D37 trial is consented by the owner
  (2026-11-10, answer 3, "Yes approve both") but is **owner-executed**: no agent surface has host
  execution (evidence in "P1d"). P1b/P1c remain routed through `pm-odd` and stay blocked until the PM
  writer roster is unhidden and deployed **and** P1a is committed.
- **Created:** 2026-11-10
- **Branch:** `feat/q102-p1-shared-clone-review` (off `master` 2f96020)
- **Parent:** `odd/tasks/staging-chains.md` (Q102; T1 P0 spike), `docs/staging/plan.md`
- **Source:** owner decision relayed in the 2026-11-10 Orca dispatch (OPEN-1); spike evidence in
  `workflow_optimisation` `odd/advice/b0-native-review-on-staged-refs.md`

## Sequencing gate (Tier 2, 2026-11-11 — BLOCKING)

No P1b writer starts until **all** of these hold:

1. **P1a has a Codex PASS on the fix round.** Codex returned CHANGES REQUESTED on the first candidate;
   the fix round is installed and Gate 2 has passed, so only Codex's re-check is outstanding.
2. **The owner has committed the four P1a paths** (staged `broker/src/review-clone.ts` and
   `broker/tests/review-clone.test.ts` are already in the index; the installed fix bytes must be
   re-staged before committing).
3. **The PM writer roster is unhidden and deployed.** On the live V2 config `odd-apply`,
   `gentle-ai-worker` and `gentle-ai-worker-local` are `hidden:true`, so they cannot be dispatched by
   name; `pm-odd` can reach only the Planner, advisors, `explore` and the verifiers. Tier 2 owns the
   config fix, the owner deploys and restarts; **a broker restart alone does not fix it**.

Allowed while the gate is closed: the Planner and PM finish the P1b plan revision r2 against the
ratified decisions.

## Decision recorded (OPEN-1)

Native review runs **before** apply. The candidate is a **host-side** `git clone --shared` of the
project with the stage commit checked out detached; `--base-ref` is the stage's baseline commit and
`--committed-only` is set. The after-apply fallback in `docs/staging/plan.md` is **not** selected.

`review assess` and `review status` are base-to-HEAD only, so the stage commit must be HEAD of the
repository the command runs in. A clone keeps review authority in its own git common directory, so
nothing is written into the host repository; a linked worktree would share the host's `.git`. The
clone is disposable and holds no worktree inside the project.

## State directory

**Chosen path:** `/home/james/.local/state/opencode-sandbox/review-clones`

- It is the broker's own state root (`BROKER_STATE_DIR`, default in `broker/src/config.ts:455-458`;
  `systemd-user/broker.env` sets no override).
- Outside every project and outside every sandbox grant except the new read entry.
- Per review: `<stateDir>/review-clones/<projectID>/<chainID>/stage-<n>.<attempt>`. A `projectID` may
  be a virtual `<rootID>~<project>~<name>`, so `~` is a legal path segment.
- Create-only, mode 0700, verified with `realpathSync`, and never inside a project.

## Profile grant — status

Installed and live (owner, 2026-11-10). The source is pinned in this repository at version 0.1.3 with
the read entry at `nono/profile/opencode-v2-secure.json:110`, and the V2-only divergence is pinned by
`broker/tests/v2-launch.test.ts:96,105-109` (the path must stay in `filesystem.read` and must never
appear in the writable list).

**Not verified here.** The installed copy at `~/.config/nono/profiles/opencode-v2-secure.json` is not
readable from this session (observed: `Permission denied (os error 13)`), so the installed bytes were
not compared with the repository source. The owner's install statement is the authority for liveness.

## P1a — final state of the unit

Two writers, two rounds. Round 1 (`b26c91a`, the original module, guard decision and tests) installed
clean. Codex review then returned **CHANGES REQUESTED** with B1 and B2; round 2 (`18b856d`, the fix
round) is installed and Gate 2 passed.

- **B1 (real defect, went RED):** an existing clone root at 0755/0777 was accepted with no mode check,
  and `mkdirSync(root, { mode: 0o700 })` was never verified against the umask. Now an existing root
  whose `(mode & 0o777) !== 0o700` is refused **without `chmod`**, and the created mode is verified to
  be exactly `0o700` and refused otherwise. `lstatSync` keeps symlink refusal distinct. RED observed:
  3 failures (0755 existing, 0777 existing, umask-0777-created).
- **B2 (false finding, do not record as a fixed vulnerability):** JavaScript `$` without the `m` flag
  matches only at end of input, so a `projectID`, `chainID` or 40-hex SHA with a trailing `\n`/`\r`
  was already rejected. Two independent observations agree: the writer saw the new trailing-terminator
  tests pass **before** the regex change, and Tier 2 reproduced it with node. The strict end-of-input
  (`(?![\s\S])`) edit and its tests stay as clarity; no live defect was closed. One post-code advisor
  asserted the opposite; that note is recorded as unsupported, because the empirical pre-change run is
  decisive and neither Tier 2 nor the writer could reproduce it.
- **Codex confirmations kept:** `clone` in `GIT_EXECUTION_SUBCOMMANDS` narrows acceptance
  (`broker/src/gitguard.ts:125` with `:207-209`), and no argv injection was found.
- **Non-blocking nits from the post-code advisor** (not actioned in this unit): a redundant ancestor
  re-walk at `review-clone.ts:114`, and umask-test cleanup fragility.

## P1b — ratified design (Tier 2, 2026-11-11)

- **D1 (ratified as proposed, plus one test).** The requirement is: "the broker forwards a legitimate
  projectDir; `cwd`, `clonePath` and `projectRoot` extras are rejected before any runtime call; only
  the broker-derived clone identity reaches assess". It no longer says the field is *ignored*.
  **Added test:** through the ordinary `host_review_assess` **and** `host_review_status` path (the
  real service op and an unconfigured runtime, not an op-recorder mock), a forged `projectDir` naming
  an existing materialised review-clone path is refused; positive control: the same clone is accepted
  through the internal clone-aware helper.
- **D2 (production trigger deferred to P1c).** P1b delivers a tested internal composition only: no
  `buildGateVerdictAutoOp` edit, no gate-behaviour change, no claim that P1b wires a call site.
  Conditions: an executed real-Git test drives the helper through the materialiser into the real
  `reviewAssess`; P1c owns the trigger, the effect of an assessment failure, repeat-call behaviour
  under create-only, cleanup and retention; the P1b row reads "composition and refusal proven;
  production trigger in P1c".
- **D3 (option B).** Clone with the clone's parent as cwd; run the checkout and the post-condition
  checks with the clone as cwd, so the existing guard inspects the real repository. No `git -C`
  wrapping. Prove it through the production replacement-mode spawn with real Git; a guard
  incompatibility stops the unit; no `gitguard.ts` edits, no shell strings, no duplicate unchecked SHA
  parsing.

## P1d — the D37 trial (consented; owner-executed)

### What is established without host execution (observed)

1. **No host execution surface exists for an agent.** The broker's host-operation inventory
   (`broker/src/role-policy.ts:165-188`) is entirely fixed-purpose tools; there is no exec/shell
   operation, and `host_test_run` runs only a broker-configured runner against a working tree.
2. **Sandbox workers cannot see the host.** `broker/src/msb.ts:332-333` states "FS: worker project
   workdir only; host is NOT mounted (S11)"; `:347` states "No secrets, no OAuth, no host mounts".
3. **Direct reads of the state directory fail from this session.** `read` on `/home/james/.local` and
   on `/home/james/.local/state/opencode-sandbox/review-clones` both returned
   `Permission denied (os error 13)`. Inferred, not proved: this process's filesystem view does not
   include the host `~/.local` tree; the probe is **not** evidence that the grant is absent.
4. **The host review tools cannot be aimed at a clone.** `SddRuntimeExecutor.resolveProjectRoot`
   requires the exact approved project root, and `host_review_assess` / `host_review_status` accept no
   path or cwd parameter. P1b is the unit that removes this restriction for a broker-derived root.
5. **The in-process transport needs write, per documented evidence.** The V2 profile header
   (`nono/profile/opencode-v2-secure.json:5`) and `docs/upgrades/opencode-v2-install-checklist.md:23`
   record that the gentle-ai review transport writes a frozen-git temp dir inside `.git`, and that
   without that write every lens refuses with `binding_mismatch`.

### Conclusion (inferred, pending the empirical run)

Read-only is plausibly sufficient for `assess`, `status` and `start`, which run broker-side on the
host and wrote nothing into the clone in the B0 spike. Read-only is **not** sufficient for the lens
phase: the transport needs **write** inside the git directory of the repository whose candidate it
freezes, which for this design is `<clone>/.git`. The trial must confirm the exact write path, then
the owner decides whether the grant widens to read+write on `review-clones` (a Tier 2 decision).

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
| P1a | R1: `broker/src/review-clone.ts` — state-dir root, allowlisted component path, `buildSharedCloneArgv`, `buildDetachCheckoutArgv`, create-only 0700 root with no symlinked ancestor, the `clone` guard decision, and the B1/B2 fix round | **fix installed; Gate 2 PASS; awaiting Codex re-check + owner commit** | round 1 `b26c91a`, round 2 `18b856d`; `broker-unit` on the installed tree: 2061 pass, 9 skip, 2 fail (only the accepted baseline) |
| P1b | R2: **composition and refusal proven; production trigger in P1c** | blocked | sequencing gate items 2 and 3 |
| P1c | R3: **owns the production trigger**, the effect of an assessment failure on the gate, repeat-call behaviour under create-only (with cleanup and retention), the `stageApprove` reviewed-candidate binding, cleanup after acknowledge/apply/reject, newest-N retention, never removing an in-flight clone, and the threat-model update | blocked | gated on P1b |
| P1d | R4: the D37 trial | blocked: owner-executed | runbook above; no agent-side host execution exists |
| P1e | R5: `docs/staging/plan.md` OPEN-1 update and S79 unblock | blocked | gated on P1a-P1c landing |

## Allowed edit surfaces

- **P1a:** `broker/src/review-clone.ts`, `broker/src/gitguard.ts`,
  `broker/tests/review-clone.test.ts`, `broker/tests/host-git-guard-u2.test.ts`.
- **P1b:** the four above plus `broker/src/sdd-runtime.ts`, `broker/src/service.ts`,
  `broker/tests/sdd-runtime.test.ts`, `broker/tests/service-host-tools.test.ts`, and — only if the r2
  plan proves the reject-extras control must live there — `broker/src/sdd-service.ts`,
  `broker/src/validation.ts`.
- **P1c:** `broker/src/staging-chain.ts`, `broker/src/service.ts`, `broker/src/review-clone.ts`,
  their tests, and `docs/threat-model.md` (S17: the owner installs).

## Acceptance criteria (P1a) — observed

- `reviewCloneRoot` accepts an absolute state directory and returns `<stateDir>/review-clones`; refuses
  `""`, a relative path, a `..` segment and a control character.
- `reviewClonePathFor` composes `<root>/<projectID>/<chainID>/stage-<n>.<attempt>` for a plain and a
  virtual (`a~b~c`) project id, and refuses 12 named invalid classes.
- `buildSharedCloneArgv({source,target})` returns exactly
  `["git","clone","--shared","--no-checkout","--",source,target]`; the `--` separator position is
  pinned by a test; a relative source and a control character are refused.
- `buildDetachCheckoutArgv(sha)` returns exactly `["git","checkout","--detach",sha]` and refuses a
  short, uppercase and 41-character id.
- `ensureReviewCloneRoot` creates the root 0700, is create-only on a second call, refuses a regular
  file at the path, refuses an existing root whose masked mode is not `0o700` (mode asserted unchanged
  after the refusal), refuses a created root whose masked mode is not `0o700`, refuses a symlink root
  and a symlinked ancestor, and refuses a root inside a configured project root. No `chmod` exists in
  production code.
- Real-git test: a shared clone of a fixture detaches at a commit reachable from no branch; HEAD
  equals the stage commit, the baseline resolves, the source gains no branch and no worktree, and
  `objects/info/alternates` names the source object directory. Control: a clone without the checkout
  has HEAD at `main`'s commit, so the same assertion fails.
- The guard decision is settled: `"clone"` joins `GIT_EXECUTION_SUBCOMMANDS` with a comment, pinned by
  three tests in `broker/tests/host-git-guard-u2.test.ts`.

## Constraints

- `nono/profile/**`, `scripts/**`, `systemd-user/**`, `opencode/plugins/**`,
  `opencode/config-fragments/**`, `tests/security/**`, `tests/acceptance/**` and
  `docs/threat-model.md` are S17: agents stage, the owner installs and commits.
- `broker/src/**` is also S17: `sandbox_apply` refuses it, `host_sandbox_result_install` installs it,
  and `host_git_commit` refuses to commit it. The owner commits those bytes.
- Never edit or commit in the main checkout `~/agent-sandbox-integration`.
- No profile change beyond the installed read grant; a widening to read+write is a Tier 2 decision.
- One work-unit commit per task, about 400 authored lines at most, tests and docs in the same unit.

## Log

- 2026-11-11: **Routing correction (coordinator, Tier 2).** `WORKFLOW.md:146` requires substantial ODD
  units to go to `pm-odd`; a direct `general` writer dispatch is only for tiny fixes. P1a's first
  writer predates the correction and is kept as evidence; P1b onward is routed through `pm-odd`.
- 2026-11-11: P1a round 1 (`general`, superseded route) exported
  `refs/opencode-sandbox/result/ses_e3353ee84ffe53rFytbZcWA3T0` (`b26c91a`): 4 paths, 324 authored
  lines, 15814 patch bytes. Installed clean.
- 2026-11-11: independent `host_test_run runner=broker-unit` on that tree (`gitHead 69684eb`): 2052
  pass, 9 skip, 2 fail. Both failures are the accepted baseline: `v2-launch.test.ts:64` (the V2
  profile's pre-existing `worktrees/*/*/.git` write grant) and `:94` (`platform.claude.com`). Tier 2
  confirmed both predate P1: `nono/` and that test are unchanged between `2f96020` and HEAD.
- 2026-11-11: P1a's guard decision settled in code: `clone` joins `GIT_EXECUTION_SUBCOMMANDS`.
- 2026-11-11: the D37 trial was assessed as **not executable from any agent surface**; owner-executed
  with the runbook above; source-level determination: the lens phase needs write inside the clone's
  git directory.
- 2026-11-11: **P1b Gate 1 = REFINE** (plan `odd/mini/q102-p1-p1b.md` r1, gate record commit
  `7830726`), three blocking decisions. No writer dispatched.
- 2026-11-11: **Tier 2 ratified D1/D2/D3** (D1 with the forged-`projectDir` refusal test, D2 defers the
  production trigger to P1c, D3 selects option B) and added the blocking sequencing gate.
- 2026-11-11: **Codex P1a review = CHANGES REQUESTED** (`msg_5609281e0e9b`), two P2 findings B1 and
  B2; Codex confirmed `clone` narrows acceptance and found no argv injection.
- 2026-11-11: **Sanctioned exception (Tier 2).** `pm-odd` returned BLOCKED on the fix round because its
  dispatch surface exposes no writer: `odd-apply`, `gentle-ai-worker` and `gentle-ai-worker-local` are
  `hidden:true` on the live V2 config, so they cannot be dispatched by name (the Planner had the same
  defect, fixed in Q105); `general` is policy-forbidden for PM dispatch. Tier 2 therefore authorized
  **one** direct `general` writer dispatch for B1 and B2 only, on the same P1a paths. This is an
  exception caused by the hidden PM writer roster, **not the default route**: P1b and P1c still go
  through `pm-odd` with a real writer, and stay blocked until the roster is unhidden, deployed and the
  broker restarted (a broker restart alone does not fix it).
- 2026-11-11: P1a round 2 exported `refs/opencode-sandbox/result/ses_e3313cd93ffeL81oukj03prRbh`
  (`18b856d`): `broker/src/review-clone.ts` +14/−5 and `broker/tests/review-clone.test.ts` +61/−1, 81
  authored lines, no generated or binary paths. The install first refused with "working tree diverged
  from baseline at" the two new files (they were untracked on the host); the owner staged the two
  paths (staging only) and the same result then installed clean.
- 2026-11-11: independent `host_test_run runner=broker-unit` on the fixed tree (`gitHead ac3d236`,
  dirty = the four P1a paths, digest `sha256:3913b02811dbc123be67351ee8375f65178a7494bfd50dd42895f8c4df10bb78`):
  **2061 pass, 9 skip, 2 fail**, 9483 expect calls, 2072 tests across 112 files, 92.6 s. The only
  failures are `v2-launch.test.ts:64` and `:94`; the writer's sandbox full-suite run additionally saw
  two `EACCES /nonexistent` failures that appear only in the sandbox and are not present on the host.
  Focused run: 39 pass / 0 fail. Build clean.
- 2026-11-11: **P1a fix Gate 2 = PASS** (Planner `ses_e3302167affe8DmI04QOxluQX0`, post-code advisor
  `advisor-security-post` `ses_e3303f56effelFb6HU1dYeG64l` PASS with two non-blocking nits). Planner
  remarks about a second advisor and a "metadata commit `8f3ba02`" are unsupported: this unit
  dispatched one advisor, and `host_test_run` reported `gitHead ac3d236` with no intervening commit.

## Route and delegation evidence

- **Route decision:** `ROUTE: substantial feature | intent: authorized change | route:
  workflow-odd-secure | specialist: pm-odd | basis: WORKFLOW.md:146`.
- **P1a round 1:** `general` (pre-correction). Result `b26c91a`, installed.
- **P1a round 2:** `general` under the Tier 2 sanctioned exception. Result `18b856d`, installed.
- **P1b planning:** `pm-odd` (session `ses_e333b15bbffelNgrwM6MnECmEH`): Planner reached, Gate 1
  REFINE, zero writer dispatches, zero mutations.
- **P1a fix Gate 2:** `pm-odd` (session `ses_e3316e49affe9u6mtjEMx4bamm`): Planner + advisor, no
  writer, no mutation, no tick.
- **Reviewability receipts:** round 1 = 324 lines / 15814 bytes; round 2 = 81 lines. Cumulative
  authored for P1a = 405 lines across two commits' worth of work, so round 1 and round 2 must land as
  **two separate commits** to stay under the 400-line per-commit cap.

## Next step

1. Codex re-checks the installed fix round (B1 real, B2 false).
2. The owner re-stages and commits the four P1a paths as **two** commits (module+guard, then the fix
   round) to respect the per-commit cap.
3. Tier 2/owner unhide and deploy the PM writers so `pm-odd` can dispatch `odd-apply`.
4. Then P1b through `pm-odd`, then the owner's D37 trial.


## Revisions
- r1 2026-11-10T17:11:57Z gentle-orchestrator: Q102 OPEN-1: record the decided review-before-apply design, the approved state directory and profile grant, and the P1 shared-clone review plan
- r2 2026-11-11T22:11:32Z gentle-orchestrator: Record D37 trial feasibility evidence, split P1 into P1a-P1e, and start R1
- r3 2026-11-11T22:37:45Z gentle-orchestrator: Record P1a install and suite evidence, the coordinator routing correction, and hand P1b to pm-odd
- r4 2026-11-11T22:38:53Z gentle-orchestrator: Add the Log section recording the Tier 2 routing correction and P1a evidence
- r5 2026-11-11T23:19:17Z gentle-orchestrator: Record the Tier 2 D1/D2/D3 ratification, the blocking sequencing gate, and the ratified P1b/P1c scope split
- r6 2026-11-11T23:46:25Z gentle-orchestrator: Record Codex B1/B2, the Tier 2 sanctioned exception for the hidden PM writer roster, the fixed candidate evidence and Gate 2 PASS

## Gates
- P1b REFINE 2026-11-11T23:12:03Z planner ref=odd/mini/q102-p1-p1b.md@r1 :: Before a writer, ratify D1: broker projectDir is forwarded, while unknown path extras are rejected, not ignored; use honest layered proof. Resolve D2: choose a production stage trigger and repeat-call semantics, or explicitly accept helper-only P1b with hookup deferred to P1c. Resolve D3: sanction checkout cwd/argv composition and prove existing Git-guard compatibility. Apply r1's per-operation clone allowance, replacement-environment spawning and create-only postcondition tests. Preserve the six-file scope, P1a dirty changes and owner-only source commit.
- P1a PASS 2026-11-11T23:44:51Z planner ref=Gate 2 recheck q102-p1-p1a-fix: installed files read; RAW security-post PASS; spec-post ses_e3300eb89ffeQUTZ1hDtgnTNI2 no blockers; relayed focused 39/0, full 2061/9/2 baseline failures, build OK.
