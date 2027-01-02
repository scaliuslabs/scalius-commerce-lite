# Hosting: capacity, limits and live installs

For whoever runs a store. What a store may do at once follows from what its host and its database give it.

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
- **standard** needs an account that accepts a CPU limit (`limits.cpu_ms`). The deploy adds that limit, larger limits and live installs, in a generated config (`scripts/capacity.mjs`).

With your own `--wrangler-config`, set `limits.cpu_ms` (30,000 or more), `define.__SCALIUS_CAPACITY__` and `worker_loaders` there. The deploy says which capacity it read, and refuses parts that do not agree or a `compatibility_date` before 2026-11-17 (every isolate would compile the whole API Worker). `--host` names the host; `cloudflare` is the default and the only one.

**A store never gets smaller by accident.** When the Worker that serves now has a CPU limit and the next deploy is small, or the deploy cannot read what serves now, it stops and says so. `--lower-capacity` does it on purpose. People who set their password at standard keep its stronger hash, so each of their sign-ins costs about 80 ms of CPU at small until they choose a new password.

**On your own servers:** the database can be yours ([DATABASE-PORTABILITY.md](./DATABASE-PORTABILITY.md)), the shop cannot. `pnpm dev` runs both Workers in `workerd`, for development only: file storage, page cache, rate limits, live updates, email and the minute schedule are Cloudflare's. Node cannot run the Workers.

The database has facts of its own, read from what the Worker is bound to:

| Database | A call counts against | Rows and size |
| --- | --- | --- |
| D1 | its own calls a run | at small 100,000 rows written and 5 million read a day, 500 MB; above it 10 GB |
| Turso | the run's requests to outside services | at small the month's allowance of an account without a subscription, by the day, shared by all its databases; above it billed |
| PostgreSQL | the run's requests to outside services | whatever your server holds |

So at small a store on Turso or PostgreSQL sends fewer webhooks and fetches fewer photos in one run, because its database calls share the same 50, but it counts longer lists and keeps more for apps. The D1 facts are 50 calls a run at small and 1,000 at standard, below the 1,000 and 10,000 that Cloudflare publishes, until `scripts/probe-db-calls.mjs` proves those on a real account.

## See every limit

```sh
pnpm limits                         # small; add --capacity standard
pnpm limits notifications           # only names containing a word
pnpm limits --facts                 # what the host and the database give, with sources
pnpm limits --database-provider postgres   # or turso; the default is d1
```

Each line has the value, what it means, what decided it and where its cost was measured. A limit is what the tightest fact pays for after other work is kept aside, within a floor and a ceiling (`packages/shared/src/capacity.ts`). Code reads a limit by name (`storeLimits().lists.countCap`) and never asks which capacity or host it is on.

## Set your own limits

A store takes its own values from one setting, `SCALIUS_LIMITS`. No code change, no rebuild, and a deploy keeps it.

```sh
echo '{ "lists.countCap": 20000, "maintenance.retentionRowsPerDay": 50000 }' > shop.limits.json
pnpm limits --capacity standard --file shop.limits.json            # shows them in place; exits 1 with the reason if one is refused
pnpm limits --capacity standard --file shop.limits.json --value \
  | (cd apps/api && pnpm exec wrangler secret put SCALIUS_LIMITS)   # installs it on the API Worker
```

- **What is accepted:** any value the store's facts can pay for, also above the usual ceiling, except where the API contract fixes it. `"unlimited"` works where a limit has no ceiling. The refusal names the fact and the highest value that fits.
- **A wrong value never stops the store.** That limit keeps its derived value, the Worker logs why, and the operator's `/readyz` read shows it under `limits`.
- **To go back:** `wrangler secret delete SCALIUS_LIMITS`.

A limit bounds one job, and a scheduled run bounds the sum: each job gets as many items as the calls left pay for. A job that not even one item fits goes first in the next minute, and the log says `the run is full`. If you see that line often, lower a raised limit.

## Settings the host fixes

Whoever hosts the store may fix settings for it in one value, `SCALIUS_SETTINGS`: a JSON object of settings documents and the fields fixed in each. They win over what is saved in the dashboard, so a wrong web address typed there cannot cut the store off.

```sh
echo '{ "platform": { "apiUrl": "https://api.example.com", "setupTokenRequired": true } }' \
  | (cd apps/api && pnpm exec wrangler secret put SCALIUS_SETTINGS)
```

- **The web addresses** are the document `platform`: `storefrontUrl`, `apiUrl`, `dashboardUrl`, `mediaUrl`, `customerAuthCookieDomain`, `corsAllowedOrigins`, `setupTokenRequired` (first sign-up asks for the setup key) and `identityHandoff` (whole: `enabled`, `issuer`, `audience`, `jwksUrl`, `localLoginDisabled`, `name`, `signInUrl`; [what each does](AUTOMATED-DEPLOYMENTS.md#2-trusted-external-identity-handoff)). A field you leave out stays the merchant's.
- The dashboard shows a fixed setting of `platform` and of `business` (the store details) as its value, with the words that whoever hosts the store looks after it, and no field. Single sign-on reads "Staff sign in with {name}".
- A save that would change a fixed field of any document is refused (400 `settings_fixed_by_host`). Nothing is written into the saved settings: `wrangler secret delete SCALIUS_SETTINGS` brings them back.
- Secret fields cannot be fixed. A value that is not such an object fixes nothing, and `/readyz` answers 503; the operator's read of it says why.

## Email

A store sends through `EMAIL`, a binding of the API Worker, until its owner chooses another service under **Settings → Notifications → Email** (Amazon SES, Resend, Cloudflare by API token, a mail server, or an app). Without the binding, nothing is sent until they do. Marketing email always needs a service of the store's own, and Cloudflare's terms do not allow it.

`EMAIL` is Cloudflare's `send_email` binding, as in the committed config, or a service binding to a Worker of yours with the same [`send(message)`](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/): it answers `{ messageId }` or throws an `Error` with one of Cloudflare's codes as `code`. Your Worker needs a compatibility date of 2026-04-21 or later: before it, an error arrives without its `code`.

- **`EMAIL_FROM`** (a plain variable, optional) is the address it writes from. With it the dashboard shows that address and asks for none. It is never saved with the store.
- **What a message is** stands in headers that Cloudflare passes on as they are: `X-Email-Purpose` (`code`, `order`, `staff`, `service`), `X-Email-Started-By` (`visitor`, `staff`, `app`) and `X-Email-Key`, the same for every try of one message.
- **What a refusal is about** its code says. `E_DAILY_LIMIT_EXCEEDED`: every message waits, and only sign-in codes are still tried. `E_RATE_LIMIT_EXCEEDED`: that one message waits. Either error may carry `until`, when to come back (ISO 8601), and `line`, one sentence for the merchant (a string, or `{ en, bn }`). A waiting message uses up no try.
- **When the service the owner chose cannot send** (a wrong key, a used-up limit, a trial account), sign-in codes and password links go through `EMAIL`. Every other email waits for the chosen service.

### When an owner cannot sign in

A backup code always works. Without one, and without an email that arrives, whoever runs the store has two ways:

- **Send through `EMAIL` again**, whatever the dashboard says. If you fix other settings already, add `email` to that value: the command replaces the whole of it. Once it is taken out again, the owner's choice stands.

```sh
echo '{ "email": { "provider": "" } }' | (cd apps/api && pnpm exec wrangler secret put SCALIUS_SETTINGS)
```

- **Turn off two-step sign-in for one person.** They sign in with their password and turn it on again under **My account**. Run it on the store's database, for D1 with `pnpm exec wrangler d1 execute <database> --remote --command "…"`:

```sql
DELETE FROM two_factor WHERE user_id IN (SELECT id FROM "user" WHERE email = 'owner@yourshop.com');
UPDATE "user" SET two_factor_enabled = 0, two_factor_method = NULL WHERE email = 'owner@yourshop.com';
```

## Live installs

On wherever the host has a Worker Loader (standard), on both Workers, with no flag. Turn them off with `--no-live-installs`, `SCALIUS_LIVE_INSTALLS=0`, or for good with `pnpm plugin live-installs off`. The dashboard then says that a developer adds apps. Locally, `SCALIUS_CAPACITY=standard pnpm dev` runs both Workers with them.

- **Cost:** Cloudflare bills each added app version that runs as one Dynamic Worker a day. An account's first 1,000 a month are included, then $0.002 each a day (checked 2026-12-25). Ten added apps running every day are about 300 a month.
- **Start-up:** an added app loads on its first use in each copy of the Worker; built-in apps have no such step.
- **Security:** an added app runs apart from the store, within its own CPU limit, and reaches only the hosts and the access that a Super Admin approved. A built-in app has no such wall: it is the store's own code, so build one in only from a developer you trust.

First-party apps ship built in and turned off, everywhere. At small capacity every app is built in: `pnpm plugin add`, then deploy.

## Background work

A store has no queue. Work that must survive a failure is a database row first; the request that writes it starts the work after its response, and the cron, every minute, finishes what is still due.

| Work | Durable row | Retry and end |
| --- | --- | --- |
| Notifications | `notification_outbox` | backoff; `dead_lettered` after 8 attempts |
| Events, webhooks, app deliveries | `event_outbox`, `webhook_event_deliveries`, `plugin_event_deliveries` | backoff; `dead_lettered` or `exhausted` after 8 attempts, retried from the dashboard |
| Payment events | `webhook_events` | 6 attempts, 1 to 16 minutes apart; then `failed`, an issue on the order page |
| Sign-in codes | `auth_otp_delivery_receipts` | 3 attempts within about 8 seconds; then the buyer asks for a new code |
| Bulk runs and app jobs | `bulk_runs` | the cron continues from the run's cursor; a job step is tried 3 times; a finished app job is deleted after 90 days |
| Catalogue rebuild, recommendations | cursors in `system_kv` | each drain continues the lap; a recommendation lap starts at most once a day, only after something it reads changed, and once a week anyway |

- A run takes at most its limit (`background.*`) and leaves the rest due. Rows are claimed with a lease and handlers are idempotent, so nothing is sent twice and a crashed run is picked up again.
- Maintenance jobs rotate (`MAINTENANCE_SWEEPS`): at small one job a minute, so each runs about every 20 minutes; at standard every job runs every 15 minutes. The nightly pass has a tick to itself, the first full hour from 02:00 store time on that finds it not done.
- History nothing reads any more is deleted in bounded slices (`packages/core/src/modules/orders/history-retention.ts`), capped a day by `maintenance.retentionRowsPerDay`: 6,000 rows at small, about 6% of its daily writes, and no cap at standard. An order leaves about 13 such rows, and up to 6 more when a courier reports on its parcel, so a small shop near 400 orders a day that uses a courier can fall behind and keep some history longer.

## Large lists

Reading page 500 of a list reads every row before it, so admin orders, products and customers and the public product listings walk by cursor. `total` is exact up to 1,000 rows on every store (`LIST_COUNT_CAP`), or as far as the pages of a list paged by number reach (`lists.countCap`). Above that, and for a search too common to read whole, `total` is a lower bound and `totalIsCapped` is true. A numbered page works below `lists.maxOffset`. A deeper one is a 400 (`page_too_deep`) on the staff lists and an empty page, a 404 on the storefront, on the public listings. A cursor never carries personal data: a sort on names carries the row's id. The contract is `@scalius/shared/pagination`.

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

These need the maintainers' test suite, which also fails when a scheduled job reads more as history grows. On the model of `scripts/capacity-budget.mjs` a small store meets the day's written rows first, at about 400 orders a day (an estimate, not measured live). Costs per operation are in [SCALE.md](./SCALE.md).

After a deploy, watch CPU time of sign-in, checkout and the cron, error 1102, and rows written a day; then run `pnpm ops:check` and `pnpm release:check`.
