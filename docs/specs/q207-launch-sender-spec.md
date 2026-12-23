# Q207: `host_codex_review` names the live master as the sender of the launch

Status: ACCEPTED design (owner, 23/12/26). Risk class: medium (the launch step of `host_codex_review`; `broker/src/orca.ts` is
an S17 path).

**Outcome.** The broker can start the Codex review. It changes S12 and S13 of `q195-host-codex-review-spec.md`.

Threat model: in scope: a launch in the name of a terminal of another worktree or Run, or of a value that the caller gives. Out of scope: hostile Orca output, hostile local users.

## 1. Facts (live, 23/12/26)
- **F1.** The second Q108 call gave `codex_review_launch_failed`. `worker-start` from the broker folder with no Orca variables
  gives `no_active_sender_terminal`: the broker is a service, not an Orca terminal.
- **F2.** Orca accepts a sender only if it is the Run coordinator or a worker with an open dispatch. The terminal of a settled
  dispatch gives `consumer_fenced`, also when `worker-list` shows it as `live`.
- **F3.** An open dispatch has `outcome: "in_progress"` in `worker-list`. A settled one has no such value.
- **F4.** With `--from <terminal of an open dispatch>`, the same command in the same environment started a worker.
- **F5.** While the dispatch of the sender is open, the `worker_done` goes to that dispatch, also with `--to run:<id>`. After it is
  settled, the `worker_done` goes to the Run. The worker does not stop when its sender settles. Both forms are in the inbox list.

## 2. Requirements
- **S1.** The Run check accepts only an entry with liveness `live`, outcome `in_progress`, agent `opencode2`, the worktree of the
  project and a valid terminal handle. With no such entry the call gives `codex_review_run_refused`, and no worker starts.
- **S2.** `worker-start` gets `--from` with the terminal of that entry. No caller value can set it.
- **S3.** A bad or absent terminal refuses the launch before a spawn. There is still one launch and no second attempt.

## 3. Effect for the roles
The master sends its report with the launch receipt and stops. Then the Codex verdict goes to the Run, and Tier 2 reads it.

## 4. Deployment (owner)
Merge, then restart the broker.
