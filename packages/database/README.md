# @scalius/database

The Drizzle schema, the request-safe client and the migration tools for Cloudflare D1, TursoDB and PostgreSQL. This page is for contributors who change the schema or provider support. Choosing a provider, moving a store between them, text search and upgrading an external database are in [DATABASE-PORTABILITY.md](../../docs/DATABASE-PORTABILITY.md).

Import by subpath only (`exports` in `package.json`): `schema`, `client` (`getDb`, `safeBatch`, `buildBatchGuard`, chunk helpers), `types` (`Database`) and so on. The package has no root export, and a source policy rejects a root import.

## Client and providers

`getDb(env)` builds a new client for the current request or Worker event and never stores the binding in module state. All providers return one `Database` type. `resolveDatabaseConfiguration()` (`src/provider.ts`) picks the provider and fails closed on an unknown name, mixed credentials or an incomplete set ([the rules](../../docs/DATABASE-PORTABILITY.md#runtime-contract)).

| Provider | Transport |
|----------|-----------|
| D1 | `drizzle-orm/d1` over `env.DB`. Each request uses one `first-primary` session: the first read observes the primary and later reads may use a replica. |
| TursoDB | Fetch-only `@tursodatabase/serverless`. A `turso://` URL selects concurrent atomic batches; `libsql://` and `https://` keep immediate transactions. |
| PostgreSQL | A `*.neon.tech` URL uses Neon's one-shot HTTP transport. Other URLs and `HYPERDRIVE` use native `pg`; each operation owns and closes its client. A host may hand over its own (`env.POSTGRES_CONNECTION`). All three are one interface, `src/postgres-connection.ts`. |

Raw `db.all(sql)` and `db.get(sql)` return named objects on every provider, also inside `safeBatch()`. Mapped builders and `db.values(sql)` keep positional rows.

- `safeBatch(db, statements)` runs the statements as one atomic batch on every provider.
- `buildBatchGuard(db, condition, MARKER)` adds a guard statement: the batch fails with `MARKER` (an uppercase identifier) when the condition is false. `isBatchGuardError(error, MARKER)` recognizes it.
- Every database failure leaves its adapter as a `DatabaseError` (`src/errors.ts`): ask `isDatabaseError(error, kind, constraints?)`, never the message text. SQLite engines name a unique failure by its columns (`brands.slug`), PostgreSQL by its index (`brands_slug_unique`): list both.
- D1 allows 100 bound parameters per statement. Use `chunkForD1()` for id lists (90 at a time) and `chunkRowsForD1()` for multi-row inserts.

## Conventions

- **Timestamps** are `integer(..., { mode: "timestamp" })` columns holding Unix epoch seconds, by default `UNIX_NOW`. Soft delete uses a nullable `deleted_at`. Orders use `archived_at` and are never hard-deleted.
- **Money** is an integer `*_minor` column. Rates are basis points (`discount_bps`, `rate_bps`).
- **Concurrency**: a `revision`, `version`, `aggregate_revision` or `stock_version` column is a compare-and-swap counter. Writers read it and update `WHERE` it still matches.
- **Entity ids** are text primary keys, `<prefix>_<nanoid>` for most tables (`prod_`, `var_` for SKUs, `cust_`). Better Auth's tables use its own ids. An article is a `pages` row with `content_type = 'article'` and an `article_` id. An order's id is 16 Crockford base32 characters (`generateOrderId()`).
- **Order numbers** start at 1001 and are allocated in the order INSERT (`nextOrderNumberSql(db)`): `MAX + 1` on SQLite, a sequence behind `next_order_number()` on PostgreSQL, where a rollback may leave a gap.
- **JSON columns** are `text()` columns, some with a `json_valid` check. The owning domain validates their shape.
- **Enums** are `const` objects in `src/schema/enums.ts`. `orders.payment_method` and `delivery_providers.type` are plain text because they can also hold an app provider id (`<plugin id>:<provider id>`).

## Schema map

`src/schema/` is the source of truth, one file per area. Each domain README lists the tables its domain owns. Tables with rules of their own:

- `settings` holds typed settings documents: `category` is the document key, `key` is `'document'`, `value` is JSON and `revision` the compare-and-swap counter ([Settings documents](../../docs/ARCHITECTURE.md#settings-documents)). Fraud-checker provider rows and `notification_provider_health` markers also live here.
- `theme_settings` holds the published theme (the JSON document is in its `colors` column), `theme_settings_drafts` the one shared draft, `theme_settings_versions` the immutable publish snapshots, `theme_preview_sessions` the hashed preview tokens.
- `checkout_fences` holds one monotonic revision per scope a checkout can price against: `product:<id>`, `settings:<document>`, `shipping`, `tax` and `markets`. Triggers advance only the changed row's scope. A checkout reads its scopes with its facts, and its commit batch refuses when their sum moved. A scope that never changed has no row.
- `order_holds` holds one row per order and app.
- The analytics projection (`src/analytics-rollup.ts`) is in the [analytics README](../core/src/modules/analytics/README.md#boundedness).

## Database-enforced invariants

Do not work around these in code.

| Area | Rule |
|------|------|
| SKU identity | SKU and barcode are unique on `lower(trim(...))` across all products. Active option identity is unique per product. A product has at most one live default SKU and at most one primary image. |
| Categories | Write only `parent_id`. Triggers keep `depth` (0-3), `path` and `category_closure` exact and refuse cycles, trashed parents and a fifth level. |
| Orders | `channel` never changes after insert. `order_payments` is unique on `(payment_method, provider_ref)`. Money chain and settlement columns: the [orders](../core/src/modules/orders/README.md#order-money) and [payments](../core/src/modules/payments/README.md#storage) READMEs. |
| Markets | One backup market, which cannot be deleted or lose its flag; only it has `price_increment_minor` and holds the root presence (`''`). A country belongs to one market. A subfolder is `<locale>-<country>`. |
| Shipping zones | A region and a Bangladesh place belong to at most one zone. A live delivery rate has a zone (`SHIPPING_RATE_ZONE_REQUIRED`); only local pickup is store-wide. |
| Fulfilment | `order_items.fulfilled_quantity` is a trigger projection of active `order_fulfillment_lines`. A fulfilment only moves active to voided; only a voided one's lines may be deleted, when an edit takes their order line off. |
| Inventory | Each `inventory_movements` row is unique per `(variant_id, stock_version_after)`, and triggers maintain `inventory_levels.on_hand`. In-transit transfer units are out of both levels and out of the SKU's stock, so the levels always sum to the SKU's `stock`. |
| Purchasing | Purchase-order lines lock once the order is placed, and received quantities only move up. Transfer lines are fixed once shipped. |
| Trigger projections | `product_review_stats`, `gift_cards.balance_minor`, `order_item_warranties`, `customer_order_stats` and `object_totals` are never written by code. |
| Immutable rows | Discount allocations and redemptions (triggers also enforce their limits; an edit records what it takes off in `order_discount_reductions`), issued invoices, invoice commands, return and purchase receipt lines, transfer movements, `inventory_commands`, warranty revisions. |
| Content | A page's or article's slug is unique per content type, trash included: `/foo` and `/blog/foo` coexist. A localized page handle never equals a source slug of its own content type (`LOCALIZED_SLUG_TAKEN`). |
| Listing indexes | `products_public_newest_idx`, `products_public_category_newest_idx`, `product_attribute_values_attr_value_product_idx` and the like are measured. Do not change them without `EXPLAIN QUERY PLAN` evidence on D1. |

## Generated triggers

These trigger families come from generators in `scripts/`, not from hand-written SQL. Each but the FTS5 one (D1 only) emits a SQLite and a PostgreSQL form, and a test refuses a schema that does not hold its statements verbatim. To add a cache or event trigger, copy the generated statements into the new migration and name it in the generator's map. The other generators name their migration in a constant, which their test reads.

| Family | Registry | Generator | Migration |
|---|---|---|---|
| Cache dependencies (`cdep_*`) | `packages/shared/src/cache-deps.ts` | `cache-dep-triggers.ts` | `CACHE_DEP_LATER_TABLES`, `CACHE_DEP_LATER_TRIGGERS` ([cache-deps README](../core/src/cache-deps/README.md#add-or-change-a-schema-element)) |
| Event outbox (`evt_*`): one `event_outbox` row in the same transaction, only while its topic has a matching `event_demand` row | `@scalius/shared/events` | `event-outbox-triggers.ts` | `EVENT_TRIGGER_MIGRATIONS` |
| Checkout fences | `checkout_fences` above | `checkout-fence-triggers.ts` | `0199`, which its test pins byte for byte: a changed fence needs a new migration, and the generator and test changed to match |
| Shipping address rules | `@scalius/shared/address-metadata` | `shipping-address-triggers.ts` | `0113` |
| FTS5 update guards | `SEARCH_SOURCES` in `src/search-index.ts` | `fts5-update-guards.ts` | `0219`, `0299` |

Never run a generator's `--write`: it overwrites a released migration in place.

## Migrations

`migrations/NNNN_<name>.sql` is the canonical SQLite chain (D1 and TursoDB), and `migrations/postgres/` holds a PostgreSQL sidecar of the same name for every migration from `0050` on. `0000` is the baseline and holds raw SQL Drizzle cannot express. `migrations/meta/` holds the Drizzle journal and the newest snapshot. Never edit, delete or squash a released migration: installed databases depend on it.

Migration `0050` starts the ledger `scalius_schema_migrations` (`version`, `name`, `source_sha256`, `applied_at`). Every file from there on, in both forms, ends with the same `INSERT INTO scalius_schema_migrations` row (its digest: `sourceSha256()` in `scripts/migration-index.mjs`) and contains no transaction-control statement, `PRAGMA`, `VACUUM`, `ATTACH` or `CREATE INDEX CONCURRENTLY`. The API's `/readyz` reads the whole ledger and fails closed on a missing, extra, renamed or digest-mismatched row.

### Add a migration

1. Change the schema in `src/schema/<file>.ts`.
2. Run `pnpm db:generate`. Drizzle Kit writes the SQL file, the journal entry and a snapshot, and the older snapshot is pruned.
3. Add any SQL Drizzle cannot express (triggers, partial indexes, FTS5) by hand. A file of triggers and rows alone needs no snapshot; a hand-written one that changes a table, index or view starts from `drizzle-kit generate --custom`, which writes its snapshot.
4. Add the PostgreSQL sidecar and the ledger row to both files.
5. Run `pnpm regen`: it rebuilds the list of releases the code expects (`src/schema-migrations.gen.ts`).
6. For a buyer-visible table or an event, put the generated triggers in the file ([above](#generated-triggers)).
7. Declare every table whose existing rows the file rewrites, one line each, with the basis of the estimate: `-- rewrites orders: one row per order still 'processing', bounded by the store's order count`. A rewrite is a top-level `UPDATE`, `DELETE`, `INSERT ... SELECT` (declared under the table it writes), `CREATE TABLE ... AS SELECT`, or an index on a table the file did not create. D1 applies a file all or nothing and bills every row and index entry against the store's daily write quota (100,000 at small capacity), so work that grows with the store belongs in a chunked drain instead.
8. Run `pnpm --filter @scalius/database check:migrations`.

Remote D1 has two quirks: it rejects a trigger body that embeds `SELECT CASE WHEN` (put the guard in the trigger's `WHEN` clause and keep the body to one statement), and it cuts a trigger at an uppercase `END` followed by whitespace (write `END)` inside bodies).

**Two branches took one number:** merge main (never rebase) and run `pnpm db:renumber <name>`. It moves both files, rewrites their ledger rows and every mention of the name, and takes a new snapshot.

### Apply migrations

| Target | Command |
|---------|--------|
| Local database | `pnpm db:migrate:local` |
| Remote D1 | `pnpm run deploy`, under guard (below). `node scripts/deploy.mjs --migrate-only --yes` applies the chain alone, after the same pre-flight and a recovery point but without a freeze |
| TursoDB, PostgreSQL | `pnpm --filter @scalius/database upgrade:schema`, first and under a proven write freeze: an ordinary deploy never changes an external database ([commands and flags](../../docs/DATABASE-PORTABILITY.md#release-ledger-and-schema-upgrades)) |
| An applier that does not use Wrangler | [The D1 migration plan](#the-d1-migration-plan) |

**A remote D1 deploy** (`scripts/deploy-upgrade.mjs`) reads both ledgers and the running API first (pass `--api-url`), and refuses a database whose history this tree does not contain. When migrations are pending on a store with data it sets `DATABASE_MIGRATION_FREEZE`, waits until the API is seen refusing requests for a minute, records a Time Travel bookmark in a receipt under `~/.scalius/deploy-receipts/<database>/`, migrates, deploys, verifies the API and releases the freeze. If it fails after the schema changed, the store stays frozen and the message names the way out:

- deploy again, which finishes it (`--resume-frozen` when the receipt is on another machine);
- or `node scripts/deploy.mjs --rollback --api-url <origin> --yes`, which restores the database to the bookmark, rolls the API back and lifts the freeze. A restore loses every write after the bookmark (none while the store stayed frozen) and cannot undo what providers already did (captured payments, sent messages).

`node scripts/deploy.mjs --check-upgrade --api-url <origin>` runs only the read-only pre-flight. `packages/database/scripts/compare-d1-schema.ts` compares a live schema with the chain.

An empty TursoDB target gets the current schema, seed rows and ledger in one transaction: the chain itself does not run on the Turso engine.

### The D1 migration plan

`pnpm --filter @scalius/database migration-plan` prints the plan as JSON (`--out <file>` writes it): contract `scalius-d1-migration-plan/v1`, each file with its statements, its `d1_migrations` ledger insert and its release-ledger row. The `d1_migrations` DDL and inserts are byte-identical to Wrangler's, so a later `wrangler d1 migrations apply` finds nothing to apply. An external applier follows these rules:

1. Run `ledgerDdl`, then read the applied names with `ledgerListSql`. The names must be an exact ordered prefix of the plan, or the database has diverged and the deploy stops.
2. For each pending file, in order, run its `statements` and then its `ledgerInsert`, preferably as one D1 batch. Never re-split a statement on `;` (trigger bodies contain semicolons).
3. Never reorder, skip or edit a statement.

## Moving data

`pnpm store:move` moves a store from D1 to PostgreSQL ([how](../../docs/DATABASE-PORTABILITY.md#move-a-store-from-d1-to-postgresql)). `scripts/store-move.ts` is the engine: it knows a store only through `StoreHost`, so another host implements that interface; `scripts/store-move-cloudflare.ts` is the host behind Wrangler and the command. The TursoDB scripts (`export:*`, `prepare:turso-upload`, `provision-upload:turso`, `upload:turso-bundle`) are for the steps by hand.

Do not use `turso db create --from-file --tursodb` for a cutover: it can report success and create an empty target. Use `prepare:turso-upload` and `provision-upload:turso`, and require exact remote fingerprints.

The portability manifest (`@scalius/database/portability`) records schema, row, chunk and whole-database digests, ignores vendor internals and derived search tables, and refuses a table without a primary key.
