import { sql, type SQL } from "drizzle-orm";
import { orderPayments, orders, paymentDisputes, PaymentRecordStatus, PaymentStatus, type PaymentStatusType } from "@scalius/database/schema";
import { qualifiedColumn } from "../../utils/qualified-column";
import { unsettledGoodsMinorSql } from "../order-kernel";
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
  /** Goods that came back and no refund paid for: the buyer owes that much less (order-kernel/return-owed.ts). */
  unsettledGoodsMinor: number;
}

/** `unsettledGoodsMinor` is read beside the rows (`unsettledGoodsMinorSql`): it takes more than they say. */
export function paymentLedgerTotals(payments: readonly PaymentLedgerRow[], disputes: readonly DisputeLedgerRow[], unsettledGoodsMinor: number): PaymentLedgerTotals {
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
  return { receivedMinor, returnedMinor, notForgivenMinor, withdrawnMinor, unsettledGoodsMinor };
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
    // Correlated to its own row of the order when only the id is known.
    unsettledGoodsMinor: typeof orderId === "string"
      ? sql<number>`(SELECT ${unsettledGoodsMinorSql()} FROM ${orders} WHERE ${qualifiedColumn(orders.id)} = ${orderId})`.mapWith(Number)
      : unsettledGoodsMinorSql(),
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
  return sql`(${now.receivedMinor} = ${totals.receivedMinor} AND ${now.returnedMinor} = ${totals.returnedMinor} AND ${now.notForgivenMinor} = ${totals.notForgivenMinor} AND ${now.withdrawnMinor} = ${totals.withdrawnMinor}
    AND ${now.unsettledGoodsMinor} = ${totals.unsettledGoodsMinor})`;
}

/** An order with no payment rows and no disputes (one being placed). */
export const NO_PAYMENTS: PaymentLedgerTotals = { receivedMinor: 0, returnedMinor: 0, notForgivenMinor: 0, withdrawnMinor: 0, unsettledGoodsMinor: 0 };

/** The totals once one more payment of `amountMinor` is received. */
export function withReceived(totals: PaymentLedgerTotals, amountMinor: number): PaymentLedgerTotals {
  return {
    receivedMinor: totals.receivedMinor + amountMinor,
    returnedMinor: totals.returnedMinor,
    notForgivenMinor: totals.notForgivenMinor,
    withdrawnMinor: totals.withdrawnMinor,
    unsettledGoodsMinor: totals.unsettledGoodsMinor,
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
 * What the order costs the buyer is its total less the goods that came back
 * and no refund paid for (`unsettledGoodsMinor`). What he still owes is that
 * less what came in and was not taken back (`receivedMinor - notForgivenMinor`). Any other refund lets the buyer
 * off as much as it gives back, so it never makes a balance: not when it is
 * made, and not when an edit raises the total afterwards.
 *
 * - All the money went back: the order is over, refunded, nothing owed. Only
 *   what really went back counts, so a refund of which one part failed ends
 *   nothing. A part-paid invoice is never over this way: what was not paid
 *   yet stays owed.
 * - It costs nothing and nothing came in: paid, as a free order is placed.
 * - Something is owed: unpaid, or partial once anything is kept.
 * - Nothing is owed: paid, or partially refunded once a refund let the buyer
 *   off and what is kept no longer covers the total.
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
  const { receivedMinor, returnedMinor, notForgivenMinor, withdrawnMinor, unsettledGoodsMinor } = input.ledger;
  const costMinor = Math.max(0, input.totalAmountMinor - unsettledGoodsMinor);
  const countedMinor = receivedMinor - notForgivenMinor;
  const paidAmountMinor = Math.max(0, receivedMinor - returnedMinor);
  if (returnedMinor > 0 && paidAmountMinor === 0 && !(input.deferred && countedMinor < costMinor)) {
    return { isFullRefund: true, paidAmountMinor: 0, balanceDueMinor: 0, paymentStatus: PaymentStatus.REFUNDED, disputedMinor: 0 };
  }
  const balanceDueMinor = Math.max(0, costMinor - countedMinor);
  const paymentStatus = paidAmountMinor === 0 ? input.totalAmountMinor === 0 ? PaymentStatus.PAID : PaymentStatus.UNPAID
    : balanceDueMinor > 0 ? PaymentStatus.PARTIAL
      : returnedMinor > notForgivenMinor && paidAmountMinor < input.totalAmountMinor ? PaymentStatus.PARTIALLY_REFUNDED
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
 * How much of a refund being claimed forgives nothing, decided once and kept
 * with it, as if the order goes on (one that gives everything back ends it by
 * itself, `deriveOrderPaymentState`).
 *
 * A refund is for the goods it names; one that names none is for the goods
 * that came back and are not paid for yet (`owedForGoodsMinor`). What it gives
 * beyond them first returns what the order does not cost (`beyondMinor`). While
 * the buyer still owes, one that names nothing gives back part of a deposit or
 * of a part-paid invoice, which is owed again. Neither lets the buyer off, the
 * rest does. Goodwill is for no goods, and is never asked back.
 */
export function notForgivenOf(input: {
  amountMinor: number;
  balanceDueMinor: number;
  /** What the store owes for returned goods, and was paid beyond the total, before this refund (order-kernel/return-owed.ts). */
  owedForGoodsMinor: number;
  beyondMinor: number;
  /** What the units it names are worth; null when it names none. */
  namedValueMinor: number | null;
  goodwill: boolean;
}): number {
  const { amountMinor, namedValueMinor, goodwill } = input;
  const restMinor = Math.max(0, amountMinor - (goodwill ? 0 : namedValueMinor ?? input.owedForGoodsMinor));
  if (input.balanceDueMinor > 0) return goodwill || namedValueMinor !== null ? 0 : restMinor;
  return Math.min(restMinor, input.beyondMinor);
}
