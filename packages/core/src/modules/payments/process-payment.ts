// src/modules/payments/process-payment.ts
// Applies provider-authenticated payment events to orders, for every gateway.

import { gatewayPaymentKind } from "@scalius/shared/order-payment-methods";
import { and, desc, eq, inArray, isNull, ne, notInArray, sql, type SQL } from "drizzle-orm";
import {
  notificationOutbox,
  orders,
  orderPayments,
  paymentPlans,
  paymentSessionAttempts,
  PaymentStatus,
  OrderStatus,
  PaymentRecordStatus,
  PaymentPlanStatus,
} from "@scalius/database/schema";
import {
  buildBatchGuard,
  isBatchGuardError,
  isDatabaseError,
  CONSTRAINT_KINDS,
  type Database,
} from "@scalius/database/client";
import type { BatchItem } from "drizzle-orm/batch";
import {
  isInventoryReservationConflictError,
  isStockReservableStatus,
  ORDER_RERESERVE_CONFLICT,
  prepareOrderReReservation,
} from "../inventory";
import type { PaymentType, ProcessPaymentParams } from "./types";
import { buildPaymentReviewHoldInsert, PAYMENT_REVIEW_METADATA_KEY } from "./payment-review";
import { buildSettlePendingCommands, convergePaymentCommandsAfterFact, type CommandFailure } from "./command-attempts";

/** A payment row's metadata: the caller's facts, plus the provider's review when it flagged the payment. */
function paymentMetadataJson(params: Pick<ProcessPaymentParams, "metadata" | "review">): string | null {
  const metadata = params.review ? { ...(params.metadata ?? {}), [PAYMENT_REVIEW_METADATA_KEY]: params.review } : params.metadata;
  return metadata ? JSON.stringify(metadata) : null;
}
import { buildSavedPaymentMethodUpsert, readSavedPaymentMethodOwner } from "./saved-payment-methods";
import {
  assertNoActiveShipmentClaim,
  checkoutPlacedLine,
  hasActiveShipmentClaim,
  keepPlacedLine,
  noActiveShipmentClaimCondition,
  SHIPMENT_CLAIM_CONFLICT_MESSAGE,
  ShipmentClaimConflictError,
  validateTransition,
  shipmentClaimShipmentStatusSql,
  paymentMove,
  unsettledGoodsMinorSql,
  writeOrderRow,
  writeOrderRows,
  planAfterDepositSql,
} from "../order-kernel";
import { chargeKind, PAYMENT_MACHINE } from "@scalius/shared/payment-record-state";
import { buildPaidOrderMetaPurchaseInsert, isOrderEligibleForMetaPurchase } from "../../integrations/meta/purchase-outbox";
import {
  countsLateMoney,
  getUnpayableOrderReason,
  PAYMENT_BLOCKED_ORDER_STATUSES,
  PAYMENT_BLOCKED_PAYMENT_STATUSES,
} from "./payable-order";
import { heldPaymentIdSql, latePaymentEventStatement, letHoldGoStatements } from "./held-payment";
import { latePaymentOf, setAsideRowSql, withLateMark } from "./late-mark";
import { deriveOrderPaymentState, ledgerTotalsCondition, paymentLedgerTotalsSql, withReceived } from "./payment-state";
import { requestSessionCancelStatement, sessionNamedBy, sessionTransition } from "./session-lifecycle";
import { paymentSettlement, presentedSettlement } from "@scalius/shared/money-chain";
import { assertOrderPaymentCurrency, resolveOrderCurrencySnapshot } from "./order-currency";
import {
  buildOrderCreatedNotificationDedupeKey,
  buildOrderNotificationOutboxInsertOnce,
  buildOrderPaymentReceivedNotificationDedupeKey,
  orderCreatedNotificationOutboxId,
  orderPaymentReceivedNotificationOutboxId,
} from "../notifications";
import { fromMinor } from "@scalius/shared/money";

const PAYMENT_CONFIRMATION_MAX_CAS_ATTEMPTS = 3;
const PAYMENT_FAILURE_SHIPMENT_CLAIM_GUARD = "PAYMENT_FAILURE_SHIPMENT_CLAIM";
type SQLiteBatchItem = BatchItem<"sqlite">;


function isPaymentType(value: unknown): value is PaymentType {
  return value === "full" || value === "deposit" || value === "balance";
}

/**
 * The customer message a landed payment announces: the order itself when the
 * payment places it, otherwise the payment and what is left to pay. Its id is
 * fixed by the order or the payment, so a retried event sends the same row
 * without reading it back.
 */
function landedPaymentNotification(orderId: string, paymentId: string, placed: boolean) {
  return placed
    ? {
      id: orderCreatedNotificationOutboxId(orderId),
      dedupeKey: buildOrderCreatedNotificationDedupeKey(orderId),
      notificationType: "order_created" as const,
    }
    : {
      id: orderPaymentReceivedNotificationOutboxId(paymentId),
      dedupeKey: buildOrderPaymentReceivedNotificationDedupeKey(paymentId),
      notificationType: "payment_balance_paid" as const,
    };
}

/** The message a landed payment's batch wrote, for a replay to send: null once it was swept. */
async function landedPaymentMessage(db: Database, orderId: string, paymentId: string): Promise<{ notificationOutboxId?: string }> {
  const received = landedPaymentNotification(orderId, paymentId, false).id;
  const wrote = await db.select({ id: notificationOutbox.id }).from(notificationOutbox).where(eq(notificationOutbox.id, received)).get();
  return { notificationOutboxId: wrote?.id ?? orderCreatedNotificationOutboxId(orderId) };
}

function inferFailedPaymentType(input: {
  existingPaymentType?: unknown;
  paidAmountMinor: number;
  paymentStatus: string;
  paymentPlanStatus?: string | null;
}): PaymentType {
  if (isPaymentType(input.existingPaymentType)) return input.existingPaymentType;
  if (
    input.paidAmountMinor > 0 ||
    input.paymentStatus === PaymentStatus.PARTIAL ||
    input.paymentPlanStatus === PaymentPlanStatus.DEPOSIT_PAID ||
    input.paymentPlanStatus === PaymentPlanStatus.COMPLETED
  ) {
    return "balance";
  }
  if (input.paymentPlanStatus === PaymentPlanStatus.PENDING) return "deposit";
  return "full";
}

/** The row states a confirmed payment may promote to `succeeded` (the payment machine's `confirmed` move). */
const PROMOTABLE_PAYMENT_STATUSES = PAYMENT_MACHINE.moves.confirmed.from;

export interface PayableOrderMoney {
  id: string;
  totalAmountMinor: number;
  paidAmountMinor: number;
  balanceDueMinor: number;
  paymentStatus: string;
}

function validateFullPaymentState(
  order: PayableOrderMoney,
  incomingAmountMinor: number,
): string | null {
  if (order.paidAmountMinor > 0 || order.paymentStatus === PaymentStatus.PARTIAL) {
    return "Order has an outstanding balance; use a balance payment";
  }
  if (incomingAmountMinor !== order.balanceDueMinor) {
    return "Full payment amount must match what the order owes";
  }
  return null;
}

async function validateDepositPaymentState(
  db: Database,
  order: PayableOrderMoney,
  incomingAmountMinor: number,
): Promise<string | null> {
  if (order.paidAmountMinor > 0 || order.paymentStatus === PaymentStatus.PARTIAL) {
    return "Order already has a partial payment; use a balance payment";
  }

  const plan = await db
    .select({
      status: paymentPlans.status,
      depositAmountMinor: paymentPlans.depositAmountMinor,
      balanceDueMinor: paymentPlans.balanceDueMinor,
    })
    .from(paymentPlans)
    .where(eq(paymentPlans.orderId, order.id))
    .get();

  if (!plan) {
    return "Partial payment plan is missing for this deposit";
  }
  if (plan.status === PaymentPlanStatus.CANCELLED) {
    return "Partial payment plan is cancelled";
  }
  if (plan.status === PaymentPlanStatus.DEPOSIT_PAID || plan.status === PaymentPlanStatus.COMPLETED) {
    return "Deposit payment has already been confirmed";
  }
  if (plan.status !== PaymentPlanStatus.PENDING) {
    return "Deposit payment plan is not ready";
  }
  if (incomingAmountMinor !== plan.depositAmountMinor) {
    return "Deposit payment amount must match the pending payment plan";
  }
  if (plan.balanceDueMinor !== Math.max(0, order.totalAmountMinor - incomingAmountMinor)) {
    return "Deposit payment plan balance does not match the order total";
  }

  return null;
}

/** A balance is what the order owes now, whatever paid the first part, and whatever its plan's rest was when it was made. */
async function validateBalancePaymentState(
  db: Database,
  order: PayableOrderMoney,
  incomingAmountMinor: number,
): Promise<string | null> {
  if (order.paymentStatus !== PaymentStatus.PARTIAL || order.paidAmountMinor <= 0) {
    return "No partial payment has been recorded for this order";
  }
  const plan = await db.select({ status: paymentPlans.status }).from(paymentPlans).where(eq(paymentPlans.orderId, order.id)).get();
  if (plan?.status === PaymentPlanStatus.PENDING) return "Deposit payment must be confirmed before balance payment";
  if (plan?.status === PaymentPlanStatus.CANCELLED || order.balanceDueMinor <= 0) return "No balance due";
  return incomingAmountMinor === order.balanceDueMinor ? null : "Balance payment amount must match the outstanding balance";
}

export async function validateIncomingPaymentState(
  db: Database,
  order: PayableOrderMoney,
  paymentType: string,
  incomingAmountMinor: number,
): Promise<string | null> {
  if (paymentType === "full") {
    return validateFullPaymentState(order, incomingAmountMinor);
  }
  if (paymentType === "deposit") {
    return validateDepositPaymentState(db, order, incomingAmountMinor);
  }
  if (paymentType === "balance") {
    return validateBalancePaymentState(db, order, incomingAmountMinor);
  }
  return "Unsupported payment type";
}

export async function inferPaymentType(
  db: Database,
  order: PayableOrderMoney,
  amountMinor: number,
): Promise<PaymentType | null> {
  const plan = await db
    .select({ depositAmountMinor: paymentPlans.depositAmountMinor })
    .from(paymentPlans)
    .where(and(eq(paymentPlans.orderId, order.id), eq(paymentPlans.status, PaymentPlanStatus.PENDING)))
    .get();
  if (plan && amountMinor === plan.depositAmountMinor) return "deposit";
  if (order.balanceDueMinor <= 0 || amountMinor !== order.balanceDueMinor) return null;
  return order.paidAmountMinor > 0 ? "balance" : "full";
}

/**
 * What a payment pays on the order as read, or why it may not. One asked for
 * while the order owed more pays it all the same while anything is due: its
 * own hold, whatever the provider captured of it, or a payment (or hold) of at
 * most what was due before goods came back. What is beyond the cost is then
 * money to return; the buyer is never sent all of it back and asked again.
 */
async function paymentTerms(
  db: Database,
  order: PayableOrderMoney & { unsettledGoodsMinor: number; heldPaymentId?: string | null },
  input: { paymentType?: PaymentType; amountMinor: number; paymentId: string | undefined; label: string },
): Promise<{ paymentType: PaymentType; refusal: null } | { paymentType: null; refusal: string }> {
  const { amountMinor, paymentId } = input;
  const paymentType = input.paymentType ?? await inferPaymentType(db, order, amountMinor);
  const refusal = paymentType
    ? await validateIncomingPaymentState(db, order, paymentType, amountMinor)
    : `${input.label} amount does not match any payable amount on the order`;
  if (paymentType && !refusal) return { paymentType, refusal: null };
  const due = order.balanceDueMinor;
  const askedBefore = due > 0 && ((paymentId !== undefined && order.heldPaymentId === paymentId)
    || (amountMinor > due && amountMinor <= due + order.unsettledGoodsMinor));
  return askedBefore ? { paymentType: order.paidAmountMinor > 0 ? "balance" : "full", refusal: null } : { paymentType: null, refusal: refusal! };
}

/**
 * Whose payment may land on an order, as an order CAS condition: its own
 * gateway's, or any provider the store opened a payment with for it (a
 * session or an off-session command, both `payment_session_attempts` rows,
 * written before the provider is called). So a cash order, an invoice or a
 * failed checkout is paid by whichever method the buyer was offered, and
 * switches to it in the batch that lands the money: until then it stays as it
 * was. A provider's event alone never moves an order to the provider that
 * sent it: the order an event names is the app's word.
 */
function providerMayPayOrderCondition(orderId: string, provider: string): SQL {
  return sql`(${orders.paymentMethod} = ${provider} OR EXISTS (
    SELECT 1 FROM ${paymentSessionAttempts}
    WHERE ${paymentSessionAttempts.orderId} = ${orderId}
      AND ${paymentSessionAttempts.gateway} = ${provider}
  ))`;
}

/** Why a provider's payment may not land on the order as read, or null. The order CAS re-proves it. */
async function providerPaymentRefusal(
  db: Database,
  order: { id: string; paymentMethod: string },
  provider: string,
  label: string,
): Promise<string | null> {
  return await storeOpenedPaymentWith(db, order, provider)
    ? null
    : `${label} ${provider} payment names no payment this store opened with that provider for the order`;
}

/** The order is the provider's, or the store opened a payment with that provider for it. */
async function storeOpenedPaymentWith(db: Database, order: { id: string; paymentMethod: string }, provider: string): Promise<boolean> {
  if (order.paymentMethod === provider) return true;
  return Boolean(await db.select({ id: paymentSessionAttempts.id }).from(paymentSessionAttempts)
    .where(and(eq(paymentSessionAttempts.orderId, order.id), eq(paymentSessionAttempts.gateway, provider)))
    .limit(1).get());
}

/**
 * The payment row already `succeeded` (another apply of the same provider
 * payment landed it): what the caller answers, never a second credit.
 */
async function landedPaymentReplay(db: Database, orderId: string, paymentId: string | undefined) {
  if (!paymentId) return null;
  const row = await db.select({ status: orderPayments.status, paymentType: orderPayments.paymentType, metadata: orderPayments.metadata })
    .from(orderPayments).where(eq(orderPayments.id, paymentId)).get();
  if (row?.status !== PaymentRecordStatus.SUCCEEDED) return null;
  const late = latePaymentOf(row.metadata);
  if (late) return { success: true, alreadyProcessed: true, latePayment: { paymentId, reason: late.reason } };
  return {
    success: true,
    alreadyProcessed: true,
    ...await landedPaymentMessage(db, orderId, paymentId),
  };
}

/**
 * The first statement of every batch that lands money or an authorization:
 * the order (and the payment row) are still what this attempt read. Nothing
 * after it needs a condition of its own, and an order seen "one version on,
 * paid this much" afterwards would prove nothing: another payment of the same
 * amount leaves it exactly so.
 */
const PAYMENT_LANDING_GUARD = "payment_landing_conflict";
const orderStillIs = (db: Database, claim: SQL | undefined) =>
  buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${claim})`, PAYMENT_LANDING_GUARD);

/** The payment row can still be promoted to `succeeded`: no other apply of it landed. */
const paymentPromotable = (orderId: string, paymentId: string) => sql`EXISTS (
  SELECT 1 FROM ${orderPayments}
  WHERE ${orderPayments.id} = ${paymentId}
    AND ${orderPayments.orderId} = ${orderId}
    AND ${orderPayments.status} IN (${sql.join(PROMOTABLE_PAYMENT_STATUSES.map((status) => sql`${status}`), sql`, `)})
)`;

/** The method the provider kept with this payment, for the batch that records it: money that comes too late keeps one all the same, and only a card the store knows can be removed. */
async function keptMethodStatements(db: Database, params: Pick<ProcessPaymentParams, "orderId" | "provider" | "savedPaymentMethod">): Promise<SQLiteBatchItem[]> {
  return params.savedPaymentMethod ? [buildSavedPaymentMethodUpsert(db, {
    orderId: params.orderId,
    providerId: params.provider,
    method: params.savedPaymentMethod,
    owner: await readSavedPaymentMethodOwner(db, params.orderId),
  })] : [];
}

/**
 * Money a provider took that the order cannot take: the payment row becomes
 * `succeeded` (money is a fact), marked late and to be returned, in one batch
 * under the order's version. An order that still owes is not paid by it: the
 * money is set aside and the order's own stays as it was. A closed or paid
 * order counts it as received until it goes back. Nothing else moves: no
 * status, no stock, no message, no plan. The caller refunds it
 * (late-payment.ts); until a refund has it, Money to return lists the order.
 */
async function landLatePayment(
  db: Database,
  params: ProcessPaymentParams,
  input: {
    paymentId: string | undefined;
    currency: string;
    settlement: ReturnType<typeof paymentSettlement>;
    reason: string;
  },
): Promise<{ success: boolean; error?: string; retryable?: boolean; alreadyProcessed?: boolean; notificationOutboxId?: string; latePayment?: { paymentId: string; reason: string } }> {
  let paymentId = input.paymentId;
  if (!paymentId) {
    paymentId = crypto.randomUUID();
    try {
      await writeOrderRow(db, params.orderId, db.insert(orderPayments).values({
        id: paymentId,
        orderId: params.orderId,
        amountMinor: params.amountMinor,
        currency: input.currency,
        ...input.settlement,
        paymentMethod: params.provider,
        paymentType: chargeKind(params.paymentType ?? "full"),
        status: PaymentRecordStatus.PENDING,
        providerRef: params.providerRef,
        providerSecondaryRef: params.secondaryRef ?? null,
        metadata: paymentMetadataJson(params),
        createdAt: sql`unixepoch()`,
        updatedAt: sql`unixepoch()`,
      }));
    } catch (error: unknown) {
      if (!isDatabaseError(error, CONSTRAINT_KINDS)) throw error;
      return { success: false, error: "Payment is already being processed. Please retry shortly." };
    }
  }
  for (let attempt = 0; attempt < PAYMENT_CONFIRMATION_MAX_CAS_ATTEMPTS; attempt += 1) {
    // Another apply of this same payment may have landed it: it is counted once.
    const landedBefore = await landedPaymentReplay(db, params.orderId, paymentId);
    if (landedBefore) return landedBefore;
    const order = await db.select({
      version: orders.version,
      status: orders.status,
      paymentStatus: orders.paymentStatus,
      totalAmountMinor: orders.totalAmountMinor,
      paymentTermsDays: orders.paymentTermsDays,
      currencyDecimalPlaces: orders.currencyDecimalPlaces,
      ...paymentLedgerTotalsSql(params.orderId),
    }).from(orders).where(eq(orders.id, params.orderId)).get();
    if (!order) return { success: false, error: `Order ${params.orderId} not found` };
    const setAside = !countsLateMoney(order);
    const next = deriveOrderPaymentState({
      totalAmountMinor: order.totalAmountMinor,
      deferred: order.paymentTermsDays !== null,
      ledger: withReceived(order, params.amountMinor),
    });
    // The rows the new state counts: as read, this payment not among them yet.
    const claim = and(
      eq(orders.id, params.orderId),
      eq(orders.version, order.version),
      ledgerTotalsCondition(params.orderId, order),
      paymentPromotable(params.orderId, paymentId),
    );
    // Staff see it on the order: the money came late and goes back automatically.
    const { statement: line } = await latePaymentEventStatement(db, {
      orderId: params.orderId,
      paymentId,
      refund: "automatic",
      data: { amount: fromMinor(params.amountMinor, order.currencyDecimalPlaces), provider: params.provider },
    });
    try {
      await writeOrderRows(db, params.orderId, [
        orderStillIs(db, claim),
        db.update(orders).set({
          ...(setAside ? {} : { paidAmountMinor: next.paidAmountMinor, balanceDueMinor: next.balanceDueMinor, paymentStatus: next.paymentStatus }),
          version: order.version + 1,
          updatedAt: sql`unixepoch()`,
        }).where(eq(orders.id, params.orderId)),
        paymentMove(db, "confirmed", eq(orderPayments.id, paymentId), {
          amountMinor: params.amountMinor,
          currency: input.currency,
          ...input.settlement,
          providerSecondaryRef: sql`coalesce(${params.secondaryRef ?? null}, ${orderPayments.providerSecondaryRef})`,
          metadata: withLateMark(paymentMetadataJson(params), { reason: input.reason, ...(setAside ? { counts: "no" as const } : {}), refund: "retry", sending: true }),
        }),
        line,
        ...await keptMethodStatements(db, params),
        // The session this payment names is paid (it holds nothing any more).
        sessionTransition(db, "provider_confirmed", sessionNamedBy({
          orderId: params.orderId, provider: params.provider, providerRef: params.providerRef, correlationId: params.correlationId,
        })),
      ]);
    } catch (error: unknown) {
      if (isBatchGuardError(error, PAYMENT_LANDING_GUARD)) continue;
      throw error;
    }
    return { success: true, latePayment: { paymentId, reason: input.reason } };
  }
  return { success: false, error: "The order changed while a late payment was being recorded. Please retry." };
}

/**
 * The settlement of a payment counted already, reported with its fee by a
 * later event: a first report only, so a replay, or a second event at the same
 * moment, writes nothing. What the order was paid and owes stays; it reads as
 * changed, for what it earned did. The order comes first: it asks for the
 * payment's fee before the payment's own write fills it.
 */
async function recordLateFee(db: Database, orderId: string, paymentId: string, settlement: ReturnType<typeof paymentSettlement>): Promise<void> {
  const { settlementProvenance, settlementCurrency, settlementAmountMinor, settlementRate, exchangeAdjustmentMinor, settlementFeeMinor } = settlement;
  const unsaid = and(eq(orderPayments.id, paymentId), isNull(orderPayments.settlementFeeMinor));
  await writeOrderRows(db, orderId, [
    db.update(orders).set({ updatedAt: sql`unixepoch()` }).where(and(eq(orders.id, orderId), sql`EXISTS (SELECT 1 FROM ${orderPayments} WHERE ${unsaid})`)),
    db.update(orderPayments).set({
      settlementProvenance, settlementCurrency, settlementAmountMinor, settlementRate, exchangeAdjustmentMinor, settlementFeeMinor, updatedAt: sql`unixepoch()`,
    }).where(unsaid),
  ]);
}

/**
 * Apply one provider-confirmed payment to its order.
 *
 * 1. Claims (or resumes) the order_payments row keyed by UNIQUE(provider, provider_ref)
 * 2. Updates order.paidAmountMinor, order.paymentStatus, order.balanceDueMinor with a version CAS
 * 3. Updates paymentPlans if applicable
 *
 * Idempotent: a provider reference is credited at most once. `retryable: false`
 * failures need manual reconciliation; other failures should be retried.
 * The batch that records the payment also closes the pending off-session
 * commands it settles (a charge, capture or void of this reference:
 * command-attempts.ts).
 */
export async function processPaymentConfirmed(
  db: Database,
  params: ProcessPaymentParams
): Promise<{
  success: boolean;
  error?: string;
  retryable?: boolean;
  alreadyProcessed?: boolean;
  paymentType?: PaymentType;
  /** The payment was recorded, but the order's released stock could not be reserved again: staff must resolve it. */
  inventoryShortfall?: true;
  /**
   * Refused only because a shipment claim locks the order (a booking in
   * flight, or a dead one the sweep or staff resolve): retry once the claim
   * is gone; the attempt should not count.
   */
  shipmentClaim?: true;
  /**
   * The customer message the payment's batch wrote (a replay names it too):
   * send it by id after every attempt; the sender skips a row already sent.
   */
  notificationOutboxId?: string;
  /**
   * The order cannot take the money (it is closed or already paid, or owes
   * another amount): it was recorded on the order all the same, and must be
   * refunded (`refundLatePayment`). A replay names it again until the refund
   * exists.
   */
  latePayment?: { paymentId: string; reason: string };
}> {
  try {
    const shipmentClaim = await db
      .select({
        id: orders.id,
        shipmentClaimId: orders.shipmentClaimId,
        shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
        // The claim's own attempt row: an expired claim with none (or a failed one) does not lock.
        shipmentClaimShipmentStatus: shipmentClaimShipmentStatusSql(),
        currencyCode: orders.currencyCode,
        currencyDecimalPlaces: orders.currencyDecimalPlaces,
        shopCurrency: orders.shopCurrency,
        fxRate: orders.fxRate,
      })
      .from(orders)
      .where(eq(orders.id, params.orderId))
      .get();
    if (!shipmentClaim) {
      return { success: false, error: `Order ${params.orderId} not found` };
    }
    if (hasActiveShipmentClaim(shipmentClaim)) {
      return { success: false, error: SHIPMENT_CLAIM_CONFLICT_MESSAGE, shipmentClaim: true };
    }
    const currency = resolveOrderCurrencySnapshot(shipmentClaim);
    try {
      assertOrderPaymentCurrency(params.currency, currency, `${params.provider} provider payment`);
    } catch (error) {
      return { success: false, retryable: false, error: error instanceof Error ? error.message : String(error) };
    }
    const incomingAmountMinor = params.amountMinor;
    if (!Number.isSafeInteger(incomingAmountMinor) || incomingAmountMinor < 0) {
      return { success: false, retryable: false, error: "Provider payment amount is invalid" };
    }
    // The provider's reference is the payment's one identity (UNIQUE(provider, provider_ref)): a
    // settlement without one could be recorded once per delivery, so it records nothing.
    if (typeof params.providerRef !== "string" || params.providerRef.trim() === "") {
      return { success: false, retryable: false, error: "Confirmed payment names no provider reference" };
    }

    // ── 0. Claim or resume the provider payment record ──
    // UNIQUE(provider, provider_ref) is the primary idempotency guarantee. We
    // store a pending local claim first, then mark it succeeded only after the
    // order amount update wins its optimistic-lock check.
    let paymentId: string | undefined;
    const existing = await db
      .select({
        id: orderPayments.id,
        orderId: orderPayments.orderId,
        amountMinor: orderPayments.amountMinor,
        status: orderPayments.status,
        currency: orderPayments.currency,
        paymentType: orderPayments.paymentType,
        metadata: orderPayments.metadata,
        settlementFeeMinor: orderPayments.settlementFeeMinor,
      })
      .from(orderPayments)
      .where(and(
        eq(orderPayments.paymentMethod, params.provider),
        eq(orderPayments.providerRef, params.providerRef),
      ))
      .get();
    if (existing) {
      if (existing.orderId !== params.orderId) {
        return { success: false, retryable: false, error: "Provider payment reference already belongs to another order" };
      }
      assertOrderPaymentCurrency(existing.currency, currency, "Existing provider payment");
      // The payment machine takes no confirmation of a charge the store
      // already ended (a cancelled or given-back one), but money arrived: it
      // goes to staff (the event's manual reconciliation shows on the order),
      // never silently.
      if (!PAYMENT_MACHINE.moves.confirmed.from.some((from) => from === existing.status) && existing.status !== PaymentRecordStatus.SUCCEEDED) {
        return {
          success: false,
          retryable: false,
          error: `The provider confirmed a payment the store had already recorded as ${existing.status}. Check it with the provider, and refund the money if it was taken.`,
        };
      }
      if (existing.status === PaymentRecordStatus.SUCCEEDED) {
        // Counted already, for another amount: no retry changes what either event says, so staff ask the provider.
        // A row not counted yet takes the amount the provider confirms now.
        if (existing.amountMinor !== incomingAmountMinor) {
          return { success: false, retryable: false, error: "Existing provider payment amount does not match the confirmed amount" };
        }
        // Many providers know their fee only after the capture: a later event of the same payment brings it, once.
        if (existing.settlementFeeMinor === null) {
          const settlement = paymentSettlement({ amountMinor: incomingAmountMinor, currency: currency.code, settlement: params.settlement, order: shipmentClaim });
          if (settlement.settlementFeeMinor !== null) await recordLateFee(db, params.orderId, existing.id, settlement);
        }
        const late = latePaymentOf(existing.metadata);
        // Money that came late: an earlier attempt recorded it; its refund is the caller's to (re)start.
        if (late) return { success: true, alreadyProcessed: true, latePayment: { paymentId: existing.id, reason: late.reason } };
        // An earlier attempt landed it, and its batch wrote the message: this one sends it.
        return {
          success: true,
          alreadyProcessed: true,
          ...await landedPaymentMessage(db, params.orderId, existing.id),
        };
      }
      paymentId = existing.id;
    }
    const initialOrder = await db
      .select({
        id: orders.id,
        totalAmountMinor: orders.totalAmountMinor,
        paidAmountMinor: orders.paidAmountMinor,
        balanceDueMinor: orders.balanceDueMinor,
        paymentMethod: orders.paymentMethod,
        paymentStatus: orders.paymentStatus,
        status: orders.status,
        inventoryPool: orders.inventoryPool,
        inventoryAction: orders.inventoryAction,
        version: orders.version,
        deletedAt: orders.deletedAt,
        currencyCode: orders.currencyCode,
        currencyDecimalPlaces: orders.currencyDecimalPlaces,
        shopCurrency: orders.shopCurrency,
        fxRate: orders.fxRate,
        paymentTermsDays: orders.paymentTermsDays,
        // The payment ledger, read with the row its CAS pins.
        ...paymentLedgerTotalsSql(params.orderId),
        heldPaymentId: heldPaymentIdSql(params.orderId),
      })
      .from(orders)
      .where(eq(orders.id, params.orderId))
      .get();

    if (!initialOrder) {
      return { success: false, error: `Order ${params.orderId} not found` };
    }

    const refusedByProvider = getUnpayableOrderReason(initialOrder)
      ?? await providerPaymentRefusal(db, initialOrder, params.provider, "Confirmed");
    const asked = { paymentType: params.paymentType, amountMinor: incomingAmountMinor, paymentId, label: "Confirmed payment" };
    const terms = refusedByProvider ? { paymentType: null, refusal: refusedByProvider } : await paymentTerms(db, initialOrder, asked);
    // Money this store asked for is always recorded: what the order cannot take (it is closed or paid, or owes
    // another amount) lands late and goes back (late-payment.ts), from any provider the store opened a payment
    // with for this order, one the buyer switched away from included. A payment it never opened is refused.
    const recordLate = async (reason: string) => {
      if (incomingAmountMinor <= 0) return { success: false, retryable: false, error: reason };
      if (!await storeOpenedPaymentWith(db, initialOrder, params.provider)) {
        return {
          success: false,
          retryable: false,
          error: `${reason}. The ${params.provider} payment names no payment this store opened with that provider for the order`,
        };
      }
      return await landLatePayment(db, params, {
        paymentId,
        currency: currency.code,
        settlement: paymentSettlement({ amountMinor: incomingAmountMinor, currency: currency.code, settlement: params.settlement, order: initialOrder }),
        reason,
      });
    };
    if (terms.refusal !== null) return await recordLate(terms.refusal);
    const { paymentType } = terms;
    // A balance with no open plan has none to complete; the CAS re-proves there is still none.
    const balancePlanExists = paymentType === "balance"
      ? Boolean(await db
        .select({ id: paymentPlans.id })
        .from(paymentPlans)
        .where(and(eq(paymentPlans.orderId, params.orderId), ne(paymentPlans.status, PaymentPlanStatus.COMPLETED)))
        .get())
      : false;

    // What reached the merchant (D2): the provider's settlement report, else
    // the payment as presented. The order's rate is immutable, so the
    // adjustment computed now holds for every CAS attempt below.
    const settlement = paymentSettlement({
      amountMinor: incomingAmountMinor,
      currency: currency.code,
      settlement: params.settlement,
      order: initialOrder,
    });

    if (!paymentId) {
      paymentId = crypto.randomUUID();
      try {
        await writeOrderRow(db, params.orderId, db.insert(orderPayments).values({
          id: paymentId,
          orderId: params.orderId,
          amountMinor: incomingAmountMinor,
          currency: currency.code,
          ...settlement,
          paymentMethod: params.provider,
          paymentType: chargeKind(paymentType),
          status: PaymentRecordStatus.PENDING,
          providerRef: params.providerRef,
          providerSecondaryRef: params.secondaryRef ?? null,
          metadata: paymentMetadataJson(params),
          createdAt: sql`unixepoch()`,
          updatedAt: sql`unixepoch()`,
        }));
      } catch (error: unknown) {
        if (!isDatabaseError(error, CONSTRAINT_KINDS)) throw error;
        return { success: false, error: "Payment is already being processed. Please retry shortly." };
      }
    }

    for (let attempt = 0; attempt < PAYMENT_CONFIRMATION_MAX_CAS_ATTEMPTS; attempt += 1) {
      // ── 1. Fetch the latest order version for a CAS-safe amount update ──
      const order = attempt === 0
        ? initialOrder
        : await db
          .select({
            id: orders.id,
            totalAmountMinor: orders.totalAmountMinor,
            paidAmountMinor: orders.paidAmountMinor,
            balanceDueMinor: orders.balanceDueMinor,
            paymentMethod: orders.paymentMethod,
            paymentStatus: orders.paymentStatus,
            status: orders.status,
            inventoryPool: orders.inventoryPool,
            inventoryAction: orders.inventoryAction,
            version: orders.version,
            deletedAt: orders.deletedAt,
            currencyCode: orders.currencyCode,
            currencyDecimalPlaces: orders.currencyDecimalPlaces,
            paymentTermsDays: orders.paymentTermsDays,
            ...paymentLedgerTotalsSql(params.orderId),
            heldPaymentId: heldPaymentIdSql(params.orderId),
          })
          .from(orders)
          .where(eq(orders.id, params.orderId))
          .get();

      if (!order) {
        return { success: false, error: `Order ${params.orderId} not found` };
      }
      if (attempt > 0) {
        // Another apply of this same payment may have landed it meanwhile.
        const landed = await landedPaymentReplay(db, params.orderId, paymentId);
        if (landed) return landed;
        // The order took this payment when it was first read and no longer does (closed by the stale sweep
        // or staff, or another payment took its place).
        const refusal = getUnpayableOrderReason(order)
          ?? await providerPaymentRefusal(db, order, params.provider, "Confirmed")
          ?? (await paymentTerms(db, order, { ...asked, paymentType, paymentId })).refusal;
        if (refusal) return await recordLate(refusal);
      }

      const nextPaymentState = deriveOrderPaymentState({
        totalAmountMinor: order.totalAmountMinor,
        deferred: order.paymentTermsDays !== null,
        ledger: withReceived(order, incomingAmountMinor),
      });
      const newPaidAmountMinor = nextPaymentState.paidAmountMinor;
      const newBalanceDueMinor = nextPaymentState.balanceDueMinor;
      const isFullyPaid = newBalanceDueMinor === 0;
      const newPaymentStatus = nextPaymentState.paymentStatus;
      const newStatus = order.status === OrderStatus.INCOMPLETE ? OrderStatus.PENDING : order.status;
      const paymentPlanReadyPredicate = paymentType === "deposit"
        ? sql`EXISTS (
            SELECT 1 FROM payment_plans
            WHERE order_id = ${params.orderId}
              AND status = ${PaymentPlanStatus.PENDING}
              AND deposit_amount_minor = ${incomingAmountMinor}
          )`
        : paymentType === "balance" && balancePlanExists
          ? sql`EXISTS (
              SELECT 1 FROM payment_plans
              WHERE order_id = ${params.orderId}
                AND status = ${PaymentPlanStatus.DEPOSIT_PAID}
            )`
          : paymentType === "balance"
            ? sql`NOT EXISTS (
                SELECT 1 FROM payment_plans
                WHERE order_id = ${params.orderId} AND status <> ${PaymentPlanStatus.COMPLETED}
              )`
            : sql`1 = 1`;

      validateTransition("order", order.status, newStatus);

      const claim = and(
        eq(orders.id, params.orderId),
        eq(orders.version, order.version),
        isNull(orders.deletedAt),
        notInArray(orders.status, [...PAYMENT_BLOCKED_ORDER_STATUSES]),
        notInArray(orders.paymentStatus, [...PAYMENT_BLOCKED_PAYMENT_STATUSES]),
        providerMayPayOrderCondition(params.orderId, params.provider),
        paymentPlanReadyPredicate,
        // The rows the new state counts: as read, this payment not among them yet.
        ledgerTotalsCondition(params.orderId, order),
        paymentPromotable(params.orderId, paymentId),
      );
      const batchStatements: SQLiteBatchItem[] = [
        orderStillIs(db, claim),
        order.status === OrderStatus.INCOMPLETE ? checkoutPlacedLine(db, params.orderId) : keepPlacedLine(db, params.orderId),
        db.update(orders).set({
          status: newStatus,
          paymentMethod: params.provider,
          // A gateway that takes the order over records its kind; the order's own keeps it.
          ...(order.paymentMethod !== params.provider ? { paymentKind: gatewayPaymentKind(params.provider) } : {}),
          paidAmountMinor: newPaidAmountMinor,
          balanceDueMinor: newBalanceDueMinor,
          paymentStatus: newPaymentStatus,
          version: order.version + 1,
          updatedAt: sql`unixepoch()`,
        }).where(eq(orders.id, params.orderId)),
        paymentMove(db, "confirmed", eq(orderPayments.id, paymentId), {
          amountMinor: incomingAmountMinor,
          currency: currency.code,
          ...settlement,
          paymentMethod: params.provider,
          paymentType,
          providerSecondaryRef: params.secondaryRef ?? null,
          metadata: paymentMetadataJson(params),
        }),
      ];

      if (paymentType === "deposit") {
        batchStatements.push(db.update(paymentPlans)
          .set({ status: planAfterDepositSql(), depositPaidAt: sql`unixepoch()`, updatedAt: sql`unixepoch()` })
          .where(and(eq(paymentPlans.orderId, params.orderId), eq(paymentPlans.status, PaymentPlanStatus.PENDING))));
      } else if (paymentType === "balance" && isFullyPaid && balancePlanExists) {
        batchStatements.push(db.update(paymentPlans)
          .set({ status: PaymentPlanStatus.COMPLETED, balancePaidAt: sql`unixepoch()`, updatedAt: sql`unixepoch()` })
          .where(and(eq(paymentPlans.orderId, params.orderId), eq(paymentPlans.status, PaymentPlanStatus.DEPOSIT_PAID))));
      }

      if (isOrderEligibleForMetaPurchase({ status: newStatus, deletedAt: order.deletedAt })) {
        batchStatements.push(buildPaidOrderMetaPurchaseInsert(db, {
          orderId: params.orderId,
          source: `payment-${params.provider}-confirmed`,
        }));
      }

      // The method the provider kept with this payment, for the order's
      // account customer.
      batchStatements.push(...await keptMethodStatements(db, params));

      // A payment the provider flagged is held for staff review.
      if (params.review) {
        batchStatements.push((await buildPaymentReviewHoldInsert(db, {
          orderId: params.orderId,
          paymentId: paymentId!,
          provider: params.provider,
          review: params.review,
        })).statement);
      }

      // The buyer's message, committed with the money: a retry after this
      // batch (alreadyProcessed) sends the same row instead of losing it.
      const placed = order.status === OrderStatus.INCOMPLETE;
      const message = landedPaymentNotification(params.orderId, paymentId, placed);
      batchStatements.push(buildOrderNotificationOutboxInsertOnce(db, {
        ...message,
        orderId: params.orderId,
        source: `payment-${params.provider}-confirmed`,
        data: placed ? undefined : { amount: fromMinor(incomingAmountMinor, currency.decimalPlaces), gateway: params.provider },
      }));

      // A card held for the order has nothing left to pay.
      batchStatements.push(...await letHoldGoStatements(db, {
        orderId: params.orderId, heldPaymentId: order.heldPaymentId, landing: paymentId, reason: "The order was paid another way",
      }));

      // Off-session commands waiting for this payment end with it.
      batchStatements.push(buildSettlePendingCommands(db, {
        orderId: params.orderId,
        provider: params.provider,
        providerRef: params.providerRef,
        correlationId: params.correlationId ?? null,
      }));

      // An open order whose stock was released (before payment events were
      // tied to the current attempt, a provider cancel released it) holds
      // nothing: reserve it again in this batch, so the stock and the money
      // land together and shipping deducts it. The statements are guarded on
      // `inventory_action = 'restored'`, so a retried event reserves once.
      // Units another buyer took cannot be invented: the payment is still
      // recorded (the money is real) and staff resolve the shortfall.
      let inventoryShortfall = false;
      let reReservation: SQLiteBatchItem[] = [];
      if (order.inventoryAction === "restored" && isStockReservableStatus(order.status)) {
        const prepared = await prepareOrderReReservation(db, params.orderId);
        if (prepared.status === "shortfall") inventoryShortfall = true;
        else if (prepared.status === "ready") reReservation = prepared.statements;
      }
      // The session this payment names is paid, with it. Any other asks for money the order no longer owes: it closes.
      batchStatements.push(sessionTransition(db, "provider_confirmed", sessionNamedBy({
        orderId: params.orderId, provider: params.provider, providerRef: params.providerRef, correlationId: params.correlationId,
      })) as SQLiteBatchItem, requestSessionCancelStatement(db, params.orderId, sql`1 = 1`) as unknown as SQLiteBatchItem, ...reReservation);
      try {
        await writeOrderRows(db, params.orderId, batchStatements);
      } catch (error) {
        // The order, or the stock to reserve again, moved since this attempt read it: read again.
        if (
          isBatchGuardError(error, PAYMENT_LANDING_GUARD) ||
          isBatchGuardError(error, ORDER_RERESERVE_CONFLICT) ||
          isInventoryReservationConflictError(error)
        ) continue;
        throw error;
      }
      return { success: true, paymentType, notificationOutboxId: message.id, ...(inventoryShortfall ? { inventoryShortfall } : {}) };
    }
    return { success: false, error: "Order was modified concurrently while applying payment; retry required" };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Payment processing error";
    console.error(`[process-payment] Error for order ${params.orderId}:`, err instanceof Error ? err.name : "error");
    return { success: false, error: message };
  }
}

/** A provider's report that one payment attempt failed or was cancelled. */
export interface PaymentFailureEvent {
  orderId: string;
  provider: string;
  providerRef?: string;
  /** The merchant reference the provider authenticated (the attempt's correlation id). */
  correlationId?: string;
  /** Why it failed, when the provider says: an off-session charge declines with it. */
  failure?: CommandFailure | null;
}

const OPEN_UNPAID_ORDER_STATUSES = [OrderStatus.INCOMPLETE, OrderStatus.PENDING] as const;

/**
 * The order's current attempt with this provider: its newest session
 * attempts (one, unless two started in the same second). An event names it by
 * the correlation id the platform sent, or by the provider's session reference.
 */
async function currentPaymentAttempt(
  db: Database,
  event: PaymentFailureEvent,
): Promise<{ createdAt: number } | null> {
  const rows = await db
    .select({
      createdAt: paymentSessionAttempts.createdAt,
      providerSessionId: paymentSessionAttempts.providerSessionId,
      providerCorrelationId: paymentSessionAttempts.providerCorrelationId,
    })
    .from(paymentSessionAttempts)
    .where(and(
      eq(paymentSessionAttempts.orderId, event.orderId),
      eq(paymentSessionAttempts.gateway, event.provider),
    ))
    .orderBy(desc(paymentSessionAttempts.createdAt))
    .limit(5)
    .all();
  const newest = rows[0]?.createdAt;
  const named = rows.some((row) =>
    row.createdAt === newest && (
      (Boolean(event.correlationId) && row.providerCorrelationId === event.correlationId) ||
      (Boolean(event.providerRef) && row.providerSessionId === event.providerRef)
    )
  );
  return named && newest !== undefined ? { createdAt: newest } : null;
}

/**
 * Apply a provider's failed or cancelled payment. Only the order's current
 * attempt counts: the event's provider must be the order's payment method, it
 * must name the newest session attempt, and the order must be open and unpaid.
 * Anything else (a cancel for an old intent, another app's provider, an order
 * already paid) changes nothing. Stock is never touched here: an open order
 * keeps its reservation for the buyer's retry, and it is released only when
 * the order is cancelled (by staff or the stale-checkout sweep).
 *
 * Marks the attempt failed and an unpaid order's payment status failed, so
 * the buyer can retry or switch gateway. Whatever the order's state, an
 * off-session command the event names is settled (command-attempts.ts): a
 * pending charge with nothing recorded is declined, a pending void of a
 * released authorization is voided.
 */
export async function processPaymentFailed(
  db: Database,
  event: PaymentFailureEvent,
): Promise<{ applied: boolean }> {
  // The session the event names fails with it: in the failure's own batch, or
  // alone when the order takes no failure (paid, closed, another attempt's).
  // Typed as the query it is: awaiting it below runs the update.
  const sessionFailed = sessionTransition(db, "provider_failed", sessionNamedBy(event));
  const { sessionMoved, ...result } = await applyFailedPayment(db, event, sessionFailed);
  if (!sessionMoved) await sessionFailed;
  await convergePaymentCommandsAfterFact(db, {
    orderId: event.orderId,
    provider: event.provider,
    providerRef: event.providerRef ?? null,
    correlationId: event.correlationId ?? null,
    failed: true,
    failure: event.failure ?? null,
  });
  return result;
}

async function applyFailedPayment(
  db: Database,
  event: PaymentFailureEvent,
  sessionFailed: ReturnType<typeof sessionTransition>,
): Promise<{ applied: boolean; sessionMoved?: true }> {
  const { orderId, provider, providerRef } = event;
  try {
    // A failed or cancelled event naming an authorization's own reference
    // (the hold expired or was voided at the provider) releases that hold,
    // whatever attempt is newest.
    if (providerRef) {
      const released = await releaseAuthorization(db, { orderId, provider, providerRef });
      if (released !== null) return { applied: released };
    }
    const attempt = await currentPaymentAttempt(db, event);
    if (!attempt) return { applied: false };

    let existing: {
      id: string;
      status: string;
      paymentType: string;
    } | undefined;

    if (providerRef) {
      existing = await db
        .select({
          id: orderPayments.id,
          status: orderPayments.status,
          paymentType: orderPayments.paymentType,
        })
        .from(orderPayments)
        .where(and(
          eq(orderPayments.orderId, orderId),
          eq(orderPayments.paymentMethod, provider),
          eq(orderPayments.providerRef, providerRef),
        ))
        .get();

      if (
        existing &&
        existing.status !== PaymentRecordStatus.PENDING &&
        existing.status !== PaymentRecordStatus.FAILED
      ) {
        return { applied: false };
      }
    }

    const order = await db
      .select({
        status: orders.status,
        paymentMethod: orders.paymentMethod,
        deletedAt: orders.deletedAt,
        paidAmountMinor: orders.paidAmountMinor,
        paymentStatus: orders.paymentStatus,
        shipmentClaimId: orders.shipmentClaimId,
        shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
        // The claim's own attempt row: an expired claim with none (or a failed one) does not lock.
        shipmentClaimShipmentStatus: shipmentClaimShipmentStatusSql(),
        currencyCode: orders.currencyCode,
        currencyDecimalPlaces: orders.currencyDecimalPlaces,
        // Bound to the order id itself: a bare outer column would render
        // unqualified and bind to the plan's own `id` inside the subquery.
        paymentPlanStatus: sql<string | null>`(
          SELECT ${paymentPlans.status}
          FROM ${paymentPlans}
          WHERE ${paymentPlans.orderId} = ${orderId}
          LIMIT 1
        )`,
      })
      .from(orders)
      .where(eq(orders.id, orderId))
      .get();

    if (
      !order ||
      order.deletedAt ||
      order.paymentMethod !== provider ||
      !(OPEN_UNPAID_ORDER_STATUSES as readonly string[]).includes(order.status)
    ) {
      return { applied: false };
    }
    assertNoActiveShipmentClaim(order);
    const paidAmountMinor = order.paidAmountMinor;
    const paymentType = inferFailedPaymentType({
      existingPaymentType: existing?.paymentType,
      paidAmountMinor,
      paymentStatus: order.paymentStatus,
      paymentPlanStatus: order.paymentPlanStatus,
    });
    const shouldMarkOrderFailed = (
      order.paymentStatus === PaymentStatus.UNPAID &&
      paidAmountMinor <= 0
    );

    // A prior invocation may have durably failed the attempt but stopped before
    // updating the order. Re-run the order side instead of treating that row as
    // proof that the whole failure transition completed.
    if (existing?.status === PaymentRecordStatus.FAILED && !shouldMarkOrderFailed) {
      return { applied: true };
    }

    const batchStatements: SQLiteBatchItem[] = [
      buildBatchGuard(db, sql`EXISTS (
        SELECT 1
        FROM ${orders}
        WHERE ${orders.id} = ${orderId}
          AND ${noActiveShipmentClaimCondition()}
      )`, PAYMENT_FAILURE_SHIPMENT_CLAIM_GUARD),
      db
        .update(orders)
        .set({
          paymentStatus: PaymentStatus.FAILED,
          version: sql`${orders.version} + 1`,
          updatedAt: sql`unixepoch()`,
        })
        .where(and(
          eq(orders.id, orderId),
          eq(orders.paymentMethod, provider),
          inArray(orders.status, [...OPEN_UNPAID_ORDER_STATUSES]),
          eq(orders.paymentStatus, PaymentStatus.UNPAID),
          sql`${orders.paidAmountMinor} <= 0`,
          noActiveShipmentClaimCondition(),
          // A newer attempt started since the read: this failure is not its.
          sql`NOT EXISTS (
            SELECT 1 FROM ${paymentSessionAttempts}
            WHERE ${paymentSessionAttempts.orderId} = ${orderId}
              AND ${paymentSessionAttempts.gateway} = ${provider}
              AND ${paymentSessionAttempts.createdAt} > ${attempt.createdAt}
          )`,
          sql`NOT EXISTS (
            SELECT 1
            FROM ${orderPayments}
            WHERE ${orderPayments.orderId} = ${orderId}
              AND ${orderPayments.status} = ${PaymentRecordStatus.SUCCEEDED}
              AND NOT ${setAsideRowSql()}
          )`,
        ))
        .returning({ id: orders.id }),
    ];

    if (existing?.status === PaymentRecordStatus.PENDING) {
      batchStatements.push(
        paymentMove(db, "failed", eq(orderPayments.id, existing.id)).returning({ id: orderPayments.id }),
      );
    } else if (!existing) {
      const currency = resolveOrderCurrencySnapshot(order);
      batchStatements.push(
        db.insert(orderPayments).values({
          id: crypto.randomUUID(),
          orderId,
          amountMinor: 0,
          currency: currency.code,
          ...presentedSettlement(0, currency.code),
          paymentMethod: provider,
          paymentType: chargeKind(paymentType),
          status: PaymentRecordStatus.FAILED,
          providerRef: providerRef ?? null,
          createdAt: sql`unixepoch()`,
          updatedAt: sql`unixepoch()`,
        }).onConflictDoNothing(),
      );
    }

    batchStatements.push(sessionFailed as SQLiteBatchItem);
    try {
      await writeOrderRows(db, orderId, batchStatements);
    } catch (error: unknown) {
      if (isBatchGuardError(error, PAYMENT_FAILURE_SHIPMENT_CLAIM_GUARD)) {
        throw new ShipmentClaimConflictError();
      }
      throw error;
    }
    return { applied: true, sessionMoved: true };
  } catch (err: unknown) {
    console.error(`[process-payment] Failed payment recording error for order ${orderId}:`, err instanceof Error ? err.name : "error");
    throw err;
  }
}

// ── Authorizations (manual capture) ─────────────────────────────────────────

/**
 * Release an authorization a provider-authenticated failed or cancelled
 * event (or a void) names by its own reference: the row becomes `cancelled`
 * and the order's version advances. Null when the reference names no
 * authorization.
 */
export async function releaseAuthorization(
  db: Database,
  input: { orderId: string; provider: string; providerRef: string },
): Promise<boolean | null> {
  const row = await db
    .select({ id: orderPayments.id, orderId: orderPayments.orderId, status: orderPayments.status })
    .from(orderPayments)
    .where(and(eq(orderPayments.paymentMethod, input.provider), eq(orderPayments.providerRef, input.providerRef)))
    .get();
  if (!row || row.status !== PaymentRecordStatus.AUTHORIZED) return null;
  if (row.orderId !== input.orderId) return false;
  const [released] = await writeOrderRows(db, input.orderId, [
    // Only the authorization is released here: a pending charge is not.
    paymentMove(db, "cancelled", and(eq(orderPayments.id, row.id), eq(orderPayments.status, PaymentRecordStatus.AUTHORIZED)), {
      metadata: sql`json_remove(${orderPayments.metadata}, '$.latePayment.refund', '$.latePayment.sending')`,
    })
      .returning({ id: orderPayments.id }),
    db.update(orders)
      .set({ version: sql`${orders.version} + 1`, updatedAt: sql`unixepoch()` })
      .where(and(
        eq(orders.id, input.orderId),
        sql`EXISTS (SELECT 1 FROM order_payments WHERE id = ${row.id} AND status = ${PaymentRecordStatus.CANCELLED})`,
      )),
  ]) as [Array<{ id: string }>, unknown];
  return released.length > 0;
}

/**
 * Record a hold the order cannot take, set aside and to be let go: the row is
 * `authorized` (nothing paid) and the order only learns of it (its version and
 * a timeline line).
 */
async function landLateHold(
  db: Database,
  params: ProcessPaymentParams,
  input: { paymentId: string; existing: boolean; currency: { code: string; decimalPlaces: number }; reason: string; metadata: string | null },
): Promise<{ success: boolean; error?: string; lateHold?: { paymentId: string; reason: string } }> {
  const hold = {
    amountMinor: params.amountMinor,
    currency: input.currency.code,
    ...presentedSettlement(params.amountMinor, input.currency.code),
    providerSecondaryRef: params.secondaryRef ?? null,
    metadata: withLateMark(input.metadata, { reason: input.reason, counts: "no", refund: "retry", sending: true }),
  };
  const { statement: line } = await latePaymentEventStatement(db, {
    orderId: params.orderId,
    paymentId: input.paymentId,
    refund: "automatic",
    data: { amount: fromMinor(params.amountMinor, input.currency.decimalPlaces), provider: params.provider, held: true },
  });
  try {
    await writeOrderRows(db, params.orderId, [
      ...(input.existing ? [buildBatchGuard(db, sql`EXISTS (
        SELECT 1 FROM ${orderPayments} WHERE ${orderPayments.id} = ${input.paymentId}
          AND ${orderPayments.status} IN (${PaymentRecordStatus.PENDING}, ${PaymentRecordStatus.FAILED})
      )`, PAYMENT_LANDING_GUARD)] : []),
      input.existing
        ? paymentMove(db, "authorized", eq(orderPayments.id, input.paymentId), { ...hold, paymentType: chargeKind(params.paymentType ?? "full") })
        : db.insert(orderPayments).values({
          id: input.paymentId,
          orderId: params.orderId,
          ...hold,
          paymentMethod: params.provider,
          paymentType: chargeKind(params.paymentType ?? "full"),
          status: PaymentRecordStatus.AUTHORIZED,
          providerRef: params.providerRef,
          createdAt: sql`unixepoch()`,
          updatedAt: sql`unixepoch()`,
        }),
      db.update(orders).set({ version: sql`${orders.version} + 1`, updatedAt: sql`unixepoch()` }).where(eq(orders.id, params.orderId)),
      line,
      ...await keptMethodStatements(db, params),
      // The buyer is done on the page that took it: the hold itself is what is let go.
      sessionTransition(db, "provider_confirmed", sessionNamedBy({
        orderId: params.orderId, provider: params.provider, providerRef: params.providerRef, correlationId: params.correlationId,
      })),
      // A manual-capture charge waiting for this authorization ends with it.
      buildSettlePendingCommands(db, {
        orderId: params.orderId,
        provider: params.provider,
        providerRef: params.providerRef,
        correlationId: params.correlationId ?? null,
        chargesOnly: true,
      }),
    ]);
  } catch (error) {
    if (isBatchGuardError(error, PAYMENT_LANDING_GUARD) || isDatabaseError(error, CONSTRAINT_KINDS)) {
      return { success: false, error: "Payment is already being processed. Please retry shortly." };
    }
    throw error;
  }
  return { success: true, lateHold: { paymentId: input.paymentId, reason: input.reason } };
}

/**
 * Apply a provider-authorized payment: money held at the provider, not
 * captured. The row is recorded `authorized` (it counts as nothing paid; the
 * ledger counts `succeeded` only) and an open checkout (`incomplete`)
 * switches to the provider and is placed (`pending`), in one batch under the
 * order's version. A placed order keeps its method: nothing was paid. One authorization per order at a time.
 * A capture later applies the provider's confirmed event through
 * `processPaymentConfirmed`, which promotes this row (same provider
 * reference); a void or the provider's expiry marks it `cancelled`.
 *
 * Idempotent on UNIQUE(provider, provider_ref). An open checkout whose
 * released stock is gone keeps the authorization recorded but is not placed
 * (`inventoryShortfall`: staff resolve it). The batch also closes a pending
 * manual-capture charge of this reference (`authorized`).
 *
 * A hold the order cannot take (it is closed or paid, owes another amount, or
 * has a payment held already) is recorded set aside, and the caller has its
 * provider let it go (`lateHold`, `releaseLateHold`): the buyer's money is
 * never left blocked for nothing.
 */
export async function processPaymentAuthorized(
  db: Database,
  params: ProcessPaymentParams,
): Promise<{
  success: boolean;
  error?: string;
  retryable?: boolean;
  alreadyProcessed?: boolean;
  paymentType?: PaymentType;
  /** The authorization placed an open checkout (incomplete → pending). */
  placed?: boolean;
  inventoryShortfall?: true;
  /** Refused only because a shipment claim locks the order (see `processPaymentConfirmed`). */
  shipmentClaim?: true;
  /**
   * The order_created message a placing batch wrote (a replay names it too):
   * send it by id after every attempt; the sender skips a row already sent.
   */
  notificationOutboxId?: string;
  /** The order cannot take this hold: it was recorded set aside, and its provider must let it go (`releaseLateHold`). A replay names it again while it is held. */
  lateHold?: { paymentId: string; reason: string };
}> {
  try {
    const order = await db
      .select({
        id: orders.id,
        totalAmountMinor: orders.totalAmountMinor,
        paidAmountMinor: orders.paidAmountMinor,
        balanceDueMinor: orders.balanceDueMinor,
        paymentMethod: orders.paymentMethod,
        paymentStatus: orders.paymentStatus,
        status: orders.status,
        inventoryAction: orders.inventoryAction,
        version: orders.version,
        deletedAt: orders.deletedAt,
        shipmentClaimId: orders.shipmentClaimId,
        shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
        // The claim's own attempt row: an expired claim with none (or a failed one) does not lock.
        shipmentClaimShipmentStatus: shipmentClaimShipmentStatusSql(),
        unsettledGoodsMinor: unsettledGoodsMinorSql(),
        currencyCode: orders.currencyCode,
        currencyDecimalPlaces: orders.currencyDecimalPlaces,
      })
      .from(orders)
      .where(eq(orders.id, params.orderId))
      .get();
    if (!order) return { success: false, error: `Order ${params.orderId} not found` };
    if (hasActiveShipmentClaim(order)) return { success: false, error: SHIPMENT_CLAIM_CONFLICT_MESSAGE, shipmentClaim: true };
    const currency = resolveOrderCurrencySnapshot(order);
    try {
      assertOrderPaymentCurrency(params.currency, currency, `${params.provider} provider authorization`);
    } catch (error) {
      return { success: false, retryable: false, error: error instanceof Error ? error.message : String(error) };
    }
    const amountMinor = params.amountMinor;
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
      return { success: false, retryable: false, error: "Provider authorization amount is invalid" };
    }

    const existing = await db
      .select({ id: orderPayments.id, orderId: orderPayments.orderId, status: orderPayments.status, metadata: orderPayments.metadata })
      .from(orderPayments)
      .where(and(eq(orderPayments.paymentMethod, params.provider), eq(orderPayments.providerRef, params.providerRef)))
      .get();
    if (existing) {
      if (existing.orderId !== params.orderId) {
        return { success: false, retryable: false, error: "Provider payment reference already belongs to another order" };
      }
      const late = existing.status === PaymentRecordStatus.AUTHORIZED ? latePaymentOf(existing.metadata) : null;
      // Recorded by an earlier attempt, and still to be let go.
      if (late) return { success: true, alreadyProcessed: true, lateHold: { paymentId: existing.id, reason: late.reason } };
      // Held, captured, released or refunded already: a late or replayed authorization changes nothing.
      // An earlier attempt's batch wrote the placement message, if it placed the order: this one sends it.
      if (existing.status !== PaymentRecordStatus.PENDING && existing.status !== PaymentRecordStatus.FAILED) {
        return { success: true, alreadyProcessed: true, notificationOutboxId: orderCreatedNotificationOutboxId(params.orderId) };
      }
    }

    const paymentId = existing?.id ?? crypto.randomUUID();
    const refusedByProvider = getUnpayableOrderReason(order) ?? await providerPaymentRefusal(db, order, params.provider, "Authorized");
    const terms = refusedByProvider
      ? { paymentType: null, refusal: refusedByProvider }
      : await paymentTerms(db, order, { paymentType: params.paymentType, amountMinor, paymentId, label: "Authorized" });
    // One authorization in flight per order, and nothing captured meanwhile for this payment type.
    const alreadyTaken = sql`EXISTS (
      SELECT 1 FROM order_payments
      WHERE order_id = ${params.orderId}
        AND id <> ${paymentId}
        AND NOT ${setAsideRowSql()}
        AND (status = ${PaymentRecordStatus.AUTHORIZED}
          OR (status = ${PaymentRecordStatus.SUCCEEDED} AND payment_type = ${terms.paymentType ?? "full"}))
    )`;
    const refusal = terms.refusal
      ?? (await db.select({ id: orders.id }).from(orders).where(and(eq(orders.id, params.orderId), alreadyTaken)).get()
        ? "The order already has a payment held or taken for this"
        : null);
    const metadata = paymentMetadataJson({
      ...params,
      metadata: { currency: currency.code, ...(params.heldUntil ? { heldUntil: params.heldUntil } : {}), ...(params.metadata ?? {}) },
    });
    const { paymentType } = terms;
    if (refusal || !paymentType) {
      return await storeOpenedPaymentWith(db, order, params.provider)
        ? await landLateHold(db, params, { paymentId, existing: Boolean(existing), currency, reason: refusal!, metadata })
        : { success: false, retryable: false, error: refusal! };
    }

    const inventoryShortfall = order.status === OrderStatus.INCOMPLETE && order.inventoryAction === "restored";
    const placed = order.status === OrderStatus.INCOMPLETE && !inventoryShortfall;
    const newStatus = placed ? OrderStatus.PENDING : order.status;
    validateTransition("order", order.status, newStatus);

    const claim = and(
      eq(orders.id, params.orderId),
      eq(orders.version, order.version),
      isNull(orders.deletedAt),
      notInArray(orders.status, [...PAYMENT_BLOCKED_ORDER_STATUSES]),
      notInArray(orders.paymentStatus, [...PAYMENT_BLOCKED_PAYMENT_STATUSES]),
      noActiveShipmentClaimCondition(),
      providerMayPayOrderCondition(params.orderId, params.provider),
      sql`NOT ${alreadyTaken}`,
      // A row this authorization resumes is still the one read (a capture may have landed on it).
      existing ? sql`EXISTS (
        SELECT 1 FROM order_payments WHERE id = ${existing.id} AND status = ${existing.status}
      )` : undefined,
    );
    const statements: SQLiteBatchItem[] = [
      orderStillIs(db, claim),
      db.update(orders).set({
        status: newStatus,
        // A placed order keeps its method until money arrives.
        ...(order.status === OrderStatus.INCOMPLETE && order.paymentMethod !== params.provider
          ? { paymentMethod: params.provider, paymentKind: gatewayPaymentKind(params.provider) }
          : {}),
        version: order.version + 1,
        updatedAt: sql`unixepoch()`,
      }).where(eq(orders.id, params.orderId)),
      existing
        ? paymentMove(db, "authorized", eq(orderPayments.id, existing.id), {
          amountMinor,
          currency: currency.code,
          ...presentedSettlement(amountMinor, currency.code),
          paymentType,
          providerSecondaryRef: params.secondaryRef ?? null,
          metadata,
        })
        : db.insert(orderPayments).values({
          id: paymentId,
          orderId: params.orderId,
          amountMinor,
          currency: currency.code,
          ...presentedSettlement(amountMinor, currency.code),
          paymentMethod: params.provider,
          paymentType: chargeKind(paymentType),
          status: PaymentRecordStatus.AUTHORIZED,
          providerRef: params.providerRef,
          providerSecondaryRef: params.secondaryRef ?? null,
          metadata,
          createdAt: sql`unixepoch()`,
          updatedAt: sql`unixepoch()`,
        }),
    ];
    statements.push(...await keptMethodStatements(db, params));
    // A hold the provider flagged waits for staff before any capture is handed over.
    if (params.review) {
      statements.push((await buildPaymentReviewHoldInsert(db, {
        orderId: params.orderId,
        paymentId,
        provider: params.provider,
        review: params.review,
      })).statement);
    }
    // A checkout the hold places tells its buyer, committed with the hold:
    // a retry after this batch (alreadyProcessed) sends the same row.
    if (placed) {
      statements.push(checkoutPlacedLine(db, params.orderId), buildOrderNotificationOutboxInsertOnce(db, {
        id: orderCreatedNotificationOutboxId(params.orderId),
        dedupeKey: buildOrderCreatedNotificationDedupeKey(params.orderId),
        notificationType: "order_created",
        orderId: params.orderId,
        source: `payment-${params.provider}-authorized`,
      }));
    }
    // The buyer is done on the page that took the hold, and any other page of the order closes: it asks for no second payment.
    statements.push(
      sessionTransition(db, "provider_confirmed", sessionNamedBy({
        orderId: params.orderId, provider: params.provider, providerRef: params.providerRef, correlationId: params.correlationId,
      })) as SQLiteBatchItem,
      requestSessionCancelStatement(db, params.orderId, sql`1 = 1`) as unknown as SQLiteBatchItem,
    );
    // A manual-capture charge waiting for this authorization ends with it.
    statements.push(buildSettlePendingCommands(db, {
      orderId: params.orderId,
      provider: params.provider,
      providerRef: params.providerRef,
      correlationId: params.correlationId ?? null,
      chargesOnly: true,
    }));
    try {
      await writeOrderRows(db, params.orderId, statements);
    } catch (error) {
      if (isBatchGuardError(error, PAYMENT_LANDING_GUARD)) {
        return { success: false, error: "Order changed while applying the authorization; retry required" };
      }
      if (isDatabaseError(error, CONSTRAINT_KINDS)) return { success: false, error: "Payment is already being processed. Please retry shortly." };
      throw error;
    }
    return {
      success: true,
      paymentType,
      placed,
      ...(placed ? { notificationOutboxId: orderCreatedNotificationOutboxId(params.orderId) } : {}),
      ...(inventoryShortfall ? { inventoryShortfall: true as const } : {}),
    };
  } catch (err: unknown) {
    console.error(`[process-payment] Authorization error for order ${params.orderId}:`, err instanceof Error ? err.name : "error");
    return { success: false, error: err instanceof Error ? err.message : "Payment processing error" };
  }
}
