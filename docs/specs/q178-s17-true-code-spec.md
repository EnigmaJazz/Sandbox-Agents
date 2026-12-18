# Q178: Return the relay refusal code to the caller

Base: `7ccdb007`, branch `plan/q178-s17-true-code`. Inputs: the [brief](../../odd/tasks/q178-s17-residual/brief.md), the [merged plan](../../odd/tasks/q178-s17-true-code-judged.md#the-merged-plan), and the owner decisions of 18/12/26.

The 18/12/26 incident refused before the prompt (journal `reason=relay`). This unit covers refusals before the prompt and refusals during delivery after COMPLETE. It does not change provider-facing completion behavior.

**Risk: medium.** Other components consume the refusal contract. This unit changes no security guard or protected path.

**Threat model.** In scope on the owner's personal host: a refusal exposes candidate, prompt, path, session ID, or credential text, or a refused lens appears successful.

## Acceptance criteria

**S1. Closed caller contract.** Add exactly one member to `Q178_REFUSAL_CODES`: `reviewer_relay_frame_refused`. Its fixed message is `Q178 reviewer: the relay frame was refused.` Do not add `reviewer_relay_protocol_error`. Keep all existing messages, codes, and the separate `SettlementCode` union unchanged. The existing V2 entry must throw the mapped code with its fixed message, without an entry-point change.

**S2. Total cause-to-code mapping.** Export `mapRelayRefusalCode(code: string | undefined): Q178RefusalCode` from `reviewer-production.ts`. Its table is typed as a total `Record` over the core literals and `thrown`. Every unknown string, including an inherited object key, takes the unavailable fallback. Only the core code is an input. No provider reason, cause, or detail affects the mapping.

| Core code or cause | Caller code |
|---|---|
| `reviewer_relay_root_refused` | `permission_denied` |
| `reviewer_relay_policy_refused` | `permission_denied` |
| `reviewer_relay_environment_refused` | `capability` |
| `reviewer_relay_session_lookup_failed` | `reviewer_unavailable` |
| `reviewer_relay_frame_refused` | `reviewer_relay_frame_refused` |
| `reviewer_relay_frame_malformed` | `reviewer_relay_frame_refused` |
| `reviewer_relay_frame_oversized` | `reviewer_relay_frame_refused` |
| `reviewer_relay_stderr_oversized` | `reviewer_unavailable` |
| `reviewer_relay_deadline_expired` | `deadline` |
| `reviewer_relay_aborted` | `aborted` |
| `reviewer_relay_disposed` | `reviewer_unavailable` |
| `reviewer_relay_completion_duplicate` | `local_reviewer_refused` |
| `reviewer_relay_concurrency_refused` | `reviewer_unavailable` |
| `reviewer_relay_child_exited` | `reviewer_unavailable` |
| `reviewer_relay_spawn_failed` | `reviewer_unavailable` |
| `reviewer_relay_task_refused` | `local_reviewer_refused` |
| `local_reviewer_refused` | `local_reviewer_refused` |
| `thrown`, `undefined`, or any other value outside the table | `reviewer_unavailable` |
| Post-prompt `runInvocation` settlement refusal | Its own `SettlementCode`, unchanged; not a relay mapping input |

**S3. Before the prompt.** Keep the existing `late` checks first. Otherwise, return the mapped code. Keep reason `root_depth` for `reviewer_relay_root_refused`, `deadline` for `reviewer_relay_deadline_expired`, and `aborted` for `reviewer_relay_aborted`. Use reason `relay` for all other codes. A refusal before the prompt creates no reviewer session.

**S4. Delivery and settlement.** If `live.complete(output)` throws, retain only `e.code` when `e instanceof RelayRefusal`; otherwise retain no code. For failed delivery of a normally settled result, select the refusal code in this order:

1. If the invocation controller is aborted, select `aborted`.
2. If the invocation deadline has expired, select `deadline`.
3. Otherwise, select the result of S2.

The failed-delivery reason stays `delivery`. Keep the existing checks for abort and deadline after child closure on the admitted-output path. Preserve the settlement refusal code and existing release behavior when `runInvocation` refuses. A failed delivery must never return `ok: true`, send a second COMPLETE, or free the slot before child closure.

**S5. Fixed refusal diagnostics.** Use the existing `onRelayRefused` hook for typed core refusals on both paths and `thrown` for an untyped exception. Update its comment to cover both paths. Keep the existing allowlisted journal format, reason tokens, and stage mapping. A hook failure must not change the decision. Do not read `e.message` for refusal projection. Do not return or log raw error text, frame fields, stderr, candidate content, prompt text, paths, session IDs, or credentials.

**S6. Provider-facing residual.** Keep all of `opencode/plugins/**` unchanged, including `buildCompleteFrame` and its fixed `opencode_task_host_output_unavailable` token. Change only the residual comment at `reviewer-ownership.ts:1105–1108`. Distinguish the mapped code returned to the in-process caller from the unchanged provider-facing token. The installed version is gentle-ai 5.3.0, per the owner. Do not claim that the token maps to a specific provider result or that this unit sends the caller's code to the provider.

**S7. Verification.** Require the following focused tests and regression checks:

- `broker/tests/v2-reviewer-settlement.test.ts`: assert the exact new member and message. Include the message in the existing regex and canary checks.
- `broker/tests/v2-reviewer-production.test.ts`: table-test every S2 relay row, including missing, unknown, and inherited-key inputs. Scan the core source for every `new RelayRefusal("…")` literal. Assert that each literal has an explicit mapping row, even when its value equals the fallback. Assert that each mapped value belongs to `Q178_REFUSAL_CODES`.
- Drive a fake child that emits a provider `refused` frame before the prompt. Assert `reviewer_relay_frame_refused`, reason `relay`, and no reviewer session creation. Emit the same frame after COMPLETE in a second case. Assert `reviewer_relay_frame_refused`, reason `delivery`, and no success.
- In P6d, assert `reviewer_relay_frame_refused` for both an extra frame and a result frame with empty output. Keep the slot and child-closure assertions.
- During failed delivery, prove abort wins over expiry and the mapped code. Prove expiry wins over the mapped code without abort. Without either condition, prove the mapped code wins. Keep reason `delivery` in these cases.
- Keep `reviewer_unavailable` controls for a spawn throw, child exit after COMPLETE without a result, nonzero exit, and the fifth slot. A child exit with no result differs from a result frame with empty output.
- Through the real entry fixture `driveEntry`, assert `err.code === "reviewer_relay_frame_refused"` and the S1 message before the prompt and after COMPLETE.
- Inject stderr `Error: CANARY /secret/path ses_x` with a provider `refused` frame. Assert that none of the planted text appears in the caller result, error, or journal lines. Keep the existing prompt, output, and credential canary coverage.
- Keep the settlement identity regression (including `readback_invalid`) and the fixed completion error token assertion at the base test's line 1975.

During implementation, run the two focused test files and `bun build --target=bun src/main.ts` from `broker/`. Tier 2 runs the full suite at umask `0002` and `0022`. No test or build ran during specification authoring.

## Implementation edit surfaces

- `opencode/plugins-v2/lib/reviewer-server-client.ts`: closed code set and fixed message.
- `opencode/plugins-v2/lib/reviewer-production.ts`: mapping, two refusal paths, and hook documentation.
- `opencode/plugins-v2/lib/reviewer-ownership.ts`: residual comment only.
- `broker/tests/v2-reviewer-settlement.test.ts` and `broker/tests/v2-reviewer-production.test.ts`: focused tests and fixtures.

## Base checks and remaining unknowns

- HEAD and branch match the brief. `docs/operations.md:224–277` has Q178 ownership and recovery notes, not a relay refusal matrix. It is not an edit surface.
- The V2 invoker calls `startRelay` directly (`reviewer-production.ts:569–575`). Its preflight checks root, abort, and environment (`reviewer-relay-core.ts:980–1000`). Session lookup, policy, and Task refusals come from the core hook path, not that direct preflight. Keep their mapping rows.
- `fakeSpawn` sends a prompt and result; `driveEntry` uses `entrySpawn`, which also sends a prompt and result (`v2-reviewer-production.test.ts:731–766,1652–1665,1708–1719`). Both test paths need a fixture extension for refused frames.
- `transportRefusalStage` maps `relay` and `delivery` to `invoke` already (`reviewer-relay-transport.ts:40–54`). The existing hook formatter already allowlists the core codes (`:90–101`). No transport edit is needed.
- No in-repository caller requires an additional change for the new code. Exhaustive handling in external workflow consumers remains unverified. The exact provider-side interpretation of the fixed completion token was not verified against the installed binary.

## OUT_OF_SCOPE

- Hostile local users and enterprise adversaries.
- Provider-side behavior, external completion-token interpretation, and provider reason or cause extraction.
- S17 edits, live configuration changes, and deployment.
