// The charges apps added to an order (`checkout.charges`): frozen rows beside
// the order, written in its commit. The tax quote that priced the order is
// their one source, so the rows and the order's total cannot differ. A total
// is never added up from them: `orders.total_amount_minor` already holds them.
import { and, asc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { orderCharges, orderEvents, orders } from "@scalius/database/schema";
import type { AppliedOrderCharge } from "@scalius/shared/checkout-app-facts";
import type { OrderCharge } from "@scalius/shared/order-charges";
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
    ${integer("m")} AS amount_minor, ${integer("x")} AS tax_minor, ${integer("y")} AS taxable, NULL AS refund_id FROM json_each(${rows}) AS charge WHERE 1 = 1`)];
}

const chargeColumns = {
  orderId: orderCharges.orderId,
  appId: orderCharges.appId,
  key: orderCharges.key,
  title: orderCharges.title,
  amountMinor: orderCharges.amountMinor,
  taxMinor: orderCharges.taxMinor,
  taxable: orderCharges.taxable,
  /** A refund that did not fail named it. */
  refunded: sql<number>`(CASE WHEN ${orderCharges.refundId} IS NOT NULL AND EXISTS (SELECT 1 FROM order_refunds AS named
    WHERE named.id = ${qualifiedColumn(orderCharges.refundId)} AND named.status <> 'failed') THEN 1 ELSE 0 END)`.mapWith(Number),
};

/** The charges of orders, in the order the buyer read them (one statement; batchable). */
export function selectOrderCharges(db: Database, orderIds: readonly string[]) {
  return db.select(chargeColumns).from(orderCharges)
    .where(orderIds.length === 1 ? eq(orderCharges.orderId, orderIds[0]!) : inArray(orderCharges.orderId, [...orderIds]))
    .orderBy(asc(orderCharges.orderId), asc(orderCharges.position));
}
export type SelectedOrderCharge = Awaited<ReturnType<typeof selectOrderCharges>>[number];

/** A charge as readers show it: what the buyer pays for it is its amount and, where prices exclude tax, its tax. */
export function presentOrderCharge(row: SelectedOrderCharge, pricesIncludeTax: boolean): OrderCharge {
  return {
    appId: row.appId, key: row.key, title: row.title, amountMinor: row.amountMinor, taxMinor: row.taxMinor,
    totalMinor: row.amountMinor + (pricesIncludeTax ? 0 : row.taxMinor), taxable: Boolean(row.taxable), refunded: Boolean(row.refunded),
  };
}

export const orderChargesOf = (rows: readonly SelectedOrderCharge[], orderId: string, pricesIncludeTax: boolean): OrderCharge[] =>
  rows.filter((row) => row.orderId === orderId).map((row) => presentOrderCharge(row, pricesIncludeTax));

/** What an order's total holds for charges, from its row alone (their tax is in `tax_amount_minor`): no read for the order that has none. */
export function orderChargesMinor(order: { totalAmountMinor: number; subtotalAmountMinor: number; shippingAmountMinor: number; discountAmountMinor: number; taxAmountMinor: number; pricesIncludeTax: boolean }): number {
  return Math.max(0, order.totalAmountMinor - order.subtotalAmountMinor - order.shippingAmountMinor + order.discountAmountMinor - (order.pricesIncludeTax ? 0 : order.taxAmountMinor));
}

/** The same in SQL, of the outer select's `orders` row. */
export const orderChargesMinorSql = (): SQL<number> => sql<number>`(${qualifiedColumn(orders.totalAmountMinor)} - ${qualifiedColumn(orders.subtotalAmountMinor)} - ${qualifiedColumn(orders.shippingAmountMinor)}
  + ${qualifiedColumn(orders.discountAmountMinor)} - CASE WHEN ${qualifiedColumn(orders.pricesIncludeTax)} = 1 THEN 0 ELSE ${qualifiedColumn(orders.taxAmountMinor)} END)`.mapWith(Number);

// ── The method an order was priced for ───────────────────────────────────

/** An order an app priced by its payment method: paid by that method alone while it is unpaid. */
export const ORDER_PRICED_FOR_METHOD_KIND = "app_method";
const pricedForMethodId = (orderId: string) => `oev_method_${orderId}`;

export function pricedForMethodInserts(db: Database, orderId: string, method: string | null | undefined) {
  if (!method) return [];
  return [db.insert(orderEvents).values({
    id: pricedForMethodId(orderId), orderId, kind: ORDER_PRICED_FOR_METHOD_KIND, body: null, data: JSON.stringify({ method }), actorId: null, createdAt: sql`unixepoch()`,
  })];
}

/** The one method that may pay the unpaid order, or null: any that fits. One read by its key. */
export async function readPricedForMethod(db: Database, orderId: string): Promise<string | null> {
  const row = await db.select({ data: orderEvents.data }).from(orderEvents)
    .where(and(eq(orderEvents.id, pricedForMethodId(orderId)), eq(orderEvents.kind, ORDER_PRICED_FOR_METHOD_KIND))).get();
  if (!row?.data) return null;
  const { method } = JSON.parse(row.data) as { method?: unknown };
  return typeof method === "string" ? method : null;
}
