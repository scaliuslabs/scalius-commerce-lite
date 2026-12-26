// A refund that names charges of the order (a cash fee, a gift box) gives back
// all that is left of each and settles no returned goods. When a part of it
// failed, that part is what is left of them. An order given back in full
// gives all of them back without naming any.
import { and, eq, sql } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { orderCharges, orderRefundCharges } from "@scalius/database/schema";
import { ValidationError } from "../../errors";
import { inJsonArray } from "../../utils/in-json-array";
import { readChargesLeft } from "../order-kernel";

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

/** What a refund gives back of a charge: all that is left of it, with its tax. */
export interface RefundedCharge { position: number; minor: number }

/**
 * What the refund gives back of the order's charges: of the named ones all
 * that is left, checked against its amount; naming charges alone, the amount
 * is exactly that. One that closes the order (`everything`) gives back what is
 * left of every charge, named or not; of an order never paid in full only as
 * far as its money goes. An order without charges costs no read.
 */
export async function planRefundCharges(
    db: Database,
    order: Parameters<typeof readChargesLeft>[1],
    refund: { charges: readonly RefundChargeInput[]; amountMinor: number; namesLines: boolean; everything: boolean; paidInFull: boolean },
): Promise<{ gives: RefundedCharge[]; namedMinor: number }> {
    if (refund.charges.length === 0 && !refund.everything) return { gives: [], namedMinor: 0 };
    const all = await readChargesLeft(db, order);
    const held = new Map(all.map((charge) => [nameOf(charge), charge]));
    const named = refund.charges.map((asked) => {
        const charge = held.get(nameOf(asked));
        if (!charge) throw new ValidationError(`This order has no charge ${asked.key} of ${asked.appId}: the order's \`charges\` names the ones it has.`, { reason: "charge_not_found" });
        if (charge.minor <= 0) throw new ValidationError(`${charge.title} was already given back.`, { reason: "charge_already_refunded" });
        return charge;
    });
    const namedMinor = named.reduce((sum, charge) => sum + charge.minor, 0);
    if (refund.amountMinor < namedMinor) {
        throw new ValidationError("The refund is less than what is left of the charges it names. All that is left of a charge goes back at once.", { reason: "charge_amount_short", chargesMinor: namedMinor });
    }
    if (named.length > 0 && !refund.namesLines && refund.amountMinor !== namedMinor) {
        throw new ValidationError("A refund that names only charges gives back exactly what is left of them. Name the order lines the rest is for.", { reason: "charge_amount_mismatch", chargesMinor: namedMinor });
    }
    let money = refund.paidInFull ? Infinity : refund.amountMinor;
    const gives = (refund.everything ? all : named).flatMap(({ position, minor: left }) => {
        const minor = Math.min(left, money);
        money -= minor;
        return minor > 0 ? [{ position, minor }] : [];
    });
    return { gives, namedMinor };
}

/** The refund's charge rows, in its claim batch (after the refund's own). */
export function refundChargeInserts(db: Database, refund: { id: string; orderId: string }, gives: readonly RefundedCharge[]) {
    return gives.length === 0 ? [] : [db.insert(orderRefundCharges).values(gives.map(({ position, minor }) => ({ refundId: refund.id, orderId: refund.orderId, position, amountMinor: minor })))];
}

/** Of the refunds a retried request key made, the charges one of them named. */
export async function readRefundedChargeNames(db: Database, orderId: string, refundId: string): Promise<RefundChargeInput[]> {
    return db.select({ appId: orderCharges.appId, key: orderCharges.key }).from(orderRefundCharges)
        .innerJoin(orderCharges, and(eq(orderCharges.orderId, orderRefundCharges.orderId), eq(orderCharges.position, orderRefundCharges.position)))
        .where(and(eq(orderRefundCharges.refundId, refundId), eq(orderCharges.orderId, orderId))).all();
}

/** The buyer owes them again with the goods he has after all: the refunds (null: all of the order's) give back no charge any more. One given alone was goodwill, and stays given. */
export function chargesAskedAgainStatement(db: Database, orderId: string, refundIds: readonly string[] | null) {
    return db.delete(orderRefundCharges).where(and(
        eq(orderRefundCharges.orderId, orderId), refundIds ? inJsonArray(orderRefundCharges.refundId, [...refundIds]) : undefined,
        sql`NOT EXISTS (SELECT 1 FROM order_refunds AS gave WHERE gave.id = ${orderRefundCharges.refundId} AND gave.goodwill = 1)`,
    ));
}
