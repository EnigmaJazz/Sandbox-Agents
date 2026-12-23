# Plan documents and test runs: no silent loss (item 73 review)

Outcome: a plan write, gate verdict or task mark never deletes broker-owned data without an error, and a host test run always ends. Source: the review of the multi-agent v2 slice (`3a2e734..0985475`) at master `20814e13`, 23/12/26.

Threat model: in scope: a confused agent that sends bad plan content; data loss through normal use and through edits by a person; a runner that leaves a child process. Out of scope: a hostile local user, a race in the time between the last check and the rename.
Risk: medium (broker plan data and evidence). Review: Gemini.

Broker-owned sections are the level 2 headings `Revisions`, `Ticks` and `Gates`.

## Requirements

- **S1** `planDocWrite` carries the `## Ticks` section of the current document into the new document, byte for byte, between Revisions and Gates. A later `taskMark` accepts the result, and the revision and gate reads do not change.
- **S2** `planDocWrite` refuses content with a level 2 `Ticks` heading: `PLAN_WRITE_CONTENT_SECTION_REFUSED: ## Ticks`, as for Revisions and Gates.
- **S3** `planDocWrite` refuses content that ends inside a code fence, as the broker scanner sees it: `PLAN_WRITE_UNBALANCED_FENCE`. The message says that a fence is not closed, or that a fence starts in a list item on the same line as the list marker.
- **S4** `planDocWrite` refuses an existing document that it cannot carry: more than one Revisions, Ticks or Gates section, or a level 1 or 2 heading after the first broker-owned section that is not broker-owned (`PLAN_WRITE_BROKER_SECTIONS_NOT_AT_END`, with the heading to move). It also refuses an existing document that ends inside a fence (`PLAN_WRITE_EXISTING_UNBALANCED_FENCE`). It changes no byte on a refusal.
- **S5** The gate append and `taskMark` refuse a document that ends inside a fence, with a typed error, before they write. Thus no call reports success for a line that the broker cannot read back.
- **S6** A host test run settles when the runner process exited and its output pipes stay open: at most 2 s after exit (or after SIGKILL) the broker destroys the pipes and returns the captured output. A child in another session does not hold the project lock. A timed-out run still reports `timedOut: true`. A run that the broker stops for its output size reports only `truncated: true`, and SIGKILL follows SIGTERM by 2 s.
- **S7** The run provenance reads each untracked file, not only its directory (`git status --untracked-files=all`). Different content in a new directory gives a different `worktreeDigest`. The present path and time limits stay.
- **S8** A test log with `truncated=true` is not a passed run for the gate checks, as for `timedOut=true`.
- **S9** `taskMark` appends to the one Ticks section, wherever it is, and never adds a second one. Two marks in a row on a plan without Revisions and Gates succeed.

## Not included

- A gate PASS that stays valid after the plan changes, gate verdicts for mini plans, and client time limits. The owner decides on these.
