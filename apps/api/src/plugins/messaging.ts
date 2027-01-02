// `ctx.messaging`: e-mail, SMS and buyer pushes through the store's configured providers
// (the same core integrations order notifications use) and staff pushes
// through the staff notice path.
//
// Who a message reaches (`Person`, `@scalius/shared/plugins/messaging`). The
// contact details are resolved here and never returned to the app, in an
// answer, an error or a log:
//   - `{ customer }` needs `customers.view` (read_customers); `{ order }`, the
//     order's own contact and never the customer's instead, `orders.view` too;
//   - `{ address }` reaches a staff member's email address, or an address held
//     in one of the app's granted `messaging.recipients` fields (its own
//     Objects, found through the field's index); any other address needs the
//     sensitive `send_messages_any` scope. The store's sender is never a relay
//     for arbitrary mail on `read_customers` alone;
//   - `marketing: true` messages need `marketing.send` (write_marketing): they
//     go only to a customer subscribed on that channel now (Customers &
//     marketing), to the subscribed address, whether the app names the customer
//     or an order of theirs, and e-mail carries the unsubscribe footer and RFC
//     2369/8058 list headers. They also keep the store's quiet hours and
//     weekly limit, over every app (`sendMarketing`).
// Its words go out in the reader's language: that of the order, of the customer's
// latest order, else the store's.
// `payLink` names an order of the reader's: its private link is made inside the
// send (../notification-content/message-pay-link.ts), so a repeat under a key
// makes none, and it is in no answer, log or audit row.
// Chat messages (`ctx.messaging.chat`) are in ./messaging-chat.ts, on what is
// exported here.
// Every send counts against `storeLimits().plugins.messagesPerMinute`, and a
// message is at most `PLUGIN_MESSAGE_LIMITS`. One app sends one person at most
// `personPerDay` messages that are not marketing; staff are not counted, and
// what core itself sends (codes, order mails, replies in a conversation) never
// passes here.

import { customers, orders, systemKv, user } from "@scalius/database/schema";
import { sha256Hex } from "@scalius/shared/hash";
import { storeLimits } from "@scalius/shared/capacity";
import { PAY_LINK_MARK, PLUGIN_MARKETING_KEY_SECONDS, PLUGIN_MESSAGE_KEY_SECONDS, PLUGIN_MESSAGE_LIMITS, PLUGIN_MESSAGE_RECIPIENT_RULE, pluginMessageProblem, pluginMessageTextFits, pluginMessageTexts, type Buyer, type Person, type PluginMessageHtml, type PluginMessageRefusal, type PluginMessageResult } from "@scalius/shared/plugins/messaging";
import { messageRowOf, type MessagePurpose } from "@scalius/shared/message-purposes";
import type { AppText } from "@scalius/shared/plugins/reader-text";
import type { ObjectTypeDeclaration } from "@scalius/shared/plugins/objects";
import type { MarketingSendPermission } from "@scalius/core/modules/customer-marketing";
import { PluginError } from "@scalius/core/modules/plugins";
import { mayHaveGone, noSender, sendFailureOf, SENDER_NOT_SET_UP } from "@scalius/core/integrations/provider-port";
import { EmailFailure } from "@scalius/core/integrations/email";
import { SenderPaused } from "@scalius/core/modules/notifications";
import type { ProviderError } from "@scalius/shared/plugins/providers";
import { claimSend, releaseSend, type SendWindow } from "@scalius/core/utils/send-limit";
import { dealtWithSql } from "@scalius/core/modules/customers";
import { isPastOrderSql, orderConversationSql, wasPlacedSql } from "@scalius/core/modules/order-kernel";
import type { Database } from "@scalius/database/client";
import { and, eq, gt, isNull, lte, sql } from "drizzle-orm";
import { pluginWithinRate } from "./authority";
import type { PluginBridgeEnvironment } from "./bridge";
import { createAppProviders } from "./providers/app-providers";
import { createAppProviderRuntime } from "./providers/runtime";
import { storeTimeZoneOf } from "../utils/store-time-zone";
import { makeMessagePayLink, phoneNumberOf, type PayLinkReader } from "../notification-content/message-pay-link";

export interface PluginMessagingContext {
  pluginId: string;
  /** Who the app stands on in a thread: the operator, else the Super Admin who approved it. */
  approverId: string;
  permissions: Pick<ReadonlySet<string>, "has">;
  /** Whom `to: { address }` may reach beyond staff: any address, or the granted recipient fields of the app's own records. */
  recipients: { readonly anyAddress: boolean; recipients: ReadonlyArray<{ object: string; field: string }> };
  /** The app's object types (`manifest.objects`), for the recipient lookups. */
  objects: Readonly<Record<string, ObjectTypeDeclaration>>;
  runtime: PluginBridgeEnvironment;
}

const EMAIL = /^[^\s@<>()",;:]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63}$/;

/** What an app passes: `to`, or the names apps built before 2.0.0 say it with (`customerId`, a bare address), which reach the same person. */
export interface Addressed { to?: Person | string; customerId?: string; marketing?: boolean; payLink?: string; idempotencyKey?: string }

/** The one person a message names, once the grant allows it. */
export function requirePerson(context: PluginMessagingContext, channel: Channel | "push", input: Addressed): Person {
  const { customerId, to: named, marketing } = input ?? {};
  const to = customerId === undefined ? (typeof named === "string" ? { address: named } : named)
    : named === undefined || marketing === true ? { customer: customerId } : undefined;
  const problem = pluginMessageProblem(channel, { ...input, to }, {
    // Asked one by one: what a message does not need is not asked for, so the audit names no right for it.
    get customers() { return context.permissions.has("customers.view"); },
    get orders() { return context.permissions.has("orders.view"); },
    get marketing() { return context.permissions.has("marketing.send"); },
  });
  if (problem) throw new PluginError(problem.code, problem.message);
  return to!;
}

const withinRate = (context: PluginMessagingContext) =>
  pluginWithinRate(context.runtime.env, "messaging", context.pluginId, storeLimits().plugins.messagesPerMinute);

/** For every message but marketing: a job's step that throws this runs again later by itself, without using a try. */
async function requireRate(context: PluginMessagingContext): Promise<void> {
  if (!(await withinRate(context))) {
    throw new PluginError("rate_limited", `Over ${storeLimits().plugins.messagesPerMinute} messages a minute; try again in a minute.`);
  }
}

/** A buyer as a message finds them: the contact, the customer whose consent counts, the account whose browsers a push reaches, and the language they shopped in. Undefined for an unknown one or a trashed order. A past order entered as history has no contact here: its buyer had their messages then. Nor has a checkout that was never placed, or a customer known only from one: reminding them is marketing, which asks their consent. */
export async function readBuyer(context: PluginMessagingContext, buyer: Buyer) {
  const { buyerLanguage, buyerLocaleSql, latestOrderPresenceSql } = await import("@scalius/core/modules/notifications");
  const db = context.runtime.db();
  const row = "order" in buyer
    ? await db.select({
        email: orders.customerEmail, phone: orders.customerPhone, customerId: orders.customerId, accountId: orders.accountOwnerCustomerId,
        locale: buyerLocaleSql(orders.presence), known: sql<number>`${wasPlacedSql()} - ${isPastOrderSql()}`, conversationId: orderConversationSql(),
      }).from(orders).where(and(eq(orders.id, buyer.order), isNull(orders.deletedAt))).get()
    : await db.select({
        email: customers.email, phone: customers.phone, customerId: customers.id, accountId: customers.id,
        locale: buyerLocaleSql(latestOrderPresenceSql(customers.id)), known: dealtWithSql(), conversationId: sql<string | null>`NULL`,
      }).from(customers).where(eq(customers.id, buyer.customer)).get();
  return row && { ...row, ...(Number(row.known) === 1 ? {} : { email: null, phone: null, accountId: null }), language: buyerLanguage(row.locale) };
}

export async function contactOf(context: PluginMessagingContext, buyer: Buyer) {
  const contact = await readBuyer(context, buyer);
  if (!contact) throw new PluginError("messaging_invalid", `The ${"order" in buyer ? "order" : "customer"} was not found.`);
  return contact;
}

/** The store's language, for a reader the store knows nothing about (`{ address }`). */
const storeLanguage = async (context: PluginMessagingContext): Promise<string> =>
  (await (await import("@scalius/core/modules/notifications")).readStoreLocales(context.runtime.db())).defaultLocale;

/**
 * Who an address (as the app passed it, trimmed) belongs to: a staff member's
 * email, or `person`: any other with `send_messages_any`, else a value one of
 * the granted recipient fields holds (one indexed row read per field). Refuses
 * the rest.
 */
async function requireRecipient(context: PluginMessagingContext, channel: "email" | "sms", to: string): Promise<"staff" | "person"> {
  const db = context.runtime.db();
  if (channel === "email" && await db.select({ id: user.id }).from(user)
    .where(and(eq(user.email, to.toLowerCase()), eq(user.banned, false))).get()) return "staff";
  if (context.recipients.anyAddress) return "person";
  const { objectRecordExists } = await import("@scalius/core/modules/objects");
  for (const { object, field } of context.recipients.recipients) {
    const declaration = context.objects[object];
    if (declaration && await objectRecordExists(db, context.pluginId, object, declaration, { [field]: to })) return "person";
  }
  throw new PluginError("messaging_recipient_not_allowed", PLUGIN_MESSAGE_RECIPIENT_RULE);
}

/**
 * The store's messaging as order notifications send it: the composed env,
 * the credential key, and the app provider a saved SMS or email choice may
 * name (never the calling app itself: the bridge refuses messaging inside a
 * provider operation).
 */
export async function messagingRuntime(context: PluginMessagingContext) {
  const env = await context.runtime.composedEnv();
  const db = context.runtime.db();
  const encryptionKey = env.CREDENTIAL_ENCRYPTION_KEY;
  const appProviders = createAppProviders(createAppProviderRuntime({ env, db, ctx: context.runtime.ctx }), encryptionKey);
  return { env, db, encryptionKey, appProviders };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}

/** The customer a marketing message is for (an order stands for its customer), and what the message must carry. Null, whatever the reason: the app hears `no_consent` and learns nothing else about them. */
export async function marketingPermission(context: PluginMessagingContext, buyer: Buyer, channel: "email" | "sms" | "whatsapp"): Promise<{ customerId: string; permission: MarketingSendPermission } | null> {
  const customerId = "order" in buyer ? (await readBuyer(context, buyer))?.customerId : buyer.customer;
  if (!customerId) return null;
  const env = await context.runtime.composedEnv();
  const { marketingSendPermission } = await import("@scalius/core/modules/customer-marketing");
  const permission = await marketingSendPermission(context.runtime.db(), { customerId, channel }, {
    env: env as never,
    storefrontUrl: (env as { STOREFRONT_URL?: string }).STOREFRONT_URL,
  });
  return permission.allowed ? { customerId, permission } : null;
}

/** The message's texts as a reader of `language` gets them (without one: only checked), or a `messaging_invalid` refusal. */
export function textsIn(channel: Channel | "push", input: object, language?: string): Record<string, string> {
  const read = pluginMessageTexts(channel, (input ?? {}) as Record<string, unknown>, language);
  if ("problem" in read) throw new PluginError("messaging_invalid", read.problem);
  return read.texts;
}

/** A staff notice's text, or a `messaging_invalid` refusal. */
function noticeText(value: unknown, field: string, chars: number): string {
  if (!pluginMessageTextFits(value, { chars })) throw new PluginError("messaging_invalid", `${field} is text of at most ${chars} characters.`);
  return value;
}

/** A send claim older than this (a run that died mid-send) may be taken again; a marketing claim never. */
const PLUGIN_EMAIL_SEND_CLAIM_SECONDS = 120;
/** When a message the provider could not take may be tried again. */
const PROVIDER_RETRY_SECONDS = 5 * 60;
/** The same when the provider refuses the store's own account, which only the merchant can correct. */
const PROVIDER_REPAIR_SECONDS = 60 * 60;
const IDEMPOTENCY_KEY = /^[\x20-\x7E]{8,200}$/u;

/** How a message goes out, and under what its key is kept. */
type Channel = "email" | "sms" | "chat";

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
/** The answer to a repeat of a message that went under this key; null when none did. */
export async function sentUnderKey(context: PluginMessagingContext, channel: Channel, key: unknown): Promise<PluginMessageResult | null> {
  if (key === undefined) return null;
  const { row } = await messageKey(context, channel, key);
  const held = await context.runtime.db().select({ value: systemKv.value }).from(systemKv).where(and(eq(systemKv.key, row), gt(systemKv.expiresAt, nowSeconds()))).get();
  return held?.value === "sent" ? sentBefore : null;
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
export const refused = (reason: PluginMessageRefusal): PluginMessageResult => ({ status: "refused", reason });

/** Thrown inside a send that turned out not to go: what the app is told. */
class NotSent extends Error {
  constructor(readonly answer: PluginMessageResult) { super("not_sent"); }
}

/**
 * Writes the pay link a message asks for into its words, inside the send, so
 * the claims before it are given back when there is none to send. `went` puts
 * it on the order's timeline once the message is out.
 */
export async function payLinkWriter(context: PluginMessagingContext, orderId: string | undefined, reader: PayLinkReader, messageId: string | undefined) {
  if (orderId === undefined) return { fill: (words: string) => words, went: async () => {} };
  const db = context.runtime.db();
  const link = await makeMessagePayLink({ db, env: await context.runtime.composedEnv(), ctx: context.runtime.ctx }, orderId, reader, messageId);
  if ("refused" in link) throw new NotSent(refused(link.refused));
  return {
    fill: (words: string, write: (url: string) => string = (url) => url) => words.replaceAll(PAY_LINK_MARK, write(link.url)),
    went: async (via: Channel) => {
      const { recordOrderEvent } = await import("@scalius/core/modules/orders");
      await recordOrderEvent(db, { orderId, kind: "payment_link", actorId: `app:${context.pluginId}`, data: { change: "sent", via } });
    },
  };
}

/**
 * Sends, and what the app is told of it once its key says the same: a message
 * that went or may have gone keeps the key for `seconds`; any other gives back
 * what it had claimed (`release`), and may be sent again.
 */
async function sendAndSettle(
  context: PluginMessagingContext,
  row: string | null,
  send: () => Promise<unknown>,
  at: { now: number; seconds: number },
  release: () => Promise<void>,
): Promise<PluginMessageResult> {
  let failure: ProviderError | null = null;
  try {
    await send();
  } catch (error) {
    if (error instanceof NotSent) {
      await release();
      return error.answer;
    }
    failure = sendFailureOf(error);
  }
  if (!failure || mayHaveGone(failure)) {
    const value: KeyState = failure ? "unconfirmed" : "sent";
    if (row) {
      await quietly(context, () => context.runtime.db().update(systemKv).set({ value, expiresAt: at.now + at.seconds }).where(eq(systemKv.key, row)).run());
    }
    return failure ? refused("unconfirmed") : { status: "sent" };
  }
  await release();
  if (failure instanceof SenderPaused) return later("provider_failed", failure.opensAt);
  if (failure.category === "declined") return refused("provider_failed");
  if (failure.code === SENDER_NOT_SET_UP) return later("not_set_up", at.now + PROVIDER_REPAIR_SECONDS);
  const opens = failure instanceof EmailFailure ? failure.refusal.until : undefined;
  if (opens) return later("provider_failed", Math.max(at.now + 60, Math.floor(opens.getTime() / 1000)));
  return later("provider_failed", at.now + (failure.category === "misconfigured" ? PROVIDER_REPAIR_SECONDS : PROVIDER_RETRY_SECONDS));
}

/**
 * Sends at most once per app and `idempotencyKey` within 24 hours (a
 * `system_kv` claim, the stable API's retry window). The key is looked at
 * first, so a repeat costs nothing of the app's messages a minute. A send that
 * went or may have gone keeps the key; any other gives it back. A run that
 * died between claiming and sending leaves a claim that ends after two
 * minutes (`later`), so its retry sends then (at most one duplicate, never a
 * loss). `person` (their address; null for staff) has at most so many of the
 * app's messages a day: the place is taken before the send and given back with
 * the key.
 */
export async function sendOnce(
  context: PluginMessagingContext,
  key: unknown,
  send: (providerKey: string | undefined) => Promise<unknown>,
  channel: Channel,
  person: string | null,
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
  let day: SendWindow | null = null;
  const release = async () => {
    const taken = day;
    if (taken) await quietly(context, () => releaseSend(db, taken, now));
    if (named) await quietly(context, () => releaseKey(db, named.row));
  };
  try {
    await requireRate(context);
    if (person !== null) {
      const { appMessageDay } = await import("@scalius/core/modules/customers");
      const window = await appMessageDay((await context.runtime.composedEnv()).CREDENTIAL_ENCRYPTION_KEY, context.pluginId, person);
      const place = await claimSend(db, window, PLUGIN_MESSAGE_LIMITS.personPerDay, now);
      if (!place.ok) {
        await release();
        return later("limit", place.freeAt);
      }
      day = window;
    }
  } catch (error) {
    await release();
    throw error;
  }
  return sendAndSettle(context, named?.row ?? null, () => send(named?.provider), { now, seconds: PLUGIN_MESSAGE_KEY_SECONDS }, release);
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
export async function sendMarketing(
  context: PluginMessagingContext,
  { customerId, permission }: { customerId: string; permission: MarketingSendPermission },
  idempotencyKey: unknown,
  channel: Channel,
  send: (providerKey: string) => Promise<unknown>,
): Promise<PluginMessageResult> {
  const { claimMarketingSend, claimSingleUseMarketingSend, marketingSendTime, readMarketingConsentSettings, releaseMarketingSend, releaseSingleUseMarketingSend } = await import("@scalius/core/modules/customer-marketing");
  const db = context.runtime.db();
  // A chat's marketing goes on WhatsApp alone, under the consent given for it.
  const target = { customerId, channel: channel === "chat" ? "whatsapp" as const : channel };
  const key = await messageKey(context, channel, idempotencyKey);
  const { sending } = await readMarketingConsentSettings(db);
  const now = nowSeconds();
  const day = marketingSendTime(sending, { country: permission.country, storeTimeZone: storeTimeZoneOf(await context.runtime.composedEnv()), now });
  if (day > now) return later("quiet_hours", day);
  const claim = await claimKey(db, key.row, now, PLUGIN_MARKETING_KEY_SECONDS);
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
  return sendAndSettle(context, key.row, () => send(key.provider), { now, seconds: PLUGIN_MARKETING_KEY_SECONDS }, release);
}

/** Marketing words by language as apps built before 2.0.0 give them, beside a plain text; exactly the customer's language, else the plain ones. */
interface Translated<Words> { translations?: Record<string, Words> }
function translated<T extends object>(input: T & Translated<object>, language: string): T {
  const words = input.translations && Object.hasOwn(input.translations, language) ? input.translations[language] : undefined;
  return words ? { ...input, ...words } : input;
}

export type EmailInput = Addressed & { subject: AppText; html: PluginMessageHtml; text?: AppText } & Translated<{ subject: string; html: string; text?: string }>;

export async function sendPluginEmail(context: PluginMessagingContext, input: EmailInput): Promise<PluginMessageResult> {
  textsIn("email", input);
  const person = requirePerson(context, "email", input);
  const deliver = async (message: { purpose: Exclude<MessagePurpose, "code">; to: string; subject: string; html: string; text?: string; headers?: Record<string, string>; idempotencyKey?: string }) => {
    const link = await payLinkWriter(context, input.payLink, { email: message.to }, message.idempotencyKey);
    const { env, db, encryptionKey, appProviders } = await messagingRuntime(context);
    const { sendEmailUnderPause } = await import("@scalius/core/modules/notifications");
    const html = link.fill(message.html, escapeHtml);
    await sendEmailUnderPause(db, { ...message, startedBy: "app", html, ...(message.text ? { text: link.fill(message.text) } : {}) }, { env: env as never, encryptionKey, appProviders });
    await link.went("email");
  };
  if (input.marketing === true) {
    const allowed = await marketingPermission(context, person as Buyer, "email");
    if (!allowed) return refused("no_consent");
    const { permission } = allowed;
    const { subject, html, text } = textsIn("email", translated(input, permission.language), permission.language);
    const unsubscribe = permission.unsubscribeUrl!;
    const { footer } = permission;
    return sendMarketing(context, allowed, input.idempotencyKey, "email", (providerKey) => deliver({
      purpose: "marketing",
      to: permission.contact!,
      subject: subject!,
      html: `${html}<p style="margin:24px 0 0;font-size:12px;line-height:1.5;color:#5f6368;">${escapeHtml(footer.text)} <a href="${escapeHtml(unsubscribe)}">${escapeHtml(footer.unsubscribeLabel)}</a></p>`,
      text: `${text ?? ""}\n\n${footer.text}\n${footer.unsubscribeLabel}: ${unsubscribe}`.trim(),
      headers: permission.headers,
      idempotencyKey: providerKey,
    }));
  }
  let to: string;
  let language: string;
  let staff = false;
  if ("address" in person) {
    to = person.address.trim();
    if (!EMAIL.test(to)) throw new PluginError("messaging_invalid", "to: { address } is an e-mail address.");
    staff = await requireRecipient(context, "email", to) === "staff";
    language = await storeLanguage(context);
  } else {
    const contact = await contactOf(context, person);
    to = contact.email?.trim() ?? "";
    if (!EMAIL.test(to)) return refused("no_contact");
    language = contact.language;
  }
  const { subject, html, text } = textsIn("email", input, language);
  return sendOnce(context, input.idempotencyKey, (providerKey) => deliver({
    purpose: staff ? "staff" : purposeOf(person, input),
    to,
    subject: subject!,
    html: html!,
    ...(text ? { text } : {}),
    ...(providerKey ? { idempotencyKey: providerKey } : {}),
  }), "email", staff ? null : to);
}

/** A phone number the SMS providers take (E.164), or null; one without its country code is read in the main market's only one. */
export async function smsNumber(context: PluginMessagingContext, raw: string | null | undefined): Promise<string | null> {
  return phoneNumberOf(context.runtime.db(), raw);
}

/** What an app's message that is not marketing is for, as the platform knows it: an app declares nothing. */
const purposeOf = (person: Person, { payLink }: Addressed) => ("order" in person || payLink !== undefined ? "order" : "service");

export type SmsInput = Addressed & { text: AppText } & Translated<{ text: string }>;

export async function sendPluginSms(context: PluginMessagingContext, input: SmsInput): Promise<PluginMessageResult> {
  textsIn("sms", input);
  const person = requirePerson(context, "sms", input);
  const allowed = input.marketing === true ? await marketingPermission(context, person as Buyer, "sms") : undefined;
  if (allowed === null) return refused("no_consent");
  let phone: string | null;
  let words: string;
  if ("address" in person) {
    phone = await smsNumber(context, person.address);
    if (!phone) throw new PluginError("messaging_invalid", "to: { address } is a phone number (+8801XXXXXXXXX).");
    await requireRecipient(context, "sms", person.address.trim());
    words = textsIn("sms", input, await storeLanguage(context)).text!;
  } else {
    const { phone: raw, language } = allowed ? { phone: allowed.permission.contact, language: allowed.permission.language } : await contactOf(context, person);
    phone = await smsNumber(context, raw);
    if (!phone) return refused(allowed ? "no_consent" : "no_contact");
    words = textsIn("sms", allowed ? translated(input, language) : input, language).text!;
  }
  const purpose = allowed ? "marketing" : purposeOf(person, input);
  const send = (text: string) => async (providerKey: string | undefined) => {
    const { db, encryptionKey, appProviders } = await messagingRuntime(context);
    const { getActiveSmsProvider, getSmsProviderReadiness } = await import("@scalius/core/integrations/sms");
    const provider = await getActiveSmsProvider(db, purpose, appProviders);
    if (!provider) throw noSender("No SMS provider is set up.", (await getSmsProviderReadiness(db, encryptionKey, appProviders, messageRowOf(purpose))).unreadableKey);
    const link = await payLinkWriter(context, input.payLink, { phone }, providerKey);
    await provider.send({ to: phone, text: link.fill(text), ...(providerKey ? { idempotencyKey: providerKey } : {}) });
    await link.went("sms");
  };
  if (!allowed) return sendOnce(context, input.idempotencyKey, send(words), "sms", phone);
  const { footer, unsubscribeUrl } = allowed.permission;
  return sendMarketing(context, allowed, input.idempotencyKey, "sms", send(`${words}\n\n${footer.text}\n${footer.unsubscribeLabel}: ${unsubscribeUrl}`));
}

export async function notifyPluginStaff(
  context: PluginMessagingContext,
  input: { title: string; body?: string; url?: string },
): Promise<void> {
  const title = noticeText(input?.title, "title", 80);
  const body = input.body === undefined ? undefined : noticeText(input.body, "body", 300);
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

export type PushInput = Pick<Addressed, "to" | "customerId"> & { title: AppText; body?: AppText; url?: string; tag?: string };

/**
 * A browser notification through the store's push delivery (Web Push, or the
 * merchant's app push provider) to a customer, or to the signed-in buyer of an
 * order; a guest's order reaches no browser. The link is a store path, never
 * another site.
 */
export async function pushPluginBuyer(context: PluginMessagingContext, input: PushInput): Promise<{ delivered: boolean }> {
  const buyer = requirePerson(context, "push", input) as Buyer;
  textsIn("push", input);
  const url = input.url;
  if (url !== undefined && (typeof url !== "string" || !/^\/(?!\/)[^\s\\]{0,1999}$/.test(url) || url.startsWith("/admin"))) {
    throw new PluginError("messaging_invalid", "url is a store path starting with /.");
  }
  const tag = input.tag;
  if (tag !== undefined && (typeof tag !== "string" || !/^[a-z0-9_.:-]{1,64}$/.test(tag))) {
    throw new PluginError("messaging_invalid", "tag is 1 to 64 lowercase letters, digits, dots, colons, dashes or underscores.");
  }
  const reader = await readBuyer(context, buyer);
  if (!reader?.accountId) return { delivered: false };
  const { title, body } = textsIn("push", input, reader.language);
  await requireRate(context);
  const { env, db, appProviders } = await messagingRuntime(context);
  const { sendCustomerPush } = await import("@scalius/core/modules/notifications");
  return sendCustomerPush(db, env as never, appProviders, {
    customerId: reader.accountId,
    notification: { title: title!, body: body ?? "", ...(url ? { url } : {}), ...(tag ? { tag: `${context.pluginId}:${tag}`.slice(0, 64) } : {}) },
  });
}
