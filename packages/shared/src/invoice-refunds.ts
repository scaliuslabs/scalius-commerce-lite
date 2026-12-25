import { toMinor } from "./money";

interface InvoiceRefundDocument {
  order: {
    /** Absent on invoices issued before an order kept its currency's decimals: two, as every currency had then. */
    currencyDecimalPlaces?: number | null;
    totalAmount: number;
    totalAmountMinor?: number | null;
    refundedAmount?: number;
  };
  refundedSinceIssue?: number;
  returnedNotCharged?: number;
  returnedToRefund?: number;
}

/** Original sale and what came off it since (refunds, items returned unpaid, items whose money still goes back), in the issued currency's minor units. */
export function invoiceRefundSummary({ order, refundedSinceIssue = 0, returnedNotCharged = 0, returnedToRefund = 0 }: InvoiceRefundDocument) {
  const decimalPlaces = order.currencyDecimalPlaces ?? 2;
  const totalMinor = order.totalAmountMinor ?? toMinor(order.totalAmount, decimalPlaces);
  const refundedMinor = toMinor(order.refundedAmount ?? 0, decimalPlaces);
  const refundedSinceIssueMinor = toMinor(refundedSinceIssue, decimalPlaces);
  const returnedNotChargedMinor = toMinor(returnedNotCharged, decimalPlaces);
  const returnedToRefundMinor = toMinor(returnedToRefund, decimalPlaces);
  const totalRefundedMinor = refundedMinor + refundedSinceIssueMinor;
  return {
    decimalPlaces,
    totalMinor,
    refundedMinor,
    refundedSinceIssueMinor,
    returnedNotChargedMinor,
    returnedToRefundMinor,
    /** Whether anything came off the total. */
    reduced: totalRefundedMinor + returnedNotChargedMinor + returnedToRefundMinor > 0,
    netTotalMinor: Math.max(0, totalMinor - totalRefundedMinor - returnedNotChargedMinor - returnedToRefundMinor),
  };
}

/** A cancelled or returned order's invoice asks for nothing more, however much was paid: it never says when or where the rest is due. */
export function invoiceNothingDue(document: { orderClosedAs?: string }): boolean {
  return Boolean(document.orderClosedAs);
}
