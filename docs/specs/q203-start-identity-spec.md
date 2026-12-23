# Q203 — An ordinary review START sends the negotiated values, and a removed project does not stop reviews

Status: candidate (23/12/26). Risk class: high (consent use, S17 paths).

**Outcome.** A START that uses an owner approval, or the consent of a chain at the project root, does not lose that
consent to a provider refusal that the broker can see before. A removed project folder does not stop staged reviews.

Threat model: in scope: a confused agent that omits or changes a START argument, and a consent that is spent on a START
which cannot run. Out of scope: hostile local users, a compromised provider binary, races that need a hostile process.

## 1. Facts (gentle-ai 5.3.0, throwaway repositories, 23/12/26)
- **F1.** START with `--target` and no `--contract` is refused, with and without `--agent`.
- **F2.** START with the negotiated values and no `--committed-only` is refused: "negotiated base-diff START requires
  exactly --base-ref and --committed-only".
- **F3.** With `--base-ref`, STATUS always gives projection `workspace` and `committed-only=true`, also when the caller asks
  for `staged` or omits `--committed-only`. The lineage is the same for the same target.
- **F4.** The two ordinary branches of `reviewStart` sent only `target` and `target-evidence`. The refusals of F1 and F2
  came after the reservation. The staged branch (Q201) and the pinned direct branch already sent the values of F1.
- **F5.** `ensureReviewCloneRoot` resolves each configured project. The removed worktree `q102-r1b` gave `ENOENT` for a
  stage of a different project (chain `cff0066b6a86f`).

## 2. Requirements
- **S1.** Each negotiation for a START reads contract, projection, lineage and `committed-only` from the provider.
- **S2.** An owner-approved START and a chain START at the project root send these values with the target and its evidence.
- **S3.** A missing or duplicate value, an unknown value, or a caller value that disagrees is refused before the consent is
  reserved, and before the owner prompt. A caller `committedOnly: false` disagrees.
  This applies to the owner-approved branch and the chain branch. The pinned direct branch reads and compares the same values
  before the dispatch, but after its reservation, as before this change (section 4).
- **S3a.** The broker checks the START arguments that it can check itself (for example `focus` with `lenses`) before each
  reservation and before the owner prompt. This applies to all branches.
- **S3b.** The owner prompt shows the negotiated projection and `committedOnly`, because START sends them.
- **S4.** After an owner approval, a refusal keeps the present rule: the approval is used and is not restored.
- **S5.** In `ensureReviewCloneRoot`, a project folder that does not exist is compared by the real path of its nearest folder
  that exists. A dangling link (also with a trailing slash), each other error, and a path that contains the clone root are refused.
- **S6.** `resolveProjectID` ignores a project folder that does not exist. Each other error is refused as today.

The approval fingerprint, the reservation order and the choice of the consent do not change.

## 3. Tests
`q203-start-identity.test.ts` (S1 to S3b, S6), `review-clone.test.ts` (S5). The provider stand-ins in
`q174-consent-binding.test.ts` and `q201-staged-start.test.ts` now also send `committed-only`, as gentle-ai 5.3.0 does.

## 4. Known limit
In the pinned direct branch (a consent for one commit), a caller value that disagrees with the provider is refused after the
reservation, so it uses one review. No review of other content can start. The provider negotiation of this branch runs in the
runtime, after the reservation. A move of it is separate work.
