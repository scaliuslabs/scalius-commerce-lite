// Internal helpers of the reviews domain: ids, time, the fail-closed settings
// read, the buyer actor and the one "reviewable line" predicate every read and
// write uses (the same facts as the `product_reviews_line_eligible` trigger,
// plus the 365-day window the trigger cannot express).
import { nanoid } from "nanoid";
import { eq, inArray, isNull, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import {
  orderFulfillmentLines,
  orderFulfillments,
  orderItems,
  orders,
  productReviews,
} from "@scalius/database/schema";
import {
  LIVE_REVIEW_STATUSES,
  REVIEW_LIMITS,
  REVIEWABLE_FULFILLMENT_TYPES,
} from "@scalius/shared/reviews";
import { AppError, NotFoundError, ServiceUnavailableError } from "../../errors";
import { qualifiedColumn, qualifiedReference } from "../../utils/qualified-column";
import { readReviewSettings, type ReviewSettings } from "../settings";

export const DAY_SECONDS = 24 * 60 * 60;
/** Order statuses whose handed-over lines may be reviewed. */
const REVIEWABLE_ORDER_STATUSES = ["delivered", "completed"] as const;

export function newReviewId(): string {
  return `rev_${nanoid(20)}`;
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export function isoFromSeconds(seconds: number | null | undefined): string | null {
  return typeof seconds === "number" && Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : null;
}

/**
 * Who is writing: the verified account that owns the order, or a guest who
 * presented the order's receipt proof (validated by the route). The same
 * access rule as order threads.
 */
export type ReviewBuyer =
  | { kind: "customer"; customerId: string }
  | { kind: "guest_receipt"; orderId: string };

/** The buyer's order condition: owned by the account, or the receipt's own order. */
export function buyerOrderCondition(buyer: ReviewBuyer): SQL {
  return buyer.kind === "customer"
    ? eq(orders.accountOwnerCustomerId, buyer.customerId)
    : eq(orders.id, buyer.orderId);
}

/** Reviews on and readable, or a 503 (writes refuse when settings cannot be read). */
export async function requireReviewSettings(db: Database): Promise<ReviewSettings> {
  const read = await readReviewSettings(db);
  if (!read.ok) throw new ServiceUnavailableError("Reviews are unavailable right now. Please try again later.");
  if (!read.value.enabled) throw new AppError(403, "reviews_disabled", "This store is not taking reviews.");
  return read.value;
}

/** Reviews settings when readable and on; `null` otherwise (reads show nothing). */
export async function readEnabledReviewSettings(db: Database): Promise<ReviewSettings | null> {
  const read = await readReviewSettings(db);
  return read.ok && read.value.enabled ? read.value : null;
}

/**
 * When the line was first handed over (its earliest active fulfilment), or
 * null for a line with no fulfilment record (none is reviewable then: the
 * trigger needs `fulfilled_quantity > 0`, which the fulfilment ledger keeps).
 */
export function firstFulfilledAtSql(): SQL<number | null> {
  return sql<number | null>`(
    SELECT min(${orderFulfillments.createdAt})
    FROM ${orderFulfillmentLines}
    INNER JOIN ${orderFulfillments} ON ${orderFulfillments.id} = ${orderFulfillmentLines.fulfillmentId}
    WHERE ${orderFulfillmentLines.orderItemId} = ${orderItems.id}
      AND ${orderFulfillments.status} = 'active'
  )`;
}

/**
 * A line a buyer may review right now, whatever its review state: a
 * reviewable type, handed over, on a live delivered or completed order,
 * within 365 days of its first handover. Reads `order_items` joined to
 * `orders`.
 */
export function reviewableLineConditions(now: number): SQL[] {
  const windowStart = now - REVIEW_LIMITS.reviewWindowDays * DAY_SECONDS;
  return [
    inArray(orderItems.fulfillmentType, [...REVIEWABLE_FULFILLMENT_TYPES]),
    sql`${orderItems.fulfilledQuantity} > 0`,
    inArray(orders.status, [...REVIEWABLE_ORDER_STATUSES]),
    isNull(orders.deletedAt),
    sql`coalesce(${firstFulfilledAtSql()}, ${now}) >= ${windowStart}`,
  ];
}

/** The reviewer key the partial unique index uses: a customer record id, never PII. */
export function reviewerKeyOf(order: { accountOwnerCustomerId: string | null; customerId: string | null; id: string }): string {
  return order.accountOwnerCustomerId ?? order.customerId ?? `order:${order.id}`;
}

/** `reviewerKeyOf` of the outer statement's `orders` row. */
export function orderReviewerKeySql(): SQL<string> {
  return sql<string>`coalesce(${qualifiedColumn(orders.accountOwnerCustomerId)}, ${qualifiedColumn(orders.customerId)}, 'order:' || ${qualifiedColumn(orders.id)})`;
}

/** The key of the buyer a review belongs to now: its order's, else (an app's import) its own. */
export function reviewBuyerKeySql(): SQL<string> {
  return sql<string>`coalesce(
    (SELECT coalesce(review_order.account_owner_customer_id, review_order.customer_id) FROM orders AS review_order WHERE review_order.id = ${qualifiedColumn(productReviews.orderId)}),
    ${qualifiedColumn(productReviews.reviewerKey)}
  )`;
}

/** The buyer of one order as a value of its own, so a set built from it is read once per statement, never per line. */
export function reviewerKeyOfOrderSql(orderId: string): SQL<string> {
  return sql<string>`(SELECT coalesce(buyer_order.account_owner_customer_id, buyer_order.customer_id, 'order:' || buyer_order.id) FROM orders AS buyer_order WHERE buyer_order.id = ${orderId})`;
}

const liveStatus = (alias: string) => sql.raw(`${alias}.status IN (${LIVE_REVIEW_STATUSES.map((status) => `'${status}'`).join(", ")})`);

/** The buyer's live review of a product, written under their key. */
function ownLiveReview(product: SQLWrapper | string, reviewerKey: SQL | string): SQL {
  return sql`SELECT live_review.id FROM product_reviews AS live_review
    WHERE live_review.product_id = ${typeof product === "string" ? product : qualifiedReference(product)} AND live_review.reviewer_key = ${reviewerKey} AND ${liveStatus("live_review")}`;
}

/**
 * Live reviews on orders that have joined the buyer's account since (a review
 * keeps the guest record it was written under for good). The orders lead, so
 * an account's orders are read, never a product's many reviews.
 */
function joinedLiveReviews(column: SQL, reviewerKey: SQL | string, also: SQL = sql``): SQL {
  return sql`SELECT ${column} FROM orders AS joined_order CROSS JOIN product_reviews AS joined_review
    WHERE joined_order.account_owner_customer_id = ${reviewerKey} AND joined_review.order_id = joined_order.id
      AND CASE WHEN ${liveStatus("joined_review")} ${also} THEN 1 ELSE 0 END = 1`;
}

/**
 * The buyer's live review of one product (its id, or null). It reads the
 * account's orders for every row it is asked about: a list of lines asks
 * `noLiveReviewSql` instead.
 */
export function buyerLiveReviewIdSql(product: SQLWrapper | string, reviewerKey: SQL | string): SQL<string | null> {
  const productId = typeof product === "string" ? product : qualifiedReference(product);
  return sql<string | null>`coalesce(
    (${ownLiveReview(product, reviewerKey)} LIMIT 1),
    (${joinedLiveReviews(sql.raw("joined_review.id"), reviewerKey, sql`AND joined_review.product_id = ${productId}`)} LIMIT 1)
  )`;
}

/**
 * No live review of this row's product by one buyer. The key must not depend
 * on the row (`reviewerKeyOfOrderSql`, an account id): the joined orders'
 * reviews are then one set, read once however many lines are asked about.
 */
export function noLiveReviewSql(product: SQLWrapper, reviewerKey: SQL | string): SQL {
  return sql`NOT EXISTS (${ownLiveReview(product, reviewerKey)})
    AND ${qualifiedReference(product)} NOT IN (${joinedLiveReviews(sql.raw("joined_review.product_id"), reviewerKey)})`;
}

/** The row's order's buyer has no live review of the product written under their key. */
export function noOwnLiveReviewSql(product: SQLWrapper): SQL {
  return sql`NOT EXISTS (${ownLiveReview(product, orderReviewerKeySql())})`;
}

export function notFoundReview(): NotFoundError {
  return new NotFoundError("Review not found");
}

/** `check_flags` JSON (flags only, never text). */
export function encodeCheckFlags(flags: readonly string[]): string | null {
  return flags.length > 0 ? JSON.stringify(flags) : null;
}

export function decodeCheckFlags(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((flag): flag is string => typeof flag === "string") : [];
  } catch {
    return [];
  }
}
