# Recovery — divergence, FAILED_CLOSED, corrupted state, rollback

Status: **Gate 1**. Procedures below are the operational answers to
SYSTEM_PROMPT.md §20 (KEEP/REJECT), S16 (divergence), and the §27 gate
discipline.

## 1. Host divergence (S16)

Symptom: `sandboxctl apply` → `host project diverged from baseline (S16)`.
The result was **retained** — nothing was applied, the host tree is
unchanged, and the session is back in RESULT_READY.

Recovery options:

1. **Reconcile manually, then apply**: fix the host tree (or accept the
   divergence as intentional), run `sandboxctl diff <session>` to review,
   then `sandboxctl apply <session>` again (broker re-checks divergence).
2. **Keep for inspection**: `sandboxctl keep <session>` — worker destroyed,
   `refs/opencode-sandbox/result/<sessionID>` retained:
   `git show refs/opencode-sandbox/result/<sessionID> --stat`
3. **Discard**: `sandboxctl discard <session>` — worker + result ref removed,
   state REJECTED.

Rule: never force an apply around the divergence check — that is the S16
boundary working as designed.

## 2. FAILED_CLOSED sessions (S14)

A session in FAILED_CLOSED is terminal. The session record carries the
`error` field with the root cause (creation failure, snapshot failure,
validation failure, inconsistency). There is deliberately **no API to revive
it** (no implicit fallback, §30).

Recovery: read the error (`sandboxctl status <session>`), fix the underlying
cause, and start a NEW session for that project. Optionally remove the stale
record:

```sh
# manual, user-approved cleanup of a single failed session record:
rm -f ~/.local/state/opencode-sandbox/sessions/<sessionID>.json
```

## 3. Corrupted state files

If a `sessions/*.json` is corrupt, the broker throws
`StateCorruptionError` for that session and **fails closed** (S14) — it never
guesses state (§10). All other sessions continue to work.

Recovery:
1. Move the corrupt file aside (do not delete before inspection):
   `mv ~/.local/state/opencode-sandbox/sessions/<id>.json{,.corrupt-$(date +%s)}`
2. `sandboxctl list`/`status` again; the session is gone from the store.
3. If a worker still exists for it, remove it manually:
   `msb remove oc-sandbox-<sessionID>` (user action).

## 4. RETAINED results (KEEP, §20)

`refs/opencode-sandbox/result/<sessionID>` is the only retained artifact.
Review it, then either re-integrate into a fresh session or delete the ref:

```sh
git update-ref -d refs/opencode-sandbox/result/<sessionID>
```

## 5. Rollback of installed files

`scripts/rollback` reverses `scripts/install-user-files` exactly: restores
`.bak` files, disables/removes the systemd unit (only if it matches the repo
copy), removes the nono profile and plugins it installed, and logs every
action to `~/.local/state/opencode-sandbox/install-journal.tsv`.

```sh
scripts/rollback            # dry-run: list actions
scripts/rollback --apply    # execute
```

Never hand-edit `~/.config/opencode/opencode.json` without a `.bak`; the
fragment merge is manual by design (install-user-files produces the diff
first).

## 6. Broker data hygiene

- Bundles/patches under `~/.local/state/opencode-sandbox/` accumulate per
  session; remove with the session (discard/REJECTED) or manually.
- The broker never writes credentials anywhere (§26); no secrets to purge,
  and the state dir is 0700.

## 7. Gate rollback (Gate 1 discipline)

Nothing is installed at Gate 1 — rolling back Gate 1 is `git clean` of this
repository only. Later gates each have their own rollback path (manual
checklists in manual-verification.md) plus the scripts above.

## 8. Review stopped: lineage owner session

The broker binds each review lineage to one OpenCode session.
The binding is in
`~/.local/state/opencode-sandbox/advisor/worktrees/external-lineages/<lineage>.owner`
(schema `advisor-lineage-owner/v1`, fields `sessionID`, `agent`, `projectId`).
`assertOwnership` refuses review actions from any other session. A recovered
review copies the owner of its predecessor to the successor lineage.

When the owner abandons a review, the owner can release its broker record so a
new session can start the same lineage. First abandon the review in gentle-ai;
the CLI prints this warning and neither the CLI nor the broker checks provider
state. Then, after deployment and a broker restart, run:

```sh
bun cli/sandboxctl lineage-release <workflow-worktree-path> review-d9dc8d39a643d727 "abandoned in gentle-ai 18/12"
```

The workflow worktree path must resolve to project ID `worktrees`. The command
requires a TTY: the owner types the exact lineage id to confirm. The broker
verifies an owner proof bound to that path, lineage and reason before it moves
any file.

The broker moves the `.owner` record, an optional external marker and any relay
locks into the sibling quarantine
`~/.local/state/opencode-sandbox/advisor/worktrees/external-lineages-released/`.
Each entry has the stem `<lineage>.<YYYYMMDDTHHMMSSZ>-<8 hex>`. The old record's
bytes and mode are unchanged; no sidecar is written and no reader consults the
quarantine. Start the new review directly after the release. Between the release
and the new START, `reviewRecover` treats the lineage as absent, so do not
recover it in that interval.

Do not edit, copy or remove a `.owner` file, a quarantine entry or the incident
record by hand. If a release is refused, fix the stated cause and run the
command again; a name collision is safe and a new stem is used.

Refusal tokens (the message contains the token, never a path, session id,
lineage, project id or proof):

- `lineage_release_input_invalid` — bad arguments or an unknown field
- `OWNER_PROOF_REQUIRED` — no owner proof
- `OWNER_PROOF_INVALID` — malformed or mismatched proof
- `OWNER_PROOF_STALE` — proof outside its validity window
- `lineage_release_project_refused` — clone namespace or unregistered project
- `lineage_release_path_refused` — unsafe path, failed check or name collision
- `lineage_release_absent` — no owner file in the validated lineage directory
- `lineage_release_unreadable` — corrupt record or wrong recorded project
- `lineage_release_clone_bound` — the record has a clone binding

A clone-bound record is never released. If one is stuck, ask the owner; do not
change the record by hand.

## 9. Review start failed: consent used up

The broker marks an advance consent as used (`RESERVED`) before the review
starts. If the start then fails, the broker adds `CONSUME_FAILED` and the
consent stays used. This is fail-closed by design (`recordConsentConsumptionFailure`
in `broker/src/review-consent.ts`).

To retry a review after a failed start:

1. Find the cause of the failure in the broker journal and correct it.
2. Record the consent again with `sandboxctl consent-record`, with the same
   label, `--commit` or `--branch` as before.
3. Start the review again with the full 40-hex commit id as `--base-ref`.

A short sha, branch name, uppercase sha or tree id refuses with
`CONSENT_START_REFUSED: the review base ref must be a full 40-hex commit id`
before consent is consumed. Correct the argument and retry; do not record
consent again for that refusal.

If you do not record the consent again, `host_review_start` asks the owner
through the host prompt. There is no automatic release of a used consent
(owner decision 13/12/26, option A).

A path consent (`--paths`, Q201) funds only a staged START: `host_review_start`
with `chainID` and `stage`. Each such START spends one review.

- `CONSENT_PATHS_OUT_OF_SCOPE`: the stage changes a path outside the consent. The
  message names up to 10 paths. Nothing is spent. Record a new consent only if the
  owner approves those paths.
- `CONSENT_PATHS_UNVERIFIED`: the broker could not list the changed paths, or the
  list is empty. Nothing is spent.

After a broker rollback, an older broker keeps the `paths` field and cannot spend
the record.

## 10. A worker the reaper cannot release

The reaper never removes a worker whose work is not proven exported. It logs the
cause and the owner action once, then again after 24 hours or a broker restart.

- The log names `force-release`: the result is exported, but `/work` never becomes
  clean (for example, a nested clone), or the worker has a stash or another branch
  that the export does not hold. Copy out what you need. Run `sandboxctl inspect-unexported <sessionID>`,
  then `sandboxctl force-release <sessionID>`. The result ref is kept. If either
  command refuses, use the manual steps below.
- The log names this section: `force-release` refuses this worker, because its work
  is not proven exported or `msb` cannot remove it. Recover by hand:

```sh
# 1. Look at the work, and copy out what you need.
msb exec oc-sandbox-<sessionID> -- ls -la /work
msb copy oc-sandbox-<sessionID>:/work/<file> <destination>
# 2. WARNING: the next command destroys the work that you did not copy.
systemctl --user stop sandbox-broker.service
msb remove oc-sandbox-<sessionID>
# 3. Do this only if `msb list` completes without an error and does not show
#    oc-sandbox-<sessionID>. If not, do not move the record: correct the msb error,
#    then do step 2 again.
mv ~/.local/state/opencode-sandbox/sessions/<sessionID>.json{,.recovered}
# 4. Always start the broker again.
systemctl --user start sandbox-broker.service
```

The reaper then removes `workers/oc-sandbox-<sessionID>`. It removes a worker
disk only when `msb` does not list the sandbox, no session record or pool slot
claims it, and nothing in it changed for 24 hours. If `msb list` fails, it
removes nothing.

## 11. Bun upgrade on the host

The broker service and the host tests use `/home/linuxbrew/.linuxbrew/bin/bun`.
`/usr/local/bin/bun` is a link to it.

Before the upgrade, test the new version from a temporary folder. Run each
broker test file in one process at umask 0002, then 0022. Then run
`scripts/test-v2-reviewer`.

The owner runs these commands in this order:

```sh
/home/linuxbrew/.linuxbrew/bin/npm install -g bun@<version>
bun --version
systemctl --user restart sandbox-broker.service
cli/sandboxctl doctor
```

To return to the previous version, install it with the same `npm` command and
restart the broker.

The worker image has its own Bun version, set in `scripts/build-worker-image`.
A host upgrade does not change it.

WARNING: from Bun 1.4, `spawnSync` waits until each process that holds the
output pipes exits, as Node does. If a test starts a background process, close
that process's output.
