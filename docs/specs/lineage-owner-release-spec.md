# Release an abandoned review lineage owner record

- Change: `lineage-owner-release` · Branch: `plan/lineage-owner-release` · Base: `1ed9c363ae096b219a5ed7442882cc2bb4ee8982`
- Risk: medium — changes review ownership authorization and moves broker state files.
- Budget: about 300 authored changed lines, including tests and recovery documentation (estimate: 290).

After the owner abandons a review in gentle-ai, the owner can release its broker record and start the same lineage from another session. The owner approved release without a gentle-ai state check and refusal of all clone-bound records on 19 December 2026. The warning tells the owner to abandon first; neither the CLI nor the broker checks provider state.

**Threat model:** On this personal host, prevent cross-session takeover or release, deletion of the wrong file through a symlink, traversal or wrong project, and inconsistent staged clone binding.

## Requirements and acceptance tests

### S1 — Owner-only operation

Register `reviewLineageRelease` in `Operation`, `OPERATIONS` and `SANDBOX_GUARD_CLASS` as `exempt-from-sandbox-guard`. Class it as `HOST_ADMIN_STRUCTURED`. Do not add it to the host mutation or read allowlists. Dispatch it via `NO_SESSION_TOUCH_OPERATIONS`, without creating or updating a session record. Add no agent tool, `host_*` tool or plugin bridge.

After S3 input validation and before project resolution or lineage filesystem access, call `assertOwnerProof` for `reviewLineageRelease` with `{ projectDir, labels: [lineage], note: reason }` and `payload.ownerProof`. Bind the exact submitted strings. Do not change the credential file, proof fields or proof format. Use the fixed tokens in the refusal table.

**Acceptance:** Over a real `BrokerServer` socket, a valid request as `sandboxctl` succeeds without creating or updating its session record. Every agent role and the read-only orchestrator are denied. Check operation parity and the host allowlists. Submit missing, malformed and stale proofs, a consent-revoke proof, and release proofs with a mismatched project, lineage or reason. Assert the applicable token and unchanged ownership state. A missing proof with a valid-looking, unregistered project still returns `OWNER_PROOF_REQUIRED`.

### S2 — Host confirmation

Add `sandboxctl lineage-release <projectDir> <lineage> <reason...>` and its help text. Require TTY stdin and stdout. Print `Abandon the lineage in gentle-ai first. Release cannot be undone.` before the typed prompt. Reuse `confirmTyped` with a lineage prompt and preserve the current `force-release` behavior. Sign and send only after the owner types the exact lineage ID. Do not add flags or echo the proof. Send `projectDir`, `lineage`, `reason` and `ownerProof`.

**Acceptance:** Verify help, non-TTY refusal, and no release request or proof generation after an incorrect answer. In a TTY, verify the warning precedes the prompt and an exact answer sends the selected project, lineage and reason. Verify the proof does not appear in output. Verify `force-release` still uses its existing session-ID prompt and result path.

### S3 — Validate input and resolve the registered project

Accept only the four payload keys in S2. Require a non-empty absolute `projectDir`, a lineage matching `^review-[A-Za-z0-9]{1,64}$`, and a reason of 1–256 UTF-8 bytes without control characters. Use a fixed input refusal at the envelope boundary as well as in the handler; the generic unknown-key diagnostic echoes the field name. Route missing or malformed `ownerProof` to S1.

After proof verification, refuse a review-clone namespace claim, including lexical or physical aliases, using the existing `classifyProjectDir` rule. For all other inputs, resolve `baseProjectID(resolveProjectID(projectDir, ctx.config.projects))` and validate it against `PROJECT_ID_RE` (`^[A-Za-z0-9_-]{1,32}$`). Do not fall back to another project.

**Acceptance:** Refuse an extra field, non-object payload, relative project path, invalid or traversal lineage, empty reason, oversized multibyte reason and control character. With valid proofs, refuse an unregistered project and direct or aliased clone path without reading an owner record. A linked worktree uses its registered base ID, and an identically named record in another project stays unchanged.

### S4 — Check the exact source and its binding

Use a non-creating path walk; do not call `lineagesDir()`. Use `lstat` on `<stateDir>`, `advisor`, `<projectId>` and `external-lineages`. Each must be a directory, not a symlink. Require a regular, non-symlink `<lineage>.owner`. Its real path must equal `join(realpath(external-lineages), lineage + ".owner")`. Report absence only for `ENOENT` on the final target after the directory checks.

Use `readOwnerRecord` on the validated path. Refuse unreadable records and project mismatches. Refuse any valid record with `clone`, even when the request names an ordinary project root. Do not change the record schema or clone-reader behavior.

**Acceptance:** Assert the fixed tokens for an absent target, corrupt record, wrong recorded project, symlinked directory component or target, and non-regular target. Check that unsafe paths create no directories or links and remove no files. Use direct primitive tests where an earlier credential guard prevents the path check. A clone-bound record stays byte-identical after refusal, and its owner can still read status through its bound clone path.

### S5 — Quarantine the record and its markers

Use the sibling `advisor/<projectId>/external-lineages-released` directory. If absent, create it with mode `0700` and set that mode explicitly. Require a real directory, not a symlink. Use one basename stem, `<lineage>.<YYYYMMDDTHHMMSSZ>-<8 hex>`, for the release.

| Source under `advisor/<projectId>` | Destination within `external-lineages-released` |
| --- | --- |
| `external-lineages/<lineage>.owner` | `<stem>.owner` |
| `external-lineages/<lineage>` (optional) | `<stem>.external` |
| `relayed/<lineage>.<lens>` (optional for each of the four `REVIEW_LENSES`) | `<stem>.relayed.<lens>` |

Check every directory and present file before the first link. If `relayed` exists, require a real directory. If it is absent, do not create it. Require every present marker to be a regular, non-symlink file. Hard-link each source exclusively; do not overwrite any existing quarantine entry. After every link succeeds, unlink the originals with `.owner` last. On link or unlink failure before that last unlink, keep the owner record. Earlier quarantine links can remain, and an explicit retry can use a new stem.

After the final unlink, emit one release audit entry with `operation: "reviewLineageRelease"`, `projectID`, `result: "ok"`, lineage and owner reason. Use `detail` for lineage and the redacted reason; do not log the proof or record contents. Return `{ released: true, lineage, quarantine: "<stem>" }`. Return no path or owner data. Do not write a sidecar.

**Acceptance:** Move an owner record, the external marker and relay locks, with no change to unrelated lineages or projects. Assert exact owner bytes and mode `0600`, quarantine mode `0700` under umasks `0002` and `0022`, matching stems, the response and the release audit entry. Assert that a symlink in quarantine, at `relayed`, or at either marker type prevents all links and unlinks. Verify an exclusive-link collision leaves the earlier entry and current owner intact. A second successful release after a new START leaves both audit copies.

### S6 — Preserve existing ownership and recovery behavior

Keep `recordLineageOwner` create-only, and leave existing read and recovery guards unchanged. After release, `readLineageOwner` finds no record and `inspectLineageOwner` reports `absent`. The old session's capture returns `capture_lineage_unknown` until a new START establishes a record. After START by a new session, the old session's capture and named-predecessor recovery return `capture_lineage_non_owner`. Ordinary-root STATUS remains a provider read, not an ownership check. The broker does not read quarantine for authorization.

Between release and the new START, `reviewRecover` keeps its existing absent-predecessor path. Provider-side recovery rules are unchanged. Update `docs/recovery.md` to tell the owner to start the new review directly after release, not to recover in this interval. Document the refusal tokens, quarantine location and the incident procedure below. Do not remove or edit the incident record by hand.

```sh
bun cli/sandboxctl lineage-release <workflow-worktree-path> review-d9dc8d39a643d727 "abandoned in gentle-ai 18/12"
```

Use the command after deployment and broker restart. The workflow worktree must resolve to project ID `worktrees`.

**Acceptance:** With an existing owner A, session B's same-lineage START and named-predecessor recovery cannot take ownership. Release with owner proof. Check absence and A's capture refusal. Then let B START the same lineage through the existing record path and check A's capture and named-predecessor recovery refusals. Use broker fixtures, not a live provider. Verify recovery documentation replaces the stale no-release guidance without permitting transfer of an active review.

## Exact refusal tokens

For release refusals, use a fixed `ValidationError` or `PolicyError` message with the exact token. These tokens are in the message, not new broker error categories. Do not echo a path, project ID, lineage, session ID, supplied key name, reason, record content or proof. Preserve existing role admission denials and existing review error contracts.

| Token | Condition |
| --- | --- |
| `lineage_release_input_invalid` | Invalid payload shape, key or input value |
| `OWNER_PROOF_REQUIRED` | No proof |
| `OWNER_PROOF_INVALID` | Malformed or mismatched proof |
| `OWNER_PROOF_STALE` | Proof outside the existing validity window |
| `lineage_release_project_refused` | Clone namespace, resolution failure or invalid resolved project ID |
| `lineage_release_path_refused` | Unsafe path, failed path check or failed quarantine filesystem operation, including a name collision |
| `lineage_release_absent` | Owner file absent from the validated lineage directory |
| `lineage_release_unreadable` | Reader rejects the record or its project does not match |
| `lineage_release_clone_bound` | Valid owner record has a clone binding |

Credential-access failures must also refuse without leaking paths. Preserve the verifier's `OWNER_PROOF_*` cases; translate other verifier failures to a fixed `OWNER_PROOF_INVALID` refusal at this operation boundary. Do not change `owner-auth.ts`. Check the actual socket error for every new refusal, not only the helper exception. Include a credential-access refusal and an unknown field name with sentinel text in the leak checks.

## Files, base anchors and verification

| Implementation file | Scope and checked base anchor | Lines |
| --- | --- | ---: |
| `broker/src/advisor-lineages.ts` | Release primitive; `lineagesDir` 107–115, `readOwnerRecord` 141–167, create-only writer 207–246, external marker 258–268 | 80 |
| `broker/src/lineage-release.ts` (new) | Handler, proof, project resolution, audit and response; reuse `owner-auth.ts:422–480`, `validation.ts:1598–1630`, `logging.ts:13–27,108–125` | 45 |
| `broker/src/types.ts`, `broker/src/role-policy.ts`, `broker/src/validation.ts`, `broker/src/server.ts`, `broker/src/sdd-service.ts` | Register beside consent (`types.ts:55–57,176–178,279–281`; `role-policy.ts:207`; `validation.ts:1066,1122–1127,1356–1385,1658`; `server.ts:303–310,779–783,1003–1008`). Expose the existing private `classifyProjectDir` (`sdd-service.ts:452–482`) for reuse without changing its behavior. | 10 |
| `cli/sandboxctl` | Command, help, typed prompt and proof operation union; 57–69, 435–455, 605–631, 710–727 | 30 |
| `docs/recovery.md` | Replace the unsupported-rebind guidance in section 8, lines 94–113 | 15 |
| `broker/tests/lineage-owner-release.test.ts` (new) | S1–S6 acceptance coverage | 110 |
| **Total** | **Estimate; keep the change near 300 authored lines** | **290** |

Other checked base anchors: `broker/src/advisor-records.ts:65` (four lenses); `broker/src/advisor-relay.ts:81–85,130–139` (relay lock); `broker/src/advisor-lineages.ts:180–194,249–255` (readers); `broker/src/sdd-service.ts:182–236,363–381,604–605,621–643,2108–2126` (STATUS, capture ownership, project binding, START and recovery); `broker/src/owner-auth.ts:238–285` (credential diagnostics).

During implementation, run the new test with `operations-parity.test.ts`, `review-recover-owner.test.ts`, `q158-capture-binding.test.ts`, `review-consent-transport.test.ts` and the three `sandboxctl-consent-*` test files. Tier 2 runs the full broker suite at umasks `0002` and `0022`. No tests ran during specification review.

## OUT_OF_SCOPE

- Hostile local users with shell access, enterprise adversaries, provider behavior and concurrent owner commands.
- Provider abandonment checks, automatic release, session liveness checks and release of clone-bound records.
- Quarantine expiry, schema changes, sidecars, plugin changes and changes to `docs/operations.md`.
