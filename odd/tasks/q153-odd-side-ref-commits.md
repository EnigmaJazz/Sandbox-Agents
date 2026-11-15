# q153-odd-side-ref-commits — T2: Codex correction on installed bytes

**Unit:** q153-odd-side-ref-commits · **Task:** T2 · **Branch:** `feat/odd-side-ref-commits` @ `fa68d0d66262fccd76147e9613c9cc99933d3aed` (verified) · **RDD:** on · **Plan rev:** r3 (finalised after pre-code advisor review; r1 draft carried to both advisors RAW)

**T1 record (on file):** side-ref recorder installed; owner granted the 857-line review-size exception; suite baseline on installed bytes **2230 pass / 9 skip / 0 fail** (orchestrator `host_test_run` at c2d5ac49). T1 Gate PASS 2026-11-15T13:27:09Z. This T2 plan supersedes the T1 plan body; the six dirty installed paths are edited in place by the writer. Codex review of the installed bytes found three defects; T2 corrects them, correction-only.

## 1. Objective (orchestrator intent — authoritative)

Fix on the installed bytes: (F1) symbolic-ref safety for the side ref, (F2) uncertain record-outcome classification with archive non-reversal, (F3) full removal of `ensurePlanIgnoreEntries`. No scope creep. Writer edits installed files in place (~60-120 authored lines), never rewrites the recorder; nothing committed/staged/pushed by the writer; single lifecycle.

## 2. Verified facts (observed — direct reads at fa68d0d this session; advisor-observed items labelled)

| Fact | Evidence |
|---|---|
| `recordPlanDocSideRef` core :6566-6675; update-ref argv :6643 `["git","update-ref","-m",message,ref,newCommit,tip ?? PLAN_DOC_ZERO_COMMIT]` — **no `--no-deref`, no symbolic-target check** | observed |
| `readPlanDocSideRefTip` :6512-6521 throws `PLAN_DOC_SIDE_REF_UNREADABLE`; `rev-parse --verify` **follows** symbolic refs | observed |
| `planDocSideRef` :6496-6509 checks only HEAD (`symbolic-ref -q HEAD`), never the target ref | observed |
| Outer catch :6663-6669 flattens EVERY error to `{committed:false, commitError}` — post-write unreadable reconciliation indistinguishable from a proven pre-write refusal | observed |
| `PlanDocCommitResult` :6420-6428 `{committed, commit?, ref?, commitError?}`; 4 callers spread `...commit` into op results (gate verdict :6655, gate auto :6879, planDocWrite :6973, taskMark :7604; advisor observed spread sites drifted to :6827/:7051/:7145/:7631 — writer re-verifies) | observed + advisor-observed |
| Archive tail :7304-7332: catch `if (!moved) throw; rollbackPlanArchiveMove(...); throw` — **rolls back on every post-move throw** (:7325-7329); `committed:false` → rollback + `PLAN_ARCHIVE_COMMIT_FAILED` with `cause=recorded` (:7316-7320) | observed |
| `ensurePlanIgnoreEntries` :6523-6557; single call :6579; constants `PLAN_DOC_IGNORE_MARKER/BLOCK` :6417-6418; no other doc/comment sentence in the edit surface promises the exclude block | observed |
| Tests: no-op exact equality `expect(second).toEqual({ committed: false })` :343; status-identity control `beforeStatus` :207 asserted identical at :216 — **depends on the exclude block hiding the untracked new doc**; CAS tests build a decoy ref from `update-ref` `argv[4]` (:411-416, :435-439) | observed |
| plan-archive tests: rollback-on-failure :212-232 (update-ref status 1, readable reconciliation); never-undo positive control :234-251 (update-ref runs real then throws EBUSY → `{committed:true}`, ref === commit) | observed |
| Manifest doc :341-351 archive paragraph; :349 "A record failure restores the source" — falsified by F2 for the uncertain outcome; no exclude claim anywhere in docs | observed |
| `symbolic-ref -q` on a nonexistent ref exits 1 with empty output (first-record safe); exit 0 = symbolic; other exit/timeout = unreadable | advisor-observed (exit codes executed in sandbox) |

## 3. Design contract (implement exactly; wording refinements allowed, semantics not)

### 3.1 F1 HIGH — symbolic-ref safety on the target side ref

Hazard: if `refs/odd/<branch>` is itself a symbolic ref, `rev-parse --verify` follows it and a bare `update-ref <ref> <new> <old>` writes THROUGH it — the referent (potentially a user branch or HEAD) moves. Today nothing prevents this.

1. New internal check (e.g. `assertPlanDocSideRefNotSymbolic(step, ref)`): `["git","symbolic-ref","-q",ref]`:
   - exit 0 → `StateError("PLAN_DOC_SIDE_REF_SYMBOLIC: <ref> is a symbolic ref")`; never follow, never overwrite; caught by the recorder's never-throw wrapper → `{committed:false, commitError}` bounded ≤200.
   - exit 1 (includes nonexistent ref) → return; the existing tip read (`readPlanDocSideRefTip`) already requires 40-hex or absent.
   - any other exit / timeout / spawn throw → `planArchiveFailure("PLAN_DOC_SIDE_REF_UNREADABLE", result)` (F2 classification applies).
2. Placement: **before every write attempt including CAS retries** — once before the attempt loop (with the initial tip read), and again inside the loop immediately before each `update-ref` call.
3. Write argv: `["git","update-ref","--no-deref","-m",message,ref,newCommit,tip ?? PLAN_DOC_ZERO_COMMIT]` (use the existing constant). Rationale comment: even under the check/write TOCTOU race `--no-deref` means a referent branch tip can never move; worst case the symbolic entry itself is replaced. On a non-symbolic ref `--no-deref` is a no-op (CAS old-value and 40-zeros create path unaffected).
4. A symbolic refusal on a retry is always a PLAIN `{committed:false}` (no uncertain): it happens before that attempt's own update-ref, and a retry only runs after a readable reconciliation proved our previous move lost the CAS.

### 3.2 F2 HIGH — uncertain outcome classification

1. `PlanDocCommitResult` gains `outcome?: "recorded" | "not-recorded" | "uncertain"`; committed/commit/commitError/ref meanings unchanged. `"recorded"` is a reserved type member (success paths keep returning `{committed:true, commit, ref}` without it) — one interface comment noting this.
2. Recorder classification:
   - No-op path (`unchanged` → `{committed:false}`) and ALL pre-write failures (before the first update-ref attempt) stay PLAIN `{committed:false}` — no `outcome` field. This includes an initial symbolic-ref "other exit" and the very first tip read failing.
   - An update-ref throw/timeout/failure whose reconciliation read is UNREADABLE → `{committed:false, outcome:"uncertain", commitError}`.
   - An update-ref failure whose reconciliation read succeeds (`observed === tip` or absent) → proven non-publication → in-loop `failure` assignments gain `outcome:"not-recorded"` (:6645, :6650-6656, exhaustion return :6662).
   - Boundary flag: set immediately before the `step(update-ref)` call inside the loop (NOT at loop top — after the F1 symbolic check and after read-tree/update-index/write-tree/commit-tree; the initial tip read at :6583 stays before the flag). Monotonic set-once.
   - Outer catch (:6663-6669): uncertain ⟺ flag set AND the caught error is the `PLAN_DOC_SIDE_REF_UNREADABLE` failure (match the code prefix, not the flag alone — a retry-loop read-tree failure stays plain, which is safe because the readable reconciliation already proved our move did not land). Everything else → plain `{committed:false, commitError}`.
3. Archive (`buildPlanArchiveOp`):
   - Reverse the move ONLY when non-publication is proven: `recorded.committed === false && recorded.outcome !== "uncertain"` → rollback + `StateError("PLAN_ARCHIVE_COMMIT_FAILED: …")` with `cause = recorded` (unchanged shape).
   - On uncertain: leave the move in place; throw typed `StateError("PLAN_ARCHIVE_COMMIT_UNCERTAIN: <commitError>")` with the recorded result attached as cause. Rationale comment required (PM): never undo a move whose record may have landed; the side ref is the proof, not the absence of an error.
   - **The generic catch must not defeat this:** restructure the tail so the uncertain throw bypasses `rollbackPlanArchiveMove` — e.g. a local `let uncertain = false` set immediately before throwing `PLAN_ARCHIVE_COMMIT_UNCERTAIN`; catch becomes `if (!moved) throw error; if (!uncertain) rollbackPlanArchiveMove(...); throw error;`. (Advisor blocking finding — the installed catch at :7325-7329 rolls back every post-move throw.)
4. Doc: `docs/config-manifest-host-tools.md` :349 "A record failure restores the source" → add the uncertain qualifier (proven record failure restores the source; an uncertain record outcome leaves the move in place and reports `PLAN_ARCHIVE_COMMIT_UNCERTAIN`). Word-count-minimal.

### 3.3 F3 MEDIUM — remove ensurePlanIgnoreEntries entirely

Delete: the function (:6523-6557), its call (:6579), `PLAN_DOC_IGNORE_MARKER`/`PLAN_DOC_IGNORE_BLOCK` (:6417-6418), and the covering test "writes the managed exclude block once and preserves prior bytes" (:380-404; the spec's :380-393 range was a typo — the test body ends at :404). Justification on record: linked worktrees share the common-dir `info/exclude`, so the block mutates a shared user-owned file; the guard silently no-ops on any failure; recording hashes worktree bytes directly and is unaffected by tracked state, so the block is not load-bearing for correctness. Do NOT add `.gitignore` entries, do NOT untrack (`git rm -r --cached` forbidden). Adjust only text falsified by removal:
- `plan-doc-commit.test.ts` :207/:216 status-identity control (advisor-observed, planner-verified): after removal the status gains `?? odd/tasks/<doc>` for the untracked new plan doc — replace the byte-identical status assertion with a scoped control (nothing staged beyond pre-existing; no tracked-file status entries; HEAD unchanged; doc present and untracked expected).
- Complete-removal verification (PM): after edits, zero remaining references to `PLAN_DOC_IGNORE`, `ensurePlanIgnoreEntries`, or the marker literal `# opencode-sandbox broker plan documents (managed)` (grep). `opencode/plugins/lib/tool-specs-host-ops.ts` staleness remains S17 report-only.

## 4. Test plan (TDD: RED before GREEN)

### 4.1 RED phase (before any src edit)
Add the F1/F2 tests below and delete the exclude test (:380-404); run the targeted suite against the installed body. The new tests MUST fail with observed RED (no `PLAN_DOC_SIDE_REF_SYMBOLIC` handling today; no `outcome` field today). Capture failing test names + ≥1 failure line each into evidence. GREEN only after RED is recorded. CAS-test argv fixes (below) may land with RED so the suite is mechanically consistent before the src edit.

### 4.2 New tests
1. **F1 regression fixture** (plan-doc-commit.test.ts): create `refs/odd/<branch>` as a symbolic ref (`git symbolic-ref refs/odd/<branch> refs/heads/<branch>`); plan write → `{committed:false}` with `commitError` containing `PLAN_DOC_SIDE_REF_SYMBOLIC`; HEAD unchanged; the symbolic ref still resolves to the same target and the target tip unchanged; the doc bytes still durably written. **Positive control**: identical flow without the symbolic ref → `{committed:true}` (side ref created, HEAD unchanged). Key any stub on the side-ref argv (`refs/odd/…`), not bare `symbolic-ref`.
2. **F2 boundary test** (plan-doc-commit.test.ts), one test, three scenarios: (a) pre-write failure (hash step fails) → `{committed:false}` with NO `outcome`; (b) update-ref spawn throws AND the follow-up tip read is unreadable → `{committed:false, outcome:"uncertain", commitError}` (stub must make ONLY the post-write `rev-parse --verify --quiet <ref>` unreadable — :6583 and :6657 share argv, so count calls); (c) initial symbolic-ref "other exit" (e.g. status 2) → plain `{committed:false}`, no `outcome`.
3. **F2 archive uncertain test** (plan-archive.test.ts): update-ref spawn throws AND the reconciliation ref read is unreadable → rejects with `PLAN_ARCHIVE_COMMIT_UNCERTAIN`; move NOT reversed (archive file exists, source gone); result never `committed:true`; HEAD unchanged. Pin the cause contract: assert `err.cause.outcome === "uncertain"` and `err.cause.committed === false`.
4. **Never-undo positive control**: the installed test :234-251 already proves ref-proves-new ⇒ `{committed:true}`, move stays — keep unchanged.
5. **No-op exact equality stays** :343 `toEqual({committed:false})` — the no-op path must remain outcome-less (verified above).
6. **CAS test argv fix** (mechanical, advisor-observed): :411-416 and :435-439 build the decoy ref from `argv[4]`; `--no-deref` shifts it — locate the ref via `argv.find((a) => a.startsWith("refs/odd/"))` (or index after `-m`).
7. Existing "rolls the move back when the side-ref record fails" :212-232 keeps passing (status-1 failure with readable reconciliation → `outcome:"not-recorded"` → proven rollback). Optionally assert the typed cause there if cheap.

### 4.3 Pre-scan (PM enforcement)
Before adding the `outcome` field, scan the targeted test files for exact-equality assertions on commit results (`toEqual` on a `PlanDocCommitResult`): :343 is the only exact site found; `toMatchObject` sites survive. The FULL suite is the regression gate for any missed site; adjust only falsified assertions.

## 5. Decisions on record (PM-required)
1. Symbolic check runs before EVERY update-ref attempt including CAS retries (PM suggestion 2); typed refusal flows through the never-throw wrapper (bounded, non-fatal); `--no-deref` is defence-in-depth for the residual TOCTOU (spec-accepted).
2. Uncertain boundary is exactly: post-first-attempt `PLAN_DOC_SIDE_REF_UNREADABLE` → uncertain; every pre-write error and every other post-write error → plain `{committed:false}` (narrow classification, advisor finding 7 adopted). Proven-readable reconciliation → `not-recorded`. Archive non-reversal rationale comment required (PM suggestion 3).
3. F3 full removal with justification (common-dir exclude, silent no-op, recording unaffected by tracked state); zero-reference grep verification; doc claims adjusted (PM suggestion 4).
4. `outcome:"recorded"` reserved (unused member) — interface comment.

## 6. Edit surface & budget (correction-only authored lines)
1. `broker/src/service.ts`: recorder region (~:6385-6675 — F1 check fn + call sites + `--no-deref` + flag/classification + outcome assignments + comment updates; constants :6417-6418 deleted) and archive tail (:7304-7332 — uncertain branch + catch restructure).
2. `broker/tests/plan-doc-commit.test.ts` (F1 fixture + control, F2 boundary test, exclude test deleted, status control adjusted, CAS argv fix) and `broker/tests/plan-archive.test.ts` (uncertain test).
3. `docs/config-manifest-host-tools.md` (:349 uncertain qualifier only).
Budget forecast ≈ 100-120 added / ≈ 70 removed. If the writer's live count nears 150: trim comment rewrites to the minimum stating the contract; NEVER delete a control or shrink correct code to fit; if still over, STOP BLOCKED and report. `git diff --stat`/`--check` reported.

## 7. Off-limits (writer brief)
Non-goals verbatim from the orchestrator: no releaseUnderPressure/staging/review/Q152/C3 change; no ref naming/temp-index/no-op/attempt-bound/caller-shape change beyond the optional `outcome`; no new op/record/validation/role change; S17 paths report-only except sanctioned broker/src+tests+doc edits; no worktree/clone/broker-restart/host-config/git-rm-cached. Q152 regions `service.ts` :683 and :4011-4434; C3 region :7738. NOTHING committed, staged, or pushed by the writer; single-lifecycle worker.

## 8. Writer execution notes
- Line numbers may drift: re-verify each hunk location before editing (the codegraph index is frozen; read files directly).
- Sandbox flow: complete edits → targeted GREEN → `sandbox_finish` → attempt `sandbox_apply`. `broker/src/**` is an S17 path: on S17 refusal do NOT retry or bypass — `sandbox_finish` and report the result ref; the orchestrator lands the frozen result via `host_sandbox_result_install` and the owner commits the exact paths by hand. If accepted, stop at the presented diff for owner approval.
- English artifacts; AGENTS.md absolute constraints apply.

## 9. Verification (writer + verifier evidence)
1. RED: targeted suite fails on the installed body; observed RED text captured.
2. GREEN targeted: `bun --cwd broker test tests/plan-doc-commit.test.ts tests/plan-archive.test.ts tests/plan-doc-write.test.ts tests/plan-gate-verdict.test.ts tests/task-mark.test.ts tests/plan-root-protection.test.ts --reporter=dot` (plan-doc-write/plan-gate-verdict run UNCHANGED — inert non-fatal path coverage; their stubs make the recorder fail before any F1 target check or outcome assignment).
3. FULL: `bun --cwd broker test --reporter=dot` — baseline 2230 pass / 9 skip / 0 fail; any failure is a regression.
4. BUILD: `bun build --target=bun broker/src/main.ts`.
5. Proof: correction-only authored-line count vs forecast; `git diff --stat --check`; F1 fixture + F2 uncertain test output quoted in evidence; F3 zero-reference grep output quoted.

## 10. Advisor selection (recorded) and pre-code findings adopted
- `advisor-spec-pre` (compulsory, OpenCode Go seat, ses_e1fbc0f7dffedtpPyszyQ4FVcX) — RAW read. Verdict: plan specification-faithful, no contradiction. Adopted: exclude-test range corrected to :380-404; `"recorded"` reserved-member comment; use `PLAN_DOC_ZERO_COMMIT` constant (no literal); F2 boundary scenario (c) initial symbolic "other exit" → plain; pin `err.cause` shape (`outcome === "uncertain"`, `committed === false`) in the archive uncertain test; pre-scan for exact-equality assertions before adding the field.
- `advisor-integration-pre` (the single surface advisor; git-state integration — recorder flow, CAS, archive guarantees, call sites, test environments; ses_e1fbc0f7cffeBkGrN5X9zM8wP1) — RAW read. Adopted blocking findings: (1) archive generic catch defeats the uncertain branch → catch restructure with `uncertain` guard (§3.2.3); (2) F3 falsifies the :207/:216 status-identity control → scoped control (§3.3); (3) `--no-deref` shifts `argv[4]` in CAS tests → argv-locator fix (§4.2.6); (4) no-op exact equality :343 → no-op stays outcome-less; (5) uncertain classification must require unreadable reconciliation, not any update-ref failure → narrow rule confirmed (§3.2.2). Adopted should-fix: flag set immediately before `step(update-ref)`, not at loop top; outer catch matches the UNREADABLE code, not the flag alone. Notes adopted: `symbolic-ref -q` nonexistent-ref exit-1 safety; `--no-deref` no-op on non-symbolic refs (empirically exercised by the positive control); outcome blast radius low (call sites spread; server/client stringify; no success-shape exact-equality test); F3 stale-text list (manifest :349 uncertain qualifier adopted; plugin ask-text S17 report-only).
- Skipped, with reasons: `advisor-design-pre` (no UX surface), `advisor-security-pre` (no permission/policy/auth surface; S17 constraints carried verbatim), `advisor-maintainability-pre` (correction-only localised change following installed patterns), `advisor-testing-pre` (the test contract is fully specified in §4 by the unit + PM; no second independent surface materially affected).
- `advisor-spec-post` runs after the writer's output + verifier evidence, before Gate 2 (compulsory).

## 11. Review-size exception
T1's owner-granted exception covered the T1 candidate only. T2 stays within the default review budget (forecast ≈100-120 added lines); no exception requested.


## Revisions
- r1 2026-11-15T13:27:01Z planner: T1 plan r2: side-ref recorder via plumbing, CAS rebuild fix, archive conversion; advisor findings adopted
- r2 2026-11-15T17:14:09Z gentle-orchestrator: T1: owner granted the 857-line review-size exception (option a); record 857 authored lines and the host suite result
- r3 2026-11-15T17:55:16Z planner: T2 plan r3: Codex correction F1/F2/F3 finalised; both pre-code advisors RAW read, findings adopted

## Gates
- T1 PASS 2026-11-15T13:27:09Z planner ref=plan r2 (odd/tasks/q153-odd-side-ref-commits.md rev1, commit 3cb517be); RAW advisor-spec-pre ses_e20a8f18effewUpEt15tpjbyRv + advisor-integration-pre ses_e20a8f18fffeUctx1X5VGhvm02; findings adopted
- T2 PASS 2026-11-15T17:55:26Z planner ref=plan r3 10ca795893af18310375751251347299361dd347; RAW spec-pre ses_e1fbc0f7dffedtpPyszyQ4FVcX + integration-pre ses_e1fbc0f7cffeBkGrN5X9zM8wP1
- T2 PASS 2026-11-15T19:27:51Z planner ref=T2 candidate c55a522e RAW-verified hunk-by-hunk; spec-post RAW re-read ses_e1f60c3e5ffe; plan r3 10ca795; GREEN/FULL/BUILD in PM brief
