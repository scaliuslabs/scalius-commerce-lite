// Agent operation registry rows for the stable app API's resources
// (routes/admin/resources.ts, README.md beside this file): reads return the
// sealed webhook representations, writes take integer minor units.
import type { OperationRegistryEntry } from "./entry";

export const DASHBOARD_RESOURCE_OPERATIONS = {
  "dashboard.resources.orders.list": { uncurated: true },
  "dashboard.resources.orders.get": { uncurated: true },
  // The manual-order attempt table replays a repeated Idempotency-Key exactly.
  "dashboard.resources.orders.create": { impact: "money", batch: "forbidden", uncurated: true },
  // Prices an order through the create's own path and writes nothing (a POST for its body).
  "dashboard.resources.orders.quote": { risk: "read", uncurated: true },
  // An app releases its own hold (staff are refused: app_principal_required)
  // under the order's required revision; a repeat answers the released hold
  // (`replayed`).
  "dashboard.resources.orders.release_hold": {
    revision: "required",
    batch: "forbidden",
    uncurated: true,
  },
  // ── Order edits (routes/admin/resources-order-details.ts) ──
  // The dashboard's details edit (core updateOrderDetails) under the order's
  // required revision. Like dashboard.orders.update_details, a new phone or
  // delivery address changes who receives the goods and pays on delivery: an
  // agent's change of one waits for the owner.
  "dashboard.resources.orders.update": {
    revision: "required",
    batch: "forbidden",
    uncurated: true,
    moneyFields: {
      read: "dashboard.resources.orders.get",
      preconditions: [{ input: "/body/expectedRevision", read: "/data/order/revision" }],
      fields: {
        "/body/contact/phone": "/data/order/contact/phone",
        "/body/shippingAddress/countryCode": "/data/order/shippingAddress/countryCode",
        "/body/shippingAddress/line1": "/data/order/shippingAddress/line1",
        "/body/shippingAddress/line2": "/data/order/shippingAddress/line2",
        "/body/shippingAddress/dependentLocality": "/data/order/shippingAddress/dependentLocality",
        "/body/shippingAddress/locality": "/data/order/shippingAddress/locality",
        "/body/shippingAddress/adminArea": "/data/order/shippingAddress/adminArea",
        "/body/shippingAddress/postalCode": "/data/order/shippingAddress/postalCode",
        "/body/shippingAddress/company": "/data/order/shippingAddress/company",
        "/body/shippingAddress/placeIds": "/data/order/shippingAddress/placeIds",
      },
    },
  },
  "dashboard.resources.payments.list": { uncurated: true },
  // A payment received against an invoice: the payment row's id is derived
  // from the required Idempotency-Key, so a repeat records nothing more.
  "dashboard.resources.payments.create": {
    risk: "financial",
    idempotency: "required",
    revision: "optional",
    batch: "forbidden",
    uncurated: true,
  },
  // Payments without the buyer (routes/admin/resources-payment-methods.ts):
  // a saved method charged off-session, an authorization captured or voided.
  // Each claims locally before the provider call under a key derived from
  // the required Idempotency-Key, so a repeat answers the first outcome.
  "dashboard.resources.payments.charge": { ...paymentCommand(), revision: "optional" },
  "dashboard.resources.payments.capture": paymentCommand(),
  "dashboard.resources.payments.void": paymentCommand(),
  // A customer's saved methods; the provider's reference never leaves the store.
  "dashboard.resources.payment_methods.list": { uncurated: true },
  "dashboard.resources.payment_methods.delete": {
    risk: "destructive",
    openWorld: true,
    idempotency: "required",
    batch: "forbidden",
    uncurated: true,
  },
  // Refunds (routes/admin/resources-refunds.ts): the dashboard refund command
  // in minor units with the order lines it is for; claimed before any
  // provider call, one refund per required Idempotency-Key.
  "dashboard.resources.refunds.list": { uncurated: true },
  "dashboard.resources.refunds.create": {
    risk: "financial",
    openWorld: true,
    idempotency: "required",
    batch: "forbidden",
    uncurated: true,
  },
  "dashboard.resources.fulfillments.list": { uncurated: true },
  // The fulfilment ledger's own request key carries the Idempotency-Key.
  "dashboard.resources.fulfillments.create": {
    impact: "money",
    idempotency: "supported",
    batch: "forbidden",
    uncurated: true,
  },
  "dashboard.resources.shipments.list": { uncurated: true },
  "dashboard.resources.shipments.get": { uncurated: true },
  "dashboard.resources.returns.list": { uncurated: true },
  "dashboard.resources.returns.get": { uncurated: true },
  // Return writes (routes/admin/resources-returns.ts): the dashboard's return
  // commands, each keyed by the required Idempotency-Key (the command's own
  // durable key derives from it) under the revision it was based on (the
  // order's for a request, the return's after). Receiving restocks through
  // the stock ledger. Cancelling closes a request for good, so agents confirm
  // it as on the dashboard; its risk stays a write (it deletes nothing), so
  // write_orders stays a write scope on the consent screen.
  "dashboard.resources.returns.create": returnCommand(),
  "dashboard.resources.returns.approve": returnCommand(),
  "dashboard.resources.returns.receive": returnCommand(),
  "dashboard.resources.returns.cancel": { ...returnCommand(), confirmation: "required" },
  // Discounts as their webhooks carry them (routes/admin/resources-discounts.ts).
  "dashboard.resources.discounts.list": { uncurated: true },
  // Abandoned checkouts as their webhooks carry them (routes/admin/resources-abandoned-checkouts.ts).
  "dashboard.resources.abandoned_checkouts.list": { uncurated: true },
  "dashboard.resources.abandoned_checkouts.get": { uncurated: true },
  // Store settings an app reads (routes/admin/resources-settings.ts): markets, shipping zones and tax regions
  // (read_settings), and a bounded sales summary (read_analytics).
  "dashboard.resources.markets.list": { uncurated: true },
  "dashboard.resources.markets.get": { uncurated: true },
  "dashboard.resources.shipping_zones.list": { uncurated: true },
  "dashboard.resources.shipping_zones.get": { uncurated: true },
  "dashboard.resources.tax_regions.list": { uncurated: true },
  "dashboard.resources.tax_regions.get": { uncurated: true },
  "dashboard.resources.analytics.get_summary": { uncurated: true },
  // Shipping setup an app writes (routes/admin/resources-shipping.ts, Sensitive write_shipping):
  // zones with their regions, places and rates under the zone's revision, local
  // pickup under its own, shipping profiles and the products in them; the
  // delivery locations zones name.
  "dashboard.resources.shipping_zones.create": { impact: "money", batch: "forbidden", uncurated: true },
  "dashboard.resources.shipping_zones.update": { impact: "money", revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.shipping_zones.delete": { risk: "destructive", revision: "required", uncurated: true },
  "dashboard.resources.shipping_profiles.list": { uncurated: true },
  "dashboard.resources.shipping_profiles.get": { uncurated: true },
  "dashboard.resources.shipping_profiles.create": { impact: "money", batch: "forbidden", uncurated: true },
  "dashboard.resources.shipping_profiles.update": { impact: "money", revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.shipping_profiles.delete": { risk: "destructive", revision: "required", uncurated: true },
  "dashboard.resources.product_shipping_profiles.list": { uncurated: true },
  // A target-state move per product: each item may name the product's revision.
  "dashboard.resources.product_shipping_profiles.set": { impact: "money", revision: "optional", batch: "forbidden", uncurated: true },
  "dashboard.resources.delivery_locations.list": { uncurated: true },
  // ── Tax and markets writes (routes/admin/resources-tax.ts, resources-markets.ts) ──
  // A tax app (write_taxes) and a multi-currency app (write_markets) set the
  // store up: each write changes what buyers pay at once, so it is money
  // impact; deletes are destructive. A classification set is a batch of
  // target classes, each under an optional product revision.
  "dashboard.resources.tax_regions.create": { impact: "money", batch: "forbidden", uncurated: true },
  "dashboard.resources.tax_regions.update": { impact: "money", revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.tax_regions.delete": { risk: "destructive", revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.tax_rates.get": { uncurated: true },
  "dashboard.resources.tax_rates.create": { impact: "money", batch: "forbidden", uncurated: true },
  "dashboard.resources.tax_rates.update": { impact: "money", revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.tax_rates.delete": { risk: "destructive", revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.tax_classes.list": { uncurated: true },
  "dashboard.resources.tax_classes.get": { uncurated: true },
  "dashboard.resources.tax_classes.create": { impact: "money", batch: "forbidden", uncurated: true },
  "dashboard.resources.tax_classes.update": { impact: "money", revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.tax_classes.delete": { risk: "destructive", revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.tax_classifications.list": { uncurated: true },
  "dashboard.resources.tax_classifications.set": { impact: "money", revision: "optional", batch: "forbidden", uncurated: true },
  "dashboard.resources.tax_settings.get": { uncurated: true },
  "dashboard.resources.tax_settings.update": { impact: "money", revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.markets.create": { impact: "money", batch: "forbidden", uncurated: true },
  "dashboard.resources.markets.update": { impact: "money", revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.markets.delete": { risk: "destructive", revision: "required", batch: "forbidden", uncurated: true },
  // Saved customer segments (routes/admin/resources-customer-segments.ts):
  // spend in minor units; members as customers, contact gated.
  "dashboard.resources.customer_segments.list": { uncurated: true },
  "dashboard.resources.customer_segments.get": { uncurated: true },
  "dashboard.resources.customer_segments.create": { batch: "forbidden", uncurated: true },
  "dashboard.resources.customer_segments.update": { moneyFields: { fields: {}, references: { segment: "id" } }, revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.customer_segments.list_members": { uncurated: true },
  // Product reviews (routes/admin/resources-reviews.ts): buyer text, so agents
  // reach them only through the opt-in review_moderation grant scope, as the
  // dashboard's review rows. Only an app writes one; its id derives from the
  // required Idempotency-Key, so a repeat writes nothing twice. Moderation
  // sets a status under the review's required revision.
  "dashboard.resources.reviews.list": { grantScope: "review_moderation", uncurated: true },
  "dashboard.resources.reviews.get": { grantScope: "review_moderation", uncurated: true },
  "dashboard.resources.reviews.create": { grantScope: "review_moderation", idempotency: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.reviews.set_status": { grantScope: "review_moderation", revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.reviews.reply": { grantScope: "review_moderation", revision: "required", batch: "forbidden", uncurated: true },
  // The staff directory (routes/admin/resources-staff.ts): names, roles and
  // whether each is the owner or active; never an email, sign-in or access.
  "dashboard.resources.staff.list": { uncurated: true },
  "dashboard.resources.staff.get": { uncurated: true },
  "dashboard.resources.inventory_locations.list": { uncurated: true },
  "dashboard.resources.shipments.create": {
    openWorld: true,
    batch: "forbidden",
    uncurated: true,
  },
  "dashboard.resources.products.list": { uncurated: true },
  "dashboard.resources.products.get": { uncurated: true },
  // PIM sync (routes/admin/resources-products.ts): the editor's create and
  // base-section writes in minor units; stock stays with inventory.
  "dashboard.resources.products.create": { moneyFields: { fields: {}, buyable: [{ input: "/body/status", equals: ["active"] }] }, batch: "forbidden", uncurated: true },
  // An importer or PIM sync creates many products per call: an item's id derives
  // from its key, so it replays (routes/admin/resources-batch.ts); the bound is a plan value.
  "dashboard.resources.products.batch_create": {
    moneyFields: { fields: {}, buyable: [{ input: "/body/items/*/status", equals: ["active"] }] },
    idempotency: "supported",
    batch: "forbidden",
    uncurated: true,
  },
  "dashboard.resources.products.update": { moneyFields: {
      read: "dashboard.resources.products.get",
      preconditions: [{ input: "/body/expectedRevision", read: "/data/product/revision" }],
      fields: { "/body/priceMinor": "/data/product/priceMinor", "/body/status": "/data/product/status" },
    }, revision: "required", batch: "forbidden", uncurated: true },
  // An app permanently deletes the trashed content it created itself
  // (routes/admin/resources-app-content.ts); ownership is the platform's record.
  "dashboard.resources.app_content.delete": {
    risk: "destructive",
    batch: "forbidden",
    principals: ["admin"],
    uncurated: true,
  },
  // Theme draft writes (routes/admin/resources-theme.ts, write_themes): never
  // publish. Applying a template replaces the draft's look and homepage, so
  // agents confirm it; the replaced draft is kept as a restore point.
  "dashboard.resources.theme.get": { uncurated: true },
  "dashboard.resources.theme.apply_template": {
    risk: "destructive",
    revision: "required",
    batch: "forbidden",
    uncurated: true,
  },
  "dashboard.resources.theme.section_settings_set": {
    revision: "required",
    batch: "forbidden",
    limits: { request: 65_536 },
    uncurated: true,
  },
  // Whole-menu writes (routes/admin/resources-menus.ts, write_navigation).
  "dashboard.resources.menus.get": { uncurated: true },
  "dashboard.resources.menus.create": { batch: "forbidden", uncurated: true },
  "dashboard.resources.menus.update": { revision: "required", batch: "forbidden", uncurated: true },
  // Categories and collections as resources (routes/admin/resources-catalog-content.ts).
  "dashboard.resources.categories.get": { uncurated: true },
  "dashboard.resources.categories.list": { uncurated: true },
  "dashboard.resources.collections.get": { uncurated: true },
  "dashboard.resources.collections.list": { uncurated: true },
  "dashboard.resources.brands.list": { uncurated: true },
  "dashboard.resources.pages.list": { uncurated: true },
  "dashboard.resources.variants.get": { uncurated: true },
  "dashboard.resources.variants.lookup": { risk: "read", uncurated: true },
  // One SKU at a time under the product's revision (routes/admin/resources-products.ts,
  // product-admin sku-writes.ts); stock stays with inventory.
  "dashboard.resources.variants.create": { moneyFields: { read: "dashboard.resources.products.get", fields: {}, buyable: [{ read: "/data/product/status", equals: ["active"] }] }, revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.variants.update": { moneyFields: { fields: { "/body/priceMinor": null, "/body/weightGrams": null, "/body/trackInventory": null } }, revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.variants.restore": { revision: "required", moneyFields: { read: "dashboard.resources.products.get", fields: {}, buyable: [{ read: "/data/product/status", equals: ["active"] }] }, batch: "forbidden", uncurated: true },
  "dashboard.resources.customers.list": { uncurated: true },
  "dashboard.resources.customers.get": { uncurated: true },
  // Price lists (MARKETS-DESIGN D5), in minor units of the list's currency.
  "dashboard.resources.price_lists.list": { uncurated: true },
  "dashboard.resources.price_lists.get": { uncurated: true },
  "dashboard.resources.price_lists.create": { impact: "money", uncurated: true },
  "dashboard.resources.price_lists.update": { impact: "money", revision: "required", uncurated: true },
  "dashboard.resources.price_lists.delete": { risk: "destructive", revision: "required", uncurated: true },
  "dashboard.resources.price_lists.prices_list": { uncurated: true },
  "dashboard.resources.price_lists.prices_set": {
    impact: "money",
    revision: "required",
    limits: { request: 262_144 },
    uncurated: true,
  },
  // Gift cards (routes/admin/resources-gift-cards.ts): stored value, so every
  // write is financial and confirmation-gated for agents; an app needs the
  // Sensitive write_gift_cards. The code never leaves the store.
  "dashboard.resources.gift_cards.list": { uncurated: true },
  "dashboard.resources.gift_cards.get": { uncurated: true },
  // Issuing or moving value requires the key: without one a retry issued again.
  "dashboard.resources.gift_cards.create": storedValue({ idempotency: "required" }),
  "dashboard.resources.gift_cards.adjust": storedValue({ idempotency: "required", revision: "required" }),
  "dashboard.resources.gift_cards.update": storedValue({ revision: "required" }),
  // Payouts (routes/admin/resources-payouts.ts): money out of the store
  // through an app payout provider, apps only (the Sensitive write_payouts).
  // The payout is committed before the provider call, one per required
  // Idempotency-Key, and the provider applies it once per payout id.
  "dashboard.resources.payouts.list": { uncurated: true },
  "dashboard.resources.payouts.get": { uncurated: true },
  "dashboard.resources.payouts.create": storedValue({ openWorld: true, idempotency: "required" }),
  "dashboard.resources.payouts.reverse": storedValue({ openWorld: true, idempotency: "required" }),
  // The inbox (routes/admin/resources-conversations.ts): threads and lines
  // (read_conversations); a reply or note (write_conversations) under a
  // required Idempotency-Key, sent on a chat channel through its provider.
  "dashboard.resources.conversations.list": { uncurated: true },
  "dashboard.resources.conversations.get": { uncurated: true },
  "dashboard.resources.conversations.messages_list": { uncurated: true },
  "dashboard.resources.conversations.messages_create": { openWorld: true, idempotency: "required", batch: "forbidden" },
  // Digital goods (routes/admin/resources-digital.ts): files and key pools
  // without a storage key or key value, and a buyer's access. A grant hands an
  // owed line over through automatic fulfilment (one entitlement per line and
  // item, so a repeat grants nothing twice); a revoke takes access away.
  "dashboard.resources.digital_assets.list": { uncurated: true },
  "dashboard.resources.digital_assets.get": { uncurated: true },
  "dashboard.resources.digital_access.list": { uncurated: true },
  "dashboard.resources.digital_access.grant": { impact: "money", idempotency: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.digital_access.revoke": { risk: "destructive", batch: "forbidden", uncurated: true },
  // Warranty records (routes/admin/resources-warranties.ts): an order's
  // records read under read_orders; an app issues its coverage of units and
  // voids it (target-state writes: a repeat with any key changes nothing).
  "dashboard.resources.warranties.list": { uncurated: true },
  "dashboard.resources.warranties.get": { uncurated: true },
  "dashboard.resources.warranties.issue": { idempotency: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.warranties.void": { idempotency: "required", risk: "destructive", batch: "forbidden", uncurated: true },
  // An app's own webhook subscriptions (routes/admin/resources-webhooks.ts):
  // apps only (write_webhooks), within their approved hosts, topics and
  // customer data. Create returns the signing secret to the app once and
  // never replays it.
  "dashboard.resources.webhook_subscriptions.list": { uncurated: true },
  "dashboard.resources.webhook_subscriptions.create": {
    impact: "security",
    batch: "forbidden",
    limits: { request: 16_384, response: 16_384 },
    uncurated: true,
  },
  "dashboard.resources.webhook_subscriptions.update": {
    impact: "security",
    revision: "required",
    batch: "forbidden",
    limits: { request: 16_384, response: 16_384 },
    uncurated: true,
  },
  "dashboard.resources.webhook_subscriptions.delete": {
    risk: "destructive",
    revision: "required",
    batch: "forbidden",
    uncurated: true,
  },
  // Bulk runs (routes/admin/resources-bulk.ts): up to 5,000 items, dryRun
  // previews every item, one run per Idempotency-Key. Each item's optional
  // precondition is the revision it was read at (price, stockVersion,
  // aggregateRevision); tags and publications have none to compare.
  "dashboard.resources.variants.bulk_set_prices": bulkRun({ impact: "money", revision: "optional" }),
  "dashboard.resources.variants.bulk_set_stock": bulkRun({ revision: "optional" }),
  "dashboard.resources.customers.bulk_tag": bulkRun({ moneyFields: { fields: {}, references: { tags: ["/body/add", "/body/remove"] } } }),
  "dashboard.resources.products.bulk_set_status": bulkRun({ revision: "optional", moneyFields: { fields: {}, buyable: [{ input: "/body/status", equals: ["active"] }] } }),
  "dashboard.resources.products.bulk_publish": bulkRun({ moneyFields: { fields: {}, buyable: [{ input: "/body/action", equals: ["publish"] }] } }),
  "dashboard.resources.bulk_runs.get": {},
  "dashboard.resources.bulk_runs.list": { uncurated: true },
  // ── Product attributes (routes/admin/resources-attributes.ts) ──
  // A PIM's typed attributes, their values and groups, and category attribute
  // sets (read_products, write_products). Every write that is not a create
  // takes the record's required revision; deleting a value or a group, or
  // trashing an attribute, is destructive.
  "dashboard.resources.attributes.list": { uncurated: true },
  "dashboard.resources.attributes.get": { uncurated: true },
  "dashboard.resources.attributes.create": { batch: "forbidden", uncurated: true },
  "dashboard.resources.attributes.update": { revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.attributes.trash": { risk: "destructive", revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.attributes.restore": { revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.attribute_values.list": { uncurated: true },
  "dashboard.resources.attribute_values.get": { uncurated: true },
  "dashboard.resources.attribute_values.create": { batch: "forbidden", uncurated: true },
  "dashboard.resources.attribute_values.update": { revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.attribute_values.delete": { risk: "destructive", revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.attribute_groups.list": { uncurated: true },
  "dashboard.resources.attribute_groups.get": { uncurated: true },
  "dashboard.resources.attribute_groups.create": { batch: "forbidden", uncurated: true },
  "dashboard.resources.attribute_groups.update": { revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.attribute_groups.delete": { risk: "destructive", revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.attribute_sets.get": { uncurated: true },
  "dashboard.resources.attribute_sets.set": { revision: "required", batch: "forbidden", uncurated: true },
  // A product's attribute values (routes/admin/resources-products.ts), under the product's revision.
  "dashboard.resources.product_specs.list": { uncurated: true },
  "dashboard.resources.product_specs.set": { revision: "required", batch: "forbidden", uncurated: true },

  // ── Translations, SEO and customer message wording (st-content-settings) ──
  // Translations (routes/admin/resources-translations.ts, read_translations /
  // write_translations): a resource's text in a language; a list page stops
  // at its byte budget.
  "dashboard.resources.translations.list": { uncurated: true },
  "dashboard.resources.translations.get": { uncurated: true },
  "dashboard.resources.translations.set": { revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.translations.delete": { risk: "destructive", revision: "required", batch: "forbidden", uncurated: true },
  // SEO (routes/admin/resources-seo.ts, write_seo): the settings document,
  // URL redirects and each resource's search engine fields.
  "dashboard.resources.seo_settings.get": { uncurated: true },
  // returnFees labels the return policy in feeds; it charges nothing (money-impact.test.ts).
  "dashboard.resources.seo_settings.update": { revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.url_redirects.list": { uncurated: true },
  "dashboard.resources.url_redirects.get": { uncurated: true },
  // A natural key (the old address): a repeat is refused (409), never a second redirect.
  "dashboard.resources.url_redirects.create": { batch: "forbidden", uncurated: true },
  "dashboard.resources.url_redirects.update": { revision: "required", batch: "forbidden", uncurated: true },
  "dashboard.resources.url_redirects.delete": { risk: "destructive", revision: "required", batch: "forbidden", uncurated: true },
  // Up to 500 redirects per call, atomic; a repeat leaves them `unchanged`.
  "dashboard.resources.url_redirects.batch_create": { batch: "forbidden", uncurated: true },
  "dashboard.resources.seo_fields.list": { uncurated: true },
  "dashboard.resources.seo_fields.update": { revision: "required", batch: "forbidden", uncurated: true },
  // Customer message wording (routes/admin/resources-notification-templates.ts,
  // write_notification_templates): what the store sends buyers from its own
  // address, so approval treats a change as security (as the dashboard's).
  "dashboard.resources.notification_templates.list": { uncurated: true },
  "dashboard.resources.notification_templates.get": { uncurated: true },
  "dashboard.resources.notification_templates.update": { impact: "security", revision: "required", batch: "forbidden", uncurated: true },
} satisfies Record<string, OperationRegistryEntry>;

function bulkRun(overrides: Partial<OperationRegistryEntry> = {}): OperationRegistryEntry {
  return {
    dryRun: "native",
    batch: "forbidden",
    limits: { request: 524_288 },
    ...overrides,
  };
}

function returnCommand(): OperationRegistryEntry {
  return {
    idempotency: "required",
    revision: "required",
    batch: "forbidden",
    uncurated: true,
  };
}

function paymentCommand(): OperationRegistryEntry {
  return {
    risk: "financial",
    openWorld: true,
    idempotency: "required",
    batch: "forbidden",
    uncurated: true,
  };
}

function storedValue(overrides: Partial<OperationRegistryEntry> = {}): OperationRegistryEntry {
  return {
    risk: "financial",
    confirmation: "required",
    batch: "forbidden",
    uncurated: true,
    ...overrides,
  };
}
