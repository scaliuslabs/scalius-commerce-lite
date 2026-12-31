/**
 * Generates cache dependency migrations (D1/Turso SQL and PostgreSQL
 * sidecars) from the dependency registry in
 * `@scalius/shared/cache-deps`: the `cache_clock` and `cache_dep` tables and
 * one trigger per registered table and rule. The checked-in files must equal
 * this output (`__tests__/cache-dep-triggers.test.ts`), so the triggers never
 * drift from the registry that read recording and tests use.
 *
 * `--write` writes additive 0101 only. Deployed 0100 is immutable; its
 * renderer remains here so byte-parity checks keep the baseline unchanged.
 *
 *   pnpm --filter @scalius/database exec tsx scripts/cache-dep-triggers.ts --write
 *
 * SQLite (D1, Turso): a trigger's guard is its WHEN clause and its body is one
 * `INSERT INTO cache_dep ... SELECT ... ON CONFLICT DO UPDATE` statement (no
 * CASE anywhere: remote D1 rejects trigger bodies that embed one). Each key
 * gets `cache_clock.seq + 1`, and one trigger on `cache_dep` raises the clock
 * to it. SQLite has one writer (Turso BEGIN CONCURRENT transactions that both
 * bump conflict on the clock row and retry), so seq order is commit order.
 *
 * PostgreSQL: every trigger is a deferred constraint trigger. At commit it
 * calls `cache_dep_bump`, which from 0151 appends to an insert-only change
 * log under one seq per transaction (`CACHE_DEP_POSTGRES_LOG_SQL`), so
 * bumping transactions commit in seq order without updating a shared row.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getTableConfig, type SQLiteTable } from "drizzle-orm/sqlite-core";

import * as schema from "../src/schema";
import { compileSqliteDdlForPostgres } from "./postgres-schema";
import {
  CACHE_DEP_TABLES,
  cacheDepRuleAdvancesTable,
  withOldImageCompanions,
  type CacheDepKeyTemplate,
  type CacheDepKind,
  type CacheDepRule,
  type CacheDepTableSpec,
} from "../../shared/src/cache-deps";

export const CACHE_DEP_MIGRATION = {
  version: 100,
  name: "0100_cache_dependencies",
} as const;

/** Additive projection coverage; deployed 0100 is immutable. */
export const CACHE_DEP_PROJECTION_MIGRATION = {
  version: 101,
  name: "0101_cache_ordering_dependencies",
} as const;
const PROJECTION_TABLES = new Set(["product_recommendations", "product_sales_stats", "orders", "order_items"]);

/**
 * Tables registered after 0101 whose triggers a later, hand-assembled
 * migration installs; that migration must contain each generated statement
 * verbatim (`__tests__/custom-fields-migration.test.ts`).
 */
export const CACHE_DEP_LATER_TABLES: Readonly<Record<string, string>> = {
  custom_field_definitions: "0104_custom_fields",
  custom_field_values: "0104_custom_fields",
  promotion_customer_segments: "0108_customer_marketing",
  plugin_installations: "0110_plugin_providers",
  plugin_registrations: "0110_plugin_providers",
  plugin_records: "0110_plugin_providers",
  markets: "0112_markets",
  market_countries: "0112_markets",
  market_presences: "0112_markets",
  delivery_zone_regions: "0114_shipping_zones",
  tax_regions: "0116_tax_regions",
  places: "0118_places",
  price_lists: "0120_price_lists",
  price_list_prices: "0120_price_lists",
  store_languages: "0121_translations",
  translations: "0121_translations",
  localized_slugs: "0121_translations",
  sales_channels: "0122_sales_channels",
  product_channel_publications: "0122_sales_channels",
  sales_channel_locations: "0122_sales_channels",
  // A channel's sellable stock reads the levels at its unlinked locations.
  inventory_levels: "0122_sales_channels",
  metaobject_definitions: "0126_plugin_seams",
  metaobject_entries: "0126_plugin_seams",
  object_types: "0155_v2_beta_contract",
  object_records: "0155_v2_beta_contract",
  url_redirects: "0181_url_redirects",
  shipping_profiles: "0185_shipping_profiles",
  shipping_profile_rates: "0185_shipping_profiles",
  variant_components: "0224_kits_and_page_offers",
  product_page_offers: "0224_kits_and_page_offers",
  // Whether a live gift card exists (`gc`): checkout configuration's giftCardsLive.
  gift_cards: "0228_gift_card_liveness",
  // Whether a code is used up (`promo`): checkout configuration's discountCodesLive.
  promotion_usage: "0311_used_up_codes",
};
/**
 * Triggers added after their table's migration, by trigger name: the table's
 * own migration stays byte for byte (it is deployed), so a rule registered
 * later installs its trigger in the migration named here.
 */
export const CACHE_DEP_LATER_TRIGGERS: Readonly<Record<string, string>> = {
  cdep_orders_upd: "0139_recommendation_order_products",
  cdep_orders_upd_old: "0139_recommendation_order_products",
  cdep_order_items_upd: "0139_recommendation_order_products",
  // The set of countries the active markets sell to (`mk:selling`).
  cdep_markets_selling_upd: "0115_selling_countries_dependency",
  cdep_markets_selling_del: "0115_selling_countries_dependency",
  // A currency a market starts or stops selling in: whether a live gift card can pay (`gc`).
  cdep_markets_card_currency_ins: "0244_card_currencies_dependency",
  cdep_markets_card_currency_del: "0244_card_currencies_dependency",
  cdep_markets_card_currency_upd: "0244_card_currencies_dependency",
  cdep_market_countries_selling_ins: "0115_selling_countries_dependency",
  cdep_market_countries_selling_del: "0115_selling_countries_dependency",
  cdep_market_countries_selling_upd: "0115_selling_countries_dependency",
  // Tax regions (0116) rebuild tax_rates (its triggers go with the old table)
  // and drop tax_settings.prices_include_tax (its update guard names it).
  cdep_tax_rates_ins: "0116_tax_regions",
  cdep_tax_rates_del: "0116_tax_regions",
  // A rate's hundredths of a basis point (0242) are a visible column of its row.
  cdep_tax_rates_upd: "0246_tax_rate_decimals",
  cdep_tax_settings_upd: "0116_tax_regions",
  // The place directory (0118) rebuilds delivery_zone_locations onto places.
  cdep_delivery_zone_locations_ins: "0118_places",
  cdep_delivery_zone_locations_del: "0118_places",
  cdep_delivery_zone_locations_upd: "0118_places",
  // A market's pricing columns (0120) advance its `pl:` key.
  cdep_markets_pricing: "0120_price_lists",
  cdep_markets_pricing_old: "0120_price_lists",
  // A presence's locale decides which translations it reads (`tr:locales`, 0121).
  cdep_market_presences_locales_ins: "0121_translations",
  cdep_market_presences_locales_del: "0121_translations",
  // The order of a market's languages (0277) is a visible column of its presences.
  cdep_market_presences_upd: "0282_market_language_order",
  cdep_market_presences_locales_upd: "0282_market_language_order",
  // Sales channels (0122) drop products.exclude_from_product_feed (the feed
  // channels' publications replace it): the triggers that name it are
  // reinstalled without it. A channel's sellable stock reads its linked
  // locations, so raw stock moves a SKU's keys once a location is unlinked.
  // Shipping profiles (0185) add products.shipping_profile_id, a visible column.
  cdep_products_upd: "0185_shipping_profiles",
  cdep_products_seo: "0122_sales_channels",
  cdep_product_variants_chstock: "0122_sales_channels",
  cdep_product_variants_chstock_old: "0122_sales_channels",
  // The price filter reads the product discount live (`lo:price`).
  cdep_products_price_order: "0122_sales_channels",
  cdep_products_price_order_old: "0122_sales_channels",
  // A market's currency (0123) is a visible column of its row.
  cdep_markets_upd: "0123_market_currencies",
  // How many days a method takes (0309) are visible columns of its row.
  cdep_shipping_methods_upd: "0309_delivery_days",
  // A redemption advances its promotion only when it exhausts it (or a removed one un-exhausts it),
  // its spend counted in the budget's currency (0237).
  cdep_promotion_redemptions_ins: "0237_promotion_budget_currency",
  cdep_promotion_redemptions_del: "0237_promotion_budget_currency",
  // The band guard reads the store's default low-stock level once per update.
  cdep_product_variants_band: "0169_fk_indexes_and_trigger_guards",
  cdep_product_variants_band_old: "0169_fk_indexes_and_trigger_guards",
  // A collection's handle (0170) is a visible column of its row.
  cdep_collections_upd: "0170_collection_slugs_and_theme_permission",
  // A SKU's warranty (0189) is a visible column of its row, and a policy
  // edit reaches the products whose SKUs name it.
  cdep_product_variants_upd: "0189_variant_warranty",
  cdep_warranty_policies_sku_upd: "0189_variant_warranty",
  cdep_warranty_policies_sku_upd_old: "0189_variant_warranty",
  // An option value's swatch (0196) is a visible column of its row.
  cdep_product_option_values_upd: "0196_option_value_swatches",
  // A filtered object read (a product's reviews) declares its type's own row
  // and the records led by its filter string, not every record (0203).
  cdep_object_types_ins: "0203_object_record_dependencies",
  cdep_object_types_del: "0203_object_record_dependencies",
  cdep_object_types_upd: "0288_app_totals",
  cdep_object_types_upd_old: "0203_object_record_dependencies",
  cdep_object_records_ins: "0203_object_record_dependencies",
  cdep_object_records_del: "0203_object_record_dependencies",
  cdep_object_records_upd: "0203_object_record_dependencies",
  cdep_object_records_upd_old: "0203_object_record_dependencies",
  // App reviews (0204) rebuild product_reviews (an import names no order
  // line): its triggers go with the old table and are reinstalled unchanged.
  cdep_product_reviews_ins: "0204_app_reviews",
  cdep_product_reviews_del: "0204_app_reviews",
  cdep_product_reviews_upd: "0204_app_reviews",
  cdep_product_reviews_upd_old: "0204_app_reviews",
  // A policy's lifetime (0215) is a visible column of its row: its update
  // triggers are reinstalled with it (an app's plan columns are noise).
  cdep_warranty_policies_upd: "0215_app_warranty_coverage",
  cdep_warranty_policies_sku_upd: "0215_app_warranty_coverage",
  // Search reads a description's or a page's search text (0219): its change
  // advances only search (`srch` for products and categories, `pg:*` for
  // pages); it and its revision are noise to every other rule.
  cdep_products_srch: "0219_search_plain_text_and_unicode_fold",
  cdep_categories_srch: "0219_search_plain_text_and_unicode_fold",
  cdep_pages_srch: "0219_search_plain_text_and_unicode_fold",
  // What a custom script is for (0246) is a visible column of its row.
  cdep_analytics_upd: "0279_script_consent_type",
  // The layout a page or post names (0310) is a visible column of its row; the one a category gives
  // its products reaches their pages alone (`cl:`).
  cdep_pages_upd: "0310_layouts",
  cdep_categories_product_layout: "0310_layouts",
  cdep_categories_product_layout_old: "0310_layouts",
  // What lies behind the thing on a photo (0315) and its focus point (0316) travel in its published address.
  cdep_media_upd: "0316_photo_focus",
};

/**
 * Rules added to a baseline table after deployed 0100 (not reinstalled ones):
 * 0100 never had them, so its render leaves them out; the migration named in
 * `CACHE_DEP_LATER_TRIGGERS` installs them.
 */
export const CACHE_DEP_ADDED_BASELINE_TRIGGERS: ReadonlySet<string> = new Set([
  "cdep_product_variants_chstock",
  "cdep_product_variants_chstock_old",
  "cdep_products_price_order",
  "cdep_products_price_order_old",
  "cdep_warranty_policies_sku_upd",
  "cdep_warranty_policies_sku_upd_old",
  "cdep_categories_product_layout",
  "cdep_categories_product_layout_old",
]);

/**
 * Baseline tables whose columns changed after deployed 0100, with the
 * columns 0100 saw: 0100 renders their triggers over these (it is immutable),
 * and the migration that changed the columns reinstalls the triggers that
 * name them (`CACHE_DEP_LATER_TRIGGERS`).
 */
/**
 * Update rules whose `changed` list deployed 0100 rendered with a column a
 * later migration dropped (`<table>:<rule name>`): 0100 renders this list,
 * every later render the registry's.
 */
export const CACHE_DEP_BASELINE_CHANGED: Readonly<Record<string, readonly string[]>> = {
  "products:seo": ["no_index", "exclude_from_sitemap", "exclude_from_product_feed"],
};

/**
 * Rule guards (`<table>:<rule name>`) deployed 0100 rendered before a later
 * migration narrowed them: 0100 renders this guard, every later render the
 * registry's, and the migration named in `CACHE_DEP_LATER_TRIGGERS`
 * reinstalls the trigger.
 */
/** A redemption row's promotion, when it has a redemption or spend limit: deployed 0100's whole guard on every redemption rule. */
const LIMITED_PROMOTION_OF_ROW =
  "SELECT 1 FROM promotions WHERE promotions.id = R.promotion_id AND (promotions.max_redemptions IS NOT NULL OR promotions.max_discount_spend_minor IS NOT NULL)";
/** Both read the table after the write, the spend in the budget's currency only. */
const PROMOTION_REDEMPTION_COUNT =
  "(SELECT count(*) FROM promotion_redemptions AS limit_rows WHERE limit_rows.promotion_id = R.promotion_id)";
const PROMOTION_REDEMPTION_SPEND =
  "(SELECT coalesce(sum(limit_rows.discount_amount_minor), 0) FROM promotion_redemptions AS limit_rows WHERE limit_rows.promotion_id = R.promotion_id AND limit_rows.currency_code = promotions.budget_currency_code)";

export const CACHE_DEP_BASELINE_WHERE: Readonly<Record<string, NonNullable<CacheDepRule["where"]>>> = {
  "promotion_redemptions:ins": { exists: LIMITED_PROMOTION_OF_ROW },
  "promotion_redemptions:del": { exists: LIMITED_PROMOTION_OF_ROW },
};

export const CACHE_DEP_BASELINE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  // 0241 adds what a custom script is for.
  analytics: [
    "id", "name", "type", "is_active", "use_partytown", "config", "location", "revision", "created_at", "updated_at",
    "deleted_at",
  ],
  // 0219 adds the search text of a category's description and a page's content, and their revisions.
  categories: [
    "id", "name", "slug", "description", "content", "image_url", "meta_title", "meta_description", "canonical_path",
    "no_index", "exclude_from_sitemap", "status", "revision", "parent_id", "depth", "path", "listing_template",
    "created_at", "updated_at", "deleted_at",
  ],
  pages: [
    "id", "content_type", "title", "slug", "content", "excerpt", "author", "tags", "meta_title", "meta_description",
    "canonical_path", "no_index", "exclude_from_sitemap", "is_published", "hide_header", "hide_footer", "hide_title",
    "featured_image", "published_at", "sort_order", "revision", "created_at", "updated_at", "deleted_at",
  ],
  collections: [
    "id", "name", "description", "content", "presentation", "config", "sort_order", "is_active", "version",
    "meta_title", "meta_description", "canonical_path", "no_index", "exclude_from_sitemap", "listing_template",
    "created_at", "updated_at", "deleted_at",
  ],
  // 0315 adds the photo's ground, 0316 its focus point.
  media: [
    "id", "filename", "kind", "object_key", "size", "mime_type", "alt_text", "caption", "width", "height", "variant_width",
    "duration_ms", "poster_media_id", "folder_id", "status", "version", "created_at", "updated_at", "trashed_at", "deleted_at",
  ],
  shipping_methods: [
    "id", "name", "fee_minor", "description", "is_active", "sort_order", "created_at", "updated_at",
    "deleted_at", "zone_id", "free_over_minor", "pickup_address", "pickup_hours", "kind",
  ],
  // 0189 adds the SKU's warranty. 0109's cost_minor is listed because the
  // noise list names it; as noise it changes no rendered guard.
  product_variants: [
    "id", "product_id", "option_combination_key", "image_id", "weight", "sku", "price_minor", "cost_minor", "stock",
    "reserved_stock", "preorder_stock", "is_default", "track_inventory", "version", "stock_version",
    "low_stock_threshold", "allow_preorder", "preorder_date", "preorder_message", "allow_backorder",
    "backorder_limit", "tax_class_id", "tax_classification_version", "discount_bps", "discount_type",
    "discount_amount_minor", "barcode", "barcode_type", "fulfillment_kind", "created_at", "updated_at", "deleted_at",
  ],
  // 0196 adds the value's swatch (colour and image from Files).
  product_option_values: [
    "id", "option_definition_id", "value", "normalized_value", "position", "created_at", "updated_at", "deleted_at",
  ],
  products: [
    "id", "name", "description", "price_minor", "category_id", "slug", "meta_title", "meta_description",
    "canonical_path", "no_index", "exclude_from_sitemap", "exclude_from_product_feed", "product_condition",
    "aggregate_revision", "created_at", "updated_at", "deleted_at", "is_active", "discount_bps", "discount_type",
    "discount_amount_minor", "free_delivery", "tax_class_id", "tax_classification_version", "is_gift_card",
    "customization_schema", "brand_id", "page_template", "emi_eligible", "warranty_policy_id",
  ],
  // 0215 adds the policy's lifetime. Its app plan columns are listed because
  // the noise list names them; as noise they change no rendered guard.
  warranty_policies: [
    "id", "name", "provider", "duration_value", "duration_unit", "replacement_days", "terms", "current_revision_id",
    "archived_at", "version", "created_at", "updated_at", "app_id", "app_key",
  ],
  tax_rates: [
    "id", "tax_class_id", "name", "rate_bps", "jurisdiction_type", "jurisdiction_id", "jurisdiction_label",
    "priority", "is_compound", "is_active", "version", "created_at", "updated_at", "deleted_at",
  ],
  tax_settings: [
    "id", "enabled", "prices_include_tax", "tax_shipping", "default_tax_class_id", "shipping_tax_class_id",
    "display_label", "version", "created_at", "updated_at",
  ],
};
/**
 * Column sets a table's triggers saw after 0100, between two later
 * migrations that reinstalled them: a schema compiled before the later one
 * still holds that text, and its PostgreSQL form names those columns.
 */
export const CACHE_DEP_SUPERSEDED_COLUMNS: Readonly<Record<string, ReadonlyArray<readonly string[]>>> = {
  // 0122 (without exclude_from_product_feed) until 0185 added shipping_profile_id.
  products: [CACHE_DEP_BASELINE_COLUMNS.products!.filter((column) => column !== "exclude_from_product_feed")],
};
const isBaselineTable = (table: string) => !PROJECTION_TABLES.has(table) && !(table in CACHE_DEP_LATER_TABLES);

export interface RetiredCacheDepTable {
  /** The registry table it followed, so deployed 0100 renders byte for byte. */
  readonly after: string;
  /** The migration that drops the table (and, on PostgreSQL, its trigger functions). */
  readonly droppedIn: string;
  /** Its columns as 0100 saw them (the table is gone from the schema). */
  readonly columns: readonly string[];
  readonly spec: CacheDepTableSpec;
}

const retiredObjectRules = (keys: readonly CacheDepKeyTemplate[]): CacheDepRule[] => withOldImageCompanions([
  { name: "ins", event: "insert", image: "new", keys },
  { name: "del", event: "delete", image: "old", keys },
  { name: "upd", event: "update", image: "new", changed: "visible", keys },
]);

/**
 * Tables deployed 0100 installed triggers for that the registry no longer
 * has. 0100 is immutable, so its renderer keeps each frozen spec at its old
 * registry position; the table's own migration drops it (SQLite drops its
 * triggers with it; the PostgreSQL sidecar also drops the trigger
 * functions, `retiredCacheDepFunctionDrops`).
 */
export const CACHE_DEP_RETIRED_TABLES: Readonly<Record<string, RetiredCacheDepTable>> = {
  metaobject_definitions: {
    after: "plugin_registrations",
    droppedIn: "0155_v2_beta_contract",
    columns: ["id", "namespace", "type", "name", "description", "fields", "display_field", "storefront_access", "revision", "created_at", "updated_at"],
    spec: {
      kinds: ["mo" as CacheDepKind],
      noise: ["revision", "created_at", "updated_at"],
      rules: retiredObjectRules([{ prefix: "mo:", columns: ["id"] }, { dep: "mo:*" }]),
    },
  },
  metaobject_entries: {
    after: "plugin_registrations",
    droppedIn: "0155_v2_beta_contract",
    columns: ["id", "definition_id", "handle", "status", "fields", "position", "revision", "created_at", "updated_at"],
    spec: {
      kinds: ["mo" as CacheDepKind],
      noise: ["revision", "created_at", "updated_at"],
      rules: retiredObjectRules([{ prefix: "mo:", columns: ["definition_id"] }]),
    },
  },
  plugin_records: {
    after: "plugin_registrations",
    droppedIn: "0155_v2_beta_contract",
    columns: ["plugin_id", "collection", "id", "data_json", "revision", "idx1", "idx2", "idx3", "idx4", "uq1", "uq2", "created_at", "updated_at"],
    spec: {
      kinds: ["plgs" as CacheDepKind],
      noise: ["revision", "created_at", "updated_at", "idx1", "idx2", "idx3", "idx4", "uq1", "uq2"],
      rules: retiredObjectRules([{ prefix: "plgs:", columns: ["plugin_id", "collection"] }]),
    },
  },
  // The place directory (`places`, 0118) replaces the Bangladesh-only table.
  delivery_locations: {
    after: "delivery_zone_regions",
    droppedIn: "0118_places",
    columns: [
      "id", "name", "type", "parent_id", "external_ids", "metadata", "is_active", "sort_order",
      "created_at", "updated_at", "deleted_at",
    ],
    spec: {
      kinds: ["loc" as CacheDepKind],
      noise: ["updated_at"],
      rules: [
        { name: "ins", event: "insert", image: "new", keys: [{ dep: "loc" }] },
        { name: "del", event: "delete", image: "old", keys: [{ dep: "loc" }] },
        { name: "upd", event: "update", image: "new", changed: "visible", keys: [{ dep: "loc" }] },
      ],
    },
  },
  // The homepage hero lives in the theme document's hero section now.
  hero_sliders: {
    after: "pages",
    droppedIn: "0106_theme_document_v6",
    columns: ["id", "type", "images", "is_active", "revision", "created_at", "updated_at", "deleted_at"],
    spec: {
      kinds: ["hero" as CacheDepKind],
      noise: ["revision", "updated_at"],
      rules: [
        { name: "ins", event: "insert", image: "new", keys: [{ dep: "hero" }] },
        { name: "del", event: "delete", image: "old", keys: [{ dep: "hero" }] },
        { name: "upd", event: "update", image: "new", changed: "visible", keys: [{ dep: "hero" }] },
      ],
    },
  },
};

/** The migration that drops the order triggers (`CACHE_DEP_DROPPED_RULES`). */
export const CACHE_DEP_ORDER_TRIGGERS_DROPPED_IN = "0192_lean_indexes_and_triggers";

export interface DroppedCacheDepRules {
  /** The registry table it followed, so the migrations that installed it render byte for byte. */
  readonly after: string;
  /** Deployed 0100 installed its triggers (not 0101 or a later one). */
  readonly inBaseline?: boolean;
  /** The migration that drops its triggers (and, on PostgreSQL, their functions). */
  readonly droppedIn: string;
  readonly spec: CacheDepTableSpec;
}

/**
 * Tables that stay in the schema but whose cache triggers a later migration
 * drops, because no request reads the keys they advanced (or shows what they
 * advanced them for). Deployed migrations installed them, so their renderers
 * keep each frozen spec at its old registry position; `droppedIn` drops the
 * triggers on both chains.
 */
export const CACHE_DEP_DROPPED_RULES: Readonly<Record<string, DroppedCacheDepRules>> = {
  // A code's uses: their counts (`promotion_usage`, 0311) say when one is used up.
  promotion_redemptions: {
    after: "promotion_effects",
    inBaseline: true,
    droppedIn: "0248_promotion_usage",
    spec: {
      kinds: ["promo"],
      noise: [],
      rules: withOldImageCompanions([
        { name: "ins", event: "insert", image: "new", keys: [{ prefix: "promo:", columns: ["promotion_id"] }],
          where: { exists: `${LIMITED_PROMOTION_OF_ROW} AND ((promotions.max_redemptions IS NOT NULL AND ${PROMOTION_REDEMPTION_COUNT} = promotions.max_redemptions) OR (promotions.max_discount_spend_minor IS NOT NULL AND ${PROMOTION_REDEMPTION_SPEND} >= promotions.max_discount_spend_minor AND ${PROMOTION_REDEMPTION_SPEND} - R.discount_amount_minor < promotions.max_discount_spend_minor))` } },
        { name: "upd", event: "update", image: "new", changed: "visible", keys: [{ prefix: "promo:", columns: ["promotion_id"] }],
          where: { exists: LIMITED_PROMOTION_OF_ROW } },
        { name: "del", event: "delete", image: "old", keys: [{ prefix: "promo:", columns: ["promotion_id"] }],
          where: { exists: `${LIMITED_PROMOTION_OF_ROW} AND ((promotions.max_redemptions IS NOT NULL AND ${PROMOTION_REDEMPTION_COUNT} + 1 = promotions.max_redemptions) OR (promotions.max_discount_spend_minor IS NOT NULL AND ${PROMOTION_REDEMPTION_SPEND} < promotions.max_discount_spend_minor AND ${PROMOTION_REDEMPTION_SPEND} + R.discount_amount_minor >= promotions.max_discount_spend_minor))` } },
      ]),
    },
  },
  // Private order signals: only the background recommendation refresh ranked
  // them, outside any request's dependency scope.
  orders: {
    after: "sales_channel_locations",
    droppedIn: CACHE_DEP_ORDER_TRIGGERS_DROPPED_IN,
    spec: {
      kinds: ["recommendation-signals" as CacheDepKind], noise: [],
      rules: withOldImageCompanions([
        { name: "ins", event: "insert", image: "new", keys: [{ dep: "recommendation-signals" }] },
        { name: "del", event: "delete", image: "old", keys: [{ dep: "recommendation-signals" }] },
        { name: "upd", event: "update", image: "new", keys: [{ dep: "recommendation-signals" }],
          changed: ["id", "status", "customer_phone", "customer_email", "created_at", "deleted_at"] },
      ].map((rule): CacheDepRule => ({
        ...rule,
        where: { exists: "SELECT 1 WHERE R.deleted_at IS NULL AND R.status IN ('pending', 'processing', 'confirmed', 'shipped', 'delivered', 'completed')" },
      }) as CacheDepRule)),
    },
  },
  order_items: {
    after: "sales_channel_locations",
    droppedIn: CACHE_DEP_ORDER_TRIGGERS_DROPPED_IN,
    spec: {
      kinds: ["recommendation-signals" as CacheDepKind], noise: [],
      rules: withOldImageCompanions([
        { name: "ins", event: "insert", image: "new", keys: [{ dep: "recommendation-signals" }] },
        { name: "del", event: "delete", image: "old", keys: [{ dep: "recommendation-signals" }] },
        { name: "upd", event: "update", image: "new", keys: [{ dep: "recommendation-signals" }], changed: ["product_id", "order_id", "created_at"] },
      ] as CacheDepRule[]),
    },
  },
};

const BREAKPOINT = "--> statement-breakpoint";

/** Trigger name prefix of every generated per-table trigger. */
export const CACHE_DEP_TRIGGER_PREFIX = "cdep_";
/**
 * The SQLite triggers on `cache_dep` itself: two raise the clock, unless a
 * batch holds it, and one leaves a key alone that already has the batch's
 * value (`CACHE_DEP_HELD_CLOCK_SQLITE`). PostgreSQL's bump function gives a
 * transaction one value.
 */
export const CACHE_DEP_CLOCK_TRIGGERS = ["cache_dep_clock_ins", "cache_dep_clock_upd", "cache_dep_same_seq"] as const;

const HEADER = `-- Dependency-validated cache, phase P0 (audit/rewrite-2026-09-23/CACHE-DESIGN.md
-- §6.2-6.4): a commit-ordered clock (cache_clock) and the clock value of each
-- dependency key's last buyer-visible change (cache_dep), kept by triggers in
-- the same transaction as every write, whatever wrote it. Nothing reads them
-- yet; the cache generation stays the freshness authority.
--
-- Generated by packages/database/scripts/cache-dep-triggers.ts from the
-- registry in packages/shared/src/cache-deps.ts (a test keeps this file equal
-- to that output). Every guard is in WHEN and every body is one statement.`;

const TABLES_SQLITE = [
  `CREATE TABLE \`cache_clock\` (
	\`id\` integer PRIMARY KEY NOT NULL,
	\`seq\` integer DEFAULT 0 NOT NULL,
	\`floor\` integer DEFAULT 0 NOT NULL,
	\`coarse\` integer DEFAULT 0 NOT NULL,
	CONSTRAINT "cache_clock_singleton" CHECK("cache_clock"."id" = 1),
	CONSTRAINT "cache_clock_coarse_flag" CHECK("cache_clock"."coarse" IN (0, 1))
)`,
  "INSERT INTO `cache_clock` (`id`, `seq`, `floor`, `coarse`) VALUES (1, 0, 0, 0)",
  `CREATE TABLE \`cache_dep\` (
	\`dep\` text PRIMARY KEY NOT NULL,
	\`seq\` integer NOT NULL
) WITHOUT ROWID`,
  "CREATE INDEX `cache_dep_seq_idx` ON `cache_dep` (`seq`)",
];

const CLOCK_TRIGGERS_SQLITE = [
  `CREATE TRIGGER \`cache_dep_clock_ins\` AFTER INSERT ON \`cache_dep\`
WHEN NEW.\`seq\` > COALESCE((SELECT \`seq\` FROM \`cache_clock\` WHERE \`id\` = 1), 0)
BEGIN
  INSERT INTO \`cache_clock\` (\`id\`, \`seq\`) VALUES (1, NEW.\`seq\`) ON CONFLICT (\`id\`) DO UPDATE SET \`seq\` = excluded.\`seq\`;
END`,
  `CREATE TRIGGER \`cache_dep_clock_upd\` AFTER UPDATE OF \`seq\` ON \`cache_dep\`
WHEN NEW.\`seq\` > COALESCE((SELECT \`seq\` FROM \`cache_clock\` WHERE \`id\` = 1), 0)
BEGIN
  INSERT INTO \`cache_clock\` (\`id\`, \`seq\`) VALUES (1, NEW.\`seq\`) ON CONFLICT (\`id\`) DO UPDATE SET \`seq\` = excluded.\`seq\`;
END`,
];

/** `CLOCK_TRIGGERS_SQLITE` as 0267_held_cache_clock replaces them, for a batch that holds the clock (`holdCacheClock`). */
export const CACHE_DEP_HELD_CLOCK_SQLITE: readonly string[] = [
  ...CLOCK_TRIGGERS_SQLITE.map((trigger) => trigger.replace(
    "\nBEGIN\n",
    "\n  AND COALESCE((SELECT `held` FROM `cache_clock` WHERE `id` = 1), 0) = 0\nBEGIN\n",
  )),
  `CREATE TRIGGER \`cache_dep_same_seq\` BEFORE UPDATE OF \`seq\` ON \`cache_dep\`
WHEN NEW.\`seq\` = OLD.\`seq\`
BEGIN
  SELECT RAISE(IGNORE);
END`,
];

/**
 * PostgreSQL: advance the clock (locking its row until commit) and give every
 * non-null key the new value; inside a coarse rebuild the keys become `store`.
 */
export const CACHE_DEP_POSTGRES_BUMP_FUNCTION = `CREATE OR REPLACE FUNCTION scalius_compat."cache_dep_bump"(dep_keys text[])
RETURNS void
LANGUAGE plpgsql
AS $cache_dep_bump$
DECLARE
  next_seq bigint;
  coarse_mode bigint;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM unnest(dep_keys) AS key_value WHERE key_value IS NOT NULL) THEN
    RETURN;
  END IF;
  INSERT INTO "cache_clock" ("id", "seq") VALUES (1, 1)
  ON CONFLICT ("id") DO UPDATE SET "seq" = "cache_clock"."seq" + 1
  RETURNING "seq", "coarse" INTO next_seq, coarse_mode;
  IF coarse_mode = 1 THEN
    dep_keys := ARRAY['store'];
  END IF;
  INSERT INTO "cache_dep" ("dep", "seq")
  SELECT DISTINCT key_value, next_seq FROM unnest(dep_keys) AS key_value WHERE key_value IS NOT NULL
  ON CONFLICT ("dep") DO UPDATE SET "seq" = excluded."seq";
END
$cache_dep_bump$`;

/**
 * PostgreSQL from 0151: the 0100 bump made every writer update the clock row
 * and each key's row, so concurrent checkouts failed on those
 * shared rows and retried. Now:
 *
 * - `cache_dep` is an insert-only change log, indexed on (`dep`, `seq`). A key
 *   may have several rows; readers take its largest seq.
 * - `cache_dep_next_seq()` gives a transaction one seq from a sequence and
 *   holds a transaction advisory lock until the transaction ends, so seqs
 *   commit in order: a reader that sees seq n sees every seq below it. The
 *   deferred triggers take it at commit, after every row lock the
 *   transaction needs, so it adds no deadlock and updates no shared row.
 * - The clock is the newest committed seq; `cache_clock` keeps `floor` and
 *   `coarse` (its `seq` is no longer written).
 * - `cache_dep_compact()` deletes rows a newer row of the same key
 *   supersedes, for the keys changed since its last run
 *   (`cache_dep_compacted` holds that seq); the API's every-minute drain
 *   calls it.
 */
export const CACHE_DEP_POSTGRES_LOG_SQL: readonly string[] = [
  // The 0100 bump created the clock row on first use; readers need it now.
  `INSERT INTO "cache_clock" ("id", "seq", "floor", "coarse") VALUES (1, 0, 0, 0) ON CONFLICT ("id") DO NOTHING`,
  `ALTER TABLE "cache_dep" DROP CONSTRAINT "cache_dep_pkey"`,
  `CREATE INDEX "cache_dep_dep_seq_idx" ON "cache_dep" ("dep", "seq")`,
  `CREATE SEQUENCE scalius_compat."cache_dep_seq" AS bigint MINVALUE 0 START WITH 0`,
  `SELECT setval('scalius_compat."cache_dep_seq"', GREATEST((SELECT "seq" FROM "cache_clock" WHERE "id" = 1), (SELECT max("seq") FROM "cache_dep"), 0))`,
  `CREATE SEQUENCE scalius_compat."cache_dep_compacted" AS bigint MINVALUE 0 START WITH 0`,
  `CREATE OR REPLACE FUNCTION scalius_compat."cache_dep_next_seq"()
RETURNS bigint
LANGUAGE plpgsql
AS $cache_dep_next_seq$
DECLARE
  next_seq bigint := nullif(current_setting('scalius.cache_dep_seq', true), '')::bigint;
BEGIN
  IF next_seq IS NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('scalius-cache-dep-clock', 0));
    next_seq := nextval('scalius_compat."cache_dep_seq"');
    PERFORM set_config('scalius.cache_dep_seq', next_seq::text, true);
  END IF;
  RETURN next_seq;
END
$cache_dep_next_seq$`,
  `CREATE OR REPLACE FUNCTION scalius_compat."cache_dep_bump"(dep_keys text[])
RETURNS void
LANGUAGE plpgsql
AS $cache_dep_bump$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM unnest(dep_keys) AS key_value WHERE key_value IS NOT NULL) THEN
    RETURN;
  END IF;
  IF (SELECT "coarse" FROM "cache_clock" WHERE "id" = 1) = 1 THEN
    dep_keys := ARRAY['store'];
  END IF;
  -- No uniqueness check: under SERIALIZABLE it would read the index pages
  -- other writers insert into. A key bumped twice in one transaction has two
  -- rows at one seq until compaction.
  INSERT INTO "cache_dep" ("dep", "seq")
  SELECT DISTINCT key_value, scalius_compat."cache_dep_next_seq"() FROM unnest(dep_keys) AS key_value WHERE key_value IS NOT NULL;
END
$cache_dep_bump$`,
  `CREATE OR REPLACE FUNCTION scalius_compat."cache_dep_compact"()
RETURNS bigint
LANGUAGE plpgsql
AS $cache_dep_compact$
DECLARE
  since bigint;
  through bigint;
  removed bigint;
BEGIN
  SELECT last_value INTO since FROM scalius_compat."cache_dep_compacted";
  SELECT max("seq") INTO through FROM "cache_dep";
  IF through IS NULL OR through <= since THEN
    RETURN 0;
  END IF;
  DELETE FROM "cache_dep" WHERE ctid IN (
    SELECT ranked.row_id FROM (
      SELECT d.ctid AS row_id, row_number() OVER (PARTITION BY d."dep" ORDER BY d."seq" DESC) AS position
      FROM "cache_dep" d
      WHERE d."dep" IN (SELECT "dep" FROM "cache_dep" WHERE "seq" > since AND "seq" <= through)
    ) AS ranked
    WHERE ranked.position > 1
  );
  GET DIAGNOSTICS removed = ROW_COUNT;
  PERFORM setval('scalius_compat."cache_dep_compacted"', through);
  RETURN removed;
END
$cache_dep_compact$`,
];

// ---------------------------------------------------------------------------
// Dialects
// ---------------------------------------------------------------------------

interface Dialect {
  id(name: string): string;
  /** A list of text expressions as a row source (may reference sibling FROM items). */
  list(expressions: readonly string[], alias: string): { from: string; value: string };
  distinct: string;
  /** The 1-based position of `needle` in `haystack` (0 when absent, NULL for NULL). */
  position(haystack: string, needle: string): string;
}

const sqlite: Dialect = {
  id: (name) => `\`${name}\``,
  list: (expressions, alias) => ({
    from: `json_each(json_array(${expressions.join(", ")})) AS ${alias}`,
    value: `${alias}.value`,
  }),
  distinct: "IS NOT",
  position: (haystack, needle) => `instr(${haystack}, ${needle})`,
};

const postgres: Dialect = {
  id: (name) => `"${name}"`,
  list: (expressions, alias) => ({
    from: `unnest(ARRAY[${expressions.join(", ")}]::text[]) AS ${alias}(value)`,
    value: `${alias}.value`,
  }),
  distinct: "IS DISTINCT FROM",
  position: (haystack, needle) => `strpos(${haystack}, ${needle})`,
};

const literal = (value: string | number) =>
  typeof value === "number" ? String(value) : `'${value.replaceAll("'", "''")}'`;

// ---------------------------------------------------------------------------
// Schema lookups
// ---------------------------------------------------------------------------

const tableColumns = new Map<string, string[]>();
for (const value of Object.values(schema)) {
  if (!value || typeof value !== "object") continue;
  try {
    const config = getTableConfig(value as SQLiteTable);
    if (config?.name) tableColumns.set(config.name, config.columns.map((column) => column.name));
  } catch {
    // Not a table (relations, enums, helpers).
  }
}

for (const [table, retired] of Object.entries(CACHE_DEP_RETIRED_TABLES)) {
  if (!tableColumns.has(table)) tableColumns.set(table, [...retired.columns]);
}

/** While rendering deployed 0100: the columns it saw (`CACHE_DEP_BASELINE_COLUMNS`). */
let renderingBaseline = false;
let renderingProjectionBaseline = false;
const PROJECTION_BASELINE_CHANGED: Readonly<Record<string, readonly string[]>> = {
  "orders:upd": ["id", "status", "customer_phone", "created_at", "deleted_at"],
  "orders:upd_old": ["id", "status", "customer_phone", "created_at", "deleted_at"],
  "order_items:upd": ["product_id", "order_id"],
};

let renderingColumns: Readonly<Record<string, readonly string[]>> | null = null;

function columnsOf(table: string): string[] {
  const frozen = renderingBaseline ? CACHE_DEP_BASELINE_COLUMNS[table] : renderingColumns?.[table];
  if (frozen) return [...frozen];
  const columns = tableColumns.get(table);
  if (!columns) throw new Error(`Cache dependency registry names unknown table ${table}.`);
  return columns;
}

function assertColumn(table: string, column: string): void {
  if (!columnsOf(table).includes(column)) {
    throw new Error(`Cache dependency registry names unknown column ${table}.${column}.`);
  }
}

function changedColumns(table: string, spec: CacheDepTableSpec, rule: CacheDepRule): string[] {
  if (rule.bandChanged) return [];
  if (rule.changed === undefined) return [];
  const columns = rule.changed === "visible"
    ? columnsOf(table).filter((column) => !spec.noise.includes(column))
    : renderingBaseline && CACHE_DEP_BASELINE_CHANGED[`${table}:${rule.name}`]
      ? [...CACHE_DEP_BASELINE_CHANGED[`${table}:${rule.name}`]!]
      : renderingProjectionBaseline && PROJECTION_BASELINE_CHANGED[`${table}:${rule.name}`]
        ? [...PROJECTION_BASELINE_CHANGED[`${table}:${rule.name}`]!]
      : [...rule.changed];
  // A frozen render (deployed 0100, a superseded column set) lists only the columns its table had then:
  // a later column in a rule's list (0219's search texts in the `srch` rules) comes with that rule's reinstall.
  const frozen = renderingBaseline ? CACHE_DEP_BASELINE_COLUMNS[table] : renderingColumns?.[table];
  const rendered = frozen && rule.changed !== "visible" ? columns.filter((column) => frozen.includes(column)) : columns;
  for (const column of rendered) assertColumn(table, column);
  return rendered;
}

/** Inputs of a SKU's buyer availability band (a change of anything else cannot move it). */
const BAND_INPUTS = ["stock", "reserved_stock", "track_inventory", "low_stock_threshold"] as const;

/** The store's default low-stock level (`inventory` settings document), or NULL. */
const STORE_LOW_STOCK_DEFAULT = {
  sqlite: "(SELECT CAST(json_extract(`value`, '$.defaultLowStockThreshold') AS INTEGER) FROM `settings` WHERE `category` = 'inventory' AND `key` = 'document' AND json_valid(`value`))",
  postgres: `(SELECT CAST(json_extract("value", '$.defaultLowStockThreshold') AS bigint) FROM "settings" WHERE "category" = 'inventory' AND "key" = 'document' AND json_valid("value"))`,
} as const;

/**
 * The SKU's buyer availability band as a number (out 0, low 1, in 2,
 * untracked 3), the twin of `resolveBuyerAvailabilityBand` with the SKU's own
 * level, else `storeDefault`.
 */
function bandSql(dialect: "sqlite" | "postgres", image: "OLD" | "NEW", storeDefault: string): string {
  const d = dialect === "sqlite" ? sqlite : postgres;
  const col = (name: string) => `${image}.${d.id(name)}`;
  const available = `(${col("stock")} - ${col("reserved_stock")})`;
  const threshold = `COALESCE(${col("low_stock_threshold")}, ${storeDefault})`;
  if (dialect === "sqlite") {
    return `((${col("track_inventory")} = 0) * 3 + (${col("track_inventory")} <> 0) * (${available} > 0) * (1 + (COALESCE(${threshold}, 0) <= 0 OR ${available} > ${threshold})))`;
  }
  return `(CASE WHEN ${col("track_inventory")} = 0 THEN 3 WHEN ${available} <= 0 THEN 0 WHEN COALESCE(${threshold}, 0) > 0 AND ${available} <= ${threshold} THEN 1 ELSE 2 END)`;
}

/**
 * Whether the update moved the SKU's band. The store default is read once,
 * in a FROM subquery both bands read (a subquery without FROM is never
 * flattened into its reader, so the settings row is parsed once per update,
 * not once per use). Deployed 0100 read it at every use (up to four times);
 * its render keeps that text, and 0169 reinstalls the trigger.
 */
function bandChangedSql(dialect: "sqlite" | "postgres"): string {
  const storeDefault = STORE_LOW_STOCK_DEFAULT[dialect];
  if (renderingBaseline) return `${bandSql(dialect, "OLD", storeDefault)} <> ${bandSql(dialect, "NEW", storeDefault)}`;
  const bands = `${bandSql(dialect, "OLD", "band_store.store_default")} <> ${bandSql(dialect, "NEW", "band_store.store_default")}`;
  return `(SELECT ${bands} FROM (SELECT ${storeDefault} AS store_default) AS band_store)`;
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

type ScopeTemplate = Extract<CacheDepKeyTemplate, { scopes: string }>;

function isScope(template: CacheDepKeyTemplate): template is ScopeTemplate {
  return "scopes" in template;
}

function keyExpression(table: string, template: CacheDepKeyTemplate, image: string, d: Dialect): string {
  if ("dep" in template) return literal(template.dep);
  if ("columns" in template) {
    for (const column of template.columns) assertColumn(table, column);
    return [literal(template.prefix), ...template.columns.map((column, index) =>
      `${index > 0 ? `':' || ` : ""}${image}.${d.id(column)}`), ...(template.suffix ? [literal(template.suffix)] : [])].join(" || ");
  }
  if ("indexLeads" in template) throw new Error("Index lead templates are rendered separately.");
  if ("lookup" in template) {
    const { lookup } = template;
    assertColumn(table, lookup.column);
    assertColumn(lookup.table, lookup.select);
    assertColumn(lookup.table, lookup.key);
    return `${literal(template.prefix)} || (SELECT ${d.id(lookup.select)} FROM ${d.id(lookup.table)} WHERE ${d.id(lookup.key)} = ${image}.${d.id(lookup.column)})`;
  }
  throw new Error("Scope templates are rendered separately.");
}

type IndexLeadTemplate = Extract<CacheDepKeyTemplate, { indexLeads: readonly string[] }>;

/**
 * One key per index slot: `prefix || R.<column> || ':' || <lead>`, `<lead>`
 * the slot's first tuple component when it is a string (index-encoding.ts:
 * tag `05` through the first `0001`, which only a string's terminator
 * holds), else NULL: `substr` from or for NULL when the slot is not led by
 * `05` or holds no `0001` (a string's encoding always ends with one).
 * No CASE (remote D1 refuses it in a trigger body).
 */
function indexLeadExpressions(table: string, template: IndexLeadTemplate, image: string, d: Dialect): string[] {
  assertColumn(table, template.column);
  return template.indexLeads.map((slot) => {
    assertColumn(table, slot);
    const value = `${image}.${d.id(slot)}`;
    const lead = `substr(${value}, nullif(${d.position(`substr(${value}, 1, 2)`, "'05'")}, 0), nullif(${d.position(value, "'0001'")}, 0) + 3)`;
    return `${literal(template.prefix)} || ${image}.${d.id(template.column)} || ':' || ${lead}`;
  });
}

/**
 * The public scopes of the rule's product, as rows of `scope`: `all`,
 * `brand:<id>`, `cat:<id>` straight from the product's category, and
 * `cat:<ancestor>` for every ancestor in `category_closure`. The direct term
 * does not depend on the closure, so a closure gap can hide an ancestor
 * subtree's change but never the change of the product's own category.
 */
function scopesSql(template: ScopeTemplate, table: string, image: string, d: Dialect): string {
  const id = d.id;
  if ("row" in template.from) {
    const list = d.list(["'all'", `'brand:' || ${image}.${id("brand_id")}`, `'cat:' || ${image}.${id("category_id")}`], "scope_list");
    return `SELECT ${list.value} AS scope FROM ${list.from}`
      + ` UNION ALL SELECT 'cat:' || ${id("ancestor_id")} FROM ${id("category_closure")} WHERE ${id("descendant_id")} = ${image}.${id("category_id")}`;
  }
  assertColumn(table, template.from.product);
  const product = `${image}.${id(template.from.product)}`;
  const state = `${id("product_buyer_state")} AS scope_state`;
  const publicState = `scope_state.${id("product_id")} = ${product} AND scope_state.${id("is_public")} = 1`;
  const list = d.list(["'all'", `'brand:' || scope_state.${id("brand_id")}`, `'cat:' || scope_state.${id("category_id")}`], "scope_list");
  return `SELECT ${list.value} AS scope FROM ${state}, ${list.from} WHERE ${publicState}`
    + ` UNION ALL SELECT 'cat:' || scope_closure.${id("ancestor_id")} FROM ${state} JOIN ${id("category_closure")} AS scope_closure ON scope_closure.${id("descendant_id")} = scope_state.${id("category_id")} WHERE ${publicState}`;
}

/** Every key of the rule as rows of `dep` (NULL keys included; the caller drops them). */
function keysSql(table: string, rule: CacheDepRule, d: Dialect): string {
  const image = rule.image === "new" ? "NEW" : "OLD";
  const plain = rule.keys.filter((template) => !isScope(template) && !("rows" in template))
    .flatMap((template) => "indexLeads" in template ? indexLeadExpressions(table, template, image, d) : [keyExpression(table, template, image, d)]);
  // A search-only rule advances no `t:<table>` (CacheDepRule.table); a frozen render keeps the text it deployed with.
  if (cacheDepRuleAdvancesTable(rule) || renderingBaseline || renderingColumns?.[table] !== undefined) plain.push(literal(`t:${table}`));
  const scoped = rule.keys.filter(isScope);
  const keyList = d.list(plain, "key_list");
  const parts = [`SELECT ${keyList.value} AS dep FROM ${keyList.from}`];
  rule.keys.forEach((template, index) => {
    if (!("rows" in template)) return;
    for (const match of template.rows.matchAll(/\bR\.([A-Za-z_][A-Za-z0-9_]*)/g)) assertColumn(table, match[1]!);
    const alias = `key_ref_${index}`;
    parts.push(`SELECT ${literal(template.prefix)} || ${alias}.ref FROM (${template.rows.replace(/\bR\./g, `${image}.`)}) AS ${alias}`);
  });
  if (scoped.length > 0) {
    const from = JSON.stringify(scoped[0]!.from);
    if (scoped.some((template) => JSON.stringify(template.from) !== from)) {
      throw new Error(`${table}.${rule.name}: every scope key of a rule must read the same product.`);
    }
    const facets = scoped.map((template) => literal(template.scopes));
    const facetList = d.list(facets, "facet_list");
    parts.push(`SELECT ${facetList.value} || ':' || scope_rows.scope FROM (${scopesSql(scoped[0]!, table, image, d)}) AS scope_rows, ${facetList.from}`);
  }
  return parts.join(" UNION ");
}

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

interface Guards {
  /** Plain column guards (no subquery): SQLite WHEN, PostgreSQL trigger WHEN. */
  simple: string[];
  /** Guards with a subquery: SQLite WHEN, PostgreSQL function body. */
  subquery: string[];
}

function guards(table: string, spec: CacheDepTableSpec, rule: CacheDepRule, dialect: "sqlite" | "postgres"): Guards {
  const d = dialect === "sqlite" ? sqlite : postgres;
  const image = rule.image === "new" ? "NEW" : "OLD";
  const simple: string[] = [];
  const subquery: string[] = [];
  const changed = changedColumns(table, spec, rule);
  // A companion whose key columns are all among the changed ones needs only
  // the narrower key-column test.
  const implied = rule.keyColumnsChanged !== undefined && rule.keyColumnsChanged.every((column) => changed.includes(column));
  if (rule.event === "update" && changed.length > 0 && !implied) {
    simple.push(`(${changed.map((column) => `OLD.${d.id(column)} ${d.distinct} NEW.${d.id(column)}`).join(" OR ")})`);
  }
  if (rule.keyColumnsChanged !== undefined) {
    // An old-image companion fires only when the old image derives other keys.
    if (rule.event !== "update" || rule.image !== "old" || rule.keyColumnsChanged.length === 0) {
      throw new Error(`${table}.${rule.name}: a companion is an old-image update rule with key columns.`);
    }
    for (const column of rule.keyColumnsChanged) assertColumn(table, column);
    simple.push(`(${rule.keyColumnsChanged.map((column) => `OLD.${d.id(column)} ${d.distinct} NEW.${d.id(column)}`).join(" OR ")})`);
  }
  if (rule.bandChanged) {
    if (rule.event !== "update") throw new Error(`${table}.${rule.name}: a band rule is an update rule.`);
    for (const column of BAND_INPUTS) assertColumn(table, column);
    simple.push(`(${BAND_INPUTS.map((column) => `OLD.${d.id(column)} ${d.distinct} NEW.${d.id(column)}`).join(" OR ")})`);
    subquery.push(bandChangedSql(dialect));
  }
  const where = (renderingBaseline ? CACHE_DEP_BASELINE_WHERE[`${table}:${rule.name}`] : undefined) ?? rule.where;
  for (const [column, value] of Object.entries(where?.equals ?? {})) {
    assertColumn(table, column);
    simple.push(`${image}.${d.id(column)} = ${literal(value)}`);
  }
  if (where?.exists) subquery.push(`EXISTS (${where.exists.replace(/\bR\./g, `${image}.`)})`);
  if (rule.event === "update" && changed.length === 0 && !rule.bandChanged) {
    throw new Error(`${table}.${rule.name}: an update rule needs changed columns or a band test.`);
  }
  return { simple, subquery };
}

// ---------------------------------------------------------------------------
// Triggers
// ---------------------------------------------------------------------------

export interface GeneratedCacheDepTrigger {
  name: string;
  table: string;
  event: "insert" | "update" | "delete";
  sqlite: string;
  postgres: string;
}

function triggerName(table: string, rule: CacheDepRule): string {
  return `${CACHE_DEP_TRIGGER_PREFIX}${table}_${rule.name}`;
}

function sqliteTrigger(table: string, spec: CacheDepTableSpec, rule: CacheDepRule): string {
  const d = sqlite;
  const { simple, subquery } = guards(table, spec, rule, "sqlite");
  const when = [...simple, ...subquery];
  // COALESCE: a store whose clock row is missing (a partial data import)
  // still accepts writes; the clock trigger recreates the row.
  const clock = (column: string) => `COALESCE((SELECT ${d.id(column)} FROM ${d.id("cache_clock")} WHERE ${d.id("id")} = 1), 0)`;
  return [
    `CREATE TRIGGER ${d.id(triggerName(table, rule))} AFTER ${rule.event.toUpperCase()} ON ${d.id(table)}`,
    ...(when.length > 0 ? [`WHEN ${when.join("\n  AND ")}`] : []),
    "BEGIN",
    `  INSERT INTO ${d.id("cache_dep")} (${d.id("dep")}, ${d.id("seq")})`,
    `  SELECT key_rows.dep, ${clock("seq")} + 1 FROM (${keysSql(table, rule, d)}) AS key_rows`,
    `  WHERE key_rows.dep IS NOT NULL AND ${clock("coarse")} = 0`,
    `  UNION ALL SELECT 'store', ${clock("seq")} + 1 WHERE ${clock("coarse")} = 1`,
    `  ON CONFLICT (${d.id("dep")}) DO UPDATE SET ${d.id("seq")} = excluded.${d.id("seq")};`,
    "END",
  ].join("\n");
}

function postgresTrigger(table: string, spec: CacheDepTableSpec, rule: CacheDepRule): string {
  const d = postgres;
  const name = triggerName(table, rule);
  const { simple, subquery } = guards(table, spec, rule, "postgres");
  const guard = subquery.length > 0
    ? `  IF NOT coalesce((${subquery.join(" AND ")}), false) THEN\n    RETURN NULL;\n  END IF;\n`
    : "";
  return [
    `CREATE OR REPLACE FUNCTION scalius_compat.${d.id(`${name}_fn`)}()`,
    "RETURNS trigger",
    "LANGUAGE plpgsql",
    "AS $trigger_function$",
    "BEGIN",
    `${guard}  PERFORM scalius_compat."cache_dep_bump"(ARRAY(${keysSql(table, rule, d)}));`,
    "  RETURN NULL;",
    "END",
    "$trigger_function$;",
    `CREATE CONSTRAINT TRIGGER ${d.id(name)}`,
    `AFTER ${rule.event.toUpperCase()} ON ${d.id(table)}`,
    "DEFERRABLE INITIALLY DEFERRED",
    "FOR EACH ROW",
    ...(simple.length > 0 ? [`WHEN (${simple.join(" AND ")})`] : []),
    `EXECUTE FUNCTION scalius_compat.${d.id(`${name}_fn`)}()`,
  ].join("\n");
}

/**
 * The registry's tables in order; with `withRetired`, each retired table at
 * its old position; with `withDropped`, each table whose triggers a later
 * migration dropped (`CACHE_DEP_DROPPED_RULES`) at its old position.
 */
function registryTables(withRetired: boolean, withDropped: boolean): Array<[string, CacheDepTableSpec]> {
  const tables: Array<[string, CacheDepTableSpec]> = [];
  for (const [table, spec] of Object.entries(CACHE_DEP_TABLES) as Array<[string, CacheDepTableSpec]>) {
    tables.push([table, spec]);
    if (withRetired) {
      for (const [retired, frozen] of Object.entries(CACHE_DEP_RETIRED_TABLES)) {
        if (frozen.after === table) tables.push([retired, frozen.spec]);
      }
    }
    for (const [dropped, frozen] of Object.entries(CACHE_DEP_DROPPED_RULES)) {
      if (frozen.after === table && (withDropped || (withRetired && frozen.inBaseline))) tables.push([dropped, frozen.spec]);
    }
  }
  return tables;
}

/**
 * Every per-table trigger the schema holds now, in registry order. With
 * `withRetired`, deployed 0100's retired tables too; with `withDropped`, the
 * triggers a later migration dropped (for rendering the migrations that
 * installed them).
 */
export function generateCacheDepTriggers(options: { withRetired?: boolean; withDropped?: boolean } = {}): GeneratedCacheDepTrigger[] {
  const triggers: GeneratedCacheDepTrigger[] = [];
  const names = new Set<string>();
  for (const [table, spec] of registryTables(options.withRetired === true, options.withDropped === true)) {
    const present = columnsOf(table);
    const frozen = renderingBaseline || renderingColumns?.[table] !== undefined;
    // A frozen render's table predates a noise column added later (0219's search texts): it simply is not there.
    for (const column of spec.noise) if (!frozen || present.includes(column)) assertColumn(table, column);
    for (const rule of spec.rules) {
      const name = triggerName(table, rule);
      // A frozen render predates a rule that reads only later columns (0219's page search text): its migration installs it.
      if (frozen && Array.isArray(rule.changed) && rule.changed.every((column) => !present.includes(column))) continue;
      if (names.has(name)) throw new Error(`Duplicate cache dependency trigger ${name}.`);
      names.add(name);
      if ((rule.event === "insert" && rule.image !== "new") || (rule.event === "delete" && rule.image !== "old")) {
        throw new Error(`${name}: insert rules read the new row and delete rules the old one.`);
      }
      triggers.push({
        name,
        table,
        event: rule.event,
        sqlite: sqliteTrigger(table, spec, rule),
        postgres: postgresTrigger(table, spec, rule),
      });
    }
  }
  return triggers;
}

/** Every trigger a migration of the chain installed, dropped ones included. */
const generated = generateCacheDepTriggers({ withDropped: true });
const generatedWithRetired = generateCacheDepTriggers({ withRetired: true, withDropped: true });
/** Deployed 0101 omits the signal inputs repaired additively in 0139. */
const generatedProjectionBaseline = (() => {
  renderingProjectionBaseline = true;
  try { return generateCacheDepTriggers({ withDropped: true }); }
  finally { renderingProjectionBaseline = false; }
})();
/** Deployed 0100's triggers: with its retired tables and the columns it saw. */
const generatedBaseline = (() => {
  renderingBaseline = true;
  try {
    return generateCacheDepTriggers({ withRetired: true });
  } finally {
    renderingBaseline = false;
  }
})();
const postgresByName = new Map(generatedWithRetired.map((trigger) => [trigger.name, trigger.postgres]));
const sqliteByName = new Map(generatedWithRetired.map((trigger) => [trigger.name, trigger.sqlite.trim()]));
const baselineWhereTriggers = new Set(Object.keys(CACHE_DEP_BASELINE_WHERE)
  .map((key) => `${CACHE_DEP_TRIGGER_PREFIX}${key.replace(":", "_")}`));
/** Band rules, whose 0100 text read the store default at every use (`bandChangedSql`). */
const bandTriggers = new Set(registryTables(false, false).flatMap(([table, spec]) =>
  spec.rules.filter((rule) => rule.bandChanged).map((rule) => triggerName(table, rule))));
const baselineByName = new Map([
  ...generatedBaseline.filter((trigger) => trigger.table in CACHE_DEP_BASELINE_COLUMNS
    || baselineWhereTriggers.has(trigger.name) || bandTriggers.has(trigger.name)),
  ...generatedProjectionBaseline.filter((trigger) => PROJECTION_TABLES.has(trigger.table)),
].map((trigger) => [trigger.name, trigger]));
/** The triggers of each superseded column set (`CACHE_DEP_SUPERSEDED_COLUMNS`), by name. */
const supersededByName = new Map<string, GeneratedCacheDepTrigger[]>();
for (const [table, columnSets] of Object.entries(CACHE_DEP_SUPERSEDED_COLUMNS)) {
  for (const columns of columnSets) {
    renderingColumns = { [table]: columns };
    try {
      for (const trigger of generateCacheDepTriggers().filter((entry) => entry.table === table)) {
        supersededByName.set(trigger.name, [...(supersededByName.get(trigger.name) ?? []), trigger]);
      }
    } finally {
      renderingColumns = null;
    }
  }
}

/**
 * The trigger names a later migration removes: a retired table's (its SQLite
 * triggers go with the table) and a dropped rule set's (`CACHE_DEP_DROPPED_RULES`).
 */
export function retiredCacheDepTriggerNames(migration?: string): string[] {
  const droppedIn = (table: string) => CACHE_DEP_RETIRED_TABLES[table]?.droppedIn ?? CACHE_DEP_DROPPED_RULES[table]?.droppedIn;
  return generatedWithRetired
    .filter((trigger) => droppedIn(trigger.table) !== undefined
      && (migration === undefined || droppedIn(trigger.table) === migration))
    .map((trigger) => trigger.name);
}

/** SQLite statements dropping the triggers of the dropped rule sets `migration` names (the tables stay). */
export function droppedCacheDepTriggerDrops(migration: string): { sqlite: string[]; postgres: string[] } {
  const triggers = generatedWithRetired.filter((trigger) => CACHE_DEP_DROPPED_RULES[trigger.table]?.droppedIn === migration);
  return {
    sqlite: triggers.map((trigger) => `DROP TRIGGER IF EXISTS \`${trigger.name}\`;`),
    postgres: triggers.map((trigger) => `DROP TRIGGER IF EXISTS ${postgres.id(trigger.name)} ON ${postgres.id(trigger.table)};`),
  };
}

/** PostgreSQL statements dropping the trigger functions of the tables `migration` drops. */
export function retiredCacheDepFunctionDrops(migration: string): string[] {
  return retiredCacheDepTriggerNames(migration)
    .map((name) => `DROP FUNCTION IF EXISTS scalius_compat.${postgres.id(`${name}_fn`)}()`);
}

/**
 * The PostgreSQL form of a generated SQLite trigger, for the canonical
 * PostgreSQL schema compiler: a string for a per-table trigger, `null` for
 * the SQLite-only clock triggers, `undefined` for any other trigger.
 */
/**
 * Each cache trigger as a migration installed it: its SQLite text and the
 * PostgreSQL statement of the same migration's sidecar, by name. A schema
 * compiled before a later migration that changed the trigger's rule (its
 * keys or visible columns, not only its table's columns) still holds the
 * earlier text, and its PostgreSQL form is the one that migration shipped.
 */
let installedByName: Map<string, Array<{ sqlite: string; postgres: string }>> | null = null;
function migrationInstalledTriggers(): Map<string, Array<{ sqlite: string; postgres: string }>> {
  if (installedByName) return installedByName;
  installedByName = new Map();
  const directory = fileURLToPath(new URL("../migrations/", import.meta.url));
  const chunks = (file: string) => readFileSync(file, "utf8").split(BREAKPOINT);
  for (const file of readdirSync(directory).filter((entry) => /^\d{4}_.+\.sql$/.test(entry)).sort()) {
    const sidecar = `${directory}postgres/${file}`;
    if (!existsSync(sidecar)) continue;
    const postgresByTrigger = new Map(chunks(sidecar).flatMap((chunk) => {
      const match = /CREATE CONSTRAINT TRIGGER "(cdep_[a-z0-9_]+)"/.exec(chunk);
      return match ? [[match[1]!, chunk.trim().replace(/;$/, "")] as const] : [];
    }));
    for (const chunk of chunks(`${directory}${file}`)) {
      const start = chunk.search(/CREATE TRIGGER `cdep_[a-z0-9_]+`/);
      if (start < 0) continue;
      const sqlite = chunk.slice(start).trim().replace(/;$/, "");
      const name = /CREATE TRIGGER `(cdep_[a-z0-9_]+)`/.exec(sqlite)![1]!;
      const postgres = postgresByTrigger.get(name);
      if (postgres) installedByName.set(name, [...(installedByName.get(name) ?? []), { sqlite, postgres }]);
    }
  }
  return installedByName;
}

export function cacheDepPostgresTrigger(name: string, installedSqlite?: string): string | null | undefined {
  if ((CACHE_DEP_CLOCK_TRIGGERS as readonly string[]).includes(name)) return null;
  // A schema compiled before the migration that changed a baseline table's
  // columns still holds 0100's trigger: its PostgreSQL form names those columns.
  const baseline = baselineByName.get(name);
  if (baseline && installedSqlite !== undefined && installedSqlite.trim() === baseline.sqlite) return `${baseline.postgres};`;
  // Likewise a schema compiled between two later migrations that reinstalled it.
  const superseded = installedSqlite === undefined
    ? undefined
    : supersededByName.get(name)?.find((trigger) => installedSqlite.trim() === trigger.sqlite);
  if (superseded) return `${superseded.postgres};`;
  // An earlier rule of a trigger a later migration reinstalled: that migration's own PostgreSQL form.
  const current = sqliteByName.get(name);
  if (installedSqlite !== undefined && current !== undefined && installedSqlite.trim() !== current) {
    const installed = migrationInstalledTriggers().get(name)?.find((trigger) => installedSqlite.trim() === trigger.sqlite);
    if (installed) return `${installed.postgres};`;
  }
  const postgresSql = postgresByName.get(name);
  return postgresSql === undefined ? undefined : `${postgresSql};`;
}

// ---------------------------------------------------------------------------
// Migration files
// ---------------------------------------------------------------------------

function sourceSha256(statements: readonly string[]): string {
  return createHash("sha256").update(`${statements.join(`\n${BREAKPOINT}\n`)}\n`).digest("hex");
}

/** Both migration files, byte for byte. */
export function renderCacheDepMigration(): { sqlite: string; postgres: string } {
  const baseline = generatedBaseline.filter((trigger) =>
    isBaselineTable(trigger.table) && !CACHE_DEP_ADDED_BASELINE_TRIGGERS.has(trigger.name));
  const sqliteBody = [...TABLES_SQLITE, ...CLOCK_TRIGGERS_SQLITE, ...baseline.map((trigger) => trigger.sqlite)];
  const sqliteStatements = sqliteBody.map((statement, index) => `${index === 0 ? `${HEADER}\n` : ""}${statement};`);
  const sha = sourceSha256(sqliteStatements);
  const { version, name } = CACHE_DEP_MIGRATION;
  const sqliteFile = [
    ...sqliteStatements,
    `INSERT INTO \`scalius_schema_migrations\` (\`version\`, \`name\`, \`source_sha256\`) VALUES (${version}, '${name}', '${sha}');`,
  ].join(`\n${BREAKPOINT}\n`) + "\n";
  const postgresBody = [
    ...TABLES_SQLITE.map((statement) => compileSqliteDdlForPostgres(statement)),
    CACHE_DEP_POSTGRES_BUMP_FUNCTION,
    ...baseline.map((trigger) => trigger.postgres),
  ];
  const postgresFile = [
    ...postgresBody.map((statement, index) => `${index === 0 ? `${HEADER}\n` : ""}${statement};`),
    `INSERT INTO "scalius_schema_migrations" ("version", "name", "source_sha256") VALUES (${version}, '${name}', '${sha}');`,
  ].join(`\n${BREAKPOINT}\n`) + "\n";
  return { sqlite: sqliteFile, postgres: postgresFile };
}

export const CACHE_DEP_MIGRATION_PATHS = {
  sqlite: fileURLToPath(new URL(`../migrations/${CACHE_DEP_MIGRATION.name}.sql`, import.meta.url)),
  postgres: fileURLToPath(new URL(`../migrations/postgres/${CACHE_DEP_MIGRATION.name}.sql`, import.meta.url)),
};

/** Only new rules: existing tables, clock and 0100 trigger text stay intact. */
export function renderCacheDepProjectionMigration(): { sqlite: string; postgres: string } {
  const additions = generatedProjectionBaseline.filter((trigger) => PROJECTION_TABLES.has(trigger.table));
  const header = "-- Keyed recommendation/sales projections and private live-ranking signals.\n-- Generated by packages/database/scripts/cache-dep-triggers.ts; additive to deployed 0100.";
  const statements = additions.map((trigger, index) => `${index === 0 ? `${header}\n` : ""}${trigger.sqlite};`);
  const sha = sourceSha256(statements);
  const { version, name } = CACHE_DEP_PROJECTION_MIGRATION;
  return {
    sqlite: [...statements, `INSERT INTO \`scalius_schema_migrations\` (\`version\`, \`name\`, \`source_sha256\`) VALUES (${version}, '${name}', '${sha}');`].join(`\n${BREAKPOINT}\n`) + "\n",
    postgres: [...additions.map((trigger, index) => `${index === 0 ? `${header}\n` : ""}${trigger.postgres};`),
      `INSERT INTO "scalius_schema_migrations" ("version", "name", "source_sha256") VALUES (${version}, '${name}', '${sha}');`].join(`\n${BREAKPOINT}\n`) + "\n",
  };
}
/** The generated triggers a later migration (by name) installs, in registry order. */
export function cacheDepTriggersForMigration(name: string): GeneratedCacheDepTrigger[] {
  return generated.filter((trigger) =>
    (CACHE_DEP_LATER_TRIGGERS[trigger.name] ?? CACHE_DEP_LATER_TABLES[trigger.table]) === name);
}

export const CACHE_DEP_PROJECTION_MIGRATION_PATHS = {
  sqlite: fileURLToPath(new URL(`../migrations/${CACHE_DEP_PROJECTION_MIGRATION.name}.sql`, import.meta.url)),
  postgres: fileURLToPath(new URL(`../migrations/postgres/${CACHE_DEP_PROJECTION_MIGRATION.name}.sql`, import.meta.url)),
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  if (!process.argv.includes("--write")) {
    console.error("Usage: tsx scripts/cache-dep-triggers.ts --write");
    process.exit(1);
  }
  const rendered = renderCacheDepProjectionMigration();
  writeFileSync(CACHE_DEP_PROJECTION_MIGRATION_PATHS.sqlite, rendered.sqlite);
  writeFileSync(CACHE_DEP_PROJECTION_MIGRATION_PATHS.postgres, rendered.postgres);
  console.log(`Wrote ${CACHE_DEP_PROJECTION_MIGRATION.name} (D1/Turso and PostgreSQL).`);
}
