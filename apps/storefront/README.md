# Storefront (`apps/storefront`)

The buyer-facing store: an Astro server-rendered app that runs as the `scalius-storefront` Worker. It holds no database: it reads everything from the API Worker through a service binding. The render path, the page cache and the budgets are in [docs/STOREFRONT-PERFORMANCE.md](../../docs/STOREFRONT-PERFORMANCE.md); install, configure and deploy from the [repository root](../../README.md).

`pnpm dev:storefront` (root) starts the API Worker and `astro dev` together. React is used for one Astro island (the receipt's buttons) and for the cart flyout, sign-in dialog and command palette, each mounted on demand (`src/components/client/mount-*.tsx`). Cart state is Nano Stores.

## Worker, bindings and request path

`wrangler.jsonc` is the adapter's input; `astro build` writes the config that is deployed to `dist/server/wrangler.json`.

| Binding | Purpose |
| --- | --- |
| `BACKEND_API` | Service binding to `scalius-api`. Every data read and write goes through it |
| `ASSETS` | Static assets from `./dist` |
| `CF_VERSION_METADATA` | The Worker version, part of every page cache key. Without it pages render uncached |
| `RL_STANDARD` | Rate limit on rendering made-up addresses (`src/lib/miss-limit.ts`) |
| `RUM` | Optional Analytics Engine dataset for real-user speed |
| `LOADER` | Runs the storefront code of added apps; only in the config of a `--capacity standard` deploy |
| `SCALIUS_SECRET` | The only installed secret. Every key the Worker needs is derived from it |

The entry is `src/worker.ts` (`StorefrontGateway`). Before any page render it applies a signed front-proxy header, redirects plain HTTP, refuses malformed paths, serves app release files (`/_x/`) and photos (`/media/`), refuses a page a market presence does not have, answers a listing's filter form and a buyer's market choice with a redirect, and turns an RFC 8058 one-click unsubscribe into a request the page can read. Then `servePublicStorefrontRequest()` serves a cached page or renders one through Astro. A signed-in buyer's copy gets its app form tokens after the page cache.

Astro middleware (`src/middleware.ts`) adds security headers, seeds the per-request runtime, and sets `Cache-Control`, `X-Cache-Status`, `X-Storefront-Build` and the page CSP.

## Runtime configuration and API access

`src/lib/api/runtime.ts` keeps a per-request store in `AsyncLocalStorage`. Nothing is kept in module globals, and nothing is read from Wrangler vars or build-time env.

- **Origins** come from the `platform` field of the layout read. If it fails, API callers fail closed, and the store address stays the request origin so discovery files still emit absolute URLs. A missing value stays missing.
- **CSP.** `src/lib/middleware-helper/csp-handler.ts` builds the page CSP from the merchant's "Trusted websites", the platform origins and the hosts of approved app scripts.
- **Transport.** `src/lib/api/transport.ts` owns every server-side call. A safe public read may fall back once to the public HTTPS API URL. Sensitive reads and every write fail closed.
- **Batching.** Start all of a page's public reads together, so they travel as one batch: `loadPageWithLayout()` (`src/lib/page-data.ts`) joins the layout with the page's own data.
- **Envelope.** Read modules in `src/lib/api/` call the generated SDK through the configured clients; `src/lib/api/unwrap.ts` holds the one `as` cast. Use direct `fetch` only for proxy routes and flows that need a custom body, polling or raw responses. Never use the generated singleton client.

## Public cache and private pages

- **Private paths** are `PRIVATE_STOREFRONT_ROOTS` in `src/lib/cache-policy.ts`, which also decides where no app code runs: `/account`, `/agent`, `/buy`, `/cart`, `/checkout`, `/gift-card-balance`, `/newsletter`, `/order-success`, `/pay`, `/payment-recovery`, `/theme-preview`, `/track-order`, `/warranty-claims`. They answer `Cache-Control: private, no-cache, no-store, must-revalidate`. **A new page that shows or takes a buyer's data joins the list.** `/theme-preview` is private for caching only: it is the merchant's editor canvas, where app code does run. `/compare` is public.
- `/cart` and `/checkout` are the private pages the edge may store, as buyer-agnostic shells ([how](../../docs/STOREFRONT-PERFORMANCE.md#buyer-shells-cart-and-checkout)).
- Public HTML is `no-cache` for browsers; discovery files are `public, max-age=0, no-cache, must-revalidate`.
- A page built from a failed read calls `markRenderUncacheable()`, so it is not stored.
- Public HTML carries a `Link` header with a `preconnect` to the media address; a stored page adds `preload`s of its own stylesheets and fonts (`pageEarlyHintLinks`), whose URLs are content-addressed. Never add merchant, product or query-specific URLs to it: Early Hints ignores cache validity.
- `availabilityBand` is the buyer-visible truth. Never render `stock` or `reservedStock` as counts. Cart and checkout validate quantity against the live API.
- **Market presences.** A subfolder such as `/en-in/...` serves the same route tree: the gateway (`src/lib/market-presence.ts`) renders the root route and rewrites the page's links. Code that builds a page URL itself uses `pagePath()`, `logicalPathname()` (`src/lib/presence-url.ts`) or `serverPagePath()`. A subfolder no active market holds redirects to where its page went. The `localization` cookie redirects only a top-level navigation.
- **Loading ahead.** The browser fetches the next public page ahead (`public/speculation-rules.json`): on a phone the links near the last touch, on a computer the link under the pointer. It is prefetch only: a prerendered page would run scripts and count as a view nobody made. Private roots, `/api` and `/apps` are never loaded ahead; nor is a link that opens a dialog, a new tab or a file, or carries `rel="nofollow"`.

## Same-origin proxies (`src/pages/api/`)

Proxies exist where the browser needs a same-origin cookie, the derived service token, or an unwrapped response. Every `POST` refuses cross-origin requests: use `shouldRejectCrossOriginCookieRequest()` where only the buyer's cookies give the request its power, and `isCrossOriginSubmission()` where a request without cookies must be refused too. Read-only `GET` routes need neither.

- `checkout/create-order.ts` creates the order, then the first payment session for an online gateway. It sets the receipt cookie and keeps `details.itemIssues` so the cart can repair lines.
- `checkout/payment-session/[gateway].ts` reads the receipt proof from the cookie, never from the body, and passes a backend `202 processing` through with `Retry-After`.
- `customer-auth/[...path].ts` rewrites `Set-Cookie` onto the storefront origin. `auth/logout.ts` clears the session and every receipt cookie.
- `ptproxy.ts` is the Partytown reverse proxy. Its host allowlist is exactly the hosts that `src/lib/partytown-config.ts` proxies. Never add a shared CDN.
- `/apps/[pluginId]/[...path]` (a page route) forwards to an installed app's public API route. It never caches, forwards only the `cs_tok` cookie, and draws an app's `{ page }` answer inside the store layout after sanitizing it.

## Cart and checkout

- **Cart state** persists to `localStorage` key `cart:v3` (`src/store/cart.ts`). Lines are keyed by product, SKU and a hash of the buyer inputs. Every amount comes from the server quote.
- **Cart to checkout.** `src/lib/checkout/session-state.ts` owns the `sessionStorage` keys. The cart reads back what it wrote before it leaves `/cart`; if storage is blocked, it shows an error and stays. Quick buy without JavaScript posts to `/checkout/quick`, which runs checkout as server POST steps and places a cash-on-delivery order.
- **Payment handlers** (`src/lib/checkout/registry.ts`): `cod`, `gift-card` and `deferred` (invoice, net terms, an app's pay-later) place the order, `stripe` mounts the card form, and `hosted` is the one handler for every redirect gateway, an app provider's included.
- **Partial payment.** When the store enables it, cash on delivery is hidden and online gateways show "Pay Advance via {gateway}". The API decides whether a gateway switch is allowed.
- **No sensitive URLs.** Contact details, codes, tokens, cart, payment and discount values travel in POST bodies or browser storage, never in a URL. Forms post without JavaScript where the flow allows it.
- **Order request.** It carries a `checkoutRequestId` and the `expectedQuoteFingerprint` of the verified total, and is never retried, so a slow answer cannot create a second order.

## Receipts, order lookup and paying an order

- **Receipt proof.** The API returns a receipt token at order creation. The storefront keeps it in an httpOnly cookie per order (7 days, `src/lib/order-receipt-cookie.ts`) and sends it to the API on the server. The browser never reads it. Never put it in a URL, analytics payload or log.
- **Track an order** (`/track-order`). The order number alone shows a status-only view. Full details need a one-time code sent to a contact saved on the order.
- **Paying an order** (`/pay`, `src/lib/pay-page.ts`) is the one page where a buyer pays a placed order: a failed checkout, cash or an invoice paid online early, a deposit's rest. It opens with the private link the store sent (`/pay/<token>`, which moves the token into an httpOnly cookie and redirects), with this browser's receipt cookie, or for the signed-in owner. Hosted methods need no JavaScript; a card does. The receipt, the account's order page and the emails only link here.

## Customer accounts

- The session is `cs_tok` (httpOnly). `cs_auth` is a readable hint for hydration only; submit-time checks call `/api/customer-auth/me`.
- Browser helpers (`src/lib/api/customer-auth.ts`) return an explicit `unavailable` state for timeouts, malformed answers, 429 and 5xx. Pages then show a retryable error: never treat `unavailable` as signed out or as empty history.
- Sign-in is a `method="post"` form, so Enter never puts an identity or code in a URL. The account pages render on the server and work without JavaScript.

## Discovery, SEO and structured data

- **Sitemaps and feeds fail closed** (an unavailable response) when the store address is not an absolute origin. Each active market presence serves its own.
- **Product feeds.** `/api/product-feed.xml` (Google) and `/api/facebook-feed.xml` (Meta) share `createCatalogFeedGet()`. One request lists at most `feedProductsPerRequest` products, so a larger catalogue is several files, each registered once: `?from=<start>` names a later one, and the dashboard lists them all. `?page=` and `?cursor=` answer 400. Both answer 404 when the dashboard turns the feed off.
- **Agents.** `/.well-known/ucp` advertises only catalogue search and lookup. Do not advertise checkout, cart or payment capabilities.
- **Canonical.** A listing with any filter or sort query, and a resource with `noIndex`, gets `noindex,follow`. A page number past the last page answers 404. Hreflang alternates appear only with two or more presences.
- **JSON-LD** never emits a placeholder: `brand`, `seller`, `shippingDetails` and `itemCondition` appear only when saved data exists, and `shippingDetails` only for a country where one shipping zone serves every address. A `noIndex` resource emits none. Always build image URLs with the absolute SEO URL helper (`src/lib/seo-base-url.ts`).

## Theme and layout

`Layout.astro` renders the published theme document, or the merchant's draft while the theme preview cookie is valid. `src/lib/storefront-theme-context.ts` reads what the API sends with tolerance: a key or list member this build does not know is left out or read as the default for that one value; only a newer document version or a broken document falls back to `DEFAULT_STOREFRONT_THEME`, uncached.

Components must not restyle the page canvas: imported component CSS also reaches routes that omit the component. The styles of surfaces a theme can draw instead (header, footer, home sections, product card) are their own sheets (`integrations/surface-sheets.mjs`); a file joins a surface only when nothing else draws it.

## Build

- `BUILD_ID` (`scripts/generate-build-id.js`) names the page cache's entries and the page's build. Files under `/_astro/` are named by their own finished bytes instead (`integrations/content-names.mjs`), so a deploy costs a returning buyer only the files it changed. Keep `BUILD_ID` out of browser scripts, or every build renames everything that imports them: a page says its build in `<html data-build>`.
- `integrations/build-env-isolation.mjs` keeps local env values out of `dist/`. Never write a bare `import.meta.env` (not even in a comment) or `process.env` in source.
- Keep React, React DOM, `react-dom/server` and the JSX runtimes together in `resolve.dedupe` (`astro.config.mjs`): two React copies cause invalid-hook errors under `astro dev`.

## Import boundaries

The storefront imports only `@scalius/shared` and `@scalius/api-client`, never `@scalius/core` or `@scalius/database`.

Browser code never imports the SDK, `transport.ts` or a zod schema. It calls `fetch` with `browserApiUrl()` (`src/lib/api/browser-url.ts`), or a browser read such as `src/lib/api/browser-products.ts` that sends the SDK's request and shares the server's normalizers. Language-only code imports `src/lib/storefront-language.ts`, and price-only and sign-in-only islands their own small catalogue, not the combined `storefront-copy.ts`. `pnpm check:storefront-budgets` fails when zod or the SDK reaches a buyer page; `node apps/storefront/scripts/client-chunk-graph.mjs` prints the product page's chunks.

Normalize search input with `normalizeSearchQuery()` (`src/lib/search-query.ts`) before you build an API URL or a `/search?q=` link, so equivalent queries share one cache key.
