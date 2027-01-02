// Messages of Customers & marketing: the double opt-in confirmation e-mail
// (an outbox row, subject `customer`, sent by the API notification sender), and
// what any marketing message to a customer must carry: consent for that
// channel now, an unsubscribe link, and RFC 2369/8058 list headers.

import type { Database } from "@scalius/database/client";
import { abandonedCheckouts, customerMarketingConsents, customers, orders } from "@scalius/database/schema";
import { marketingConsentContact, type MarketingChannel } from "@scalius/shared/customer-marketing";
import { and, eq, sql, type AnyColumn } from "drizzle-orm";
import { optedOutSql } from "../customers";
import { qualifiedColumn } from "../../utils/qualified-column";
import { sendEmail, type EmailRuntimeContext } from "../../integrations/email";
import type { AppProviders } from "../../integrations/provider-port";
import {
  buildDispatchResult,
  dispatchWithReceipt,
  maskEmail,
  MESSAGE_COPY,
  type MessageLanguage,
  type OrderNotificationDispatchResult,
  buyerMessageScope,
  latestOrderPresenceSql,
  readStoreIdentity,
  pausedDelivery,
  recordSkippedDelivery,
  renderMessageEmail,
} from "../notifications";
import { wasPlacedSql } from "../order-kernel";
import { MARKETING_OPT_IN_NOTIFICATION } from "./consent";
import {
    deriveOptInToken,
    hashOptInToken,
    marketingConfirmUrl,
    marketingUnsubscribeUrl,
    signUnsubscribeToken,
    type MarketingLinkEnv,
} from "./links";

/**
 * The presence a marketing message speaks in: the customer's latest order's,
 * else that of the unsubmitted checkout whose ticked box gave the consent
 * (a guest who never ordered subscribed on that page), else none.
 */
function consentPresenceSql(customerId: AnyColumn) {
  return sql<string | null>`coalesce(${latestOrderPresenceSql(customerId)}, (
    SELECT CASE WHEN json_valid(consent_checkout.checkout_data) THEN json_extract(consent_checkout.checkout_data, '$.presence') END
    FROM ${abandonedCheckouts} AS consent_checkout
    WHERE consent_checkout.checkout_id = ${qualifiedColumn(customerMarketingConsents.checkoutSessionId)}
  ))`;
}

/**
 * The country a marketing message arrives in, for the customer's night: that of
 * their latest order that has one (a download has none), else the one typed in the unsubmitted checkout that gave
 * the consent, else unknown.
 */
function consentCountrySql(customerId: AnyColumn) {
  return sql<string | null>`coalesce((
    SELECT latest_order.shipping_country_code FROM ${orders} AS latest_order
    WHERE latest_order.customer_id = ${qualifiedColumn(customerId)} AND latest_order.deleted_at IS NULL
      AND latest_order.shipping_country_code IS NOT NULL
    ORDER BY latest_order.created_at DESC LIMIT 1
  ), (
    SELECT CASE WHEN json_valid(consent_checkout.checkout_data) THEN json_extract(consent_checkout.checkout_data, '$.shippingCountryCode') END
    FROM ${abandonedCheckouts} AS consent_checkout
    WHERE consent_checkout.checkout_id = ${qualifiedColumn(customerMarketingConsents.checkoutSessionId)}
  ))`;
}

export interface MarketingMessageRuntime {
    env: MarketingLinkEnv & EmailRuntimeContext["env"];
    encryptionKey?: string;
    /** The absolute storefront origin (Platform settings); links need it. */
    storefrontUrl: string | null | undefined;
    /** The app providers a saved email choice may name. */
    appProviders?: AppProviders;
}

/**
 * Sends one opt-in confirmation. Nothing is sent (a terminal skipped
 * receipt) when the request is no longer the pending one (confirmed,
 * replaced by a newer request, unsubscribed), the order it was given on ended
 * unpaid, or the store has no URL. While that order waits for its payment, so
 * does the message (`waits`).
 */
export async function sendMarketingOptInEmail(
    db: Database,
    claim: { outboxId: string; customerId: string; data: Record<string, unknown> },
    runtime: MarketingMessageRuntime,
): Promise<OrderNotificationDispatchResult> {
    const base = {
        db,
        outboxId: claim.outboxId,
        notificationType: MARKETING_OPT_IN_NOTIFICATION,
        subjectType: "customer" as const,
        subjectId: claim.customerId,
    };
    const skip = async (reason: string) => buildDispatchResult([await recordSkippedDelivery({
        ...base,
        channel: "email",
        provider: "email",
        recipient: `${reason}:${claim.customerId}:${claim.outboxId}`,
        recipientMasked: reason,
        reason,
    })]);

    const nonce = typeof claim.data.nonce === "string" && /^[0-9a-f]{32}$/.test(claim.data.nonce) ? claim.data.nonce : null;
    if (!nonce) return skip("invalid_request");
    if (typeof claim.data.orderId === "string") {
        const order = await db.select({ status: orders.status, placed: wasPlacedSql() }).from(orders).where(eq(orders.id, claim.data.orderId)).get();
        if (order?.status === "incomplete") {
            return buildDispatchResult([{ channel: "email", provider: "email", recipientMasked: "", status: "waits", retryable: false }]);
        }
        if (Number(order?.placed ?? 0) !== 1) return skip("order_not_placed");
    }
    const row = await db.select({
        state: customerMarketingConsents.state,
        contact: customerMarketingConsents.contact,
        confirmationHash: customerMarketingConsents.confirmationHash,
        presence: consentPresenceSql(customerMarketingConsents.customerId),
    }).from(customerMarketingConsents)
        .where(and(eq(customerMarketingConsents.customerId, claim.customerId), eq(customerMarketingConsents.channel, "email")))
        .get();
    if (!row || row.state !== "pending" || !row.confirmationHash) return skip("nothing_to_send");
    const token = await deriveOptInToken(runtime.env, { customerId: claim.customerId, nonce });
    if (await hashOptInToken(token) !== row.confirmationHash) return skip("replaced_by_newer_request");
    const confirmUrl = marketingConfirmUrl(runtime.storefrontUrl, token, row.presence);
    if (!confirmUrl) return skip("storefront_url_missing");

    const store = await readStoreIdentity(db);
    // The buyer's language: the presence they ordered and subscribed on, else the store's.
    const { language } = buyerMessageScope(store, row.presence);
    const copy = MESSAGE_COPY[language].marketing;
    const target = {
        ...base,
        channel: "email" as const,
        provider: "email",
        recipient: row.contact,
        recipientMasked: maskEmail(row.contact),
    };
    const blocked = await pausedDelivery(target);
    if (blocked) return buildDispatchResult([blocked]);
    const context: EmailRuntimeContext = { db, env: runtime.env, encryptionKey: runtime.encryptionKey, appProviders: runtime.appProviders };
    return buildDispatchResult([await dispatchWithReceipt({
        ...target,
        // The link is a bearer of this request: never in a receipt or a log.
        redact: [token, confirmUrl],
        send: async (delivery) => {
            const rendered = renderMessageEmail({
                language,
                store,
                subject: copy.optInSubject(store.name),
                body: `${copy.optInBody(store.name)}\n\n${copy.optInIgnore}`,
                action: { label: copy.optInAction, href: confirmUrl },
            });
            return sendEmail({
                // It asks for the agreement marketing needs, and is none itself.
                purpose: "service",
                startedBy: "visitor",
                ...rendered,
                to: row.contact,
                fromName: store.name ?? undefined,
                idempotencyKey: delivery.receiptKey,
            }, context);
        },
    })]);
}

export interface MarketingSendPermission {
    /** The customer is subscribed on this channel for their current address, which did not say no. */
    allowed: boolean;
    /** Where the message goes (the subscribed address). */
    contact: string | null;
    unsubscribeUrl: string | null;
    /** `List-Unsubscribe` (+ one-click `List-Unsubscribe-Post`) for e-mail. */
    headers: Record<string, string>;
    /** Footer lines in the store's language. */
    footer: { text: string; unsubscribeLabel: string };
    /** The language the footer speaks, and the message should. */
    language: MessageLanguage;
    /** The customer's country (ISO 3166-1 alpha-2) when it is known, for their quiet hours. */
    country: string | null;
    /**
     * The consent came from an unsubmitted checkout: it allows one marketing
     * message (the cart reminder), claimed with `claimSingleUseMarketingSend`.
     */
    singleUse: boolean;
}

/**
 * Whether a marketing message may go to this customer on this channel now,
 * with the unsubscribe link and headers it must carry. Plugins and any later
 * campaign sender go through this; transactional messages do not.
 */
export async function marketingSendPermission(
    db: Database,
    input: { customerId: string; channel: MarketingChannel },
    runtime: Pick<MarketingMessageRuntime, "env" | "storefrontUrl">,
): Promise<MarketingSendPermission> {
    const row = await db.select({
        id: customers.id,
        accountClaimedAt: customers.accountClaimedAt,
        email: customers.email,
        phone: customers.phone,
        deletedAt: customers.deletedAt,
        state: customerMarketingConsents.state,
        consentContact: customerMarketingConsents.contact,
        source: customerMarketingConsents.source,
        reminderSentAt: customerMarketingConsents.reminderSentAt,
        // Whoever stands on the list was stopped with it; asked again here, in the read a send makes anyway.
        saidNo: sql<number>`CASE WHEN ${optedOutSql(input.channel, sql`${customerMarketingConsents.contact}`)} THEN 1 ELSE 0 END`,
        presence: consentPresenceSql(customers.id),
        country: consentCountrySql(customers.id),
    }).from(customers)
        .leftJoin(customerMarketingConsents, and(
            eq(customerMarketingConsents.customerId, customers.id),
            eq(customerMarketingConsents.channel, input.channel),
        ))
        .where(eq(customers.id, input.customerId))
        .get();
    const store = await readStoreIdentity(db);
    const { language } = buyerMessageScope(store, row?.presence);
    const copy = MESSAGE_COPY[language].marketing;
    const country = row?.country ?? null;
    const footer = { text: copy.footer(store.name), unsubscribeLabel: copy.unsubscribe };
    const contact = row ? marketingConsentContact(input.channel, row) : null;
    const singleUse = row?.source === "unsubmitted_checkout";
    // An unsubmitted checkout's consent whose one message was sent allows no other.
    const allowed = Boolean(row && !row.deletedAt && contact && Number(row.saidNo) === 0 && row.state === "subscribed" && row.consentContact === contact
        && !(singleUse && row.reminderSentAt !== null));
    if (!allowed) return { allowed: false, contact: null, unsubscribeUrl: null, headers: {}, footer, language, country, singleUse };
    const unsubscribeUrl = marketingUnsubscribeUrl(
        runtime.storefrontUrl,
        await signUnsubscribeToken(runtime.env, { customerId: input.customerId, channel: input.channel, contact: contact! }),
        row?.presence,
    );
    // Without a store URL there is no way to unsubscribe: do not send.
    if (!unsubscribeUrl) return { allowed: false, contact: null, unsubscribeUrl: null, headers: {}, footer, language, country, singleUse };
    return {
        allowed: true,
        contact,
        unsubscribeUrl,
        headers: input.channel === "email"
            ? { "List-Unsubscribe": `<${unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }
            : {},
        footer,
        language,
        country,
        singleUse,
    };
}

/**
 * Claims the one marketing message an unsubmitted checkout's consent allows
 * (the cart reminder), in one conditional write: true when this call took
 * it, false when it was already sent or the consent is gone. A consent from
 * any other source has no such limit (true). Claimed before the send, so two
 * racing sends never both go; a send that fails gives it back.
 */
export async function claimSingleUseMarketingSend(
    db: Database,
    input: { customerId: string; channel: MarketingChannel },
    at = Math.floor(Date.now() / 1000),
): Promise<boolean> {
    const claimed = await db.update(customerMarketingConsents)
        .set({ reminderSentAt: at })
        .where(and(
            eq(customerMarketingConsents.customerId, input.customerId),
            eq(customerMarketingConsents.channel, input.channel),
            eq(customerMarketingConsents.state, "subscribed"),
            eq(customerMarketingConsents.source, "unsubmitted_checkout"),
            sql`${customerMarketingConsents.reminderSentAt} IS NULL`,
        ))
        .returning({ customerId: customerMarketingConsents.customerId });
    if (claimed.length > 0) return true;
    const row = await db.select({ source: customerMarketingConsents.source }).from(customerMarketingConsents)
        .where(and(eq(customerMarketingConsents.customerId, input.customerId), eq(customerMarketingConsents.channel, input.channel), eq(customerMarketingConsents.state, "subscribed")))
        .get();
    return Boolean(row && row.source !== "unsubmitted_checkout");
}

/** Gives back a claimed message whose send failed (only the claim this call made, at `at`). */
export async function releaseSingleUseMarketingSend(
    db: Database,
    input: { customerId: string; channel: MarketingChannel },
    at: number,
): Promise<void> {
    await db.update(customerMarketingConsents)
        .set({ reminderSentAt: null })
        .where(and(
            eq(customerMarketingConsents.customerId, input.customerId),
            eq(customerMarketingConsents.channel, input.channel),
            eq(customerMarketingConsents.source, "unsubmitted_checkout"),
            eq(customerMarketingConsents.reminderSentAt, at),
        ));
}
