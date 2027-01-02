// src/modules/notifications/notifications.service.ts
// Centralized notification service for admin push + order notifications.

import { replaceEmailAddresses } from "@scalius/shared/text-scan";
import { staffPermissionSql, type StaffPermissionRequirement } from "@scalius/core/auth/rbac/helpers";
import { recordStaffAlert } from "./staff-alerts";
import { staffPushPermission, type StaffPushData, type StaffPushType } from "./staff-push-policy";
import type { Database } from "@scalius/database/client";
import { adminFcmTokens } from "@scalius/database/schema";
import { joinPlatformUrl, normalizeDashboardUrl } from "@scalius/shared/platform-config";
import { isReady } from "@scalius/shared/readiness";
import { and, eq, sql } from "drizzle-orm";
import { inJsonArray } from "../../utils/in-json-array";
import { getEmailRuntimeSettings, sendEmail } from "../../integrations/email";
import type { EmailRuntimeContext, EmailRuntimeSettings } from "../../integrations/email";
import { ProviderError, type MessageSent } from "@scalius/shared/plugins/providers";
import { SAVED_KEY_UNREADABLE, SENDER_NOT_SET_UP, sendFailureOf, type AppProviders } from "../../integrations/provider-port";
import type { SmsProviderReadiness } from "../../integrations/sms";
import { FCM_DEVICE_GONE, getFirebaseAdminMessaging, type FcmAnswer } from "../../integrations/firebase/admin";
import { pushCollapseKey } from "../../integrations/push-collapse-key";
import { readFirebaseSettings } from "../../integrations/firebase/settings";
import { normalizeWhatsAppRecipient } from "../../integrations/whatsapp";
import { resolveWhatsAppSender, type WhatsAppSender } from "../../integrations/whatsapp-sender";
import {
    claimOrderNotificationDeliveryReceipt,
    createOrderNotificationDeliveryTarget,
    createProviderClientReference,
    markOrderNotificationDeliveryReceiptAccepted,
    markOrderNotificationDeliveryReceiptFailed,
    markOrderNotificationDeliveryReceiptSkipped,
    recordSkippedOrderNotificationDeliveryReceipt,
    returnOrderNotificationDeliveryReceipt,
    settledOrderNotificationDelivery,
    skipUnsentNotificationDeliveries,
    type OrderNotificationDeliveryChannel,
    type OrderNotificationDeliveryReceiptClaim,
    type OrderNotificationDeliveryTarget,
} from "./order-notification-delivery-receipts";
import {
    askAgainAt,
    blockDetailsOf,
    markNotificationProviderBlocked,
    notificationProviderPause,
    resumeNotificationProvider,
} from "./notification-provider-health";
import {
    messageStartedBy,
    ORDER_NOTIFICATION_LABELS,
    type NotificationSubjectType,
    type NotificationType,
    type OutboxNotificationType,
    type OrderNotificationType,
} from "./notification-types";
import { overtakenReason } from "./message-truth";
import { composeOrderEmail, composeOrderSms, composeStaffOrderEmail, readOrderMessageContext, type OrderMessageContext } from "./order-email";
import { notificationsDocument } from "./documents";
import { issuePayLink } from "../order-kernel";
import { getNotificationChannels, getOrderWhatsAppTemplateSettings } from "./channel-settings";
import { getNotificationTemplates } from "./notification-templates.service";
import { deliverWebPush, pushAddresses, readPushSubscriptions, sendAppPush, sendWebPushNotification, webPushPayload, webPushSender } from "./web-push";
import { retryIdempotentWrite } from "../../utils/transient-d1";
import { isQualifiedProviderId } from "@scalius/shared/plugins/providers/kinds";

/** An order notification passes `orderId`; other subjects pass their type and id. */
export interface DeliveryReceiptSubject {
    orderId?: string | null;
    subjectType?: NotificationSubjectType;
    subjectId?: string;
    /** A staff push: skipped while its channel is blocked, never held (the staff bell already has the fact). */
    neverHeld?: boolean;
}

interface OrderNotificationData {
    id: string;
    customerName: string;
    notificationType?: OrderNotificationType;
}

interface OrderNotificationOptions {
    encryptionKey?: string;
    env?: EmailRuntimeContext["env"];
    outboxId?: string;
    /** The app providers a saved SMS or email choice may name. */
    appProviders?: AppProviders;
    /** What wrote the outbox row (`messageStartedBy`). */
    source?: string;
    /**
     * The order's message context, read at most once for every channel of one
     * dispatch (`readOrderContextOnce`). Without it each sender reads its own.
     */
    orderContext?: () => Promise<OrderMessageContext>;
    /** The store's email settings, read at most once for every email of one dispatch (`readEmailSettingsOnce`). */
    emailSettings?: () => Promise<EmailRuntimeSettings>;
    /**
     * Whether the page of a payment link would take money for the order now: the caller asks
     * the one rule every payment surface asks. Without it, no message offers paying online.
     */
    takesOnlinePayment?: () => Promise<boolean>;
    /** The channels on which an earlier message of the order is still to go: this one waits there. */
    waitsOn?: WaitsOn;
    /** This message waited before (a blocked channel, an earlier one's turn). */
    waited?: boolean;
}

/** Whether a message waits on a channel for an earlier one of its order. */
export type WaitsOn = (channel: string) => boolean;

/** Takes the channels a message waits on out of `channels`, each with its `waits` outcome. */
export function channelsInTurn(channels: readonly string[], waitsOn: WaitsOn | undefined): { now: string[]; waiting: OrderNotificationChannelOutcome[] } {
    const waiting = channels.filter((channel) => waitsOn?.(channel));
    return {
        now: channels.filter((channel) => !waiting.includes(channel)),
        waiting: waiting.map((channel) => ({ channel: channel as OrderNotificationDeliveryChannel, provider: channel, recipientMasked: "", status: "waits", retryable: false })),
    };
}

/** One dispatch's email settings, read on the first email it sends. */
export function readEmailSettingsOnce(
    db: Database,
    options: Pick<OrderNotificationOptions, "env" | "encryptionKey" | "appProviders">,
): () => Promise<EmailRuntimeSettings> {
    return once(() => getEmailRuntimeSettings({ db, env: options.env, encryptionKey: options.encryptionKey, appProviders: options.appProviders }));
}

async function emailRuntime(db: Database, options: OrderNotificationOptions): Promise<EmailRuntimeContext> {
    const runtime: EmailRuntimeContext = { db, env: options.env, encryptionKey: options.encryptionKey, appProviders: options.appProviders };
    return options.emailSettings ? { ...runtime, settings: await options.emailSettings() } : runtime;
}

/**
 * One dispatch's order message context, read on first use (after a target is
 * claimed: a retry whose receipts are all settled never reads the order).
 */
function readOrderContextOnce(
    db: Database,
    input: { orderId: string; name: string; type: OrderNotificationType; data?: Record<string, unknown>; storefrontUrl?: string },
): () => Promise<OrderMessageContext> {
    return once(() => readOrderMessageContext(input, db));
}

interface AdminPushOptions {
    outboxId?: string;
}

export interface OrderNotificationChannelOutcome {
    channel: OrderNotificationDeliveryChannel;
    provider: string;
    recipientMasked: string;
    /**
     * `held`: the channel is blocked for the store's own setup, so the message waits (held-notifications.ts).
     * `waits`: an earlier message of the order is still to go there, the order it was given on is not placed yet,
     * or the sender named a time from which it takes this one (`until`).
     */
    status: "accepted" | "delivered" | "skipped" | "failed" | "held" | "waits";
    providerMessageId?: string | null;
    providerStatus?: string | null;
    error?: string;
    retryable: boolean;
    /** With `waits`: the sender takes this one message again from then on (epoch seconds). */
    until?: number;
}

export interface OrderNotificationDispatchResult {
    outcomes: OrderNotificationChannelOutcome[];
    hasRetryableFailure: boolean;
}

/** What a send answers: the message was taken (by `provider`, when the channel has several). Not taken, it throws. */
export interface DeliverySent extends MessageSent {
    provider?: string;
}

const EMPTY_DISPATCH_RESULT: OrderNotificationDispatchResult = {
    outcomes: [],
    hasRetryableFailure: false,
};

const MAX_ORDER_NOTIFICATION_DELIVERY_ATTEMPTS = 8;

const CUSTOMER_CHANNELS = new Set(["email", "sms", "whatsapp", "push"]);

/** The skipped-receipt reason when every customer channel is off for the event. */
export const NOTIFICATION_TURNED_OFF = "notification_turned_off";

/** The dashboard order page (BETTER_AUTH_URL is the dashboard origin from Platform settings). */
export function resolveDashboardOrderLink(env: object | undefined, orderId: string): string | null {
    return resolveDashboardLink(env, `/admin/orders/${encodeURIComponent(orderId)}`);
}

function credentialEncryptionKeyFromEnv(env: Env): string | undefined {
    const source = env as unknown as Record<string, unknown>;
    return source.CREDENTIAL_ENCRYPTION_KEY as string | undefined;
}

/**
 * Sends push notifications to active admin devices about an order.
 * When an outbox id is provided, each FCM token is guarded by a durable
 * delivery receipt so retries skip tokens already accepted by FCM.
 */
export async function sendOrderNotification(
    db: Database,
    order: OrderNotificationData,
    env: Env,
    // Unused: the push link is resolved from the composed dashboard origin.
    _requestUrl: string,
    options: AdminPushOptions = {},
): Promise<OrderNotificationDispatchResult> {
    const notificationType = order.notificationType ?? "order_created";
    // The notification opens the dashboard order page, so the link must be
    // the dashboard origin (BETTER_AUTH_URL from Platform settings), never
    // the API origin or the current request origin. FCM requires an
    // absolute HTTPS link; when the dashboard origin is not configured the
    // link is omitted and the service worker falls back to the order list.
    const orderViewLink = resolveDashboardOrderLink(env, order.id);
    const customerName = order.customerName || "Unknown Customer";
    const label = ORDER_NOTIFICATION_LABELS[notificationType] ?? "Order Update";
    return sendAdminPush(db, env, {
        outboxId: options.outboxId,
        receipt: { orderId: order.id, notificationType },
        setupRecipient: `firebase-setup:${order.id}:${notificationType}`,
        logLabel: `order ${order.id}`,
        title: notificationType === "order_created" ? "New Order Created!" : label,
        // Staff never see an order's internal id; the link opens the order.
        body: `${label} from ${customerName}. Click to view.`,
        link: orderViewLink,
        data: {
            orderId: order.id,
            customerName,
            notificationType,
        },
    });
}

/** Where a staff push lands and what its delivery receipts are keyed by. */
export interface AdminPushSpec {
    outboxId?: string;
    receipt: DeliveryReceiptSubject & { notificationType: Extract<NotificationType, StaffPushType> };
    /** Receipt recipient for a setup failure (one per outbox row). */
    setupRecipient: string;
    /** Ids only, for logs. */
    logLabel: string;
    title: string;
    body: string;
    /** Absolute dashboard link, or null to let the service worker open the dashboard. */
    link: string | null;
    data: Record<string, string>;
}

/**
 * A best-effort system notice pushed to each authorized active admin device (no
 * outbox row, so no per-token receipts): for facts with no order subject,
 * such as a webhook endpoint turned off after sustained failure. Firebase
 * devices and Web Push browsers both get it; either may be absent. With
 * `userId` it goes to that person's devices only. Returns how many devices'
 * push services took it.
 */
export async function sendAdminPushNotice(db: Database, env: Env, notice: AdminPushNotice): Promise<number> {
    const permission = staffPushPermission(notice.data.notificationType);
    const [firebase, browsers] = await Promise.all([
        sendAdminFcmNotice(db, env, notice, permission),
        sendStaffWebPushNotice(db, env, notice, permission).catch(() => 0),
    ]);
    return firebase + browsers;
}

export interface AdminPushNotice {
    title: string;
    body: string;
    link: string | null;
    data: StaffPushData;
    /** One staff member (still held to the notice's permission); absent, everyone who has it. */
    userId?: string;
    /** A newer notice with the same tag replaces this one on the device. */
    tag?: string;
}

async function sendStaffWebPushNotice(
    db: Database,
    env: Env,
    notice: AdminPushNotice,
    permission: StaffPermissionRequirement,
): Promise<number> {
    const sender = await webPushSender(env);
    if (!sender) return 0;
    // Like Shopify's app: a staff phone gets the push even while a dashboard is open elsewhere
    // (a sleeping laptop's socket must never silence it).
    const result = await sendWebPushNotification(db, sender, {
        audience: "staff", requiredPermission: permission, ...(notice.userId ? { userIds: [notice.userId] } : {}),
    }, {
        title: notice.title.slice(0, 120),
        body: notice.body.slice(0, 500),
        ...(notice.link ? { url: notice.link } : {}),
        ...(notice.tag ? { tag: notice.tag } : {}),
    });
    return result.sent;
}

async function sendAdminFcmNotice(
    db: Database,
    env: Env,
    notice: AdminPushNotice,
    permission: StaffPermissionRequirement,
): Promise<number> {
    let serviceAccountJson: string | undefined;
    try {
        const firebase = await readFirebaseSettings(db, credentialEncryptionKeyFromEnv(env));
        // Firebase never set up: nothing to send and nothing to record (as sendAdminFcmPush).
        if (!firebase.serviceAccountStored) return 0;
        serviceAccountJson = firebase.serviceAccountJson;
    } catch {
        return 0;
    }
    // Best effort (no outbox row, no receipts): a saved account that cannot be
    // used still records its setup failure, so `push:fcm` shows it until the
    // Firebase settings are saved again.
    try {
        const messaging = getFirebaseAdminMessaging(env, serviceAccountJson);
        const tokens = (await db
            .select({ token: adminFcmTokens.token })
            .from(adminFcmTokens)
            .where(and(eq(adminFcmTokens.isActive, true), staffPermissionSql(adminFcmTokens.userId, permission),
                notice.userId ? eq(adminFcmTokens.userId, notice.userId) : undefined)))
            .map((row) => row.token);
        if (tokens.length === 0) return 0;
        const answers = await messaging.sendEachForMulticast({
            notification: { title: notice.title, body: notice.body },
            ...(notice.link ? { webpush: { fcmOptions: { link: notice.link } } } : {}),
            data: { ...notice.data, ...(notice.link ? { link: notice.link } : {}) },
            ...(notice.tag ? { collapseKey: notice.tag } : {}),
            tokens,
        });
        await afterFcmAnswers(db, tokens, answers);
        return answers.filter((answer) => !answer.error).length;
    } catch (error: unknown) {
        const failure = sendFailureOf(error);
        if (failure.category === "misconfigured") await blockChannel(db, { channel: "push", provider: "fcm", reason: failure.message });
        console.warn("[Notifications] Admin push notice was not sent:", failure.message);
        return 0;
    }
}

/** A dashboard page as a full link, under the path the dashboard is served at; null while its address is not set up. */
export function resolveDashboardLink(env: object | undefined, path: string): string | null {
    const address = (env as { BETTER_AUTH_URL?: unknown } | undefined)?.BETTER_AUTH_URL;
    return joinPlatformUrl(normalizeDashboardUrl(typeof address === "string" ? address.trim() : ""), path) || null;
}

/**
 * Sends one push to each authorized active admin device: Firebase devices and Web
 * Push browsers. When an outbox id is provided, each device is guarded by a
 * durable delivery receipt so retries skip devices that already took it.
 */
export async function sendAdminPush(
    db: Database,
    env: Env,
    spec: AdminPushSpec,
): Promise<OrderNotificationDispatchResult> {
    const permission = staffPushPermission(spec.receipt.notificationType);
    // The dispatcher recorded the staff alert (`recordStaffAlert`) before any staff channel.
    const [fcm, web] = await Promise.all([sendAdminFcmPush(db, env, spec, permission), sendStaffWebPush(db, env, spec, permission)]);
    return buildDispatchResult([...fcm.outcomes, ...web]);
}

/**
 * The Web Push part of a staff push: one receipt per browser (keyed by its
 * subscription id) when the push has an outbox row. Without a master secret
 * or an https dashboard origin, or without a subscribed browser, nothing.
 */
async function sendStaffWebPush(db: Database, env: Env, spec: AdminPushSpec, permission: StaffPermissionRequirement): Promise<OrderNotificationChannelOutcome[]> {
    const outcomes: OrderNotificationChannelOutcome[] = [];
    try {
        // A Worker that cannot sign reads nothing.
        const sender = await webPushSender(env);
        if (!sender) return [];
        // Conversation retries keep the first fanout's users, including after
        // reassignment. Current resource permission still gates every device.
        const subscriptions = await readPushSubscriptions(db, sender.addresses, {
            audience: "staff", requiredPermission: permission,
            ...(spec.outboxId && spec.receipt.notificationType === "conversation_message" ? { staffAlertId: spec.outboxId } : {}),
        });
        if (subscriptions.length === 0) return [];
        const payload = webPushPayload({
            title: spec.title.slice(0, 120),
            body: spec.body.slice(0, 500),
            ...(spec.link ? { url: spec.link } : {}),
            ...(spec.outboxId ? { tag: `evt:${spec.outboxId}` } : {}),
        });
        const receiptFields = { ...spec.receipt, channel: "push" as const, provider: "webpush" };
        for (const subscription of subscriptions) {
            const masked = `web-push-${subscription.id.slice(4, 10)}`;
            if (!spec.outboxId) {
                const outcome = await deliverWebPush(db, sender, subscription, payload, { staffRequirement: permission });
                outcomes.push({ channel: "push", provider: "webpush", recipientMasked: masked, status: outcome === "sent" ? "accepted" : "skipped", retryable: false });
                continue;
            }
            const target = await createOrderNotificationDeliveryTarget({ outboxId: spec.outboxId, ...receiptFields, recipient: subscription.id, recipientMasked: masked });
            const claim = await claimOrderNotificationDeliveryReceipt(db, target);
            if (!claim.claimed) {
                outcomes.push(outcomeFromUnclaimedReceipt(target, claim.reason));
                continue;
            }
            const outcome = await deliverWebPush(db, sender, subscription, payload, { staffRequirement: permission, topic: pushCollapseKey(spec.outboxId) });
            const result = { provider: "webpush", rawStatus: outcome };
            outcomes.push(outcome === "sent"
                ? await markAcceptedOutcome(db, target, claim.receipt, result)
                : outcome === "retry"
                    ? await markFailedOutcome(db, target, claim.receipt, new ProviderError("retryable", "web_push_retry"))
                    : await markSkippedOutcome(db, target, claim.receipt, `web_push_${outcome}`, outcome));
        }
        return outcomes;
    } catch (error: unknown) {
        console.error(`[Notifications] Web Push failed for ${spec.logLabel}:`, error instanceof Error ? error.name : "unknown");
        return [...outcomes, { channel: "push", provider: "webpush", recipientMasked: "unknown", status: "failed", error: "web_push_dispatch_failed", retryable: true }];
    }
}

async function sendAdminFcmPush(
    db: Database,
    env: Env,
    spec: AdminPushSpec,
    permission: StaffPermissionRequirement,
): Promise<OrderNotificationDispatchResult> {
    const outcomes: OrderNotificationChannelOutcome[] = [];
    const options = { outboxId: spec.outboxId };
    const receiptFields = { ...spec.receipt, channel: "push" as const, provider: "fcm", neverHeld: true };

    try {
        let serviceAccountJson: string | undefined;
        try {
            const firebase = await readFirebaseSettings(db, credentialEncryptionKeyFromEnv(env));
            // Firebase never set up is not a provider failure: no receipt, no
            // health marker, no log. A saved but unusable account still blocks below.
            if (!firebase.serviceAccountStored) return EMPTY_DISPATCH_RESULT;
            serviceAccountJson = firebase.serviceAccountJson;
        } catch (e: unknown) {
            console.warn(
                "Failed to read the Firebase service account from settings; admin push is unavailable:",
                e,
            );
        }
        if (options.outboxId) {
            const blocked = await pausedDelivery({
                db,
                outboxId: options.outboxId,
                ...receiptFields,
                recipient: spec.setupRecipient,
                recipientMasked: "admin-fcm",
            });
            if (blocked) {
                outcomes.push(blocked);
                return buildDispatchResult(outcomes);
            }
        }

        const messaging = getFirebaseAdminMessaging(env, serviceAccountJson);
        const tokensSnapshot = await db
            .select({ token: adminFcmTokens.token })
            .from(adminFcmTokens)
            .where(and(eq(adminFcmTokens.isActive, true), staffPermissionSql(adminFcmTokens.userId, permission),
                spec.outboxId && spec.receipt.notificationType === "conversation_message"
                    ? sql`${adminFcmTokens.userId} IN (SELECT user_id FROM staff_alert_inbox WHERE alert_id = ${spec.outboxId})`
                    : undefined));

        if (tokensSnapshot.length === 0) {
            return EMPTY_DISPATCH_RESULT;
        }

        const tokens = tokensSnapshot.map((t) => t.token);
        const messagePayload = {
            notification: {
                title: spec.title,
                body: spec.body,
            },
            ...(spec.link ? { webpush: { fcmOptions: { link: spec.link } } } : {}),
            data: {
                ...spec.data,
                ...(spec.link ? { link: spec.link } : {}),
                ...(options.outboxId ? { deliveryKey: `${options.outboxId}:push` } : {}),
            },
            // A repeat after a 503 replaces a still-queued first copy on the device.
            ...(options.outboxId ? { collapseKey: pushCollapseKey(options.outboxId) } : {}),
            tokens,
        };

        if (!options.outboxId) {
            await afterFcmAnswers(db, tokens, await messaging.sendEachForMulticast(messagePayload));
            return buildDispatchResult(outcomes);
        }

        const claimedTargets: Array<{
            token: string;
            target: OrderNotificationDeliveryTarget;
            receipt: OrderNotificationDeliveryReceiptClaim;
        }> = [];

        for (const token of tokens) {
            const target = await createOrderNotificationDeliveryTarget({
                outboxId: options.outboxId,
                ...receiptFields,
                recipient: token,
                recipientMasked: maskPushToken(token),
            });
            const claim = await claimOrderNotificationDeliveryReceipt(db, target);
            if (!claim.claimed) {
                outcomes.push(outcomeFromUnclaimedReceipt(target, claim.reason));
                continue;
            }
            claimedTargets.push({ token, target, receipt: claim.receipt });
        }

        if (claimedTargets.length === 0) {
            return buildDispatchResult(outcomes);
        }

        let answers: FcmAnswer[];
        try {
            answers = await messaging.sendEachForMulticast({
                ...messagePayload,
                tokens: claimedTargets.map((entry) => entry.token),
            });
        } catch (error: unknown) {
            // The account's sign-in failed, so no device was sent anything.
            const failure = sendFailureOf(error);
            answers = claimedTargets.map(() => ({ error: failure }));
        }
        for (const [index, { target, receipt }] of claimedTargets.entries()) {
            const { error, messageId } = { messageId: undefined, ...answers[index]! };
            if (!error) {
                outcomes.push(await markAcceptedOutcome(db, target, receipt, { providerRef: messageId, rawStatus: "accepted" }));
                continue;
            }
            const goesAgain = error.category === "retryable" && !error.uncertain;
            outcomes.push(goesAgain
                ? await markFailedOutcome(db, target, receipt, error)
                : await markSkippedOutcome(db, target, receipt, error));
        }
        await afterFcmAnswers(db, claimedTargets.map((entry) => entry.token), answers);

        return buildDispatchResult(outcomes);
    } catch (error: unknown) {
        const failure = sendFailureOf(error);
        console.error(`[Notifications] Push notification failed for ${spec.logLabel}:`, failure.message);
        const refused = failure.category === "misconfigured";
        if (refused) await blockChannel(db, { channel: "push", provider: "fcm", reason: failure.message });
        if (options.outboxId && refused) {
            outcomes.push(await recordSkippedDelivery({
                db,
                outboxId: options.outboxId,
                ...receiptFields,
                recipient: spec.setupRecipient,
                recipientMasked: "admin-fcm",
                reason: failure.message,
            }));
            return buildDispatchResult(outcomes);
        }
        return buildDispatchResult([
            ...outcomes,
            {
                channel: "push",
                provider: "fcm",
                recipientMasked: "admin-fcm",
                status: refused ? "skipped" : "failed",
                error: failure.message,
                retryable: Boolean(options.outboxId) && !refused,
            },
        ]);
    }
}

/**
 * After a push: devices FCM no longer knows are switched off, and an account
 * FCM refused for every device pauses the channel (for one device among
 * others, only that device belongs to another project).
 */
async function afterFcmAnswers(db: Database, tokens: readonly string[], answers: readonly FcmAnswer[]): Promise<void> {
    const gone = tokens.filter((_, index) => answers[index]?.error?.code === FCM_DEVICE_GONE);
    if (gone.length > 0) await deactivateFcmTokens(db, gone);
    const refusal = answers.find((answer) => answer.error?.category === "misconfigured")?.error;
    if (refusal && answers.every((answer) => answer.error)) {
        await blockChannel(db, { channel: "push", provider: "fcm", reason: refusal.message });
    }
}

/**
 * Dispatches order notifications to all enabled customer channels.
 * When an outbox id is provided, each logical channel target is fenced by a
 * durable receipt so partial retries do not duplicate already-accepted sends.
 */
export async function sendOrderNotificationEmail(
    email: string | null | undefined,
    name: string,
    orderId: string,
    type: OrderNotificationType,
    data: Record<string, unknown> | undefined,
    db: Database,
    options: OrderNotificationOptions = {},
): Promise<OrderNotificationDispatchResult> {
    const outcomes: OrderNotificationChannelOutcome[] = [];
    // The order's facts, read once on first use: the recipient when the caller
    // passed none, the phone for SMS and WhatsApp, then the message itself.
    // The store's templates are read only after a target is claimed.
    const context = options.orderContext ?? readOrderContextOnce(db, {
        orderId, name, type, data,
        storefrontUrl: typeof options.env?.STOREFRONT_URL === "string" ? options.env.STOREFRONT_URL : undefined,
    });
    // A dispatcher that shares the context passes no address: it is the order's own.
    if (email === undefined && options.orderContext) {
        try {
            email = (await context()).contact.email;
        } catch (error: unknown) {
            console.error(`[Notifications] Order details for ${type} (order ${orderId}) could not be read: ${compactProviderLogDetail(error)}`);
            return buildDispatchResult([{ channel: "email", provider: "email", recipientMasked: "unknown", status: "failed", error: "order_details_unavailable", retryable: true }]);
        }
    }

    // (Read after the shared context, whose batch already holds the notifications document.)
    // Every buyer notification, including the support-request acknowledgement,
    // defaults to email; the merchant's saved channels override it.
    let enabledChannels = ["email"];
    try {
        enabledChannels = (await getNotificationChannels(db))[type] ?? enabledChannels;
    } catch (channelError: unknown) {
        console.warn("[Notifications] Failed to check channel preferences, defaulting to email:", channelError);
    }

    // The buyer's language (the order's presence), and the merchant's version in it when there is one.
    const templates = once(async () => {
        const { language, locale } = await context();
        return (await getNotificationTemplates(db, language, { locale })).templates;
    });
    const smsMessage = async () => composeOrderSms(await context(), (await templates()).sms[type].body);

    const outboxId = options.outboxId;
    // The order's phone for SMS and WhatsApp (null: placed without one), from the one context read.
    const orderPhone = async () => (await context()).contact.phone;

    // An order placed without a phone (the shared contact rule then required
    // its email) hears by email where the merchant chose SMS or WhatsApp.
    if (
        email
        && !enabledChannels.includes("email")
        && enabledChannels.some((channel) => channel === "sms" || channel === "whatsapp")
        && !(await orderPhone().catch(() => "unknown"))
    ) {
        enabledChannels = ["email", ...enabledChannels];
    }

    // The merchant turned this message off: the order's log says so ("Not sent")
    // instead of showing the message as sent.
    if (outboxId && !enabledChannels.some((channel) => CUSTOMER_CHANNELS.has(channel))) {
        outcomes.push(await recordSkippedDelivery({
            db,
            outboxId,
            orderId,
            notificationType: type,
            channel: "email",
            provider: "email",
            recipient: email || `missing-email:${orderId}`,
            recipientMasked: email ? maskEmail(email) : "missing-email",
            reason: NOTIFICATION_TURNED_OFF,
        }));
        return buildDispatchResult(outcomes);
    }
    // What it says stopped being true while it waited: the order's log says why it did not go.
    // (The dispatcher's context is read by now; a caller that brings its own address judges for itself.)
    const overtaken = outboxId && options.orderContext ? (await context()).overtaken : null;
    if (outboxId && overtaken) {
        const channels = enabledChannels.filter((channel) => CUSTOMER_CHANNELS.has(channel)) as OrderNotificationDeliveryChannel[];
        const reason = overtakenReason(overtaken);
        await skipUnsentNotificationDeliveries(db, { outboxId, orderId, notificationType: type }, channels, reason);
        return buildDispatchResult(channels.map((channel) => ({ channel, provider: channel, recipientMasked: "not-sent", status: "skipped", providerStatus: reason, retryable: false })));
    }
    const turn = channelsInTurn(enabledChannels, options.waitsOn);
    enabledChannels = turn.now;
    outcomes.push(...turn.waiting);

    if (enabledChannels.includes("email")) {
        const composeEmail = async () => {
            const facts = await context();
            // The email that offers paying carries a link of its own, the same at every try: only its hash is ever stored.
            // None while staff have the order's links turned off.
            const link = facts.payable && facts.facts.origin && await options.takesOnlinePayment?.() ? await issuePayLink(db, { orderId, for: "message", ...(outboxId && options.encryptionKey ? { message: { id: outboxId, secret: options.encryptionKey } } : {}) }) : null;
            const payLink = link ? `${facts.facts.origin}${link.path}` : null;
            return composeOrderEmail(facts, (await templates()).email[type], payLink);
        };

        if (!email) {
            if (outboxId) {
                outcomes.push(await recordSkippedDelivery({
                    db,
                    outboxId,
                    orderId,
                    notificationType: type,
                    channel: "email",
                    provider: "email",
                    recipient: `missing-email:${orderId}`,
                    recipientMasked: "missing-email",
                    reason: "missing_email_recipient",
                }));
            }
        } else if (outboxId) {
            const blocked = await pausedDelivery({
                db,
                outboxId,
                orderId,
                notificationType: type,
                channel: "email",
                provider: "email",
                recipient: email,
                recipientMasked: maskEmail(email),
            });
            if (blocked) {
                outcomes.push(blocked);
            } else {
                outcomes.push(await dispatchWithReceipt({
                    db,
                    outboxId,
                    orderId,
                    notificationType: type,
                    channel: "email",
                    provider: "email",
                    recipient: email,
                    recipientMasked: maskEmail(email),
                    send: async (target) => sendEmail({
                        purpose: "order",
                        startedBy: messageStartedBy(type, options.source),
                        ...await composeEmail(),
                        to: email,
                        idempotencyKey: target.receiptKey,
                    }, await emailRuntime(db, options)),
                }));
            }
        } else {
            try {
                await sendEmail({
                    purpose: "order",
                    startedBy: messageStartedBy(type, options.source),
                    ...await composeEmail(),
                    to: email,
                }, await emailRuntime(db, options));
            } catch (emailError: unknown) {
                console.error(`[Notifications] Email failed for ${type} (order ${orderId}):`, emailError);
            }
        }
    }

    if (enabledChannels.includes("sms")) {
        try {
            const { getActiveSmsProvider, getSmsProviderReadiness } = await import("../../integrations/sms");
            const customerPhone = await orderPhone();

            if (!customerPhone) {
                if (outboxId) {
                    outcomes.push(await recordSkippedDelivery({
                        db,
                        outboxId,
                        orderId,
                        notificationType: type,
                        channel: "sms",
                        provider: "sms",
                        recipient: `missing-phone:${orderId}`,
                        recipientMasked: "missing-phone",
                        reason: "missing_sms_recipient",
                    }));
                }
            } else {
                const smsReadiness = await getSmsProviderReadiness(db, options.encryptionKey, options.appProviders);
                const smsProvider = isReady(smsReadiness) ? await getActiveSmsProvider(db, options.encryptionKey, options.appProviders) : null;

                if (!smsProvider) {
                    const reason = smsNotReadyReason(smsReadiness);
                    if (outboxId) {
                        outcomes.push(await notReadyDelivery({
                            db,
                            outboxId,
                            orderId,
                            notificationType: type,
                            channel: "sms",
                            provider: smsReadiness.activeProvider ?? "sms",
                            recipient: `sms-setup:${orderId}:${type}`,
                            recipientMasked: "sms-setup",
                            reason,
                        }));
                    } else {
                        console.warn(
                            `[Notifications] SMS channel enabled for ${type} but provider is not ready: ${compactProviderLogDetail(reason)}`,
                        );
                    }
                } else {
                    const providerName = smsProvider.id;

                    if (outboxId) {
                        const blocked = await pausedDelivery({
                            db,
                            outboxId,
                            orderId,
                            notificationType: type,
                            channel: "sms",
                            provider: providerName,
                            recipient: customerPhone,
                            recipientMasked: maskPhone(customerPhone),
                        });
                        if (blocked) {
                            outcomes.push(blocked);
                        } else {
                            outcomes.push(await dispatchWithReceipt({
                                db,
                                outboxId,
                                orderId,
                                notificationType: type,
                                channel: "sms",
                                provider: providerName,
                                recipient: customerPhone,
                                recipientMasked: maskPhone(customerPhone),
                                send: async (target) => smsProvider.send({
                                    to: customerPhone,
                                    text: await smsMessage(),
                                    idempotencyKey: createProviderClientReference(target),
                                }, {}),
                            }));
                        }
                    } else {
                        await smsProvider.send({ to: customerPhone, text: await smsMessage() }, {});
                    }
                }
            }
        } catch (smsError: unknown) {
            console.error(`[Notifications] SMS dispatch failed for ${type} (order ${orderId}): ${compactProviderLogDetail(smsError)}`);
            if (outboxId) {
                outcomes.push({
                    channel: "sms",
                    provider: "sms",
                    recipientMasked: "unknown",
                    status: "failed",
                    error: normalizeError(smsError),
                    retryable: true,
                });
            }
        }
    }

    if (enabledChannels.includes("whatsapp")) {
        try {
            const customerPhone = await orderPhone();

            if (!customerPhone) {
                if (outboxId) {
                    outcomes.push(await recordSkippedDelivery({
                        db,
                        outboxId,
                        orderId,
                        notificationType: type,
                        channel: "whatsapp",
                        provider: "whatsapp",
                        recipient: `missing-whatsapp-phone:${orderId}`,
                        recipientMasked: "missing-phone",
                        reason: "missing_whatsapp_recipient",
                    }));
                }
            } else {
                let whatsappRecipient: string | null = null;
                try {
                    whatsappRecipient = normalizeWhatsAppRecipient(customerPhone);
                } catch {
                    if (outboxId) {
                        outcomes.push(await recordSkippedDelivery({
                            db,
                            outboxId,
                            orderId,
                            notificationType: type,
                            channel: "whatsapp",
                            provider: "whatsapp",
                            recipient: `invalid-whatsapp-phone:${orderId}`,
                            recipientMasked: maskPhone(customerPhone),
                            reason: "invalid_whatsapp_recipient",
                        }));
                    }
                }

                if (whatsappRecipient) {
                    const sender = await resolveWhatsAppSender(db, { encryptionKey: options.encryptionKey, appProviders: options.appProviders });
                    if (!sender.ready) {
                        const providerName = sender.provider;
                        if (outboxId) {
                            outcomes.push(await notReadyDelivery({
                                db,
                                outboxId,
                                orderId,
                                notificationType: type,
                                channel: "whatsapp",
                                provider: providerName,
                                recipient: `whatsapp:${whatsappRecipient}`,
                                recipientMasked: maskPhone(customerPhone),
                                reason: sender.unreadableKey ? SAVED_KEY_UNREADABLE : providerName === "whatsapp" ? "missing_whatsapp_credentials" : "whatsapp_provider_not_ready",
                            }));
                        } else {
                            console.warn(`[Notifications] WhatsApp channel enabled for ${type} but the sender is not ready: ${compactProviderLogDetail(sender.reason)}`);
                        }
                    } else {
                        const providerName = sender.provider;
                        const orderTemplate = await getOrderWhatsAppTemplateSettings(db);
                        const send = async (idempotencyKey?: string) => sendOrderWhatsAppTemplate({
                            sender,
                            template: orderTemplate,
                            orderNumber: (await context()).variables.order_number ?? `#${orderId}`,
                            notificationType: type,
                            customerName: (await context()).variables.customer_name || name,
                            customerPhone,
                            data,
                            idempotencyKey,
                        });

                        if (outboxId) {
                            const blocked = await pausedDelivery({
                                db,
                                outboxId,
                                orderId,
                                notificationType: type,
                                channel: "whatsapp",
                                provider: providerName,
                                recipient: `whatsapp:${whatsappRecipient}`,
                                recipientMasked: maskPhone(customerPhone),
                            });
                            if (blocked) {
                                outcomes.push(blocked);
                            } else {
                                outcomes.push(await dispatchWithReceipt({
                                    db,
                                    outboxId,
                                    orderId,
                                    notificationType: type,
                                    channel: "whatsapp",
                                    provider: providerName,
                                    recipient: `whatsapp:${whatsappRecipient}`,
                                    recipientMasked: maskPhone(customerPhone),
                                    send: async (target) => send(createProviderClientReference(target)),
                                }));
                            }
                        } else {
                            await send();
                        }
                    }
                }
            }
        } catch (whatsappError: unknown) {
            console.error(`[Notifications] WhatsApp dispatch failed for ${type} (order ${orderId}): ${compactProviderLogDetail(whatsappError)}`);
            if (outboxId) {
                outcomes.push({
                    channel: "whatsapp",
                    provider: "whatsapp",
                    recipientMasked: "unknown",
                    status: "failed",
                    error: normalizeError(whatsappError),
                    retryable: true,
                });
            }
        }
    }

    if (enabledChannels.includes("push")) {
        outcomes.push(...await sendOrderWebPush({
            db,
            env: options.env,
            appProviders: options.appProviders,
            orderId,
            type,
            customerId: async () => (await context()).contact.customerId,
            receipt: outboxId ? { outboxId } : null,
            message: async () => {
                const message = await context();
                return {
                    title: (message.variables.store_name || ORDER_NOTIFICATION_LABELS[type] || "Order update").slice(0, 120),
                    body: (await smsMessage()).slice(0, 500),
                    // The order's page in the presence it was placed on (`/bn/account/...`).
                    path: message.path,
                };
            },
        }));
    }

    return buildDispatchResult(outcomes);
}

/**
 * A buyer's order notification as a push: the order's page as the link, the
 * SMS text (the store's language and template) as the words. With Web Push
 * (the default): every browser the order's customer subscribed on their
 * account page, one receipt each; a buyer without a subscribed browser, or a
 * Worker that cannot sign, sends nothing and records nothing. With an app
 * push provider: one send to the customer id, one receipt. A guest order has
 * no push.
 */
async function sendOrderWebPush(options: {
    db: Database;
    env: OrderNotificationOptions["env"];
    appProviders: AppProviders | undefined;
    orderId: string;
    type: OrderNotificationType;
    /** The order's account (null for a guest order). */
    customerId: () => Promise<string | null>;
    receipt: { outboxId: string } | null;
    message: () => Promise<{ title: string; body: string; path: string }>;
}): Promise<OrderNotificationChannelOutcome[]> {
    const { db, orderId, type } = options;
    const outcomes: OrderNotificationChannelOutcome[] = [];
    try {
        const customerId = await options.customerId();
        if (!customerId) return [];
        const { pushProvider } = await notificationsDocument.read(db);
        if (isQualifiedProviderId(pushProvider)) {
            const { path, ...message } = await options.message();
            const notification = { ...message, url: `${path}/account/orders/${encodeURIComponent(orderId)}` };
            const send = async (idempotencyKey?: string) =>
                sendAppPush(options.appProviders, pushProvider, { audience: "customer", to: [customerId], notification, ...(idempotencyKey ? { idempotencyKey } : {}) });
            if (!options.receipt) {
                await send();
                return [];
            }
            return [await dispatchWithReceipt({
                db,
                outboxId: options.receipt.outboxId,
                orderId,
                notificationType: type,
                channel: "push",
                provider: pushProvider,
                recipient: `push-app:${customerId}`,
                recipientMasked: "push-app",
                send: async (target) => send(createProviderClientReference(target)),
            })];
        }
        const env = (options.env ?? {}) as Record<string, unknown>;
        const subscriptions = await readPushSubscriptions(db, pushAddresses(env), { audience: "customer", customerIds: [customerId] });
        if (subscriptions.length === 0) return [];
        const sender = await webPushSender(env);
        if (!sender) return [];
        const { path, ...message } = await options.message();
        const payload = webPushPayload({
            ...message,
            url: `${path}/account/orders/${encodeURIComponent(orderId)}`,
            tag: `order:${orderId}`.slice(0, 64),
        });
        for (const subscription of subscriptions) {
            const masked = `web-push-${subscription.id.slice(4, 10)}`;
            if (!options.receipt) {
                await deliverWebPush(db, sender, subscription, payload, { urgency: "high" });
                continue;
            }
            const target = await createOrderNotificationDeliveryTarget({
                outboxId: options.receipt.outboxId,
                orderId,
                notificationType: type,
                channel: "push",
                provider: "webpush",
                recipient: subscription.id,
                recipientMasked: masked,
            });
            const claim = await claimOrderNotificationDeliveryReceipt(db, target);
            if (!claim.claimed) {
                outcomes.push(outcomeFromUnclaimedReceipt(target, claim.reason));
                continue;
            }
            const outcome = await deliverWebPush(db, sender, subscription, payload, { urgency: "high", topic: pushCollapseKey(options.receipt.outboxId) });
            const result = { provider: "webpush", rawStatus: outcome };
            outcomes.push(outcome === "sent"
                ? await markAcceptedOutcome(db, target, claim.receipt, result)
                : outcome === "retry"
                    ? await markFailedOutcome(db, target, claim.receipt, new ProviderError("retryable", "web_push_retry"))
                    : await markSkippedOutcome(db, target, claim.receipt, `web_push_${outcome}`, outcome));
        }
        return outcomes;
    } catch (error: unknown) {
        console.error(`[Notifications] Web Push failed for ${type} (order ${orderId}):`, error instanceof Error ? error.name : "unknown");
        return [...outcomes, { channel: "push", provider: "webpush", recipientMasked: "unknown", status: "failed", error: "web_push_dispatch_failed", retryable: true }];
    }
}

/** One staff channel's part of an order notification: its result, or what it threw. */
export interface OrderStaffChannelResult {
    channel: "admin push" | "staff email";
    result?: OrderNotificationDispatchResult;
    error?: unknown;
}

/**
 * The staff side of one order notification, in order: the staff alert,
 * recorded once when any staff channel is on for the event (new-order email
 * recipients are their own channel), then the staff push and the new-order
 * staff emails. A failed settings read or alert record throws before any
 * staff channel is tried; each channel's own failure comes back with it.
 */
export async function sendOrderStaffNotifications(
    db: Database,
    env: Env,
    order: Omit<OrderNotificationData, "customerName"> & {
        notificationType: OrderNotificationType;
        /** The buyer's name for the staff push; without it, the shared order context's (read only by the channel that needs it). */
        customerName?: string;
    },
    options: OrderNotificationOptions & {
        /** Staff push needs Platform's API origin; told when it is missing (the push is then not sent). */
        onAdminPushSkipped?: () => void;
    } = {},
): Promise<OrderStaffChannelResult[]> {
    const customerName = async () => order.customerName
        ?? (options.orderContext ? (await options.orderContext()).variables.customer_name : "")
        ?? "";
    const settings = await notificationsDocument.read(db);
    const staffChannels = settings.adminChannels[order.notificationType] ?? [];
    await recordStaffAlert(db, { outboxId: options.outboxId, kind: order.notificationType },
        staffChannels.length > 0 || (order.notificationType === "order_created" && settings.staffEmailRecipients.length > 0));

    const results: OrderStaffChannelResult[] = [];
    if (staffChannels.includes("push")) {
        const origin = (env as { PUBLIC_API_BASE_URL?: unknown }).PUBLIC_API_BASE_URL;
        if (typeof origin !== "string" || !origin) {
            options.onAdminPushSkipped?.();
        } else {
            try {
                const pushOrder = { id: order.id, notificationType: order.notificationType, customerName: (await customerName()) || "Customer" };
                results.push({ channel: "admin push", result: await sendOrderNotification(db, pushOrder, env, origin, { outboxId: options.outboxId }) });
            } catch (error: unknown) {
                results.push({ channel: "admin push", error });
            }
        }
    }
    try {
        results.push({ channel: "staff email", result: await sendStaffOrderEmails(db, { ...order, customerName: order.customerName ?? "" }, options) });
    } catch (error: unknown) {
        results.push({ channel: "staff email", error });
    }
    return results;
}

/**
 * Emails every staff recipient from the notifications settings about a new
 * order, after it committed (from the order notification queue). Each
 * recipient is its own delivery receipt, so a retried outbox row never
 * emails the same person twice. A copy that waited goes only while the order
 * still stands as new (`overtaken`). The dispatcher records the staff alert
 * first (`sendOrderStaffNotifications`).
 */
export async function sendStaffOrderEmails(
    db: Database,
    order: { id: string; customerName: string; notificationType: OrderNotificationType },
    options: OrderNotificationOptions = {},
): Promise<OrderNotificationDispatchResult> {
    if (order.notificationType !== "order_created") return EMPTY_DISPATCH_RESULT;
    const recipients = (await notificationsDocument.read(db)).staffEmailRecipients;
    if (recipients.length === 0) return EMPTY_DISPATCH_RESULT;

    // The buyer message's context when the dispatcher shares it: staff emails
    // drop its links and support contacts, so the facts are the same.
    const context = options.orderContext ?? once(() => readOrderMessageContext({
        orderId: order.id,
        name: order.customerName,
        type: order.notificationType,
    }, db));
    const compose = async () =>
        composeStaffOrderEmail(await context(), resolveDashboardOrderLink(options.env, order.id));
    const emailContext = () => emailRuntime(db, options);
    const outcomes: OrderNotificationChannelOutcome[] = [];
    // Cancelled or shipped while it waited, the order is no news to act on any more.
    const overtaken = options.outboxId && options.waited ? (await context()).overtaken : null;

    for (const recipient of recipients) {
        const target = {
            channel: "email" as const,
            provider: "email",
            // Distinct from a customer who uses the same address.
            recipient: `staff:${recipient}`,
            recipientMasked: `staff ${maskEmail(recipient)}`,
        };
        if (!options.outboxId) {
            try {
                await sendEmail({ purpose: "staff", startedBy: messageStartedBy(order.notificationType, options.source), ...await compose(), to: recipient }, await emailContext());
            } catch (error: unknown) {
                console.error(`[Notifications] Staff order email failed for order ${order.id}: ${compactProviderLogDetail(error)}`);
            }
            continue;
        }
        const receipt = { db, outboxId: options.outboxId, orderId: order.id, notificationType: order.notificationType, ...target };
        if (overtaken) {
            outcomes.push(await recordSkippedDelivery({ ...receipt, reason: overtakenReason(overtaken) }));
            continue;
        }
        const blocked = await pausedDelivery(receipt);
        outcomes.push(blocked ?? await dispatchWithReceipt({
            ...receipt,
            send: async (delivery) => sendEmail({
                purpose: "staff",
                startedBy: messageStartedBy(order.notificationType, options.source),
                ...await compose(),
                to: recipient,
                idempotencyKey: delivery.receiptKey,
            }, await emailContext()),
        }));
    }
    return buildDispatchResult(outcomes);
}

async function sendOrderWhatsAppTemplate(options: {
    sender: Extract<WhatsAppSender, { ready: true }>;
    template: { templateName: string; languageCode: string };
    orderNumber: string;
    notificationType: OrderNotificationType;
    customerName: string;
    customerPhone: string;
    data?: Record<string, unknown>;
    idempotencyKey?: string;
}): Promise<MessageSent> {
    return options.sender.sendTemplate({
        to: options.customerPhone,
        templateName: options.template.templateName,
        languageCode: options.template.languageCode,
        bodyParameters: buildOrderWhatsAppBodyParameters(options),
        ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    });
}

function buildOrderWhatsAppBodyParameters(options: {
    orderNumber: string;
    notificationType: OrderNotificationType;
    customerName: string;
    data?: Record<string, unknown>;
}): string[] {
    const label = ORDER_NOTIFICATION_LABELS[options.notificationType] ?? "Order Update";
    return [
        templateText(options.customerName, "Customer", 80),
        templateText(options.orderNumber, "order", 80),
        templateText(label, "Order Update", 80),
        templateText(options.data?.trackingId, "-", 120),
    ];
}

function templateText(value: unknown, fallback: string, maxLength: number): string {
    const text = String(value ?? "")
        .replace(/\s+/g, " ")
        .trim();
    const resolved = text || fallback;
    return resolved.length > maxLength ? resolved.slice(0, maxLength) : resolved;
}

/** One channel to one recipient of one outbox row. */
export interface DeliveryReceiptTarget extends DeliveryReceiptSubject {
    db: Database;
    outboxId: string;
    notificationType: OutboxNotificationType;
    channel: OrderNotificationDeliveryChannel;
    provider: string;
    recipient: string;
    recipientMasked: string;
}

export async function dispatchWithReceipt(options: DeliveryReceiptTarget & {
    /** Shares one receipt across outbox rows (`OrderNotificationDeliveryTargetInput.receiptKey`). */
    receiptKey?: string;
    /** Answers once the message was taken; throws a `ProviderError` when it was not. */
    send: (target: OrderNotificationDeliveryTarget) => Promise<DeliverySent>;
    /**
     * Values the message carries that must never be recorded (gift-card codes,
     * licence keys): scrubbed from every provider status and error before it
     * reaches a receipt, an outcome or the outbox.
     */
    redact?: readonly string[];
}): Promise<OrderNotificationChannelOutcome> {
    const target = await createOrderNotificationDeliveryTarget(options);
    const claim = await claimOrderNotificationDeliveryReceipt(options.db, target);
    if (!claim.claimed) {
        return outcomeFromUnclaimedReceipt(target, claim.reason);
    }

    const clean = (text: string) => (options.redact ? redactSecrets(text, options.redact) : text);
    let sent: DeliverySent;
    try {
        sent = await options.send(target);
    } catch (error: unknown) {
        const failure = sendFailureOf(error);
        const { category, message, code, uncertain } = failure;
        return failedSendOutcome(options, target, claim.receipt, new ProviderError(category, clean(message), { code, uncertain }), blockDetailsOf(failure));
    }
    return markAcceptedOutcome(options.db, target, claim.receipt, { ...sent, ...(sent.rawStatus ? { rawStatus: clean(sent.rawStatus) } : {}) });
}

/**
 * What becomes of a message that did not go: refused for the store's own
 * account, or email not set up yet, it blocks the channel and waits; with no
 * other sender set up, refused itself or possibly sent already it ends here;
 * anything else is tried again, at the time its sender named without using up
 * a try, else after the backoff.
 */
async function failedSendOutcome(
    options: DeliveryReceiptTarget,
    target: OrderNotificationDeliveryTarget,
    receipt: OrderNotificationDeliveryReceiptClaim,
    failure: ProviderError,
    details: ReturnType<typeof blockDetailsOf>,
): Promise<OrderNotificationChannelOutcome> {
    const again = failure.category === "retryable" && !failure.uncertain ? askAgainAt(details.until, Math.floor(Date.now() / 1000)) : null;
    if (again !== null) {
        await giveBackReceipt(options.db, target, receipt, failure.message);
        return { channel: target.channel, provider: target.provider, recipientMasked: target.recipientMasked, status: "waits", error: failure.message, retryable: false, until: again };
    }
    if (failure.category === "retryable" && !failure.uncertain) return markFailedOutcome(options.db, target, receipt, failure);
    if (failure.category !== "misconfigured") return markSkippedOutcome(options.db, target, receipt, failure);
    // Every store promises email (the buyer's default channel, the setup's order emails), so it waits to be set up.
    if (failure.code === SENDER_NOT_SET_UP && options.channel !== "email") {
        await endBlock(options);
        return markSkippedOutcome(options.db, target, receipt, failure);
    }
    await blockChannel(options.db, { channel: options.channel, provider: options.provider, reason: failure.message, ...details });
    if (options.neverHeld) return markSkippedOutcome(options.db, target, receipt, failure);
    await giveBackReceipt(options.db, target, receipt, buildProviderBlockedReason(failure.message));
    return heldOutcome(target, failure.message);
}

/** Best effort: a receipt left claimed is free again after its lease. */
async function giveBackReceipt(db: Database, target: OrderNotificationDeliveryTarget, receipt: OrderNotificationDeliveryReceiptClaim, reason: string): Promise<void> {
    await returnOrderNotificationDeliveryReceipt(db, receipt, reason).catch((error: unknown) => {
        console.error(`[Notifications] Failed to return the ${target.channel} receipt:`, error instanceof Error ? error.name : "error");
    });
}

const REDACTED = "[redacted]";
/** Shorter fragments are ordinary words; codes and keys are longer. */
const MIN_REDACTED_LENGTH = 4;

/** Removes each secret value, and each part of a listed value, from a provider text. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
    const needles = new Set<string>();
    for (const secret of secrets) {
        for (const part of [secret, ...secret.split(/[\s,;|]+/)]) {
            const needle = part.trim();
            if (needle.length >= MIN_REDACTED_LENGTH) needles.add(needle);
        }
    }
    let redacted = text;
    // Longest first, so a whole list goes before its parts.
    for (const needle of [...needles].sort((a, b) => b.length - a.length)) {
        redacted = redacted.split(needle).join(REDACTED);
    }
    return redacted;
}

/**
 * The outcome of a target whose channel is blocked, or null when it may be
 * sent. A message waits for the channel; a staff push is recorded skipped.
 * A target the provider took before keeps that answer.
 */
export async function pausedDelivery(options: DeliveryReceiptTarget): Promise<OrderNotificationChannelOutcome | null> {
    const block = await notificationProviderPause(options.db, {
        channel: options.channel,
        provider: options.provider,
    });
    if (!block) return null;
    return blockedOutcome(options, block.reason);
}

/**
 * A channel that cannot send. One the store never set up, or turned off, has
 * nothing to wait for: the message is skipped there and a block left from
 * before ends. A saved key that cannot be opened any more blocks it.
 */
export async function notReadyDelivery(options: DeliveryReceiptTarget & { reason: string }): Promise<OrderNotificationChannelOutcome> {
    if (options.reason !== SAVED_KEY_UNREADABLE) {
        await endBlock(options);
        return recordSkippedDelivery(options);
    }
    const paused = await pausedDelivery(options);
    if (paused) return paused;
    await blockChannel(options.db, options);
    return blockedOutcome(options, options.reason);
}

/** Why no SMS can go: no provider chosen, a key that cannot be opened, or what the chosen one lacks. */
export function smsNotReadyReason(readiness: SmsProviderReadiness): string {
    if (!readiness.activeProvider) return "missing_sms_provider";
    return readiness.unreadableKey ? SAVED_KEY_UNREADABLE : readiness.issues[0]?.message ?? "SMS provider is not configured";
}

/** Best effort: a later trial ends it otherwise. */
async function endBlock({ db, channel, provider }: Pick<DeliveryReceiptTarget, "db" | "channel" | "provider">): Promise<void> {
    await resumeNotificationProvider(db, { channel, provider }).catch((error: unknown) => {
        console.error(`[Notifications] Failed to end the ${channel} block:`, error instanceof Error ? error.name : "error");
    });
}

async function blockedOutcome(options: DeliveryReceiptTarget, reason: string): Promise<OrderNotificationChannelOutcome> {
    if (options.neverHeld) return recordSkippedDelivery({ ...options, reason: buildProviderBlockedReason(reason) });
    const target = await createOrderNotificationDeliveryTarget(options);
    const settled = await settledOrderNotificationDelivery(options.db, target.receiptKey);
    return settled ? outcomeFromUnclaimedReceipt(target, settled) : heldOutcome(target, reason);
}

function heldOutcome(target: Pick<OrderNotificationDeliveryTarget, "channel" | "provider" | "recipientMasked">, reason: string): OrderNotificationChannelOutcome {
    return {
        channel: target.channel,
        provider: target.provider,
        recipientMasked: target.recipientMasked,
        status: "held",
        error: reason,
        retryable: false,
    };
}

/** Pauses a channel whose provider refuses the store's own account. */
async function blockChannel(
    db: Database,
    options: Parameters<typeof markNotificationProviderBlocked>[1],
): Promise<void> {
    await markNotificationProviderBlocked(db, options).catch((error: unknown) => {
        console.error(
            `[Notifications] Failed to block ${options.channel}/${options.provider} provider after setup failure:`,
            error instanceof Error ? error.message : error,
        );
    });
}

export async function recordSkippedDelivery(options: DeliveryReceiptTarget & { reason: string }): Promise<OrderNotificationChannelOutcome> {
    const target = await createOrderNotificationDeliveryTarget(options);
    let recorded: Awaited<ReturnType<typeof recordSkippedOrderNotificationDeliveryReceipt>>;
    try {
        recorded = await recordSkippedOrderNotificationDeliveryReceipt(options.db, target, options.reason, {
            provider: options.provider,
            providerStatus: options.reason,
        });
    } catch (error: unknown) {
        console.error(`[Notifications] Failed to record ${target.channel} receipt skipped:`, error);
        return {
            channel: target.channel,
            provider: options.provider,
            recipientMasked: target.recipientMasked,
            status: "failed",
            error: normalizeError(error),
            retryable: true,
        };
    }
    if (!recorded.recorded) return outcomeFromUnclaimedReceipt(target, recorded.reason);
    return {
        channel: target.channel,
        provider: options.provider,
        recipientMasked: target.recipientMasked,
        status: "skipped",
        providerStatus: options.reason,
        retryable: false,
    };
}

async function markAcceptedOutcome(
    db: Database,
    target: OrderNotificationDeliveryTarget,
    receipt: OrderNotificationDeliveryReceiptClaim,
    sent: DeliverySent,
): Promise<OrderNotificationChannelOutcome> {
    const outcome = {
        channel: target.channel,
        provider: sent.provider ?? target.provider,
        recipientMasked: target.recipientMasked,
        providerMessageId: sent.providerRef,
        providerStatus: sent.rawStatus,
    };
    try {
        // The message is out: a receipt that does not say so sends it again once its claim ends.
        await retryIdempotentWrite(() => markOrderNotificationDeliveryReceiptAccepted(db, receipt, outcome));
        // A trial send the provider took ends its channel's block.
        await endBlock({ db, channel: target.channel, provider: target.provider });
        return { ...outcome, status: "accepted", retryable: false };
    } catch (error: unknown) {
        console.error(`[Notifications] Failed to mark ${target.channel} receipt accepted:`, error);
        return { ...outcome, status: "failed", error: normalizeError(error), retryable: true };
    }
}

/** Ends a receipt whose message does not go (again): `reason` is the failure, or why nobody was asked. */
async function markSkippedOutcome(
    db: Database,
    target: OrderNotificationDeliveryTarget,
    receipt: OrderNotificationDeliveryReceiptClaim,
    reason: ProviderError | string,
    providerStatus = typeof reason === "string" ? reason : reason.message,
): Promise<OrderNotificationChannelOutcome> {
    const outcome = { channel: target.channel, provider: target.provider, recipientMasked: target.recipientMasked, providerStatus };
    try {
        await markOrderNotificationDeliveryReceiptSkipped(db, receipt, normalizeError(reason), outcome);
        return { ...outcome, status: "skipped", retryable: false };
    } catch (error: unknown) {
        console.error(`[Notifications] Failed to mark ${target.channel} receipt skipped:`, error);
        return { ...outcome, status: "failed", error: normalizeError(error), retryable: true };
    }
}

async function markFailedOutcome(
    db: Database,
    target: OrderNotificationDeliveryTarget,
    receipt: OrderNotificationDeliveryReceiptClaim,
    failure: ProviderError,
): Promise<OrderNotificationChannelOutcome> {
    if (receipt.attempts >= MAX_ORDER_NOTIFICATION_DELIVERY_ATTEMPTS) {
        return markSkippedOutcome(db, target, receipt, `delivery_attempt_limit_reached: ${failure.message}`, "delivery_attempt_limit_reached");
    }
    const outcome = { channel: target.channel, provider: target.provider, recipientMasked: target.recipientMasked, providerStatus: failure.message };
    try {
        await markOrderNotificationDeliveryReceiptFailed(db, receipt, failure, outcome);
    } catch (markError: unknown) {
        console.error(`[Notifications] Failed to mark ${target.channel} receipt failed:`, markError);
    }
    return { ...outcome, status: "failed", error: failure.message, retryable: true };
}

function outcomeFromUnclaimedReceipt(
    target: OrderNotificationDeliveryTarget,
    reason: "accepted" | "delivered" | "skipped" | "busy" | "missing",
): OrderNotificationChannelOutcome {
    if (reason === "accepted" || reason === "delivered" || reason === "skipped") {
        return {
            channel: target.channel,
            provider: target.provider,
            recipientMasked: target.recipientMasked,
            status: reason,
            providerStatus: `already_${reason}`,
            retryable: false,
        };
    }

    return {
        channel: target.channel,
        provider: target.provider,
        recipientMasked: target.recipientMasked,
        status: "failed",
        error: `delivery_receipt_${reason}`,
        retryable: true,
    };
}

export function buildDispatchResult(outcomes: OrderNotificationChannelOutcome[]): OrderNotificationDispatchResult {
    return {
        outcomes,
        hasRetryableFailure: outcomes.some((outcome) => outcome.retryable),
    };
}

function buildProviderBlockedReason(reason: string): string {
    return `provider_blocked_until_settings_save: ${reason}`;
}

async function deactivateFcmTokens(db: Database, invalidTokens: string[]): Promise<void> {
    console.log(`Deactivating ${invalidTokens.length} invalid FCM tokens.`);
    await db
        .update(adminFcmTokens)
        .set({
            isActive: false,
            updatedAt: sql`(cast(strftime('%s','now') as int))`,
        })
        .where(inJsonArray(adminFcmTokens.token, invalidTokens));
}

export function maskEmail(email: string): string {
    const [local = "", domain = ""] = email.split("@");
    return `${local.slice(0, 1) || "*"}***@${domain}`;
}

export function maskPhone(phone: string): string {
    return phone.length > 4 ? `***${phone.slice(-4)}` : "****";
}

function maskPushToken(token: string): string {
    return `token:${token.slice(0, 6)}...${token.slice(-4)}`;
}

export function normalizeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function compactProviderLogDetail(error: unknown): string {
    return replaceEmailAddresses(normalizeError(error))
        .replace(/\+?\d[\d\s().-]{8,}\d/g, "[phone]")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 240);
}

/** Runs `load` at most once, on first use. */
function once<T>(load: () => Promise<T>): () => Promise<T> {
    let pending: Promise<T> | undefined;
    return () => (pending ??= load());
}
