// src/modules/notifications/channel-settings.ts
// Which channels order and staff notifications use. The rules live in the
// notifications document (./documents); a channel can only be newly enabled
// while its provider is configured and not paused.

import { isEmailAddress } from "@scalius/shared/text-scan";
import type { Database } from "@scalius/database/client";
import { webPushSender } from "./web-push";
import { ValidationError } from "@scalius/core/errors";
import { messagingTemplateSchema } from "@scalius/shared/plugins/providers";
import { isReady } from "@scalius/shared/readiness";
import {
    describeNotificationProviderBlock,
    getNotificationProviderBlock,
    type NotificationProviderHealthChannel,
} from "./notification-provider-health";
import { resolveWhatsAppSender, type WhatsAppSender } from "../../integrations/whatsapp-sender";
import { getSmsProviderReadiness } from "../../integrations/sms";
import { getEmailProviderReadiness } from "../../integrations/email";
import type { AppProviders } from "../../integrations/provider-port";
import { readSettingsDocuments } from "../../settings-store";
import { firebaseDocument } from "../settings";
import {
    ADMIN_CHANNEL_ALLOWANCE,
    CUSTOMER_CHANNEL_ALLOWANCE,
    DEFAULT_ADMIN_NOTIFICATION_CHANNELS,
    DEFAULT_CUSTOMER_NOTIFICATION_CHANNELS,
    normalizeNotificationChannelRules,
    notificationsDocument,
    STAFF_EMAIL_RECIPIENTS_MAX,
    type NotificationChannelRules,
    type NotificationSettings,
} from "./documents";

// ─────────────────────────────────────────
// Customer order notifications
// ─────────────────────────────────────────

const CUSTOMER_CHANNELS = ["email", "sms", "whatsapp", "push"] as const;
type CustomerChannel = (typeof CUSTOMER_CHANNELS)[number];

export interface OrderWhatsAppTemplateSettings {
    templateName: string;
    languageCode: string;
}

/** Event -> enabled customer channels. */
export async function getNotificationChannels(db: Database): Promise<NotificationChannelRules> {
    return (await notificationsDocument.read(db)).orderChannels;
}

/** The whole notifications document with the revision an editor must send back. */
export async function getNotificationSettings(
    db: Database,
): Promise<NotificationSettings & { revision: number }> {
    const { value, revision } = await notificationsDocument.readDetailed(db);
    return { ...value, revision };
}

/**
 * Whether to offer, once, to text buyers when their order is sent and
 * delivered: SMS works, neither message goes by it, and the merchant has not
 * saved the buyer rules since it works. Nothing is ever switched on for them
 * (an SMS costs money), and any save of the rules, "No, thanks" included, is
 * the answer.
 */
export function offersOrderSms(settings: Pick<NotificationSettings, "orderChannels" | "smsRulesChosen">, smsReady: boolean): boolean {
    return smsReady && !settings.smsRulesChosen
        && !(["order_shipped", "order_delivered"] as const).some((event) => settings.orderChannels[event]?.includes("sms"));
}

/**
 * Accepts the dashboard's boolean maps or canonical arrays. A channel can only
 * be newly enabled while its provider is configured and not paused. The rules
 * and the WhatsApp order template are saved together in one write.
 */
export async function updateNotificationChannels(
    db: Database,
    input: Record<string, unknown>,
    encryptionKey?: string,
    env?: Record<string, unknown>,
    options: {
        whatsappTemplate?: OrderWhatsAppTemplateSettings;
        expectedRevision?: number;
        /** The app providers a saved SMS or email choice may name. */
        appProviders?: AppProviders;
        /** "" for Web Push, or an app push provider the caller checked is installed. */
        pushProvider?: string;
    } = {},
): Promise<NotificationChannelRules> {
    const currentChannels = await getNotificationChannels(db);
    const channels = normalizeNotificationChannelRules(input, DEFAULT_CUSTOMER_NOTIFICATION_CHANNELS, CUSTOMER_CHANNEL_ALLOWANCE);
    // Web Push is built in: it needs only the master secret and an https store or dashboard address to sign with.
    if (channelWasEnabled(channels, currentChannels, "push") && !(await webPushSender(env ?? {}))) {
        throw new ValidationError("Browser notifications need your store's https web address. Add it in Settings → Store details → Web addresses.");
    }
    const template = options.whatsappTemplate ? normalizeWhatsAppTemplate(options.whatsappTemplate) : null;

    if (channelWasEnabled(channels, currentChannels, "email")) {
        const emailReadiness = await getEmailProviderReadiness({ db, encryptionKey, env, appProviders: options.appProviders });
        if (!isReady(emailReadiness)) {
            throw new ValidationError(
                emailReadiness.issues[0]?.message
                    ?? "Configure a transactional email provider before enabling email order notifications.",
            );
        }
        await assertNotificationProviderNotPaused(db, { channel: "email", provider: emailReadiness.provider });
        await assertNotificationProviderNotPaused(db, { channel: "email", provider: "email" });
    }

    const smsReadiness = await getSmsProviderReadiness(db, encryptionKey, options.appProviders);
    if (channelWasEnabled(channels, currentChannels, "sms")) {
        if (!isReady(smsReadiness)) {
            const detail = smsReadiness.issues[0]?.message;
            throw new ValidationError(
                `Configure an active SMS provider before enabling SMS order notifications.${detail ? ` ${detail}` : ""}`,
            );
        }
        if (smsReadiness.activeProvider) {
            await assertNotificationProviderNotPaused(db, { channel: "sms", provider: smsReadiness.activeProvider });
        }
    }

    if (channelWasEnabled(channels, currentChannels, "whatsapp")) {
        const sender = await getWhatsAppSender(db, encryptionKey, options.appProviders);
        if (!sender.ready) throw new ValidationError(sender.reason);
        await assertNotificationProviderNotPaused(db, { channel: "whatsapp", provider: sender.provider });
    }

    const { value } = await notificationsDocument.write(db, {
        orderChannels: channels,
        // The browser notifications card sends the rules along unchanged: no answer about SMS.
        ...(options.pushProvider === undefined ? (isReady(smsReadiness) ? { smsRulesChosen: true } : {}) : { pushProvider: options.pushProvider }),
        ...(template
            ? { whatsappOrderTemplateName: template.templateName, whatsappOrderTemplateLanguage: template.languageCode }
            : {}),
    }, {}, { expectedRevision: options.expectedRevision });
    return value.orderChannels;
}

function channelWasEnabled(
    channels: NotificationChannelRules,
    currentChannels: NotificationChannelRules,
    channel: CustomerChannel,
): boolean {
    return Object.entries(channels).some(([event, selected]) =>
        selected.includes(channel) && !currentChannels[event]?.includes(channel),
    );
}

async function assertNotificationProviderNotPaused(
    db: Database,
    options: { channel: NotificationProviderHealthChannel; provider: string },
): Promise<void> {
    const block = await getNotificationProviderBlock(db, options);
    if (block) throw new ValidationError(describeNotificationProviderBlock(block));
}

/** The store's WhatsApp sender (built-in Meta Cloud API, or the app the merchant chose) and whether it can send now. */
export function getWhatsAppSender(
    db: Database,
    encryptionKey?: string,
    appProviders?: AppProviders,
): Promise<WhatsAppSender> {
    return resolveWhatsAppSender(db, { encryptionKey, appProviders });
}

export async function getOrderWhatsAppTemplateSettings(
    db: Database,
): Promise<OrderWhatsAppTemplateSettings> {
    const stored = await notificationsDocument.read(db);
    return {
        templateName: stored.whatsappOrderTemplateName,
        languageCode: stored.whatsappOrderTemplateLanguage,
    };
}

function normalizeWhatsAppTemplate(input: OrderWhatsAppTemplateSettings): OrderWhatsAppTemplateSettings {
    const templateName = input.templateName.trim();
    const languageCode = input.languageCode.trim();
    if (!messagingTemplateSchema.shape.name.safeParse(templateName).success) {
        throw new ValidationError("WhatsApp order template name must use lowercase letters, numbers, and underscores.");
    }
    if (!messagingTemplateSchema.shape.language.safeParse(languageCode).success) {
        throw new ValidationError("WhatsApp order template language must look like en_US or bn.");
    }
    return { templateName, languageCode };
}

// ─────────────────────────────────────────
// Staff order notifications: push per event, email for every new order
// ─────────────────────────────────────────

/** Event -> enabled staff channels. Defaults to push for new/cancelled orders and support requests. */
export async function getAdminNotificationChannels(db: Database): Promise<NotificationChannelRules> {
    // With the document the push these channels lead to reads next: a scoped handle keeps it.
    const rows = await readSettingsDocuments(db, [notificationsDocument, firebaseDocument]);
    return (await notificationsDocument.fromRows(rows)).value.adminChannels;
}

/** A new store's owner gets each new order by email from the start, until somebody saves these settings. */
export async function emailOwnerNewOrders(db: Database, email: string): Promise<void> {
    await notificationsDocument.write(db, { staffEmailRecipients: [email] }, {}, { expectedRevision: 0 });
}

export async function updateAdminNotificationChannels(
    db: Database,
    input: { channels: Record<string, unknown>; emailRecipients: readonly string[] },
    options: { expectedRevision?: number } = {},
): Promise<Pick<NotificationSettings, "adminChannels" | "staffEmailRecipients">> {
    const adminChannels = normalizeNotificationChannelRules(input.channels, DEFAULT_ADMIN_NOTIFICATION_CHANNELS, ADMIN_CHANNEL_ALLOWANCE);
    const staffEmailRecipients: string[] = [];
    const issues: Array<{ path: Array<string | number>; message: string }> = [];
    input.emailRecipients.forEach((raw, index) => {
        const email = raw.trim().toLowerCase();
        if (email.length > 254 || !isEmailAddress(email, { forbiddenCharacters: "<>" })) {
            issues.push({ path: ["emailRecipients", index], message: "Enter an email like name@example.com." });
        } else if (!staffEmailRecipients.includes(email)) {
            staffEmailRecipients.push(email);
        }
    });
    if (staffEmailRecipients.length > STAFF_EMAIL_RECIPIENTS_MAX) {
        issues.push({ path: ["emailRecipients"], message: `Add up to ${STAFF_EMAIL_RECIPIENTS_MAX} email addresses.` });
    }
    if (issues.length > 0) throw new ValidationError(issues[0]!.message, { issues });

    const { value } = await notificationsDocument.write(
        db,
        { adminChannels, staffEmailRecipients },
        {},
        { expectedRevision: options.expectedRevision },
    );
    return { adminChannels: value.adminChannels, staffEmailRecipients: value.staffEmailRecipients };
}
