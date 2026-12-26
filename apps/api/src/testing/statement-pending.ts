// Statements over the CTE-expansion bound today (packages/core/src/testing/statement-size.ts),
// owned by the catalog, storefront and cache data layers and scheduled as
// their own work: `route | statement` to [CTE cursors, CTE references], most
// at risk first. An entry may only shrink (both numbers); it fails once its
// statement fits, so it is removed then. Any other statement over the bound fails.
//
// SQLite 3.54.1 (workerd 1.20261110.1) refused the price-filtered listing's
// facets (now one pass with no CTE), the recommendation ranking and the
// narrowed shop-all summary (its plan is now a derived table); it accepted
// the others.
//
// 2026-11-23: the census now reads with a Cache API and lets each read's
// after-response work finish, as production does. A cached category listing
// also reads its category's ancestors (its cache dependencies) in the facet
// statement: 62 -> 63 CTE cursors, measured for the first time, not grown.
export const PENDING: Readonly<Record<string, readonly [cteCursors: number, cteReferences: number]>> = {
  "/api/v1/admin/notifications | with allowed": [108, 5],
  "/api/v1/categories/panjabi/product-summaries?page=1&limit=20 | with facet_scope": [63, 5],
  // What each order earned asks the profit report's own rule of a page of orders, and the page counts again at every reference (bound 75: analytics-statement-size.test.ts).
  "/api/v1/admin/resources/order-margins | select (with page)": [67, 9],
};

/** Statements over the bound that writes and maintenance prepare (budget cases, the cache harness), by flow and statement. */
export const PENDING_WRITES: Readonly<Record<string, readonly [cteCursors: number, cteReferences: number]>> = {
};
