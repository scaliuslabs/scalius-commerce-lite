# Operation registry and the stable app API

Every `/api/v1` operation is one `createRoute` call (`openapi/route.ts`): beside its path and schemas,
`permission` is the staff permission it needs, `agent` says how it deviates from the defaults in
`entry.ts`, and `when` is its "Use when" line. `openapi-contract.ts` expands them into the
`x-scalius-agent` and `x-scalius-rbac` metadata; the admin boundary, the plugin dispatch, the MCP server
and the CLI read what is generated from it. A write whose approval runs its request mapping first also
declares `input` and `prepare` (`define.ts`, `operations/`).

## Tiers

`x-scalius-agent.stability` puts every operation in one tier:

| Tier | Who may call it | Promise |
| --- | --- | --- |
| **stable** | Apps (`ctx.api.call`), agents, the CLI. Exactly the operations of the sealed table `STABLE_APP_OPERATIONS` | Additive changes only, from 2.0.0. Until then a break needs a ledger entry ([below](#changing-a-stable-operation)) |
| **beta** | Agents (labelled Beta), the dashboard. Never an app | May change in any release. The dashboard's own projections and editor flows, and every `storefront.*` operation |
| **internal** | The dashboard | None. Staff, team, agent access, security, the store's webhook endpoints and app management |

## What the stable tier is

A stable operation reads or changes one resource; it does not mirror a screen. The list is
`stable-operations.snapshot.json`. The rules every one keeps:

- **Reads return the sealed representation** (`EVENT_REPRESENTATION_SCHEMAS`), the shape a webhook
  carries; a truncated delivery's `fetch` names the stable read that answers it. Order, payment, refund,
  return, shipment and fulfilment states are sealed enums (`@scalius/shared/resource-states`).
- **Lists page one way**: `cursor` + `limit` in, `{ <plural>, nextCursor }` out, in `updatedAt, id` order
  (`updatedSince` starts a sync).
- **One answer shape per kind**: `{ <singular>: Resource }`; a permanent delete answers
  `{ id, deleted: true }`.
- **Money is integer minor units beside its currency. An instant is one ISO 8601 date-time string.**
- **One address shape**: `PostalAddress`, with Bangladesh place ids only under `placeIds`. Regional and
  editor fields stay out of stable schemas.
- **A write refuses a field it does not declare** (400 `validation_error`, one `unrecognized_keys` issue
  per key), so a caller never reads 200 for a field that was not saved.
- **Writes take a precondition**: `expectedRevision` (or `expectedStockVersion` for stock); stale is 409.
  A write whose `x-scalius-agent.revision` is `none` takes none: creates, tags, custom field values,
  `customers.update` and others.
- **One retry key**: the `Idempotency-Key` header (24 hours; a different request is 422, a running one
  409; only a success is stored). No request body carries a key. After the 120-second lease a repeat re-runs
  only an operation that cannot act twice; a create without a durable key answers 409
  `idempotency_outcome_unknown` (`retryAfterLostResponse` in `routes/admin/idempotency.ts`).
- **Error codes are one lower_snake vocabulary**; what an app can branch on is sealed in
  `APP_ERROR_CODES` (`@scalius/shared/plugins/app-errors`).
- **One lane per owner**: operations reach the merchant's data; an app's own data goes through `ctx`.
- **Contact data is gated twice**: protected fields read null without their `read_customer_*` scope, and
  an app may not search or filter by what it may not read (403 `contact_scope_required`).

## Agents

`scalius_search` and `scalius_describe` (MCP, and the CLI's `search` and `describe`) show each
operation's tier. Fields of `x-scalius-agent`:

- `when`: one "Use when ..." line (at most 240 characters), required on every executable operation; search
  ranks with it. Write it in the merchant's words ("still owes", "stickers", "ship for nothing"), never
  with a sample value from a test task, and claim nothing a neighbouring operation does better.
- `dryRun`: `native` (the route takes `dryRun: true` and writes nothing), `preview:<operationId>` (a
  reviewed read on the same surface) or `none`.
- `impact`: `money` for a write that moves or forgoes money, or changes who is paid or what is charged
  (derived for financial risk). Approval treats it as financial; its risk, and so the grant ceilings that
  reach it, stay.
- `confirmation`: `required` for destructive and financial risk, and for any operation that adds the gate
  (gift-card writes). Both agent lanes pass one gate at the admin boundary
  (`agent-access/confirm-gate.ts`): MCP settles it with the owner's dashboard approval, direct REST with
  the `Scalius-Approval` header naming the approval its owner gave at the `approvalUrl` of a 428
  `confirmation_required`. A REST approval binds the exact request (query string, Content-Type and body
  bytes), so the retry must repeat them byte for byte.
- `grantScope`: `customer_conversations` (the inbox) or `review_moderation`. No preset grant reaches them;
  a Custom grant that selected their permissions does (`agent-access/grant-scopes.ts`).

## Bulk runs

The bulk operations (`routes/admin/resources-bulk.ts`) change up to 5,000 items by ids or a list filter.
`dryRun: true` plans every item (before and after of the first 50, totals) and writes nothing. A run is
one `bulk_runs` row: 250 items or fewer finish in the request (200), more answer 202 with the run and
finish right after the response and on the minute cron; `bulk_runs.get` reads it. Each chunk of 90
commits its writes with the run's cursor, so a repeat never applies a chunk twice. Prices update field by
field, without moving `aggregateRevision`. A failed run goes on after its last chunk when its request is
sent again with `continueRunId`.

## Changing a stable operation

Add a field, a value or an optional input and accept it in `stable-operations.snapshot.json`: the gate
test beside it, in a checkout with the tests, rewrites it with `-u` after the path (before the path, the
whole suite runs). Promoting a beta operation is additive.

Anything else (remove, rename, retype, narrow, require, demote) is a new operation beside the old one.
Until 2.0.0 a deliberate break may instead add an entry to `stable-operations.breaks.json`, one per line
the gate refuses, whose `reason` says what an app author must do
([how it is enforced](../../../../../packages/plugin-sdk/docs/promise.md)).
