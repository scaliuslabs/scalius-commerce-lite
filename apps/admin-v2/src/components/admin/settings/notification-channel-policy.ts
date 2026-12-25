import type {
  getApiV1AdminSettingsNotificationChannels,
  putApiV1AdminSettingsNotificationChannels,
  putApiV1AdminSettingsNotificationChannelsAdminChannels,
} from "@scalius/api-client/sdk";
import { isReady } from "@scalius/shared/readiness";
import type { ApiBody, ApiResult } from "~/lib/api";
import {
  CUSTOMER_NOTIFICATION_TYPES,
  STAFF_NOTIFICATION_TYPES,
  customerChannelsForType,
  adminChannelsForType,
  type NotificationType,
  type OrderNotificationType,
} from "./notification-event-types";

// `push`: browser notifications to signed-in buyers (shown as "Browser").
export const CUSTOMER_NOTIFICATION_CHANNELS = ["email", "sms", "whatsapp", "push"] as const;
const ADMIN_NOTIFICATION_CHANNELS = ["push", "email"] as const;

const ORDER_EVENT_GROUPS = [
  {
    key: "groupOrders",
    events: [
      "order_created",
      "order_confirmed",
      "order_processing",
      "order_shipped",
      "order_ready_for_pickup",
      "order_delivered",
      "order_completed",
      "order_cancelled",
    ],
  },
  {
    key: "groupPayments",
    events: [
      "order_updated",
      "return_approved",
      "return_received",
      "order_returned",
      "refund_processing",
      "refund_failed",
      "order_refunded",
      "order_partially_refunded",
      "payment_balance_paid",
    ],
  },
  {
    key: "groupSupport",
    events: ["support_request_submitted", "support_request_status_updated"],
  },
] as const satisfies ReadonlyArray<{ key: string; events: readonly OrderNotificationType[] }>;

export type NotificationEventGroup = {
  key:
    | "groupOrders"
    | "groupPayments"
    | "groupSupport"
    | "groupConversations"
    | "groupReviews"
    | "groupDigital"
    | "groupDigitalGiftCards"
    | "groupDisputes"
    | "groupAssistants";
  events: readonly NotificationType[];
};

/**
 * What the customer rules table lists: the order events, the payment link staff send, a reply in a
 * conversation (warranty claim and review threads included), the review
 * request, and digital delivery and gift cards.
 */
export const CUSTOMER_EVENT_GROUPS: readonly NotificationEventGroup[] = [
  ...ORDER_EVENT_GROUPS.map((group): NotificationEventGroup => group.key === "groupPayments"
    ? { key: group.key, events: ["payment_request", ...group.events] }
    : group),
  { key: "groupConversations", events: ["conversation_reply"] },
  { key: "groupReviews", events: ["review_request"] },
  { key: "groupDigitalGiftCards", events: ["order_digital_delivered", "gift_card_issued", "gift_card_sent"] },
];

/**
 * What the staff rules table lists: the order events, a new customer message,
 * a review waiting for approval, licence keys running out, a disputed
 * payment, and an AI assistant's change waiting for approval.
 */
export const STAFF_EVENT_GROUPS: readonly NotificationEventGroup[] = [
  ...ORDER_EVENT_GROUPS,
  { key: "groupConversations", events: ["conversation_message"] },
  { key: "groupReviews", events: ["review_pending"] },
  { key: "groupDigital", events: ["digital_keys_exhausted"] },
  { key: "groupDisputes", events: ["payment_disputed"] },
  { key: "groupAssistants", events: ["agent_approval_waiting"] },
];

type CustomerNotificationChannel = (typeof CUSTOMER_NOTIFICATION_CHANNELS)[number];
type AdminNotificationChannel = (typeof ADMIN_NOTIFICATION_CHANNELS)[number];
export type CustomerNotificationConfig = Record<NotificationType, Record<CustomerNotificationChannel, boolean>>;
export type AdminNotificationConfig = Record<NotificationType, Record<AdminNotificationChannel, boolean>>;

/**
 * Whether an event can use a channel at all: replies, codes, keys and review
 * links never go by the order WhatsApp template; staff email is for customer
 * messages and the staff alerts that allow it.
 */
export function customerChannelAllowed(event: NotificationType, channel: string): boolean {
  return (customerChannelsForType(event) as readonly string[]).includes(channel);
}

export function adminChannelAllowed(event: NotificationType, channel: string): boolean {
  return (adminChannelsForType(event) as readonly string[]).includes(channel);
}

/** Mirrors core `defaultCustomerChannels` (settings/documents.ts) for an unsaved event. */
function defaultCustomerChannels(event: NotificationType): readonly string[] {
  if (event === "order_ready_for_pickup" || event === "order_digital_delivered" || event === "gift_card_issued" || event === "payment_request") {
    return ["email", "sms"];
  }
  return ["email"];
}

/** Mirrors core `defaultAdminChannels` (settings/documents.ts) for an unsaved event. */
function defaultAdminChannels(event: NotificationType): readonly string[] {
  if (event === "digital_keys_exhausted" || event === "payment_disputed" || event === "agent_approval_waiting") return ["push", "email"];
  return event === "order_created"
    || event === "order_cancelled"
    || event === "support_request_submitted"
    || event === "conversation_message"
    || event === "review_pending"
    ? ["push"]
    : [];
}

/**
 * Provider readiness controls delivery, not merchant intent. A temporarily
 * unavailable provider must therefore leave the saved rule checked so it can
 * resume without a second settings write after the provider recovers.
 */
export function buildCustomerNotificationConfig(
  channelData: Record<string, string[]> | undefined,
): CustomerNotificationConfig {
  const config = {} as CustomerNotificationConfig;
  for (const event of CUSTOMER_NOTIFICATION_TYPES) {
    const saved = channelData?.[event];
    const selected = Array.isArray(saved) ? saved : defaultCustomerChannels(event);
    config[event] = {
      email: selected.includes("email") && customerChannelAllowed(event, "email"),
      sms: selected.includes("sms") && customerChannelAllowed(event, "sms"),
      whatsapp: selected.includes("whatsapp") && customerChannelAllowed(event, "whatsapp"),
      push: selected.includes("push") && customerChannelAllowed(event, "push"),
    };
  }
  return config;
}

export function buildAdminNotificationConfig(
  channelData: Record<string, string[]> | undefined,
): AdminNotificationConfig {
  const config = {} as AdminNotificationConfig;
  for (const event of STAFF_NOTIFICATION_TYPES) {
    const saved = channelData?.[event];
    const selected = Array.isArray(saved) ? saved : defaultAdminChannels(event);
    config[event] = {
      push: selected.includes("push") && adminChannelAllowed(event, "push"),
      email: selected.includes("email") && adminChannelAllowed(event, "email"),
    };
  }
  return config;
}

/**
 * The notification rules document: `customerPush` is browser notifications'
 * readiness, `pushProvider` is "" for built-in Web Push or an app push provider id.
 */
export type CustomerRules = ApiResult<typeof getApiV1AdminSettingsNotificationChannels>;

/** What Settings → Notifications says of each part: messages and alerts on, order emails, and which senders are ready. */
export function notificationsSummary(rules: Pick<CustomerRules, "channels" | "adminChannels" | "staffEmailRecipients" | "email" | "sms" | "whatsapp">) {
  const customer = buildCustomerNotificationConfig(rules.channels);
  const staff = buildAdminNotificationConfig(rules.adminChannels);
  const customerEvents = CUSTOMER_EVENT_GROUPS.flatMap((group) => group.events);
  const staffEvents = STAFF_EVENT_GROUPS.flatMap((group) => group.events);
  return {
    customerOn: customerEvents.filter((event) => Object.values(customer[event]).some(Boolean)).length,
    customerTotal: customerEvents.length,
    staffOn: staffEvents.filter((event) => Object.values(staff[event]).some(Boolean)).length,
    staffTotal: staffEvents.length,
    orderEmails: rules.staffEmailRecipients.filter((email) => email.trim()).length,
    senders: { email: isReady(rules.email), sms: isReady(rules.sms), whatsapp: isReady(rules.whatsapp) },
  };
}

/**
 * Web Push signs with the store's https address. Without it, buyers' built-in
 * browser notifications and staff push are both off: one page notice
 * (`WebPushAddressNotice`) says so, and the cards do not repeat it. Staff push
 * is not ready only when Web Push cannot sign and no Firebase project is set up.
 */
export function webPushNeedsAddress(values: Pick<CustomerRules, "push" | "customerPush">): boolean {
  return (values.push !== undefined && !isReady(values.push))
    || values.customerPush?.issues[0]?.code === "web_push_unavailable";
}

/** The saved shapes: every order event, plus the other events each audience may use. */
export type CustomerRulesBody = ApiBody<typeof putApiV1AdminSettingsNotificationChannels>["channels"];
export type CustomerRulesSave = ApiBody<typeof putApiV1AdminSettingsNotificationChannels>;
export type AdminRulesBody = ApiBody<typeof putApiV1AdminSettingsNotificationChannelsAdminChannels>["channels"];

export function serializeCustomerNotificationConfig(config: CustomerNotificationConfig): CustomerRulesBody {
  const result: Record<string, CustomerNotificationChannel[]> = {};
  for (const event of CUSTOMER_NOTIFICATION_TYPES) {
    result[event] = CUSTOMER_NOTIFICATION_CHANNELS.filter((channel) => config[event]?.[channel] && customerChannelAllowed(event, channel));
  }
  // Each event only carries the channels it allows (checked above).
  return result as CustomerRulesBody;
}

export function serializeAdminNotificationConfig(config: AdminNotificationConfig): AdminRulesBody {
  const result: Record<string, AdminNotificationChannel[]> = {};
  for (const event of STAFF_NOTIFICATION_TYPES) {
    result[event] = ADMIN_NOTIFICATION_CHANNELS.filter((channel) => config[event]?.[channel] && adminChannelAllowed(event, channel));
  }
  return result as AdminRulesBody;
}

/** The save that changes who sends buyers' browser notifications and leaves every rule as it is. */
export function pushProviderBody(
  channels: Record<string, string[]> | undefined,
  pushProvider: string,
  expectedRevision: number,
): CustomerRulesSave {
  return {
    channels: serializeCustomerNotificationConfig(buildCustomerNotificationConfig(channels)),
    pushProvider,
    expectedRevision,
  };
}
