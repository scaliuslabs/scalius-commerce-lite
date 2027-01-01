# Architecture

How Scalius Commerce is built: the two Workers, the core domains with their import rules, configuration, and the order lifecycle. Code and the checks named here are the authority.

Related: [HOSTING.md](./HOSTING.md) (capacity, limits, background work), [DATABASE-PORTABILITY.md](./DATABASE-PORTABILITY.md) (providers), [STOREFRONT-PERFORMANCE.md](./STOREFRONT-PERFORMANCE.md) (render path), [cache-deps README](../packages/core/src/cache-deps/README.md) (public caching), [storefront-theme.md](../packages/shared/src/storefront-theme.md) (themes), [plugin SDK](../packages/plugin-sdk/README.md) (apps).

## Design choices, and why

Each choice holds while its reason holds. Challenge it with a measurement.

| Choice | Reason |
| --- | --- |
| A store is one database, one R2 bucket, two rate limiters and one Durable Object; no KV, no queue | Fewer things to create, pay for and keep in step. Background work is a database row, so it commits with what caused it. |
| Checkout writes only authority rows; projections that must be current are trigger-kept in the same commit; late work runs in drains | D1 bills a written row at 1,000 times a read one. |
| No write serializes on one global row | A store that moves to PostgreSQL must get faster, not contend. |
| Core features use the primitives apps get (objects, functions, storefront blocks, events) | It keeps the primitives honest and the core small. |
| The database is the authority; the Cache API is speed only | Caches are dependency-validated, never trusted. |
| No backward compatibility before 2.0.0 | The theme and app contract is provisional until then too: a break is recorded in a ledger and named in the release notes. |

## System overview

```text
 Browser (dashboard)               Browser (buyer)
        │                                 │
        │                    ┌────────────▼────────────┐
        │                    │ Storefront Worker       │
        │                    │ (Astro SSR)             │
        │                    └────────────┬────────────┘
        │                                 │ service binding BACKEND_API
┌───────▼─────────────────────────────────▼─────────────┐
│ API Worker (Hono)                                      │
│  - dashboard SPA (ASSETS) and Better Auth              │
│  - HTTP routes, loaded lazily per route family         │
│  - background work after the response (waitUntil)      │
│  - cron every minute: drains and maintenance           │
└────────────────────────────┬───────────────────────────┘
                             │
┌────────────────────────────▼───────────────────────────┐
│ @scalius/core: domains (acyclic graph) and shared areas│
└────────────────────────────┬───────────────────────────┘
                             │
┌────────────────────────────▼───────────────────────────┐
│ @scalius/database: Drizzle schema, D1 / TursoDB / PG   │
└────────────────────────────────────────────────────────┘
```

- On the dashboard host the API Worker serves the SPA shell, Better Auth (`<base>/api/auth/*`) and the API (`<base>/api/v1/*`): `apps/api/src/dashboard/surface.ts`.
- API responses use the envelope `{ success: true, data: T }`; each app unwraps it once.
- `apps/api/src/runtime/route-table.ts` is the one mount table of `/api/v1`: every router mount and path-scoped middleware, in order, each tagged with its lazy route group. A request loads only its group's app (`runtime/<group>-app.ts`). The full contract app (`apps/api/src/app.ts`) applies every step with the same builder, so both run the same middleware on the same paths.
- Background work is a durable row first. The request that commits the row starts the work after the response (`apps/api/src/background/`); the cron (`runScheduledMaintenance`, every minute) retries and finishes what is due and runs the maintenance jobs. Work, retries, terminal states and job frequency: [HOSTING.md](./HOSTING.md#background-work).

### Realtime hub

The dashboard is live through one SQLite-backed Durable Object per store, `RealtimeHub` (`apps/api/src/realtime/hub.ts`): WebSockets on Workers need one. It runs at small capacity too. It keeps no business state: producers send ids, kinds, states and revisions after a commit, sockets hibernate, and the database stays the authority.

## Layer rules

Dependencies flow downward only.

| Layer | May import | Never imports |
|-------|-----------|---------------|
| Dashboard (`apps/admin-v2/src`) | `@scalius/shared`, `@scalius/api-client`, `@scalius/core/modules/<domain>/browser`, `@scalius/core/auth/rbac/*` | A domain `index`, any other core path, database provider clients |
| API routes (`apps/api/src/routes/`) | `@scalius/core` through its exports map, `@scalius/database`, `@scalius/shared` | A path outside the exports map. Nothing imports routes. |
| Core domains (`packages/core/src/modules/<domain>/`) | Own files, other domains' entries, core's shared areas, `@scalius/database`, `@scalius/shared` | Routes, apps, a file inside another domain, a domain that imports them back |
| Schema (`@scalius/database/schema`) | `drizzle-orm` | Services or routes |
| Shared (`@scalius/shared`) | No workspace package | |
| Storefront (`apps/storefront`) | `@scalius/shared`, `@scalius/api-client` | `@scalius/core`, `@scalius/database` |

Worker bindings, database clients, credentials, in-flight I/O and store data are request-scoped: the API Worker creates them per request and never keeps them in module variables. Implicit request context uses `AsyncLocalStorage` only (`git grep "new AsyncLocalStorage"` lists the few uses).

## Core domains

Each directory under `packages/core/src/modules/` is one domain with at most two public entries:

- `index.ts` is the server API.
- `browser.ts` exists only when other code needs the domain's pure types and policies without its server graph. It is closed: every file it reaches is exported by a browser entry, and it imports only `zod`, `@scalius/shared/*` and other browser files.

Other code reaches a domain only through these entries: `../<domain>` or `../<domain>/browser` inside core, `@scalius/core/modules/<domain>` (and `/browser`) outside it. Core's shared areas are not domains: `settings-store`, `cache-deps`, `errors`, `auth`, `integrations`, `search`, `utils` and `testing`.

Most domains are what their name says. Those that are easy to mix up:

| Domain | Owns |
|--------|------|
| `products` | The product model and its rules: eligibility, buyer pricing, option model, catalogue projections |
| `product-admin` | The dashboard product editor, under one aggregate revision |
| `catalog` | Buyer reads: listings, facets, product page, collections, site search, feeds, sitemaps, recommendations |
| `storefront` | Homepage and layout reads |
| `order-kernel` | What every order writer shares: state machine, shipment claim lease, payment-session and refund-attempt locks, app facts |
| `orders` | The order record: lists, manual orders, edits, status, holds, returns, invoices, receipts, payment recovery |
| `checkout` | Cart validation, checkout authority, pricing, idempotent attempts, the single commit, abandoned checkouts |
| `delivery` | Couriers, shipments, tracking, delivery zones and places |
| `fulfilment` | Actions that hand units over (the fulfilment ledger) and automatic fulfilment |
| `fraud-checker` | The manual courier-history lookup by phone. It advises and never blocks |
| `markets` | Markets, their countries and URL presences, the store pricing currency, the price increment, an order's market |
| `price-lists` | Price lists, market pricing at read time and the checkout pricing scope |
| `settings`, `platform` | Shared settings documents and services; the `platform` document (origins, CORS, identity handoff) |
| `media`, `media-references` | The Files library; stored-file key and URL projection and the guard against deleting a referenced file |
| `app-files`, `buyer-uploads` | Files apps make or fetch, kept privately and handed out by id; files people hand to an app (a buyer at checkout, staff in an admin form, a proven person on an app's page), all kept by one function (`store.ts`) |
| `objects`, `plugins` | Typed app and merchant records; installed apps' state and lifecycle |
| `payouts` | Money an app sends to a payee through a payout provider |

### How the boundaries are enforced

- **Exports map.** `apps/api` and `apps/admin-v2` resolve `@scalius/core` through `packages/core/package.json` with no `tsconfig` alias, so `@scalius/core/modules/<domain>/<file>` does not compile.
- **Source policies** (`scripts/check-source-policies.mjs`, run by `pnpm lint` and the API build) forbid deep `@scalius/core/modules` paths, dashboard imports of non-browser entries, mutable module variables, and `drizzle-orm/d1` or `D1Database` in core.
- **Core boundaries** (`scripts/core-boundaries.mjs`, run by the source policies): the exports map matches the directories, cross-domain imports go through an entry, browser entries are closed, and no import cycle spans two units (a domain, or a shared-area file or directory).
- **Graph ratchet.** The directed domain edges (type imports included) must equal `scripts/core-domain-graph.allow.json`, whose `cycles` list is empty. A new edge needs a reviewed diff there and must not close a cycle; a removed edge must leave it. `node scripts/core-boundaries.mjs --write-allowlist` regenerates it.
- **The admin build** scans every emitted JavaScript file for database-provider markers and circular static chunk imports.

### The dependency graph

Rules that keep it acyclic:

- **Leaf domains import no domain.** Put a fact in a leaf when several domains act on it and none should own the others.
- **`settings` imports only `media-references`.** The document store is infrastructure (`@scalius/core/settings-store`). A domain declares the documents it owns.
- **`markets` imports only `settings` and `translations`.** A domain that prices reads the store currency and the price increment from `markets` (`readStoreCurrency()`, `storePriceIncrementSql()`); the code-only money helpers stay in `settings`.
- **`plugins` imports only `events`, `objects` and `app-files`.**
- **Orchestrators sit on top.** `checkout`, `fulfilment`, `storefront`, `agent-storefront` and `store-transfer` compose lower domains, and nothing below them imports them. Work that needs two peers goes into the orchestrator or the API route that calls both.
- **The model sits below its editor.** `products` is below `inventory`; `product-admin` is above both.
- **`orders` sits above `payments`, `delivery` and `notifications`.** These share `order-kernel` instead of importing `orders`.

### Seams in the API

- An operation's policy sits in its route: `createRoute` (`apps/api/src/openapi/route.ts`) takes the staff `permission`, the `agent` deviations and the "Use when" line beside the path and schemas ([operation registry](../apps/api/src/openapi/operation-registry/README.md)). `pnpm generate:sdk` writes the contract, the agent manifest and the permission table from them. A dashboard route without a permission answers 404.
- Order routes are one router per flow. Each `index.ts` mounts them in the published OpenAPI path order, so reordering changes the published contract.
- `apps/api/src/routes/shared/order-line-extras.ts` composes each line's review, download, licence-key, gift-card and warranty facts at the API layer, because `warranty` sits above `orders`.
- `apps/api/src/background/auto-fulfil.ts` runs after the response of a write that settles payment and never throws. The scheduled `auto_fulfil_sweep` is the backstop.

## Provider ports

`@scalius/shared/plugins/providers` defines one port per provider kind (`PROVIDER_KINDS`). Built-in adapters (Stripe) and app providers implement the same port. The built-in email senders (`packages/core/src/integrations/email/`) are plain functions of their own keys and one finished message: they read no database and no setting, `sendEmail` finishes the message, and each loads with its first one. A merchant makes two choices, who sends the store's own email and who its marketing; the store's own may be left to the sender the deployment brings (`env.EMAIL`), which also takes sign-in codes and password links when the chosen one surely cannot send. Core resolves a provider by id and never asks which kind it got. A built-in id never contains a colon; an app's is `<plugin id>:<provider id>`.

- The API builds each request's app providers from `plugin_registrations` rows of kind `provider` (`apps/api/src/plugins/providers/`). Payment and courier providers join their registries (`payments/gateways/registry.ts`, `delivery/couriers/registry.ts`); the others reach core through the `AppProviders` lookup (`packages/core/src/integrations/provider-port.ts`).
- Core asks for an app provider only when the saved choice names one, so a store on built-in providers reads no plugin table. Without a lookup an app choice fails closed.
- Ports change only additively within a plugin API version.

## Runtime configuration boundary

Wrangler configs declare resource bindings only and carry no `vars` (except `LOCAL_MAILPIT_URL` in `apps/api/wrangler.local.jsonc`). `pnpm check:env` enforces it, requires `CF_VERSION_METADATA`, keeps the entrypoints uncached and checks each Worker's `Env` declaration.

| Binding | Worker |
| --- | --- |
| `DB`, R2 `BUCKET`, `EMAIL`, `RL_STRICT`, Durable Object `REALTIME_HUB` | API |
| `BACKEND_API` (the API service) | Storefront |
| `RL_STANDARD`, `ASSETS`, `CF_VERSION_METADATA` | both |
| `AGENT_METRICS` / `RUM`, optional Analytics Engine datasets | API / storefront |
| `LOADER`, the Worker Loader (live installs), only in the configs a deploy generates | both |

No KV, no queue and no Cloudflare Images binding: transformations are billed per unique image, so the dashboard browser and the CLI encode WebP renditions ([images](./STOREFRONT-PERFORMANCE.md#images)).

- **Secrets.** `SCALIUS_SECRET` on both Workers and `CREDENTIAL_ENCRYPTION_KEY` on the API Worker. Every other key is HKDF-derived from `SCALIUS_SECRET`, at Worker entry or where it is used (`packages/shared/src/runtime-secrets.ts`).
- **Public origins** are the `platform` settings document. The API Worker resolves it once per invocation (`runtime/runtime-env.ts`) into a request-scoped env, so consumers read fields such as `env.STOREFRONT_URL`. The storefront Worker reads the origins from the layout payload every page fetches (`applyPlatformOrigins`); its own URL falls back to the request origin. `GET /api/v1/platform` serves them publicly.
- **Capacity.** Every limit is derived in `packages/shared/src/capacity.ts` and read through `storeLimits()`; code never branches on a capacity or host name.
- **Unattended installs** use opt-in contracts: [AUTOMATED-DEPLOYMENTS.md](./AUTOMATED-DEPLOYMENTS.md).

### Build outputs and secrets

No build inlines a local value. Secrets reach a Worker only through its `env` at request time. `.dev.vars` and `.env*` serve `wrangler dev` and `astro dev`, never a bundle.

- Storefront: Astro inlines every non-`PUBLIC_` variable it can see wherever server code reads `import.meta.env.NAME`, and a bare `import.meta.env`, even in a comment, inlines every variable the module's text names. The Cloudflare adapter and Vite plugin also bring `.dev.vars` into the build. `apps/storefront/integrations/build-env-isolation.mjs` keeps only the built-in keys and drops env files from the bundle.
- Dashboard: `envDir: false`. API: `wrangler deploy` inlines no env. Storefront and dashboard code never read `process.env`.
- `pnpm check:dist-secrets` scans every `dist/` file for env files, extra `import.meta.env` keys and secret names bound to string literals; it reports names only. `pnpm check:build-canaries` builds each app with canary secrets and fails if one reaches `dist/`. Every deploy runs both before any upload.

## Database provider boundary

D1 is the default. TursoDB and PostgreSQL are the external options. Provider selection, transport, capability fallbacks, atomic writes and conflict retry stay inside `@scalius/database` and core, so routes and domain services have no provider branches. Provisioning, migrations and rollback belong to the deploy scripts, never to Worker request paths. See [DATABASE-PORTABILITY.md](./DATABASE-PORTABILITY.md) and [packages/database/README.md](../packages/database/README.md).

## Public caching

Public API and storefront caches use dependency validation (DVC): SQL triggers advance dependency keys in the same transaction as each write, a cached entry carries a proof of its dependencies, and a read serves it only while the proof holds. While the database does not answer, a public page or read is served as last checked, for at most ten minutes, marked `STALE`. Every key carries the Worker version. There are no purges, KV mirrors or warm lists. See the [cache-deps README](../packages/core/src/cache-deps/README.md).

## Order lifecycle

### Entry points

```text
STOREFRONT CHECKOUT (checkout)       DASHBOARD (orders)
POST /storefront/agent-contexts/     POST /admin/orders
  {id}/checkout/submit
 1. One read batch: idempotency      One manual-order workflow with its
    row, checkout authority,         own idempotency authority
    customer and SKU rows            (orders/admin/create-attempts.ts)
 2. Price, quote fingerprint,
    policy (in memory)
 3. One guarded write batch:
    authority guard, attempt, SKU
    holds (ledger v2 + stockVersion),
    order, items, receipt, outboxes
 4. Post-commit side effects
```

There is one checkout authority: the server-owned storefront context. A buyer agent drives its context with its grant; the storefront drives a browser's with a token kept in an HttpOnly cookie. The browser's cart checks store nothing. A quote first puts the cart, delivery selection, codes and presence in the context (`storefront.context.sync`) and prices that revision. Submit places the context's cart at the reviewed quote's revision and fingerprint (`packages/shared/src/storefront-context-checkout.ts`; handlers in `apps/api/src/routes/storefront-orders/`). The no-JavaScript cash checkout (`/checkout/quick`) runs the same steps on the server.

Every storefront and agent checkout commits through `commitStorefrontOrderPayload` (`checkout/commit.ts`) as one `safeBatch()` of guarded statements. The batch also holds the context at the reviewed revision and empties its cart. Order items exist when the response is sent. The commit asserts the checkout fence it priced against (`checkout_fences`: one revision per product, settings document, shipping, tax and markets). If one of them moved, the commit rolls back and the buyer reviews again. A committed order still replays from its idempotency row.

Stock holds live only on `product_variants` (`reserved_stock`, `stock_version`), with one ledger-v2 movement per change. A new order starts with `inventory_action = reserved` when any line is tracked.

Post-commit work runs through `waitUntil()` and never fails a committed checkout. It sends the committed notification rows, dispatches Meta events, runs automatic fulfilment for a paid order, runs app risk checks and records marketing consent.

### Statuses and where they come from

The state machine is `packages/shared/src/order-state.ts`. An order has three dimensions: order status, payment status and fulfilment status.

Every state machine has one shape, `defineMachine` in `packages/shared/src/machine.ts`. A writer moves a record with an update that names the move's source states, so a request that read an older state changes nothing. A refused move answers with the state the record is in and the moves open from it (`StateConflictError`). `packages/core/src/state-machines.ts` lists every stored `status` and `state` column; a new one must be entered there.

| From | Next order status |
|------|-------------------|
| `incomplete` | `pending`, `cancelled` |
| `pending` | `processing`, `confirmed`, `cancelled` |
| `processing` | `confirmed`, `cancelled` |
| `confirmed` | `shipped`, `delivered`, `returned`, `cancelled` |
| `shipped` | `confirmed`, `delivered`, `returned`, `cancelled` |
| `delivered` | `completed`, `returned`, `refunded` |
| `completed` | `returned`, `refunded` |
| `returned` | `refunded`; `delivered`, as below |
| `cancelled`, `refunded` | `delivered`, only when staff say that the buyer has its parcel after all |

`shipped` to `confirmed` rebuilds a courier handoff. `confirmed` to `delivered` serves an order with nothing to ship.

The machine lists every legal move. Who may make a move is narrower:

- **The generic status editor** (`updateOrderStatus`; dashboard and agents; `orders/status/policy.ts`) makes only moves without side effects: `incomplete` to `pending`, `pending` or `processing` to `confirmed`, `delivered` to `completed`, and cancellation.
- **Shipped, delivered and returned are fulfilment facts.** They come only from `fulfilment` actions (Mark as sent, Book courier, cash collected, Mark delivered, a parcel taken back) or a return. Each records what moved and moves the stock through `applyOrderStatusChange` (`orders/status/lifecycle.ts`).
- **Refunded** comes from the refund workflow in `payments`.
- **Delivered and completed need settled money.** A COD order needs its cash collection recorded.
- **Cancel** is refused while any unit is handed over. The generic cancel works only for an order with no payment taken or in flight, or one paid only by gift cards (cancelling returns the balance). A paid order must be refunded first.
- **An open app hold** (`order_holds`) limits the generic editor to cancel.
- **Order locks** block every status change while a shipment claim, a refund attempt or a hosted-payment session setup is active (`order-kernel`).

Order lines have a fulfilment type (`ship`, `pickup`, `digital`, `gift_card`, `service`). The fulfilment ledger (`order_fulfillments`, `order_fulfillment_lines`) adds no order status. `order_items.fulfilled_quantity` is a trigger projection of the ledger: never write it.

| Move to | Inventory (`inventory/inventory-transitions.ts`) | Notification type |
|---------|-----------|-------------|
| `pending` | None. The checkout commit reserved the stock. | `order_created` |
| `processing`, `confirmed` | None. Stock stays reserved. | `order_processing`, `order_confirmed` |
| `shipped` | Reserved stock is deducted. | `order_shipped` |
| `delivered` | Reserved stock is deducted if not yet deducted. | `order_delivered` |
| `completed` | None. | `order_completed` |
| `cancelled`, `refunded` | Reserved stock is released. Deducted stock is restored. | `order_cancelled`, `order_refunded` |
| `returned` | Nothing by itself: the return that brings the units back restocks the good ones and writes off damaged ones. | `order_returned` |

`orders.inventory_action` records the result: `none`, `reserved`, `deducted` or `restored`. A move to `incomplete`, `pending`, `processing` or `confirmed` re-reserves an order whose action is `restored`. This repairs data only.

### How a status change commits

1. The move is validated and applied as a compare-and-swap on `orders.version` and status, so an admin change, a webhook and a payment cannot all win.
2. The stock moves last in the same `safeBatch()`: the SKU counters by so much, a guard that they allow it, and one `inventory_movements` row each under a deterministic id, so a repeat moves nothing twice (`inventory/stock-moves.ts`). If the stock refuses, nothing is written; a delivery webhook marks the shipment for reconciliation instead.
3. A `notification_outbox` row is recorded and sent after the response.

### Notifications and courier webhooks

- **Notifications.** The outbox row carries no contact. The sender claims it, reads the channel rules, fences each recipient with a `notification_delivery_receipts` row and calls the provider; the cron retries a failure. However late it goes, a message is judged by the order as it is then (`ORDER_MESSAGE_OVERTAKEN_BY`), and an order's messages go in the order they happened.
- **Courier webhooks.** `POST /api/v1/webhooks/couriers/{provider}` has the app verify the callback, claims a `webhook_events` row, saves the shipment status, and has the order, its ledger and its stock follow it through `followParcel()` (`fulfilment/parcel-cancel.ts`). A refused transition is skipped, and an admin change wins a race. The shipment-to-order status map is `delivery/tracking.ts`.

## Money

Money is stored and computed as integer minor units of the order or store currency (`*_minor` columns, `packages/shared/src/money.ts`). Gateways receive integer minor units plus an ISO 4217 code across the payment port.

### Money on the wire

- **The stable app API, webhooks, functions and ports** carry one format: integer minor units in `*Minor` fields with the ISO 4217 code in a `currency` field on the same object or the resource that holds it (`{ currency: "BDT", totalMinor: 125000 }`). Inputs take minor units only, in the resource's currency, so a high-denomination currency (VND, IDR) is never capped by a major-unit limit. No stable operation carries a decimal amount. A money value of a custom field or object field, whose key the merchant or app names, is self-describing: `{ amountMinor, currency }` in the store currency, everywhere apps, functions and operations read it; its validation bounds are integer minor units.
- **The storefront protocol** (what app components, skins and islands get) carries `StorefrontMoney`: `{ amountMinor, currency, formatted }`, the wire money plus the store's text for it on the page. The SDK's `formatMoney(context, money)` takes the same shape.
- **The dashboard's own routes** (beta and internal tiers) and the storefront's price reads may carry decimal major units, converted exactly once at that edge with `toMinor` / `fromMinor`.
- **One ceiling**: every amount is at most `MAX_MINOR_AMOUNT` (9,000,000,000,000 minor units, `@scalius/shared/money`) in any currency: 90 billion taka, 9 trillion dong. Every stable `*Minor` input states it as its `maximum`; a major-unit input above it is refused when converted (`amount_too_large`, with the currency's `maxMajorAmount`). Order totals of 99 lines at the ceiling stay safe integers.

## Payment pipeline

```text
provider webhook / hosted return / buyer reconcile
        ↓
claimAndApplyPaymentEvent (apps/api/src/routes/payment/payment-events.ts)
 1. The gateway adapter verifies the callback (or queries the provider
    on a buyer reconcile).
 2. One webhook_events row is claimed before any side effect. It keeps
    the verified event (payload) for retries.
        ↓
After the response (apps/api/src/background/payment-events.ts;
the cron's payment_event_drain retries with backoff, 6 attempts)
 processPaymentConfirmed() / processPaymentFailed()
  - refuses a deleted, fully paid, refunded, cancelled or returned order
  - validates the order and payment transitions
  - one safeBatch(): order CAS (status, paid amounts, payment status,
    version), order_payments row, payment plan, Meta purchase outbox claim
```

Stock was reserved at checkout, so payment confirmation writes no inventory statements.

| Guard | Where | Mechanism |
|-------|-------|-----------|
| Webhook claim | `webhook_events` | Claim before side effect. A failed apply is `retrying` until the sixth attempt, then `failed` (a dead-letter issue on the order page). Stale `processing` claims are reclaimed after a 5-minute lease. |
| Payment record | `order_payments` | Unique index on `(payment_method, provider_ref)` where `provider_ref` is not null |
| Status guard | `getUnpayableOrderReason()` | Refuses an order that cannot take a payment |
| Version CAS | `orders.version` | The batch fails if the order changed |

Gateway port rules: [payments README](../packages/core/src/modules/payments/README.md).

## Settings documents

A settings document is one `settings` row (`category` is the document key, `revision` the CAS counter). A domain declares each with `defineSettingsDocument()` (`packages/core/src/settings-store/index.ts`), the only code that reads or writes document rows. A stored value that does not parse reads as its own default, stays in the row until it is saved again, and costs no other field. Secret fields hold `enc:` ciphertext under `CREDENTIAL_ENCRYPTION_KEY`. The `platform` and `security` documents also have a 60-second Cache API mirror per data center. What a host fixes in `SCALIUS_SETTINGS` ([HOSTING.md](./HOSTING.md#settings-the-host-fixes)) wins over the row in every read and is never written into it.

Fraud-checker provider rows and `notification_provider_health` markers share the table but are not documents. The storefront theme lives in `theme_settings` and `theme_settings_drafts`.

## List pagination

Lists that can grow large use keyset (cursor) paging: the admin orders, products and customers lists and the public product listing ([limits](./HOSTING.md#large-lists)). Code: `packages/shared/src/pagination.ts` (cursors) and `packages/core/src/utils/keyset.ts` (SQL). The stable app API pages every list one way: `cursor` and `limit` in, `{ <plural>, nextCursor }` out, `nextCursor` null on the last page.

## Toolchain

- The root `typescript` stays on 6.x for the tools that use the compiler API (typescript-eslint, `openapi-ts`); the root `typescript7` alias is the compiler for every package `typecheck`. Astro's content mapper turns `.astro` files into TypeScript for it.
- Generated files keep our side on merge (`merge=scalius-generated` in `.gitattributes`): run `pnpm regen` after a merge or rebase and commit the result.

## How to extend

**A feature in an existing domain.** Put the code in the owning domain and export what others may call from `index.ts`, pure types and policies from `browser.ts`. Add routes in the owning route file, each with its `permission`, `agent` and `when`, and run `pnpm generate:sdk`. When one domain imports another for the first time, prefer moving the code; else run `node scripts/core-boundaries.mjs --write-allowlist` and justify the edge in review.

**A domain.** Create `packages/core/src/modules/<domain>/index.ts`, add `./modules/<domain>` (and `/browser`) to the `packages/core/package.json` exports, add its mounts to `apps/api/src/runtime/route-table.ts` and its routers to the matching `runtime/<group>-app.ts`, and record its edges in the allowlist.

**A built-in payment gateway.** Under `packages/core/src/modules/payments/`: implement `PaymentGateway` (`gateways/port.ts`) in `gateways/<id>.ts`; add it to `BUILT_IN_GATEWAYS` (`gateways/registry.ts`) and its id to `BUILT_IN_PAYMENT_GATEWAY_IDS` (`gateways/identity.ts`); declare its credential document in `packages/core/src/modules/settings/documents.ts` and its reader in `gateway-settings.ts`.

**Any other provider is an app.** Core has no courier and no SMS gateway of its own, and a third party builds a payment provider as an app: [Providers](../packages/plugin-sdk/docs/providers.md). A regional one belongs in that country's pack. What a courier needs from the platform goes into the courier port (`packages/shared/src/plugins/providers/courier.ts`), never into a core adapter. The notification channels (`email`, `sms`, `whatsapp`, `push`) are fixed in the `notifications` domain.
