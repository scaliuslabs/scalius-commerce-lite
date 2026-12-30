// The one place that writes how a placed order reaches its buyer: its delivery
// method and its shipping address. The details edit, the delivery charge it
// takes and an items edit that changes the delivery all pass through here;
// checkout and the staff order write them once, in the order's own insert
// (commit-order.ts). An edit that changes only items never comes here, so
// whatever stands on "it now goes elsewhere, or another way" belongs here.
import type { orders } from "@scalius/database/schema";
import type { DeliveryDays } from "@scalius/shared/delivery-promise";
import { orderDeliveryPromise } from "../../delivery";
import type { OrderShippingAddressFields } from "../types";

type OrderRow = typeof orders.$inferSelect;

/** A delivery method as an order keeps it, and the days it takes (`expected_delivery` keeps the dates they make); all null for a charge set by hand, which names none. */
export type PlacedDeliveryMethod = {
    [Key in "shippingMethodId" | "shippingMethodName" | "shippingMethodDescription" | "shippingMethodBaseAmountMinor"]: OrderRow[Key];
} & { deliveryDays: DeliveryDays | null; shippingMethodKind?: OrderRow["shippingMethodKind"] };

export const NO_DELIVERY_METHOD: PlacedDeliveryMethod = {
    shippingMethodId: null, shippingMethodName: null, shippingMethodDescription: null, shippingMethodBaseAmountMinor: null,
    deliveryDays: null,
};

export interface DeliveryMove {
    /** Where it goes now; an empty one (`orderShippingAddressColumns(null)`) when nothing of the order ships any more. */
    address?: OrderShippingAddressFields;
    /** How it goes now. */
    method?: PlacedDeliveryMethod;
    /** Whether any of it ships. */
    requiresShipping?: boolean;
}

/**
 * The order's columns once its delivery moved, and whether anything did: the
 * same address and method again move nothing. Another method promises its own
 * days, counted from this one; a corrected address keeps the promise the
 * buyer has. For the caller's own update of the order.
 */
export function placedDeliveryColumns(order: OrderRow, to: DeliveryMove) {
    const { deliveryDays = null, ...method } = to.method ?? {};
    const columns = {
        ...to.address,
        ...method,
        ...(to.requiresShipping === undefined ? {} : { requiresShipping: to.requiresShipping }),
    };
    const moved = (Object.keys(columns) as Array<keyof typeof columns>).some((key) => (order[key] ?? null) !== (columns[key] ?? null));
    return { columns: { ...columns, ...(moved && to.method ? orderDeliveryPromise({ deliveryDays }, { inventoryPool: order.inventoryPool }) : {}) }, moved };
}
