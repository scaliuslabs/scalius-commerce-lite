import type { RealtimeTopic } from "@scalius/shared/realtime";

/**
 * Tables whose writes the dashboard hears as a table-level `changed` (no
 * ids): the write observers (middleware/event-dispatch.ts, and
 * background/payment-events.ts for payments applied after the response)
 * report them. Tables without events (the inbox, reviews, courier shipments,
 * payment attempts) and topics with no outbox demand depend on this; evented tables also get
 * outbox notices with ids (realtime/publish.ts). Kept free of imports beyond
 * a type: the middleware runs in every route family.
 */
export const REALTIME_TABLE_TOPICS: Readonly<Record<string, RealtimeTopic>> = {
  orders: "orders",
  order_fulfillments: "orders",
  // What an order page shows that can change without the order's own row: a note, a buyer's request, an app's hold.
  order_events: "orders",
  order_support_requests: "orders",
  order_holds: "orders",
  order_invoices: "orders",
  digital_entitlements: "orders",
  cod_tracking: "orders",
  order_returns: "returns",
  products: "products",
  product_channel_publications: "products",
  inventory_movements: "inventory",
  purchase_orders: "inventory",
  inventory_transfers: "inventory",
  customers: "customers",
  customer_addresses: "customers",
  customer_marketing_consents: "customers",
  conversations: "inbox",
  conversation_messages: "inbox",
  conversation_cart_shares: "inbox",
  product_reviews: "reviews",
  delivery_shipments: "orders",
  order_payments: "payments",
  payment_disputes: "payments",
  payment_session_attempts: "payments",
  refund_attempts: "payments",
  payment_plans: "payments",
};

/**
 * Tables whose writes change what a staff member may do: a write to one
 * closes every dashboard socket (`REALTIME_CLOSE_ACCESS`), so open tabs read
 * their access again instead of serving the cached route context.
 */
export const REALTIME_ACCESS_TABLES: ReadonlySet<string> = new Set(["roles", "role_permissions", "user_roles", "user_permissions"]);
