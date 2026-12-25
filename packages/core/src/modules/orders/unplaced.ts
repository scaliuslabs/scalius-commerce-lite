// An online checkout that ends before its payment was never an order. Its row
// reads `cancelled` like a placed order that was cancelled, so the write that
// ends it, the cleanup's or staff's, also puts it away (`deleted_at`): the
// order list and every count leave it out, and it stands among the abandoned
// checkouts.
import { abandonedCheckouts, orderPayments, orders, OrderStatus, paymentSessionAttempts, PaymentRecordStatus } from "@scalius/database/schema";
import { and, eq, inArray, isNotNull, ne, sql, type SQL } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { qualifiedColumn } from "../../utils/qualified-column";
import { isOnlinePaymentMethod, lateMoneyToReturnSql, SESSION_HOLD, SESSION_STATUSES } from "../payments";
import { GIFT_CARD_PAYMENT_METHOD } from "../gift-cards";

/** `deleted_at` of a checkout that ends unpaid. Money that came late and staff must return keeps it in view. */
export function putAwaySql(): SQL {
    return sql`CASE WHEN ${lateMoneyToReturnSql(qualifiedColumn(orders.id))} THEN NULL ELSE unixepoch() END`;
}

/**
 * Its row among the abandoned checkouts, as the order stood before it ended.
 * One staff ended (`byStaff`) is noted as abandoned already, so it is never
 * announced (`checkout.abandoned`): no app reminds a buyer of what staff cancelled.
 */
export function abandonedCheckoutInsert(db: Database, order: typeof orders.$inferSelect, { byStaff = false } = {}) {
    return db.insert(abandonedCheckouts).values({
        id: `ab_ch_sys_${order.id}`,
        checkoutId: order.id,
        customerPhone: order.customerPhone,
        checkoutData: JSON.stringify(order),
        createdAt: order.createdAt || new Date(),
        updatedAt: order.updatedAt || new Date(),
        ...(byStaff ? { abandonedAt: new Date() } : {}),
    }).onConflictDoNothing();
}

/**
 * What became of the buyer's money on a checkout that ended unpaid: `none`
 * was taken; `returned`: some came late and goes back; `open`: a payment page
 * may still take it, and it goes back then.
 */
export const ENDED_CHECKOUT_MONEY = ["none", "returned", "open"] as const;
export interface EndedCheckout {
    orderNumber: number | null;
    money: (typeof ENDED_CHECKOUT_MONEY)[number];
}

/** The order, when it is a checkout that ended unpaid and was put away; else null. */
export async function readEndedCheckout(db: Database, orderId: string): Promise<EndedCheckout | null> {
    const order = await db.select({ orderNumber: orders.orderNumber, paymentMethod: orders.paymentMethod }).from(orders)
        .where(and(eq(orders.id, orderId), eq(orders.status, OrderStatus.CANCELLED), isNotNull(orders.deletedAt)))
        .get();
    if (!order || !isOnlinePaymentMethod(order.paymentMethod)) return null;
    const [came, session] = await Promise.all([
        db.select({ id: orderPayments.id }).from(orderPayments).where(and(
            eq(orderPayments.orderId, orderId),
            ne(orderPayments.paymentType, "refund"),
            ne(orderPayments.paymentMethod, GIFT_CARD_PAYMENT_METHOD),
            inArray(orderPayments.status, [PaymentRecordStatus.SUCCEEDED, PaymentRecordStatus.AUTHORIZED]),
        )).limit(1).get(),
        db.select({ id: paymentSessionAttempts.id }).from(paymentSessionAttempts).where(and(
            eq(paymentSessionAttempts.orderId, orderId),
            inArray(paymentSessionAttempts.status, SESSION_STATUSES.filter((status) => SESSION_HOLD[status].payable)),
        )).limit(1).get(),
    ]);
    return { orderNumber: order.orderNumber, money: came ? "returned" : session ? "open" : "none" };
}
