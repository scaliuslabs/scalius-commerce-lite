import { eq } from "drizzle-orm";
import { orders } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { fromMinor } from "@scalius/shared/money";
import { unsettledGoodsMinorSql } from "../order-kernel";

export interface OrderMoneyColumns {
    currencyDecimalPlaces: number;
    totalAmountMinor: number;
    shippingAmountMinor: number;
    discountAmountMinor: number;
    paidAmountMinor: number;
    balanceDueMinor: number;
}

/** The decimal major-unit fields the HTTP contract carries for an order's integer money columns. */
export function orderMoneyAmounts(order: OrderMoneyColumns) {
    const amount = (minor: number) => fromMinor(minor, order.currencyDecimalPlaces);
    return {
        totalAmount: amount(order.totalAmountMinor),
        shippingCharge: amount(order.shippingAmountMinor),
        discountAmount: amount(order.discountAmountMinor),
        paidAmount: amount(order.paidAmountMinor),
        balanceDue: amount(order.balanceDueMinor),
    };
}

/** Column selection shared by every reader that projects {@link orderMoneyAmounts}. */
export function orderMoneySelection<
    T extends { [K in keyof OrderMoneyColumns]: unknown },
>(columns: T): Pick<T, keyof OrderMoneyColumns> {
    return {
        currencyDecimalPlaces: columns.currencyDecimalPlaces,
        totalAmountMinor: columns.totalAmountMinor,
        shippingAmountMinor: columns.shippingAmountMinor,
        discountAmountMinor: columns.discountAmountMinor,
        paidAmountMinor: columns.paidAmountMinor,
        balanceDueMinor: columns.balanceDueMinor,
    };
}

/**
 * What an order never charges its buyer: items that came back before they
 * were paid for, minor units. It is the part of the total that was neither
 * refunded, nor paid, nor is due; read only when there is one.
 */
export async function returnedNotChargedMinor(db: Database, orderId: string, order: { totalMinor: number; refundedMinor: number; paidMinor: number; dueMinor: number }): Promise<number> {
    const uncharged = order.totalMinor - order.refundedMinor - order.paidMinor - order.dueMinor;
    if (uncharged <= 0) return 0;
    const goods = await db.select({ minor: unsettledGoodsMinorSql() }).from(orders).where(eq(orders.id, orderId)).get();
    return Math.min(uncharged, goods?.minor ?? 0);
}
