// `ctx.messaging`: e-mail, SMS and buyer pushes through the store's configured providers
// (the same core integrations order notifications use) and staff pushes
// through the staff notice path (COMMERCE-HOOKS H5, "Messaging").
//
// Who a message reaches (`@scalius/shared/plugins/messaging`):
//   - a customer by `customerId` needs `customers.view` (read_customers); the
//     contact details are resolved here and never returned to the app;
//   - `to` reaches a staff member's email address, or an address held in one
//     of the app's granted `messaging.recipients` fields (its own Objects,
//     found through the field's index); any other address needs the
//     sensitive `send_messages_any` scope. The store's sender is never a relay
//     for arbitrary mail on `read_customers` alone;
//   - `marketing: true` messages need only `marketing.send` (write_marketing):
//     they go only to a customer subscribed on that channel now (Customers &
//     marketing), to the subscribed address, and e-mail carries the
//     unsubscribe footer and RFC 2369/8058 list headers. They also keep the
//     store's quiet hours and weekly limit, over every app (`sendMarketing`).
// Every send counts against `storeLimits().plugins.messagesPerMinute`, and a
// message is at most `PLUGIN_MESSAGE_LIMITS`.

import { customers, systemKv, user } from "@scalius/database/schema";
import { sha256Hex } from "@scalius/shared/hash";
import { compactPhone } from "@scalius/shared/phone-input";
import { readPhoneNumber } from "@scalius/core/utils/store-country";
import { storeLimits } from "@scalius/shared/capacity";
import { PLUGIN_MESSAGE_KEY_RULE, PLUGIN_MESSAGE_LIMITS, PLUGIN_MESSAGE_RECIPIENT_RULE, pluginMessageTextFits, type PluginMessageRefusal, type PluginMessageResult } from "@scalius/shared/plugins/messaging";
import type { ObjectTypeDeclaration } from "@scalius/shared/plugins/objects";
import type { MarketingSendPermission } from "@scalius/core/modules/customer-marketing";
import { PluginError } from "@scalius/core/modules/plugins";
import type { Database } from "@scalius/database/client";
import { and, eq, lte, sql } from "drizzle-orm";
import { pluginWithinRate } from "./authority";
import type { PluginBridgeEnvironment } from "./bridge";
import { createAppProviders } from "./providers/app-providers";
import { createAppProviderRuntime } from "./providers/runtime";
import { storeTimeZoneOf } from "../utils/store-time-zone";

export interface PluginMessagingContext {
  pluginId: string;
  permissions: readonly string[];
  /** Who `to` may reach beyond staff: any address, or the granted recipient fields of the app's own records. */
  recipients: { anyAddress: boolean; fields: ReadonlyArray<{ object: string; field: string }> };
  /** The app's object types (`manifest.objects`), for the recipient lookups. */
  objects: Readonly<Record<string, ObjectTypeDeclaration>>;
  runtime: PluginBridgeEnvironment;
}

const EMAIL = /^[^\s@<>()",;:]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63}$/;
const E164 = /^\+[1-9]\d{6,14}$/;

function requireContactAccess(context: PluginMessagingContext): void {
  if (!context.permissions.includes("customers.view")) {
    throw new PluginError("messaging_not_allowed", "Sending to customers needs the read_customers scope.");
  }
}

const withinRate = (context: PluginMessagingContext) =>
  pluginWithinRate(context.runtime.env, "messaging", context.pluginId, storeLimits().plugins.messagesPerMinute);

/** For every message but marketing: a job's step that throws this runs again later by itself, without using a try. */
async function requireRate(context: PluginMessagingContext): Promise<void> {
  if (!(await withinRate(context))) {
    throw new PluginError("rate_limited", `Over ${storeLimits().plugins.messagesPerMinute} messages a minute; try again in a minute.`);
  }
}

function requireCustomerId(customerId: unknown): string {
  if (typeof customerId !== "string" || customerId.length < 1 || customerId.length > 128) {
    throw new PluginError("messaging_invalid", "customerId is a customer id.");
  }
  return customerId;
}

async function customerContact(context: PluginMessagingContext, customerId: unknown): Promise<{ email: string | null; phone: string | null }> {
  const id = requireCustomerId(customerId);
  const row = await context.runtime.db().select({ email: customers.email, phone: customers.phone })
    .from(customers).where(eq(customers.id, id)).get();
  if (!row) throw new PluginError("messaging_invalid", "The customer was not found.");
  return { email: row.email ?? null, phone: row.phone ?? null };
}

/**
 * Whether `to` (as the app passed it, trimmed) may be messaged: any address
 * with `send_messages_any`, a staff member's email, or a value one of the
 * granted recipient fields holds (one indexed row read per field).
 */
async function recipientAllowed(context: PluginMessagingContext, channel: "email" | "sms", to: string): Promise<boolean> {
  if (context.recipients.anyAddress) return true;
  const db = context.runtime.db();
  if (channel === "email") {
    const staff = await db.select({ id: user.id }).from(user)
      .where(and(eq(user.email, to.toLowerCase()), eq(user.banned, false))).get();
    if (staff) return true;
  }
  if (context.recipients.fields.length === 0) return false;
  const { objectRecordExists } = await import("@scalius/core/modules/objects");
  for (const { object, field } of context.recipients.fields) {
    const declaration = context.objects[object];
    if (declaration && await objectRecordExists(db, context.pluginId, object, declaration, { [field]: to })) return true;
  }
  return false;
}

async function requireRecipient(context: PluginMessagingContext, channel: "email" | "sms", to: string): Promise<void> {
  if (!(await recipientAllowed(context, channel, to))) throw new PluginError("messaging_recipient_not_allowed", PLUGIN_MESSAGE_RECIPIENT_RULE);
}

/**
 * The store's messaging as order notifications send it: the composed env,
 * the credential key, and the app provider a saved SMS or email choice may
 * name (never the calling app itself: the bridge refuses messaging inside a
 * provider operation).
 */
async function messagingRuntime(context: PluginMessagingContext) {
  const env = await context.runtime.composedEnv();
  const db = context.runtime.db();
  const encryptionKey = env.CREDENTIAL_ENCRYPTION_KEY;
  const appProviders = createAppProviders(createAppProviderRuntime({ env, db, ctx: context.runtime.ctx }), encryptionKey);
  return { env, db, encryptionKey, appProviders };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}

/** Marketing sends: the subscribed address and what the message must carry, or null (not subscribed). */
async function marketingPermission(context: PluginMessagingContext, { customerId, idempotencyKey: key }: { customerId?: string; idempotencyKey?: string }, channel: Channel) {
  if (!context.permissions.includes("marketing.send")) throw new PluginError("messaging_not_allowed", "Marketing messages need the write_marketing scope.");
  if (customerId === undefined) {
    throw new PluginError("messaging_invalid", "Marketing messages go to a customerId (consent is per customer).");
  }
  if (key === undefined) throw new PluginError("messaging_invalid", PLUGIN_MESSAGE_KEY_RULE);
  const id = requireCustomerId(customerId);
  const env = await context.runtime.composedEnv();
  const { marketingSendPermission } = await import("@scalius/core/modules/customer-marketing");
  const permission = await marketingSendPermission(context.runtime.db(), { customerId: id, channel }, {
    env: env as never,
    storefrontUrl: (env as { STOREFRONT_URL?: string }).STOREFRONT_URL,
  });
  return permission.allowed ? permission : null;
}

/** Text within `limit` (characters and/or UTF-8 bytes), or a `messaging_invalid` refusal. */
function text(value: unknown, field: string, limit: { chars?: number; bytes?: number }, required = true): string | undefined {
  if (value === undefined && !required) return undefined;
  if (!pluginMessageTextFits(value, limit)) {
    const size = limit.bytes !== undefined ? `${limit.bytes} bytes` : `${limit.chars} characters`;
    throw new PluginError("messaging_invalid", `${field} is text of at most ${size}.`);
  }
  return value;
}

/** Exactly one of `customerId` and `to`, outside marketing. */
function requireOneRecipient(input: { customerId?: unknown; to?: unknown }): void {
  if ((input.customerId === undefined) === (input.to === undefined)) {
    throw new PluginError("messaging_invalid", "Pass exactly one of customerId or to.");
  }
}

/** How long a sent email's or SMS's key is remembered: a repeat within it sends nothing. */
export const PLUGIN_EMAIL_IDEMPOTENCY_SECONDS = 24 * 60 * 60;
/** A marketing key is remembered this long, claimed or sent: no buyer gets one message twice. */
const MARKETING_KEY_SECONDS = 90 * 24 * 60 * 60;
/** A send claim older than this (a run that died mid-send) may be taken again; a marketing claim never. */
const PLUGIN_EMAIL_SEND_CLAIM_SECONDS = 120;
/** When a message the provider could not take may be tried again. */
const PROVIDER_RETRY_SECONDS = 5 * 60;
const IDEMPOTENCY_KEY = /^[\x20-\x7E]{8,200}$/u;

type Channel = "email" | "sms";
/** The provider's own answer: `uncertain` may have gone and is never sent again. */
interface Sent { success: boolean; retryable?: boolean; uncertain?: boolean }

const nowSeconds = () => Math.floor(Date.now() / 1000);
const isoAt = (seconds: number) => new Date(seconds * 1000).toISOString();

/** The `system_kv` row of an app's message key, and the key the provider gets (scoped to the app, so a gateway that dedupes never mixes two apps' messages). */
async function messageKey(context: PluginMessagingContext, channel: Channel, key: unknown): Promise<{ row: string; provider: string }> {
  if (typeof key !== "string" || !IDEMPOTENCY_KEY.test(key)) throw new PluginError("messaging_invalid", "idempotencyKey is 8 to 200 printable characters.");
  const row = `app-${channel}:${context.pluginId}:${await sha256Hex(key)}`;
  return { row, provider: `app-${channel}-${(await sha256Hex(row)).slice(0, 48)}` };
}

type KeyState = "sent" | "unconfirmed" | "sending";

/** Claims a message key for `seconds`; when another send holds it, what that send came to and until when it is remembered. */
async function claimKey(db: Database, row: string, now: number, seconds: number): Promise<{ state: "claimed" } | { state: KeyState; until: number }> {
  for (;;) {
    const won = await db.insert(systemKv)
      .values({ key: row, value: "sending", expiresAt: now + seconds })
      .onConflictDoUpdate({
        target: systemKv.key,
        set: { value: sql`excluded.value`, expiresAt: sql`excluded.expires_at` },
        setWhere: lte(systemKv.expiresAt, now),
      })
      .returning({ key: systemKv.key });
    if (won.length > 0) return { state: "claimed" };
    const held = await db.select({ value: systemKv.value, until: systemKv.expiresAt }).from(systemKv).where(eq(systemKv.key, row)).get();
    // Gone in between: that send gave its key back, so this one may have it.
    if (held) return { state: held.value === "sent" || held.value === "unconfirmed" ? held.value : "sending", until: held.until ?? now };
  }
}
const releaseKey = (db: Database, row: string) => db.delete(systemKv).where(eq(systemKv.key, row)).run();

/** Runs cleanup that must not hide what happened to the message itself. */
async function quietly(context: PluginMessagingContext, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (error) {
    console.warn("[plugins] a message's claim could not be written back", { pluginId: context.pluginId, error: error instanceof Error ? error.name : typeof error });
  }
}

const sentBefore: PluginMessageResult = { status: "sent", duplicate: true };
const later = (reason: PluginMessageRefusal, seconds: number): PluginMessageResult => ({ status: "later", reason, at: isoAt(seconds) });
const refused = (reason: PluginMessageRefusal): PluginMessageResult => ({ status: "refused", reason });

/**
 * What the app is told of a send, once its key says the same: a message that
 * went or may have gone keeps the key for `seconds`; any other gives back
 * what it had claimed (`release`), and may be sent again.
 */
async function settle(
  context: PluginMessagingContext,
  row: string | null,
  sent: Sent,
  at: { now: number; seconds: number },
  release: () => Promise<void>,
): Promise<PluginMessageResult> {
  if (sent.success || sent.uncertain) {
    const value: KeyState = sent.success ? "sent" : "unconfirmed";
    if (row) {
      await quietly(context, () => context.runtime.db().update(systemKv).set({ value, expiresAt: at.now + at.seconds }).where(eq(systemKv.key, row)).run());
    }
    return sent.success ? { status: "sent" } : refused("unconfirmed");
  }
  await release();
  return sent.retryable === false ? refused("provider_failed") : later("provider_failed", at.now + PROVIDER_RETRY_SECONDS);
}

/**
 * Sends at most once per app and `idempotencyKey` within 24 hours (a
 * `system_kv` claim, the stable API's retry window). The key is looked at
 * first, so a repeat costs nothing of the app's messages a minute. A send that
 * went or may have gone keeps the key; any other gives it back. A run that
 * died between claiming and sending leaves a claim that ends after two
 * minutes (`later`), so its retry sends then (at most one duplicate, never a
 * loss).
 */
async function sendOnce(
  context: PluginMessagingContext,
  key: unknown,
  send: (providerKey: string | undefined) => Promise<Sent>,
  channel: Channel,
): Promise<PluginMessageResult> {
  const db = context.runtime.db();
  const now = nowSeconds();
  const named = key === undefined ? null : await messageKey(context, channel, key);
  if (named) {
    const claim = await claimKey(db, named.row, now, PLUGIN_EMAIL_SEND_CLAIM_SECONDS);
    if (claim.state === "sent") return sentBefore;
    if (claim.state === "sending") return { ...later("unconfirmed", claim.until), duplicate: true };
    if (claim.state === "unconfirmed") return { ...refused("unconfirmed"), duplicate: true };
  }
  const release = async () => { if (named) await quietly(context, () => releaseKey(db, named.row)); };
  let sent: Sent;
  try {
    await requireRate(context);
    sent = await send(named?.provider);
  } catch (error) {
    await release();
    throw error;
  }
  return settle(context, named?.row ?? null, sent, { now, seconds: PLUGIN_EMAIL_IDEMPOTENCY_SECONDS }, release);
}

/**
 * A marketing message to a subscribed customer, under what the store promises
 * its buyers whichever apps it runs: none in the night of the customer's own
 * clock, at most the week's limit over every app, one per unsubmitted
 * checkout's consent, and never the same message twice. Everything is claimed
 * before the send, and given back by whatever stops it before the send or by a
 * send that certainly did not go. A run that dies in between keeps its claims,
 * so that message is lost, never doubled.
 */
async function sendMarketing(
  context: PluginMessagingContext,
  input: { customerId?: string; idempotencyKey?: string },
  channel: Channel,
  permission: MarketingSendPermission,
  send: (providerKey: string) => Promise<Sent>,
): Promise<PluginMessageResult> {
  const { claimMarketingSend, claimSingleUseMarketingSend, marketingSendTime, readMarketingConsentSettings, releaseMarketingSend, releaseSingleUseMarketingSend } = await import("@scalius/core/modules/customer-marketing");
  const db = context.runtime.db();
  const customerId = requireCustomerId(input.customerId);
  const target = { customerId, channel };
  const key = await messageKey(context, channel, input.idempotencyKey);
  const { sending } = await readMarketingConsentSettings(db);
  const now = nowSeconds();
  const day = marketingSendTime(sending, { country: permission.country, storeTimeZone: storeTimeZoneOf(await context.runtime.composedEnv()), now });
  if (day > now) return later("quiet_hours", day);
  const claim = await claimKey(db, key.row, now, MARKETING_KEY_SECONDS);
  if (claim.state !== "claimed") return claim.state === "sent" ? sentBefore : { ...refused("unconfirmed"), duplicate: true };
  let slotTaken = false;
  let consentTaken = false;
  const release = async () => {
    if (consentTaken) await quietly(context, () => releaseSingleUseMarketingSend(db, target, now));
    if (slotTaken) await quietly(context, () => releaseMarketingSend(db, { customerId, at: now }));
    // Last: once the key is free the message may be sent again.
    await quietly(context, () => releaseKey(db, key.row));
  };
  const refuse = async (answer: PluginMessageResult) => {
    await release();
    return answer;
  };
  try {
    if (!(await withinRate(context))) return await refuse(later("limit", now + 60));
    const slot = await claimMarketingSend(db, { customerId, weeklyLimit: sending.weeklyLimit, now });
    if (!slot.ok) return await refuse(later("limit", slot.freeAt));
    slotTaken = true;
    if (permission.singleUse) {
      consentTaken = await claimSingleUseMarketingSend(db, target, now);
      if (!consentTaken) return await refuse(refused("no_consent"));
    }
  } catch (error) {
    await release();
    throw error;
  }
  let sent: Sent;
  try {
    sent = await send(key.provider);
  } catch (error) {
    // A sender throws only what cannot have gone, or what its provider dedupes on the key.
    console.warn("[plugins] marketing send failed", { pluginId: context.pluginId, channel, error: error instanceof Error ? error.name : typeof error });
    sent = { success: false };
  }
  return settle(context, key.row, sent, { now, seconds: MARKETING_KEY_SECONDS }, release);
}

/** The words in the customer's language when the app gave them, else its own. */
function wordsIn<T extends object>(input: T & { translations?: Record<string, Partial<T>> }, language: string): T {
  const translated = input.translations && Object.hasOwn(input.translations, language) ? input.translations[language] : undefined;
  return translated ? { ...input, ...translated } : input;
}

function emailWords(input: { subject: string; html: string; text?: string }) {
  return {
    subject: text(input?.subject, "subject", { chars: PLUGIN_MESSAGE_LIMITS.subjectChars })!,
    html: text(input?.html, "html", { bytes: PLUGIN_MESSAGE_LIMITS.htmlBytes })!,
    text: text(input?.text, "text", { bytes: PLUGIN_MESSAGE_LIMITS.textBytes }, false),
  };
}

type EmailInput = { customerId?: string; to?: string; subject: string; html: string; text?: string; marketing?: boolean; idempotencyKey?: string; translations?: Record<string, { subject: string; html: string; text?: string }> };

export async function sendPluginEmail(context: PluginMessagingContext, input: EmailInput): Promise<PluginMessageResult> {
  const words = emailWords(input);
  const deliver = async (message: { to: string; subject: string; html: string; text?: string; headers?: Record<string, string>; idempotencyKey?: string }) => {
    const { env, db, encryptionKey, appProviders } = await messagingRuntime(context);
    const { sendEmail } = await import("@scalius/core/integrations/email");
    return sendEmail(message, { env: env as never, db, encryptionKey, appProviders });
  };
  if (input?.marketing === true) {
    const permission = await marketingPermission(context, input, "email");
    if (!permission) return refused("no_consent");
    const { subject, html, text: plain } = emailWords(wordsIn(input, permission.language));
    const unsubscribe = permission.unsubscribeUrl!;
    const { footer } = permission;
    return sendMarketing(context, input, "email", permission, (providerKey) => deliver({
      to: permission.contact!,
      subject,
      html: `${html}<p style="margin:24px 0 0;font-size:12px;line-height:1.5;color:#5f6368;">${escapeHtml(footer.text)} <a href="${escapeHtml(unsubscribe)}">${escapeHtml(footer.unsubscribeLabel)}</a></p>`,
      text: `${plain ?? ""}\n\n${footer.text}\n${footer.unsubscribeLabel}: ${unsubscribe}`.trim(),
      headers: permission.headers,
      idempotencyKey: providerKey,
    }));
  }
  requireOneRecipient(input);
  let to: string;
  if (input.customerId !== undefined) {
    requireContactAccess(context);
    const email = (await customerContact(context, input.customerId)).email?.trim();
    if (!email || !EMAIL.test(email)) return refused("no_contact");
    to = email;
  } else {
    if (typeof input.to !== "string" || !EMAIL.test(input.to.trim())) throw new PluginError("messaging_invalid", "to is an e-mail address.");
    to = input.to.trim();
    await requireRecipient(context, "email", to);
  }
  return sendOnce(context, input.idempotencyKey, (providerKey) => deliver({
    to,
    subject: words.subject,
    html: words.html,
    ...(words.text ? { text: words.text } : {}),
    ...(providerKey ? { idempotencyKey: providerKey } : {}),
  }), "email");
}

/** A phone number the SMS providers take (E.164), or null; one without its country code is read in the main market's only one. */
async function smsNumber(context: PluginMessagingContext, raw: string | null | undefined): Promise<string | null> {
  const compact = typeof raw === "string" ? compactPhone(raw) : "";
  return E164.test(compact) ? compact : readPhoneNumber(context.runtime.db(), compact);
}

type SmsInput = { customerId?: string; to?: string; text: string; marketing?: boolean; idempotencyKey?: string; translations?: Record<string, { text: string }> };

export async function sendPluginSms(context: PluginMessagingContext, input: SmsInput): Promise<PluginMessageResult> {
  const message = text(input?.text, "text", { chars: PLUGIN_MESSAGE_LIMITS.smsChars })!;
  const marketing = input?.marketing === true ? await marketingPermission(context, input, "sms") : undefined;
  if (marketing === null) return refused("no_consent");
  let phone: string | null;
  if (marketing) {
    phone = await smsNumber(context, marketing.contact);
    if (!phone) return refused("no_contact");
  } else {
    requireOneRecipient(input);
    if (input.customerId !== undefined) {
      requireContactAccess(context);
      phone = await smsNumber(context, (await customerContact(context, input.customerId)).phone);
      if (!phone) return refused("no_contact");
    } else {
      phone = typeof input.to === "string" ? await smsNumber(context, input.to) : null;
      if (!phone) throw new PluginError("messaging_invalid", "to is a phone number (+8801XXXXXXXXX).");
      await requireRecipient(context, "sms", (input.to as string).trim());
    }
  }
  const { db, encryptionKey, appProviders } = await messagingRuntime(context);
  const { getActiveSmsProvider } = await import("@scalius/core/integrations/sms");
  const provider = await getActiveSmsProvider(db, encryptionKey, appProviders);
  if (!provider) throw new PluginError("messaging_unavailable", "No SMS provider is configured.");
  const send = (words: string) => (providerKey: string | undefined) =>
    provider.send({ to: phone!, text: words, ...(providerKey ? { idempotencyKey: providerKey } : {}) }, {});
  if (!marketing) return sendOnce(context, input.idempotencyKey, send(message), "sms");
  const words = text(wordsIn(input, marketing.language).text, "text", { chars: PLUGIN_MESSAGE_LIMITS.smsChars })!;
  return sendMarketing(context, input, "sms", marketing, send(`${words}\n\n${marketing.footer.text}\n${marketing.footer.unsubscribeLabel}: ${marketing.unsubscribeUrl}`));
}

export async function notifyPluginStaff(
  context: PluginMessagingContext,
  input: { title: string; body?: string; url?: string },
): Promise<void> {
  const title = text(input?.title, "title", { chars: 80 })!;
  const body = text(input?.body, "body", { chars: 300 }, false);
  const url = input?.url;
  if (url !== undefined && (typeof url !== "string" || !/^\/admin(?:\/[^\s]*)?$/.test(url) || url.startsWith("//"))) {
    throw new PluginError("messaging_invalid", "url is a dashboard path starting with /admin.");
  }
  await requireRate(context);
  const env = await context.runtime.composedEnv();
  const { resolveDashboardLink, sendAdminPushNotice } = await import("@scalius/core/modules/notifications");
  await sendAdminPushNotice(context.runtime.db(), env, {
    title,
    body: body ?? "",
    link: url ? resolveDashboardLink(env, url) : null,
    data: { pluginId: context.pluginId, notificationType: "plugin_notice" },
  });
}

/**
 * A browser notification to one buyer through the store's push delivery
 * (Web Push, or the merchant's app push provider). It reaches a customer, so
 * it needs `customers.view`; the link is a store path, never another site.
 */
export async function pushPluginCustomer(
  context: PluginMessagingContext,
  input: { customerId: string; title: string; body?: string; url?: string; tag?: string },
): Promise<{ delivered: boolean }> {
  requireContactAccess(context);
  const customerId = requireCustomerId(input?.customerId);
  const title = text(input.title, "title", { chars: 120 })!;
  const body = text(input.body, "body", { chars: 500 }, false);
  const url = input.url;
  if (url !== undefined && (typeof url !== "string" || !/^\/(?!\/)[^\s\\]{0,1999}$/.test(url) || url.startsWith("/admin"))) {
    throw new PluginError("messaging_invalid", "url is a store path starting with /.");
  }
  const tag = input.tag;
  if (tag !== undefined && (typeof tag !== "string" || !/^[a-z0-9_.:-]{1,64}$/.test(tag))) {
    throw new PluginError("messaging_invalid", "tag is 1 to 64 lowercase letters, digits, dots, colons, dashes or underscores.");
  }
  await requireRate(context);
  const { env, db, appProviders } = await messagingRuntime(context);
  const { sendCustomerPush } = await import("@scalius/core/modules/notifications");
  return sendCustomerPush(db, env as never, appProviders, {
    customerId,
    notification: { title, body: body ?? "", ...(url ? { url } : {}), ...(tag ? { tag: `${context.pluginId}:${tag}`.slice(0, 64) } : {}) },
  });
}
