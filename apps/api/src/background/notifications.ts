// Notification delivery (Wave A §10): claims one `notification_outbox` row
// and resolves recipients and message text at send time, so no contact or
// body is ever stored with the row. A committed row is sent right after the
// write that recorded it (`notificationSender`); the scheduled drain sends
// every row still due (failed rows back off in `next_attempt_at`; after 8
// attempts a row is `dead_lettered`, which the order page shows).

import type { getDb } from "@scalius/database/client";
import { orders } from "@scalius/database/schema";
import { eq } from "drizzle-orm";
import {
  claimNotificationOutboxForProcessing,
  findOrderMessageContext,
  heldNotificationVerdict,
  holdNotificationOutbox,
  listDueNotificationOutbox,
  markNotificationOutboxDeadLettered,
  markNotificationOutboxProcessingFailed,
  markNotificationOutboxSent,
  readEmailSettingsOnce,
  recordHeldNotificationNotSent,
  recordNothingToSend,
  sendChannelBlockedNotice,
  sendConversationNotification,
  sendGoodsNotSentNotice,
  sendOrderNotificationEmail,
  sendOrderStaffNotifications,
  sendResolvedNotification,
  sendStaffAlertNotification,
  sweepHeldNotifications,
  type ClaimedNotificationOutbox,
  type NotificationProviderHealthChannel,
  type OrderMessageContext,
  withRunStoreIdentity,
} from "@scalius/core/modules/notifications";
import { withScopedReads } from "@scalius/core/settings-store";
import {
  isOrderNotificationType,
  isStaffAlertNotificationType,
  type OrderNotificationType,
  type ResolvedNotificationType,
} from "@scalius/core/modules/notifications/browser";
import { formatOrderNumber } from "@scalius/shared/order-utils";
import { storeLimits } from "@scalius/shared/capacity";
import { normalizeTimeZone } from "@scalius/shared/commerce-time";
import { resolveDigitalDeliveryContent } from "../notification-content/digital";
import { resolveGiftCardIssuedContent, resolveGiftCardSentContent } from "../notification-content/gift-card";
import { resolvePaymentRequestContent } from "../notification-content/payment-request";
import { resolveReviewRequestContent } from "../notification-content/review-request";
import { getCredentialEncryptionKey } from "../utils/encryption-key";
import { backgroundAppProviders } from "../plugins/providers/app-providers";
import { sendMarketingOptInEmail } from "@scalius/core/modules/customer-marketing";
import { logOpsEvent } from "../utils/ops-log";

type Db = ReturnType<typeof getDb>;

type DispatchOutcome = { channel: string; provider: string; status: string; error?: string; providerStatus?: string | null; retryable: boolean };
/** A blocked channel the message waits for. */
type HeldChannel = { channel: NotificationProviderHealthChannel; provider: string };

/**
 * What a notification send needs besides its content: the env, the
 * credential key, and the app providers a saved SMS or email choice may name
 * (on a detached context: background work has no request). Nothing is read until
 * a send needs it.
 */
function messagingRuntime(db: Db, env: Env, ctx: ExecutionContext) {
  const encryptionKey = getCredentialEncryptionKey(env as unknown as Record<string, unknown>);
  return { env, encryptionKey, appProviders: backgroundAppProviders(env, db, ctx, encryptionKey) };
}

/**
 * Dispatches one order notification to buyer channels, staff push and staff
 * email. Every channel shares the dispatch's reads: the order's message
 * context with its documents (one batch) and the email settings. Returns
 * retryable failures, and the blocked channels the message waits for.
 */
async function dispatchOrderNotification(
  db: Db,
  env: Env,
  ctx: ExecutionContext,
  input: {
    outboxId?: string;
    orderId: string;
    /** The order's message context, read once by the first channel that needs it. */
    orderContext: () => Promise<OrderMessageContext>;
    notificationType: OrderNotificationType;
    data?: Record<string, unknown>;
    /** Buyer channels a later message already took this one's place on. */
    exceptChannels?: readonly string[];
  },
): Promise<{ failures: string[]; held: HeldChannel[] }> {
  const { encryptionKey, appProviders } = messagingRuntime(db, env, ctx);
  const runtimeEnv = env as unknown as Record<string, unknown>;
  const shared = {
    encryptionKey,
    env: runtimeEnv,
    outboxId: input.outboxId,
    appProviders,
    orderContext: input.orderContext,
    emailSettings: readEmailSettingsOnce(db, { env: runtimeEnv, encryptionKey, appProviders }),
  };
  // The recipient comes from the shared context (undefined: the order's own address).
  const customerNotificationResult = await sendOrderNotificationEmail(
    undefined,
    "Customer",
    input.orderId,
    input.notificationType,
    input.data,
    db,
    { ...shared, exceptChannels: input.exceptChannels },
  );
  const retryableFailures: string[] = customerNotificationResult?.hasRetryableFailure
    ? [`customer channels: ${summarizeNotificationFailures(customerNotificationResult.outcomes)}`]
    : [];

  // The staff side: the staff alert recorded once, then staff push and staff
  // emails. A failed order read fails only the channel that needed it.
  try {
    const staff = await sendOrderStaffNotifications(db, env, {
      id: input.orderId,
      notificationType: input.notificationType,
    }, {
      ...shared,
      onAdminPushSkipped: () => logOpsEvent("warn", "notification.order.admin_push_skipped", {
        orderId: input.orderId,
        notificationType: input.notificationType,
        outboxId: input.outboxId,
        reason: "platform apiUrl is not configured (Settings > Store details > Web addresses > Advanced > Payment return address)",
      }),
    });
    for (const { channel, result, error } of staff) {
      if (error !== undefined) {
        console.error(`[notifications] ${channel} failed for ${input.orderId}:`, error instanceof Error ? error.name : "error");
        retryableFailures.push(channel === "staff email"
          ? "staff email: settings or order read failed"
          : `${channel}: ${error instanceof Error ? error.message : String(error)}`);
      } else if (result?.hasRetryableFailure) {
        retryableFailures.push(`${channel}: ${summarizeNotificationFailures(result.outcomes)}`);
      }
    }
  } catch (error) {
    console.error(`[notifications] Staff alert for ${input.orderId} was not recorded:`, error instanceof Error ? error.name : "error");
    retryableFailures.push("staff channels: settings read or staff alert failed");
  }

  return { failures: retryableFailures, held: heldChannels(customerNotificationResult?.outcomes ?? []) };
}

function heldChannels(outcomes: readonly DispatchOutcome[]): HeldChannel[] {
  return outcomes.filter((outcome) => outcome.status === "held")
    .map(({ channel, provider }) => ({ channel: channel as NotificationProviderHealthChannel, provider }));
}

/**
 * Sends one outbox row. A delivery failure marks the row failed with backoff:
 * the row is the retry authority, and the scheduled drain sends it again. A
 * blocked channel is no failure: the row waits for it (held-notifications.ts).
 */
export async function deliverNotification(
  outboxId: string,
  db: Db,
  env: Env,
  ctx: ExecutionContext,
): Promise<void> {
  const claim = await claimNotificationOutboxForProcessing(db, outboxId);
  if (!claim.claimed) {
    console.log(`[notifications] Skipped outbox ${outboxId}: ${claim.reason}`);
    return;
  }

  try {
    // One dispatch reads each settings document and provider's health once.
    const scoped = withScopedReads(db);
    const verdict = await heldNotificationVerdict(scoped, claim);
    if (verdict) await recordHeldNotificationNotSent(scoped, claim, verdict);
    if (verdict && !verdict.onlyThere) {
      await markNotificationOutboxSent(db, claim.outboxId, claim.claimId);
      return;
    }
    const outcome = await dispatchClaimedNotification(claim, scoped, env, ctx, verdict?.channels);
    if (outcome.kind === "held") {
      await holdNotificationOutbox(db, claim, outcome.held.map(({ channel }) => channel));
      for (const block of outcome.held) {
        await sendChannelBlockedNotice(scoped, env, block).catch((error: unknown) => {
          console.error(`[notifications] Staff notice of the ${block.channel} block failed:`, error instanceof Error ? error.name : "error");
        });
      }
      return;
    }
    if (outcome.kind === "retry") {
      throw new Error(`Notification delivery failed for outbox ${claim.outboxId}: ${outcome.failures.join("; ")}`);
    }
    if (outcome.kind === "unsupported") {
      await markNotificationOutboxDeadLettered({ db, outboxId: claim.outboxId, claimId: claim.claimId, error: outcome.reason });
      return;
    }
    await markNotificationOutboxSent(db, claim.outboxId, claim.claimId);
  } catch (error) {
    await markNotificationOutboxProcessingFailed(db, claim.outboxId, claim.claimId, claim.attempts, error)
      .catch((markError: unknown) => {
        console.error(`[notifications] Failed to mark notification outbox ${claim.outboxId} failure:`, markError instanceof Error ? markError.name : "error");
      });
  }
}

type DispatchResult =
  | { kind: "done" }
  | { kind: "retry"; failures: string[] }
  | { kind: "held"; held: HeldChannel[] }
  | { kind: "unsupported"; reason: string };

function fromDispatch(result: { outcomes: DispatchOutcome[]; hasRetryableFailure: boolean }): DispatchResult {
  return settled(result.hasRetryableFailure ? [summarizeNotificationFailures(result.outcomes)] : [], heldChannels(result.outcomes));
}

/** A failure retries first; a message only its blocked channels keep waits for them. */
function settled(failures: string[], held: HeldChannel[]): DispatchResult {
  if (failures.length > 0) return { kind: "retry", failures };
  return held.length > 0 ? { kind: "held", held } : { kind: "done" };
}

/**
 * A resolver found nothing to send (Wave B §10): one skipped
 * `nothing_to_send` receipt, then the row is marked sent. Terminal: never
 * retried, never dead-lettered. Ids only in the log.
 */
async function nothingToSend(
  db: Db,
  claim: ClaimedNotificationOutbox & { notificationType: ResolvedNotificationType },
  orderId: string | null,
): Promise<DispatchResult> {
  await recordNothingToSend(db, {
    outboxId: claim.outboxId,
    notificationType: claim.notificationType,
    subjectType: claim.subjectType === "gift_card" ? "gift_card" : "order",
    subjectId: claim.subjectId,
    orderId,
  });
  console.log(`[notifications] Notification ${claim.outboxId} (${claim.notificationType}) had nothing to send`);
  return { kind: "done" };
}

/** Digital delivery, review requests and payment links: the domain's content, to the order's own contact. */
async function dispatchResolvedOrderNotification(
  claim: ClaimedNotificationOutbox & { notificationType: "order_digital_delivered" | "review_request" | "payment_request" },
  db: Db,
  env: Env,
  ctx: ExecutionContext,
): Promise<DispatchResult> {
  const order = await db
    .select({
      customerName: orders.customerName,
      customerEmail: orders.customerEmail,
      customerPhone: orders.customerPhone,
      orderNumber: orders.orderNumber,
    })
    .from(orders)
    .where(eq(orders.id, claim.subjectId))
    .get();
  if (!order) return { kind: "unsupported", reason: "order_missing" };

  const input = { orderId: claim.subjectId, data: claim.data };
  const extraTemplateData = claim.notificationType === "order_digital_delivered"
    ? await resolveDigitalDeliveryContent(db, env, input)
    : claim.notificationType === "payment_request"
      ? await resolvePaymentRequestContent(db, env, { ...input, outboxId: claim.outboxId })
      : await resolveReviewRequestContent(db, env, input);
  if (!extraTemplateData) return nothingToSend(db, claim, claim.subjectId);

  return fromDispatch(await sendResolvedNotification(db, {
    outboxId: claim.outboxId,
    notificationType: claim.notificationType,
    subjectType: "order",
    subjectId: claim.subjectId,
    orderId: claim.subjectId,
    orderNumber: formatOrderNumber(order.orderNumber, claim.subjectId),
    recipient: { name: order.customerName, email: order.customerEmail, phone: order.customerPhone },
    extraTemplateData,
    // A payment link goes by the one channel staff chose.
    ...(claim.notificationType === "payment_request" && typeof claim.data.channel === "string" ? { channels: [claim.data.channel] } : {}),
  }, messagingRuntime(db, env, ctx)));
}

/** An issued gift card: the domain's content, to the card's delivery contact. */
async function dispatchGiftCardNotification(
  claim: ClaimedNotificationOutbox,
  db: Db,
  env: Env,
  ctx: ExecutionContext,
): Promise<DispatchResult> {
  const type = claim.notificationType;
  if (type !== "gift_card_issued" && type !== "gift_card_sent") {
    return { kind: "unsupported", reason: `unsupported_notification_type: ${type}` };
  }
  const resolvedClaim = { ...claim, notificationType: type };
  const input = { giftCardId: claim.subjectId, data: claim.data };
  const content = type === "gift_card_issued"
    ? await resolveGiftCardIssuedContent(db, env, input)
    : await resolveGiftCardSentContent(db, env, input);
  if (!content) return nothingToSend(db, resolvedClaim, null);

  return fromDispatch(await sendResolvedNotification(db, {
    outboxId: claim.outboxId,
    notificationType: type,
    subjectType: "gift_card",
    subjectId: claim.subjectId,
    orderId: content.orderId,
    orderNumber: content.orderNumber,
    recipient: content.recipient,
    extraTemplateData: content.extraTemplateData,
  }, messagingRuntime(db, env, ctx)));
}

async function dispatchClaimedNotification(
  claim: ClaimedNotificationOutbox,
  db: Db,
  env: Env,
  ctx: ExecutionContext,
  exceptChannels?: readonly string[],
): Promise<DispatchResult> {
  if (claim.subjectType === "gift_card") {
    return dispatchGiftCardNotification(claim, db, env, ctx);
  }

  if (claim.subjectType === "order") {
    const type = claim.notificationType;
    if (type === "order_digital_delivered" || type === "review_request" || type === "payment_request") {
      return dispatchResolvedOrderNotification({ ...claim, notificationType: type }, db, env, ctx);
    }
    if (isStaffAlertNotificationType(type)) {
      return fromDispatch(await sendStaffAlertNotification(db, {
        outboxId: claim.outboxId,
        orderId: claim.subjectId,
        notificationType: type,
      }, messagingRuntime(db, env, ctx)));
    }
    if (!isOrderNotificationType(claim.notificationType)) {
      return { kind: "unsupported", reason: `unsupported_notification_type: ${claim.notificationType}` };
    }
    const orderType = claim.notificationType;
    // The order's one read (its facts, contact and the store's identity),
    // made by the first channel that needs it.
    let contextRead: Promise<OrderMessageContext | null> | undefined;
    const readContext = () => (contextRead ??= findOrderMessageContext({
      orderId: claim.subjectId,
      type: orderType,
      name: "Customer",
      data: claim.data,
      storefrontUrl: env.STOREFRONT_URL,
    }, db));
    const sent = await dispatchOrderNotification(db, env, ctx, {
      outboxId: claim.outboxId,
      orderId: claim.subjectId,
      orderContext: async () => {
        const context = await readContext();
        if (!context) throw new Error("order_missing");
        return context;
      },
      notificationType: claim.notificationType,
      data: claim.data,
      exceptChannels,
    });
    // A deleted order is dead-lettered, whatever its channels made of it.
    if (contextRead && await contextRead.catch(() => undefined) === null) return { kind: "unsupported", reason: "order_missing" };
    return settled(sent.failures, sent.held);
  }

  if (claim.subjectType === "customer") {
    if (claim.notificationType !== "marketing_opt_in") {
      return { kind: "unsupported", reason: `unsupported_notification_type: ${claim.notificationType}` };
    }
    // The double opt-in confirmation: the token is derived here from the
    // row's nonce and SCALIUS_SECRET; it never sits in the outbox or a log.
    return fromDispatch(await sendMarketingOptInEmail(db, {
      outboxId: claim.outboxId,
      customerId: claim.subjectId,
      data: claim.data,
    }, {
      ...messagingRuntime(db, env, ctx),
      env: env as never,
      storefrontUrl: env.STOREFRONT_URL,
    }));
  }

  if (claim.subjectType === "conversation") {
    if (claim.notificationType !== "conversation_reply" && claim.notificationType !== "conversation_message") {
      return { kind: "unsupported", reason: `unsupported_notification_type: ${claim.notificationType}` };
    }
    const outcome = await sendConversationNotification(db, {
      outboxId: claim.outboxId,
      conversationId: claim.subjectId,
      notificationType: claim.notificationType,
      seq: Number(claim.data.seq),
    }, messagingRuntime(db, env, ctx));
    if (outcome.kind === "nothing_to_send") {
      // Ids only: the line's text never reaches a log.
      console.log(`[notifications] Conversation notification ${claim.outboxId} had nothing to send: ${outcome.reason}`);
      return { kind: "done" };
    }
    return fromDispatch(outcome.result);
  }

  return { kind: "unsupported", reason: `unsupported_notification_subject: ${claim.subjectType}` };
}

/** Sends rows one at a time, at most the store's `notificationsPerDrain`; the rest stay due. */
export async function sendNotifications(db: Db, env: Env, ctx: ExecutionContext, outboxIds: readonly string[]): Promise<number> {
  const ids = [...new Set(outboxIds)].slice(0, storeLimits().background.notificationsPerDrain);
  const run = withRunStoreIdentity(db);
  for (const outboxId of ids) await deliverNotification(outboxId, run, env, ctx);
  return ids.length;
}

/** Before the scheduled drain: messages that waited for a blocked channel and may go now join it. */
export async function releaseWaitingNotifications(db: Db, env: Env, limit: number): Promise<void> {
  const { goodsGivenUp } = await sweepHeldNotifications(db, {
    limit,
    timeZone: normalizeTimeZone(env.PLATFORM_CONFIG?.timeZone),
  });
  if (!goodsGivenUp) return;
  await sendGoodsNotSentNotice(db, env, goodsGivenUp).catch((error: unknown) => {
    console.error("[notifications] Staff notice of goods never sent failed:", error instanceof Error ? error.name : "error");
  });
}

/** The scheduled drain: every due row, within the store's limit. */
export async function drainNotificationOutbox(
  db: Db,
  env: Env,
  ctx: ExecutionContext,
  limit = storeLimits().background.notificationsPerDrain,
): Promise<{ scanned: number }> {
  const due = await listDueNotificationOutbox(db, limit);
  await sendNotifications(db, env, ctx, due);
  return { scanned: due.length };
}

function summarizeNotificationFailures(outcomes: DispatchOutcome[]): string {
  const failures = outcomes
    .filter((outcome) => outcome.retryable)
    .map((outcome) => `${outcome.channel}/${outcome.provider}:${outcome.error ?? outcome.providerStatus ?? "retryable"}`);

  return failures.length > 0 ? failures.join(", ") : "retryable failure";
}
