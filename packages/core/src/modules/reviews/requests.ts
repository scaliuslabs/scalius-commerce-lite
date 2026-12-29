// Review requests (Wave B §2.3).
//
// A trigger records every order -> delivered transition in
// `order_review_requests`. The 15-minute sweep turns due rows (the store's
// delay after delivery) into `review_request` outbox rows, one per order, and
// the send-time check decides again whether there is anything to ask about.
// Links point at the order page or /track-order, never at a token.
import { buyerLineNames, isPastOrderSql } from "../order-kernel";
import { and, asc, eq, lte, sql } from "drizzle-orm";
import { inJsonArray } from "../../utils/in-json-array";
import { safeBatch, type Database } from "@scalius/database/client";
import {
  orderItems,
  orderReviewRequests,
  orders,
} from "@scalius/database/schema";
import { readReviewSettings } from "../settings";
import {
  buildNotificationOutboxInsert,
  DEFAULT_CUSTOMER_NOTIFICATION_CHANNELS,
  getNotificationChannels,
} from "../notifications";
import {
  DAY_SECONDS,
  noLiveReviewSql,
  noOwnLiveReviewSql,
  nowSeconds,
  reviewableLineConditions,
  reviewerKeyOfOrderSql,
} from "./shared";

const SWEEP_LIMIT_MAX = 100;
/** Outbox insert + request update per order: 50 orders per batch. */
const SWEEP_BATCH_ORDERS = 50;

/**
 * A reviewable line with no review and no live review of its product under
 * the same buyer's key. A review on an order that joined their account later
 * is left to the send-time check, which reads one order.
 */
function openReviewableLineExists(now: number) {
  return sql`EXISTS (
    SELECT 1 FROM ${orderItems}
    WHERE ${orderItems.orderId} = ${orders.id}
      AND ${and(...reviewableLineConditions(now))}
      AND NOT EXISTS (SELECT 1 FROM product_reviews own_review WHERE own_review.order_item_id = ${orderItems.id})
      AND ${noOwnLiveReviewSql(orderItems.productId)}
  )`;
}

/**
 * The sender's channel test (sendResolvedNotification) as a predicate on the
 * joined order: an email channel needs the order's email, an SMS channel its
 * phone. With neither reachable the request would only record skipped
 * deliveries, so the sweep skips it without an outbox row.
 */
async function reachableOrderContact(db: Database) {
  let channels: readonly string[];
  try {
    channels = (await getNotificationChannels(db)).review_request ?? DEFAULT_CUSTOMER_NOTIFICATION_CHANNELS.review_request ?? ["email"];
  } catch {
    // A transient read failure must not end a request (skipping is terminal):
    // queue as before and let the sender decide with the channels it reads.
    return sql`1 = 1`;
  }
  const email = channels.includes("email")
    ? sql`trim(coalesce(${orders.customerEmail}, '')) <> ''`
    : sql`0 = 1`;
  const phone = channels.includes("sms")
    ? sql`trim(coalesce(${orders.customerPhone}, '')) <> ''`
    : sql`0 = 1`;
  return sql`(${email} OR ${phone})`;
}

/**
 * Turns due review requests into `review_request` outbox rows (subject the
 * order, dedupe `order:<id>:review_request`), one batch per 50 orders. Past
 * orders, due orders with nothing left to review or no contact a configured
 * channel can reach, and every due order while reviews or requests are off,
 * are marked `skipped` (terminal: one request per order). Unreadable settings
 * leave every row scheduled for the next run.
 */
export async function sweepReviewRequests(
  db: Database,
  options: { now?: number; limit?: number } = {},
): Promise<{ queued: number; skipped: number }> {
  const settings = await readReviewSettings(db);
  if (!settings.ok) return { queued: 0, skipped: 0 };
  const now = options.now ?? nowSeconds();
  const limit = Math.max(1, Math.min(SWEEP_LIMIT_MAX, options.limit ?? SWEEP_LIMIT_MAX));
  const dueBefore = now - settings.value.requestDelayDays * DAY_SECONDS;
  const requestsOn = settings.value.enabled && settings.value.requestsEnabled;
  const reachable = requestsOn ? await reachableOrderContact(db) : sql`0 = 1`;

  const due = await db
    .select({
      orderId: orderReviewRequests.orderId,
      askable: sql<number>`CASE WHEN ${orders.id} IS NOT NULL AND ${isPastOrderSql()} = 0 AND ${reachable} AND ${openReviewableLineExists(now)} THEN 1 ELSE 0 END`,
    })
    .from(orderReviewRequests)
    .leftJoin(orders, eq(orders.id, orderReviewRequests.orderId))
    .where(and(eq(orderReviewRequests.status, "scheduled"), lte(orderReviewRequests.deliveredAt, dueBefore)))
    .orderBy(asc(orderReviewRequests.deliveredAt), asc(orderReviewRequests.orderId))
    .limit(limit)
    .all();
  if (due.length === 0) return { queued: 0, skipped: 0 };

  const ask = requestsOn ? due.filter((row) => row.askable === 1).map((row) => row.orderId) : [];
  const skip = due.filter((row) => !ask.includes(row.orderId)).map((row) => row.orderId);

  if (skip.length > 0) {
    // By primary key: the unary `+` keeps the status index (every scheduled
    // request) from driving the update.
    await db.update(orderReviewRequests)
      .set({ status: "skipped", updatedAt: now })
      .where(and(inJsonArray(orderReviewRequests.orderId, skip), sql`+${orderReviewRequests.status} = 'scheduled'`));
  }
  for (let index = 0; index < ask.length; index += SWEEP_BATCH_ORDERS) {
    const statements = ask.slice(index, index + SWEEP_BATCH_ORDERS).flatMap((orderId) => {
      const outbox = buildNotificationOutboxInsert(db, {
        subjectType: "order",
        subjectId: orderId,
        audience: "customer",
        notificationType: "review_request",
        dedupeKey: `order:${orderId}:review_request`,
        source: "review_request_sweep",
        data: { orderId },
      });
      return [
        outbox.statement,
        db.update(orderReviewRequests)
          .set({ status: "queued", outboxId: outbox.outboxId, updatedAt: now })
          .where(and(eq(orderReviewRequests.orderId, orderId), eq(orderReviewRequests.status, "scheduled"))),
      ];
    });
    await safeBatch(db, statements as never);
  }
  return { queued: ask.length, skipped: skip.length };
}

/** An order's review request that has not gone yet never does: its buyer is not to be written to about its delivery. */
export async function skipReviewRequest(db: Database, orderId: string): Promise<void> {
  await db.update(orderReviewRequests)
    .set({ status: "skipped", updatedAt: nowSeconds() })
    .where(and(eq(orderReviewRequests.orderId, orderId), eq(orderReviewRequests.status, "scheduled")));
}

export interface ReviewRequestContent {
  /** Names of the lines still waiting for a review (at most five, in order). */
  productNames: string[];
  /** The order belongs to a verified account (link to the account order page), else a guest (link to track-order). */
  accountOwned: boolean;
  /** The storefront presence the order was placed on (`bn`), for the link; null at the root. */
  presence: string | null;
}

/**
 * The send-time recheck: reviews and requests are still on, the order is
 * still delivered or completed, and at least one handed-over line is still
 * waiting for its review. `null` = nothing to send (terminal).
 */
export async function reviewRequestSendCheck(db: Database, orderId: string): Promise<ReviewRequestContent | null> {
  const settings = await readReviewSettings(db);
  if (!settings.ok) throw new Error("Review settings are unreadable; retry the review request later.");
  if (!settings.value.enabled || !settings.value.requestsEnabled) return null;
  const now = nowSeconds();
  const rows = await db
    .select({
      productName: sql<string>`coalesce(${buyerLineNames().productName}, '')`,
      accountOwnerCustomerId: orders.accountOwnerCustomerId,
      presence: orders.presence,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .where(and(
      eq(orders.id, orderId),
      ...reviewableLineConditions(now),
      sql`NOT EXISTS (SELECT 1 FROM product_reviews own_review WHERE own_review.order_item_id = ${orderItems.id})`,
      noLiveReviewSql(orderItems.productId, reviewerKeyOfOrderSql(orderId)),
    ))
    .orderBy(asc(orderItems.id))
    .all();
  if (rows.length === 0) return null;
  const names = [...new Set(rows.map((row) => row.productName.trim()).filter(Boolean))].slice(0, 5);
  return { productNames: names, accountOwned: Boolean(rows[0]!.accountOwnerCustomerId), presence: rows[0]!.presence ?? null };
}

