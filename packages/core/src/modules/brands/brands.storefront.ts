import { SITEMAP_PAGE_SIZE, sitemapPageBounds, sitemapPagination, type SitemapPageOptions } from "@scalius/shared/sitemap-pagination";
// Buyer-facing brand reads: the brand page, the brand list (brand wall,
// agents) and the brand sitemap. Only published, live brands are public;
// a draft or trashed brand shows nowhere, and products that point at it
// simply show no brand (never a placeholder).

import {
    NAME_FIELDS,
    localizedSlugSql,
    localizedSlugsSql,
    parseLocalizedSlugs,
    translateRow,
    translateRows,
    translationColumns,
    type TranslationScope,
} from "../translations";
import { brands, media } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { and, asc, eq, isNull, notInArray, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { storedMediaUrl } from "../../integrations/storage";
import { deps } from "../../cache-deps";
import {
  presentStorefrontCustomFields,
  selectStorefrontCustomFieldRows,
  type StorefrontCustomFieldRow,
} from "../custom-fields";
import { mediaMarkSql } from "../media-references";
import type { MediaMark } from "@scalius/shared/media-variants";

export const PUBLIC_BRAND_PAGE_LIMIT = 100;
/** Brand URLs one sitemap document lists at most (the sitemap protocol allows 50k). */
export const BRAND_SITEMAP_LIMIT = SITEMAP_PAGE_SIZE;

/** A brand buyers may see: published and not in trash. */
export function publicBrandConditions(): SQL[] {
    return [eq(brands.status, "published"), isNull(brands.deletedAt)];
}

/** The join condition for a product's public brand (`products.brand_id`). */
export function publicBrandJoinCondition(productBrandColumn: SQLWrapper): SQL {
    return and(sql`${brands.id} = ${productBrandColumn}`, ...publicBrandConditions())!;
}

/** Logo columns for a query that left-joins `media` on `brands.logo_media_id`. */
export function brandLogoJoinCondition(): SQL {
    return and(
        eq(media.id, brands.logoMediaId),
        eq(media.kind, "image"),
        notInArray(media.status, ["deleting", "deleted"]),
    )!;
}

/**
 * Aliased, so a batched read (whose rows D1 returns keyed by column name)
 * never lets `media.id` shadow `brands.id`.
 */
export const brandLogoColumns = {
    logoMediaId: sql<string | null>`${media.id}`.as("brand_logo_media_id"),
    logoObjectKey: sql<string | null>`${media.objectKey}`.as("brand_logo_object_key"),
    logoVariantWidth: sql<number | null>`${media.variantWidth}`.as("brand_logo_variant_width"),
    logoMark: mediaMarkSql().as("brand_logo_mark"),
    logoAltText: sql<string | null>`${media.altText}`.as("brand_logo_alt_text"),
    logoWidth: sql<number | null>`${media.width}`.as("brand_logo_width"),
    logoHeight: sql<number | null>`${media.height}`.as("brand_logo_height"),
};

/**
 * The brand's own logo reference, joined or not: a logo file that is not
 * usable yet still decides the output once it becomes ready.
 */
const brandLogoSourceColumn = sql<string | null>`${brands.logoMediaId}`.as("brand_logo_source_media_id");

export type BrandLogoRow = {
    logoMediaId: string | null;
    logoObjectKey: string | null;
    logoVariantWidth: number | null;
    logoMark: MediaMark | null;
    logoAltText: string | null;
    logoWidth: number | null;
    logoHeight: number | null;
};

export type BrandLogo = {
    mediaId: string;
    url: string;
    alt: string;
    width: number | null;
    height: number | null;
};

export function presentBrandLogo(row: BrandLogoRow, brandName: string): BrandLogo | null {
    if (!row.logoMediaId || !row.logoObjectKey) return null;
    const url = storedMediaUrl(row.logoMediaId, row.logoObjectKey, row.logoVariantWidth, row.logoMark);
    if (url === null) return null;
    return {
        mediaId: row.logoMediaId,
        url,
        alt: row.logoAltText?.trim() || brandName,
        width: row.logoWidth,
        height: row.logoHeight,
    };
}

function toIso(value: number | null | undefined): string | null {
    return value ? new Date(Number(value) * 1000).toISOString() : null;
}

/**
 * The published brand a handle names: its source handle first, else a
 * localized handle (the page's language first, else any).
 */
function publicBrandIdBySlug(slug: string, translation: TranslationScope | null) {
    return sql`coalesce(
        (SELECT source_brand.id FROM ${brands} AS source_brand WHERE source_brand.slug = ${slug}),
        (SELECT brand_handle.resource_id FROM localized_slugs AS brand_handle
         WHERE brand_handle.resource_type = 'brand' AND brand_handle.slug = ${slug}
         ORDER BY brand_handle.locale = ${sql.raw(`'${translation?.locale ?? ""}'`)} DESC, brand_handle.locale LIMIT 1)
    )`;
}

/** A brand's translated text (MARKETS-DESIGN D9). */
const BRAND_FIELDS = { name: "name", description: "description", metaTitle: "metaTitle", metaDescription: "metaDescription" } as const;

/** The brand page's record: published, live, with its logo and storefront-visible custom fields (one round trip). */
export async function getPublicBrandBySlug(db: Database, slug: string, translation: TranslationScope | null = null) {
    const brandId = publicBrandIdBySlug(slug, translation);
    const [rows, customFieldRows] = await db.batch([db
        .select({
            // Its handle in every language (hreflang alternates), at the root too.
            localizedSlugs: localizedSlugsSql("brand", brands.id),
            ...translationColumns(translation, "brand", brands.id),
            id: brands.id,
            name: brands.name,
            slug: brands.slug,
            description: brands.description,
            metaTitle: brands.metaTitle,
            metaDescription: brands.metaDescription,
            canonicalPath: brands.canonicalPath,
            noIndex: brands.noIndex,
            excludeFromSitemap: brands.excludeFromSitemap,
            layout: brands.layout,
            createdAt: sql<number>`CAST(${brands.createdAt} AS INTEGER)`,
            updatedAt: sql<number>`CAST(${brands.updatedAt} AS INTEGER)`,
            ...brandLogoColumns,
            logoSourceMediaId: brandLogoSourceColumn,
        })
        .from(brands)
        .leftJoin(media, brandLogoJoinCondition())
        .where(and(sql`${brands.id} = ${brandId}`, ...publicBrandConditions()))
        .limit(1),
    selectStorefrontCustomFieldRows(db, "brand", sql`(
        SELECT ${brands.id} FROM ${brands} WHERE ${and(sql`${brands.id} = ${brandId}`, ...publicBrandConditions())} LIMIT 1
    )`),
    ]);
    const read = rows[0];
    if (!read) {
        // Any brand can take this slug or be published under it, or a localized handle name it.
        deps.anyBrand();
        deps.localizedSlugSpace("brand");
        return null;
    }
    const row = translateRow(translation, "brand", read, BRAND_FIELDS)!;
    const {
        logoMediaId, logoObjectKey, logoVariantWidth, logoMark, logoAltText, logoWidth, logoHeight,
        logoSourceMediaId, createdAt, updatedAt, localizedSlugs: localizedSlugsText, ...brand
    } = row;
    deps.brand(brand.id);
    deps.resourceHandles(translation !== null, "brand", brand.id);
    // Found by a localized handle: another brand can take that handle in the page's language.
    if (read.slug !== slug) deps.localizedSlugSpace("brand");
    deps.media(logoSourceMediaId);
    const alternateSlugs = parseLocalizedSlugs(localizedSlugsText);
    return {
        ...brand,
        /** The brand's handle by language (`localized_slugs`) and its source handle; absent without a localized handle. */
        ...(Object.keys(alternateSlugs).length > 0 ? { localizedSlugs: alternateSlugs, sourceSlug: read.slug } : {}),
        logo: presentBrandLogo({ logoMediaId, logoObjectKey, logoVariantWidth, logoMark, logoAltText, logoWidth, logoHeight }, brand.name),
        /** Storefront-visible custom fields, in the merchant's order. */
        customFields: presentStorefrontCustomFields(customFieldRows as StorefrontCustomFieldRow[]),
        createdAt: toIso(createdAt),
        updatedAt: toIso(updatedAt),
    };
}

/** One page of public brands in merchant order (sort order, then name): the brand wall and agents. */
export async function listPublicBrands(
    db: Database,
    options: { page?: number; limit?: number; translation?: TranslationScope | null } = {},
) {
    const translation = options.translation ?? null;
    const page = Number.isSafeInteger(options.page) && Number(options.page) > 0 ? Number(options.page) : 1;
    const limit = Number.isSafeInteger(options.limit)
        ? Math.min(Math.max(Number(options.limit), 1), PUBLIC_BRAND_PAGE_LIMIT)
        : 24;
    const where = and(...publicBrandConditions());
    const [counts, rows] = await db.batch([
        db.select({ count: sql<number>`count(*)` }).from(brands).where(where),
        db
            .select({
                id: brands.id,
                name: brands.name,
                slug: brands.slug,
                canonicalPath: brands.canonicalPath,
                ...translationColumns(translation, "brand", brands.id),
                ...brandLogoColumns,
                logoSourceMediaId: brandLogoSourceColumn,
            })
            .from(brands)
            .leftJoin(media, brandLogoJoinCondition())
            .where(where)
            .orderBy(asc(brands.sortOrder), asc(brands.name), asc(brands.id))
            .limit(limit)
            .offset((page - 1) * limit),
    ]);
    const total = Number(counts[0]?.count ?? 0);
    // Which brands are published and in what order, and each logo file.
    deps.anyBrand();
    deps.mediaItems(rows.map((row) => row.logoSourceMediaId));
    return {
        brands: translateRows(translation, "brand", rows, NAME_FIELDS).map(({ logoMediaId, logoObjectKey, logoVariantWidth, logoMark, logoAltText, logoWidth, logoHeight, logoSourceMediaId: _logoSource, ...brand }) => ({
            ...brand,
            logo: presentBrandLogo({ logoMediaId, logoObjectKey, logoVariantWidth, logoMark, logoAltText, logoWidth, logoHeight }, brand.name),
        })),
        pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
}

/**
 * Brand pages for XML discovery: published, live, not `noIndex` and not
 * `excludeFromSitemap`, filtered before the limit (never after a page read).
 */
export async function getPublicBrandSitemapEntries(db: Database, params: SitemapPageOptions = {}, translation: TranslationScope | null = null) {
    const { page, limit, offset } = sitemapPageBounds(params);
    deps.anyBrand();
    // A presence's sitemap: each brand at its handle in the presence's language.
    if (translation) deps.localizedSlugs("brand", translation.locale);
    const conditions = and(
        ...publicBrandConditions(),
        eq(brands.noIndex, false),
        eq(brands.excludeFromSitemap, false),
    );
    const [rows, count] = await Promise.all([db
        .select({
            slug: brands.slug,
            ...(translation ? { trSlug: localizedSlugSql(translation, "brand", brands.id) } : {}),
            canonicalPath: brands.canonicalPath,
            updatedAt: sql<number>`CAST(${brands.updatedAt} AS INTEGER)`,
        })
        .from(brands)
        .where(conditions)
        .orderBy(asc(brands.sortOrder), asc(brands.name), asc(brands.id))
        .limit(limit)
        .offset(offset)
        .all(),
        db.select({ count: sql<number>`count(*)` }).from(brands).where(conditions).get(),
    ]);
    return {
        pagination: sitemapPagination(page, limit, Number(count?.count ?? 0)),
        brands: rows.map(({ trSlug, ...row }: typeof rows[number] & { trSlug?: string | null }) => ({ ...row, slug: trSlug || row.slug, updatedAt: toIso(row.updatedAt) })),
    };
}
