// A refund that did not go back is money to return only as far as nothing took
// its place since (`triedRefundSql`, orders/admin/refund-kept.ts). What does
// writes it on the refund's own parts, in its batch: no clock says which of
// two came first within a second.
import type { Database } from "@scalius/database/client";
import { orderPayments, refundAttempts } from "@scalius/database/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import { qualifiedColumn } from "../../utils/qualified-column";

/** The parts of a refund that ended without their money. */
export const REFUND_NOT_SENT_STATUSES = ["failed", "cancelled"] as const;

/** Another refund, or "Keep the rest": whatever did not go back until now was decided anew. */
export function replaceTriedRefunds(db: Database, orderId: string) {
  return db.update(refundAttempts).set({ replacedMinor: sql`${refundAttempts.amountMinor}` })
    .where(and(eq(refundAttempts.orderId, orderId), inArray(refundAttempts.status, [...REFUND_NOT_SENT_STATUSES])));
}

/**
 * An edit that moves the order's money. What did not go back until now it
 * decides anew. Of a refund on its way or made, what the order did not cost
 * then is asked of the new total from here on, should the refund fail or be
 * turned back after all; only what let the buyer off is its own still.
 */
export function replaceRefundsByEdit(db: Database, orderId: string) {
  return db.update(refundAttempts).set({
    replacedMinor: sql`CASE WHEN ${inArray(refundAttempts.status, [...REFUND_NOT_SENT_STATUSES])} THEN ${refundAttempts.amountMinor}
      ELSE (SELECT ${qualifiedColumn(orderPayments.notForgivenMinor)} FROM ${orderPayments} WHERE ${qualifiedColumn(orderPayments.id)} = ${qualifiedColumn(refundAttempts.refundPaymentId)}) END`,
  }).where(eq(refundAttempts.orderId, orderId));
}
