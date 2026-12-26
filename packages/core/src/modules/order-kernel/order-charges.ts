// The charges apps added to an order (`checkout.charges`): frozen rows beside
// the order, written in its commit. The tax quote that priced the order is
// their one source, so the rows and the order's total cannot differ. A total
// is never added up from them: `orders.total_amount_minor` already holds them.
import { asc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { orderCharges, orderEvents, orderRefundCharges, orderRefunds, PaymentRecordStatus } from "@scalius/database/schema";
import type { AppliedOrderCharge } from "@scalius/shared/checkout-app-facts";
import type { OrderCharge } from "@scalius/shared/order-charges";
import { orderEventData } from "../../utils/agent-attribution";
import { qualifiedColumn } from "../../utils/qualified-column";

/** The order's charge rows (statements for its batch): none for an order without charges. */
export function orderChargeInserts(db: Database, orderId: string, charges: ReadonlyArray<AppliedOrderCharge & { taxMinor: number }> | undefined) {
  if (!charges?.length) return [];
  // One bound value for any number of charges (at most five an app).
  const rows = JSON.stringify(charges.map((charge, position) => ({
    p: position, a: charge.appId, k: charge.key, t: charge.title, m: charge.amountMinor, x: charge.taxMinor, y: charge.taxable ? 1 : 0,
  })));
  const text = (field: string) => sql`CAST(json_extract(charge.value, ${sql.raw(`'$.${field}'`)}) AS TEXT)`;
  const integer = (field: string) => sql`CAST(json_extract(charge.value, ${sql.raw(`'$.${field}'`)}) AS INTEGER)`;
  return [db.insert(orderCharges).select(sql`SELECT ${sql`${orderId}`} AS order_id, ${integer("p")} AS position, ${text("a")} AS app_id, ${text("k")} AS key, ${text("t")} AS title,
    ${integer("m")} AS amount_minor, ${integer("x")} AS tax_minor, ${integer("y")} AS taxable FROM json_each(${rows}) AS charge WHERE 1 = 1`)];
}

const chargeColumns = {
  orderId: orderCharges.orderId,
  position: orderCharges.position,
  appId: orderCharges.appId,
  key: orderCharges.key,
  title: orderCharges.title,
  amountMinor: orderCharges.amountMinor,
  taxMinor: orderCharges.taxMinor,
  taxable: orderCharges.taxable,
  /** The refunds that were to give it back: their id, this charge's part, all they were to give, and what of that went or is on its way. */
  refunds: sql<string>`(SELECT json_group_array(json_array(gave.refund_id, gave.amount_minor, refund.amount_minor, COALESCE((
      SELECT SUM(sent.amount_minor) FROM refund_attempts AS part INNER JOIN order_payments AS sent ON sent.id = part.refund_payment_id
      WHERE part.refund_group_id = gave.refund_id AND sent.status IN (${PaymentRecordStatus.PENDING}, ${PaymentRecordStatus.REFUNDED})), 0)))
    FROM ${orderRefundCharges} AS gave INNER JOIN ${orderRefunds} AS refund ON refund.id = gave.refund_id
    WHERE gave.order_id = ${qualifiedColumn(orderCharges.orderId)} AND gave.position = ${qualifiedColumn(orderCharges.position)})`,
};

/** The charges of orders, in the order the buyer read them (one statement; batchable). */
export function selectOrderCharges(db: Database, orderIds: readonly string[]) {
  return db.select(chargeColumns).from(orderCharges)
    .where(orderIds.length === 1 ? eq(orderCharges.orderId, orderIds[0]!) : inArray(orderCharges.orderId, [...orderIds]))
    .orderBy(asc(orderCharges.orderId), asc(orderCharges.position));
}
export type SelectedOrderCharge = Awaited<ReturnType<typeof selectOrderCharges>>[number];

/**
 * What a refund gave back of the charges it names, together: what did not go
 * of its money is theirs first, for goods, delivery and charges go back in
 * that order. A refund that went whole gave them back whole. In SQL:
 * `chargedMinorSql` (return-owed.ts).
 */
export const chargesPartOf = (refund: { chargesMinor: number; amountMinor: number; sentMinor: number }): number => {
  const missing = refund.amountMinor - refund.sentMinor;
  return missing <= 0 ? refund.chargesMinor : Math.max(0, Math.min(refund.chargesMinor - missing, refund.sentMinor));
};

/** What the charges a refund was to give back come to, minor units. Correlated to the outer select's `order_refunds` row. */
export const refundsChargesMinorSql = (): SQL<number> => sql<number>`COALESCE((
    SELECT CAST(SUM(gave.amount_minor) AS BIGINT) FROM ${orderRefundCharges} AS gave WHERE gave.refund_id = ${qualifiedColumn(orderRefunds.id)}), 0)`.mapWith(Number);

/** What went back, or is on its way, of each of one order's charges, by position. */
function givenBackOf(rows: readonly SelectedOrderCharge[]): Map<number, number> {
  const refunds = new Map<string, { amountMinor: number; sentMinor: number; parts: Array<{ position: number; minor: number }> }>();
  for (const row of rows) {
    for (const [id, minor, amountMinor, sentMinor] of JSON.parse(String(row.refunds)) as Array<[string, number, number, number]>) {
      const refund = refunds.get(id) ?? { amountMinor: Number(amountMinor), sentMinor: Number(sentMinor), parts: [] };
      refund.parts.push({ position: row.position, minor: Number(minor) });
      refunds.set(id, refund);
    }
  }
  const given = new Map<number, number>();
  for (const { parts, ...refund } of refunds.values()) {
    let left = chargesPartOf({ ...refund, chargesMinor: parts.reduce((sum, part) => sum + part.minor, 0) });
    for (const part of parts) {
      const minor = Math.min(left, part.minor);
      left -= minor;
      given.set(part.position, (given.get(part.position) ?? 0) + minor);
    }
  }
  return given;
}

/** An order's charges as readers show them: what the buyer pays for one is its amount and, where prices exclude tax, its tax. */
const presentCharges = (rows: readonly SelectedOrderCharge[], pricesIncludeTax: boolean): Array<OrderCharge & { position: number }> => {
  const given = givenBackOf(rows);
  return rows.map((row) => {
    const totalMinor = row.amountMinor + (pricesIncludeTax ? 0 : row.taxMinor);
    const refundedMinor = Math.min(totalMinor, given.get(row.position) ?? 0);
    return {
      position: row.position, appId: row.appId, key: row.key, title: row.title, amountMinor: row.amountMinor, taxMinor: row.taxMinor,
      totalMinor, taxable: Boolean(row.taxable), refunded: refundedMinor >= totalMinor, refundedMinor,
    };
  });
};

const orderChargesOf = (rows: readonly SelectedOrderCharge[], orderId: string, pricesIncludeTax: boolean): OrderCharge[] =>
  presentCharges(rows.filter((row) => row.orderId === orderId), pricesIncludeTax).map(({ position: _position, ...charge }) => charge);

/** What is left to give back of one order's charges, those with nothing left out; `minor` with its tax. */
export async function readChargesLeft(db: Database, order: ChargedOrder): Promise<Array<{ position: number; appId: string; key: string; title: string; minor: number; refundedMinor: number }>> {
  if (orderChargesMinor({ ...order, subtotalAmountMinor: order.subtotalAmountMinor ?? 0 }) <= 0) return [];
  return presentCharges(await selectOrderCharges(db, [order.id]).all(), order.pricesIncludeTax)
    .map(({ position, appId, key, title, totalMinor, refundedMinor }) => ({ position, appId, key, title, minor: totalMinor - refundedMinor, refundedMinor }));
}

/** What an order's total holds for charges, from its row alone (their tax is in `tax_amount_minor`): no read for the order that has none. */
export function orderChargesMinor(order: { totalAmountMinor: number; subtotalAmountMinor: number; shippingAmountMinor: number; discountAmountMinor: number; taxAmountMinor: number; pricesIncludeTax: boolean }): number {
  return Math.max(0, order.totalAmountMinor - order.subtotalAmountMinor - order.shippingAmountMinor + order.discountAmountMinor - (order.pricesIncludeTax ? 0 : order.taxAmountMinor));
}

// ── The method an order was priced for ───────────────────────────────────

/** An order an app priced by its payment method: paid by that method alone while it is unpaid. */
export const ORDER_PRICED_FOR_METHOD_KIND = "app_method";
const pricedForMethodId = (orderId: string) => `oev_method_${orderId}`;

export function pricedForMethodInserts(db: Database, orderId: string, method: string | null | undefined) {
  if (!method) return [];
  return [db.insert(orderEvents).values({
    id: pricedForMethodId(orderId), orderId, kind: ORDER_PRICED_FOR_METHOD_KIND, body: null, data: orderEventData({ method }), actorId: null, createdAt: sql`unixepoch()`,
  })];
}

/** 1 when the unpaid order `orderId` may be paid by its own method alone: a field of the read that has the order anyway, by one key. */
export const pricedForMethodSql = (orderId: string) => sql<number>`(EXISTS (SELECT 1 FROM ${orderEvents} AS priced_for WHERE priced_for.id = ${pricedForMethodId(orderId)}))`.mapWith(Number);

export interface ChargedOrder {
  id: string;
  totalAmountMinor: number;
  subtotalAmountMinor: number | null;
  shippingAmountMinor: number;
  discountAmountMinor: number;
  taxAmountMinor: number;
  pricesIncludeTax: boolean;
}

/** Each order's charges, by order id: one read for the orders whose totals hold any, none when no order does. */
export async function readChargesOfOrders(db: Database, list: readonly ChargedOrder[]): Promise<Map<string, OrderCharge[]>> {
  const charged = list.filter((order) => orderChargesMinor({ ...order, subtotalAmountMinor: order.subtotalAmountMinor ?? 0 }) > 0);
  const found = new Map<string, OrderCharge[]>();
  for (let from = 0; from < charged.length; from += 90) {
    const page = charged.slice(from, from + 90);
    const rows = await selectOrderCharges(db, page.map((order) => order.id)).all();
    for (const order of page) found.set(order.id, orderChargesOf(rows, order.id, order.pricesIncludeTax));
  }
  return found;
}

/** One order's charges as every page, document and message shows them. */
export async function readOrderCharges(db: Database, order: ChargedOrder): Promise<OrderCharge[]> {
  return (await readChargesOfOrders(db, [order])).get(order.id) ?? [];
}
