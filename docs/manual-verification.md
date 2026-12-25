# Manual verification — Gates 0–14

Status: the OpenCode V2 cutover is complete (owner-attested, before
2026-11-01). Manual gate sign-off remains user-owned; do not infer completion
from this document. The V2 gates to perform or review are listed in
[`docs/upgrades/opencode-v2.md`](upgrades/opencode-v2.md), **Cutover, step 2**.
Per SYSTEM_PROMPT.md §27, agents must never self-certify a manual gate.

## Open checks, sorted and closed 2026-12-25

An agent sorted the 35 unticked checks below against the live setup, the logs and the tests. This is
evidence, not sign-off: **the agent signed no gate; only the owner signs.** On the same day, the
owner decided all 35: 29 accepted and 6 retired without a pass. Checks are numbered in
the order in which they appear in each gate. Gates 0, 1, 3 to 8 and 14 have no open check.

Live setup on 2026-12-25: OpenCode V2 2.5.1 on port 4097, reviewer server on 4198, OpenChamber 2.7.3 on
8789, gentle-ai 5.3.0, nono 0.74.0. The V1 service (`secure-opencode.service`) is inactive and disabled.

### A. Out of date: retired by the owner on 25/12/26 (4 checks and Gate 11)

These checks did not pass. They no longer apply, so their boxes stay unticked. No other check is open.

| Check | Reason |
|---|---|
| Gate 9.1 | It names port 4096 (V1). V2 uses 4097, and one process listens there. |
| Gate 9.3 | It names OpenChamber 1.18.4 and the V1 attach method. `scripts/start-openchamber-v2` replaced it. |
| Gate 12, precondition 1 | It names gentle-ai 5.0.0. The host has 5.3.0. |
| Gate 12, precondition 4 | It is about past `gentle-ai sync` runs, and nobody can prove it now. Preconditions 2 and 3 check the result. |
| Gate 11 (no boxes) | It installs the relay into the V1 plugin folder. Gates 12 to 14 cover V2. |

### B. Accepted by the owner on 25/12/26 from this evidence and weeks of normal use (25 checks)

Test names are in `broker/tests/`. The full suite passed on 2026-12-24 (3802 tests, and 614 in
`v2-reviewer-server.test.ts`, at umask 0002 and 0022). Tests use fixtures. They are not a live observation.

| Check | Evidence |
|---|---|
| Gate 2.2, 2.3 | The installed `opencode-v2-secure` profile is valid and byte-identical to the repository. Checked again after the profile install on 25/12/26. |
| Gate 9.2 | Live: OpenChamber runs, and the only OpenCode servers are main V2 and the reviewer. `v2-openchamber-launch.test.ts`: skip-start attach, and refusal of a server that is not under nono. |
| Gate 12, precondition 3 | Live: the upstream transport file is not in the V2 plugin folder. |
| Gate 12, precondition 5 | Live: `scripts/install-user-files-v2 --dry-run` reports the relay files unchanged. |
| Gate 12, precondition 6 | Live: the V2 `opencode.json` has all six `asi-review-*` agents. |
| Gate 12, live check 1 | Live: native reviews completed on V2 between 12/12 and 23/12/26. `reviewer-relay-transport.test.ts` covers the nonce. No separate live record for the refuter and validator was found. |
| Gate 12, live check 2 | `v2-reviewer-relay.test.ts`, `v2-reviewer-settlement.test.ts` T5. |
| Gate 12, live check 3 | `reviewer-relay-transport.test.ts` (malformed frame, missing envelope, partial frame, premature EOF, nonzero exit); `v2-reviewer-production.test.ts` P6b to P6d. |
| Gate 12, live check 4 | Gate 14 item 8, ticked by the owner (live canaries). Failure and interruption: tests only (`v2-reviewer-production.test.ts` P9, `v2-reviewer-settlement.test.ts` T5). |
| Gate 12, live check 5 | `v2-reviewer-relay.test.ts` (ordinary subagents unchanged). V1 is not in use. |
| Gate 13.1 | `v2-reviewer-server.test.ts` group I: anchor presence and content, `--apply` scope, no secret path in the plan. |
| Gate 13.2 | Group I: recorded backup, drift report, C3-1 (symlinked, foreign and altered backups). |
| Gate 13.3 | Group I: "underivable plan". |
| Gate 13.4 | Group I: R3-1 (unsafe backup store, install and rollback). |
| Gate 13.5 | Group I: C3-T2 (0755 is reviewer-only). |
| Gate 13.6 | Group I: C3-T2 (launcher and confs not installed). Group L: V07. |
| Gate 13.7 | Group E: hostname, root overlap, port in use. Groups L and M: symlinked component, extra discovery file. |
| Gate 13.8 | Group F: ambient environment dropped. |
| Gate 13.9 | Group F: no secret in nono's environment or argv. Group L: C2-2. |
| Gate 13.10 | Groups B and D. Live: the reviewer log shows `[reviewer-isolation] armed=true`. |
| Gate 13.11 | Group E: credential source inside a reviewer or main grant. |
| Gate 13.12 | Group Z3: N7b. |
| Gate 13.13 | Group E: dispatch refusal and its positive control. |
| Gate 13.14 | Gate 14 item 11a, ticked by the owner. |

### C. Decided by the owner on 25/12/26 (6 checks)

| No. | Check | Action |
|---|---|---|
| N1 | Gate 2.1 | **Accepted by the owner on 25/12/26** for the V2 profile. Write access to `.git`, `.atl` and `.codegraph` in project folders is an accepted trade-off. The grants for three removed worktrees were deleted on the same day. |
| N2 | Gate 10.1, 10.2 | **Retired by the owner on 25/12/26.** Security reviews were done for each risky change only. |
| N3 | Gate 10.3 | **Accepted by the owner on 25/12/26.** The seven placeholder tests were removed. The staging suite now uses the prepared worker disk, and the integration suite removes only its own workers. Use `./tests/` in the command, because `tests/` also selects `broker/tests/`. |
| N4 | Gate 10.4 | **Accepted by the owner on 25/12/26** from normal V2 use. The evidence is at the check. |
| N5 | Gate 12, precondition 2 | **Done on 25/12/26.** The file is in `~/orca/archive/v1-plugin-2026-12-25/`. A later `gentle-ai sync` can install it again. |

Three security tests failed on 2026-12-25 because their expectations were old. They did not show an open
hole. The tests now check the current behaviour:

- "unknown operations": the broker refuses the operation with the code `validation`, not `state`.
- "exec argv": quoted shell characters are permitted in worker commands since `d09c00d5`. The test now
  checks that such a command never runs on the host when the session has no worker.
- "oversized request line": the limit follows the largest permitted payload (`maxRequestLineBytes` in
  `broker/src/server.ts`, about 24 MiB). The broker refuses that line only, and the connection stays usable.

### V2 cutover list (`docs/upgrades/opencode-v2.md`, Cutover, step 2)

| Check | Evidence |
|---|---|
| Host read routing and mutation blocking | `v2-host.test.ts` (gated, 24 pass on 24/12/26) |
| Lazy worker activation | `tests/integration/`, 7 of 7 on 25/12/26 |
| `sandbox_edit` keeps the mode | `sandbox-file-integrity.test.ts` |
| `sandbox_apply` approval | `v2-host.test.ts`; live `applyResult` on 22/12/26. The full preview was not observed again. |
| `host_git_commit` approval | Live `gitCommit` on 22/12/26 |
| Native review end to end | Live approval and acknowledgement on 23/12/26 |
| Code Mode cannot bypass approval | `v2-host.test.ts` (Code Mode `execute` is refused) |
| No `~/.claude` content visible | `nono why --profile opencode-v2-secure --path ~/.claude/CLAUDE.md --op read` answers DENIED |

## Gate 0 — Discovery ✅ (completed)

Historical discovery snapshot `docs/discovery-report.md` (2026-08-15): opencode 1.18.18, nono 0.73.0,
msb 0.6.9, OpenChamber 1.18.4, host 16 CPU / 29 GiB RAM, KVM OK, ports,
profiles, plugin API verified. **No changes were made during discovery.**

## Gate 1 — Initial repository review (historical checklist)

Verify:

```sh
cd /home/james/agent-sandbox-integration
git status                        # only repo-local changes
cd broker && bun test             # unit tests: must pass without msb/nono/opencode
bun build --target=bun src/main.ts --outdir /tmp/build-check   # compiles
```

Checklist:

- [x] No files created outside this repository
- [x] No sudo/install/service/systemd/config changes performed
- [x] No credentials or tokens anywhere in the repo
- [ x] `bun test` record from the initial repository review
- [x] nono profile validates: `nono profile validate nono/profile/opencode-secure.json`
- [x] nono dry-run shows the intended capability table:
      `nono run --dry-run --profile nono/profile/opencode-secure.json -- true`
- [x] Review `docs/threat-model.md` residual risks
- [x] Approve → proceed to Gate 2

## Gate 2 — nono profile generated and validated

```sh
mkdir -p ~/.local/share/opencode-sandbox-control
scripts/install-user-files            # dry-run first; then review diffs
nono profile validate ~/.config/nono/profiles/opencode-secure.json
nono profile show opencode-secure
nono profile diff opencode-secure <everyday-profile>
nono run --dry-run --profile opencode-secure -- true
```

Checklist (user):

- [x] Resolved capability table matches intent: control dir RW, project roots
      RO, provider domains + localhost proxy ports only — **accepted by the owner on 25/12/26** for
      `opencode-v2-secure`, with write access to `.git`, `.atl` and `.codegraph` in project folders
- [x] Finalize placeholder grants (project roots, reference roots, domains)
- [x] Approve and install (`install-user-files --apply`)

## Gate 3 — Microsandbox manually verified

**Status: PASSED (user-certified 2026-08-16)** — `scripts/gate3-msb-verify`
16/16 on both host environments. Findings resolved in `ef208e2`, `b837aa5`,
`9518d5b`, `b643dc1` (see findings below).

Drafted 2026-08-15 against msb v0.6.9 (verified via `msb create --tree` and
live Gate 3 runs). Values mirror the broker policy (`broker/src/config.ts`:
image `debian`, 2 vCPU / 2 GiB, deny-by-default network). Run via
`scripts/gate3-msb-verify` for PASS/FAIL output.

### Gate 3 findings resolved (2026-08-15)

1. **F1 /dev/kvm passthrough (S11):** msb exposes the HOST `/dev/kvm`
   (major:minor 10,232) into the guest, mode 600 root:root; `--rm /dev/kvm`
   does NOT remove it. Guest root can open it (nested KVM). **Mitigation:**
   the broker runs every worker command as `-u nobody` (non-root) — verified
   the guest node denies non-root opens. `broker/src/config.ts`
   `resource.workerUser`.
2. **F2 conf schemas (step 7 proof point):** the broker's generated confs were
   invalid for msb 0.6.9. Corrected shapes now locked by unit tests:
   - `runtime.conf`: `{"security":"restricted","workdir":"/work"}`
     (`capabilities` is not a field)
   - `net.conf`: `{"policy":"none"}` (enum `none|public|open`; `mode` is not
     a field)
   - `resource.conf`: `{"cpus":2,"memory":"2048M"}` (`cpus` plural;
     memory is a SIZE STRING)
   - `fs.conf`: `{}` (only `mounts|patch_files|patches`; no `workdir`)
   - `secret.conf`: `{}` (unwrapped — no `secrets` wrapper)
   - plus argv `--mkdir /work` (workdir must exist in the guest)
3. **F3 copy symlink policy:** `msb copy` refuses symlinks escaping the
   destination (`os-release -> ../usr/lib/os-release`) — security-positive;
   probes must copy regular files.
4. **Probe corrections:** debian image ships its own empty `/home` (probe
   `/home/james`); exec needs explicit `-w` (create-time `-w` is
   interactive-only); guest has own subnet routes by design (functional
   network check = reachability, e.g. `getent`).

```sh
# 0) Preconditions
msb doctor                          # all ✓; KVM read/write for user — UNCHANGED
msb image list                      # debian present (47 MiB)

# 1) Throwaway sandbox — CLI-flags form (proves msb itself + broker policy values)
mkdir -p /tmp/gate3
msb create -n gate3-smoke debian \
  -c 2 --max-cpus 2 -m 2G --max-memory 2G \
  --no-net -w /work --mkdir /work -H gate3-smoke

# 2) It is running
msb list | grep gate3-smoke
msb status gate3-smoke

# 3) Exec works; workdir is /work
msb exec gate3-smoke -- pwd                  # expect /work
msb exec gate3-smoke -- cat /etc/os-release

# 4) Isolation: the host is NOT mounted (S11)
msb exec gate3-smoke -- ls /home             # expect: no such dir
msb exec gate3-smoke -- test -e /dev/kvm && echo KVM-EXPOSED || echo KVM-NOT-EXPOSED
msb exec gate3-smoke -- test -S /var/run/docker.sock && echo DOCKER-EXPOSED || echo DOCKER-NOT-EXPOSED

# 5) Network deny-by-default (S12): guest routes are its own subnet; the
#    functional check is reachability
msb exec gate3-smoke -- sh -c 'wc -l < /proc/net/route'   # informational
msb exec gate3-smoke -- getent hosts 100.90.20.31        # expect failure/timeout

# 6) Copy round-trip (regular file — msb refuses symlink escapes)
msb exec -w /work gate3-smoke -- sh -c 'echo gate3 > /work/copy-probe.txt'
msb copy gate3-smoke:/work/copy-probe.txt /tmp/gate3/copy-probe.txt && cat /tmp/gate3/copy-probe.txt
msb copy /etc/hostname gate3-smoke:/tmp/hostname

# 7) Broker-shaped conf files — corrected schemas (see findings above)
printf '{"security":"restricted","workdir":"/work"}' > /tmp/gate3/runtime.conf
printf '{"policy":"none"}' > /tmp/gate3/net.conf
printf '{"cpus":2,"memory":"2048M"}' > /tmp/gate3/resource.conf
printf '{}' > /tmp/gate3/fs.conf
printf '{}' > /tmp/gate3/secret.conf
msb create -n gate3-conf-test debian \
  --conf /tmp/gate3/runtime.conf \
  --net-conf /tmp/gate3/net.conf \
  --resource-conf /tmp/gate3/resource.conf \
  --fs-conf /tmp/gate3/fs.conf \
  --secret-conf /tmp/gate3/secret.conf \
  -c 2 --max-cpus 2 --mkdir /work
msb status gate3-conf-test
msb exec -w /work gate3-conf-test -- pwd               # expect /work
# KVM mitigation: non-root guest user cannot open /dev/kvm
msb exec -u nobody gate3-conf-test -- sh -c 'exec 3<>/dev/kvm 2>/dev/null && echo KVM-OPENABLE || echo KVM-NOT-OPENABLE'

# 8) Cleanup
msb stop gate3-smoke gate3-conf-test
msb remove gate3-smoke gate3-conf-test
msb list                                      # empty
```

Checklist (user):

- [x] Worker image pinned in broker config; LLM cannot choose (S11) —
      `broker/src/config.ts` `workerImage`; `msb.ts` never accepts a caller image
- [x] Network deny-by-default confirmed (no LAN/metadata/socket) — steps 1/5/7
- [x] `/dev/kvm` access unchanged (already user-accessible per discovery) — step 0
- [x] Step 7 conf-file create succeeds (broker schema proof point)

## Gate 4 — Broker unit/security tests

```sh
cd broker && bun test
SANDBOX_GATED_TESTS=security bun test tests/security/   # broker live
```

Checklist:

- [x] All unit tests pass
- [x] Security suite passes (secret protection, OAuth absence, host escape,
      LAN isolation, fail closed, divergence, argument attacks)
- [x] Plugins loaded in opencode: verify `tool` hook + `ctx.ask()` signature
      against installed 1.18.18 (plugins/README.md)
- [x ] systemd unit reviewed and enabled (user action):
      `systemctl --user enable --now sandbox-broker`

## Gate 5 — Throwaway-project lazy sandbox test

**Status: prepared 2026-08-16** — implementation in `21ff185`; integration
suite 7/7 (my run). User-certify by running:

```sh
# 0) build the prepared worker disk (debian + git), if not already present
scripts/build-worker-image

# 1) the Gate 5 suite (spawns its own test broker + throwaway project)
SANDBOX_GATED_TESTS=integration bun test tests/integration/
```

Checklist (user):

- [ x] Read-only investigation created **zero** workers
- [ x] First write/bash created **exactly one** worker; reuse; session
      separation; read switch; external read works; external write fails
- [x ] Host project untouched after sandboxed writes

Findings resolved during preparation: prepared-worker-disk lifecycle
(template cloned per worker; msb writes the root-disk file; never fsck the
copied upper.ext4 — host e2fsck corrupts it), guest-fs boot/read races
(waitReady + bounded prep retry; fetch without `-q`), non-root file modes
(host-tmp 0644), snapshot must be awaited before createWorker.

## Gate 6 — Git result round-trip

```sh
SANDBOX_GATED_TESTS=integration bun test tests/integration/   # + git round-trip cases
```

Checklist:

- [x ] Baseline B under `refs/opencode-sandbox/baseline/<id>`; user branch and
      index untouched
- [ x] Result bundle imports under `refs/opencode-sandbox/result/<id>`
- [ x] `git apply --check` + apply of B→C delta; host tree correct
- [ x] Divergence refusal works (S16)

## Gate 7 — OAuth/subagent isolation

Checklist:

- [x] Worker contains no `auth.json` and no provider env (S8/S9)
- [x] Subagent sessions map to their own workers; no cross-session access
- [x] auth.json not readable through model-facing read tools (S7)

## Gate 8 — Parallel worker isolation

Checklist:

- [x] Two concurrent sessions → two workers, no interference (§28)
- [x] Pool budget respected; exhaustion rejects cleanly (§22)

## Gate 9 — OpenChamber integration

```sh
scripts/start-openchamber
```

Checklist:

- [ ] **RETIRED 25/12/26 by the owner, not passed** (V1 port; V2 uses 4097): Exactly one intended server on 127.0.0.1:4096 (spec §23)
- [x] OpenChamber attaches to it; no second server spawned
- [ ] **RETIRED 25/12/26 by the owner, not passed** (V1 attach method; `scripts/start-openchamber-v2` replaced it): `OPENCODE_PID` attach mechanism re-verified against OpenChamber 1.18.4

## Gate 10 — Adversarial security acceptance

- [ ] **RETIRED 25/12/26 by the owner, not performed** (each risky change had its own security review; nobody reviewed the whole system in one review): §29 adversarial review performed by a separate reviewer agent/model
- [ ] **RETIRED 25/12/26 by the owner, not performed** (it depends on the §29 review): All high/critical findings resolved
- [x] `SANDBOX_GATED_TESTS=all bun test ./tests/` green — **accepted by the owner on 25/12/26**: 33 pass, 0 fail, with real workers
- [x] Success condition from §33 demonstrated end-to-end with a human — **accepted by the owner on 25/12/26**
      from weeks of normal V2 use. Broker log: 41 sessions edited in a worker, ran commands there and then applied
      the result to the project (13/12/26 to 22/12/26), and 33 service-log reads succeeded. The log does not show
      which commands were tests. No record was found of the CPU temperature or service restart examples.

## Gate 11 — Reviewer relay transport (S17, MANUAL — user completes)

Status: **RETIRED 25/12/26 by the owner, not passed.** It covers V1 only; Gates 12 to 14 cover V2. Agents produced the reviewed package and
ran the unit and build gates below; the USER performs every install step. Per
AGENTS.md constraint 3, agents never self-certify a manual gate.

```sh
cd /home/james/agent-sandbox-integration
git status                                  # only repo-local changes
cd broker && bun test                       # unit tests must pass
bun build --target=bun src/main.ts                       # must compile
```

```sh
# Install (USER, after reviewing the S17 diff):
#   1. copy opencode/plugins/reviewer-relay-transport.ts
#        -> ~/.config/opencode/plugins/reviewer-relay-transport.ts
#   2. merge the "agent" block from
#        opencode/config-fragments/reviewer-relay-agents.jsonc
#      into ~/.config/opencode/opencode.json
#   3. restart secured OpenCode
#   4. run ONE reviewer Task targeting asi-review-risk and confirm it completes
```

Rollback: remove the installed plugin file and the six `asi-review-*` agent
entries, then restart. The previous loud `binding_invalid` refusal returns; no
persisted schema changes remain.

## Gate 12 — V2 reviewer relay isolation and background capture (S17, MANUAL — user completes)

Status: **installed and in use. Accepted by the owner on 25/12/26; preconditions 1 and 4 are retired.** Gate 11 covers the V1 entry; this gate is
the V2 entry and is NOT satisfied by V1 results. Agents ran the unit and build
gates below; the USER performs every install and live-transport step. Per
AGENTS.md constraint 3, agents never self-certify a manual gate.

```sh
cd /home/james/agent-sandbox-integration
git status                                   # only repo-local changes
cd broker && bun test                        # unit tests must pass
bun build --target=bun src/main.ts           # must compile
```

Preconditions (USER):

- [ ] **RETIRED 25/12/26 by the owner, not passed** (the host has 5.3.0): gentle-ai upgraded to the approved 5.0.0 at the agreed window
- [x] `ls ~/.config/opencode/plugins/opencode-review-transport.ts` reports No such file — file moved to `~/orca/archive/v1-plugin-2026-12-25/` on 25/12/26 with the owner's approval
- [x] `ls ~/.local/share/opencode-v2/config/opencode/plugins/opencode-review-transport.ts` reports No such file
- [ ] **RETIRED 25/12/26 by the owner, not passed** (past runs cannot be proved; preconditions 2 and 3 check the result): no unscoped `gentle-ai sync` was run into either plugin root
- [x] V2 entry, `lib/relay-v2.ts` and shared `lib/reviewer-relay-core.ts` installed into the V2 plugin root (exact reviewed bytes)
- [x] six `asi-review-*` agents merged from the V2 fragment into the V2 `opencode.json`

Live checks (USER, one reviewer Task per lens):

- [x] a real V2 reviewer Task reaches the provider child: start, one prompt, one complete, one result; the completion nonce equals the provider prompt nonce — limit: no separate live record for the refuter and validator
- [x] provider refusals (capability unavailable, wrong relay declaration, agent mismatch) surface a typed refusal, never reviewer prose
- [x] malformed frame, missing materialization envelope, missing END, premature EOF and nonzero exit all refuse closed
- [x] no reviewer prompt or result bytes appear in main logs, Magic Context, a main reviewer session, a Job or a `<subagent>` report at success, failure and interruption — limit: only tests cover failure and interruption
- [x] V1 `review-*` lanes and ordinary subagents stay disjoint and unchanged after the V2 install

Rollback: remove the installed V2 entry and its two library files from the V2
plugin root and restart; V1 stays untouched. Do not restore the upstream
`opencode-review-transport.ts` — a local relay is not an acceptable review path.

## Gate 13 — dedicated reviewer server: isolation, refusal matrix and readiness (S17, MANUAL — user completes)

Status: **installed and in use. Accepted by the owner on 25/12/26 (evidence: "Open checks", group B; mostly tests, not live observations).** Every artifact below is S17 source for the
USER to review, install and start; no agent installs, enables, starts or restarts
any of it, and no agent certifies this gate. Agents ran the unit/build gates.

```sh
cd broker && bun test                              # includes tests/v2-reviewer-server.test.ts
bun build --target=bun src/main.ts
```

Artifacts (all S17):

- `scripts/start-secure-opencode-v2-reviewer` and `scripts/secure-launcher-v2-reviewer.conf`
- `systemd-user/secure-opencode-v2-reviewer.service`
- `nono/profile/opencode-v2-reviewer-secure.json`
- `opencode/plugins-v2/reviewer-server-isolation.ts` + `opencode/plugins-v2/lib/reviewer-isolation-policy.ts`
- install/rollback support in `scripts/install-user-files-v2` and `scripts/rollback-v2`

Behaviour the USER should observe before enabling anything:

- [x] `scripts/install-user-files-v2 --mode reviewer --list-plan` names only reviewer
      artifacts and no secret path, and `--apply` refuses unless the owner-projected
      `config/opencode/opencode.json` exists in its canonical root and the projection
      anchor is a regular, owner-controlled, non-symlinked file whose byte STREAM equals
      `q178-reviewer-projection/v1` followed by exactly one LF (compared directly, NUL-safe;
      a bare, whitespace-padded, NUL-suffixed, aliased or group/other-writable marker is
      refused). The RAW absolute reviewer root must also equal its own canonical value
      before anything is written, so `..`, a redundant slash or a symlinked component is
      refused even when it resolves to the same tree. `--list-plan` remains side-effect-free
      and does not require the anchor.
- [x] `scripts/rollback-v2 --mode reviewer` acts only on destinations in the reviewer
      installer plan. It restores the EXACT backup recorded in each journal row only when
      that backup is the canonical, owner-controlled `<reviewer root>/backups/` file bound
      to that destination and its bytes still match the separate creation digest recorded
      beside it. A missing, aliased, foreign, group/other-writable or altered backup — or a
      backup row with no digest — leaves the managed file unchanged and reports the refusal.
      A hand-edited managed file is reported as drift instead of being deleted.
- [x] With the installer or its conf removed from the scripts location, the pinned
      underivable-plan case behaves correctly: even with an otherwise-actionable journal row
      (matching file and digest), `scripts/rollback-v2 --mode reviewer --apply` exits
      NONZERO and changes nothing. Recover by restoring the reviewed plan inputs and
      previewing again; never clean up from the journal alone. Removing the reviewer
      projection alone does NOT make the plan underivable (`--list-plan` still derives it).
- [x] An EXISTING `<reviewer root>/backups/` store that is a symlink, a
      non-directory, or has any group/other permission bit makes
      `scripts/install-user-files-v2 --mode reviewer --apply` refuse with a
      corrective diagnostic and ZERO install or journal writes. `scripts/rollback-v2
      --mode reviewer --apply` also refuses before restoring when that store is
      unsafe, leaving the managed file as-is. A safe 0700 store still installs,
      launches and restores. An existing group/other-writable reviewer plugin
      directory, or a byte-identical destination with a group/other-writable mode,
      is likewise refused and never silently chmod'ed.
- [x] The 0755 directory override is reviewer-only: a main-mode install
      (`--apply` without `--mode reviewer`) still honours the caller's umask, so
      `umask 0077` yields a 0700 main plugin directory, while the reviewer branch
      creates its plugin tree 0755 by explicit mode.
- [x] The installer does not deliver the reviewer launcher or its two confs. If the owner
      installs them by hand, `chmod 0755` the scripts directory and launcher and `chmod 0644`
      both confs and the profile; the launcher's V07 gate refuses a group/other-writable
      launcher directory or conf.
- [x] the launcher refuses a non-loopback hostname, a symlinked reviewer root, a root that
      overlaps a main root in EITHER direction, a reviewer subtree that resolves outside
      the root, a missing/foreign plugin in the reviewer `plugins/` directory, and a port
      already held by another listener
- [x] the launcher rebuilds the sandboxed server's environment (`env -i` + an explicit
      allowlist): no ambient main config, plugin variable, proxy setting or model reaches it
- [x] no secret value appears in any argv, in nono's own environment, or in the journal:
      the pool key is read outside the sandbox and handed to the wrapper on a here-string,
      and the server password is read inside from its single-file grant
- [x] the isolation hook arms only inside the canonical reviewer roots and throws for EVERY
      `tool.execute.before`, including built-ins and future tools
- [x] the launcher refuses (exit 6) a pool-key source inside any grant of the reviewer
      profile or of the main `opencode-v2-secure.json` profile
- [x] after a normal relay event is accepted, a change to the reviewer config bytes makes the
      next event refuse, although the published readiness record is unchanged
- [x] `scripts/start-secure-opencode-v2-reviewer --dispatch` refuses (exit 8) with its fixed
      readiness refusal while the same fixture starts normally without the flag. The binary's
      own `--version` pin is never accepted in place of readiness.
- [x] **Pin 2.5.1 (owner decision 10/12/26).** The installed binary prints `opencode v2.5.1`,
      and the launcher and installer accept it as `2.5.1`. Before the pin is trusted, observe
      again on 2.5.1 what was observed on 2.3.2:
      - S0b/S0c: the confined reviewer server reaches nothing outside its roots and allowlist;
      - S0d: plugin init is lazy (none at `serve` start, on `/api/info` or on session create),
        and the first prompt in the fixed location starts it once for each generation;
      - the warm-up wire shape (the launcher's PINNED V2 WIRE SHAPE block and fixture
        `q178-warmup-wire-v1.json`) is unchanged.

Not claimed here: **attestation in production.** S2a publishes the measured readiness record
at warm-up. When this gate was written, the main relay passed `UNAVAILABLE_SWEEP` and nothing was
dispatched. Gate 14 item 12 (owner acceptance) opened dispatch later. A version string is not readiness, and no HTTP endpoint (`/api-version`,
`/api/info`) is consulted for the pin.

Rollback: stop the reviewer unit if the USER enabled it, then
`scripts/rollback-v2 --mode reviewer --apply`. Reviewer data, the secrets directory and the
credential source are never touched by rollback.

## Gate 14 — reviewer ownership gate and orphan closure (S17, MANUAL — user completes)

Status: **complete; the owner ticked every item (12/12/26, commit `80424695`).** Each item is
owner-observed. No agent certifies this gate, and no agent removes `UNAVAILABLE_SWEEP`.
Unit gates only (not installed proof): `cd broker && bun test`, which includes
`tests/v2-reviewer-sweep.test.ts` and `tests/v2-reviewer-invocation.test.ts` (Tier 2 runs it at umask
0002 and 0022 before each owner commit).

- [x] 1. The read-tool deny on `~/.local/share/opencode-v2/state/q178-relay-owner/` is observed
      live, with a sibling-file control that is still readable.
- [x] 2. The **effective merged** permission set in the installed V2 `opencode.json` (manual
      merge, `secure-launcher-v2.conf:67`) contains both deny patterns, and a read attempt from
      the installed main agent is refused.
- [x] 3. A real `flock` is held on `lease` for the serving lifetime and is **not inherited** by
      the confined child (`/proc/<pid>/fd`).
- [x] 4. Lease and fence are provisioned, a detector positive is seen, and a fence record
      survives a hard kill.
- [x] 5. A second owner is refused, and a replaced lease inode is detected.
- [x] 6. A dirty fence refuses dispatch, and the real fd shows `O_CLOEXEC` and `O_NOFOLLOW`.
- [x] 7. Restart recovery with `owner-confirmed-termination` works, and its `startID` is
      bound against the **fence** record.
- [x] 8. Magic Context ingests nothing: canaries in prompt and result do not appear in the main
      Magic Context store or history, and a positive-control canary that passed through normal
      main ingestion is found.
- [x] 9. A real sweep closes active and unprompted orphans; only content-free counts are logged.
- [x] 10. An orderly stop returns launcher status 0.
- [x] 11. On the pinned host, a refusing gate stops dispatch and inference, and a replaced
      executor (row G1i) cannot open the context hook.
- [x] 11a. **Pin 2.5.1.** The Gate 13 pin item passed on the installed 2.5.1 binary: S0b/S0c
      isolation and S0d lazy plugin init are observed again, and the session wire matches the
      fixtures `q178-s4-session-wire-v1.json` and `q178-s4-readback-wire-v1.json`.
- [x] 11b. An unanswered prompt (a stopped listener after the prompt POST) leaves the fence
      unretired and settles `cleanup_blocked`; only owner-confirmed termination, a new attested
      generation and a full sweep clear it.
- [x] 12. **Owner acceptance:** the owner records here that item 2 passed and that opening
      dispatch is authorized. This is the precondition for `openingPermitted()`.
.
