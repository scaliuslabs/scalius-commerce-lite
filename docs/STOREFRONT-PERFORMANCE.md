# Storefront performance

How the storefront renders and caches a page, what each page may cost, and how to measure it. What a release must meet is in [PERFORMANCE-RELEASE.md](./PERFORMANCE-RELEASE.md).

## Render path

```text
Visitor -> storefront Worker (gateway)
             |- hit:  stored HTML, checked against a change frontier
             `- miss: Astro render -> ONE GET /api/v1/storefront/batch
                                        | service binding BACKEND_API
                                        v
                                      API Worker (placed beside the database)
                                        each part: validated Cache API entry, else rendered
```

1. **Gateway.** `StorefrontGateway` (`apps/storefront/src/worker.ts`) stores anonymous public pages in the Cache API (`apps/storefront/src/lib/public-worker-cache.ts`). It is not placed, so hits stay at the visitor's edge.
2. **Render.** A page starts all its public reads together, the layout read included. The transport (`joinReadBatch` in `apps/storefront/src/lib/api/transport.ts`) sends them as one batch: one service-binding hop and one API invocation.
3. **Batch.** The API Worker answers each part from a validated Cache API entry or renders it in the same invocation.

A batch carries at most 8 parts of at most 2,048 characters each, every part a route in `PUBLIC_API_CACHE_ROUTES` (`packages/shared/src/public-api-cache-routes.ts`). It rejects cookies and credentials.

| Page | Parts beside `storefront/layout` | Round trips | Waves |
| --- | --- | ---: | ---: |
| Home | `storefront/homepage`, `shipping-methods`, `checkout/config` | 10 | 2 |
| Landing page | `storefront/landing/<slug>`, `shipping-methods`, `checkout/config` | 10 | 2 |
| Product | `products/<slug>`, `shipping-methods`, `checkout/config` | 19 | 3 |
| Category | `categories/<slug>/products?...` | 5 | 3 |
| Collection | `collections/<id>?...` | 6 | 3 |
| Search | `products?...&search=...` | 5 | 2 |
| Browse all (`/search`, no words) | `products?...` | 7 | 3 |
| Cart shell | `locations/cities`, `shipping-methods`, `checkout-languages/active`, `checkout/config`, `products/recommendations?limit=8` | 13 | 2 |
| Checkout shell | `checkout/config`, `checkout-languages/active` | 7 | 2 |

Round trips and waves are the D1 budgets of a cold render on a seeded store whose home page uses every section type; a D1 batch counts as one round trip. They are the measured values, so any new statement or wave fails the suite. A **wave** is a round of D1 calls that must wait for the previous one and costs a full database round trip: a new sequential `await` in a storefront read fails even when the query count stays the same.

Installed apps add no call: component sections, product blocks and skins draw at the edge from data these parts already hold. App sections that name products cost the page 2 more round trips and 1 wave for one source, 3 and 2 for two. App blocks on a buyer's own pages (cart, checkout, confirmation, account) are a typed UI tree the API validates and core draws: never publicly cached, and no app code runs in the buyer's browser.

### Transport rules

- A read joins the pending batch until the render yields (`setTimeout 0`). A lone read goes as itself unless the page proof needs a batch. Authenticated, private, write and non-cacheable reads are never batched.
- If the API answers the batch with a non-200 status (for example during a deploy), each read goes alone.
- The batch has an 8 s deadline. A read addressed to a public API URL gets a 2 s service-binding deadline, then one HTTPS retry. A read addressed to the internal service origin (the first batch of every render: the platform API URL arrives with the layout) has nothing to retry and keeps its full deadline.
- Pages that `isLayoutBatchedPagePath` lists wait for the layout together with their own reads; every other route waits for the layout first.
- A part that fails fails alone (status 502 for that part). All parts render at once: a lower limit costs an extra wave.
- The batch response is `private, no-store` and public API responses carry `no-store` CDN headers, so no CDN copy skips validation. Workers Cache stays unconfigured on both Workers for the same reason: a hit runs no code and cannot validate (`pnpm check:env`).

### API placement

The API runs beside the store's database, not beside the visitor: a wave costs about 200 ms from Europe to a database in Hong Kong, 1-5 ms beside it. Each deploy decides the region (`scripts/api-region.mjs`) and prints it, in the plan too:

| Database | Region |
| --- | --- |
| D1 | The cloud region in or next to the data center that serves the database |
| Turso | The region its host names (`<database>.aws-eu-west-1.turso.io`) |
| PostgreSQL, or a place the deploy does not know | Cloudflare chooses (`"placement": { "mode": "smart" }`, the committed value); it needs up to 15 minutes of traffic from several data centers to settle |

`--api-region aws:eu-central-1` names one instead. `apps/api/wrangler.jsonc` never holds a region (`pnpm check:env`): a new store would inherit it. Your own `--wrangler-config` keeps the placement it has.

## Page cache

### Which requests use it

A request uses the shared page cache (`getPublicStorefrontCachePolicy`) when all of these hold:

- The method is GET or HEAD.
- It carries no theme preview cookie whose signature verifies. Nothing else about the buyer matters, a session included: the public render receives no cookie and no credential header.
- After tracking parameters leave, the query has at most 30 entries, each key at most 64 characters and each value at most 512.
- The path is public (`isPublicCachePath`): pages, feeds, sitemaps, `/robots.txt`, `/llms.txt`, `/.well-known/ucp` and the buyer shells (cart and checkout). Private paths are in the [storefront README](../apps/storefront/README.md#public-cache-and-private-pages).

`X-Cache-Status` reports the lane:

| Lane | Meaning |
| --- | --- |
| `HIT`, `MISS` | Served from the cache; rendered (and stored) now |
| `STALE` | The database does not answer: served as last checked, `checked=123s-ago` |
| `UNAVAILABLE` | The same, with nothing to show: a 503 |
| `BYPASS`, `NO_CACHE` | Not a cacheable request |
| `BYPASS_AUTH` | A theme preview |
| `BYPASS_DEGRADED` | Rendered from a failed read (`markRenderUncacheable`), or with the default theme because the API sent a theme document this storefront cannot read. Never stored |

A request that waited says how long after its lane: `HIT; frontier-wait=183ms`, `MISS; slow-check=95ms`. Direct API reads report `HIT`, `MISS`, `REFRESH`, `STALE` or `BYPASS`.

### Key

```text
<origin>/__cache/<BUILD_ID>/<storefront Worker version>/dvc<path><query>
```

- The path and query are canonical: sorted, empty values and tracking parameters (`isStorefrontTrackingQueryParam`) removed, search whitespace collapsed, defaults (`page=1`, `sortBy=newest`) dropped. The gateway renders this URL without cookies, so every anonymous visitor gets the same bytes. The browser's address keeps its parameters. An unknown parameter stays, because it may change the page.
- A product page is one entry whatever its variant link says: `variant=<sku id>` (and `size`, `color`) leave the key and never reach the render. An inline script holds the price, stock and option states unpainted until the browser selects that SKU, so every ad click on a variant is an edge hit.
- A market presence page keeps its subfolder in the key (`/en-in/products/<slug>`) and is stored after its links are rewritten, so a hit costs no rewrite. The `localization` cookie never bypasses the cache.
- The Worker version is `CF_VERSION_METADATA.id`. Without the binding nothing is cached. Every deploy therefore starts the public cache cold, one miss per page and data center; nothing purges old entries. The API deploys before the storefront, so old storefront HTML stays consistent with the API that rendered it.

### Validity

A page entry is valid by committed dependencies, not by age, so an unchanged entry can hit for months. The registry, proofs, `_sv` links and `validUntil` are in [packages/core/src/cache-deps/README.md](../packages/core/src/cache-deps/README.md). Facts that shape performance:

- A page entry carries the union of its parts' dependency hashes (at most 1,024). A page is stored only when every API read of its render came through a batch part with a proof.
- The gateway validates a hit against a frontier of its data center that is at most 15 s old (1 s for a request carrying `_sv` and for the cart and checkout shells). It refreshes the frontier in the background after 0.5 s. Past the bound the refresh blocks; if it gets no answer in 1.5 s, the page is served as last checked, for at most 10 minutes (`packages/shared/src/cache-frontier-check.ts`); one request every 5 s asks again, and a page that would need a render is a quick 503. An entry older than the frontier's horizon takes a slow check at the API, bounded at 1 s. One refresh and one slow check run per isolate.
- A stored page carries `Link` preloads of its own build stylesheets and preloaded fonts (`pageEarlyHintLinks`, at most six). Cloudflare answers the next request with them as 103 Early Hints before the Worker runs. Only files named by their content qualify (`/_astro/…`, and app release files under `/_x/<id>/<SHA-256>/…`): a hint remembered from an older deploy costs at most a wasted fetch.
- A scheduled change (a promotion start or end) sets `validUntil`, and the gateway never serves the entry at or after it. The cart, the checkout and a signed-in buyer have no such allowance.
- Public product, search and feed data carry `availabilityBand`; `stock` and `reservedStock` there are never exact quantities. A write inside one band changes no bytes and no dependency. Cart and checkout stay the live authority.

### A limit on made-up addresses

A miss whose canonical address has a query (search words, filters, sort, page number) counts against its client address: 300 renders a minute per data center (`apps/storefront/src/lib/miss-limit.ts`, the `RL_STANDARD` binding), then a 429 page before any render or API read. Hits and pages without a query are never counted.

## Buyer shells: cart and checkout

The `GET /cart` and `GET /checkout` HTML does not depend on the buyer, so the gateway caches it like a public page (`isBuyerShellPathname`).

- The cart lines live in `localStorage` (`cart:v3`). An inline script paints them, or the empty state, before first paint; the checkout page does the same for a browser without a checkout session. The page scripts' config and copy (about 40 KB) are inlined after the content, so the content paints without waiting for them.
- Sign-in state comes from the browser (`cs_auth=1`). Saved details, discounts, cart validation, the tax quote, payment options and the order come from no-store APIs or the POST.
- The key drops every query. A POST is never cached. `/checkout/quick`, receipts, payment recovery and accounts are never shells.
- A failed read ("checkout unavailable") renders for this request only. A store that is really unavailable is a valid answer and is stored.
- The browser copy stays `private, no-cache, no-store, must-revalidate`, because the buyer types contact and payment details into the page. Prefetch of `/cart` and `/checkout` stays off.

## Budgets and guardrails

| Guardrail | Limit | Where |
| --- | --- | --- |
| API calls per page render | 1 for home, product, category, search, cart and checkout | test suite |
| D1 round trips and waves of a cold render | the table under [Render path](#render-path), plus exactly 1 validation statement in wave 1 | test suite |
| The same page again (all parts validated hits) | exactly 1 statement, 1 wave, identical bodies | test suite |
| API Worker size | at most 90% of 64 MiB uncompressed, and at most 1 MiB of JavaScript in the entry and its static imports | `pnpm check:api-bundle` (also in every deploy) |
| CPU of a storefront page on a fresh API isolate | under 300 ms for the product and home batches (measured 136 and 124 ms) | test suite |
| Product JSON-LD | at most 20 KB (`PRODUCT_JSON_LD_MAX_BYTES`) | the render itself |
| Buyer-page JavaScript | `BUDGET_GZIP_KIB` in `apps/storefront/scripts/client-chunk-graph.mjs` | `pnpm check:storefront-budgets` (every storefront deploy) |
| TTFB, LCP and CLS in a real browser | below | `pnpm perf:storefront` |
| D1 and CPU cost per operation | [SCALE.md](./SCALE.md) | `pnpm capacity:budget` |

The validation statement reads the clock and the current Platform settings together before any cold render. A cached Platform snapshot cannot replace it, because a new address must apply at once.

## `pnpm perf:storefront`

`scripts/storefront-perf.mjs` measures TTFB, LCP and CLS of built Workers (default `http://localhost:4391`), with GET requests only except for the local `--d1-explorer`. It checks the home page, the first category and product linked from it, `/search?q=a`, `/cart` and `/checkout`, on a phone (390x844, DPR 3, 150 ms latency, 1.6 Mbps down, 4x CPU slowdown) and a desktop (1440x900). It exits 1 when a threshold is exceeded:

| Metric | Threshold | Flag |
| --- | --- | --- |
| Cache-hit TTFB, the first request's and sparse hits included | 50 ms | `--budget-ttfb-hit-ms` |
| Cache-miss TTFB (and pages that always render) | 300 ms | `--budget-ttfb-miss-ms` |
| Phone LCP | 1200 ms | `--budget-lcp-phone-ms` |
| Desktop LCP | 300 ms | `--budget-lcp-desktop-ms` |
| CLS (either profile) | 0.01 | `--budget-cls` |

Other flags: `--base <origin>`, `--paths "/,/products/x"`, `--runs <n>` (default 3), `--profiles phone,desktop`, `--no-browser` (TTFB only), `--json`, `--media-url <origin>`, `--no-binding-check` and `--cdp-port <port>`.

**Sparse hits.** Hits share one frontier per data center, so a quiet store's hit can wait on a blocking refresh. `--sparse` times a second set of hits, each after a 1.5 s wait (`--sparse-ms <n>`, above 1000), and holds their median to the hit threshold.

**On a local stack.** With the local API running and the storefront built, write and serve its config from the repo root (set `SCALIUS_DEV_API_PORT` to match a non-default API):

```sh
SCALIUS_DEV_STOREFRONT_PORT=4391 node scripts/dev-ports.mjs storefront-config
pnpm --dir apps/storefront exec wrangler dev --config wrangler.local.json --local
pnpm perf:storefront --base http://localhost:4391 --d1-explorer http://localhost:8811
```

- `--d1-explorer <origin>` forces real misses: it advances the store dependency and the clock through the Wrangler local explorer. Both origins must be loopback. Without it the first request is reported as "first" (a miss or a hit, whatever the edge had).
- Leave the generated `wrangler.local.json` in `apps/storefront/`. Inside `dist/server` the frontier client can be missing and every page a `MISS`. Check that a repeated request reports `HIT` before you time hits.
- Wrangler's dev registry is shared by every local stack, so the script first checks that the home page carries its own canonical origin (`node scripts/dev-ports.mjs verify-binding` runs the same check).

**Against a live store.** `pnpm perf:storefront --base https://shop.example.com` reads only. A miss cannot be forced: the first request counts as one only when the edge says `MISS`. Hit TTFB is judged less the network round trip (`/cdn-cgi/trace`). Miss TTFB includes it: from Bangladesh some ISPs reach Cloudflare in Europe as often as in Singapore or Hong Kong, which adds 150-450 ms per connection, so read the data center from `cf-ray` before you blame the server.

**Against other platforms.** `pnpm perf:compare --site <label>=<url> --site ...` runs the same profile on any public stores; the header of `scripts/storefront-compare.mjs` says what it records. Read its floor column before you compare server times.

## Real-user measurement

Lab runs say what a page can do; this says what buyers get. One page view in ten (`RUM_SAMPLE_RATE`) observes LCP, INP and CLS and, when the page is hidden, sends one beacon to `POST /api/rum`, which writes one Workers Analytics Engine data point (dataset `scalius_storefront_rum`, the optional `RUM` binding; without it reports are dropped). It loads after the page is idle, sends nothing without the buyer's analytics consent, and holds a page type, a device class, a connection word and the numbers: no URL, id or buyer value.

| Column | Holds |
| --- | --- |
| `index1`, `blob1` | page type: `home`, `category`, `product`, `search`, `cart`, `checkout`, `content`, `other` |
| `blob2` | device: `phone` under 768 px, `tablet` under 1024 px, `desktop` |
| `blob3` | connection: `slow-2g`, `2g`, `3g`, `4g`, `unknown` |
| `blob4`, `blob5` | store host, build ID |
| `double1`, `double2`, `double3` | LCP ms, INP ms, CLS; -1 when the view did not produce it, so every query filters `>= 0` |

Weight every aggregate by `_sample_interval`, because Analytics Engine samples under load. p75 LCP per page type on phones over the last 7 days (change `double1` in both places for INP or CLS; group by `blob5` to compare releases):

```sql
SELECT
  blob1 AS page,
  SUM(_sample_interval) AS views,
  quantileExactWeighted(0.75)(double1, _sample_interval) AS lcp_p75_ms
FROM scalius_storefront_rum
WHERE timestamp > NOW() - INTERVAL '7' DAY
  AND blob2 = 'phone'
  AND blob4 = 'shop.example.com'
  AND double1 >= 0
GROUP BY page
ORDER BY views DESC
```

Run it with `POST https://api.cloudflare.com/client/v4/accounts/<account id>/analytics_engine/sql` (body: the query, bearer token with Account Analytics Read), or in the dashboard under Workers & Pages > Analytics Engine. "Good" at p75 is LCP at most 2500 ms, INP at most 200 ms, CLS at most 0.1. Count `views` first: a store with few visits has too few reports for a p75 on a rare page. It does not see buyers who refused analytics, views hidden before the beacon starts, or prerendered pages.

## Catalogue scale

`scripts/catalog-scale-seed.mjs` fills a migrated local D1 state that you own with a deterministic large store: about 30,000 products and 80,000 SKUs, or with `--profile huge` 50,000 products and a million orders (about 30 minutes, 4 GB). It refuses the shared repo `.wrangler` state. Its header has the commands, the contents and `--verify`.

```sh
SCALIUS_WRANGLER_STATE=/tmp/catalog-scale/state node scripts/deploy.mjs --migrate-only --local
node scripts/catalog-scale-seed.mjs --state /tmp/catalog-scale/state
```

**Projections.** Listings, counts, the product sitemap and recommendations read stored projections (`product_buyer_state`, `product_facet_values`, `product_recommendations`, `product_sales_stats`), never per-request eligibility over every SKU. Every product, SKU, option, stock and checkout write appends the refresh statements to its own batch, so the projection commits with the write (`packages/core/src/modules/products/catalog-projections.ts`). They are not authority: cart validation and checkout are. Changing the price increment (Settings → Markets, on the backup market) queues a full rebuild, because card prices round to it, and so does the first maintenance run of a release that changed a projection's definition. A rebuild that finds no drift advances no dependency.

**Listing reads.** Counts stop at `lists.countCap` and numbered pages at `lists.maxOffset` ([limits](./HOSTING.md#large-lists)). For the plain shop-all page the lowest and highest price are one index probe each. A scoped or filtered listing reads its own rows once for the count and both prices. A numbered page deeper than the limit is empty, reads no rows and gets 404 from the storefront; `newest`, `price-asc` and `price-desc` continue with the `cursor` from `pageInfo.endCursor`.

## Cold start

A cache miss on a fresh API isolate pays module start-up on top of the render, once: a page is one batch. The API uploads as chunks (`scripts/split-api-bundle.mjs`), and workerd compiles a chunk when something first imports it, so an isolate compiles the entry's static imports, then only the route families it serves (`config`, `catalog`, `content` and `buyer` for the public API). A render must not load `buyer` (orders, customer auth, agent contexts), so every batchable read, `checkout/config` included, lives in a read-only family.

- Put a large dataset in a Text module (`*.gen.txt`, or a `rules` entry in `apps/api/wrangler.jsonc`) and parse it where it is used. A JSON or object literal is code that every isolate compiles: about 120 ms for the Bangladesh places. The OpenAPI contract, the agent manifest and the tables shared with the browsers (`scripts/generate-worker-text-data.mjs`) are Text modules already.
- `pnpm check:api-bundle` fails when the entry and its static imports pass their budget, and names any router, core module or unlisted package that a static import brings into the start, with the chain of imports.
- A database client is made per call, so no binding outlives its request, but its relational schema is derived once per isolate (`packages/database/src/drizzle-clients.ts`): per call it cost about 1.3 ms of CPU each.
- Drizzle's own statement writer copies the values once for every level of nesting. `packages/database/src/drizzle-sql-text.ts` replaces it on the one Drizzle version it was written for (about 2.5 ms less CPU on an uncached product page).
- The storefront server build is minified in `astro.config.mjs`, because Astro turns `build.minify` off for it.

## Images

- **Renditions.** Uploads get WebP renditions at `media/<id>.<ext>/<w>.webp` on a fixed ladder (`MEDIA_VARIANT_WIDTHS`: 144 to 960, 1600 for zoom; master up to 2400). The dashboard browser or the CLI renders them, never a Worker, and nothing transforms an image on delivery. Every browser can, Safari included, whose canvas writes no WebP: a web worker resizes the photo and encodes it with libwebp as WebAssembly (about 100 KB, loaded at the first upload), one photo at a time. Each size comes from the original or from one at least twice as wide, and a photo's own busyness sets the quality (`mediaVariantEncoding`): calm photos on white get more, cloth and leaves less. Uploads by an agent over MCP and URL imports store the original only: buyers get it, correct but larger, until any open dashboard tab renders the pending ones in the background (or "Optimize" on the Files page does).
- **Ground and focus point.** While it makes the renditions, the dashboard browser also measures what lies behind the thing on the photo (`white`, the page's own, `clear`, a cut-out, or `scene`) and guesses the point to keep in view when a frame cuts it: a head first, else where there is most to see, the middle when unsure. The merchant can move that point in the file's details. The store's own pages read both from the photo's published address, a fragment (`.../1600.webp#scene,50,18`; `mediaGroundOf` and `mediaFocusOf` in `packages/shared/src/media-variants.ts`; no point means the middle); every size made from that address drops it. Photos that have renditions but were never measured are measured in the background, on a small rendition.
- **Address.** A photo comes from the media address (`mediaUrl`, the bucket's custom domain), so no Worker runs; feeds, JSON-LD, social tags and emails name it too. A store without a media address serves every photo from its own (`/media/<key>`).
- **First screen.** At standard capacity (`storeLimits().sameOriginMedia`) the photos of the first screen come from the store's own origin, so the largest paint waits for no second connection. One pass over the finished page decides which (`apps/storefront/src/lib/first-screen-photos.ts`): an image without `loading="lazy"` and without `fetchpriority="low"`, a preloaded image, a video's poster; or the first two photos where a page marks none. Sections, themes and apps get it from ordinary markup. A photo has one address on a page: with two, the browser downloads it twice and paints the largest one late. A merchant-chosen canonical CDN (Settings → Media) keeps its host for every photo. At small capacity every photo keeps the media address, because each one served by the store is one of the day's 100,000 requests.
- **Media proxy.** The gateway answers `/media/<id>.<ext>[/<w>.webp]` before Astro (`apps/storefront/src/lib/media-proxy.ts`): from the data center's cache, else streamed from the API Worker while a copy is stored. A copy older than a day is answered at once and read again behind the answer; none lives past seven days, so a deleted photo is gone by then. Copies outlive a deploy. Objects above 8 MiB and range requests pass through. Browsers keep a photo for a year.
- **Sizes.** Every surface uses `srcset` and `sizes` from the renditions (`apps/storefront/src/lib/responsive-image.ts`). `capSizesDensity` makes a DPR 3 phone fetch about 2x pixels for the hero and the main product photo, and `capPhoneSizesDensity` does it for cards. The gallery's first five thumbnails load eagerly at `fetchpriority="low"`, the rest lazily. The homepage's lead section loads its first row of card photos eagerly, app skins included (`aboveFold` in their data).
- **Images in descriptions** without renditions keep their source and get `loading="lazy" decoding="async"` (the first image of priority content stays eager) and their authored size.
- **Product JSON-LD** states the description once (at most 1,000 characters) and one photo per variant. A product whose variants do not fit 20 KB lists the complete ones that do, in order; the page still sells every SKU.

## Delivery rules

Rules that protect first paint. Page headers and the links loaded ahead are in the [storefront README](../apps/storefront/README.md).

- **Page scripts.** The first add to cart loads the drawer and nothing that only re-checks API answers: no zod, no generated SDK, no checkout language catalogue, no runtime class merger. `pnpm check:storefront-budgets` holds the product page, the cart page and the payment step to their gzip budgets on the build every deploy ships. A shared chunk carries every export any page uses of each module in it, so a buyer page that imports one constant from a module that builds a zod schema downloads the rest: keep what buyer pages need in small modules (`catalog-filter-keys.ts`, `line-identity.ts`, `review-links.ts`) and load the rest on first use. Local dev transfers Vite's unbundled modules; measure a build.
- **CSS.** A page links only the CSS of what it draws. Astro links the CSS of every component a page imports, so the store's header, footer, home sections and product card are their own sheets (`integrations/surface-sheets.mjs`), linked only where no app skin draws that unit, and rich text links its sheet only where it renders.
- **Fonts.** The theme's heading face is preloaded only from 640 px: on a phone the preload competed with the CSS and the LCP photo. Every face swaps over a metric-matched fallback, so CLS stays 0. Every font stack names the installed Bengali font (`Bengali System` in `theme-fonts.ts`): the Taka sign is outside the web font's range, and without a named face the platform's font search cost 35-40 ms of main thread on the first layout.
- **First-paint content is in the HTML**, never fetched by a page script. The empty cart's "Popular now" products are drawn in the cached cart shell with lazy photos.
- **Third-party scripts.** Analytics scripts that run in Partytown load through a hashed bootstrap after first paint. The Cloudflare Web Analytics beacon loads as a module script with `fetchpriority="low"`.
- **The preconnect `Link` header** stays a fixed CDN origin: Early Hints ignores cache validity, so it must never name price, stock or hero content.
- Astro sessions are off (`session: false`), so the adapter adds no KV session driver.
- A new first-layout cost shows only as main-thread time: compare builds with a trace and read the `Layout` and `UpdateLayoutTree` events before `firstContentfulPaint`; a throttled run hides it behind the network.
