# Databases, and moving a store to PostgreSQL

A store starts on Cloudflare D1, which costs almost nothing. When it outgrows D1 (10 GB, or more than about 2,000 orders a day), one command moves it to PostgreSQL. After that this page says how the API Worker selects its database, and what contributors keep in mind. [packages/database/README.md](../packages/database/README.md) owns the migration files and the `migration-plan` contract.

## Move a store from D1 to PostgreSQL

1. Create an empty PostgreSQL database, version 15 or newer, near your buyers. Any provider will do (Neon, for example).
2. Deploy this release, so that the store and this checkout are at the same schema.
3. Put the database's address into your shell. Take the direct address, not a pooler's, and the user that owns the database. Then ask what a move would do. This changes nothing:
   ```bash
   read -rs POSTGRES_DATABASE_URL && export POSTGRES_DATABASE_URL
   pnpm store:move --api-url https://api.example.com
   ```
   It says what will happen, how long the shop will be closed, what it costs, what it needs, and whether anything stands in the way.
4. At your quietest hour, run the same command with `--yes`. Leave the computer on until it ends.
5. Run the deploy it prints. It puts the API beside its new database.

`--account <id>` names the Cloudflare account when your login reaches several, `--wrangler-config <file>` a config of your own. `--json` writes every step as one line of JSON.

**What it does.** It looks at both sides while the shop sells. It closes the shop, and D1 itself then refuses every write. It copies everything, builds the indexes and the planner's statistics, reads every row back and compares all tables. It compares the orders, payments, items in stock and customers with D1's. It points the API at PostgreSQL while the shop is still closed, sees it ready, and opens the shop.

**What can go wrong.** Until the shop opens on PostgreSQL, every failure opens it on D1 as before. After that there is no way back, because D1 lacks the new orders. D1 stays closed and complete: keep it as long as you may want to look something up. One thing depends on others: a payment gateway's notice that arrives while the shop is closed is refused, and the gateway must send it again. Afterwards look at the online payments of those minutes that still wait.

### When it stops

| What you see | What to do |
|---|---|
| "The store cannot move yet" | The shop is open. Repair what the lines name and run it again. |
| "The move stopped and the shop is open on D1" | The shop is open. The last line says why. Run it again; it starts anew. |
| The computer went off, the connection broke, or "the shop is still closed" | Run the same command with `--yes`. It finds out where it was and goes on. |
| You want the shop open now | The same command with `--cancel` opens it on D1. |
| "It did not open" or "it only opens the store now" | PostgreSQL holds the store, whole. Run the same command again until it says "Moved". |
| You are not sure | `--status` says where the move stands. |

It exits with 0 when all is well, 1 when the shop is open but has not moved, and 2 when the shop is closed or a person must look. The folder `~/.scalius/store-moves/<API host>` holds the copy of the store while it moves, and the receipt afterwards: every table's rows and SHA-256, both sets of numbers, the time of each step. The address and its password are in none of it.

### How long

Nobody can order for the whole copy, and staff cannot work. Buyers go on seeing the pages that Cloudflare holds near them, with a sentence that ordering is paused and their cart is kept; any other page says only that. The command computes the time from your store's rows and size and from the speed of your line. Measured on 25 December 2026, on a busy 32-core server with PostgreSQL 15 on it, and no Cloudflare in between:

| Seconds | 100 orders, 200 products | 100,000 orders, 20,000 SKUs |
|---|---|---|
| Rows, and D1's size | 16,133; 10 MB | 1,835,350; 619 MB |
| Read the export into a file | 0.3 | 31 |
| Digest of every table | 1.3 | 34 |
| Write the rows | 5.1 | 44 |
| Indexes, search index and statistics | 1.2 | 27 |
| Read every row back and compare | 0.9 | 45 |
| **Measured, from closing to open** | **11** | **195** |
| Size on PostgreSQL | 41 MB | 1,171 MB |
| **Expected on Cloudflare, with a line of 10 MB/s** | **about 2.5 minutes** | **about 8 minutes** |

The expected time adds the minute in which running requests end, and assumptions that no real move has confirmed yet: D1 exports 10 MB a second, and a new API version serves everywhere within 20 seconds. The time grows with the store, so move before it holds gigabytes.

**What it costs.** Cloudflare counts the rows it reads, about six times each: at the prices of December 2026 less than a cent for a million rows. PostgreSQL is billed by its provider, every hour of the month, because the shop asks it something every minute: at Neon the smallest size was about $20 a month in December 2026, plus storage.

After a move, an ordinary deploy needs `--database-provider postgres --database-target-host <host>`, and a release with migrations needs `upgrade:schema` first ("Release ledger and schema upgrades").

## Provider tiers

D1 is the default and needs no provisioning. Provider differences stay in shared helpers (see "Rules for provider code").

| | D1 | TursoDB | PostgreSQL |
|---|---|---|---|
| Concurrent writes | no | yes | yes |
| Text search | FTS5 tables | search index (`search_fts_terms`) | search index (`search_fts_terms`) |
| Write retries | none | busy and conflict failures only (8 attempts) | serialization and deadlock failures only |
| Write isolation | D1 batch | immediate transaction; concurrent batch only on a `turso://…?write_mode=concurrent` URL | every write `SERIALIZABLE` |

`getDatabaseProviderCapabilities` in `packages/database/src/provider.ts` holds the full capability rows. Text search gives the same results on every provider (see "Text search"). Each D1 request uses one `first-primary` session (`packages/database/src/client.ts`): the first operation reads the primary, and later reads may use a replica.

## Runtime contract

`resolveDatabaseConfiguration` (`packages/database/src/provider.ts`) picks the provider once per request from the API Worker's environment.

| Provider | Needs | Notes |
|---|---|---|
| D1 | the `DB` binding | Used when no external credential is set, or when `DATABASE_PROVIDER=d1`, which ignores installed external credentials (the way to roll back). |
| TursoDB | `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | The URL is `turso://`, `libsql://` or `https://`, without credentials. |
| PostgreSQL | `POSTGRES_DATABASE_URL` or a `HYPERDRIVE` binding | `HYPERDRIVE` wins over the URL. `postgres://` or `postgresql://` only, and it names a database. |

- `DATABASE_PROVIDER` (`d1`, `turso` or `postgres`) pins the provider. Any other value is an error.
- Without a pin, complete Turso credentials select Turso and complete PostgreSQL credentials select PostgreSQL. Both sets together are an error: set `DATABASE_PROVIDER`.
- An incomplete configuration fails closed. A connection string never moves data and never starts a migration.
- A `*.neon.tech` host without Hyperdrive uses the Neon HTTP transport. Any other PostgreSQL host, and Hyperdrive, uses `pg`. Use Hyperdrive for generic PostgreSQL on a production Worker.
- A PostgreSQL store's queries are not compiled (`jit`, on by default from PostgreSQL 12 to 18). The move, a new schema and every `upgrade:schema` run set it off for the database, or for the connecting role when that role does not own it (`packages/database/src/postgres-jit.ts`). A dump restored elsewhere, or a server that sets it for the role, has it on again: `pnpm ops:check` then warns.
- A Hyperdrive configuration must have query caching disabled. By default Hyperdrive caches plain reads for 60 s plus 15 s stale-while-revalidate. Cache validation, idempotency rows and checkout authority are plain reads, so a cached read can serve a stale page for up to 75 s or replay a stale checkout decision. Create the configuration with `wrangler hyperdrive create <name> --connection-string <url> --caching-disabled`, or fix an existing one with `wrangler hyperdrive update <id> --caching-disabled`.
- `GET /api/v1/readyz` proves this for PostgreSQL. It reads a private probe row (`rate_limit`, key `__scalius:readyz:read-freshness`), writes a new random value, and sends the same read again. If the second read returns the old value, readiness answers 503 (`reasons: ["database"]`; the operator's read, with the readiness token, shows `checks.postgres` as `error`). During `DATABASE_MIGRATION_FREEZE` the probe does not write, and the detail says that freshness is unchecked (`packages/database/src/read-freshness.ts`).
- These names are API Worker secrets or bindings, not Wrangler `vars`. The storefront Worker has no database.

## Text search

Every search read (storefront and site search, listings, the dashboard lists of products, orders, customers, categories, pages, reviews, navigation and abandoned checkouts) goes through `@scalius/core/search`. A query word matches every token it starts, all words are required, and results rank by FTS5's bm25. The providers return the same rows in the same order (`packages/core/src/search/search-parity.test.ts`).

- A rich-text column (a product's or category's description, a page's content) is never parsed in SQL: `sanitizeRichText` (`packages/core/src/utils/rich-text.ts`), which every rich-text write calls, returns its search text with the sanitized value, and the write stores it (`description_search_text`, `content_search_text`) and moves the row's search revision (`*_search_rev`) in the same statement. The search text is `richTextSearchText` in `packages/shared/src/search-text.ts`: `htmlToPlainText` of the HTML's first 40,000 characters, folded, at most 20,000 characters (about 5 ms however large the value; the editor says when a text runs past it). Every provider indexes it as it is. A row without one (written before migration 0219, or by SQL outside the write path, whose raw edit clears a search text the revision did not move with) is indexed from the first 20,000 characters of its raw column on every provider until the scheduled `search_text_backfill` drain fills it: the tick's last work, every 15 minutes at small capacity (at most 10 rows and 40,000 characters: about 960 rows, 11,500 rows written and 96 search invalidations a day) and every minute at standard capacity (250 rows, 2,000,000 characters). A row whose raw text indexes as it is is marked without an index write, and a row whose search text fails is marked and logged, never retried ahead of the rest. Every other column is short: its first 2,000 characters. The zero-width joiner and non-joiner are ignored and the precomposed Bengali nukta letters read as their decomposition (`SEARCH_NORMALIZATION`), in the index and in every query.
- D1 matches its FTS5 tables (`<source>_fts`, migrations 0000 to 0128, the orders' and pages' declared again in 0299: every column is one of its content table's, or hosted D1 refuses the MATCH); their triggers name the columns they read, so a price or stock write neither fires nor compiles them. The tables keep their external content, which holds the raw text: never run FTS5's `rebuild` on them, nor `integrity-check` with rank 1, which compares the index with that raw text and reports a correct index as corrupt (`fts5-update-guards.test.ts` refuses both in the code; PRAGMA `integrity_check` and rank 0 hold).
- TursoDB and PostgreSQL match `search_fts_terms` (migration 0152, `packages/database/src/search-index.ts`): one row per distinct term of each indexed column with its count, and one row per source row with its token count. Generated triggers maintain it from the same columns as the FTS5 tables, with FTS5's fold (`SEARCH_FOLD_MAP`, read from FTS5 for every Basic Multilingual Plane character; the query side folds with the same map): a rich-text column's search text is already folded and is split on spaces, never folded again; a short column is lower-cased and split, and each word that is not plain ASCII is folded by a lookup per character in the `search_fts_fold` table (on PostgreSQL the function `scalius_compat.search_fts_fold` reads the same table). Each indexed column has its own update trigger, so a name edit never reads a description. The triggers nest shallowly enough for libSQL's parser (the old `replace()` chains nested 31 deep and `sqld` refused them). A query word is one range of the term index `(source, term, col, doc_id, tf)`. The bm25 formula runs over the same counts as FTS5, so scores are equal: the per-query constants (each word's idf, the average row length) are one joined row, and each candidate row costs one seek of the doc index `(source, doc_id, term, col, tf)` per word and one for its length. A derived table of every match's score is not used: PostgreSQL estimated a prefix range over millions of terms at one row and joined it in a quadratic loop. SQLite reads name their index (`INDEXED BY`; PostgreSQL drops the hint), and PostgreSQL keeps 10,000 histogram buckets for `term`.
- Migration 0152 fills the index in its upgrade transaction and builds the indexes after the rows; on a large store the backfill takes minutes and the index is a large share of a PostgreSQL store's size.
- TursoDB's own FTS index (`USING fts`) is not used: it needs an experimental flag, and it has no single-term prefix query (`shir*` finds nothing).
- An import that bypasses triggers rebuilds the index (`searchIndexRebuildStatements`): the TursoDB data-export envelope, the D1 export normalizer and PostgreSQL's post-data phase.

Differences from FTS5, by design:

- Characters outside the Basic Multilingual Plane, such as emoji, stay inside a term (FTS5 splits on them), so a prefix still finds the word before them.
- A rich-text column's text past its first 20,000 characters (of plain text from its first 40,000 of HTML; of raw text until its row has a search text), and any other column's past its first 2,000, is not indexed (on D1 too).
- A term keeps its first 100 characters.
- A product's option, attribute and brand words are lower-cased and split in SQL: a capital or accent beyond ASCII in one of them is matched only as written.
- A query word that a separator splits (`ord_c`, `t’shirt`) is an FTS5 phrase. The index requires its terms in one column, without their adjacency, and scores each term as its own phrase.
- `product_variants_fts` and `abandoned_checkouts_fts` keep FTS5's default tokenizer, which splits Bangla words at their vowel signs. The index keeps those words whole.

## Release ledger and schema upgrades

Migration `0050_schema_release_contract` starts one ordered ledger, `scalius_schema_migrations`, shared by all providers. Every later migration ends with its own ledger row: version, name and the sha256 of its source file.

- `GET /api/v1/readyz` compares the whole ledger with `CURRENT_DATABASE_SCHEMA_MIGRATIONS` (`packages/database/src/schema-contract.ts`). It answers 503 for a missing, extra, renamed, future or digest-mismatched row.
- Never delete or squash a released migration. Every migration from 0050 onward has canonical SQLite SQL in `packages/database/migrations/` and a PostgreSQL sidecar with the same file name in `migrations/postgres/`. `pnpm --filter @scalius/database check:migrations` checks them.

| Provider | How the schema upgrades |
|---|---|
| D1 | `wrangler d1 migrations apply`. `pnpm run deploy` runs it. |
| TursoDB | `upgrade:schema --provider turso`. One immediate transaction per migration. |
| PostgreSQL | `upgrade:schema --provider postgres`. One serializable transaction per sidecar. A replay after a lost response is safe. |

`upgrade:schema` reads the target from `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`, or from `POSTGRES_DATABASE_URL`. It prints a JSON receipt.

```bash
# Read-only check. Exits non-zero unless the schema is current.
pnpm --filter @scalius/database upgrade:schema --provider postgres \
  --acknowledge-target-host <host> --dry-run --require-current

# Mutation. Needs a 64-hex freeze proof, which the runner records in its receipt.
pnpm --filter @scalius/database upgrade:schema --provider postgres \
  --acknowledge-target-host <host> --freeze-proof-sha256 <digest>
```

- `--acknowledge-target-host` must equal the host of the connection URL.
- `--freeze-proof-sha256` is rejected with `--dry-run`. The runner checks the format only. The operator proves the freeze.
- An ordinary deploy never upgrades an external database. Select its schema preflight with `--database-provider turso` or `--database-provider postgres`, and acknowledge the same target with `--database-target-host <host>`. Keep the target credentials in the operator process environment for this preflight. PostgreSQL needs `POSTGRES_DATABASE_URL` here even if the deployed Worker uses Hyperdrive.
- The flag selects a deployment operation only: it does not install credentials, change the Worker's `DATABASE_PROVIDER` pin or add Wrangler `vars`. Keep the installed runtime credentials and pin pointed at the target you upgraded. Without the flag (or a legacy custom-config selector), a D1 binding still selects D1 for deployment, regardless of the installed Worker secrets.
- External API deployments require `--api-url <origin>` (or the existing `SCALIUS_API_URL` input). The existing readiness samples must name exactly the selected database provider as healthy; `--health-only` cannot replace this check. This proves the runtime provider, not its hostname: readiness does not expose connection URLs. `--migrate-only` and `--local` remain D1-only modes.

After the frozen upgrade and read-only check succeed, a normal full deployment can retain the capacity and uploaded-app options:

```bash
# PostgreSQL shown; use --database-provider turso for TursoDB.
pnpm run deploy --database-provider postgres --database-target-host <host> \
  --api-url https://api.example.com --storefront-url https://shop.example.com \
  --capacity standard --yes
```

Omit `--capacity standard` for a small capacity store. The normal generated profiles still supply the CPU limit, the capacity and the Worker Loader. Use `--only api` when deploying only the API/dashboard; deploy the storefront separately when it also needs the new release.

A custom config is needed only for distinct bindings such as Hyperdrive, not to select the database provider. Use `--only api --wrangler-config <path>` with the same provider, target-host and API-origin flags, and retain that config's existing binding/profile setup. A custom config does not combine with `--capacity`: it must already carry any `limits.cpu_ms`, `define.__SCALIUS_CAPACITY__` and `worker_loaders` it needs. The deploy reads the capacity from it and refuses the old `define.__SCALIUS_PLAN__`, an unknown capacity, or a CPU limit without one. This flag does not change that advanced path's restrictions.

Legacy operator-owned configs with `vars.DATABASE_PROVIDER` remain readable for compatibility. A conflicting explicit flag is refused; a matching flag is accepted. New instructions use the flag and installed runtime secrets, not Wrangler vars. Do not remove a legacy runtime pin until its intended provider is represented by the installed secrets/bindings.

## Write freeze

`DATABASE_MIGRATION_FREEZE` on the API Worker (`1`, `true` or `on`) stops all writes while an operator copies the database. The API Worker is the only Worker that writes to the database.

- A request gets 503 `database_migration_in_progress` with `Retry-After: 60`. Only the probes pass (`/api/v1/health`, `/api/v1/readyz`, `/api/v1/meta`), and what the storefront needs to go on showing its stored pages: "did anything change?" and their photos.
- Buyers see the pages their data center has, with "Ordering is paused for a few minutes. Your cart is kept." Any other page says the same with a 503.
- The cron run does nothing. Background rows that are due wait in the database and run after the freeze ends.

## TursoDB, by hand

`store:move` does not reach TursoDB. An operator moves D1 to TursoDB with these steps, one after the other:

1. Pin the source: `DATABASE_PROVIDER=d1` on the API Worker, before any Turso credential is installed. Then set `DATABASE_MIGRATION_FREEZE=1` and wait until an API write answers 503 `database_migration_in_progress` for a minute.
2. Read the bookmark (`pnpm --dir apps/api exec wrangler d1 time-travel info <d1-database> --json`) and export D1, fenced by it. The command fails when the bookmark moves:
   ```bash
   pnpm --filter @scalius/database export:d1-portable --database <d1-database> --out <export-dir> --expected-bookmark <bookmark>
   ```
3. Build the upload bundle (it needs `sqlite3`, and free disk of 3 times the export plus 2 GiB), then upload it with `TURSO_PLATFORM_API_TOKEN` set. The upload verifies the remote fingerprints, row counts and foreign keys, and resumes from its receipts:
   ```bash
   pnpm --filter @scalius/database prepare:turso-upload --export-bundle <export-dir> --out <bundle-dir>
   pnpm --filter @scalius/database provision-upload:turso --bundle <bundle-dir> --organization <org> --group <group> --database <name>
   ```
4. Check the target with `upgrade:schema --provider turso --acknowledge-target-host <host> --dry-run --require-current`. Install `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` and `DATABASE_PROVIDER=turso`. Append `?write_mode=concurrent` to the URL only after a load proof on that target: every buyer-visible write raises the one cache clock row, so concurrent batches conflict and retry. This mode is slower than the default for an app type with many writers at once: each write of a record also writes its type's row, so they take turns, and one that waits too long is refused with `object_conflict` (nothing written, safe to try again).
5. Deploy with the freeze still on, run `pnpm ops:check`, remove the freeze, then run `pnpm ops:check` and `pnpm release:check`. Before the first write on the new side, setting `DATABASE_PROVIDER` back is the way back; after it there is none that keeps the new orders.

Never use `turso db create --from-file ... --tursodb` for a cutover: a 2026-08-05 rehearsal reported success but created a target that held only Turso's internal MVCC table.

A store on TursoDB moves to PostgreSQL the same way: freeze, `turso db export <database> --output-file <snapshot>`, `export:turso-portable --out <export-dir> --ack-source-host <host> --snapshot <snapshot> --snapshot-revision <freeze-proof>`, then `migrate:sqlite-to-postgres --sqlite <export-dir>/source.sqlite3 --checkpoint <file> --ack-target-host <host>` with `POSTGRES_DATABASE_URL` in the shell. It copies table by table, resumes after a crash and ends only when every table's digest matches.

## Capacity claims

A conflict test proves adapter correctness, not throughput. Do not publish "supports N orders per second" for a provider tier without a load run through the Worker origin against a disposable, fully migrated store. Hosted Turso load spends organization-wide row quotas: use a separate test organization.

## Rules for provider code

- Keep provider differences in the shared helpers of `@scalius/database`. Do not add provider branches to routes or domains.
- Write a guarded compare-and-swap batch with `buildBatchGuard` (`packages/database/src/batch-helper.ts`) and `isBatchGuardError` (`packages/database/src/errors.ts`): a boolean predicate and an uppercase failure marker. Never write a dialect-specific `CASE` result type.
- Read a database failure by its `DatabaseError` kind, marker or constraint (`isDatabaseError`), never its message: each adapter maps its engine's errors once, and `database-errors.test.ts` and `database-errors.postgres-native.test.ts` prove the mapping on each engine.
- The portable SQLite fingerprint (`packages/database/src/portability.ts`) reads tables one at a time and runs at most three metadata PRAGMAs for one table at once. Do not restore an all-table `Promise.all`: it can exceed D1's six simultaneous connections.
- Create an administrator only through the guarded batch in `packages/core/src/auth/credential-account.ts`, never the Better Auth sign-up route (the user, its credential and the consumed setup claim or invitation commit together, so a lost claim leaves no orphan account).
- Use `json_valid()` and `EXISTS` as predicates. SQLite answers 0 or 1; PostgreSQL answers boolean, and it has no `boolean = integer` operator and cannot type a `CASE` that returns `EXISTS (...)` beside a number. Write `WHEN json_valid(x) THEN`, `WHEN NOT json_valid(x)` and `THEN CASE WHEN EXISTS (...) THEN 1 ELSE 0 END`. `packages/core/src/sql-portability.test.ts` fails on a compared `json_valid()` and on an `EXISTS` CASE result in the core, API, database and shared sources.
- Write an upsert's conflict target as the Drizzle column (`onConflictDoUpdate({ target: table.column })`). Drizzle renders it as `"table"."column"`, SQLite accepts that, and the PostgreSQL statement compiler (`compileSqliteConflictTargets()` in `packages/database/src/postgres-sqlite-profile.ts`) strips the qualifier, which PostgreSQL refuses. Do not write an `sql.identifier()` target for it.
- A native PostgreSQL test (`*.postgres-native.test.ts`) gets its database from `createNativePostgres()` in `@scalius/database/testing/postgres-native`: a fresh database from the canonical schema plus the rows migrations seed (the clock row, the default inventory location, the backup market and the rest, read from a pristine migrated SQLite database). Never create a schema or insert a migration seed row in the test, and call `closeNativePostgres()` from `afterAll`.
- Name every derived table (`FROM (SELECT ...) AS name`): PostgreSQL 15 refuses an unnamed one, at parse time in DDL and at first execution inside a trigger function. The statement compiler names them (`aliasDerivedTables()` in `packages/database/scripts/postgres-schema.ts`) and `postgres-migration-dialect.test.ts` rejects one in an upgrade file. `__tests__/postgres-chain.postgres-native.test.ts` replays the upgrade chain from the 0049 baseline on a real server and compares the result with a fresh install; run it on the oldest and newest supported major.
- Keep a scalar subquery out of a window function's argument: the Turso engine does not prepare `MAX((SELECT ...)) OVER (...)`. Compute the value as a column of an inner select first (`buildBuyerCatalogPricingProjection`). `apps/api/src/provider-checkout.test.ts` places a new store's first order on D1, the Turso engine and (with `SCALIUS_TEST_POSTGRES_URL`) PostgreSQL.
