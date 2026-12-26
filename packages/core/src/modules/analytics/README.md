# Analytics

The analytics domain manages third-party analytics scripts, checks provider readiness, serves the dashboard Home statistics and runs the Analytics overview and reports.

## Where it fits

- `index.ts` is the server API. `browser.ts` is the closed browser entry (`analytics.validation.ts` and `analytics-scripts.ts`, both pure).
- Money is integer minor units until the API converts it once (`fromMinor`).

## Analytics scripts

Table `analytics`. `location` is `head`, `body_start` or `body_end`. Types: `google_analytics`, `google_tag_manager`, `facebook_pixel`, `tiktok_pixel`, `cloudflare_web_analytics`, `custom`. Scripts are trusted admin code. The dashboard page is Settings > Integrations (`/admin/settings/integrations`).

### Lifecycle

- Every write after create sends `expectedRevision`. A stale revision returns 409.
- A new script is inactive. Creating an active script, or changing `isActive`, needs `analytics.toggle` (`AnalyticsLifecycleAuthority.canToggle`).
- Trash deactivates a script. Restore brings it back inactive. Permanent delete works only on a trashed script.
- A second active script of the same non-custom type returns 409 unless the request sets `allowDuplicateProvider`.
- `listAnalyticsScripts` returns safe summaries without `config`: the provider identifier (Cloudflare tokens masked) and a readiness state (`ready`, `ready_to_activate`, `draft`, `blocked`, `trashed`). It pages with `page` and `limit` (default 20, at most 100). The full snippet is only at `GET /api/v1/admin/analytics/{id}/source`.

### Checks on active scripts

The create, update and toggle paths run these checks. The public readers run them again before injection, so a legacy row cannot inject a bad snippet. Inactive drafts skip them.

| Type | An active script needs |
|---|---|
| `google_analytics` | A `G-` measurement ID and a `gtag` signal (not a GTM snippet) |
| `google_tag_manager` | A `GTM-` container ID (add the noscript iframe as a separate `body_start` custom snippet) |
| `facebook_pixel` | A numeric `fbq('init', '<id>')` |
| `tiktok_pixel` | `ttq.load('<id>')`, or the `events.js` URL with `sdkid=` |
| `cloudflare_web_analytics` | A site token, or the official beacon snippet |

An active script refuses placeholder values (`G-XXXX`, `GTM-XXXX`, `PIXEL_ID`, `YOUR_..._PIXEL_ID`, `YOUR_CLOUDFLARE_WEB_ANALYTICS_TOKEN`).

### Delivery

- Google Analytics, Tag Manager, Facebook Pixel and TikTok Pixel always run through Partytown (a web worker), even if a legacy row stores `use_partytown = false`. A `custom` script chooses (default on).
- Cloudflare Web Analytics runs on the main thread. The service canonicalizes a token or a pasted beacon to the platform-generated snippet (`src` `https://static.cloudflareinsights.com/beacon.min.js`, `data-cf-beacon='{"token":"..."}'`). The token must match `^[A-Za-z0-9_-]{8,128}$`.
- Partytown fetches go through the storefront's own `/api/ptproxy` (`apps/storefront/src/pages/api/ptproxy.ts`), a fixed four-host list. The API has no proxy: an open proxy on the API/dashboard address would let a trusted host's files run as the dashboard.
- The storefront layout read returns the active, injectable scripts, with Cloudflare snippets normalized and Partytown scripts rewritten. It depends on `deps.analytics()` (kind `an`), so any write to `analytics` advances the dependency.

### Provider readiness

`getAnalyticsProviderHealth()` serves `GET /api/v1/admin/analytics/health`. It reads the `analytics` rows and the `meta_conversions` document, and reads the Meta access token strictly with `CREDENTIAL_ENCRYPTION_KEY`. It never calls a provider, sends a test event or returns a snippet or token.

- Server status: Meta CAPI is `ready`, `blocked` or `not_configured`. Google Analytics, Tag Manager and TikTok are browser only (`not_configured`). Cloudflare and `custom` are `not_applicable`.

`GET /api/v1/admin/settings/meta-conversions` adds a `pixelParity` diagnostic (a warning, never a block on save). It compares the saved CAPI Pixel ID with the numeric IDs in `fbq('init', '<id>')` of active snippets (statuses: `meta-pixel-parity.ts`). The parser ignores `window.fbq`, placeholder IDs, `fbq('track', ...)` and noscript images.

The storefront's browser events (posted to `/api/shop-events`, which checks the buyer's consent and calls `POST /api/v1/meta/events`) and their fail-closed circuit are in `packages/core/src/integrations/meta/`.

## Tracking consent and server events

Audit spec §3.10 (slice S4). The rules live in `@scalius/shared/tracking-consent`; the settings documents and senders in `packages/core/src/integrations/tracking/` (signals, deliveries, settings), `integrations/ga4/` and `integrations/tiktok/`.

### Consent

- **Regime.** A market that sells to any EEA, UK or Swiss country is opt-in: nothing that needs consent runs until the buyer agrees. Other markets follow the `tracking_consent` document's `otherRegions`: `notice` (default; tags run until the buyer refuses), `opt_in` or `link_only` (no banner, only "Your privacy choices"). The page's regime is its market's (URL presence); a server sender uses the order's shipping (else billing) country.
- **Categories.** Analytics: GA4 and Tag Manager. Marketing: Meta and TikTok pixels and their server events. Sale of data: sharing with ad partners (Meta Limited Data Use, TikTok `limited_data_use` when refused). Global Privacy Control (`Sec-GPC`, `navigator.globalPrivacyControl`) denies marketing and sale of data.
- **Storefront.** `components/consent/`: the head boot script (folded into the runtime globals, before Partytown) reads the `scalius_consent` cookie (`v1-a<0|1>-m<0|1>-s<0|1>`, 180 days) and GPC, publishes `window.__scaliusConsent`, pushes Google Consent Mode v2 defaults (`ad_storage`, `analytics_storage`, `ad_user_data`, `ad_personalization`, `wait_for_update: 500`) before any tag, and marks `<html data-consent-banner>` so the banner paints with the page. Meta and TikTok snippets (and any script that loads them) wait for marketing consent, Google's for measuring or marketing, custom code for the category in its `consent_type` (`necessary` runs at once, none waits as marketing): a waiting script is rendered inside `<template data-scalius-consent="…">`, its `<noscript>` removed, and reaches the page once its category is granted; revoking calls `fbq('consent','revoke')` and `ttq.revokeConsent()`. Click ids from the landing URL stay in memory until marketing is granted. The HTML never depends on the cookie, so pages stay cached per market (`set:tracking_consent:document`).
- **Banner.** Code-owned, theme-tokened, fixed at the bottom (no layout shift, small text so it is never the LCP element), keyboard reachable, en and bn copy. It shows only when a tag or a server destination needs consent.

### Server events

| Funnel step | Meta (Pixel / CAPI) | GA4 (gtag / Measurement Protocol) | TikTok (ttq / Events API) | Event id |
|---|---|---|---|---|
| Product view | ViewContent B+S | view_item B | ViewContent B+S | shared random |
| List view | ViewContent B | view_item_list B | none | shared random |
| Search | Search B+S | search B | Search B+S | shared random |
| Add to cart | AddToCart B+S | add_to_cart B | AddToCart B+S | shared random |
| Begin checkout | InitiateCheckout B+S | begin_checkout B | InitiateCheckout B+S | shared random |
| Payment info | AddPaymentInfo B+S | add_payment_info B | AddPaymentInfo B+S | shared random |
| Purchase | Purchase B + S (outbox) | purchase B + S (deliveries) | Purchase B + S (deliveries) | `Purchase:<orderId>`; GA4 `transaction_id` |
| Refund | none | refund S | none | `refund:<paymentId>` |
| Newsletter | Lead B+S | generate_lead B | SubmitForm B+S | shared random |
| Account created | CompleteRegistration B+S | sign_up B | CompleteRegistration B+S | `CompleteRegistration:<customerId>` |

B: browser, S: server. TikTok's purchase is `Purchase` (`CompletePayment` is retired: "About Standard Events in TikTok Ads Manager", ads.tiktok.com/help/article/standard-events-parameters). Browser S events go through `POST /api/v1/meta/events`, which sends to Meta and, under its own circuit (`tiktok-events:browser-events:circuit`), to TikTok; both need marketing consent in the browser. TikTok's pixel identifies the buyer (`ttq.identify` with SHA-256 email, E.164 phone and customer id) before the purchase.

- **Items and purchases.** Meta and TikTok events name items by product id with `product_group`, the catalog feed's `item_group_id`; GA4 names the variant. A purchase is a placed order, paid or not.
- **Snapshot.** The checkout commit writes `order_tracking_signals` in the order batch when Meta CAPI, GA4 MP or TikTok Events API is on: the consent snapshot, `fbp`, `fbc`, `_ttp`, `ttclid`, the `_ga` client and session ids, `gclid`, IP and user agent (advertising ids, IP and UA only with marketing, GA ids only with analytics). The storefront's checkout proxy reads them from the buyer's own request. It is not an event fact, and the cron purges it after 8 days. Cost: one statement and one row; two statements and up to three rows when GA4 or TikTok is owed a purchase (same D1 call).
- **Meta Purchase** (outbox) adds fbp, fbc, IP and UA to the hashed contact, reports the commit time as `event_time`, and is skipped (`consent_denied`) when the snapshot denies marketing. An order without a snapshot follows its country's default.
- **GA4 and TikTok deliveries** (`tracking_deliveries`, unique per destination and dedup key): the purchase is sent once per order after the commit (a hosted payment after its confirmation, else the hourly re-check), retried with backoff by the cron's `tracking_outbox_flush` job (one D1 call with Meta's due rows when idle). A confirmed refund of an order whose GA4 purchase was sent queues the GA4 refund (trigger on `order_payments`). GA4 uses the `_ga` client id (else a stable per-order id), `session_id`, `user_id`, `timestamp_micros` within 72 hours and `consent.ad_user_data`/`ad_personalization`.
- **Settings and test mode.** `GET`/`POST /api/v1/admin/settings/tracking` (`dashboard.tracking.get`/`update`; `analytics.view`/`analytics.edit`): the banner, GA4 (`measurementId`, `apiSecret` encrypted, `debugMode` sends to the validation server) and TikTok (`pixelCode`, `accessToken` encrypted, `testEventCode`). Meta's test event code stays in `meta_conversions`.
- **Health.** `GET /api/v1/admin/analytics/tracking-health` (`dashboard.analytics.tracking_health`, `analytics.view`): the last 24 hours per destination (configured, test mode, events sent/failed/skipped/pending, purchases skipped by consent, match-signal counts, latest error) and across orders (consent outcomes, match-signal coverage in percent). Counts only. `POST /api/v1/admin/analytics/test-event` (`dashboard.analytics.send_test_event`, `analytics.edit`) sends one test event: Meta and TikTok under their test event code, GA4 to the validation server.

## Home statistics

Home's sales numbers (total sales, orders, average order value, return-to-sender rate, trend) come from the Analytics overview for staff with `dashboard.analytics`. The two reads below serve the agent cards and the recent-order feed. Their orders and revenue are the overview's orders and total sales, read through the same sealed buckets and order facts (`salesOverTimeSql`).

- `getDashboardHomeSummary(db, recentOrderLimit, timeZone)`: current-month and last-month orders and revenue, growth and the newest orders. A limit of `0` skips the order feed. The route uses 11.
- `getDailyActivityData(db, days, timeZone)`: per merchant day `date`, `orders`, `revenue`, `newCustomers` (customers whose first sales order fell on that day), zero-filled. `days` is 1 to 90.
- The route returns every revenue value as `null` without `dashboard.analytics`, and an empty order feed without `orders.view`.

## Analytics overview and reports

The Analytics page, its reports and Home's sales numbers all read `reports/`. Every sales figure comes from the projection (`analytics_order_facts` and its sealed day buckets): the overview, each report and Home sum the same measures (`analyticsFactMeasureSql`), so a word has one meaning on every surface. Only the reports by product go back to the order lines (`salesLinesCtes`), and a row of their own holds what no line can explain. `reports/agreement.d1.test.ts` and its PostgreSQL twin recount a random store history from the orders in plain TypeScript and compare every surface with it.

The report catalog (ids, columns, types, default sorts) is `packages/shared/src/analytics-reports.ts`. Periods, presets, comparisons and buckets are `packages/shared/src/analytics-period.ts`.

### Which orders count

- **Sales orders:** not deleted, placed in the range on the store calendar, booked in the report (store) currency (`shop_currency`), and not `incomplete` or `cancelled`. An `incomplete` order is a hosted payment the buyer never finished. Every sales figure, rate and breakdown reads these orders.
- **Cancelled orders** count only in the cancellation rate. Most COD cancellations never shipped, so counting them would inflate gross sales and returns alike.
- **Presentment currencies:** an order placed in another market currency (`currency_code` differs from `shop_currency`) is a sales order. Its monetary measures convert to shop currency at the order's locked FX rate (`shopMinorSql`).
- **Other store currencies:** an order whose `shop_currency` is not the report currency counts only in `otherCurrencyOrders`, never summed or converted.
- **Test orders:** the schema has no test-order marker. Sandbox gateway orders count as real ones.

### Metric definitions

Per line of a sales order:

| Measure | Definition |
|---|---|
| Gross sales | `line_subtotal_minor`, less the line's included tax when prices include tax. Gift-card lines are excluded everywhere. |
| Discounts | The line's discount allocation. Shipping discounts reduce shipping instead. |
| Returns | One definition, `orderGivenBackText`. A reversed order (`returned` or `refunded`): all of gross - discounts. Once any money went back (`orderMoneyBackSql`: the total less what the store holds and is still owed, so not the return of a payment that came twice): that money converted to shop currency, less the tax of the accepted returned goods, at most gross - discounts. Until then: the share of gross - discounts for units in accepted return cases (`approved`, `receiving`, `completed`; `approved_quantity`, capped at the line quantity), floored to the minor unit. So once money went back, total sales is what the store kept and is still owed. |
| Net sales | Gross - discounts - returns |
| Taxes | Line tax less its returned share, plus shipping and charge tax (order tax - every line's tax), less what a refund gave back beyond the merchandise, the shipping and the charges. None on a reversed order. |
| Shipping | Shipping charged - shipping discount (order discount - every line's discount) - included shipping tax - what a refund gave back beyond the merchandise. Zero on a reversed order. |
| Other charges | What apps added to the order (`order_charges`: a cash fee, a gift box) - their included tax - what a refund gave back beyond the merchandise and the shipping. Zero on a reversed order. Never merchandise. |
| Total sales | Net sales + shipping + other charges + taxes |
| Net items sold | Quantity - returned quantity |
| Average order value | (Gross - discounts) / orders, rounded to the minor unit |
| Refunded | Confirmed refunds (`order_payments` with `payment_type = 'refund'` and `status = 'refunded'`) on the period's placed orders, cancelled ones included. The overview converts an order's refunds to the shop currency together, the payment and refund reports each one, so an order in another currency with several refunds can differ by a minor unit. They leave sales through Returns. A money refund is not itemised, so the reports by product, variant, category and brand, by tax class and of profit show the part no returned unit explains in one row, "Refunds not tied to a product" (`__beside_goods`), and still add up to the overview. The collection report has no such row: its rows overlap and have no total. |

Customers (identity is the customer record; an order without one is its own customer):

- **New:** no sales order before the range starts. **Returning:** one or more before it.
- **Repeat purchase rate:** customers with two or more sales orders through the range end, divided by customers in the range.
- **New customers over time:** a customer is new in the bucket of their first sales order ever, in any store currency (`readCustomersByBucket`, Home's too).

Cash on delivery:

- **COD share:** COD sales orders / sales orders.
- **Returned to sender (RTS):** a COD sales order `returned` or `refunded` whose COD tracking is not `collected`.
- **RTS rate:** RTS / (RTS + COD orders delivered). Delivered means cash collected or status `delivered` or `completed`. Parcels still out are left out.
- **Cancellation rate:** cancelled / (sales orders + cancelled).

### Attribution and time

- Every figure belongs to the order's placement day on the store calendar: the store time zone, daylight saving included ([STORE-DEFAULTS.md](../../../../../docs/STORE-DEFAULTS.md)). That includes later returns and refunds, so a period's numbers move as its orders resolve, and they reconcile with the Orders list filtered by date.
- A range is at most 731 days. Day buckets work up to 92 days, so an overview fits one 64 KB agent response. Longer ranges use weeks (starting on the store country's CLDR first day: Sunday in Bangladesh, `docs/STORE-DEFAULTS.md`) or calendar months.
- The comparison is the same number of days just before, or the same days a year earlier (29 February becomes 28 February).
- A request without dates reads the last 30 days (presets: `analytics-period.ts`). Snapshot reports (stock) read the store as it is now.

### Reports

The catalog has 26 reports in six categories (`sales`, `customers`, `inventory`, `finance`, `operations`, `profit`). Populations that carry a rule:

| Report | Population and notes |
|---|---|
| Sales over time; by channel, payment method, city, delivery zone, location | Order-level measures. The delivery zone is the one the order's shipping method belongs to now; an order that ships with no rate (the order desk, Facebook) is in its address's zone by checkout's rule (area, else thana, else city; outside Bangladesh the longest postal prefix, else the region, else the country). `__no_delivery`, `__pickup`, `__unknown` (no zone covers the address), `__everywhere_else` (a rate without a zone, only from before migration 0114) name the rest. Location is the fulfilment location, else the default. |
| Sales by product, variant, category, brand | Line-level measures up to net sales, plus the row for refunds not tied to a product. Category and brand are the product's today. Orders do not add up over rows. |
| Sales by collection | Today's membership (manual products, dynamic categories). At most 200 collections or 5,000 membership pairs (`collections_capped` note). Rows overlap. |
| Sales by discount | Per promotion and code, including shipping discounts. Discounts with no promotion (manual, app) form one `__manual` row. Only the discount adds up: an order with two promotions is in both rows. |
| Top customers | Needs `customers.view` (names and phones). |
| Stock by location, Stock on hand | Live SKUs' `inventory_levels`, retail value at the SKU price. |
| Low stock | Tracked SKUs that need restock (`buildNeedsRestockCondition` in `products/low-stock-policy.ts`), with the pace of net units sold. |
| Sell-through | Net units sold in the range / (sold + on hand now). Starting stock is not recorded, so the denominator uses stock now. |
| Payments | Payment records of all orders placed in the range, including cancelled and unfinished. |
| Refunds | Refunds of the orders placed in the range, cancelled ones included, unfinished ones not: the overview's Refunded. |
| Cash on delivery | COD sales orders by where the cash stands. Outstanding is the balance due on orders that can still be collected. |
| Gift cards | Liability now (active, unexpired balance), unusable balance, cards issued in the range, amount redeemed on the range's orders (net of releases). |
| Taxes | Kept tax by line tax class, plus shipping, other charges and the refunds not tied to a product. |
| Delivery performance | Parcels of the range's orders by courier. Rates use parcels with an outcome. |
| Abandoned checkouts | Checkouts started in the range. Recovered means a sales order from the same phone within 7 days of the buyer's last activity; an order recovers one checkout, the latest before it, and counts at its total sales. Finished checkouts are deleted at once. Rows are kept 30 days (`abandoned_retention` note). |
| Profit by product | Uses `order_items.unit_cost_minor`, the SKU cost a trigger snapshots when the line is inserted (migration 0109). Lines without a cost are left out of cost and profit. A sold unit costs the store unless it is back on the shelf, or never left (`unitsCostedSql`, order-kernel): one that came back damaged, or was refunded and never sent back, still does. "Items after returns" counts those units. Coverage shows how much was costed. Apps read the same figures order by order (`order_margins.list`, `reports/order-margins.ts`). |

### Access

- The overview and every report need `dashboard.analytics` ("View Analytics").
- Reports that name customers also need `customers.view`. Profit reports also need `products.view_costs`. The catalog marks a report unavailable with `customer_access` or `cost_access`, and the route returns 403 for it.
- A CSV export is private (`Cache-Control: private, no-store`), has at most 10,000 rows and 16 MB, and ends with a totals row. Headers `X-Export-Limited` and `X-Export-Truncated-By` tell when it stopped early. The request carries only the report id, dates and sort.

### Boundedness

- The overview reads the sealed days of both periods, then sends one batch (one D1 round trip) of three statements, each covering both periods with rows tagged by period: the dimension groups (sealed day buckets plus exact facts, with the current zone and location labels joined), the daily sales (quarter-hour buckets plus exact facts) and the customers (one row of per-period sums). TypeScript adds the groups into totals and breakdowns, so no statement re-reads another's rows. Detailed reports use one statement per page. Collection membership travels as one JSON parameter.
- No statement comes near the limit SQLite 3.54.1 put on CTE expansion (it refused a statement that expanded a CTE reference after allocating 100 cursors, D1's expression-depth limit; it refused the old one-statement overview). `analytics-statement-size.test.ts` prepares every statement the module issues and fails above 60 CTE cursors (`testing/statement-size.ts`; 30 for the overview, which measures 19, 11 and 7); the live reports measure at most 38, the drift and repair statements at most 47. A relation used twice is written once, because each reference expands its whole chain again.
- Reports by order dimension and the overview read only buckets and facts, never the order ledger. The reports by product read the lines of the range's facts.
- A report page computes every group (window totals) and pages with `ORDER BY`, `LIMIT` and `OFFSET`: at most 100 rows a page and 10,000 deep. An export is one read of up to 10,000 rows. These lists use page numbers, not cursors.
- Sales over time reads the same quarter-hour totals and exact facts as the overview; the breakdowns by channel, payment method, city, delivery zone and location read its dimension buckets.
- The projection (`@scalius/database/analytics-rollup`, migration 0146): one `analytics_order_facts` row per order holds the order's own state (eligibility, FX rate and shift, converted shipping/discount/tax, refunds, COD collection) and running sums of its lines, each line converted on its own. A write moves only the sums its changed rows feed: O(changed rows), never a whole-order recompute (only an FX rate or tax-mode change reconverts every line). Measures derive on read (`analyticsFactMeasureSql`), so one formula serves readers, sealing and drift checks.
- `analytics_sales_buckets` (full UTC days by dimension, quarter-hour totals) count only for days in `analytics_sealed_days`. The `analytics_seal` sweep builds finished days from their facts; a later write to a fact of a sealed day deletes its seal, and readers take unsealed days from facts. No request writes a bucket, so concurrent checkouts share no projection row on any provider.
- Customer counts stay exact: the range's identities come from the covering date index, and each one's earlier sale is one probe of the identity index. Identity is the customer record, else the order itself: no phone number reaches the projection, and orders without a customer never merge.
- `maintainDerivedProjections` (API `scheduled/derived-projections.ts`, nightly and the `dashboard.derived_projections.maintain` operation) compares a sample of facts, sealed days, recommendation pairs, inbox counters and discount code uses with their sources and repairs drift; `rebuild` walks every order in id chunks.
- Monetary SQL explicitly preserves half-away FX rounding and integer partial-return division on all providers (`round(expr, 0)` and integer accepted-quantity sums).
- `reports/reports.scale.test.ts` loads a generated store and fails on a full scan of `orders`, `order_items`, `order_payments`, `order_return_lines`, `cod_tracking`, `delivery_shipments` or `customers`, or on an orders index entered on `deleted_at` alone. For a measured run:

```bash
ANALYTICS_SCALE_ORDERS=100000 ANALYTICS_SCALE_RUNS=3 ANALYTICS_SCALE_OUT=/tmp/analytics-scale.json \
  pnpm exec vitest run packages/core/src/modules/analytics/reports/reports.scale.test.ts --testTimeout=600000
```

The overview gate checks bounded fact/bucket plans and exact parity with the pre-rollup SQLite source query (mutations, an empty store, every range shape, overlapping comparison periods, other currencies and zones). Its opt-in benchmark writes one disposable file-backed store, reports backfill time/storage, reopens SQLite for each first read, checks month/year comparisons, and measures 99-line writes plus a 500-line stress case (one fact write per line):

```bash
ANALYTICS_SCALE_ORDERS=1000000 ANALYTICS_SCALE_RUNS=1 ANALYTICS_SCALE_OUT=/tmp/analytics-rollup.json \
  pnpm exec vitest run packages/core/src/modules/analytics/reports/overview-rollup.benchmark.test.ts --maxWorkers=1
```

Fresh SQLite connections clear the connection page cache; the OS cache remains uncontrolled. The <=300 ms SQL gate does not replace first-request Worker HTTP timings or the browser harness.
