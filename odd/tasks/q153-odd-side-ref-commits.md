# q153-odd-side-ref-commits — T1: side-ref plan document commits

**Unit:** q153-odd-side-ref-commits · **Task:** T1 · **Branch:** `feat/odd-side-ref-commits` @ `b7581770d1cc1710a8d2f50c77e4553859761a3f` · **RDD:** on · **Owner approval:** Q153 approved 2026-11-15 · **Plan rev:** r2 (finalised after pre-code advisor review; r1 draft carried to both advisors RAW)

## 1. Objective (orchestrator intent — authoritative)

`commitPlanDocRevision` must record plan/gate/tick/archive revisions on a side ref `refs/odd/<branch>` via git plumbing (`hash-object` / read-tree temp index, `commit-tree`, `update-ref` CAS), NEVER moving HEAD, the index, or the worktree. The durable file write is unchanged. Archive guarantees are kept. Tests carry positive+negative controls. Broker doc text is updated.

## 2. Verified facts (observed — re-read on disk at b7581770 this session)

| Fact | Evidence |
|---|---|
| Recorder `commitPlanDocRevision(ctx, projectRoot, relative, message): Promise<PlanDocCommitResult>` | `broker/src/service.ts:6455-6504` — ls-files → diff-quiet vs HEAD → `git add --` → pathspec `git commit` → `rev-parse HEAD`; try/catch returns `{committed:false, commitError}`; never throws |
| `PLAN_DOC_COMMIT_ENV` (no system/global config, no optional locks, fixed sandbox identity `SANDBOX_COMMIT_IDENTITY` :1477) | `service.ts:6394-6405` |
| `PLAN_DOC_COMMIT_TIMEOUT_MS = 30_000`; `PLAN_DOC_COMMIT_ERROR_MAX = 200`; `PLAN_DOC_COMMIT_PATH_RE = /^odd\/(?:tasks|mini)\/[a-z0-9][a-z0-9-]{0,63}\.md$/` | `service.ts:6407-6409` |
| `planDocCommitError` = first non-empty stderr line, ≤200 chars | `service.ts:6433-6439` |
| `assertPlanDocCommitPath` throws `PLAN_DOC_COMMIT_PATH_OUTSIDE_PLAN_ROOT` | `service.ts:6425-6430` |
| `PlanDocCommitResult { committed; commit?; commitError? }` | `service.ts:6411-6417` |
| Callers (4) | `:6655 buildGateVerdictOp`, `:6879 buildGateVerdictAutoOp`, `:6973 buildPlanDocWriteOp`, `:7604 buildTaskMarkOp`; each spreads `...commit` into its result under `withPlanDocLock` |
| Archive op | `service.ts:7135-7306`: `planArchiveIndexEntries` :7020-7041, `assertPlanArchiveIndexClean` :7044-7063 (`PLAN_ARCHIVE_INDEX_DIRTY`; ignores `??`/`!!`/` D`-style codes, :7057-7061), `preHead` :7206-7207, move :7220, `git add -A` :7223, pathspec commit :7228, reconcile branches :7229-7273 (`reconcilePlanArchiveCommit` :7108-7133, `PlanArchiveUncertainError` :6989, `PlanArchiveIndexEntry` :6984), post-commit `rev-parse HEAD` :7277-7285, rollback :7291-7303 (`rollbackPlanArchiveMove` :7085-7102, `restorePlanArchiveIndex` :7066-7082) |
| Plan-doc locks are per-destination absolute paths | `planDocLocks` Map `service.ts:5663-5671`; call sites lock `destination` (:6653, :6971, :7605); archive locks both paths (:7182) |
| `stateDir` is a broker config field | `broker/src/config.ts:455`; used e.g. `advisor-records.ts:201` |
| Tests asserting the HEAD-commit mechanism | `broker/tests/plan-doc-commit.test.ts` (309 lines: `headOf`/`lastMessage`/`lastAuthorName`/`lastCommitPaths` helpers :158-178 read HEAD; commit assertions :181-302; path-guard test :304-308) |
| Archive tests | `broker/tests/plan-archive.test.ts`: commit assertions :110-124; concurrent-serialisation test :161-187 intercepts `git commit` inside its spawn wrapper; rollback :189-208; four reconcile tests :210-338 |
| Tests NOT asserting HEAD-commit mechanics | `plan-doc-write.test.ts` (spawn stubbed as always-ok; no `committed` assertions), `plan-gate-verdict.test.ts` (makeContext has NO `ctx.git`), `task-mark.test.ts` (real git but its spawn stub **drops `options.env`**, :53-70), `plan-root-protection.test.ts` (mocked spawn; plan-root refusals only) |
| Docs | `docs/config-manifest-host-tools.md:341-350` — host_plan_archive paragraph ("commits exactly the two move paths with `docs(odd): archive <target>/<name>`", "refuses … a staged/conflicted entry on either path", "A commit failure restores the source and its index entries"). NO planDocWrite/gateVerdict/taskMark branch-commit text found anywhere in that doc (sections 1-8 + appendix A read; writer re-verifies). Plugin ask-text `opencode/plugins/lib/tool-specs-host-ops.ts:250-258` still says "committing exactly that move" — S17, report-only follow-up |
| service.ts comments to update | `:6388-6391` (section header), `:6394-6399` (env comment), `:6441-6454` (recorder doc comment) |

Draft discrepancies resolved during verification: the verification target file is `plan-root-protection.test.ts` (draft said "root-protection.test.ts"); `plan-doc-commit.test.ts` is 309 lines (draft said 308). Nothing else deviates.

## 3. Design contract (implement exactly; wording refinements allowed, semantics not)

### 3.1 Core side-ref recorder

- Keep `commitPlanDocRevision`'s name and signature `(ctx, projectRoot, relative, message)` and `PlanDocCommitResult`; add optional `ref?: string` (the recorded `refs/odd/...` name when `committed` is true). No other op/record/validation/role/payload change.
- New internal core `recordPlanDocSideRef(ctx, projectRoot, paths: { add: readonly string[]; remove: readonly string[] }, message): Promise<PlanDocCommitResult>`; the public function validates with `assertPlanDocCommitPath` first (unchanged; its test stays) and delegates with `{ add: [relative], remove: [] }`.
- **Exact internal path guard for the core** (archive destinations contain an `archive/` segment, so the strict `PLAN_DOC_COMMIT_PATH_RE` cannot apply there): every `add`/`remove` path must match `/^odd\/(?:tasks|mini)\/(?:archive\/)?[a-z0-9][a-z0-9-]{0,63}\.md$/` AND satisfy `isWithin(projectRoot, resolve(projectRoot, path))` → `StateError` otherwise (caught → `{committed:false}`).
- Branch → ref: `git symbolic-ref -q HEAD`; success → strip the `refs/heads/` prefix → branch. Conservative regex `/^[A-Za-z0-9][A-Za-z0-9._\/-]{0,127}$/` PLUS explicit refname checks rejecting: `..`, `//`, trailing `/`, trailing `.lock`, and any segment beginning with `.` — violation → `StateError`, mapped through the never-throw catch to `{committed:false, commitError}` (bounded one line ≤200). A legitimate branch failing this conservative guard degrades to unrecorded-with-error (non-fatal, documented) — this is the contract's "conservative regex + StateError". symbolic-ref failure → detached: `git rev-parse HEAD` → ref `refs/odd/detached-<40-hex sha>`; both fail (unborn detached) → `refs/odd/detached-unborn` (documented extension of "detached → refs/odd/detached-<sha>").
- Tip: `git rev-parse --verify --quiet <ref>` → old 40-hex commit id or none.
- Temp index: `mkdirSync(join(ctx.config.stateDir, "plan-ref"), { recursive: true, mode: 0o700 })`; file `<random hex>.index`; EVERY index/tree step (`read-tree`, `update-index`, `write-tree`) runs with `GIT_INDEX_FILE=<temp>` added to a per-call CLONE of `PLAN_DOC_COMMIT_ENV` (the module const is never mutated; `hash-object` needs no index). Temp file unlinked in a finally (best-effort; a killed process may leave a stale file — acceptable, documented).
- Initialise: `git read-tree <old>` when old exists, else `git read-tree --empty`.
- Blobs: `git hash-object --no-filters -- <path>` (compute-only, no `-w`) per add path. **No-op check:** old tip exists AND every add path's blob equals `git rev-parse <old>:<path>` AND every remove path is absent from `<old>` → return `{committed:false}` (no stray objects written; preserves the unchanged-write contract). `--no-filters` hashes the exact durable bytes (writePlanDocAtomically writes exact bytes then renames); on-disk bytes win over any text-conversion config.
- On change: `git hash-object -w --no-filters -- <path>` per add; `git update-index --add --cacheinfo 100644,<sha>,<path>` per add; `git update-index --force-remove -- <path>` per remove. Comma form is safe: plan/archive names cannot contain commas (validated upstream).
- `git write-tree` → tree; `git commit-tree <tree> [-p <old>] -m <message>` → new 40-hex commit (identity from `PLAN_DOC_COMMIT_ENV`; `commit-tree` neither signs nor runs hooks — documented intentional delta vs `git commit`).
- `git update-ref -m <message> refs/odd/<branch> <new> <old|40-zeros>` — CAS; zeros when creating.
- **CAS conflict handling (advisor-amended — fixes the r1 lost-update hole):** on any update-ref failure or spawn throw, re-read the ref tip. If it now equals `<new>` → success. If it equals `<old>` → step failure → `{committed:false}`. For ANY OTHER 40-hex value (a concurrent side-ref writer won the CAS — different plan docs use different per-destination locks, so this is reachable): treat as a fresh tip, rebuild on it (blobs are content-derived and reused; only tree/commit rebuilt via fresh temp index + `commit-tree -p <tip>`) and retry the update-ref, bounded at 3 attempts; exhaustion → `{committed:false, commitError}`. There is no "not ours → drop" branch: dropping would silently lose a durable revision.
- Every step checks `status`/`timedOut`; any failure → cleanup → `{committed:false, commitError}` via `planDocCommitError`. Never throws; the durable write always stands. A StateError from the guards/branch helper is caught by the same wrapper and bounded into `commitError`.
- argv only via `runHostStep` (cwd = canonical projectRoot, 30s). NO `git add`/`commit`/`checkout`/`reset` on the real index; the ONLY ref moves are `refs/odd/*`. Success result: `{committed:true, commit:<40-hex>, ref:"refs/odd/<branch>"}`.
- `ensurePlanIgnoreEntries` (§3.2) runs at the top of the core recorder, so plan/gate/tick/archive recordings all get the exclude block.

### 3.2 odd/ tracking — ensurePlanIgnoreEntries (decision on record)

- Idempotent, non-fatal helper: `git rev-parse --git-path info/exclude` (cwd projectRoot); if output empty or unresolvable → no-op; resolve under projectRoot.
- Read bytes. Managed-block detection = the marker line is present (`# opencode-sandbox broker plan documents (managed)`); marker present → done (block assumed complete). Otherwise compose `prior bytes` (adding a trailing `\n` first when prior is non-empty and lacks one) + exactly:
  ```
  # opencode-sandbox broker plan documents (managed)
  /odd/tasks/
  /odd/mini/
  ```
  written atomically: full-content write to a temp file in the same directory + `renameSync` (no tearing; two concurrent helpers each write prior+block, so last rename wins complete — no duplicate lines). `info/exclude` may be absent → created with the block. Any read/write/resolve failure → silent no-op; NEVER fails a plan write.
- **Justification (PM-required):** local `info/exclude` chosen because `.gitignore` is a tracked file — editing it would itself require a commit, which this mechanism must never make (HEAD never moves); and untracking here is forbidden (`git rm -r --cached` rewrites the index). Consequence: exclude affects only UNTRACKED paths; plans already committed to the branch by the old mechanism remain visible in `git status` until the owner performs the one-time `git rm -r --cached odd/tasks odd/mini && git commit` (owner action; NOT this unit; no commit/restage here — recommended, not executed). Recording is unaffected by tracked state: the recorder hashes worktree bytes directly, so side refs capture tracked and untracked plan docs alike. The exclude is load-bearing for the tests' "status clean beyond pre-existing" controls; its failure mode is silent no-op, so those controls must seed/verify the block (see §4.2). Deployment/rollback note: the side ref's first commit for a previously-HEAD-tracked doc is a root commit (`read-tree --empty`) — side-ref history excludes HEAD history; reverting the broker leaves `refs/odd/**` behind (harmless).

### 3.3 Archive conversion

- `buildPlanArchiveOp` keeps: authorization/validation/symlink/protected-path checks, `assertPlanArchiveIndexClean` (justification §5.3), pre-move existence checks, `withPlanDocLock` ordering (locks both paths, :7182), move-then-record-then-rollback-on-failure, successful record never undone, exact message `docs(odd): archive <target>/<name>`, rollback via `rollbackPlanArchiveMove`.
- Replace `git add -A` + pathspec `git commit` + reconcile + post-commit `rev-parse HEAD` with ONE call to the core recorder: `{ add: [destination], remove: [source] }`, message unchanged. `committed:false` → rollback the move + throw `new StateError("PLAN_ARCHIVE_COMMIT_FAILED: <commitError>")` with `cause` attached (planArchiveFailure takes a HostStepResult and stays used only by assertPlanArchiveIndexClean). Success → return `{target, path, archivedPath, committed:true, commit, ref}`.
- **Expected post-archive state (advisor finding):** for a TRACKED source, the real index still tracks it while the worktree file is gone → `git status` shows ` D odd/<target>/<name>.md` and this is the DESIGNED outcome (index/HEAD untouched by construction). `assertPlanArchiveIndexClean` ignores ` D` (`code[0]===" "` at :7060), so a re-archive is not blocked — coherent. For an untracked source no status entry appears. Tests assert exactly this expectation.
- Delete with rationale (§5.2): `reconcilePlanArchiveCommit`, `preHead` capture, `PlanArchiveUncertainError`, `planArchiveIndexEntries`, `restorePlanArchiveIndex`, `PlanArchiveIndexEntry`, and the `error instanceof PlanArchiveUncertainError` catch branch.

### 3.4 Docs + comments

- `docs/config-manifest-host-tools.md` :341-350, wording-only: plan revisions (including archive) are recorded on `refs/odd/<branch>` via plumbing; HEAD, the index and the worktree are never moved by plan bookkeeping; the side ref is a broker audit record not consumed by native review; KEEP the staged/conflicted-entry refusal (check retained); "a record failure restores the source" (drop "and its index entries" — false under the recorder).
- No planDocWrite/gateVerdict/taskMark branch-commit text exists in the doc (verified in planning); the writer re-verifies and updates only text that exists.
- `service.ts` comments :6388-6391, :6394-6399, :6441-6454: the same statements, plus one line noting `commit-tree` bypasses hooks and does not sign (intentional delta vs `git commit`).
- `opencode/plugins/lib/tool-specs-host-ops.ts:250-258` ask-text staleness: S17 — reported follow-up only, NO edit.

## 4. Test plan (TDD: RED before GREEN)

Files edited: `broker/tests/plan-doc-commit.test.ts` (primary), `broker/tests/plan-archive.test.ts`, and ONE minimal edit in `broker/tests/task-mark.test.ts` (its spawn stub at :53-70 drops `options.env`; forward `options.env` into the spawned env — without it the recorder's `GIT_INDEX_FILE` and identity never reach git and the stub exercises the wrong path). `plan-doc-write.test.ts` and `plan-gate-verdict.test.ts` run UNCHANGED and are documented as deliberately exercising the inert non-fatal path (stub returns ok for symbolic-ref with empty output → guard rejects → `{committed:false}`; gate context has no ctx.git → spawn failure caught → `{committed:false}`); their assertions (revision/content/gates/verdictHash) do not reference commit state.

### 4.1 RED phase (before any src edit)
Write/rewrite the side-ref assertions FIRST and run the targeted suite against the CURRENT body. Every new/rewritten positive test must FAIL with observed RED (e.g. expects `result.ref === "refs/odd/<branch>"` — no such field today; expects HEAD unchanged — HEAD advances today; expects the side ref to exist — it does not). The writer captures the observed RED output (failing test names + ≥1 failure line each) into the unit evidence BEFORE implementing. GREEN only after RED is recorded.

### 4.2 Positive controls — EVERY one captures `rev-parse HEAD`, `diff --cached --name-only`, `status --porcelain` before AND after and asserts: HEAD identical, staged set identical, status identical beyond the pre-existing entries (for archive, plus the expected ` D <source>` when the source was tracked; "pre-existing" includes the ` M` entries on tracked plan docs from migration posture). Side-ref helpers must be ref-scoped (`git log -1 --format=... <ref>`), never HEAD:
1. Fresh doc (via planDocWrite) → side ref `refs/odd/<branch>` created; `result.commit` 40-hex; `result.ref` correct; `git rev-parse --verify <ref>` == result.commit; message/exactly-one-plan-path via ref-scoped log.
2. Second revision → ref advances; `git rev-parse <ref>^` == previous tip.
3. Unrelated modified file stays modified and uncommitted.
4. Unrelated STAGED file stays staged and out of the record.
5. Gate verdict + gated tick → ref-scoped equivalents of the current :219-255 assertions (same message/one-doc/`%an` intent).
6. Archive → `git ls-tree <ref>` contains `odd/tasks/archive/alpha.md`, not `odd/tasks/alpha.md`; message exact; HEAD unchanged.
7. Bare-repo identity → `%an` == `opencode-sandbox` asserted via `git log -1 --format=%an <ref>` (rewrites the current HEAD-based :274-286 test; symbolic-ref resolves on the unborn default branch).
8. Exclude helper is load-bearing here: assert the managed block exists in `info/exclude` after a record and that the new doc is ignored (`!!` or absent from status).

### 4.3 Negative controls
- Unchanged doc → `{committed:false}` EXACTLY (this control must first record once to establish the side-ref tip, then call again with identical bytes — the no-op check is meaningful only against an existing tip); side-ref tip unchanged; HEAD unchanged; never throws.
- Recorder failure (stub fails every git step) → `{committed:false, commitError}` one line ≤200; file on disk byte-identical; HEAD and side ref unchanged; plan write resolves.
- CAS race: update-ref refuses once with a stale old while a concurrent tip advanced → recorder re-reads, rebuilds on the fresh tip, retries → committed; always-stale → `{committed:false}` after ≤3 update-ref calls.
- Branch guard: branch failing the conservative rules → `{committed:false}` (StateError caught), never throws.
- Exclude helper: exact block appended (created when absent); second call byte-identical (idempotent); pre-existing bytes preserved; `rev-parse --git-path` empty/failing → silent no-op, plan write still resolves.

### 4.4 Archive negative/replacement controls
- update-ref failure → move rolled back, `PLAN_ARCHIVE_COMMIT_FAILED`, side ref and HEAD unchanged, real index untouched.
- Spawn-thrown update-ref where a follow-up ref read shows the ref == intended new → committed, move NOT undone (never-undo control; replaces the old "reconciles timed-out commit" test).
- DELETE the four reconcile-dependent tests (:210-338) — their mechanism is deleted (§5.2 rationale).
- Rewrite the concurrent-serialisation test (:161-187) to intercept the recorder's `update-ref` step (there is no `git commit` anymore); the `withPlanDocLock` ordering assertion is unchanged.

## 5. Decisions on record (PM-required)

### 5.1 odd/ tracking decision — §3.2 (info/exclude managed block; owner-side untrack recommended, never executed here; rejected `.gitignore`/untracking because both require exactly the HEAD/index commits this unit removes).

### 5.2 Archive-ambiguity deletion rationale
`reconcilePlanArchiveCommit` + `preHead` existed to disambiguate `git commit` outcomes: a spawn failure/timeout could leave HEAD either advanced or not, indistinguishable without a HEAD-diff heuristic, and an unresolvable outcome failed closed (`PlanArchiveUncertainError`) without rolling back. With the recorder, the intended new value is known BEFORE the ref move, and `update-ref <ref> <new> <old>` is atomic CAS: it either leaves the ref at `<old>` (nothing happened) or moves it exactly to `<new>`. One `rev-parse` of the side ref resolves every ambiguous outcome: `== new` → committed (never undo); `== old` → not committed (safe rollback). A third value means a concurrent CAS winner moved the ref — our own move did not land, but the record is retried/rebuilt on that tip (§3.1), never dropped. No HEAD comparison, no `diff --quiet`, no uncertain state remains; `PlanArchiveUncertainError` and the index save/restore become dead code. `planArchiveIndexEntries`/`restorePlanArchiveIndex` existed solely to preserve the real index across `add -A`; the recorder never stages the real index, so they are deleted with the same rationale.

### 5.3 assertPlanArchiveIndexClean — KEPT with justification
It remains meaningful: it is the only remaining fail-closed precondition refusing to record from a conflicted or half-staged state on the two participating paths, and it preserves the documented `PLAN_ARCHIVE_INDEX_DIRTY` refusal (manifest :345-346 lists the staged/conflicted refusal; dropping it would be a documented-behaviour change outside this unit's mechanism swap). Its ` D` tolerance keeps the new archive post-state coherent (§3.3). Doc wording is updated so the refusal is no longer described as protecting `add -A`.

## 6. Local hunks & budget

Allowed edit surface (ONLY these):
1. `broker/src/service.ts`: section header + env comment (:6385-6405 region), `PlanDocCommitResult` (+`ref?`), recorder body replaced + core recorder + branch helper + `ensurePlanIgnoreEntries` (replaces :6441-6504), archive helper deletions (:6984 PlanArchiveIndexEntry, :6989 PlanArchiveUncertainError, :7020-7041, :7066-7082, :7108-7133), archive op body replacement (:7204-7303).
2. `broker/tests/plan-doc-commit.test.ts`, `broker/tests/plan-archive.test.ts` (assertion rewrites + new controls only), `broker/tests/task-mark.test.ts` (one-line env forwarding).
3. `docs/config-manifest-host-tools.md` (:341-350 wording-only).

Budget forecast (authored = added lines; deletions tracked for the 100 KiB patch):
- service.ts ≈ 235 added / ≈ 265 deleted (core recorder ~130, exclude helper ~30, archive replacement ~40, branch helper + guards ~20, comments/result ~15).
- tests ≈ 150 added / ≈ 160 deleted (plan-doc-commit ~90, plan-archive ~55, task-mark ~2, helpers ref-scoped).
- docs ≈ 12 added / ≈ 8 deleted.
Forecast ≈ 397 authored lines, patch well under 100 KiB — tight by design. Trim ladder if the writer's live count nears 400: (1) trim docs wording to ≤8 added lines; (2) reduce comment rewrites to the minimum that states the contract; NEVER delete a positive/negative control or shrink correct code to fit; if the contract still cannot fit UNDER 400 authored lines on all paths → STOP BLOCKED and report.

## 7. Off-limits (writer brief)
- Q152 regions: `service.ts` :683 and :4011-4434. C3 region: :7738.
- `opencode/plugins/**`, `opencode/config-fragments/**`, `nono/profile/**`, `systemd-user/**`, `scripts/**`, `tests/security/**`, `tests/acceptance/**`, `docs/threat-model.md` — S17, report only.
- `git rm -r --cached` / any untracking; any ref write targeting HEAD, `refs/heads/*`, or anything outside `refs/odd/*`; no `git add`/`commit`/`checkout`/`reset`/`stash` on the real index anywhere in new code; no worktree create/move/remove/clone; no broker restart; no host config edits; no op/record/validation/role/payload change beyond `PlanDocCommitResult.ref?`.
- NOTHING committed, staged, or pushed by the writer. Single-lifecycle worker.

## 8. Writer execution notes
- Line numbers may drift: re-verify each hunk location before editing (the call-graph index is borrowed and warned of 19 divergent files).
- Sandbox flow: complete edits → targeted tests GREEN → `sandbox_finish` → attempt `sandbox_apply`. `broker/src/**` is an S17 path: if the apply refuses with S17, do NOT retry or bypass — call `sandbox_finish` and report the result ref; the orchestrator lands the frozen result via `host_sandbox_result_install` and the owner commits the exact paths by hand. If the apply is accepted, stop at the presented diff for owner approval.
- Before finish: targeted GREEN (§9), `bun build --target=bun broker/src/main.ts` compiles.
- English artifacts; AGENTS.md absolute constraints apply (no sudo/installs/outside-repo edits; never commit or print credentials).

## 9. Verification (writer + verifier evidence)
1. RED: targeted suite fails against the pre-edit body; observed RED text captured in evidence.
2. GREEN: `bun --cwd broker test tests/plan-doc-commit.test.ts tests/plan-archive.test.ts tests/plan-doc-write.test.ts tests/plan-gate-verdict.test.ts tests/task-mark.test.ts tests/plan-root-protection.test.ts --reporter=dot`.
3. FULL: `bun --cwd broker test --reporter=dot` — only pre-existing failures acceptable: v2-launch :64/:94 and sandbox EACCES `mkdir /nonexistent`.
4. BUILD: `bun build --target=bun broker/src/main.ts`.
5. Proof: `git diff --stat` vs b7581770; authored-line count reported against the forecast; the HEAD-unchanged/index-untouched proof (from the positive controls) quoted in evidence.

## 10. Advisor selection (recorded) and pre-code findings adopted
- `advisor-spec-pre` (compulsory, OpenCode Go seat) — dispatched on the r1 draft; RAW read. Findings adopted: exact internal path-guard regex for archive `archive/` destinations (its "critical contradiction" — r1 was already permissive, now stated exactly); unborn-detached and CAS-rebuild marked as documented extensions; `info/exclude` absence/permissions specified (create when absent; marker-based idempotence).
- `advisor-integration-pre` (the single surface advisor; the materially affected surface is git-state integration — recorder flow, temp index, CAS, call sites, archive guarantees, lock serialisation, test environments). RAW findings adopted: CAS "other" branch rebuilt instead of dropped (lost-update fix, high); no-op negative control requires a pre-established tip (high); `task-mark.test.ts` env-forwarding edit + the two no-edit files documented as deliberate inert-path coverage (high); branch guard aligned to git refname rules (medium); archive ` D <source>` expected post-state + doc "and its index entries" removal (medium); atomic exclude rewrite + load-bearing status note (medium); cacheinfo comma/mode 100644 documented as safe by upstream name validation (medium-low); gpgsign/hook delta documented (low); deployment/rollback posture noted (low); `planArchiveFailure` call-shape adjustment (low); stale S17 plugin ask-text reported as follow-up (informational); GIT_INDEX_FILE on all index steps + env clone confirmed (informational).
- Skipped, with reasons: `advisor-design-pre` (no UX surface), `advisor-security-pre` (no permission/policy/auth surface; S17 constraints carried verbatim into the brief), `advisor-maintainability-pre` (localised single-file change following existing patterns), `advisor-testing-pre` (the test contract is fully specified in §4 by the unit + PM; no second independent surface is materially affected).
- `advisor-spec-post` will run after the writer's output + verifier evidence, before Gate 2 (compulsory).

## 11. Tracking-acknowledgement limitation (on record)
This unit dismantles the tracker-commit mechanism, but the DEPLOYED broker still commits `host_plan_write`/`host_gate_verdict` tracker writes to the branch HEAD. This plan write (r2) and the Gate 1 log entry therefore each land a tracker commit on `feat/odd-side-ref-commits` — expected, kept to a minimum, every hash+path reported by the planner, NOT treated as failure, and NOT routed to the side ref.

## 12. Review-size exception (owner-granted 2026-11-15)

The PM stopped T1 before install because the implemented change exceeds the brief's "UNDER 400 authored lines" ceiling. Measured against `b7581770` (writer result `59b94592`, later installed via `host_sandbox_result_install`):

| Path | Added | Removed |
|---|---|---|
| `broker/src/service.ts` | 222 | 196 |
| `broker/tests/plan-doc-commit.test.ts` | 193 | 43 |
| `broker/tests/plan-archive.test.ts` | 44 | 131 |
| `broker/tests/gate-verdict-auto.test.ts` | 1 | 1 |
| `broker/tests/task-mark.test.ts` | 7 | 2 |
| `docs/config-manifest-host-tools.md` | 9 | 8 |
| **Total** | **476** | **381** |

Authored changed lines = 857 (additions + deletions); additions alone (476) also breach 400, so the ceiling is exceeded under either reading.

**Owner decision (2026-11-15): granted a review-size exception for 857 authored lines.** Rationale on record: the change is one atomic mechanism (recorder + archive conversion + exclude helper + their controls) that cannot be split without leaving archive bookkeeping still committing on the branch; the 381 deletions are largely the dead `reconcilePlanArchiveCommit`/`preHead`/`planArchiveIndexEntries`/`restorePlanArchiveIndex`/`PlanArchiveUncertainError` machinery whose removal is the point of §5.2; and no compliant trim remained (deleting only the r2-added controls still measured ~418, and dropping controls would violate the required positive/negative control contract).

Consequence for review: the unit is reviewed as one candidate of 857 authored lines. Codex reviews before the owner's commit.

**Fresh evidence measured on the installed tree (orchestrator, `host_test_run runner=broker-unit` at HEAD `c2d5ac49` with the six installed paths dirty):** 2230 pass / 9 skip / **0 fail**, 10 409 expect() calls, 2239 tests across 114 files, exit 0. This is the first clean full-suite run on this branch: the three EACCES `mkdir /nonexistent` failures recorded by the writer inside the sandbox did **not** reproduce on the host, and the two `v2-launch` profile-drift failures do not occur on this branch.

## Revisions
- r1 2026-11-15T13:27:01Z planner: T1 plan r2: side-ref recorder via plumbing, CAS rebuild fix, archive conversion; advisor findings adopted
- r2 2026-11-15T17:14:09Z gentle-orchestrator: T1: owner granted the 857-line review-size exception (option a); record 857 authored lines and the host suite result

## Gates
- T1 PASS 2026-11-15T13:27:09Z planner ref=plan r2 (odd/tasks/q153-odd-side-ref-commits.md rev1, commit 3cb517be); RAW advisor-spec-pre ses_e20a8f18effewUpEt15tpjbyRv + advisor-integration-pre ses_e20a8f18fffeUctx1X5VGhvm02; findings adopted
