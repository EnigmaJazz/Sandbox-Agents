# Q111 part 2: a worker reads the reply to its own question

Outcome: a worker without a shell calls `host_orca_report` with `type: "read_reply"` and gets the coordinator's
answer to a question that it asked before. Today `ask` returns at once and no tool can read the answer.

Threat model: in scope: a caller that adds a flag or reads for a dispatch that is not live for its terminal
handle; a wrong message presented as the answer; an unproven result presented as an answer. Out of scope:
hostile Orca output, and a caller that holds the ids of another live worker (accepted residual 7 in
`docs/threat-model.md`).
Risk: high (a contract that workers consume). Codex reviews the diff before the merge.

## Orca contract (read from the installed Orca source, CLI 1.4.273 or later; not yet captured live)

- Command: `orca orchestration ask --from <terminal> --resume <message id> --timeout-ms <n> --full --json`.
- `--resume` always waits for the time limit. It refuses `--options`.
- Orca checks only that the question belongs to the `--from` terminal, not to its live dispatch. After terminal
  reuse, the answer to a settled dispatch can be read. S11 closes this.
- `orca orchestration inbox --run <run id> --limit <n> --json` lists the newest messages of the Run. A question row
  has `id`, `type: "question"`, `from: <dispatch id>` and `payload.dispatchId` (captured live 2026-12-22).
- Answered: status 0, the existing answered result shape. `messageId` is the question id.
- Not answered: status 1, the existing pending shape (`timedOut: true`, `answer: null`).
- Orca can return a result with the added keys `notice` and `told`. The strict parser refuses it. This stays
  `unconfirmed`; the raw `stdout` field still shows the text.
- Sources: `out/cli/orchestration/messages/question-handler.js` and the `orchestration.ask` handler with its wait
  function in `out/main/chunks/orcad-retained-source-JtWLZJAS.js`, below `/opt/Orca/resources/app.asar.unpacked/`.

## Requirements

- **S1** `ORCA_REPORT_TYPES` gains `read_reply`. No new broker operation or tool is added.
- **S2** The payload gains `messageId`, which must match `^msg_[0-9a-f]{12}$` for the whole string. It is
  required for `read_reply`. All other types refuse it with the existing `does not accept` error.
- **S3** `read_reply` refuses `subject`, `body`, `outcome`, `options` and `phase`.
- **S4** The argv is exactly `[binary, "orchestration", "ask", "--from", terminal, "--resume", messageId,
  "--timeout-ms", "1000", "--full", "--json"]`. The time limit is a broker constant. The spawn limit is the
  existing `ORCA_SEND_TIMEOUT_MS`.
- **S5** The existing live-dispatch probe runs first, with unchanged checks. If it refuses, no second command runs.
- **S6** The result uses the existing parser and classifier. `answered` returns the bounded and redacted
  `answer`. The pending receipt returns `awaiting_reply`. All other results return `unconfirmed`.
- **S7** If a parsed receipt carries a `messageId` that is not the requested id, the result is `unconfirmed`,
  has no `answer`, and names the reason. An at-once receipt for a `read_reply` is also `unconfirmed`.
- **S8** For `read_reply`, `delivered` is `true` only for `answered` and `awaiting_reply`, as for `ask`.
- **S9** The tool description and `docs/config-manifest-host-tools.md` section 5f state: use `read_reply` with the
  retained `messageId` when the coordinator says that it answered, or at the start of the next turn; do not call
  it in a loop; `awaiting_reply` means end the turn; `unconfirmed` for `read_reply` is not a consent and not an
  answer, and one later `read_reply` is safe because it sends nothing. Keep the existing `ask` text verbatim.
- **S10** `ask`, `worker_done` and `heartbeat` keep their argv, results and limits.

- **S11** Before the resume, `read_reply` proves that the question belongs to the proved live dispatch. The argv is
  exactly `[binary, "orchestration", "inbox", "--run", <run id>, "--limit", "300", "--json"]`, with the probe limits.
  The run id comes from the probe reply and must match `^run_[0-9a-f]{12}$`. The operation refuses, and no resume
  runs, unless exactly one row has the requested id, type `question`, and the live dispatch id in both `from` and
  `payload.dispatchId`. A failed, timed-out, truncated or unreadable lookup also refuses.
- **S12** After the resume, `read_reply` runs the S5 probe again. If it refuses, the operation refuses and returns no
  answer and no `stdout`. A settled dispatch never becomes live again, so this proves that the dispatch was live
  during the resume. This closes the time between the first probe and the resume.

## Allowed files

`broker/src/orca.ts`, `broker/src/validation.ts`, `broker/src/service.ts`,
`opencode/plugins/lib/tool-specs-host-ops.ts`, `docs/config-manifest-host-tools.md`,
`broker/tests/orca-report.test.ts`, `broker/tests/sandbox-tool-contract.test.ts`,
`broker/tests/fixtures/sandbox-tools-surface.json`, and a test that pins the bytes of one of these files.

## Tests

Write the tests first and record the failed run. Cover S2 to S8, S10 to S12, with a trailing line feed in `messageId`.
Run `orca-report`, `sandbox-tool-contract`, `sandbox-tools-surface`, `broker-client`, `tool-admission` and the type
check. Do not run the full suite.
