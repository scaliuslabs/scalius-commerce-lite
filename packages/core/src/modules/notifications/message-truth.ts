// Whether what a buyer's message says is still true when it goes. A message
// can wait (its turn after a bulk action, a provider's failure, a blocked
// channel), so it is judged at the moment it is sent, by the order's rows as
// they are then: `ORDER_MESSAGE_OVERTAKEN_BY` says which facts end each
// message, this file reads them. The facts come with the order's own row, in
// the statement the message is written from, so judging costs no statement.
// A message whose words a domain resolves (goods, payment links, review
// requests) is judged by its resolver, which finds nothing to send.
import { orderReturns, orders, orderSupportRequests, refundAttempts } from "@scalius/database/schema";
import { isSettledShipment } from "@scalius/shared/shipment-state";
import { eq, sql, type SQL } from "drizzle-orm";
import { inJsonArray } from "../../utils/in-json-array";
import { isPastOrderSql } from "../order-kernel";
import { ORDER_MESSAGE_OVERTAKEN_BY, type OrderNotificationType, type OvertakingFact } from "./notification-types";

/** The message, as its outbox row names it. */
export interface JudgedMessage {
    type: OrderNotificationType;
    orderId: string;
    data?: Record<string, unknown>;
    /** The row's key: a refund's names its group or its attempts. */
    dedupeKey?: string;
}

/** The skipped-receipt reason of an overtaken message; the dashboard words each fact. */
export const overtakenReason = (fact: OvertakingFact): string => `overtaken:${fact}`;

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);

/** What of the key stands between `prefix` and its last part, the message's state. */
function namedByKey(key: string | undefined, prefix: string): string | null {
    return key?.startsWith(prefix) ? key.slice(prefix.length, key.lastIndexOf(":")) || null : null;
}

/** Whether the one return, refund or request the message names moved on (1 or 0); null when it names none that exists. */
function matterMovedSql({ type, orderId, data, dedupeKey }: JudgedMessage): SQL<number | null> {
    const moved = (when: SQL, from: SQL) => sql<number | null>`(SELECT CASE WHEN ${when} THEN 1 ELSE 0 END ${from})`;
    const returnId = text(data?.returnId);
    const requestId = text(data?.supportRequestId);
    if (type === "return_approved" && returnId) {
        return moved(sql`status <> 'approved'`, sql`FROM ${orderReturns} WHERE ${eq(orderReturns.id, returnId)}`);
    }
    if (type === "support_request_submitted" && requestId) {
        return moved(sql`status NOT IN ('submitted', 'under_review')`, sql`FROM ${orderSupportRequests} WHERE ${eq(orderSupportRequests.id, requestId)}`);
    }
    const saidStatus = text(data?.supportRequestStatus);
    if (type === "support_request_status_updated" && requestId && saidStatus) {
        return moved(sql`status <> ${saidStatus}`, sql`FROM ${orderSupportRequests} WHERE ${eq(orderSupportRequests.id, requestId)}`);
    }
    const group = namedByKey(dedupeKey, `refund:${orderId}:`);
    if (type === "refund_processing" && group) {
        return sql`(SELECT CASE WHEN count(*) = 0 THEN NULL WHEN sum(CASE WHEN status IN ('refunded', 'failed') THEN 0 ELSE 1 END) = 0 THEN 1 ELSE 0 END
            FROM ${refundAttempts} WHERE ${eq(refundAttempts.refundGroupId, group)})`;
    }
    if (type === "refund_failed" && group) {
        return sql`(SELECT CASE WHEN count(*) > 0 THEN 1 ELSE 0 END FROM ${refundAttempts} AS failed
            INNER JOIN ${refundAttempts} AS again ON again.source_payment_id = failed.source_payment_id
            WHERE failed.refund_group_id = ${group} AND again.refund_group_id <> failed.refund_group_id AND again.status <> 'failed'
              AND again.created_at >= failed.created_at AND again.amount_minor >= failed.amount_minor)`;
    }
    const made = namedByKey(dedupeKey, `refund-reconcile:${orderId}:`);
    if ((type === "order_refunded" || type === "order_partially_refunded") && made) {
        return sql`(SELECT CASE WHEN count(*) > 0 THEN 1 ELSE 0 END FROM ${refundAttempts}
            WHERE ${inJsonArray(refundAttempts.id, made.split(","))} AND status <> 'refunded')`;
    }
    return sql`NULL`;
}

/** The columns the judgement needs beside the order's own (`status`, `requiresShipping`), for a select over `orders`. */
export function messageFactColumns(message: JudgedMessage) {
    return {
        fulfillmentStatus: orders.fulfillmentStatus,
        pickupReadyAt: orders.pickupReadyAt,
        past: isPastOrderSql().mapWith(Number),
        matterMoved: matterMovedSql(message).mapWith((value) => (value === null ? null : Number(value))),
    };
}

export interface OrderNow {
    status: string;
    requiresShipping: boolean;
    fulfillmentStatus: string;
    pickupReadyAt: Date | number | null;
    /** 1 for a past order (`isPastOrderSql`). */
    past: number;
    matterMoved: number | null;
    /** The state of the parcel the message names; null when the order has none. */
    parcelStatus: string | null;
}

/** The buyer has the order, or once it was sent. */
const HANDED_OVER = new Set(["delivered", "completed"]);
const SENT = new Set(["shipped", ...HANDED_OVER]);

function holds(fact: OvertakingFact, order: OrderNow): boolean {
    const ships = order.requiresShipping;
    const allGone = order.fulfillmentStatus === "complete";
    switch (fact) {
        case "cancelled":
        case "refunded":
        case "returned":
        case "completed": return order.status === fact;
        case "delivered_after_all": return order.status === "delivered";
        case "left": return ships && (SENT.has(order.status) || allGone);
        case "handed_over": return HANDED_OVER.has(order.status) || (!ships && allGone);
        case "past_order": return order.past === 1;
        case "ready": return Boolean(order.pickupReadyAt);
        // An order without a parcel on record says itself whether it is out.
        case "parcel_over": return order.parcelStatus === null
            ? !SENT.has(order.status)
            : isSettledShipment(order.parcelStatus) || order.parcelStatus === "returning";
        case "return_over":
        case "refund_over":
        case "refund_retried":
        case "refund_undone":
        case "request_answered": return order.matterMoved === 1;
    }
}

/** What made the message untrue, or null while it still holds. */
export function overtakenBy(type: OrderNotificationType, order: OrderNow): OvertakingFact | null {
    return ORDER_MESSAGE_OVERTAKEN_BY[type].find((fact) => holds(fact, order)) ?? null;
}
