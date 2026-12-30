// What an order would owe, give back and still send with other lines and
// amounts, asked of the same expressions that say it of the real rows
// (order-kernel return-owed.ts and units-left.ts, payments payment-state.ts):
// the statement reads its lines and amounts from values, and all that already
// happened (payments, parcels, refunds, returns) from the store. So a preview
// says what the write then makes true, without a second set of sums.
import { eq, sql, type SQL } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { orders } from "@scalius/database/schema";
import { qualifiedColumn } from "../../../utils/qualified-column";
import { beyondTotalMinorSql, orderFulfilmentStatusSql, returnOwedMinorSql, statusWithNothingLeftSql } from "../../order-kernel";
import { paymentLedgerTotalsSql, type PaymentLedgerTotals } from "../../payments";
import { moneyDecidedSelection, moneyToReturnOf, type MoneyToReturn } from "./money-to-return";

export interface LineAsIf {
    id: string;
    variantId: string | null;
    quantity: number;
    handedOver: number;
    fulfillmentType: string;
    subtotalMinor: number;
    discountMinor: number;
    taxMinor: number;
}

export interface OrderAsIf {
    /** The payment ledger the order's payment state is derived from. */
    ledger: PaymentLedgerTotals;
    /** What would be the buyer's to have back. */
    toReturn: MoneyToReturn;
    fulfillmentStatus: string;
    /** What a confirmed order goes on to when none of it is left to send; null while something is. */
    nothingLeft: "shipped" | "delivered" | "returned" | null;
}

/** Of `order`, the amounts that change; what it was paid is its rows' to say. `moneyMoves`: the write also takes the place of every refund that did not go back (`replaceRefundsByEdit`). */
export async function readOrderAsIf(
    db: Database,
    order: Pick<typeof orders.$inferSelect, "id" | "status" | "paidAmountMinor" | "disputedMinor">,
    amounts: { totalAmountMinor: number; shippingAmountMinor: number; pricesIncludeTax: boolean },
    lines: readonly LineAsIf[],
    moneyMoves = false,
): Promise<OrderAsIf> {
    const rows = JSON.stringify(lines.map((line) => ({
        i: line.id, v: line.variantId, q: line.quantity, f: line.handedOver, k: line.fulfillmentType, s: line.subtotalMinor, d: line.discountMinor, t: line.taxMinor,
    })));
    const integer = (key: string) => sql.raw(`CAST(json_extract(as_if.value, '$.${key}') AS BIGINT)`);
    const text = (key: string) => sql.raw(`CAST(json_extract(as_if.value, '$.${key}') AS TEXT)`);
    // One statement per expression that counts the lines: D1 bounds the tables one with a common table may name.
    const answer = <Name extends string>(...columns: ReadonlyArray<readonly [Name, SQL]>) => db.select(Object.fromEntries(columns.map(([name]) => [name, sql.raw(`answer."${name}"`)])) as Record<Name, SQL<number | string | null>>).from(sql`(WITH "order_items" AS (
        SELECT ${text("i")} AS "id", CAST(${order.id} AS TEXT) AS "order_id", ${text("v")} AS "variant_id", ${integer("q")} AS "quantity", ${integer("f")} AS "fulfilled_quantity",
          ${text("k")} AS "fulfillment_type", ${integer("s")} AS "line_subtotal_minor", ${integer("d")} AS "discount_amount_minor", ${integer("t")} AS "tax_amount_minor"
        FROM json_each(${rows}) AS as_if)
      SELECT ${sql.join(columns.map(([name, value]) => sql`${value} AS ${sql.raw(`"${name}"`)}`), sql`, `)}
      FROM (SELECT own.id AS "id", own.status AS "status", own.currency_code AS "currency_code", own.payment_status AS "payment_status", own.payment_method AS "payment_method",
          own.paid_amount_minor AS "paid_amount_minor", own.disputed_minor AS "disputed_minor", own.balance_due_minor AS "balance_due_minor",
          CAST(${amounts.totalAmountMinor} AS BIGINT) AS "total_amount_minor", CAST(${amounts.shippingAmountMinor} AS BIGINT) AS "shipping_amount_minor",
          CAST(${amounts.pricesIncludeTax ? 1 : 0} AS BIGINT) AS "prices_include_tax"
        FROM ${orders} AS own WHERE own.id = ${order.id}) AS "orders") AS answer`);
    const own = qualifiedColumn(orders.id);
    const { unsettledGoodsMinor, ...paid } = paymentLedgerTotalsSql(own);
    const [came, ...counted] = await db.batch([
        // What came in and went back, whatever the lines are.
        db.select({ ...paid, ...moneyDecidedSelection() }).from(orders).where(eq(orders.id, order.id)),
        answer(["unsettledGoodsMinor", unsettledGoodsMinor]),
        answer(["returnOwedMinor", returnOwedMinorSql()]),
        answer(["beyondMinor", beyondTotalMinorSql()]),
        answer(["fulfillmentStatus", orderFulfilmentStatusSql(order.id)]),
        answer(["nothingLeft", statusWithNothingLeftSql(order.id)]),
    ]);
    const row: Record<string, unknown> = Object.assign({}, came[0], ...counted.map(([one]) => one));
    const amount = (key: string) => Number(row[key] ?? 0);
    return {
        ledger: {
            receivedMinor: amount("receivedMinor"), returnedMinor: amount("returnedMinor"), notForgivenMinor: amount("notForgivenMinor"),
            withdrawnMinor: amount("withdrawnMinor"), unsettledGoodsMinor: amount("unsettledGoodsMinor"),
        },
        toReturn: moneyToReturnOf({
            status: order.status, paidAmountMinor: order.paidAmountMinor, disputedMinor: order.disputedMinor,
            returnOwedMinor: amount("returnOwedMinor"), beyondMinor: amount("beyondMinor"),
            gestureMinor: moneyMoves ? 0 : amount("gestureMinor"), triedMinor: moneyMoves ? 0 : amount("triedMinor"), triedNotForgivenMinor: amount("triedNotForgivenMinor"), setAsideHeldMinor: amount("setAsideHeldMinor"),
            lateAsideMinor: amount("lateAsideMinor"), settledRestMinor: amount("settledRestMinor"),
        }),
        fulfillmentStatus: String(row.fulfillmentStatus ?? "pending"),
        nothingLeft: (row.nothingLeft ?? null) as OrderAsIf["nothingLeft"],
    };
}
