// A refund that names charges of the order (a cash fee, a gift box): each goes
// back once, whole, and settles no returned goods. An order given back in full
// gives all of them back without naming any.
import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { orderCharges } from "@scalius/database/schema";
import type { OrderCharge } from "@scalius/shared/order-charges";
import { ValidationError } from "../../errors";
import { inJsonArray } from "../../utils/in-json-array";
import { readOrderCharges } from "../order-kernel";

/** A charge of the order a refund is for, by the app that added it and its name for it. */
export interface RefundChargeInput {
    appId: string;
    key: string;
}

/** The most charges one refund names. */
const MAX_REFUND_CHARGES = 50;
const nameOf = (charge: RefundChargeInput) => `${charge.appId}\u0000${charge.key}`;

/** A refund's charges in canonical order, each once; empty when none were given. */
export function normalizeRefundCharges(charges: readonly RefundChargeInput[] | undefined): RefundChargeInput[] {
    if (!charges?.length) return [];
    if (charges.length > MAX_REFUND_CHARGES) throw new ValidationError(`A refund names at most ${MAX_REFUND_CHARGES} charges.`);
    const named = new Map(charges.map((charge) => [nameOf(charge), { appId: charge.appId, key: charge.key }]));
    if (named.size !== charges.length) throw new ValidationError("A refund names each charge once.");
    return [...named.keys()].sort().map((name) => named.get(name)!);
}

/** The refund names charges and no order line: all of it is theirs, so it settles no returned goods. */
export const isForChargesAlone = (request: { lines?: readonly unknown[]; charges?: readonly unknown[] }): boolean =>
    Boolean(request.charges?.length) && !request.lines?.length;

/**
 * The named charges, checked against the order: each is the order's, no
 * earlier refund gave it back, and the refund's amount covers them. Naming
 * charges alone, the amount is exactly what they cost.
 */
export async function readNamedCharges(
    db: Database,
    order: Parameters<typeof readOrderCharges>[1],
    refund: { charges: readonly RefundChargeInput[]; amountMinor: number; namesLines: boolean },
): Promise<{ named: OrderCharge[]; totalMinor: number }> {
    if (refund.charges.length === 0) return { named: [], totalMinor: 0 };
    const held = new Map((await readOrderCharges(db, order)).map((charge) => [nameOf(charge), charge]));
    const named = refund.charges.map((asked) => {
        const charge = held.get(nameOf(asked));
        if (!charge) throw new ValidationError(`This order has no charge ${asked.key} of ${asked.appId}: the order's \`charges\` names the ones it has.`, { reason: "charge_not_found" });
        if (charge.refunded) throw new ValidationError(`${charge.title} was already given back.`, { reason: "charge_already_refunded" });
        return charge;
    });
    const totalMinor = named.reduce((sum, charge) => sum + charge.totalMinor, 0);
    if (refund.amountMinor < totalMinor) {
        throw new ValidationError("The refund is less than the charges it names. A charge goes back whole.", { reason: "charge_amount_short", chargesMinor: totalMinor });
    }
    if (!refund.namesLines && refund.amountMinor !== totalMinor) {
        throw new ValidationError("A refund that names only charges gives back exactly what they cost. Name the order lines the rest is for.", { reason: "charge_amount_mismatch", chargesMinor: totalMinor });
    }
    return { named, totalMinor };
}

/** The charges the refund gives back, marked with it in its claim batch: the named ones, or on a full refund every one not given back yet. */
export function refundedChargeStatements(db: Database, refund: { id: string; orderId: string; charges: readonly RefundChargeInput[]; everything: boolean }) {
    const free = sql`(${orderCharges.refundId} IS NULL OR EXISTS (SELECT 1 FROM order_refunds AS earlier WHERE earlier.id = ${orderCharges.refundId} AND earlier.status IN ('failed', 'partial')))`;
    if (refund.everything) return [db.update(orderCharges).set({ refundId: refund.id }).where(and(eq(orderCharges.orderId, refund.orderId), free))];
    return refund.charges.map((charge) => db.update(orderCharges).set({ refundId: refund.id })
        .where(and(eq(orderCharges.orderId, refund.orderId), eq(orderCharges.appId, charge.appId), eq(orderCharges.key, charge.key), free)));
}

/** The buyer owes them again with the goods he has after all: the refunds (null: all of the order's) give back no charge any more. One given alone was goodwill, and stays given. */
export function chargesAskedAgainStatement(db: Database, orderId: string, refundIds: readonly string[] | null) {
    return db.update(orderCharges).set({ refundId: null }).where(and(
        eq(orderCharges.orderId, orderId), isNotNull(orderCharges.refundId), refundIds ? inJsonArray(orderCharges.refundId, [...refundIds]) : undefined,
        sql`NOT EXISTS (SELECT 1 FROM order_refunds AS gave WHERE gave.id = ${orderCharges.refundId} AND gave.goodwill = 1)`,
    ));
}
