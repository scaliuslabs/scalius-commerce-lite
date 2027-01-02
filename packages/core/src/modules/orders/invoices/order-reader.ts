import { orderShippingAddressSelection } from "../shipping-address";
import { orderBillingAddressSelection } from "../billing-address";
import { and, eq, notInArray, sql } from "drizzle-orm";

import type { Database } from "@scalius/database/client";
import {
  orderItems,
  currentLineEntries,
  orderPayments,
  orderReturnLines,
  orderReturns,
  orders,
  orderTaxSnapshots,
  PaymentRecordStatus,
} from "@scalius/database/schema";
import { fromMinor } from "@scalius/shared/money";
import type { InvoiceOrderSnapshot } from "./document";
import { listOrderDiscountLines } from "../../promotions";
import { setAsideRowSql } from "../../payments";
import { orderMoneyAmounts, orderMoneySelection } from "../money";
import { readOrderLineProperties } from "@scalius/shared/line-properties";
import { buyerOrderAddOnTotals } from "@scalius/shared/add-on-folding";
import { capAddOnDetails } from "@scalius/shared/add-on-document";
import { buyerLineUnitPrice, foldBuyerOrderLines, orderLineOrder, orderPaymentPlanStatusSql, readCheckoutAttributeApps, readOrderCharges, refundedMinorSql, returnedNotChargedMinorSql, returnOwedMinorSql } from "../../order-kernel";
import { readCheckoutAttributes } from "@scalius/shared/plugins/buyer-ui";

/**
 * Invoice-only order projection. This deliberately reads the product and
 * variant labels persisted on order_items instead of live catalog records.
 */
export interface InvoiceOrderSource extends InvoiceOrderSnapshot {
  deletedAt: number | null;
  notes: string | null;
}

function completedRefundCondition(orderId: string) {
  return and(
    eq(orderPayments.orderId, orderId),
    eq(orderPayments.paymentType, "refund"),
    eq(orderPayments.status, PaymentRecordStatus.REFUNDED),
    sql`NOT ${setAsideRowSql()}`,
  );
}

/** What an invoice's order is today: its money in minor units (the issued snapshot owns currency precision), state and note. */
export async function readInvoiceOrderToday(db: Database, orderId: string) {
  return db
    .select({
      refundedMinor: refundedMinorSql(),
      totalAmountMinor: orders.totalAmountMinor,
      paidAmountMinor: orders.paidAmountMinor,
      balanceDueMinor: orders.balanceDueMinor,
      returnOwedMinor: returnOwedMinorSql(),
      returnedMinor: returnedNotChargedMinorSql(),
      status: orders.status,
      notes: orders.notes,
      paymentStatus: orders.paymentStatus,
      paymentMethod: orders.paymentMethod,
      paymentTermsDays: orders.paymentTermsDays,
      paymentPlanStatus: orderPaymentPlanStatusSql(orderId),
      currencyCode: orders.currencyCode,
      shippingMethodKind: orders.shippingMethodKind,
      requiresShipping: orders.requiresShipping,
    })
    .from(orders)
    .where(eq(orders.id, orderId))
    .get();
}

export async function readInvoiceOrderSource(
  db: Database,
  orderId: string,
): Promise<InvoiceOrderSource | null> {
  const order = await db
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      version: orders.version,
      customerName: orders.customerName,
      customerPhone: orders.customerPhone,
      customerEmail: orders.customerEmail,
      customerId: orders.customerId,
      ...orderShippingAddressSelection(orders),
      ...orderBillingAddressSelection(orders),
      ...orderMoneySelection(orders),
      currencyCode: orders.currencyCode,
      subtotalAmountMinor: orders.subtotalAmountMinor,
      shippingMethodId: orders.shippingMethodId,
      shippingMethodName: orders.shippingMethodName,
      shippingMethodDescription: orders.shippingMethodDescription,
      shippingMethodBaseAmountMinor: orders.shippingMethodBaseAmountMinor,
      shippingFeeWaived: orders.shippingFeeWaived,
      taxAmountMinor: orders.taxAmountMinor,
      taxLabel: orders.taxLabel,
      pricesIncludeTax: orders.pricesIncludeTax,
      status: orders.status,
      notes: orders.notes,
      paymentStatus: orders.paymentStatus,
      paymentMethod: orders.paymentMethod,
      fulfillmentStatus: orders.fulfillmentStatus,
      paymentTermsDays: orders.paymentTermsDays,
      paymentDueAt: orders.paymentDueAt,
      attributes: orders.attributes,
      // Bind the requested order: Drizzle unqualifies columns in a single-table
      // selection, which would resolve an outer id against the inner table.
      taxExempt: sql<number | null>`(SELECT ${orderTaxSnapshots.taxExempt} FROM ${orderTaxSnapshots} WHERE ${orderTaxSnapshots.orderId} = ${orderId})`,
      taxExemptionId: sql<string | null>`(SELECT ${orderTaxSnapshots.taxExemptionId} FROM ${orderTaxSnapshots} WHERE ${orderTaxSnapshots.orderId} = ${orderId})`,
      createdAt: sql<number>`CAST(${orders.createdAt} AS INTEGER)`,
      updatedAt: sql<number>`CAST(${orders.updatedAt} AS INTEGER)`,
      deletedAt: sql<number | null>`CAST(${orders.deletedAt} AS INTEGER)`,
      refundedMinor: refundedMinorSql(),
    })
    .from(orders)
    .where(eq(orders.id, orderId))
    .get();
  if (!order) return null;

  const items = await db
    .select({
      id: orderItems.id,
      productId: orderItems.productId,
      variantId: orderItems.variantId,
      quantity: orderItems.quantity,
      productName: orderItems.productName,
      variantLabel: orderItems.variantLabel,
      buyerText: orderItems.buyerText,
      unitPriceMinor: orderItems.unitPriceMinor,
      lineSubtotalMinor: orderItems.lineSubtotalMinor,
      discountAmountMinor: orderItems.discountAmountMinor,
      taxableAmountMinor: orderItems.taxableAmountMinor,
      taxAmountMinor: orderItems.taxAmountMinor,
      properties: currentLineEntries,
    })
    .from(orderItems)
    .where(eq(orderItems.orderId, orderId))
    .orderBy(...orderLineOrder());

  // Units received back on open or finished returns, per line.
  const returnedRows = await db
    .select({
      orderItemId: orderReturnLines.orderItemId,
      quantity: sql<number>`SUM(${orderReturnLines.receivedQuantity})`,
    })
    .from(orderReturnLines)
    .innerJoin(orderReturns, eq(orderReturns.id, orderReturnLines.returnId))
    .where(and(
      eq(orderReturnLines.orderId, orderId),
      notInArray(orderReturns.status, ["cancelled", "rejected"]),
    ))
    .groupBy(orderReturnLines.orderItemId);
  const returnedByItem = new Map(returnedRows.map((row) => [row.orderItemId, Number(row.quantity) || 0]));

  const discountRows = await listOrderDiscountLines(db, orderId);
  const charges = await readOrderCharges(db, order);

  const {
    paidAmountMinor: _paidAmountMinor,
    balanceDueMinor: _balanceDueMinor,
    refundedMinor,
    paymentTermsDays,
    paymentDueAt,
    taxExempt,
    taxExemptionId,
    attributes,
    ...orderFacts
  } = order;
  // The apps' answers and their words (one read, only when there are answers).
  const appAnswers = readCheckoutAttributes(attributes);
  const attributeApps = await readCheckoutAttributeApps(db, appAnswers);
  return {
    ...orderFacts,
    ...(Object.keys(appAnswers).length > 0 ? { appAnswers, attributeApps } : {}),
    taxExemption: Number(taxExempt) === 1 ? { exemptionId: taxExemptionId ?? null } : null,
    // Net terms as placed: the invoice prints them with the due date.
    paymentTerms: paymentTermsDays !== null && paymentDueAt
      ? { kind: "net", days: paymentTermsDays, dueAt: paymentDueAt.toISOString() }
      : null,
    ...orderMoneyAmounts(order),
    refundedAmount: fromMinor(Number(refundedMinor) || 0, order.currencyDecimalPlaces),
    // As on the order page: `amount` is everything saved, `shippingAmount` the part off delivery.
    discounts: discountRows.map((row) => ({
      name: row.title,
      code: row.code,
      kind: row.kind,
      amount: fromMinor(row.amountMinor + row.shippingAmountMinor, order.currencyDecimalPlaces),
      shippingAmount: fromMinor(row.shippingAmountMinor, order.currencyDecimalPlaces),
    })),
    ...(charges.length > 0 ? { charges: charges.map(({ title, amountMinor }) => ({ title, amountMinor })) } : {}),
    // The apps' add-ons as summary rows, from the real lines before any fold: the receipt's rows.
    // (A row folded past `ADD_ON_ROWS_MAX` under the neutral label keeps `folded`: each print words it in its language.)
    // Only the detail lines a document prints (`capAddOnDetails`), so the snapshot stays within its column.
    addOnRows: capAddOnDetails(buyerOrderAddOnTotals(items, order.subtotalAmountMinor ?? 0, null).rows),
    // The buyer's rows: a kit's item split into two lines is one (`foldBuyerOrderLines`).
    items: foldBuyerOrderLines(
      items.map((item) => ({ ...item, returnedQuantity: returnedByItem.get(item.id) ?? 0 })),
      { sum: ["lineSubtotalMinor", "discountAmountMinor", "taxableAmountMinor", "taxAmountMinor", "returnedQuantity"] },
    ).map(({ properties, lineIds: _lineIds, bundle: _bundle, addOns, unitsTotalMinor, buyerText, ...item }) => ({
      ...item,
      ...(buyerText ? { buyerText } : {}),
      // The frozen buyer inputs, labels as the buyer saw them.
      properties: readOrderLineProperties(properties),
      // What the apps charged on the row, exactly: its one place (`buyerLineAddOnText` prints it).
      addOns: addOns.map(({ appId, title, totalMinor, amountMinor, per }) => ({ appId, title, totalMinor, amountMinor, per })),
      price: buyerLineUnitPrice({ ...item, unitsTotalMinor }, order.currencyDecimalPlaces),
    })),
  };
}
