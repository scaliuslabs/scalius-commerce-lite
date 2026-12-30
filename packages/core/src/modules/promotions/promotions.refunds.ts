import type { Database } from "@scalius/database/client";
import { orderDiscountAllocations, orderItems } from "@scalius/database/schema";
import { allocationNowSql, listOrderAppFacts } from "../order-kernel";
import { ServiceUnavailableError } from "@scalius/core/errors";
import { asc, eq } from "drizzle-orm";

export interface PromotionRefundSnapshot {
    allocationCount: number;
    totalDiscountMinor: number;
    merchandiseDiscountMinor: number;
    shippingDiscountMinor: number;
}

/**
 * Validates the promotion allocation ledger, at what it comes to now
 * (`allocationNowSql`), against the order lines' saved discounts before
 * refund math or provider side effects. App discounts (`app_discount` order
 * facts) reconcile with them too; what a line has beyond both is the staff's
 * own discount. Orders created by the legacy discount
 * authority have no allocation rows and remain on their explicit saved-total
 * compatibility path.
 */
export async function readPromotionRefundSnapshot(
    db: Database,
    input: {
        orderId: string;
        currencyCode: string;
        orderDiscountAmountMinor: number;
    },
): Promise<PromotionRefundSnapshot | null> {
    const allocations = await db.select({
        id: orderDiscountAllocations.id,
        orderItemId: orderDiscountAllocations.orderItemId,
        target: orderDiscountAllocations.target,
        currencyCode: orderDiscountAllocations.currencyCode,
        discountAmountMinor: allocationNowSql(),
    }).from(orderDiscountAllocations)
        .where(eq(orderDiscountAllocations.orderId, input.orderId))
        .orderBy(asc(orderDiscountAllocations.id));
    if (allocations.length === 0) return null;

    const [items, appFacts] = await Promise.all([
        db.select({
            id: orderItems.id,
            discountAmountMinor: orderItems.discountAmountMinor,
        }).from(orderItems).where(eq(orderItems.orderId, input.orderId)),
        listOrderAppFacts(db, input.orderId),
    ]);
    const savedLineDiscounts = new Map(items.map((item) => [
        item.id,
        item.discountAmountMinor ?? 0,
    ]));
    const allocatedByItem = new Map<string, number>();
    let merchandiseDiscountMinor = 0;
    let shippingDiscountMinor = 0;
    for (const allocation of allocations) {
        if (allocation.currencyCode !== input.currencyCode) {
            throw new ServiceUnavailableError("The saved promotion refund currency is inconsistent. Repair the order before refunding it.");
        }
        if (allocation.target === "shipping") {
            if (allocation.orderItemId !== null) {
                throw new ServiceUnavailableError("The saved shipping promotion allocation is inconsistent.");
            }
            shippingDiscountMinor += allocation.discountAmountMinor;
            continue;
        }
        // Its line, or every unit it was on, left the order.
        if (allocation.discountAmountMinor === 0) continue;
        if (!allocation.orderItemId || !savedLineDiscounts.has(allocation.orderItemId)) {
            throw new ServiceUnavailableError("A saved promotion refund allocation is missing its order item.");
        }
        merchandiseDiscountMinor += allocation.discountAmountMinor;
        allocatedByItem.set(
            allocation.orderItemId,
            (allocatedByItem.get(allocation.orderItemId) ?? 0) + allocation.discountAmountMinor,
        );
    }
    for (const discount of appFacts.discounts) {
        if (discount.currencyCode !== input.currencyCode) {
            throw new ServiceUnavailableError("The saved app discount currency is inconsistent. Repair the order before refunding it.");
        }
        shippingDiscountMinor += discount.shippingAmountMinor;
        for (const line of discount.lines) {
            if (!savedLineDiscounts.has(line.orderItemId)) {
                throw new ServiceUnavailableError("A saved app discount is missing its order item.");
            }
            merchandiseDiscountMinor += line.amountMinor;
            allocatedByItem.set(line.orderItemId, (allocatedByItem.get(line.orderItemId) ?? 0) + line.amountMinor);
        }
    }
    for (const [itemId, savedDiscountMinor] of savedLineDiscounts) {
        const byStaffMinor = savedDiscountMinor - (allocatedByItem.get(itemId) ?? 0);
        if (byStaffMinor < 0) {
            throw new ServiceUnavailableError("The saved promotion and order-item refund allocations do not reconcile.");
        }
        merchandiseDiscountMinor += byStaffMinor;
    }
    const totalDiscountMinor = merchandiseDiscountMinor + shippingDiscountMinor;
    if (totalDiscountMinor !== input.orderDiscountAmountMinor) {
        throw new ServiceUnavailableError("The saved promotion and order refund totals do not reconcile.");
    }
    return {
        allocationCount: allocations.length,
        totalDiscountMinor,
        merchandiseDiscountMinor,
        shippingDiscountMinor,
    };
}
