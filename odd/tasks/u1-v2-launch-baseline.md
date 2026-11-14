# u1-v2-launch-baseline T1 — restore V2 profile parity with documented deltas

## Identity and disposition

- Unit `u1-v2-launch-baseline`, task T1, class **bug investigation** (WORKFLOW.md signal: failing behavior with authorized fix). Route `workflow-odd-secure` → pm-odd; no ROUTE_DISPUTED.
- Branch `fix/v2-launch-baseline`, HEAD `3ee473c6c3eb7dd473e136291f91644de435ee94`, clean tree (observed by PM; planner re-verified test/profile content by direct read, not by git commands — no execution surface here).
- Gate 1 is a technical planning verdict only; it never approves delivery, deployment, merge, release, or user acceptance. Gate 2 runs after the writer output, verifier evidence and post-code advice, BEFORE any commit. The PM stops after Gate 2; the owner commits (S17: `nono/profile/**` and `ROUTER-LOG.md` are not broker code but the profile is a named security boundary — manual delivery preserved); Codex review follows outside this unit.

## Specification (exact user strings)

- "Make broker/tests/v2-launch.test.ts:64 and :94 pass by fixing the source defect, never editing the test."
- Boundaries: "no-test-edit, no-broker/src, no-installed-profile, no-tracker, no-commit".
- "Acceptance: AC1 focused run green with zero test edits; AC2 diff exactly those two paths, test byte-identical, profile still valid JSON, no other entry changed; AC3 RED already observed, writer records GREEN verbatim; AC4 no commit/stage/push/branch change."
- Invariants: keep V2 documented deltas — `api.anthropic.com` allow_domain entry, review-clones read grant, `meta.version 0.1.3`, worktrees read grant, `.codegraph` wildcard allow, `$HOME/.claude`/`$HOME/.agents` denies.

## Problem and root cause (observed evidence)

`host_test_run broker-unit`: 2185 tests, 2174 pass, 9 skip, **2 fail** — exactly:

- `broker/tests/v2-launch.test.ts:64` `expect(gitGrants(v2)).toEqual(gitGrants(V1_PROFILE))` — V2's `filesystem.allow` contains one entry absent from V1: line 82 `"$HOME/ai-workspace/worktrees/*/*/.git",`. `gitGrants` filters `allow` by `/(^|\/)\.git$/`, so the adjacent line 83 `.codegraph` wildcard never participates in this assertion.
- `broker/tests/v2-launch.test.ts:94` `expect(v2.network.allow_domain.filter((d) => d !== "api.anthropic.com")).toEqual(V1_PROFILE.network.allow_domain)` — V2 has one extra host: line 145 `"platform.claude.com"`.

Parity direction verified against `nono/profile/opencode-secure.json` (V1, read in full): V1 grants **no** worktrees `.git` write and **no** `platform.claude.com`; V1's documented worktrees access is the read-only grant `/home/james/ai-workspace/worktrees` and V2's documented delta is the `.codegraph` wildcard write (line 83, kept). The test comment (:93) records the only documented network delta as `api.anthropic.com` ("claude.ai is not needed"). Neither extra entry is part of any documented delta: the `.git` wildcard widens the writable surface to every worktree's git directory (hook-planting exposure the V1 parity comment at :60-61 already accepts only for enumerated project roots), and `platform.claude.com` is an undocumented network allowance.

Root cause: two over-broad V2 entries that were never ratified as deltas. Fix = deletion, not addition.

## Allowed implementation surfaces (exactly two files)

1. `nono/profile/opencode-v2-secure.json` — two entry deletions, nothing else:
   - **Delete line 82** `"$HOME/ai-workspace/worktrees/*/*/.git",` (whole line including its trailing comma). Line 83 `"$HOME/ai-workspace/worktrees/*/*/.codegraph"` is already the last array element without a trailing comma, so no comma surgery is needed there.
   - **Delete line 145** `"platform.claude.com"` together with the trailing comma on line 144 (`"api.anthropic.com",` → `"api.anthropic.com"`), because `]` follows on line 146 — deleting the entry line alone would leave a dangling comma and invalid JSON.
2. `ROUTER-LOG.md` — append exactly one row to the existing table (`| Date | Task | Class | Reclassification | Review outcome | Probe | Evidence |` format), recording this unit's route, RED→GREEN and delivery path. No other row edited.

Forbidden: `broker/tests/**` (byte-identical), `broker/src/**`, `scripts/**`, `opencode/**`, installed profiles (`~/.config/nono/**`), any tracker/doc edit, any other profile entry, commits/stage/push/branch changes.

## Writer protocol

- Writer: `odd-apply` cloud writer, two coherent files allowed. **MUST NOT `sandbox_apply`** (profile path is a security-component class; apply-time refusal is expected) — the writer completes both edits and calls `sandbox_finish`; the orchestrator lands the frozen result via `host_sandbox_result_install` bound to the previewed result commit; the USER commits the exact paths by hand.
- TDD: RED is the already-observed failing pair (:64, :94). GREEN command: `bun test broker/tests/v2-launch.test.ts` from the repo root (or `bun test tests/v2-launch.test.ts` when cwd = `broker/` — writer reports which it ran). Writer records the verbatim pass/fail counts.
- One initial writer; at most ONE correction. `host_task_mark` is denied to the Planner; the PM closes the unit after Gate 2.

## Acceptance criteria (Gate 2 evidence)

- AC1: focused run green with zero test-file edits; counts recorded verbatim.
- AC2: `sandbox_diff` / `git diff --stat` shows exactly `nono/profile/opencode-v2-secure.json` (+ `ROUTER-LOG.md` row); test file byte-identical; profile still valid JSON (the `bun test` run itself parses it; `nono profile validate` positive control at test :119 runs when nono is installed); no other entry changed (verify: allow list length 23→22 entries, allow_domain length 17→16, `api.anthropic.com` and `.codegraph` wildcard still present, version still `0.1.3`).
- AC3: RED already observed (2 fail); GREEN recorded verbatim by the writer.
- AC4: no commit/stage/push/branch change by any agent.

## Budget and check plan

- Pre-code phase (this plan): one investigation pass + compulsory `advisor-spec-pre` + single surface advisor `advisor-security-pre`. Selection rationale: the change surface is a confinement profile — filesystem write grants and network domain allowlist — i.e. the security/config surface; one security advisor is the minimum sufficient. Design/UX, integration, testing and maintainability advisors are skipped: no UI, no cross-service wiring, no new tests (test edits forbidden), no structural change. `planner-evidence` not dispatched: every fact was established by direct planner reads (both profiles, the test file).
- Post-code phase: compulsory `advisor-spec-post` on the actual diff + the required GREEN run + static diagnostics (`aft_inspect` scoped to `nono/profile/opencode-v2-secure.json`) + JSON-validity check. Independent verifier `gentle-ai-verify` is authorized and will be judged at Gate 2 — the profile IS a named security boundary, so default expectation is yes unless the diff is trivially minimal in evidence.
- Search contract: AFT = navigation, CodeGraph = relationships/impact, AST-grep = structure, `sandbox_grep` = bounded literal fallback; no shell-search bypass; evidence outside the repo → `EXTERNAL_CONTEXT_REQUIRED`.

## Risks

- JSON comma handling at the `allow_domain` tail (handled explicitly above; AC2 validates).
- Over-deletion: the `.codegraph` wildcard (line 83) and the `/home/james/ai-workspace/worktrees` read grant (line 114) must survive — both asserted by remaining tests and by documented deltas.
- S17 apply refusal is expected, not a failure mode: completion = `sandbox_finish`, landing = `host_sandbox_result_install`, commit = owner.


## Revisions
- r1 2026-11-14T21:30:00Z planner: Gate 1 plan for u1-v2-launch-baseline T1: two-entry profile parity fix; bug investigation; spec-pre + security-pre advisors.
