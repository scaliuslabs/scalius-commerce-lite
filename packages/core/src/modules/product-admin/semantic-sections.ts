import type { BatchItem } from "drizzle-orm/batch";
import { storeCurrencyCodeSql, storeDecimalPlacesFromCode } from "../settings";
import { readStoreCurrency } from "../markets";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { isBatchGuardError, type Database } from "@scalius/database/client";
import {
    brands,
    categories,
    media,
    productAttributeValues,
    productBundles,
    productContentBlocks,
    productMedia,
    productOptionDefinitions,
    productOptionValues,
    productRichContent,
    products,
    productVariantOptionValues,
    productVariants,
    salesChannels,
} from "@scalius/database/schema";
import { AppError, ValidationError } from "@scalius/core/errors";
import {
    isValidResourceCanonicalPath,
    normalizeCanonicalPathInput,
} from "@scalius/shared/seo-canonical";
import { PRODUCT_CONDITION_VALUES } from "@scalius/shared/product-condition";
import { ATTRIBUTE_VALUE_MAX_LENGTH } from "@scalius/shared/catalog-attributes";
import { MAX_MAJOR_AMOUNT } from "@scalius/shared/money";
import { searchTextWithNames } from "../../search";
import { sanitizeRichText } from "../../utils/rich-text";
import { templateAssignmentSchema } from "@scalius/shared/catalog-tree";
import {
  buildProductBundleReplaceStatements,
  buildProductContentBlockReplaceStatements,
  catalogPriceColumns,
  defaultProductSkuValues,
  MAX_PRODUCT_MEDIA_ASSOCIATIONS,
  presentCatalogPrice,
  PRODUCT_CONTENT_BLOCK_MEDIA_GUARD,
  PRODUCT_CONTENT_BLOCK_MEDIA_UNAVAILABLE_MESSAGE,
  productBundleTierInputListSchema,
  productContentBlockInputListSchema,
  readProductBundleSection,
  readProductContentBlockChunk,
  readProductContentBlockSection,
  readStoreDecimalPlaces,
  parsePublishedChannelIds,
  publishedChannelIdsSql,
  buildUrlRedirectStatements,
  productPath,
  setProductChannelsStatements,
  optionValueSwatch,
  optionValueSwatchColumns,
} from "../products";
import { isSalesChannelId } from "@scalius/shared/sales-channels";
import { executeProductAggregateMutationBatch } from "./aggregate-revision";
import { prepareProductAttributeValueRows, type ProductAttributeAssignment } from "../attributes";
import {
    buildProductKitReplaceStatements,
    buildProductPageOffersReplaceStatements,
    productKitPatchFields,
    productPageOffersPatchFields,
    readProductKitsSection,
    readProductPageOffersSection,
} from "./kits";
import { planProductMediaSection, productMediaFromMediaIds, updateProductMediaSection } from "./write";
import { createFreeShippingProfileStatement, resolveProductShippingProfile } from "./shipping-profile";
import {
    PRODUCT_NAME_MAX_LENGTH,
    productBrandIdSchema,
    productMediaAssociationIdSchema,
    productMediaInputSchema,
} from "./validation";
import { z } from "zod";
import { majorMoney } from "@scalius/shared/money-field";

export const PRODUCT_SEMANTIC_TEXT_CHUNK_MAX = 12_000;
export const PRODUCT_SEMANTIC_RESULT_MAX_BYTES = 60 * 1024;
const PRODUCT_SEMANTIC_VARIANT_PAGE_MAX = 10;
const PRODUCT_SEMANTIC_MEDIA_PAGE_MAX = 20;
const PRODUCT_SEMANTIC_LIST_PAGE_MAX = 50;

export const productSemanticSectionSchema = z.enum([
    "base",
    "text",
    "media",
    "attributes",
    "additional_info",
    "additional_info_text",
    "options",
    "variants",
    "content_blocks",
    "content_block",
    "template",
    "bundles",
    "kits",
    "page_offers",
]);

export const productSemanticSectionQuerySchema = z.object({
    offset: z.coerce.number().int().min(0).max(300_000).default(0),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    field: z.enum(["description", "metaTitle", "metaDescription", "title", "content"]).optional(),
    itemId: z.string().trim().min(1).max(180).optional(),
});

const canonicalPathPatchSchema = z
    .string()
    .nullable()
    .transform((value) => normalizeCanonicalPathInput(value))
    .refine(
        (value) => value === null || isValidResourceCanonicalPath("product", value),
        { message: "Canonical path must be a product route such as /products/main-shoe." },
    )
    .optional();

const productBasePatchSchema = z.object({
    name: z.string().trim().min(1).max(PRODUCT_NAME_MAX_LENGTH).optional(),
    price: majorMoney(z.number().min(0).max(MAX_MAJOR_AMOUNT)).optional(),
    categoryId: z.string().min(1).nullable().optional(),
    brandId: productBrandIdSchema.optional(),
    isActive: z.boolean().optional(),
    discountType: z.enum(["percentage", "flat"]).optional(),
    discountPercentage: z.number().min(0).max(100).nullable().optional(),
    discountAmount: majorMoney(z.number().min(0).max(MAX_MAJOR_AMOUNT)).nullable().optional(),
    /** The product's shipping profile; null: the default profile. */
    shippingProfileId: z.string().trim().min(1).max(128).nullable().optional(),
    /** Deprecated: use `shippingProfileId`. True puts the product in the free-delivery profile. */
    freeDelivery: z.boolean().optional(),
    canonicalPath: canonicalPathPatchSchema,
    noIndex: z.boolean().optional(),
    excludeFromSitemap: z.boolean().optional(),
    productCondition: z.enum(PRODUCT_CONDITION_VALUES).nullable().optional(),
    slug: z.string().min(3).max(100).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).optional(),
    /** With a new slug: the old product address leads to the new one (a URL redirect). On unless false. */
    redirectOldUrl: z.boolean().optional(),
    /** Shows the store's EMI line (when the store has EMI plans). Informational only. */
    emiEligible: z.boolean().optional(),
    /** Whole-field replacements, saved in the same write (the `text` section edits a range). */
    description: z.string().min(10).nullable().optional(),
    metaTitle: z.string().max(PRODUCT_SEMANTIC_TEXT_CHUNK_MAX).nullable().optional(),
    metaDescription: z.string().max(PRODUCT_SEMANTIC_TEXT_CHUNK_MAX).nullable().optional()
        .refine((value) => !value?.includes("<!--variant_images:"), "Legacy variant-image metadata is not allowed. Assign images directly to SKUs."),
}).refine(
    (patch) => Object.values(patch).some((value) => value !== undefined),
    "Provide at least one base field.",
);

const productAttributeAssignmentsSchema = z.array(z.object({
    attributeId: z.string().trim().min(1).max(100),
    value: z.string().trim().min(1).max(ATTRIBUTE_VALUE_MAX_LENGTH),
})).max(90).superRefine((assignments, context) => {
    const ids = new Set<string>();
    assignments.forEach((assignment, index) => {
        const identity = assignment.attributeId.toLowerCase();
        if (ids.has(identity)) {
            context.addIssue({
                code: "custom",
                path: [index, "attributeId"],
                message: "Each attribute can be assigned only once.",
            });
        }
        ids.add(identity);
    });
});

const productRichContentIdSchema = z.string()
    .trim()
    .min(10)
    .max(180)
    .regex(/^prc_[A-Za-z0-9_-]+$/u, "Additional information item ID is invalid.");

const boundedTextRangeSchema = {
    offset: z.number().int().min(0).max(100_000),
    deleteCount: z.number().int().min(0).max(100_000),
    value: z.string().max(PRODUCT_SEMANTIC_TEXT_CHUNK_MAX).nullable(),
} as const;

export const productSemanticSectionPatchSchema = z.discriminatedUnion("section", [
    z.object({
        section: z.literal("base"),
        expectedAggregateRevision: z.number().int().min(1),
        patch: productBasePatchSchema,
    }),
    z.object({
        section: z.literal("text"),
        expectedAggregateRevision: z.number().int().min(1),
        field: z.enum(["description", "metaTitle", "metaDescription"]),
        ...boundedTextRangeSchema,
    }).superRefine((input, context) => {
        if (input.value === null && (input.offset !== 0 || input.deleteCount !== 0)) {
            context.addIssue({
                code: "custom",
                path: ["value"],
                message: "Use offset 0 and deleteCount 0 when setting a text field to null.",
            });
        }
    }),
    z.object({
        section: z.literal("media"),
        expectedAggregateRevision: z.number().int().min(1),
        media: productMediaInputSchema,
        acknowledgedSkuImageRemovalIds: z.array(productMediaAssociationIdSchema)
            .max(MAX_PRODUCT_MEDIA_ASSOCIATIONS)
            .optional(),
    }),
    z.object({
        section: z.literal("attributes"),
        expectedAggregateRevision: z.number().int().min(1),
        attributes: productAttributeAssignmentsSchema,
    }),
    z.object({
        section: z.literal("additional_info"),
        expectedAggregateRevision: z.number().int().min(1),
        action: z.enum(["create", "delete", "set_sort_order"]),
        itemId: productRichContentIdSchema,
        title: z.string().trim().min(1).max(PRODUCT_SEMANTIC_TEXT_CHUNK_MAX).optional(),
        content: z.string().trim().min(1).max(PRODUCT_SEMANTIC_TEXT_CHUNK_MAX).optional(),
        sortOrder: z.number().int().optional(),
    }).superRefine((input, context) => {
        if (input.action === "create" && (!input.title || !input.content || input.sortOrder === undefined)) {
            context.addIssue({
                code: "custom",
                message: "title, content, and sortOrder are required when creating an item.",
            });
        }
        if (input.action === "set_sort_order" && input.sortOrder === undefined) {
            context.addIssue({ code: "custom", path: ["sortOrder"], message: "sortOrder is required." });
        }
    }),
    z.object({
        section: z.literal("additional_info_text"),
        expectedAggregateRevision: z.number().int().min(1),
        itemId: productRichContentIdSchema,
        field: z.enum(["title", "content"]),
        offset: z.number().int().min(0).max(100_000),
        deleteCount: z.number().int().min(0).max(100_000),
        value: z.string().max(PRODUCT_SEMANTIC_TEXT_CHUNK_MAX),
    }),
    z.object({
        section: z.literal("content_blocks"),
        expectedAggregateRevision: z.number().int().min(1),
        /** Every editable block, in page order within each placement; legacy tabs stay as they are. */
        blocks: productContentBlockInputListSchema,
    }),
    z.object({
        section: z.literal("template"),
        expectedAggregateRevision: z.number().int().min(1),
        /** A product page template id from the theme, or null for the theme's default product page. */
        pageTemplate: templateAssignmentSchema,
    }),
    z.object({
        section: z.literal("bundles"),
        expectedAggregateRevision: z.number().int().min(1),
        /** Every tier, in display order; an empty list removes them all. */
        tiers: productBundleTierInputListSchema,
    }),
    z.object({
        section: z.literal("kits"),
        expectedAggregateRevision: z.number().int().min(1),
        ...productKitPatchFields,
    }),
    z.object({
        section: z.literal("page_offers"),
        expectedAggregateRevision: z.number().int().min(1),
        ...productPageOffersPatchFields,
    }),
]);

export type ProductSemanticSection = z.infer<typeof productSemanticSectionSchema>;
export type ProductSemanticSectionQuery = z.infer<typeof productSemanticSectionQuerySchema>;
export type ProductSemanticSectionPatch = z.infer<typeof productSemanticSectionPatchSchema>;
type ProductBasePatch = Extract<ProductSemanticSectionPatch, { section: "base" }>["patch"];
type ProductTextField = "description" | "metaTitle" | "metaDescription";
type SQLiteBatchItem = BatchItem<"sqlite">;

function chunkResult(value: string | null, totalCharacters: number, offset: number) {
    const text = value ?? "";
    // Counted as the database counts them (`substr`, `length`): an emoji is one character.
    const end = offset + Array.from(text).length;
    const nextOffset = end < totalCharacters ? end : null;
    return { value: text, totalCharacters, offset, nextOffset, isNull: value === null };
}

function pageResult<T>(items: T[], total: number, offset: number, limit: number) {
    const nextOffset = offset + items.length < total ? offset + items.length : null;
    return { items, total, offset, limit, nextOffset };
}

function assertBoundedResult<T>(result: T): T {
    const bytes = new TextEncoder().encode(JSON.stringify(result)).byteLength;
    if (bytes > PRODUCT_SEMANTIC_RESULT_MAX_BYTES) {
        throw new ValidationError("The requested product section exceeds its bounded response. Use a smaller limit.");
    }
    return result;
}

function textColumn(field: ProductTextField) {
    if (field === "description") return products.description;
    if (field === "metaTitle") return products.metaTitle;
    return products.metaDescription;
}

async function readProductTextChunk(
    db: Database,
    productId: string,
    field: ProductTextField,
    offset: number,
) {
    const column = textColumn(field);
    return db.select({
        aggregateRevision: products.aggregateRevision,
        value: sql<string>`substr(coalesce(${column}, ''), ${offset + 1}, ${PRODUCT_SEMANTIC_TEXT_CHUNK_MAX})`,
        totalCharacters: sql<number>`length(coalesce(${column}, ''))`,
        isNull: sql<number>`CASE WHEN ${column} IS NULL THEN 1 ELSE 0 END`,
    }).from(products).where(eq(products.id, productId)).get();
}

async function readProductRevisionAndTotal(
    db: Database,
    productId: string,
    total: ReturnType<typeof sql<number>>,
) {
    return db.select({
        aggregateRevision: products.aggregateRevision,
        total,
    }).from(products).where(eq(products.id, productId)).get();
}

export async function getProductSemanticSection(
    db: Database,
    productId: string,
    section: ProductSemanticSection,
    query: ProductSemanticSectionQuery,
) {
    if (section === "base") {
        const row = await db.select({
            id: products.id,
            aggregateRevision: products.aggregateRevision,
            name: products.name,
            priceMinor: products.priceMinor,
            categoryId: products.categoryId,
            categoryName: categories.name,
            brandId: products.brandId,
            slug: products.slug,
            canonicalPath: products.canonicalPath,
            noIndex: products.noIndex,
            excludeFromSitemap: products.excludeFromSitemap,
            salesChannelIds: publishedChannelIdsSql(sql.raw('"products"."id"')),
            productCondition: products.productCondition,
            isActive: products.isActive,
            discountType: products.discountType,
            discountBps: products.discountBps,
            discountAmountMinor: products.discountAmountMinor,
            freeDelivery: products.freeDelivery,
            shippingProfileId: products.shippingProfileId,
            emiEligible: products.emiEligible,
            pageTemplate: products.pageTemplate,
            createdAt: products.createdAt,
            updatedAt: products.updatedAt,
            deletedAt: products.deletedAt,
            descriptionLength: sql<number>`length(coalesce(${products.description}, ''))`,
            metaTitleLength: sql<number>`length(coalesce(${products.metaTitle}, ''))`,
            metaDescriptionLength: sql<number>`length(coalesce(${products.metaDescription}, ''))`,
            mediaCount: sql<number>`(
                SELECT count(*) FROM ${productMedia}
                INNER JOIN ${media} ON ${media.id} = ${productMedia.mediaId}
                WHERE ${productMedia.productId} = ${sql.raw('"products"."id"')}
                  AND ${media.status} IN ('ready', 'trashed')
            )`,
            attributeCount: sql<number>`(SELECT count(*) FROM ${productAttributeValues} WHERE ${productAttributeValues.productId} = ${sql.raw('"products"."id"')})`,
            additionalInfoCount: sql<number>`(SELECT count(*) FROM ${productRichContent} WHERE ${productRichContent.productId} = ${sql.raw('"products"."id"')})`,
            optionCount: sql<number>`(SELECT count(*) FROM ${productOptionDefinitions} WHERE ${productOptionDefinitions.productId} = ${sql.raw('"products"."id"')} AND ${productOptionDefinitions.deletedAt} IS NULL)`,
            variantCount: sql<number>`(SELECT count(*) FROM ${productVariants} WHERE ${productVariants.productId} = ${sql.raw('"products"."id"')} AND ${productVariants.deletedAt} IS NULL)`,
            contentBlockCount: sql<number>`(SELECT count(*) FROM ${productContentBlocks} WHERE ${productContentBlocks.productId} = ${sql.raw('"products"."id"')})`,
            bundleCount: sql<number>`(SELECT count(*) FROM ${productBundles} WHERE ${productBundles.productId} = ${sql.raw('"products"."id"')})`,
            storeCurrencyCode: storeCurrencyCodeSql(),
        }).from(products).leftJoin(categories, eq(categories.id, products.categoryId))
            .where(eq(products.id, productId)).get();
        if (!row) return null;
        const price = presentCatalogPrice(row, storeDecimalPlacesFromCode(row.storeCurrencyCode));
        return assertBoundedResult({
            section,
            aggregateRevision: row.aggregateRevision,
            product: {
                id: row.id,
                name: row.name,
                price: price.price,
                categoryId: row.categoryId,
                categoryName: row.categoryName ?? null,
                brandId: row.brandId,
                slug: row.slug,
                canonicalPath: row.canonicalPath,
                noIndex: row.noIndex,
                excludeFromSitemap: row.excludeFromSitemap,
                // Read-only here: dashboard.products.publications_set changes it.
                salesChannelIds: parsePublishedChannelIds(row.salesChannelIds),
                productCondition: row.productCondition,
                isActive: row.isActive,
                discountType: row.discountType,
                discountPercentage: price.discountPercentage,
                discountAmount: price.discountAmount,
                freeDelivery: row.freeDelivery,
                shippingProfileId: row.shippingProfileId ?? null,
                emiEligible: row.emiEligible,
                pageTemplate: row.pageTemplate,
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
                deletedAt: row.deletedAt,
                textLengths: {
                    description: row.descriptionLength,
                    metaTitle: row.metaTitleLength,
                    metaDescription: row.metaDescriptionLength,
                },
                counts: {
                    media: row.mediaCount,
                    attributes: row.attributeCount,
                    additionalInfo: row.additionalInfoCount,
                    options: row.optionCount,
                    variants: row.variantCount,
                    contentBlocks: row.contentBlockCount,
                    bundles: row.bundleCount,
                },
            },
        });
    }

    if (section === "content_blocks") {
        const result = await readProductContentBlockSection(db, productId, query);
        return result ? assertBoundedResult(result) : null;
    }

    if (section === "content_block") {
        if (!query.itemId) throw new ValidationError("itemId is required for the content_block section.");
        const result = await readProductContentBlockChunk(db, productId, query.itemId, query.offset);
        return result ? assertBoundedResult(result) : null;
    }

    if (section === "template") {
        const row = await db.select({
            aggregateRevision: products.aggregateRevision,
            pageTemplate: products.pageTemplate,
        }).from(products).where(eq(products.id, productId)).get();
        return row ? { section, aggregateRevision: row.aggregateRevision, pageTemplate: row.pageTemplate } : null;
    }

    if (section === "bundles") {
        const result = await readProductBundleSection(db, productId);
        return result ? assertBoundedResult(result) : null;
    }

    if (section === "kits") {
        const result = await readProductKitsSection(db, productId);
        return result ? assertBoundedResult(result) : null;
    }

    if (section === "page_offers") {
        const result = await readProductPageOffersSection(db, productId);
        return result ? assertBoundedResult(result) : null;
    }

    if (section === "text") {
        if (!query.field || !["description", "metaTitle", "metaDescription"].includes(query.field)) {
            throw new ValidationError("field must be description, metaTitle, or metaDescription for the text section.");
        }
        const field = query.field as ProductTextField;
        const row = await readProductTextChunk(db, productId, field, query.offset);
        if (!row) return null;
        return assertBoundedResult({
            section,
            field,
            aggregateRevision: row.aggregateRevision,
            ...chunkResult(row.isNull ? null : row.value, row.totalCharacters, query.offset),
        });
    }

    if (section === "media") {
        const limit = Math.min(query.limit, PRODUCT_SEMANTIC_MEDIA_PAGE_MAX);
        const header = await readProductRevisionAndTotal(db, productId, sql<number>`(
            SELECT count(*) FROM ${productMedia}
            INNER JOIN ${media}
              ON ${sql.raw('"media"."id"')} = ${sql.raw('"product_media"."media_id"')}
            WHERE ${sql.raw('"product_media"."product_id"')} = ${sql.raw('"products"."id"')}
              AND ${sql.raw('"media"."status"')} IN ('ready', 'trashed')
        )`);
        if (!header) return null;
        const items = await db.select({
            id: productMedia.id,
            mediaId: productMedia.mediaId,
            altText: productMedia.altText,
            isPrimary: productMedia.isPrimary,
            sortOrder: productMedia.sortOrder,
        }).from(productMedia).innerJoin(media, eq(media.id, productMedia.mediaId))
            .where(and(eq(productMedia.productId, productId), inArray(media.status, ["ready", "trashed"])))
            .orderBy(asc(productMedia.sortOrder), asc(productMedia.id))
            .limit(limit).offset(query.offset).all();
        return assertBoundedResult({ section, aggregateRevision: header.aggregateRevision, ...pageResult(items, header.total, query.offset, limit) });
    }

    if (section === "attributes") {
        const limit = Math.min(query.limit, PRODUCT_SEMANTIC_LIST_PAGE_MAX);
        const header = await readProductRevisionAndTotal(
            db,
            productId,
            sql<number>`(SELECT count(*) FROM ${productAttributeValues} WHERE ${productAttributeValues.productId} = ${sql.raw('"products"."id"')})`,
        );
        if (!header) return null;
        const items = await db.select({
            attributeId: productAttributeValues.attributeId,
            value: productAttributeValues.value,
        }).from(productAttributeValues).where(eq(productAttributeValues.productId, productId))
            .orderBy(asc(productAttributeValues.attributeId)).limit(limit).offset(query.offset).all();
        return assertBoundedResult({ section, aggregateRevision: header.aggregateRevision, ...pageResult(items, header.total, query.offset, limit) });
    }

    if (section === "additional_info") {
        const limit = Math.min(query.limit, PRODUCT_SEMANTIC_LIST_PAGE_MAX);
        const header = await readProductRevisionAndTotal(
            db,
            productId,
            sql<number>`(SELECT count(*) FROM ${productRichContent} WHERE ${productRichContent.productId} = ${sql.raw('"products"."id"')})`,
        );
        if (!header) return null;
        const rows = await db.select({
            id: productRichContent.id,
            sortOrder: productRichContent.sortOrder,
            titleCharacters: sql<number>`length(${productRichContent.title})`,
            contentCharacters: sql<number>`length(${productRichContent.content})`,
        }).from(productRichContent).where(eq(productRichContent.productId, productId))
            .orderBy(asc(productRichContent.sortOrder), asc(productRichContent.id))
            .limit(limit).offset(query.offset).all();
        return assertBoundedResult({ section, aggregateRevision: header.aggregateRevision, ...pageResult(rows, header.total, query.offset, limit) });
    }

    if (section === "additional_info_text") {
        if (!query.itemId || (query.field !== "title" && query.field !== "content")) {
            throw new ValidationError("itemId and field=title|content are required for additional_info_text.");
        }
        const column = query.field === "title" ? productRichContent.title : productRichContent.content;
        const row = await db.select({
            aggregateRevision: products.aggregateRevision,
            itemId: productRichContent.id,
            sortOrder: productRichContent.sortOrder,
            value: sql<string>`substr(${column}, ${query.offset + 1}, ${PRODUCT_SEMANTIC_TEXT_CHUNK_MAX})`,
            totalCharacters: sql<number>`length(${column})`,
        }).from(products).innerJoin(productRichContent, eq(productRichContent.productId, products.id))
            .where(and(eq(products.id, productId), eq(productRichContent.id, query.itemId))).get();
        if (!row) {
            const product = await db.select({ id: products.id }).from(products).where(eq(products.id, productId)).get();
            if (!product) return null;
            throw new ValidationError("Additional information item not found.");
        }
        return assertBoundedResult({
            section,
            itemId: row.itemId,
            field: query.field,
            sortOrder: row.sortOrder,
            aggregateRevision: row.aggregateRevision,
            ...chunkResult(row.value, row.totalCharacters, query.offset),
        });
    }

    if (section === "options") {
        const header = await readProductRevisionAndTotal(
            db,
            productId,
            sql<number>`(SELECT count(*) FROM ${productOptionDefinitions} WHERE ${productOptionDefinitions.productId} = ${sql.raw('"products"."id"')} AND ${productOptionDefinitions.deletedAt} IS NULL)`,
        );
        if (!header) return null;
        const definitions = await db.select({
            id: productOptionDefinitions.id,
            name: productOptionDefinitions.name,
            position: productOptionDefinitions.position,
            standardMapping: productOptionDefinitions.standardMapping,
        }).from(productOptionDefinitions).where(and(
            eq(productOptionDefinitions.productId, productId),
            isNull(productOptionDefinitions.deletedAt),
        )).orderBy(asc(productOptionDefinitions.position), asc(productOptionDefinitions.id))
            .limit(1).offset(query.offset).all();
        const definition = definitions[0];
        const rows = definition ? await db.select({
            id: productOptionValues.id,
            value: productOptionValues.value,
            position: productOptionValues.position,
            ...optionValueSwatchColumns(),
        }).from(productOptionValues)
            .leftJoin(media, eq(media.id, productOptionValues.swatchMediaId))
            .where(and(
                eq(productOptionValues.optionDefinitionId, definition.id),
                isNull(productOptionValues.deletedAt),
            )).orderBy(asc(productOptionValues.position), asc(productOptionValues.id)).limit(150).all() : [];
        // Each value with its swatch, as the editor and the storefront read it.
        const values = rows.map((row) => ({ id: row.id, value: row.value, position: row.position, swatch: optionValueSwatch(row) }));
        const items = definition ? [{ ...definition, values }] : [];
        return assertBoundedResult({ section, aggregateRevision: header.aggregateRevision, ...pageResult(items, header.total, query.offset, 1) });
    }

    const limit = Math.min(query.limit, PRODUCT_SEMANTIC_VARIANT_PAGE_MAX);
    const header = await readProductRevisionAndTotal(
        db,
        productId,
        sql<number>`(SELECT count(*) FROM ${productVariants} WHERE ${productVariants.productId} = ${sql.raw('"products"."id"')} AND ${productVariants.deletedAt} IS NULL)`,
    );
    if (!header) return null;
    const variants = await db.select({
        id: productVariants.id,
        imageId: productVariants.imageId,
        weight: productVariants.weight,
        sku: productVariants.sku,
        priceMinor: productVariants.priceMinor,
        stock: productVariants.stock,
        trackInventory: productVariants.trackInventory,
        barcode: productVariants.barcode,
        barcodeType: productVariants.barcodeType,
        discountType: productVariants.discountType,
        discountBps: productVariants.discountBps,
        discountAmountMinor: productVariants.discountAmountMinor,
        warrantyMode: productVariants.warrantyMode,
        warrantyPolicyId: productVariants.warrantyPolicyId,
        storeCurrencyCode: storeCurrencyCodeSql(),
    }).from(productVariants).where(and(
        eq(productVariants.productId, productId),
        isNull(productVariants.deletedAt),
    )).orderBy(asc(productVariants.createdAt), asc(productVariants.id))
        .limit(limit).offset(query.offset).all();
    const variantIds = variants.map((variant) => variant.id);
    const selections = variantIds.length === 0 ? [] : await db.select({
        variantId: productVariantOptionValues.variantId,
        optionDefinitionId: productVariantOptionValues.optionDefinitionId,
        optionValueId: productVariantOptionValues.optionValueId,
        name: productOptionDefinitions.name,
        value: productOptionValues.value,
        position: productOptionDefinitions.position,
        valuePosition: productOptionValues.position,
        standardMapping: productOptionDefinitions.standardMapping,
    }).from(productVariantOptionValues)
        .innerJoin(productOptionDefinitions, eq(productOptionDefinitions.id, productVariantOptionValues.optionDefinitionId))
        .innerJoin(productOptionValues, eq(productOptionValues.id, productVariantOptionValues.optionValueId))
        .where(and(
            inArray(productVariantOptionValues.variantId, variantIds),
            isNull(productOptionDefinitions.deletedAt),
            isNull(productOptionValues.deletedAt),
        )).orderBy(
            asc(productVariantOptionValues.variantId),
            asc(productOptionDefinitions.position),
            asc(productOptionValues.position),
        ).all();
    const selectedByVariant = new Map<string, typeof selections>();
    for (const selection of selections) {
        const values = selectedByVariant.get(selection.variantId) ?? [];
        values.push(selection);
        selectedByVariant.set(selection.variantId, values);
    }
    const items = variants.map(({ storeCurrencyCode, ...variant }) => {
        const selectedOptions = (selectedByVariant.get(variant.id) ?? []).map(({ variantId: _variantId, ...selection }) => selection);
        return {
            ...presentCatalogPrice(variant, storeDecimalPlacesFromCode(storeCurrencyCode)),
            selectedOptionValueIds: selectedOptions.map((option) => option.optionValueId),
            selectedOptions,
        };
    });
    return assertBoundedResult({ section: "variants" as const, aggregateRevision: header.aggregateRevision, ...pageResult(items, header.total, query.offset, limit) });
}

function applyTextRange(
    current: string | null,
    offset: number,
    deleteCount: number,
    value: string | null,
    fieldName: string,
) {
    if (value === null) return null;
    // Counted as `chunkResult` counts what the caller read.
    const text = Array.from(current ?? "");
    if (offset > text.length || deleteCount > text.length - offset) {
        throw new ValidationError(`${fieldName} text range is outside the current value.`);
    }
    const next = text.slice(0, offset).join("") + value + text.slice(offset + deleteCount).join("");
    if (next.length > 100_000) {
        throw new ValidationError(`${fieldName} must contain at most 100000 characters.`);
    }
    return next;
}

async function updateBaseSection(
    db: Database,
    productId: string,
    expectedAggregateRevision: number,
    patch: ProductBasePatch,
) {
    const statements = await planProductBaseSection(db, productId, patch);
    if (!statements) return null;
    return commitSectionStatements(db, productId, expectedAggregateRevision, statements);
}

/**
 * The base section's writes, without the revision guard, so a caller can put
 * them in one guarded batch with other sections. Null when the product does
 * not exist.
 */
export async function planProductBaseSection(
    db: Database,
    productId: string,
    patch: ProductBasePatch,
): Promise<SQLiteBatchItem[] | null> {
    const [current, currency] = await Promise.all([db.select({
        name: products.name,
        priceMinor: products.priceMinor,
        categoryId: products.categoryId,
        brandId: products.brandId,
        isActive: products.isActive,
        discountType: products.discountType,
        discountBps: products.discountBps,
        discountAmountMinor: products.discountAmountMinor,
        freeDelivery: products.freeDelivery,
        shippingProfileId: products.shippingProfileId,
        canonicalPath: products.canonicalPath,
        noIndex: products.noIndex,
        excludeFromSitemap: products.excludeFromSitemap,
        productCondition: products.productCondition,
        slug: products.slug,
        emiEligible: products.emiEligible,
        description: products.description,
        metaTitle: products.metaTitle,
        metaDescription: products.metaDescription,
    }).from(products).where(eq(products.id, productId)).get(), readStoreCurrency(db)]);
    if (!current) return null;
    const description = patch.description !== undefined
        ? await sanitizeRichText({ description: patch.description }, () => ({ description: current.description?.length }))
        : undefined;
    const { price, discountPercentage, discountAmount, redirectOldUrl, shippingProfileId, freeDelivery, ...otherPatch } = {
        ...patch,
        ...description?.html,
    };
    const shippingProfile = await resolveProductShippingProfile(db, { shippingProfileId, freeDelivery }, current);
    const definedPatch = Object.fromEntries(Object.entries(otherPatch).filter(([, value]) => value !== undefined));
    const next = {
        ...current,
        ...definedPatch,
        ...catalogPriceColumns({ price, discountPercentage, discountAmount }, currency),
    } as typeof current;
    await assertBaseDiscountAllowed(db, productId, { discountPercentage, discountAmount });
    if (next.canonicalPath !== null && next.canonicalPath !== `/products/${next.slug}`) {
        throw new ValidationError("Canonical path must use this product's current slug until URL aliases are supported.");
    }
    if (next.brandId !== current.brandId && next.brandId !== null) {
        const brand = await db.select({ id: brands.id }).from(brands)
            .where(and(eq(brands.id, next.brandId), isNull(brands.deletedAt))).get();
        if (!brand) throw new ValidationError("That brand is unavailable or in trash. Choose another brand.", { field: "brandId" });
    }
    if (next.slug !== current.slug) {
        const collision = await db.select({ id: products.id }).from(products).where(and(
            eq(products.slug, next.slug),
            sql`${products.id} != ${productId}`,
            isNull(products.deletedAt),
        )).get();
        if (collision) throw new ValidationError("A product with this slug already exists.");
    }

    const mutationStatements: SQLiteBatchItem[] = [...(shippingProfile?.createFreeProfile ? [createFreeShippingProfileStatement(db)] : []), db.update(products).set({
        name: next.name,
        priceMinor: next.priceMinor,
        categoryId: next.categoryId,
        brandId: next.brandId,
        isActive: next.isActive,
        discountType: next.discountType ?? "percentage",
        discountBps: (next.discountType ?? "percentage") === "percentage" ? next.discountBps : 0,
        discountAmountMinor: (next.discountType ?? "percentage") === "flat" ? next.discountAmountMinor : 0,
        ...(shippingProfile ? { shippingProfileId: shippingProfile.shippingProfileId, freeDelivery: shippingProfile.freeDelivery } : {}),
        canonicalPath: next.canonicalPath,
        noIndex: next.noIndex,
        excludeFromSitemap: next.excludeFromSitemap,
        productCondition: next.productCondition,
        slug: next.slug,
        emiEligible: next.emiEligible,
        description: next.description,
        // Search reads this, not the markup (sanitizeRichText).
        descriptionSearchText: searchTextWithNames("product", description?.searchText.description),
        // The revision moves with the search text: the stale trigger keeps it.
        descriptionSearchRev: description ? sql`${products.descriptionSearchRev} + 1` : undefined,
        metaTitle: next.metaTitle,
        metaDescription: next.metaDescription,
    }).where(eq(products.id, productId))];
    // The old address keeps working: it leads to the new one, in the same batch.
    if (next.slug !== current.slug && redirectOldUrl !== false) {
        mutationStatements.push(...buildUrlRedirectStatements(db, productPath(current.slug), productPath(next.slug)));
    }

    if (price !== undefined || patch.isActive !== undefined) {
        const topology = await db.select({
            total: sql<number>`count(*)`,
            defaultCount: sql<number>`sum(CASE WHEN ${productVariants.isDefault} = 1 THEN 1 ELSE 0 END)`,
            invalidCount: sql<number>`sum(CASE WHEN ${productVariants.isDefault} = 0 AND trim(coalesce(${productVariants.optionCombinationKey}, '')) = '' THEN 1 ELSE 0 END)`,
        }).from(productVariants).where(and(
            eq(productVariants.productId, productId),
            isNull(productVariants.deletedAt),
        )).get();
        const total = topology?.total ?? 0;
        const defaultCount = topology?.defaultCount ?? 0;
        const invalidCount = topology?.invalidCount ?? 0;
        if (defaultCount > 0 && !(total === 1 && defaultCount === 1 && invalidCount === 0)) {
            throw new ValidationError("Product SKU data is invalid: only one default SKU is allowed, and every non-default SKU must include at least one customer option.");
        }
        if (invalidCount > 0) {
            throw new ValidationError("Product SKU data is invalid: only one default SKU is allowed, and every non-default SKU must include at least one customer option.");
        }
        if (next.isActive && total === 0) {
            mutationStatements.push(db.insert(productVariants).values(defaultProductSkuValues(productId, next.priceMinor)));
        } else if (total === 1 && defaultCount === 1) {
            mutationStatements.push(db.update(productVariants).set({
                priceMinor: next.priceMinor,
                discountType: "percentage",
                discountBps: 0,
                discountAmountMinor: 0,
                updatedAt: sql`unixepoch()`,
            }).where(and(
                eq(productVariants.productId, productId),
                eq(productVariants.isDefault, true),
                isNull(productVariants.deletedAt),
            )));
        }
    }
    return mutationStatements;
}

/**
 * The stable app API's product update (`products.update`): base fields, the
 * whole gallery (media file ids in order, the first featured), the sales
 * channels it is published to and its attribute values, in one guarded batch that advances the
 * revision once. SKUs that showed a removed gallery image fall back to the
 * featured image. Null when the product does not exist.
 */
export async function updateProductResourceSections(
    db: Database,
    productId: string,
    expectedAggregateRevision: number,
    sections: {
        base?: ProductBasePatch;
        mediaIds?: readonly string[];
        salesChannelIds?: readonly string[];
        /** The whole set of the product's attribute values; [] removes them all. */
        attributes?: ReadonlyArray<ProductAttributeAssignment>;
    },
): Promise<{ aggregateRevision: number } | null> {
    const statements: SQLiteBatchItem[] = [];
    if (sections.base && Object.values(sections.base).some((value) => value !== undefined)) {
        const base = await planProductBaseSection(db, productId, sections.base);
        if (!base) return null;
        statements.push(...base);
    }
    if (sections.mediaIds) {
        const media = await planProductMediaSection(db, productId, await productMediaFromMediaIds(db, productId, sections.mediaIds), "all");
        if (!media) return null;
        statements.push(...media);
    }
    if (sections.salesChannelIds) {
        const channelIds = [...new Set(sections.salesChannelIds)];
        if (!channelIds.every(isSalesChannelId)) {
            throw new ValidationError("Use sales channel ids.", { field: "salesChannelIds" });
        }
        const known = channelIds.length === 0 ? [] : await db.select({ id: salesChannels.id }).from(salesChannels)
            .where(inArray(salesChannels.id, channelIds));
        if (known.length !== channelIds.length) {
            throw new ValidationError("A sales channel was not found.", { field: "salesChannelIds" });
        }
        const product = await db.select({ id: products.id }).from(products).where(eq(products.id, productId)).get();
        if (!product) return null;
        statements.push(...setProductChannelsStatements(db, productId, channelIds));
    }
    if (sections.attributes) {
        const attributes = await planProductAttributesSection(db, productId, sections.attributes);
        if (!attributes) return null;
        statements.push(...attributes);
    }
    if (statements.length === 0) throw new ValidationError("Send at least one field to change.");
    return commitSectionStatements(db, productId, expectedAggregateRevision, statements);
}

async function updateTextSection(
    db: Database,
    productId: string,
    patch: Extract<ProductSemanticSectionPatch, { section: "text" }>,
) {
    const column = textColumn(patch.field);
    const row = await db.select({ value: column }).from(products).where(eq(products.id, productId)).get();
    if (!row) return null;
    const value = applyTextRange(row.value, patch.offset, patch.deleteCount, patch.value, patch.field);
    // The edited description as a whole is what is stored, sanitized: a range may cut through markup.
    const description = patch.field === "description"
        ? await sanitizeRichText({ description: value }, () => ({ description: row.value?.length }))
        : null;
    const values = description
        ? { description: description.html.description ?? null, descriptionSearchText: searchTextWithNames("product", description.searchText.description ?? null), descriptionSearchRev: sql`${products.descriptionSearchRev} + 1` }
        : patch.field === "metaTitle"
            ? { metaTitle: value }
            : { metaDescription: value };
    const result = await executeProductAggregateMutationBatch(
        db,
        productId,
        patch.expectedAggregateRevision,
        [db.update(products).set(values).where(eq(products.id, productId))],
    );
    return { aggregateRevision: result.aggregateRevision };
}

async function updateAttributesSection(
    db: Database,
    productId: string,
    patch: Extract<ProductSemanticSectionPatch, { section: "attributes" }>,
) {
    const statements = await planProductAttributesSection(db, productId, patch.attributes);
    if (!statements) return null;
    const result = await executeProductAggregateMutationBatch(
        db,
        productId,
        patch.expectedAggregateRevision,
        statements,
    );
    return { aggregateRevision: result.aggregateRevision };
}

/**
 * The writes that make the product's attribute values exactly `assignments`
 * (typed as the editor saves them: an enum value by its text, created when
 * new; a number with its unit; yes/no), without the revision guard, so a
 * caller puts them in one guarded batch with other sections. Null when the
 * product does not exist.
 */
export async function planProductAttributesSection(
    db: Database,
    productId: string,
    assignments: ReadonlyArray<ProductAttributeAssignment>,
): Promise<SQLiteBatchItem[] | null> {
    const product = await db.select({ id: products.id }).from(products).where(eq(products.id, productId)).get();
    if (!product) return null;
    const rows = await prepareProductAttributeValueRows(db, productId, assignments);
    return [
        db.delete(productAttributeValues).where(eq(productAttributeValues.productId, productId)),
        ...rows.statements,
    ] as SQLiteBatchItem[];
}

/** An additional-information item's content as stored: sanitized, and within the bound unless no longer than now. */
async function sanitizedItemContent(content: string, storedLength?: number): Promise<string> {
    return (await sanitizeRichText({ content }, () => ({ content: storedLength }))).html.content ?? "";
}

async function updateAdditionalInfoSection(
    db: Database,
    productId: string,
    patch: Extract<ProductSemanticSectionPatch, { section: "additional_info" }>,
) {
    const product = await db.select({ id: products.id }).from(products).where(eq(products.id, productId)).get();
    if (!product) return null;
    const existing = await db.select({
        id: productRichContent.id,
        productId: productRichContent.productId,
    }).from(productRichContent).where(eq(productRichContent.id, patch.itemId)).get();
    if (patch.action === "create" && existing) {
        throw new ValidationError("Additional information item already exists.");
    }
    if (patch.action !== "create" && existing?.productId !== productId) {
        throw new ValidationError("Additional information item not found.");
    }
    const statement = patch.action === "create"
        ? db.insert(productRichContent).values({
            id: patch.itemId,
            productId,
            title: patch.title!,
            content: await sanitizedItemContent(patch.content!),
            sortOrder: patch.sortOrder!,
            createdAt: sql`unixepoch()`,
            updatedAt: sql`unixepoch()`,
        })
        : patch.action === "delete"
            ? db.delete(productRichContent).where(and(
                eq(productRichContent.id, patch.itemId),
                eq(productRichContent.productId, productId),
            ))
            : db.update(productRichContent).set({
                sortOrder: patch.sortOrder!,
                updatedAt: sql`unixepoch()`,
            }).where(and(
                eq(productRichContent.id, patch.itemId),
                eq(productRichContent.productId, productId),
            ));
    const result = await executeProductAggregateMutationBatch(
        db,
        productId,
        patch.expectedAggregateRevision,
        [statement],
    );
    return { aggregateRevision: result.aggregateRevision };
}

async function updateAdditionalInfoTextSection(
    db: Database,
    productId: string,
    patch: Extract<ProductSemanticSectionPatch, { section: "additional_info_text" }>,
) {
    const column = patch.field === "title" ? productRichContent.title : productRichContent.content;
    const item = await db.select({ value: column }).from(productRichContent).where(and(
        eq(productRichContent.id, patch.itemId),
        eq(productRichContent.productId, productId),
    )).get();
    if (!item) {
        const product = await db.select({ id: products.id }).from(products).where(eq(products.id, productId)).get();
        if (!product) return null;
        throw new ValidationError("Additional information item not found.");
    }
    const value = applyTextRange(item.value, patch.offset, patch.deleteCount, patch.value, patch.field);
    if (!value?.trim()) throw new ValidationError(`Additional information ${patch.field} cannot be empty.`);
    const values = patch.field === "title" ? { title: value } : { content: await sanitizedItemContent(value, item.value.length) };
    const result = await executeProductAggregateMutationBatch(
        db,
        productId,
        patch.expectedAggregateRevision,
        [db.update(productRichContent).set({ ...values, updatedAt: sql`unixepoch()` }).where(and(
            eq(productRichContent.id, patch.itemId),
            eq(productRichContent.productId, productId),
        ))],
    );
    return { aggregateRevision: result.aggregateRevision };
}

export async function updateProductSemanticSection(
    db: Database,
    productId: string,
    patch: ProductSemanticSectionPatch,
) {
    if (patch.section === "base") {
        return updateBaseSection(db, productId, patch.expectedAggregateRevision, patch.patch);
    }
    if (patch.section === "text") return updateTextSection(db, productId, patch);
    if (patch.section === "media") {
        return updateProductMediaSection(
            db,
            productId,
            patch.expectedAggregateRevision,
            patch.media,
            patch.acknowledgedSkuImageRemovalIds,
        );
    }
    if (patch.section === "attributes") return updateAttributesSection(db, productId, patch);
    if (patch.section === "additional_info") return updateAdditionalInfoSection(db, productId, patch);
    if (patch.section === "content_blocks") {
        const statements = await buildProductContentBlockReplaceStatements(db, productId, patch.blocks);
        if (!statements) return null;
        try {
            return await commitSectionStatements(db, productId, patch.expectedAggregateRevision, statements);
        } catch (error) {
            // A stale revision was already reported; the batch's other guard is the files'.
            if (!(error instanceof AppError) && isBatchGuardError(error, PRODUCT_CONTENT_BLOCK_MEDIA_GUARD)) {
                throw new ValidationError(PRODUCT_CONTENT_BLOCK_MEDIA_UNAVAILABLE_MESSAGE, { field: "blocks" });
            }
            throw error;
        }
    }
    if (patch.section === "template") {
        const product = await db.select({ id: products.id }).from(products).where(eq(products.id, productId)).get();
        if (!product) return null;
        return commitSectionStatements(db, productId, patch.expectedAggregateRevision, [
            db.update(products).set({ pageTemplate: patch.pageTemplate }).where(eq(products.id, productId)),
        ]);
    }
    if (patch.section === "bundles") {
        const statements = await buildProductBundleReplaceStatements(db, productId, patch.tiers);
        return statements ? commitSectionStatements(db, productId, patch.expectedAggregateRevision, statements) : null;
    }
    if (patch.section === "kits") {
        const statements = await buildProductKitReplaceStatements(db, productId, patch);
        return statements ? commitSectionStatements(db, productId, patch.expectedAggregateRevision, statements) : null;
    }
    if (patch.section === "page_offers") {
        const statements = await buildProductPageOffersReplaceStatements(db, productId, patch.variantIds);
        return statements ? commitSectionStatements(db, productId, patch.expectedAggregateRevision, statements) : null;
    }
    return updateAdditionalInfoTextSection(db, productId, patch);
}

async function commitSectionStatements(
    db: Database,
    productId: string,
    expectedAggregateRevision: number,
    statements: SQLiteBatchItem[],
) {
    const result = await executeProductAggregateMutationBatch(db, productId, expectedAggregateRevision, statements);
    return { aggregateRevision: result.aggregateRevision };
}

/**
 * A product with options keeps no product discount: each variant has its own
 * compare-at price (buyer QA B1). Read-only, so an agent's base-section save
 * is checked against it before the merchant is asked to approve it.
 */
export async function assertBaseDiscountAllowed(
    db: Database,
    productId: string,
    patch: { discountPercentage?: number | null; discountAmount?: number | null },
): Promise<void> {
    if (!((patch.discountPercentage ?? 0) > 0 || (patch.discountAmount ?? 0) > 0)) return;
    const option = await db.select({ id: productVariants.id }).from(productVariants).where(and(
        eq(productVariants.productId, productId),
        eq(productVariants.isDefault, false),
        isNull(productVariants.deletedAt),
    )).limit(1).get();
    if (option) {
        throw new ValidationError("A product with options has no product discount. Give each variant its own compare-at price instead.", { field: "discountAmount" });
    }
}
