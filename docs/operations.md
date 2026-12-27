# Operations — broker, logging, metrics, troubleshooting

Status: the OpenCode V2 cutover is complete (owner-attested, before
2026-11-01): V2 2.2.2 is the working build at 127.0.0.1:4097, served by
`secure-opencode-v2.service` under `opencode-v2-secure` (owner-attested; see
`docs/upgrades/opencode-v2.md`). The repository sources for the launcher,
installer, rollback, health check and service template are verified below.
Whether the separate broker unit is installed is not asserted here.

## OpenCode V2 service

The unit template is `docs/secure-opencode-v2.service.template`; its
`ExecStart` runs `scripts/start-secure-opencode-v2`. The installer and rollback
scripts are `scripts/install-user-files-v2` and `scripts/rollback-v2`.

```sh
systemctl --user status secure-opencode-v2.service
journalctl --user -u secure-opencode-v2.service -n 50
bun scripts/check-v2-stack.ts
```

`check-v2-stack.ts` is read-only. Its supported options are `--server URL`,
`--opencode PATH`, `--password-file FILE` and `--wait SECONDS`; defaults and
behavior are documented in the script header. For rollback, stop V2 and start
the retained V1 unit, then preview the V2 file removal before applying it:

```sh
systemctl --user stop secure-opencode-v2.service
systemctl --user start secure-opencode.service
bash scripts/rollback-v2 --dry-run
bash scripts/rollback-v2 --apply
```

One run reverses the latest install of the selected mode that is not reversed yet; the
next run reverses the install before it. Exit status 4 means that at least one file was
left in place. Journal rows from an installer of before 27/12/2026 do not record which
install they belong to. When there is more than one such row, `rollback-v2` refuses the
whole run and changes nothing. To go back then, check out the wanted commit and run
`install-user-files-v2 --apply` from it. An `--apply` takes the same operation lock as the
installer, so it refuses while the reviewer service runs.

`rollback-v2` acts only on destinations named by the install journal for the
selected mode, intersected with that mode's exact installer plan
(`install-user-files-v2 --mode <mode> --list-plan`), and only while the live
bytes still equal the journaled digest. A matching file is restored from the
EXACT backup its journal row recorded, and only when that backup is the
canonical, owner-controlled location for the mode (a main sibling, or the
reviewer's dedicated non-discovery store) AND its bytes still match the separate
backup digest written beside the path. When the entry recorded no backup the
managed file is removed; an edited file is reported as drift and left in place.
A missing, aliased, foreign, group/other-writable or altered backup — or a row
that records a backup without a backup digest — leaves the managed file
untouched and reports it. It never restores from the repository copy and never
guesses a backup. Legacy 3-column main rows (written before the root and backup
columns existed) are removal-only.

If the per-mode plan cannot be derived, rollback exits NONZERO and mutates
nothing: it never falls back to the journal alone. Recovery is to restore the
reviewed plan inputs (the installer and the launcher confs), preview again with
`--dry-run`, and only then apply. Do not substitute a journal-only cleanup.

V2 data, config, the reviewer tree and the password file are not touched. The
installer's default mode is dry-run; `bash scripts/install-user-files-v2
--apply` writes the reviewed V2 files. The scripts and accepted flags are
defined in their source.

## Reviewer relay transport

The reviewer relay is the host-side plugin that runs the provider transport
child (`gentle-ai review opencode-transport`) for the `asi-review-*` reviewer
Tasks. Two entries exist, and the V2 scripts do not install either of them;
delivery is manual (S17): the owner reviews the diff and installs exact bytes.

| Stack | Entry | Plugin root |
|---|---|---|
| V1 | `opencode/plugins/reviewer-relay-transport.ts` | `~/.config/opencode/plugins` |
| V2 | `opencode/plugins-v2/reviewer-relay-transport.ts` with `lib/relay-v2.ts` and shared `lib/reviewer-relay-core.ts` | `~/.local/share/opencode-v2/config/opencode/plugins` |

Protocol: `gentle-ai.provider-transport/v1`, fixed binary and argv
(`/home/linuxbrew/.linuxbrew/bin/gentle-ai review opencode-transport`), fixed
start/prompt/complete/result sequencing, and a single-use provider nonce. V2
declares `gentle-ai.opencode-relay/v2-staged`; V1 declares nothing. gentle-ai
5.0.0 changes only Go module imports (`/v4` → `/v5`) in the provider transport:
there is no local TypeScript import migration and no protocol rewrite.

### After a gentle-ai upgrade

The owner upgrades at the agreed window, then audits BOTH plugin roots before a
restart. The upstream `opencode-review-transport.ts` keeps an unsafe local
execution route and must be absent from both:

```sh
ls ~/.config/opencode/plugins/opencode-review-transport.ts
ls ~/.local/share/opencode-v2/config/opencode/plugins/opencode-review-transport.ts
```

Both must report "No such file". Do not run an unscoped `gentle-ai sync` into
either root; the owner controls any managed-file cleanup and restoration.

### Refusal matrix

| Provider/host condition | Relay outcome |
|---|---|
| missing runtime capability (`refused`, `capability_unavailable`) | typed `reviewer_relay_frame_refused`; no prompt delivered |
| wrong relay declaration | forwarded verbatim; the provider refuses; no local re-interpretation |
| agent mismatch (`binding_mismatch`) | typed `reviewer_relay_frame_refused` |
| malformed frame | typed `reviewer_relay_frame_malformed` |
| materialization envelope missing | typed `reviewer_relay_frame_refused` (distinct from the subject-hash binding in S3) |
| provider `refused` frame | typed refusal naming the bounded reason; no output admitted |
| premature EOF / nonzero exit | typed `reviewer_relay_child_exited` |

### Background capture (C3)

The relay keeps the provider prompt and result in in-memory closures only: no
write-capable filesystem import, no main-side reviewer session or Job, no
artifact store, and no Magic Context ingestion. Background dispatch is ignored;
the same one-shot capture applies. If broker artifact persistence is ever used
for review runs, `reviewRunRoot` must sit under the reviewer root denied to main
agents or be disabled for review runs; reviewer content is never persisted to a
main-visible path.

Fixtures prove the local parser/spawn boundary only. The owner runs one real
reviewer Task per lens through the installed gentle-ai 5.0.0 transport; a static
import-only diff is not acceptance.

## Dedicated reviewer server (Q178 S2)

The reviewer server is a THIRD instance: its own root `~/.local/share/opencode-v2-reviewer`,
its own XDG roots, profile `opencode-v2-reviewer-secure`, and loopback port **4198**. It
runs ALONGSIDE `secure-opencode.service` (4096) and `secure-opencode-v2.service` (4097): it
declares no `Conflicts=` and displaces no listener; the only mutual exclusion is the
launcher's pre-bind port probe. Every artifact is S17 source for the owner to review,
install and start by hand (`scripts/start-secure-opencode-v2-reviewer`,
`systemd-user/secure-opencode-v2-reviewer.service`,
`nono/profile/opencode-v2-reviewer-secure.json`, and the isolation plugin under
`opencode/plugins-v2/`).

Isolation model, in order of enforcement:

1. **Launcher refusals** — a canonical, non-symlinked reviewer root; a root that overlaps a
   main root in either direction; a reviewer subtree that resolves outside that root; a
   non-loopback hostname; a location that is not the fixed empty non-git one; an occupied
   port; a foreign/missing/symlinked plugin in the reviewer `plugins/` directory; a bad
   credential mode/owner. Each refuses before any spawn.
2. **Rebuilt environment** — the sandboxed server starts under `env -i` plus an explicit
   allowlist, so no ambient main configuration, plugin variable, proxy setting or model
   selection reaches it.
3. **Isolation hook** — the entry arms only when loaded from the reviewer root's own plugin
   directory and throws for EVERY `tool.execute.before`, built-ins and future tools included.
   It binds the EVENT agent and effective model/variant against the reviewer `opencode.json`
   loaded independently from the plugin's own directory, never the stored session model
   (`session.model` is `null` for a create with no model).
4. **nono profile** — reviewer storage/state/cache/location/control writable; the projected
   config and pinned binary read-only; `$TMPDIR` and the credential directory NOT granted (the
   launcher scopes `TMPDIR`/`SQLITE_TMPDIR` and delivers the pool key out of band). The launcher
   refuses (exit 6) a pool-key source that is inside any grant of the reviewer profile or of the
   main `opencode-v2-secure.json` profile (checkout copy and installed copy).

### Reviewer rollback

Preview with `bash scripts/rollback-v2 --mode reviewer --dry-run`, then apply. Only
destinations in the reviewer installer's own plan are reversible: a main-mode journal
row (including a legacy 3-column row) is never actionable under `--mode reviewer`, and
the shared nono profiles directory does not make the main profile a reviewer
destination (or the reverse). A reversible entry restores the exact backup recorded in
its journal row, and only when that backup is in the reviewer's dedicated
owner-private NON-discovery store (`<reviewer root>/backups/`, never `plugins/` or
`plugins/lib/`), its name binds the destination, and its bytes still equal the separate
creation digest journaled beside it. A symlinked, foreign, missing, group/other-writable
or altered backup leaves the managed file unchanged. A 5-column row (backup path but no
backup digest) has no restore provenance and never restores; a 6-column row with `-` in
both backup columns is removal-only. Reviewer plugin updates therefore never leave a
backup inside the discovered plugin tree, so the strict launcher inventory still
accepts the next start.

The installer and rollback both preflight an EXISTING `<reviewer root>/backups/`
store before any write or restore: it must be a canonical, symlink-free, real
directory owned by the installing account with no group/other permission bits
(0700). An existing symlink, non-directory or over-permissive store is REFUSED
with a corrective diagnostic and nothing is installed or restored; the scripts
never chmod the owner's store. The installer likewise refuses an existing
group/other-writable reviewer plugin directory or a byte-identical destination
whose mode is group/other writable, instead of silently accepting a tree the
launcher's V07 gate would reject.

If the reviewer plan cannot be derived, rollback exits NONZERO and mutates nothing.
Restore the reviewed installer/conf inputs, preview again, and never clean up from the
journal alone.

The installer does NOT deliver the reviewer launcher or its two confs: those are S17
owner-installed files. When the owner copies them, the scripts directory, launcher,
both confs and the profile must not be group/other writable (the launcher's V07 gate):
`chmod 0755` the scripts directory and launcher, and `chmod 0644` both confs and the
profile. The installer-created REVIEWER plugin tree is created 0755/0644 by explicit
mode, so it passes V07 regardless of the caller's umask. That 0755 directory override
is scoped to `--mode reviewer`; a main-mode install keeps the caller's umask for every
directory it creates (for example `umask 0077` yields an owner-only 0700 plugin
directory), exactly as before.

### Secrets

Neither secret is an argv element, a parent-environment entry or a journal line. The server
password is read inside the sandbox from its single exact-file grant; `POOL_PROXY_KEY` is read
outside the sandbox and handed to the sandboxed wrapper on a here-string (no credential
directory is granted, and systemd's `LoadCredential` directory is outside every reviewer
grant).

### Readiness and dispatch

The launcher warm-up (S2a) publishes the measured readiness record
`<reviewer root>/readiness/ready.json` for each listener generation. The record binds the
`startID`, the manifest digest, the pinned version and the measured config digest. The
isolation entry checks the record at each use, and it measures the live config bytes again,
so a config changed after arming is refused although the old record still matches.

A readiness record is necessary for dispatch, but it is not sufficient. The main relay still
passes `UNAVAILABLE_SWEEP`, so nothing is dispatched until Gate 14 and a separate owner
authorization. `scripts/start-secure-opencode-v2-reviewer --dispatch` still refuses closed.

Two different questions, kept apart on purpose:

| Question | Answered by | Role |
|---|---|---|
| Is this binary the build we tested? | `<binary> --version` (prefix `opencode v` removed) equals the pinned `V2R_EXPECTED_VERSION` (2.5.1) | compatibility pin; a mismatch refuses with exit 4 |
| May anything be dispatched? | the readiness record, the ownership gate and the owner authorization | admission |

The pin never answers the admission question. The launcher reads the binary's own
`--version` string for the pin, and no HTTP endpoint is consulted for it. A matching
version is not readiness, and a different version refuses at the pin. Starting the server
is not a dispatch.

### Ownership, dirty fence and recovery (Q178 S4)

This section describes the S4 design and its recovery steps. The production entry is not
wired: it passes `UNAVAILABLE_SWEEP`, so the runtime does not take the lease or write the
fence today. The owner steps below apply after Gate 14 and the dispatch authorization.

One main OpenCode V2 process owns the reviewer store at a time. It holds an OS `flock` on a
fixed lease for its whole lifetime. The files are in
`$HOME/.local/share/opencode-v2/state/q178-relay-owner/` (directory 0700, installer-created):

| File | Mode | Content |
|---|---|---|
| `lease` | 0600 | empty; created once, never unlinked by the runtime |
| `fence` | 0600 | append-only framed records: ids and states only, never prompt or result bytes |
| `owner-confirmed-termination` | 0600 | written by the owner only, for recovery |

Before a reviewer session is created or prompted, the relay writes a durable fence record and
syncs the directory. Each record names the main ownership generation (`mainGeneration`) and the
listener start (`startID`). A COMPLETE result is sent once, only after a stable terminal readback
and a proved closure of the session (interrupt if running, DELETE, authenticated absence).

**`cleanup_blocked`.** Dispatch refuses with `cleanup_blocked` while ownership, the session
sweep, the closure of an earlier session or an opening precondition is not proved. The relay
does not retry and does not heal itself. Two budgets apply:

- 5 s of cleanup for each invocation, separate from the invocation deadline;
- 30 s for the startup sweep of sessions that this store owns.

**Recovery.** If the main runtime reports `cleanup_blocked`:

1. Stop the reviewer generation.
2. Write `owner-confirmed-termination` (0600) with exactly three keys: `schema`
   (`q178-owner-termination/v1`), `mainGeneration` and `startID`.
3. Copy `mainGeneration` and `startID` from the dirty **fence** record, not from the live
   ownership state. A record that names another pair changes nothing.
4. Start a new reviewer generation on the same store.

The relay clears the fence only when all of these hold:

- the record parses with exactly those three keys and matches the fence record's pair;
- an authenticated readback attests a **different** `startID` on the **same** store;
- a **full** sweep completes clean: every page present, every candidate classified, no
  unexplained activity;
- the lease is held and its inode re-check passes.

If one condition is missing, the fence stays, the code stays `cleanup_blocked`, and the record
stays for correction. A clear fence does not open dispatch: the opening preconditions below and
a separate, owner-authorized removal of `UNAVAILABLE_SWEEP` still apply. Recovery is never a
retry of the old slot.

**Readiness is not admission.** Dispatch needs all of: the S2a readiness record, the relay
ownership gate, the exact installed executor identity, the effective merged read deny for the
relay-owner directory in the installed V2 `opencode.json` (the staged fragment alone does not
count), and recorded owner acceptance (Gate 14 item 12). Until a separate, owner-authorized
change removes `UNAVAILABLE_SWEEP`, production dispatch refuses.

## Running the broker

```sh
# foreground (development)
cd broker && bun src/main.ts

# as a user service (when installed; scripts/install-user-files copies the unit)
systemctl --user daemon-reload
systemctl --user enable --now sandbox-broker
systemctl --user status sandbox-broker
journalctl --user -u sandbox-broker -f
```

Socket: `$XDG_RUNTIME_DIR/opencode-sandbox-broker.sock` (0600, user-only,
spec §6). State: `~/.local/state/opencode-sandbox/` (sessions, bundles,
patches, tmp — all 0700/0600).

`apply-preview/<session>.diff` holds the complete diff that an approval request
shows, and `<session>.ansi.diff` holds the same diff with colour. The files are
not redacted, because the owner must approve the exact bytes. The approval
metadata gives their paths. If the short preview is cut and the plain file does
not exist, the plugin refuses to ask for approval.

## Logging (§26)

JSONL. Every operation logs: `ts, sessionID, agent, projectID, workerID,
operation, result, durationMs, error`. Exec payloads are logged as argument
**counts only** — never argv contents. `logging.ts#redact` strips
token/key/secret/password/credential-shaped assignments from any free text
that is logged.

Never logged, by construction: OAuth tokens, API keys, credential-containing
env vars, secret file contents.

Where: stdout by default; `--log-file PATH` (or `BROKER_LOG_FILE`) writes to
a 0600 file; the systemd unit routes to `journalctl --user -u
sandbox-broker`.

## Metrics

`sandboxctl metrics` (broker op `metrics`) reports: total/reserved CPU+RAM,
aggregate in-use, workers active/max, sessions-by-state, budget exhaustion.
Also `sandboxctl doctor` for socket health + pool state.

## Inspecting state

- `sandboxctl list` — workers
- `sandboxctl status <session>` — session state machine
- `sandboxctl diff <session>` — B..C delta
- `sandboxctl keep <session>` / `discard <session>` / `stop <session>` —
  §20 result options and worker teardown (interactive confirmation where
  destructive)

## Troubleshooting

| Symptom | Likely cause | Action |
|---|---|---|
| `broker not reachable (fail closed)` | broker not running / socket path mismatch | `sandboxctl doctor`; check unit: `systemctl --user status sandbox-broker`; confirm `BROKER_SOCKET` matches |
| `session X is FAILED_CLOSED` | worker creation or snapshot failure | read the session's `error` field (`sandboxctl status`); fix root cause (msb image present? disk full? pool exhausted?); broker state is terminal — manual intervention required (recovery.md) |
| `host project diverged from baseline (S16)` | host tree changed after worker creation | deliberate: automatic apply refused; decide: reconcile + `sandboxctl apply` again, or `discard` |
| `resource request above policy` | model tried to choose resources | expected: broker-side policy (§7, §11); nothing to fix |
| `patch does not apply cleanly` | stale baseline or malformed patch | re-baseline (new session) or adjust patch in worker |
| `msb create failed` | msb not installed / image missing / KVM issue | `msb doctor`; `msb image list`; ensure `debian` image cached (Gate 3) |
| `env key ... rejected (S8/S9)` | model tried to set credential env | expected: allowlist enforcement |

## Safety rails

- Never run `msb` commands with user-supplied image/network/security options
  — the broker constructs every vector from policy.
- The broker has NO host-mutation API (v1). If an agent asks for host
  changes, the answer is a manual user action (spec §9).
- Log rotation: JSONL grows; add logrotate for the log file / rely on
  journald for the unit logs.
