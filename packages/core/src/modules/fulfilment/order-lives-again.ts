// "The buyer has it": the courier delivered a parcel of an order that was
// already over (cancelled before the pick-up, or its money given back while
// the parcel was out). What reached the buyer is a fact, and wins over what
// staff planned: the order lives again as delivered and asks for its price.
//
// Only the order comes back to life here, in one write. The parcel stays held
// with the courier's word until the ordinary way of applying one follows
// (`resolveCourierReport`), so the units, the stock and a later Repair have
// one road. The buyer owes for what he has: units that never left were given up
// with the order, so its lines and its total are for those that did, as sold.
// Nothing is sent to the buyer: he owes what he may not expect to
// owe, and staff speak to him first.
import { buildBatchGuard, isBatchGuardError, type Database } from "@scalius/database/client";
import { deliveryShipments, orderEvents, orderFulfillmentLines, orderFulfillments, orderItems, orderRefundLines, orderRefunds, orderReviewRequests, orders, OrderStatus, orderWithheldUnits, ShipmentStatus } from "@scalius/database/schema";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { ConflictError, NotFoundError } from "@scalius/core/errors";
import { fromMinor } from "@scalius/shared/money";
import { orderShopAmounts } from "@scalius/shared/money-chain";
import { isOrderOver } from "@scalius/shared/order-due";
import { refundLineValueMinor } from "@scalius/shared/refund-line-value";
import { inJsonArray } from "../../utils/in-json-array";
import { unitsCountedOut } from "../inventory";
import { assertNoRefundLocksOrder, noRefundLocksOrderForIdCondition, orderChargesMinor, orderFulfilmentStatusSql, parcelUnpaidForSql, unitsLeftSql, validateTransition, writeOrderRows } from "../order-kernel";
import { buildOrderEventInsert, newOrderEventId } from "../orders";
import { chargesAskedAgainStatement, giftCardsTakenBack, prepareMoneyAskedAgain } from "../payments";
import { howParcelEnded, type ParcelEnd } from "./parcel-back";
import { readCarried } from "./parcel-units";

const LIVES_AGAIN_GUARD = "order_lives_again_conflict";
const ORDER_CHANGED_MESSAGE = "This order changed. Reload to see the latest.";

/** What a held "delivered" asks of staff when its order is over, or its units are in the shop. */
export interface ClosedOrderQuestion {
    orderStatus: string;
    /** The money the buyer had back, in the order's currency. */
    returnedAmount: number;
    /** What the order then asks for, the very sum the answer writes: the units he has, at their share of the price, and the delivery, less what is paid and every goodwill. Of units taken in, the order's price. */
    totalAmount: number;
    /** Units that never left: given up with the order, not charged, not waiting to be sent. */
    neverLeft: Array<{ orderItemId: string; quantity: number }>;
    /** Staff already took the parcel's units in: they had them in their hands, so the courier is wrong, or they pressed the wrong parcel. `by` null: nobody is named. */
    takenIn: { at: Date | null; by: string | null } | null;
}

export const saysBuyerHasIt = (reportedStatus: string): boolean => reportedStatus === ShipmentStatus.DELIVERED || reportedStatus === ShipmentStatus.PARTIAL_DELIVERED;

/** Whether staff gave the order its life back: they speak to the buyer about it, no message does. */
export async function livedAgain(db: Database, orderId: string): Promise<boolean> {
    return Boolean(await db.select({ id: orderEvents.id }).from(orderEvents).where(and(eq(orderEvents.orderId, orderId), eq(orderEvents.kind, "status_changed"),
        sql`${orderEvents.data} LIKE '%"buyerHasIt":true%'`)).limit(1).get());
}

/** Null when the order is open and the parcel's units are out: the report is applied or kept as any other. */
export async function readClosedOrderQuestion(db: Database, orderId: string, shipmentId: string, reportedStatus: string): Promise<ClosedOrderQuestion | null> {
    if (!saysBuyerHasIt(reportedStatus)) return null;
    const order = await db.select({ ...pricedOrder, unpaidFor: parcelUnpaidForSql(shipmentId) }).from(orders).where(eq(orders.id, orderId)).get();
    if (!order) return null;
    const takenIn = await unitsTakenIn(db, orderId, shipmentId, order.status);
    if (!takenIn && !order.unpaidFor) return null;
    const { kept, returnedMinor, state } = await onceHeHasIt(db, orderId, shipmentId, order);
    return {
        orderStatus: order.status, returnedAmount: takenIn ? 0 : fromMinor(returnedMinor, order.currencyDecimalPlaces), takenIn,
        totalAmount: fromMinor(takenIn ? order.totalAmountMinor : state.balanceDueMinor, order.currencyDecimalPlaces), neverLeft: takenIn ? [] : kept.neverLeft,
    };
}

/** The units of the parcel came in, by a press or with the order itself: a buyer can't have them. */
async function unitsTakenIn(db: Database, orderId: string, shipmentId: string, orderStatus: string): Promise<ParcelEnd | { at: null; by: null } | null> {
    const last = await db.select({ status: orderFulfillments.status }).from(orderFulfillments)
        .where(eq(orderFulfillments.shipmentId, shipmentId)).orderBy(desc(orderFulfillments.createdAt), desc(orderFulfillments.id)).limit(1).get();
    // Called off before the pick-up: its units went back by the books only, whatever the order reads because of its other
    // parcels. Only of a parcel no hand-over tells of does the order's own return say it.
    if (last ? last.status !== "active" : orderStatus !== OrderStatus.RETURNED) return null;
    if (last && (await readCarried(db, orderId, shipmentId)).lines.some((line) => line.carried > 0)) return null;
    return await howParcelEnded(db, orderId, shipmentId) ?? { at: null, by: null };
}

/** The order lives again as delivered, once: null when it is open. Refused, of any order, when staff have the units. */
export async function giveOrderItsLifeBack(db: Database, input: { orderId: string; shipmentId: string; reportedStatus: string; actorId: string | null }): Promise<{ returnedMinor: number; countedOut: number } | null> {
    const { orderId, shipmentId, actorId } = input;
    const order = await db.select({ ...pricedOrder, unpaidFor: parcelUnpaidForSql(shipmentId) }).from(orders).where(eq(orders.id, orderId)).get();
    if (!order) throw new NotFoundError("Order not found");
    if (!saysBuyerHasIt(input.reportedStatus)) return null;
    const takenIn = await unitsTakenIn(db, orderId, shipmentId, order.status);
    if (takenIn) {
        throw new ConflictError("Your staff already took this parcel's items back, so the customer can't have them. If that was a mistake, make a new order for the customer: it takes the items off the shelf and records the cash.", { reason: "parcel_taken_in" });
    }
    if (!order.unpaidFor) return null;
    await assertNoRefundLocksOrder(db, orderId);
    const { refunds, kept, amounts, returnedMinor, state, statements } = await onceHeHasIt(db, orderId, shipmentId, order);
    // An open order with more to send goes on waiting for it, and a completed one stays so.
    const status = kept.waits || order.status === OrderStatus.COMPLETED ? order.status : OrderStatus.DELIVERED;
    validateTransition("order", order.status, status);
    const countedOut = (await countedOutOf(db, orderId, shipmentId)).reduce((sum, line) => sum + line.quantity, 0);
    const held = and(eq(deliveryShipments.id, shipmentId), eq(deliveryShipments.orderId, orderId), eq(deliveryShipments.status, ShipmentStatus.RECONCILE_REQUIRED));
    const unchanged = and(eq(orders.id, orderId), eq(orders.version, order.version), noRefundLocksOrderForIdCondition(orderId))!;
    try {
        await writeOrderRows(db, orderId, [
            buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${unchanged}) AND EXISTS (SELECT 1 FROM ${deliveryShipments} WHERE ${held})`, LIVES_AGAIN_GUARD),
            ...statements,
            // The money went back, the units did not: they are the order's again, at their price.
            db.update(orderRefunds).set({ priceReduction: true }).where(and(eq(orderRefunds.orderId, orderId), refunds.ids ? inJsonArray(orderRefunds.id, refunds.ids) : ne(orderRefunds.status, "failed"), eq(orderRefunds.goodwill, false))),
            // So are the charges those refunds gave back.
            ...(orderChargesMinor(order) > 0 ? [chargesAskedAgainStatement(db, orderId, refunds.ids)] : []),
            ...kept.statements,
            db.update(orders).set({
                status,
                // Its units leave with this parcel, or left with it: the hand-over takes only what is not out yet.
                ...(kept.waits ? {} : { inventoryAction: "deducted" }),
                ...(amounts.totalAmountMinor !== order.totalAmountMinor || kept.statements.length > 0 ? { ...amounts, ...orderShopAmounts(amounts, order) } : {}),
                paidAmountMinor: state.paidAmountMinor,
                balanceDueMinor: state.balanceDueMinor,
                paymentStatus: state.paymentStatus,
                disputedMinor: state.disputedMinor,
                version: order.version + 1,
                updatedAt: sql`unixepoch()`,
            }).where(eq(orders.id, orderId)),
            db.update(orders).set({ fulfillmentStatus: orderFulfilmentStatusSql(orderId) }).where(eq(orders.id, orderId)),
            // The buyer is asked for nothing by itself, a review included.
            db.update(orderReviewRequests).set({ status: "skipped", updatedAt: sql`unixepoch()` }).where(and(eq(orderReviewRequests.orderId, orderId), eq(orderReviewRequests.status, "scheduled"))),
            buildOrderEventInsert(db, {
                id: newOrderEventId(), orderId, kind: "status_changed", actorId, body: null,
                data: { from: order.status, to: status, buyerHasIt: true, shipmentId, returned: fromMinor(returnedMinor, order.currencyDecimalPlaces), countedOut, neverLeft: kept.neverLeft },
            }, sql`1 = 1`),
        ]);
    } catch (error) {
        if (isBatchGuardError(error, LIVES_AGAIN_GUARD)) throw new ConflictError(ORDER_CHANGED_MESSAGE);
        throw error;
    }
    return { returnedMinor, countedOut };
}

const pricedOrder = {
    status: orders.status, paymentStatus: orders.paymentStatus, version: orders.version, paymentTermsDays: orders.paymentTermsDays, pricesIncludeTax: orders.pricesIncludeTax,
    currencyCode: orders.currencyCode, currencyDecimalPlaces: orders.currencyDecimalPlaces, shopCurrency: orders.shopCurrency, fxRate: orders.fxRate,
    subtotalAmountMinor: orders.subtotalAmountMinor, shippingAmountMinor: orders.shippingAmountMinor, discountAmountMinor: orders.discountAmountMinor,
    taxAmountMinor: orders.taxAmountMinor, totalAmountMinor: orders.totalAmountMinor,
};
type PricedOrder = Pick<typeof orders.$inferSelect, keyof typeof pricedOrder>;

/** What the order becomes once the buyer has the parcel, its money last: the question names it and the answer writes it. */
async function onceHeHasIt(db: Database, orderId: string, shipmentId: string, order: PricedOrder) {
    const refunds = await refundsOf(db, orderId, shipmentId, isOrderOver(order));
    const kept = await onlyWhatLeft(db, orderId, shipmentId, order, refunds.items);
    const { goodwillMinor, ...money } = await prepareMoneyAskedAgain(db, { id: orderId, ...order, ...kept.amounts }, refunds.ids, kept.lines);
    // A goodwill given over a payment that went back whole is a lower price now.
    const amounts = { ...kept.amounts, discountAmountMinor: kept.amounts.discountAmountMinor + goodwillMinor, totalAmountMinor: kept.amounts.totalAmountMinor - goodwillMinor };
    return { refunds, kept, amounts, ...money };
}

/**
 * The refunds the buyer owes again because he has their goods: every one of an
 * order that is over (nulls); of an open one those that name an item of the
 * parcel, with whatever else they name.
 */
async function refundsOf(db: Database, orderId: string, shipmentId: string, over: boolean): Promise<{ ids: string[] | null; items: ReadonlySet<string> | null }> {
    if (over) return { ids: null, items: null };
    const [carried, named] = await Promise.all([
        db.selectDistinct({ item: orderFulfillmentLines.orderItemId }).from(orderFulfillmentLines).innerJoin(orderFulfillments, eq(orderFulfillments.id, orderFulfillmentLines.fulfillmentId)).where(eq(orderFulfillments.shipmentId, shipmentId)).all(),
        db.select({ refund: orderRefunds.id, item: orderRefundLines.orderItemId }).from(orderRefundLines).innerJoin(orderRefunds, eq(orderRefunds.id, orderRefundLines.refundId))
            .where(and(eq(orderRefundLines.orderId, orderId), ne(orderRefunds.status, "failed"), eq(orderRefunds.goodwill, false))).all(),
    ]);
    const items = new Set(carried.map((line) => line.item)), ids = new Set<string>();
    for (let size = -1; size !== items.size;) {
        size = items.size;
        for (const line of named) if (items.has(line.item)) ids.add(line.refund);
        for (const line of named) if (ids.has(line.refund)) items.add(line.item);
    }
    return { ids: [...ids], items };
}

/**
 * The order for the units that left, or that this parcel hands over again:
 * each line keeps those, at their share of its price, discount and tax
 * (`refundLineValueMinor`, as every refund counts it), and the delivery stays
 * as it was charged. A gift card whose value the refund took back is not his.
 * A line of which nothing left keeps its units for the
 * record, costs nothing, and none of it is ever sent.
 */
async function onlyWhatLeft(db: Database, orderId: string, shipmentId: string, order: PricedOrder, only: ReadonlySet<string> | null) {
    const [items, handOvers] = await Promise.all([
        db.select({
            id: orderItems.id, left: unitsLeftSql(), type: orderItems.fulfillmentType, quantity: orderItems.quantity, handedOver: orderItems.fulfilledQuantity, lineSubtotalMinor: orderItems.lineSubtotalMinor,
            discountAmountMinor: orderItems.discountAmountMinor, taxableAmountMinor: orderItems.taxableAmountMinor, taxAmountMinor: orderItems.taxAmountMinor,
        }).from(orderItems).where(eq(orderItems.orderId, orderId)).orderBy(orderItems.id).all(),
        db.select({ id: orderFulfillments.id, status: orderFulfillments.status, orderItemId: orderFulfillmentLines.orderItemId, quantity: orderFulfillmentLines.quantity })
            .from(orderFulfillments).innerJoin(orderFulfillmentLines, eq(orderFulfillmentLines.fulfillmentId, orderFulfillments.id))
            .where(eq(orderFulfillments.shipmentId, shipmentId)).orderBy(desc(orderFulfillments.createdAt), desc(orderFulfillments.id)).all(),
    ]);
    // Its last hand-over, taken back by the books: the courier had the units all the same, and they are handed over again.
    const last = handOvers[0];
    const again = new Map(last && last.status !== "active" ? handOvers.filter((line) => line.id === last.id).map((line) => [line.orderItemId, line.quantity] as const) : []);
    const takenBack = items.some((item) => item.type === "gift_card") ? await giftCardsTakenBack(db, orderId) : new Map<string, number>();
    const amounts = {
        currencyCode: order.currencyCode, subtotalAmountMinor: order.subtotalAmountMinor, shippingAmountMinor: order.shippingAmountMinor,
        discountAmountMinor: order.discountAmountMinor, taxAmountMinor: order.taxAmountMinor, totalAmountMinor: order.totalAmountMinor,
    };
    const neverLeft: ClosedOrderQuestion["neverLeft"] = [];
    const lines: Array<{ i: string; q: number; s: number; d: number; b: number; t: number }> = [];
    const nothingOf: string[] = [];
    // No hand-over says what the parcel holds: then nobody can say what did not leave.
    for (const item of last ? items.filter((each) => only?.has(each.id) ?? true) : []) {
        const given = Math.min(item.quantity, item.handedOver + (again.get(item.id) ?? 0) + (only ? item.left : 0));
        const left = given - (takenBack.get(item.id) ?? 0);
        if (left >= item.quantity || item.quantity <= 0) continue;
        const share = (minor: number) => Math.floor(minor * left / item.quantity);
        const [subtotal, tax] = [share(item.lineSubtotalMinor), share(item.taxAmountMinor)];
        const discount = subtotal + (order.pricesIncludeTax ? 0 : tax) - refundLineValueMinor(item, left, order.pricesIncludeTax);
        if (given < item.quantity) neverLeft.push({ orderItemId: item.id, quantity: item.quantity - given });
        lines.push({ i: item.id, q: given || item.quantity, s: subtotal, d: discount, b: share(item.taxableAmountMinor), t: tax });
        if (given === 0) nothingOf.push(item.id);
        amounts.subtotalAmountMinor -= item.lineSubtotalMinor - subtotal;
        amounts.discountAmountMinor -= item.discountAmountMinor - discount;
        amounts.taxAmountMinor -= item.taxAmountMinor - tax;
        amounts.totalAmountMinor -= item.lineSubtotalMinor - subtotal - (item.discountAmountMinor - discount) + (order.pricesIncludeTax ? 0 : item.taxAmountMinor - tax);
    }
    const now = (key: string) => sql.raw(`CAST(json_extract(kept.value, '$.${key}') AS INTEGER)`);
    const statements = lines.length === 0 ? [] : [
        db.update(orderItems).set({
            quantity: sql`kept_line.q`, lineSubtotalMinor: sql`kept_line.s`, discountAmountMinor: sql`kept_line.d`, taxableAmountMinor: sql`kept_line.b`, taxAmountMinor: sql`kept_line.t`,
        }).from(sql`(SELECT CAST(json_extract(kept.value, '$.i') AS TEXT) AS i, ${now("q")} AS q, ${now("s")} AS s, ${now("d")} AS d, ${now("b")} AS b, ${now("t")} AS t FROM json_each(${JSON.stringify(lines)}) AS kept) AS kept_line`)
            .where(sql`"order_items"."id" = kept_line.i AND "order_items"."order_id" = ${orderId}`),
        // What a refund withheld never left either: the lines say it now. Of those left whole, no unit is sent.
        ...(only ? [] : [db.delete(orderWithheldUnits).where(eq(orderWithheldUnits.orderId, orderId))]),
        ...(nothingOf.length > 0 ? [db.insert(orderWithheldUnits).select(sql`
            SELECT 'owu_again_' || "order_items"."id", ${`lives-again:${shipmentId}`}, ${orderId}, "order_items"."id", "order_items"."quantity", unixepoch()
            FROM ${orderItems} WHERE "order_items"."order_id" = ${orderId} AND ${inJsonArray(sql`"order_items"."id"`, nothingOf)}`)] : []),
    ];
    // Of an order that is over nothing waits: what never left was given up with it.
    return { amounts, neverLeft, statements, lines: new Map(lines.map((line) => [line.i, { quantity: line.q, lineSubtotalMinor: line.s, discountAmountMinor: line.d, taxAmountMinor: line.t }])), waits: only !== null && items.some((item) => item.left > (again.get(item.id) ?? 0) || (item.left > 0 && !again.has(item.id))) };
}

/** Of the units this parcel is about to hand over again, those a count took off the shelf meanwhile. */
async function countedOutOf(db: Database, orderId: string, shipmentId: string) {
    const last = await db.select({ id: orderFulfillments.id, status: orderFulfillments.status, locationId: orderFulfillments.locationId }).from(orderFulfillments)
        .where(eq(orderFulfillments.shipmentId, shipmentId)).orderBy(desc(orderFulfillments.createdAt), desc(orderFulfillments.id)).limit(1).get();
    if (!last || last.status === "active") return [];
    return unitsCountedOut(db, { orderId, shipmentId, leaving: await carriedStock(db, last.id), locationId: last.locationId });
}

/** The stocked units a hand-over took, by SKU. */
async function carriedStock(db: Database, fulfillmentId: string): Promise<Array<{ variantId: string; quantity: number }>> {
    const rows = await db.select({ variantId: orderItems.variantId, quantity: sql<number>`sum((SELECT line.quantity FROM order_fulfillment_lines AS line WHERE line.fulfillment_id = ${fulfillmentId} AND line.order_item_id = "order_items"."id"))`.mapWith(Number) })
        .from(orderItems).where(and(eq(orderItems.inventoryTracked, true), inArray(orderItems.id, sql`(SELECT line.order_item_id FROM order_fulfillment_lines AS line WHERE line.fulfillment_id = ${fulfillmentId})`)))
        .groupBy(orderItems.variantId).all();
    return rows.flatMap((row) => row.variantId ? [{ variantId: row.variantId, quantity: row.quantity }] : []);
}
