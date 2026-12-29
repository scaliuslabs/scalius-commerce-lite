import type { RealtimeTopic } from "@scalius/shared/realtime";

/**
 * Tables whose writes the dashboard hears as a table-level `changed` (no
 * ids): the write observers (middleware/event-dispatch.ts, and
 * background/payment-events.ts for payments applied after the response)
 * report them. Evented tables also get outbox notices with ids
 * (realtime/publish.ts). A topic without a table here does not compile
 * (`EveryTopicSent`): a tab would wait for it for ever. Theme drafts are left
 * out: the theme editor saves one every few seconds and reads its own. Kept
 * free of imports beyond a type: the middleware runs in every route family.
 */
const TABLE_TOPICS = {
  orders: "orders",
  order_fulfillments: "orders",
  // What an order page shows that can change without the order's own row: a note, a buyer's request, an app's hold.
  order_events: "orders",
  order_support_requests: "orders",
  order_holds: "orders",
  order_tag_links: "orders",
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
  // A photo that arrived after its message.
  conversation_channel_photos: "inbox",
  conversation_cart_shares: "inbox",
  product_reviews: "reviews",
  suppliers: "inventory",
  inventory_locations: "inventory",
  customer_tag_links: "customers",
  customer_segments: "customers",
  customer_payment_methods: "customers",
  categories: "categories",
  brands: "categories",
  collections: "collections",
  pages: "pages",
  promotions: "discounts",
  promotion_codes: "discounts",
  gift_cards: "gift_cards",
  media: "media",
  media_folders: "media",
  product_attributes: "attributes",
  attribute_values: "attributes",
  attribute_groups: "attributes",
  navigation_menus: "navigation",
  navigation_menu_items: "navigation",
  navigation_placements: "navigation",
  settings: "settings",
  theme_settings: "settings",
  markets: "settings",
  market_countries: "settings",
  store_languages: "settings",
  checkout_languages: "settings",
  sales_channels: "settings",
  delivery_providers: "settings",
  delivery_zones: "settings",
  delivery_zone_regions: "settings",
  delivery_zone_locations: "settings",
  places: "settings",
  shipping_methods: "settings",
  shipping_profiles: "settings",
  shipping_profile_rates: "settings",
  tax_settings: "settings",
  tax_classes: "settings",
  tax_regions: "settings",
  tax_rates: "settings",
  delivery_shipments: "orders",
  order_payments: "payments",
  payment_disputes: "payments",
  payment_session_attempts: "payments",
  refund_attempts: "payments",
  payment_plans: "payments",
} as const satisfies Readonly<Record<string, RealtimeTopic>>;

type SilentTopic = Exclude<RealtimeTopic, (typeof TABLE_TOPICS)[keyof typeof TABLE_TOPICS]>;
type EveryTopicSent = [SilentTopic] extends [never] ? Readonly<Record<string, RealtimeTopic>> : { topicWithoutATable: SilentTopic };
export const REALTIME_TABLE_TOPICS: EveryTopicSent = TABLE_TOPICS;

/**
 * Tables whose writes change what a staff member may do: a write to one
 * closes every dashboard socket (`REALTIME_CLOSE_ACCESS`), so open tabs read
 * their access again instead of serving the cached route context.
 */
export const REALTIME_ACCESS_TABLES: ReadonlySet<string> = new Set(["roles", "role_permissions", "user_roles", "user_permissions"]);
