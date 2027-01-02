// App messaging (`ctx.messaging`): the limits
// the host and the SDK's test harness share. Part of the versioned plugin API.
//
// `payLink: orderId` puts that order's private pay link where the words say
// `{payLink}`. The store makes it while the message leaves; the app never gets it.
//
// `to` names one person (`Person`), and the platform finds the address and
// never returns it:
//   - `{ customer }` needs `read_customers`;
//   - `{ order }`, the contact of that order, needs `read_orders` as well;
//   - `{ address }`: a staff member's email address, or one held in the app's
//     declared `messaging.recipients` fields (its own Objects); any other
//     only with the sensitive `send_messages_any` scope;
//   - marketing (`marketing: true`) goes to a customer, or the customer of an
//     order, only while they are subscribed (`write_marketing`).
// Every send counts against the app's `messagesPerMinute` (plan limits).

import { appTextIn, isAppText, mapAppText, type AppText } from "./reader-text";

/** A customer, or the contact of one order. */
export type Buyer = { customer: string } | { order: string };
/** Whom a message goes to. */
export type Person = Buyer | { address: string };

/** The largest message an app sends, measured as the provider receives it. */
export const PLUGIN_MESSAGE_LIMITS = {
  /** Email subject, in characters. */
  subjectChars: 200,
  /** Email HTML body, in UTF-8 bytes. */
  htmlBytes: 100 * 1024,
  /** Email plain-text body, in UTF-8 bytes. */
  textBytes: 50 * 1024,
  /** SMS text, in characters. */
  smsChars: 1000,
  /** Free words in a chat, in characters (room is left for a pay link and the unsubscribe line). */
  chatChars: 3500,
  /** Emails, SMS and chat messages, marketing aside, one app sends one person (their address) in 24 hours; staff are not counted. */
  personPerDay: 10,
} as const;

/** How long a sent email's or SMS's idempotency key is remembered: a repeat within it sends nothing. */
export const PLUGIN_MESSAGE_KEY_SECONDS = 24 * 60 * 60;
/** A marketing message's key is remembered this long, claimed or sent: no buyer gets one message twice. */
export const PLUGIN_MARKETING_KEY_SECONDS = 90 * 24 * 60 * 60;

/** How long after a buyer's last message these channels take free words from the store: WhatsApp's, Messenger's and Instagram's own rule. */
export const CHAT_WINDOW_SECONDS = 24 * 60 * 60;
const CHAT_WINDOW_CHANNELS: ReadonlySet<string> = new Set(["whatsapp", "messenger", "instagram"]);
/** Whether free words may go to a buyer who last wrote on `channel` at `lastInboundAt` (epoch seconds; null: never). */
export const chatWindowOpen = (channel: string, lastInboundAt: number | null, now: number): boolean =>
  lastInboundAt !== null && (!CHAT_WINDOW_CHANNELS.has(channel) || lastInboundAt > now - CHAT_WINDOW_SECONDS);

/** Where a message's words take the pay link of the order its `payLink` names. */
export const PAY_LINK_MARK = "{payLink}";

/** The scope that lets an app message any address (`PLUGIN_SCOPES.send_messages_any`). */
export const PLUGIN_MESSAGE_ANY_SCOPE = "send_messages_any" as const;

/**
 * Why a message did not go. New reasons may be added:
 *  - `no_consent`: marketing may not go to this person now. One answer whether they never said yes, said
 *    no, have no address or are unknown;
 *  - `no_contact`: there is no address on this channel, or no order was ever placed: the
 *    `{ order }` is a checkout, the `{ customer }` known only from one (never for marketing);
 *  - `quiet_hours`: it is night where the customer is (marketing only);
 *  - `limit`: the person had the day's messages of this app (`PLUGIN_MESSAGE_LIMITS.personPerDay`); for
 *    marketing, the week's from every app together, or this app sent its messages of the minute;
 *  - `provider_failed`: the provider certainly did not take it: `refused` when it never takes this
 *    message, `later` when it may, for one once the merchant corrects the store's own sender;
 *  - `not_set_up`: the merchant has chosen nobody who sends this (`later`: they may). Marketing email and
 *    marketing SMS each need a choice of their own, in Settings → Notifications: an app that sends them
 *    says so on its page;
 *  - `unconfirmed`: it may have gone, now or in an earlier send under this key, so it is not
 *    sent again;
 *  - `window_closed`: a chat takes free words only for 24 hours after the buyer last wrote there, and
 *    there was no `template` that may go instead;
 *  - `nothing_to_pay`: the order of `payLink` is paid or closed;
 *  - `not_payable`: it owes money that no link can take now: the store has no online method on, a card is
 *    already held for it, or its checkout ran out;
 *  - `links_off`: staff turned that order's links off;
 *  - `not_their_order`: the order of `payLink` is not the reader's.
 */
export const PLUGIN_MESSAGE_REFUSALS = ["no_consent", "no_contact", "quiet_hours", "limit", "provider_failed", "not_set_up", "unconfirmed", "window_closed", "nothing_to_pay", "not_payable", "links_off", "not_their_order"] as const;
export type PluginMessageRefusal = (typeof PLUGIN_MESSAGE_REFUSALS)[number];

/**
 * What `ctx.messaging.email`, `sms` and `chat` answer. Read `status`:
 *  - `sent`: the provider took it (`duplicate`: under this key before);
 *  - `later`: it has not gone and may go from `at` on (ISO 8601): make the same call then. A job
 *    step passes the time on: `return { at: answer.at }`;
 *  - `refused`: it does not go.
 */
export type PluginMessageResult = PluginMessageSent | PluginMessageLater | PluginMessageRefused;
export interface PluginMessageSent { status: "sent"; duplicate?: boolean }
export interface PluginMessageLater {
  status: "later";
  at: string;
  /** A string, so that a newer platform may say more. */
  reason: PluginMessageRefusal | (string & {});
  duplicate?: boolean;
}
export interface PluginMessageRefused { status: "refused"; reason: PluginMessageRefusal | (string & {}); duplicate?: boolean }

/** Why a marketing message without a key is refused, in the words the host and the harness both use. */
export const PLUGIN_MESSAGE_KEY_RULE = "A marketing message needs an idempotencyKey made from what it is about, so that no customer gets it twice.";

/** Why an address is refused, in the words the host and the harness both use. */
export const PLUGIN_MESSAGE_RECIPIENT_RULE =
  "to: { address } must be a staff member's email or an address held in a messaging.recipients field of the app's own records; any other address needs the send_messages_any scope.";

/** Whether `value` is text within the character and UTF-8 byte limits (and not blank). */
export function pluginMessageTextFits(value: unknown, limit: { chars?: number; bytes?: number }): value is string {
  if (typeof value !== "string" || !value.trim()) return false;
  if (limit.chars !== undefined && value.length > limit.chars) return false;
  return limit.bytes === undefined || new TextEncoder().encode(value).byteLength <= limit.bytes;
}

/**
 * An e-mail's HTML in as many languages as the app has: finished markup. It takes no `values`, which
 * would reach the page unescaped: escape a buyer's name yourself and write it into each language.
 */
export type PluginMessageHtml = string | { readonly en: string; readonly [locale: string]: string };

type TextLimit = { chars: number } | { bytes: number };
/** The texts of a message: the field, its limit, whether it must be there. */
const MESSAGE_TEXTS: Record<"email" | "sms" | "push" | "chat", ReadonlyArray<readonly [field: string, limit: TextLimit, required: boolean]>> = {
  email: [
    ["subject", { chars: PLUGIN_MESSAGE_LIMITS.subjectChars }, true],
    ["html", { bytes: PLUGIN_MESSAGE_LIMITS.htmlBytes }, true],
    ["text", { bytes: PLUGIN_MESSAGE_LIMITS.textBytes }, false],
  ],
  sms: [["text", { chars: PLUGIN_MESSAGE_LIMITS.smsChars }, true]],
  push: [["title", { chars: 120 }, true], ["body", { chars: 500 }, false]],
  chat: [["text", { chars: PLUGIN_MESSAGE_LIMITS.chatChars }, false]],
};

/**
 * A message's texts as a reader of `language` gets them, or what is wrong with
 * them. Every language is held to the limit, so whom a message reaches never
 * decides whether it is refused. An empty translation is none: English then.
 */
export function pluginMessageTexts(channel: "email" | "sms" | "push" | "chat", message: Readonly<Record<string, unknown>>, language?: string | null): { texts: Record<string, string> } | { problem: string } {
  const texts: Record<string, string> = {};
  for (const [field, limit, required] of MESSAGE_TEXTS[channel]) {
    const value = message[field];
    if (value === undefined && !required) continue;
    const tooLong = (words: string) => words.trim() !== "" && !pluginMessageTextFits(words, limit);
    if (field === "html" && typeof value === "object" && value !== null && "values" in value) return { problem: "html takes finished markup, not values: they would reach the page unescaped." };
    let fits = isAppText(value);
    if (fits) {
      mapAppText(value as AppText, (words) => {
        fits &&= !tooLong(words);
        return words;
      });
      const own = appTextIn(value as AppText, language);
      texts[field] = own.trim() ? own : appTextIn(value as AppText);
      fits &&= pluginMessageTextFits(texts[field], limit);
    }
    if (!fits) return { problem: `${field} is text of at most ${"bytes" in limit ? `${limit.bytes} bytes` : `${limit.chars} characters`}.` };
  }
  return { texts };
}

/** Whether `value` names exactly one person, in one of the forms `to` takes. */
function isPerson(value: unknown): value is Person {
  if (typeof value !== "object" || value === null) return false;
  const entries = Object.entries(value);
  const [form, name] = entries[0] ?? [];
  return entries.length === 1 && typeof name === "string"
    && (form === "address" ? name.trim() !== "" : (form === "customer" || form === "order") && name.length >= 1 && name.length <= 128);
}

/** Every sentence of an app's text, as the author wrote it (values unfilled). */
function sentencesOf(text: unknown): string[] {
  const words = typeof text === "object" && text !== null && "values" in text && "words" in text ? text.words : text;
  return typeof words === "string" ? [words] : typeof words === "object" && words !== null ? Object.values(words).filter((value) => typeof value === "string") : [];
}

/** What is wrong with a message's pay link: the order is named in `payLink`, and `{payLink}` stands in the words, in every language. */
function payLinkProblem(message: { payLink?: unknown; subject?: unknown; text?: unknown; html?: unknown; template?: unknown }): string | null {
  const { payLink, subject, text, html, template } = message;
  const parameters = typeof template === "object" && template !== null && "parameters" in template && Array.isArray(template.parameters) ? template.parameters : [];
  const marked = (sentence: unknown) => typeof sentence === "string" && sentence.includes(PAY_LINK_MARK);
  const inTemplate = parameters.some(marked);
  if (payLink === undefined) {
    return inTemplate || [subject, text, html].some((part) => sentencesOf(part).some(marked))
      ? `The words hold ${PAY_LINK_MARK}: name the order in payLink as well, payLink: orderId.` : null;
  }
  if (typeof payLink !== "string" || payLink.length < 1 || payLink.length > 128) return "payLink is the id of the order to pay.";
  if (sentencesOf(subject).some(marked)) return `${PAY_LINK_MARK} goes in html and text, never in the subject.`;
  for (const [name, part] of [["html", html], ["text", text]] as const) {
    if (part !== undefined && !sentencesOf(part).every(marked)) return `Write ${PAY_LINK_MARK} where the link goes, in every language of ${name}.`;
  }
  return html === undefined && text === undefined && !inTemplate ? `Write ${PAY_LINK_MARK} where the link goes, in template.parameters.` : null;
}

/** What the app's grant lets it do, as `pluginMessageProblem` asks. */
export interface PluginMessageRights { customers: boolean; orders: boolean; marketing: boolean }

/**
 * Why a message may not go to whom it names, before anyone is looked up, or
 * null. Its words name the form of `to`, never what is in it.
 */
export function pluginMessageProblem(
  channel: "email" | "sms" | "push" | "chat",
  message: { to?: unknown; marketing?: unknown; idempotencyKey?: unknown; payLink?: unknown },
  may: PluginMessageRights,
): { code: "messaging_invalid" | "messaging_not_allowed"; message: string } | null {
  const { to, marketing, idempotencyKey, payLink } = message;
  const invalid = (message: string) => ({ code: "messaging_invalid" as const, message });
  const denied = (message: string) => ({ code: "messaging_not_allowed" as const, message });
  if (marketing === true && !may.marketing) return denied("Marketing messages need the write_marketing scope.");
  if (!isPerson(to)) return invalid("to names one person: { customer: id }, { order: id } or { address }.");
  const linkProblem = channel === "push" ? null : payLinkProblem(message);
  if (linkProblem) return invalid(linkProblem);
  if (payLink !== undefined && !may.orders) return denied("A pay link needs the read_orders scope.");
  if ("address" in to) {
    if (payLink !== undefined) return invalid("A pay link goes to the order's own buyer: name them as { order: id } or { customer: id }.");
    if (marketing === true) return invalid("Marketing goes to a customer or an order: consent is per customer.");
    return channel === "push" || channel === "chat" ? invalid(`A ${channel === "push" ? "push" : "chat message"} goes to a customer or an order.`) : null;
  }
  if (marketing === true && idempotencyKey === undefined) return invalid(PLUGIN_MESSAGE_KEY_RULE);
  if (marketing !== true && !may.customers) return denied("Sending to customers needs the read_customers scope.");
  if ("order" in to && !may.orders) return denied("Sending to the contact of an order needs the read_orders scope.");
  return null;
}
