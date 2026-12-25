// The notification events each rules table lists, from the shared vocabulary.
import { ORDER_NOTIFICATION_TYPES, RESOLVED_NOTIFICATION_TYPES, STAFF_ALERT_NOTIFICATION_TYPES, STAFF_NOTICE_NOTIFICATION_TYPES, adminChannelsForType, customerChannelsForType, type NotificationType, type OrderNotificationType } from "@scalius/core/modules/notifications/browser";

export {
  adminChannelsForType,
  customerChannelsForType,
  type NotificationType,
  type OrderNotificationType,
};

/**
 * Buyer messages: every order event, a staff reply in a conversation, and the
 * digital delivery, gift card and review request messages (Wave B §10).
 */
export const CUSTOMER_NOTIFICATION_TYPES: readonly NotificationType[] = [
  ...ORDER_NOTIFICATION_TYPES,
  "conversation_reply",
  ...RESOLVED_NOTIFICATION_TYPES,
];

/**
 * Staff alerts: every order event, a new customer message (warranty claim and
 * review threads included), a review waiting for approval, a licence key
 * pool running out and an AI assistant's change waiting for approval.
 */
export const STAFF_NOTIFICATION_TYPES: readonly NotificationType[] = [
  ...ORDER_NOTIFICATION_TYPES,
  "conversation_message",
  ...STAFF_ALERT_NOTIFICATION_TYPES,
  ...STAFF_NOTICE_NOTIFICATION_TYPES,
];
