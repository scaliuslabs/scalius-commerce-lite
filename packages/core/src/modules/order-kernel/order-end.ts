import { OrderStatus } from "@scalius/database/schema";

/** Where an order's units are, by its own rows. */
export interface OrderUnits {
    /** Still to send, hand over or give. */
    left: number;
    /** With a courier or a rider, one on its way back included. */
    onTheWay: number;
    /** With the buyer: delivered, picked up, or a service, a download, a gift card already given. */
    withBuyer: number;
}

const OPEN: ReadonlySet<string> = new Set([OrderStatus.CONFIRMED, OrderStatus.PROCESSING, OrderStatus.SHIPPED]);
const REACHED_THE_BUYER: ReadonlySet<string> = new Set([OrderStatus.DELIVERED, OrderStatus.COMPLETED]);

/**
 * The status an order has once a parcel of it is back in the shop: what is
 * true of its units, not a step of the parcel's. The table is in the rule on
 * the order's lifecycle; its test walks every row of it.
 */
export function orderEndByUnits(status: string, { left, onTheWay, withBuyer }: OrderUnits): string {
    const open = OPEN.has(status);
    if (!open && !REACHED_THE_BUYER.has(status)) return status;
    if (left > 0) return status;
    if (onTheWay > 0) return open ? OrderStatus.SHIPPED : status;
    if (withBuyer > 0) return open ? OrderStatus.DELIVERED : status;
    return OrderStatus.RETURNED;
}
