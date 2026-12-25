// Source definitions of trigger-maintained projections, shared by their
// migrations (0139, 0141, 0174) and the drift check and repair that heal them.
// Pure SQL text: no bindings or database access.

const REAL_STATUSES = "('pending', 'processing', 'confirmed', 'shipped', 'delivered', 'completed')";
export const recommendationRealOrderSql = (alias: string) => `${alias}.status IN ${REAL_STATUSES} AND ${alias}.deleted_at IS NULL`;
export const recommendationBuyerSql = (alias: string) => `coalesce(nullif(${alias}.customer_phone, ''), lower(trim(${alias}.customer_email)))`;

export const recommendationOrderProductsBackfill = `INSERT INTO recommendation_order_products (order_id, product_id, created_at, buyer)
SELECT DISTINCT o.id, item.product_id, o.created_at, ${recommendationBuyerSql("o")}
FROM orders o JOIN order_items item ON item.order_id = o.id WHERE ${recommendationRealOrderSql("o")};`;

/** The pairs `recommendation_order_products` must hold for the orders `orderIds` selects. */
function recommendationPairs(orderIds: string): string {
  return `SELECT DISTINCT o.id AS order_id, item.product_id, o.created_at, ${recommendationBuyerSql("o")} AS buyer
    FROM orders o JOIN order_items item ON item.order_id = o.id
    WHERE o.id IN (${orderIds}) AND ${recommendationRealOrderSql("o")}`;
}

/**
 * How many rows are in one result and not the other (set semantics, as
 * EXCEPT both ways): both sides' `columns` in one UNION ALL, grouped, keeping
 * the groups only one side has. Each side is written once: written twice
 * (EXCEPT each way), the analytics facts' recomputation took the statement
 * past SQLite's nesting limits.
 */
export const symmetricDifference = (columns: readonly string[], expected: string, stored: string) => {
  const list = columns.join(", ");
  return `SELECT count(*) AS drift FROM (
    SELECT ${list} FROM (
      SELECT ${list}, 1 AS side FROM (${expected}) AS e
      UNION ALL SELECT ${list}, 2 AS side FROM (${stored}) AS s
    ) AS both_sides GROUP BY ${list} HAVING min(side) = max(side)) AS diff`;
};

/** Stored pairs of the orders `orderIds` selects that differ from their sources. */
export function recommendationPairsDriftSql(orderIds: string): string {
  return symmetricDifference(["order_id", "product_id", "created_at", "buyer"], recommendationPairs(orderIds),
    `SELECT order_id, product_id, created_at, buyer FROM recommendation_order_products WHERE order_id IN (${orderIds})`);
}

/** Rewrites the pairs of the orders `orderIds` selects (one batch). */
export function recommendationPairsRepairStatements(orderIds: string): string[] {
  return [
    `DELETE FROM recommendation_order_products WHERE order_id IN (${orderIds})`,
    `INSERT INTO recommendation_order_products (order_id, product_id, created_at, buyer) ${recommendationPairs(orderIds)}`,
  ];
}

const incoming = (ref: string) => `${ref}.kind = 'message' AND ${ref}.visibility = 'public' AND ${ref}.author_type IN ('customer', 'guest_receipt')`;
const open = (ref: string) => `(${ref}.status = 'open' AND ${ref}.last_message_at IS NOT NULL)`;
const openCount = (ref: string) => `(CASE WHEN ${open(ref)} THEN 1 ELSE 0 END)`;
const unassignedCount = (ref: string) => `(CASE WHEN ${open(ref)} AND ${ref}.assignee_user_id IS NULL THEN 1 ELSE 0 END)`;

const unreadTotal = `(SELECT count(*) FROM conversation_messages m JOIN conversations c ON c.id = m.conversation_id
    WHERE c.last_message_at IS NOT NULL AND m.seq > c.staff_read_seq AND ${incoming("m")})`;

// External upgrades require the verified write freeze in upgrade-provider-schema.ts; this backfill is not an online migration.
export const conversationInboxCountsBackfill = [
  `INSERT INTO conversation_inbox_counts (scope, unread, open, unassigned_open)
SELECT '*',
  ${unreadTotal},
  coalesce(sum(${openCount("c")}), 0), coalesce(sum(${unassignedCount("c")}), 0)
FROM conversations c;`,
  `INSERT INTO conversation_inbox_counts (scope, open)
SELECT 'u:' || assignee_user_id, count(*) FROM conversations c
WHERE ${open("c")} AND assignee_user_id IS NOT NULL GROUP BY assignee_user_id;`,
];

/** Each code discount's uses and what it gave per currency, as its redemptions say (one given back is no use). */
const promotionUsageSource = `SELECT promotion_id, currency_code, count(*) AS uses, sum(discount_amount_minor) AS discount_minor
  FROM promotion_redemptions WHERE id NOT IN (SELECT redemption_id FROM promotion_redemption_releases)
  GROUP BY promotion_id, currency_code`;
export const promotionUsageBackfill = `INSERT INTO promotion_usage (promotion_id, currency_code, uses, discount_minor)
${promotionUsageSource};`;
export const promotionUsageRebuild = ["DELETE FROM promotion_usage;", promotionUsageBackfill];
/** Counters that differ from the redemptions (a code whose every use was given back equals none). */
export const promotionUsageDriftSql = symmetricDifference(["promotion_id", "currency_code", "uses", "discount_minor"],
  promotionUsageSource, "SELECT promotion_id, currency_code, uses, discount_minor FROM promotion_usage WHERE uses <> 0");

/** Run as one transaction; normal writes use only trigger deltas. */
export const conversationInboxCountsRebuild = ["DELETE FROM conversation_inbox_counts;", ...conversationInboxCountsBackfill];

/** Counter rows that differ from the conversations (a zero assignee row equals none). */
export const conversationInboxCountsDriftSql = symmetricDifference(["scope", "unread", "open", "unassigned_open"],
  `SELECT '*' AS scope, ${unreadTotal} AS unread, coalesce(sum(${openCount("c")}), 0) AS open,
      coalesce(sum(${unassignedCount("c")}), 0) AS unassigned_open FROM conversations c
    UNION ALL SELECT 'u:' || assignee_user_id, 0, count(*), 0 FROM conversations c
    WHERE ${open("c")} AND assignee_user_id IS NOT NULL GROUP BY assignee_user_id`,
  `SELECT scope, unread, open, unassigned_open FROM conversation_inbox_counts
    WHERE scope = '*' OR unread <> 0 OR open <> 0 OR unassigned_open <> 0`,
);

/**
 * `product_facet_scope_counts` (0174) from its sources: every public product
 * counted once per scope (its category, its brand) for each of its facet
 * values, the scope's products, the other scope and its whole-star rating;
 * a facet value's sample is the scope's smallest product with it (the
 * triggers then keep a sample until its product leaves). The migration's
 * backfill and the rebuild's repair (one statement).
 */
export const facetScopeCountsSelect = `SELECT scope.scope_kind, scope.scope_id, item.facet_kind, item.facet_key, item.value_key, count(DISTINCT scope.product_id) AS product_count,
  CASE WHEN item.facet_kind IN ('attribute', 'option') THEN MIN(scope.product_id) END AS sample_product_id
FROM (SELECT b.product_id, 'category' AS scope_kind, b.category_id AS scope_id FROM product_buyer_state b WHERE b.is_public = 1 AND b.category_id IS NOT NULL
  UNION ALL SELECT b.product_id, 'brand', b.brand_id FROM product_buyer_state b WHERE b.is_public = 1 AND b.brand_id IS NOT NULL) scope
JOIN (SELECT facet.product_id, facet.facet_kind, facet.facet_key, facet.value_key FROM product_facet_values facet
  UNION ALL SELECT b.product_id, 'products', '', '' FROM product_buyer_state b
  UNION ALL SELECT b.product_id, 'brand', 'brand', b.brand_id FROM product_buyer_state b WHERE b.brand_id IS NOT NULL
  UNION ALL SELECT b.product_id, 'category', 'category', b.category_id FROM product_buyer_state b WHERE b.category_id IS NOT NULL
  UNION ALL SELECT stats.product_id, 'rating', 'rating', CAST(CAST(stats.rating_avg_centi / 100 AS INTEGER) AS TEXT)
    FROM product_review_stats stats WHERE stats.rating_avg_centi IS NOT NULL) item
  ON item.product_id = scope.product_id AND item.facet_kind != scope.scope_kind
GROUP BY scope.scope_kind, scope.scope_id, item.facet_kind, item.facet_key, item.value_key`;

