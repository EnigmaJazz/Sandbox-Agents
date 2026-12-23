# Q205: a stage test runner for the sandbox repository, and a finish that waits for it

Status: ACCEPTED (owner approved the design, 23/12/26). Risk class: medium (gate evidence; `broker-client.ts` is an S17 path).

**Outcome.** A stage of this repository gets test evidence, so `host_codex_review` can accept it. A stage finish does not
give a false timeout while the runners work.

Threat model: in scope: a failed, partial or missing run that counts as a pass; a hidden exclusion. Out of scope: a worker
that forges its own tests or edits the runner script (the changed paths show it, and the review sees it), hostile local users.

## 1. Facts
- **F1.** Q202 section 4 gave this repository no runner: one `bun test` process did not complete in 300 s, and tests failed.
- **F2.** Measured 23/12/26 in throwaway workers (live image, 2 CPU, 2 GiB, no network), one process for each file:
  154 of 156 files pass. `service-logs` fails because the image has no `journalctl`. `v2-reviewer-server` needs more than 90 s.
- **F3.** The live stage finish of 23/12/26 (chain `c97650265f54f`) ran the workflow runner for 81 s. The client default for
  `prepareResult` is 30 s, so `sandbox_finish` gave a timeout two times. The third call was successful.

## 2. Requirements
- **S1.** `scripts/stage-tests` runs each `broker/tests/*.test.ts` file in its own process, three at a time, 120 s for each file.
  After 120 s it sends SIGTERM, and 5 s later SIGKILL. Each file name stays one name, also with quotes or spaces.
  The exit code is 0 only when each file that must run passed. No file, no `bun` program, a file list
  with an error or one failure is not a pass.
- **S2.** Only `v2-reviewer-server.test.ts` does not run. The output names it and the host command that replaces it.
- **S3.** The output shows the last 6000 bytes of each failed file and the count of passed files.
- **S4.** `service-logs.test.ts` does not need the systemd programs. Its refusal test uses a program that exists.
- **S5.** The client timeout of `prepareResult` is more than the maximum runner timeout (600 s), as for `testRun`.
- **S6.** `docs/config-manifest-host-tools.md` gives the runner entry and the limit of S2.

The broker, the evidence binding and the pass rule do not change.

## 3. Limit
A stage that changes the reviewer server gets evidence without `v2-reviewer-server.test.ts`. Tier 2 runs
`scripts/test-v2-reviewer` on the host for such a stage before the owner applies it.

## 4. Deployment (owner)
Merge, install the plugin files, add the `broker-tests` entry to `BROKER_TEST_RUNNERS`, restart the broker and the V2 servers.
