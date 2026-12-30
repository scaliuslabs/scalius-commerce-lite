# Public cache validity (DVC)

How public API reads and storefront pages are cached and proved fresh (dependency validation cache). Read it before you add a buyer-visible table or column, a public reader or a cache key.

## Contract

- The API Worker caches each public read, and the storefront Worker each public page, in the Cache API (`caches.default`). There is no purge, warm list or route generation.
- An entry stores the dependency keys its render read and the change-clock value `s0` the render started at. It stays valid while no key it depends on has a clock value above `s0`.
- The storefront validates a page against a change frontier of its data center that is at most 15 seconds old (`CACHE_FRONTIER_STALE_MS`), refreshed in the background once it is older than half a second. So a page shows every write acknowledged more than 15 seconds before. A request carrying `_sv` (a merchant's own write) and the cart and checkout shells keep the 1-second bound (`CACHE_FRONTIER_DELTA_MS`).
- A public read a client asks the API for directly is validated against the API's own frontier of that data center, at most 1 second old. The storefront's batches are validated in the database, one statement each.
- While the database does not answer, an anonymous public page or direct read is served as the last answered check proved it, for at most 10 minutes (`UNCHECKED_MAX_MS`). A change the frontier knows, a passed `validUntil` and an unseen `_sv` still refuse it.
- A scheduled change (a promotion start or end) sets `validUntil`: the entry is never served at or after it. Otherwise content has no expiry.
- Objects carry a one-year storage hint (`DEPENDENCY_CACHE_RETENTION_SECONDS`). An eviction costs one render, never correctness.
- Public API responses carry `no-store` CDN headers. `pnpm check:env` fails when the API default or a named entrypoint enables the Workers Cache, or when `PublicApi` exists.
- The Worker version (`CF_VERSION_METADATA`) is part of every cache key, and page proofs also carry the API Worker version. Without a version, nothing is cached.

```text
write (any path) -> trigger -> cache_dep (key -> seq), cache_clock.seq
render -> withDependencyScope -> keys + s0 -> Cache API entry
hit    -> storefront: frontier <= 15 s old (1 s for _sv, cart, checkout) | its API batch: one validation statement
          direct API read: the API's frontier <= 1 s old
```

## Write side: registry and triggers

`CACHE_DEP_TABLES` in `packages/shared/src/cache-deps.ts` is the one registry. A registered table has `kinds` (the key kinds that cover a read of it), `noise` (columns no public payload outputs; every other column is buyer-visible) and `rules`: per event (insert, update, delete) the row image, the changed columns, a guard and the keys to advance. `CACHE_DEP_EXEMPT_TABLES` lists tables a public read may touch without a key, each with a reason.

A key is `kind:id[:facet]` or a bare constant, and ids are database row ids. `CACHE_DEP_KINDS` lists the kinds with their meaning; `cacheDep` builds the keys. Orders and order lines advance no key: no public read touches them.

`packages/database/scripts/cache-dep-triggers.ts` generates one trigger per rule. `cache_clock` (one row: `seq`, `floor`, `coarse`, `held`) and `cache_dep` (`dep`, `seq`) hold the result.

- **SQLite (D1, Turso).** The guard is the trigger `WHEN` clause and the body one `INSERT INTO cache_dep ... ON CONFLICT DO UPDATE`. Each key gets `cache_clock.seq + 1`. A batch that changes many rows naming the same keys holds the clock (`holdCacheClock`): every key takes the same value once, and the batch raises the clock at its end.
- **PostgreSQL.** Each trigger is deferred to the commit, where a transaction takes one seq under an advisory lock (so transactions commit in seq order) and appends one row per key. `cache_dep` is an insert-only log there: nothing updates a shared row, so concurrent checkouts do not fail on the clock. Readers take each key's largest seq, and the every-minute `cache_dep_compaction` drain removes superseded rows. Manual bumps use `advanceCacheDeps` (`@scalius/database/cache-dep-writes`).

What the triggers keep:

- A buyer-visible change of a registered row advances every key its rule derives, from the old and the new row image, in the same transaction, whatever code wrote the row. A move out of a menu, category, brand, product or promotion advances the one it left.
- Every change also advances `t:<table>`, except a change of a search text alone (filled in the background), which advances only `srch` (or `pg:*` for a page).
- A stock change inside the SKU availability band advances nothing. A band change advances the product keys.
- A discount code's use advances nothing, except the one that uses the code up (or gives such a use back): checkout configuration says whether any code still works.
- `rebuildCatalogProjections` sets `cache_clock.coarse = 1` for its batches. Every trigger then advances only `store`.
- Every entry depends on `store`. `POST /api/v1/cache/clear` (Settings, Advanced, "Refresh store"; permission `settings.cache.manage`) advances it.

### Market-keyed and market-invariant reads

`PUBLIC_API_CACHE_ROUTES` (`packages/shared/src/public-api-cache-routes.ts`) gives every public read a `market` field: `{ keyed: true }` or `{ invariant: <reason> }`. A route that shows a price, a translation or a market setting is keyed: its page's presence (`?presence=en-in`) is part of its key.

- A route learns its presence only through `publicMarketPresence()` (`apps/api/src/utils/public-market.ts`), which refuses an invariant route, so a read cannot vary by market while its key does not. Before a read varies by market, mark it keyed.
- It reads that market joined with its settings documents (`readPresenceMarketWithDocuments()`), in the statement it already runs.
- The storefront transport adds the presence to keyed reads only (`withMarketPresence()`), so root pages keep their keys.

## Read side: recording

`withDependencyScope(render, options)` runs one public render and returns its keys, the tables it touched and `validUntil`. The scope lives in `AsyncLocalStorage`, so concurrent requests and batch parts never mix. Every database transport reports the tables each statement touched; readers declare precise keys with `deps.*`.

- A registered table no declared key covers falls back to its coarse keys, `cacheDepTableKeys(table)`: this costs hit rate, never correctness.
- A table that is neither registered nor exempt, a settings read not pinned to its documents' rows, or more than 256 keys makes the entry uncacheable or coarse.
- Every public render declares `set:platform:document`.
- Statements sent through a raw binding (`env.DB.prepare`) instead of `getDb(...)`, and KV, R2 and provider calls, are not observed. Declare those with `deps.uncacheable(...)`, or with the settings key whose row the KV value mirrors.

## How to declare deps

Inside core, import `deps` from the `cache-deps` folder (`../../cache-deps` in a domain). The API imports `@scalius/core/cache-deps`. The full method list is `deps.ts`.

1. Declare what the output shows, where the data loads. Put the call in the shared loader, not in each route:

   ```ts
   const cards = await loadProductCards(db, ids);
   deps.products(cards.map((card) => card.id));     // p:<id> for every card shown
   ```

2. Pick the key by what would change the output:

   | Output | Declare |
   | --- | --- |
   | A product page, card, JSON-LD block or feed row | `deps.product(id)` / `deps.products(ids)` |
   | Which products are in a listing (and newest order) | `deps.listMembership(scope)`; scope is `"all"`, `categoryScope(id)` or `brandScope(id)` |
   | Sorting or filtering by price, band, discount, name or rating | `deps.listOrder("price" \| "band" \| "disc" \| "name" \| "rating", scope)` |
   | The on-sale home list's candidate window | `deps.listOrder("sale", "all")` plus `deps.products(candidateIds)` for every candidate, shown or not |
   | Facet values and counts | `deps.listFacets(scope)` |
   | Search results | `deps.search()` plus `deps.listMembership("all")` |
   | Sitemap or feed | `deps.listMembership("all")`, `deps.discoveryMembership()`, `deps.products(rowIds)` |
   | Any availability band | `deps.inventoryBands()` (`set:inventory:document`) as well as the product keys |
   | A manual collection | `deps.collection(id)` plus `deps.products(memberIds)` |
   | A dynamic collection | `deps.collection(id)` plus `deps.listMembership(categoryScope(...))`, plus `deps.listOrder(...)` when sorted |
   | A list or search that found no product | its membership or order key; `declareProductCards([])` (or `declareNoProductRow()`) adds `p:~`, `m:~` and `sold:~`, keys no row advances, for the card tables its statements still name |
   | A lookup by slug or id that found nothing, where "found" is decided live (a join, an `EXISTS`: the product page and its sections) | run the lookup in `withLookupScope(lookup, { nothingFound })`: a negative answer then depends on every registered table the lookup's statements read, by its coarse keys. A miss decided by one table with an "any row" key (`c:*`, `b:*`, `pg:*`, `col:<id>`, `rd`) or by the buyer-state projection (`lm:all`) declares that key instead |
   | A row joined by id that is gone (a placed or component SKU soft-deleted) | the key its return would advance: the SKU's own product, `deps.product(skuProductId)` |
   | Custom field values | `deps.customFieldDefinitions(ownerType)` plus the owner's own keys |
   | The store-shape counts | `deps.key(cacheDep.storeShape())` (`lm:shape`) plus the "any row" keys the read uses |
   | App output (sections, product blocks) and active apps' scripts | `deps.plugin(id)` (one installation), `deps.anyPlugin()` (which apps are active), `deps.objects(typeIds)` (public object types a section reads), declared in `packages/core/src/modules/plugins/storefront.ts` |
   | The layout of a product's page | `deps.categoryLayouts(ids)` for the categories above it (`cl:<id>`, advanced when a category's `product_layout` changes or the category goes to or leaves the trash); its own layout is part of `deps.product(id)` |
   | Recommendations | `deps.recommendations(sourceId)`, even when rows are missing. The fallback without a stored list declares its list memberships, `deps.popular()` and the products it read, never order signals |
   | A card's units sold | `deps.sold(productId)`; the popular home list and every `sort=popular` listing also `deps.popular()` |

   One row, one settings document or a global fact has a same-named call: `deps.category(id)`, `deps.brand(id)`, `deps.settings(category, key)`, `deps.theme()`, `deps.navigation(menuId)`, `deps.shipping()` and so on. `deps.anyX()` covers a list of all rows. Id helpers skip `null` and `undefined`, so `deps.brand(product.brandId)` works inline.

3. For a scheduled switch such as a promotion `starts_at` or `ends_at`, call `deps.validUntil(nextTransition)` with the next future instant among the facts read.
   An order that comes from outside and holds for a while (a search app's ranking) calls `deps.softOrdering(secondsLeft)`: the entry ends with it, and the 1-in-1,000 audit leaves it alone.
4. Facts no key can validate (a KV hint, a live provider call, a per-buyer value) make the output uncacheable. Call `deps.uncacheable("short-code")`. Never put a value in the reason.
5. Run the reader under `withDependencyScope(render, { strict: true })`. Strict mode throws `CacheDepCoverageError` when a table has no covering key, a table is neither registered nor exempt, or a key is malformed. A nested scope inherits strict mode.

## Validate and serve

- API parts: `createPublicPartReader` (`apps/api/src/public-read.ts`) validates every hit of a batch in one statement that also reads the clock and the Platform settings, renders a miss under a scope. A client's direct read (`direct`) takes the shared check first, and what it must render is charged to the client before the database is asked. After the response it re-renders 1 in 1,000 validated hits and evicts a mismatch (`[CacheAudit] stale`).
- Pages: `servePublicStorefrontRequest` (`apps/storefront/src/lib/public-worker-cache.ts`) stores a page only when every API read of its render came with a proof. An entry older than the frontier's horizon takes the slow check. The frontier routes answer only with the `X-Scalius-Frontier-Key` derived from `SCALIUS_SECRET`.
- Read your writes: admin writes answer `X-Scalius-Commit-Seq`; "view on store" links carry `_sv`.

## Add or change a schema element

**A buyer-visible table:**

1. Add it to `CACHE_DEP_TABLE_RULES` with `kinds`, `noise` and `rules`. If no public read touches it, add it to `CACHE_DEP_EXEMPT_TABLES` with a reason of more than 20 characters instead. Every table is in exactly one of the two.
2. Add a migration that installs every generated trigger verbatim, in the SQLite file and the PostgreSQL sidecar, and name it for the table in `CACHE_DEP_LATER_TABLES`. Never edit a released migration.
3. Declare precise `deps.*` in every public reader of the table.

**A column on a registered table** is buyer-visible unless you list it in `noise`: list it only when no public payload outputs it. A visible column changes the generated update triggers, so a new migration reinstalls them, and `CACHE_DEP_LATER_TRIGGERS` names it by trigger. So does a changed rule. The migrations before it stay as they were rendered: `CACHE_DEP_BASELINE_COLUMNS` and `CACHE_DEP_BASELINE_WHERE` keep their old columns and guards.

**A public reader:** declare its keys where the data loads, run it under a strict scope, mark a date-dependent fact with `deps.validUntil`, and keep per-buyer values out.

## Deploy and restore

- Deploy the API Worker and the storefront Worker together. Page proofs carry the API version, so an API-only deploy re-renders every cached page.
- After a database restore or an authority replacement, deploy both Workers before you serve traffic. Commit clocks order one database history only, and a restore can reuse earlier clock values. New Worker versions start with empty caches.

Page and render budgets: [docs/STOREFRONT-PERFORMANCE.md](../../../../docs/STOREFRONT-PERFORMANCE.md).
