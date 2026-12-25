// src/db/schema/system.ts
// System/platform tables: settings, analytics, adminFcmTokens, checkoutLanguages.

import { sqliteTable, text, integer, unique, index, uniqueIndex, check } from "drizzle-orm/sqlite-core";
import type { InferSelectModel } from "drizzle-orm";
import { sql } from "drizzle-orm";
import { UNIX_NOW } from "./shared";
import { user } from "./auth";

/**
 * Provider-neutral release schema authority. D1, TursoDB, and PostgreSQL
 * record the same ordered migration identities, allowing Worker readiness to
 * reject a reachable but incompatible database before serving commerce
 * traffic. Provider migration tooling owns these rows; application routes do
 * not mutate them.
 */
export const scaliusSchemaMigrations = sqliteTable(
    "scalius_schema_migrations",
    {
        version: integer("version").primaryKey(),
        name: text("name").notNull().unique(),
        sourceSha256: text("source_sha256").notNull(),
        appliedAt: integer("applied_at", { mode: "timestamp" })
            .notNull()
            .default(UNIX_NOW),
    },
    (table) => [
        check("scalius_schema_migrations_version_positive", sql`${table.version} >= 1`),
        check(
            "scalius_schema_migrations_source_sha256",
            sql`length(${table.sourceSha256}) = 64`,
        ),
    ],
);

export const settings = sqliteTable(
    "settings",
    {
        id: text("id").primaryKey(),
        key: text("key").notNull(),
        value: text("value").notNull(),
        type: text("type").notNull(),
        category: text("category").notNull(),
        /** Optimistic-concurrency revision of a settings document row. */
        revision: integer("revision").notNull().default(1),
        updatedAt: integer("updated_at", { mode: "timestamp" })
            .notNull()
            .default(UNIX_NOW),
        expiresAt: integer("expires_at", { mode: "timestamp" }),
    },
    (table) => [unique("settings_key_category").on(table.key, table.category)],
);

/**
 * Monotonic counters of the facts a checkout prices and decides against, one
 * row per scope (`product:<id>`, `settings:<document>`, `shipping`, `tax`,
 * `markets`; scripts/checkout-fence-triggers.ts). Triggers advance a scope's
 * revision on every change that can move a quote; a checkout reads its scopes
 * with its facts and its commit batch refuses if their sum moved. A scope that
 * never changed has no row (revision 0). Rows are never deleted.
 */
export const checkoutFences = sqliteTable("checkout_fences", {
    scope: text("scope").primaryKey(),
    revision: integer("revision").notNull().default(1),
}, (table) => [
    check("checkout_fences_revision_positive", sql`${table.revision} >= 1`),
]);

/** The store-wide fence scopes: delivery, tax, and market pricing (markets, price lists, sales channels). */
export const CHECKOUT_FENCE_STORE_SCOPES = ["shipping", "tax", "markets"] as const;
export type CheckoutFenceStoreScope = (typeof CHECKOUT_FENCE_STORE_SCOPES)[number];

/** A product's fence: its row, SKUs, options, bundles, publications and list prices. */
export const CHECKOUT_FENCE_PRODUCT_PREFIX = "product:";
/** A settings document's fence (`settings.category` of its `key = 'document'` row). */
export const CHECKOUT_FENCE_SETTINGS_PREFIX = "settings:";

/**
 * The store's public cache generation: one opaque random token included in
 * every public API and storefront cache key. Buyer-visible writes replace it
 * right after they commit.
 */
export const cacheGeneration = sqliteTable("cache_generation", {
    id: text("id").primaryKey().default("default"),
    generation: text("generation").notNull(),
    updatedAt: integer("updated_at").notNull().default(UNIX_NOW),
}, (table) => [
    check("cache_generation_singleton", sql`${table.id} = 'default'`),
]);

/**
 * Commit-ordered change clock of the dependency-validated cache (migration
 * 0100). One row. `seq` is the highest `cache_dep.seq` committed; a render
 * reads it first (`s0`). `floor` is raised when old `cache_dep` rows are
 * pruned (an entry below it is invalid). `coarse` is 1 only inside a
 * catalogue-wide rebuild batch, where every trigger advances `store` instead
 * of its own keys. `held` is 1 only inside a batch of `holdCacheClock`
 * (D1 and Turso): the clock moves once, at its end, so a key advances once
 * however many rows of the batch name it. Written only by the generated
 * triggers and those batches.
 */
export const cacheClock = sqliteTable("cache_clock", {
    id: integer("id").primaryKey(),
    seq: integer("seq").notNull().default(0),
    floor: integer("floor").notNull().default(0),
    coarse: integer("coarse").notNull().default(0),
    held: integer("held").notNull().default(0),
}, (table) => [
    check("cache_clock_singleton", sql`${table.id} = 1`),
    check("cache_clock_coarse_flag", sql`${table.coarse} IN (0, 1)`),
]);

/**
 * Dependency key -> clock value of its last buyer-visible change. Kept by the
 * triggers generated from `@scalius/shared/cache-deps` in the same
 * transaction as the change; `cache_dep_seq_idx` serves the frontier range scan.
 */
export const cacheDep = sqliteTable("cache_dep", {
    dep: text("dep").primaryKey(),
    seq: integer("seq").notNull(),
}, (table) => [
    index("cache_dep_seq_idx").on(table.seq),
]);

/**
 * Small store-internal key/value rows that once lived in Workers KV (migration
 * 0147): the agent-access OAuth provider's grants, tokens and clients
 * (`oauth:` keys; the library stores only hashed token ids and encrypted
 * props), the Meta CAPI browser-event circuit and the post-deploy projection
 * marker. `expires_at` (unix seconds) makes a row read as absent; the
 * scheduled maintenance deletes expired rows. Never buyer-visible.
 */
export const systemKv = sqliteTable("system_kv", {
    key: text("key").primaryKey(),
    value: text("value").notNull(),
    expiresAt: integer("expires_at"),
}, (table) => [
    index("system_kv_expires_idx").on(table.expiresAt).where(sql`${table.expiresAt} IS NOT NULL`),
    check("system_kv_key_length", sql`length(${table.key}) BETWEEN 1 AND 512`),
]);

/**
 * Published storefront theme document.
 *
 * Presentation settings affect every buyer-facing route, so they need an explicit
 * revision instead of the generic settings row's second-granularity timestamp.
 * The singleton shape also leaves room for future semantic theme controls
 * without scattering presentation authority across generic keys. The legacy
 * `colors` column name now stores the complete sanitized JSON document.
 */
export const themeSettings = sqliteTable("theme_settings", {
    id: text("id").primaryKey().default("default"),
    colors: text("colors").notNull().default("{}"),
    revision: integer("revision").notNull().default(1),
    createdAt: integer("created_at", { mode: "timestamp" })
        .notNull()
        .default(UNIX_NOW),
    updatedAt: integer("updated_at", { mode: "timestamp" })
        .notNull()
        .default(UNIX_NOW),
}, (table) => [
    check("theme_settings_singleton", sql`${table.id} = 'default'`),
    check("theme_settings_revision_positive", sql`${table.revision} >= 1`),
]);

/**
 * One shared, durable storefront-theme draft.
 *
 * Draft revision and published revision are separate concurrency authorities.
 * `basePublishedRevision` records the published document the draft was based on
 * so publish can fail closed instead of silently replacing newer storefront
 * presentation work.
 */
export const themeSettingsDrafts = sqliteTable("theme_settings_drafts", {
    id: text("id").primaryKey().default("default"),
    theme: text("theme").notNull(),
    revision: integer("revision").notNull().default(1),
    basePublishedRevision: integer("base_published_revision").notNull(),
    updatedBy: text("updated_by"),
    createdAt: integer("created_at", { mode: "timestamp" })
        .notNull()
        .default(UNIX_NOW),
    updatedAt: integer("updated_at", { mode: "timestamp" })
        .notNull()
        .default(UNIX_NOW),
}, (table) => [
    check("theme_settings_drafts_singleton", sql`${table.id} = 'default'`),
    check("theme_settings_drafts_revision_positive", sql`${table.revision} >= 1`),
    check(
        "theme_settings_drafts_base_revision_nonnegative",
        sql`${table.basePublishedRevision} >= 0`,
    ),
]);

/** Immutable audit snapshots of every published semantic theme revision. */
export const themeSettingsVersions = sqliteTable("theme_settings_versions", {
    id: text("id").primaryKey(),
    publishedRevision: integer("published_revision").notNull().unique(),
    theme: text("theme").notNull(),
    // `rollback` is history: the rollback command (removed in October 2026)
    // wrote it, and stores keep those rows. Nothing writes it now.
    source: text("source", { enum: ["publish", "rollback", "migration"] })
        .notNull(),
    sourceRevision: integer("source_revision"),
    publishedBy: text("published_by"),
    createdAt: integer("created_at", { mode: "timestamp" })
        .notNull()
        .default(UNIX_NOW),
}, (table) => [
    check(
        "theme_settings_versions_revision_positive",
        sql`${table.publishedRevision} >= 1`,
    ),
    check(
        "theme_settings_versions_source_revision_positive",
        sql`${table.sourceRevision} IS NULL OR ${table.sourceRevision} >= 1`,
    ),
]);

/**
 * The shared theme draft as it was just before a restore, a discard or a
 * template switch replaced it (a restore point), so each can be undone from
 * the history. Publishing keeps its own immutable versions; the newest
 * restore points are kept (pruned in the same batch that writes one).
 */
export const themeRestorePoints = sqliteTable("theme_restore_points", {
    id: text("id").primaryKey(),
    theme: text("theme").notNull(),
    /** The draft revision the point captured. */
    draftRevision: integer("draft_revision").notNull(),
    /**
     * What replaced the draft: a version or point restored (`restore`), a
     * discard, an app applying its template (`app`, migration 0170) or the
     * merchant switching templates (`template`, migration 0214).
     */
    reason: text("reason", { enum: ["restore", "discard", "app", "template"] }).notNull(),
    /** The template a switch went to (`template` and `app`): a built-in id or `<app id>/<template id>`. */
    template: text("template"),
    createdBy: text("created_by"),
    createdAt: integer("created_at", { mode: "timestamp" })
        .notNull()
        .default(UNIX_NOW),
}, (table) => [
    index("theme_restore_points_created_at_idx").on(table.createdAt),
    check("theme_restore_points_id_shape", sql`substr(${table.id}, 1, 8) = 'themerp_' AND length(${table.id}) BETWEEN 12 AND 40`),
    check("theme_restore_points_reason_check", sql`${table.reason} IN ('restore', 'discard', 'app', 'template')`),
    check("theme_restore_points_draft_revision_positive", sql`${table.draftRevision} >= 1`),
    check("theme_restore_points_template_shape", sql`${table.template} IS NULL OR length(${table.template}) BETWEEN 1 AND 200`),
]);

/**
 * Each template's last design in this store: the whole draft as it was when
 * the store switched away from that template (a built-in id or `<app
 * id>/<template id>`), so switching back brings it back. One row per
 * template; the newest are kept (pruned in the batch that writes one). Never
 * live: only publishing changes the store.
 */
export const themeTemplateDesigns = sqliteTable("theme_template_designs", {
    template: text("template").primaryKey(),
    theme: text("theme").notNull(),
    updatedBy: text("updated_by"),
    updatedAt: integer("updated_at", { mode: "timestamp" })
        .notNull()
        .default(UNIX_NOW),
}, (table) => [
    index("theme_template_designs_updated_at_idx").on(table.updatedAt),
    check("theme_template_designs_template_shape", sql`length(${table.template}) BETWEEN 1 AND 200`),
]);

/**
 * The release of an app template a store's theme was applied from (or last
 * reviewed an update of): the template as that release declared it, so a
 * later release's update merges against it (the template update's BASE,
 * `planStorefrontTemplateUpdate`). One row per template key
 * (`<app id>/<template id>`), written with the draft at an apply and at a
 * reviewed update, and before an app update replaces the manifest when the
 * store has none for a template it uses (`source` 'update': assumed, as the
 * store kept no record of the apply). Never live.
 */
export const themeTemplateBases = sqliteTable("theme_template_bases", {
    template: text("template").primaryKey(),
    pluginId: text("plugin_id").notNull(),
    /** The app release that declared it. */
    appVersion: text("app_version").notNull(),
    /** The theme document version the declaration is written for. */
    themeVersion: integer("theme_version").notNull(),
    /** The template's theme as declared (handles unresolved): read through the template read like any declaration. */
    theme: text("theme").notNull(),
    /** `apply`: applied from it; `review`: the merchant reviewed an update to it; `update`: assumed when an app update found no record. */
    source: text("source", { enum: ["apply", "review", "update"] }).notNull(),
    recordedAt: integer("recorded_at", { mode: "timestamp" })
        .notNull()
        .default(UNIX_NOW),
}, (table) => [
    check("theme_template_bases_template_shape", sql`length(${table.template}) BETWEEN 3 AND 200 AND instr(${table.template}, '/') > 1`),
    check("theme_template_bases_source_check", sql`${table.source} IN ('apply', 'review', 'update')`),
    check("theme_template_bases_theme_json", sql`json_valid(${table.theme}) AND json_type(${table.theme}) = 'object' AND length(${table.theme}) <= 262144`),
    check("theme_template_bases_version_shape", sql`length(${table.appVersion}) BETWEEN 1 AND 80 AND ${table.themeVersion} >= 1`),
]);

/**
 * Short-lived preview sessions (and their one-time continuations). A session
 * stores no theme: each preview read resolves the shared draft as it is then.
 * Only a SHA-256 token hash is persisted; the bearer token stays in a
 * storefront HttpOnly cookie and request bodies.
 */
export const themePreviewSessions = sqliteTable("theme_preview_sessions", {
    tokenHash: text("token_hash").primaryKey(),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
    createdBy: text("created_by"),
    createdAt: integer("created_at", { mode: "timestamp" })
        .notNull()
        .default(UNIX_NOW),
}, (table) => [
    index("theme_preview_sessions_expires_at_idx").on(table.expiresAt),
]);

export const analytics = sqliteTable("analytics", {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    type: text("type").notNull(),
    isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
    usePartytown: integer("use_partytown", { mode: "boolean" }).notNull().default(true),
    config: text("config").notNull(),
    location: text("location").notNull(),
    revision: integer("revision").notNull().default(1),
    createdAt: integer("created_at", { mode: "timestamp" })
        .notNull()
        .default(UNIX_NOW),
    updatedAt: integer("updated_at", { mode: "timestamp" })
        .notNull()
        .default(UNIX_NOW),
    deletedAt: integer("deleted_at", { mode: "timestamp" }),
    // Custom code only: what the merchant says it is for (`SCRIPT_CONSENT_TYPES`
    // in @scalius/shared/tracking-consent). Null waits as marketing.
    consentType: text("consent_type", { enum: ["necessary", "analytics", "marketing"] }),
}, (table) => [
    index("analytics_type_idx").on(table.type),
    check("analytics_consent_type_check", sql.raw(`"consent_type" IS NULL OR "consent_type" IN ('necessary', 'analytics', 'marketing')`)),
    index("analytics_deleted_updated_idx").on(table.deletedAt, table.updatedAt),
    check("analytics_revision_positive", sql.raw(`"revision" >= 1`)),
]);

export const adminFcmTokens = sqliteTable("admin_fcm_tokens", {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    token: text("token").notNull().unique(),
    deviceInfo: text("device_info"),
    isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
    lastUsed: integer("last_used", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" })
        .notNull()
        .default(UNIX_NOW),
    updatedAt: integer("updated_at", { mode: "timestamp" })
        .notNull()
        .default(UNIX_NOW),
}, (table) => [
    index("admin_fcm_tokens_user_id_idx").on(table.userId),
]);

export const checkoutLanguages = sqliteTable("checkout_languages", {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    code: text("code").notNull().unique(),
    isActive: integer("is_active", { mode: "boolean" }).notNull().default(false),
    isDefault: integer("is_default", { mode: "boolean" }).notNull().default(false),
    languageData: text("language_data").notNull(),
    fieldVisibility: text("field_visibility").notNull(),
    /** Optimistic-concurrency revision of the merchant's checkout text and form fields. */
    revision: integer("revision").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" })
        .notNull()
        .default(UNIX_NOW),
    updatedAt: integer("updated_at", { mode: "timestamp" })
        .notNull()
        .default(UNIX_NOW),
    deletedAt: integer("deleted_at", { mode: "timestamp" }),
}, (table) => [
    index("checkout_languages_deleted_at_idx").on(table.deletedAt),
    uniqueIndex("checkout_languages_one_active_idx")
        .on(table.isActive)
        .where(sql`${table.isActive} = true`),
    uniqueIndex("checkout_languages_one_default_idx")
        .on(table.isDefault)
        .where(sql`${table.isDefault} = true`),
]);

export type Setting = InferSelectModel<typeof settings>;
export type Analytics = InferSelectModel<typeof analytics>;
export type AdminFcmToken = InferSelectModel<typeof adminFcmTokens>;
export type CheckoutLanguage = InferSelectModel<typeof checkoutLanguages>;
