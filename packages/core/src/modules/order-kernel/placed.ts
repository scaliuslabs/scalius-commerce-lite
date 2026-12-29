// When an order was placed: the one answer. Most orders are placed as they
// are written (cash, an invoice, a gift card that covers all, staff, the
// counter), so their `created_at` is that very moment. An online checkout is
// written `incomplete` and becomes an order when its payment arrives, or when
// staff take it as one: that move leaves the timeline line `placed`.
import type { Database } from "@scalius/database/client";
import { orderEvents, orders } from "@scalius/database/schema";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { orderEventData } from "../../utils/agent-attribution";
import { qualifiedColumn } from "../../utils/qualified-column";

/**
 * The id of an order's `placed` line: one per order (a retried create adds
 * nothing), and below every other line of the same second (`oev_00` sorts
 * before any time-sortable id, whose padded time never starts `00`, and any
 * request-keyed or app id), so it reads last, as the first thing that
 * happened.
 */
export function placedOrderEventId(orderId: string): string {
    return `oev_00placed_${orderId}`;
}

/** The line of a checkout that becomes an order, for the batch that moves it off `incomplete`. It never stands in a payment's way. */
export function checkoutPlacedLine(db: Database, orderId: string) {
    return db.insert(orderEvents).values({
        id: placedOrderEventId(orderId), orderId, kind: "placed", data: orderEventData(null), createdAt: sql`unixepoch()`,
    }).onConflictDoNothing({ target: orderEvents.id });
}

/**
 * The moment (epoch seconds) of the `orders` row of the statement; null for a
 * checkout that waits for its payment or ended without it, and where it is not
 * known.
 *
 * Without the line it is the order's own time when the order says it was
 * placed as it was written: staff, the counter or an app wrote it, it has
 * payment terms, or its method is cash, a gift card that covered it, or none
 * because it cost nothing. A shop's order that names an online payment (or
 * money recorded by hand) may have been a checkout that waited, before the
 * lines were kept: nobody knows. Payment rows are not asked: a failed attempt,
 * a refund or money that came late changes no method.
 */
export function placedAtSql(): SQL<number | null> {
    return sql<number | null>`(CASE WHEN ${orders.status} = 'incomplete' OR ${orders.deletedAt} IS NOT NULL THEN NULL
        ELSE coalesce(
            (SELECT placed.created_at FROM ${orderEvents} AS placed WHERE placed.id = 'oev_00placed_' || ${qualifiedColumn(orders.id)}),
            CASE WHEN ${orders.channel} IN ('admin', 'pos', 'app') OR ${orders.paymentTermsDays} IS NOT NULL
                OR ${orders.paymentMethod} IN ('cod', 'gift_card', 'none') THEN ${qualifiedColumn(orders.createdAt)} END) END)`;
}

/**
 * Whether the `orders` row is a past order (1 or 0): history entered after
 * its day, as its `placed` line says. Its buyer had their messages then, so
 * nothing about it is sent by itself (message-truth.ts, review requests, apps).
 */
export function isPastOrderSql(): SQL<number> {
    return sql<number>`(CASE WHEN EXISTS (SELECT 1 FROM ${orderEvents} AS placed WHERE placed.id = 'oev_00placed_' || ${qualifiedColumn(orders.id)}
        AND json_extract(placed.data, '$.enteredAt') IS NOT NULL) THEN 1 ELSE 0 END)`;
}

/**
 * Whether the order was ever placed (1 or 0), which is known more often than
 * when. From `incomplete` an order moves only to `pending` or `cancelled`
 * (`ORDER_MACHINE`), so any other status is a placed order, one from before the
 * lines were kept too. A cancelled one may be a checkout that ended unpaid: it
 * counts only where its moment is known. A trashed one does not.
 */
export function wasPlacedSql(): SQL<number> {
    return sql<number>`(CASE WHEN ${orders.deletedAt} IS NOT NULL OR ${orders.status} = 'incomplete' THEN 0
        WHEN ${orders.status} <> 'cancelled' OR ${placedAtSql()} IS NOT NULL THEN 1 ELSE 0 END)`;
}

/**
 * The chat thread the `orders` row was placed in (`orders.create`,
 * `conversationId`), or null. Written with the order and never after: who
 * writes in a chat without a phone number is shown by nothing else, and the
 * customer the order is filed under may be shared by whoever typed a number.
 */
export function orderConversationSql(): SQL<string | null> {
    return sql<string | null>`(SELECT json_extract(placed.data, '$.conversationId') FROM ${orderEvents} AS placed WHERE placed.id = 'oev_00placed_' || ${qualifiedColumn(orders.id)})`;
}

/**
 * Keeps what is known of an order that is placed already, before a payment
 * takes over its method: a cash order paid later by link was placed when it
 * was written. For the batch of that payment, ahead of the order's update.
 */
export function keepPlacedLine(db: Database, orderId: string) {
    return db.insert(orderEvents).select(db.select({
        id: sql<string>`${placedOrderEventId(orderId)}`.as("id"),
        orderId: orders.id,
        kind: sql<string>`'placed'`.as("kind"),
        body: sql<null>`NULL`.as("body"),
        data: sql<null>`NULL`.as("data"),
        actorId: sql<null>`NULL`.as("actor_id"),
        actorAppId: sql<null>`NULL`.as("actor_app_id"),
        createdAt: sql<number>`${placedAtSql()}`.as("created_at"),
    }).from(orders).where(and(eq(orders.id, orderId), sql`${placedAtSql()} IS NOT NULL`)))
        .onConflictDoNothing({ target: orderEvents.id });
}
