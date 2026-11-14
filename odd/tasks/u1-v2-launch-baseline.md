# u1-v2-launch-baseline T1 — restore V2 profile parity with documented deltas

## Identity and disposition

- Unit `u1-v2-launch-baseline`, task T1, class **bug investigation** (WORKFLOW.md signal: failing behavior with authorized fix). Route `workflow-odd-secure` → pm-odd; no ROUTE_DISPUTED.
- Branch `fix/v2-launch-baseline`, HEAD `3ee473c6c3eb7dd473e136291f91644de435ee94`, clean tree (observed by PM; planner re-verified test/profile content by direct read, not by git commands — no execution surface here).
- Gate 1 is a technical planning verdict only; it never approves delivery, deployment, merge, release, or user acceptance. Gate 2 runs after the writer output, verifier evidence and post-code advice, BEFORE any commit. The PM stops after Gate 2; the owner commits (the profile is a named security boundary — manual delivery preserved); Codex review follows outside this unit.

## Specification (exact user strings)

- "Make broker/tests/v2-launch.test.ts:64 and :94 pass by fixing the source defect, never editing the test."
- Boundaries: "no-test-edit, no-broker/src, no-installed-profile, no-tracker, no-commit".
- "Acceptance: AC1 focused run green with zero test edits; AC2 diff exactly those two paths, test byte-identical, profile still valid JSON, no other entry changed; AC3 RED already observed, writer records GREEN verbatim; AC4 no commit/stage/push/branch change."
- Invariants: keep V2 documented deltas — `api.anthropic.com` allow_domain entry, review-clones read grant, `meta.version 0.1.3`, worktrees read grant, `.codegraph` wildcard allow, `$HOME/.claude`/`$HOME/.agents` denies.

## Problem and root cause (observed evidence)

`host_test_run broker-unit`: 2185 tests, 2174 pass, 9 skip, **2 fail** — exactly:

- `broker/tests/v2-launch.test.ts:64` `expect(gitGrants(v2)).toEqual(gitGrants(V1_PROFILE))` — V2's `filesystem.allow` contains one entry absent from V1: line 82 `"$HOME/ai-workspace/worktrees/*/*/.git",`. `gitGrants` filters `allow` by `/(^|\/)\.git$/`, so the adjacent line 83 `.codegraph` wildcard never participates in this assertion.
- `broker/tests/v2-launch.test.ts:94` `expect(v2.network.allow_domain.filter((d) => d !== "api.anthropic.com")).toEqual(V1_PROFILE.network.allow_domain)` — V2 has one extra host: line 145 `"platform.claude.com"`.

Parity direction verified against `nono/profile/opencode-secure.json` (V1, read in full): V1 grants **no** worktrees `.git` write and **no** `platform.claude.com`; V1's documented worktrees access is the read-only grant `/home/james/ai-workspace/worktrees` and V2's documented delta is the `.codegraph` wildcard write (line 83, kept). The test comment (:93) records the only documented network delta as `api.anthropic.com` ("claude.ai is not needed"). Neither extra entry is part of any documented delta: the `.git` wildcard widens the writable surface to every worktree's git directory (hook-planting exposure the V1 parity comment at :60-61 accepts only for enumerated project roots), and `platform.claude.com` is an undocumented network allowance.

Root cause: two over-broad V2 entries that were never ratified as deltas. Fix = deletion, not addition.

## Allowed implementation surfaces (exactly two files)

1. `nono/profile/opencode-v2-secure.json` — two entry deletions, nothing else. **Match by content, not line number** (advisor-spec-pre finding 6): the writer edits the exact strings below, wherever they sit in the file as it reads it.
   - **Delete the `filesystem.allow` entry** `"$HOME/ai-workspace/worktrees/*/*/.git"` (whole line including its trailing comma). The following element `"$HOME/ai-workspace/worktrees/*/*/.codegraph"` is already the last array element without a trailing comma, so no comma surgery is needed there.
   - **Delete the `network.allow_domain` entry** `"platform.claude.com"` together with the trailing comma on the preceding `"api.anthropic.com",` line (`"api.anthropic.com",` → `"api.anthropic.com"`), because `]` follows — deleting the entry line alone would leave a dangling comma and invalid JSON.
2. `ROUTER-LOG.md` — append exactly one row to the existing table, exact column format `| Date | Task | Class | Reclassification | Review outcome | Probe | Evidence |` (as observed at ROUTER-LOG.md:5-6). No other row edited.

Forbidden: `broker/tests/**` (byte-identical), `broker/src/**`, `scripts/**`, `opencode/**`, installed profiles (`~/.config/nono/**`), any tracker/doc edit, any other profile entry, commits/stage/push/branch changes.

## Writer protocol

- Writer: `odd-apply` cloud writer, two coherent files allowed. **MUST NOT `sandbox_apply`** (profile path is a security-component class; apply-time refusal is expected) — the writer completes both edits and calls `sandbox_finish`; the orchestrator lands the frozen result via `host_sandbox_result_install` bound to the previewed result commit; the USER commits the exact paths by hand.
- TDD: RED is the already-observed failing pair (:64, :94). GREEN command: `bun test broker/tests/v2-launch.test.ts` from the repo root (or `bun test tests/v2-launch.test.ts` when cwd = `broker/`). The writer reports the exact command and the FULL result line, not just "GREEN".
- One initial writer; at most ONE correction. `host_task_mark` is denied to the Planner; the PM closes the unit after Gate 2.

### Writer verification checklist (from advisor-spec-pre, findings 1–5, 8)

The writer verifies, and records in its result — it does not assume:

1. JSON validity of the edited profile after both deletions (e.g. `bun -e` parse or the test run itself, which parses the file).
2. Test byte-identity: confirm `broker/tests/v2-launch.test.ts` shows zero diff after the edits.
3. `git status --short` shows only the two expected modified paths (profile + ROUTER-LOG.md), nothing staged.
4. Entry counts after edit: `filesystem.allow` 62→61 elements, `network.allow_domain` 17→16 elements — **REV 3 CORRECTION: rev 2 said "23→22", which was planner miscounting; the writer's readback (62→61, delta exactly −1) is the correct figure.** `api.anthropic.com`, the `.codegraph` wildcard, the worktrees read grant, review-clones read grant and `meta.version "0.1.3"` all still present.
5. ROUTER-LOG row uses the exact seven-column format above.

## Acceptance criteria (Gate 2 evidence)

- AC1: focused run green with zero test-file edits; counts recorded verbatim.
- AC2: `sandbox_diff` / `git diff --stat` shows exactly `nono/profile/opencode-v2-secure.json` (+ `ROUTER-LOG.md` row); test file byte-identical; profile still valid JSON; no other entry changed (verify per checklist item 4).
- AC3: RED already observed (2 fail); GREEN recorded verbatim by the writer.
- AC4: no commit/stage/push/branch change by any agent (writer `git status` evidence confirms).

## Budget and check plan

- Pre-code phase (this plan): one investigation pass + compulsory `advisor-spec-pre` + single surface advisor `advisor-security-pre`. Selection rationale: the change surface is a confinement profile — filesystem write grants and network domain allowlist — i.e. the security/config surface; one security advisor is the minimum sufficient. Design/UX, integration, testing and maintainability advisors are skipped: no UI, no cross-service wiring, no new tests (test edits forbidden), no structural change. `planner-evidence` not dispatched: every fact was established by direct planner reads (both profiles, the test file).
- Post-code phase: compulsory `advisor-spec-post` on the actual diff + surface advisor `advisor-security-post` on the confinement delta + the required GREEN run + static diagnostics (`aft_inspect` scoped to `nono/profile/opencode-v2-secure.json`) + JSON-validity check (executed by the suite's JSON.parse). Independent verifier `gentle-ai-verify` authorized; Gate 2 decision recorded with evidence.
- Search contract: AFT = navigation, CodeGraph = relationships/impact, AST-grep = structure, `sandbox_grep` = bounded literal fallback; no shell-search bypass; evidence outside the repo → `EXTERNAL_CONTEXT_REQUIRED`.

## Gate 2 candidate evidence (observed, initial writer, no correction used)

- Writer `odd-apply`, sandbox session `ses_e24055192ffe67e2duPFxuyNJD`, exported via `sandbox_finish` (ref `refs/opencode-sandbox/result/ses_e24055192ffe67e2duPFxuyNJD`); `sandbox_apply` NOT called, as required.
- Result commit `4a8a1a34daf7b7dc57b55b51351a3e9685f8490f`; changedPaths exactly `[ROUTER-LOG.md +1/-0, nono/profile/opencode-v2-secure.json +1/-3]`; patch shows exactly the two deletions (worktrees `*/*/.git` removed, `.codegraph` sibling kept; `platform.claude.com` removed, `api.anthropic.com` kept comma-clean); authoredChangedLines 5; patchBytes 3653, not truncated. Test file absent from changedPaths (byte-identical). No broker/src, tracker or host paths.
- Focused GREEN verbatim: `bun test broker/tests/v2-launch.test.ts` from repo root → **35 pass, 1 skip, 0 fail, 219 expect() calls**; both drift tests pass (:64, :94); the single skip is the pre-existing `nono`-CLI positive-control test, unrelated. Suite JSON.parses the profile at line 32 (validity executed).
- Counts observed by writer: allow_domain 17→16; filesystem.allow 62→61 (rev-2 brief figure 23→22 was planner miscounting; delta still exactly −1).
- `aft_inspect` scoped to the profile → PARTIAL, no LSP producer registered for JSON (observed, not a failure); validity executed by the suite.

## Post-code advice (raw verdicts, sessions)

- **advisor-spec-post** (`ses_e24010fadffeJ8C3mSe4CE5hKF`): **SPEC-OK** on relayed evidence. SP-1–SP-7: every spec string and AC met; the `api.anthropic.com` comma fix changes line bytes but not the entry value (sanctioned JSON handling, not an "other entry changed" violation). SP-8: the appended ROUTER-LOG row's text is unverified (+1/−0 known); records-only, non-security, owner sees exact bytes at commit — acceptable for Gate 2, must not be silently dropped. SP-9: the focused run satisfies AC1 but is not a global no-regression proof; owner should run the full non-gated `bun test` from the repo root before committing (gated suites stay out of scope per AGENTS.md). SP-12: **no correction round needed; the one allowed round is held in reserve** for exactly a failed owner full-suite run or a malformed row.
- **advisor-security-post** (`ses_e24010faeffe0GimwIWinw0c3y`): **SECURITY-OK**. SEC-1: +1/−3 decomposes exactly as two deletions plus the comma fix. SEC-2: pure narrowing, no unintended third entry. SEC-4: zero new risk introduced by the change. SEC-5: pre-code residuals sufficient as the risk record. SEC-6: independent re-verification not warranted (patch quoted exactly, tests executed, parity tests validate semantics). SEC-7: delivery mechanism correct for S17 profile paths.
- **gentle-ai-verify**: dispatch attempt returned `permission.rejected` (observed) — the seat is not available to the planner role. Combined with SEC-6 (re-verification unwarranted on this evidence set), the verifier decision is: attempted, denied, and not required. Recorded per plan authorization, not silently skipped.

## Gate 2 outcome and owner checklist

Gate 2: **PASS** (technical only; recorded in the append-only gate log). Non-blocking follow-ups, owner-side, before/with the manual commit:

1. Land the frozen result via `host_sandbox_result_install` bound to result commit `4a8a1a34daf7b7dc57b55b51351a3e9685f8490f`, then commit the exact paths by hand (profile + ROUTER-LOG.md).
2. Run the full non-gated `bun test` from the repo root before committing (SP-9): expect the RED pair gone, 0 fail; if any newly failing test is caused by the deletions, that triggers the reserved correction round (one fresh session, deviation-only).
3. Eyeball the appended ROUTER-LOG row against the seven-column format (SP-8): `| Date | Task | Class | Reclassification | Review outcome | Probe | Evidence |`.
4. Gated suites (`SANDBOX_GATED_TESTS=...`) remain out of scope unless the environment supports them.

## Risks and security residuals (advisor-security-pre, all non-blocking)

- JSON comma handling at the `allow_domain` tail (handled explicitly above; AC2 validates).
- Over-deletion: the `.codegraph` wildcard and the `/home/james/ai-workspace/worktrees` read grant must survive — both asserted by remaining tests and by documented deltas.
- S17 apply refusal is expected, not a failure mode: completion = `sandbox_finish`, landing = `host_sandbox_result_install`, commit = owner.
- **Accepted exposure remains for enumerated roots**: both profiles keep `.git` write for the enumerated project roots (hook/config planting by an injected server); the sanctioned remediation per the profile meta is running the review transport on the host through the broker, not re-widening the sandbox.
- **Worktrees READ grant breadth**: the confined server can read all current and future worktree contents including `.git` gitdir pointers/config. Confidentiality surface only; mitigated by the narrowed egress allowlist.
- **Adjacent `.codegraph` wildcard kept**: broad write over future worktrees' index directories; documented and out of scope for T1; low-but-nonzero index-poisoning integrity risk — flag for a future unit, never expand this one to cover it.
- **Re-widening guard**: if a lens ever binds to a worktree checkout and binding_mismatch resurfaces, the answer is the host-side transport path above, never restoring the wildcard.
- **Version-keyed caching (unverified, low)**: content changes while `meta.version` stays `0.1.3`; no evidence of version-keyed profile caching exists; confirm none before relying on cached installs.


## Revisions
- r1 2026-11-14T21:30:00Z planner: Gate 1 plan for u1-v2-launch-baseline T1: two-entry profile parity fix; bug investigation; spec-pre + security-pre advisors.
- r2 2026-11-14T21:32:45Z planner: Gate 1 revision: added writer verification checklist (advisor-spec-pre findings) and security residuals (advisor-security-pre).
- r3 2026-11-14T21:37:17Z planner: Gate 2 rev: corrected allow-count arithmetic (62→61 per writer readback), recorded Gate 2 candidate evidence.
- r4 2026-11-14T21:39:50Z planner: Gate 2 rev: post-code raw verdicts (SPEC-OK/SECURITY-OK), verifier denial recorded, owner checklist with reserved correction round.

## Gates
- u1-v2-launch-baseline PASS 2026-11-14T21:32:56Z planner ref=odd/tasks/u1-v2-launch-baseline.md rev2 (commit c6febb4); spec-pre ses_e2407c21fffez6pZ54RnrB87Wk; security-pre ses_e2407c21effe0etIJJMk8FD4H4
- u1-v2-launch-baseline PASS 2026-11-14T21:39:54Z planner ref=plan rev4 771dbfd; result 4a8a1a3; spec-post ses_e24010fadffeJ8C3mSe4CE5hKF; security-post ses_e24010faeffe0GimwIWinw0c3y; verify denied; no correction used
