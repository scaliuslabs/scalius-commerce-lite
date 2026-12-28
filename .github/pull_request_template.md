## Problem and decision

Closes #

State the verified problem and why it is not only a preference. Name the product or technical precedent you used to choose this solution.

## What changed

- At the level a reviewer needs to judge behavior and risk.

## Business rules and risk

- The buyer, merchant, staff, data, payment, inventory or authorization rules the change touches.
- Breaking changes, migrations, rollout dependencies and rollback steps.
- Confirm that logs, URLs, analytics, screenshots and fixtures hold no credentials, OTPs, receipt proofs, session tokens or buyer personal data.

## Verification

- [ ] Focused tests cover the failure mode and the edge cases.
- [ ] The checks in [CONTRIBUTING](https://github.com/scaliuslabs/scalius-commerce-lite/blob/mono-repo/CONTRIBUTING.md#work-on-the-code) pass.
- [ ] For UI changes: checked at desktop and phone widths, with keyboard and accessibility behavior.
- [ ] For production-facing changes: whoever deploys verified the live store (`pnpm release:check`).
- [ ] Docs and operational guidance changed where behavior or a contract changed.

List the exact commands, deployment versions, and live scenarios you checked:

```text

```

## Evidence

Screenshots, recordings, traces or before-and-after measurements that prove the result, without secrets or buyer personal data.
