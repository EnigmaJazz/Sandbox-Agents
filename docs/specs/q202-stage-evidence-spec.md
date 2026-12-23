# Q202 — Stage test evidence: a runner names its projects, and the image can run them

Status: ACCEPTED by Tier 2 (23/12/26; owner approved the fix). Risk class: high (gate evidence, S17 paths).

**Outcome.** A finished stage gets test evidence only from the runners of its own project, and those runners can pass in
the worker sandbox. The gate still refuses a stage with a missing or failed run.

Threat model: in scope: a failed or missing run that counts as a pass, or a runner of another project that counts for this
one. Out of scope: a worker that forges its own tests, hostile local users.

## 1. Facts
- **F1.** `BROKER_TEST_RUNNERS` names `/home/linuxbrew/...`. The worker image does not have it: exit 127 in the logs.
- **F2.** The image has `/usr/bin/python3` 3.13.5 and `/usr/local/bin/bun` 1.3.14. It has no `node` and no `sqlite3`. The home folder of `nobody` is `/nonexistent`.
- **F3.** `collectStageTestEvidence` runs each configured runner, and `gateVerdictAuto` requires each one (`requiredCommands`).
- **F4.** The runner environment is only `CI` and `NO_COLOR`. An absolute `/usr/bin/env NAME=value program` argv can set more.
- **F5.** `sandboxTree` gives no tree when an ignored path is outside `BROKER_EVIDENCE_IGNORED_ALLOW` (literal paths). Python writes `__pycache__` folders there.
- **F6.** A D36 worktree project has the id `worktrees~<project>~<name>`. An id has one part or three parts; a two-part id does not exist.

## 2. Requirements
- **S1.** A runner has an optional field `projects`: a non-empty array of at most 32 unique strings. An entry is an exact project id, or an id prefix that ends in `~*`. No other wildcard is valid. A bad value refuses the start with `invalid BROKER_TEST_RUNNERS[i].projects`. A runner without the field applies to all projects, as today.
- **S2.** One pure exported function selects the runners of a project id. The three users call it: `collectStageTestEvidence`, `gateVerdictAuto` and the host `testRun`. An entry `a~*` matches an id that starts with `a~`; it does not match `a` or `ab~c`.
- **S3.** `gateVerdictAuto` requires the selected runners only. With no selected runner, the tests check stays missing (no pass). A cited log of a runner that is not selected does not count as evidence.
  `host_codex_review` (`collectTestEvidence`) uses the same rule: a bound log counts only when its runner is a selected runner of the project.
- **S4.** `collectStageTestEvidence` writes nothing when no runner is selected.
- **S5.** The host `testRun` refuses a runner of another project with `TEST_RUNNER_PROJECT_MISMATCH`, before it starts a process. The unknown-runner text lists only the runners of the project.
- **S6.** `scripts/build-worker-image` also installs `nodejs` and `sqlite3`, and gives `nobody` the home folder `/home/worker` (mode 0700). Its boot test fails when one is absent. It stops the boot-test sandbox before it removes it. Reason: `/tmp` is not a valid home for the tests, and `/dev/shm` does not permit programs. With this home folder, the workflow suite passes in the sandbox (1745 run, 0 failures, 78 s).
- **S7.** The documents that describe the setting show the new field, the image paths, the `/usr/bin/env` form and the `__pycache__` entries: `docs/config-manifest-host-tools.md`, `docs/threat-model.md` (D30 row) and `docs/staging/plan.md`.

The evidence binding, the log header, the tree checks and the pass rule do not change.

## 3. Tests (first)
Parse: valid, absent, empty array, wrong type, duplicate, `*`, `a*`, `~*`, more than 32. Selection: exact, prefix, near miss (`ab~c`), D36 id.
Evidence: two runners, one for another project: only one runs and one log exists. Gate: passes with the selected runner only; refuses when it failed,
when it is missing, when only the log of the other project's runner is cited, and when no runner is selected. Host `testRun`: S5, with no process started.

## 4. Limit
The broker suite does not complete in the sandbox in 300 s, and 8 tests or more fail there. Thus the sandbox repository gets no runner now: its tests check stays
missing, and Tier 2 dispatches Codex for its stages. A runner for it is separate work.

## 5. Deployment (owner, later)
Image rebuild, both suites in the new image, then the `broker.env` change and a broker restart.
