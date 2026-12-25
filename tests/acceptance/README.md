# tests/acceptance/

Gated end-to-end acceptance. The only suite here is for staging chains (below). It is skipped by default.

The §33 success-condition flow has no automated suite. The seven placeholder tests for it always failed, so the
owner approved their removal on 25/12/26. The owner accepted that flow from normal use
(`docs/manual-verification.md`, Gate 10).

## Staging chains (P6, criteria S88/S89)

`staging.acceptance.test.ts` covers the staged work chain: ordered build, no host change before apply,
review before apply and strict apply order, reject then STALE then rebuild, protected paths never applied
through the chain, role separation, and the refusal of a stage the reviewer cannot see in full.

```sh
STAGING_ACCEPTANCE=dry bun test tests/acceptance/staging.acceptance.test.ts      # fake worker adapter (no sandbox)
SANDBOX_GATED_TESTS=staging bun test tests/acceptance/staging.acceptance.test.ts # installed stack: real msb workers
```

The dry run only shows that the assertions work. Only the stack run, executed by the owner, is acceptance
evidence, and the owner's sign-off is recorded in `odd/tasks/staging-chains.md`. No agent self-certifies.
