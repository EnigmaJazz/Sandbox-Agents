# u1-v2-launch-baseline-rev2 T1 — restore owner-ratified V2 deltas and pin the enforcement test

## Identity and disposition

- Unit `u1-v2-launch-baseline-rev2`, task T1, class **bug investigation** (WORKFLOW.md signal: failing behavior with an authorized fix — the two drift tests fail against stale expectations; the fix is restore + pin, not deletion). Route `workflow-odd-secure` → pm-odd; no ROUTE_DISPUTED.
- Branch `fix/v2-launch-baseline`, HEAD `d22eb76583dba2dea7a9ae580da12e6ac10f2d7a` (observed: worktree gitdir `refs/heads/fix/v2-launch-baseline`). Linked worktree `/home/james/ai-workspace/worktrees/agent-sandbox-integration/v2-launch-baseline`, supported.
- **Tree hygiene**: the current working tree carries the previous unit's UNCOMMITTED result — `nono/profile/opencode-v2-secure.json` (two deletions + comma fix) and `ROUTER-LOG.md` (appended row) are modified; `broker/tests/v2-launch.test.ts` is unmodified and byte-identical d22eb76→HEAD (advisor-security-pre gatherer-observed). HEAD `d22eb76` ALREADY CONTAINS BOTH ENTRIES — the deletion is uncommitted working-tree drift — so the net committed profile delta of this unit is ONLY the `meta.description` sentence; the arrays return to committed bytes.
- Gate 1 is a technical planning verdict only; it never approves delivery, deployment, merge, release, or user acceptance. Gate 2 runs after writer output + verifier evidence + post-code advice, BEFORE any commit. The PM stops after Gate 2; the owner commits (the profile is a named security boundary — manual delivery preserved); native review follows outside this unit.
- This document is a wholesale rewrite for the rev2 unit. The prior r1–r4 content (unit `u1-v2-launch-baseline`, which concluded "fix = deletion") is preserved in git history; the owner ruling below REVERSES that determination. The gate log (host-managed, append-only) carries the prior unit's verdicts.
- `broker/tests/v2-launch.test.ts` is NOT an S17 path (S17 lists `broker/src/**`, `tests/security/**`, `tests/acceptance/**` — not `broker/tests/*.test.ts`); it is agent-writable and is edited by this unit by explicit owner specification.

## Owner ruling (observed, PM-relayed 2026-11-14 — supersedes r1–r4)

1. `platform.claude.com` was added **on purpose** for the claude-agent provider — a ratified V2 delta, not drift.
2. `$HOME/ai-workspace/worktrees/*/*/.git` **stays**: some directories under `~/ai-workspace/worktrees` are real clones with real `.git` directories (e.g. `workflow_optimisation/pm-only-clone`), so the wildcard grant is ratified, not over-broad.
- Ratification scope note (planner, on advisor-security-pre finding 2): the ruling is that the ENTRY stays — the entry is already committed at HEAD `d22eb76`, and this unit's mandate is byte-identical restore; redesigning or narrowing the grant is forbidden here. The pointer-FILE mechanism below is recorded as an explicit residual and owner-verification item; if the owner intends a narrower grant, that is a follow-up unit, never an in-unit expansion of scope.

## Specification (exact user strings)

- Work A: "restore both entries in nono/profile/opencode-v2-secure.json byte-identical to HEAD d22eb76 at both places (filesystem.allow 61->62, allow_domain 16->17), document both in meta.description before final NOT INSTALLED sentence naming broker/tests/v2-launch.test.ts as pin location, no version bump (0.1.3), no other entry."
- Work B: "broker/tests/v2-launch.test.ts expectations-only, exact set equality retained: add V2_ONLY_HOSTS + V2_ONLY_GIT_GRANTS constants with owner-ruling comment; :64 becomes exact equality V1 set + documented git grant; :94 becomes V2 minus exactly two documented hosts equals V1 list plus contains checks; nothing else relaxed, no equality->membership conversion."
- Work C: "ROUTER-LOG.md existing 2026-11-14 row REWRITTEN in place (never duplicated) to final state, seven columns."
- TDD: "A only -> RED (both :64 and :94 failing opposite direction), record verbatim; then B -> GREEN 0 fail, record full result line. Runner: bun test broker/tests/v2-launch.test.ts from repo root (or bun test tests/v2-launch.test.ts with cwd=broker); sandbox_bash argv-only."
- Constraints: "NO COMMIT/STAGE/PUSH/BRANCH by PM or writer (planner fixed acts may still commit tracker); writer odd-apply cloud (three coherent files allowed), must call sandbox_finish not sandbox_apply; budget one pre-code advice phase (spec + security, profile is security/config surface) + one post-code check; independent verifier authorized if Gate 2 wants it; one initial writer + at most ONE correction."

## Problem and direction (observed evidence)

- Current tree (observed read): `filesystem.allow` has 61 entries, ending `"$HOME/ai-workspace/worktrees/*/*/.codegraph"` as last element; `network.allow_domain` has 16 entries, ending `"api.anthropic.com"` (no trailing comma); `meta.description` documents neither entry; `meta.version` `"0.1.3"`.
- HEAD layout of the two regions (committed prior-unit tracker + its result diff `+1/−3` + prior-session memory + advisor-security-pre gatherer `git diff d22eb76 HEAD`): `"$HOME/ai-workspace/worktrees/*/*/.git",` sits immediately before the `.codegraph` line (which is last, no trailing comma); `"api.anthropic.com",` is followed by `"platform.claude.com"` as last element.
- Restored cardinalities (advisor-security-pre gatherer-observed): V1 has 15 `allow_domain` entries and 12 `.git` grants; restored V2 has 17 and 13 (the two documented deltas). The spec's "16→17" is current-tree → restored, consistent.
- The focused suite currently passes (36 tests / 0 fail / 1 skip, advisor-security-pre gatherer `bun test`) with the deletion in place; after the restore, `:64` and `:94` fail in the **opposite** direction (V2 now has MORE than the stale expectations allow) until Work B pins the ratified deltas.

## Allowed implementation surfaces (exactly three files)

1. **`nono/profile/opencode-v2-secure.json`** — Work A. Match by content, not stale line numbers; the writer reads the file as it is.
   - BEFORE writing: run `git show d22eb76:nono/profile/opencode-v2-secure.json` (argv-only, explicit SHA, no redirect — stdout is returned) and pin the exact HEAD bytes of both regions (indent/quote/comma guard, advisor-spec-pre finding 1).
   - Insert `    "$HOME/ai-workspace/worktrees/*/*/.git",` (4-space indent, trailing comma) immediately before the `"$HOME/ai-workspace/worktrees/*/*/.codegraph"` line → `filesystem.allow` 61→62. The `.codegraph` line stays last with no trailing comma — no comma surgery here.
   - Change `    "api.anthropic.com"` to `    "api.anthropic.com",` and insert `    "platform.claude.com"` immediately after it as the new last element (no trailing comma) → `allow_domain` 16→17.
   - `meta.description`: insert, immediately BEFORE the final `NOT INSTALLED - delivery is manual (S17).` sentence, exactly this text (one sentence; no trailing space before NOT INSTALLED):
     `Owner ruling 2026-11-14: the network allowlist keeps platform.claude.com (added on purpose for the claude-agent provider) and the filesystem allowlist keeps $HOME/ai-workspace/worktrees/*/*/.git (some directories under ~/ai-workspace/worktrees are real clones with real .git directories); both V2-only deltas are pinned by broker/tests/v2-launch.test.ts.`
   - `meta.version` stays `"0.1.3"` (test :106 pins it). No other entry, key or ordering changes anywhere.
2. **`broker/tests/v2-launch.test.ts`** — Work B, expectations-only.
   - Add at module scope, immediately after the `SECRET` constant (line 15), with exactly this owner-ruling comment:
     ```ts
     // Owner ruling 2026-11-14: the two V2-only deltas below are ratified — platform.claude.com serves the
     // claude-agent provider, and $HOME/ai-workspace/worktrees/*/*/.git stays because some directories under
     // ~/ai-workspace/worktrees are real clones with real .git directories. The exact-equality assertions
     // below still reject any UNDOCUMENTED addition on top of these.
     const V2_ONLY_GIT_GRANTS = ["$HOME/ai-workspace/worktrees/*/*/.git"];
     const V2_ONLY_HOSTS = ["api.anthropic.com", "platform.claude.com"];
     ```
   - `:64` becomes: `expect(gitGrants(v2)).toEqual([...gitGrants(V1_PROFILE), ...V2_ONLY_GIT_GRANTS].sort());` — exact set equality retained (both `gitGrants` results are sorted by the inline helper at `:62`), so any undocumented git grant still fails.
   - `:94` becomes: `expect(v2.network.allow_domain.filter((d: string) => !V2_ONLY_HOSTS.includes(d))).toEqual(V1_PROFILE.network.allow_domain);` and ADD one line after it: `expect(v2.network.allow_domain).toContain("platform.claude.com");` (the existing `:95` api.anthropic.com contains-check stays — together these are the "plus contains checks" of the spec, advisor-spec-pre finding 2).
   - Update the `:93` comment to record the owner ruling (platform.claude.com ratified 2026-11-14; keep the existing verified-2026-10-31 claude.ai note) and append one sentence to the `:59-61` git-grant comment noting the worktrees grant is owner-ratified because some worktree dirs are real clones.
   - Nothing else relaxed; NO equality→membership conversion anywhere; no new `test()` block; no other test, helper or file touched.
3. **`ROUTER-LOG.md`** — Work C. Rewrite the EXISTING 2026-11-14 row (currently line 35) in place; never append a duplicate. BEFORE editing, scan the whole table for other `2026-11-14` occurrences and confirm exactly one row exists (advisor-spec-pre finding 3). Seven columns, header at lines 5–6. Template (writer fills the verbatim counts and result lines):
   `| 2026-11-14 | u1-v2-launch-baseline-rev2 (T1) — v2-launch-baseline profile parity + pinned V2-only deltas (:64,:94) | bug investigation | owner ruling 2026-11-14 reversed the same-day deletion determination; both entries ratified | pending owner commit; Codex review follows | no | Owner ruling restored filesystem.allow $HOME/ai-workspace/worktrees/*/*/.git (some dirs under ~/ai-workspace/worktrees are real clones with real .git; 61→62) and network.allow_domain platform.claude.com (claude-agent provider; 16→17); arrays return to committed d22eb76 bytes, net committed profile delta is the meta.description sentence only; meta.description documents both, pin = broker/tests/v2-launch.test.ts (V2_ONLY_GIT_GRANTS/V2_ONLY_HOSTS, exact equality retained); RED (both drift tests failing opposite direction) then GREEN <verbatim result line>; residual recorded: a worktree .git pointer-FILE rewrite to a hostile gitdir staged under the granted $TMPDIR would move hook execution to host git (nono-side wildcard semantics, owner-verification item); profile+test+row land in ONE owner commit; no commit by agents. |`

Forbidden: any other profile entry, `broker/src/**`, `scripts/**`, `opencode/**`, installed profiles (`~/.config/nono/**`), tracker/doc edits beyond the three files, commits/stage/push/branch changes by PM or writer.

## TDD and writer protocol

- Writer: `odd-apply` cloud writer, three coherent files allowed. **MUST call `sandbox_finish`; MUST NOT call `sandbox_apply`** (S17 profile path — apply refusal expected); the orchestrator lands the frozen result via `host_sandbox_result_install`; the USER commits by hand.
- NO COMMIT/STAGE/PUSH/BRANCH by PM or writer (planner fixed acts may still commit the tracker).
- One initial writer; at most ONE correction (deviation-only, fresh session).
- Step 1 (Work A only): edit the profile, run the focused suite → **RED**: both `:64` and `:94` fail in the opposite direction (V2 has extra entries the stale expectations don't include; expected drift: `.git` grants 13 vs 12, domains 17−1=16 filtered vs V1's 15). Record the full result line verbatim.
- Step 2 (Work B + C): apply the test changes and the row rewrite, run `bun test broker/tests/v2-launch.test.ts` from the repo root (or `bun test tests/v2-launch.test.ts` with cwd=`broker/`; `sandbox_bash` argv-only, no pipes/redirects) → **GREEN 0 fail**; record the FULL result line verbatim (not just "GREEN").
- The frozen result must contain EXACTLY the three paths (profile, test, ROUTER-LOG); no scratch artifacts (e.g. a `broker/bun-test-report.xml`) in the result diff.

### Writer verification checklist (records, does not assume)

1. JSON validity after the edit (the suite's `JSON.parse` at :32 executes it; or `bun -e` parse).
2. Byte-identity at the two restored regions: `git show d22eb76:nono/profile/opencode-v2-secure.json` (argv-only, explicit SHA) compared against the edited file — the two regions must match the SHA's bytes exactly; the only profile delta vs d22eb76 must be the `meta.description` sentence.
3. `git status --short` shows exactly the three paths, nothing staged.
4. Counts after edit: `filesystem.allow` 62 elements, `network.allow_domain` 17 elements; `api.anthropic.com`, the `.codegraph` wildcard, the worktrees read grant, the review-clones read grant and `meta.version "0.1.3"` all still present.
5. Test diff contains ONLY: the constants block, the `:64` line, the `:94` line, the new `platform.claude.com` contains-check, the two comment updates.
6. ROUTER-LOG: exactly one 2026-11-14 row (confirmed before editing, rewritten in place, never duplicated), seven columns.

## Acceptance criteria (Gate 2 evidence)

- **AC1**: RED verbatim recorded (both drift tests failing opposite direction), then GREEN 0 fail verbatim.
- **AC2**: exact set equality RETAINED at `:64` and `:94` — the pinned expectations still reject any UNDOCUMENTED addition (equality, not membership); constants documented with the owner-ruling comment.
- **AC3**: both restored entries byte-identical to `d22eb76` (verified via `git show d22eb76:...`), counts 61→62 and 16→17, version `0.1.3` unchanged, no other entry; `meta.description` documents both before the NOT INSTALLED sentence naming the pin.
- **AC4**: the 2026-11-14 ROUTER-LOG row rewritten in place exactly once (no duplicate), seven columns.
- **AC5**: no commit/stage/push/branch by any agent (writer `git status` evidence confirms).

## Budget and check plan

- **Pre-code phase (this plan)**: compulsory `advisor-spec-pre` + single surface advisor `advisor-security-pre`. Rationale: the change surface is a confinement profile (filesystem write grants + network domain allowlist) plus its enforcement test — the security/config surface; one security advisor is the minimum sufficient. Skipped: design/UX (no UI), integration (no cross-service wiring), testing advisor (the test change is prescribed verbatim and is itself the verification), maintainability (no structural change). `planner-evidence` not dispatched: every fact was established by direct planner reads (tracker, profile, test file, ledger, worktree gitdir ref) plus prior-session memory; advisor-security-pre additionally gathered file-level facts (worktree `.git` layout, register-project schema, launcher feed) through its own advisor-evidence channel.
- **Pre-code verdicts (raw, recorded)**: `advisor-spec-pre` `ses_e23c4a17cffeNtJI5Y0QmMLJAt` — **SPEC-OK**, no blocker; refinements (explicit `git show d22eb76:` pre-write and diff step; single-row confirmation) folded into the plan. `advisor-security-pre` `ses_e23c4a17dffeSLIr8m7KPWkTSh` — **SECURITY-OK (conditional)**, no security blocker; all conditions are record-keeping (pointer-FILE mechanism named in Work C row and residuals; nono file-vs-dir typing and symlink status as owner-verification items; version-pin, single-commit landing, pre-existing failures and nono-validate skip recorded) and are folded in.
- **Post-code phase**: compulsory `advisor-spec-post` + surface advisor `advisor-security-post` on the actual diff + the RED/GREEN evidence + JSON validity executed by the suite. Independent verifier authorized if Gate 2 wants it.
- **Search contract (all briefs)**: AFT = navigation; CodeGraph = relationships/impact; AST-grep = structure; `sandbox_grep` = bounded literal fallback; native grep unavailable; no shell-search bypass. Evidence outside the repo → `EXTERNAL_CONTEXT_REQUIRED` with Purpose / Expected location / Required evidence.

## Risks and security residuals (carried, updated, advisor-security-pre findings 1–7)

- **Restored exposures are now owner-ratified**, not undocumented: the worktrees `*/*/.git` write grant (ratified rationale: real clones live there) and `platform.claude.com` egress (ratified for the claude-agent provider). Both documented in `meta.description`, pinned by exact-equality tests which remain the drift alarm.
- **Pointer-FILE rewrite mechanism (Medium, recorded; owner-verification item)**: the wildcard's sharpest residual — most current matches under `worktrees/*/*/.git` are gitdir-pointer FILEs whose targets lie in admin gitdirs already covered by the baseline's enumerated `.git` write-roots; the new mechanism an injected server gets is an in-place rewrite of a worktree pointer to a hostile gitdir staged under the granted `$TMPDIR` (rename-swap fails closed: parent dirs are read-only), so the next HOST-side git run executes attacker hooks outside any sandbox — same capability class as the accepted baseline's planted hooks, new indirection. Owner confirms at the manual gate that ratification covers pointer-FILE coverage; if scoped to real-clone directories only, a follow-up unit narrows the grant (never this unit).
- **nono file-vs-dir typing unverified (owner-verification item)**: repo-side schema types `allow` as directories; whether nono's `filesystem.allow` applies to FILE-typed `.git` paths is nono-side and unverifiable here (the `nono profile validate` test is SKIPPED — nono not installed in this environment). If directory-typed, the wildcard is inert for the 17 pointers and the residual shrinks to the accepted baseline.
- **Symlink status unverified (owner-verification item)**: no `lstat` evidence; owner runs a `find ~/ai-workspace/worktrees -type l` check at delivery. Bare clones: none at depth 2 (gatherer-observed); `foo.git`-named dirs are not matched by the test's regex.
- **Exact-equality scoping (pre-existing gap, recorded)**: the pinned lists are the `.git`-grant subset and the domain list; NO test pins the whole `filesystem.allow` array, so a future undocumented non-`.git` allow entry would pass silently. Pre-existing, not introduced here; candidate follow-up (full-array equality), never expanded into this unit.
- **Domain-matching semantics (recorded assumption)**: no in-repo matcher; `*.googleapis.com` in the allowlist proves nono does pattern matching; whether exact entries cover subdomains is nono-side. Redirect chains fail closed unless separately allowlisted.
- **Landing order**: profile + test + ROUTER-LOG row land in ONE owner commit — a test-first landing would leave :64/:94 RED.
- **Pre-existing full-suite failures (not regressions)**: 3 failures in `staging-stage-ops` (×2) and `gate-verdict-auto` (×1) exist before this unit; cause unestablished; do not attribute to this change.
- Adjacent `.codegraph` wildcard stays (documented, out of scope; future unit). Enumerated project-root `.git` writes remain (accepted baseline; sanctioned remediation is the host-side transport path, never re-widening).
- `meta.version` stays `0.1.3` across a content change (explicit decision: version is not content-addressed and the profile is NOT INSTALLED); no evidence of version-keyed profile caching.
- Tree hygiene: the writer edits the CURRENT file content (which holds the previous unit's uncommitted deletions); matching stale line numbers from history is the main error mode — the checklist pins content-matching and the `git show d22eb76:` byte-identity check.

## Gate 2 evidence (rev2 T1, pre-commit, technical — planner-recorded)

- Candidate: sandbox session `ses_e23b22febffeqdwf8He9LHElro` (odd-apply writer, sandbox_finish, no apply), result commit `56d0f0b7` (ref `refs/opencode-sandbox/result/ses_e23b22febffeqdwf8He9LHElro`); three paths, authored 24 lines, 14+/5− vs d22eb76, patch 11438 bytes, not truncated. Orchestrator-observed checks: RED 33 pass/1 skip/2 fail (:64 worktrees .git, :94 platform.claude.com, opposite direction) after Work A; GREEN 35 pass/1 skip/0 fail after B+C (identical re-run after the row rewrite); suite JSON.parse at :32 passed; filesystem.allow 62, allow_domain 17, version 0.1.3; git status exactly three M paths, nothing staged; arrays byte-identical to d22eb76 with the profile delta vs d22eb76 being the meta.description line only.
- Provenance (planner, labelled): the planner's own `host_sandbox_result` read is role-denied (broker `ROLE_DENIED_FOR_AFT_READ`), so patch-level facts are orchestrator-observed relays; planner direct reads confirmed the pre-edit baseline (stale `:64`/`:94` expectations, drifted arrays, prior-unit row at ROUTER-LOG line 35), and the diff arithmetic reconciles (vs d22eb76: profile 1/1, test +12/−4, row +1 → 14/5; per-path counts sum to authoredChangedLines 24 vs the sandbox baseline).
- RAW post-code verdicts: `advisor-spec-post` `ses_e23a7ead3ffeOC9yr5BkgntMEt` **SPEC-OK** — contains loop ruled compliant with the Work B spec string (plural "contains checks", form-unspecified; V2_ONLY_HOSTS is the single source of truth for both filter and contains direction); six verification notes are evidence gaps, not evidenced violations (description-sentence placement; comment/constant placement; third-deletion identity — resolved by planner arithmetic: vs d22eb76 the test's −4 = old :64 + old :94 + two comment edits, so :95 is retained; loop-body form; log-row content; expect-count 214→221 explained by bun aborting a failing test at its first failed expect). `advisor-security-post` `ses_e23a7ead3ffd5j1WLLFN91VxeG` **SECURITY-OK** — no exposure beyond the ratified delta; pin strength unchanged by the loop form (equal strength, better failure diagnostics); no verdict-changing residual; all residuals remain owner-verification items or follow-ups.
- Independent verifier assessed **NOT owed**: no Risk line names a high-risk item; every verifier-repeatable check (RED/GREEN verbatim, JSON validity, counts, status, byte-identity vs d22eb76, diffstat) was already observed this cycle via `host_sandbox_result`; remaining items are owner-verification items by design (nono typing, symlinks, pointer-FILE ratification); the verifier seat is not in the fixed advisor inventory (prior unit recorded verify denied).
- Gate 2 verdict: **PASS** (2026-11-14, pre-commit, technical only) — gate log verdict sha256:cc0512fdcb9ab0e8a79509229bd6776e37e6e8c92e2d7680fc875a385b064333, host commit 94a5466. Non-blocking follow-ups (later work, not corrections): bump `meta.version` to 0.1.4 on the next content change; whole-`filesystem.allow` exact-equality pin (pre-existing candidate); owner manual-gate verification items unchanged. No correction used; the writer's one correction round remains unspent.

## Revisions
- r1 2026-11-14T21:30:00Z planner: Gate 1 plan for u1-v2-launch-baseline T1: two-entry profile parity fix; bug investigation; spec-pre + security-pre advisors.
- r2 2026-11-14T21:32:45Z planner: Gate 1 revision: added writer verification checklist (advisor-spec-pre findings) and security residuals (advisor-security-pre).
- r3 2026-11-14T21:37:17Z planner: Gate 2 rev: corrected allow-count arithmetic (62→61 per writer readback), recorded Gate 2 candidate evidence.
- r4 2026-11-14T21:39:50Z planner: Gate 2 rev: post-code raw verdicts (SPEC-OK/SECURITY-OK), verifier denial recorded, owner checklist with reserved correction round.
- r5 2026-11-14T22:43:17Z planner: rev2 unit: wholesale rewrite; owner ruling reverses r1-r4 deletion determination; prior content and gate log preserved
- r6 2026-11-14T23:03:07Z planner: rev2 rev6: fold advisor-spec-pre refinements and advisor-security-pre conditional record-keeping conditions into plan
- r7 2026-11-14T23:21:26Z planner: rev2 T1 Gate 2 PASS evidence mirror (body-only; broker manages Revisions/Gates)

## Gates
- u1-v2-launch-baseline PASS 2026-11-14T21:32:56Z planner ref=odd/tasks/u1-v2-launch-baseline.md rev2 (commit c6febb4); spec-pre ses_e2407c21fffez6pZ54RnrB87Wk; security-pre ses_e2407c21effe0etIJJMk8FD4H4
- u1-v2-launch-baseline PASS 2026-11-14T21:39:54Z planner ref=plan rev4 771dbfd; result 4a8a1a3; spec-post ses_e24010fadffeJ8C3mSe4CE5hKF; security-post ses_e24010faeffe0GimwIWinw0c3y; verify denied; no correction used
- T1 PASS 2026-11-14T23:03:24Z planner ref=odd/tasks/u1-v2-launch-baseline.md rev6 11c118e286a0b10b77dc8b3be9512babdab5b643; spec-pre ses_e23c4a17cffeNtJI5Y0QmMLJAt; security-pre ses_e23c4a17dffeSLIr8m7KPWkTSh
- T1 PASS 2026-11-14T23:18:31Z planner ref=plan rev6 11c118e; result 56d0f0b7; spec-post ses_e23a7ead3ffeOC9yr5BkgntMEt SPEC-OK; security-post ses_e23a7ead3ffd5j1WLLFN91VxeG SECURITY-OK; verifier assessed not owed
