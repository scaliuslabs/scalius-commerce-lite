/**
 * The delivery a return's items were charged, suggested with their refund
 * (the merchant edits it): the part of the order's delivery charge the
 * returned shipped units still owed for account for under the shipping-profile
 * rule. The order keeps no per-profile shares, so the rule prices the order's
 * shipped lines with and without those units at the order's delivery option,
 * and the difference's proportion of the whole applies to what the order
 * actually charged. Units a refund already names took their share with it.
 */
import { and, eq, inArray } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import {
    DEFAULT_SHIPPING_PROFILE_ID,
    orderItems,
    products,
    productVariants,
    shippingProfiles,
} from "@scalius/database/schema";
import {
    priceDeliveryOption,
    selectDeliveryRateRowsByIds,
    shippingWeightGrams,
    type PricedDeliveryOption,
    type ShippingLine,
} from "../../delivery";

export async function returnedDeliveryShareMinor(
    db: Database,
    order: { id: string; shippingAmountMinor: number; shippingMethodId: string | null },
    /** The order's lines as the detail read them: units refunds name, and units back and still owed for. */
    lines: ReadonlyArray<{ id: string; refundedQuantity: number; returnOwedQuantity: number }>,
): Promise<number> {
    if (order.shippingAmountMinor <= 0 || !order.shippingMethodId) return 0;
    const [items, rates] = await Promise.all([
        db.select({
            id: orderItems.id,
            quantity: orderItems.quantity,
            unitPriceMinor: orderItems.unitPriceMinor,
            profileId: products.shippingProfileId,
            freeDelivery: products.freeDelivery,
            weight: productVariants.weight,
            profileWeight: shippingProfiles.defaultWeightGrams,
        }).from(orderItems)
            .leftJoin(products, eq(products.id, orderItems.productId))
            .leftJoin(productVariants, eq(productVariants.id, orderItems.variantId))
            .leftJoin(shippingProfiles, eq(shippingProfiles.id, products.shippingProfileId))
            .where(and(eq(orderItems.orderId, order.id), eq(orderItems.fulfillmentType, "ship"))),
        selectDeliveryRateRowsByIds(db, [order.shippingMethodId]),
    ]);
    const rate = rates[0];
    if (!rate || items.length === 0) return 0;
    const storeWeight = (await db.select({ grams: shippingProfiles.defaultWeightGrams }).from(shippingProfiles)
        .where(inArray(shippingProfiles.id, [DEFAULT_SHIPPING_PROFILE_ID])).get())?.grams ?? null;
    const unitsOf = new Map(lines.map((line) => [line.id, line]));
    return returnedDeliveryShare(rate, items.map((item) => ({
        shippingProfileId: item.profileId ?? null,
        freeDelivery: item.freeDelivery === true,
        weightGrams: shippingWeightGrams(item.weight, item.profileWeight ?? storeWeight),
        unitPriceMinor: item.unitPriceMinor,
        quantity: item.quantity,
        refunded: unitsOf.get(item.id)?.refundedQuantity ?? 0,
        returned: unitsOf.get(item.id)?.returnOwedQuantity ?? 0,
    })), order.shippingAmountMinor);
}

/**
 * The share of `shippingAmountMinor` the `returned` units account for: the
 * option's charge for the units not `refunded` before, less its charge for
 * what stays after these, as a proportion of its charge for every unit.
 * Everything back in one or several refunds adds up to the whole charge.
 */
export function returnedDeliveryShare(
    rate: PricedDeliveryOption,
    lines: ReadonlyArray<ShippingLine & { refunded: number; returned: number }>,
    shippingAmountMinor: number,
): number {
    if (shippingAmountMinor <= 0) return 0;
    const chargeFor = (unitsLeft: (line: (typeof lines)[number]) => number): number => {
        const left = lines.flatMap((line) => {
            const { refunded: _refunded, returned: _returned, ...shipped } = line;
            return unitsLeft(line) > 0 ? [{ ...shipped, quantity: unitsLeft(line) }] : [];
        });
        return left.length === 0 ? 0 : priceDeliveryOption(rate, left)?.chargeMinor ?? 0;
    };
    const all = chargeFor((line) => line.quantity);
    const before = chargeFor((line) => line.quantity - line.refunded);
    const after = chargeFor((line) => line.quantity - line.refunded - line.returned);
    // An option that charges nothing now (its rate was changed since): only everything back gives the charge back.
    if (all <= 0) return lines.some((line) => line.returned > 0) && lines.every((line) => line.refunded + line.returned >= line.quantity) ? shippingAmountMinor : 0;
    return Math.max(0, Math.min(shippingAmountMinor, Math.round(shippingAmountMinor * (before - after) / all)));
}
