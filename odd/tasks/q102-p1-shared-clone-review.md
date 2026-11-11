# ODD Tasks — q102-p1-shared-clone-review

- **Feature:** `q102-p1-shared-clone-review`
- **Project:** `sandbox-integration`
- **Status:** **P1a (R1, clone materialisation) installed and verified; owner commit pending.** OPEN-1 is
  decided (review before apply, on a host-side shared clone). The profile 0.1.3 read grant is INSTALLED
  and live for the V2 process (owner, 2026-11-10). The D37 trial is consented by the owner (2026-11-10,
  answer 3, "Yes approve both") but is **owner-executed**: no agent surface has host execution
  (evidence in "P1d"). Routing was corrected by the coordinator on 2026-11-11 after P1a: substantial
  ODD units go to `pm-odd`, never to a direct `general` dispatch (see "## Log").
- **Created:** 2026-11-10
- **Branch:** `feat/q102-p1-shared-clone-review` (off `master` 2f96020)
- **Parent:** `odd/tasks/staging-chains.md` (Q102; T1 P0 spike), `docs/staging/plan.md`
- **Source:** owner decision relayed in the 2026-11-10 Orca dispatch (OPEN-1); spike evidence in
  `workflow_optimisation` `odd/advice/b0-native-review-on-staged-refs.md`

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

## P1d — the D37 trial (consented; owner-executed)

### What is established without host execution (observed)

1. **No host execution surface exists for an agent.** The broker's host-operation inventory
   (`broker/src/role-policy.ts:165-188`) is entirely fixed-purpose tools: review, git, plan, stage,
   sandbox-result, orca-report. There is no exec/shell/command operation, and `host_test_run` runs
   only a broker-configured runner against a working tree.
2. **Sandbox workers cannot see the host.** `broker/src/msb.ts:332-333` states "FS: worker project
   workdir only; host is NOT mounted (S11)"; `:347` states "No secrets, no OAuth, no host mounts, no
   devices (S8/S9/S11)". A worker therefore cannot create or read a clone in the state directory.
3. **Direct reads of the state directory fail from this session.** `read` on `/home/james/.local` and
   on `/home/james/.local/state/opencode-sandbox/review-clones` both returned
   `Permission denied (os error 13)`. Inferred, not proved: the V2 process's filesystem view does not
   include the host `~/.local` tree, or its effective UID differs from the owner's; either way the
   read grant could not be exercised from here and this probe is **not** evidence that the grant is
   absent.
4. **The host review tools cannot be aimed at a clone.** `SddRuntimeExecutor.resolveProjectRoot`
   (`broker/src/sdd-runtime.ts:573-589`) requires the exact approved project root, and
   `host_review_assess` / `host_review_status` accept no path or cwd parameter. `buildReviewAssessArgv`
   and `buildReviewStatusArgv` (`broker/src/sdd-runtime.ts:312,368`) take `projectRoot` from that
   resolver only. P1b is the unit that removes this restriction for a broker-derived clone path.
5. **The in-process transport needs write, per documented evidence.** The V2 profile header
   (`nono/profile/opencode-v2-secure.json:5`) and `docs/upgrades/opencode-v2-install-checklist.md:23`
   record that the gentle-ai review transport writes a frozen-git temp dir inside `.git`, and that
   without that write every lens refuses with `binding_mismatch`; `broker/src/gitguard.ts:4` states
   the same premise for the host-side guard.

### Conclusion (inferred, pending the empirical run)

Read-only is plausibly sufficient for `assess`, `status` and `start`, which run broker-side on the
host and wrote nothing into the clone in the B0 spike. Read-only is **not** sufficient for the lens
phase: the transport needs **write** inside the git directory of the repository whose candidate it
freezes, which for this design is `<clone>/.git`. The trial must confirm the exact write path and
whether anything is written into the clone's worktree, then the owner decides whether the grant
widens to read+write on `review-clones` (a Tier 2 decision this unit must not take itself).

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

`$CLONE` must be created with `git clone --shared --no-checkout` exactly as written: `--shared`
writes `objects/info/alternates` instead of copying objects, and the alternates target (the project's
common object directory) is already readable.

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
| P1a | R1: `broker/src/review-clone.ts` — state-dir root, allowlisted component path, `buildSharedCloneArgv`, `buildDetachCheckoutArgv`, create-only 0700 root with no symlinked ancestor, plus the `clone` guard decision and its test | **installed; owner commit pending** | result `b26c91a` installed into the worktree; `host_test_run runner=broker-unit` on `gitHead 69684eb` + the 4 dirty paths: 2052 pass, 9 skip, 2 fail (both known profile drift, see Log) |
| P1b | R2: route a stage review at the clone (`projectRoot = clonePath`, `baseRef = stage.baseline`, `committedOnly = true`), refusing any caller-supplied path | dispatched to `pm-odd` | the clone path is broker-derived and never caller-supplied; `host_review_*` must not accept a caller `projectDir` on this path |
| P1c | R3: `stageApprove` records the reviewed candidate identity and refuses when the clone HEAD no longer equals the stage commit; cleanup after acknowledge/apply/reject; newest-N retention; never remove an in-flight clone; threat-model update | blocked | gated on P1b |
| P1d | R4: the D37 trial | blocked: owner-executed | evidence and runbook above; no agent-side host execution exists |
| P1e | R5: `docs/staging/plan.md` OPEN-1 update and S79 unblock | blocked | gated on P1a-P1c landing |

## Allowed edit surfaces

- `broker/src/review-clone.ts`
- `broker/src/gitguard.ts`
- `broker/tests/review-clone.test.ts`
- `broker/tests/host-git-guard-u2.test.ts`

P1b/P1c add `broker/src/service.ts`, `broker/src/sdd-runtime.ts`, `broker/src/staging-chain.ts` and
their tests when they unblock; those surfaces are not authorized for the P1a unit.

## Acceptance criteria (P1a) — observed

- `reviewCloneRoot(stateDir)` accepts an absolute state directory and returns
  `<stateDir>/review-clones`; refuses `""`, a relative path, a `..` segment and a control character.
  Covered by `broker/tests/review-clone.test.ts`.
- `reviewClonePathFor` composes `<root>/<projectID>/<chainID>/stage-<n>.<attempt>` for a plain and a
  virtual (`a~b~c`) project id, and refuses 12 named invalid classes (`..` segment, `.` segment,
  empty segment, leading/trailing `~`, `/` in the id, wrong chain length, non-hex chain id, zero,
  negative and fractional stage, zero attempt).
- `buildSharedCloneArgv({source,target})` returns exactly
  `["git","clone","--shared","--no-checkout","--",source,target]`; the `--` separator position is
  pinned by a test; a relative source and a control character are refused.
- `buildDetachCheckoutArgv(sha)` returns exactly `["git","checkout","--detach",sha]` and refuses a
  short, uppercase and 41-character id.
- `ensureReviewCloneRoot` creates the root 0700, is create-only on a second call (reports
  `created:false`), refuses a regular file at the path, and refuses a root inside a configured
  project root.
- Real-git test: a shared clone of a fixture detaches at a commit reachable from no branch; HEAD
  equals the stage commit, the baseline resolves, the source gains no branch and no worktree, and
  `objects/info/alternates` names the source object directory. Control: a clone without the checkout
  has HEAD at `main`'s commit, so the same assertion fails.
- The guard decision is settled: `"clone"` joins `GIT_EXECUTION_SUBCOMMANDS`
  (`broker/src/gitguard.ts:118-133`) with a comment, pinned by three tests in
  `broker/tests/host-git-guard-u2.test.ts` (refusal with `core.sshCommand` set, neutralized argv
  against a clean repository, and `git rev-parse HEAD` still unguarded).

## Constraints

- `nono/profile/**`, `scripts/**`, `systemd-user/**`, `opencode/plugins/**`,
  `opencode/config-fragments/**`, `tests/security/**`, `tests/acceptance/**` and
  `docs/threat-model.md` are S17: agents stage, the owner installs and commits.
- `broker/src/**` is also S17: `sandbox_apply` refuses it, `host_sandbox_result_install` installs it,
  and `host_git_commit` refuses to commit it. The owner commits those bytes.
- Never edit or commit in the main checkout `~/agent-sandbox-integration`; the work is done in this
  worktree only.
- No profile change beyond the installed read grant. A widening to read+write is a Tier 2 owner
  decision that this unit must stop and ask for.
- One work-unit commit per task, about 400 authored lines at most, with tests and docs in the same
  unit.

## Log

- 2026-11-11: **Routing correction (coordinator, Tier 2).** `WORKFLOW.md:146` requires substantial ODD
  units to be dispatched to `pm-odd` (`pm-odd` dispatches `odd-apply`, the Planner and the advisor
  handoff); a direct `general` writer dispatch is only for tiny fixes. P1a had already been dispatched
  to `general` before the correction arrived. Its result was therefore allowed to finish, was
  installed and verified, and is kept as the P1a unit evidence; **P1b onward is routed through
  `pm-odd`** and no further direct writer dispatch is permitted for this feature. The correction is
  also recorded here because the P1a dispatch trail must not read as the sanctioned route.
- 2026-11-11: P1a writer (`general`, superseded route) exported
  `refs/opencode-sandbox/result/ses_e3353ee84ffe53rFytbZcWA3T0` at `b26c91a`: 4 paths, 324 authored
  changed lines, 15814 authored patch bytes, no generated or binary paths. `host_sandbox_result_install`
  restored all four paths into the worktree (no divergence refusal, no deletions).
- 2026-11-11: independent `host_test_run runner=broker-unit` on the installed tree (`gitHead
  69684eb`, dirty = the four paths, digest `sha256:a2a5e14d…ded66e`): **2052 pass, 9 skip, 2 fail**,
  9465 expect calls, 2063 tests across 112 files, 92.8 s. Both failures are pre-existing profile
  drift in `broker/tests/v2-launch.test.ts`, not this change: `:64` sees the V2 profile's extra
  `$HOME/ai-workspace/worktrees/*/*/.git` write grant (a pre-existing source entry at
  `nono/profile/opencode-v2-secure.json:82`), and `:94` sees the extra `platform.claude.com` host
  (the known baseline failure recorded for this repository). The writer's own focused run was 53 pass
  / 0 fail for the two touched test files, and `bun build --target=bun src/main.ts` from `broker/`
  succeeded.
- 2026-11-11: P1a's guard decision settled in code: `clone` joins `GIT_EXECUTION_SUBCOMMANDS`, so a
  `--shared` clone now runs through `assertRepositoryLocalConfigSafe` like `checkout` does.
- 2026-11-11: the D37 trial was assessed as **not executable from any agent surface** (no host exec
  operation; sandbox workers do not mount the host per `broker/src/msb.ts:332-333`; host review tools
  cannot be aimed at a clone). The trial is owner-executed with the runbook above; the source-level
  determination is that the lens phase needs write inside the clone's git directory.

## Route and delegation evidence

- **Route decision (this change):** `ROUTE: substantial feature | intent: authorized change | route:
  workflow-odd-secure | specialist: pm-odd (P1b onward) | basis: WORKFLOW.md:146`.
- **P1a dispatch (superseded route):** `general` sandbox writer, dispatched 2026-11-11 before the
  coordinator's routing correction. Trigger: mutation rule plus the two-or-more-file rule (new
  module, new test, guard edit). Result: exported
  `refs/opencode-sandbox/result/ses_e3353ee84ffe53rFytbZcWA3T0` (`b26c91a`), installed.
- **Reviewability receipt (P1a):** `authored_changed_lines` 324 (130 `review-clone.ts`, 175
  `review-clone.test.ts`, 17 guard test, 2 `gitguard.ts`), `authored_patch_bytes` 15814,
  `generated_or_binary_paths` none. Under the 400-line / 100 KiB per-commit cap.

## Next step

P1b runs through `pm-odd` on this installed base: route a stage review at a broker-derived clone
path and refuse a caller-supplied one, tests first. The owner commits the P1a bytes (the four paths
above are installed and unstaged) and then runs the P1d trial.


## Revisions
- r1 2026-11-10T17:11:57Z gentle-orchestrator: Q102 OPEN-1: record the decided review-before-apply design, the approved state directory and profile grant, and the P1 shared-clone review plan
- r2 2026-11-11T22:11:32Z gentle-orchestrator: Record D37 trial feasibility evidence, split P1 into P1a-P1e, and start R1
- r3 2026-11-11T22:37:45Z gentle-orchestrator: Record P1a install and suite evidence, the coordinator routing correction, and hand P1b to pm-odd
- r4 2026-11-11T22:38:53Z gentle-orchestrator: Add the Log section recording the Tier 2 routing correction and P1a evidence

## Gates
- P1b REFINE 2026-11-11T23:12:03Z planner ref=odd/mini/q102-p1-p1b.md@r1 :: Before a writer, ratify D1: broker projectDir is forwarded, while unknown path extras are rejected, not ignored; use honest layered proof. Resolve D2: choose a production stage trigger and repeat-call semantics, or explicitly accept helper-only P1b with hookup deferred to P1c. Resolve D3: sanction checkout cwd/argv composition and prove existing Git-guard compatibility. Apply r1's per-operation clone allowance, replacement-environment spawning and create-only postcondition tests. Preserve the six-file scope, P1a dirty changes and owner-only source commit.
