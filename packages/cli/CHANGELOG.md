# Changelog

## 0.4.0

Changes since 0.3.0 (published 2026-10-20).

### Approvals

- A money, delete or security change an agent makes runs only after the grant's owner approves it in the dashboard. `--yes` never approves. A declined change exits 10, not 4.
- `--wait-approval[=<seconds>]` waits for the approval and then runs the same call once. `--open` opens the approval link in a browser.
- Approval summaries show the value a price replaces, for example `Price: 150.00 → 130.00 BDT`. Buyer checkout approvals show the cart lines and the subtotal.
- `scalius read dashboard.agent_access.own_approvals.list --input '{"query":{"recordId":"<order id>"}}'` finds the approval you raised for an order or other record, along with its state.
- More changes are refused before approval when the store would refuse them anyway: recording COD cash before the parcel is sent, turning on an archived, active or expired discount, taking a gift card below zero, and capturing or voiding a payment that is not authorized.

### Commands

- `--dry-run-exit-zero` (or `SCALIUS_DRY_RUN_EXIT_ZERO=1`) makes a dry run exit 0 instead of 11.
- `scalius export report --report <id> --format html --out <file>` saves a print-ready report, and MCP `scalius_read` of `dashboard.reports.export` takes `inline: true` to return a small CSV in the result.
- `scalius bulk` stock and price changes take SKU codes. A run that applied nothing is an error.
- `scalius doctor --latency` times the MCP server's start, handshake, tool list and one read. `doctor` checks the agents that `init` connected.
- The CLI starts the MCP bridge without npx.
- A 502, 503 or 504 from the store says it is briefly unavailable and to retry. A conflict that carries the current revision is not retried blindly.
- `setup`, `workflow resolve` and `workflow read` are gone: use `init`, `search` and `ask`. The store ranks goals; the CLI no longer carries its own copy.
- `operations search` is a plain keyword filter: it lists the operations that hold every word and ranks nothing.

### Money and units

- Every amount an operation takes declares its unit. A field ending in `Minor` is integer minor units; any other money field is decimal major units.
- Every write that moves money or issues gift card value needs a retry key. The CLI adds one automatically.

### Packaging

- The package ships its AGPL licence text.
- The Claude Code and Codex plugin manifests and `.mcp.json` follow the package version.
