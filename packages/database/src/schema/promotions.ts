// The one discount engine: code and automatic discounts, their conditions and
// effects (line effects and conditions may be scoped to products/collections
// through `productIds`/`collectionIds` in their JSON config), immutable order
// allocations, and code redemption claims.

import { sql } from "drizzle-orm";
import type { InferSelectModel } from "drizzle-orm";
import {
    check,
    index,
    integer,
    primaryKey,
    sqliteTable,
    text,
    uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { orderAmendments, orders } from "./orders";
import { customers } from "./customers";
import { UNIX_NOW } from "./shared";

export const PROMOTION_METHODS = ["automatic", "code"] as const;
export const PROMOTION_STATUSES = ["draft", "active", "paused", "archived"] as const;
export const PROMOTION_CONDITION_KINDS = [
    "minimum_merchandise_subtotal",
    "minimum_item_quantity",
] as const;
export const PROMOTION_EFFECT_KINDS = [
    "percentage_off",
    "fixed_amount_off",
    "free",
] as const;
export const PROMOTION_EFFECT_TARGETS = ["line", "order", "shipping"] as const;
export const PROMOTION_ALLOCATIONS = ["across", "once"] as const;
/**
 * The longest JSON config a condition or effect row stores. Writes refuse a
 * longer one before the database does (an effect holds a Buy X get Y rule's
 * two product scopes, migration 0187).
 */
export const PROMOTION_CONDITION_CONFIG_MAX_LENGTH = 4000;
export const PROMOTION_EFFECT_CONFIG_MAX_LENGTH = 16000;

export const promotions = sqliteTable("promotions", {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    title: text("title"),
    method: text("method", { enum: PROMOTION_METHODS }).notNull(),
    status: text("status", { enum: PROMOTION_STATUSES }).notNull().default("draft"),
    priority: integer("priority").notNull().default(100),
    conflictPolicy: text("conflict_policy", { enum: ["best"] }).notNull().default("best"),
    /** Shopify-style combinations: both discounts must allow the other's class. */
    combinesWithProductDiscounts: integer("combines_with_product_discounts", { mode: "boolean" }).notNull().default(false),
    combinesWithOrderDiscounts: integer("combines_with_order_discounts", { mode: "boolean" }).notNull().default(false),
    combinesWithShippingDiscounts: integer("combines_with_shipping_discounts", { mode: "boolean" }).notNull().default(false),
    startsAt: integer("starts_at", { mode: "timestamp" }),
    endsAt: integer("ends_at", { mode: "timestamp" }),
    timezone: text("timezone").notNull().default("Asia/Dhaka"),
    maxRedemptions: integer("max_redemptions"),
    maxRedemptionsPerCustomer: integer("max_redemptions_per_customer"),
    maxDiscountSpendMinor: integer("max_discount_spend_minor"),
    budgetCurrencyCode: text("budget_currency_code"),
    revision: integer("revision").notNull().default(1),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(UNIX_NOW),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(UNIX_NOW),
    deletedAt: integer("deleted_at", { mode: "timestamp" }),
}, (table) => [
    index("promotions_evaluation_idx").on(
        table.status,
        table.deletedAt,
        table.startsAt,
        table.endsAt,
        table.priority,
        table.id,
    ),
    // The automatic promotions on now (0175): checkout's candidate read seeks
    // the open-ended and the not-yet-ended ones, by priority, without walking
    // ended or code promotions.
    index("promotions_automatic_live_idx").on(
        table.method,
        table.status,
        table.deletedAt,
        table.endsAt,
        table.priority,
        table.id,
        table.startsAt,
    ),
    // The app API's discount sync (updatedAt, id), unfiltered and by status.
    index("promotions_updated_idx").on(table.updatedAt, table.id),
    index("promotions_status_updated_idx").on(table.status, table.updatedAt, table.id),
    check("promotions_method_valid", sql`${table.method} IN ('automatic', 'code')`),
    check("promotions_status_valid", sql`${table.status} IN ('draft', 'active', 'paused', 'archived')`),
    check("promotions_conflict_policy_valid", sql`${table.conflictPolicy} = 'best'`),
    check("promotions_name_length", sql`length(trim(${table.name})) BETWEEN 1 AND 160`),
    check("promotions_title_length", sql`${table.title} IS NULL OR length(trim(${table.title})) BETWEEN 1 AND 200`),
    check("promotions_priority_range", sql`${table.priority} BETWEEN 0 AND 10000`),
    check("promotions_revision_positive", sql`${table.revision} >= 1`),
    check("promotions_max_redemptions_positive", sql`${table.maxRedemptions} IS NULL OR ${table.maxRedemptions} >= 1`),
    check("promotions_max_redemptions_per_customer_positive", sql`${table.maxRedemptionsPerCustomer} IS NULL OR ${table.maxRedemptionsPerCustomer} >= 1`),
    check(
        "promotions_redemption_limits_ordered",
        sql`${table.maxRedemptions} IS NULL
            OR ${table.maxRedemptionsPerCustomer} IS NULL
            OR ${table.maxRedemptionsPerCustomer} <= ${table.maxRedemptions}`,
    ),
    check(
        "promotions_spend_budget_shape",
        sql`(
            (${table.maxDiscountSpendMinor} IS NULL AND ${table.budgetCurrencyCode} IS NULL)
            OR
            (${table.maxDiscountSpendMinor} >= 1
                AND length(${table.budgetCurrencyCode}) = 3
                AND ${table.budgetCurrencyCode} = upper(${table.budgetCurrencyCode})
                AND ${table.budgetCurrencyCode} NOT GLOB '*[^A-Z]*')
        )`,
    ),
    check("promotions_timezone_length", sql`length(trim(${table.timezone})) BETWEEN 1 AND 80`),
    check("promotions_schedule_valid", sql`${table.endsAt} IS NULL OR ${table.startsAt} IS NULL OR ${table.endsAt} > ${table.startsAt}`),
]);

export const promotionCodes = sqliteTable("promotion_codes", {
    id: text("id").primaryKey(),
    promotionId: text("promotion_id")
        .notNull()
        .references(() => promotions.id, { onDelete: "cascade" }),
    code: text("code").notNull(),
    normalizedCode: text("normalized_code").notNull(),
    isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(UNIX_NOW),
}, (table) => [
    uniqueIndex("promotion_codes_identity_unique").on(table.normalizedCode),
    index("promotion_codes_promotion_active_idx").on(table.promotionId, table.isActive),
    check(
        "promotion_codes_identity_valid",
        sql`${table.code} = trim(${table.code})
            AND ${table.normalizedCode} = upper(trim(${table.code}))
            AND length(${table.normalizedCode}) BETWEEN 3 AND 50
            AND ${table.normalizedCode} NOT GLOB '*[^A-Z0-9_-]*'`,
    ),
]);

export const promotionConditions = sqliteTable("promotion_conditions", {
    id: text("id").primaryKey(),
    promotionId: text("promotion_id")
        .notNull()
        .references(() => promotions.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: PROMOTION_CONDITION_KINDS }).notNull(),
    config: text("config").notNull(),
    position: integer("position").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(UNIX_NOW),
}, (table) => [
    uniqueIndex("promotion_conditions_position_unique").on(table.promotionId, table.position),
    index("promotion_conditions_promotion_idx").on(table.promotionId, table.kind),
    check(
        "promotion_conditions_kind_valid",
        sql`${table.kind} IN ('minimum_merchandise_subtotal', 'minimum_item_quantity')`,
    ),
    check("promotion_conditions_position_range", sql`${table.position} BETWEEN 0 AND 99`),
    check(
        "promotion_conditions_config_valid",
        sql`json_valid(${table.config}) AND json_type(${table.config}) = 'object' AND length(${table.config}) BETWEEN 2 AND ${sql.raw(String(PROMOTION_CONDITION_CONFIG_MAX_LENGTH))}`,
    ),
    check(
        "promotion_conditions_config_shape",
        sql`coalesce((
            (${table.kind} = 'minimum_merchandise_subtotal'
                AND json_type(${table.config}, '$.amountMinor') = 'integer'
                AND json_extract(${table.config}, '$.amountMinor') BETWEEN 1 AND 9007199254740991
                AND json_type(${table.config}, '$.currencyCode') = 'text'
                AND length(json_extract(${table.config}, '$.currencyCode')) = 3
                AND json_extract(${table.config}, '$.currencyCode') = upper(json_extract(${table.config}, '$.currencyCode'))
                AND json_extract(${table.config}, '$.currencyCode') NOT GLOB '*[^A-Z]*')
            OR
            (${table.kind} = 'minimum_item_quantity'
                AND json_type(${table.config}, '$.quantity') = 'integer'
                AND json_extract(${table.config}, '$.quantity') BETWEEN 1 AND 1000000)
        ), 0)`,
    ),
]);

export const promotionEffects = sqliteTable("promotion_effects", {
    id: text("id").primaryKey(),
    promotionId: text("promotion_id")
        .notNull()
        .references(() => promotions.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: PROMOTION_EFFECT_KINDS }).notNull(),
    target: text("target", { enum: PROMOTION_EFFECT_TARGETS }).notNull(),
    allocation: text("allocation", { enum: PROMOTION_ALLOCATIONS }).notNull(),
    config: text("config").notNull(),
    position: integer("position").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(UNIX_NOW),
    /**
     * Effects are referenced by immutable order allocation rows. Retiring an
     * effect therefore has to preserve its identity instead of deleting it.
     * Only rows without a retirement timestamp participate in evaluation.
     */
    deletedAt: integer("deleted_at", { mode: "timestamp" }),
}, (table) => [
    uniqueIndex("promotion_effects_target_unique")
        .on(table.promotionId, table.target)
        .where(sql`${table.deletedAt} IS NULL`),
    uniqueIndex("promotion_effects_position_unique")
        .on(table.promotionId, table.position)
        .where(sql`${table.deletedAt} IS NULL`),
    index("promotion_effects_promotion_idx").on(table.promotionId, table.target),
    check(
        "promotion_effects_kind_valid",
        sql`${table.kind} IN ('percentage_off', 'fixed_amount_off', 'free')`,
    ),
    check("promotion_effects_target_valid", sql`${table.target} IN ('line', 'order', 'shipping')`),
    check("promotion_effects_allocation_valid", sql`${table.allocation} IN ('across', 'once')`),
    check("promotion_effects_position_range", sql`${table.position} BETWEEN 0 AND 99`),
    check(
        "promotion_effects_config_valid",
        sql`json_valid(${table.config}) AND json_type(${table.config}) = 'object' AND length(${table.config}) BETWEEN 2 AND ${sql.raw(String(PROMOTION_EFFECT_CONFIG_MAX_LENGTH))}`,
    ),
    check(
        "promotion_effects_config_shape",
        sql`coalesce((
            (${table.kind} = 'percentage_off'
                AND json_type(${table.config}, '$.basisPoints') = 'integer'
                AND json_extract(${table.config}, '$.basisPoints') BETWEEN 1 AND 10000)
            OR
            (${table.kind} = 'fixed_amount_off'
                AND json_type(${table.config}, '$.amountMinor') = 'integer'
                AND json_extract(${table.config}, '$.amountMinor') BETWEEN 1 AND 9007199254740991
                AND json_type(${table.config}, '$.currencyCode') = 'text'
                AND length(json_extract(${table.config}, '$.currencyCode')) = 3
                AND json_extract(${table.config}, '$.currencyCode') = upper(json_extract(${table.config}, '$.currencyCode'))
                AND json_extract(${table.config}, '$.currencyCode') NOT GLOB '*[^A-Z]*')
            OR
            (${table.kind} = 'free'
                AND (json_type(${table.config}, '$.maxRateMinor') IS NULL
                    OR (json_type(${table.config}, '$.maxRateMinor') = 'integer'
                        AND json_extract(${table.config}, '$.maxRateMinor') BETWEEN 1 AND 9007199254740991))
                AND (json_type(${table.config}, '$.excludedProfileIds') IS NULL
                    OR json_type(${table.config}, '$.excludedProfileIds') = 'array'))
        ), 0)`,
    ),
    check(
        "promotion_effects_allocation_shape",
        sql`(
            (${table.target} = 'line' AND ${table.allocation} = 'across')
            OR
            (${table.target} IN ('order', 'shipping') AND ${table.allocation} = 'once')
        )`,
    ),
    check(
        "promotion_effects_free_shape",
        sql`${table.kind} <> 'free' OR ${table.target} = 'shipping'`,
    ),
]);

/**
 * Immutable order-time allocation facts. Refunds and reporting consume these
 * rows instead of re-evaluating mutable promotion rules. What an order edit
 * took off them since is `orderDiscountReductions`.
 */
export const orderDiscountAllocations = sqliteTable("order_discount_allocations", {
    id: text("id").primaryKey(),
    orderId: text("order_id")
        .notNull()
        .references(() => orders.id, { onDelete: "restrict" }),
    /** The line as it was sold; no foreign key, for the record outlives a line an order edit takes off. */
    orderItemId: text("order_item_id"),
    promotionId: text("promotion_id")
        .notNull()
        .references(() => promotions.id, { onDelete: "restrict" }),
    effectId: text("effect_id")
        .notNull()
        .references(() => promotionEffects.id, { onDelete: "restrict" }),
    promotionRevision: integer("promotion_revision").notNull(),
    evaluatorVersion: integer("evaluator_version").notNull(),
    method: text("method", { enum: PROMOTION_METHODS }).notNull(),
    promotionName: text("promotion_name").notNull(),
    promotionCode: text("promotion_code"),
    effectKind: text("effect_kind", { enum: PROMOTION_EFFECT_KINDS }).notNull(),
    target: text("target", { enum: PROMOTION_EFFECT_TARGETS }).notNull(),
    currencyCode: text("currency_code").notNull(),
    baseAmountMinor: integer("base_amount_minor").notNull(),
    discountAmountMinor: integer("discount_amount_minor").notNull(),
    quantity: integer("quantity"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(UNIX_NOW),
}, (table) => [
    uniqueIndex("order_discount_allocations_merchandise_unique")
        .on(table.orderId, table.effectId, table.orderItemId)
        .where(sql`${table.target} IN ('line', 'order')`),
    uniqueIndex("order_discount_allocations_shipping_unique")
        .on(table.orderId, table.effectId, table.target)
        .where(sql`${table.target} = 'shipping'`),
    index("order_discount_allocations_order_idx").on(table.orderId, table.target, table.id),
    index("order_discount_allocations_promotion_idx").on(table.promotionId, table.createdAt),
    check("order_discount_allocations_method_valid", sql`${table.method} IN ('automatic', 'code')`),
    check(
        "order_discount_allocations_effect_kind_valid",
        sql`${table.effectKind} IN ('percentage_off', 'fixed_amount_off', 'free')`,
    ),
    check(
        "order_discount_allocations_target_valid",
        sql`${table.target} IN ('line', 'order', 'shipping')`,
    ),
    check("order_discount_allocations_promotion_revision_positive", sql`${table.promotionRevision} >= 1`),
    check("order_discount_allocations_evaluator_version_positive", sql`${table.evaluatorVersion} >= 1`),
    check("order_discount_allocations_name_length", sql`length(trim(${table.promotionName})) BETWEEN 1 AND 160`),
    check(
        "order_discount_allocations_code_shape",
        sql`(
            (${table.method} = 'automatic' AND ${table.promotionCode} IS NULL)
            OR
            (${table.method} = 'code'
                AND ${table.promotionCode} IS NOT NULL
                AND length(${table.promotionCode}) BETWEEN 3 AND 50
                AND ${table.promotionCode} = upper(trim(${table.promotionCode})))
        )`,
    ),
    check(
        "order_discount_allocations_target_shape",
        sql`(
            (${table.target} IN ('line', 'order')
                AND ${table.orderItemId} IS NOT NULL
                AND ${table.quantity} IS NOT NULL
                AND ${table.quantity} > 0)
            OR
            (${table.target} = 'shipping' AND ${table.orderItemId} IS NULL AND ${table.quantity} IS NULL)
        )`,
    ),
    check(
        "order_discount_allocations_currency_shape",
        sql`length(${table.currencyCode}) = 3
            AND ${table.currencyCode} = upper(${table.currencyCode})
            AND ${table.currencyCode} NOT GLOB '*[^A-Z]*'`,
    ),
    check(
        "order_discount_allocations_amount_shape",
        sql`${table.baseAmountMinor} > 0
            AND ${table.discountAmountMinor} > 0
            AND ${table.discountAmountMinor} <= ${table.baseAmountMinor}`,
    ),
]);

/**
 * What order edits took off a recorded discount: units that left an order took
 * their share of each discount with them. The record of a discount never
 * changes (`orderDiscountAllocations`, an app's `app_discount` event), so what
 * it comes to now is the record less these. Append-only.
 */
export const orderDiscountReductions = sqliteTable("order_discount_reductions", {
    id: text("id").primaryKey(),
    orderId: text("order_id")
        .notNull()
        .references(() => orders.id, { onDelete: "restrict" }),
    amendmentId: text("amendment_id")
        .notNull()
        .references(() => orderAmendments.id, { onDelete: "restrict" }),
    /** The allocation's id, or the `app_discount` event's. */
    sourceId: text("source_id").notNull(),
    /** The line it was on; null: off the delivery. It may be gone since. */
    orderItemId: text("order_item_id"),
    amountMinor: integer("amount_minor").notNull(),
    createdAt: integer("created_at").notNull().default(UNIX_NOW),
}, (table) => [
    index("order_discount_reductions_order_idx").on(table.orderId, table.sourceId),
    index("order_discount_reductions_amendment_idx").on(table.amendmentId),
    check("order_discount_reductions_amount_positive", sql`${table.amountMinor} > 0`),
]);

/**
 * One immutable redemption claim per code discount on a committed order (an
 * order may combine codes of different discount classes). Checkout inserts the
 * claim in the same D1 batch as the order and allocation snapshots. Database
 * triggers enforce lifecycle and count/spend limits at the serialization
 * point; advisory preview counts never become the authority.
 */
export const promotionRedemptions = sqliteTable("promotion_redemptions", {
    id: text("id").primaryKey(),
    promotionId: text("promotion_id")
        .notNull()
        .references(() => promotions.id, { onDelete: "restrict" }),
    orderId: text("order_id")
        .notNull()
        .references(() => orders.id, { onDelete: "restrict" }),
    customerId: text("customer_id")
        .notNull()
        .references(() => customers.id, { onDelete: "restrict" }),
    promotionRevision: integer("promotion_revision").notNull(),
    promotionCode: text("promotion_code").notNull(),
    currencyCode: text("currency_code").notNull(),
    discountAmountMinor: integer("discount_amount_minor").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(UNIX_NOW),
}, (table) => [
    uniqueIndex("promotion_redemptions_order_promotion_unique").on(table.orderId, table.promotionId),
    index("promotion_redemptions_promotion_idx").on(table.promotionId, table.createdAt),
    // Leads with the customer: a customer delete checks this foreign key, and
    // a customer's redemptions of one promotion still seek both columns.
    index("promotion_redemptions_customer_idx").on(table.customerId, table.promotionId, table.createdAt),
    check("promotion_redemptions_revision_positive", sql`${table.promotionRevision} >= 1`),
    check(
        "promotion_redemptions_code_shape",
        sql`length(${table.promotionCode}) BETWEEN 3 AND 50
            AND ${table.promotionCode} = upper(trim(${table.promotionCode}))
            AND ${table.promotionCode} NOT GLOB '*[^A-Z0-9_-]*'`,
    ),
    check(
        "promotion_redemptions_currency_shape",
        sql`length(${table.currencyCode}) = 3
            AND ${table.currencyCode} = upper(${table.currencyCode})
            AND ${table.currencyCode} NOT GLOB '*[^A-Z]*'`,
    ),
    check("promotion_redemptions_discount_positive", sql`${table.discountAmountMinor} > 0`),
]);

/**
 * A use given back: the order it was made with ended before it was placed (an
 * online checkout that was never paid). Written by the trigger on that move of
 * `orders`, in the same write, once per redemption; the redemption itself is
 * never changed. A placed order that is cancelled later keeps its use.
 */
export const promotionRedemptionReleases = sqliteTable("promotion_redemption_releases", {
    redemptionId: text("redemption_id")
        .primaryKey()
        .references(() => promotionRedemptions.id, { onDelete: "restrict" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(UNIX_NOW),
});

/**
 * How often each code discount was used, and what it gave, per currency:
 * the count and sum of `promotion_redemptions` less the released ones, moved
 * by the insert triggers of both. Checkout and the limit guards
 * read these rows, whatever the number of past uses. Application code never
 * writes it; the nightly check of `derived-projections.ts` compares it with
 * the redemptions and rebuilds it. On PostgreSQL a code has one more row, of
 * currency `*` and always 0: the orders that use it meet there before its
 * limits are asked (postgres-trigger-holds.ts).
 */
export const promotionUsage = sqliteTable("promotion_usage", {
    promotionId: text("promotion_id")
        .notNull()
        .references(() => promotions.id, { onDelete: "cascade" }),
    currencyCode: text("currency_code").notNull(),
    uses: integer("uses").notNull(),
    discountMinor: integer("discount_minor").notNull(),
}, (table) => [
    primaryKey({ columns: [table.promotionId, table.currencyCode] }),
    check("promotion_usage_nonnegative", sql`${table.uses} >= 0 AND ${table.discountMinor} >= 0`),
]);

export type Promotion = InferSelectModel<typeof promotions>;
export type PromotionCode = InferSelectModel<typeof promotionCodes>;
export type PromotionCondition = InferSelectModel<typeof promotionConditions>;
export type PromotionEffect = InferSelectModel<typeof promotionEffects>;
export type OrderDiscountAllocation = InferSelectModel<typeof orderDiscountAllocations>;
export type PromotionRedemption = InferSelectModel<typeof promotionRedemptions>;
