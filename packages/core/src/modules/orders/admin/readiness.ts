// Whether staff may still edit an order, and why not.
import type { Database } from "@scalius/database/client";
import { FulfillmentStatus, orders, OrderStatus, PaymentStatus } from "@scalius/database/schema";
import { eq, isNull, and } from "drizzle-orm";
import type { OrderDetailsLockReason, OrderEditLockReason, OrderEditReadiness, OrderItemsLockReason } from "../types";
import { OPEN_ORDER_STATUSES, orderEditEvidenceSelection } from "./shared";

const SENT_ORDER_STATUSES = new Set<string>([
    OrderStatus.SHIPPED,
    OrderStatus.DELIVERED,
    OrderStatus.COMPLETED,
]);

/** Facts that decide what a merchant may still change on an order. */
export interface OrderEditSource {
    status: string;
    paymentStatus: string | null;
    fulfillmentStatus: string | null;
    shipmentClaimId: string | null;
    archivedAt: unknown;
    /** `orderItemsLockSql`. */
    itemsLock: OrderItemsLockReason | null;
    /** A parcel is booked or out: not one the courier refused, cancelled or brought back. */
    parcelOut: number | boolean;
    hasHandedOverItem: number | boolean;
}

/**
 * Customer and delivery details stay editable until the order ships, and
 * again once its parcel is cancelled, refused or back (a wrong address is why
 * most are). Items stay editable longer: until nothing is left to send.
 */
export function buildOrderEditReadiness(order: OrderEditSource): OrderEditReadiness {
    const details: OrderDetailsLockReason | null = order.archivedAt != null
        ? "archived"
        : order.status === OrderStatus.INCOMPLETE
            ? "unfinished"
        : SENT_ORDER_STATUSES.has(order.status)
            ? "shipped"
            // Every unit, or all of its money, was refunded: nothing is left of the order to change.
            : !OPEN_ORDER_STATUSES.has(order.status) || order.fulfillmentStatus === FulfillmentStatus.REFUNDED || order.paymentStatus === PaymentStatus.REFUNDED
                ? "closed"
                : order.fulfillmentStatus !== FulfillmentStatus.PENDING || Boolean(order.parcelOut) || Boolean(order.hasHandedOverItem)
                    // Still open with units out: said apart from a sent order, so staff see why Edit waits.
                    ? "part_sent"
                    : order.shipmentClaimId ? "busy" : null;
    return { items: { allowed: order.itemsLock === null, reason: order.itemsLock }, details: { allowed: details === null, reason: details } };
}

export async function getOrderEditReadiness(
    db: Database,
    orderId: string,
): Promise<OrderEditReadiness | null> {
    const order = await db.select({ status: orders.status, paymentStatus: orders.paymentStatus, ...orderEditEvidenceSelection() })
        .from(orders)
        .where(and(eq(orders.id, orderId), isNull(orders.deletedAt)))
        .get();
    return order ? buildOrderEditReadiness(order) : null;
}

const EDIT_LOCK_MESSAGES: Record<OrderEditLockReason, string> = {
    archived: "Unarchive this order to change it.",
    unfinished: "The customer has not paid for this checkout yet, so it is not an order to change. Take it as cash on delivery and confirm it first.",
    shipped: "This order has been sent, so it can't be changed.",
    closed: "This order is closed, so it can't be changed.",
    part_sent: "Part of this order was sent, so its contact and address can't be changed.",
    busy: "A courier booking is in progress. Try again in a minute.",
    invoice: "This order's invoice is issued and lists its items, so they can't change. Create a new order for more items, or refund what the customer doesn't want.",
    held: "The customer's card is held for the old total. Charge it or release it at the payment provider first, then change the items.",
    paying: "The customer is paying for this order right now. Try again in a few minutes.",
    refunding: "A refund of this order is on its way. Try again once it is done.",
    tax: "This order's tax can't be worked out again, so its items can't change. Create a new order for more items, or refund what the customer doesn't want.",
    inventory: "Stock for this order needs attention before its items can change.",
};

export function orderEditLockMessage(reason: OrderEditLockReason | null): string {
    return reason ? EDIT_LOCK_MESSAGES[reason] : "This order can't be changed.";
}
