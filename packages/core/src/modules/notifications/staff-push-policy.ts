import type { StaffPermissionRequirement } from "@scalius/core/auth/rbac/helpers";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { ORDER_NOTIFICATION_TYPES, type OrderNotificationType } from "./notification-types";

// Who each staff push goes to, shared by both delivery transports. A push
// names its type from this table, so one without an audience does not compile;
// a saved device is not an access grant.
const STAFF_PUSH_PERMISSIONS = {
  ...Object.fromEntries(ORDER_NOTIFICATION_TYPES.map((type) => [type, PERMISSIONS.ORDERS_VIEW])) as Record<OrderNotificationType, "orders.view">,
  review_pending: PERMISSIONS.ORDERS_VIEW,
  digital_keys_exhausted: PERMISSIONS.ORDERS_VIEW,
  payment_disputed: PERMISSIONS.ORDERS_VIEW,
  goods_not_sent: PERMISSIONS.ORDERS_VIEW,
  conversation_message: PERMISSIONS.CONVERSATIONS_VIEW,
  message_channel_blocked: PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT,
  code_template_refused: PERMISSIONS.SETTINGS_GENERAL_EDIT,
  // Who can correct the keys, and who acts on the orders that stay unpaid meanwhile.
  payment_callbacks_refused: [PERMISSIONS.SETTINGS_PAYMENT_KEYS_EDIT, PERMISSIONS.ORDERS_RECORD_PAYMENT, PERMISSIONS.ORDERS_REFUND],
  ad_purchases_held: PERMISSIONS.ANALYTICS_EDIT,
  old_rate: PERMISSIONS.SETTINGS_MARKETS_EDIT,
  settings_unreadable: PERMISSIONS.SETTINGS_GENERAL_EDIT,
  webhook_disabled: PERMISSIONS.WEBHOOKS_VIEW,
  plugin_stopped: PERMISSIONS.APPS_VIEW,
  plugin_function_circuit: PERMISSIONS.APPS_VIEW,
  plugin_function_failing: PERMISSIONS.APPS_VIEW,
  agent_refresh_token_reused: PERMISSIONS.AGENT_ACCESS_VIEW,
  // What opening and answering a request asks for.
  agent_approval_waiting: PERMISSIONS.AGENT_ACCESS_MANAGE,
  // App-authored text/links may describe any resource, not just the Apps page.
  plugin_notice: "super_admin",
} satisfies Record<string, StaffPermissionRequirement>;

export type StaffPushType = keyof typeof STAFF_PUSH_PERMISSIONS;

/** A staff push's data: string values, and a type with an audience. */
export type StaffPushData = Record<string, string> & { notificationType: StaffPushType };

export function staffPushPermission(type: StaffPushType): StaffPermissionRequirement {
  return STAFF_PUSH_PERMISSIONS[type];
}
