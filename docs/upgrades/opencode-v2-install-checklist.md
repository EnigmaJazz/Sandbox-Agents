# OpenCode V2 install checklist (owner steps, S17)

**Status: the cutover is complete (owner-attested, before 2026-11-01).** This page is retained as the completed cutover record and as the reproducible fresh-install procedure; it is no longer a list of pending work. Boxes ticked for the first time on 2026-11-01 say `owner-attested`; every other tick is an earlier pre-cutover record. Nothing is ticked for which neither the repository nor the owner attestation provides support. Target version **2.2.2** (decided 2026-10-29). V1 (port 4096, `~/.opencode`, `~/.config/opencode`) is retained for rollback and is not the working build.

The V2 files are S17 paths: the owner reads the exact bytes and installs them. Ongoing plugin and config updates after cutover follow the [V2 maintenance guide](opencode-v2-maintenance.md).

Branch: `refactor/p0-shared-tool-table`. Review base: `2d6e222` (the commit before the V2 work). Facts and evidence:
`docs/opencode-v2-discovery.md`; per-workstream notes: `docs/upgrades/opencode-v2.md`.

## 0. Before anything
- [x] V1 is healthy: `bash ~/ai-workspace/workflow_optimisation/verify-workflow.sh < /dev/null` passes.
- [x] Back up V1 data (the V1 data stays untouched, but a V2 first start may read it): `cp -a ~/.local/share/opencode ~/.local/share/opencode.bak-$(date +%Y%m%d)`.
- [x] Back up the OpenChamber settings: `cp -a ~/.config/openchamber ~/.config/openchamber.bak-$(date +%Y%m%d)`.
- [x] OpenChamber 1.24.2 is installed globally with Bun (`~/.bun/bin/openchamber` links into `~/.bun/install/global/node_modules/@openchamber/web`). The exact-version reinstall for rollback is `bun add -g @openchamber/web@1.24.2` (the global `package.json` has `^1.24.2`, which would allow a later 1.x). Do NOT accept OpenChamber's one-click "update to OpenCode 2".

## 1. Read the diff (14 files, about 1,440 lines)
```bash
cd ~/agent-sandbox-integration
git diff --stat 2d6e222..HEAD -- nono opencode/plugins-v2 scripts
git diff 2d6e222..HEAD -- nono opencode/plugins-v2 scripts      # the exact bytes you are installing
```
Read in this order, and stop at anything you do not understand:
1. `nono/profile/opencode-v2-secure.json`: the confinement. Check: port 4097; `$HOME/.claude` and `$HOME/.agents` denied; no V1 root granted; the V2 `config` root is `read` only (so the agent cannot rewrite its own guard). **Correction 2026-11-01:** the profile DOES grant project `.git` write, as a documented trade-off — the profile header (`nono/profile/opencode-v2-secure.json:5`) records that the gentle-ai review transport writes its frozen-git temp dir inside `.git` and that without it every lens refuses with `binding_mismatch`; `broker/src/gitguard.ts:4` states the same premise for the host-side guard. The compensating control is that the guard neutralizes or refuses execution-bearing repository-local git config at `spawnArgv`.
2. `scripts/secure-launcher-v2.conf` and `scripts/start-secure-opencode-v2`: the password comes from a 0600 file into the environment only; refusal rules; V1 binary refused.
3. `opencode/plugins-v2/00-routing-guard.ts` and `lib/guard-core.ts`: what is allowed or denied on every tool call.
4. `opencode/plugins-v2/sandbox-tools.ts` and `lib/v2-adapter.ts`: the sandbox tools and the approval mapping (`ctx.permission.assert`).
5. `opencode/plugins-v2/reviewer-relay-transport.ts` and `lib/relay-v2.ts`: the reviewer relay (shares the V1 `reviewer-relay-core.ts`, untouched).
6. `opencode/plugins-v2/config-fragments/*.jsonc`: permission rules (every tool has an explicit rule; three that V1 left to a default are now `ask`), role agents, relay agents.
7. `scripts/install-user-files-v2` and `scripts/rollback-v2`: what step 4 will write.

## 2. Check the tests still pass (no install needed)
```bash
cd ~/agent-sandbox-integration/broker && bun test                                       # whole suite
OPENCODE_V2_HOST_TEST=1 OPENCODE_V2_BIN=$HOME/opencode-v2-probe/prefix-2.2.2/node_modules/.bin/opencode2 bun test tests/v2-host.test.ts   # real V2, fake broker
```
Retained Q173 regression suites, by name: `broker/tests/q173-host-review-consent.test.ts`
(Q173-A broker consent), `broker/tests/host-tool-approval.test.ts` (Q173-B owner
prompt/assertion) and `broker/tests/v2-adapter.test.ts` (Q173-B V2 mapping).
Q173-C adds the effective-rule cases in `broker/tests/v2-config-fragments.test.ts`
and the gated owner-button cases in `broker/tests/v2-host.test.ts`. The host
suite is skipped visibly unless `OPENCODE_V2_HOST_TEST=1` and a V2 binary (not
`~/.opencode`) are present; a skip is not a pass and does not discharge the
deployment steps below.

On a machine that cannot write `/nonexistent`, `bun test` reports exactly three
pre-existing environment failures: `tests/staging-stage-ops.test.ts` (H4 ×2) and
`tests/gate-verdict-auto.test.ts` (`config: gateRouterAgents`), all
`EACCES: permission denied, mkdir '/nonexistent'`. They are unrelated to Q173-C
and are not a regression; do not silence them or widen permissions to make them
pass.

## 3. Install the V2 CLI into its own prefix
```bash
mkdir -p ~/.local/share/opencode-v2/prefix
npm install --prefix ~/.local/share/opencode-v2/prefix --no-audit --no-fund @opencode/cli@2.2.2
~/.local/share/opencode-v2/prefix/node_modules/.bin/opencode2 --version      # expect "opencode v2.2.2"
ls -l ~/.local/share/opencode-v2/prefix/node_modules/@opencode/cli-linux-x64/bin/opencode   # expect about 248 MB (248486064 bytes)
```
**Let the install finish (about 2 minutes) and do not interrupt it.** The platform binaries are about 250 MB each; an interrupted extraction leaves truncated files that crash with `Bus error`, and re-running `npm install` over them fails in the vendor postinstall ("Failed to install OpenCode") because it verifies the binary with `--version`. This happened once on 2026-10-29. If it does: `rm -r ~/.local/share/opencode-v2/prefix` and install again from scratch. If a future npm blocks the postinstall, `npm install-scripts approve @opencode/cli` is the documented fix.
Never run `opencode upgrade --major` or the curl installer: both replace V1.
- [x] Create the server password (0600, never printed): `umask 077; head -c 24 /dev/urandom | base64 > ~/.local/share/opencode-v2/server-password` — owner-attested.
- [x] Make `zod` resolvable from the V2 config root: `mkdir -p ~/.local/share/opencode-v2/config/opencode && npm install --prefix ~/.local/share/opencode-v2/config/opencode zod` — owner-attested.

## 4. Install the files (dry-run first)
```bash
cd ~/agent-sandbox-integration
bash scripts/install-user-files-v2              # dry-run: lists every file it would write
bash scripts/install-user-files-v2 --apply      # writes the 19 plugin files, the nono profile, and STAGES the fragments
```
It writes only under `~/.local/share/opencode-v2/` and `~/.config/nono/profiles/opencode-v2-secure.json`, backs up any differing file, and journals to `~/.local/state/opencode-sandbox/install-journal-v2.tsv`.
Undo: `bash scripts/rollback-v2 --apply` (reverses the latest install only; see `docs/operations.md`).

## 5. Build the V2 config root (derived from `global-config/`)
```bash
cd ~/ai-workspace/workflow_optimisation
python3 scripts/derive-v2-config.py --source global-config --sandbox-repo ~/agent-sandbox-integration \
  --target ~/.local/share/opencode-v2/config/opencode            # dry-run: lists what it would write, notes and warnings
python3 scripts/derive-v2-config.py --source global-config --sandbox-repo ~/agent-sandbox-integration \
  --target ~/.local/share/opencode-v2/config/opencode --apply    # writes; backs up differing files; never deletes
```
It writes `opencode.json` (plugin list as V2 `plugins` with `~x.y.z` ranges; the auto-update fork and `opencode-usage-total` dropped), `cli.json`, `AGENTS.md`, `systematic.jsonc`, `rate-limit-fallback.json`, `prompts/`, `skills/`, the repo's dual-mode `plugins/`, and a copy of the rate-limit fork under `vendor/`. Permissions are carried over from V1 unchanged.
- [x] Read the `note:` and `WARNING:` lines it prints. Decided: `opencode-usage-total` is retired on V2; the three live-only prompts are now in `global-config/prompts/`; the vision bridge is in `global-config/mcp/vision-bridge/` and runs from the V2 root with V2-owned auth and log paths. One warning remains: `gentle-orchestrator` has `host_review_start: allow` (V2 will not prompt for it). **Q173: this value is the defect; it MUST be `ask` in the deployed config — see step 5a.**
- [ ] The vision bridge reads its OpenAI token from the V2 data root (`~/.local/share/opencode-v2/data/opencode/auth.json`), not from V1's `auth.json` (the V2 profile does not grant the V1 data directory, deliberately). Log V2 into OpenAI once after the first start, or the bridge has no OpenAI leg. **Owner to confirm** whether this login has been done on the V2 data root; the repository cannot show it.
- [ ] The three sandbox fragments staged in step 4 are NOT merged by this script. The V1 policy already denies the sandbox and host tools globally and grants them per agent, which is stricter than the fragments; the fragments are the fallback reference. Do not merge them on top without comparing.
- [x] Check the running server (after step 7's start): one command, read-only, prints PASS or FAIL per check and never prints the password:
```bash
cd ~/agent-sandbox-integration && bun scripts/check-v2-stack.ts
```
  It reads `~/.local/share/opencode-v2/server-password`, asks the server at `http://127.0.0.1:4097` for its agents (`debug agents`) and plugins (`plugin list`), and checks: the orchestrator cannot use host `shell` or `edit`; secret reads are denied; the six `asi-review-*` relay agents exist as hidden subagents; all nine plugins are loaded (aft-opencode, astra-sol-upgrade, opencode-magic-context, rate-limit-fallback-mapped, systematic, workflow-health-check, sandbox-tools, routing-guard, reviewer-relay-transport) and none failed. Exit code 0 only if everything passes. The first run after a start waits up to two minutes while the packages install; options: `--wait SECONDS`, `--server URL`. A fresh install resolves each `~` range to the newest patch, so versions can be ahead of the reviewed pins (magic-context came up as 0.49.30); that is expected. It checks orchestrator permission rules, relay agent names and plugin names, **not the complete tool-ID set or file hashes**, so byte-level deployment verification is still open (tracked in `docs/TODO.md`, Tier 2).

### 5a. Q173 owner-consent deployment (owner-only; no test discharges these steps)

The owner button is only real if the deployed config keeps `host_review_start`
effectively `ask` and the V2 server actually asks. Tests can prove the repo
bytes and (gated) the host fixture; they cannot install, restart, or assert the
live prompt. Do this by hand, after step 5 has written the config root:

1. **Merge the three staged fragments into the built V2 config root** by hand
   (S17): `sandbox-permissions.jsonc`, `role-agents.jsonc`,
   `reviewer-relay-agents.jsonc`. Do this AFTER `derive-v2-config.py --apply`;
   that script writes `opencode.json` and would overwrite an earlier merge. Both
   the V1 fragment and the V2 fragment must say
   `"host_review_start": "ask"`; do not convert it to `allow` to silence a
   prompt.
2. **Restart the broker** so the applied broker slice is live:
   `systemctl --user restart sandbox-broker`.
3. **Restart OpenCode V2** so the installed plugins and merged config are live:
   `systemctl --user restart secure-opencode-v2.service`.
4. **Read the effective rule back manually — AFTER steps 2 and 3, never before.**
   A read taken before the restarts sees the old policy and can report a stale
   success. There is no `opencode debug permissions` command. Inspect the merged
   `opencode.json(c)` for any later rule that would win: a `permissions` array
   entry, a wildcard `* * allow`, a per-agent `permissions`/`tools` entry, or a
   per-resource allow. Then run
   `opencode2 debug agents --server http://127.0.0.1:4097` (the restarted
   server) and, for `gentle-orchestrator` and **every** agent that may call the
   tool, confirm the LAST matching `host_review_start` rule is `ask`.
   **Reconcile the step-5 warning that records `gentle-orchestrator` as
   `host_review_start: allow`:** that value is the defect this work unit
   removes; with it, V2 never prompts. Set it to `ask` in the deployed config,
   restart OpenCode V2 again, and re-read the effective rule.
5. **Check prompt behaviour by hand.** Start an ordinary review (not a Q162
   pre-approval). The prompt must show exactly
   `REVIEW CONSENT — OWNER ONLY — host_review_start` and `Approve only this
   review START; not sandbox_apply, host apply, commit, standing consent, or
   future retries. Tier 2 must not answer this prompt.` Reject it once: no
   provider START, no lineage ownership, and the tool result is a local
   `CONSENT_OWNER_DECLINED`/`CONSENT_OWNER_UNAVAILABLE` (never a void approval).
   Then approve one START and confirm exactly one run starts. `--auto`/yolo is
   not evidence for any of this.

**Still PENDING owner deployment (no test discharges these).** (a) A cancelled or
dismissed prompt and (b) a failed prompt transport: the harness cannot express
either, and neither is equivalent to `reject`. (c) The BL-1 void-continue
differential: with `--auto` active and no owner answer there must be NO granting
START, or a `CONSENT_OWNER_DECLINED`/`CONSENT_OWNER_UNAVAILABLE` fail-closed
refusal; the gated check is skipped without a V2 binary and a skip is not a pass.
(d) BL-3: the fixture answers through the permission API but does not render or
click the TUI, so exact on-screen rendering and the real owner click are Tier 2
PENDING (also `docs/config-manifest-host-tools.md`).

These are plain owner-deployment steps: the repository and its tests cannot
discharge them.

## 6. Install the unit (S17: `systemd-user/` is a protected path)
```bash
cp ~/agent-sandbox-integration/docs/secure-opencode-v2.service.template ~/.config/systemd/user/secure-opencode-v2.service
systemctl --user daemon-reload          # do NOT enable both units: it Conflicts= with secure-opencode.service (V1)
```
The guarded update job templates are `~/ai-workspace/workflow_optimisation/docs/systemd/v2-plugin-autoupdate.{service,timer}.template`: install them only after step 7 works.

## 7. First V2 start (this was the cutover step; V1 must be stopped, they conflict)
```bash
systemctl --user stop secure-opencode.service        # V1 off (rollback: start it again)
systemctl --user start secure-opencode-v2.service
journalctl --user -u secure-opencode-v2.service -n 50
```
Status: steps 3–7 were performed by the owner before 2026-11-01 (owner-attested). The manual gates below are the user-owned acceptance list in `docs/manual-verification.md`; this page does not certify them, and which gates have been signed off is an owner record.

Then run the manual gates on V2 (the list in `docs/upgrades/opencode-v2.md`, "Cutover" step 2): host read routing and mutation blocking, lazy worker activation, `sandbox_edit`, `sandbox_apply` approval with the full preview, a `host_git_commit` approval, native review end to end (needs the broker and `gentle-ai` v4), Code Mode cannot bypass approval, no `~/.claude` content visible.
Approval details in the TUI: the V2 prompt shows only `Call tool <name>` for a plugin tool. Add the absolute path of
`opencode/tui-plugins/permission-details` in this checkout to `plugins` in `~/.config/opencode/cli.json`, then start the TUI
again. The panel above the prompt shows the request metadata. The plugin runs in the TUI client, outside the sandbox, so
its folder is a protected path (S17). It never answers a request. If `~/.config/opencode-sandbox/broker.env` sets
`BROKER_PROTECTED_SECURITY_FILES`, add `opencode/plugins-v2/**` and `opencode/tui-plugins/**` to that list: it replaces the default list.

After the first TUI start: confirm `cli.json` has no V1-only plugins, run `herdr integration status`.

## Rollback at any point
`systemctl --user stop secure-opencode-v2.service && systemctl --user start secure-opencode.service`, then `bash scripts/rollback-v2 --apply` if you want the latest install reversed (`docs/operations.md`). V1 data is untouched; restore `~/.local/share/opencode.bak-*` only if V2 changed it.
