// Applying provider-authenticated payment events. A webhook, a hosted buyer
// return or a buyer reconciliation claims the event once in `webhook_events`
// (routes/payment/payment-events.ts), with the normalized event as the row's
// payload; the event is applied right after the response, and a failed
// attempt is retried from that row by the scheduled drain with backoff
// (`retrying`, 1 to 16 minutes) until it is `failed` after six attempts, the
// state the order page shows. An attempt refused only because a shipment
// claim locks the order is not counted: the event waits for the claim's end.
// Applying is idempotent (the payment kernel dedupes on the provider
// reference), so a redelivery is harmless.
import type { Database } from "@scalius/database/client";
import { runWithReadObserver } from "@scalius/database/read-observer";
import {
  LOCAL_REFUND_IN_PROGRESS_REASON,
  applyProviderDispute,
  applyProviderRefundChanges,
  isRefundChangeWaitingForRefundError,
  listObservedRefunds,
  cancelDueSessions,
  isDisputeWaitingForRefundError,
  isLateRefundWaitingForRefundError,
  listDuePaymentCommands,
  markSessionProcessing,
  processPaymentAuthorized,
  processPaymentConfirmed,
  processPaymentFailed,
  reconcilePaymentCommand,
  refundLatePayment,
  releaseDueHolds,
  releaseLateHold,
  verifyObservedRefund,
  type PaymentCommandDeps,
  type PaymentEvent,
  type SessionCloseDeps,
} from "@scalius/core/modules/payments";
import { processExistingMetaPurchaseOutboxForOrder } from "@scalius/core/integrations/meta/purchase-outbox";
import { processTrackingDeliveriesForOrder } from "@scalius/core/integrations/tracking/deliveries";
import type { NotificationSender } from "@scalius/core/modules/notifications";
import { storeLimits } from "@scalius/shared/capacity";
import { getCredentialEncryptionKey } from "../utils/encryption-key";
import {
  claimDuePaymentEvent,
  listDuePaymentEvents,
  markPaymentEventAttemptFailed,
  markWebhookEventManualReconciliation,
  markWebhookEventProcessed,
  parkPaymentEventForRefund,
  parkPaymentEventForShipmentClaim,
  PAYMENT_EVENT_MAX_ATTEMPTS,
} from "../utils/webhook-idempotency";
import { isShipmentClaimConflictError } from "@scalius/core/modules/order-kernel";
import { createEventWriteObserver } from "../middleware/event-dispatch";
import { notificationSender } from "./notification-sender";
import { sendOrderRefundNotification } from "../utils/order-notifications";
import { runOrderAutoFulfil } from "./auto-fulfil";
import { appPaymentProvidersLoader } from "../plugins/providers/payment";

/** Why a failed event says its payment failed (`details.failureCode`, `failureMessage`), for the charge it declines. */
function failureOf(event: PaymentEvent): { reason: string; code: string } | null {
  const { failureCode, failureMessage } = event.details ?? {};
  return typeof failureCode === "string" && /^[a-z][a-z0-9_.-]{0,63}$/.test(failureCode)
    ? { code: failureCode, reason: typeof failureMessage === "string" && failureMessage ? failureMessage.slice(0, 300) : "The provider reported the payment failed." }
    : null;
}

/** What a claimed payment event's row stores as its payload. */
export interface PaymentEventPayload {
  provider: string;
  event: PaymentEvent;
}

type Outcome = { status: "processed" | "manual_reconciliation"; result: Record<string, unknown> };

/** The event was refused only because a shipment claim locks its order: it waits, uncounted. */
class ParkedForShipmentClaim extends Error {}

/**
 * One attempt at a claimed event: apply it and record the outcome, or record
 * the failure with backoff. Then send what it wrote (events, notifications,
 * automatic fulfilment). Never throws for a payment failure; database errors
 * while recording leave the row's lease to expire, and the drain retries.
 */
export async function applyClaimedPaymentEvent(
  db: Database,
  env: Env,
  ctx: ExecutionContext,
  claim: { id: string; claimId: string; attempts: number; payload: PaymentEventPayload },
): Promise<"processed" | "manual_reconciliation" | "retrying" | "failed"> {
  const send = notificationSender({ env, executionCtx: ctx });
  // Notes the realtime tables the payment writes (order_payments), so the
  // dashboard hears them with the events.
  const writes = createEventWriteObserver();
  let outcome: Outcome;
  try {
    outcome = await runWithReadObserver(writes, () => applyPaymentEvent(db, env, ctx, send, claim.payload, claim.attempts >= PAYMENT_EVENT_MAX_ATTEMPTS));
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown error";
    const late = isLateRefundWaitingForRefundError(error);
    if (late || isDisputeWaitingForRefundError(error) || isRefundChangeWaitingForRefundError(error)) {
      // A refund on the order is in flight: the event waits for it, uncounted; its settling makes it due.
      // A dispute names its payment (refunds on it wait too); a late payment to give back and a provider's
      // refund change name none.
      await parkPaymentEventForRefund(db, claim, claim.attempts, message, isDisputeWaitingForRefundError(error) ? { paymentId: error.paymentId } : { late });
      console.warn(`[payments] Event ${claim.id} waits for a refund on its order; retrying`);
      return "retrying";
    }
    if (error instanceof ParkedForShipmentClaim || isShipmentClaimConflictError(error)) {
      // A courier booking holds the order: nothing is wrong with the payment,
      // so the attempt is not spent. The claim's end makes the event due again.
      await parkPaymentEventForShipmentClaim(db, claim, claim.attempts, message);
      console.warn(`[payments] Event ${claim.id} waits for its order's shipment claim; retrying`);
      return "retrying";
    }
    const status = await markPaymentEventAttemptFailed(db, claim, claim.attempts, message);
    console.warn(`[payments] Event ${claim.id} attempt ${claim.attempts} failed; ${status}`);
    return status;
  }
  const result = { attempts: claim.attempts, ...outcome.result };
  if (outcome.status === "manual_reconciliation") await markWebhookEventManualReconciliation(db, claim, result);
  else await markWebhookEventProcessed(db, claim, result);

  // The payment wrote orders, payments and stock: hand those events on now.
  const { flushEventsAfterWrite } = await import("../events/flush");
  await flushEventsAfterWrite(db, env, ctx, { tableTopics: [...writes.realtimeTopics] }).catch((error: unknown) => {
    console.warn("[payments] Event drain after a payment failed; the scheduled drain retries:", error instanceof Error ? error.name : "error");
  });
  return outcome.status;
}

/**
 * The tick's drain: due retries and attempts whose invocation died, then
 * the off-session commands (charge, capture, void) still open past their
 * next look, then the payment sessions to close at their provider (an
 * unpaid checkout's hold ended, a newer session replaced them, or a placed
 * order's page sat idle past its bound), then the holds left with nothing
 * to pay, `limit` of them in all. A command is settled from the ledger, looked up
 * at its gateway, or expired (core saved-method-charges.ts); a session is
 * closed through the port, or locally when its provider cannot
 * (core session-lifecycle.ts). The counts cover all four.
 */
export async function drainPaymentEvents(
  db: Database,
  env: Env,
  ctx: ExecutionContext,
  limit = storeLimits().background.paymentEventsPerDrain,
): Promise<{ scanned: number; processed: number }> {
  const none = { scanned: 0, processed: 0 };
  const events = await drainDuePaymentEvents(db, env, ctx, limit);
  const afterEvents = limit - events.scanned;
  const commands = afterEvents > 0 ? await reconcileDuePaymentCommands(db, env, ctx, afterEvents) : none;
  const afterCommands = afterEvents - commands.scanned;
  // A placed order's payment page the buyer left idle is closed like a replaced one (in the same read batch).
  const sessions = afterCommands > 0 ? await cancelDueSessions(db, paymentCommandDeps(db, env, ctx), afterCommands) : { scanned: 0, closed: 0 };
  // A card held for an order that was paid another way meanwhile is let go.
  const afterSessions = afterCommands - sessions.scanned;
  const holds = afterSessions > 0 ? await releaseDueHolds(db, paymentCommandDeps(db, env, ctx), afterSessions) : { scanned: 0, released: 0 };
  return {
    scanned: events.scanned + commands.scanned + sessions.scanned + holds.scanned,
    processed: events.processed + commands.processed + sessions.closed + holds.released,
  };
}

/** What a command or a session close needs: the gateways, the key, and the kernel's event intake. */
function paymentCommandDeps(db: Database, env: Env, ctx: ExecutionContext): PaymentCommandDeps & SessionCloseDeps {
  return {
    providers: appPaymentProvidersLoader(env, db, ctx),
    encryptionKey: getCredentialEncryptionKey(env as unknown as Record<string, unknown>),
    applyEvent: async ({ provider, event, source }) => {
      const { claimAndApplyPaymentEventNow } = await import("../routes/payment/payment-events");
      return claimAndApplyPaymentEventNow({ db, env, ctx, provider, event, source });
    },
  };
}

async function reconcileDuePaymentCommands(db: Database, env: Env, ctx: ExecutionContext, limit: number): Promise<{ scanned: number; processed: number }> {
  const due = await listDuePaymentCommands(db, limit);
  if (due.length === 0) return { scanned: 0, processed: 0 };
  const deps = paymentCommandDeps(db, env, ctx);
  let processed = 0;
  for (const id of due) {
    try {
      const outcome = await reconcilePaymentCommand(db, deps, id);
      if (outcome === "settled" || outcome === "expired") processed += 1;
    } catch (error) {
      console.warn("[payments] An open payment command could not be reconciled; the next tick retries:", error instanceof Error ? error.name : "error");
    }
  }
  return { scanned: due.length, processed };
}

async function drainDuePaymentEvents(db: Database, env: Env, ctx: ExecutionContext, limit: number): Promise<{ scanned: number; processed: number }> {
  const due = await listDuePaymentEvents(db, limit);
  let processed = 0;
  for (const id of due) {
    const claim = await claimDuePaymentEvent(db, id);
    if (!claim) continue;
    let payload: PaymentEventPayload;
    try {
      payload = JSON.parse(claim.payload) as PaymentEventPayload;
    } catch {
      await markPaymentEventAttemptFailed(db, claim, Number.MAX_SAFE_INTEGER, "unreadable payment event payload");
      continue;
    }
    const status = await applyClaimedPaymentEvent(db, env, ctx, { id: claim.id, claimId: claim.claimId, attempts: claim.attempts, payload });
    if (status === "processed" || status === "manual_reconciliation") processed += 1;
  }
  return { scanned: due.length, processed };
}

/** Apply one provider-authenticated payment event through the gateway-agnostic kernel. */
async function applyPaymentEvent(
  db: Database,
  env: Env,
  ctx: ExecutionContext,
  send: NotificationSender,
  { provider, event }: PaymentEventPayload,
  /** No attempt follows this one: what still cannot be done is put before staff now. */
  lastAttempt: boolean,
): Promise<Outcome> {
  const refs = { gateway: provider, orderId: event.orderId, providerRef: event.providerRef, secondaryRef: event.secondaryRef ?? null };

  switch (event.kind) {
    case "confirmed": {
      const currency = event.currency ?? "";
      const result = await processPaymentConfirmed(db, {
        orderId: event.orderId,
        provider,
        amountMinor: event.amountMinor ?? 0,
        currency,
        paymentType: event.paymentType,
        providerRef: event.providerRef,
        secondaryRef: event.secondaryRef,
        correlationId: event.correlationId,
        metadata: { currency, ...event.details },
        // A provider that reports settlement (D2) has it recorded with the payment.
        settlement: event.settlement,
        // A kept method is saved for the order's account customer with the payment.
        savedPaymentMethod: event.savedPaymentMethod ?? null,
        // A payment the provider flagged is held for staff review with it.
        review: event.review ?? null,
      });
      if (!result.success) {
        if (result.shipmentClaim) throw new ParkedForShipmentClaim(result.error ?? "shipment claim");
        if (result.retryable === false) {
          console.warn(`[payments] ${provider} payment confirmation for order ${event.orderId} requires manual reconciliation; the reason is on its event row`);
          return { status: "manual_reconciliation", result: { ...refs, outcome: "manual_reconciliation", error: result.error ?? null } };
        }
        throw new Error(`${provider} payment confirmation failed for order ${event.orderId}: ${result.error ?? "unknown error"}`);
      }
      if (result.latePayment) {
        // The order cannot take it: recorded, marked to be returned, and
        // refunded now, exactly once (another refund on its way parks the
        // event; a failed one fails this attempt, and the retry replays it).
        // Whatever ends without the money going back stays in Money to return.
        const refund = await refundLatePayment(db, { orderId: event.orderId, paymentId: result.latePayment.paymentId }, {
          encryptionKey: getCredentialEncryptionKey(env as unknown as Record<string, unknown>),
          providers: appPaymentProvidersLoader(env, db, ctx),
          lastAttempt,
        });
        if (refund.status === "manual") {
          // It cannot go back automatically: staff return it (Money to return,
          // the order's payment card and timeline), and the buyer's
          // refund_failed notice, which reaches staff too, goes now. The event
          // itself is done: the money it brought is on the order.
          await send([refund.notificationOutboxId]);
          console.warn(`[payments] ${provider} payment the order ${event.orderId} could not take was recorded but could not be refunded automatically`);
          return {
            status: "processed",
            result: { ...refs, outcome: "late_payment_refund_failed", reason: result.latePayment.reason, error: refund.reason },
          };
        }
        if (refund.status === "refunded" && refund.result?.notificationOutboxIds?.length) await send(refund.result.notificationOutboxIds);
        console.warn(`[payments] ${provider} payment the order ${event.orderId} could not take was recorded: ${refund.status}`);
        return {
          status: "processed",
          result: { ...refs, outcome: ({ refunded: "late_payment_refunded", pending: "late_payment_refund_pending", kept: "late_payment_kept" } as const)[refund.status], reason: result.latePayment.reason },
        };
      }
      // Every attempt sends what the payment's batch committed, a retry after
      // that batch (alreadyProcessed) included: the buyer's message, the Meta
      // purchase claim and the tracking rows waiting for the payment. Each is
      // deduped by its own row, so a repeat sends nothing twice.
      if (result.notificationOutboxId) await send([result.notificationOutboxId]);
      ctx.waitUntil(processExistingMetaPurchaseOutboxForOrder({
        db,
        orderId: event.orderId,
        source: `payment-${provider}-confirmed`,
        storefrontUrl: env.STOREFRONT_URL,
        encryptionKey: getCredentialEncryptionKey(env as unknown as Record<string, unknown>),
      }).catch((error: unknown) => {
        console.error(`[payments] Meta Purchase CAPI side effect failed for confirmed ${provider} order ${event.orderId}:`, error instanceof Error ? error.name : "error");
      }));
      // GA4 and TikTok purchases waiting for this payment (audit spec S4).
      ctx.waitUntil(processTrackingDeliveriesForOrder(db, event.orderId, {
        storefrontUrl: env.STOREFRONT_URL,
        encryptionKey: getCredentialEncryptionKey(env as unknown as Record<string, unknown>),
        paymentConfirmed: true,
      }).catch((error: unknown) => {
        console.error(`[payments] Server tracking side effect failed for confirmed ${provider} order ${event.orderId}:`, error instanceof Error ? error.name : "error");
      }));
      // The fast path of automatic fulfilment, for the attempt that landed the
      // money; the scheduled sweep hands over any settled order this misses.
      // Nothing ships for an order whose stock could not be reserved again.
      if (!result.alreadyProcessed && !result.inventoryShortfall) {
        ctx.waitUntil(runOrderAutoFulfil(db, env, ctx, event.orderId).catch((error: unknown) => {
          console.warn(`[payments] Automatic fulfilment of ${event.orderId} failed; the scheduled sweep retries:`, error instanceof Error ? error.name : "error");
        }));
      }
      if (result.inventoryShortfall) {
        console.warn(`[payments] ${provider} payment confirmed for order ${event.orderId}, but its released stock could not be reserved again`);
        return { status: "manual_reconciliation", result: { ...refs, outcome: "confirmed_stock_unavailable" } };
      }
      console.log(`[payments] ${provider} payment confirmed for order ${event.orderId}${event.review ? " (held for review)" : ""}`);
      return { status: "processed", result: { ...refs, outcome: "confirmed", ...(event.review ? { heldForReview: true } : {}) } };
    }
    case "authorized": {
      // Money held, not captured: recorded as an authorization, counted as
      // nothing paid. An open checkout it holds is placed (its buyer hears of
      // the order); nothing is fulfilled until a capture confirms it.
      const currency = event.currency ?? "";
      const result = await processPaymentAuthorized(db, {
        orderId: event.orderId,
        provider,
        amountMinor: event.amountMinor ?? 0,
        currency,
        paymentType: event.paymentType,
        providerRef: event.providerRef,
        secondaryRef: event.secondaryRef,
        correlationId: event.correlationId,
        metadata: { ...event.details },
        savedPaymentMethod: event.savedPaymentMethod ?? null,
        review: event.review ?? null,
        heldUntil: event.heldUntil ? Math.floor(Date.parse(event.heldUntil) / 1000) : null,
      });
      if (!result.success) {
        if (result.shipmentClaim) throw new ParkedForShipmentClaim(result.error ?? "shipment claim");
        if (result.retryable === false) {
          console.warn(`[payments] ${provider} authorization for order ${event.orderId} requires manual reconciliation; the reason is on its event row`);
          return { status: "manual_reconciliation", result: { ...refs, outcome: "manual_reconciliation", error: result.error ?? null } };
        }
        throw new Error(`${provider} authorization failed for order ${event.orderId}: ${result.error ?? "unknown error"}`);
      }
      if (result.lateHold) {
        // The order cannot take it: its provider lets it go now, or staff are asked (Money to return).
        const release = await releaseLateHold(db, { orderId: event.orderId, paymentId: result.lateHold.paymentId }, {
          ...paymentCommandDeps(db, env, ctx),
          lastAttempt,
        });
        console.warn(`[payments] ${provider} hold the order ${event.orderId} could not take: ${release.status}`);
        return {
          status: "processed",
          result: { ...refs, outcome: `late_hold_${release.status}`, reason: result.lateHold.reason, ...(release.status === "manual" ? { error: release.reason } : {}) },
        };
      }
      // The placement message the batch committed, on a retry too.
      if (result.notificationOutboxId) await send([result.notificationOutboxId]);
      if (result.inventoryShortfall) {
        return { status: "manual_reconciliation", result: { ...refs, outcome: "authorized_stock_unavailable" } };
      }
      return { status: "processed", result: { ...refs, outcome: result.alreadyProcessed ? "authorized_duplicate" : "authorized" } };
    }
    case "failed":
    case "cancelled": {
      // Either ends one attempt. It applies only to the order's current
      // attempt with this provider while the order is open and unpaid; the
      // order keeps its stock for the buyer's retry (released only when the
      // order is cancelled).
      const outcome = event.kind === "failed" ? "failed" : "canceled";
      const failure = failureOf(event);
      const { applied } = await processPaymentFailed(db, {
        orderId: event.orderId,
        provider,
        providerRef: event.providerRef,
        correlationId: event.correlationId,
        ...(failure ? { failure } : {}),
      });
      if (!applied) {
        console.log(`[payments] ${provider} ${outcome} event for order ${event.orderId} does not name its current payment attempt; ignored`);
        return { status: "processed", result: { ...refs, outcome: `${outcome}_ignored`, ...event.details } };
      }
      console.log(`[payments] ${provider} payment ${outcome} for order ${event.orderId}`);
      return { status: "processed", result: { ...refs, outcome, ...event.details } };
    }
    case "processing": {
      // The buyer paid and the provider is completing it (a bank debit): the
      // session holds its order until confirmed or failed, for a bounded time.
      const held = await markSessionProcessing(db, {
        orderId: event.orderId,
        provider,
        providerRef: event.providerRef,
        correlationId: event.correlationId ?? null,
      });
      return { status: "processed", result: { ...refs, outcome: held ? "processing" : "processing_ignored" } };
    }
    case "dispute": {
      // A buyer disputed a captured payment with their bank: the dispute's
      // row, the order's money and its timeline line move in one batch (a
      // shipment claim parks the event). Stock and fulfilment stay as they
      // are; staff hear of a new dispute and answer it at the provider.
      const outcome = await applyProviderDispute(db, { provider, event });
      if (outcome.status === "unmatched") {
        console.warn(`[payments] ${provider} dispute for order ${event.orderId} names no payment it can apply to; the reason is on its event row`);
        return { status: "manual_reconciliation", result: { ...refs, outcome: "dispute_unmatched", reason: outcome.reason } };
      }
      if (outcome.notificationOutboxId) await send([outcome.notificationOutboxId]);
      if (outcome.exceedsHeld) {
        // Recorded (the bank's fact), counting only what the payment still held:
        // staff check the rest with the provider.
        console.warn(`[payments] ${provider} dispute for order ${event.orderId} exceeds what its payment still held; the reason is on its event row`);
        return {
          status: "manual_reconciliation",
          result: { ...refs, outcome: "dispute_exceeds_payment", disputeId: outcome.disputeId, ...outcome.state },
        };
      }
      return {
        status: "processed",
        result: { ...refs, outcome: outcome.status === "applied" ? "dispute_applied" : "dispute_unchanged", disputeId: outcome.disputeId, ...outcome.state },
      };
    }
    case "refund_observed": {
      // The provider reports the transaction's refunds. One of the order's
      // own that the provider turned back (failed after completing, or back to
      // the buyer's bank details) is reopened and checked now: the buyer hears
      // it failed and its money counts as the store's again.
      // The provider's list of the transaction's refunds is read once for both checks.
      const lookup = {
        encryptionKey: getCredentialEncryptionKey(env as unknown as Record<string, unknown>),
        providers: appPaymentProvidersLoader(env, db, ctx),
      };
      const listed = await listObservedRefunds(db, { provider, secondaryRef: event.secondaryRef }, lookup);
      const changes = await applyProviderRefundChanges(db, { provider, secondaryRef: event.secondaryRef }, { ...lookup, listed });
      for (const notification of changes.refundNotifications) {
        await sendOrderRefundNotification({
          db,
          send,
          orderId: notification.orderId,
          notificationType: notification.notificationType,
          dedupeKey: notification.dedupeKey,
          source: "refund-provider-changed",
          data: { amount: notification.amount, ...(notification.refundId ? { refundId: notification.refundId } : {}) },
        });
      }
      if (changes.attemptIds.length > 0) {
        return {
          status: "processed",
          result: { ...refs, outcome: "refund_changed", reversed: changes.reversedAttemptIds.length, reopened: changes.reopenedAttemptIds.length, ...event.details },
        };
      }
      // The order's own refund (sent from the dashboard) is already recorded:
      // checked now, it is done. Anything else waits for the scheduled
      // reconciliation, which imports refunds made in the provider dashboard;
      // nothing is imported here.
      const verdict = await verifyObservedRefund(db, {
        provider,
        orderId: event.orderId,
        providerRef: event.providerRef,
        secondaryRef: event.secondaryRef,
      }, { ...lookup, listed });
      if (verdict === "represented") {
        return { status: "processed", result: { ...refs, outcome: "refund_represented", ...event.details } };
      }
      return {
        status: "manual_reconciliation",
        result: {
          ...refs,
          outcome: "external_refund_observed",
          ...(verdict === "own_refund_in_progress" ? { reason: LOCAL_REFUND_IN_PROGRESS_REASON } : {}),
          ...event.details,
        },
      };
    }
  }
}
