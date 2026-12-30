import { media, productMedia, products } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { storedMediaUrl } from "../../integrations/storage";
import { and, asc, eq, inArray, notInArray, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { deps } from "../../cache-deps";
import type { MediaGround } from "@scalius/shared/media-variants";

export const MAX_PRODUCT_MEDIA_ASSOCIATIONS = 250;
export const PRODUCT_MEDIA_REORDER_OFFSET = 1_000;
export const PRODUCT_MEDIA_QUERY_CHUNK = 90;

/**
 * Retained media (ready or trashed), written as the complement of the two
 * other lifecycle states that the media_status_valid CHECK allows.
 *
 * `status IN ('ready', 'trashed')` is an index equality, and without ANALYZE
 * statistics (D1 has none unless someone runs them) SQLite prefers it over
 * the requested product-id set: it walked every retained media row and
 * probed product_media for each. On a 30k-product catalogue that read
 * 1.5-6.8M rows (0.3-1 s) per call, for any list of 20 cards. NOT IN cannot
 * drive an index, so the product-id set drives the join instead.
 */
export function retainedMediaCondition(column: typeof media.status = media.status) {
    return notInArray(column, ["deleting", "deleted"]);
}

export type ProductMediaProjection = {
    id: string;
    mediaId: string;
    kind: "image" | "video";
    url: string;
    posterMediaId: string | null;
    posterUrl: string | null;
    /** Product-context override only; null keeps Media alt/product-name fallback live. */
    contextualAltText?: string | null;
    altText: string;
    /** The file's name in Files; identifies the item in the dashboard. */
    filename: string;
    caption: string | null;
    width: number | null;
    height: number | null;
    durationMs: number | null;
    isPrimary: boolean;
    sortOrder: number;
    status: "ready" | "trashed";
};

export interface ProductMediaProjectionRow {
    productId: string;
    productName: string;
    id: string;
    mediaId: string;
    kind: "image" | "video";
    objectKey: string;
    variantWidth: number | null;
    ground: MediaGround | null;
    mediaAltText: string | null;
    contextualAltText: string | null;
    /** Dashboard reads only; the storefront and checkout reads leave it out. */
    filename?: string;
    caption: string | null;
    width: number | null;
    height: number | null;
    durationMs: number | null;
    posterMediaId: string | null;
    posterObjectKey: string | null;
    posterVariantWidth: number | null;
    posterGround: MediaGround | null;
    posterKind: "image" | "video" | null;
    posterStatus: "uploading" | "processing" | "ready" | "failed" | "deleting" | "trashed" | null;
    isPrimary: boolean;
    sortOrder: number;
    status: "uploading" | "processing" | "ready" | "failed" | "deleting" | "trashed";
}

export type ProductImageRepresentation = {
    productMediaId: string;
    mediaId: string;
    url: string;
    altText: string;
    source:
        | "featured-image"
        | "featured-video-poster"
        | "ordered-image"
        | "ordered-video-poster";
} | null;

export type SkuImageRepresentation = Exclude<ProductImageRepresentation, null> | {
    productMediaId: string;
    mediaId: string;
    url: string;
    altText: string;
    source: "exact-sku";
} | null;

function ordered(items: readonly ProductMediaProjection[]): ProductMediaProjection[] {
    return [...items].sort((left, right) =>
        left.sortOrder - right.sortOrder || left.id.localeCompare(right.id)
    );
}

/**
 * Resolves one image for image-only catalog surfaces. It deliberately never
 * manufactures a placeholder and never returns a video URL as an image.
 */
export function resolveProductImageRepresentation(
    items: readonly ProductMediaProjection[],
): ProductImageRepresentation {
    const gallery = ordered(items);
    if (gallery.length === 0) return null;
    const featured = gallery.find((item) => item.isPrimary) ?? gallery[0]!;

    if (featured.kind === "image" && featured.url) {
        return {
            productMediaId: featured.id,
            mediaId: featured.mediaId,
            url: featured.url,
            altText: featured.altText,
            source: "featured-image",
        };
    }
    if (featured.kind === "video" && featured.posterMediaId && featured.posterUrl) {
        return {
            productMediaId: featured.id,
            mediaId: featured.posterMediaId,
            url: featured.posterUrl,
            altText: featured.altText,
            source: "featured-video-poster",
        };
    }

    const firstImage = gallery.find((item) => item.kind === "image" && item.url);
    if (firstImage) {
        return {
            productMediaId: firstImage.id,
            mediaId: firstImage.mediaId,
            url: firstImage.url,
            altText: firstImage.altText,
            source: "ordered-image",
        };
    }

    const firstVideoWithPoster = gallery.find((item) =>
        item.kind === "video" && item.posterMediaId && item.posterUrl
    );
    if (!firstVideoWithPoster?.posterMediaId || !firstVideoWithPoster.posterUrl) return null;
    return {
        productMediaId: firstVideoWithPoster.id,
        mediaId: firstVideoWithPoster.posterMediaId,
        url: firstVideoWithPoster.posterUrl,
        altText: firstVideoWithPoster.altText,
        source: "ordered-video-poster",
    };
}

export type ProductCardImages = {
    imageUrl: string | null;
    imageMediaId: string | null;
    imageAlt: string | null;
    /** The next photo in gallery order, for the card's hover swap. Videos are never used. */
    secondaryImageUrl: string | null;
    /**
     * The card photo's width over its height (3 decimals), or null when unknown
     * (a video poster, a file without dimensions). A card box of another shape
     * draws a photo far from its own whole instead of cropping it.
     */
    imageAspect: number | null;
};

function aspectOf(item: ProductMediaProjection | undefined): number | null {
    const width = Number(item?.width);
    const height = Number(item?.height);
    return width > 0 && height > 0 ? Math.round((width / height) * 1000) / 1000 : null;
}

/**
 * The images a product card shows: the same primary representation as every
 * other image-only surface, plus the first other photo in gallery order. In a
 * listing filtered by a colour, that colour's photo (`chosenImageId`) alone:
 * the hover swap would show another colour.
 */
export function resolveProductCardImages(items: readonly ProductMediaProjection[], chosenImageId?: string | null): ProductCardImages {
    const chosen = chosenImageId ? items.find((item) => item.id === chosenImageId && item.kind === "image" && item.url) : undefined;
    if (chosen) return { imageUrl: chosen.url, imageMediaId: chosen.mediaId, imageAlt: chosen.altText, secondaryImageUrl: null, imageAspect: aspectOf(chosen) };
    const primary = resolveProductImageRepresentation(items);
    const secondary = primary
        ? ordered(items).find((item) =>
            item.kind === "image"
            && item.url
            && item.id !== primary.productMediaId
            && item.mediaId !== primary.mediaId
        )
        : undefined;
    return {
        imageUrl: primary?.url ?? null,
        imageMediaId: primary?.mediaId ?? null,
        imageAlt: primary?.altText ?? null,
        secondaryImageUrl: secondary?.url ?? null,
        imageAspect: primary && (primary.source === "featured-image" || primary.source === "ordered-image")
            ? aspectOf(items.find((item) => item.id === primary.productMediaId))
            : null,
    };
}

/**
 * The media rows whose facts decide a card's images (`resolveProductCardImages`):
 * the featured item and every item in gallery order up to the last one the
 * resolution looked at, with their posters. Items after the secondary photo
 * never change the card, so a long gallery costs its card two or three keys.
 * Gallery order and the primary flag are `product_media` facts (`p:` keys).
 */
export function productCardImageMediaIds(items: readonly ProductMediaProjection[]): string[] {
    const gallery = ordered(items);
    if (gallery.length === 0) return [];
    const primary = resolveProductImageRepresentation(gallery);
    const secondary = primary
        ? gallery.findIndex((item) =>
            item.kind === "image"
            && item.url
            && item.id !== primary.productMediaId
            && item.mediaId !== primary.mediaId
        )
        : -1;
    const primaryIndex = primary ? gallery.findIndex((item) => item.id === primary.productMediaId) : -1;
    const last = secondary === -1 ? gallery.length - 1 : Math.max(secondary, primaryIndex);
    const featured = gallery.find((item) => item.isPrimary) ?? gallery[0]!;
    return productGalleryMediaIds([featured, ...gallery.slice(0, last + 1)]);
}

/** Every media row (and usable poster) a gallery shows. */
export function productGalleryMediaIds(items: readonly ProductMediaProjection[]): string[] {
    const ids = new Set<string>();
    for (const item of items) {
        ids.add(item.mediaId);
        if (item.posterMediaId) ids.add(item.posterMediaId);
    }
    return [...ids];
}

/** Exact SKU image wins; NULL or a missing/corrupt exact row uses the product image. */
export function resolveSkuImageRepresentation(
    items: readonly ProductMediaProjection[],
    imageId: string | null,
): SkuImageRepresentation {
    if (imageId) {
        const exact = items.find((item) => item.id === imageId && item.kind === "image");
        if (exact?.url) {
            return {
                productMediaId: exact.id,
                mediaId: exact.mediaId,
                url: exact.url,
                altText: exact.altText,
                source: "exact-sku",
            };
        }
    }
    return resolveProductImageRepresentation(items);
}

/**
 * Every retained gallery row of the given products. `productIds` is a list,
 * or a query selecting product ids: a read that knows its products only in
 * SQL (the homepage's "newest 12") reads their media in the same D1 batch
 * instead of a later round trip.
 */
export function selectProductMediaProjectionRows(
    db: Database,
    productIds: readonly string[] | SQLWrapper,
) {
    const productScope = Array.isArray(productIds)
        ? sql`${productMedia.productId} IN (
                SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(
                    [...new Set(productIds.map((id) => id.trim()).filter(Boolean))],
                )})
            )`
        : inArray(productMedia.productId, productIds as SQLWrapper);
    const poster = alias(media, "product_media_poster");
    return db
        .select({
            productId: productMedia.productId,
            productName: products.name,
            id: productMedia.id,
            mediaId: productMedia.mediaId,
            kind: media.kind,
            objectKey: media.objectKey,
            variantWidth: media.variantWidth,
            ground: media.ground,
            mediaAltText: media.altText,
            contextualAltText: sql<string | null>`${productMedia.altText}`
                .as("product_media_contextual_alt_text"),
            filename: media.filename,
            caption: media.caption,
            width: media.width,
            height: media.height,
            durationMs: media.durationMs,
            posterMediaId: sql<string | null>`${poster.id}`
                .as("product_media_poster_id"),
            posterObjectKey: sql<string | null>`${poster.objectKey}`
                .as("product_media_poster_object_key"),
            posterVariantWidth: sql<number | null>`${poster.variantWidth}`
                .as("product_media_poster_variant_width"),
            posterGround: sql<MediaGround | null>`${poster.ground}`
                .as("product_media_poster_ground"),
            posterKind: sql<"image" | "video" | null>`${poster.kind}`
                .as("product_media_poster_kind"),
            posterStatus: sql<ProductMediaProjectionRow["posterStatus"]>`${poster.status}`
                .as("product_media_poster_status"),
            isPrimary: productMedia.isPrimary,
            sortOrder: productMedia.sortOrder,
            status: sql<ProductMediaProjectionRow["status"]>`${media.status}`
                .as("product_media_status"),
        })
        .from(productMedia)
        .innerJoin(products, eq(products.id, productMedia.productId))
        .innerJoin(media, eq(media.id, productMedia.mediaId))
        .leftJoin(poster, eq(poster.id, media.posterMediaId))
        .where(and(productScope, retainedMediaCondition()))
        .orderBy(asc(productMedia.productId), asc(productMedia.sortOrder), asc(productMedia.id));
}

/**
 * Checkout needs one exact SKU image plus the deterministic product fallback,
 * not every gallery association. These correlated candidates preserve the
 * shared resolver's precedence while bounding the result independently of a
 * merchant's gallery size.
 */
export function selectCheckoutProductMediaProjectionRows(
    db: Database,
    productIds: readonly string[],
    variantIds: readonly string[],
) {
    const uniqueProductIds = [...new Set(productIds.map((id) => id.trim()).filter(Boolean))];
    const uniqueVariantIds = [...new Set(variantIds.map((id) => id.trim()).filter(Boolean))];
    const variantIdSet = JSON.stringify(uniqueVariantIds);
    // A kit line is ordered as its components (products/kits.ts): their pictures too.
    const kitComponents = sql`SELECT kit_component.component_variant_id FROM variant_components AS kit_component
        WHERE kit_component.kit_variant_id IN (SELECT CAST(value AS TEXT) FROM json_each(${variantIdSet}))`;
    return selectSkuMediaProjectionRows(db, {
        productIds: sql`SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(uniqueProductIds)})
            UNION SELECT kit_component_sku.product_id FROM product_variants AS kit_component_sku WHERE kit_component_sku.id IN (${kitComponents})`,
        variantIds: sql`SELECT CAST(value AS TEXT) FROM json_each(${variantIdSet}) UNION ${kitComponents}`,
    });
}

/**
 * `selectCheckoutProductMediaProjectionRows` for products and SKUs a
 * subquery names (each a `SELECT <id>` statement), so a read that finds its
 * SKUs in the same statement (a product page's kits and placed offers) needs
 * no round trip of its own for their pictures.
 */
export function selectSkuMediaProjectionRows(
    db: Database,
    scope: { productIds: SQL; variantIds: SQL },
) {
    const poster = alias(media, "product_media_poster");
    return db
        .select({
            productId: productMedia.productId,
            productName: products.name,
            id: productMedia.id,
            mediaId: productMedia.mediaId,
            kind: media.kind,
            objectKey: media.objectKey,
            variantWidth: media.variantWidth,
            ground: media.ground,
            mediaAltText: media.altText,
            contextualAltText: sql<string | null>`${productMedia.altText}`
                .as("product_media_contextual_alt_text"),
            caption: media.caption,
            width: media.width,
            height: media.height,
            durationMs: media.durationMs,
            posterMediaId: sql<string | null>`${poster.id}`
                .as("product_media_poster_id"),
            posterObjectKey: sql<string | null>`${poster.objectKey}`
                .as("product_media_poster_object_key"),
            posterVariantWidth: sql<number | null>`${poster.variantWidth}`
                .as("product_media_poster_variant_width"),
            posterGround: sql<MediaGround | null>`${poster.ground}`
                .as("product_media_poster_ground"),
            posterKind: sql<"image" | "video" | null>`${poster.kind}`
                .as("product_media_poster_kind"),
            posterStatus: sql<ProductMediaProjectionRow["posterStatus"]>`${poster.status}`
                .as("product_media_poster_status"),
            isPrimary: productMedia.isPrimary,
            sortOrder: productMedia.sortOrder,
            status: sql<ProductMediaProjectionRow["status"]>`${media.status}`
                .as("product_media_status"),
        })
        .from(productMedia)
        .innerJoin(products, eq(products.id, productMedia.productId))
        .innerJoin(media, eq(media.id, productMedia.mediaId))
        .leftJoin(poster, eq(poster.id, media.posterMediaId))
        .where(and(
            sql`${productMedia.productId} IN (${scope.productIds})`,
            retainedMediaCondition(),
            sql`(
                ${productMedia.id} IN (
                    SELECT pv.image_id
                    FROM product_variants AS pv
                    WHERE pv.id IN (${scope.variantIds})
                      AND pv.deleted_at IS NULL
                      AND pv.image_id IS NOT NULL
                )
                OR ${productMedia.isPrimary} = 1
                OR ${productMedia.id} = (
                    SELECT pm_first.id
                    FROM product_media AS pm_first
                    INNER JOIN media AS m_first ON m_first.id = pm_first.media_id
                    WHERE pm_first.product_id = ${productMedia.productId}
                      AND m_first.status IN ('ready', 'trashed')
                    ORDER BY pm_first.sort_order, pm_first.id
                    LIMIT 1
                )
                OR ${productMedia.id} = (
                    SELECT pm_image.id
                    FROM product_media AS pm_image
                    INNER JOIN media AS m_image ON m_image.id = pm_image.media_id
                    WHERE pm_image.product_id = ${productMedia.productId}
                      AND m_image.status IN ('ready', 'trashed')
                      AND m_image.kind = 'image'
                    ORDER BY pm_image.sort_order, pm_image.id
                    LIMIT 1
                )
                OR ${productMedia.id} = (
                    SELECT pm_video.id
                    FROM product_media AS pm_video
                    INNER JOIN media AS m_video ON m_video.id = pm_video.media_id
                    INNER JOIN media AS poster_video ON poster_video.id = m_video.poster_media_id
                    WHERE pm_video.product_id = ${productMedia.productId}
                      AND m_video.status IN ('ready', 'trashed')
                      AND m_video.kind = 'video'
                      AND poster_video.kind = 'image'
                      AND poster_video.status IN ('ready', 'trashed')
                    ORDER BY pm_video.sort_order, pm_video.id
                    LIMIT 1
                )
            )`,
        ))
        .orderBy(asc(productMedia.productId), asc(productMedia.sortOrder), asc(productMedia.id));
}

export function resolveProductMediaProjectionRows(
    rows: readonly ProductMediaProjectionRow[],
): Map<string, ProductMediaProjection[]> {
    const result = new Map<string, ProductMediaProjection[]>();
    for (const row of rows) {
        // A row whose key cannot be published stays out of the projection
        // (declared by storedMediaUrl): a read of a hidden product's gallery,
        // or of items past a card's photos, never fails or changes for it.
        const url = storedMediaUrl(row.mediaId, row.objectKey, row.variantWidth, row.ground);
        if (url === null) continue;
        const posterUrl = row.posterMediaId
            && row.posterKind === "image"
            && (row.posterStatus === "ready" || row.posterStatus === "trashed")
            ? storedMediaUrl(row.posterMediaId, row.posterObjectKey, row.posterVariantWidth, row.posterGround)
            : null;
        const posterIsUsable = posterUrl !== null;
        // A poster that is not usable yet (still processing) stays out of
        // the projection; the output changes when its own row does.
        if (row.posterMediaId && !posterIsUsable) deps.media(row.posterMediaId);
        const projection: ProductMediaProjection = {
            id: row.id,
            mediaId: row.mediaId,
            kind: row.kind,
            url,
            posterMediaId: posterIsUsable ? row.posterMediaId : null,
            posterUrl,
            contextualAltText: row.contextualAltText,
            altText: row.contextualAltText ?? row.mediaAltText ?? row.productName,
            filename: row.filename ?? "",
            caption: row.caption,
            width: row.width,
            height: row.height,
            durationMs: row.durationMs,
            isPrimary: row.isPrimary,
            sortOrder: row.sortOrder,
            status: row.status as "ready" | "trashed",
        };
        const current = result.get(row.productId) ?? [];
        current.push(projection);
        result.set(row.productId, current);
    }
    return result;
}

/**
 * Loads ordered product associations and poster assets in bounded sequential
 * waves. Existing ready or trashed references remain usable; deleting/deleted
 * assets are excluded from buyer/admin projections.
 */
export async function loadProductMediaProjections(
    db: Database,
    productIds: readonly string[],
): Promise<Map<string, ProductMediaProjection[]>> {
    const uniqueIds = [...new Set(productIds.map((id) => id.trim()).filter(Boolean))];
    const result = new Map<string, ProductMediaProjection[]>();

    for (let index = 0; index < uniqueIds.length; index += PRODUCT_MEDIA_QUERY_CHUNK) {
        const chunk = uniqueIds.slice(index, index + PRODUCT_MEDIA_QUERY_CHUNK);
        const chunkResult = resolveProductMediaProjectionRows(
            await selectProductMediaProjectionRows(db, chunk) as ProductMediaProjectionRow[],
        );
        for (const [productId, projections] of chunkResult) {
            result.set(productId, [...(result.get(productId) ?? []), ...projections]);
        }
    }
    return result;
}
