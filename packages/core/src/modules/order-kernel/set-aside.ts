// Money set aside for an order: a payment that came late while the order owed
// something else (`latePayment.counts: "no"` in its row, payments/late-mark.ts
// writes it) and the refunds of it. Never part of what the order was paid,
// owes or gave back, so every sum over an order's payments leaves it out.
import { sql, type SQL } from "drizzle-orm";
import { orderPayments } from "@scalius/database/schema";
import { qualifiedColumn } from "../../utils/qualified-column";

/** The payment whose metadata this is was set aside. */
export const setAsideMarkSql = (metadata: SQL): SQL => sql`coalesce(json_extract(${metadata}, '$.latePayment.counts'), '') = 'no'`;

/**
 * The `order_payments` row of the statement is set aside: a charge marked so,
 * or a refund of one. The row must be named by its table's own name.
 */
export function setAsideRowSql(): SQL {
  return sql`((${qualifiedColumn(orderPayments.paymentType)} <> 'refund' AND ${setAsideMarkSql(qualifiedColumn(orderPayments.metadata))})
    OR (${qualifiedColumn(orderPayments.paymentType)} = 'refund' AND EXISTS (SELECT 1 FROM ${orderPayments} AS aside_source
      WHERE aside_source.id = json_extract(${qualifiedColumn(orderPayments.metadata)}, '$.sourcePaymentId') AND ${setAsideMarkSql(sql`aside_source.metadata`)})))`;
}
