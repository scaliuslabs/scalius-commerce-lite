import {
    brands,
    categories,
    collections,
    customFieldDefinitions,
    customFieldValues,
    media,
    objectRecords,
    objectTypes,
    orderItems,
    pages,
    pluginInstallations,
    productContentBlocks,
    productMedia,
    productOptionDefinitions,
    productOptionValues,
    products,
    settings,
    themeSettings,
    themeSettingsDrafts,
    translations,
    user,
} from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { businessDocument, seoDocument } from "../settings";
import { SETTINGS_DOCUMENT_ROW_KEY } from "../../settings-store";

/**
 * Where a file is used. Every place that can hold a media reference is listed
 * here once; the Files list count, the file's "Used in" panel and the
 * permanent-delete guard all read the same sources.
 *
 * Not looked at, and said so wherever a file is deleted (`usageNotChecked` in
 * the dashboard, the operations' descriptions): earlier versions and other
 * saved designs of the theme, what an app keeps for itself (`plugin_kv`), and
 * other websites that link to the file.
 */
export const MEDIA_USAGE_KINDS = [
    "product",
    "category",
    "collection",
    "brand",
    "page",
    "article",
    "theme",
    "invoice",
    "social_link",
    "social_image",
    "video_cover",
    "staff_photo",
    "translation",
    "custom_field",
    "app_record",
    "app",
    "settings",
] as const;
export type MediaUsageKind = (typeof MEDIA_USAGE_KINDS)[number];

export type MediaUsageReference = {
    kind: MediaUsageKind;
    /** The owning record (product, category, …); null for store-wide surfaces. */
    id: string | null;
    name: string | null;
    /** The owning record is in its trash; restoring it brings the file back. */
    trashed: boolean;
};

export type MediaUsage = {
    /** Distinct places that show the file. */
    count: number;
    /** Up to MEDIA_USAGE_REFERENCE_LIMIT places, products first. */
    references: MediaUsageReference[];
    /** Past order lines that keep this picture; they are never deleted. */
    orderCount: number;
};

export const MEDIA_USAGE_REFERENCE_LIMIT = 50;
const MAX_USAGE_IDS = 100;
/** D1 rejects a compound SELECT with more than five terms. */
const D1_COMPOUND_SELECT_TERMS = 5;

const hasMediaUrl = (body: SQL) => sql`instr(${body}, 'media/') > 0`;
/** A file's address or its id (`media_…`), each word for word the condition of an index of the table. */
const namesMedia = (body: SQLWrapper) => sql`instr(${body}, 'media') > 0`;
/** A source's body names the file by its address, or by its id as a JSON string. */
const bodyNames = (body: SQL, id: SQLWrapper, objectKey: SQLWrapper) => sql`(instr(${body}, ${objectKey}) > 0 OR instr(${body}, '"' || ${id} || '"') > 0)`;
const trashedFlag = (column: SQLWrapper) => sql`CASE WHEN ${column} IS NULL THEN 0 ELSE 1 END`;
const jsonPart = (path: string) => sql`coalesce(json_extract(${settings.value}, ${path}), '')`;
const documentRows = (...categories: string[]) => sql`${settings.key} = ${SETTINGS_DOCUMENT_ROW_KEY}
    AND ${settings.category} IN (${sql.join(categories.map((category) => sql`${category}`), sql`, `)})
    AND ${hasMediaUrl(sql`${settings.value}`)}`;

/**
 * Every free-text surface that can embed a media URL or, as JSON, a media id,
 * each one SELECT of (kind, ref_id, name, trashed, body), aliased so any of
 * them can lead a group. Rows without any are skipped before the per-file
 * substring match. The theme is matched for each file (`themeNamesMedia`).
 */
function textReferenceSources(): SQL[] {
    const categoryBody = sql`coalesce(${categories.imageUrl}, '') || ' ' || coalesce(${categories.description}, '') || ' ' || coalesce(${categories.content}, '')`;
    const collectionBody = sql`coalesce(${collections.description}, '') || ' ' || coalesce(${collections.content}, '')`;
    const brandBody = sql`coalesce(${brands.description}, '')`;
    const pageBody = sql`coalesce(${pages.featuredImage}, '') || ' ' || ${pages.content}`;
    const productBody = sql`coalesce(${products.description}, '')`;
    const userImage = sql`coalesce(${user.image}, '')`;
    return [
        sql`SELECT 'product' AS kind, ${products.id} AS ref_id, ${products.name} AS name,
                ${trashedFlag(products.deletedAt)} AS trashed, ${productBody} AS body
            FROM ${products} WHERE ${hasMediaUrl(productBody)}`,
        // Content blocks' HTML and links (legacy tabs are mirrored into them).
        sql`SELECT 'product' AS kind, ${products.id} AS ref_id, ${products.name} AS name, ${trashedFlag(products.deletedAt)} AS trashed, ${productContentBlocks.settings} AS body
            FROM ${productContentBlocks} INNER JOIN ${products} ON ${products.id} = ${productContentBlocks.productId}
            WHERE ${hasMediaUrl(sql`${productContentBlocks.settings}`)}`,
        sql`SELECT 'category' AS kind, ${categories.id} AS ref_id, ${categories.name} AS name, ${trashedFlag(categories.deletedAt)} AS trashed, ${categoryBody} AS body
            FROM ${categories} WHERE ${hasMediaUrl(categoryBody)}`,
        sql`SELECT 'collection' AS kind, ${collections.id} AS ref_id, ${collections.name} AS name, ${trashedFlag(collections.deletedAt)} AS trashed, ${collectionBody} AS body
            FROM ${collections} WHERE ${hasMediaUrl(collectionBody)}`,
        sql`SELECT CASE WHEN ${pages.contentType} = 'article' THEN 'article' ELSE 'page' END AS kind,
                ${pages.id} AS ref_id, ${pages.title} AS name, ${trashedFlag(pages.deletedAt)} AS trashed, ${pageBody} AS body
            FROM ${pages} WHERE ${hasMediaUrl(pageBody)}`,
        sql`SELECT 'invoice' AS kind, '' AS ref_id, NULL AS name, 0 AS trashed, ${jsonPart("$.invoiceLogoUrl")} AS body
            FROM ${settings} WHERE ${documentRows(businessDocument.key)}`,
        sql`SELECT 'social_link' AS kind, '' AS ref_id, NULL AS name, 0 AS trashed, ${jsonPart("$.socialLinks")} AS body
            FROM ${settings} WHERE ${documentRows(businessDocument.key)}`,
        sql`SELECT 'social_image' AS kind, '' AS ref_id, NULL AS name, 0 AS trashed, ${jsonPart("$.socialImage")} AS body
            FROM ${settings} WHERE ${documentRows(seoDocument.key)}`,
        sql`SELECT 'staff_photo' AS kind, ${user.id} AS ref_id, ${user.name} AS name, 0 AS trashed, ${userImage} AS body
            FROM ${user} WHERE ${hasMediaUrl(userImage)}`,
        sql`SELECT 'brand' AS kind, ${brands.id} AS ref_id, ${brands.name} AS name, ${trashedFlag(brands.deletedAt)} AS trashed, ${brandBody} AS body
            FROM ${brands} WHERE ${hasMediaUrl(brandBody)}`,
        sql`SELECT 'translation' AS kind, ${translations.resourceId} AS ref_id, nullif(${translations.searchName}, '') AS name, 0 AS trashed, ${translations.fields} AS body
            FROM ${translations} WHERE ${namesMedia(translations.fields)}`,
        // A field's one value is its plain text; a list is JSON.
        sql`SELECT 'custom_field' AS kind, ${customFieldDefinitions.id} AS ref_id, ${customFieldDefinitions.name} AS name, 0 AS trashed, '"' || ${customFieldValues.value} || '"' AS body
            FROM ${customFieldValues} INNER JOIN ${customFieldDefinitions} ON ${customFieldDefinitions.id} = ${customFieldValues.definitionId}
            WHERE ${namesMedia(customFieldValues.value)}`,
        sql`SELECT 'app_record' AS kind, ${objectTypes.id} AS ref_id, ${objectTypes.name} AS name, 0 AS trashed, ${objectRecords.dataJson} AS body
            FROM ${objectRecords} INNER JOIN ${objectTypes} ON ${objectTypes.id} = ${objectRecords.typeId}
            WHERE ${namesMedia(objectRecords.dataJson)}`,
        sql`SELECT 'app' AS kind, ${pluginInstallations.pluginId} AS ref_id, json_extract(${pluginInstallations.manifestJson}, '$.name') AS name, 0 AS trashed, ${pluginInstallations.settingsJson} AS body
            FROM ${pluginInstallations} WHERE ${namesMedia(pluginInstallations.settingsJson)}`,
        // Any other settings page that holds an address.
        sql`SELECT 'settings' AS kind, '' AS ref_id, NULL AS name, 0 AS trashed, ${settings.value} AS body
            FROM ${settings} WHERE ${settings.key} = ${SETTINGS_DOCUMENT_ROW_KEY}
                AND ${settings.category} NOT IN (${businessDocument.key}, ${seoDocument.key}) AND ${hasMediaUrl(sql`${settings.value}`)}`,
    ];
}

/** The text sources as compound SELECTs D1 accepts (at most five terms each). */
function textReferenceGroups(): SQL[] {
    const sources = textReferenceSources();
    const groups: SQL[] = [];
    for (let index = 0; index < sources.length; index += D1_COMPOUND_SELECT_TERMS) {
        groups.push(sql.join(sources.slice(index, index + D1_COMPOUND_SELECT_TERMS), sql` UNION ALL `));
    }
    return groups;
}

const idSet = (ids: readonly string[]) =>
    sql`(SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(ids)}))`;

/**
 * A content block names a file by id as a JSON string value (image, video,
 * poster, gallery); media ids never need JSON escaping, so the quoted id is
 * an exact match.
 */
const blockNamesMedia = (mediaId: SQL) =>
    sql`instr(${productContentBlocks.settings}, '"' || ${mediaId} || '"') > 0`;

/**
 * The published theme and its draft name files by id (brand logo and tab
 * icon, hero slides, section images) as JSON string values, matched the
 * same exact-quoted way, and by address in a text. Version history is not a
 * place: restoring an old version whose image is gone shows the slot empty.
 */
const themeNamesMedia = (mediaId: SQL, objectKey: SQL) => sql`(
    EXISTS (SELECT 1 FROM ${themeSettings} WHERE ${bodyNames(sql`${themeSettings.colors}`, mediaId, objectKey)})
    OR EXISTS (SELECT 1 FROM ${themeSettingsDrafts} WHERE ${bodyNames(sql`${themeSettingsDrafts.theme}`, mediaId, objectKey)})
)`;

type UsageRow = { media_id: string; kind: MediaUsageKind; ref_id: string; name: string | null; trashed: number };

/**
 * (media_id, kind, ref_id, name, trashed) for every place that shows the
 * requested files: product photos, video covers and brand logos by id, then each group of
 * text surfaces by object-key substring. Sequential, bounded reads.
 */
async function loadUsageRows(db: Database, ids: readonly string[]): Promise<UsageRow[]> {
    const rows = await db.all<UsageRow>(sql`
        SELECT ${productMedia.mediaId} AS media_id, 'product' AS kind, ${products.id} AS ref_id,
               ${products.name} AS name, ${trashedFlag(products.deletedAt)} AS trashed
        FROM ${productMedia} INNER JOIN ${products} ON ${products.id} = ${productMedia.productId}
        WHERE ${productMedia.mediaId} IN ${idSet(ids)}
        UNION ALL
        SELECT video.poster_media_id, 'video_cover', video.id, video.filename,
               CASE WHEN video.status = 'ready' THEN 0 ELSE 1 END
        FROM ${media} AS video
        WHERE video.status <> 'deleted' AND video.poster_media_id IN ${idSet(ids)}
        UNION ALL
        SELECT ${brands.logoMediaId}, 'brand', ${brands.id}, ${brands.name}, ${trashedFlag(brands.deletedAt)}
        FROM ${brands}
        WHERE ${brands.logoMediaId} IN ${idSet(ids)}
        UNION ALL
        SELECT block_file.id, 'product', ${products.id}, ${products.name}, ${trashedFlag(products.deletedAt)}
        FROM ${media} AS block_file
        INNER JOIN ${productContentBlocks} ON ${blockNamesMedia(sql`block_file.id`)}
        INNER JOIN ${products} ON ${products.id} = ${productContentBlocks.productId}
        WHERE block_file.id IN ${idSet(ids)}
        UNION ALL
        SELECT theme_file.id, 'theme', '', NULL, 0
        FROM ${media} AS theme_file
        WHERE theme_file.id IN ${idSet(ids)} AND ${themeNamesMedia(sql`theme_file.id`, sql`theme_file.object_key`)}`);
    // An option value's swatch image (0196): the product it shows on. Its own
    // read, since D1 takes at most five terms in one compound SELECT. A value
    // or option the merchant removed keeps its swatch (brought back, it shows
    // again) but is no use of the file: it never blocks a delete.
    rows.push(...await db.all<UsageRow>(sql`
        SELECT ${productOptionValues.swatchMediaId} AS media_id, 'product' AS kind, ${products.id} AS ref_id,
               ${products.name} AS name, ${trashedFlag(products.deletedAt)} AS trashed
        FROM ${productOptionValues}
        INNER JOIN ${productOptionDefinitions} ON ${productOptionDefinitions.id} = ${productOptionValues.optionDefinitionId}
        INNER JOIN ${products} ON ${products.id} = ${productOptionDefinitions.productId}
        WHERE ${productOptionValues.swatchMediaId} IN ${idSet(ids)}
          AND ${productOptionValues.deletedAt} IS NULL AND ${productOptionDefinitions.deletedAt} IS NULL`));
    // Filter each document source once, not once for every file on the page.
    for (const group of textReferenceGroups()) {
        rows.push(...await db.all<UsageRow>(sql`
            WITH text_references AS MATERIALIZED (${group})
            SELECT k.id AS media_id, t.kind AS kind, t.ref_id AS ref_id, t.name AS name, t.trashed AS trashed
            FROM ${media} AS k
            INNER JOIN text_references AS t ON ${bodyNames(sql`t.body`, sql`k.id`, sql`k.object_key`)}
            WHERE k.id IN ${idSet(ids)}`));
    }
    return rows;
}

/** One entry per place: a product using the file as a photo and in its description is one place. */
function distinctPlaces(rows: readonly UsageRow[]): Map<string, MediaUsageReference & { mediaId: string }> {
    const places = new Map<string, MediaUsageReference & { mediaId: string }>();
    for (const row of rows) {
        const key = `${row.media_id}\u0000${row.kind}\u0000${row.ref_id}`;
        const trashed = Boolean(Number(row.trashed));
        const existing = places.get(key);
        if (existing) {
            existing.trashed ||= trashed;
            continue;
        }
        places.set(key, { mediaId: row.media_id, kind: row.kind, id: row.ref_id || null, name: row.name, trashed });
    }
    return places;
}

function boundedIds(ids: readonly string[]): string[] {
    const unique = [...new Set(ids.filter(Boolean))];
    if (unique.length > MAX_USAGE_IDS) throw new Error(`Media usage reads at most ${MAX_USAGE_IDS} files.`);
    return unique;
}

/** Per-file place counts and order-snapshot flags for one Files page (≤100 ids). */
export async function countMediaUsage(
    db: Database,
    ids: readonly string[],
): Promise<Map<string, { usageCount: number; keptForOrders: boolean }>> {
    const unique = boundedIds(ids);
    const result = new Map(unique.map((id) => [id, { usageCount: 0, keptForOrders: false }]));
    if (!unique.length) return result;
    for (const place of distinctPlaces(await loadUsageRows(db, unique)).values()) {
        const entry = result.get(place.mediaId);
        if (entry) entry.usageCount += 1;
    }
    const ordered = await db.all<{ media_id: string }>(sql`
        SELECT CAST(value AS TEXT) AS media_id FROM json_each(${JSON.stringify(unique)}) AS requested_media
        WHERE EXISTS (SELECT 1 FROM ${orderItems}
            WHERE ${orderItems.productImageMediaId} = CAST(requested_media.value AS TEXT))`);
    for (const row of ordered) {
        const entry = result.get(row.media_id);
        if (entry) entry.keptForOrders = true;
    }
    return result;
}

const KIND_ORDER = new Map<MediaUsageKind, number>(MEDIA_USAGE_KINDS.map((kind, index) => [kind, index]));

/** Where one file is used: distinct places (bounded list) and past order lines. */
export async function loadMediaUsage(db: Database, id: string): Promise<MediaUsage> {
    const places = [...distinctPlaces(await loadUsageRows(db, [id])).values()]
        .map(({ mediaId: _mediaId, ...place }) => place)
        .sort((left, right) =>
            KIND_ORDER.get(left.kind)! - KIND_ORDER.get(right.kind)!
            || (left.name ?? "").localeCompare(right.name ?? "")
            || (left.id ?? "").localeCompare(right.id ?? ""));
    const orders = await db.all<{ total: number }>(sql`
        SELECT count(*) AS total FROM ${orderItems} WHERE ${orderItems.productImageMediaId} = ${id}`);
    return {
        count: places.length,
        references: places.slice(0, MEDIA_USAGE_REFERENCE_LIMIT),
        orderCount: Number(orders[0]?.total ?? 0),
    };
}

/**
 * Atomic guard for the permanent-delete claim: no product photo, live option
 * value's swatch (a removed value or option never blocks it), video cover, brand logo, theme (published or draft), order
 * snapshot or saved text surface (an app's settings, a custom field, a translation) may still point at the file.
 */
export function noMediaUsage(id: string, objectKey: string): SQL {
    const textGuards = textReferenceGroups().map((group) => sql`NOT EXISTS (
        SELECT 1 FROM (${group}) AS t WHERE ${bodyNames(sql`t.body`, sql`${id}`, sql`${objectKey}`)}
    )`);
    return sql`NOT EXISTS (
        SELECT 1 FROM ${productMedia} WHERE ${productMedia.mediaId} = ${id}
    ) AND NOT EXISTS (
        SELECT 1 FROM ${productOptionValues}
        INNER JOIN ${productOptionDefinitions} ON ${productOptionDefinitions.id} = ${productOptionValues.optionDefinitionId}
        WHERE ${productOptionValues.swatchMediaId} = ${id}
          AND ${productOptionValues.deletedAt} IS NULL AND ${productOptionDefinitions.deletedAt} IS NULL
    ) AND NOT EXISTS (
        SELECT 1 FROM ${media} AS video WHERE video.poster_media_id = ${id} AND video.status <> 'deleted'
    ) AND NOT EXISTS (
        SELECT 1 FROM ${orderItems} WHERE ${orderItems.productImageMediaId} = ${id}
    ) AND NOT EXISTS (
        SELECT 1 FROM ${brands} WHERE ${brands.logoMediaId} = ${id}
    ) AND NOT EXISTS (
        SELECT 1 FROM ${productContentBlocks} WHERE ${blockNamesMedia(sql`${id}`)}
    ) AND NOT ${themeNamesMedia(sql`${id}`, sql`${objectKey}`)} AND ${sql.join(textGuards, sql` AND `)}`;
}
