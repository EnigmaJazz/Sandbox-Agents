# Staging chain tools for the orchestrator (Q108, Q102 R1)

Outcome: the read-only orchestrator (`gentle-orchestrator`) can create a staging chain, put a writer session on its next
stage and read the chain status. The owner approved the three tools on 22/12/26. Stage decisions stay with the owner in
a `stage-review` session.

Threat model: in scope: a session other than the orchestrator that creates, binds or reads a chain; a stage that starts from a baseline that the broker did not derive; a writer that was put on a chain but starts as an ordinary worker; two sessions on one stage. Out of scope: a hostile owner account, a hostile OpenCode host process, the choice of a wrong label (labels limit mistakes, not rogue agents).
Risk: high (broker lifecycle, permission surface). Codex reviews the diff before the merge.

## Facts

- `chainCreate`, `chainAttach` and `chainStatus` exist in `broker/src/staging-chain.ts`. No tool calls them.
- `chainAttach` accepts only a session in `SANDBOX_ACTIVE`. The sandbox plugin calls `ensureWorker` without a
  `snapshot`, so each worker starts from the host worktree. Thus a stage 2 or a rebuild cannot start from the tools,
  and a stage 1 attach races the writer.
- The V2 `subagent` tool returns the child `sessionID` at once and can continue the same session later (seen in the
  live session records, 47 calls). The broker binds the agent name of a child before its first model turn, so a child
  that used no sandbox tool has a record in state `HOST_READ_ONLY` with its agent name and no worker.
  **Correction (22/12/26, first live use):** this is false on V2. The V2 plugin binds at a tool call, not at a model turn,
  and the broker refuses to bind a writer name (`gentle-ai-worker` is not a known role). A writer that only replied
  `READY` has no broker record, and `host_chain_attach` refused it with `no active session`. S14 to S17 correct this.

## Use

1. The orchestrator calls `host_chain_create`.
2. It starts the writer with a prompt that asks only for the reply `READY`, and it reads the child `sessionID`.
3. It calls `host_chain_attach` with the chain id and that `sessionID`.
4. It continues the same writer session with the real brief. The first sandbox write starts the worker from the
   baseline that the broker derives, and the broker binds it to the stage.

## Requirements

### Broker

- **S1** `chainAttach` also accepts a session in `HOST_READ_ONLY` that has no worker, no chain, no pending chain and a
  bound agent name that may hold a worker. It records `chainPending: { id }` on the session record in one synchronous
  store write, and returns `{ chainID, sessionID, pending: true }`. It refuses an unknown session, a read-only
  orchestrator, a stage-review or gate-router identity, a chain of a different project (if the record has a
  project), and a chain whose next target is refused or has no next snapshot. The `SANDBOX_ACTIVE` path does not change.
- **S2** When a worker is created for a session with `chainPending`, the broker derives the snapshot itself from
  `chainStatus(...).nextSnapshot`. If the request carries a `snapshot`, the creation is refused.
  After an `APPROVED` or `APPLIED` tip, `nextSnapshot` is the pinned commit of that tip, as for a rebuild. Before this
  change it was null, so a chain could not continue after the owner's decision.
- **S3** After the worker is `SANDBOX_ACTIVE` and before `ensureWorker` returns, the broker binds the session with
  the existing `chainAttach` checks, and clears `chainPending`. No worker operation of that session can run between
  the two steps.
- **S4** If the derivation or the bind fails, the creation fails closed as other creation failures do: the worker is
  removed, the slot is released one time, and the session is `FAILED_CLOSED`. It never becomes an ordinary worker.
  - **S4a** The slot is released and the worker name is cleared only after a confirmed removal: the removal succeeded, no
    worker was created, or the exact sandbox list does not hold the name. A failed stop does not skip the removal. If the
    removal is not confirmed, the record keeps the worker name (`FAILED`) and the slot, and the sweeps retry the removal.
    This applies to each failed creation, with or without `chainPending`. Each retry accepts the same proof of absence.
    After a broker start, a record that waits for this cleanup, or that is `SANDBOX_ACTIVE` with `chainPending`, holds its
    slot before the first admission. An unreadable record also holds one slot, because it can hide such a worker.
    It does not stop the release sweeps for the other records. Other workers that survive a broker stop stay uncounted, as before this change
    (`docs/TODO.md`, "Worker release gaps").
  - **S4b** If a broker stop leaves a `SANDBOX_ACTIVE` record with `chainPending`, each sweep and `discardResult` close it
    as `FAILED_CLOSED` and remove the worker without an export. No result is published. Prepare, keep and apply refuse a
    record that has `chainPending` in any state.
- **S5** S2 to S4 apply also to a creation that waited in the pool queue. A session without `chainPending` keeps its
  current behaviour exactly, except S4a.
- **S6** If two sessions are pending on one chain, the first bind wins. The second fails as in S4, or is refused in S1.
- **S7** No model input can set or clear `chainPending` except through `chainAttach`.

### Tools

- **S8** `host_chain_create` takes `lane` (`feature` or `fix`) and an optional `label`. The plugin supplies the project
  directory; the model cannot. `host_chain_attach` takes `chainID` and `sessionID`. `host_chain_status` takes
  `chainID`. Each forwards only its own fields to the existing broker operation. The broker checks stay the authority.
- **S9** Tool admission allows the three tools only for the broker-derived read-only orchestrator identity
  (`gentle-orchestrator`), and denies them for every other identity. The broker operations stay refused for workers,
  unbound sessions, stage-review and gate-router identities.
- **S10** Both permission fragments set the three tools to `deny`. The orchestrator's own block in the workflow
  repository enables them (a separate change).
- **S11** The tools ask for no approval. They change only broker records: no host file, no commit, no apply.
- **S12** The descriptions state the order in "Use", that `label` is the part before the colon, and that stage decisions
  belong to the owner.
- **S13** `docs/config-manifest-host-tools.md` section 5g and `docs/staging/plan.md` describe the tools and the pending step.

### Fresh writer (amendment, 22/12/26)

- **S14** The V2 plugin reads the target session from the OpenCode host (`ctx.session.get`) when the orchestrator calls
  `host_chain_attach`. If the target's `parentID` is the calling session and its `agent` is a non-empty string, the plugin
  sends that name as `childAgent`. If the read fails, or the target is not a direct child, or it has no agent name, the
  plugin sends no `childAgent` and the broker decides as before. The model cannot supply `childAgent`.
- **S15** `chainAttach` accepts an optional `childAgent` (non-empty string, 128 characters maximum; other values are
  refused). For a session with no record, or a `HOST_READ_ONLY` record with no bound agent, the broker uses `childAgent`
  as the agent name in the S1 checks. If the checks pass, it records `chainPending`. All other S1 refusals stay the same.
  Without `childAgent`, an unknown or unbound session is refused as before, and no record is created.
- **S16** A bound agent name in the record always wins. If `childAgent` differs from it, the attach is refused.
  `childAgent` is never stored as the record's `agent`: only `bindSessionAgent` and the worker creation write that field.
- **S17** A refused attach creates no record and changes no record. The S1 checks run again after the await, as before.
  `childAgent` has no effect on the `SANDBOX_ACTIVE` path. S2 to S7 apply without change to a session attached this way.

### Stage registration (amendment, 22/12/26)

Cause: in the first live chain, the writer made no tool call for 60 seconds. `sweepUnfinished` exported its unchanged
worker, and `runPrepare` pinned that export as stage 1. The writer then made its change, and its finish was refused with
`already pinned to a different commit`. A stage never moves, so only the writer's own finish may register it.

- **S18** Only an explicit finish (`prepareResult`) or keep (`keepResult`) registers a chain stage and collects its test
  evidence. Each other export (idle sweep, unfinished sweep, disconnect, pool pressure, the export before a removal)
  publishes the session result only (`registerStage: false`). No edit is lost.
  A keep of a `RESULT_READY` chain session with a live worker registers before the removal; with no live worker it
  needs the registered stage, as in S20. A keep never exports again after the registration: if the worker files changed
  after it (for example, a test runner wrote a tracked file), the keep is refused and the worker stays.
  After the registration, no export moves the session result. A finish, a keep, a discard, a sweep and each other export
  first compare the worker (clean files and HEAD) with the stage commit. If they differ, the export is refused
  and the worker stays with its edits. If they are equal, there is nothing to export: the broker runs no commit in the
  worker and publishes no ref. A stage ref or result ref that git cannot read refuses the export. Recovery: restore the worker files to the
  stage commit, then finish again; or the owner releases the worker.
- **S19** `sweepUnfinished` does not take the worker of a session that is in a chain. The other release passes still can,
  thus a writer that stops without a finish holds its slot until the idle limit, or until the pool needs the slot.
  The sweep reads the chain membership again immediately before it claims the session. An attach to a `SANDBOX_ACTIVE`
  session is refused while another operation holds the claim of that session.
- **S20** If a chain session with no live worker is finished, the broker compares its result commit with the pinned stage
  commit. If they are equal, it returns the result as before. If the stage is not registered, it refuses and names the
  recovery: run one sandbox command, then finish again. This creates the worker again, so the test evidence can be
  collected. If the stage is pinned to a different commit, it refuses with the `already pinned` text.
  `applyResult` does the same check before it changes the record or the host.
- **S21** Until the finish, the stage stays `BUILDING`, and no next stage can start. Sessions without a chain do not change.

Allowed files for the two amendments: `broker/src/service.ts`, `broker/src/reaper.ts`, `broker/src/staging-chain.ts`, `broker/src/validation.ts`,
`opencode/plugins/lib/tool-specs-host-ops.ts`, `opencode/plugins-v2/sandbox-tools.ts`,
`opencode/plugins-v2/lib/v2-adapter.ts`, `docs/config-manifest-host-tools.md`, and their tests.

## Allowed files

`broker/src/staging-chain.ts`, `broker/src/service.ts`, `broker/src/reaper.ts`, `broker/src/server.ts`, `broker/src/types.ts`, `broker/src/state.ts`,
`broker/src/role-policy.ts`, `broker/src/validation.ts`, `opencode/plugins/lib/tool-specs-host-ops.ts`,
`opencode/config-fragments/sandbox-permissions.jsonc`, `opencode/plugins-v2/config-fragments/sandbox-permissions.jsonc`,
the two documents in S13, the tests for these files, and tests or fixtures that pin their tool lists.

## Tests

Write the tests first and record the failed run. Cover each `S#`: stage 1 and stage 2 end to end through
`ensureWorker` without a `snapshot`, a rebuild after a rejection, the queue path, a tip that changed between attach and
start, two pending sessions, each refused identity, and the unchanged ordinary worker. Use the fake adapter in
`broker/tests/staging-stage-rework.test.ts`. Run the staging, service, state, tool-admission, surface and permission tests
that touch these files. Do not run the full suite.
