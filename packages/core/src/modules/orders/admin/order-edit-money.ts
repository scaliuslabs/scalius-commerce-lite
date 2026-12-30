// What a planned change makes an order come to, and the rows that say so: its
// totals and payment state, its tax records, its payment plan, the rider's
// cash record and the payment page left open. The items edit and the delivery
// charge of a moved address both write their money through here.
import { and, eq, inArray, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { buildBatchGuard, type Database } from "@scalius/database/client";
import { codTracking, deliveryShipments, orderCharges, orders, orderTaxSnapshots, paymentPlans, PaymentPlanStatus } from "@scalius/database/schema";
import { COD_MACHINE } from "@scalius/shared/order-state";
import { markMoneyOwedBack } from "../../order-kernel";
import { BUILT_IN_PAYMENT_PROVIDERS, createCODTrackingInsertValues, lateMoneyUsedStatement, ledgerTotalsCondition, requestSessionCancelStatement } from "../../payments";
import { changedTaxDocumentStatements, type TaxComponentSnapshot } from "../../tax";
import { changedOrderMoney, lineGrossMinor, type ChangedOrderMoney, type OrderPriceMode } from "./changed-order-money";
import { readOrderAsIf, type OrderAsIf } from "./order-as-if";
import type { PlannedLine, PlannedOrder } from "./order-edit-plan";
import type { EditableOrder } from "./order-edit-read";
import { replaceTriedRefunds } from "./refund-kept";
import type { SQLiteBatchItem } from "./shared";

/** A planned line under its id: the one it had, or the new line's. */
export type NamedLine = PlannedLine & { id: string };

interface PlannedMoney {
    order: EditableOrder;
    planned: PlannedOrder;
    mode: OrderPriceMode;
    taxLabel: string | null;
    /** The new calculation of an order an app taxes. */
    appTax: { calculationId: string; chargeTaxes: Array<{ appId: string; key: string; taxMinor: number; components: TaxComponentSnapshot[] }> } | null;
}

export interface OrderComesTo extends PlannedMoney {
    lines: NamedLine[];
    money: ChangedOrderMoney;
    asIf: OrderAsIf;
    /** What is then to be paid at the door can't be paid in the currency's cash, and what is now can. */
    cashIssue: boolean;
}

/** Whether the change moves any line or the delivery charge, and not the note or the method's name alone. */
export const moneyMoves = ({ order: { row }, planned }: Pick<PlannedMoney, "order" | "planned">) =>
    planned.shipping.amountMinor !== row.shippingAmountMinor || planned.lines.some((line) => !line.was || line.money !== line.was.money);

/** What a rider collects: a cash order's balance, or the rest of a deposit that is not paid online. */
const atTheDoor = (paymentMethod: string | null, balanceDueMinor: number, plan: Pick<NonNullable<EditableOrder["plan"]>, "status" | "rest" | "balanceDueMinor"> | null) =>
    plan && plan.status !== PaymentPlanStatus.CANCELLED ? plan.rest === "later" ? 0 : plan.status === PaymentPlanStatus.PENDING ? plan.balanceDueMinor : plan.status === PaymentPlanStatus.DEPOSIT_PAID ? balanceDueMinor : 0
        : paymentMethod === "cod" ? balanceDueMinor : 0;

export const asLines = (lines: readonly NamedLine[]) => lines.flatMap((line) => line.money ? [{
    id: line.id, variantId: (line.was?.row ?? line.add!.row).variantId, quantity: line.money.quantity, handedOver: line.was?.handedOver ?? 0,
    fulfillmentType: (line.was?.row ?? line.add!.row).fulfillmentType, subtotalMinor: lineGrossMinor(line.money), discountMinor: line.money.discountMinor, taxMinor: line.money.taxMinor,
}] : []);

export async function orderComesTo(db: Database, plan: PlannedMoney): Promise<OrderComesTo> {
    const { order, order: { row, ledger }, planned, mode: { pricesIncludeTax } } = plan;
    const lines = planned.lines.map((line): NamedLine => ({ ...line, id: line.was?.id ?? `item_${nanoid()}` }));
    const amounts = { ...planned.amounts, pricesIncludeTax };
    // The total follows from the amounts alone; what of the order's money counts on it is then asked of that total.
    const { totalAmountMinor } = changedOrderMoney(row, amounts, ledger).columns;
    const asIf = await readOrderAsIf(db, row, { totalAmountMinor, shippingAmountMinor: planned.shipping.amountMinor, pricesIncludeTax }, asLines(lines), moneyMoves(plan));
    const moved = changedOrderMoney(row, amounts, asIf.ledger);
    // A note, a method's name: the order's money stays as it stands, whatever it was written by.
    const money = moneyMoves(plan) ? moved : { columns: Object.fromEntries(Object.keys(moved.columns).map((column) => [column, row[column as keyof typeof row]])) as unknown as ChangedOrderMoney["columns"] };
    const uncollectable = (minor: number) => minor > 0 && BUILT_IN_PAYMENT_PROVIDERS.amountIssue("cod", minor, row.currencyCode) !== null;
    const cashIssue = uncollectable(atTheDoor(row.paymentMethod, money.columns.balanceDueMinor, order.plan && planAfter(order.plan, money.columns)))
        && !uncollectable(atTheDoor(row.paymentMethod, row.balanceDueMinor, order.plan));
    return { ...plan, lines, asIf, money, cashIssue };
}

/** At the end of the batch the rows say what was planned: what came in and goes back on the lines as they now are, and what is left to send. */
export const orderCameToGuard = (db: Database, { order: { row }, asIf }: OrderComesTo, version: number, marker: string): SQLiteBatchItem =>
    buildBatchGuard(db, sql`${ledgerTotalsCondition(row.id, asIf.ledger)} AND EXISTS (SELECT 1 FROM ${orders} WHERE ${orders.id} = ${row.id} AND ${orders.version} = ${version}
        AND ${orders.fulfillmentStatus} = ${asIf.fulfillmentStatus})`, marker);

/**
 * A payment plan on the order's new total, worked out anew from what was
 * agreed each time: a total that went under the deposit and rises again asks
 * for that deposit again. One that covers the whole total leaves nothing for
 * later. Once money came in, the deposit is paid: as agreed, or, on an order
 * that was asked for all of it, as much as came.
 */
export function planAfter(plan: NonNullable<EditableOrder["plan"]>, { totalAmountMinor, balanceDueMinor, paidAmountMinor }: Pick<ChangedOrderMoney["columns"], "totalAmountMinor" | "balanceDueMinor" | "paidAmountMinor">) {
    const agreedDepositMinor = plan.depositPaidAt === null && paidAmountMinor > 0 ? paidAmountMinor : plan.agreedDepositMinor;
    const depositAmountMinor = Math.min(agreedDepositMinor ?? totalAmountMinor, totalAmountMinor);
    const next = { totalAmountMinor, depositAmountMinor, agreedDepositMinor, balanceDueMinor: totalAmountMinor - depositAmountMinor, status: plan.status, rest: plan.rest };
    if (plan.status === PaymentPlanStatus.CANCELLED) return next;
    if (plan.depositPaidAt === null && paidAmountMinor === 0) return { ...next, status: next.balanceDueMinor > 0 ? PaymentPlanStatus.PENDING : PaymentPlanStatus.COMPLETED };
    if (plan.rest === "later" || balanceDueMinor === 0) return { ...next, status: PaymentPlanStatus.COMPLETED };
    // The rest was paid too, and something is due again: a plain balance, as after an app's deposit.
    return plan.balancePaidAt !== null ? { ...next, status: PaymentPlanStatus.COMPLETED, rest: "later" as const } : { ...next, status: PaymentPlanStatus.DEPOSIT_PAID };
}

/** What else speaks of the order's money, on its new balance: the plan, the rider's cash record, the page the customer left open, what is owed back. After the lines and the order. */
export function whatAsksStatements(db: Database, comes: OrderComesTo): SQLiteBatchItem[] {
    const { order, order: { row, plan, cash }, money: { columns } } = comes;
    if (!moneyMoves(comes)) return [];
    const orderId = row.id;
    const nowDue = columns.balanceDueMinor > 0;
    return [
        ...(plan ? [db.update(paymentPlans).set({
            ...planAfter(plan, columns), ...(columns.paidAmountMinor > 0 ? { depositPaidAt: sql`coalesce(${paymentPlans.depositPaidAt}, unixepoch())` } : {}), updatedAt: sql`unixepoch()`,
        }).where(eq(paymentPlans.orderId, orderId))] : []),
        // Cash is collected while something is due at the door; a rider who has a parcel was told an amount, and may still bring it.
        ...(row.paymentMethod === "cod" && nowDue && !cash ? [db.insert(codTracking).values(createCODTrackingInsertValues(orderId)).onConflictDoNothing({ target: codTracking.orderId })] : []),
        ...(cash && !nowDue && row.balanceDueMinor > 0 && (COD_MACHINE.moves.collected.from as readonly string[]).includes(cash.status) ? [db.delete(codTracking).where(and(eq(codTracking.orderId, orderId),
            inArray(codTracking.codStatus, [...COD_MACHINE.moves.collected.from]),
            sql`NOT EXISTS (SELECT 1 FROM ${deliveryShipments} AS sent WHERE sent.order_id = ${orderId} AND sent.status NOT IN ('failed', 'cancelled'))`))] : []),
        // A payment page the buyer left open asks for the old total: it closes with the change.
        requestSessionCancelStatement(db, orderId, sql`1 = 1`),
        // Where its refunds and returns stand on the new total: Money to return finds a refunded order by them.
        ...(order.ledger.receivedMinor > 0 ? [lateMoneyUsedStatement(db, orderId), replaceTriedRefunds(db, orderId), ...markMoneyOwedBack(db, orderId)] : []),
    ] as SQLiteBatchItem[];
}

/** The order's tax records, as its lines, delivery and charges now are. The provider's documents first: they read the calculation it had. */
export function taxStatements(db: Database, { order, mode, planned, lines, appTax, taxLabel }: OrderComesTo, version: number): SQLiteBatchItem[] {
    const { row, tax } = order;
    const { snapshot, rates } = tax!;
    const calculationId = appTax?.calculationId ?? snapshot.providerCalculationId;
    const { amountMinor, discountMinor, taxMinor, components } = planned.shipping;
    const include = mode.pricesIncludeTax;
    return [
        ...changedTaxDocumentStatements(db, { orderId: row.id, version, providerId: snapshot.providerId, calculationId }),
        db.update(orderTaxSnapshots).set({
            pricesIncludeTax: include, ...(taxLabel === null ? {} : { displayLabel: taxLabel }), providerCalculationId: calculationId,
            rateSnapshot: JSON.stringify({
                ...rates,
                lines: lines.flatMap((line) => line.money ? [{ lineId: line.id, taxClassId: (line.was ?? line.add!).tax.classId, taxClassName: (line.was ?? line.add!).tax.className, components: line.money.components }] : []),
                shipping: {
                    ...rates.shipping, grossAmountMinor: amountMinor, discountMinor, taxMinor, components,
                    taxableAmountMinor: components.length === 0 ? 0 : amountMinor - discountMinor - (include ? taxMinor : 0),
                    totalMinor: amountMinor - discountMinor + (include ? 0 : taxMinor),
                },
            }),
        }).where(eq(orderTaxSnapshots.orderId, row.id)) as unknown as SQLiteBatchItem,
        ...(appTax?.chargeTaxes ?? []).map((charge) => db.update(orderCharges).set({ taxMinor: charge.taxMinor })
            .where(and(eq(orderCharges.orderId, row.id), eq(orderCharges.appId, charge.appId), eq(orderCharges.key, charge.key))) as unknown as SQLiteBatchItem),
    ];
}
