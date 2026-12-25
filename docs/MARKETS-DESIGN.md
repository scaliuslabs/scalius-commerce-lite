# Markets, money, channels, addresses, tax and translations

The nine decisions (D1 to D9) that code comments cite, each with what holds today. They follow the
answers Shopify, Medusa, Vendure, Saleor and Stripe converged on. The schema and the code are the
detail. Some comments cite the build step instead: step 1 is D1 to D3, 2 is D4, 3a D7, 3b "Shipping
zones", 3c D8, 4a D5, 4b D9, 5 D6, 6 "A second currency".

Terms:

- **Market**: what a buyer is matched to: countries, currency, languages, URL presence, prices, tax
  inclusivity, delivery and payment methods. Not a tenant, and not "one country, one currency".
- **Sales channel**: where a product is published. `orders.channel` is something else: which surface
  created the order.
- **Shop currency**: the backup market's currency, fixed. **Presentment currency**: what the buyer
  sees and pays.

A store with one market, language, currency and channel set sees none of this in its everyday
screens. A control appears when a second of its kind exists.

## D1. Money

- Every amount is an integer of minor units with a currency code. No unrounded intermediates: every
  allocated amount is a whole minor unit (largest remainder).
- `@scalius/shared/currency-policy` keeps three facts per currency apart: the ISO exponent, the CLDR
  cash increment and the display digits.
- Whole taka is not a currency fact. It is a market's **price increment** and a payment method's
  **cash increment**.
- What the API carries is in [ARCHITECTURE.md](ARCHITECTURE.md), "Money on the wire".

## D2. Payment amounts and settlement

- A payment provider declares `chargeCurrencies` and an amount codec (minor units to wire amount). A
  rounding difference is recorded, never silently added.
- A method that cannot charge the market's currency is not offered there. Cash on delivery uses the
  cash increment and refuses an amount it cannot collect.
- A payment stores its settlement currency, amount and rate, and `exchange_adjustment_minor`. Refunds
  are in the presentment currency; the exchange difference is the merchant's, on its own line.

## D3. Order money chain

- `orders.currency` is the presentment currency. The order also snapshots the shop currency, the rate
  (with its source and time) and shop-currency totals. Reports sum shop amounts only; nothing sums
  mixed currencies.
- Placement freezes the rate and the amounts for good. `fx_locked_until` (30 minutes by default) is
  only the deadline to start a new payment session on a wholly unpaid foreign-currency order.

## D4. Markets

- Exactly one **backup market**, used when nothing else matches. A country belongs to one market.
- `resolveMarket()` (`@scalius/shared/markets`) is the one resolution. The URL decides the page: the
  root is the backup market, others live under a subfolder (`/en-in/...`). One URL never changes
  content by visitor.
- A buyer's explicit choice may redirect a top-level navigation; never a crawler, fetch, prefetch,
  POST or discovery file. Location is only a suggestion the buyer can dismiss. At checkout the
  shipping country decides the order's market.
- An old address keeps working (`gonePresenceTarget()`): a changed one leads to the new one (a row of
  `url_redirects`), else to the market selling to its country now, else to the main store.
- One route tree serves every presence. The gateway rewrites the links and caches the page under its
  own key. Market, currency, language and price lists are part of every public read's key and
  dependencies, or a price would reach the wrong buyer.
- A new store's backup market comes from its country: [STORE-DEFAULTS.md](STORE-DEFAULTS.md).

## D5. Prices

- The variant holds the base price in the shop currency. Another market uses fixed prices from a price
  list, or prices derived from the exchange rate, computed at read and never stored.
- `resolvePrice()` (`@scalius/shared/market-pricing`) is the one precedence: a purchase-option app's
  price, then an override list, then the lower of a sale and the ordinary price. The ordinary price is
  the first of: segment list, market list, app price, derived, base. Among lists of one kind the
  higher priority wins, then the lower amount.
- A list price replaces the variant's price and its catalogue discount. Promotions apply after it.
- Quantity breaks are `min_quantity` rows of a list.

## D6. Sales channels

- One channel per surface (`sc_online_store`, `sc_google`, `sc_meta`, `sc_agents`, and one per app
  channel), so a product can be kept off Meta and on Google.
- Publication is the only truth for what a channel shows. Every surface reads one projection with the
  channel as a parameter.
- A channel sells the stock at its linked locations. There are no per-channel stock counts.

## D7. Addresses

- Canonical columns (`country_code`, `admin_area`, `locality`, `dependent_locality`, `postal_code`,
  lines, name, phone). Bangladesh also keeps the city, zone and area ids its couriers need.
- Field rules per country are generated from libaddressinput and CLDR (`pnpm
  generate:address-metadata`), served per country, and drive every form.
- A country the store cannot serve fails closed. An order may have no phone only where
  `orderContactNeeds()` says so.
- Billing: an order that ships is billed at its shipping address; one that ships nothing asks for a
  minimal billing address; a pickup order asks for none (`billingAddressNeed()`).

## Shipping zones

- A zone holds Bangladesh places and regions (a country, an admin area or a postal prefix).
  `zone-match.ts` picks the most specific match. No zone means no delivery rate.
- Local pickup is store-wide. Cash on delivery serves Bangladesh only.

## D8. Tax

- A store collects tax only where it has a country region (its registration). No region means no tax,
  and no provider is asked.
- Sub-regions match most specific first; a combinable rate also applies the broader region's.
  `prices_include_tax` is per market.
- Tax follows `taxAddressSource()`: shipping address, else pickup origin, else billing address, else
  the store's origin.
- A tax provider calculates, commits, voids and refunds idempotently. Duties are not calculated.

## D9. Translations

- One `translations` table, unique per resource, language and market. A digest of the source text
  marks a translation outdated when the source changes; its text is still served.
- `translationChain()` (`@scalius/shared/translations`) is the one fallback: the market's language, the
  store's default language, the source text. Slugs are localized per language.
- The default language is the backup market's root language. Each other published language is served on
  the backup market at `/<locale>`, with the root's prices.
- Another market is read in the languages the merchant lists for it, each at its own subfolder with one
  ending (`/nl-be`, `/fr-be`), the first shown first. Prices, currency and tax are the market's in all.
- Hreflang, the language selector and the location suggestion appear only with two or more presences.

## A second currency

- A market that sells in its own currency needs a manual rate and a payment method that charges it.
- A new currency prices the market's price lists in the same save (`marketPriceListWrites()`): the prices
  they have in it from before, the rest converted from today's at the new rate over the old.
- A currency change re-prices open carts and checkouts; the checkout fence refuses a commit priced
  before it. Placed orders keep their currency and rate.
- Every shop-currency amount (delivery fees, promotions, bundles, surcharges, money custom fields)
  converts at the locked rate and rounds to the market's increment the same way on every surface, so
  the buyer pays what the page showed. A gift card in another currency converts down.
