import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import {
    createVariantSchema,
    SKU_WARRANTY_MODES,
    updateVariantSchema,
} from "@scalius/core/modules/products";
import {
    bulkDeleteProducts,
    bulkRestoreProducts,
    bulkUpdateProducts,
    listMatchingProductClaims,
    deleteProduct,
    permanentlyDeleteProduct,
    restoreProduct,
    createProduct,
    duplicateProduct,
    updateProduct,
    getProductDetails,
    getProductStats,
    getProductsByIds,
    PRODUCT_BULK_EDIT_MAX,
    readProductsForBulkEdit,
    saveProductBulkEdits,
    listProductAgentSummaries,
    listProducts,
    createVariant,
    deleteVariant,
    getProductVariants,
    lookupByBarcode,
    updateVariant,
    createProductRequestSchema,
    type CreateProductInput,
    type CreateProductRequest,
    updateProductSchema,
    productOptionMatrixSchema,
    saveProductOptionMatrix,
    getProductSemanticSection,
    productSemanticSectionPatchSchema,
    productSemanticSectionQuerySchema,
    productSemanticSectionSchema,
    updateProductSemanticSection,
    searchProductSkuOptions,
    SKU_OPTIONS_LIMIT_MAX,
    SKU_OPTIONS_PAGE_MAX,
} from "@scalius/core/modules/product-admin";
import { PRODUCT_CONDITION_VALUES } from "@scalius/shared/product-condition";
import { setProductChannels, setProductPublications } from "@scalius/core/modules/sales-channels";
import { bulkPublicationsSchema, productPublicationsSchema, salesChannelIdSchema } from "../../schemas/sales-channels";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../../utils/api-error";
import { ServiceUnavailableError } from "@scalius/core/errors";
import { sha256Hex } from "@scalius/shared/hash";
import type { Context } from "hono";
import { eq } from "drizzle-orm";
import { importMediaFromUrl, MEDIA_IMPORT_TIMEOUT_MS } from "./media-url-import";
import { ok, created, noContent } from "../../utils/api-response";
import {
  errorResponses,
  jsonBody,
  jsonResponse,
  keysetPaginatedEnvelope,
  keysetQuerySchema,
  namedSharedSchema,
  noContentResponse,
  successEnvelope,
} from "../../schemas/responses";
import {
    buyerPriceRangeSchema,
    productSummarySchema,
    productDetailSchema,
    productStatsSchema,
    productVariantSchema,
    productVariantMutationSchema,
    selectedProductOptionSchema,
    productOptionValueSwatchSchema,
} from "../../schemas/entities";
import { productMerchandisingSectionResponseSchemas } from "../../schemas/product-merchandising";
import { productKitsSectionSchema, productPageOffersSectionSchema, productSkuOptionsSchema } from "../../schemas/kits";

import { refreshRecommendationsAfterWrite } from "../../background/catalog";
import { assertCanWriteCosts, presentSkuCost, presentSkuCosts, productWriteSetsCosts } from "./cost-access";
import { assertCanWriteStock, canAdjustStock, writeSetsStock } from "./stock-access";
import { products } from "@scalius/database/schema";
import { appListQuerySchema, appListValuesSchema, planAppList } from "../../plugins/list-columns";
import { matchingResultSchema, matchingSchema, requireOneSelection, type MatchingResult } from "../../schemas/bulk-matching";
import { BULK_MATCHING_SLICE, readMatchingCursor } from "@scalius/core/utils/bulk-matching";
import { planLimits } from "@scalius/shared/plan-limits";
import type { Database } from "@scalius/database/client";
import { relatedObjectsProjection, withRelatedObjects } from "./related-objects";
import { relatedObjectRecordSchema } from "../../schemas/related-objects";
import { EVENT_REPRESENTATION_SCHEMAS } from "@scalius/shared/events";
import { readProductRepresentations } from "../../events/representations";
import { requestActorId } from "./request-actor";
import { idempotencyKeyHeaderSchema, idempotentRequestDigest, scopedRequestKey } from "./idempotency";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { MAX_SKU_STOCK, MAX_SKU_WEIGHT_GRAMS } from "@scalius/shared/product-options";
import { MAX_MAJOR_AMOUNT } from "@scalius/shared/money";
import { majorMoney } from "@scalius/shared/money-field";

const app = adminRouter();

/** The editor's product detail, with the Wave B warranty reference. */
const adminProductDetailSchema = productDetailSchema.extend({
    relatedObjects: z.array(relatedObjectRecordSchema),
    /** The product's warranty policy (wrp_…), or null. Checkout freezes its current revision onto order lines. */
    warrantyPolicyId: z.string().nullable(),
    variants: z.array(productVariantSchema.extend({
        isKit: z.boolean().openapi({ description: "This SKU is a bundle (kit): made of other SKUs, it holds no stock of its own (`sections/kits`)." }),
    })),
    pageOfferCount: z.number().int().nonnegative().openapi({ description: "How many SKUs of other products this product's page shows under its own (`sections/page_offers`)." }),
});

const productPickerSummarySchema = z.object({
    id: z.string(),
    name: z.string(),
    price: z.number(),
    priceRange: buyerPriceRangeSchema,
    categoryId: z.string().nullable(),
    primaryImage: z.string().nullable(),
    discountPercentage: z.number().nullable(),
});

const productAgentSummarySchema = z.object({
    id: z.string().max(180),
    name: z.string().max(255),
    slug: z.string().max(100),
    price: z.number(),
    isActive: z.boolean(),
    aggregateRevision: z.number().int().min(1),
    category: z.object({ name: z.string().max(100) }),
    variantCount: z.number().int().nonnegative(),
    sku: z.string().max(100).optional(),
});

const semanticPageSchema = {
    total: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
    limit: z.number().int().positive(),
    nextOffset: z.number().int().nonnegative().nullable(),
} as const;
const semanticTextChunkSchema = {
    value: z.string().max(12_000),
    totalCharacters: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
    nextOffset: z.number().int().nonnegative().nullable(),
    isNull: z.boolean(),
} as const;
const semanticOptionSchema = z.object({
    id: z.string(),
    name: z.string(),
    position: z.number().int(),
    standardMapping: z.enum(["size", "color", "material", "pattern", "none"]),
    values: z.array(z.object({ id: z.string(), value: z.string(), position: z.number().int(), swatch: z.union([productOptionValueSwatchSchema, z.null()]) })).max(150),
});
const productSemanticSectionResponseSchema = z.discriminatedUnion("section", [
    z.object({
        section: z.literal("base"),
        aggregateRevision: z.number().int().min(1),
        product: z.object({
            id: z.string(),
            name: z.string(),
            price: z.number(),
            categoryId: z.string().nullable(),
            categoryName: z.string().nullable(),
            brandId: z.string().nullable(),
            slug: z.string(),
            canonicalPath: z.string().nullable(),
            noIndex: z.boolean(),
            excludeFromSitemap: z.boolean(),
            salesChannelIds: z.array(z.string()).openapi({ description: "The sales channels the product is published to (read-only here: dashboard.products.publications_set)." }),
            productCondition: z.enum(PRODUCT_CONDITION_VALUES).nullable(),
            isActive: z.boolean(),
            discountType: z.enum(["percentage", "flat"]).nullable(),
            discountPercentage: z.number().nullable(),
            discountAmount: z.number().nullable(),
            freeDelivery: z.boolean().openapi({ description: "Its shipping profile ships free (read-only: the profile's mirror)." }),
            shippingProfileId: z.string().nullable().openapi({ description: "The product's shipping profile; null is the default profile." }),
            /** Shows the store's "EMI on card payment" line when the store has EMI plans. */
            emiEligible: z.boolean(),
            /** The product page template id; null is the theme's default product page. */
            pageTemplate: z.string().nullable(),
            createdAt: z.union([z.string(), z.number()]),
            updatedAt: z.union([z.string(), z.number()]),
            deletedAt: z.union([z.string(), z.number()]).nullable(),
            textLengths: z.object({
                description: z.number().int().nonnegative(),
                metaTitle: z.number().int().nonnegative(),
                metaDescription: z.number().int().nonnegative(),
            }),
            counts: z.object({
                media: z.number().int().nonnegative(),
                attributes: z.number().int().nonnegative(),
                additionalInfo: z.number().int().nonnegative(),
                options: z.number().int().nonnegative(),
                variants: z.number().int().nonnegative(),
                contentBlocks: z.number().int().nonnegative(),
                bundles: z.number().int().nonnegative(),
            }),
        }),
    }),
    ...productMerchandisingSectionResponseSchemas,
    productKitsSectionSchema,
    productPageOffersSectionSchema,
    z.object({
        section: z.literal("text"),
        field: z.enum(["description", "metaTitle", "metaDescription"]),
        aggregateRevision: z.number().int().min(1),
        ...semanticTextChunkSchema,
    }),
    z.object({
        section: z.literal("media"),
        aggregateRevision: z.number().int().min(1),
        items: z.array(z.object({
            id: z.string(),
            mediaId: z.string(),
            altText: z.string().nullable(),
            isPrimary: z.boolean(),
            sortOrder: z.number().int(),
        })).max(20),
        ...semanticPageSchema,
    }),
    z.object({
        section: z.literal("attributes"),
        aggregateRevision: z.number().int().min(1),
        items: z.array(z.object({ attributeId: z.string(), value: z.string() })).max(50),
        ...semanticPageSchema,
    }),
    z.object({
        section: z.literal("additional_info"),
        aggregateRevision: z.number().int().min(1),
        items: z.array(z.object({
            id: z.string(),
            sortOrder: z.number().int(),
            titleCharacters: z.number().int().nonnegative(),
            contentCharacters: z.number().int().nonnegative(),
        })).max(50),
        ...semanticPageSchema,
    }),
    z.object({
        section: z.literal("additional_info_text"),
        itemId: z.string(),
        field: z.enum(["title", "content"]),
        sortOrder: z.number().int(),
        aggregateRevision: z.number().int().min(1),
        ...semanticTextChunkSchema,
    }),
    z.object({
        section: z.literal("options"),
        aggregateRevision: z.number().int().min(1),
        items: z.array(semanticOptionSchema).max(1),
        ...semanticPageSchema,
    }),
    z.object({
        section: z.literal("variants"),
        aggregateRevision: z.number().int().min(1),
        items: z.array(z.object({
            id: z.string(),
            selectedOptionValueIds: z.array(z.string()).max(5),
            selectedOptions: z.array(selectedProductOptionSchema).max(5),
            imageId: z.string().nullable(),
            weight: z.number().nullable(),
            sku: z.string(),
            price: z.number(),
            stock: z.number().int(),
            trackInventory: z.boolean(),
            barcode: z.string().nullable(),
            barcodeType: z.enum(["ean13", "upc", "isbn", "gtin", "code128", "custom"]).nullable(),
            discountType: z.enum(["percentage", "flat"]).nullable(),
            discountPercentage: z.number().nullable(),
            discountAmount: z.number().nullable(),
            warrantyMode: z.enum(SKU_WARRANTY_MODES),
            warrantyPolicyId: z.string().nullable(),
        })).max(10),
        ...semanticPageSchema,
    }),
]);

function parseLookupIds(ids: string | undefined): string[] {
    return Array.from(new Set((ids ?? "").split(",").map((id) => id.trim()).filter(Boolean))).slice(0, 100);
}

// ── Product Stats ──

const statsRoute = createRoute({
    method: "get",
    path: "/stats",
    operationId: "dashboard.products.stats",
    permission: PERMISSIONS.PRODUCTS_VIEW,
    when: "Use when asked how many products are active, draft or trashed.",
    tags: ["Admin - Products"],
    summary: "Get product and category dashboard statistics",
    description: "Answer quick product, catalog, category, and merchandising count questions.",
    responses: { 200: jsonResponse("Product stats", successEnvelope(productStatsSchema)), ...errorResponses },
});

app.openapi(statsRoute, async (c) => {
    const db = c.get("db");
    const stats = await getProductStats(db);
    return ok(c, stats);
});

const aggregateRevisionResponseSchema = z.object({
    aggregateRevision: z.number().int().min(1),
});
const expectedRevisionDescription = "The product `revision` you read; a change since is refused with 409 and nothing changes.";
/** The stable product writes' precondition (audit L2): `expectedRevision`, the query parameter of a DELETE. */
const expectedRevisionQuerySchema = z.object({
    expectedRevision: z.coerce.number().int().min(1).openapi({ description: expectedRevisionDescription }),
});
const expectedRevisionBodySchema = z.object({
    expectedRevision: z.number().int().min(1).openapi({ description: expectedRevisionDescription }),
}).strict();

const ProductResource = namedSharedSchema(EVENT_REPRESENTATION_SCHEMAS.product, "ProductResource");
/** The stable product writes answer the product as `products.get` reads it (audit L1). */
const productResourceEnvelope = successEnvelope(z.object({ product: ProductResource }));

async function readProductResource(db: Database, productId: string) {
    const [product] = await readProductRepresentations(db, [productId]);
    if (!product) throw new NotFoundError("Product not found");
    return product;
}

const productClaimsSchema = z.array(z.object({
    id: z.string(),
    expectedAggregateRevision: z.number().int().min(1),
})).min(1).max(90);

/**
 * The products list's filter, for "all matching" bulk actions. The tab
 * (Trash or not) is the action's own: trash and status changes read live
 * products, restore and permanent delete read trashed ones.
 */
const productMatchingFilterSchema = z.object({
    search: z.string().trim().max(120).optional(),
    category: z.string().min(1).max(180).optional(),
    status: z.enum(["active", "draft"]).optional(),
    salesChannel: salesChannelIdSchema.optional(),
    salesChannelState: z.enum(["published", "unpublished"]).optional(),
    appFilter: appListQuerySchema.appFilter,
}).strict();
const productMatchingSchema = matchingSchema(productMatchingFilterSchema);
type ProductMatching = z.infer<typeof productMatchingSchema>;

/** One slice of the products a bulk action's filter matches, with the revision each write claims. */
async function readProductSlice(db: Database, matching: ProductMatching, trashed: boolean, limit: number = BULK_MATCHING_SLICE) {
    const { filter } = matching;
    const appList = await planAppList(db, "product", products.id, { appFilter: filter.appFilter });
    return listMatchingProductClaims(db, {
        search: filter.search || undefined,
        categoryId: filter.category,
        showTrashed: trashed,
        status: trashed ? undefined : filter.status,
        salesChannelId: filter.salesChannel,
        salesChannelState: filter.salesChannelState,
        appCondition: appList.condition,
    }, readMatchingCursor(matching.cursor), limit);
}

const bulkDeleteSchema = z.object({
    products: productClaimsSchema.optional(),
    matching: productMatchingSchema.optional(),
    permanent: z.boolean().default(false)
});
const bulkDeleteOutcomeSchema = z.object({
    id: z.string(),
    status: z.enum(["trashed", "deleted", "blocked", "failed"]),
    code: z.string().nullable(),
    message: z.string().nullable(),
});

const productMutationConflictResponse = jsonResponse("Product revision or domain conflict", z.union([
    z.object({
        success: z.literal(false),
        error: z.object({
            code: z.literal("product_revision_conflict"),
            message: z.string(),
            details: z.object({
                expectedRevision: z.number().int().min(1),
                currentRevision: z.number().int().min(1).nullable(),
            }),
        }),
    }),
    z.object({
        success: z.literal(false),
        error: z.object({
            code: z.literal("product_media_sku_reference_conflict"),
            message: z.string(),
            details: z.object({
                affectedCount: z.number().int().positive(),
                affectedAssociationIds: z.array(z.string()).max(20),
                affectedSkus: z.array(z.object({
                    id: z.string(),
                    sku: z.string(),
                    imageId: z.string(),
                })).max(5),
            }),
        }),
    }),
    z.object({
        success: z.literal(false),
        error: z.object({
            code: z.string(),
            message: z.string(),
            details: z.unknown().optional(),
        }),
    }),
]).openapi("ProductMutationConflict")) as const;

const conflictMutationErrorResponses = {
    ...errorResponses,
    409: productMutationConflictResponse,
} as const;

// ── Barcode Lookup ──

const barcodeLookupRoute = createRoute({
    method: "get",
    path: "/lookup-barcode",
    operationId: "dashboard.products.lookup_barcode",
    permission: PERMISSIONS.PRODUCTS_VIEW,
    when: "Use when finding a product SKU by its barcode.",
    tags: ["Admin - Products"],
    summary: "Look up a product variant by barcode",
    request: {
        query: z.object({
            barcode: z.string().trim().min(1).max(50).openapi({ description: "Barcode value to search for" }),
        }),
    },
    responses: {
        200: jsonResponse("Variant found", successEnvelope(z.object({
            variant: z.object({
                id: z.string(),
                sku: z.string(),
                imageId: z.string().nullable(),
                selectedOptions: z.array(selectedProductOptionSchema),
                weight: z.number().nullable(),
                price: z.number(),
                stock: z.number(),
                reservedStock: z.number(),
                barcode: z.string().nullable(),
                barcodeType: z.string().nullable(),
            }).passthrough(),
            product: z.object({
                id: z.string(),
                name: z.string(),
                slug: z.string(),
                price: z.number(),
                isActive: z.boolean(),
            }).passthrough(),
        }))),
        404: errorResponses[404],
        409: productMutationConflictResponse,
    },
});

app.openapi(barcodeLookupRoute, async (c) => {
    const db = c.get("db");
    const { barcode } = c.req.valid("query");
    const result = await lookupByBarcode(db, barcode);
    if (!result) {
        throw new NotFoundError("No variant found with this barcode");
    }
    return ok(c, result);
});

// ── SKU Options (the bundle and page-offer pickers) ──

const skuOptionsRoute = createRoute({
    method: "get",
    path: "/sku-options",
    operationId: "dashboard.products.sku_options",
    permission: PERMISSIONS.PRODUCTS_VIEW,
    when: "Use when choosing SKUs of any product for a bundle's items or a product page's offers.",
    tags: ["Admin - Products"],
    summary: "Search SKUs of any product for a picker",
    description: "Live SKUs of any product (drafts and untracked SKUs too) by product name, SKU code or option value, a bounded page at a time: what a bundle's items and a product page's offers are chosen from.",
    request: {
        query: z.object({
            search: z.string().trim().max(120).optional().openapi({ description: "Product name, SKU code or option value" }),
            page: z.coerce.number().int().min(1).max(SKU_OPTIONS_PAGE_MAX).default(1).openapi({ description: `Page number, up to ${SKU_OPTIONS_PAGE_MAX}: search to narrow past it` }),
            limit: z.coerce.number().int().min(1).max(SKU_OPTIONS_LIMIT_MAX).default(10).openapi({ description: "SKUs per page" }),
        }),
    },
    responses: { 200: jsonResponse("A page of SKUs", successEnvelope(productSkuOptionsSchema)), ...errorResponses },
});

app.openapi(skuOptionsRoute, async (c) => {
    const { search, page, limit } = c.req.valid("query");
    return ok(c, await searchProductSkuOptions(c.get("db"), { search, page, limit }));
});

// ── List Products ──

const listRoute = createRoute({
    method: "get",
    path: "/",
    operationId: "dashboard.products.list",
    // =============================================
    // Products API
    // =============================================
    permission: PERMISSIONS.PRODUCTS_VIEW,
    agent: {
      exposure: "excluded",
      reason: "Legacy dashboard list may include oversized rich text and media projections; use dashboard.products.list_summaries.",
    },
    tags: ["Admin - Products"],
    summary: "List all products",
    request: {
        query: z.object({
            page: z.coerce.number().int().min(1).default(1).openapi({ description: "Page number; reaches the first 1,000 rows only, 10,000 on a Paid deployment (page_too_deep beyond), use after/before to go deeper" }),
            limit: z.coerce.number().int().min(1).max(100).default(10).openapi({ description: "Items per page" }),
            ...keysetQuerySchema,
            search: z.string().trim().max(120).optional().openapi({ description: "Search term" }),
            category: z.string().optional().openapi({ description: "Category ID filter" }),
            trashed: z.enum(["true", "false"]).optional().openapi({ description: "Show trashed items" }),
            status: z.enum(["active", "draft"]).optional().openapi({ description: "Active (on sale) or draft products only" }),
            salesChannel: salesChannelIdSchema.optional().openapi({ description: "Only products published to this sales channel (or, with salesChannelState=unpublished, not published to it)." }),
            salesChannelState: z.enum(["published", "unpublished"]).optional().openapi({ description: "With salesChannel: published (default) or unpublished products." }),
            view: z.enum(["full", "compact"]).optional().default("full").openapi({ description: "Compact lists omit rich descriptions" }),
            sort: z.enum(["name", "price", "category", "createdAt", "updatedAt"]).optional().default("updatedAt").openapi({ description: "Sort field" }),
            order: z.enum(["asc", "desc"]).optional().default("desc").openapi({ description: "Sort order" }),
            ...appListQuerySchema,
        })
    },
    responses: {
        200: jsonResponse("Cursor-paginated product list with a capped total", keysetPaginatedEnvelope("products", productSummarySchema, { appValues: appListValuesSchema })),
        ...errorResponses,
    }
});

app.openapi(listRoute, async (c) => {
    const db = c.get("db");
    const query = c.req.valid("query");
    // App columns and filters: nothing more is read unless the request names some.
    const appList = await planAppList(db, "product", products.id, query);
    const result = await listProducts(db, {
        appCondition: appList.condition,
        page: query.page,
        limit: query.limit,
        after: query.after,
        before: query.before,
        search: query.search || undefined,
        categoryId: query.category || undefined,
        showTrashed: query.trashed === "true",
        status: query.status,
        salesChannelId: query.salesChannel,
        salesChannelState: query.salesChannelState,
        includeDescription: query.view !== "compact",
        sort: query.sort as "name" | "price" | "category" | "createdAt" | "updatedAt" | undefined,
        order: query.order as "asc" | "desc" | undefined
    });
    const appValues = await appList.values(result.products.map((product) => product.id));
    return ok(c, { ...result, ...(appValues ? { appValues } : {}) });
});

// ── Bounded Product Summaries for Agents ──

const listAgentSummariesRoute = createRoute({
    method: "get",
    path: "/summaries",
    operationId: "dashboard.products.list_summaries",
    permission: PERMISSIONS.PRODUCTS_VIEW,
    when: "Use when finding products by name, SKU, status, category or brand.",
    tags: ["Admin - Products"],
    summary: "List bounded product summaries",
    request: {
        query: z.object({
            page: z.coerce.number().int().min(1).default(1),
            limit: z.coerce.number().int().min(1).max(50).default(20),
            ...keysetQuerySchema,
            search: z.string().trim().max(120).optional(),
            category: z.string().max(180).optional(),
            trashed: z.enum(["true", "false"]).optional(),
            sort: z.enum(["name", "price", "category", "createdAt", "updatedAt"]).optional().default("updatedAt"),
            order: z.enum(["asc", "desc"]).optional().default("desc"),
        }),
    },
    responses: {
        200: jsonResponse("Bounded product summaries, cursor-paginated with a capped total", keysetPaginatedEnvelope("products", productAgentSummarySchema)),
        ...errorResponses,
    },
});

app.openapi(listAgentSummariesRoute, async (c) => {
    const db = c.get("db");
    const query = c.req.valid("query");
    const result = await listProductAgentSummaries(db, {
        page: query.page,
        limit: query.limit,
        after: query.after,
        before: query.before,
        search: query.search || undefined,
        categoryId: query.category || undefined,
        showTrashed: query.trashed === "true",
        sort: query.sort,
        order: query.order,
    });
    return ok(c, result);
});

// ── Product Picker Summaries ──

const getByIdsRoute = createRoute({
    method: "get",
    path: "/by-ids",
    operationId: "dashboard.products.get_by_ids",
    permission: { anyOf: [PERMISSIONS.PRODUCTS_VIEW, PERMISSIONS.COLLECTIONS_VIEW] },
    when: "Use when you hold product IDs and need their names and status.",
    tags: ["Admin - Products"],
    summary: "Get lightweight product summaries for known IDs",
    request: {
        query: z.object({
            ids: z.string().optional().default("").openapi({
                description: "Comma-separated product IDs. At most 100 IDs are resolved.",
            }),
        }),
    },
    responses: {
        200: jsonResponse("Product summaries", successEnvelope(z.object({
            products: z.array(productPickerSummarySchema),
        }))),
        ...errorResponses,
    },
});

app.openapi(getByIdsRoute, async (c) => {
    const db = c.get("db");
    const { ids } = c.req.valid("query");
    const products = await getProductsByIds(db, parseLookupIds(ids));
    return ok(c, { products });
});

// ── Bulk editor ──

const bulkEditSkuSchema = z.object({
    id: z.string(),
    label: z.string().nullable(),
    sku: z.string(),
    trackInventory: z.boolean(),
    onHand: z.number().int().nullable().openapi({ description: "On hand at the default location; null when not tracked." }),
    ships: z.boolean().openapi({ description: "A physical SKU: it ships and has a weight." }),
    weightGrams: z.number().nullable().openapi({ description: "Grams; null: no weight." }),
    stockVersion: z.number().int().min(0).openapi({ description: "Send as expectedStockVersion with a counted onHand." }),
});

const bulkEditReadRoute = createRoute({
    method: "get",
    path: "/bulk-edit",
    operationId: "dashboard.products.bulk_edit_read",
    permission: PERMISSIONS.PRODUCTS_VIEW,
    when: "Use when editing status, price or stock of several known products: it returns their SKUs and revisions.",
    tags: ["Admin - Products"],
    summary: "Read selected products and their SKUs for the bulk editor",
    description: `Status, price, compare-at price, shipping profile, per-SKU weight and on-hand of at most ${PRODUCT_BULK_EDIT_MAX} products, with each product's aggregateRevision. Save them all with dashboard.products.bulk_edit_save.`,
    request: {
        query: z.object({
            ids: z.string().max(PRODUCT_BULK_EDIT_MAX * 64).openapi({ description: `Comma-separated product IDs (at most ${PRODUCT_BULK_EDIT_MAX}).` }),
        }),
    },
    responses: {
        200: jsonResponse("Products for the bulk editor", successEnvelope(z.object({
            products: z.array(z.object({
                id: z.string(),
                name: z.string(),
                isActive: z.boolean(),
                aggregateRevision: z.number().int().min(1),
                price: z.number(),
                discountType: z.enum(["percentage", "flat"]),
                discountPercentage: z.number(),
                discountAmount: z.number(),
                hasOptions: z.boolean(),
                shippingProfileId: z.string().nullable().openapi({ description: "Null: the default profile (General). Save with the base section." }),
                skus: z.array(bulkEditSkuSchema),
            })),
        }))),
        ...errorResponses,
    },
});

app.openapi(bulkEditReadRoute, async (c) => {
    const { ids } = c.req.valid("query");
    return ok(c, { products: await readProductsForBulkEdit(c.get("db"), parseLookupIds(ids)) });
});

const bulkEditSaveRowSchema = z.object({
    id: z.string().min(1).max(180),
    expectedAggregateRevision: z.number().int().min(1).openapi({ description: "The aggregateRevision dashboard.products.bulk_edit_read returned; a product changed since fails alone (product_revision_conflict)." }),
    base: z.object({
        isActive: z.boolean().optional(),
        price: majorMoney(z.number().min(0).max(MAX_MAJOR_AMOUNT)).optional().openapi({ description: "A product without options: its price (major units)." }),
        discountType: z.enum(["percentage", "flat"]).optional(),
        discountPercentage: z.number().min(0).max(100).nullable().optional(),
        discountAmount: majorMoney(z.number().min(0).max(MAX_MAJOR_AMOUNT)).nullable().optional().openapi({ description: "With discountType flat: price minus the compare-at price's sale price, as the base section takes it." }),
        shippingProfileId: z.string().trim().min(1).max(128).nullable().optional().openapi({ description: "Null: the default profile (General)." }),
    }).strict().optional().openapi({ description: "Changed base fields, as dashboard.products.update_section (base) takes them." }),
    skus: z.array(z.object({
        id: z.string().min(1).max(180),
        weightGrams: z.number().min(0).max(MAX_SKU_WEIGHT_GRAMS).nullable().optional().openapi({ description: "Grams; null: no weight. A SKU that ships." }),
        onHand: z.number().int().min(0).max(MAX_SKU_STOCK).optional().openapi({ description: "Counted on hand at the default location. A tracked physical SKU; recorded in the stock ledger." }),
        expectedStockVersion: z.number().int().min(0).optional().openapi({ description: "Required with onHand: the SKU's stockVersion from dashboard.products.bulk_edit_read. Any stock change since (a sale) fails the row with stock_version_conflict instead of booking the count over it." }),
    }).strict().refine((sku) => (sku.onHand === undefined) === (sku.expectedStockVersion === undefined), {
        message: "Send expectedStockVersion with onHand, and only with it.",
        path: ["expectedStockVersion"],
    })).max(100).optional(),
}).strict().superRefine((row, context) => {
    // One entry per SKU: its weight and its count travel together (two entries would book one count twice).
    const seen = new Set<string>();
    row.skus?.forEach((sku, index) => {
        if (seen.has(sku.id)) context.addIssue({ code: "custom", path: ["skus", index, "id"], message: `SKU ${sku.id} appears twice in product ${row.id}: send its changes in one entry.` });
        seen.add(sku.id);
    });
});

/** The bulk editor's save body (exported for its schema test). */
export const bulkEditSaveBodySchema = z.object({
    products: z.array(bulkEditSaveRowSchema).min(1).max(PRODUCT_BULK_EDIT_MAX),
}).strict();

const bulkEditSaveRoute = createRoute({
    method: "post",
    path: "/bulk-edit",
    operationId: "dashboard.products.bulk_edit_save",
    // The route checks each change: base fields and weights need products.edit, counts products.adjust_stock.
    permission: { anyOf: [PERMISSIONS.PRODUCTS_EDIT, PERMISSIONS.PRODUCTS_ADJUST_STOCK] },
    // Per-row outcomes under each product's revision; counts keyed by the required Idempotency-Key.
    // Per-row sections, prices, SKU weights and counted stock. Money per row: a
    // row that changes a price, a discount, the shipping profile, activation or
    // a SKU's weight waits for the owner; stock counts and other rows do not.
    // A repeated Idempotency-Key replays the first response (routes/admin/
    // idempotency.ts) after the confirmation gate has passed it.
    agent: {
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
    when: "Use when saving status, price, shipping profile, SKU weight or counted stock of several products read with dashboard.products.bulk_edit_read, in one request with a result per product.",
    tags: ["Admin - Products"],
    summary: "Save the bulk editor's changed products in one request",
    description: `The changed rows of dashboard.products.bulk_edit_read (at most ${PRODUCT_BULK_EDIT_MAX}): status, price and discount, shipping profile, SKU weight and counted on hand at the default location. Every row commits in one batch, each under its own expectedAggregateRevision, so a row that fails (a stale revision, a refused value, a write that landed since the read) is reported in \`results\`, left whole, and the others stay saved. Counted quantities go through the stock ledger. The Idempotency-Key is required: a retry with the same key and body answers the first response, another body under it is refused. Each count names the stockVersion it was made against; a sale since fails that row (stock_version_conflict). Rows past what one request may spend on this plan (only counted SKUs cost: their low-stock refresh) come back in \`remaining\`, unsaved: send them again.`,
    request: { headers: idempotencyKeyHeaderSchema, body: jsonBody(bulkEditSaveBodySchema) },
    responses: {
        200: jsonResponse("Each row's outcome", successEnvelope(z.object({
            results: z.array(z.discriminatedUnion("status", [
                z.object({ id: z.string(), status: z.literal("saved"), aggregateRevision: z.number().int().min(1) }),
                z.object({ id: z.string(), status: z.literal("failed"), code: z.string(), message: z.string(), field: z.string().optional() }),
            ])),
            remaining: z.array(z.string()).openapi({ description: "Products not saved by this request (the plan's per-request share): send them again." }),
        }))),
        ...errorResponses,
    },
});

app.openapi(bulkEditSaveRoute, async (c) => {
    const db = c.get("db");
    const { products: rows } = c.req.valid("json");
    const permissions = c.get("adminPermissions") as ReadonlySet<string> | undefined;
    const edits = rows.some((row) => row.base !== undefined || row.skus?.some((sku) => sku.weightGrams !== undefined));
    if (edits && !permissions?.has(PERMISSIONS.PRODUCTS_EDIT)) {
        throw new ForbiddenError("Changing products needs the Edit products permission.");
    }
    if (rows.some((row) => row.skus?.some((sku) => sku.onHand !== undefined)) && !canAdjustStock(c)) {
        throw new ForbiddenError("Setting an on-hand quantity needs the Adjust stock permission.");
    }
    const key = c.req.valid("header")["idempotency-key"];
    if (!key) throw new ValidationError("Send an Idempotency-Key header: a stock change is never repeated by a retry.");
    const result = await saveProductBulkEdits(db, rows, {
        operationKey: await scopedRequestKey(c, "dashboard.products.bulk_edit_save", key),
        actorId: requestActorId(c) ?? null,
        queryBudget: planLimits().lists.bulkEditQueries,
    });
    const saved = result.results.filter((row) => row.status === "saved").map((row) => row.id);
    // The rows are committed: nothing after them may turn their answer into an error.
    if (saved.length > 0) {
        try {
            await refreshRecommendationsAfterWrite(c, db, saved);
        } catch (error) {
            console.warn(`[products] bulk edit recommendation refresh failed: ${error instanceof Error ? error.name : "error"}`);
        }
    }
    return ok(c, result);
});

// ── Create Product ──

const createProductRoute = createRoute({
    method: "post",
    path: "/",
    operationId: "dashboard.products.create",
    permission: PERMISSIONS.PRODUCTS_CREATE,
    // The agents' one product create: the product's id derives from the Idempotency-Key (a retry answers
    // the first product), media may be imported by sourceUrl, and collectionIds join in the same write.
    // Money when it goes on sale at once, or joins a collection a discount targets (what it holds is what
    // the discount prices).
    agent: {
      openWorld: true,
      idempotency: "supported",
      moneyFields: { fields: {}, buyable: [{ input: "/body/isActive", equals: [true] }], references: { collection: "/body/collectionIds" } },
      limits: { response: 16_384 },
    },
    when: "Use when creating a new product or item to sell: a simple product with a price and units in stock, or a shirt or t-shirt in sizes and colours (variants), each with price and stock; publish it or keep a draft.",
    tags: ["Admin - Products"],
    summary: "Create a product",
    description: "Create the complete product atomically. Discover categoryId with dashboard.categories.form_options and attributeId with dashboard.attributes.list_summaries. Each media[] item names its file by exactly one of mediaId (a media library file: the id an upload or dashboard.media.import_url returns) or sourceUrl (a public HTTPS image address: after the request's other checks pass, the create downloads it a few at a time within one deadline and reuses a URL imported before; a source's refusal answers 400 and a source that cannot serve now 503, with no product created; sourceUrl states the per-create limit). Its attachment id (pmed_*) is optional and only needed when a variant's imageId names that image (variant imageId is the pmed_* id, never the media file's id); without isPrimary the first item is featured. collectionIds adds the product to manual collections in the same write. Option/value/variant draft IDs only correlate this request. Each variant selectedOptionValueIds must follow option order. Send an Idempotency-Key: a retry of the same request answers the product the first one created (Idempotent-Replayed: true), even after a lost answer; another body under the key is refused for 24 hours and never answered with another body's product.",
    request: { headers: idempotencyKeyHeaderSchema, body: jsonBody(createProductRequestSchema) },
    responses: {
        201: jsonResponse("Product created", successEnvelope(z.object({
            id: z.string(),
            aggregateRevision: z.number().int().min(1),
        }))),
        ...errorResponses,
    }
});

/**
 * The product id a request under an Idempotency-Key always creates: the
 * caller, the operation, the key and the request itself (the digest its
 * Idempotency-Key record compares). A retry of the same request finds the
 * product its first attempt made, even when that attempt's answer was lost
 * and its record is gone, and two racing attempts make one product. Another
 * body under the key is another request: it is refused while the key's
 * record is kept (422 idempotency_key_reused), and is never answered with a
 * product another body made.
 */
async function keyedProductId(c: Context, key: string): Promise<string> {
    const scoped = await scopedRequestKey(c, "dashboard.products.create", key);
    return `prod_${(await sha256Hex(`product-create\n${scoped}\n${await idempotentRequestDigest(c)}`)).slice(0, 24)}`;
}

/** The product a key created earlier, or null; one in the trash is refused rather than created again. */
async function keyedProduct(db: Database, id: string): Promise<{ id: string; aggregateRevision: number } | null> {
    const row = await db.select({ id: products.id, aggregateRevision: products.aggregateRevision, deletedAt: products.deletedAt })
        .from(products).where(eq(products.id, id)).get();
    if (!row) return null;
    if (row.deletedAt) {
        throw new ConflictError("The product this Idempotency-Key created is in the trash. Restore it, or use a new key to create another.");
    }
    return { id: row.id, aggregateRevision: row.aggregateRevision };
}

const WORKER_LIMIT_MESSAGE = "The product was not created: this request reached the Worker's limit on database queries. Images already downloaded are kept in the media library and reused; send the same request again, or name fewer images by sourceUrl (import the rest with dashboard.media.import_url and name them by mediaId).";

/**
 * The create's media list with every `sourceUrl` image downloaded into the
 * media library (named after its URL, so a URL imported before is reused)
 * and named by its media id, as a step `createProduct` runs once every check
 * that needs no media has passed: a create refused for its category, slug,
 * SKUs or collections downloads nothing. Downloads run a few at a time under
 * one shared deadline; one the source refuses fails the create (400), one
 * the source was too slow or down for answers 503, so the retry downloads
 * only what is still missing. Checked before anything is read: the Upload
 * media permission, and at most `planLimits().productImageImports.perCreate`
 * addresses; each file is at most its `maxBytes` (refused, 400, before it is
 * stored), so the create's D1 queries stay within the plan's.
 */
function importedMedia(c: Context, db: Database, request: CreateProductRequest): {
    data: CreateProductInput;
    media?: () => Promise<CreateProductInput["media"]>;
} {
    const urls = request.media.flatMap((item) => item.sourceUrl !== undefined ? [item.sourceUrl] : []);
    const named = request.media.map(({ sourceUrl: _url, mediaId, ...attachment }) => ({ ...attachment, mediaId: mediaId ?? "" }));
    const data = { ...request, media: named };
    if (urls.length === 0) return { data };
    if (!(c.get("adminPermissions") as ReadonlySet<string> | undefined)?.has(PERMISSIONS.MEDIA_UPLOAD)) {
        throw new ForbiddenError("Importing an image by sourceUrl needs the Upload media permission. Name a media library file by mediaId instead.");
    }
    const { perCreate: bound, maxBytes } = planLimits().productImageImports;
    if (urls.length > bound) {
        throw new ValidationError(
            `One product create imports at most ${bound} images by sourceUrl on this plan; this one names ${urls.length}. Import the rest with dashboard.media.import_url first and name them by mediaId.`,
            { field: "media", limit: bound },
        );
    }
    return {
        data,
        media: async () => {
            // Loaded only for a create that imports: the store-transfer module is not part of every product write.
            const { ImportBudget, importRemoteImages } = await import("@scalius/core/modules/store-transfer");
            const deadline = Date.now() + MEDIA_IMPORT_TIMEOUT_MS;
            const { outcomes } = await importRemoteImages(db, urls, {
                budget: new ImportBudget(MEDIA_IMPORT_TIMEOUT_MS),
                importMedia: async ({ sourceUrl, mediaId, filename }) => {
                    const file = await importMediaFromUrl({
                        db, bucket: c.env.BUCKET, sourceUrl, mediaId, ...(filename ? { filename } : {}),
                        timeoutMs: Math.max(1, deadline - Date.now()),
                        maxBytes,
                    });
                    return { id: file.id, kind: file.kind };
                },
            });
            const refused: Array<{ path: Array<string | number>; message: string }> = [];
            let unavailable: "source" | "worker_limit" | null = null;
            const media = request.media.map((item, index) => {
                const { sourceUrl, mediaId, ...attachment } = item;
                if (sourceUrl === undefined) return { ...attachment, mediaId: mediaId! };
                const outcome = outcomes.get(sourceUrl);
                if (outcome?.status === "ready") return { ...attachment, mediaId: outcome.media.id };
                if (outcome?.status === "failed" && !outcome.retryable) refused.push({ path: ["media", index, "sourceUrl"], message: outcome.message });
                else if (outcome?.status === "pending" && outcome.reason === "worker_limit") unavailable = "worker_limit";
                else unavailable ??= "source";
                return { ...attachment, mediaId: "" };
            });
            if (refused.length > 0) {
                throw new ValidationError(`media.${refused[0]!.path[1]}.sourceUrl: ${refused[0]!.message}`, { field: refused[0]!.path.join("."), issues: refused });
            }
            if (unavailable === "worker_limit") throw new ServiceUnavailableError(WORKER_LIMIT_MESSAGE);
            if (unavailable) {
                throw new ServiceUnavailableError("The product was not created: an image source did not answer in time or is unavailable. Images already downloaded are kept in the media library and reused; send the same request again, or upload the file and name it by mediaId.");
            }
            return media;
        },
    };
}

app.openapi(createProductRoute, async (c) => {
    const db = c.get("db");
    const request = c.req.valid("json");
    assertCanWriteCosts(c, productWriteSetsCosts(request));
    assertCanWriteStock(c, writeSetsStock(request));
    if ((request.collectionIds?.length ?? 0) > 0 && !(c.get("adminPermissions") as ReadonlySet<string> | undefined)?.has(PERMISSIONS.COLLECTIONS_EDIT)) {
        throw new ForbiddenError("Adding a product to collections needs the Edit collections permission. Leave collectionIds out to create it alone.");
    }
    const { data, media } = importedMedia(c, db, request);
    const key = c.req.valid("header")["idempotency-key"];
    const id = key ? await keyedProductId(c, key) : undefined;
    const replay = async () => {
        const earlier = id ? await keyedProduct(db, id) : null;
        if (!earlier) return null;
        c.header("Idempotent-Replayed", "true");
        return created(c, earlier);
    };
    const earlier = await replay();
    if (earlier) return earlier;

    let result: { id: string; aggregateRevision: number };
    try {
        result = await createProduct(db, data, { ...(id ? { id } : {}), ...(media ? { media } : {}) });
    } catch (error) {
        const { isWorkerLimitError } = await import("@scalius/core/modules/store-transfer");
        // The create's batch is one statement: a create stopped by the Worker's limits wrote nothing.
        if (isWorkerLimitError(error)) throw new ServiceUnavailableError(WORKER_LIMIT_MESSAGE);
        // A concurrent attempt under the same key created it first.
        const raced = await replay();
        if (raced) return raced;
        throw error;
    }

    await refreshRecommendationsAfterWrite(c, db, [result.id]);
    return created(c, result);
});

// ── Bulk Delete Products ──

const bulkDeleteRoute = createRoute({
    method: "post",
    path: "/bulk-delete",
    operationId: "dashboard.products.bulk_delete",
    permission: PERMISSIONS.PRODUCTS_BULK_OPERATIONS,
    agent: { risk: "destructive", revision: "required" },
    when: "Use when moving several products to trash at once.",
    tags: ["Admin - Products"],
    summary: "Bulk delete products",
    request: { body: jsonBody(bulkDeleteSchema) },
    responses: {
        200: jsonResponse("Products deleted", successEnvelope(z.object({
            products: z.array(z.object({
                id: z.string(),
                aggregateRevision: z.number().int().min(1),
            })),
            deletedIds: z.array(z.string()),
            outcomes: z.array(bulkDeleteOutcomeSchema),
            matching: matchingResultSchema.optional(),
        }))),
        ...conflictMutationErrorResponses,
    }
});

app.openapi(bulkDeleteRoute, async (c) => {
    const db = c.get("db");
    const data = c.req.valid("json");
    requireOneSelection(data.products, data.matching);
    // Permanent deletes write per product: a smaller slice on the Free plan.
    const slice = data.matching
        ? await readProductSlice(db, data.matching, data.permanent, data.permanent ? planLimits().lists.bulkPerRowSlice : BULK_MATCHING_SLICE)
        : null;
    const claims = slice ? slice.claims : data.products!;
    const result = claims.length > 0 ? await bulkDeleteProducts(db, claims, data.permanent) : { revisions: [], outcomes: [] };
    const deletedIds = result.outcomes
        .filter((outcome) => outcome.status === "deleted")
        .map((outcome) => outcome.id);
    const done = result.outcomes.filter((outcome) => outcome.status === "deleted" || outcome.status === "trashed").length;
    return ok(c, {
        products: result.revisions.map((revision, index) => ({
            id: claims[index]!.id,
            aggregateRevision: revision.aggregateRevision,
        })),
        deletedIds,
        outcomes: result.outcomes,
        ...(slice ? { matching: { processed: done, skipped: result.outcomes.length - done, next: slice.next } satisfies MatchingResult } : {}),
    });
});

// ── Bulk Restore Products ──

app.openapi(createRoute({
    method: "post",
    path: "/bulk-restore",
    operationId: "dashboard.products.bulk_restore",
    permission: PERMISSIONS.PRODUCTS_BULK_OPERATIONS,
    agent: { revision: "required", moneyFields: { fields: {}, buyable: [{ input: "/body/products/*/id", any: true }] } },
    when: "Use when restoring several trashed products, by ids or by a filter.",
    tags: ["Admin - Products"],
    summary: "Restore several trashed products",
    description: "Restores the listed products, or one slice of the trashed products a filter matches (`matching`). A product that cannot be restored is reported in `outcomes`.",
    request: {
        body: jsonBody(z.object({
            products: productClaimsSchema.optional(),
            matching: productMatchingSchema.optional(),
        })),
    },
    responses: {
        200: jsonResponse("Products restored", successEnvelope(z.object({
            outcomes: z.array(z.object({
                id: z.string(),
                status: z.enum(["restored", "blocked"]),
                code: z.string().nullable(),
                message: z.string().nullable(),
            })),
            matching: matchingResultSchema.optional(),
        }))),
        ...conflictMutationErrorResponses,
    },
}), async (c) => {
    const db = c.get("db");
    const data = c.req.valid("json");
    requireOneSelection(data.products, data.matching);
    const slice = data.matching ? await readProductSlice(db, data.matching, true, planLimits().lists.bulkPerRowSlice) : null;
    const claims = slice ? slice.claims : data.products!;
    const { outcomes } = claims.length > 0 ? await bulkRestoreProducts(db, claims) : { outcomes: [] };
    const restored = outcomes.filter((outcome) => outcome.status === "restored").map((outcome) => outcome.id);
    if (restored.length > 0) await refreshRecommendationsAfterWrite(c, db, restored);
    return ok(c, {
        outcomes,
        ...(slice ? { matching: { processed: restored.length, skipped: outcomes.length - restored.length, next: slice.next } satisfies MatchingResult } : {}),
    });
});

// ── Bulk Update Products ──

const bulkUpdateRoute = createRoute({
    method: "post",
    path: "/bulk-update",
    operationId: "dashboard.products.bulk_update",
    permission: PERMISSIONS.PRODUCTS_BULK_OPERATIONS,
    agent: { revision: "required", moneyFields: { fields: {}, buyable: [{ input: "/body/isActive", equals: [true] }] } },
    when: "Use when setting status (active/draft) or category on up to 90 products by id from the product list.",
    tags: ["Admin - Products"],
    summary: "Set status and/or category on several products",
    description: "Changes every listed product together, except that activating skips (and lists in `skipped`) products where the product or one of its live SKUs has no price above 0.",
    request: {
        body: jsonBody(z.object({
            products: productClaimsSchema.optional(),
            matching: productMatchingSchema.optional(),
            isActive: z.boolean().optional(),
            categoryId: z.string().min(1).max(180).optional(),
        })),
    },
    responses: {
        200: jsonResponse("Products updated", successEnvelope(z.object({
            products: z.array(z.object({ id: z.string(), aggregateRevision: z.number().int().min(1) })),
            skipped: z.array(z.object({ id: z.string(), name: z.string(), reason: z.enum(["needs_price"]) })),
            matching: matchingResultSchema.optional(),
        }))),
        ...conflictMutationErrorResponses,
    },
});

app.openapi(bulkUpdateRoute, async (c) => {
    const db = c.get("db");
    const { products: listed, matching, ...changes } = c.req.valid("json");
    requireOneSelection(listed, matching);
    const slice = matching ? await readProductSlice(db, matching, false) : null;
    const claims = slice ? slice.claims : listed!;
    const result = claims.length > 0 ? await bulkUpdateProducts(db, claims, changes) : { products: [], skipped: [] };
    if (result.products.length > 0) {
        await refreshRecommendationsAfterWrite(c, db, result.products.map((product) => product.id));
    }
    return ok(c, {
        ...result,
        ...(slice ? { matching: { processed: result.products.length, skipped: result.skipped.length, next: slice.next } satisfies MatchingResult } : {}),
    });
});

// ── Publishing (MARKETS-DESIGN D6) ──

app.openapi(createRoute({
    method: "post",
    path: "/publications",
    operationId: "dashboard.products.publications_bulk",
    // Publishing (MARKETS-DESIGN D6): one product's channels, and many at once.
    permission: PERMISSIONS.PRODUCTS_BULK_OPERATIONS,
    // Publishing (MARKETS-DESIGN D6): not under the product's revision.
    agent: { moneyFields: { fields: {}, buyable: [{ input: "/body/action", equals: ["publish"] }] } },
    when: "Use when publishing or unpublishing up to 90 products on sales channels (online store, Google, Meta, agents).",
    tags: ["Admin - Products"],
    summary: "Publish or unpublish products on sales channels",
    description: "Up to 90 products on up to 10 channels in one write. A product already in that state is left alone. Unpublishing from the online store takes the product off the storefront (its page answers 404, listings and sitemaps drop it); from Google, Meta or AI agents, off that feed or UCP.",
    request: { body: jsonBody(bulkPublicationsSchema.extend({
        productIds: bulkPublicationsSchema.shape.productIds.optional(),
        matching: productMatchingSchema.optional(),
    })) },
    responses: {
        200: jsonResponse("The products and channels written", successEnvelope(z.object({
            productIds: z.array(z.string()),
            channelIds: z.array(z.string()),
            matching: matchingResultSchema.optional(),
        }))),
        ...errorResponses,
    },
}), async (c) => {
    const db = c.get("db");
    const { matching, productIds, ...input } = c.req.valid("json");
    requireOneSelection(productIds, matching);
    const slice = matching ? await readProductSlice(db, matching, false) : null;
    const ids = slice ? slice.claims.map((claim) => claim.id) : productIds!;
    if (ids.length === 0) {
        return ok(c, { productIds: [], channelIds: input.channelIds, matching: { processed: 0, skipped: 0, next: null } });
    }
    const result = await setProductPublications(db, { ...input, productIds: ids });
    await refreshRecommendationsAfterWrite(c, db, result.productIds);
    return ok(c, {
        ...result,
        ...(slice ? { matching: { processed: result.productIds.length, skipped: 0, next: slice.next } satisfies MatchingResult } : {}),
    });
});

app.openapi(createRoute({
    method: "put",
    path: "/{id}/publications",
    operationId: "dashboard.products.publications_set",
    permission: PERMISSIONS.PRODUCTS_EDIT,
    agent: { moneyFields: { fields: {}, buyable: [{ input: "/body/channelIds/*", any: true }] } },
    when: "Use when choosing exactly which sales channels one product is published to.",
    tags: ["Admin - Products"],
    summary: "Publish a product to exactly these sales channels",
    description: "The product page's Publishing card: every listed channel publishes the product, every other channel unpublishes it. It does not change the product's revision.",
    request: { params: z.object({ id: z.string().min(1).max(64) }), body: jsonBody(productPublicationsSchema) },
    responses: {
        200: jsonResponse("The product and the channels it is published to", successEnvelope(z.object({ product: ProductResource, salesChannelIds: z.array(z.string()) }))),
        ...errorResponses,
    },
}), async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    const salesChannelIds = await setProductChannels(db, id, c.req.valid("json").channelIds);
    await refreshRecommendationsAfterWrite(c, db, [id]);
    return ok(c, { product: await readProductResource(db, id), salesChannelIds });
});

// ── Duplicate Product ──

const duplicateProductRoute = createRoute({
    method: "post",
    path: "/{id}/duplicate",
    operationId: "dashboard.products.duplicate",
    permission: PERMISSIONS.PRODUCTS_CREATE,
    when: "Use when copying a product as a new draft.",
    tags: ["Admin - Products"],
    summary: "Copy a product as a new draft",
    description: "Copies text, pricing, media, attributes, sections, content blocks, quantity bundles, the page template, EMI and tax class, custom fields (namespace custom), options and variants with their cost per item and selling settings. The copy is a draft with no stock, new SKUs (…-COPY) and generated barcodes.",
    request: {
        params: z.object({ id: z.string() }),
        body: jsonBody(z.object({ name: z.string().trim().min(1).max(255).openapi({ description: "Title of the copy" }) })),
    },
    responses: {
        201: jsonResponse("Product copied", successEnvelope(z.object({
            id: z.string(),
            aggregateRevision: z.number().int().min(1),
        }))),
        ...conflictMutationErrorResponses,
    },
});

app.openapi(duplicateProductRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    const { name } = c.req.valid("json");
    return created(c, await duplicateProduct(db, id, name));
});

// ── Bounded Product Sections ──

const getProductSectionRoute = createRoute({
    method: "get",
    path: "/{id}/sections/{section}",
    operationId: "dashboard.products.get_section",
    permission: PERMISSIONS.PRODUCTS_VIEW,
    when: "Use when reading one part of a product (details, pricing, SEO, media, variants) before editing it.",
    tags: ["Admin - Products"],
    summary: "Read one bounded semantic section of a product",
    request: {
        params: z.object({
            id: z.string(),
            section: productSemanticSectionSchema,
        }),
        query: productSemanticSectionQuerySchema,
    },
    responses: { 200: jsonResponse("Bounded product section", successEnvelope(productSemanticSectionResponseSchema)), ...errorResponses },
});

app.openapi(getProductSectionRoute, async (c) => {
    const db = c.get("db");
    const { id, section } = c.req.valid("param");
    const result = await getProductSemanticSection(
        db,
        id,
        section,
        c.req.valid("query"),
    );
    if (!result) throw new NotFoundError("Product not found");
    return ok(c, result);
});

const writableProductSectionSchema = z.enum([
    "base",
    "text",
    "media",
    "attributes",
    "additional_info",
    "additional_info_text",
    "content_blocks",
    "template",
    "bundles",
    "kits",
    "page_offers",
]);

const updateProductSectionRoute = createRoute({
    method: "patch",
    path: "/{id}/sections/{section}",
    operationId: "dashboard.products.update_section",
    permission: PERMISSIONS.PRODUCTS_EDIT,
    agent: {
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
    when: "Use when editing one part of a product: SEO title and description, name, description, pricing, media or organisation.",
    tags: ["Admin - Products"],
    summary: "Update one semantic section with product revision control",
    request: {
        params: z.object({
            id: z.string(),
            section: writableProductSectionSchema,
        }),
        body: jsonBody(productSemanticSectionPatchSchema),
    },
    responses: { 200: jsonResponse("Product section updated", successEnvelope(aggregateRevisionResponseSchema)), ...conflictMutationErrorResponses },
});

app.openapi(updateProductSectionRoute, async (c) => {
    const db = c.get("db");
    const { id, section } = c.req.valid("param");
    const patch = c.req.valid("json");
    if (patch.section !== section) {
        throw new ValidationError("Body section must match the section path parameter.");
    }
    try {
        const result = await updateProductSemanticSection(db, id, patch);
        if (!result) throw new NotFoundError("Product not found");

        await refreshRecommendationsAfterWrite(c, db, [id]);
        return ok(c, result);
    } catch (error: unknown) {
        if (error instanceof Error) {
            if (error.message === "Product not found") throw new NotFoundError(error.message);
            if (error.message.includes("slug")) throw new ValidationError(error.message);
        }
        throw error;
    }
});

// ── Get Product By ID ──

const getByIdRoute = createRoute({
    method: "get",
    path: "/{id}",
    operationId: "dashboard.products.get",
    permission: PERMISSIONS.PRODUCTS_VIEW,
    agent: { exposure: "excluded", reason: "Legacy oversized aggregate projection; use dashboard.products.get_section." },
    tags: ["Admin - Products"],
    summary: "Get a product by ID with all details",
    request: { params: z.object({ id: z.string() }) },
    responses: { 200: jsonResponse("Product details", successEnvelope(adminProductDetailSchema)), 404: errorResponses[404] }
});

app.openapi(getByIdRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    const product = await getProductDetails(db, id, relatedObjectsProjection(c, "product", id));
    if (!product) throw new NotFoundError("Product not found");
    return ok(c, presentSkuCosts(c, withRelatedObjects(product)));
});

// ── Update Product ──

const updateProductRoute = createRoute({
    method: "put",
    path: "/{id}",
    operationId: "dashboard.products.update",
    permission: PERMISSIONS.PRODUCTS_EDIT,
    agent: {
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
    when: "Use when replacing a whole product in the editor; prefer update_section for one part.",
    tags: ["Admin - Products"],
    summary: "Update a product",
    description: "Replaces the product's details under expectedAggregateRevision; unchanged details are not rewritten. Everything else an editor Save changed goes in the same write: optionMatrix (the complete options and SKUs, as dashboard.product_options.save_matrix takes them) or defaultSku (the hidden SKU of a product without options), contentBlocks, bundles, pageTemplate, emiEligible and skuCosts (each naming the cost it replaces; a new optionMatrix row by its draft id). All of it is checked before anything is written: a refused save changes nothing.",
    request: { params: z.object({ id: z.string() }), body: jsonBody(updateProductSchema) },
    responses: { 200: jsonResponse("Product updated", successEnvelope(aggregateRevisionResponseSchema)), ...conflictMutationErrorResponses }
});

app.openapi(updateProductRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    const data = c.req.valid("json");
    assertCanWriteCosts(c, productWriteSetsCosts(data));
    assertCanWriteStock(c, writeSetsStock(data));
    try {
        const result = await updateProduct(db, id, data, requestActorId(c) ?? undefined);

        await refreshRecommendationsAfterWrite(c, db, [id]);
        return ok(c, result);
    } catch (error: unknown) {
        if (error instanceof Error) {
            if (error.message === "Product not found") throw new NotFoundError(error.message);
            // A taken web address stays a 409 so the editor can name the field.
            if (error.message?.includes("slug") && !(error instanceof ConflictError)) throw new ValidationError(error.message);
        }
        throw error;
    }
});

// ── Delete Product ──

const deleteProductRoute = createRoute({
    method: "delete",
    path: "/{id}",
    operationId: "dashboard.products.trash",
    permission: PERMISSIONS.PRODUCTS_DELETE,
    agent: { risk: "destructive", revision: "required" },
    when: "Use when moving one product to trash.",
    tags: ["Admin - Products"],
    summary: "Soft-delete a product",
    request: { params: z.object({ id: z.string() }), query: expectedRevisionQuerySchema },
    responses: { 200: jsonResponse("The product, in the trash", productResourceEnvelope), ...conflictMutationErrorResponses }
});

app.openapi(deleteProductRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    await deleteProduct(db, id, c.req.valid("query").expectedRevision);

    return ok(c, { product: await readProductResource(db, id) });
});

// ── Restore Product ──

const restoreProductRoute = createRoute({
    method: "post",
    path: "/{id}/restore",
    operationId: "dashboard.products.restore",
    permission: PERMISSIONS.PRODUCTS_RESTORE,
    agent: {
      revision: "required",
      moneyFields: {
        read: "dashboard.products.get_section",
        readPath: { section: "=base" },
        fields: {},
        buyable: [{ read: "/data/product/isActive", equals: [true] }],
      },
    },
    when: "Use when bringing one trashed product back.",
    tags: ["Admin - Products"],
    summary: "Restore a soft-deleted product",
    request: { params: z.object({ id: z.string() }), body: jsonBody(expectedRevisionBodySchema) },
    responses: { 200: jsonResponse("The restored product", productResourceEnvelope), ...conflictMutationErrorResponses }
});

app.openapi(restoreProductRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    await restoreProduct(db, id, c.req.valid("json").expectedRevision);

    await refreshRecommendationsAfterWrite(c, db, [id]);
    return ok(c, { product: await readProductResource(db, id) });
});

// ── Permanent Delete Product ──

const permanentDeleteRoute = createRoute({
    method: "delete",
    path: "/{id}/permanent",
    operationId: "dashboard.products.delete_permanently",
    permission: PERMISSIONS.PRODUCTS_PERMANENT_DELETE,
    agent: { risk: "destructive", revision: "required" },
    when: "Use when a trashed product without stock history must be deleted for good.",
    tags: ["Admin - Products"],
    summary: "Permanently delete a product",
    request: { params: z.object({ id: z.string() }), query: expectedRevisionQuerySchema },
    responses: { 204: noContentResponse, ...conflictMutationErrorResponses }
});

app.openapi(permanentDeleteRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    await permanentlyDeleteProduct(db, id, c.req.valid("query").expectedRevision);

    return noContent(c);
});

// ── Create Variant ──

const createVariantRoute = createRoute({
    method: "post",
    path: "/{id}/variants",
    operationId: "dashboard.product_variants.create",
    permission: PERMISSIONS.PRODUCTS_EDIT,
    agent: {
      moneyFields: {
        read: "dashboard.products.get_section",
        readPath: { section: "=base" },
        fields: {},
        buyable: [{ read: "/data/product/isActive", equals: [true] }],
      },
      revision: "required",
    },
    when: "Use when adding one SKU (variant) to an existing optioned product.",
    tags: ["Admin - Products"],
    summary: "Create a product variant",
    request: { params: z.object({ id: z.string() }), body: jsonBody(createVariantSchema) },
    responses: {
        201: jsonResponse("Variant created", successEnvelope(productVariantMutationSchema as z.ZodTypeAny)),
        ...conflictMutationErrorResponses,
    }
});

app.openapi(createVariantRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    const data = c.req.valid("json");
    assertCanWriteStock(c, writeSetsStock(data));
    try {
        const result = await createVariant(db, id, data);
        if (!result) throw new NotFoundError("Failed to create variant");

        return created(c, presentSkuCost(c, result));
    } catch (error: unknown) {
        if (error instanceof Error && error.message?.includes("SKU")) throw new ValidationError(error.message);
        throw error;
    }
});

// ── List Variants ──

const listVariantsRoute = createRoute({
    method: "get",
    path: "/{id}/variants",
    operationId: "dashboard.product_variants.list",
    permission: PERMISSIONS.PRODUCTS_VIEW,
    when: "Use when listing one product's SKUs with prices and stock.",
    tags: ["Admin - Products"],
    summary: "List variants for a product",
    request: { params: z.object({ id: z.string() }) },
    responses: {
        200: jsonResponse("Variant list", successEnvelope(z.object({
            variants: z.array(productVariantSchema),
        }) as z.ZodTypeAny)),
        ...conflictMutationErrorResponses,
    }
});

app.openapi(listVariantsRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    const variants = await getProductVariants(db, id);
    return ok(c, presentSkuCosts(c, { variants }));
});

// ── Update Variant ──

const updateVariantRoute = createRoute({
    method: "put",
    path: "/{id}/variants/{variantId}",
    operationId: "dashboard.product_variants.update",
    permission: PERMISSIONS.PRODUCTS_EDIT,
    agent: {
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
    when: "Use when editing one SKU's code, price, barcode, weight or options in the product editor.",
    tags: ["Admin - Products"],
    summary: "Update a product variant",
    request: { params: z.object({ id: z.string(), variantId: z.string() }), body: jsonBody(updateVariantSchema) },
    responses: {
        200: jsonResponse("Variant updated", successEnvelope(productVariantMutationSchema as z.ZodTypeAny)),
        ...conflictMutationErrorResponses,
    }
});

app.openapi(updateVariantRoute, async (c) => {
    const db = c.get("db");
    const { id, variantId } = c.req.valid("param");
    const data = c.req.valid("json");
    assertCanWriteStock(c, writeSetsStock(data));
    try {
        const result = await updateVariant(db, id, variantId, data, requestActorId(c) ?? undefined);
        if (!result) throw new NotFoundError("Variant not found");

        return ok(c, presentSkuCost(c, result));
    } catch (error: unknown) {
        if (error instanceof Error) {
            if (error.message === "Variant not found") throw new NotFoundError(error.message);
            if (error.message?.includes("SKU")) throw new ValidationError(error.message);
        }
        throw error;
    }
});

// ── Delete Variant ──

const deleteVariantRoute = createRoute({
    method: "delete",
    path: "/{id}/variants/{variantId}",
    operationId: "dashboard.product_variants.retire",
    permission: PERMISSIONS.PRODUCTS_EDIT,
    agent: { risk: "destructive", revision: "required" },
    when: "Use when removing a SKU from a product (it is retired, its history kept).",
    tags: ["Admin - Products"],
    summary: "Delete a product variant",
    request: { params: z.object({ id: z.string(), variantId: z.string() }), query: expectedRevisionQuerySchema },
    responses: { 200: jsonResponse("The product without the retired SKU", productResourceEnvelope), ...conflictMutationErrorResponses }
});

app.openapi(deleteVariantRoute, async (c) => {
    const db = c.get("db");
    const { id, variantId } = c.req.valid("param");
    try {
        await deleteVariant(db, id, variantId, c.req.valid("query").expectedRevision);

        return ok(c, { product: await readProductResource(db, id) });
    } catch (error: unknown) {
        if (error instanceof Error && error.message === "Variant not found") throw new NotFoundError(error.message);
        throw error;
    }
});

const saveOptionMatrixRoute = createRoute({
    method: "put",
    path: "/{id}/options/matrix",
    operationId: "dashboard.product_options.save_matrix",
    permission: PERMISSIONS.PRODUCTS_EDIT,
    agent: { impact: "money", revision: "required" },
    when: "Use when changing a product's options (size, colour...) and its full SKU matrix in one save.",
    tags: ["Admin - Products"],
    summary: "Save the complete normalized product option matrix",
    request: { params: z.object({ id: z.string() }), body: jsonBody(productOptionMatrixSchema) },
    responses: { 200: jsonResponse("Option matrix saved", successEnvelope(aggregateRevisionResponseSchema)), ...conflictMutationErrorResponses },
});

app.openapi(saveOptionMatrixRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    const matrix = c.req.valid("json");
    assertCanWriteStock(c, writeSetsStock(matrix));
    const result = await saveProductOptionMatrix(db, id, matrix, requestActorId(c) ?? undefined);

    await refreshRecommendationsAfterWrite(c, db, [id]);
    return ok(c, result);
});

export { app as adminProductsRoutes };
