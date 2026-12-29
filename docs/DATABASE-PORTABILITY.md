# Databases, and moving a store to PostgreSQL

A store starts on Cloudflare D1, which costs almost nothing. It outgrows D1 at 10 GB, or about 2,000 orders a day; at small capacity already at 500 MB or 100,000 rows written a day ([HOSTING.md](./HOSTING.md#database-size)). One command then moves it to PostgreSQL. The rest of this page says how the API Worker selects its database, how its schema is upgraded, and what contributors keep in mind. Migration files: [packages/database/README.md](../packages/database/README.md).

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

**What it does.** While the shop sells, it checks both sides. Then it closes the shop (D1 itself refuses every write), copies everything, builds the indexes and statistics, reads every row back, and compares all tables and the totals of orders, payments, stock and customers. It points the API at PostgreSQL while the shop is still closed, sees it ready, and opens the shop.

**What can go wrong.** Until the shop opens on PostgreSQL, every failure opens it on D1 as before. After that there is no way back, because D1 lacks the new orders. D1 stays closed and complete: keep it as long as you may want to look something up. A payment gateway's notice that arrives while the shop is closed is refused, and the gateway must send it again: afterwards, look at the online payments of those minutes that still wait.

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

Nobody can order for the whole copy, and staff cannot work. Buyers go on seeing the pages that Cloudflare holds near them, with a sentence that ordering is paused and their cart is kept; any other page says only that. The command computes the time from your store's rows and size and the speed of your line.

| | 100 orders, 200 products | 100,000 orders, 20,000 SKUs |
|---|---|---|
| Rows, and D1's size | 16,133; 10 MB | 1,835,350; 619 MB |
| Measured, from closing to open, without Cloudflare in between (25 December 2026, 32-core server, PostgreSQL 15) | 11 seconds | 195 seconds |
| Expected on Cloudflare, with a line of 10 MB/s | about 2.5 minutes | about 8 minutes |
| Size on PostgreSQL | 41 MB | 1,171 MB |

The expected time adds the minute in which running requests end, and two assumptions that no real move has confirmed yet: D1 exports 10 MB a second, and a new API version serves everywhere within 20 seconds. It grows with the store, so move before it holds gigabytes.

**What it costs.** Cloudflare counts the rows it reads, about six times each: less than a cent for a million rows. PostgreSQL is billed by its provider, every hour of the month, because the shop asks it something every minute: at Neon the smallest size was about $20 a month in December 2026, plus storage.

After a move, an ordinary deploy needs `--database-provider postgres --database-target-host <host>`, and a release with migrations needs [`upgrade:schema`](#release-ledger-and-schema-upgrades) first.

## Load a copy of a shop into any of the three

`pnpm store:import` takes a shop from a copy of it into an **empty** D1, TursoDB or PostgreSQL database. The copy is a shop's export (a `.tar`, or its folder: `database.sql` with PostgreSQL rows, `files.json` and `files/`; a large export comes as `…-part-1-of-N.tar` and so on: keep them in one folder and name any of them), a `pg_dump --data-only` file, a SQLite file (`turso db export`, or a local D1 database), or the folder `export:d1-portable` writes. That folder, and a remote D1 target, need the `sqlite3` program.

```bash
# Cloudflare D1: create the database first, and do not migrate it.
pnpm store:import export.tar --to d1 --database <name> --files-bucket --owner you@example.com
# The local development database.
pnpm store:import export.tar --to d1 --state .wrangler/state --files ./files
# TursoDB: TURSO_DATABASE_URL and TURSO_AUTH_TOKEN of an empty database, or --file shop.db.
pnpm store:import export.tar --to turso --files ./files
# PostgreSQL: POSTGRES_DATABASE_URL of an empty database, the direct address.
pnpm store:import export.tar --to postgres --files-bucket
```

- **Release.** A copy of an earlier release is brought to this one by the migrations. A newer one is refused: update the checkout first.
- **Proof.** It compares every table's rows and the sum of every whole-number column, after the loader's own comparison of every row, and prints orders, totals, payments, refunds, stock, customers and products.
- **Files.** `--files <folder>`, `--files-bucket` (an R2 or S3 bucket: `MEDIA_S3_URL`, `MEDIA_S3_ACCESS_KEY_ID`, `MEDIA_S3_SECRET_ACCESS_KEY`) or `--no-files`. A file the export leaves out is fetched from its address while the old shop still answers there, so run this before the domain moves. Missing files are listed, and it exits with 2. A database copy holds no files: keep the bucket, or copy it.
- **Keys.** The new shop opens everything only with the old `SCALIUS_SECRET` and `CREDENTIAL_ENCRYPTION_KEY`. With new keys staff passwords and two-step sign-in stop working, payment, courier, mail and webhook secrets must be entered again, gift card codes can no longer be redeemed, stored licence keys cannot be read, and everyone is signed out. `--owner <email>` sets a new password for one staff account (asked for, or `STORE_OWNER_PASSWORD`) and turns off its two-step sign-in.
- **Again after a stop.** Run the same command. PostgreSQL goes on where it was; D1 and TursoDB take each file or the whole load at once or not at all. A database that holds anything else is refused, never emptied. The working folder (`~/.scalius/store-imports/`) holds the shop's data in the clear until the run succeeds.
- **Afterwards** install the database and the keys on the Workers, deploy, set the shop's addresses, give the payment and courier companies the new ones, and stop the old shop before the new one's schedule runs: waiting messages and webhooks go out again from whichever runs.

Proven with a local D1, a local TursoDB engine and PostgreSQL 15. The loads into a remote D1 and a hosted Turso database have not been run yet.

## Provider tiers

| | D1 | TursoDB | PostgreSQL |
|---|---|---|---|
| Concurrent writes | no | yes | yes |
| Text search | FTS5 tables | search index (`search_fts_terms`) | search index (`search_fts_terms`) |
| Write retries | none | busy and conflict failures only (8 attempts) | a row changed meanwhile, a deadlock, and once a row that somebody else made first |
| Write isolation | D1 batch | immediate transaction; concurrent batch only on a `turso://…?write_mode=concurrent` URL | `REPEATABLE READ`; `READ COMMITTED` where unrelated writers share a row |

### Writes that meet

D1 and TursoDB run one write at a time. PostgreSQL runs them beside each other, so unrelated orders never wait for or refuse each other, and buyers of one SKU wait only from its stock write to the commit.

- **The level follows from the tables a batch writes** (`packages/database/src/waiting-writes.ts`), never from its caller. A batch that writes a row strangers share (a SKU, a code's use, a new order) waits for it. Any other fails when its row changed meanwhile, and runs again.
- **What a batch decides on, it has written or holds.** `holdRows(db, table, ids)` is a write that changes nothing: put it before the guard. `safeBatch` leaves it out where writes take turns. Whoever writes a row of an order holds the order (`writeOrderRows`). Triggers that ask about other rows hold them on PostgreSQL (`postgres-trigger-holds.ts`).
- **Every batch takes shared rows in one order:** customer, order, its own rows, app records, gift cards, licence-key pool, SKUs by id, a code's use. The cache clock comes at the commit.
- **The test databases check it.** Each batch any D1 test sends is read, and one that breaks a rule fails the test (`packages/database/src/testing/batch-rules.ts`; what may be asked without a hold stands there, with why). It reads guards only: a write that decides in its own `WHERE`, or a trigger that asks about another table, needs its hold and its test by hand (`packages/core/src/testing/beside.postgres-native.test.ts`).
- A write waits at most 5 seconds for a row, then the request gets 503 and may be repeated.
- **A large statement that seldom has work to do** stays out of a batch others wait for: a checkout only notes a product whose card it changed, and works it out once the order stands (`noteSoldProducts`, `refreshSoldProducts`).

Each D1 request uses one `first-primary` session: the first operation reads the primary, and later reads may use a replica.

## Runtime contract

`resolveDatabaseConfiguration` (`packages/database/src/provider.ts`) picks the provider once per request from the API Worker's environment.

| Provider | Needs | Notes |
|---|---|---|
| D1 | the `DB` binding | Used when no external credential is set, or when `DATABASE_PROVIDER=d1`, which ignores installed external credentials (the way to roll back). |
| TursoDB | `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | The URL is `turso://`, `libsql://` or `https://`, without credentials. |
| PostgreSQL | `POSTGRES_DATABASE_URL`, a `HYPERDRIVE` binding, or `POSTGRES_CONNECTION` | `HYPERDRIVE` wins over the URL. `postgres://` or `postgresql://` only, and it names a database. `POSTGRES_CONNECTION`, an object a host puts into `env`, wins over both ([below](#a-connection-of-your-own)). |

- `DATABASE_PROVIDER` (`d1`, `turso` or `postgres`) pins the provider. Any other value is an error.
- Without a pin, complete Turso credentials select Turso and complete PostgreSQL credentials select PostgreSQL. Both sets together are an error: set `DATABASE_PROVIDER`.
- An incomplete configuration fails closed. A connection string never moves data and never starts a migration.
- A `*.neon.tech` host without Hyperdrive uses the Neon HTTP transport. Any other PostgreSQL host, and Hyperdrive, uses `pg`. Use Hyperdrive for generic PostgreSQL on a production Worker.
- **Hyperdrive must have query caching disabled** (`wrangler hyperdrive create <name> --connection-string <url> --caching-disabled`, or `update <id> --caching-disabled`). It caches plain reads for up to 75 s by default, so a shop would serve stale pages and replay stale checkout decisions. `GET /api/v1/readyz` proves it: it writes a probe row and reads it back, and answers 503 when the old value returns. During a write freeze it cannot, and says that freshness is unchecked.
- **Statements keep their plans.** Planning an order's statements costs PostgreSQL several times as much as running them. A statement the store sends again and again carries a name, and the server plans it once a connection instead of once an order: measured on one machine, an order then costs the database a third less and the Worker a third less. The server keeps about 0.2 MB a statement and connection for it, at most 500 statements. That needs connections that last, as Hyperdrive's do, and a pooler that keeps names (PgBouncer 1.21 or newer). Behind one that does not, the store stops naming after the first refusal. Neon's HTTP transport keeps no connection and plans each time.
- PostgreSQL's `jit` must be off: it spends seconds compiling facet and report queries that run in a tenth of a second. The move, a new schema and every `upgrade:schema` run set it off for the database, or for the connecting role. A dump restored elsewhere has it on again: `pnpm ops:check` then warns.
- These names are API Worker secrets or bindings, not Wrangler `vars`. The storefront Worker has no database.

### A connection of your own

A host that wraps the API Worker may hand it any driver or pool as `env.POSTGRES_CONNECTION`, an object with one method, `run(statements, { isolation, readOnly })`: one transaction, saved whole or not at all. `packages/database/src/postgres-connection.ts` holds the interface and what it must keep; `postgres-native.ts` and `postgres-neon.ts` beside it are the store's own two. To prove yours, name a file in `SCALIUS_TEST_POSTGRES_MODULE` that exports `prepareTestStore` (`packages/database/src/testing/postgres-native.ts`) and run the `*.postgres-native.test.ts` suites through it.

What the store asks of the database is plain SQL. Four functions in the schema `scalius_compat` are all that touch a sequence, a lock or another session: `next_order_number()`, `settled_before()`, `cache_dep_next_seq()` and `cache_dep_compact()`.

## Text search

Every search goes through `@scalius/core/search`. A query word matches every token it starts, all words are required, and results rank by bm25. D1 matches FTS5 tables (`<source>_fts`); TursoDB and PostgreSQL match `search_fts_terms` (`packages/database/src/search-index.ts`), which triggers keep with FTS5's tokens and counts, so every provider returns the same rows in the same order. TursoDB's own FTS index is not used: it has no prefix query for a single term.

- Rich text (a product's or category's description, a page's content) is never parsed in SQL. The write that stores it (`sanitizeRichText`) also stores its search text: the plain text of its first 40,000 characters of HTML, at most 20,000 characters. A row without one is indexed from its raw text until the scheduled `search_text_backfill` fills it.
- Every other column is short: its first 2,000 characters are indexed.
- Never run FTS5's `rebuild` on D1's tables, nor `integrity-check` with rank 1: their external content holds the raw text, so a rebuild indexes the wrong text and the check calls a correct index corrupt. Rank 0 and PRAGMA `integrity_check` hold.
- An import that bypasses triggers rebuilds the index (`searchIndexRebuildStatements`). On a large store the index is a large share of a PostgreSQL store's size.

Differences from FTS5, by design:

- Characters outside the Basic Multilingual Plane, such as emoji, stay inside a term (FTS5 splits on them), so a prefix still finds the word before them.
- A term keeps its first 100 characters.
- A product's option, attribute and brand words match a capital or accent beyond ASCII only as written.
- A query word that a separator splits (`ord_c`, `t’shirt`) is an FTS5 phrase. The index requires its terms in one column, without their adjacency, and scores each term as its own phrase.
- `product_variants_fts` and `abandoned_checkouts_fts` keep FTS5's default tokenizer, which splits Bangla words at their vowel signs. The index keeps those words whole.

## Release ledger and schema upgrades

One ordered ledger, `scalius_schema_migrations`, is shared by all providers. Every migration from 0050 on ends with its own row: version, name and the sha256 of its source file. `GET /api/v1/readyz` compares the whole ledger with the build's and answers 503 for a missing, extra, renamed, future or digest-mismatched row. Never delete or squash a released migration.

| Provider | How the schema upgrades |
|---|---|
| D1 | `wrangler d1 migrations apply`. `pnpm run deploy` runs it. |
| TursoDB | `upgrade:schema --provider turso`. One immediate transaction per migration. |
| PostgreSQL | `upgrade:schema --provider postgres`. One transaction per sidecar, one upgrade at a time. A replay after a lost response is safe. |

`upgrade:schema` reads the target from `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`, or from `POSTGRES_DATABASE_URL`. It prints a JSON receipt.

```bash
# Read-only check. Exits non-zero unless the schema is current.
pnpm --filter @scalius/database upgrade:schema --provider postgres \
  --acknowledge-target-host <host> --dry-run --require-current

# Mutation. Needs a 64-hex freeze proof, which the runner records in its receipt.
pnpm --filter @scalius/database upgrade:schema --provider postgres \
  --acknowledge-target-host <host> --freeze-proof-sha256 <digest>
```

- `--acknowledge-target-host` must equal the host of the connection URL. `--freeze-proof-sha256` is checked for format only: you prove the freeze.
- An ordinary deploy never upgrades an external database; it only checks it. Name the provider and the same host on every deploy, with the target credentials in your shell (PostgreSQL needs `POSTGRES_DATABASE_URL` here even if the Worker uses Hyperdrive):
  ```bash
  pnpm run deploy --database-provider postgres --database-target-host <host> \
    --api-url https://api.example.com --storefront-url https://shop.example.com --yes
  ```
- These flags select the deploy's check. They install no credentials and do not change the Worker's `DATABASE_PROVIDER` pin: keep the installed credentials pointed at the target you upgraded. Without the flags, a D1 binding still selects D1, whatever the installed secrets say.
- `--api-url` is required, and the readiness samples must name exactly the selected provider as healthy; `--health-only` cannot replace this. It proves the provider, not its hostname. `--migrate-only` and `--local` are D1 only.
- A custom config (`--only api --wrangler-config <path>`) is needed only for bindings of your own, such as Hyperdrive. It takes the same flags, does not combine with `--capacity`, and must carry its own capacity settings ([HOSTING.md](./HOSTING.md#choose-a-capacity)). A `vars.DATABASE_PROVIDER` in it must match the flag.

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
4. Check the target with `upgrade:schema --provider turso --acknowledge-target-host <host> --dry-run --require-current`. Install `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` and `DATABASE_PROVIDER=turso`. Append `?write_mode=concurrent` to the URL only after a load proof on that target: every buyer-visible write raises the one cache clock row, so concurrent batches conflict and retry. It is slower than the default for an app type with many writers at once: they take turns on the type's row, and one that waits too long is refused with `object_conflict` (nothing written, safe to try again).
5. Deploy with the freeze still on, run `pnpm ops:check`, remove the freeze, then run `pnpm ops:check` and `pnpm release:check`. Before the first write on the new side, setting `DATABASE_PROVIDER` back is the way back; after it there is none that keeps the new orders.

Never use `turso db create --from-file ... --tursodb` for a cutover: in a rehearsal it reported success and created a target without the store's tables.

A store on TursoDB moves to PostgreSQL the same way: freeze, `turso db export <database> --output-file <snapshot>`, `export:turso-portable --out <export-dir> --ack-source-host <host> --snapshot <snapshot> --snapshot-revision <freeze-proof>`, then `migrate:sqlite-to-postgres --sqlite <export-dir>/source.sqlite3 --checkpoint <file> --ack-target-host <host>` with `POSTGRES_DATABASE_URL` in the shell. It copies table by table, resumes after a crash and ends only when every table's digest matches.

## Capacity claims

A conflict test proves correctness, not throughput. Claim orders per second for a provider only from a load run through the Worker origin against a disposable, fully migrated store. Hosted Turso load spends organization-wide row quotas: use a separate test organization.

## Rules for provider code

- Keep provider differences in the shared helpers of `@scalius/database`. Do not add provider branches to routes or domains.
- Write a guarded compare-and-swap batch with `buildBatchGuard` and `isBatchGuardError`: a boolean predicate and an uppercase failure marker. Never write a dialect-specific `CASE` result type.
- Read a database failure by its `DatabaseError` kind, marker or constraint (`isDatabaseError`), never its message.
- The portable SQLite fingerprint (`packages/database/src/portability.ts`) reads tables one at a time and runs at most three metadata PRAGMAs for one table at once. Do not restore an all-table `Promise.all`: it can exceed D1's six simultaneous connections.
- Create an administrator only through the guarded batch in `packages/core/src/auth/credential-account.ts`, never the Better Auth sign-up route: the user, its credential and the consumed setup claim or invitation commit together, so a lost claim leaves no orphan account.
- Use `json_valid()` and `EXISTS` as predicates. PostgreSQL has no `boolean = integer` operator and cannot type a `CASE` that returns `EXISTS (...)` beside a number. Write `WHEN json_valid(x) THEN`, `WHEN NOT json_valid(x)` and `THEN CASE WHEN EXISTS (...) THEN 1 ELSE 0 END`.
- Write an upsert's conflict target as the Drizzle column (`onConflictDoUpdate({ target: table.column })`); the PostgreSQL statement compiler strips the qualifier it refuses. Do not write an `sql.identifier()` target.
- Name every derived table (`FROM (SELECT ...) AS name`): PostgreSQL 15 refuses an unnamed one, inside a trigger function only at its first execution.
- Keep a scalar subquery out of a window function's argument: the Turso engine does not prepare `MAX((SELECT ...)) OVER (...)`. Compute the value as a column of an inner select first.
- A native PostgreSQL test gets its database from `createNativePostgres()` in `@scalius/database/testing/postgres-native`: the canonical schema plus the rows migrations seed. Never create a schema or insert a seed row in the test, and call `closeNativePostgres()` from `afterAll`.
