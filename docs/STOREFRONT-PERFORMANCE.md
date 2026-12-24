# Storefront performance

How the storefront renders and caches a page, what each page may cost, and how to measure it. Release thresholds and the lessons behind them are in [PERFORMANCE-RELEASE.md](./PERFORMANCE-RELEASE.md).

## Render path

```text
Visitor -> storefront Worker (gateway)
             |- hit:  stored HTML, checked against a change frontier
             `- miss: Astro render -> ONE GET /api/v1/storefront/batch
                                        | service binding BACKEND_API
                                        v
                                      API Worker (placed beside D1)
                                        each part: validated Cache API entry, else rendered from D1
```

1. **Gateway.** `StorefrontGateway` (`apps/storefront/src/worker.ts`) calls `servePublicStorefrontRequest` (`apps/storefront/src/lib/public-worker-cache.ts`). It stores anonymous public pages in the Cache API (`caches.default`). The storefront Worker has no KV binding and is not placed, so hits stay at the visitor's edge.
2. **Render.** A page starts all its public reads together, the layout read included. The transport (`apps/storefront/src/lib/api/transport.ts`, `joinReadBatch`) sends them as one `GET /api/v1/storefront/batch?r=<part>&r=<part>`: one service-binding hop and one API invocation.
3. **Batch.** The API Worker answers each part from a validated Cache API entry or renders it in the same invocation.

### Parts of each page

The batch carries at most 8 parts of at most 2,048 characters each (`MAX_STOREFRONT_BATCH_PARTS` in `packages/shared/src/public-api-cache-routes.ts`). A part must be a route in `PUBLIC_API_CACHE_ROUTES`. The batch rejects cookies and credentials.

| Page | Parts |
| --- | --- |
| Home | `storefront/layout`, `storefront/homepage`, `shipping-methods`, `checkout/config` |
| Landing page | `storefront/layout`, `storefront/landing/<slug>`, `shipping-methods`, `checkout/config` |
| Product | `storefront/layout`, `products/<slug>`, `shipping-methods`, `checkout/config` |
| Category | `storefront/layout`, `categories/<slug>/products?...` |
| Collection | `storefront/layout`, `collections/<id>?...` |
| Search | `storefront/layout`, `products?...&search=...` |
| Cart shell | `storefront/layout`, `locations/cities`, `shipping-methods`, `checkout-languages/active`, `checkout/config`, `products/recommendations?limit=8` |
| Checkout shell | `storefront/layout`, `checkout/config`, `checkout-languages/active` |

Sources: `PAGE_PARTS` in `apps/api/src/storefront-render-budget.test.ts`. Installed apps add no call: component sections, product blocks and skins draw at the edge from data these parts already hold. Buyer extensions (cart, checkout, confirmation and account UI slots, declared under `storefront.extensions`) are the one output the API draws on a buyer's own pages: the function runner answers a typed UI tree, `buyer-ui.ts` validates it against the app's declaration, and core renders it from text nodes (the plugin platform). They are never publicly cached by cart hash, and no app code runs in the buyer's browser.

### Transport rules

- A read joins the pending batch until the render yields (`setTimeout 0`). A lone read goes as itself unless the page proof needs a batch. Authenticated, private, write and non-cacheable reads are never batched.
- If the API answers the batch with a non-200 status (for example during a deploy), each read goes alone.
- The batch has an 8 s deadline. A read addressed to a public API URL gets a 2 s service-binding deadline, then one HTTPS retry. A read addressed to the internal service origin has no public URL to retry and keeps its full deadline. This includes the first batch of every render, because the platform API URL arrives with the layout.
- The middleware (`apps/storefront/src/middleware.ts`) does not wait for the layout before the pages that `isLayoutBatchedPagePath` lists. Those pages wait for it together with their own reads. Every other route waits for the layout first.

### The batch in the API

Code: `apps/api/src/routes/storefront.ts`, `apps/api/src/storefront-batch.ts`, `apps/api/src/public-read.ts` (`createPublicPartReader`), the one dependency-validated reader, serves every part. Its keys, validation statement and storing rules are in [packages/core/src/cache-deps/README.md](../packages/core/src/cache-deps/README.md). Batch-specific facts:

- A part comes from the Cache API under `dvcReadCacheKey` (canonical path, sorted query, `__cv=<API Worker version>`). Otherwise `renderPublicRead` renders it from the one snapshot that validated the hits.
- Each part answers as its own GET would, with its status, body and proof. A part that fails fails alone (status 502 for that part).
- Every part of a batch renders at once (`MAX_BATCH_PART_RENDERS` equals the 8-part cap). D1 queues their statements on the invocation's six connections. A lower limit made the fifth part of the product page and the cart wait for the first to finish, one extra D1 wave.
- The batch response is `private, no-store`, and public API responses carry `no-store` CDN headers, so no CDN copy skips validation. Workers Cache stays unconfigured on both Workers for the same reason: a hit runs no code and cannot validate. `pnpm check:env` fails when a Wrangler config names `cache` at the top level or on an entrypoint.

### API placement

`apps/api/wrangler.jsonc` sets `"placement": { "region": "aws:ap-east-1" }`, so the API fetch handler runs beside the D1 primary (Hong Kong), not beside the visitor. A render reads D1 in several dependent waves, and from a distant data center each wave costs a full database round trip (about 200 ms from Europe, 1-5 ms beside it). The storefront Worker stays unplaced, so cached pages are still served at the visitor's edge.

**The deploy does not change the placement.** The committed value is the demo database's. A store whose database is elsewhere sets its own value by hand before it deploys, and `pnpm check:env` does not check it. Deploy cannot choose one: the database's location shows only as a Cloudflare data center (`served_by_colo` from `wrangler d1 execute <db> --remote --json --command "SELECT 1"`), not the cloud region `placement.region` takes, and no table maps one to the other. Smart Placement (`mode: "smart"`) needs no location but takes up to 15 minutes of traffic from several data centers to settle.

| Database | Set in `apps/api/wrangler.jsonc` (exactly one placement key) |
| --- | --- |
| D1 | `"placement": { "region": "<provider>:<region>" }` for the cloud region nearest the colo that `served_by_colo` reports (for example `aws:ap-east-1` for `HKG`) |
| Turso (HTTP) | `"placement": { "hostname": "<database host>" }` |
| PostgreSQL (TCP) | `"placement": { "host": "<host>:<port>" }` (Cloudflare marks host placement experimental) |

For a Paid or sandbox deploy, edit the committed file: the generated `wrangler.deploy.gen.json` copies it. Cloudflare's placement docs say `mode`, `region`, `host` and `hostname` are mutually exclusive and that probing does not work for replicated or anycast targets.

## Page cache

### Which requests use it

A request uses the shared page cache (`getPublicStorefrontCachePolicy`) when all of these hold:

- The method is GET or HEAD.
- It carries no theme preview cookie whose signature verifies. Nothing else about the buyer matters, a session included: the public render receives no cookie and no credential header.
- After tracking parameters leave, the query has at most 30 entries, each key at most 64 characters and each value at most 512.
- The path is public (`isPublicCachePath`): pages, feeds, sitemaps, `/robots.txt`, `/llms.txt`, `/.well-known/ucp` and the buyer shells (cart and checkout).

The public and private path lists and the browser `Cache-Control` values are in [apps/storefront/README.md](../apps/storefront/README.md#public-cache-and-private-pages).

`X-Cache-Status` reports the lane: `HIT`, `MISS`, `BYPASS`, `BYPASS_AUTH` (a theme preview), `BYPASS_DEGRADED` (the page rendered from a failed read and called `markRenderUncacheable`, or drew the default theme because the API sent a theme document this storefront cannot read) and `NO_CACHE`. A stored page is also a `MISS` on the request that renders it. A request that blocked on a frontier refresh or a slow check says how long after its lane: `HIT; frontier-wait=183ms`, `MISS; slow-check=95ms` (waits under 1 ms are not reported). Direct API reads report `HIT`, `MISS`, `REFRESH` or `BYPASS`.

### Key

```text
<origin>/__cache/<BUILD_ID>/<storefront Worker version>/dvc<path><query>
```

- A market presence page keeps its subfolder in the key (`/en-in/products/<slug>`). The gateway renders the root page for it and stores the page after it rewrites the links (MARKETS-DESIGN step 2), so a hit costs no rewrite. The `localization` cookie never bypasses the cache. Every market-keyed part of a presence page carries `?presence=` (`PUBLIC_API_CACHE_ROUTES` in `packages/shared/src/public-api-cache-routes.ts`: products, categories, brands, collections, the homepage, layout, pages, navigation, shipping methods, `checkout/config` and the checkout copy); an invariant part (the place directory, address rules, SEO policy, redirects, the presence matrix) is the root page's part.
- The path and query are canonical: sorted query, empty values removed, no tracking parameters or `_sv`, `q` and `search` whitespace collapsed, and default `page=1` and `sortBy=newest` removed on category, collection, blog and search paths. The gateway renders this URL without cookies, so every anonymous visitor gets the same bytes.
- A product page is one entry whatever its variant link says: `variant=<sku id>` (feed rows, shared links) and the retired `size`/`color` links leave the key and never reach the render. The buy box's pre-paint script (`VARIANT_PREPAINT_SCRIPT`) holds the price, stock and option states of a `?variant=` link unpainted until `product-controller.ts` selects that SKU, so every ad click on a variant row is an edge hit. Crawlers get the same page; nothing redirects.
- Tracking parameters (`utm_*`, `fbclid`, `gclid`, `ref` and the other click and campaign keys in `isStorefrontTrackingQueryParam`, `packages/shared/src/storefront-cache-path.ts`) do not count toward the query bounds. The browser URL keeps them for client analytics. An unknown parameter stays, because it may change the page.
- `BUILD_ID` comes from `apps/storefront/scripts/generate-build-id.js`. The page reports it in `X-Storefront-Build`, and deploy verification compares it.
- The Worker version is `CF_VERSION_METADATA.id`, read through `readWorkerVersion` (`packages/shared/src/cache-generation.ts`) at no D1 cost. Without the binding it returns null and nothing is cached. `pnpm check:env` fails when a Wrangler config lacks `"version_metadata": { "binding": "CF_VERSION_METADATA" }`.
- Every deploy of a Worker starts its public cache cold: the first page per data center is a miss. Nothing purges old entries, and Cloudflare evicts them. `pnpm run deploy` deploys the API before the storefront, so old storefront HTML stays consistent with the API that rendered it.

### Validity

A page entry is valid by committed dependencies, not by age, so an unchanged entry can hit for months. The registry, triggers, `deps.*` declarations, frontier proofs, `_sv` links and `validUntil` are in [packages/core/src/cache-deps/README.md](../packages/core/src/cache-deps/README.md). Facts that shape performance:

- A page entry carries the union of its parts' dependency hashes (at most 1,024). A page is stored only when every API read of its render came through a batch part with a proof.
- The gateway validates a hit against a frontier of its data center that is at most 15 s old (`CACHE_FRONTIER_STALE_MS`; 1 s, `CACHE_FRONTIER_DELTA_MS`, for a request carrying `_sv` and for the cart and checkout shells). It refreshes the frontier in the background after 0.5 s, so a store with a view every 15 s per data center never waits on it. Past the bound the refresh blocks; if it cannot finish in 1.5 s, the page renders. One refresh and one slow check run per isolate. Slow-check limits are in [FREE-PLAN.md](./FREE-PLAN.md#frontier-cache-refresh).
- A stored page carries `Link` preloads of its own build stylesheets and preloaded fonts (`pageEarlyHintLinks`, at most six `/_astro/` files read from its head). Cloudflare answers the next request for the URL with them as 103 Early Hints before the Worker runs, so the browser fetches the render-blocking CSS and the heading font while a hit waits for its frontier. Only build files and content-addressed theme and app release files (`/_x/<id>/<SHA-256 release>/…`, stylesheets and fonts) qualify: a hint remembered from an older deploy costs at most a wasted fetch.
- A scheduled change (a promotion start or end) sets `validUntil`, and the gateway never serves the entry at or after it. Buyer facts have no stale-if-error allowance.
- Public product, search and feed projections carry `availabilityBand`. `stock` and `reservedStock` are stable compatibility values, never exact quantity. A write inside one band changes no bytes and no dependency. Cart and checkout stay the live authority.

## Buyer shells: cart and checkout

The `GET /cart` and `GET /checkout` HTML does not depend on the buyer, so the gateway caches it like a public page (`isBuyerShellPathname` in `apps/storefront/src/lib/cache-policy.ts`). A page that always rendered paid one placed-API round trip per view; a shell hit costs what any page hit costs.

- The cart lines live in `localStorage` (`cart:v3`). An inline script paints them, or the empty state, before first paint. The checkout page does the same for a browser without a checkout session: an inline script marks the root before first paint and CSS shows the server-rendered "return to your cart" state, so nothing moves when the page script loads (`checkout-first-paint.test.ts`).
- The page scripts' config and checkout copy (about 40 KB) are inlined after the page content on both shells, so the content paints without waiting for those bytes. The checkout reads its session from the browser. Sign-in state comes from the browser (`cs_auth=1`). Saved details, discounts, cart validation, the tax quote, the payment options of the quote and the order come from no-store APIs or the POST.
- The reads are public and dependency-validated: layout, cities, shipping methods, checkout copy and checkout settings (the checkout needs only the layout, settings and copy).
- The key drops every query. A POST is never cached. `/checkout/quick`, receipts, payment recovery and accounts are never shells.
- A failed read (fail-closed "checkout unavailable") renders for this request only: `markRenderUncacheable` sets `no-store`, the middleware answers `BYPASS_DEGRADED`, and the gateway does not store it. A store that is really unavailable is a valid answer and is stored.
- The browser copy stays `private, no-cache, no-store, must-revalidate`, because the buyer types contact and payment details into the page. Prefetch of `/cart` and `/checkout` stays off.

`cart-shell.render.test.ts` (beside the cart code) renders both real pages with buyer cookies and queries and asserts identical bytes, one API batch and uncacheable failed renders.

## Budgets and guardrails

| Guardrail | Where | Limit |
| --- | --- | --- |
| API calls per page render | `apps/storefront/src/lib/api/render-batch.test.ts` (`PAGE_API_CALL_BUDGET`), `cart-shell.render.test.ts` | 1 for home, product, category, search, cart and checkout |
| D1 round trips and waves of a cold render | `apps/api/src/storefront-render-budget.test.ts` (`PAGE_D1_BUDGETS`) | table below |
| Validation statement | same test | exactly 1, in wave 1. Every render statement starts in wave 2. |
| The same page again (all parts validated hits) | same test | exactly 1 statement, 1 wave, identical bodies |
| A page with app drawings | same test ("gives app component sections their products and images") | relative to the plain page: one app source adds 2 round trips and 1 wave, two sources 3 round trips and 2 waves |
| Batch safety, and batchable reads only in read-only route families | `storefront-batch*.test.ts`, `runtime/storefront-render-families.test.ts` | exact |
| API Worker size | `pnpm check:api-bundle` (also in every deploy) | at most 90% of 64 MiB uncompressed, and at most 9.25 MiB of JavaScript (compiled at every isolate start) |
| CPU of a storefront page on a fresh API isolate | `FREE_PLAN_WORKERD=1` harness (`free-plan-workerd.test.ts`) | under 300 ms for the product and home batches (measured 136 and 124 ms) |
| Product JSON-LD weight | `commerce-structured-data.product-group.test.ts` | at most 20 KB (`PRODUCT_JSON_LD_MAX_BYTES`) |
| Dependency cache correctness | `cache-dvc.property.test.ts`, `cache-dvc.race.test.ts` | zero findings |
| TTFB, LCP and CLS in a real browser | `pnpm perf:storefront` | [thresholds](#pnpm-perfstorefront) |
| Template fidelity, listing density, navigation at scale, page weights | `pnpm fidelity:check` | [tolerances](#pnpm-fidelitycheck) |
| Free plan D1 and CPU cost per operation | `pnpm free-plan:budget` | [FREE-PLAN.md](./FREE-PLAN.md) |

D1 budgets of a cold render, per page (seeded store; the home page uses every section type; a batch counts as one round trip):

| Page | Round trips | Waves |
| --- | ---: | ---: |
| Home | 10 | 2 |
| Landing page | 10 | 2 |
| Product | 19 | 3 |
| Category | 5 | 3 |
| Collection | 6 | 3 |
| Search | 5 | 2 |
| Browse all (`/search`, no words) | 7 | 3 |
| Cart shell | 13 | 2 |
| Checkout shell | 7 | 2 |

The budgets are the measured values, so any new statement or wave fails the test.

A wave is a round of D1 calls that must wait for the previous one, and each wave costs a full database round trip. A new sequential `await` in a storefront read fails the budget test even when the query count stays the same. The layout and homepage parts each read in two steps.

The validation statement reads the clock and the current Platform settings together before any cold render. A cached Platform snapshot cannot replace it, because a new URL after a settings edit must apply at once. The test recognizes the statement by its SQL, counts every other statement against the page budget, and prints each page's counts as `[storefront budget]` lines.

## `pnpm perf:storefront`

`pnpm perf:storefront` (`scripts/storefront-perf.mjs`) measures TTFB, LCP and CLS of built Workers. It sends only GET requests, except for the local `--d1-explorer` option. It checks the home page, the first category and product linked from home, `/search?q=a`, `/cart` and `/checkout`. For each page it records:

- Server TTFB of a cache miss and the median of the hits. A 5xx first response is a failure. Against a remote base, it subtracts the TTFB of the edge's own `/cdn-cgi/trace` (the network round trip) from the hit TTFB and prints both values.
- A first response that is a hit, judged on its own against the hit threshold: the quiet-store case, the one sample that can wait on a blocking frontier refresh. Against a remote base a `/cdn-cgi/trace` just before it warms the connection and gives the round trip to subtract.
- In headless Chrome, LCP, CLS, TTFB and transfer size, read 1.5 s after load with the browser cache off. The phone profile is 390x844 at DPR 3, 150 ms latency, 1.6 Mbps down, 750 kbps up, 4x CPU slowdown. The desktop profile is 1440x900. The browser window takes the profile's size too (`sizeWindow`; Chrome keeps it at least 500 px wide), because Chrome's preload scanner reads a preload's `media` and `imagesizes` against the window, not the emulated viewport.

It exits 1 when a threshold is exceeded:

| Metric | Threshold | Flag |
| --- | --- | --- |
| Cache-hit TTFB | 50 ms | `--budget-ttfb-hit-ms` |
| First-request cache-hit TTFB | 50 ms, the hit threshold | `--budget-ttfb-hit-ms` |
| Sparse cache-hit TTFB (with `--sparse`) | 50 ms, the hit threshold | `--budget-ttfb-hit-ms` |
| Cache-miss TTFB (and pages that always render) | 300 ms | `--budget-ttfb-miss-ms` |
| Phone LCP | 1200 ms | `--budget-lcp-phone-ms` |
| Desktop LCP | 300 ms | `--budget-lcp-desktop-ms` |
| CLS (either profile) | 0.01 | `--budget-cls` |

Other flags: `--base <origin>` (default `http://localhost:4391`), `--paths "/,/products/x"`, `--runs <n>` (default 3), `--profiles phone,desktop`, `--no-browser` (TTFB only), `--json`, `--media-url <origin>`, `--no-binding-check` and `--cdp-port <port>` (default 9395; the script starts its own headless Chrome when nothing listens there).

### Sparse hits

Hits share one storefront frontier per data center. A hit refreshes it in the background once it is older than 0.5 s and waits on the refresh only past 15 s (`CACHE_FRONTIER_STALE_MS`): a service-binding call to the placed API and one D1 statement. Before 2026-12-14 the bound was 1 s, and a store under one request a second per data center paid that call on almost every view (199-577 ms from Dhaka, against 22-26 ms back to back). `--sparse` (or `--sparse-ms <n>`, above 1000) times a second set of hits, each after a 1.5 s wait, and holds their median to the hit threshold. Pages that always render are skipped.

A blocking refresh is kept to the round trip itself:

- The API Worker answers the two frontier routes at its entry (`cacheFrontierEndpoint` in `apps/api/src/cache-frontier.ts`), after the migration freeze and master-secret checks and before the Platform settings, the route families and the middleware chain: one key check and one statement.
- The gateway reads the stored page and the data center's frontier from the Cache API together, so a hit waits for one cache read, not two in a row.

The proof is unchanged: the same statement, and a frontier past its bound still blocks the hit.

### Forced misses on a local stack

`--d1-explorer <origin>` advances the store dependency and the clock in the local D1 through the Wrangler local explorer. The first timed request carries that clock as `_sv` and must report `MISS` or `REFRESH`. Hit samples count only verified `HIT` responses with status 200. Both origins must be loopback addresses. Without the option, the script reports the first request as "first" (a miss or a hit, whatever the edge had).

```sh
pnpm perf:storefront --base http://localhost:4391 --d1-explorer http://localhost:8811
```

Wrangler's dev registry is shared by every local stack, so a built storefront's `BACKEND_API` binding resolves by Worker name (`scalius-api-local-<api port>` on a non-default port; `node scripts/dev-ports.mjs storefront-config` writes the binding). Against a local base the script first checks that the storefront home page carries its own canonical origin, because another stack's API would render that stack's origins. `--media-url` also checks the media origin, and `--no-binding-check` skips the check. `node scripts/dev-ports.mjs verify-binding` runs the same check for a `pnpm dev` stack.

With the local API running and the storefront built, generate and serve its local config from the repo root (set `SCALIUS_DEV_API_PORT` to match a non-default API):

```sh
SCALIUS_DEV_STOREFRONT_PORT=4391 node scripts/dev-ports.mjs storefront-config
pnpm --dir apps/storefront exec wrangler dev --config wrangler.local.json --local
```

The generated `apps/storefront/wrangler.local.json` stays beside the project's runtime configuration so Wrangler loads it normally; placing the config inside `dist/server` can leave the frontier client unavailable and every page a `MISS`. Built entry and asset paths are absolute, including with `--out <file>`. A custom output directory needs its own runtime configuration through Wrangler's supported options. The helper does not read or copy secrets. Fully consume the first anonymous page response and require a repeat request to report `X-Cache-Status: HIT` before timing hits.

### Live, read-only

A miss cannot be forced on a live store. The first request counts as a miss only when the edge reports `X-Cache-Status: MISS`.

```sh
pnpm perf:storefront --base https://storefront.scalius.com
```

Miss TTFB from a laptop includes the network round trip to the edge. From Bangladesh, some ISPs reach Cloudflare in Europe (MXP, MAD, CDG, MRS) as often as in SIN or HKG, which adds 150-450 ms per TLS connection. Read the data center from `cf-ray` before you blame the server.

## Real-user measurement

Lab runs say what a page can do; this says what buyers get. One page view in ten (`RUM_SAMPLE_RATE`, `apps/storefront/src/scripts/rum-schedule.ts`) loads `rum-beacon.ts` after the page has loaded and the browser is idle, observes LCP, INP and CLS, and on `visibilitychange: hidden` sends one `navigator.sendBeacon` to `POST /api/rum` (`apps/storefront/src/pages/api/rum.ts`). The endpoint validates the body (`packages/shared/src/rum-report.ts`, zod) and writes one Workers Analytics Engine data point to the optional `RUM` binding (dataset `scalius_storefront_rum`, declared in `apps/storefront/wrangler.jsonc`; Analytics Engine is on Workers Free and Paid, and the dataset is created by the first write). Without the binding reports are dropped, so local runs and tests write nothing. The beacon is an external module (never inline, so the CSP hash list is unchanged), sends nothing while prerendering, and sends only when the buyer's analytics consent allows it (`consentAllows("analytics")`, the gate of every other analytics signal). A report holds a page type, a device class, a connection word and the numbers; no URL, id or buyer value.

Columns: `index1` and `blob1` the page type (`home`, `category`, `product`, `search`, `cart`, `checkout`, `content`, `other`); `blob2` the device (`phone` under 768 px, `tablet` under 1024 px, `desktop`); `blob3` the connection effective type (`slow-2g`, `2g`, `3g`, `4g`, `unknown`); `blob4` the store host; `blob5` the build ID; `double1` LCP ms; `double2` INP ms; `double3` CLS. A metric the view did not produce is -1, so every query filters `>= 0`. Analytics Engine samples under load and records the factor in `_sample_interval`: weight every aggregate by it.

p75 LCP per page type on phones over the last 7 days (the budget view). Analytics Engine has no `-If` form of the quantile, so each metric is its own query: change `double1` (LCP ms) to `double2` (INP ms) or `double3` (CLS) in both places. Change `'phone'` for `'desktop'`, or drop the device filter and add `blob2` to the `GROUP BY`.

```sql
SELECT
  blob1 AS page,
  SUM(_sample_interval) AS views,
  quantileExactWeighted(0.75)(double1, _sample_interval) AS lcp_p75_ms
FROM scalius_storefront_rum
WHERE timestamp > NOW() - INTERVAL '7' DAY
  AND blob2 = 'phone'
  AND blob4 = 'storefront.scalius.com'
  AND double1 >= 0
GROUP BY page
ORDER BY views DESC
```

Run it with `POST https://api.cloudflare.com/client/v4/accounts/<account id>/analytics_engine/sql` (body: the query as plain text, bearer token with the Account Analytics Read permission), or in the dashboard under Workers & Pages > Analytics Engine. Compare a release with the previous one by grouping on `blob5`. "Good" at p75 is LCP at most 2500 ms, INP at most 200 ms, CLS at most 0.1. Count `views` before trusting a page type: at 10% sampling a store with few visits has too few reports for a p75 on a rare page.

What it does not measure: buyers who refused analytics (in an opt-in market the numbers lean toward those who accepted), a view that is hidden before the beacon starts (it keeps no LCP from the hidden period), a page that was prerendered, and a view with no interaction has no INP.

## Comparison with other platforms

`pnpm perf:compare` (`scripts/storefront-compare.mjs`) runs the same profile against any public stores: `--site <label>=<url>` per store, `--runs` at most 3. From each home page it takes the first listing and product link (Scalius `/categories/` and `/products/`, Shopify `/collections/` and `/products/`, WooCommerce `/shop/`, `/product-category/` and `/product/`) and the cart (`/cart` or `/basket`). It records the page TTFB on a warm connection, the TTFB of the site's `/robots.txt` on the same connection (the network and edge floor; "server" is the page less the floor), and phone and desktop LCP, CLS and transfer size. It sends only GET requests, one at a time, and never accepts a cookie dialog or touches a form.

```sh
pnpm perf:compare --site scalius=https://storefront.scalius.com \
  --site shopify-dawn=https://theme-dawn-demo.myshopify.com --site woo-storefront=https://wp-skins.com
```

Read the floor column before comparing server times: a store's `/robots.txt` can itself be dynamic (WordPress). Phone LCP on slow 4G follows bytes.

## `pnpm fidelity:check`

`pnpm fidelity:check` (`scripts/storefront-fidelity/check.mjs`) measures the built storefront templates against reference sites. It reads the reference numbers from `scripts/storefront-fidelity/reference-metrics.json` and exits 1 on any breach. Attach its report to every storefront pull request.

```sh
pnpm fidelity:check                                   # everything
pnpm fidelity:check --only department-mall --report-only
pnpm fidelity:check --only listing,marketplace --state-cache /tmp/fidelity-cache
```

One run builds the storefront (`--skip-build` reuses `dist/`) and seeds a temporary D1 and R2 state that it owns (`seed-large.mjs`: the catalogue-scale store ([below](#load-data)) plus a four-level category tree, generated photos, video products and five navigation menus of 12 to 1,150 links). `--state-cache <dir>` keeps a copy keyed by a fingerprint of the seed code and the migrations. It starts the API and the built storefront under `wrangler dev` on that state and measures them with one headless Chrome over CDP (`scripts/storefront-fidelity/*.mjs`). Then it compares the numbers (`lib/compare.mjs` in that folder), writes the report, stops every process tree it started and deletes the state.

- Default ports: API 9001, storefront 4601, admin 4602, media 4603, Chrome 9601 (`--api-port`, `--storefront-port`, `--admin-port`, `--media-port`, `--chrome-port`).
- The API runs as `scalius-api-local-<api port>` on a private dev registry. The run stops unless the storefront home page carries this stack's origins.
- Secrets are random values in a temporary env file. No `.dev.vars` is read. The run refuses a state inside any repo `.wrangler` directory and any hosted database (`DATABASE_PROVIDER`, `TURSO_*`, `POSTGRES_*`).
- If a Worker dies, the stage restarts the stack once. A stage that fails twice is a failing check.

The report goes to `.wrangler/fidelity/` (`--out` changes it): `summary.md` (verdict, and every breach with our value, the reference, the rule and the source), `scorecard.json`, `pairs/` (the reference first screen beside ours) and `shots/`. Reference screenshots are not in the repository. `--ref-shots <dir>[,<dir>]` names the folders. Without them the pairs report "unverified".

Tolerances (`DEFAULT_TOLERANCES` in `scripts/storefront-fidelity/lib/compare.mjs`, overridable in `reference-metrics.json`):

- Block sizes within 10% (never tighter than 2 px), card gap within 4 px, font size within 1 px, card image ratio within 0.05.
- Grid columns equal. Visible products and filters at least the reference.
- The 20th product's bottom at most 1.1x, and the first product at most 40 px below, the reference.

Budgets (`budgets` in `reference-metrics.json`):

| Budget | Value |
| --- | --- |
| TTFB hit / miss | 50 ms / 300 ms |
| LCP phone / desktop | 1500 ms / 1200 ms |
| CLS | 0.01 |
| Product page HTML | 120 KB |
| Category page HTML | 150 KB |
| Header HTML | 45 KB; at most 150 links |
| Product JSON-LD | 20 KB |
| Buy box top (1440x900) | 400 px |
| Hover photo visible after pointerenter | 150 ms |
| Card settings (every facts and action pair) | card photo fetched at most 1.2x its drawn width; a product without facts still renders a whole card; phone card title at least 14 px |

`--only` takes blocks (`header`, `card`, `listing`, `pdp`, `footer`, `size`, `perf`, `nav`, `variants`, `hover`, `tiny`) or a template name, and skips the stages it does not need. `--report-only` writes the same report and exits 0. Use it while a slice closes its gaps. The merge gate is the plain command. `node scripts/storefront-fidelity/density.mjs --out refs.json` re-measures the reference listings with read-only page loads and never accepts a cookie dialog.

Other flags: `--keep-run`, `--min-free-pct` (default 25) and `--max-swap-mb` (default 7000). The run aborts when free memory falls below `--min-free-pct` (macOS `memory_pressure`) or, where that is unreadable, when used swap passes `--max-swap-mb`. A full run takes about 25 minutes and peaks near 3 GB of physical memory. Never run it beside a typecheck or another stack on a 16 GB host. Generated studio photos compress 3-5 times better than real photos, so image bytes are understated.

## Catalogue scale

### Load data

`scripts/catalog-scale-seed.mjs` fills a migrated local D1 state that you own with a deterministic store at the scale of Star Tech and Apple Gadgets: about 30,000 products (60% simple, 40% optioned), about 80,000 SKUs with ledger v2 stock edges, 400 categories in four levels, 300 published brands, 30 spec attributes, 1-4 images per product, 50 collections, 20,000 customers and 50,000 orders. Options: `--products`, `--customers`, `--orders`, `--seed`. The seed fills the catalogue projections at the end. It refuses the shared repo `.wrangler` state and a state that already has products.

```sh
SCALIUS_WRANGLER_STATE=/tmp/catalog-scale/state node scripts/deploy.mjs --migrate-only --local
node scripts/catalog-scale-seed.mjs --state /tmp/catalog-scale/state
```

#### Huge profile

`--profile huge` makes a store the owner would call hundreds of thousands of products and millions of orders, in proportion: about 50,000 products and 150,000 SKUs, 800 categories, 500 brands, 200,000 customers and 1,000,000 orders over three years with seasonality. The orders have 1-5 lines, real statuses, payment states, fulfilments, returns and refunds, discounts and tax, and a few foreign-currency (USD, EUR) markets. It also writes about 100,000 reviews, 2,000 promotions, gift cards, 20,000 inbox conversations with 150,000 messages, 15 staff users, notification history and audit events. The edge data is mixed in: names over 120 characters, about 20% Bangla names, products with 0 and with 20 images, a 100-SKU product on five option axes, a customer with 500 orders, an order with 99 lines, zero-stock and backorder SKUs, draft, archived and trashed records, and empty optional fields. The whole run takes under about 30 minutes and ends near 4 GB. It stops with no write when less than 6 GB of disk is free. Everything goes through the real constraints and triggers, except the event outbox: the `evt_*` triggers are dropped for the run and recreated at the end, and `event_outbox` is emptied, so the queue does not replay a million order events.

Use an absolute state directory outside the repository:

```sh
STATE=/absolute/path/outside/the/repo/huge-state
mkdir -p "$STATE"
SCALIUS_WRANGLER_STATE="$STATE" node scripts/deploy.mjs --migrate-only --local
node scripts/catalog-scale-seed.mjs --state "$STATE" --profile huge
node scripts/catalog-scale-seed.mjs --state "$STATE" --verify --deep   # optional: invariant checks
pnpm dev --state "$STATE"                                               # in another terminal
pnpm dev:admin:create --state "$STATE" --no-start --skip-migrations     # once the stack is up (its ports come from $STATE)
node scripts/catalog-scale-seed.mjs --state "$STATE" --staff-roles      # after the admin exists
```

Staff users are written without role assignments, because the one-shot setup (`scripts/dev-admin.mjs`) refuses once any user holds permissions. `--staff-roles` assigns the seeded staff their system roles after the admin exists. If a run stops before it ends, `--restore-triggers` recreates the dropped event triggers (the seed refuses to start while their saved SQL file is present). `--verify` prints one PASS/FAIL line per invariant (unique SKUs and barcodes, the one-default-SKU rule, order totals against line sums, payment ledger, fulfilment projection, customer counters, ledger edges, FTS rows and more); `--deep` adds a foreign-key check and `quick_check`.

Opt-in harnesses use it and skip unless their variable is set (see each header): `scripts/catalog-scale-profile.test.ts` (`CATALOG_SCALE_STATE`; p50, p95, D1 statements, waves and `rows_read` per route on a Miniflare D1 copy), `apps/storefront/src/lib/route-tests/api/catalog-feed-scale.test.ts` (`CATALOG_SCALE_API`; walks the whole XML product feed) `scripts/cache-dvc-load.test.ts` (replays reads and buyer-visible writes against the dependency cache) and `scripts/scale-proof.test.ts` (driven by `pnpm scale:proof`: read p50/p95 and checkout throughput on D1 and PostgreSQL; the results table is in [SCALE.md](./SCALE.md)).

### Projections

Listings, counts, the product sitemap and recommendations read stored projections (`product_buyer_state`, `product_facet_values`, `product_recommendations`, `product_sales_stats`), not per-request eligibility and ranking over every SKU. Every product, SKU, option-matrix, stock and checkout write appends the refresh statements to its own D1 batch, so the projection commits with the write. Projections are not authority: cart validation and checkout stay authoritative. The refresh and rebuild code is `packages/core/src/modules/products/catalog-projections.ts`.

Migration `0091_catalogue_projection_fill` fills both projections. It was generated from `catalogProjectionFillStatements` (`packages/core/scripts/catalog-projection-fill.ts`) and is immutable: a test keeps the D1/Turso file and its PostgreSQL sidecar at their recorded ledger digest, and proves the current builders still fill a seeded store the same way. Changing the price increment (Settings → Markets, on the backup market) queues a full rebuild, because card prices round to it. A rebuild that finds no drift advances no dependency, and the first maintenance run of a new API version queues one full rebuild only when the projection definition changed (`catalogProjectionDefinition`; the `system_kv` claims `catalog:projections:rebuilt-for-version` and `catalog:projections:definition`); an unchanged definition requests nothing.

### Listing reads

The plan sets the count cap and the page depth (`planLimits().lists`: `countCap` and `maxOffset`; see [FREE-PLAN.md](./FREE-PLAN.md#large-lists)). For the plain shop-all page:

- The count is `SELECT count(*) FROM (SELECT 1 ... LIMIT cap + 1)`.
- `MIN(from_minor)` is one probe of `product_buyer_state_price_idx` and `MAX(to_minor)` one probe of `product_buyer_state_to_idx` (migration 0174, on `(is_public, to_minor)`).
- A scoped listing (category, brand, collection, search) or a filtered listing reads its own rows once for count, `MIN` and `MAX`. The scope bounds that read.

A numbered page deeper than `maxOffset` is an empty page, reads no rows and gets 404 from the storefront. `newest`, `price-asc` and `price-desc` continue with the `cursor` from `pageInfo.endCursor`.

## Cold start

A cache miss on a fresh API isolate pays module start-up on top of the render. A page is one batch, so a render pays for at most one isolate start, and API placement keeps isolates warm more often. The API loads route families lazily (`classifyPublicRuntimePath` in `apps/api/src/runtime/public-app.ts`): `config`, `catalog`, `content`, `buyer` and `proxy`. A render must not load the `buyer` family (orders, customer auth, agent contexts), so every batchable read, including `checkout/config`, lives in a read-only family. Splitting the API into more bundles does not help under workerd's module registry ([lessons](./PERFORMANCE-RELEASE.md#lessons-from-measurements)), so the API stays one script.

workerd compiles every JavaScript module when an isolate starts, whatever the request runs. A Text module is a string and is not compiled. Large data is in Text modules:

- The OpenAPI contract and the agent operation manifest: `apps/api/src/generated/*.gen.txt` (Wrangler's default `*.txt` rule). Their generated `.gen.ts` loaders parse the manifest when an agent route first loads it and serve the contract on the first `/openapi.json` request.
- The Bangladesh places dataset: a `rules` entry in `apps/api/wrangler.jsonc` makes `places/places.json` a Text module. The pack parses it when a seed runs.
- Shared tables the browsers import as JavaScript (checkout copy, address and phone metadata, notification copy, the permission table, the approval page's English words): `scripts/generate-worker-text-data.mjs` writes them as `*.gen.txt` and `apps/api/src/text-data/` parses them on first use.

`pnpm check:api-bundle` fails above 9.25 MiB of JavaScript (`API_SCRIPT_BUDGET_BYTES`). Vitest (`vitest.config.ts`) and Node scripts (`scripts/text-module-hooks.mjs`) load a `*.txt` import as its text, as Wrangler does.

A database client is made per call, so no binding outlives its request. Its relational schema (the `db.query` API) comes from the schema module only, so `packages/database/src/drizzle-clients.ts` derives it once per isolate. Deriving it per call cost about 1.3 ms of CPU each, and a batch makes one client per part.

Rules that keep the first view after a deploy fast:

- Put a large dataset in a Text module and parse it where it is used. A JSON or object literal is code that every API isolate compiles.
- The storefront server build is minified (`vite.build.rolldownOptions.output.minify` in `apps/storefront/astro.config.mjs`); Astro turns `build.minify` off for it.

## Images

- Uploads get WebP renditions at `media/<id>.<ext>/<w>.webp` on a fixed ladder (`MEDIA_VARIANT_WIDTHS` in `packages/shared/src/media-variants.ts`: 144 to 960, each step at most 1.2 times the one below, plus 1600 for the product page's zoom photo; master up to 2400). The dashboard browser pipeline or the CLI renders them; no Worker does. No image transformation runs on the delivery path (the storefront image service is `passthrough`).
- On the Paid profile (`planLimits().sameOriginMedia`) photos are served from the store's own origin, `/media/<id>.<ext>[/<w>.webp]`, so the LCP image reuses the page's connection (a separate media host costs a DNS lookup, a TLS handshake and an HTTP/2 connection before the first byte). The gateway answers `/media/…` before Astro (`apps/storefront/src/lib/media-proxy.ts`): a data-center Cache API hit is one cache read; a miss streams the object from the API Worker over `BACKEND_API` (`GET /api/v1/media/<key>`, answered only for the internal service origin) while a copy is stored. A copy older than a day is still answered at once and read again behind the answer, so no buyer waits for it; a deleted photo goes with that read, and no copy lives past seven days. Keys carry the store origin, not the Worker version, so copies outlive a deploy. Objects up to 8 MiB are stored; larger ones, and range requests, pass through. Every response is `public, max-age=31536000, immutable`. `resolveMediaUrl` (`apps/storefront/src/lib/media-url.ts`) swaps the platform media address for the store origin (`STOREFRONT_URL`) in the URL, so `srcset`, preloads, Open Graph, JSON-LD and feeds all carry the absolute store-origin URL, and the media-host preconnect hints are dropped. A merchant-chosen canonical CDN (Settings → Media) keeps its own host; video files keep the media address. Free keeps the direct media address and its preconnect hints: every photo here is a Worker request, and Free has 100,000 a day. The API tells the storefront through the layout (`platform.sameOriginMedia`). The dashboard keeps the media address.
- Every storefront surface uses `srcset` and `sizes` from those renditions (`apps/storefront/src/lib/responsive-image.ts`). The home hero and the product gallery's main photo use `capSizesDensity`: it repeats each `sizes` entry first under `(min-resolution: 2.5dppx)` with the width scaled by 0.666, so a DPR 3 phone fetches about 2x pixels, not 3x. Card photos use the phone-only `capPhoneSizesDensity`. Thumbnails and screens below DPR 2.5 keep full density. The gallery's first five thumbnails load eagerly at `fetchpriority="low"` (both rails share one `sizes`, so a hidden rail names the visible rail's file and nothing downloads twice); the rest are lazy. The homepage's lead section loads its first row of card photos eagerly, app section skins included (`aboveFold` in their data).
- No Worker renders images: there is no Cloudflare Images binding, so no per-transformation bill and no extra Cloudflare product per store (`pnpm check:env` rejects an `images` binding). The dashboard browser encodes the ladder with the original on upload, and `scalius media upload` encodes it on the merchant's machine (optional `sharp`) and saves it. Uploads by an agent over MCP and URL imports store the original only; the image is pending (`variant_width` NULL) and buyers get the original, correct but larger. Any open, visible dashboard tab renders pending images in the background with the same browser pipeline (`media-manager/utils/pending-renditions-runner.ts`: idle time, one image at a time, 10 per pass, 400 per page load, one tab at a time through Web Locks, uploads younger than 2 minutes left to their own pipeline), and the Files page offers the same pass as an "Optimize" button. A render advances the media dependency, which replaces the original everywhere.
- Images inside rich descriptions that have no renditions (external images, or an original URL saved in the text) keep their source. They get `loading="lazy" decoding="async"` (the first image of priority content stays eager), their authored `width` and `height`, and a size from the URL when an image CDN states both.
- Product JSON-LD states the description once (plain text, at most 1,000 characters), never per variant. Each variant carries one photo and no repeated brand. The script is capped at 20 KB. A product whose variants do not fit lists the complete variants that do, in order. The page still sells every SKU.

## Delivery rules

Build output, the CSS inline limit, the preconnect `Link` header and the links loaded ahead are in [apps/storefront/README.md](../apps/storefront/README.md). Rules that protect first paint:

- Astro sessions are off (`session: false` in `apps/storefront/astro.config.mjs`), so the adapter adds no KV session driver.
- Analytics scripts that run in Partytown load through a hashed bootstrap after first paint (`apps/storefront/integrations/deferred-partytown.mjs`). The Cloudflare Web Analytics beacon loads as a module script with `fetchpriority="low"` (`apps/storefront/src/lib/analytics-script-delivery.ts`).
- A page links only the CSS of what it draws. The store's header, footer, home sections and product card styles are their own sheets (`integrations/surface-sheets.mjs`), linked in the head when no app skin draws that unit and by the unit itself when a skin falls back; rich text links its sheet only where it renders (`RichTextStyles.astro`). Astro links the CSS of every component a page imports, so a product page an app theme drew carried 37 KiB (brotli) of render-blocking CSS, 11 KiB of it the store's unused header, footer, sections and card, plus 43 KiB raw of rich-text CSS for a description the theme drew itself.
- The theme's heading face is preloaded only from 640 px (`media` on the preload in `ThemeFonts.astro`). On a phone on slow 4G the preload competed with the render-blocking CSS and the LCP photo and cost LCP. Every face swaps over a metric-matched fallback, so CLS stays 0.
- Every font stack names the installed Bengali font (`Bengali System`, a `local()` face in `theme-fonts.ts`, right after the Bengali web family). The Taka sign of every price is outside the web font's range, so without a named face it took the platform's font search on the first layout: 35-40 ms of main thread on a laptop and the phone's 4x CPU multiplies it; naming the face removed it. A new first-layout cost shows only as main-thread time: compare builds with a trace (`Tracing.start` with `devtools.timeline`) and read the `Layout` and `UpdateLayoutTree` events before `firstContentfulPaint`; a throttled run hides it behind the network.
- The first add to cart loads the drawer and nothing that only re-checks API answers: no zod, no generated SDK, no checkout language catalog, no runtime class merger (tailwind-merge; the drawer and search write out the class lists the merge kept) (gzip budgets 60 KiB first paint and 104 KiB added by the add, `BUDGET_GZIP_KIB` in `apps/storefront/scripts/client-chunk-graph.mjs`). Every storefront deploy checks them on the build it ships (`pnpm check:storefront-budgets`) and stops on a broken budget or a missing build; `client-chunk-graph.test.ts` runs the same checks on a local build and says so when it skips for want of one. A shared chunk carries every export any page uses of each module in it, so a buyer page that imports one constant from a module that builds a zod schema, or one helper of a large module, downloads the rest: keep what buyer pages need in small modules (`catalog-filter-keys.ts`, `line-identity.ts`, `review-links.ts`) and load the rest on first use. React's DOM renderer is most of what is left. The cart page and the payment step are held to the same promise and to their own first-paint budgets (store apps' buyer blocks draw through `lib/buyer-ui/lazy.ts`, which loads the renderer only for a block). Local dev transfers Vite's unbundled modules; measure a build.
- Content that buyers see at first paint is in the HTML, not fetched by a page script. The empty cart's "Popular now" products are drawn in the cached cart shell (one more batch part, lazy photos, so a full cart never fetches them). Fetched by the cart script, they were the phone LCP.
- The preconnect `Link` header stays a fixed CDN origin. A preconnect transfers no merchant bytes, so Cloudflare's URI-keyed Early Hints cache cannot serve stale price, stock or hero content.
