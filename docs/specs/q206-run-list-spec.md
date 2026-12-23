# Q206: a dispatch without a workspace must not refuse each Codex review of the Run

Status: Codex PASS (23/12/26); ACCEPTED when the owner commits it. Risk class: medium (a Run check of `host_codex_review`; `broker/src/orca.ts` is an S17 path).

**Outcome.** `host_codex_review` works in a Run that holds a dispatch abandoned before its launch.

Threat model: in scope: a review that starts for a worktree or a Run with no live dispatch. Out of scope: hostile Orca output,
hostile local users.

## 1. Facts
- **F1.** On 23/12/26 at 11:59 UTC the first live staged `host_codex_review` (Q108 chain `c97650265f54f`) gave `codex_review_run_refused`.
- **F2.** `worker-list` of the Run gives 72 entries. Two of them (`ctx_f8585ea2d328`, `ctx_f5f3ed09b647`) have no `workspace` field.
  Both have state `unsupervised` and liveness `unverifiable`. The parser refused the full list for them.
- **F3.** The list also holds the live dispatch of the Q108 worktree, so the review was permitted.

## 2. Requirements
- **S1.** An entry with no `workspace` field and a liveness other than `live` does not refuse the list.
- **S2.** Such an entry is never the live dispatch of the worktree. A Run with only such entries is refused.
- **S3.** All other shape checks stay: a live entry with no `workspace`, a `workspace` with a bad value, a bad id or a
  different Run refuses the list.

## 3. Deployment (owner)
Merge, then restart the broker.
