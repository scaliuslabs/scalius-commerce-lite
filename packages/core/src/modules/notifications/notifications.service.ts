// src/modules/notifications/notifications.service.ts
// Centralized notification service for admin push + order notifications.

import { replaceEmailAddresses } from "@scalius/shared/text-scan";
import { staffPermissionSql, type StaffPermissionRequirement } from "@scalius/core/auth/rbac/helpers";
import { recordStaffAlert } from "./staff-alerts";
import { staffPushPermission, type StaffPushData, type StaffPushType } from "./staff-push-policy";
import type { Database } from "@scalius/database/client";
import { adminFcmTokens } from "@scalius/database/schema";
import { isReady } from "@scalius/shared/readiness";
import { and, eq, sql } from "drizzle-orm";
import { inJsonArray } from "../../utils/in-json-array";
import { getEmailRuntimeSettings, sendEmail } from "../../integrations/email";
import type { EmailRuntimeContext, EmailRuntimeSettings, SendEmailResult } from "../../integrations/email";
import { SAVED_KEY_UNREADABLE, type AppProviders } from "../../integrations/provider-port";
import type { SmsProviderReadiness } from "../../integrations/sms";
import { getFirebaseAdminMessaging } from "../../integrations/firebase/admin";
import { pushCollapseKey } from "../../integrations/push-collapse-key";
import { readFirebaseSettings } from "../../integrations/firebase/settings";
import {
    normalizeWhatsAppRecipient,
    type SendWhatsAppTemplateMessageResult,
} from "../../integrations/whatsapp";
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
    type OrderNotificationDeliveryChannel,
    type OrderNotificationDeliveryReceiptClaim,
    type OrderNotificationDeliveryTarget,
} from "./order-notification-delivery-receipts";
import {
    isNotificationProviderBreakerFailure,
    markNotificationProviderBlocked,
    notificationProviderPause,
    resumeNotificationProvider,
} from "./notification-provider-health";
import {
    ORDER_NOTIFICATION_LABELS,
    type NotificationSubjectType,
    type NotificationType,
    type OutboxNotificationType,
    type OrderNotificationType,
} from "./notification-types";
import { composeOrderEmail, composeOrderSms, composeStaffOrderEmail, readOrderMessageContext, type OrderMessageContext } from "./order-email";
import { notificationsDocument } from "./documents";
import { issuePayLink } from "../order-kernel";
import { getNotificationChannels, getOrderWhatsAppTemplateSettings } from "./channel-settings";
import { getNotificationTemplates } from "./notification-templates.service";
import { deliverWebPush, readPushSubscriptions, sendAppPush, sendWebPushNotification, webPushPayload, webPushSender } from "./web-push";
import { retryIdempotentWrite } from "../../utils/transient-d1";
import { isQualifiedProviderId } from "@scalius/shared/plugins/providers/kinds";

/** An order notification passes `orderId`; other subjects pass their type and id. */
export interface DeliveryReceiptSubject {
    orderId?: string | null;
    subjectType?: NotificationSubjectType;
    subjectId?: string;
    /** A staff copy: skipped while its channel is blocked, never held (the staff bell already has the fact). */
    forStaff?: boolean;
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
    /**
     * The order's message context, read at most once for every channel of one
     * dispatch (`readOrderContextOnce`). Without it each sender reads its own.
     */
    orderContext?: () => Promise<OrderMessageContext>;
    /** The store's email settings, read at most once for every email of one dispatch (`readEmailSettingsOnce`). */
    emailSettings?: () => Promise<EmailRuntimeSettings>;
    /** Buyer channels to leave out: a later message already reached the buyer there. */
    exceptChannels?: readonly string[];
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

interface FcmSendError {
    code?: string;
    message?: string;
    status?: string;
}

export interface OrderNotificationChannelOutcome {
    channel: OrderNotificationDeliveryChannel;
    provider: string;
    recipientMasked: string;
    /** `held`: the channel is blocked for the store's own setup, so the message waits (held-notifications.ts). */
    status: "accepted" | "delivered" | "skipped" | "failed" | "held";
    providerMessageId?: string | null;
    providerStatus?: string | null;
    error?: string;
    retryable: boolean;
}

export interface OrderNotificationDispatchResult {
    outcomes: OrderNotificationChannelOutcome[];
    hasRetryableFailure: boolean;
}

export interface DeliverySendResult {
    success: boolean;
    provider: string;
    providerMessageId?: string | null;
    providerStatus?: string | null;
    rawResponse?: string | null;
    retryable?: boolean;
    /** No provider was asked: the store has none that can send here. */
    notSetUp?: boolean;
}

const EMPTY_DISPATCH_RESULT: OrderNotificationDispatchResult = {
    outcomes: [],
    hasRetryableFailure: false,
};

const MAX_ORDER_NOTIFICATION_DELIVERY_ATTEMPTS = 8;

const CUSTOMER_CHANNELS = new Set(["email", "sms", "whatsapp", "push"]);

/** The skipped-receipt reason when every customer channel is off for the event. */
export const NOTIFICATION_TURNED_OFF = "notification_turned_off";

const NON_RETRYABLE_DISPATCH_ERROR_PATTERNS = [
    /no configured .*provider/i,
    /no active .*provider/i,
    /provider .*not ready/i,
    /could not be decrypted/i,
    /credential/i,
    /auth(?:orization|entication)?\s+(?:required|failed|error)/i,
    /unauthori[sz]ed/i,
    /forbidden/i,
    /invalid\s+(?:api\s*)?(?:key|token|credential)/i,
    /api\s*(?:key|token)\s+(?:invalid|expired|missing|not configured)/i,
    /\b(?:http|status|code|error)?\s*(?:400|401|402|403|404|405|422)\b/i,
    /not configured/i,
    /permission/i,
    /sender/i,
    /sender id mismatch/i,
    /mismatched credential/i,
    /invalid[_\s-]?grant/i,
    /private key/i,
    /service account/i,
    /insufficient\s+(?:balance|credit)/i,
    /\bbalance\b/i,
    /account\s+(?:expired|suspended|inactive|disabled)/i,
];

/** The dashboard order page (BETTER_AUTH_URL is the dashboard origin from Platform settings). */
export function resolveDashboardOrderLink(env: object | undefined, orderId: string): string | null {
    return resolveDashboardLink(env, `/admin/orders/${encodeURIComponent(orderId)}`);
}

function credentialEncryptionKeyFromEnv(env: Env): string | undefined {
    const source = env as unknown as Record<string, unknown>;
    return source.CREDENTIAL_ENCRYPTION_KEY as string | undefined;
}

function normalizeFcmErrorPart(value: unknown): string {
    if (value === undefined || value === null) return "";
    return String(value)
        .toLowerCase()
        .replace(/[_/-]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

function getPermanentInvalidFcmTokenReason(error: FcmSendError | undefined): string | undefined {
    if (!error) return undefined;

    const code = normalizeFcmErrorPart(error.code);
    const status = normalizeFcmErrorPart(error.status);
    const message = normalizeFcmErrorPart(error.message);
    const combined = [code, status, message].filter(Boolean).join(" ");
    const compact = combined.replace(/[^a-z0-9]+/g, "");

    if (code === "messaging invalid registration token") {
        return "messaging/invalid-registration-token";
    }

    if (code === "messaging invalid argument" && !combined.includes("registration token")) {
        return undefined;
    }

    if (
        code === "messaging registration token not registered" ||
        code === "messaging unregistered" ||
        status === "unregistered" ||
        compact.includes("notregistered") ||
        combined.includes("device unregistered") ||
        combined.includes("requested entity was not found") ||
        combined.includes("token not registered") ||
        (combined.includes("registration token") && combined.includes("not registered"))
    ) {
        return "messaging/registration-token-not-registered";
    }

    if (combined.includes("registration token") && combined.includes("invalid")) {
        return "messaging/invalid-registration-token";
    }

    return undefined;
}

function isPermanentInvalidFcmTokenError(error: FcmSendError | undefined): boolean {
    return getPermanentInvalidFcmTokenReason(error) !== undefined;
}

function getFcmProviderSetupFailureReason(error: FcmSendError | undefined): string | undefined {
    if (!error) return undefined;

    const normalized = [error.code, error.status, error.message]
        .map(normalizeFcmErrorPart)
        .filter(Boolean)
        .join(" ");
    if (!normalized || !isNotificationProviderBreakerFailure(normalized)) return undefined;

    const code = String(error.code ?? error.status ?? "fcm_provider_setup_failure").trim();
    const message = String(error.message ?? "").replace(/\s+/g, " ").trim();
    return message ? `${code}: ${message}` : code;
}

/**
 * FCM takes no idempotency key, so only its quota rejection and its 503
 * ("not processed") prove nothing was sent. Any other server error or a lost
 * answer may follow a delivered push: it is recorded as skipped and never sent
 * again.
 */
function fcmFailureIsRepeatable(error: FcmSendError | undefined): boolean {
    return error?.code === "messaging/message-rate-exceeded" || error?.code === "messaging/server-unavailable";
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
        const response = await messaging.sendEachForMulticast({
            notification: { title: notice.title, body: notice.body },
            ...(notice.link ? { webpush: { fcmOptions: { link: notice.link } } } : {}),
            data: { ...notice.data, ...(notice.link ? { link: notice.link } : {}) },
            ...(notice.tag ? { collapseKey: notice.tag } : {}),
            tokens,
        });
        const setupFailure = response.responses
            .map((answer) => answer.success ? undefined : getFcmProviderSetupFailureReason(answer.error))
            .find((reason) => reason !== undefined);
        if (setupFailure) {
            await blockProviderForMerchantActionableFailure(db, { channel: "push", provider: "fcm", reason: setupFailure });
        }
        await deactivateInvalidFcmTokens(db, tokens, response.responses);
        return response.responses.filter((answer) => answer.success).length;
    } catch (error: unknown) {
        if (isNonRetryableDispatchError(error)) {
            await blockProviderForMerchantActionableFailure(db, { channel: "push", provider: "fcm", reason: normalizeError(error) });
        }
        console.warn("[Notifications] Admin push notice was not sent:", error instanceof Error ? error.message : error);
        return 0;
    }
}

/** An absolute dashboard link for a dashboard path, or null without a dashboard origin. */
export function resolveDashboardLink(env: object | undefined, path: string): string | null {
    const origin = (env as { BETTER_AUTH_URL?: unknown } | undefined)?.BETTER_AUTH_URL;
    const dashboardUrl = typeof origin === "string" ? origin.trim() : "";
    if (!dashboardUrl) return null;
    try {
        return new URL(path, dashboardUrl).href;
    } catch {
        return null;
    }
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
        const subscriptions = await readPushSubscriptions(db, {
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
            const result = { provider: "webpush", providerStatus: outcome, rawResponse: outcome };
            outcomes.push(outcome === "sent"
                ? await markAcceptedOutcome(db, target, claim.receipt, { success: true, ...result })
                : outcome === "retry"
                    ? await markFailedOutcome(db, target, claim.receipt, new Error("web_push_retry"), result)
                    : await markSkippedOutcome(db, target, claim.receipt, `web_push_${outcome}`, result));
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
    const receiptFields = { ...spec.receipt, channel: "push" as const, provider: "fcm", forStaff: true };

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
            const response = await messaging.sendEachForMulticast(messagePayload);
            await deactivateInvalidFcmTokens(db, tokens, response.responses);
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

        let response: Awaited<ReturnType<typeof messaging.sendEachForMulticast>>;
        try {
            response = await messaging.sendEachForMulticast({
                ...messagePayload,
                tokens: claimedTargets.map((entry) => entry.token),
            });
        } catch (sendError: unknown) {
            const nonRetryable = isNonRetryableDispatchError(sendError);
            if (nonRetryable) {
                await blockProviderForMerchantActionableFailure(db, {
                    channel: "push",
                    provider: "fcm",
                    reason: normalizeError(sendError),
                });
            }
            for (const entry of claimedTargets) {
                outcomes.push(
                    nonRetryable
                        ? await markSkippedOutcome(
                            db,
                            entry.target,
                            entry.receipt,
                            normalizeError(sendError),
                            {
                                provider: "fcm",
                                providerStatus: normalizeError(sendError),
                                rawResponse: normalizeError(sendError),
                            },
                        )
                        : await markFailedOutcome(
                            db,
                            entry.target,
                            entry.receipt,
                            sendError,
                            {
                                provider: "fcm",
                                providerStatus: "messaging/unknown-error",
                                rawResponse: normalizeError(sendError),
                            },
                        ),
                );
            }
            return buildDispatchResult(outcomes);
        }
        const invalidTokens: string[] = [];
        let fcmProviderSetupFailureBlocked = false;

        for (let index = 0; index < claimedTargets.length; index += 1) {
            const entry = claimedTargets[index];
            const resp = response.responses[index];
            if (!entry || !resp) continue;

            if (resp.success) {
                outcomes.push(await markAcceptedOutcome(db, entry.target, entry.receipt, {
                    success: true,
                    provider: "fcm",
                    providerMessageId: resp.messageId,
                    providerStatus: "accepted",
                }));
                continue;
            }

            const errorCode = resp.error?.code ?? "messaging/unknown-error";
            const errorMessage = resp.error?.message ?? "Unknown FCM error";

            const invalidTokenReason = getPermanentInvalidFcmTokenReason(resp.error);
            if (invalidTokenReason) {
                console.warn(`[Notifications] FCM token #${index} expired/invalid (${errorCode}) - will deactivate`);
                const outcome = await markSkippedOutcome(
                    db,
                    entry.target,
                    entry.receipt,
                    invalidTokenReason,
                    {
                        provider: "fcm",
                        providerStatus: errorCode,
                        rawResponse: errorMessage,
                    },
                );
                outcomes.push(outcome);
                if (!outcome.retryable) {
                    invalidTokens.push(entry.token);
                }
            } else {
                const providerSetupFailureReason = getFcmProviderSetupFailureReason(resp.error);
                if (providerSetupFailureReason) {
                    if (!fcmProviderSetupFailureBlocked) {
                        fcmProviderSetupFailureBlocked = true;
                        await blockProviderForMerchantActionableFailure(db, {
                            channel: "push",
                            provider: "fcm",
                            reason: providerSetupFailureReason,
                        });
                        console.warn(
                            `[Notifications] FCM provider setup failure for ${claimedTargets.length} admin push receipt(s); ` +
                                `skipping until Firebase settings are saved: ${compactProviderLogDetail(providerSetupFailureReason)}`,
                        );
                    }
                    outcomes.push(await markSkippedOutcome(
                        db,
                        entry.target,
                        entry.receipt,
                        providerSetupFailureReason,
                        {
                            provider: "fcm",
                            providerStatus: errorCode,
                            rawResponse: errorMessage,
                        },
                    ));
                    continue;
                }

                console.error(`[Notifications] FCM send failed for token #${index}:`, errorCode, errorMessage);
                if (!fcmFailureIsRepeatable(resp.error)) {
                    outcomes.push(await markSkippedOutcome(
                        db,
                        entry.target,
                        entry.receipt,
                        "fcm_delivery_unconfirmed",
                        {
                            provider: "fcm",
                            providerStatus: errorCode,
                            rawResponse: errorMessage,
                        },
                    ));
                    continue;
                }
                outcomes.push(await markFailedOutcome(
                    db,
                    entry.target,
                    entry.receipt,
                    new Error(`${errorCode}: ${errorMessage}`),
                    {
                        provider: "fcm",
                        providerStatus: errorCode,
                        rawResponse: errorMessage,
                    },
                ));
            }
        }

        if (invalidTokens.length > 0) {
            await deactivateFcmTokens(db, invalidTokens);
        }

        return buildDispatchResult(outcomes);
    } catch (error: unknown) {
        console.error(
            `[Notifications] Push notification failed for ${spec.logLabel}:`,
            error instanceof Error ? error.message : error,
        );
        const nonRetryable = isNonRetryableDispatchError(error);
        if (nonRetryable) {
            await blockProviderForMerchantActionableFailure(db, {
                channel: "push",
                provider: "fcm",
                reason: normalizeError(error),
            });
        }
        if (options.outboxId && nonRetryable) {
            try {
                outcomes.push(await recordSkippedDelivery({
                    db,
                    outboxId: options.outboxId,
                    ...receiptFields,
                    recipient: spec.setupRecipient,
                    recipientMasked: "admin-fcm",
                    reason: normalizeError(error),
                }));
                return buildDispatchResult(outcomes);
            } catch (receiptError: unknown) {
                console.error(
                    `[Notifications] Failed to record push setup receipt for ${spec.logLabel}:`,
                    receiptError instanceof Error ? receiptError.message : receiptError,
                );
            }
        }
        return buildDispatchResult([
            ...outcomes,
            {
                channel: "push",
                provider: "fcm",
                recipientMasked: "admin-fcm",
                status: nonRetryable ? "skipped" : "failed",
                error: normalizeError(error),
                retryable: Boolean(options.outboxId) && !nonRetryable,
            },
        ]);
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
    enabledChannels = enabledChannels.filter((channel) => !options.exceptChannels?.includes(channel));

    if (enabledChannels.includes("email")) {
        const composeEmail = async () => {
            const facts = await context();
            // The email that offers paying carries a fresh link: only its hash is ever stored.
            // None while staff have the order's links turned off.
            const link = facts.payable && facts.facts.origin ? await issuePayLink(db, { orderId, for: "message" }) : null;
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
                    send: async (target) => emailResultToDeliveryResult(await sendEmail({
                        ...await composeEmail(),
                        to: email,
                        idempotencyKey: target.receiptKey,
                    }, await emailRuntime(db, options))),
                }));
            }
        } else {
            try {
                const result = await sendEmail({
                    ...await composeEmail(),
                    to: email,
                }, await emailRuntime(db, options));
                if (result && !result.success) {
                    console.error(`[Notifications] Email did not send for ${type} (order ${orderId}): ${result.rawStatus}`);
                }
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
                const readinessProviderName = smsReadiness.activeProvider ?? "sms";

                if (!isReady(smsReadiness)) {
                    const reason = smsNotReadyReason(smsReadiness);
                    if (outboxId) {
                        outcomes.push(await notReadyDelivery({
                            db,
                            outboxId,
                            orderId,
                            notificationType: type,
                            channel: "sms",
                            provider: readinessProviderName,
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
                    const smsProvider = await getActiveSmsProvider(db, options.encryptionKey, options.appProviders);
                    const providerName = smsProvider?.id ?? readinessProviderName;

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
                                send: async (target) => {
                                    if (!smsProvider) {
                                        return {
                                            success: false,
                                            provider: "sms",
                                            providerStatus: "missing_sms_provider",
                                            rawResponse: "No active SMS provider configured",
                                            retryable: false,
                                        };
                                    }
                                    const smsResult = await smsProvider.send({
                                        to: customerPhone,
                                        text: await smsMessage(),
                                        idempotencyKey: createProviderClientReference(target),
                                    }, {});
                                    if (smsResult.success) {
                                        console.log(`[Notifications] SMS sent via ${smsProvider.id} for ${type} (order ${orderId}), ref=${smsResult.providerRef}`);
                                    } else {
                                        console.error(`[Notifications] SMS failed via ${smsProvider.id} for ${type} (order ${orderId}): ${smsResult.rawStatus}`);
                                    }
                                    return {
                                        success: smsResult.success,
                                        provider: smsProvider.id,
                                        providerMessageId: smsResult.providerRef,
                                        providerStatus: smsResult.rawStatus,
                                        rawResponse: smsResult.rawStatus,
                                        retryable: smsResult.retryable,
                                    };
                                },
                            }));
                        }
                    } else if (smsProvider) {
                        const smsResult = await smsProvider.send({ to: customerPhone, text: await smsMessage() }, {});
                        if (smsResult.success) {
                            console.log(`[Notifications] SMS sent via ${smsProvider.id} for ${type} (order ${orderId}), ref=${smsResult.providerRef}`);
                        } else {
                            console.error(`[Notifications] SMS failed via ${smsProvider.id} for ${type} (order ${orderId}): ${smsResult.rawStatus}`);
                        }
                    } else {
                        console.warn(`[Notifications] SMS channel enabled for ${type} but no SMS provider configured`);
                    }
                }
            }
        } catch (smsError: unknown) {
            console.error(`[Notifications] SMS dispatch failed for ${type} (order ${orderId}): ${compactProviderLogDetail(smsError)}`);
            if (outboxId) {
                const reason = normalizeError(smsError);
                if (isNonRetryableDispatchStatus(reason)) {
                    outcomes.push(await recordSkippedDelivery({
                        db,
                        outboxId,
                        orderId,
                        notificationType: type,
                        channel: "sms",
                        provider: "sms",
                        recipient: `sms-setup:${orderId}:${type}`,
                        recipientMasked: "sms-setup",
                        reason,
                    }));
                } else {
                    outcomes.push({
                        channel: "sms",
                        provider: "sms",
                        recipientMasked: "unknown",
                        status: "failed",
                        error: reason,
                        retryable: true,
                    });
                }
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
                        const send = async (idempotencyKey?: string): Promise<DeliverySendResult> => sendOrderWhatsAppTemplate({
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
                            const result = await send();
                            if (result.success) {
                                console.log(`[Notifications] WhatsApp sent for ${type} (order ${orderId}), ref=${result.providerMessageId}`);
                            } else {
                                console.error(
                                    `[Notifications] WhatsApp failed for ${type} (order ${orderId}): ${compactProviderLogDetail(result.providerStatus ?? result.rawResponse ?? "provider_failure")}`,
                                );
                            }
                        }
                    }
                }
            }
        } catch (whatsappError: unknown) {
            console.error(`[Notifications] WhatsApp dispatch failed for ${type} (order ${orderId}): ${compactProviderLogDetail(whatsappError)}`);
            if (outboxId) {
                const reason = normalizeError(whatsappError);
                if (isNonRetryableDispatchStatus(reason)) {
                    outcomes.push(await recordSkippedDelivery({
                        db,
                        outboxId,
                        orderId,
                        notificationType: type,
                        channel: "whatsapp",
                        provider: "whatsapp",
                        recipient: `whatsapp-setup:${orderId}:${type}`,
                        recipientMasked: "whatsapp-setup",
                        reason,
                    }));
                } else {
                    outcomes.push({
                        channel: "whatsapp",
                        provider: "whatsapp",
                        recipientMasked: "unknown",
                        status: "failed",
                        error: reason,
                        retryable: true,
                    });
                }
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
            const send = async (idempotencyKey?: string): Promise<DeliverySendResult> => {
                const result = await sendAppPush(options.appProviders, pushProvider, { audience: "customer", to: [customerId], notification, ...(idempotencyKey ? { idempotencyKey } : {}) });
                return { success: result.success, provider: pushProvider, providerMessageId: result.providerRef, providerStatus: result.rawStatus, rawResponse: result.rawStatus, retryable: result.retryable, notSetUp: result.notSetUp };
            };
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
        const subscriptions = await readPushSubscriptions(db, { audience: "customer", customerIds: [customerId] });
        if (subscriptions.length === 0) return [];
        const sender = await webPushSender((options.env ?? {}) as Record<string, unknown>);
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
            const result = { provider: "webpush", providerStatus: outcome, rawResponse: outcome };
            outcomes.push(outcome === "sent"
                ? await markAcceptedOutcome(db, target, claim.receipt, { success: true, ...result })
                : outcome === "retry"
                    ? await markFailedOutcome(db, target, claim.receipt, new Error("web_push_retry"), result)
                    : await markSkippedOutcome(db, target, claim.receipt, `web_push_${outcome}`, result));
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
 * emails the same person twice. The dispatcher records the staff alert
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
                const result = await sendEmail({ ...await compose(), to: recipient }, await emailContext());
                if (!result.success) {
                    console.error(`[Notifications] Staff order email did not send for order ${order.id}: ${compactProviderLogDetail(result.rawStatus)}`);
                }
            } catch (error: unknown) {
                console.error(`[Notifications] Staff order email failed for order ${order.id}: ${compactProviderLogDetail(error)}`);
            }
            continue;
        }
        const receipt = { db, outboxId: options.outboxId, orderId: order.id, notificationType: order.notificationType, forStaff: true, ...target };
        const blocked = await pausedDelivery(receipt);
        outcomes.push(blocked ?? await dispatchWithReceipt({
            ...receipt,
            send: async (delivery) => emailResultToDeliveryResult(await sendEmail({
                ...await compose(),
                to: recipient,
                idempotencyKey: delivery.receiptKey,
            }, await emailContext())),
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
}): Promise<DeliverySendResult> {
    const result = await options.sender.sendTemplate({
        to: options.customerPhone,
        templateName: options.template.templateName,
        languageCode: options.template.languageCode,
        bodyParameters: buildOrderWhatsAppBodyParameters(options),
        ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    });

    return whatsAppResultToDeliveryResult(result, options.sender.provider);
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

function whatsAppResultToDeliveryResult(result: SendWhatsAppTemplateMessageResult, provider: string): DeliverySendResult {
    return {
        success: result.success,
        provider,
        providerMessageId: result.providerRef,
        providerStatus: result.rawStatus,
        rawResponse: result.rawResponse ?? result.rawStatus,
        retryable: result.retryable,
    };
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
    send: (target: OrderNotificationDeliveryTarget) => Promise<DeliverySendResult>;
    /**
     * Values the message carries that must never be recorded (gift-card codes,
     * licence keys): scrubbed from every provider status and error before it
     * reaches a receipt, an outcome or the outbox; the raw response is dropped.
     */
    redact?: readonly string[];
}): Promise<OrderNotificationChannelOutcome> {
    const target = await createOrderNotificationDeliveryTarget(options);
    const claim = await claimOrderNotificationDeliveryReceipt(options.db, target);
    if (!claim.claimed) {
        return outcomeFromUnclaimedReceipt(target, claim.reason);
    }

    const send = options.redact
        ? redactingSend(options.send, options.redact)
        : options.send;
    try {
        const result = await send(target);
        if (!result.success) {
            if (!isDeliveryFailureRetryable(result)) {
                return await refusedOutcome(options, target, claim.receipt, result.providerStatus ?? result.rawResponse ?? "provider_non_retryable_failure", result);
            }
            return await markFailedOutcome(options.db, target, claim.receipt, new Error(result.rawResponse ?? result.providerStatus ?? "Provider send failed"), result);
        }
        return await markAcceptedOutcome(options.db, target, claim.receipt, result);
    } catch (error: unknown) {
        if (isNonRetryableDispatchError(error)) {
            const status = normalizeError(error);
            return await refusedOutcome(options, target, claim.receipt, status, { provider: options.provider, providerStatus: status, rawResponse: status });
        }
        return await markFailedOutcome(options.db, target, claim.receipt, error);
    }
}

/** A refusal no retry fixes: about the store's sender it blocks the channel and the message waits; about this message it ends here. */
async function refusedOutcome(
    options: DeliveryReceiptTarget,
    target: OrderNotificationDeliveryTarget,
    receipt: OrderNotificationDeliveryReceiptClaim,
    reason: string,
    result: Omit<DeliverySendResult, "success">,
): Promise<OrderNotificationChannelOutcome> {
    if (result.notSetUp) await endBlock(options);
    const blocked = !result.notSetUp && await blockProviderForMerchantActionableFailure(options.db, { channel: options.channel, provider: options.provider, reason });
    if (!blocked || options.forStaff) return markSkippedOutcome(options.db, target, receipt, reason, result);
    // Best effort: a receipt left claimed is free again after its lease.
    await returnOrderNotificationDeliveryReceipt(options.db, receipt, buildProviderBlockedReason(reason)).catch((error: unknown) => {
        console.error(`[Notifications] Failed to return the ${target.channel} receipt:`, error instanceof Error ? error.name : "error");
    });
    return heldOutcome(target, reason);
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

function redactingSend(
    send: (target: OrderNotificationDeliveryTarget) => Promise<DeliverySendResult>,
    secrets: readonly string[],
): (target: OrderNotificationDeliveryTarget) => Promise<DeliverySendResult> {
    const clean = (value: string | null | undefined) => (value == null ? value : redactSecrets(value, secrets));
    return async (target) => {
        let result: DeliverySendResult;
        try {
            result = await send(target);
        } catch (error: unknown) {
            throw new Error(redactSecrets(normalizeError(error), secrets));
        }
        return { ...result, providerStatus: clean(result.providerStatus), rawResponse: null };
    };
}

/**
 * The outcome of a target whose channel is blocked, or null when it may be
 * sent. A buyer's message waits for the channel; a staff copy is recorded
 * skipped. A target the provider took before keeps that answer.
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
    await blockProviderForMerchantActionableFailure(options.db, options);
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
    if (options.forStaff) return recordSkippedDelivery({ ...options, reason: buildProviderBlockedReason(reason) });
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

/** Whether the refusal blocked the channel (it is about the store's own sender). */
async function blockProviderForMerchantActionableFailure(
    db: Database,
    options: {
        channel: OrderNotificationDeliveryChannel;
        provider: string;
        reason: string;
    },
): Promise<boolean> {
    if (!isNotificationProviderBreakerFailure(options.reason)) return false;

    await markNotificationProviderBlocked(db, {
        channel: options.channel,
        provider: options.provider,
        reason: options.reason,
    }).catch((error: unknown) => {
        console.error(
            `[Notifications] Failed to block ${options.channel}/${options.provider} provider after setup failure:`,
            error instanceof Error ? error.message : error,
        );
    });
    return true;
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
    result: DeliverySendResult,
): Promise<OrderNotificationChannelOutcome> {
    try {
        // The message is out: a receipt that does not say so sends it again once its claim ends.
        await retryIdempotentWrite(() => markOrderNotificationDeliveryReceiptAccepted(db, receipt, {
            provider: result.provider,
            providerMessageId: result.providerMessageId,
            providerStatus: result.providerStatus,
            rawResponse: result.rawResponse,
        }));
        // A trial send the provider took ends its channel's block.
        await endBlock({ db, channel: target.channel, provider: target.provider });
        return {
            channel: target.channel,
            provider: result.provider,
            recipientMasked: target.recipientMasked,
            status: "accepted",
            providerMessageId: result.providerMessageId,
            providerStatus: result.providerStatus,
            retryable: false,
        };
    } catch (error: unknown) {
        console.error(`[Notifications] Failed to mark ${target.channel} receipt accepted:`, error);
        return {
            channel: target.channel,
            provider: result.provider,
            recipientMasked: target.recipientMasked,
            status: "failed",
            providerMessageId: result.providerMessageId,
            providerStatus: result.providerStatus,
            error: normalizeError(error),
            retryable: true,
        };
    }
}

async function markSkippedOutcome(
    db: Database,
    target: OrderNotificationDeliveryTarget,
    receipt: OrderNotificationDeliveryReceiptClaim,
    reason: string,
    result: Omit<DeliverySendResult, "success">,
): Promise<OrderNotificationChannelOutcome> {
    try {
        await markOrderNotificationDeliveryReceiptSkipped(db, receipt, reason, {
            provider: result.provider,
            providerMessageId: result.providerMessageId,
            providerStatus: result.providerStatus,
            rawResponse: result.rawResponse,
        });
        return {
            channel: target.channel,
            provider: result.provider,
            recipientMasked: target.recipientMasked,
            status: "skipped",
            providerMessageId: result.providerMessageId,
            providerStatus: result.providerStatus ?? reason,
            retryable: false,
        };
    } catch (error: unknown) {
        console.error(`[Notifications] Failed to mark ${target.channel} receipt skipped:`, error);
        return {
            channel: target.channel,
            provider: result.provider,
            recipientMasked: target.recipientMasked,
            status: "failed",
            error: normalizeError(error),
            retryable: true,
        };
    }
}

async function markFailedOutcome(
    db: Database,
    target: OrderNotificationDeliveryTarget,
    receipt: OrderNotificationDeliveryReceiptClaim,
    error: unknown,
    result: Omit<DeliverySendResult, "success"> = { provider: target.provider },
): Promise<OrderNotificationChannelOutcome> {
    if (receipt.attempts >= MAX_ORDER_NOTIFICATION_DELIVERY_ATTEMPTS) {
        const rawResponse = result.rawResponse ?? result.providerStatus ?? normalizeError(error);
        await blockProviderForMerchantActionableFailure(db, {
            channel: target.channel,
            provider: result.provider,
            reason: rawResponse,
        });
        return await markSkippedOutcome(
            db,
            target,
            receipt,
            buildAttemptLimitReason(rawResponse),
            {
                provider: result.provider,
                providerMessageId: result.providerMessageId,
                providerStatus: "delivery_attempt_limit_reached",
                rawResponse,
            },
        );
    }

    try {
        await markOrderNotificationDeliveryReceiptFailed(db, receipt, error, {
            provider: result.provider,
            providerMessageId: result.providerMessageId,
            providerStatus: result.providerStatus,
            rawResponse: result.rawResponse,
        });
    } catch (markError: unknown) {
        console.error(`[Notifications] Failed to mark ${target.channel} receipt failed:`, markError);
    }

    return {
        channel: target.channel,
        provider: result.provider,
        recipientMasked: target.recipientMasked,
        status: "failed",
        providerMessageId: result.providerMessageId,
        providerStatus: result.providerStatus,
        error: normalizeError(error),
        retryable: true,
    };
}

export function emailResultToDeliveryResult(result: SendEmailResult): DeliverySendResult {
    return {
        success: result.success,
        provider: result.provider,
        providerMessageId: result.providerRef,
        providerStatus: result.rawStatus,
        rawResponse: result.rawStatus,
        notSetUp: result.provider === "log",
        retryable: result.success
            ? false
            : result.retryable === false || isNonRetryableDispatchStatus(result.rawStatus)
                ? false
                : undefined,
    };
}

function isDeliveryFailureRetryable(result: DeliverySendResult): boolean {
    if (result.retryable !== undefined) return result.retryable;
    const providerText = [result.providerStatus, result.rawResponse]
        .filter((value): value is string => Boolean(value))
        .join(" ");
    return !isNonRetryableDispatchStatus(providerText);
}

function isNonRetryableDispatchError(error: unknown): boolean {
    return isNonRetryableDispatchStatus(normalizeError(error));
}

function isNonRetryableDispatchStatus(value: string | null | undefined): boolean {
    const status = value?.trim();
    if (!status) return false;
    return NON_RETRYABLE_DISPATCH_ERROR_PATTERNS.some((pattern) => pattern.test(status));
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

function buildAttemptLimitReason(rawResponse: string): string {
    const detail = rawResponse.trim();
    return detail
        ? `delivery_attempt_limit_reached: ${detail}`
        : "delivery_attempt_limit_reached";
}

function buildProviderBlockedReason(reason: string): string {
    return `provider_blocked_until_settings_save: ${reason}`;
}

async function deactivateInvalidFcmTokens(
    db: Database,
    tokens: string[],
    responses: Array<{ success: boolean; error?: { code: string; message: string } }>,
): Promise<void> {
    const invalidTokens: string[] = [];
    responses.forEach((resp, index) => {
        if (!resp.error) return;
        if (isPermanentInvalidFcmTokenError(resp.error)) {
            console.warn(`[Notifications] FCM token #${index} expired/invalid (${resp.error.code}) - will deactivate`);
            const failedToken = tokens[index];
            if (failedToken) invalidTokens.push(failedToken);
        } else {
            console.error(`[Notifications] FCM send failed for token #${index}:`, resp.error.code, resp.error.message);
        }
    });

    if (invalidTokens.length > 0) {
        await deactivateFcmTokens(db, invalidTokens);
    }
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
