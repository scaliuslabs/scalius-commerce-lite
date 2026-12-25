# Hosting: capacity, limits and live installs

For whoever runs a store, or many. Scalius runs on the Workers API: Cloudflare today, and `workerd` on your own machine for development. What a store may do at once follows from what its host gives, not from a price list.

| Word | Meaning |
| --- | --- |
| Capacity | How much the host gives one store: `small` or `standard` |
| Fact | A number the host or the database publishes (CPU time, database calls, rows a day), with its source and the date it was checked |
| Limit | A number the store works within, derived from the facts |
| Live installs | Apps added from the dashboard while the store runs |
| Built-in app | An app compiled into the store at deploy |
| Added app | An app installed while the store runs, kept apart from it |

## Choose a capacity

```sh
pnpm run deploy --yes                        # small: every Cloudflare account carries it
pnpm run deploy --capacity standard --yes    # or SCALIUS_CAPACITY=standard in the deploy shell
```

- **small** is the default and the committed Wrangler configs. Every run fits 50 database calls, and ordinary work is sized for 10 ms of CPU. A 5 MB upload takes 15 to 25 ms and the first page of a fresh copy more: Cloudflare lets a run go over now and then, and stops a Worker that does it all the time.
- **standard** needs an account that accepts a CPU limit; Cloudflare refuses `limits.cpu_ms` on any other. The deploy adds the CPU limit, larger limits and live installs.

The deploy writes the choice into a generated config (`scripts/capacity.mjs`). With your own `--wrangler-config`, set `limits.cpu_ms` (30,000 or more), `define.__SCALIUS_CAPACITY__` and `worker_loaders` there; the deploy says which capacity it read, and refuses a config whose parts do not agree. Keep its `compatibility_date` at 2026-11-17 or later: with an older one every isolate would compile the whole API Worker, so the deploy refuses it. `--host` names the host; `cloudflare` is the default and today the only one.

**A store never gets smaller by accident.** When the Worker that serves now has a CPU limit and the next deploy is small, whatever the cause (a forgotten flag, a new shell, a config that lost a line), the deploy stops and says so. It also stops when it cannot read what serves now. `--lower-capacity` does it on purpose. People who set their password at standard keep its stronger hash, so each of their sign-ins costs about 80 ms of CPU at small until they choose a new password.

**On your own servers, today:** the database can already be yours ([DATABASE-PORTABILITY.md](./DATABASE-PORTABILITY.md)), but the shop cannot. `pnpm dev` runs both Workers in `workerd`, for development only. A server still needs its own file storage, page cache, rate limits, live updates, email and minute schedule in place of Cloudflare's, and a row of facts; none exists yet. Node cannot run the Workers.

The database has facts of its own, read from what the Worker is bound to:

| Database | A call counts against | Rows and size |
| --- | --- | --- |
| D1 | its own calls a run | at small 100,000 rows written and 5 million read a day, 500 MB; above it 10 GB |
| Turso | the run's requests to outside services | at small the month's allowance of an account without a subscription, by the day, shared by all its databases; above it billed |
| PostgreSQL | the run's requests to outside services | whatever your server holds |

So at small a store on Turso or PostgreSQL sends fewer webhooks and fetches fewer photos in one run, because its database calls share the same 50, but it counts longer lists and keeps more for apps.

Cloudflare publishes 1,000 D1 calls a run at small and 10,000 above, and counts a batch as one. The facts stay at 50 and 1,000 until `node scripts/probe-db-calls.mjs --account <id>` proves the published ones; it makes a throwaway Worker and database and deletes both.

## See every limit

```sh
pnpm limits                         # small; add --capacity standard
pnpm limits notifications           # only names containing a word
pnpm limits --facts                 # what the host and the database give, with sources
pnpm limits --database-provider postgres   # or turso; the default is d1
```

Each line has the value, what it means, what decided it and where its cost was measured. The facts and the table are one file, `packages/shared/src/capacity.ts`: a limit is what the tightest fact pays for after other work is kept aside, within a floor and a ceiling. Code reads a limit by name (`storeLimits().lists.countCap`) and never asks which capacity or host it is on.

## Set your own limits

A store takes its own values from one setting, `SCALIUS_LIMITS`. No code change, no rebuild, and a deploy keeps it.

```sh
echo '{ "lists.countCap": 20000, "maintenance.retentionRowsPerDay": 50000 }' > shop.limits.json
pnpm limits --capacity standard --file shop.limits.json            # shows them in place; exits 1 with the reason if one is refused
pnpm limits --capacity standard --file shop.limits.json --value \
  | (cd apps/api && pnpm exec wrangler secret put SCALIUS_LIMITS)   # installs it on the API Worker
```

- **Many stores:** keep one file per store and add `--name <that store's API Worker>` to `wrangler secret put`, or bind `SCALIUS_LIMITS` as text when you upload each store's Worker.
- **What is accepted:** any value the store's facts can pay for, also above the usual ceiling, except where the API contract fixes it. `"unlimited"` works where a limit has no ceiling. The refusal names the fact and the highest value that fits.
- **A wrong value never stops the store.** That limit keeps its derived value, the Worker logs why, and the operator's `/readyz` read shows it under `limits`.
- **To go back:** `wrangler secret delete SCALIUS_LIMITS`.

A limit bounds one job. The sum is bounded too: every scheduled job states what one item of its work costs, and a run gives each as many items as the calls left pay for, counting outside requests with them where the database shares their allowance. A job that not even one item fits goes first in the next minute, and the log names it: `the run is full`. If you see that line often, lower a raised limit.

## Live installs

On wherever the host has a Worker Loader (standard), on both Workers, with no flag. Turn them off with `--no-live-installs`, `SCALIUS_LIVE_INSTALLS=0`, or for good with `pnpm plugin live-installs off`. The dashboard then says that a developer adds apps. Locally, `SCALIUS_CAPACITY=standard pnpm dev` runs both Workers with them.

- **Cost:** Cloudflare bills each added app version that runs as one Dynamic Worker a day. An account's first 1,000 a month are included, then $0.002 each a day (checked 2026-12-25). Ten added apps running every day are about 300 a month. Requests and CPU count as the store's own.
- **Start-up:** an added app loads on its first use in each copy of the Worker; built-in apps have no such step. A store with no added app loads nothing.
- **Security:** an added app runs apart from the store. It reaches only approved hosts and the access the owner approved, within its own CPU limit. Only a Super Admin approves an app. A built-in app has no such wall: it is the store's own code, so build one in only from a developer you trust. The activation dialog says so for apps that are not Scalius's own.

First-party apps ship built in and turned off, everywhere. At small capacity every app is built in: `pnpm plugin add`, then deploy.

## Background work

A store has no queue. Work that must survive a failure is a database row first; the request that writes it starts the work after its response, and the cron, every minute, finishes what is still due.

| Work | Durable row | Retry and end |
| --- | --- | --- |
| Notifications | `notification_outbox` | backoff; `dead_lettered` after 8 attempts |
| Events, webhooks, app deliveries | `event_outbox`, `webhook_event_deliveries`, `plugin_event_deliveries` | backoff; `dead_lettered` or `exhausted` after 8 attempts, retried from the dashboard |
| Payment events | `webhook_events` | 6 attempts, 1 to 16 minutes apart; then `failed`, an issue on the order page |
| Sign-in codes | `auth_otp_delivery_receipts` | 3 attempts within 6 seconds; the buyer asks for a new code |
| Bulk runs and app jobs | `bulk_runs` | the cron continues from the run's cursor; a job step is tried 3 times; a finished app job is deleted after 90 days |
| Catalogue rebuild, recommendations | cursors in `system_kv` | each drain continues the lap; a recommendation lap starts at most once a day, only after something it reads changed, and once a week anyway |

- A run takes at most its limit (`background.*`) and leaves the rest due. Rows are claimed with a lease and handlers are idempotent, so nothing is sent twice and a crashed run is picked up again.
- Maintenance jobs rotate (`MAINTENANCE_SWEEPS`): at small one job a minute, so each runs about every 20 minutes; at standard every job runs every 15 minutes. The nightly pass has a tick to itself, the first full hour from 02:00 store time on that finds it not done.
- History nothing reads any more is deleted in bounded slices (`packages/core/src/modules/orders/history-retention.ts`), capped a day by `maintenance.retentionRowsPerDay`: 6,000 rows at small, about 6% of its daily writes, and no cap at standard. An order leaves about 13 such rows, and up to 6 more when a courier reports on its parcel, so a small shop near 400 orders a day that uses a courier can fall behind and keep some history longer.

## Large lists

Reading page 500 of a list reads every row before it, so admin orders, products and customers and the public product listings walk by cursor. `total` is exact up to 1,000 rows on every store (`LIST_COUNT_CAP`), or as far as the pages of a list paged by number reach (`lists.countCap`). Above that, and for a search too common to read whole, `total` is a lower bound and `totalIsCapped` is true. A numbered page works below `lists.maxOffset`; a deeper one is a typed 400 (`page_too_deep`). A cursor never carries personal data: a sort on names carries the row's id. The contract is `@scalius/shared/pagination`.

## Database size

A store is one database, and a D1 database refuses writes at its cap (`databaseBytes`: 500 MB at small, 10 GB above). Home warns from 70% and again from 90%, or earlier when the last month's growth leaves less than six months of room. **Settings > Advanced** says until when there is room, once the size was saved on 14 days. `pnpm ops:check` warns from 70% with `SCALIUS_SECRET` in the shell. Before the cap, `pnpm store:move` takes the store to PostgreSQL ([DATABASE-PORTABILITY.md](./DATABASE-PORTABILITY.md)).

How long 10 GB lasts, as an estimate for a median order of three lines sent with a courier (about 21 KB at first, 12 KB for good):

| Orders a day | 10 GB is full in about |
| --- | --- |
| 100 | more than ten years |
| 1,000 | two years |
| 2,000 | one year |
| 5,000 | four months |

A shop that expects more than about 2,000 orders a day should start on PostgreSQL, or move early: the shop is closed while it moves, longer the more it holds ([how long](./DATABASE-PORTABILITY.md#how-long)).

## Prove it still fits

```sh
pnpm capacity:budget              # every request and scheduled run, counted on small and standard, with D1 and with a remote database
pnpm capacity:budget --workerd    # also real CPU in workerd
pnpm capacity:budget --record     # prints the recorded budgets after a deliberate change
```

`capacity-budget.test.ts`, `maintenance-budget.test.ts` and `sweep-rows-read.test.ts` (all in `apps/api/src`) fail when a run passes what the smallest capacity gives, or when a job reads more as history grows. On the model of `scripts/capacity-budget.mjs` a small store meets the day's written rows first, at about 400 orders a day (an estimate, not measured live). Costs per operation and the catalogue ceiling are in [SCALE.md](./SCALE.md).

After a deploy, watch CPU time of sign-in, checkout and the cron, error 1102, and rows written a day; then run `pnpm ops:check` and `pnpm release:check`.
