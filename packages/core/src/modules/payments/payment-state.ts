import { sql, type SQL } from "drizzle-orm";
import { orderPayments, paymentDisputes, PaymentRecordStatus, PaymentStatus, type PaymentStatusType } from "@scalius/database/schema";
import { disputeOfSetAsideSql, setAsideRowIds, setAsideRowSql } from "./late-mark";

/** Order payment state; every amount is integer minor units of the order currency. */
export interface ComputedOrderPaymentState {
  paidAmountMinor: number;
  balanceDueMinor: number;
  paymentStatus: PaymentStatusType;
}

export interface OrderPaymentState extends ComputedOrderPaymentState {
  /** Everything received was given back. */
  isFullRefund: boolean;
  /**
   * Money banks withdrew in disputes and have not given back
   * (`orders.disputed_minor`): the store's loss. It changes neither what was
   * paid nor what is due; the store holds `paidAmountMinor - disputedMinor`.
   */
  disputedMinor: number;
}

/** One `order_payments` row as the payment state reads it. */
export interface PaymentLedgerRow {
  id: string;
  paymentType: string;
  status: string;
  amountMinor: number;
  /** Of a refund: the part that lets the buyer off nothing (`order_payments.not_forgiven_minor`). */
  notForgivenMinor?: number;
  /** Its late mark (`late-mark.ts`), and a refund row's `sourcePaymentId`. */
  metadata: string | null;
}

/**
 * One dispute (`payment_disputes`) as the payment state reads it: its counted
 * amount (what its payment still held when it was recorded) counts while its
 * funds are withdrawn.
 */
export interface DisputeLedgerRow {
  paymentId: string;
  funds: string;
  countedMinor: number;
}

/**
 * What an order's payment rows say it received and gave back, and what its
 * disputes took. Money given back is recorded two ways, and both count the
 * same: a refund row (`payment_type = 'refund'`, `refunded`), and a gift-card
 * tender whose hold was released by flipping its own row
 * `succeeded -> refunded` (received, then returned). Pending, authorized,
 * failed and cancelled rows hold no money. Money a bank took back in a
 * dispute (`funds = 'withdrawn'`) is `withdrawnMinor`: not given back by the
 * store, and no longer the store's.
 *
 * Money set aside (a payment that came for something the order did not owe,
 * `late-mark.ts`) is none of the three, nor is its refund or a dispute of it:
 * it goes back whatever the order does, and the order owes what it owed.
 *
 * `notForgivenMinor` is the part of the returned money that forgives nothing
 * (`notForgivenOf`): it takes a payment back, and what the order asks for
 * stays asked. The rest of it lets the buyer off that much.
 */
export interface PaymentLedgerTotals {
  receivedMinor: number;
  returnedMinor: number;
  notForgivenMinor: number;
  withdrawnMinor: number;
}

export function paymentLedgerTotals(payments: readonly PaymentLedgerRow[], disputes: readonly DisputeLedgerRow[]): PaymentLedgerTotals {
  let receivedMinor = 0;
  let returnedMinor = 0;
  let notForgivenMinor = 0;
  const aside = setAsideRowIds(payments);
  for (const payment of payments) {
    if (aside.has(payment.id)) continue;
    if (payment.paymentType === "refund") {
      if (payment.status !== PaymentRecordStatus.REFUNDED) continue;
      returnedMinor += payment.amountMinor;
      notForgivenMinor += payment.notForgivenMinor ?? 0;
      continue;
    }
    if (payment.status === PaymentRecordStatus.SUCCEEDED) receivedMinor += payment.amountMinor;
    if (payment.status === PaymentRecordStatus.REFUNDED) {
      receivedMinor += payment.amountMinor;
      returnedMinor += payment.amountMinor;
    }
  }
  let withdrawnMinor = 0;
  for (const dispute of disputes) {
    if (dispute.funds === DISPUTE_FUNDS_WITHDRAWN && !aside.has(dispute.paymentId)) withdrawnMinor += dispute.countedMinor;
  }
  return { receivedMinor, returnedMinor, notForgivenMinor, withdrawnMinor };
}

/** A dispute whose amount the bank has taken from the store (disputes.ts moves `funds`). */
export const DISPUTE_FUNDS_WITHDRAWN = "withdrawn";

/**
 * The same totals as `paymentLedgerTotals`, summed in SQL for one order (its
 * id bound as a value, or the outer order row's id), so a writer reads them
 * with the order row in one statement, under the version its CAS then pins.
 */
export function paymentLedgerTotalsSql(orderId: string | SQL): { [K in keyof PaymentLedgerTotals]: SQL<number> } {
  const sum = (expression: SQL) => sql<number>`(SELECT coalesce(sum(${expression}), 0) FROM ${orderPayments} WHERE ${orderPayments.orderId} = ${orderId} AND NOT ${setAsideRowSql()})`.mapWith(Number);
  return {
    receivedMinor: sum(sql`CASE WHEN ${orderPayments.paymentType} <> 'refund' AND ${orderPayments.status} IN (${PaymentRecordStatus.SUCCEEDED}, ${PaymentRecordStatus.REFUNDED}) THEN ${orderPayments.amountMinor} ELSE 0 END`),
    returnedMinor: sum(sql`CASE WHEN ${orderPayments.status} = ${PaymentRecordStatus.REFUNDED} THEN ${orderPayments.amountMinor} ELSE 0 END`),
    notForgivenMinor: sum(sql`CASE WHEN ${orderPayments.status} = ${PaymentRecordStatus.REFUNDED} THEN ${orderPayments.notForgivenMinor} ELSE 0 END`),
    withdrawnMinor: sql<number>`(SELECT coalesce(sum(CASE WHEN ${paymentDisputes.funds} = ${DISPUTE_FUNDS_WITHDRAWN} THEN ${paymentDisputes.countedMinor} ELSE 0 END), 0)
      FROM ${paymentDisputes} WHERE ${paymentDisputes.orderId} = ${orderId} AND NOT ${disputeOfSetAsideSql()})`.mapWith(Number),
  };
}

/**
 * The WHERE of every write of an order's money: the order's payment rows and
 * disputes, at this point of the write's batch, still sum to the totals its
 * new state was derived from. With it the stored money is always
 * `deriveOrderPaymentState` of the rows that exist when the write commits: a
 * writer whose read went stale (the same payment landed by another apply,
 * another payment, a refund, a dispute) writes nothing, so applying one
 * payment any number of times, at once or not, counts it once.
 */
export function ledgerTotalsCondition(orderId: string, totals: PaymentLedgerTotals): SQL {
  const now = paymentLedgerTotalsSql(orderId);
  return sql`(${now.receivedMinor} = ${totals.receivedMinor} AND ${now.returnedMinor} = ${totals.returnedMinor} AND ${now.notForgivenMinor} = ${totals.notForgivenMinor} AND ${now.withdrawnMinor} = ${totals.withdrawnMinor})`;
}

/** An order with no payment rows and no disputes (one being placed). */
export const NO_PAYMENTS: PaymentLedgerTotals = { receivedMinor: 0, returnedMinor: 0, notForgivenMinor: 0, withdrawnMinor: 0 };

/** The totals once one more payment of `amountMinor` is received. */
export function withReceived(totals: PaymentLedgerTotals, amountMinor: number): PaymentLedgerTotals {
  return {
    receivedMinor: totals.receivedMinor + amountMinor,
    returnedMinor: totals.returnedMinor,
    notForgivenMinor: totals.notForgivenMinor,
    withdrawnMinor: totals.withdrawnMinor,
  };
}

/**
 * The order's `paid_amount_minor`, `balance_due_minor`, `payment_status` and
 * `disputed_minor`, computed from its payment rows and disputes: the one
 * computation every writer uses (a payment landing, cash collected, a
 * recorded payment, a refund settling, a gift-card hold given back, a
 * dispute's funds moving, an edit's new total). Payment status is a
 * projection of the ledger, never a transition.
 *
 * What the buyer still owes is the total less what came in and was not taken
 * back (`receivedMinor - notForgivenMinor`). Any other refund lets the buyer
 * off as much as it gives back, so it never makes a balance: not when it is
 * made, and not when an edit raises the total afterwards.
 *
 * - Everything that counted was given back and forgiven: refunded, nothing
 *   paid, nothing owed. A part-paid invoice stays open all the same: its
 *   refunds let the buyer off what they gave back, never what was not paid yet.
 * - Something is owed: unpaid, or partial once anything is kept.
 * - Nothing is owed: paid, or partially refunded when what is kept no longer
 *   covers the total.
 * - Money a bank withdrew in a dispute is the store's loss, not a balance the
 *   buyer owes: it changes neither paid, due nor status, and is
 *   `disputedMinor` (never more than paid: each dispute counts at most what
 *   its payment still held). Reinstated (a dispute won), it is gone again.
 */
export function deriveOrderPaymentState(input: {
  totalAmountMinor: number;
  /** An invoice (net terms) order: what it was never paid stays owed, whatever goes back. */
  deferred: boolean;
  /** The order's totals (`paymentLedgerTotals` of its rows and disputes, or `paymentLedgerTotalsSql`). */
  ledger: PaymentLedgerTotals;
}): OrderPaymentState {
  const totalAmountMinor = Math.max(0, input.totalAmountMinor);
  const { receivedMinor, returnedMinor, notForgivenMinor, withdrawnMinor } = input.ledger;
  const countedMinor = receivedMinor - notForgivenMinor;
  const forgivenMinor = returnedMinor - notForgivenMinor;
  if (forgivenMinor > 0 && forgivenMinor >= countedMinor && !(input.deferred && countedMinor < totalAmountMinor)) {
    return { isFullRefund: true, paidAmountMinor: 0, balanceDueMinor: 0, paymentStatus: PaymentStatus.REFUNDED, disputedMinor: 0 };
  }
  const paidAmountMinor = Math.max(0, receivedMinor - returnedMinor);
  const balanceDueMinor = Math.max(0, totalAmountMinor - countedMinor);
  const paymentStatus = paidAmountMinor === 0 ? PaymentStatus.UNPAID
    : balanceDueMinor > 0 ? PaymentStatus.PARTIAL
      : forgivenMinor > 0 && paidAmountMinor < totalAmountMinor ? PaymentStatus.PARTIALLY_REFUNDED
        : PaymentStatus.PAID;
  return { isFullRefund: false, paidAmountMinor, balanceDueMinor, paymentStatus, disputedMinor: Math.min(paidAmountMinor, Math.max(0, withdrawnMinor)) };
}

/**
 * What the store still holds of an order's money: what it was paid less what
 * banks withdrew in disputes (never below zero). Cancelling needs it to be
 * nothing; a refund can give back no more.
 */
export function heldMinor(state: { paidAmountMinor: number; disputedMinor: number }): number {
  return Math.max(0, state.paidAmountMinor - state.disputedMinor);
}

/**
 * Whether giving back `amountMinor` closes the order: all the store still
 * holds of its money goes back. A part-paid invoice stays open and keeps
 * owing.
 */
export function refundClosesOrder(
  order: { paidAmountMinor: number; disputedMinor: number; paymentStatus: string; paymentTermsDays: number | null },
  amountMinor: number,
): boolean {
  return amountMinor > 0 && amountMinor >= heldMinor(order)
    && !(order.paymentTermsDays !== null && order.paymentStatus === PaymentStatus.PARTIAL);
}

/**
 * Money the order does not cost: it was paid more than its total asks (an
 * edit lowered it, a payment came twice), less what already went back for
 * that and what a bank gave the buyer. Refunds for returned goods or as
 * goodwill never lower it: they were for something else. Never more than the
 * store still holds.
 */
export function overpaidMinor(totalAmountMinor: number, ledger: PaymentLedgerTotals): number {
  const keptMinor = ledger.receivedMinor - ledger.withdrawnMinor;
  return Math.max(0, Math.min(keptMinor - ledger.notForgivenMinor - totalAmountMinor, keptMinor - ledger.returnedMinor));
}

/**
 * How much of a refund being claimed forgives nothing, decided once and kept
 * with it: all of it while the buyer still owes (part of a deposit or of a
 * part-paid invoice goes back, and is owed again), else the money the order
 * does not cost. A refund that names goods is for them, and one that closes
 * the order ends it: both forgive everything. So does goodwill while the buyer
 * still owes: a gift is never asked back.
 */
export function notForgivenOf(input: {
  amountMinor: number;
  totalAmountMinor: number;
  deferred: boolean;
  ledger: PaymentLedgerTotals;
  closes: boolean;
  namesGoods: boolean;
  goodwill: boolean;
}): number {
  if (input.closes || input.namesGoods) return 0;
  const { balanceDueMinor } = deriveOrderPaymentState(input);
  if (balanceDueMinor > 0) return input.goodwill ? 0 : input.amountMinor;
  return Math.min(input.amountMinor, overpaidMinor(input.totalAmountMinor, input.ledger));
}
