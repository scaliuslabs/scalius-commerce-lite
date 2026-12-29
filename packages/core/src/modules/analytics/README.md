# Analytics

Third-party tracking scripts and their readiness, tracking consent and server events, the numbers on the dashboard Home, and the Analytics overview and reports. `index.ts` is the server API; `browser.ts` is the closed browser entry. Money is integer minor units until the API converts it once (`fromMinor`).

## Analytics scripts

Table `analytics`. `location` is `head`, `body_start` or `body_end`. Scripts are trusted admin code.

- Every write after create sends `expectedRevision`; a stale one returns 409.
- A new script is inactive. Creating an active script, or changing `isActive`, needs `analytics.toggle`. Trash deactivates a script and restore brings it back inactive. Permanent delete works only on a trashed script.
- A second active script of the same non-custom type returns 409 unless the request sets `allowDuplicateProvider`.
- `listAnalyticsScripts` returns summaries without `config` (Cloudflare tokens masked). The full snippet is only at `GET /api/v1/admin/analytics/{id}/source`.

An active script passes these checks, and refuses placeholder values (`G-XXXX`, `PIXEL_ID` and the like). The public readers run them again before injection. Inactive drafts skip them.

| Type | An active script needs |
|---|---|
| `google_analytics` | A `G-` measurement ID and a `gtag` signal (not a GTM snippet) |
| `google_tag_manager` | A `GTM-` container ID (add the noscript iframe as a separate `body_start` custom snippet) |
| `facebook_pixel` | A numeric `fbq('init', '<id>')` |
| `tiktok_pixel` | `ttq.load('<id>')`, or the `events.js` URL with `sdkid=` |
| `cloudflare_web_analytics` | A site token (`^[A-Za-z0-9_-]{8,128}$`), or the official beacon snippet |
| `custom` | Nothing |

Delivery:

- Google Analytics, Tag Manager, Facebook Pixel and TikTok Pixel always run through Partytown (a web worker), whatever `use_partytown` says. A `custom` script chooses (default on). Cloudflare Web Analytics runs on the main thread, from the snippet the platform generates for its token.
- Partytown fetches go through the storefront's own `/api/ptproxy`, a fixed four-host list. The API has no proxy: an open proxy on the API/dashboard address would let a trusted host's files run as the dashboard.
- Any write to `analytics` advances `deps.analytics()`, which the storefront layout read depends on.

`getAnalyticsProviderHealth()` (`GET /api/v1/admin/analytics/health`) judges the scripts and the Meta CAPI settings. It never calls a provider and never returns a snippet or token. It does not know the GA4 and TikTok server settings: ask tracking health (below) for those. `GET /api/v1/admin/settings/meta-conversions` adds `pixelParity`, a warning (never a block on save) when the saved CAPI Pixel ID is not the one in an active snippet.

## Tracking consent and server events

The rules live in `@scalius/shared/tracking-consent`; the settings documents and senders in `packages/core/src/integrations/tracking/`, `integrations/meta/`, `integrations/ga4/` and `integrations/tiktok/`.

### Consent

- **Regime.** A market that sells to any EEA, UK or Swiss country is opt-in: nothing that needs consent runs until the buyer agrees. Other markets follow the `tracking_consent` document's `otherRegions`: `notice` (default; tags run until the buyer refuses), `opt_in` or `link_only` (no banner, only "Your privacy choices"). The page's regime is its market's (URL presence); a server sender uses the order's shipping (else billing) country.
- **Categories.** Analytics: GA4 and Tag Manager. Marketing: Meta and TikTok pixels and their server events. Sale of data: sharing with ad partners (Meta Limited Data Use, TikTok `limited_data_use` when refused). Global Privacy Control denies marketing and sale of data.
- **Storefront** (`components/consent/`). The head boot script reads the `scalius_consent` cookie (180 days) and GPC, and pushes Google Consent Mode v2 defaults before any tag. A script that needs consent is rendered inside `<template data-scalius-consent="…">` and reaches the page once its category is granted; custom code waits for the category in its `consent_type` (`necessary` runs at once, none waits as marketing). Click ids from the landing URL stay in memory until marketing is granted. The HTML never depends on the cookie, so pages stay cached per market.
- **Banner.** Code-owned, in en and bn. It shows only when a tag or a server destination needs consent.

### Server events

The browser sends each funnel event to its pixels and, except a list view or a purchase, to `POST /api/shop-events`, which checks the buyer's consent and calls `POST /api/v1/meta/events` for Meta and, under its own circuit, TikTok. GA4 gets funnel events from the browser only. The server also reports purchases (Meta, GA4, TikTok) and refunds (GA4 only) itself, from the order.

- **One event, one id.** The browser and the server send the same id: a random one for a funnel step, `Purchase:<orderId>` (GA4: `transaction_id`), `CompleteRegistration:<customerId>`, `refund:<paymentId>`.
- **Items.** Meta and TikTok events name items by product id with `product_group`, the catalog feed's `item_group_id`; GA4 names the variant. A purchase is a placed order, paid or not. TikTok's is `Purchase` (`CompletePayment` is retired).
- **Snapshot.** The checkout commit writes `order_tracking_signals` in the order batch when a server destination is on: the consent, click and client ids, IP and user agent (advertising ids, IP and UA only with marketing, GA ids only with analytics), read from the buyer's own request. The cron purges it after 8 days.
- **Meta Purchase** goes through the outbox. It is skipped (`consent_denied`) when the snapshot denies marketing; an order without a snapshot follows its country's default.
- **GA4 and TikTok** go through `tracking_deliveries` (unique per destination and dedup key): the purchase once per order after the commit (a hosted payment after its confirmation, else the hourly re-check), retried with backoff by the `tracking_outbox_flush` job. A confirmed refund queues the GA4 refund only when that order's GA4 purchase was sent.
- **Settings and test mode.** `dashboard.tracking.get`/`update`: the banner, GA4 (`debugMode` sends to the validation server) and TikTok (`testEventCode`). Meta's are in `meta_conversions`. Secrets are encrypted.
- **Health.** `dashboard.analytics.tracking_health`: the last 24 hours per destination and across orders, counts only. `dashboard.analytics.send_test_event` sends one test event.

## Home statistics

Home's sales numbers come from the Analytics overview for staff with `dashboard.analytics`. `getDashboardHomeSummary` and `getDailyActivityData` serve the agent cards and the recent-order feed from the same facts. The route returns every revenue value as `null` without `dashboard.analytics`, and an empty order feed without `orders.view`.

## Analytics overview and reports

Every sales figure comes from the projection (`analytics_order_facts` and its sealed day buckets) through one measure (`analyticsFactMeasureSql`), so a word has one meaning on the overview, each report and Home. Only the reports by product go back to the order lines (`salesLinesCtes`), and a row of their own holds what no line can explain. The report catalog (ids, columns, types, default sorts) is `packages/shared/src/analytics-reports.ts`; periods, presets, comparisons and buckets are `packages/shared/src/analytics-period.ts`.

### Which orders count

- **Sales orders:** not deleted, placed in the range on the store calendar, booked in the report (store) currency (`shop_currency`), and not `incomplete` (a hosted payment never finished) or `cancelled`. Every sales figure, rate and breakdown reads these.
- **Cancelled orders** count only in the cancellation rate. Most COD cancellations never shipped, so counting them would inflate gross sales and returns alike.
- **Other currencies:** an order placed in another market currency is a sales order, converted at the order's locked FX rate. An order whose `shop_currency` is not the report currency counts only in `otherCurrencyOrders`, never summed or converted.
- **Test orders:** there is no marker. Sandbox gateway orders count as real ones.

### Metric definitions

Per line of a sales order:

| Measure | Definition |
|---|---|
| Gross sales | `line_subtotal_minor`, less the line's included tax when prices include tax. Gift-card lines are excluded everywhere. |
| Discounts | The line's discount allocation. Shipping discounts reduce shipping instead. |
| Returns | One definition, `orderGivenBackText`. A reversed order (`returned` or `refunded`): all of gross - discounts. Once any money went back (`orderMoneyBackSql`: the total less what the store holds and is still owed, so not the return of a payment that came twice): that money converted to shop currency, less the tax of the accepted returned goods, at most gross - discounts. Until then: the share of gross - discounts for units in accepted return cases (`approved`, `receiving`, `completed`; `approved_quantity`, capped at the line quantity), floored to the minor unit. |
| Net sales | Gross - discounts - returns |
| Taxes | Line tax less its returned share, plus shipping and charge tax, less what a refund gave back beyond the merchandise, the shipping and the charges. None on a reversed order. |
| Shipping | Shipping charged - shipping discount - included shipping tax - what a refund gave back beyond the merchandise. Zero on a reversed order. |
| Other charges | What apps added to the order (`order_charges`: a cash fee, a gift box) - their included tax - what a refund gave back beyond the merchandise and the shipping. Zero on a reversed order. Never merchandise. |
| Total sales | Net sales + shipping + other charges + taxes |
| Net items sold | Quantity - returned quantity |
| Average order value | (Gross - discounts) / orders, rounded to the minor unit |
| Refunded | Confirmed refunds on the period's placed orders, cancelled ones included. They leave sales through Returns. The overview converts an order's refunds together, the payment and refund reports each one, so an order in another currency can differ by a minor unit. |

In the reports by line (product, variant, category, brand, collection, tax class and profit) what a refund gave back for units it names is off those products, up to what the units not already back were sold for, though the buyer kept them. Where the order gave back less than that, each named line takes its share by worth. What is left (goodwill, a lost dispute, the delivery) is in one row, "Refunds not tied to a product" (`__beside_goods`), so the reports still add up to the overview. The collection report has no such row: its rows overlap and have no total.

Customers (identity is the customer record; an order without one is its own customer, never matched by phone):

- **New:** no sales order before the range starts. **Returning:** one or more before it. Over time, a customer is new in the bucket of their first sales order ever, in any store currency.
- **Repeat purchase rate:** customers with two or more sales orders through the range end, divided by customers in the range.

Cash on delivery:

- **COD share:** COD sales orders / sales orders.
- **Returned to sender (RTS):** a COD sales order `returned` or `refunded` whose COD tracking is not `collected`. **RTS rate:** RTS / (RTS + COD orders delivered). Delivered means cash collected or status `delivered` or `completed`. Parcels still out are left out.
- **Cancellation rate:** cancelled / (sales orders + cancelled).

### Attribution and time

- Every figure belongs to the order's placement day on the store calendar ([STORE-DEFAULTS.md](../../../../../docs/STORE-DEFAULTS.md)), later returns and refunds included. So a period's numbers move as its orders resolve, and they reconcile with the Orders list filtered by date.
- A range is at most 731 days. Day buckets work up to 92 days, so an overview fits one 64 KB agent response. Longer ranges use weeks (starting on the store country's first day) or calendar months.
- The comparison is the same number of days just before, or the same days a year earlier (29 February becomes 28 February).
- Without dates a request reads the last 30 days. Stock reports read the store as it is now.

### Reports with a rule of their own

| Report | Rule |
|---|---|
| By delivery zone | The zone the order's shipping method belongs to now; an order that ships with no rate is in its address's zone by checkout's rule. `__no_delivery`, `__pickup`, `__unknown` (no zone covers the address) and `__everywhere_else` name the rest. |
| By location | The fulfilment location, else the default. |
| By category, brand, collection | The product's today. Collections: at most 200, or 5,000 membership pairs (`collections_capped` note). |
| By discount | Per promotion and code, shipping discounts included. Manual and app discounts form one `__manual` row. Only the discount adds up: an order with two promotions is in both rows. |
| Low stock | Tracked SKUs that need restock (`products/low-stock-policy.ts`), with the pace of net units sold. |
| Sell-through | Net units sold / (sold + on hand now). Starting stock is not recorded. |
| Payments | Payment records of all orders placed in the range, cancelled and unfinished ones included. Refunds leaves unfinished ones out. |
| Cash on delivery | Outstanding is the balance due on orders that can still be collected. |
| Gift cards | Liability now (active, unexpired balance), unusable balance, cards issued in the range, amount redeemed on the range's orders (net of releases). |
| Delivery performance | Parcels of the range's orders by courier. Rates use parcels with an outcome. |
| Abandoned checkouts | Recovered means a sales order from the same phone within 7 days of the buyer's last activity; an order recovers one checkout, the latest before it. Rows are kept 30 days (`abandoned_retention` note). |
| Profit by product | Uses `order_items.unit_cost_minor`, the SKU cost when the line was inserted. Lines without a cost are left out of cost and profit, and coverage shows how much was costed; a product none of whose sales has a cost shows neither (—). A sold unit costs the store unless it is back on the shelf, or never left (`unitsCostedSql`): one that came back damaged, or was refunded and never sent back, still does. Apps read the same figures order by order (`order_margins.list`). |

### Access

- The overview and every report need `dashboard.analytics`. Reports that name customers also need `customers.view`, profit reports `products.view_costs`. The catalog marks a report unavailable with `customer_access` or `cost_access`, and the route returns 403 for it.
- A CSV export has at most 10,000 rows and 16 MB, and ends with a totals row. Headers `X-Export-Limited` and `X-Export-Truncated-By` tell when it stopped early.

### Boundedness

- A relation used twice in a statement is written once: SQLite 3.54 refuses a statement that expands too many CTE references, and each reference expands its whole chain again. `packages/core/src/testing/statement-size.ts` counts them: at most 60 cursors a statement, 30 for the overview.
- The overview and the reports by order dimension read only buckets and facts, never the order ledger. The overview is one batch of three statements, each covering both periods; a detailed report is one statement a page.
- A report page computes every group and pages by number: at most 100 rows a page and 10,000 deep.
- `analytics_order_facts` (`@scalius/database/analytics-rollup`) holds one row per order: its own state and running sums of its lines, each line converted on its own. A write moves only the sums its changed rows feed; only an FX rate or tax-mode change reconverts every line.
- `analytics_sales_buckets` count only for days in `analytics_sealed_days`. The `analytics_seal` sweep builds finished days; a later write to a fact of a sealed day deletes its seal, and readers take unsealed days from facts. No request writes a bucket, so concurrent checkouts share no projection row.
- `maintainDerivedProjections` (nightly, and `dashboard.derived_projections.maintain`) compares a sample of facts, sealed days, recommendation pairs, inbox counters and discount code uses with their sources and repairs drift; `rebuild` walks every order in id chunks.
- Monetary SQL keeps half-away FX rounding and integer partial-return division on all providers (`round(expr, 0)` and integer accepted-quantity sums).
