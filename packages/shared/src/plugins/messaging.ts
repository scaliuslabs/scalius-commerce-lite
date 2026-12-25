// App messaging (`ctx.messaging`, COMMERCE-HOOKS H5 "Messaging"): the limits
// the host and the SDK's test harness share. Part of the versioned plugin API.
//
// Who a message may reach:
//   - a customer by `customerId` (`read_customers`); the platform resolves
//     the address and never returns it;
//   - by `to`: a staff member's email address, or an address held in one of
//     the app's declared `messaging.recipients` fields (its own Objects);
//   - any other `to` only with the sensitive `send_messages_any` scope;
//   - marketing (`marketing: true`) only to a subscribed customer by id
//     (`write_marketing`).
// Every send counts against the app's `messagesPerMinute` (plan limits).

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
} as const;

/** How long a sent email's or SMS's idempotency key is remembered: a repeat within it sends nothing. */
export const PLUGIN_MESSAGE_KEY_SECONDS = 24 * 60 * 60;
/** A marketing message's key is remembered this long, claimed or sent: no buyer gets one message twice. */
export const PLUGIN_MARKETING_KEY_SECONDS = 90 * 24 * 60 * 60;

/** The scope that lets an app message any address (`PLUGIN_SCOPES.send_messages_any`). */
export const PLUGIN_MESSAGE_ANY_SCOPE = "send_messages_any" as const;

/**
 * Why a message did not go. New reasons may be added:
 *  - `no_consent`: the customer is not subscribed on this channel now;
 *  - `no_contact`: the customer has no address on this channel;
 *  - `quiet_hours`: it is night where the customer is (marketing only);
 *  - `limit`: the customer had the store's marketing messages of the week, from every app
 *    together, or this app sent its messages of the minute (marketing only);
 *  - `provider_failed`: the provider certainly did not take it: `refused` when it never takes this
 *    message, `later` when it may;
 *  - `provider_misconfigured`: the store's own sender is not set up, or its provider refuses the store's
 *    account; it may go once the merchant corrects that, however long it takes (`later`);
 *  - `unconfirmed`: it may have gone, now or in an earlier send under this key, so it is not
 *    sent again.
 */
export const PLUGIN_MESSAGE_REFUSALS = ["no_consent", "no_contact", "quiet_hours", "limit", "provider_failed", "provider_misconfigured", "unconfirmed"] as const;
export type PluginMessageRefusal = (typeof PLUGIN_MESSAGE_REFUSALS)[number];

/**
 * What `ctx.messaging.email` and `sms` answer. Read `status`:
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

/** Why a `to` is refused, in the words the host and the harness both use. */
export const PLUGIN_MESSAGE_RECIPIENT_RULE =
  "to must be a staff member's email or an address held in a messaging.recipients field of the app's own records; any other address needs the send_messages_any scope.";

/** Whether `value` is text within the character and UTF-8 byte limits (and not blank). */
export function pluginMessageTextFits(value: unknown, limit: { chars?: number; bytes?: number }): value is string {
  if (typeof value !== "string" || !value.trim()) return false;
  if (limit.chars !== undefined && value.length > limit.chars) return false;
  return limit.bytes === undefined || new TextEncoder().encode(value).byteLength <= limit.bytes;
}
