// Notification vocabulary (Wave A §10). Pure: the settings document, the
// dashboard channel matrix, the outbox and the notification sender share it.
//
// Order types are about one order and render through the order templates.
// Conversation types are about one thread: `conversation_reply` tells the
// buyer staff answered, `conversation_message` tells staff a buyer wrote.

import type { EmailStarter } from "@scalius/shared/message-purposes";

export const ORDER_NOTIFICATION_TYPES = [
    "order_created",
    "order_confirmed",
    "order_processing",
    "order_shipped",
    "order_ready_for_pickup",
    "order_delivered",
    "order_completed",
    "order_cancelled",
    "order_returned",
    /** Staff changed the order's items or total and chose to tell the customer. */
    "order_updated",
    /** A return the customer asked for was approved: how to send the items back. */
    "return_approved",
    /** The returned items arrived at the store. */
    "return_received",
    "refund_processing",
    "refund_failed",
    "order_refunded",
    "order_partially_refunded",
    "payment_balance_paid",
    "support_request_submitted",
    "support_request_status_updated",
] as const;

export type OrderNotificationType = (typeof ORDER_NOTIFICATION_TYPES)[number];

/** What can have become of an order, by the time one of its messages goes, that makes the message untrue (`overtakenBy`, message-truth.ts). */
const OVERTAKING_FACTS = [
    "cancelled", "refunded", "returned",
    /** It was sent (an order with something to send). */
    "left",
    /** The buyer has it. */
    "handed_over",
    /** It is delivered, or completed: after a cancel or a return its parcel reached the buyer all the same. */
    "delivered_after_all",
    "completed",
    /** It stands ready for its buyer to collect. */
    "ready",
    /** The parcel the message names came to an end, or is on its way back. */
    "parcel_over",
    /** The return it names is no longer waiting for the goods. */
    "return_over",
    /** The refund it names ended. */
    "refund_over",
    /** The refund it names was made after all, or is being made again. */
    "refund_retried",
    /** The provider gave back a refund it had made. */
    "refund_undone",
    /** The request it names was answered. */
    "request_answered",
    /** The order is history, entered after its day: only news of a return or a request, which its buyer started now, is news. */
    "past_order",
] as const;
export type OvertakingFact = (typeof OVERTAKING_FACTS)[number];

/**
 * What each message says stops being true once one of these holds, whatever
 * delayed it. An empty list is a message that stays true: a receipt for money,
 * and news of something that cannot be undone. Two messages that are both true
 * go in the order they happened (`claimNotificationOutboxForProcessing`).
 */
export const ORDER_MESSAGE_OVERTAKEN_BY: Readonly<Record<OrderNotificationType, readonly OvertakingFact[]>> = {
    // "We have it": also said once confirmed, and of a download or a sale at the counter, which are done at once.
    order_created: ["cancelled", "refunded", "returned", "left", "past_order"],
    // "We're getting it ready."
    order_confirmed: ["cancelled", "refunded", "returned", "left", "handed_over", "ready", "past_order"],
    order_processing: ["cancelled", "refunded", "returned", "left", "handed_over", "ready", "past_order"],
    order_shipped: ["cancelled", "refunded", "returned", "handed_over", "parcel_over", "past_order"],
    order_ready_for_pickup: ["cancelled", "refunded", "returned", "handed_over", "past_order"],
    order_delivered: ["returned", "past_order"],
    order_completed: ["refunded", "returned", "delivered_after_all", "past_order"],
    order_cancelled: ["refunded", "returned", "delivered_after_all", "completed", "past_order"],
    order_returned: ["delivered_after_all", "completed", "past_order"],
    // It shows the order as it is when it goes.
    order_updated: ["cancelled", "refunded", "returned", "past_order"],
    return_approved: ["return_over"],
    return_received: [],
    refund_processing: ["refund_over"],
    refund_failed: ["refund_retried"],
    order_refunded: ["refund_undone", "past_order"],
    order_partially_refunded: ["refund_undone", "past_order"],
    payment_balance_paid: ["past_order"],
    support_request_submitted: ["request_answered"],
    support_request_status_updated: ["request_answered"],
};

export const CONVERSATION_NOTIFICATION_TYPES = [
    "conversation_reply",
    "conversation_message",
] as const;

export type ConversationNotificationType = (typeof CONVERSATION_NOTIFICATION_TYPES)[number];

/**
 * Buyer messages whose content a domain resolves at send time (Wave B §10):
 * the API layer's `notification-content/*` resolvers return the variables, so
 * the notifications domain never imports digital, gift-cards or reviews.
 * `gift_card_issued` (to the card's recipient, with the code) and
 * `gift_card_sent` (to the buyer, no code) are about a gift card (subject
 * `gift_card`); the others
 * are about an order.
 */
export const RESOLVED_NOTIFICATION_TYPES = [
    "order_digital_delivered",
    "gift_card_issued",
    "gift_card_sent",
    "review_request",
    /** Staff sent the buyer a link to pay what the order owes (order-kernel/pay-links.ts), by the channel they chose. */
    "payment_request",
] as const;

export type ResolvedNotificationType = (typeof RESOLVED_NOTIFICATION_TYPES)[number];

/** What the buyer paid for and receives by message: it goes at any hour, and waits for no other message. */
export const BOUGHT_GOODS_NOTIFICATION_TYPES = ["order_digital_delivered", "gift_card_issued", "gift_card_sent"] as const satisfies readonly ResolvedNotificationType[];

/** Staff alerts about an order raised by a domain, not by an order status (Wave B §10). */
export const STAFF_ALERT_NOTIFICATION_TYPES = [
    "review_pending",
    "digital_keys_exhausted",
    /** A buyer disputed a payment with their bank (payments/disputes.ts): answer it before its deadline. */
    "payment_disputed",
] as const;

export type StaffAlertNotificationType = (typeof STAFF_ALERT_NOTIFICATION_TYPES)[number];

/**
 * Notices to one staff member about the store itself, with no order and no
 * outbox row (system-notices.ts). `agent_approval_waiting`: a change an AI
 * connection asked for waits for its owner's approval.
 */
export const STAFF_NOTICE_NOTIFICATION_TYPES = ["agent_approval_waiting"] as const;
export type StaffNoticeNotificationType = (typeof STAFF_NOTICE_NOTIFICATION_TYPES)[number];

/**
 * Messages that carry a gift-card code, licence keys or a payment link. Their delivery
 * receipts store no provider response, and the dispatcher scrubs the resolved
 * values from every status it records.
 */
export const CODE_BEARING_NOTIFICATION_TYPES = [
    "order_digital_delivered",
    "gift_card_issued",
    "payment_request",
] as const;

// Bundlers treat a top-level spread as a possible side effect, and one would
// keep the whole browser entry (templates, message copy) in the dashboard's
// always-loaded code; the pure initializer keeps this module tree-shakeable.
export const NOTIFICATION_TYPES = /* @__PURE__ */ (() => [
    ...ORDER_NOTIFICATION_TYPES,
    ...CONVERSATION_NOTIFICATION_TYPES,
    ...RESOLVED_NOTIFICATION_TYPES,
    ...STAFF_ALERT_NOTIFICATION_TYPES,
    ...STAFF_NOTICE_NOTIFICATION_TYPES,
] as const)();

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

/** Buyer messages rendered from a merchant-editable template (email + SMS copy), a staff reply included. */
export const TEMPLATED_NOTIFICATION_TYPES = /* @__PURE__ */ (() => [
    ...ORDER_NOTIFICATION_TYPES,
    ...RESOLVED_NOTIFICATION_TYPES,
    "conversation_reply",
] as const)();

export type TemplatedNotificationType = (typeof TEMPLATED_NOTIFICATION_TYPES)[number];

/**
 * Buyer messages about a customer record that are part of a flow the buyer
 * started, not a merchant channel choice (Customers & marketing): the e-mail
 * double opt-in confirmation. Not in NOTIFICATION_TYPES, so the notification
 * settings never list or switch them off; subject `customer`.
 */
export const CUSTOMER_FLOW_NOTIFICATION_TYPES = ["marketing_opt_in"] as const;
export type CustomerFlowNotificationType = (typeof CUSTOMER_FLOW_NOTIFICATION_TYPES)[number];

/** Every type an outbox row or a delivery receipt may carry. */
export type OutboxNotificationType = NotificationType | CustomerFlowNotificationType;

/** Messages somebody on the storefront sets off. Every other comes of what staff did, or of a rule they set. */
const BY_VISITORS: ReadonlySet<OutboxNotificationType> = new Set<OutboxNotificationType>([
    "order_created", "payment_balance_paid", "support_request_submitted", "order_digital_delivered", "gift_card_issued", "gift_card_sent",
    "conversation_message", "review_pending", "payment_disputed", "marketing_opt_in",
]);

/** Who set a message off, for the email that carries it. `source` is what the outbox row says wrote it. */
export const messageStartedBy = (type: OutboxNotificationType, source?: string): EmailStarter =>
    source?.startsWith("app-") ? "app" : BY_VISITORS.has(type) && source !== "orders-create" ? "visitor" : "staff";

/** What a notification is about; the outbox and receipts are keyed by it. */
export const NOTIFICATION_SUBJECT_TYPES = ["order", "conversation", "gift_card", "digital", "customer"] as const;
export type NotificationSubjectType = (typeof NOTIFICATION_SUBJECT_TYPES)[number];

export const NOTIFICATION_AUDIENCES = ["customer", "staff"] as const;
export type NotificationAudience = (typeof NOTIFICATION_AUDIENCES)[number];

export const ORDER_NOTIFICATION_LABELS: Record<OrderNotificationType, string> = {
    order_created: "Order Created",
    order_confirmed: "Order Confirmed",
    order_processing: "Order Processing",
    order_shipped: "Order Shipped",
    order_ready_for_pickup: "Ready for Pickup",
    order_delivered: "Order Delivered",
    order_completed: "Order Completed",
    order_cancelled: "Order Cancelled",
    order_returned: "Order Returned",
    order_updated: "Order Updated",
    return_approved: "Return Approved",
    return_received: "Return Received",
    refund_processing: "Refund Processing",
    refund_failed: "Refund Failed",
    order_refunded: "Order Refunded",
    order_partially_refunded: "Partial Refund",
    payment_balance_paid: "Payment Received",
    support_request_submitted: "Support Request Submitted",
    support_request_status_updated: "Support Request Updated",
};

/**
 * The channels each type may use, by audience. Customer channels are resolved
 * against the buyer's contact at send time; admin channels reach staff (push
 * to registered devices, email to the staff recipients). WhatsApp templates
 * are order-shaped, so thread replies never use them.
 */
/** `push`: Web Push to the browsers a signed-in buyer subscribed (account page). */
export const CUSTOMER_NOTIFICATION_CHANNELS = ["email", "sms", "whatsapp", "push"] as const;
export const ADMIN_NOTIFICATION_CHANNELS = ["push", "email"] as const;
export type CustomerNotificationChannel = (typeof CUSTOMER_NOTIFICATION_CHANNELS)[number];
export type AdminNotificationChannel = (typeof ADMIN_NOTIFICATION_CHANNELS)[number];

export function customerChannelsForType(type: NotificationType): readonly CustomerNotificationChannel[] {
    if (type === "conversation_message" || isStaffAlertNotificationType(type) || isStaffNoticeNotificationType(type)) return [];
    // Codes, keys and review links are not in the order WhatsApp template.
    if (type === "conversation_reply" || isResolvedNotificationType(type)) return ["email", "sms"];
    return CUSTOMER_NOTIFICATION_CHANNELS;
}

export function adminChannelsForType(type: NotificationType): readonly AdminNotificationChannel[] {
    if (type === "conversation_reply" || isResolvedNotificationType(type)) return [];
    if (type === "conversation_message" || isStaffAlertNotificationType(type) || isStaffNoticeNotificationType(type)) return ADMIN_NOTIFICATION_CHANNELS;
    return ["push"];
}

export function isOrderNotificationType(value: string): value is OrderNotificationType {
    return (ORDER_NOTIFICATION_TYPES as readonly string[]).includes(value);
}

export function isResolvedNotificationType(value: string): value is ResolvedNotificationType {
    return (RESOLVED_NOTIFICATION_TYPES as readonly string[]).includes(value);
}

export function isStaffAlertNotificationType(value: string): value is StaffAlertNotificationType {
    return (STAFF_ALERT_NOTIFICATION_TYPES as readonly string[]).includes(value);
}

export function isStaffNoticeNotificationType(value: string): value is StaffNoticeNotificationType {
    return (STAFF_NOTICE_NOTIFICATION_TYPES as readonly string[]).includes(value);
}

export function isCodeBearingNotificationType(value: string): boolean {
    return (CODE_BEARING_NOTIFICATION_TYPES as readonly string[]).includes(value);
}

export function isTemplatedNotificationType(value: string): value is TemplatedNotificationType {
    return (TEMPLATED_NOTIFICATION_TYPES as readonly string[]).includes(value);
}

export function isNotificationType(value: string): value is NotificationType {
    return (NOTIFICATION_TYPES as readonly string[]).includes(value);
}
