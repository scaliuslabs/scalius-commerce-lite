// Staff notices about the store itself rather than an order: pushed to every
// admin device, best effort, with no outbox row (the fact they announce is
// durable elsewhere, e.g. a webhook's `disabled_reason`).

import type { Database } from "@scalius/database/client";
import { paymentSessionAttempts } from "@scalius/database/schema";
import { eq } from "drizzle-orm";
import { claimSystemKv } from "../../utils/system-kv";
import { MESSAGE_COPY } from "./message-copy";
import { takeNotificationProviderBlockNotice, type NotificationProviderHealthChannel } from "./notification-provider-health";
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
 * so buyers' messages wait. Once per block; best effort, like the others.
 */
export async function sendChannelBlockedNotice(
  db: Database,
  env: Env,
  block: { channel: NotificationProviderHealthChannel; provider: string },
): Promise<void> {
  if (!(await takeNotificationProviderBlockNotice(db, block))) return;
  const store = await readStoreIdentity(db);
  const copy = MESSAGE_COPY[store.language].channelBlocked;
  await sendAdminPushNotice(db, env, {
    title: copy.title(copy.channel[block.channel]),
    body: copy.body(copy.channel[block.channel]),
    link: resolveDashboardLink(env, "/admin/settings/notifications"),
    data: { channel: block.channel, notificationType: "message_channel_blocked" },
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
