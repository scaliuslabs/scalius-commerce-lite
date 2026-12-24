// Agent operation registry rows for the dashboard product, price list, category, collection and attribute routes.
import type { OperationRegistryEntry } from "./entry";

export const DASHBOARD_CATALOG_OPERATIONS = {
  "dashboard.attribute_values.create": {},
  "dashboard.attribute_values.delete": { risk: "destructive" },
  "dashboard.attribute_values.list": {},
  "dashboard.attribute_values.rename": {},
  "dashboard.attributes.bulk_delete": { risk: "destructive" },
  "dashboard.attributes.bulk_restore": {},
  "dashboard.attributes.create": {},
  "dashboard.attributes.delete_permanently": { risk: "destructive" },
  "dashboard.attributes.list": {
    exposure: "excluded",
    reason:
      "Legacy dashboard list may include up to 500 preset values per attribute; use dashboard.attributes.list_summaries and dashboard.attribute_values.list.",
  },
  "dashboard.attributes.list_summaries": {},
  "dashboard.attributes.restore": {},
  "dashboard.attributes.trash": { risk: "destructive" },
  "dashboard.attributes.update": {},
  // Many creates per call for importers: per-item keys, bounded by capacity (resources-batch.ts).
  "dashboard.categories.batch_create": {
    idempotency: "supported",
    batch: "forbidden",
    uncurated: true,
  },
  "dashboard.categories.bulk_delete": {
    risk: "destructive",
    revision: "required",
  },
  "dashboard.categories.bulk_restore": { revision: "required" },
  "dashboard.categories.create": {},
  "dashboard.categories.delete_permanently": {
    risk: "destructive",
    revision: "required",
  },
  "dashboard.categories.form_options": {},
  "dashboard.categories.get": {
    exposure: "excluded",
    reason: "Legacy oversized category aggregate; use dashboard.categories.get_section.",
  },
  "dashboard.categories.get_ancestors": {},
  // Editor-shaped (offset into one rich-text field): beta.
  "dashboard.categories.get_section": {},
  "dashboard.categories.list": {
    exposure: "excluded",
    reason:
      "Legacy dashboard list may include oversized category rich text; use dashboard.categories.list_summaries.",
  },
  "dashboard.categories.list_children": {},
  // Page-numbered (dashboard-shaped): beta until a cursor list joins the stable API.
  "dashboard.categories.list_summaries": {},
  "dashboard.categories.move": { revision: "required" },
  "dashboard.categories.publish_readiness": {},
  "dashboard.categories.restore": { revision: "required" },
  "dashboard.categories.set_status": { revision: "required" },
  "dashboard.categories.trash": {
    risk: "destructive",
    revision: "required",
  },
  "dashboard.categories.update": { revision: "required" },
  "dashboard.collections.bulk_activate": {},
  "dashboard.collections.bulk_deactivate": {},
  "dashboard.collections.bulk_delete": { risk: "destructive" },
  "dashboard.collections.bulk_restore": {},
  "dashboard.collections.category_options": {},
  "dashboard.collections.create": {},
  "dashboard.collections.delete_permanently": { risk: "destructive" },
  "dashboard.collections.form_options": {},
  "dashboard.collections.get": {
    exposure: "excluded",
    reason: "Legacy oversized aggregate projection; use dashboard.collections.get_section.",
  },
  "dashboard.collections.get_by_ids": {},
  // Editor-shaped (offset into one rich-text field): beta.
  "dashboard.collections.get_section": {},
  // Page-numbered (dashboard-shaped): beta until a cursor list joins the stable API.
  "dashboard.collections.list": {},
  "dashboard.collections.product_options": {},
  "dashboard.collections.reorder": { revision: "required" },
  "dashboard.collections.restore": { revision: "required" },
  "dashboard.collections.trash": { risk: "destructive", revision: "required" },
  "dashboard.collections.update": { moneyFields: { fields: {}, references: { collection: "id", collectionWhen: ["/body/config"] } }, revision: "required" },
  "dashboard.collections.update_products": { moneyFields: { fields: {}, references: { collection: "id" } }, revision: "required" },
  "dashboard.product_options.save_matrix": { impact: "money", revision: "required" },
  "dashboard.product_variants.create": { moneyFields: { read: "dashboard.products.get_section", readPath: { section: "=base" }, fields: {}, buyable: [{ read: "/data/product/isActive", equals: [true] }] }, revision: "required" },
  "dashboard.product_variants.list": {},
  "dashboard.product_variants.retire": {
    risk: "destructive",
    revision: "required",
  },
  "dashboard.product_variants.update": {
    revision: "required",
    moneyFields: {
      read: "dashboard.products.get_section",
      readPath: { section: "=variants" },
      readQuery: { itemId: "variantId" },
      preconditions: [{ input: "/body/expectedAggregateRevision", read: "/data/aggregateRevision" }],
      fields: {
        "/body/price": "/data/items/[id={variantId}]/price",
        "/body/discountType": "/data/items/[id={variantId}]/discountType",
        "/body/discountPercentage": "/data/items/[id={variantId}]/discountPercentage",
        "/body/discountAmount": "/data/items/[id={variantId}]/discountAmount",
        "/body/weight": "/data/items/[id={variantId}]/weight",
        "/body/trackInventory": "/data/items/[id={variantId}]/trackInventory",
        "/body/fulfillmentKind": null,
      },
    },
  },
  // Price lists (MARKETS-DESIGN D5): a market's, a segment's or a sale's fixed prices.
  "dashboard.price_lists.choices": {},
  "dashboard.price_lists.create": { impact: "money" },
  "dashboard.price_lists.delete": { risk: "destructive", revision: "required" },
  "dashboard.price_lists.get": {},
  "dashboard.price_lists.list": {},
  "dashboard.price_lists.prices_list": {},
  "dashboard.price_lists.prices_set": { impact: "money", revision: "required", limits: { request: 262_144 } },
  "dashboard.price_lists.update": { impact: "money", revision: "required" },
  "dashboard.products.bulk_delete": {
    risk: "destructive",
    revision: "required",
  },
  "dashboard.products.bulk_restore": { revision: "required", moneyFields: { fields: {}, buyable: [{ input: "/body/products/*/id", any: true }] } },
  "dashboard.products.bulk_update": { revision: "required", moneyFields: { fields: {}, buyable: [{ input: "/body/isActive", equals: [true] }] } },
  // The agents' one product create: the product's id derives from the Idempotency-Key (a retry answers
  // the first product), media may be imported by sourceUrl, and collectionIds join in the same write.
  // Money when it goes on sale at once, or joins a collection a discount targets (what it holds is what
  // the discount prices).
  "dashboard.products.create": {
    openWorld: true,
    idempotency: "supported",
    moneyFields: {
      fields: {},
      buyable: [{ input: "/body/isActive", equals: [true] }],
      references: { collection: "/body/collectionIds" },
    },
    limits: { response: 16_384 },
  },
  "dashboard.products.duplicate": {},
  "dashboard.products.delete_permanently": {
    risk: "destructive",
    revision: "required",
  },
  "dashboard.products.get": {
    exposure: "excluded",
    reason: "Legacy oversized aggregate projection; use dashboard.products.get_section.",
  },
  "dashboard.products.bulk_edit_read": {},
  // Per-row outcomes under each product's revision; counts keyed by the required Idempotency-Key.
  // Per-row sections, prices, SKU weights and counted stock. Money per row: a
  // row that changes a price, a discount, the shipping profile, activation or
  // a SKU's weight waits for the owner; stock counts and other rows do not.
  // A repeated Idempotency-Key replays the first response (routes/admin/
  // idempotency.ts) after the confirmation gate has passed it.
  "dashboard.products.bulk_edit_save": {
    revision: "required",
    idempotency: "required",
    moneyFields: {
      read: "dashboard.products.bulk_edit_read",
      readQuery: { ids: "@/body/products/*/id" },
      preconditions: [{ input: "/body/products/*/expectedAggregateRevision", read: "/data/products/[id=@id]/aggregateRevision" }],
      fields: {
        "/body/products/*/base/price": "/data/products/[id=@id]/price",
        "/body/products/*/base/discountType": "/data/products/[id=@id]/discountType",
        "/body/products/*/base/discountPercentage": "/data/products/[id=@id]/discountPercentage",
        "/body/products/*/base/discountAmount": "/data/products/[id=@id]/discountAmount",
        "/body/products/*/base/shippingProfileId": "/data/products/[id=@id]/shippingProfileId",
        "/body/products/*/base/isActive": "/data/products/[id=@id]/isActive",
        "/body/products/*/skus/*/weightGrams": "/data/products/[id=@id]/skus/[id=@id]/weightGrams",
      },
    },
  },
  "dashboard.url_redirects.list": {},
  "dashboard.url_redirects.create": {},
  "dashboard.url_redirects.delete": { risk: "destructive" },
  "dashboard.products.get_by_ids": {},
  "dashboard.products.get_section": {},
  "dashboard.products.list": {
    exposure: "excluded",
    reason:
      "Legacy dashboard list may include oversized rich text and media projections; use dashboard.products.list_summaries.",
  },
  "dashboard.products.list_summaries": {},
  "dashboard.products.lookup_barcode": {},
  "dashboard.products.sku_options": {},
  // Publishing (MARKETS-DESIGN D6): not under the product's revision.
  "dashboard.products.publications_bulk": { moneyFields: { fields: {}, buyable: [{ input: "/body/action", equals: ["publish"] }] } },
  "dashboard.products.publications_set": { moneyFields: { fields: {}, buyable: [{ input: "/body/channelIds/*", any: true }] } },
  "dashboard.products.restore": { revision: "required", moneyFields: { read: "dashboard.products.get_section", readPath: { section: "=base" }, fields: {}, buyable: [{ read: "/data/product/isActive", equals: [true] }] } },
  "dashboard.products.stats": {},
  "dashboard.products.trash": {
    risk: "destructive",
    revision: "required",
  },
  "dashboard.products.update": {
    revision: "required",
    moneyFields: {
      read: "dashboard.products.get_section",
      readPath: { section: "=base" },
      preconditions: [{ input: "/body/expectedAggregateRevision", read: "/data/aggregateRevision" }],
      fields: {
        "/body/price": "/data/product/price",
        "/body/discountType": "/data/product/discountType",
        "/body/discountPercentage": "/data/product/discountPercentage",
        "/body/discountAmount": "/data/product/discountAmount",
        "/body/freeDelivery": "/data/product/freeDelivery",
        "/body/shippingProfileId": "/data/product/shippingProfileId",
        "/body/emiEligible": "/data/product/emiEligible",
        "/body/isActive": "/data/product/isActive",
        "/body/isGiftCard": null,
        "/body/fulfillmentKind": null,
        "/body/customizationSchema": null,
        "/body/optionMatrix": null,
        "/body/bundles": null,
        "/body/tiers": null,
      },
    },
  },
  "dashboard.products.update_section": {
    moneyFields: {
      read: "dashboard.products.get_section",
      readPath: { section: "=base" },
      preconditions: [{ input: "/body/expectedAggregateRevision", read: "/data/aggregateRevision" }],
      fields: {
        "/body/patch/price": "/data/product/price",
        "/body/patch/discountType": "/data/product/discountType",
        "/body/patch/discountPercentage": "/data/product/discountPercentage",
        "/body/patch/discountAmount": "/data/product/discountAmount",
        "/body/patch/freeDelivery": "/data/product/freeDelivery",
        "/body/patch/shippingProfileId": "/data/product/shippingProfileId",
        "/body/patch/emiEligible": "/data/product/emiEligible",
        "/body/patch/isActive": "/data/product/isActive",
        "/body/patch/isGiftCard": null,
        "/body/patch/fulfillmentKind": null,
        "/body/patch/customizationSchema": null,
        "/body/optionMatrix": null,
        "/body/bundles": null,
        "/body/tiers": null,
      },
    },
    revision: "required",
    limits: { request: 16_384, response: 16_384 },
  },
} satisfies Record<string, OperationRegistryEntry>;
