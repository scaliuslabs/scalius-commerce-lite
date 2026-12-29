// An online checkout that ends before its payment was never an order. Its row
// reads `cancelled` like a placed order that was cancelled, so the write that
// ends it, the cleanup's or staff's, also puts it away (`deleted_at`): the
// order list and every count leave it out, and it stands among the abandoned
// checkouts.
import { SESSION_STATUSES } from "@scalius/shared/payment-session-state";
import { isLineInputEntry, readLinePurchaseOptions, readOrderLineBundle, readOrderLineProperties } from "@scalius/shared/line-properties";
import { fromMinor } from "@scalius/shared/money";
import type { SavedCart, SavedCartLine } from "@scalius/shared/saved-cart";
import { abandonedCheckouts, orderDiscountAllocations, orderItems, currentLineEntries, orderPayments, orders, OrderStatus, paymentSessionAttempts, PaymentRecordStatus, products } from "@scalius/database/schema";
import { and, asc, eq, inArray, isNotNull, ne, sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Database } from "@scalius/database/client";
import { qualifiedColumn } from "../../utils/qualified-column";
import { buyerLineNames } from "../order-kernel";
import { isOnlinePaymentMethod, lateMoneyToReturnSql, SESSION_HOLD } from "../payments";
import { GIFT_CARD_PAYMENT_METHOD } from "../gift-cards";

/** `deleted_at` of a checkout that ends unpaid. Money that came late and staff must return keeps it in view. */
export function putAwaySql(): SQL {
    return sql`CASE WHEN ${lateMoneyToReturnSql(qualifiedColumn(orders.id))} THEN NULL ELSE unixepoch() END`;
}

/**
 * The cart the order was made from, as a checkout saves one: a kit or an app's
 * bundle is the one product the buyer chose, not its parts, and an answer goes
 * back with its line. An uploaded file is bound to its order and stays there.
 */
async function savedCartOf(db: Database, order: typeof orders.$inferSelect): Promise<SavedCart> {
    const [items, codes] = await db.batch([
        db.select({
            productId: orderItems.productId, variantId: orderItems.variantId, slug: products.slug, name: buyerLineNames().productName, kitTitle: buyerLineNames().kitTitle,
            quantity: orderItems.quantity, unitPriceMinor: orderItems.unitPriceMinor, imageMediaId: orderItems.productImageMediaId, properties: currentLineEntries,
        }).from(orderItems).leftJoin(products, eq(products.id, orderItems.productId)).where(eq(orderItems.orderId, order.id)).orderBy(asc(orderItems.id)),
        db.selectDistinct({ code: orderDiscountAllocations.promotionCode }).from(orderDiscountAllocations)
            .where(and(eq(orderDiscountAllocations.orderId, order.id), isNotNull(orderDiscountAllocations.promotionCode))),
    ]);
    const major = (minor: number) => fromMinor(minor, order.currencyDecimalPlaces);
    const lines = new Map<string, SavedCartLine>();
    for (const [index, item] of items.entries()) {
        const bundle = readOrderLineBundle(item.properties, item.quantity);
        const bought = bundle?.parent && bundle.units ? { ...bundle.parent, units: bundle.units, title: item.kitTitle ?? bundle.title } : null;
        const key = bought ? `bundle:${bundle!.id}` : `line:${index}`;
        const answers = readOrderLineProperties(item.properties).filter((entry) => isLineInputEntry(entry.key) && entry.type !== "file")
            .map(({ key, value, label, revision }) => ({ key, value, label, ...(revision ? { revision } : {}) }));
        const options = readLinePurchaseOptions(item.properties).map((id) => ({ id }));
        const line = lines.get(key) ?? {
            id: bought?.productId ?? item.productId,
            ...(bought?.variantId ?? item.variantId ? { variantId: bought?.variantId ?? item.variantId! } : {}),
            ...(!bought && item.slug ? { slug: item.slug } : {}),
            name: bought?.title ?? item.name ?? item.slug ?? item.productId,
            quantity: bought?.units ?? item.quantity,
            price: 0,
            ...(!bought && item.imageMediaId ? { imageMediaId: item.imageMediaId } : {}),
        };
        lines.set(key, {
            ...line,
            // Of one unit bought: a bundle's is what its parts cost together.
            price: line.price + major(item.unitPriceMinor) * item.quantity / line.quantity,
            ...(answers.length > 0 ? { properties: answers } : {}),
            ...(options.length > 0 ? { purchaseOptions: options } : {}),
        });
    }
    return {
        items: [...lines.values()],
        totalAmount: major(order.subtotalAmountMinor),
        discountCodes: codes.flatMap(({ code }) => code ?? []),
        discountAmount: major(order.discountAmountMinor),
    };
}

/**
 * Its row among the abandoned checkouts, as the order stood before it ended,
 * with its cart, so that apps read what was left and its recovery link brings
 * it back.
 * One staff ended (`byStaff`) is noted as abandoned already, so it is never
 * announced (`checkout.abandoned`): no app reminds a buyer of what staff cancelled.
 * For the batch that ends the order.
 */
export async function abandonedCheckoutInsert(db: Database, order: typeof orders.$inferSelect, { byStaff = false } = {}): Promise<BatchItem<"sqlite">[]> {
    const cart = await savedCartOf(db, order);
    return [db.insert(abandonedCheckouts).values({
        id: `ab_ch_sys_${order.id}`,
        checkoutId: order.id,
        customerPhone: order.customerPhone,
        checkoutData: JSON.stringify({ ...order, currency: order.currencyCode, shipping: { fee: fromMinor(order.shippingAmountMinor, order.currencyDecimalPlaces) }, cart }),
        createdAt: order.createdAt || new Date(),
        updatedAt: order.updatedAt || new Date(),
        ...(byStaff ? { abandonedAt: new Date() } : {}),
    }).onConflictDoNothing()];
}

/**
 * What became of the buyer's money on a checkout that ended unpaid: `none`
 * was taken; `returned`: some came late and goes back; `open`: a payment page
 * may still take it, and it goes back then.
 */
export interface EndedCheckout {
    orderNumber: number | null;
    money: "none" | "returned" | "open";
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
