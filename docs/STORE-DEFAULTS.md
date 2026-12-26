# Store setup, time zone, units and formatting

The store-wide facts set on a new store, and the rules that keep every surface consistent with them.
Code: `packages/core/src/modules/onboarding` (setup), `packages/core/src/modules/platform/store-defaults.service.ts`,
`@scalius/shared/commerce-time` and `@scalius/shared/locale-format`.

## Store setup

After the first admin, `/admin/welcome` asks for store name, country, currency, language, time zone and
units (Shopify's "Tell us about your store"), with defaults from the country's CLDR data.
`POST /api/v1/admin/settings/store-setup` writes them in one guarded batch: the business document, the
backup market (name, country, language, price increment), the currency and the time zone and units. The
guard accepts only a new store (no order, one market, the backup market still at revision 1), so setup
runs at most once (409 `store_setup_done`); products or delivery methods lock the currency. Setup creates
no tax region and no shipping zone. Headless installs send the same fields as `store` in
`POST /api/v1/setup`. Everything stays editable in Settings.

## A new store in Bangladesh

Setup with Bangladesh as the country is followed by the step for the country's apps (`CountryAppsStep`), so the
store can take a cash-on-delivery order as soon as setup ends. Nothing in it is a demo record: every
value is one a merchant keeps or edits. Products, customers and pages stay empty; the welcome flow then offers sample products, which the merchant may
decline (see Sample products).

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
| Delivery | Inside Dhaka ৳70 (the Dhaka city), Outside Dhaka ৳130 (the rest of Bangladesh), 1–2 and 2–3 days | Bangladesh step's Delivery charges (shown and editable before they are added), the zone template (`@scalius/shared/delivery-zone-templates`) | Settings → Shipping |
| Theme | The default theme; Home's theme step stays open until the merchant publishes it from the editor | Built in | Online store → Theme |

The charges are what a courier charges the merchant for a parcel up to 1 kg (Pathao from ৳60 inside
Dhaka and ৳70 for 0.5–1 kg; Paperfly ৳70 same city, ৳130 rest of the country), so a new store does not
pay part of each delivery. Two charges, not a third for Dhaka's suburbs: Pathao's Dhaka city already
holds Savar, Keraniganj and Ashulia, and two prices are what buyers in Bangladesh expect; the
three-zone setup (Near Dhaka ৳110) stays in Settings → Shipping.

Not seeded, on purpose: a second storefront language (its pages would repeat the untranslated
catalogue until the merchant translates it), policy pages (legal text a merchant has not read must not
go live under the store's name; Settings → Policies links the merchant's own pages, and buyers see a
linked page once it is published) and menus (a menu needs pages and collections to point at).

Local development takes the same step through the same admin operations: `pnpm dev:setup` and
`node scripts/dev-admin.mjs create` (Bangladesh by default) end with the pack and its places on and the
charges added (`scripts/dev-bangladesh-start.mjs`); `--no-bangladesh` skips it, and
`node scripts/dev-admin.mjs bangladesh` runs it again on an existing store (it skips what is done).

## The launch market

A new store is Bangladesh's until setup says otherwise: BD, BDT (৳), English, `Asia/Dhaka`, metric. The
constants live together in `packages/shared/src/store-defaults.ts` (`DEFAULT_STORE_COUNTRY`,
`DEFAULT_STORE_CURRENCY`, `DEFAULT_STORE_LANGUAGE`, `DEFAULT_STORE_TIME_ZONE`), and the currency default,
the business document's country and store setup's fallbacks read them. Changing the launch market is one
edit there, plus the backup market's seed migration.

Checkout readiness asks for Bangladesh places (City, Thana, Area) only when a live delivery rate serves
Bangladesh. A store selling elsewhere, or one whose Bangladesh rate is paused, is not told to load them.

The dashboard has no fallback zone: the session read every page waits for (`/api/auth/dashboard-session`,
the scanner's own) brings the store's time zone and country, so no date is shown or typed before they are
known, and asking for the zone earlier throws (`apps/admin-v2/src/lib/store-time-zone.ts`).

## Sample products

After store setup, a taka store whose staff member may create products, edit them, upload media and create
categories is offered sample products. Accepting loads 44 products, two in each of 22
categories, with one photo each, from DummyJSON (`dummyjson.com`, a free placeholder catalog).

- `GET /api/v1/admin/settings/store-setup/sample-catalog` fetches DummyJSON at that moment (at most 1 MiB,
  10 s) and answers product import items: prices in whole taka (USD × 120, rounded to tens), a compare-at
  price for discounts of 5% or more, SKUs `SAMPLE-…`, stock tracked and zero. Nothing from DummyJSON is
  stored in this repository: its licence is unstated. It answers 409 for a store not in taka, 503 when
  DummyJSON cannot be read.
- On show, never for sale: a sample is active and listed (storefront, theme editor) as sold out; the cart
  check and checkout refuse it as out of stock.
- The dashboard sends the items to `POST …/sample-catalog/products` (the product import, mode create, which
  takes only the sample's own items) and the photos to `POST …/sample-catalog/photos` (the image import).
  The products route records each product it created in `system_kv` (`sample-product:<id>`, at the
  revision it left it); an item the store already had (same SKU or name) is skipped, never recorded, and
  gets no photos. A rerun skips what is already there.
- A sample product is a recorded product whose revision has not moved since (the photo attach moves the
  record with it). The setup guide's product step does not count it, and its count reads only the record,
  never the catalogue. A sample the merchant edits is theirs. Home offers "Remove sample products"
  (`POST …/sample-catalog/trash`, 25 records a call, restorable): unedited samples move to the trash,
  edited ones are kept and reported (`kept`).
- Photos are stored as originals. Cards show the placeholder until an open dashboard tab renders their
  WebP renditions (about a minute for 44 photos); product pages show the original at once.

## Store time zone

An IANA zone, the merchant calendar: report buckets, date filters, exports, invoices, cron schedules, the
nightly pass (from 02:00 store time on) and every displayed date. It lives in the `platform` document beside the
units, so Worker entry already has it (no extra read). A missing value reads as `Asia/Dhaka`, metric,
grams, so older stores behave as before.

- Calendar math uses `Intl` for the zone; a day can be 23, 24 or 25 hours; no code uses a fixed offset.
- SQL buckets (`merchantDaySql`) write each offset change in the range as integer literals in a `CASE`,
  so the statement binds nothing more and runs the same on D1, Turso and PostgreSQL.
- Changing the zone keeps order instants; reports regroup them.

## Units

Weights are stored in grams. The unit system and weight unit change only how the dashboard shows and
accepts them. Courier settings keep the courier's own unit, because the courier's API defines it.

## Formatting and the week

`@scalius/shared/locale-format` is the one formatting layer; `scripts/check-source-policies.mjs` rejects
an `Intl` formatter or `toLocaleString` elsewhere. Locales come from the reader's language and the store
country (the backup market's). English in Bangladesh writes numbers as `en-IN` (lakhs), because CLDR has
no English for Bangladesh, and dates as `en-BD`; Bangla uses Bangla digits and says the
part of the day before the hour ("রাত ৯:০৫"; Intl has no Bangla AM/PM). The first day of the week is CLDR's for the country, in date pickers and in SQL week
buckets. Right-to-left languages set `dir="rtl"`.
