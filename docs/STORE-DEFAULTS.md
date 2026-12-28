# Store setup, time zone, units and formatting

The store-wide facts set on a new store, and the rules that keep every surface consistent with them.
Code: `packages/core/src/modules/onboarding` (setup), `packages/core/src/modules/platform/store-defaults.service.ts`,
`@scalius/shared/commerce-time` and `@scalius/shared/locale-format`.

## Store setup

After the first admin, `/admin/welcome` asks for store name, country, currency, language, time zone and
units, with defaults from the country's CLDR data. `POST /api/v1/admin/settings/store-setup` writes them
in one guarded batch: the business document, the backup market (name, country, language, price
increment), the currency, the time zone and the units. The guard accepts only a new store (no order, one
market, the backup market still at revision 1), so setup runs at most once (409 `store_setup_done`).
Products or delivery methods lock the currency. Setup creates no tax region and no shipping zone.
Headless installs send the same fields as `store` in `POST /api/v1/setup`. Everything stays editable in
Settings.

## A new store in Bangladesh

Setup with Bangladesh as the country is followed by a step for the country's apps (`CountryAppsStep`), so
the store can take a cash-on-delivery order as soon as setup ends. Nothing in it is a demo record: every
value is one a merchant keeps or edits.

| What | Value | Where it lives | Editable in |
| --- | --- | --- | --- |
| Currency | BDT, sign `৳`, whole taka | Store setup (country's CLDR currency) | Settings → Store details |
| Time zone, units | `Asia/Dhaka`, metric, kg | Store setup | Settings → Store details |
| Store language | English or Bangla, the merchant's choice | Store setup (the root presence) | Settings → Languages |
| Market | Bangladesh, one country | Store setup (backup market) | Settings → Markets |
| Checkout contact | Phone required (Bangladesh numbers, `+880`), email optional | Built-in defaults (`customer_auth`, phone countries from the selling markets) | Settings → Customer accounts |
| Payment | Cash on delivery on | Built-in default (no saved payment methods means `cod`) | Settings → Payments |
| Tax | None (no tax region) | Store setup creates none | Settings → Taxes |
| Bangladesh pack | Active; Bangladesh places on; bKash, SSLCommerz, couriers, SMS and fraud checks off until turned on with their keys | Bangladesh step (activation asks no access; each feature asks its own) | Apps → Bangladesh pack |
| Places | The pack's dataset (66 cities, 1,258 thanas, 10,226 areas), active as the dataset marks them | The places feature's background load | Settings → Bangladesh places |
| Delivery | Inside Dhaka ৳70 (the Dhaka city), Outside Dhaka ৳130 (the rest of Bangladesh), 1–2 and 2–3 days | The step's Delivery charges (shown and editable before they are added), from `@scalius/shared/delivery-zone-templates`, which says why these two | Settings → Shipping |
| Theme | The default theme; Home's theme step stays open until the merchant publishes it from the editor | Built in | Online store → Theme |

Not seeded, on purpose: a second storefront language (its pages would repeat the untranslated catalogue),
policy pages (legal text a merchant has not read must not go live under the store's name) and menus (a
menu needs pages and collections to point at).

Local development takes the same step: `pnpm dev:setup` and `node scripts/dev-admin.mjs create` end with
the pack and its places on and the charges added (`scripts/dev-bangladesh-start.mjs`). `--no-bangladesh`
skips it, and `node scripts/dev-admin.mjs bangladesh` runs it on an existing store, skipping what is done.

## The launch market

A new store is Bangladesh's until setup says otherwise: BD, BDT (৳), English, `Asia/Dhaka`, metric. The
constants are in `packages/shared/src/store-defaults.ts`; changing the launch market is one edit there,
plus the backup market's seed migration.

Checkout readiness asks for Bangladesh places only when a live delivery rate serves Bangladesh.

The dashboard has no fallback zone: the session read every page waits for brings the store's time zone and
country, and asking for the zone earlier throws (`apps/admin-v2/src/lib/store-time-zone.ts`).

## Sample products

After store setup, a taka store whose staff member may create products, edit them, upload media and create
categories is offered sample products: 44 products, two in each of 22 categories, with one photo each,
fetched from DummyJSON (`dummyjson.com`, a free placeholder catalog) at that moment. Nothing from it is
stored in this repository, because its licence is unstated. Code:
`packages/core/src/modules/onboarding/sample-catalog.service.ts`.

- **On show, never for sale.** A sample is active and listed as sold out (stock tracked, zero); the cart
  check and checkout refuse it as out of stock.
- **A sample stays a sample until it is edited.** Each created product is recorded at the revision setup
  left it. The setup guide's product step does not count samples. An item the store already had (same SKU
  or name) is skipped and never recorded; a rerun skips what is there.
- **Removing them** (Home, "Remove sample products") moves unedited samples to the trash, 25 a call,
  restorable. Edited ones are the merchant's: kept and reported.
- The offer answers 409 for a store not in taka and 503 when DummyJSON cannot be read. Prices are
  USD × 120, rounded to tens of taka; a discount of 5% or more becomes a compare-at price.
- Photos are stored as originals. Cards show the placeholder until an open dashboard tab renders their
  WebP renditions (about a minute for all).

## Store time zone

An IANA zone, the merchant calendar: report buckets, date filters, exports, invoices, cron schedules, the
nightly pass (from 02:00 store time on) and every displayed date. It lives in the `platform` document
beside the units, so Worker entry already has it. A missing value reads as `Asia/Dhaka`, metric, grams.

- Calendar math uses `Intl` for the zone. A day can be 23, 24 or 25 hours; no code uses a fixed offset.
- SQL buckets (`merchantDaySql`) write each offset change in the range as integer literals in a `CASE`, so
  the statement binds nothing more and runs the same on D1, Turso and PostgreSQL.
- Changing the zone keeps order instants; reports regroup them.

## Units

Weights are stored in grams. The unit system and weight unit change only how the dashboard shows and
accepts them. Courier settings keep the courier's own unit, because the courier's API defines it.

## Formatting and the week

`@scalius/shared/locale-format` is the one formatting layer; `pnpm lint` rejects an `Intl` formatter or
`toLocaleString` elsewhere. Locales come from the reader's language and the store country (the backup
market's). English in Bangladesh writes numbers as `en-IN` (lakhs), because CLDR has no English for
Bangladesh, and dates as `en-BD`. Bangla uses Bangla digits and says the part of the day before the hour
("রাত ৯:০৫"; Intl has no Bangla AM/PM). The first day of the week is CLDR's for the country, in date
pickers and in SQL week buckets. Right-to-left languages set `dir="rtl"`.
