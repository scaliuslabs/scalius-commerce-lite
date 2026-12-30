// What a trigger decides on, PostgreSQL holds first.
//
// The triggers are written once, for SQLite, where one write runs at a time:
// a guard may simply ask, and a count may simply be made again. PostgreSQL runs
// writes beside each other and shows a trigger what was committed. Two orders of
// one buyer would each count the orders without the other's, and a category could
// go under another that goes under it. So these triggers first write the row both
// sides meet on, unchanged: the later one waits for it, or its batch runs again,
// and every statement of the trigger after that one sees what the first left.
//
// Only the compiled PostgreSQL function carries the line (`compileSqliteTriggerForPostgres`);
// D1 and Turso keep the trigger as the migration wrote it. A change here needs
// the function again in a migration of `migrations/postgres` (`pnpm regen` compares).
//
// A batch that decides something holds its own rows (`holdRows`, batch-helper.ts);
// this file is for what no batch knows: triggers that fire under many writers.

/** The migration that gave the triggers their holds. */
export const POSTGRES_TRIGGER_HOLDS_MIGRATION = "0302_triggers_hold_first";

export interface TriggerHold {
  /** Nothing to do for this row at all, from its own columns: the trigger ends before it holds anything. */
  unless?: string;
  /** Hold only when this is true, from the row's own columns. */
  when?: string;
  /** The write that changes nothing, or a lock that many may have at once (`placeOpen`). */
  hold: string;
}

/** A row that stands for a rule over many rows. It lives beside the checkout's fences, and no checkout reads it (`holdNamed`). */
export const postgresNamedHoldSql = (name: string) => `INSERT INTO checkout_fences (scope, revision) VALUES ('hold:${name}', 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision`;
/** One of 256 rows an address falls to, in every language and of every kind of page: two that are alike meet there, and strangers seldom. */
const address = `INSERT INTO checkout_fences (scope, revision) VALUES ('hold:address:' || substr(md5(NEW.slug), 1, 2), 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision`;
const row = (table: string, key: string, column = "updated_at") => `UPDATE ${table} SET ${column} = ${column} WHERE ${key}`;
/** Units arrive at a place beside each other, and never while it is archived: only the archive writes the place, and waits for them. */
const placeOpen = (place: string) => `PERFORM 1 FROM inventory_locations WHERE ${place} FOR SHARE`;
/**
 * The row the seal of report days waits at (`holdNamed(db, "days")`): many change an order of a finished day beside each
 * other, and none while its days are sealed. Made when it is missing, so the very first seal is waited for as well.
 */
const daysOpen = `INSERT INTO checkout_fences (scope, revision) VALUES ('hold:days', 1) ON CONFLICT (scope) DO NOTHING;
    PERFORM 1 FROM checkout_fences WHERE scope = 'hold:days' FOR SHARE`;
/** Of a day that a seal may take now, or within the minute that this write may still last: today's orders never meet it. */
const ofAFinishedDay = (at: string) => `${at} < (unixepoch() + 60) / 86400 * 86400`;
const each = (names: readonly string[], hold: TriggerHold) => names.map((name) => [name, hold] as const);

/** The buyer's row, made when it is missing: the first two orders of a buyer meet on it too. */
const buyerStats = (customer: string) => `INSERT INTO customer_order_stats (customer_id, orders_count, total_spent_minor, updated_at)
    SELECT id, 0, 0, unixepoch() FROM customers WHERE id = ${customer}
    ON CONFLICT (customer_id) DO UPDATE SET updated_at = customer_order_stats.updated_at`;
const accountTotals = (account: string, currency: string) => `INSERT INTO account_order_totals (customer_id, currency_code, orders_count, spent_minor, updated_at)
    SELECT id, ${currency}, 0, 0, unixepoch() FROM customers WHERE id = ${account} AND erased_at IS NULL
    ON CONFLICT (customer_id, currency_code) DO UPDATE SET updated_at = account_order_totals.updated_at`;
const customer = row("customers", "id = NEW.customer_id");
const uncounted = (side: "OLD" | "NEW") => `(${side}.deleted_at IS NOT NULL OR ${side}.status = 'incomplete')`;

export const POSTGRES_TRIGGER_HOLDS: ReadonlyMap<string, TriggerHold> = new Map<string, TriggerHold>([
  // A buyer's count and spend, made again from their orders.
  ["customer_order_stats_order_ins", { when: "NEW.customer_id IS NOT NULL", hold: buyerStats("NEW.customer_id") }],
  // An unpaid checkout that ends was never counted: nothing to hold behind the SKUs it lets go first.
  ["customer_order_stats_order_upd", {
    unless: `NEW.customer_id IS NULL OR (OLD.customer_id IS NOT DISTINCT FROM NEW.customer_id AND ((${uncounted("OLD")} AND ${uncounted("NEW")}) OR (
      OLD.paid_amount_minor IS NOT DISTINCT FROM NEW.paid_amount_minor AND OLD.disputed_minor IS NOT DISTINCT FROM NEW.disputed_minor
      AND OLD.deleted_at IS NOT DISTINCT FROM NEW.deleted_at AND OLD.created_at IS NOT DISTINCT FROM NEW.created_at AND OLD.status IS NOT DISTINCT FROM NEW.status
      AND OLD.total_shop_minor IS NOT DISTINCT FROM NEW.total_shop_minor AND OLD.total_amount_minor IS NOT DISTINCT FROM NEW.total_amount_minor)))`,
    when: `OLD.customer_id IS DISTINCT FROM NEW.customer_id OR OLD.paid_amount_minor IS DISTINCT FROM NEW.paid_amount_minor OR OLD.disputed_minor IS DISTINCT FROM NEW.disputed_minor
      OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at OR OLD.created_at IS DISTINCT FROM NEW.created_at OR OLD.status = 'incomplete' OR NEW.status = 'incomplete'
      OR OLD.total_shop_minor IS DISTINCT FROM NEW.total_shop_minor OR OLD.total_amount_minor IS DISTINCT FROM NEW.total_amount_minor`,
    hold: buyerStats("NEW.customer_id"),
  }],
  ["customer_order_stats_order_upd_old", { when: "OLD.customer_id IS NOT NULL AND OLD.customer_id IS DISTINCT FROM NEW.customer_id", hold: buyerStats("OLD.customer_id") }],
  ["customer_order_stats_order_del", { when: "OLD.customer_id IS NOT NULL", hold: buyerStats("OLD.customer_id") }],
  ["account_order_totals_order_ins", { when: `NEW.account_owner_customer_id IS NOT NULL AND NOT ${uncounted("NEW")}`, hold: accountTotals("NEW.account_owner_customer_id", "NEW.currency_code") }],
  ["account_order_totals_order_upd", {
    when: `NEW.account_owner_customer_id IS NOT NULL AND NOT (${uncounted("OLD")} AND ${uncounted("NEW")}) AND (OLD.account_owner_customer_id IS DISTINCT FROM NEW.account_owner_customer_id
      OR OLD.currency_code IS DISTINCT FROM NEW.currency_code OR OLD.paid_amount_minor IS DISTINCT FROM NEW.paid_amount_minor OR OLD.disputed_minor IS DISTINCT FROM NEW.disputed_minor
      OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at OR OLD.status = 'incomplete' OR NEW.status = 'incomplete')`,
    hold: accountTotals("NEW.account_owner_customer_id", "NEW.currency_code"),
  }],
  ["account_order_totals_order_upd_old", {
    when: `OLD.account_owner_customer_id IS NOT NULL AND NOT ${uncounted("OLD")} AND (OLD.account_owner_customer_id IS DISTINCT FROM NEW.account_owner_customer_id OR OLD.currency_code IS DISTINCT FROM NEW.currency_code)`,
    hold: accountTotals("OLD.account_owner_customer_id", "OLD.currency_code"),
  }],
  ["account_order_totals_order_del", { when: `OLD.account_owner_customer_id IS NOT NULL AND NOT ${uncounted("OLD")}`, hold: accountTotals("OLD.account_owner_customer_id", "OLD.currency_code") }],

  // A code's limits count its uses in every currency: one row a promotion, always 0, that only its redemptions take, so a
  // change staff make to it waits for no order. The first of the table's guards by name, which is the order they run in.
  ["promotion_redemptions_allocation_guard", {
    hold: `INSERT INTO promotion_usage (promotion_id, currency_code, uses, discount_minor) VALUES (NEW.promotion_id, '*', 0, 0)
    ON CONFLICT (promotion_id, currency_code) DO UPDATE SET uses = promotion_usage.uses`,
  }],

  // Nothing is saved for a person while they are erased.
  ...each([
    "customer_addresses_erased_owner_blocked", "customer_history_erased_owner_blocked", "customer_identities_erased_owner_blocked",
    "customer_marketing_consent_events_erased_owner_blocked", "customer_marketing_consents_erased_owner_blocked",
  ], { hold: customer }),
  ...each([
    "customer_addresses_erased_owner_moved", "customer_identities_erased_owner_moved", "customer_marketing_consent_events_erased_owner_moved", "customer_marketing_consents_erased_owner_moved",
  ], { when: "NEW.customer_id IS DISTINCT FROM OLD.customer_id", hold: customer }),
  ["customer_history_erased_owner_changed", { when: "NEW.name IS DISTINCT FROM '[erased]' OR NEW.email IS NOT NULL OR NEW.phone IS DISTINCT FROM ''", hold: customer }],
  ["buyer_uploads_erased_owner_blocked", {
    when: "NEW.target = 'page'",
    hold: row("customers", "id = NEW.customer_id OR id IN (SELECT customer_id FROM orders WHERE id = NEW.order_id UNION SELECT account_owner_customer_id FROM orders WHERE id = NEW.order_id)"),
  }],
  // A thread opened while its order changes owner.
  ["conversations_buyer_account_order", { when: "NEW.subject_type <> 'store' AND NEW.order_id IS NOT NULL", hold: row("orders", "id = NEW.order_id") }],

  // The category tree has one shape: two moves can only be judged one after the other.
  ["categories_localized_slug_taken_insert", { hold: `${postgresNamedHoldSql("categories")};\n    ${address}` }],
  ["categories_tree_cycle_guard", { when: "NEW.parent_id IS DISTINCT FROM OLD.parent_id", hold: postgresNamedHoldSql("categories") }],
  // Nothing goes under a category that is put in the trash.
  ["categories_tree_parent_insert_guard", { when: "NEW.parent_id IS NOT NULL", hold: row("categories", "id = NEW.parent_id") }],
  ["categories_tree_parent_update_guard", { when: "NEW.parent_id IS NOT NULL AND NEW.parent_id IS DISTINCT FROM OLD.parent_id", hold: row("categories", "id = NEW.parent_id") }],
  // One address belongs to one page, whatever language it is written in.
  ...each(["products_localized_slug_taken_insert", "brands_localized_slug_taken_insert", "pages_localized_slug_taken_insert", "localized_slugs_source_taken_insert"], { hold: address }),
  ...each(["products_localized_slug_taken_update", "categories_localized_slug_taken_update", "brands_localized_slug_taken_update"], { when: "NEW.slug IS DISTINCT FROM OLD.slug", hold: address }),
  ["pages_localized_slug_taken_update", { when: "NEW.slug IS DISTINCT FROM OLD.slug OR NEW.content_type IS DISTINCT FROM OLD.content_type", hold: address }],
  ["localized_slugs_source_taken_update", { when: "NEW.slug IS DISTINCT FROM OLD.slug OR NEW.resource_id IS DISTINCT FROM OLD.resource_id OR NEW.resource_type IS DISTINCT FROM OLD.resource_type", hold: address }],
  // A channel and a place made at the same moment find each other.
  ...each(["sales_channels_link_locations", "inventory_locations_link_channels"], { hold: postgresNamedHoldSql("channels") }),

  ["inventory_movements_location_required", { when: "NEW.stock_delta > 0 AND NEW.location_id IS NOT NULL", hold: placeOpen("id = NEW.location_id") }],
  ["product_variants_level_seed", { when: "NEW.stock > 0", hold: placeOpen("is_default = 1") }],

  // A channel keeps a place to sell from.
  ["sales_channel_locations_active_required", { hold: row("sales_channels", "id = OLD.channel_id") }],
  ["inventory_locations_archive_keeps_channels", {
    when: "OLD.status = 'active' AND NEW.status <> 'active'",
    hold: row("sales_channels", "id IN (SELECT channel_id FROM sales_channel_locations WHERE location_id = NEW.id)"),
  }],
  // A line is added to a document that is still a draft, a code to a promotion that takes codes, a region to a country that is there.
  ["purchase_order_lines_insert_draft_only", { hold: row("purchase_orders", "id = NEW.purchase_order_id") }],
  ["inventory_transfer_lines_insert_draft_only", { hold: row("inventory_transfers", "id = NEW.transfer_id") }],
  ["promotion_codes_method_insert_guard", { hold: row("promotions", "id = NEW.promotion_id") }],
  ["promotion_codes_method_update_guard", { hold: row("promotions", "id = NEW.promotion_id") }],
  ["tax_regions_country_required", {
    when: "NEW.admin_area <> '' OR NEW.postal_prefix <> '' OR NEW.place_id IS NOT NULL",
    hold: row("tax_regions", "country_code = NEW.country_code AND admin_area = '' AND postal_prefix = '' AND place_id IS NULL"),
  }],
  ...each(["market_presences_store_language_insert", "market_presences_store_language_update"], { hold: row("store_languages", "locale = NEW.locale") }),
  ["places_parent_guard_insert", { when: "NEW.parent_id IS NOT NULL", hold: row("places", "id = NEW.parent_id") }],
  ["places_parent_guard_update", { when: "NEW.parent_id IS NOT NULL", hold: row("places", "id = NEW.parent_id") }],
  ["product_media_insert_ready_guard", { hold: row("media", "id = NEW.media_id") }],
  // What is taken back of a payout is added up with what was before, never beside it.
  ["payout_reversals_payout_paid", { hold: row("payouts", "id = NEW.payout_id") }],
  // Nobody deletes an attribute, or one of its values, while a product is given it.
  ["product_attribute_values_type_insert_guard", { hold: row("product_attributes", "id = NEW.attribute_id") }],
  ["product_attribute_values_type_update_guard", { when: "NEW.attribute_id IS DISTINCT FROM OLD.attribute_id OR NEW.value_id IS DISTINCT FROM OLD.value_id", hold: row("product_attributes", "id = NEW.attribute_id") }],
  // A changed fact unseals its day; beside the seal it would find none sealed yet, and the seal the fact as it was.
  ["analytics_facts_unseal_insert", { when: ofAFinishedDay("NEW.created_at"), hold: daysOpen }],
  ["analytics_facts_unseal_update", { when: ofAFinishedDay("least(OLD.created_at, NEW.created_at)"), hold: daysOpen }],
  ["analytics_facts_unseal_delete", { when: ofAFinishedDay("OLD.created_at"), hold: daysOpen }],
  // A product's average rating moves the filter counts a save of a product holds.
  ...each(["facet_scope_counts_rating_insert", "facet_scope_counts_rating_update", "facet_scope_counts_rating_delete"], { hold: postgresNamedHoldSql("facets") }),
]);

/** The lines that go before the trigger's own condition; empty for a trigger that needs none. */
export function postgresTriggerHoldSql(triggerName: string, returnTarget: "OLD" | "NEW"): string {
  const held = POSTGRES_TRIGGER_HOLDS.get(triggerName);
  if (!held) return "";
  return `${held.unless ? `IF coalesce((${held.unless}), false) THEN\n    RETURN ${returnTarget};\n  END IF;\n  ` : ""}${
    held.when ? `IF coalesce((${held.when}), false) THEN\n    ${held.hold};\n  END IF;` : `${held.hold};`}\n  `;
}
