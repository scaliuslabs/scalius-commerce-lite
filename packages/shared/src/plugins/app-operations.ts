// App operation names: what an app passes to `ctx.api.call`. An app names
// the resource and the verb (`orders.get`, `products.create`), never the
// dashboard's route tree.
//
// The stable app API is one explicit, sealed table (`STABLE_APP_OPERATIONS`):
// each name is designed (`<resource>.<verb>`, the verb phrase starting with
// one of `APP_OPERATION_VERBS`) and maps to exactly one operation. The table
// is the stable tier: an operation is stable exactly when it is listed here
// (`openapi/operation-registry/index.ts`), and
// `apps/api/src/openapi/stable-operations.snapshot.json` is keyed by these
// names, so adding a route never moves a sealed name.
//
// Any other operation has a derived name, so an app that calls one is refused
// (`api_operation_not_stable`), not told it does not exist:
//
//   dashboard.resources.<resource>.<verb>  ->  <resource>.<verb>
//   dashboard.<resource>.<verb>            ->  <resource>.<verb>, unless a
//                                              resources operation owns it
//   objects.<...>                          ->  objects.<...>
//
// A derived name never takes a sealed one, and a sealed operation has only
// its sealed name. Storefront and system operations have no app name.

/** The shape of an app operation name: lower snake segments joined by dots. */
export const APP_OPERATION_NAME = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/u;

/**
 * The closed list of verbs a stable name's verb phrase starts with
 * (`get`, `list_prices`, `set_status`, `bulk_set_stock`, `batch_create`).
 */
export const APP_OPERATION_VERBS = [
  "get",
  "list",
  "lookup",
  "create",
  "batch",
  "update",
  "upsert",
  "set",
  "delete",
  "trash",
  "restore",
  "archive",
  "activate",
  "pause",
  "retire",
  "void",
  "capture",
  "charge",
  "adjust",
  "import",
  "apply",
  "mark",
  "release",
  "bulk",
  "receive",
  "ship",
  "cancel",
  "approve",
  "grant",
  "revoke",
  "quote",
  "reverse",
  "reply",
  "issue",
] as const;

/** A stable name: `<resource>.<verb phrase>`, the phrase starting with a verb from {@link APP_OPERATION_VERBS}. */
export const STABLE_APP_OPERATION_NAME = new RegExp(
  `^[a-z][a-z0-9_]*\\.(?:${APP_OPERATION_VERBS.join("|")})(?:_[a-z0-9]+)*$`,
  "u",
);

/**
 * The sealed stable app API: app name -> operation id. Grouped by resource;
 * a name is never reused for another operation.
 */
export const STABLE_APP_OPERATIONS = {
  // ── Orders, fulfilment, payments ──
  "orders.list": "dashboard.resources.orders.list",
  "orders.get": "dashboard.resources.orders.get",
  "orders.create": "dashboard.resources.orders.create",
  "orders.quote": "dashboard.resources.orders.quote",
  "orders.set_status": "dashboard.orders.update_status",
  "orders.mark_delivered": "dashboard.orders.mark_delivered",
  "orders.mark_pickup_ready": "dashboard.orders.pickup_ready",
  "orders.release_hold": "dashboard.resources.orders.release_hold",
  // ── Order edits: an order-editing or address-checking app corrects the contact and addresses ──
  "orders.update": "dashboard.resources.orders.update",
  "orders.set_tags": "dashboard.resources.orders.set_tags",
  "orders.update_line_inputs": "dashboard.resources.orders.update_line_inputs",
  "orders.quote_items": "dashboard.resources.orders.quote_items",
  "orders.update_items": "dashboard.resources.orders.update_items",
  "orders.bulk_tag": "dashboard.resources.orders.bulk_tag",
  "order_margins.list": "dashboard.resources.order_margins.list",
  "order_timeline.list": "dashboard.orders.timeline",
  "order_uploads.list": "dashboard.orders.uploads",
  "returns.list": "dashboard.resources.returns.list",
  "returns.get": "dashboard.resources.returns.get",
  "returns.create": "dashboard.resources.returns.create",
  "returns.approve": "dashboard.resources.returns.approve",
  "returns.receive": "dashboard.resources.returns.receive",
  "returns.cancel": "dashboard.resources.returns.cancel",
  "fulfillments.list": "dashboard.resources.fulfillments.list",
  "fulfillments.create": "dashboard.resources.fulfillments.create",
  "fulfillments.void": "dashboard.orders.fulfillment_void",
  "shipments.list": "dashboard.resources.shipments.list",
  "shipments.get": "dashboard.resources.shipments.get",
  "shipments.create": "dashboard.resources.shipments.create",
  "payments.list": "dashboard.resources.payments.list",
  "payments.create": "dashboard.resources.payments.create",
  "payments.charge": "dashboard.resources.payments.charge",
  "payments.capture": "dashboard.resources.payments.capture",
  "payments.void": "dashboard.resources.payments.void",
  "payment_methods.list": "dashboard.resources.payment_methods.list",
  "payment_methods.delete": "dashboard.resources.payment_methods.delete",
  "refunds.list": "dashboard.resources.refunds.list",
  "refunds.create": "dashboard.resources.refunds.create",

  // ── Products, variants, stock, prices ──
  "products.list": "dashboard.resources.products.list",
  "products.get": "dashboard.resources.products.get",
  "products.create": "dashboard.resources.products.create",
  "products.batch_create": "dashboard.resources.products.batch_create",
  "products.update": "dashboard.resources.products.update",
  "products.trash": "dashboard.products.trash",
  "products.restore": "dashboard.products.restore",
  "products.set_publications": "dashboard.products.publications_set",
  "products.bulk_set_status": "dashboard.resources.products.bulk_set_status",
  "products.bulk_publish": "dashboard.resources.products.bulk_publish",
  "variants.get": "dashboard.resources.variants.get",
  "variants.lookup": "dashboard.resources.variants.lookup",
  "variants.retire": "dashboard.product_variants.retire",
  "variants.create": "dashboard.resources.variants.create",
  "variants.update": "dashboard.resources.variants.update",
  "variants.restore": "dashboard.resources.variants.restore",
  "variants.bulk_set_prices": "dashboard.resources.variants.bulk_set_prices",
  "variants.bulk_set_stock": "dashboard.resources.variants.bulk_set_stock",
  "inventory.adjust": "dashboard.inventory.adjust",
  "inventory.set_stock": "dashboard.inventory.set_stock",
  "inventory_locations.list": "dashboard.resources.inventory_locations.list",
  "inventory_levels.list": "dashboard.resources.inventory_levels.list",
  "suppliers.list": "dashboard.resources.suppliers.list",
  "suppliers.get": "dashboard.resources.suppliers.get",
  "suppliers.create": "dashboard.resources.suppliers.create",
  "suppliers.update": "dashboard.resources.suppliers.update",
  "purchase_orders.list": "dashboard.resources.purchase_orders.list",
  "purchase_orders.get": "dashboard.resources.purchase_orders.get",
  "purchase_orders.create": "dashboard.resources.purchase_orders.create",
  "purchase_orders.update": "dashboard.resources.purchase_orders.update",
  "purchase_orders.mark_ordered": "dashboard.resources.purchase_orders.mark_ordered",
  "purchase_orders.receive": "dashboard.resources.purchase_orders.receive",
  "purchase_orders.cancel": "dashboard.resources.purchase_orders.cancel",
  "inventory_transfers.list": "dashboard.resources.inventory_transfers.list",
  "inventory_transfers.get": "dashboard.resources.inventory_transfers.get",
  "inventory_transfers.create": "dashboard.resources.inventory_transfers.create",
  "inventory_transfers.update": "dashboard.resources.inventory_transfers.update",
  "inventory_transfers.ship": "dashboard.resources.inventory_transfers.ship",
  "inventory_transfers.receive": "dashboard.resources.inventory_transfers.receive",
  "inventory_transfers.cancel": "dashboard.resources.inventory_transfers.cancel",
  "price_lists.list": "dashboard.resources.price_lists.list",
  "price_lists.get": "dashboard.resources.price_lists.get",
  "price_lists.create": "dashboard.resources.price_lists.create",
  "price_lists.update": "dashboard.resources.price_lists.update",
  "price_lists.delete": "dashboard.resources.price_lists.delete",
  "price_lists.list_prices": "dashboard.resources.price_lists.prices_list",
  "price_lists.set_prices": "dashboard.resources.price_lists.prices_set",
  "sales_channels.list_products": "dashboard.sales_channels.products",
  "bulk_runs.list": "dashboard.resources.bulk_runs.list",
  "bulk_runs.get": "dashboard.resources.bulk_runs.get",
  "app_content.delete": "dashboard.resources.app_content.delete",

  // ── Catalog content ──
  "brands.list": "dashboard.resources.brands.list",
  "brands.get": "dashboard.brands.get",
  "brands.create": "dashboard.brands.create",
  "brands.batch_create": "dashboard.brands.batch_create",
  "brands.update": "dashboard.brands.update",
  "brands.set_status": "dashboard.brands.set_status",
  "brands.trash": "dashboard.brands.trash",
  "brands.restore": "dashboard.brands.restore",
  "categories.list": "dashboard.resources.categories.list",
  "categories.get": "dashboard.resources.categories.get",
  "categories.create": "dashboard.categories.create",
  "categories.batch_create": "dashboard.categories.batch_create",
  "categories.update": "dashboard.categories.update",
  "categories.set_status": "dashboard.categories.set_status",
  "categories.trash": "dashboard.categories.trash",
  "categories.restore": "dashboard.categories.restore",
  "collections.list": "dashboard.resources.collections.list",
  "collections.get": "dashboard.resources.collections.get",
  "collections.create": "dashboard.collections.create",
  "collections.update": "dashboard.collections.update",
  "collections.update_products": "dashboard.collections.update_products",
  "collections.trash": "dashboard.collections.trash",
  "collections.restore": "dashboard.collections.restore",
  "pages.list": "dashboard.resources.pages.list",
  "pages.get": "dashboard.content.get",
  "pages.create": "dashboard.content.create",
  "pages.update": "dashboard.content.update",
  "discounts.list": "dashboard.resources.discounts.list",
  "discounts.get": "dashboard.discounts.get",
  "discounts.create": "dashboard.discounts.create",
  "discounts.update": "dashboard.discounts.update",
  "discounts.activate": "dashboard.discounts.activate",
  "discounts.pause": "dashboard.discounts.pause",
  "discounts.archive": "dashboard.discounts.archive",
  "media.list": "dashboard.media.list",
  "media.get": "dashboard.media.get",
  "media.import_url": "dashboard.media.import_url",
  "media.import_file": "dashboard.media.import_file",
  "media.update": "dashboard.media.update",
  "media.trash": "dashboard.media.trash",
  "menus.get": "dashboard.resources.menus.get",
  "menus.create": "dashboard.resources.menus.create",
  "menus.update": "dashboard.resources.menus.update",
  "theme.get": "dashboard.resources.theme.get",
  "theme.apply_template": "dashboard.resources.theme.apply_template",
  "theme.set_section_settings": "dashboard.resources.theme.section_settings_set",
  "theme.create_page": "dashboard.resources.theme.create_page",
  "theme.create_section": "dashboard.resources.theme.create_section",

  // ── Product attributes (a PIM's typed specs, their values and groups, category sets) ──
  "attributes.list": "dashboard.resources.attributes.list",
  "attributes.get": "dashboard.resources.attributes.get",
  "attributes.create": "dashboard.resources.attributes.create",
  "attributes.update": "dashboard.resources.attributes.update",
  "attributes.trash": "dashboard.resources.attributes.trash",
  "attributes.restore": "dashboard.resources.attributes.restore",
  "attribute_values.list": "dashboard.resources.attribute_values.list",
  "attribute_values.get": "dashboard.resources.attribute_values.get",
  "attribute_values.create": "dashboard.resources.attribute_values.create",
  "attribute_values.update": "dashboard.resources.attribute_values.update",
  "attribute_values.delete": "dashboard.resources.attribute_values.delete",
  "attribute_groups.list": "dashboard.resources.attribute_groups.list",
  "attribute_groups.get": "dashboard.resources.attribute_groups.get",
  "attribute_groups.create": "dashboard.resources.attribute_groups.create",
  "attribute_groups.update": "dashboard.resources.attribute_groups.update",
  "attribute_groups.delete": "dashboard.resources.attribute_groups.delete",
  "attribute_sets.get": "dashboard.resources.attribute_sets.get",
  "attribute_sets.set": "dashboard.resources.attribute_sets.set",
  "product_specs.list": "dashboard.resources.product_specs.list",
  "product_specs.set": "dashboard.resources.product_specs.set",

  // ── Abandoned checkouts ──
  "abandoned_checkouts.list": "dashboard.resources.abandoned_checkouts.list",
  "abandoned_checkouts.get": "dashboard.resources.abandoned_checkouts.get",

  // ── Customers ──
  "customers.list": "dashboard.resources.customers.list",
  "customers.get": "dashboard.resources.customers.get",
  "customers.create": "dashboard.customers.create",
  "customers.update": "dashboard.customers.update",
  "customers.set_tags": "dashboard.customers.tags_set",
  "customers.bulk_tag": "dashboard.resources.customers.bulk_tag",
  "customer_segments.list": "dashboard.resources.customer_segments.list",
  "customer_segments.get": "dashboard.resources.customer_segments.get",
  "customer_segments.create": "dashboard.resources.customer_segments.create",
  "customer_segments.update": "dashboard.resources.customer_segments.update",
  "customer_segments.list_members": "dashboard.resources.customer_segments.list_members",
  "customer_consents.create": "dashboard.resources.customer_consents.create",

  // ── Reviews ──
  "reviews.list": "dashboard.resources.reviews.list",
  "reviews.get": "dashboard.resources.reviews.get",
  "reviews.create": "dashboard.resources.reviews.create",
  "reviews.set_status": "dashboard.resources.reviews.set_status",
  "reviews.reply": "dashboard.resources.reviews.reply",

  // ── Staff ──
  "staff.list": "dashboard.resources.staff.list",
  "staff.get": "dashboard.resources.staff.get",

  // ── Gift cards ──
  "gift_cards.list": "dashboard.resources.gift_cards.list",
  "gift_cards.get": "dashboard.resources.gift_cards.get",
  "gift_cards.create": "dashboard.resources.gift_cards.create",
  "gift_cards.update": "dashboard.resources.gift_cards.update",
  "gift_cards.adjust": "dashboard.resources.gift_cards.adjust",

  // ── Inbox and payouts ──
  "conversations.list": "dashboard.resources.conversations.list",
  "conversations.get": "dashboard.resources.conversations.get",
  "conversations.list_messages": "dashboard.resources.conversations.messages_list",
  "conversations.create_message": "dashboard.resources.conversations.messages_create",
  "conversations.update": "dashboard.resources.conversations.update",
  "payouts.list": "dashboard.resources.payouts.list",
  "payouts.get": "dashboard.resources.payouts.get",
  "payouts.create": "dashboard.resources.payouts.create",
  "payouts.reverse": "dashboard.resources.payouts.reverse",
  // ── Digital goods ──
  "digital_assets.list": "dashboard.resources.digital_assets.list",
  "digital_assets.get": "dashboard.resources.digital_assets.get",
  "digital_access.list": "dashboard.resources.digital_access.list",
  "digital_access.grant": "dashboard.resources.digital_access.grant",
  "digital_access.revoke": "dashboard.resources.digital_access.revoke",
  // ── Warranties (an app's coverage on the store's own warranty records) ──
  "warranties.list": "dashboard.resources.warranties.list",
  "warranties.get": "dashboard.resources.warranties.get",
  "warranties.issue": "dashboard.resources.warranties.issue",
  "warranties.void": "dashboard.resources.warranties.void",

  // ── Custom fields ──
  "custom_field_definitions.list": "dashboard.custom_field_definitions.list",
  "custom_field_definitions.get": "dashboard.custom_field_definitions.get",
  "custom_fields.get_brand_values": "dashboard.custom_fields.get_brand_values",
  "custom_fields.set_brand_values": "dashboard.custom_fields.set_brand_values",
  "custom_fields.get_category_values": "dashboard.custom_fields.get_category_values",
  "custom_fields.set_category_values": "dashboard.custom_fields.set_category_values",
  "custom_fields.get_collection_values": "dashboard.custom_fields.get_collection_values",
  "custom_fields.set_collection_values": "dashboard.custom_fields.set_collection_values",
  "custom_fields.get_customer_values": "dashboard.custom_fields.get_customer_values",
  "custom_fields.set_customer_values": "dashboard.custom_fields.set_customer_values",
  "custom_fields.get_order_values": "dashboard.custom_fields.get_order_values",
  "custom_fields.set_order_values": "dashboard.custom_fields.set_order_values",
  "custom_fields.get_page_values": "dashboard.custom_fields.get_page_values",
  "custom_fields.set_page_values": "dashboard.custom_fields.set_page_values",
  "custom_fields.get_product_values": "dashboard.custom_fields.get_product_values",
  "custom_fields.set_product_values": "dashboard.custom_fields.set_product_values",
  "custom_fields.get_variant_values": "dashboard.custom_fields.get_variant_values",
  "custom_fields.set_variant_values": "dashboard.custom_fields.set_variant_values",

  // ── Objects ──
  "object_types.list": "objects.types.list",
  "object_types.get": "objects.types.get",
  "object_types.create": "objects.types.create",
  "object_types.update": "objects.types.update",
  "object_types.delete": "objects.types.delete",
  "objects.list": "objects.list",
  "objects.get": "objects.get",
  "objects.upsert": "objects.upsert",
  "objects.delete": "objects.delete",

  // ── Markets, shipping, tax and analytics ──
  "markets.list": "dashboard.resources.markets.list",
  "markets.get": "dashboard.resources.markets.get",
  "shipping_zones.list": "dashboard.resources.shipping_zones.list",
  "shipping_zones.get": "dashboard.resources.shipping_zones.get",
  "tax_regions.list": "dashboard.resources.tax_regions.list",
  "tax_regions.get": "dashboard.resources.tax_regions.get",
  "analytics.get_summary": "dashboard.resources.analytics.get_summary",

  // ── Shipping setup (write_shipping) ──
  "shipping_zones.create": "dashboard.resources.shipping_zones.create",
  "shipping_zones.update": "dashboard.resources.shipping_zones.update",
  "shipping_zones.delete": "dashboard.resources.shipping_zones.delete",
  "shipping_profiles.list": "dashboard.resources.shipping_profiles.list",
  "shipping_profiles.get": "dashboard.resources.shipping_profiles.get",
  "shipping_profiles.create": "dashboard.resources.shipping_profiles.create",
  "shipping_profiles.update": "dashboard.resources.shipping_profiles.update",
  "shipping_profiles.delete": "dashboard.resources.shipping_profiles.delete",
  "product_shipping_profiles.list": "dashboard.resources.product_shipping_profiles.list",
  "product_shipping_profiles.set": "dashboard.resources.product_shipping_profiles.set",
  "delivery_locations.list": "dashboard.resources.delivery_locations.list",
  // ── Tax and markets writes (a tax app, a multi-currency app) ──
  "tax_regions.create": "dashboard.resources.tax_regions.create",
  "tax_regions.update": "dashboard.resources.tax_regions.update",
  "tax_regions.delete": "dashboard.resources.tax_regions.delete",
  "tax_rates.get": "dashboard.resources.tax_rates.get",
  "tax_rates.create": "dashboard.resources.tax_rates.create",
  "tax_rates.update": "dashboard.resources.tax_rates.update",
  "tax_rates.delete": "dashboard.resources.tax_rates.delete",
  "tax_classes.list": "dashboard.resources.tax_classes.list",
  "tax_classes.get": "dashboard.resources.tax_classes.get",
  "tax_classes.create": "dashboard.resources.tax_classes.create",
  "tax_classes.update": "dashboard.resources.tax_classes.update",
  "tax_classes.delete": "dashboard.resources.tax_classes.delete",
  "tax_classifications.list": "dashboard.resources.tax_classifications.list",
  "tax_classifications.set": "dashboard.resources.tax_classifications.set",
  "tax_settings.get": "dashboard.resources.tax_settings.get",
  "tax_settings.update": "dashboard.resources.tax_settings.update",
  "markets.create": "dashboard.resources.markets.create",
  "markets.update": "dashboard.resources.markets.update",
  "markets.delete": "dashboard.resources.markets.delete",

  // ── Store settings and webhooks ──
  "languages.list": "dashboard.languages.list",
  "delivery_locations.import": "dashboard.delivery_locations.import",
  "webhook_subscriptions.list": "dashboard.resources.webhook_subscriptions.list",
  "webhook_subscriptions.create": "dashboard.resources.webhook_subscriptions.create",
  "webhook_subscriptions.update": "dashboard.resources.webhook_subscriptions.update",
  "webhook_subscriptions.delete": "dashboard.resources.webhook_subscriptions.delete",

  // ── Translations, SEO and customer message wording ──
  "translations.list": "dashboard.resources.translations.list",
  "translations.get": "dashboard.resources.translations.get",
  "translations.set": "dashboard.resources.translations.set",
  "translations.delete": "dashboard.resources.translations.delete",
  "seo_settings.get": "dashboard.resources.seo_settings.get",
  "seo_settings.update": "dashboard.resources.seo_settings.update",
  "seo_fields.list": "dashboard.resources.seo_fields.list",
  "seo_fields.update": "dashboard.resources.seo_fields.update",
  "url_redirects.list": "dashboard.resources.url_redirects.list",
  "url_redirects.get": "dashboard.resources.url_redirects.get",
  "url_redirects.create": "dashboard.resources.url_redirects.create",
  "url_redirects.batch_create": "dashboard.resources.url_redirects.batch_create",
  "url_redirects.update": "dashboard.resources.url_redirects.update",
  "url_redirects.delete": "dashboard.resources.url_redirects.delete",
  "notification_templates.list": "dashboard.resources.notification_templates.list",
  "notification_templates.get": "dashboard.resources.notification_templates.get",
  "notification_templates.update": "dashboard.resources.notification_templates.update",
} as const satisfies Record<string, string>;

export type StableAppOperationName = keyof typeof STABLE_APP_OPERATIONS;

/** Operation ids of the stable tier. */
export const STABLE_OPERATION_IDS: ReadonlySet<string> = new Set(Object.values(STABLE_APP_OPERATIONS));

const RESOURCES = "dashboard.resources.";
const DASHBOARD = "dashboard.";

/**
 * Every operation's app name, from the operation ids the host knows:
 * `{ name -> operationId }`. Sealed names come from the table; the rest are
 * derived. Throws on two operations with one name.
 */
export function appOperationNames(operationIds: Iterable<string>): Map<string, string> {
  const ids = new Set(operationIds);
  const names = new Map<string, string>();
  for (const [name, operationId] of Object.entries(STABLE_APP_OPERATIONS)) {
    if (ids.has(operationId)) names.set(name, operationId);
  }
  for (const operationId of [...ids].sort()) {
    if (STABLE_OPERATION_IDS.has(operationId)) continue;
    let name: string | null = null;
    if (operationId.startsWith(RESOURCES)) name = operationId.slice(RESOURCES.length);
    else if (operationId.startsWith("objects.")) name = operationId;
    else if (operationId.startsWith(DASHBOARD)) {
      const candidate = operationId.slice(DASHBOARD.length);
      if (!ids.has(RESOURCES + candidate)) name = candidate;
    }
    if (!name || !APP_OPERATION_NAME.test(name) || Object.hasOwn(STABLE_APP_OPERATIONS, name)) continue;
    const taken = names.get(name);
    if (taken) throw new Error(`App operation name ${name} would name both ${taken} and ${operationId}.`);
    names.set(name, operationId);
  }
  return names;
}
