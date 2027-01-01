// Notification delivery (Wave A §10): claims one `notification_outbox` row
// and resolves recipients and message text at send time, so no contact or
// body is ever stored with the row. A committed row is sent right after the
// write that recorded it (`notificationSender`); the scheduled drain sends
// every row still due (failed rows back off in `next_attempt_at`; after 8
// attempts a row is `dead_lettered`, which the order page shows).
//
// An order's messages go in the order they happened, and never one that is no
// longer true: before a message goes, the earlier ones of its order still to
// be sent get their turn (`sendInTurn`). Each is judged by the order as it is
// now (core message-truth.ts), so an overtaken one ends there and holds
// nothing up; one that still cannot go keeps its place on the channels it
// waits for, and only there.

import type { getDb } from "@scalius/database/client";
import { orders } from "@scalius/database/schema";
import { eq } from "drizzle-orm";
import {
  claimNotificationOutboxForProcessing,
  findOrderMessageContext,
  heldTooLong,
  NOTIFICATION_QUEUE,
  holdNotificationOutbox,
  listDueNotificationOutbox,
  listEarlierNotifications,
  markNotificationOutboxDeadLettered,
  markNotificationOutboxProcessingFailed,
  markNotificationOutboxSent,
  readEmailSettingsOnce,
  recordHeldTooLong,
  recordNothingToSend,
  sendChannelBlockedNotice,
  sendConversationNotification,
  sendGoodsNotSentNotice,
  sendOrderNotificationEmail,
  sendOrderStaffNotifications,
  sendResolvedNotification,
  sendStaffAlertNotification,
  sweepHeldNotifications,
  tryNotificationNow,
  type ClaimedNotificationOutbox,
  type NotificationProviderHealthChannel,
  type OrderMessageContext,
  type WaitsOn,
  withRunStoreIdentity,
} from "@scalius/core/modules/notifications";
import { withScopedReads } from "@scalius/core/settings-store";
import {
  BOUGHT_GOODS_NOTIFICATION_TYPES,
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

type DispatchOutcome = { channel: string; provider: string; status: string; error?: string; providerStatus?: string | null; retryable: boolean; until?: number };
/** A blocked channel the message waits for. */
type HeldChannel = { channel: NotificationProviderHealthChannel; provider: string };

/** Where a message still has to go after its turn; `until`: when it is tried again (null: once the channel's block ends). */
interface OpenMessage {
  outboxId: string;
  orderId: string;
  createdAt: number;
  /** Null: every channel (it failed before any was tried). */
  channels: readonly string[] | null;
  until: number | null;
}

/** What one drain, or one request's sender, has done so far. */
interface SendRun {
  /** Messages it may still send. */
  left: number;
  /** The rows it met, whether it sent them or another worker does. */
  readonly done: Set<string>;
  /** Those of them that had their turn here, however it ended: they stand in no later message's way but by `open`. */
  readonly tried: string[];
  readonly open: OpenMessage[];
  /** Whether the invocation still pays for one more message. */
  room(): boolean;
}

const sendRun = (left: number, room = () => true): SendRun => ({ left, done: new Set(), tried: [], open: [], room });
/** The least time between two looks at an order that waits for its payment. */
const PAYMENT_CHECK_SECONDS = 5 * 60;
/** Earlier messages one that goes may let go (about 5 database calls each) before they take places of their own. */
const EARLIER_LET_GO_FREE = 3;

/**
 * What a notification send needs besides its content: the env, the
 * credential key, and the app providers a saved SMS or email choice may name
 * (on a detached context: background work has no request). Nothing is read until
 * a send needs it.
 */
function messagingRuntime(db: Db, env: Env, ctx: ExecutionContext, source?: string) {
  const encryptionKey = getCredentialEncryptionKey(env as unknown as Record<string, unknown>);
  return { env, encryptionKey, appProviders: backgroundAppProviders(env, db, ctx, encryptionKey), source };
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
    /** What wrote the outbox row (`messageStartedBy`). */
    source: string;
    waitsOn?: WaitsOn;
    waited?: boolean;
  },
): Promise<Dispatched> {
  const { encryptionKey, appProviders } = messagingRuntime(db, env, ctx);
  const runtimeEnv = env as unknown as Record<string, unknown>;
  const shared = {
    encryptionKey,
    env: runtimeEnv,
    outboxId: input.outboxId,
    source: input.source,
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
    {
      ...shared,
      waitsOn: input.waitsOn,
      takesOnlinePayment: async () => {
        const { orderTakesOnlinePayment } = await import("../routes/payment/payment-session-create");
        return orderTakesOnlinePayment({ db, env, ctx }, input.orderId);
      },
    },
  );
  const buyer = dispatched(customerNotificationResult);
  const retryableFailures = buyer.failures.map((failure) => `customer channels: ${failure}`);
  const staffHeld: HeldChannel[] = [];
  const staffWaiting: string[] = [];
  let until = buyer.until;

  // The staff side: the staff alert recorded once, then staff push and staff
  // emails. A failed order read fails only the channel that needed it.
  try {
    const staff = await sendOrderStaffNotifications(db, env, {
      id: input.orderId,
      notificationType: input.notificationType,
    }, {
      ...shared,
      waited: input.waited,
      onAdminPushSkipped: () => logOpsEvent("warn", "notification.order.admin_push_skipped", {
        orderId: input.orderId,
        notificationType: input.notificationType,
        outboxId: input.outboxId,
        reason: "platform apiUrl is not configured (Settings > Store details > Web addresses > Advanced > Payment return address)",
      }),
    });
    for (const { channel, result, error } of staff) {
      const copy = dispatched(result);
      staffHeld.push(...copy.held);
      staffWaiting.push(...copy.waiting);
      until = latest([until, copy.until]);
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

  return { ...buyer, failures: retryableFailures, staffHeld, staffWaiting, until };
}

/** What a message's channels answered: why it is tried again, and where. */
interface Dispatched {
  failures: string[];
  /** The buyer's channels that failed. */
  failed: string[];
  held: HeldChannel[];
  /** The channels a staff copy waits for: it holds no later message of the order back. */
  staffHeld: HeldChannel[];
  /** The channels on which an earlier message goes first, or that wait for the order to be placed, or for a time the sender named. */
  waiting: string[];
  /** The same of the staff copies: they hold no later message of the order back. */
  staffWaiting: string[];
  /** The last of the times senders named. */
  until: number | null;
  /** It went to a provider, or tried to: not only let go. */
  sent: boolean;
}

const latest = (times: ReadonlyArray<number | null | undefined>): number | null => times.reduce<number | null>((last, time) => (time && time > (last ?? 0) ? time : last), null);

function dispatched(result: { outcomes: DispatchOutcome[]; hasRetryableFailure: boolean } | undefined): Dispatched {
  const { outcomes = [], hasRetryableFailure = false } = result ?? {};
  const on = (status: string) => outcomes.filter((outcome) => outcome.status === status);
  return {
    failures: hasRetryableFailure ? [summarizeNotificationFailures(outcomes)] : [],
    failed: outcomes.filter((outcome) => outcome.retryable).map(({ channel }) => channel),
    held: on("held").map(({ channel, provider }) => ({ channel: channel as NotificationProviderHealthChannel, provider })),
    staffHeld: [],
    waiting: on("waits").map(({ channel }) => channel),
    staffWaiting: [],
    until: latest(outcomes.map((outcome) => outcome.until)),
    sent: outcomes.some((outcome) => outcome.status !== "skipped"),
  };
}

/** The earlier messages of the claimed one's order that had their turn in this run and are still to go. Bought goods wait for none. */
function earlierStillOpen(claim: ClaimedNotificationOutbox, run: SendRun): OpenMessage[] {
  if (claim.subjectType !== "order" || claim.audience !== "customer") return [];
  if ((BOUGHT_GOODS_NOTIFICATION_TYPES as readonly string[]).includes(claim.notificationType)) return [];
  return run.open.filter((open) => open.orderId === claim.subjectId
    && (open.createdAt < claim.createdAt || (open.createdAt === claim.createdAt && open.outboxId < claim.outboxId)));
}

/**
 * Sends one outbox row and the earlier messages of its order that are still
 * to go, oldest first. One whose earlier message another worker is sending
 * now stays due, for the next drain.
 */
export async function deliverNotification(
  outboxId: string,
  db: Db,
  env: Env,
  ctx: ExecutionContext,
  run: SendRun = sendRun(Number.POSITIVE_INFINITY),
): Promise<void> {
  if (run.done.has(outboxId)) return;
  if (await sendOne(outboxId, db, env, ctx, run) !== "earlier_first") {
    run.left -= 1;
    return;
  }
  const earlier = await listEarlierNotifications(db, outboxId);
  if (earlier.some(({ running }) => running)) return;
  let free = EARLIER_LET_GO_FREE;
  for (const { id, due } of earlier) {
    if (run.done.has(id)) continue;
    if (!run.room()) return;
    // It waited (its backoff, its blocked channel), and a later one is here: it goes first, or it is out of date.
    if (!due) await tryNotificationNow(db, id);
    if (await sendOne(id, db, env, ctx, run) === "sent" || (free -= 1) < 0) run.left -= 1;
    if (run.left <= 0) return;
  }
  if (!run.room()) return;
  await sendOne(outboxId, db, env, ctx, run);
  run.left -= 1;
}

/**
 * One row's turn. A delivery failure marks the row failed with backoff:
 * the row is the retry authority, and the scheduled drain sends it again. A
 * blocked channel is no failure: the row waits for it (held-notifications.ts).
 */
async function sendOne(
  outboxId: string,
  db: Db,
  env: Env,
  ctx: ExecutionContext,
  run: SendRun,
): Promise<"earlier_first" | "sent" | "not_sent"> {
  const claim = await claimNotificationOutboxForProcessing(db, outboxId, run.tried);
  if (!claim.claimed) {
    if (claim.reason === "earlier_first") return claim.reason;
    run.done.add(outboxId);
    console.log(`[notifications] Skipped outbox ${outboxId}: ${claim.reason}`);
    return "not_sent";
  }
  run.done.add(outboxId);
  run.tried.push(outboxId);
  const stillOpen = (channels: readonly string[] | null, until: number | null) => {
    if (claim.subjectType === "order" && claim.audience === "customer") run.open.push({ outboxId, orderId: claim.subjectId, createdAt: claim.createdAt, channels, until });
  };
  const earlier = earlierStillOpen(claim, run);
  const waitsOn: WaitsOn | undefined = earlier.length === 0 ? undefined
    : (channel) => earlier.some(({ channels }) => channels === null || channels.includes(channel));
  let answered: Dispatched | null = null;

  try {
    // One dispatch reads each settings document and provider's health once.
    const scoped = withScopedReads(db);
    if (heldTooLong(claim)) {
      await recordHeldTooLong(scoped, claim);
      await markNotificationOutboxSent(db, claim.outboxId, claim.claimId);
      return "not_sent";
    }
    const outcome = await dispatchClaimedNotification(claim, scoped, env, ctx, waitsOn);
    if (outcome.kind === "unsupported") {
      await markNotificationOutboxDeadLettered({ db, outboxId: claim.outboxId, claimId: claim.claimId, error: outcome.reason });
      return "not_sent";
    }
    answered = outcome;
    const { failures, held, staffHeld, waiting, staffWaiting } = outcome;
    if (failures.length > 0) {
      throw new Error(`Notification delivery failed for outbox ${claim.outboxId}: ${failures.join("; ")}`);
    }
    const blocks = [...held, ...staffHeld];
    if (blocks.length + waiting.length + staffWaiting.length > 0) {
      const buyer = [...held.map(({ channel }) => channel), ...waiting];
      const channels = [...buyer, ...staffHeld.map(({ channel }) => channel), ...staffWaiting];
      // It goes when the last of those before it is tried again; behind a blocked channel, when that one is; else at the time a sender named.
      // One that waits for its order's payment is looked at again after as long as it has waited: a few times a day at most.
      const now = Math.floor(Date.now() / 1000);
      const untils = earlier.length > 0 ? [...earlier.map(({ until }) => until), ...(outcome.until ? [outcome.until] : [])]
        : [outcome.until ?? now + Math.max(PAYMENT_CHECK_SECONDS, now - claim.createdAt)];
      const until = blocks.length > 0 || untils.includes(null) ? null : Math.max(...untils as number[]);
      await holdNotificationOutbox(db, claim, channels, until);
      if (buyer.length > 0) stillOpen(buyer, until);
      for (const block of blocks) {
        await sendChannelBlockedNotice(scoped, env, block).catch((error: unknown) => {
          console.error(`[notifications] Staff notice of the ${block.channel} block failed:`, error instanceof Error ? error.name : "error");
        });
      }
      return "sent";
    }
    await markNotificationOutboxSent(db, claim.outboxId, claim.claimId);
    return outcome.sent ? "sent" : "not_sent";
  } catch (error) {
    const retryIn = await markNotificationOutboxProcessingFailed(db, claim.outboxId, claim.claimId, claim.attempts, error)
      .catch((markError: unknown) => {
        console.error(`[notifications] Failed to mark notification outbox ${claim.outboxId} failure:`, markError instanceof Error ? markError.name : "error");
        return 0;
      });
    // Given up, it holds nothing up. A failure of the staff's copy alone does not either.
    const channels = answered ? [...answered.failed, ...answered.held.map(({ channel }) => channel), ...answered.waiting] : null;
    if (retryIn !== null && channels?.length !== 0) stillOpen(channels, Math.floor(Date.now() / 1000) + retryIn);
    return "sent";
  }
}

type DispatchResult = ({ kind: "dispatched" } & Dispatched) | { kind: "unsupported"; reason: string };

const fromDispatch = (result: { outcomes: DispatchOutcome[]; hasRetryableFailure: boolean }): DispatchResult => ({ kind: "dispatched", ...dispatched(result) });
const NOTHING_SENT: DispatchResult = fromDispatch({ outcomes: [], hasRetryableFailure: false });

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
  return NOTHING_SENT;
}

/** Digital delivery, review requests and payment links: the domain's content, to the order's own contact. */
async function dispatchResolvedOrderNotification(
  claim: ClaimedNotificationOutbox & { notificationType: "order_digital_delivered" | "review_request" | "payment_request" },
  db: Db,
  env: Env,
  ctx: ExecutionContext,
  waitsOn: WaitsOn | undefined,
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
      ? await resolvePaymentRequestContent(db, env, { ...input, outboxId: claim.outboxId }, ctx)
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
    waitsOn,
    // A payment link goes by the one channel staff chose.
    ...(claim.notificationType === "payment_request" && typeof claim.data.channel === "string" ? { channels: [claim.data.channel] } : {}),
  }, messagingRuntime(db, env, ctx, claim.source)));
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
  }, messagingRuntime(db, env, ctx, claim.source)));
}

async function dispatchClaimedNotification(
  claim: ClaimedNotificationOutbox,
  db: Db,
  env: Env,
  ctx: ExecutionContext,
  waitsOn: WaitsOn | undefined,
): Promise<DispatchResult> {
  if (claim.subjectType === "gift_card") {
    return dispatchGiftCardNotification(claim, db, env, ctx);
  }

  if (claim.subjectType === "order") {
    const type = claim.notificationType;
    if (type === "order_digital_delivered" || type === "review_request" || type === "payment_request") {
      return dispatchResolvedOrderNotification({ ...claim, notificationType: type }, db, env, ctx, waitsOn);
    }
    if (isStaffAlertNotificationType(type)) {
      return fromDispatch(await sendStaffAlertNotification(db, {
        outboxId: claim.outboxId,
        orderId: claim.subjectId,
        notificationType: type,
      }, messagingRuntime(db, env, ctx, claim.source)));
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
      dedupeKey: claim.dedupeKey,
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
      source: claim.source,
      waitsOn,
      waited: claim.held !== null,
    });
    // A deleted order is dead-lettered, whatever its channels made of it.
    if (contextRead && await contextRead.catch(() => undefined) === null) return { kind: "unsupported", reason: "order_missing" };
    return { kind: "dispatched", ...sent };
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
      ...(typeof claim.data.payLink === "string" ? { payLink: claim.data.payLink } : {}),
    }, {
      ...messagingRuntime(db, env, ctx),
      lastAttempt: claim.attempts >= NOTIFICATION_QUEUE.maxAttempts,
      photoAddress: async (attachmentId) => {
        const origin = env.PUBLIC_API_BASE_URL?.trim().replace(/\/$/, "");
        if (!origin?.startsWith("https://")) return null;
        const [{ CHANNEL_PHOTO_LINK }, { signFileLink }] = await Promise.all([import("@scalius/core/modules/conversations"), import("@scalius/core/utils/signed-file-link")]);
        const { path, expiresAt } = await signFileLink(env, CHANNEL_PHOTO_LINK, attachmentId);
        return { url: `${origin}/api/v1/webhooks/messaging/photos/${path}`, expiresAt: new Date(expiresAt * 1000).toISOString() };
      },
      withPayLink: async ({ orderId, words, channel, address, conversationId }) => {
        const { makeMessagePayLink, withPayLinkShown } = await import("../notification-content/message-pay-link");
        const link = await makeMessagePayLink({ db, env, ctx }, orderId, { ...(channel === "whatsapp" ? { phone: address } : {}), conversationId }, claim.outboxId);
        return "url" in link ? {
          words: withPayLinkShown(words, link.url),
          left: async () => {
            const { recordOrderEvent } = await import("@scalius/core/modules/orders");
            await recordOrderEvent(db, { orderId, kind: "payment_link", actorId: null, data: { change: "sent", via: "chat" }, requestKey: `sent:${claim.outboxId}` });
          },
        } : null;
      },
    });
    if (outcome.kind === "nothing_to_send") {
      // Ids only: the line's text never reaches a log.
      console.log(`[notifications] Conversation notification ${claim.outboxId} had nothing to send: ${outcome.reason}`);
      return NOTHING_SENT;
    }
    return fromDispatch(outcome.result);
  }

  return { kind: "unsupported", reason: `unsupported_notification_subject: ${claim.subjectType}` };
}

/** Sends rows one at a time, at most the store's `notificationsPerDrain`; the rest stay due. */
export async function sendNotifications(
  db: Db,
  env: Env,
  ctx: ExecutionContext,
  outboxIds: readonly string[],
  limit = storeLimits().background.notificationsPerDrain,
  room?: () => boolean,
): Promise<void> {
  const shared = withRunStoreIdentity(db);
  const run = sendRun(limit, room);
  for (const outboxId of new Set(outboxIds)) {
    if (run.left <= 0 || !run.room()) return;
    await deliverNotification(outboxId, shared, env, ctx, run);
  }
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

/** The scheduled drain: the due rows, oldest first, within the store's limit; `more`: others are due. */
export async function drainNotificationOutbox(
  db: Db,
  env: Env,
  ctx: ExecutionContext,
  limit = storeLimits().background.notificationsPerDrain,
  room?: () => boolean,
): Promise<{ scanned: number; more: boolean }> {
  const due = await listDueNotificationOutbox(db, limit + 1);
  const now = due.slice(0, limit);
  await sendNotifications(db, env, ctx, now, limit, room);
  return { scanned: now.length, more: due.length > limit };
}

function summarizeNotificationFailures(outcomes: DispatchOutcome[]): string {
  const failures = outcomes
    .filter((outcome) => outcome.retryable)
    .map((outcome) => `${outcome.channel}/${outcome.provider}:${outcome.error ?? outcome.providerStatus ?? "retryable"}`);

  return failures.length > 0 ? failures.join(", ") : "retryable failure";
}
