# Config manifest — host tools, plugins, agents, and permissions

## 1. Purpose

This document is a **handover manifest** for the workspace that manages the
OpenCode configuration (`~/.config/opencode/opencode.json`, the plugins
directory, and the nono profile). That workspace runs a config verifier that
**reverts any `opencode.json` change it does not recognise**, so every plugin
file, agent definition, and permission entry that the `agent-host-tools` and
`reviewer-relay-transport` changes require must be listed here precisely, with
its source. It is a description of the required surface, not an installer:
**nothing in this document is to be applied automatically**, and the
`opencode/config-fragments/**` files it describes are still `NOT INSTALLED`
manual-merge fragments (`opencode/config-fragments/sandbox-permissions.jsonc:5-7`,
`opencode/config-fragments/reviewer-relay-agents.jsonc:4-6`). Only the plugin
files in section 2 are plain copy installs; everything else is a manual merge
reviewed by the user.

Scope of verification: every claim below cites a repo `file:line` or quotes the
exact source text. Where the live host state could not be read, the item is
marked **unconfirmed** in section 8 rather than guessed.

**Apply-ready appendix:** Appendix A at the end of this document holds paste-ready
merge blocks for the six relay agents and the global permission map (A.1-A.6).

---

## 2. Plugin files

OpenCode 1.18.x loads **every top-level `.ts`/`.js` file directly inside
`~/.config/opencode/plugins/`** without a `plugin`-array entry. The live config
confirms this: its `plugin` array lists only npm packages, one directory-index
`file://` entry, and an auto-update dist — it does **not** list
`sandbox-tools.ts`, `routing-guard.ts`, `reviewer-relay-transport.ts`,
`opencode-review-transport.ts`, or `sdd-task-result-artifacts.ts`, all of which
are present in the plugins directory
(`~/.config/opencode/opencode.json:1622-1629`). The only local plugin that needs
an explicit `file://` entry is `opencode-rate-limit-fallback-mapped/index.ts`
because it is a **directory** index, not a top-level file
(`~/.config/opencode/opencode.json:1626`). So the five files below need **no
`plugin`-array entry**; they need to be present at the installed path.

| Repo path | Installed path | State |
|---|---|---|
| `opencode/plugins/sandbox-tools.ts` | `~/.config/opencode/plugins/sandbox-tools.ts` | Already installed (present on host; covered by `scripts/install-user-files:110`) |
| `opencode/plugins/routing-guard.ts` | `~/.config/opencode/plugins/routing-guard.ts` | Already installed (present on host; covered by `scripts/install-user-files:110`) |
| `opencode/plugins/reviewer-relay-transport.ts` | `~/.config/opencode/plugins/reviewer-relay-transport.ts` | Present on host, but **not covered** by `scripts/install-user-files` step 4 (`scripts/install-user-files:110`) or `scripts/rollback:37` — new relative to the installer |
| `opencode/plugins/lib/broker-client.ts` | `~/.config/opencode/plugins/lib/broker-client.ts` | Already installed (present on host; covered by `scripts/install-user-files:110`) |
| `opencode/plugins/lib/host-tool-approval.ts` | `~/.config/opencode/plugins/lib/host-tool-approval.ts` | Present on host, but **not covered** by `scripts/install-user-files` step 4 (`scripts/install-user-files:110`) or `scripts/rollback:37` — new relative to the installer |

`lib/host-tool-approval.ts` is a pure helper imported by `sandbox-tools.ts`
(`opencode/plugins/sandbox-tools.ts:38-61`); `lib/broker-client.ts` is the shared
NDJSON client for the broker Unix socket
(`opencode/plugins/README.md:10`). Both must be copied to the matching `lib/`
sub-path or `sandbox-tools.ts` fails to import.

**What the manager must do.** The config manager must (a) treat the five
installed paths above as recognised so the verifier does not revert them, and
(b) extend `scripts/install-user-files` step 4 and `scripts/rollback` to include
`reviewer-relay-transport.ts` and `lib/host-tool-approval.ts` so install and
rollback stay in sync — both are currently absent from those lists
(`scripts/install-user-files:110`, `scripts/rollback:37`). The nono secure
profile already allows `$HOME/.config/opencode`
(`nono/profile/opencode-secure.json:28`), so no profile change is needed for the
plugin directory itself.

---

## 3. The six new agents

Source: `opencode/config-fragments/reviewer-relay-agents.jsonc` (fragment,
**NOT INSTALLED**; host `opencode.json` contains no `asi-review-*` key as of this
reading — the only `asi-review` occurrences in `~/.config/opencode` are the
`RELAY_AGENTS` literal inside the installed relay plugin,
`~/.config/opencode/plugins/reviewer-relay-transport.ts:61-66`).

### Key / model / variant

| Agent key | Model | Variant | Evidence |
|---|---|---|---|
| `asi-review-risk` | `openai/gpt-5.6-sol` | `high` | `reviewer-relay-agents.jsonc:26-31` |
| `asi-review-resilience` | `openai/gpt-5.6-luna` | `high` | `reviewer-relay-agents.jsonc:56-61` |
| `asi-review-readability` | `openai/gpt-5.6-luna` | `""` (empty string) | `reviewer-relay-agents.jsonc:86-91` |
| `asi-review-reliability` | `opencode-go/glm-5.3-flash` | `high` | `reviewer-relay-agents.jsonc:116-121` |
| `asi-review-refuter` | `opencode-go/qwen3.7-plus` | `high` | `reviewer-relay-agents.jsonc:146-151` |
| `asi-review-validator` | `opencode-go/glm-5.3-flash` | `max` | `reviewer-relay-agents.jsonc:176-181` |

All six are `"hidden": true`, `"mode": "subagent"`.

### Identical tools + permission block (byte-identical on all six)

`tools` (at lines 33, 63, 93, 123, 153, 183):

```jsonc
"tools": { "*": false, "bash": false, "edit": false, "read": false, "task": false, "write": false },
```

`permission` (at lines 34-54, 64-84, 94-114, 124-144, 154-174, 184-204):

```jsonc
"permission": {
  "bash": "deny",
  "edit": "deny",
  "write": "deny",
  "webfetch": "deny",
  "task": { "*": "deny" },
  "ctx_memory": "deny",
  "sandbox_bash": "deny",
  "sandbox_edit": "deny",
  "sandbox_write": "deny",
  "sandbox_apply_patch": "deny",
  "sandbox_apply": "deny",
  "sandbox_copy_in": "deny",
  "sandbox_copy_out": "deny",
  "sandbox_discard": "deny",
  "sandbox_finish": "deny",
  "sandbox_read": "deny",
  "sandbox_list": "deny",
  "sandbox_grep": "deny",
  "sandbox_diff": "deny"
}
```

### Per-agent `prompt` wording difference

Four agents (risk, resilience, readability, reliability) share one wording
(lines 32, 62, 92, 122):

> `Follow only the provider-materialized review prompt. Do not inspect the live worktree, delegate, or edit anything.`

The refuter differs (`reviewer-relay-agents.jsonc:152`):

> `Follow only the provider-materialized refutation prompt. Do not add findings, modify anything, or delegate.`

The validator differs (`reviewer-relay-agents.jsonc:182`):

> `Follow only the provider-materialized validation prompt. Do not edit files or delegate.`

### Why they are tool-less and permission-denied

The relay deliberately replaces the child session's system prompt with a
transport boundary and injects the provider-materialized user prompt, so the
agent's own prompt carries none of the review contract, evidence, or
result-schema semantics (`opencode/config-fragments/reviewer-relay-agents.jsonc:18-22`).
The plugin enforces this at runtime with
`"experimental.chat.system.transform"`, replacing `output.system` in place with
the single nonempty instruction `TRANSPORT_ISOLATION_SYSTEM` for relay sessions
(`opencode/plugins/reviewer-relay-transport.ts:1051-1056`,
`opencode/plugins/reviewer-relay-transport.ts:94-95`). The six names are
strictly disjoint from the installed transport's `review-*` names so each Task
is handled by exactly one transport (`reviewer-relay-agents.jsonc:12-16`,
`opencode/plugins/reviewer-relay-transport.ts:60-80`,
`opencode/plugins/reviewer-relay-transport.ts:1057-1060`).

---

## 4. Global permission map

Source: `opencode/config-fragments/sandbox-permissions.jsonc` (fragment,
**NOT INSTALLED**; it says so at lines 5-7 and is merged manually).

The fragment's own intent note (`sandbox-permissions.jsonc:9-18`):

```
// Intent (spec §14):
//   ordinary host bash           deny
//   ordinary host edit/write     deny
//   sandbox execution tools      allow
//   sandbox editing tools        allow
//   sandbox result apply         ask
//   sandbox discard              allow
//   host read-only tools         allow
//   host mutation                absent (no generic host mutation in v1)
//   protected secret reads       deny
```

The explicit warning about `bash` (`sandbox-permissions.jsonc:20-23`):

```
// WARNING: the "bash": "deny" rule REPLACES any existing bash rule (e.g.
// the current "bash *: allow") — that is the point of this fragment, but it
// must be applied knowingly and only for sessions protected by the sandbox
// stack. It never weakens existing permissions (spec §14: "Do not weaken").
```

`"bash": "deny"` is a whole-key replacement: the live config currently holds a
large `bash` **rule map** whose catch-all is `"*": "ask"`
(`~/.config/opencode/opencode.json:1484-1565`). Merging this fragment knowingly
collapses that map to a single `deny`.

### ALLOW (read-only tools)

- Sandbox read/inspect: `sandbox_read`, `sandbox_list`, `sandbox_grep`,
  `sandbox_diff` (`sandbox-permissions.jsonc:53-55,60`)
- Sandbox content/work (non-approval): `sandbox_write`, `sandbox_edit`,
  `sandbox_apply_patch`, `sandbox_bash`, `sandbox_finish`, `sandbox_discard`
  (`sandbox-permissions.jsonc:56-59,61,63`)
- Host read-only system tools: `host_system`, `host_service_status`,
  `host_service_logs`, `host_tailscale_status`, `host_memory`,
  `host_disk_usage`, `host_network_listeners`, `host_process_list`,
  `host_docker_list`, `host_docker_logs` (`sandbox-permissions.jsonc:64-73`)
- Host read-only git: `host_git_head`, `host_git_read` (`sandbox-permissions.jsonc`)
- Host read-only review tools: `host_review_assess`,
  `host_review_mode_status`, `host_review_status`, `host_review_lens_context`
  (`sandbox-permissions.jsonc:79-82)

### ASK (mutations)

- `sandbox_apply` (`sandbox-permissions.jsonc:62`)
- Host mutations: `host_git_commit`, `host_git_clear_commit_intent`, `host_git_push`, `host_git_branch`, `host_gh_issue_create`,
  `host_plan_append`, `host_register_project`, `host_review_start`,
  `host_review_capture_result`, `host_review_capture_unachievable`,
  `host_review_acknowledge_approved`, `host_review_capture_correction_plan`,
  `host_review_capture_refuter`, `host_review_capture_validation`,
  `host_review_validate`, `host_review_recover`
  (`sandbox-permissions.jsonc:94-107)

All 13 `host_sdd_*` permission entries are `deny` and are documented in the
**Dormant since gentle-ai 4** table below. The five remaining legacy tool
definitions are in `opencode/plugins/lib/legacy-sdd-tools.ts` and are registered
only with `OPENCODE_SANDBOX_LEGACY_SDD=1`; the broker's
`broker/src/legacy-sdd.ts` independently keeps their operations dormant by
default.

### DENY (globals + protected secret reads)

- Global host tools: `bash`, `edit`, `write`, `apply_patch`
  (`sandbox-permissions.jsonc:32-35`)
- Protected secret reads (`read.deny`, `sandbox-permissions.jsonc:36-52`):
  `**/.local/share/opencode/auth.json`, `**/.ssh/**`, `**/.gnupg/**`,
  `**/.aws/**`, `**/.kube/**`, `**/.config/gcloud/**`,
  `**/.config/gh/hosts.yml`, `**/.git-credentials`, `**/.netrc`, `**/.env*`,
  `**/*.key`, `**/*.pem`

> Note: the fragment has **no** `sandbox_copy_in` / `sandbox_copy_out` entries
> even though both tools exist in code (see section 5). This is a real gap and
> is flagged there.

---

## 5. Tool inventory + authority matrix

By default, `opencode/plugins/sandbox-tools.ts` registers **59 tools**: **13
`sandbox_*`** and **46 host tools**. Across both groups **26** tools call
`ctx.ask` before they act: **23 host tools** (including `host_codex_review`,
section 5k) and the **3 sandbox tools** `sandbox_apply`, `sandbox_copy_out` and
`sandbox_copy_in`. The 59 count is pinned by
`broker/tests/sandbox-tools-surface.test.ts` (tool count at `:53`, `ctx.ask`
total at `:85-91`) and its fixture
`broker/tests/fixtures/sandbox-tools-surface.json`; the count is also asserted
by `broker/tests/sandbox-tools-call-sweep.test.ts:37`.
The five remaining legacy tool definitions are in
`opencode/plugins/lib/legacy-sdd-tools.ts` and are registered only when
`OPENCODE_SANDBOX_LEGACY_SDD=1`. The broker's `broker/src/legacy-sdd.ts`
independently gates their operations.

### Authority model (read this first)

- The plugin's local `READ_ONLY_AGENTS` list contains only
  `"gentle-orchestrator"` and is used **only** by `assertNotOrchestrator` for
  the `sandbox_*` tools (`opencode/plugins/sandbox-tools.ts:63-69`). **It does
  not gate any host tool.** No host tool calls `assertNotOrchestrator`.
- Host tools are authorized **broker-side** by `authorizeHostDispatch`
  (`broker/src/service.ts:145-161`): reads are `HOST_READ_OPEN` (every agent);
  mutations require the broker-derived trusted agent to be in the configured
  `readOnlyAgents` allowlist (`broker/src/service.ts:151-159`,
  `broker/src/validation.ts:821-834`). The default allowlist is
  `["gentle-orchestrator"]` (`broker/src/config.ts:219`,
  `broker/src/config.ts:307`), so **mutations are `gentle-orchestrator`-only**.
- Every mutation host tool additionally calls `ctx.ask(build…Ask(...))` in
  `execute` (in-tool human approval), giving the documented two-layer gate:
  fragment `ask` + in-tool `ctx.ask` (`opencode/plugins/lib/host-tool-approval.ts:5-16`,
  `broker/src/validation.ts:762`).
- Read-only host tools call **no** `ctx.ask` and have no plugin-level agent
  check; they rely solely on the broker's read policy.
- The envelope `agent` field is logging-only / fallback only; the broker
  resolves the trusted agent from the session record first
  (`broker/src/service.ts:152-153`, `broker/src/server.ts:343`).

### 5a. host git

| Tool | Read-only / mutation | Fragment permission | Agent(s) permitted per code | Evidence (file:line) |
|---|---|---|---|---|
| `host_git_commit` | mutation | ask | `gentle-orchestrator` only (broker `readOnlyAgents`) | plugin `sandbox-tools.ts:931`; op `gitCommit` `service.ts:1826`; mutation list `validation.ts:767`; fragment `sandbox-permissions.jsonc:90` |
| `host_git_clear_commit_intent` | mutation | ask | `gentle-orchestrator` only (broker `readOnlyAgents`) | plugin `sandbox-tools.ts`; op `gitClearCommitIntent` `service.ts`; mutation list `validation.ts`; permission fragment entry required |
| `host_git_push` | mutation | ask | `gentle-orchestrator` only | plugin `sandbox-tools.ts:949`; op `gitPush` `service.ts:1874`; `validation.ts:768`; fragment `sandbox-permissions.jsonc:91` |
| `host_git_branch` | mutation | ask | `gentle-orchestrator` only (broker `readOnlyAgents`) | plugin `tool-specs-host-ops.ts`; op `gitBranch` `service.ts`; mutation list `validation.ts`; fragment `sandbox-permissions.jsonc` |
| `host_git_head` | read-only | allow | every agent (broker `HOST_READ_OPERATIONS`); tool admission `READ_PROJECT`, so pm-odd, pm-systematic and the orchestrator | plugin `tool-specs-host-ops.ts`; op `gitHead` `service.ts`; read list `validation.ts`; fragment `sandbox-permissions.jsonc` |
| `host_git_read` | read-only | allow | same as `host_git_head` | plugin `tool-specs-host-ops.ts`; op `gitRead` `service.ts` and `git-read.ts` (views `status`, `diff`, `log`, `show`, `branches`; content of S7 `protectedPaths` is never returned); read list `validation.ts`; fragment `sandbox-permissions.jsonc` |
| `host_service_logs` | read-only | allow | every agent (broker `HOST_READ_OPERATIONS`); the workflow repository denies it to all agents except `gentle-orchestrator` | plugin `tool-specs-host-ops.ts`; op `hostServiceLogs` `service.ts` and `service-logs.ts` (user units `sandbox-broker`, `secure-opencode-v2`, `secure-opencode-v2-reviewer`, `opencode-go-proxy` only; fixed argv; redacted before the filter); read list `validation.ts`; fragment `sandbox-permissions.jsonc` |

### 5b. host review

| Tool | Read-only / mutation | Fragment permission | Agent(s) permitted per code | Evidence (file:line) |
|---|---|---|---|---|
| `host_review_assess` | read-only | allow | every agent | plugin `sandbox-tools.ts:549`; op `reviewAssess` `sdd-service.ts:116`; read list `validation.ts:755`; fragment `:78` |
| `host_review_mode_status` | read-only | allow | every agent | plugin `sandbox-tools.ts:562`; `sdd-service.ts:125`; `validation.ts:756`; fragment `:79` |
| `host_review_status` | read-only | allow | every agent | plugin `sandbox-tools.ts:576`; `sdd-service.ts:138`; `validation.ts:757`; fragment `:80` |
| `host_review_lens_context` | read-only | allow | every agent | plugin `sandbox-tools.ts:605`; `sdd-service.ts:159`; `validation.ts:758`; fragment `:81` |
| `host_review_start` | mutation | ask | `gentle-orchestrator` only | plugin `sandbox-tools.ts:1032`; `sdd-service.ts:394`; `validation.ts:777`; fragment `:95` |
| `host_review_capture_result` | mutation | ask | `gentle-orchestrator` only | plugin `sandbox-tools.ts:1065`; `sdd-service.ts:427`; `validation.ts:778`; fragment `:96` |
| `host_review_capture_unachievable` | mutation | ask | `gentle-orchestrator` only | plugin `sandbox-tools.ts:1102`; `sdd-service.ts:452`; `validation.ts:779`; fragment `:97` |
| `host_review_capture_correction_plan` | mutation | ask | `gentle-orchestrator` only | plugin `sandbox-tools.ts:1142`; `sdd-service.ts:482`; `validation.ts:781`; fragment `:99` |
| `host_review_capture_refuter` | mutation | ask | `gentle-orchestrator` only | plugin `sandbox-tools.ts:1165`; `sdd-service.ts:501`; `validation.ts:782`; fragment `:100` |
| `host_review_capture_validation` | mutation | ask | `gentle-orchestrator` only | plugin `sandbox-tools.ts:1190`; `sdd-service.ts:521`; `validation.ts:783`; fragment `:101` |
| `host_review_validate` | mutation | ask | `gentle-orchestrator` only | plugin `sandbox-tools.ts:1216`; `sdd-service.ts:542`; `validation.ts:784`; fragment `:102` |
| `host_review_recover` | mutation | ask | `gentle-orchestrator` only | plugin `sandbox-tools.ts:1245`; `sdd-service.ts:566`; `validation.ts:785`; fragment `:103` |
| `host_review_acknowledge_approved` | mutation | ask | `gentle-orchestrator` only | plugin `sandbox-tools.ts:1127`; `sdd-service.ts:473`; `validation.ts:780`; fragment `:98` |

**Q172 — every START names its base.** `host_review_start` requires an explicit
`baseRef` (the single shared tool spec marks it required; V1 and V2 both consume
that spec). Brokers refuse a START with a missing/empty/non-string base
BEFORE consent reservation, provider spawn, git candidate work, or any lineage
write, as a typed refusal: `ValidationError` with code `validation` and message
exactly `baseRef must be a non-empty string` (the existing `assertReviewBaseRef`
validator; no new error class or code). The guard applies at the broker op, at
`SddRuntimeExecutor.reviewStart`, and in the `reviewStart` branch of the exported
argv builder, so no path can derive a base from HEAD, a parent, target evidence,
stored consent, an export baseline, or provider output. Re-entry into START
(grant/decline re-entry, or a START named by a provider continuation) must supply
`baseRef` too; a continuation that omits it is refused rather than filled in from
`targetEvidence` or a provider default.

**Q192 — START binds an exact commit id.** `host_review_start` requires `baseRef`
to be exactly `/^[0-9a-f]{40}$/` (raw value, lowercase only; no trim or case fold)
on both the approved-root and the staged path, and requires git to resolve that
value to the same commit. A short sha, branch name, uppercase sha, tree id, tag id
or unknown object refuses with the typed `ValidationError`
`CONSENT_START_REFUSED: the review base ref must be a full 40-hex commit id`
before any review-consent reserve or burn. The Q173 F2 single-use `hostApproval`
burn stays before request validation; it is approval replay protection, not a
review-consent consumption. The Q172 missing/empty validation and the STATUS,
materialize, runtime and argv behavior are unchanged.

Distinction: only START is gated. `host_review_assess`, `host_review_status`
(selectorless), and the bound status/capture/acknowledgement/recover calls remain
optional and unchanged — they are not themselves START. For the intended
committed range, callers should pass their chosen base to assess/status as well;
an omitted base there is not a new break.

**Q167 — pinned START checks the frozen commit (mitigation).** On the
advance-granted, committed-only pinned path, after the provider's `review start`
returns exit status 0, the runtime re-resolves `HEAD^{commit}` at the canonical
project root and requires it to equal the consented commit A. A different commit
is a typed refusal (`SddRuntimeError`, code `internal`, message exactly `frozen
review commit does not match the consented commit`); a failed or unreadable read
is `cannot establish frozen review commit identity`. Both run before lineage
ownership, the external-lens marker and `CONSUMED`, so this failure path records
exactly one terminal event, `CONSUME_FAILED`, for the burned (arm, slot), with no
refund and no ownership. The general rule is separate: for each (arm, slot)
there is AT MOST ONE terminal event (`CONSUMED` or `CONSUME_FAILED`), and a
pending reservation has NO terminal event. Unpinned and chain starts are
unchanged, and no HEAD check is added to capture, materialize or acknowledge.
S1 gives each `RECORDED` arm its own capacity N (an integer 1..20; an absent
`maxReviews` means the legacy capacity 1) with slots numbered 1..N. A pending or
failed reservation keeps its slot used; capacity is never refunded.
**Day agreement (fix 2), `--max-reviews` only:** with `--max-reviews N`,
`sandboxctl consent-record` shows a day in the owner banner and sends it as
`expectedDay`. The broker recomputes its own local day in the same write that
records consent and refuses `CONSENT_DAY_CHANGED` when the days differ,
persisting nothing. Plain `consent-record` (no `--max-reviews`) shows no day and
sends no `expectedDay`; its request is unchanged, and the broker records the
consent for its own local day with no day check. The day is deliberately not part of the owner
proof. The other typed consent-record refusals are `CONSENT_MAX_REVIEWS_INVALID`,
`CONSENT_MAX_REVIEWS_DUPLICATE`, `CONSENT_MAX_REVIEWS_UNSUPPORTED` and
`CONSENT_MAX_REVIEWS_CANDIDATE_UNSUPPORTED`. **Residual:** this is a mitigation, not
commit provenance: a provider that freezes B (with A's tree) and an independent
writer that restores A before the post-read (`A → B → A`) is still accepted.
Full refusal needs a gentle-ai contract that freezes or reports the commit
object; that provider prerequisite is parked under Q167.

**Q173 — owner-button consent (broker slice).** Starting an ordinary review now
requires one of exactly two legitimate funders: a valid Q162 broker-resolved
pre-approval (checked FIRST, and it dispatches `consent: "granted"` with no host
prompt), or the plugin-only internal `hostApproval: { approvalID }` evidence that
the trusted host handler attaches only after the OWNER's `host_review_start`
assertion succeeded. An agent-supplied `consent` value — `granted`, `relay` or
`declined` — has no authority and is never copied into the decision. With no
valid funder the broker returns a typed continuation
`{ kind: "owner_consent_required", code: "CONSENT_OWNER_REQUIRED", approvalID,
approvalContext }`; it does not fabricate a provider envelope, dispatch START,
grant, acknowledge, or write lineage ownership. Chain/staged starts stay funded
only by their STORED label: an unknown, unlabelled, foreign, expired, revoked or
exhausted chain and a moved pinned candidate are terminal typed refusals
(`CONSENT_START_REFUSED`), never an interactive fallback and never an owner
prompt. Store corruption remains a hard failure.

**Q196 — chain consent names one candidate tree.** A chain consent label is
`<chain label>:<candidate tree id>` (40 lowercase hex). The chain keeps its bare
label; `chainCreate` refuses a `:`. At START the broker gets the candidate tree
itself (the pinned stage result, or the provider-negotiated candidate that it then
dispatches), adds it to the STORED chain label and spends only that exact record.
No payload field supplies the tree. Active consent for another tree, or a stored
record without a tree, is `CONSENT_CANDIDATE_TREE_MISMATCH`: no slot is spent and
no provider START runs. `consent-record` refuses a chain label without a tree with
`CONSENT_LABEL_TREE_REQUIRED`. A correction changes the tree, so the owner must
record the new tree. If the content changes after the slot is reserved, the
provider refuses the START (`stale_target_identity`); no review starts, but that slot
stays used, because capacity is never refunded. A `workspaceOverlay` start cannot use chain consent. Direct
consent (`--commit`/`--branch`) is unchanged, because it already pins a commit.

The pending approval is a process-memory-only correlation record (10-minute
expiry, at most 256, never persisted; a restart invalidates every ID). It is NOT
a bearer credential: a foreign session/agent cannot spend it, and the exact
sanitized START arguments — including the broker-side `externalLenses` start kind,
which is never forwarded to the provider argv — plus the freshly resolved base
commit and HEAD commit must match.

The record also binds the EXACT candidate content, not just HEAD. Before a prompt
is minted, the broker runs the contract's read-only STATUS/next-transition
negotiation for the requested selectors and stores the provider-issued `target`,
`targetEvidence` and reported candidate tree. The same negotiation is re-run
immediately before dispatch, and any changed token is `CONSENT_APPROVAL_STALE`;
the negotiated base token must resolve to the approved base commit. The
owner-approved dispatch therefore carries that exact pair, never a bare HEAD
identity. A scope the contract cannot negotiate into one matching `review.start`
transition — including a workspace overlay, whose content no STATUS flag names —
is a typed `CONSENT_START_REFUSED`, never a HEAD-only prompt. Tokens are
preserved byte-for-byte, and the parked Q167 provenance residual (an A→B→A
change across the provider's own freeze) is unchanged.

The ID is burned in one synchronous check-and-delete section immediately after
authorization and BEFORE any request validation, consent reservation or awaited
identity/preflight work, so a changed or refused request (missing/invalid base,
invalid trace, contradictory direct scope, unknown chain, validation failure)
cannot leave the ID replayable with the original arguments. Recognition is
separate from admission: a recognizable same-origin `approvalID` presented with
any extra field or otherwise malformed approval shape is invalidated in that
same synchronous section before `CONSENT_APPROVAL_INVALID` is returned, so a
malformed submission also ends the approval's utility. A foreign session or
agent is refused without consuming the owner's entry, and a malformed value from
that origin never touches it. A reservation already made
for a failing attempt is never refunded: it receives its terminal
`CONSUME_FAILED` event before the typed refusal leaves, while an unrecognized ID
is refused before a reservation is made. Any changed base/candidate/target/
evidence/projection/untracked scope/start kind, provider failure, timeout, lost
result or retry ends that approval's utility; nothing is auto-resent and no
approved boolean is cached. An agentless external-lens start has no owner-button
channel: with no Q162 reservation it is a typed `CONSENT_START_REFUSED`, and that
refusal does not depend on whether an approval was consumed.

Trust boundary (S17: these broker files are protected paths the owner reviews and
installs by hand). The broker does NOT cryptographically verify the owner button.
The plugin-only field distinguishes the trusted tool path at this interface; it
is not authentication against an arbitrary same-user socket client and a
compromised plugin or host process could forge it. Schema omission of
`hostApproval` from a model tool is not cryptographic proof, and the ID is not a
nonce. The sandbox socket isolation, tool admission and `codemode: false` are
retained; there is no raw broker-payload tool, and `host_review_start` stays on
`ask`.

**Q173-C — effective START ask, real permission transport, and refusal
handling.** The owner start must remain `ask` EFFECTIVELY, not merely as text in
one fragment. Both fragments put it at exactly `ask`
(`opencode/config-fragments/sandbox-permissions.jsonc:122`,
`opencode/plugins-v2/config-fragments/sandbox-permissions.jsonc:114`). V2 applies
an ordered base policy (`* * allow`), then global rules, then agent rules
appended last; later rules win, and a rule that is missing is silently allowed
(`docs/opencode-v2-discovery.md:27-32`). The static regression in
`broker/tests/v2-config-fragments.test.ts` uses ONE rejecting predicate that
derives the effective `host_review_start` effect for the global config and for
EVERY agent in EVERY one of the three staged fragments (the accepted global
`permission` map and `permissions` array forms included), in the install order
declared by `scripts/secure-launcher-v2.conf`. It refuses an allow value, a
deletion, a later same-scope allow, a wildcard allow, an orchestrator allow, a
non-orchestrator role agent's `permissions` array, `permission` map or `tools`
entry, a global `permissions` array or `permission` map in a later staged
fragment, and a per-resource allow. Its positive control is the unmutated staged
data, which is `ask` globally and allows in no scope; mutations are made on
temporary copies, never on a live config file.

That test is a STATIC model, not runtime proof. Only the gated real-host fixture
(`broker/tests/v2-host.test.ts`) can show the deployed V2 permission channel.
The S3 ordering shape is explicit: with no owner answer the handler sends
EXACTLY ONE sanitized non-granting probe (no `consent`, no `hostApproval`) that
PRECEDES any granting START, then returns a typed local refusal — one probe, not
zero, is the evidence that the handler ran rather than a pre-handler config
rejection. The probe comes before the owner assertion, so it does not prove that
the assertion ran: the no-owner tests also require the V2 client's own line that
the host asked for the `host_review_start` permission. A static guard checks the
probe-before-grant order (a grant-first trace fails), and the static model reads
the three fragments in the launcher's declared `V2_FRAGMENT_FILES` order, so a
reordered install cannot silently keep the old proof. An owner `once` answer
carries the exact S3 headline and consent sentence in the permission request
metadata and is the only path that sends `consent: "granted"` with the internal
`hostApproval`; a `reject` becomes a plugin-local `CONSENT_OWNER_DECLINED` with
one non-granting probe and no granting call; and a real Q162 pre-approval leaves
no permission request pending at any poll (the unfiltered snapshot list; see the
F4 paragraph for what that does and does not prove) plus an execution trace.

F4 (the proof-defeating harness defect) is fixed in the collector: the fixture
records every unfiltered pending-permission entry it observes at each poll,
across the whole observation window, and never stops collecting when the owner
prompt is answered. A prompt that is still pending at a later poll — a void
continuation, a re-prompt, or a prompt answered after the owner prompt — reaches
`permissions`, so the zero/one-prompt assertions cannot pass while such a
request sits behind the answered one. Two ungated guard tests pin that shape (an
answered owner prompt followed by a second, possibly dismissed, prompt).

What the collector does NOT prove is full-turn prompt completeness. It is a
snapshot poller, not an event history: a prompt created and dismissed entirely
between two polls is invisible to it. The zero-prompt assertion is therefore
worded as "no permission request was pending at any poll", not "no request was
ever shown". An event-backed permission history would close the gap; the harness
consumes none, and whether the deployed V2 server exposes such an endpoint is
PENDING owner deployment verification against the pinned binary — neither
"exposed" nor "absent" is recorded as proven. A failed or timed-out
turn-completion wait is likewise reported as an UNAVAILABLE trace proof, never as
"the turn ended"; the tests that need a closed turn assert the completed proof,
while a zero-prompt turn carries the unavailable proof explicitly. The
dismiss/cancel and failed-transport channels remain PENDING owner verification
because the public reply API exposes only `once`/`always`/`reject` and a
transport failure cannot be induced without killing the session and losing the
typed tool result; they are never asserted equivalent to `reject`.

BL-3 (Tier 2 PENDING finding): the `once` case is answered by an external API
client through the same permission API the TUI/OpenChamber use; it is NOT a
live owner-button proof and does not render or click the TUI. The fixture injects
no `ctx.ask`/`makeAsk` stub and fabricates no answer. Exact on-screen rendering
and the real owner click stay owner-verified in the install checklist, and no
live proof is claimed from this harness.

BL-1 (void-continue differential): a gated test runs the same START with `--auto`
active and no owner answer and requires exactly one probe, the client's line that
the host asked for the permission, no granting START, never `owner-approved`, and
a typed `CONSENT_OWNER_DECLINED` refusal. The owner consent request carries
`metadata.required: true`: `run --auto` does not approve such a request (tested on
V2 2.5.1). A second gated test runs the real TUI in "auto accept" mode in a
pseudo-terminal: the TUI answers an ordinary `sandbox_apply` request, and leaves
the owner consent request pending on the screen (tested on V2 2.5.1).
The same test loads the `opencode/tui-plugins/permission-details` plugin and checks that
the screen shows the consent headline and the base commit; the host prompt itself names
only the tool.
Without that mark `--auto` answers `once`, which the plugin cannot distinguish
from the owner. `--auto`/yolo is NEVER evidence. The gated suite must run again
after each OpenCode upgrade, because the mark is a host convention; a skip is not
a pass. If a host cannot produce a rejection or the differential, the
fixture marks the channel unavailable and fails closed rather than weaken the
check.

OpenChamber 2.7.3 does NOT honour `metadata.required` (tested on 23/12/26 with an
isolated V2 2.5.1 server and OpenChamber). If the owner sets a session to its
"auto" permission mode, OpenChamber answers `once` to the owner consent request,
and a granting START follows with no owner answer. The "safety" mode sends the
request to a classifier, which can also accept it; without a classifier it holds
the request. The plugin cannot distinguish these answers from the owner.

The broker therefore reads the OpenChamber settings (`broker/src/openchamber-mode.ts`)
before it returns the owner continuation, and again when the answer arrives. If the
session is in a mode other than "ask", or has no mode and the default is not "ask",
the broker returns `CONSENT_START_REFUSED` and the reason. The second check spends the
approval ID. A settings file that cannot be read is also a refusal; no file means that
OpenChamber is not in use. A subagent session takes the mode of its parent, which the
file does not show, so the V2 adapter refuses the owner consent request in a session
that has a parent. Consent that the owner recorded before (Q162) uses no prompt, and
the guard does not apply to it. The path is `~/.config/openchamber/settings.json`;
`BROKER_OPENCHAMBER_SETTINGS` replaces it, and an empty value stops the check. Limits:
the guard does not cover other approval requests, or an OpenChamber with a different
data directory. Test it again after each OpenChamber upgrade.

Approval text: for a plugin tool, the OpenChamber card shows only the tool name
and a closed "Show details" line. `opencode/plugins-v2/lib/approval-text.ts` adds
`metadata.description` (the summary and the consent text) and `metadata.content`
(all other fields), which the card shows without a tap. Only a real field starts
with `▸`. It keeps
the original fields, except that a tool field with a name that the card reads
(`command`, `content`, `action`, `operation`, `description`) gets the prefix
`tool_`. The V1 host does not use this module.

V1 is unsupported until the fragment defers its pre-handler prompt. The V1
fragment still marks `host_review_start` as `ask`, so a deployed V1 host prompts
BEFORE the shared handler runs; that outer prompt is not this bounded owner
assertion. V1/V2 source-only parity is therefore not a runtime claim. Do not
relabel, auto-answer, re-arm, retry, or toggle the permission to suppress the
outer prompt; route it through the deferred assertion instead. The trust
boundary remains as above: no cryptographic verification of the owner button, no
nonce claim, and no replacement of the real project/base/candidate fields by an
FNV `tokenDigest`.

Retained Q173 regression suites, by name:
`broker/tests/q173-host-review-consent.test.ts` (Q173-A broker consent),
`broker/tests/host-tool-approval.test.ts` (Q173-B owner prompt/assertion),
`broker/tests/v2-adapter.test.ts` (Q173-B V2 mapping), and the Q173-C cases in
`broker/tests/v2-config-fragments.test.ts` and the gated
`broker/tests/v2-host.test.ts`. The gated suite is skipped visibly without a V2
binary; a skip is not runtime evidence.

### 5c. Dormant since gentle-ai 4 — host SDD entries

These 13 permission entries are retained for history and rollback reference, but
all are currently `deny`. gentle-ai 4 retired SDD; the five remaining plugin
definitions live in `opencode/plugins/lib/legacy-sdd-tools.ts` and are
registered only when `OPENCODE_SANDBOX_LEGACY_SDD=1`. The broker independently
gates those five operations in `broker/src/legacy-sdd.ts`. The other eight rows
are already-retired tools and are not registered.

| Tool | Read-only / mutation | Fragment permission | Agent(s) permitted per code | Evidence (file:line) |
|---|---|---|---|---|
| `host_sdd_status` | read-only | deny | every agent (only when legacy tools enabled) | `legacy-sdd-tools.ts:47`; broker gate `legacy-sdd.ts:22-36,84-88`; fragment `sandbox-permissions.jsonc:75` |
| `host_sdd_continue` | read-only | deny | every agent (only when legacy tools enabled) | `legacy-sdd-tools.ts:67`; broker gate `legacy-sdd.ts:22-36,84-88`; fragment `sandbox-permissions.jsonc:76` |
| `host_sdd_verify_validate` | retired read-only | deny | not registered | fragment `sandbox-permissions.jsonc:77`; broker legacy dormancy `legacy-sdd.ts:22-36,84-88` |
| `host_sdd_task_result` | read-only | deny | every agent (only when legacy tools enabled) | `legacy-sdd-tools.ts:81`; broker gate `legacy-sdd.ts:22-36,84-88`; fragment `sandbox-permissions.jsonc:78` |
| `host_sdd_attempt_status` | retired read-only | deny | not registered | fragment `sandbox-permissions.jsonc:83`; broker legacy dormancy `legacy-sdd.ts:22-36,84-88` |
| `host_sdd_attempt_acquire` | retired mutation | deny | not registered | fragment `sandbox-permissions.jsonc:85`; broker legacy dormancy `legacy-sdd.ts:22-36,84-88` |
| `host_sdd_attempt_settle` | retired mutation | deny | not registered | fragment `sandbox-permissions.jsonc:93`; broker legacy dormancy `legacy-sdd.ts:22-36,84-88` |
| `host_sdd_attempt_begin` | retired mutation | deny | not registered | fragment `sandbox-permissions.jsonc:87`; broker legacy dormancy `legacy-sdd.ts:22-36,84-88` |
| `host_sdd_attempt_rescope` | retired mutation | deny | not registered | fragment `sandbox-permissions.jsonc:88`; broker legacy dormancy `legacy-sdd.ts:22-36,84-88` |
| `host_sdd_attempt_finish` | retired mutation | deny | not registered | fragment `sandbox-permissions.jsonc:89`; broker legacy dormancy `legacy-sdd.ts:22-36,84-88` |
| `host_sdd_attempt_reset` | retired mutation | deny | not registered | fragment `sandbox-permissions.jsonc:90`; broker legacy dormancy `legacy-sdd.ts:22-36,84-88` |
| `host_sdd_attempt_grant` | mutation | deny | `gentle-orchestrator` only (only when legacy tools enabled) | `legacy-sdd-tools.ts:96`; broker gate `legacy-sdd.ts:22-36,84-88`; fragment `sandbox-permissions.jsonc:92` |
| `host_sdd_archive_compose` | mutation | deny | `gentle-orchestrator` only (only when legacy tools enabled) | `legacy-sdd-tools.ts:127`; broker gate `legacy-sdd.ts:22-36,84-88`; fragment `sandbox-permissions.jsonc:109` |

### 5d. other host tools

| Tool | Read-only / mutation | Fragment permission | Agent(s) permitted per code | Evidence (file:line) |
|---|---|---|---|---|
| `host_sandbox_result` | read-only | allow | every agent | plugin `sandbox-tools.ts:559`; op `sandboxResult`; read list `validation.ts:799-808`; payload `validation.ts:987`; fragment `sandbox-permissions.jsonc:82` |
| `host_sandbox_result_install` | mutation | ask | `gentle-orchestrator` only | plugin `sandbox-tools.ts:583`; op `sandboxResultInstall`; mutation list `validation.ts:811-829`; payload `validation.ts:988`; fragment `sandbox-permissions.jsonc:83` |
| `host_gh_issue_create` | mutation | ask | `gentle-orchestrator` only | plugin `sandbox-tools.ts:980`; op `ghIssueCreate` `service.ts:1947`; `validation.ts:769`; fragment `:92` |
| `host_plan_append` | mutation | ask | `gentle-orchestrator` only | plugin `sandbox-tools.ts:1003`; `service.ts:2270`; `validation.ts:776`; fragment `:93` |
| `host_plan_archive` | mutation | none (no prompt) | planner/pm per target allowlist, plus configured read-only orchestrators; payload agent must equal the bound identity | plugin `lib/tool-specs-host-ops.ts`; op `planArchive` and handler `service.ts`; payload `validation.ts`; classifications `role-policy.ts` |
| `host_register_project` | mutation | ask | `gentle-orchestrator` only | plugin `sandbox-tools.ts:1280`; `service.ts:2038`; `validation.ts:770`; fragment `:94` |

`host_plan_archive` is a fixed same-repository move of `odd/<target>/<name>.md` to
`odd/<target>/archive/<name>.md` (`target` is exactly `tasks` or `mini`; fields are
`projectDir`, `target`, `name`, `note`, `agent`). It records the two move paths on the
branch side ref `refs/odd/<branch>` with `docs(odd): archive <target>/<name>`, requests
no approval, and refuses a missing source, occupied destination, protected/escaping path,
nonregular or hardlinked source, a staged/conflicted entry on either path, and an agent
outside the target allowlist. Plan bookkeeping never moves HEAD, the index or the
worktree, and the side ref is a broker audit record, not input to native review. A proven
record failure restores the source; an uncertain record outcome leaves the move in place
and reports `PLAN_ARCHIVE_COMMIT_UNCERTAIN`; a failed move-back reports
`PLAN_ARCHIVE_ROLLBACK_FAILED` with both relative paths. Like every plugin fragment in
this manifest, the tool row is a manual delivery: it is NOT INSTALLED until the user
merges and restarts.

`host_register_project` takes an optional `worktreeRoot` boolean (spec D36, `workflow_optimisation` multi-tier). With it, `path` must be `<root>/<project>`: the script creates the project folder (and the root, if its parent exists) and registers the ROOT once (read grant in both nono profiles, `BROKER_PROJECTS`, launcher root). It runs no `git init` and creates no `.atl` or `.codegraph`, and it cannot be combined with `createRemote` or `makePublic`. The project name must match `^[a-z][a-z0-9._-]{0,63}$`; the root obeys the same bans as any project, checked on the lexical and the canonical path (`validation.ts` `assertRegisterableWorktreeTarget`). The broker resolves every worktree under the registered root to that one project (`resolveProjectID`).

### 5e. Side table — `sandbox_*` family (same plugin)

These are not host tools but are registered by the same plugin and complete the
research inventory. All 13 call `assertNotOrchestrator`, which throws **only**
for `gentle-orchestrator`; every other agent passes this check
(`opencode/plugins/sandbox-tools.ts:63-69`). Beyond that exclusion there is no
per-agent allowlist in the plugin; worker lifecycle/state is enforced
broker-side (e.g. `ensureWorker` refuses orchestrator,
`broker/src/service.ts:197-211`).

| Tool | Read-only / mutation | Fragment permission | Gating found | Evidence |
|---|---|---|---|---|
| `sandbox_read` | read | allow | orchestrator-denied only | `sandbox-tools.ts:236,243` |
| `sandbox_list` | read | allow | orchestrator-denied only | `sandbox-tools.ts:249,256` |
| `sandbox_grep` | read | allow | orchestrator-denied only | `sandbox-tools.ts:262,269` |
| `sandbox_write` | mutation (worker-local) | allow | orchestrator-denied only | `sandbox-tools.ts:275,283` |
| `sandbox_edit` | mutation (worker-local) | allow | orchestrator-denied only | `sandbox-tools.ts:290,298` |
| `sandbox_apply_patch` | mutation (worker-local) | allow | orchestrator-denied only | `sandbox-tools.ts:305,315` |
| `sandbox_bash` | mutation (worker-local) | allow | orchestrator-denied only | `sandbox-tools.ts:322,334` |
| `sandbox_diff` | read | allow | orchestrator-denied only | `sandbox-tools.ts:362-372` |
| `sandbox_finish` | mutation (worker-local) | allow | orchestrator-denied only | `sandbox-tools.ts:362,369` |
| `sandbox_apply` | host mutation | ask | orchestrator-denied only + `ctx.ask` + broker S16/§19 | `sandbox-tools.ts:375,384,396-401` |
| `sandbox_copy_out` | host mutation | **MISSING from fragment** | orchestrator-denied only + `ctx.ask` | `sandbox-tools.ts:406,417,424-433` |
| `sandbox_copy_in` | host mutation | **MISSING from fragment** | orchestrator-denied only + `ctx.ask` | `sandbox-tools.ts:438,447,454-459` |
| `sandbox_discard` | mutation (worker-local) | allow | orchestrator-denied only | `sandbox-tools.ts:464,470` |

### 5f. Orca report bridge (`host_orca_report`)

Added after the tables above; the counts stated at the top of section 5 predate
it (the current table registers 43 tools: 13 `sandbox_*` and 30 host tools).

A sandboxed worker has no shell, so it cannot run the Orca orchestration CLI to
report back to the coordinator that dispatched it. `host_orca_report` is the one
narrow path: the **broker** runs a fixed absolute binary with a fixed argv.

| Aspect | Value |
|---|---|
| Tool | `host_orca_report` (`opencode/plugins/lib/tool-specs-host-ops.ts`, shared by the V1 and V2 adapters) |
| Broker operation | `orcaReport`: `buildOrcaReportOp` in `broker/src/service.ts`, argv and probe in `broker/src/orca.ts` |
| Binary | `/home/james/.config/orca/linux-orca-cli-shim/orca` (`ORCA_BINARY`); the caller cannot name a program, path, environment or working directory |
| Message types | `worker_done`, `ask`, `heartbeat`, `read_reply` |
| Recipient | only the validated terminal handle the caller supplies — there is no recipient field |
| Approval | none (fragment `allow`, no `ctx.ask`): allowlisted types, fixed argv, no recipient choice, and a live-dispatch probe |
| Access class | `HOST_READ_OPERATIONS` (`read`): open to every bound identity, never prompts |
| Admission class | `CONSULT` (`TOOL_CLASSIFICATION_INVENTORY`), the same class as `task`/`question`: allowed for general/researcher/worker/advisor/planner/pm and denied for the isolated evaluation roles (solver, challenger, judge, fresh_eyes) |
| Payload | `terminal`, `taskId`, `dispatchId`, `type`, plus per type: `subject`+`body`+`outcome` (worker_done), `body`+optional `options` (ask), `subject`+`phase` (heartbeat), `messageId` (read_reply) |

#### Ask result semantics (`askState`)

For `ask`, the broker runs the fixed argv with broker-owned `--full --json`
literals (without `--full`, Orca CLI 1.4.273 prints a concise view that the
parser refuses) and classifies the CLI's typed receipt from the raw captured stdout (bounded by
the spawn capture cap) before the presentation cap/redaction. The report then
carries `askState`:

| `askState` | `delivered` | `answered` | Meaning |
|---|---|---|---|
| `awaiting_reply` | `true` | `false` | The question was committed to Orca. Either Orca returned it at once (Orca CLI 1.4.273 and later; process `status` 0, `pending` `true`), or the CLI's 60 s answer-wait expired (`--timeout-ms`; process `status` 1); report `timedOut` is `false` in both cases: retain `messageId`, do not resend, and wait in this terminal. |
| `answered` | `true` | `true` | An ordinary answer was returned (`status` 0); `answer` is bounded and redacted, `REDACTED` is a visible marker, and a genuinely empty answer stays `""`. |
| `unconfirmed` | `false` | `false` | Delivery is UNPROVEN: non-JSON/malformed/incomplete/truncated stdout, `ok:false`, a missing or invalid `messageId`, a contradictory receipt, an unexpected status, a cancellation/connection-loss/legacy-resume shape, or a broker process timeout/kill. Do not resend; report the uncertainty for coordinator reconciliation. |

`delivered: true` means committed to Orca, never read or answered. The report's
`timedOut` is always the broker process deadline; a receipt's own `timedOut`
drives only `askState`, and a killed process is never delivery. The 60 s value
is the CLI ask answer-wait; the broker's hard kill net is 90 s
(`ORCA_ASK_SPAWN_TIMEOUT_MS`) after a 15 s liveness probe, and the plugin client
budget is 130 s (`OPERATION_TIMEOUT_MS.orcaReport`), which exceeds that 105 s
bound.

For ask, the broker waits at most 60 seconds. If askState is awaiting_reply, the
question was delivered but has not been answered: retain messageId, do not call
ask again or resend the question, and end this turn waiting for the
coordinator's answer in this same terminal. Do not infer consent, select an
option, or continue dependent work before an explicit answer arrives. If
askState is unconfirmed or the tool itself times out, delivery is unknown: do
not automatically resend; report the uncertainty in this terminal for
coordinator reconciliation. answered is true only when an answer was actually
returned.

#### Reading a reply (`read_reply`, Q111)

A worker reads the answer to a question that it asked before. `messageId` must
match `^msg_[0-9a-f]{12}$` as a whole string. The type refuses `subject`,
`body`, `outcome`, `options` and `phase`; all other types refuse `messageId`.
After the same liveness probe, the broker runs
`orchestration inbox --run <run id of the dispatch> --limit 300 --json` and
refuses unless the message is one question that this live dispatch asked. Orca
itself checks only the terminal, and a terminal can be reused after a dispatch
settles. Then the broker runs
`orchestration ask --from <terminal> --resume <messageId> --timeout-ms 1000 --full --json`
(the 1 s wait is `ORCA_READ_REPLY_TIMEOUT_MS`; the spawn limit is
`ORCA_SEND_TIMEOUT_MS`). The liveness probe then runs again, and the operation
returns nothing from the read if the dispatch settled in the meantime. The parser, `askState` and `delivered` are those of
`ask`. A receipt with another `messageId`, or an at-once receipt, is
`unconfirmed` and has no `answer`.

Use `read_reply` with the retained `messageId` when the coordinator says that it
answered, or at the start of the next turn. Do not call it in a loop.
`awaiting_reply` means end the turn. `unconfirmed` for `read_reply` is not a
consent and not an answer, and one later `read_reply` is safe because it sends
nothing.

The receipt shape was **not** read live from `/opt/Orca` by this work unit: the
sandbox worker cannot see that tree (`ls: cannot access '/opt/Orca': No such
file or directory`; the host path is outside the worker's allowlist). The shape
comes from Tier 2 read-only copies of the installed tree, and every citation
below is a line number in the ORIGINAL file:

- envelope `{ id, ok, result, _meta }`, printed as-is:
  `/opt/Orca/resources/app.asar.unpacked/out/cli/format.js:64-69`, called with
  `json` true from
  `/opt/Orca/resources/app.asar.unpacked/out/cli/handlers/orchestration/question-handler.js:46-48`;
- `_meta` is exactly `{ runtimeId }` (no other key is read):
  `/opt/Orca/resources/app.asar.unpacked/out/cli/runtime/client.js:111,184`;
- `result` required base: `answer` (`string|null`), `messageId` (non-empty
  bounded string), `threadId` (bounded string), `timedOut`, `cancelled`,
  `connectionLost` (booleans), `timeoutMs` (non-negative integer) and `mutation`
  exactly `{ requestId: bounded string, replayed: boolean }`:
  `/opt/Orca/resources/app.asar.unpacked/out/main/chunks/orcad-migration-source-retention-CC5d8zdU.js:2677,2698,2712`;
- answered adds `answerMessageId` (bounded string, required when answered);
  pending is `timedOut: true` with `answer: null` and no `answerMessageId`:
  `.../main/chunks/orcad-migration-source-retention-CC5d8zdU.js:2698,2715`;
- supported receipts are the ordinary (contract version 1) ask receipts above,
  which carry no `legacyCompatibility` object
  (`.../main/chunks/orcad-migration-source-retention-CC5d8zdU.js:2698`).

Legacy receipts are intentionally unsupported. The legacy ask handler
(`.../main/chunks/orcad-migration-source-retention-CC5d8zdU.js:2715`, function
`iLt`) runs only for a contract-version-0 Dispatch and emits distinct
`legacyCompatibility` variants: `{ resumeRequired, resumeCommand }` on the
initial return, `{ replayed, answerAcknowledgement: { questionId,
answerMessageId } }` when answered, `{ replayed, ackMessageIds: [] }` when
pending or cancelled, and `{ replayed }` or `{ recovery, readOnly,
ackMessageIds, currentDelivery }` on check paths. The CLI consumes them at
`/opt/Orca/resources/app.asar.unpacked/out/cli/handlers/orchestration/question-handler.js:49-68`.
The parser's four-key `legacyCompatibility` allowlist
(`resumeRequired`, `resumeCommand`, `replayed`, `answerAcknowledgement`) is a
synthetic union that the installed producer never emits, so every real legacy
receipt is refused and reported as `unconfirmed`. This fails closed; it is not
delivery or answer evidence. The test fixtures that use the four-key object are
synthetic, not captured producer output.

The parser enforces those key sets at every level (default deny: an unknown or
missing key, including a `_meta` extra and any real legacy compatibility
variant, is refused), derives the outcome from `timedOut`/`answer`/`answerMessageId`
(the producer never emits a wire `outcome`), and an unrecognized shape fails
closed as `unconfirmed`.

Validation (fail closed with `ValidationError`): terminal
`^term_[0-9a-f-]{36}$`, taskId `^task_[0-9a-f]{12}$`, dispatchId
`^ctx_[0-9a-f]{12}$`, outcome in `succeeded|failed` (the Orca CLI refuses `blocked`; blocked work is `failed`, with the blocker in the body), subject at most 120
characters, body at most 4096 bytes, no control characters, and no value may
start with `-`. A field the type's argv cannot carry is refused, never dropped.

Liveness (S4): before every send the broker runs
`orca orchestration worker-show --dispatch <dispatchId> --full --json` (read-only: it
reads the dispatch, its worker and its terminal and mutates nothing) and accepts
the dispatch only when the reply — `{ ok: true, result: { dispatch, worker,
terminal, … } }` — carries a `result.dispatch` whose `id` is that dispatch id,
whose `taskId` is the caller's task id, whose `assigneeHandle` is the caller's
terminal handle, whose `status` is exactly `dispatched`, and whose
`completedAt`, `terminationReason` and `capabilityRevokedAt` are all present and
null. Anything else is refused: a probe that cannot be made, a reply that is not
JSON or not a JSON object, `ok` not true, a missing `result`/`result.dispatch`,
a different dispatch/task/assignee, any other status, or a settlement field that
is non-null or missing. The accepted shape is verified against the installed CLI
and parsed by `parseOrcaDispatchProbe` in `broker/src/orca.ts`, so a CLI that
answers differently makes every report refuse with a named reason rather than
send unchecked.

### 5g. Staging chains, read half (`host_stage_list`, `host_stage_show`)

Added with phase P2 of `docs/staging/plan.md` (the table now registers 45 tools: 13
`sandbox_*` and 32 host tools). NOT INSTALLED: S17 paths the owner reviews and installs.
The approve, reject and apply tools are a later unit.

| Aspect | Value |
|---|---|
| Tools | `host_stage_list` (`chainID`), `host_stage_show` (`chainID`, `n`) in `opencode/plugins/lib/tool-specs-host-ops.ts` |
| Broker operations | `stageList`, `stageShow` (and `chainCreate`, `chainStatus`, `chainAttach`, whose tools are described at the end of this section), built in `broker/src/staging-chain.ts` |
| Fragment | `deny` in both permission fragments: the stage-review agent's own block must enable them (agent definition and workflow_optimisation task-deny override come later) |
| Broker gate | `stageList`/`stageShow` are refused unless the broker-bound session agent is in `stageReviewAgents` (`BROKER_STAGE_REVIEW_AGENTS`, default `stage-review`; names are trimmed and deduplicated on read, and the broker refuses to start if a name repeats, is not a plain agent name, or overlaps `readOnlyAgents`, a plan writer, a known role or an orchestrator identity); `STAGE_REVIEW_ONLY` |
| Role | tool admission allows exactly `host_stage_list` and `host_stage_show` (as reads) and the four stage decision tools (as admin), and denies every other tool, whatever its class; every worker operation and `ensureWorker` are refused (`STAGE_REVIEW_NO_WORKER`); it is not in `readOnlyAgents`, so it holds no host mutation |
| Access class | `stageList`, `stageShow`, `chainStatus` are `HOST_READ_OPERATIONS` (`chainStatus` is additionally refused unless the caller may `chainCreate`, so the stage-review role, workers and unbound sessions cannot read chain internals); `chainCreate`, `chainAttach` are `HOST_MUTATION_OPERATIONS` (orchestrator identities) |
| Data | read from `refs/opencode-sandbox/chain/<id>/stage/<n>`, never the session result ref; no approval prompt |
| Payload and view | `chainID`, `lane` and `sessionID` must be strings (an array or object that stringifies to a valid id is refused). `changedPaths` are worker-authored, so the reviewer's view escapes backslashes, control, zero-width and bidi characters (`\\`, `\uXXXX`), cuts each name to 300 characters (at a whole code point) and lists at most 200, reporting `changedPathsOmitted`; the broker's own checks use the full list. `stageApprove` and `stageApply` refuse a stage whose view was cut (over 200 paths or a name over 300 characters): reject it and rebuild it smaller |

Chain tools for the orchestrator (Q108, `docs/specs/chain-tools-spec.md`; NOT INSTALLED: S17 paths):

| Aspect | Value |
|---|---|
| Tools | `host_chain_create` (`lane` = `feature` or `fix`, optional `label`, the part before the colon; the plugin supplies the project directory), `host_chain_attach` (`chainID`, `sessionID`), `host_chain_status` (`chainID`); no `ctx.ask`: they change broker records only |
| Admission | only the broker-stored `gentle-orchestrator`; every other identity is denied (`CHAIN_TOOLS_ORCHESTRATOR_ONLY`, or `UNBOUND_SESSION_CHAIN_TOOL_DENIED` for an unbound session). The broker operations keep their checks |
| Fragment | `deny` in both permission fragments; the orchestrator's own block in the workflow repository enables them (a separate change) |
| Order of use | create the chain; start the writer with a prompt that asks only for `READY` and read the child `sessionID`; attach; continue the same writer with the real brief |
| Pending step | `chainAttach` on a session with no worker records `chainPending` and returns `pending: true`. When the worker is created the broker derives the snapshot (a request `snapshot` is refused) and binds the session to the stage before `ensureWorker` returns. A failed derivation or bind leaves the session `FAILED_CLOSED`; it never becomes an ordinary worker. A writer with no broker record, or an unbound one, is accepted only with `childAgent`, the agent name that the V2 plugin reads from the host for a direct child of the caller (never a model argument, never stored as the record's `agent`) |
| Owner | stage decisions stay with the owner in a `stage-review` session |

### 5h. Staging chains, decision half (`host_stage_approve`, `host_stage_reject`, `host_stage_apply`)

Added with phase P2 (unit U2b) of `docs/staging/plan.md` (that unit recorded 48 tools and 23
`ctx.ask` call sites; the current counts are in section 5). NOT INSTALLED: S17 paths the owner reviews and installs.

| Aspect | Value |
|---|---|
| Tools | `host_stage_approve` (`chainID`, `n`, `result`, `confirmProtected?`), `host_stage_reject` (`chainID`, `n`, `result`, `note`), `host_stage_apply` (`chainID`, `n`, `result`; the tool sends `confirm: "APPLY"`); each calls `ctx.ask` with the broker's own `stageShow` view of the stage before the broker operation |
| Broker operations | `stageApprove`, `stageReject`, `stageApply` in `broker/src/staging-chain.ts`; accepted only from a session bound to `stageReviewAgents`, never from a session that owns a stage of the chain (`STAGE_DECISION_NOT_WORKER`) |
| Fragment | `deny` in both permission fragments, like `host_stage_list/show`: the stage-review agent block (a later unit) enables the three as `ask`. Until then no agent can call them; the broker refuses every other identity regardless |
| Access class | `STAGE_DECISION_OPERATIONS` (host mutation, in no orchestrator identity's subset); tool admission class `HOST_ADMIN_STRUCTURED`, admitted to the stage-review role by tool name only |
| Binding | every decision names the stage's pinned result commit (`result`); a mismatch is refused |
| Record | append-only `<stateDir>/chains/<id>.decisions.json` (`APPROVED`, `REJECTED` + revision note, `APPLYING`, `APPLIED`, `APPLY_REFUSED`), each with the deciding session and agent and a timestamp; `stageList`/`stageShow` report the state and `history` |
| Apply | strictly in order (stage n's baseline must be stage n-1's newest pinned result); only `APPROVED`; source is the pinned stage commit, never the session result ref; checks: baseline divergence (S16), plan-root paths, symlink/submodule, complete preview, `git apply --check`, then `git apply` (working tree only). A stage touching S17 paths can be approved with `confirmProtected: true` (per stage, never batched) but is never applied through this path (`applyResult`'s rule, `AGENTS.md`): apply refuses it as `APPLY_REFUSED` and the owner applies it by hand; consequently stages after it cannot apply either (open item for U3). Every refusal before `git apply` is recorded as `APPLY_REFUSED` and leaves the host unchanged; an interrupted apply stays `APPLYING` and blocks further applies until the owner reconciles it |
| Not here | merge-tree replay, "approve through stage k" (see 5i for `STALE`, rebuild and reconcile) |

### 5i. Staging chains, rework and reconcile (`host_stage_reconcile`; `host_stage_reject` extended)

Added with unit U3 of `docs/staging/plan.md` (the table now registers 49 tools; 24 `ctx.ask` call
sites). NOT INSTALLED: S17 paths the owner reviews and installs.

| Aspect | Value |
|---|---|
| Tool | `host_stage_reconcile` (`chainID`, `n`, `result`); calls `ctx.ask` first; `deny` in both permission fragments like the other decision tools; admitted to the stage-review role by tool name only (`HOST_ADMIN_STRUCTURED`) |
| Broker operation | `stageReconcile` (`STAGE_DECISION_OPERATIONS`, payload `chainID`, `n`, `result`). Valid for an `APPLYING` stage (crash) or an `APPROVED` protected (S17) stage the owner applied by hand; every earlier stage must be `APPLIED`; the approval must name the pinned result. It only reads the host: when every path the stage changed equals the pinned result (deleted paths absent; symlinks, a symlinked ancestor directory, submodules, non-regular files and paths outside the project root count as differences; only content and the executable bit are verified, not other metadata or extended attributes; a stage that changed no paths is refused) it records `APPLIED` with `reconciled: true`; otherwise it records nothing and returns `differences` |
| Reject | `stageReject` now also records `STALE` (cause `stage <n> was rejected`) for every later stage not yet `APPLIED`, in the same write, and returns `stale: [n...]`. A `STALE` or `REJECTED` stage can never be approved, applied or rejected again |
| Release | rejecting a `BUILDING` stage with the all-zero `result` (40 zeros) releases the claim of a worker that was released or failed; recorded as `REJECTED` |
| Rebuild | `chainStatus.nextSnapshot` after a rejection is `{ commit: <previous stage's pinned result> }` (or `{ worktree: true }` for stage 1), offered only when that previous stage is `APPROVED` or `APPLIED`. The worker bound with `chainAttach` is a new attempt for the first `REJECTED`/`STALE` stage number. Attempt 1 keeps `stage/<n>`; attempt a > 1 is pinned create-only at `stage/<n>.<a>`; older refs are never moved. Stage status and events carry `attempt` only from attempt 2 |

### 5j. Gate verdict recorded by code (`host_gate_verdict_auto`, decision D22)

Added with unit U4b of the multi-tier orchestration spec (the tool table now registers 50 tools; still 24
`ctx.ask` call sites, because the caller is a non-LLM identity). NOT INSTALLED: S17 paths the owner reviews and installs.

| Aspect | Value |
|---|---|
| Tool | `host_gate_verdict_auto` (`name`, `taskId`, `checkpoint`, `chainID`, `n`, `expectedCriteria`, `criteria[{id, p?}]`, `testRunRefs`); no `ctx.ask`; `deny` in both permission fragments |
| Broker operation | `gateVerdictAuto` (`GATE_ROUTER_OPERATIONS`; in no `HOST_MUTATION_IDENTITY_OPERATIONS` subset); accepted only from a session bound to a `gateRouterAgents` name (config, default empty; `BROKER_GATE_ROUTER_AGENTS`). The router holds no other operation, no worker and no sandbox operation |
| Access class | tool admission classes `HOST_ADMIN_STRUCTURED`, admitted to the gate router by tool name only (`decideGateRouter`); every other identity, and an unbound session, is denied |
| Existing tool | `host_gate_verdict` (PLANNER only, append-only) is unchanged |
| Derived by the broker | touched paths (stage baseline..result), `## Allowed edit surfaces` of the plan document, diff-line budget (`maxApplyDiffLines`), test exit status only from a broker-written log whose header binds it to the project and the stage result's tree and that is not older than the pinned result; the plan `## Tasks` section must list `taskId`; `## Allowed edit surfaces` bullets inside fenced code are ignored; the stage is re-checked under the plan-document lock before the append; anything missing fails closed |
| Test evidence (D30) | written by the broker at stage finish, not by `testRun`: each configured runner of the project (`BROKER_TEST_RUNNERS`, broker config only; see the runner fields below this table) is run inside the worker sandbox in `/work/<cwd>` (argv vector, runner timeout, per-stream output cap, env `CI`/`NO_COLOR`), and bound to the stage only if the sandbox tree equals the pinned result's tree before and after; non-zero exit, timeout, signal or output over the cap is a failing log, an infrastructure failure writes none; the ids appear as `testRunRefs` on `stageShow`/`stageList`/`chainStatus` (a pointer; the gate re-validates). `argv[0]` must exist inside the worker image (see the runner fields below this table). Host `testRun` logs carry no binding and are never gate evidence. No log is written when git-ignored files exist in `/work` outside `BROKER_EVIDENCE_IGNORED_ALLOW` (JSON array of literal repo-relative paths, default `["node_modules"]`), or when the hashed tree contains a gitlink (mode 160000, a nested repository) or the worker repository sets `core.fileMode=false`, `core.symlinks=false`, `core.worktree` (any value), `core.bare=true` or `core.sparseCheckout=true`. Residual, not detected: a nested git repository (the tree records only a gitlink, mode 160000, while the runner sees the repository's tracked and untracked files); tracked `*.bundle` files and `.broker-tmp/` (excluded from `add -A`, so the index version is kept while the file the runner reads can differ); anything outside `/work`; file mode when the worker sets `core.fileMode=false` (the tree says 100644, the runner sees an executable); `.gitattributes` text/eol normalisation; and symlinks (the tree records the link, the runner follows it). The hash is computed inside a worker-controlled sandbox, so it is a consistency check and not a trust boundary (a live process can swap the index file or set `core.worktree`); a green log proves only that the stage passes its own tests under those conditions. One finish per session at a time (an overlapping `prepareResult`/`keepResult` is refused; the reaper skips a session being finished and never overlaps its own sweeps). `destroyWorker` is refused during a finish; a finish that never settles loses the guard after the runners' timeouts plus 5 minutes; `<stateDir>/test-runs` keeps the newest 500 logs |
| Supplied by the router | the per-criterion probabilities from Jev (unverifiable by the broker: the router identity is their trust root), the expected criterion ids, the stage and log references |
| Record | one line on the `## Gates` log of `odd/tasks/<name>.md`, author = the bound router identity, `ref=d22-auto:<checkpoint>:<chain>.<n>:sha256:<digest>`; only a first `PASS`; replay-idempotent; refused after a PLANNER `REFINE`/`ESCALATE` or any existing `PASS` |

Runner fields (Q202):

- `projects` is optional. It is an array of 1 to 32 unique strings. Each string is an exact project id (`repo`, or `worktrees~<project>~<name>`) or an id prefix that ends in `~*` (`worktrees~<project>~*`). No other wildcard is valid. A bad value stops the broker at start with `invalid BROKER_TEST_RUNNERS[i].projects`.
- A runner without `projects` applies to all projects. `repo~*` does not match `repo`.
- Stage evidence, `gateVerdictAuto` and the host `testRun` use only the runners of the project. With no runner for the project, the broker writes no evidence and the gate tests check stays missing. The host `testRun` refuses a runner of another project with `TEST_RUNNER_PROJECT_MISMATCH`.
- `argv[0]` must be a path in the worker image: `/usr/bin/python3`, `/usr/local/bin/bun`, `/usr/bin/node` or `/usr/bin/sqlite3`. A host path such as `/home/linuxbrew/...` gives exit 127. `nodejs` and `sqlite3` are in the image only after a rebuild with `scripts/build-worker-image`.
- To set more environment variables, use the `/usr/bin/env` form. Example: `["/usr/bin/env","PYTHONPYCACHEPREFIX=/tmp/pyc","/usr/bin/python3","-m","unittest","discover","-s","tests"]`. The rebuilt image gives the worker user the home folder `/home/worker`; an older image has none.
- The runner of this repository (Q205) is `{"id":"broker-tests","language":"typescript","argv":["/bin/sh","/work/scripts/stage-tests"],"cwd":".","timeoutMs":300000,"maxOutputBytes":4194304,"projects":["sandbox-integration","worktrees~agent-sandbox-integration~*"]}`. It does not run `v2-reviewer-server.test.ts`, and its output says so. For a stage that changes the reviewer server, run `scripts/test-v2-reviewer` on the host.
- Python writes `__pycache__` folders. If git ignores them, list each folder as a literal path in `BROKER_EVIDENCE_IGNORED_ALLOW`, for example `["node_modules","scripts/__pycache__","tests/__pycache__"]`. If not, the broker writes no log.

### 5k. Run-bound Codex review (`host_codex_review`, Q195)

This is the 54th tool. When it was added, section 5 registered **54 tools** (13 `sandbox_*`,
41 host tools), of which **26** call `ctx.ask`. NOT INSTALLED: the tool row and
both permission rows are a manual S17/workflow handoff, not installed until the
owner merges and restarts.

`host_codex_review` asks the broker to start ONE Run-bound, read-only Tier 4
Codex review of the exact approved post-correction UNAPPLIED diff. The broker
returns the S17 receipt as soon as `worker-start` succeeds: the call does not
wait for or read a verdict, grants no consent, and does not run, acknowledge or
start a native review. Codex sends its own `worker_done` to the Run inbox; the
Tier 2 that owns the Run reads the verdict and tells the master.

| Aspect | Value |
|---|---|
| Tool | `host_codex_review` (`opencode/plugins/lib/tool-specs-host-ops.ts`, one shared spec for V1/V2); plugin client budget `OPERATION_TIMEOUT_MS.codexReview` = 130_000 (`opencode/plugins/lib/broker-client.ts:115`) covers the whole broker call (gate, STATUS, evidence, Run probe, brief, launch), not launch alone; the Orca `worker-start` spawn deadline is `ORCA_CODEX_START_TIMEOUT_MS` = 120_000 (`broker/src/orca.ts:677`) |
| Caller | broker-stored session bound to `gentle-orchestrator` AND in `readOnlyAgents`; the envelope `agent` is not proof (`broker/src/role-policy.ts`, `broker/src/service.ts` `authorizeHostDispatch` branch, `broker/src/codex-review.ts`) |
| Class | `CODEX_REVIEW_OPERATIONS` / `HOST_APPROVED_MUTATION` (`broker/src/validation.ts`, `TOOL_CLASSIFICATION_INVENTORY`); not in `HOST_MUTATION_OPERATIONS` and not granted to any `pm-*` role |
| Fragment | `deny` in both `opencode/config-fragments/sandbox-permissions.jsonc` and `opencode/plugins-v2/config-fragments/sandbox-permissions.jsonc` |
| Plugin ask | `buildCodexReviewAsk`: one `ctx.ask` per call, `always: []`, metadata names both commits, the spec path, the Run ID and `one Codex review dispatch; not consent; not native review`; Tier 2 selects Allow once for the intended Run |
| Workflow (handoff, not this repo) | global `permission.host_codex_review = "deny"` plus a sole `agent["gentle-orchestrator"]` `ask` in both config versions (V2 derived by `scripts/derive-v2-config.py --apply`) |

**Input (S3).** Strict object, four required string fields and no other keys:
`baseCommit` and `headCommit` each `^[0-9a-f]{40}$`, non-zero, `head != base`;
`specPath` a project-relative POSIX `.md` path, 1-512 bytes, no leading `/` or
`-`, no `..` segment and no control character; `runId` `^run_[0-9a-f]{12}$`.
The plugin alone sets `projectDir` from `currentProjectDirectory(ctx.directory)`;
the broker payload has exactly `projectDir`, `baseCommit`, `headCommit`,
`specPath`, `runId`. No caller agent, model, effort, argv, shell text, prompt
text or test output is a tool input.

**Ordered checks (S15, first failure wins).** Caller, payload boundary, registered
root, contained spec (regular file <= 256 KiB, exactly one `Threat model:` line
<= 1024 bytes), exact candidate (each object resolves to itself, both trees,
base ancestry, nonempty diff), owned native approval (gentle-ai STATUS with
`--lineage <id>`, `--base-ref <baseCommit>`, `--committed-only`, base and head
trees both exact, no consent record read or written), bound test evidence
(broker test-run logs for the project and head tree; no raw output in the brief),
existing Run binding (Orca `run-show` + `worker-list`; worktree-level, NOT a
session-to-Run ownership proof; the entry must be a live `opencode2` worker with an open dispatch, and its
terminal is the `--from` of the launch, Q207), fixed brief and role contract
(`~/ai-workspace/workflow_optimisation-main/roles/tier-4.md` default, contains
`# Tier 4: Codex`), then exactly one `worker-start`, never retried. Receipt mode
returns at launch: no inbox read, no send and no verdict wait. See
`broker/src/codex-review.ts`, `broker/src/codex-review-gate.ts`,
`broker/src/codex-review-approval.ts`, `broker/src/codex-review-brief.ts`,
`broker/src/orca.ts` and `broker/src/server.ts` case `codexReview`.

**Receipt (S17).**
```text
{
  "schema": "opencode-sandbox.codex-review-receipt/v1",
  "candidate": { "baseCommit", "headCommit", "baseTree", "headTree", "specPath", "specSha256" },
  "nativeReview": { "lineage", "authorityState" },
  "codex": { "runId", "dispatchId", "taskId", "effort" }
}
```
`codex.effort` is the `--effort` value actually sent in `worker-start`; for
`medium` risk no flag is sent and the receipt effort is `"default"`.

**Closed refusal set (S19).** `CodexReviewError extends Error` with its own `code`;
refusal text never echoes caller values, paths, IDs, record contents or raw
process output; a broker-observed dispatch ID is carried only where the row
allows and is never invented; no `CONSENT_*` code.

| Code | Condition |
|---|---|
| `codex_review_orchestrator_only` | Stored caller fails the orchestrator check or the session is unbound. |
| `codex_review_input_invalid` | Input shape or field fails S3. |
| `codex_review_project_refused` | Root is not registered or an approved worktree. |
| `codex_review_spec_refused` | Spec fails containment, file, size or threat-model checks. |
| `codex_review_candidate_refused` | Candidate fails object, tree, ancestry or nonempty-diff checks. |
| `codex_review_native_unavailable` | STATUS fails, times out, truncates, is not JSON or returns an unknown envelope. |
| `codex_review_native_not_approved` | No owned approved lineage, or more than one approved match. |
| `codex_review_candidate_mismatch` | Approved status does not bind the requested base and head trees. |
| `codex_review_test_evidence_missing` | No broker test-run log binds the project and head tree. |
| `codex_review_role_contract_missing` | Role contract is missing, nonregular, oversized, blank or lacks its marker. |
| `codex_review_run_refused` | Run probe fails, the Run is not open, or no live OpenCode master with an open dispatch uses this worktree. |
| `codex_review_launch_failed` | Orca binary is missing, start fails, or receipt is malformed or has an absent or different Run. |
| `codex_review_timed_out` | Launch call deadline passes before settlement. In receipt mode no dispatch ID was observed, so the refusal carries none. |
| `codex_review_verdict_invalid` | Reserved for the settlement/verdict reader; not used by the receipt route. Carries the broker-observed dispatch ID when used. |

**Ownership limit (accepted residual, S20).** The Run check is a worktree
binding only. Two open Runs with live dispatches in the same worktree cannot be
distinguished by stored master-session ownership, and no session-to-Run record
exists; Tier 2 selects Allow once for the intended Run. Do not claim stronger
ownership proof. On any refusal, stop and report the code; do not retry the same
candidate.

### Discrepancies (explicitly flagged)

1. **In code, missing from the permission fragment:** `sandbox_copy_in` and
   `sandbox_copy_out` are registered (`sandbox-tools.ts:406,438`) and are
   host-boundary operations that call `ctx.ask`
   (`sandbox-tools.ts:424-433,454-459`), but `sandbox-permissions.jsonc` has no
   entry for either. Without explicit entries they fall to whatever the installed
   config defaults to — a genuine configuration gap to close when the fragment is
   merged.
2. **In the permission fragment, no registering plugin found in this repo:**
   `host_system`, `host_service_status`,
   `host_tailscale_status`, `host_memory`, `host_disk_usage`,
   `host_network_listeners`, `host_process_list`, `host_docker_list`,
   `host_docker_logs` (`host_service_logs` has a tool since 22/12/26, see 5a). A repo-wide search
   finds these names only in that fragment and in `SYSTEM_PROMPT.md:648-651`;
   they do not appear in `opencode/plugins/**` or in the installed
   `~/.config/opencode/plugins/**`. Their broker read config exists
   (`broker/src/config.ts:247-259`, `DEFAULT_HOST_READ_CONFIG`), but the
   registering plugin was not found — see section 8.
3. The 20 default-registered host tools are represented in active tables 5a,
   5b, and 5d. The 13 SDD entries are denied and retained only in the dormant
   table (5c); they are not part of the default tool count. The nine `host_*`
   read names in item 2 still have no registering plugin identified.

---

## 6. Rate-limit fallback exclusion

Required change (external file, **not in this repo**):
`~/.config/opencode/plugins/opencode-rate-limit-fallback-mapped/src/config.ts`.
Add all six `asi-review-*` names to `DEFAULT_EXCLUDE_AGENTS` (currently
`config.ts:169-174`).

Reason, verbatim from that file's comment (`config.ts:160-168`):

```
 * Bound review-agent sessions are never replayed. The fallback replay goes
 * through session.abort -> session.revert -> session.promptAsync with the
 * same agent, which bypasses the review plugin's task-tool context injection
 * (execute.before interception), so a replayed reviewer would refuse or emit
 * a malformed envelope. Receipt-driven reviews therefore stay reliable when
 * the primary provider is rate-limited: opencode's own retry and the native
 * review flow's STATUS-driven relaunch are the designed recovery.
```

Required resulting list (add the six `asi-review-*` names):

```ts
export const DEFAULT_EXCLUDE_AGENTS = [
  "review-risk",
  "review-resilience",
  "review-readability",
  "review-reliability",
  "asi-review-risk",
  "asi-review-resilience",
  "asi-review-readability",
  "asi-review-reliability",
  "asi-review-refuter",
  "asi-review-validator",
]
```

Note: the installed list currently omits `review-refuter` and `review-validator`
too — it contains only the four lens names (`config.ts:169-174`), whereas the
installed transport handles six names
(`opencode/plugins/reviewer-relay-transport.ts:73-80`). If the intent is "every
bound review agent is excluded", those two installed names must be added
alongside the six relay names.

---

## 7. Host items to verify or restore

### Profile write-root inventory (`scripts/register-project.ts`)

Registration creates and grants each registered project's `.codegraph` and
grants its `.git` read-write (the `.git` grant is written only when
`git init -b main` has already created it; see `docs/threat-model.md`).

### `BROKER_PROTECTED_SECURITY_FILES`

The repository template holds the full S17 list
(`systemd-user/broker.env:25-28`, listing `broker/src/**`, `broker/package.json`,
`broker/tsconfig.json`, `nono/profile/**`, `opencode/plugins/**`,
`opencode/config-fragments/**`, `systemd-user/**`, `scripts/**`,
`tests/security/**`, `tests/acceptance/**`, `docs/threat-model.md`). The
authoritative broker default is the same list (`broker/src/config.ts:217-229`).
The installed file (`~/.config/opencode-sandbox/broker.env`) is user-owned and
was not read during this repository inspection. OpenSpec line 71 is a recorded
acceptance task saying the live value was temporarily `[]`; it is not current
live-state evidence. **Action:** the user must verify the installed value and
restore the full list if needed, then restart `sandbox-broker`.

### `nono/profile/opencode-secure.json` (in sync?)

Repo copy: `nono/profile/opencode-secure.json` (meta version `0.1.2`). Installed
target: `~/.config/nono/profiles/opencode-secure.json`
(`scripts/install-user-files:71`, `:76`). The repo profile already allows
`$HOME/.config/opencode` (line 28) and grants read access to
`$HOME/agent-sandbox-integration` plus the repo `.atl`/`.codegraph` write roots
(lines 38-39, 68). **Sync state unconfirmed** — see section 8.

### `opencode/config-fragments/sandbox-permissions.jsonc` (merged or not)

**Not merged.** The live `~/.config/opencode/opencode.json` differs from the
fragment in every material respect:

- `bash` is a rule map with catch-all `"*": "ask"` — not a single `"deny"`
  (`~/.config/opencode/opencode.json:1484-1565`).
- The only host tool present is `host_sdd_status: allow`
  (`~/.config/opencode/opencode.json:1599`); none of the `host_review_*`,
  `host_git_*`, `host_gh_*`, `host_plan_*`, or `host_sdd_attempt_*` mutation
  entries exist in the live global permission block.
- `sandbox_copy_in` / `sandbox_copy_out` are `deny`, and the other `sandbox_*`
  entries do not match the fragment's allow/ask split
  (`~/.config/opencode/opencode.json:1603-1615`).
- The live `read.deny` list is the older, shorter set
  (`~/.config/opencode/opencode.json:1566-1581`) and lacks the fragment's
  `.gnupg`, `.kube`, `.config/gcloud`, `.git-credentials`, and `.netrc` entries.

This matches the installer's design: step 2 explicitly does **not** merge JSON
and only emits a review diff (`scripts/install-user-files:82-91`). The six
`asi-review-*` agents are likewise **not merged** (host `opencode.json` has no
`asi-review-*` key; the only occurrences under `~/.config/opencode` are the
relay plugin's own `RELAY_AGENTS` constant). **Action:** the user manually
merges `sandbox-permissions.jsonc` and `reviewer-relay-agents.jsonc` after
review, then restarts secured OpenCode.

---

## 8. Unverified-by-design

Everything below was **not** confirmable from the repository or from readable
host files in this session. It is stated as unconfirmed, not guessed.

1. **Live `BROKER_PROTECTED_SECURITY_FILES` value.** The installed
   `~/.config/opencode-sandbox/broker.env` is user-owned and was not read from
   this repository session. The relax-to-`[]` statement is recorded in
   `openspec/changes/agent-host-tools/tasks.md:71`; it is historical repository
   evidence, not a direct observation of the current live value.
2. **Live nono profile sync.** `~/.config/nono/profiles/` is not readable from
   this session (permission denied), so repo copy vs installed copy parity is
   unconfirmed. Compare with `cmp` at restore time.
3. **Byte parity of installed plugin files.** The five files in section 2 are
   present at their installed paths, but whether those bytes equal the repo
   copies was not verified. The host directory also contains multiple
   `sandbox-tools.ts.bak-*` backups, so the active file's provenance is
   unconfirmed.
4. **Registering plugin for the nine `host_*` read tools.** No plugin in this
   repo or in the readable installed plugins directory registers `host_system`,
   `host_service_status`, `host_tailscale_status`,
   `host_memory`, `host_disk_usage`, `host_network_listeners`,
   `host_process_list`, `host_docker_list`, or `host_docker_logs`. They appear
   only in `sandbox-permissions.jsonc:64-73` and `SYSTEM_PROMPT.md:648-651`.
   Whether a separate (unreadable or uninstalled) plugin provides them is
   unconfirmed.
5. **`BROKER_REAP_INTERVAL_MS=3600000` removal.** Referenced as a live carry-
   forward (`openspec/changes/agent-host-tools/tasks.md:71`), but the live
   `broker.env` could not be read to confirm its current presence.
6. **Whether the installed `reviewer-relay-transport.ts` matches repo bytes.**
   It is present on host; the change's own apply-progress recorded it as *not*
   installed at that time (`openspec/changes/reviewer-relay-transport/apply-progress.md:97`),
   so the current installed bytes are unconfirmed.
7. **Test results.** No test suite was run for this document (no code changed),
   so no pass/fail count is claimed here. Existing counts cited elsewhere in the
   repo are the change artifacts' claims, not re-verified here.
8. **Git commit state.** The work is described as uncommitted
   (`docs/TODO.md:7-9`), but the working-tree state was not inspected directly
   (no git command surface in this session).

---

## Appendix A — apply-ready config blocks

Target: the live global config `~/.config/opencode/opencode.json`. Every block below is
copied verbatim from a cited repo source; where a live value was not read in the cited
range it is marked **unconfirmed**. **Nothing here is applied automatically** — this is the
manual merge the user reviews and applies (section 1), then restarts secured OpenCode.

### A.1 — The six agent objects, verbatim

Source: `opencode/config-fragments/reviewer-relay-agents.jsonc:26-205`. Insert these six
keys **inside** the existing top-level `"agent": { … }` object (live line 3) — never as a
second top-level `"agent"` key (see A.3). All eight fields are carried verbatim:
`description`, `hidden`, `mode`, `model`, `variant`, `prompt`, `tools`, `permission`.

```jsonc
"asi-review-risk": {
  "description": "Relay reviewer (R1 risk lens). Provider-materialized prompt only.",
  "hidden": true,
  "mode": "subagent",
  "model": "openai/gpt-5.6-sol",
  "variant": "high",
  "prompt": "Follow only the provider-materialized review prompt. Do not inspect the live worktree, delegate, or edit anything.",
  "tools": { "*": false, "bash": false, "edit": false, "read": false, "task": false, "write": false },
  "permission": {
    "bash": "deny",
    "edit": "deny",
    "write": "deny",
    "webfetch": "deny",
    "task": { "*": "deny" },
    "ctx_memory": "deny",
    "sandbox_bash": "deny",
    "sandbox_edit": "deny",
    "sandbox_write": "deny",
    "sandbox_apply_patch": "deny",
    "sandbox_apply": "deny",
    "sandbox_copy_in": "deny",
    "sandbox_copy_out": "deny",
    "sandbox_discard": "deny",
    "sandbox_finish": "deny",
    "sandbox_read": "deny",
    "sandbox_list": "deny",
    "sandbox_grep": "deny",
    "sandbox_diff": "deny"
  }
},
"asi-review-resilience": {
  "description": "Relay reviewer (R4 resilience lens). Provider-materialized prompt only.",
  "hidden": true,
  "mode": "subagent",
  "model": "openai/gpt-5.6-luna",
  "variant": "high",
  "prompt": "Follow only the provider-materialized review prompt. Do not inspect the live worktree, delegate, or edit anything.",
  "tools": { "*": false, "bash": false, "edit": false, "read": false, "task": false, "write": false },
  "permission": {
    "bash": "deny",
    "edit": "deny",
    "write": "deny",
    "webfetch": "deny",
    "task": { "*": "deny" },
    "ctx_memory": "deny",
    "sandbox_bash": "deny",
    "sandbox_edit": "deny",
    "sandbox_write": "deny",
    "sandbox_apply_patch": "deny",
    "sandbox_apply": "deny",
    "sandbox_copy_in": "deny",
    "sandbox_copy_out": "deny",
    "sandbox_discard": "deny",
    "sandbox_finish": "deny",
    "sandbox_read": "deny",
    "sandbox_list": "deny",
    "sandbox_grep": "deny",
    "sandbox_diff": "deny"
  }
},
"asi-review-readability": {
  "description": "Relay reviewer (R2 readability lens). Provider-materialized prompt only.",
  "hidden": true,
  "mode": "subagent",
  "model": "openai/gpt-5.6-luna",
  "variant": "",
  "prompt": "Follow only the provider-materialized review prompt. Do not inspect the live worktree, delegate, or edit anything.",
  "tools": { "*": false, "bash": false, "edit": false, "read": false, "task": false, "write": false },
  "permission": {
    "bash": "deny",
    "edit": "deny",
    "write": "deny",
    "webfetch": "deny",
    "task": { "*": "deny" },
    "ctx_memory": "deny",
    "sandbox_bash": "deny",
    "sandbox_edit": "deny",
    "sandbox_write": "deny",
    "sandbox_apply_patch": "deny",
    "sandbox_apply": "deny",
    "sandbox_copy_in": "deny",
    "sandbox_copy_out": "deny",
    "sandbox_discard": "deny",
    "sandbox_finish": "deny",
    "sandbox_read": "deny",
    "sandbox_list": "deny",
    "sandbox_grep": "deny",
    "sandbox_diff": "deny"
  }
},
"asi-review-reliability": {
  "description": "Relay reviewer (R3 reliability lens). Provider-materialized prompt only.",
  "hidden": true,
  "mode": "subagent",
  "model": "opencode-go/glm-5.3-flash",
  "variant": "high",
  "prompt": "Follow only the provider-materialized review prompt. Do not inspect the live worktree, delegate, or edit anything.",
  "tools": { "*": false, "bash": false, "edit": false, "read": false, "task": false, "write": false },
  "permission": {
    "bash": "deny",
    "edit": "deny",
    "write": "deny",
    "webfetch": "deny",
    "task": { "*": "deny" },
    "ctx_memory": "deny",
    "sandbox_bash": "deny",
    "sandbox_edit": "deny",
    "sandbox_write": "deny",
    "sandbox_apply_patch": "deny",
    "sandbox_apply": "deny",
    "sandbox_copy_in": "deny",
    "sandbox_copy_out": "deny",
    "sandbox_discard": "deny",
    "sandbox_finish": "deny",
    "sandbox_read": "deny",
    "sandbox_list": "deny",
    "sandbox_grep": "deny",
    "sandbox_diff": "deny"
  }
},
"asi-review-refuter": {
  "description": "Relay refuter. Provider-materialized prompt only.",
  "hidden": true,
  "mode": "subagent",
  "model": "opencode-go/qwen3.7-plus",
  "variant": "high",
  "prompt": "Follow only the provider-materialized refutation prompt. Do not add findings, modify anything, or delegate.",
  "tools": { "*": false, "bash": false, "edit": false, "read": false, "task": false, "write": false },
  "permission": {
    "bash": "deny",
    "edit": "deny",
    "write": "deny",
    "webfetch": "deny",
    "task": { "*": "deny" },
    "ctx_memory": "deny",
    "sandbox_bash": "deny",
    "sandbox_edit": "deny",
    "sandbox_write": "deny",
    "sandbox_apply_patch": "deny",
    "sandbox_apply": "deny",
    "sandbox_copy_in": "deny",
    "sandbox_copy_out": "deny",
    "sandbox_discard": "deny",
    "sandbox_finish": "deny",
    "sandbox_read": "deny",
    "sandbox_list": "deny",
    "sandbox_grep": "deny",
    "sandbox_diff": "deny"
  }
},
"asi-review-validator": {
  "description": "Relay targeted validator. Provider-materialized prompt only.",
  "hidden": true,
  "mode": "subagent",
  "model": "opencode-go/glm-5.3-flash",
  "variant": "max",
  "prompt": "Follow only the provider-materialized validation prompt. Do not edit files or delegate.",
  "tools": { "*": false, "bash": false, "edit": false, "read": false, "task": false, "write": false },
  "permission": {
    "bash": "deny",
    "edit": "deny",
    "write": "deny",
    "webfetch": "deny",
    "task": { "*": "deny" },
    "ctx_memory": "deny",
    "sandbox_bash": "deny",
    "sandbox_edit": "deny",
    "sandbox_write": "deny",
    "sandbox_apply_patch": "deny",
    "sandbox_apply": "deny",
    "sandbox_copy_in": "deny",
    "sandbox_copy_out": "deny",
    "sandbox_discard": "deny",
    "sandbox_finish": "deny",
    "sandbox_read": "deny",
    "sandbox_list": "deny",
    "sandbox_grep": "deny",
    "sandbox_diff": "deny"
  }
}
```

### A.2 — The global `permission` object to merge

Source: `opencode/config-fragments/sandbox-permissions.jsonc:31-105`. Merge these entries
**inside** the existing top-level `"permission": { … }` object — never as a second top-level
`"permission"` key (see A.3). Do **not** carry over the fragment's top-level `"$schema"`
(fragment line 30). `"bash": "deny"` is a deliberate **whole-key replacement** of the live
bash rule map (`~/.config/opencode/opencode.json:1484-1565`); `"read"` keeps the live
**rule-map** shape and the **union** of both deny sets (never a replacement — the fragment
says "Do not weaken"; the fragment's own `{ "allow": [], "deny": [ … ] }` shape is defective
— see the resolution note below).

```jsonc
"bash": "deny",
"edit": "deny",
"write": "deny",
"apply_patch": "deny",
"read": {
  "*": "allow",
  "**/.local/share/opencode/auth.json": "deny",
  "**/.ssh/**": "deny",
  "**/.gnupg/**": "deny",
  "**/.aws/**": "deny",
  "**/.kube/**": "deny",
  "**/.config/gcloud/**": "deny",
  "**/.config/gh/hosts.yml": "deny",
  "**/.git-credentials": "deny",
  "**/.netrc": "deny",
  "**/.env*": "deny",
  "**/*.key": "deny",
  "**/*.pem": "deny",
  "**/.aws/credentials": "deny",
  "**/.credentials/**": "deny",
  "**/.env": "deny",
  "**/.env.*": "deny",
  "**/Library/Keychains/**": "deny",
  "**/credentials.json": "deny",
  "**/secrets/**": "deny",
  "*.env": "deny",
  "*.env.*": "deny"
},
"sandbox_read": "allow",
"sandbox_list": "allow",
"sandbox_grep": "allow",
"sandbox_write": "allow",
"sandbox_edit": "allow",
"sandbox_apply_patch": "allow",
"sandbox_bash": "allow",
"sandbox_diff": "allow",
"sandbox_finish": "allow",
"sandbox_apply": "ask",
"sandbox_discard": "allow",
"sandbox_copy_in": "ask",
"sandbox_copy_out": "ask",
"host_system": "allow",
"host_service_status": "allow",
"host_service_logs": "allow",
"host_tailscale_status": "allow",
"host_memory": "allow",
"host_disk_usage": "allow",
"host_network_listeners": "allow",
"host_process_list": "allow",
"host_docker_list": "allow",
"host_docker_logs": "allow",
"host_sdd_status": "deny",
"host_sdd_continue": "deny",
"host_sdd_verify_validate": "deny",
"host_sdd_task_result": "deny",
"host_review_assess": "allow",
"host_review_mode_status": "allow",
"host_review_status": "allow",
"host_review_lens_context": "allow",
"host_sdd_attempt_acquire": "deny",
"host_sdd_attempt_status": "deny",
"host_sdd_attempt_begin": "deny",
"host_sdd_attempt_rescope": "deny",
"host_sdd_attempt_finish": "deny",
"host_sdd_attempt_reset": "deny",
"host_sdd_attempt_grant": "deny",
"host_sdd_attempt_settle": "deny",
"host_git_commit": "ask",
"host_git_clear_commit_intent": "ask",
"host_git_push": "ask",
"host_gh_issue_create": "ask",
"host_plan_append": "ask",
"host_register_project": "ask",
"host_review_start": "ask",
"host_review_capture_result": "ask",
"host_review_capture_unachievable": "ask",
"host_review_acknowledge_approved": "ask",
"host_review_capture_correction_plan": "ask",
"host_review_capture_refuter": "ask",
"host_review_capture_validation": "ask",
"host_review_validate": "ask",
"host_review_recover": "ask",
"host_sdd_archive_compose": "deny"
```

**`read` deny-pattern union (shown explicitly).** Live list
(`~/.config/opencode/opencode.json:1568-1580`; 13 patterns):

`**/*.key`, `**/*.pem`, `**/.aws/credentials`, `**/.config/gh/hosts.yml`,
`**/.credentials/**`, `**/.env`, `**/.env.*`, `**/.ssh/**`, `**/Library/Keychains/**`,
`**/credentials.json`, `**/secrets/**`, `*.env`, `*.env.*`

Fragment list (`opencode/config-fragments/sandbox-permissions.jsonc:39-50`; 12 patterns):

`**/.local/share/opencode/auth.json`, `**/.ssh/**`, `**/.gnupg/**`, `**/.aws/**`,
`**/.kube/**`, `**/.config/gcloud/**`, `**/.config/gh/hosts.yml`,
`**/.git-credentials`, `**/.netrc`, `**/.env*`, `**/*.key`, `**/*.pem`

Union (21 unique patterns; shared entries are `**/*.key`, `**/*.pem`,
`**/.config/gh/hosts.yml`, `**/.ssh/**`):

`**/.local/share/opencode/auth.json`, `**/.ssh/**`, `**/.gnupg/**`, `**/.aws/**`,
`**/.kube/**`, `**/.config/gcloud/**`, `**/.config/gh/hosts.yml`,
`**/.git-credentials`, `**/.netrc`, `**/.env*`, `**/*.key`, `**/*.pem`,
`**/.aws/credentials`, `**/.credentials/**`, `**/.env`, `**/.env.*`,
`**/Library/Keychains/**`, `**/credentials.json`, `**/secrets/**`, `*.env`, `*.env.*`

Merge order: in a rule map the **last matching rule wins**, so emit the catch-all
`"*": "allow"` **first**, then the 21 deny patterns above. A catch-all placed last would
neutralise every deny before it.

> **RESOLVED (2026-09-14): `read` is a rule map, not an `allow`/`deny` object.** Per the
> official permissions documentation (`opencode.ai/docs/permissions`, page updated
> 2026-09-14), permissions are keyed by tool name, and every permission that takes tool
> input — `read` (matches the file path), `bash` (matches the parsed command), `glob` (the
> pattern), `grep` (the regex), `webfetch` (the URL), `task` (the subagent type), `skill`
> (the skill name) — uses the **rule-map** object syntax
> `{ "<pattern>": "allow" | "ask" | "deny", … }`. Rules are evaluated by pattern match with
> the **last matching rule winning**, so the catch-all `"*"` must come **first** and the
> specific rules after it. The documented default for `read` is itself a rule map:
> `{"*": "allow", "*.env": "deny", "*.env.*": "deny", "*.env.example": "allow"}`.
> **There is no `{ "allow": [], "deny": [ … ] }` shape in the documented config.** The
> fragment (`opencode/config-fragments/sandbox-permissions.jsonc`) expresses `read` that
> way; merged literally it becomes a rule map whose `allow` and `deny` keys match no file
> path, so the fragment's protected-secret denies would **silently not apply**. That is a
> real defect in the fragment, and the fragment is S17
> (`opencode/config-fragments/**`), so fixing it is a user-reviewed change. The merge shown
> above therefore keeps the live **rule-map** shape with `"*": "allow"` first, followed by
> the 21-pattern union. The same rule-map + last-match-wins semantics apply to every other
> input-matching permission in this manifest, so no entry in A.2 may use an `allow`/`deny`
> sub-object.

**Other fragment-level keys that must not be duplicated.** `reviewer-relay-agents.jsonc`
has exactly one top-level key, `"agent"` (line 25); `sandbox-permissions.jsonc` has
`"$schema"` (line 30) and `"permission"` (line 31). Only the permission object above is
taken from `sandbox-permissions.jsonc` — never its `"$schema"` — and no **second** top-level
`"agent"` / `"permission"` / `"$schema"` key may be introduced (see A.3).

### A.3 — Insertion points and hazards

- **The six agents** go inside the existing top-level `"agent": { … }` object (live line 3),
  as six new keys alongside the existing agent keys.
- **The permission entries** go inside the existing top-level `"permission": { … }` object
  (the live block holding `bash` at 1484-1565 and `read` at 1566-1581; closes at line 1621).
- **Most damaging failure mode:** a repeated JSON key is **valid JSON**, and OpenCode is
  **last-key-wins**. A **second** top-level `"agent"`, `"permission"`, or `"$schema"` key
  therefore **silently discards** every existing agent (a second `"agent"`) or the entire
  permission block (a second `"permission"`) with no parse error and no warning. The edit
  must **extend** the existing objects, never append new top-level ones.
- Keep the top-level `"plugin"` array (starts at live line 1622) untouched.

### A.4 — Live before-state for self-check

Diff before/after to prove nothing was lost.

- **`agent` key list:** **unconfirmed** — only live lines 1-6 were read (line 3 is
  `"agent": {`; first key `"explore"` at line 4). Section 7 records that the live config
  has **no** `asi-review-*` key (`docs/config-manifest-host-tools.md:460-462`).
- **`permission` block shape** (ranges cited in section 7):
  - `bash`: rule map, catch-all `"*": "ask"` (live 1484-1565).
  - `read`: rule map, `"*": "allow"` + 13 deny patterns (live 1566-1581).
  - `grep` `"ask"`, `glob` `"allow"`, `edit` `"deny"`, `write` `"deny"`,
    `external_directory` `"allow"` (live 1582-1586).
  - Only host tool present: `host_sdd_status` = `"allow"` (live 1599).
  - `sandbox_*` (live 1603-1615): `sandbox_diff`, `sandbox_grep`, `sandbox_list`,
    `sandbox_read` = `"allow"`; `sandbox_apply`, `sandbox_apply_patch`,
    `sandbox_copy_in`, `sandbox_copy_out`, `sandbox_discard`, `sandbox_edit`,
    `sandbox_finish`, `sandbox_write` = `"deny"`; `sandbox_bash` = `"ask"`.
  - Tail: `ctx_memory` `"deny"` (1619), `host_register_project` `"deny"` (1620); the
    permission object **closes at line 1621**, then `"plugin"` at 1622.
  - The line where the `permission` key **opens** was not read — **unconfirmed**.
  - The live `read` rule map is the correct shape — only the fragment's patterns need
    unioning in (A.2, RESOLVED note).

### A.5 — Ownership split

**Config-manager owned:** the six `asi-review-*` agent objects (A.1) and the global
permission map (A.2). These are the manual merges the config verifier must recognise.

**User-reviewed:** the S17 plugin files (`opencode/plugins/**`) and any change to the
security boundary itself. The fragment carries its own "applied knowingly" warning
(`opencode/config-fragments/sandbox-permissions.jsonc:20-23`): the `"bash": "deny"` rule
replaces the existing bash rule and "must be applied knowingly and only for sessions
protected by the sandbox stack". Plugin bytes are installed by hand (section 2).

### A.6 — Post-apply checklist

1. Six `asi-review-*` keys present in the `"agent"` object.
2. No duplicate top-level `"agent"`, `"permission"`, or `"$schema"` key.
3. `"bash"` is `"deny"`.
4. `sandbox_copy_in` and `sandbox_copy_out` are `"ask"`.
5. `read` is a **rule map** — first entry `"*": "allow"`, then all 21 union deny patterns from A.2.
6. The five plugin files exist at their installed paths (section 2).
7. Restart secured OpenCode, then confirm one `asi-review-risk` Task is recognised as an
   agent type. **This recognition is the observable proof the merge took** — the relay
   only routes a Task whose `subagent_type` resolves to an installed `asi-review-*` agent.

