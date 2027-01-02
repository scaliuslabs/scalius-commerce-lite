// Staff notices about the store itself rather than an order: pushed to every
// admin device, best effort, with no outbox row (the fact they announce is
// durable elsewhere, e.g. a webhook's `disabled_reason`). The approval notice
// goes to one person, who alone can answer it.

import type { Database } from "@scalius/database/client";
import { paymentSessionAttempts, user } from "@scalius/database/schema";
import { readerFormat } from "@scalius/shared/reader-format";
import { formatOrderNumberIn } from "@scalius/shared/order-utils";
import { staffPermissionSql } from "@scalius/core/auth/rbac/helpers";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { and, eq } from "drizzle-orm";
import { AD_PURCHASE_MAX_AGE_SECONDS, type AdDestination } from "../../integrations/tracking/held-purchases";
import { EMAIL_NOT_SET_UP, type EmailRuntimeContext } from "../../integrations/email";
import type { MessageRowId } from "@scalius/shared/message-purposes";
import { SAVED_KEY_UNREADABLE, type AppProviders } from "../../integrations/provider-port";
import { claimSystemKv } from "../../utils/system-kv";
import { selectSettingsDocuments, type SettingsDocument } from "../../settings-store";
import * as tracking from "../../integrations/tracking/settings";
import { platformDocument } from "../platform";
import * as settingsDocuments from "../settings";
import { notificationsDocument, notificationTemplatesDocument } from "./documents";
import { getAdminNotificationChannels } from "./channel-settings";
import { MESSAGE_COPY } from "./message-copy";
import { EMAIL_PAUSE, takeNotificationProviderBlockNotice, type NotificationProviderHealthChannel } from "./notification-provider-health";
import { renderMessageEmail } from "./notification-templates";
import { readStoreIdentity } from "./store-messages";
import { resolveDashboardLink, sendAdminPushNotice } from "./notifications.service";

/** A webhook endpoint was turned off after sustained delivery failure. */
export async function sendWebhookDisabledNotice(
  db: Database,
  env: Env,
  input: { subscriptionId: string; url: string },
): Promise<void> {
  const store = await readStoreIdentity(db);
  const copy = MESSAGE_COPY[store.language].webhookDisabled;
  let host = input.subscriptionId;
  try {
    host = new URL(input.url).host;
  } catch {
    // Stored URLs are validated; fall back to the id rather than the raw value.
  }
  await sendAdminPushNotice(db, env, {
    title: copy.title,
    body: copy.body(host),
    link: resolveDashboardLink(env, "/admin/settings/webhooks"),
    data: { webhookId: input.subscriptionId, notificationType: "webhook_disabled" },
  });
}

/**
 * A message channel was blocked: the provider refused the store's own setup,
 * its saved key cannot be opened, or email is not set up, so messages wait. Once per block; best effort, like the others.
 */
export async function sendChannelBlockedNotice(
  db: Database,
  env: Env,
  block: { channel: NotificationProviderHealthChannel; provider: string },
): Promise<void> {
  const taken = await takeNotificationProviderBlockNotice(db, block);
  if (!taken) return;
  const store = await readStoreIdentity(db);
  const copy = MESSAGE_COPY[store.language].channelBlocked;
  const words = taken.reason === SAVED_KEY_UNREADABLE ? copy.keyUnreadable : taken.reason === EMAIL_NOT_SET_UP ? copy.notSetUp : taken.problem === "limit" ? copy.limitReached : copy.body;
  await sendAdminPushNotice(db, env, {
    ...(block.channel === "email" && block.provider === EMAIL_PAUSE.marketing ? { title: copy.marketing.title, body: taken.reason === EMAIL_NOT_SET_UP ? copy.marketing.notChosen : copy.marketing.body } : { title: copy.title(copy.channel[block.channel]), body: words(copy.channel[block.channel]) }),
    link: resolveDashboardLink(env, block.channel === "email" ? "/admin/settings/notifications?part=email" : "/admin/settings/notifications"),
    data: { channel: block.channel, notificationType: "message_channel_blocked" },
  });
}

/** Meta refused the store's WhatsApp template for sign-in codes, so no buyer gets one there. At most once a day. */
export async function sendCodeTemplateRefusedNotice(db: Database, env: Env): Promise<void> {
  if (!(await claimSystemKv(db, "notice:code-template-refused", new Date().toISOString().slice(0, 10)))) return;
  const copy = MESSAGE_COPY[(await readStoreIdentity(db)).language].codeTemplateRefused;
  await sendAdminPushNotice(db, env, {
    ...copy,
    link: resolveDashboardLink(env, "/admin/settings/notifications"),
    data: { channel: "whatsapp", notificationType: "code_template_refused" },
  });
}

/**
 * Bought goods (download links, gift cards) that waited their last day for a
 * message channel and were given up. The sweep calls it at most once a day,
 * with every one of them.
 */
export async function sendGoodsNotSentNotice(
  db: Database,
  env: Env,
  given: { messages: number; orders: readonly { id: string; orderNumber: number | null }[] },
): Promise<void> {
  const store = await readStoreIdentity(db);
  const copy = MESSAGE_COPY[store.language].goodsNotSent;
  const named = given.orders.slice(0, 10).map((order) => formatOrderNumberIn(order.orderNumber, order.id, readerFormat(store.reader).locale));
  await sendAdminPushNotice(db, env, {
    title: copy.title(given.messages),
    body: copy.body(named.join(", "), given.orders.length - named.length),
    link: resolveDashboardLink(env, given.orders.length === 1 ? `/admin/orders/${encodeURIComponent(given.orders[0]!.id)}` : "/admin/orders"),
    data: { notificationType: "goods_not_sent" },
  });
}

/**
 * A gateway's payment events cannot be verified because its settings are gone
 * or unreadable: paid orders stay unpaid until staff save them. At most once
 * a day per gateway, and only for one the store has taken payments with, since
 * anyone can call the address.
 */
export async function sendPaymentCallbacksRefusedNotice(
  db: Database,
  env: Env,
  gateway: { id: string; label: string },
): Promise<void> {
  const used = await db.select({ id: paymentSessionAttempts.id }).from(paymentSessionAttempts)
    .where(eq(paymentSessionAttempts.gateway, gateway.id)).limit(1).get();
  const today = new Date().toISOString().slice(0, 10);
  if (!used || !(await claimSystemKv(db, `notice:payment-callbacks:${gateway.id}`, today))) return;
  const store = await readStoreIdentity(db);
  const copy = MESSAGE_COPY[store.language].paymentCallbacksRefused;
  await sendAdminPushNotice(db, env, {
    title: copy.title(gateway.label),
    body: copy.body(gateway.label),
    link: resolveDashboardLink(env, "/admin/settings/payments"),
    data: { gateway: gateway.id, notificationType: "payment_callbacks_refused" },
  });
}

/**
 * An ad platform refused the store's saved settings, so its purchases wait
 * and are lost once too old. Once a day per platform while it lasts.
 */
export async function sendAdPurchasesHeldNotice(db: Database, env: Env, destination: AdDestination): Promise<void> {
  if (!(await claimSystemKv(db, `notice:ad-purchases-held:${destination}`, new Date().toISOString().slice(0, 10)))) return;
  const store = await readStoreIdentity(db);
  const copy = MESSAGE_COPY[store.language].adPurchasesHeld;
  const platform = { meta: "Meta", ga4: "Google Analytics", tiktok: "TikTok" }[destination];
  await sendAdminPushNotice(db, env, {
    title: copy.title(platform),
    body: copy.body(platform, AD_PURCHASE_MAX_AGE_SECONDS[destination] / 86_400),
    link: resolveDashboardLink(env, "/admin/settings/integrations"),
    data: { destination, notificationType: "ad_purchases_held" },
  });
}

/**
 * A market's exchange rate app has given no new rate for half a day: buyers
 * there soon cannot order, or cannot any more. Once a day per market, and
 * again when orders stop.
 */
export async function sendOldRateNotice(db: Database, env: Env, rate: { marketId: string; market: string; app: string; stopped: boolean }): Promise<void> {
  if (!(await claimSystemKv(db, `notice:old-rate:${rate.marketId}`, `${new Date().toISOString().slice(0, 10)}${rate.stopped ? ":stopped" : ""}`))) return;
  const store = await readStoreIdentity(db);
  const copy = MESSAGE_COPY[store.language].oldRate;
  await sendAdminPushNotice(db, env, {
    title: copy.title(rate.market, rate.stopped),
    body: copy.body(rate.app, rate.stopped),
    link: resolveDashboardLink(env, `/admin/settings/markets/${encodeURIComponent(rate.marketId)}`),
    data: { marketId: rate.marketId, notificationType: "old_rate" },
  });
}

/** Every document of merchant settings; one that only one person's screen reads is left out. */
const merchantDocuments = () => ([...Object.values(settingsDocuments), ...Object.values(tracking), platformDocument, notificationsDocument, notificationTemplatesDocument] as unknown[])
  .filter((value): value is SettingsDocument<object> => typeof value === "object" && value !== null && "fromRows" in value);

/**
 * A saved setting does not parse, so its default stands in for it: the nightly
 * pass says which, every night until somebody saves it again. The row keeps the
 * value meanwhile (settings-store `keepStored`).
 */
export async function sendUnreadableSettingsNotice(db: Database, env: Env): Promise<string[]> {
  const documents = merchantDocuments();
  const rows = await selectSettingsDocuments(db, documents);
  const read = await Promise.all(documents.map(async (document) => ({ key: document.key, ...await document.fromRows(rows) })));
  const names = read.filter(({ invalid }) => invalid).map(({ key, unread }) => unread.length > 0 ? `${key}: ${unread.join(", ")}` : key);
  if (names.length === 0) return names;
  const copy = MESSAGE_COPY[(await readStoreIdentity(db)).language].settingsUnreadable;
  await sendAdminPushNotice(db, env, {
    title: copy.title,
    body: copy.body(names.join("; ")),
    link: resolveDashboardLink(env, "/admin/settings"),
    data: { notificationType: "settings_unreadable" },
  });
  return names;
}

/**
 * The platform revoked an AI connection because one of its refresh tokens was
 * presented twice (a stolen copy). The revocation and its audit row are the
 * durable record; this tells staff at once.
 */
export async function sendAgentRefreshTokenReusedNotice(
  db: Database,
  env: Env,
  input: { grantId: string; name: string | null },
): Promise<void> {
  const store = await readStoreIdentity(db);
  const copy = MESSAGE_COPY[store.language].agentRefreshTokenReused;
  await sendAdminPushNotice(db, env, {
    title: copy.title,
    body: copy.body(input.name?.trim() || input.grantId),
    link: resolveDashboardLink(env, "/admin/settings/integrations?part=aiApps"),
    data: { grantId: input.grantId, notificationType: "agent_refresh_token_reused" },
  });
}

/**
 * Changes an AI connection asked for wait for `ownerUserId`, the only person
 * who can approve them: a push to their own devices, or an email to them when
 * no device took it (never with `pushOnly`), each only while the staff
 * notification settings leave it on. It names who asks and, in the store's
 * own words, what for; never a record or an amount, which the page shows to a
 * signed-in owner. Returns the channel that took it.
 */
export async function sendAgentApprovalWaitingNotice(
  db: Database,
  env: Env,
  input: { ownerUserId: string; connection: string | null; wants: string | null; count: number; path: string },
  runtime: { pushOnly?: boolean; encryptionKey?: string; appProviders?: AppProviders } = {},
): Promise<"push" | "email" | null> {
  const channels = (await getAdminNotificationChannels(db)).agent_approval_waiting ?? [];
  if (channels.length === 0) return null;
  const store = await readStoreIdentity(db);
  const copy = MESSAGE_COPY[store.language].agentApprovalWaiting;
  const body = copy.body(input.connection, input.count, input.wants);
  const link = resolveDashboardLink(env, input.path);
  if (channels.includes("push")) {
    const reached = await sendAdminPushNotice(db, env, {
      title: copy.title,
      body,
      link,
      data: { notificationType: "agent_approval_waiting" },
      userId: input.ownerUserId,
      tag: "agent-approval",
    });
    if (reached > 0) return "push";
  }
  if (runtime.pushOnly || !channels.includes("email")) return null;
  const owner = await db.select({ email: user.email }).from(user)
    .where(and(eq(user.id, input.ownerUserId), staffPermissionSql(user.id, PERMISSIONS.AGENT_ACCESS_MANAGE)))
    .get();
  if (!owner) return null;
  const { sendEmail } = await import("../../integrations/email");
  return sendEmail({
    purpose: "staff",
    startedBy: "app",
    ...renderMessageEmail({
      language: store.language,
      store,
      subject: MESSAGE_COPY[store.language].staffAlert.emailSubject(store.name, copy.title),
      body,
      action: link ? { label: copy.action, href: link } : null,
    }),
    to: owner.email,
    fromName: store.name ?? undefined,
  }, { db, env: env as unknown as Record<string, unknown>, encryptionKey: runtime.encryptionKey, appProviders: runtime.appProviders })
    .then(() => "email" as const, () => null);
}

/**
 * An email somebody of the store sends to see that a sender works: the chosen
 * one alone, paused or not. Throws the `ProviderError` of one it did not take.
 */
export async function sendTestEmail(db: Database, { to, row }: { to: string; row: MessageRowId }, runtime: EmailRuntimeContext): Promise<void> {
  const store = await readStoreIdentity(db);
  const copy = MESSAGE_COPY[store.language].testEmail;
  const { sendEmail } = await import("../../integrations/email");
  await sendEmail({
    purpose: row === "marketing" ? "marketing" : "staff",
    startedBy: "staff",
    ...renderMessageEmail({ language: store.language, store, subject: copy.subject(store.name), body: copy.body }),
    to,
    fromName: store.name ?? undefined,
  }, { ...runtime, db });
}
