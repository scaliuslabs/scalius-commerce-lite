// When an order arrives: the days a delivery method takes, counted from the
// store's own day (`@scalius/shared/delivery-promise`). A read says the dates an
// order placed now would get; the order keeps the ones it was placed with.
import { commerceCalendarDateKey, commerceDayStart, shiftCommerceCalendarDateKey } from "@scalius/shared/commerce-time";
import { deliveryPromise, storeDeliveryPromise, type DeliveryDays, type DeliveryPromise } from "@scalius/shared/delivery-promise";
import { deps } from "../../cache-deps";
import { currentStoreTimeZone } from "../../utils/store-time-zone";

interface PromisedFrom {
    /** The day it counts from; now by default. */
    at?: Date;
    /** Goods promised before they are in the store (`preorder`, `backorder`) have no day to count from. */
    inventoryPool?: string | null;
}

/** The delivery dates of an order placed now with this method; null when it promises nothing. */
export function expectedDelivery(method: { deliveryDays: DeliveryDays | null } | null | undefined, { at = new Date(), inventoryPool }: PromisedFrom = {}): DeliveryPromise | null {
    if (inventoryPool && inventoryPool !== "regular") return null;
    return deliveryPromise(method?.deliveryDays, { at, timeZone: currentStoreTimeZone() });
}

/** A chosen method as a quote answers it: its days as the dates they make. */
export function withExpectedDelivery<T extends { deliveryDays: DeliveryDays | null }>({ deliveryDays, ...method }: T, from: PromisedFrom = {}) {
    return { ...method, expectedDelivery: expectedDelivery({ deliveryDays }, from) };
}

/** `expectedDelivery()` for a read that is cached: a named day holds until the store's midnight. */
export function expectedDeliveryToday(method: { deliveryDays: DeliveryDays | null }): DeliveryPromise | null {
    const timeZone = currentStoreTimeZone();
    const at = new Date();
    const promise = expectedDelivery(method, { at });
    if (promise) deps.validUntil(commerceDayStart(timeZone, shiftCommerceCalendarDateKey(commerceCalendarDateKey(timeZone, at), 1)) * 1_000);
    return promise;
}

/**
 * The promise an order keeps, as the columns to write: the one writer of
 * `orders.expected_delivery`. Called when the order gets a delivery method, at
 * checkout, by staff or an app, or by an edit that changes how or where it is
 * delivered (counted from that day). An edit of its items alone does not call
 * it. `null`: the order has no method, or it promises nothing.
 */
export function orderDeliveryPromise(method: { deliveryDays: DeliveryDays | null } | null | undefined, from: PromisedFrom = {}): { expectedDelivery: string | null } {
    return { expectedDelivery: storeDeliveryPromise(expectedDelivery(method, from)) };
}
