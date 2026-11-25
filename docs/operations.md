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

`rollback-v2` removes only files that still match the repository copy; it does
not remove V2 data, config or the password file. The installer's default mode
is dry-run; `bash scripts/install-user-files-v2 --apply` writes the reviewed V2
files. The scripts and accepted flags are defined in their source.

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
