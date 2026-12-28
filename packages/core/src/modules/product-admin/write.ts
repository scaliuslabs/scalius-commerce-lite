// Creating, updating and duplicating products under the aggregate revision.
import { skuCustomsColumns } from "@scalius/shared/sku-customs";
import { productRuleGuards, rethrowProductRuleViolation } from "./sellable-price";
import { buildKitCopyStatements, readKitItems } from "./kits";
import {
    brands,
    categories,
    collections,
    products,
    productVariants,
    productMedia,
    media,
    productRichContent,
    productAttributeValues,
    productOptionDefinitions,
    productOptionValues,
    productVariantOptionValues,
    taxClasses,
    customFieldDefinitions,
    customFieldValues,
    DEFAULT_SHIPPING_PROFILE_ID,
} from "@scalius/database/schema";
import { and, sql, eq, isNull, ne, or } from "drizzle-orm";
import {
    createProductSchema,
    PRODUCT_NAME_MAX_LENGTH,
    type CreateProductInput,
    type UpdateProductInput,
} from "./validation";
import { identityKey } from "@scalius/shared/identity-key";
import { DEFAULT_PRODUCT_CONDITION } from "@scalius/shared/product-condition";
import { createFreeShippingProfileStatement, resolveProductShippingProfile } from "./shipping-profile";
import { nanoid } from "nanoid";
import { AppError, NotFoundError, ConflictError, ValidationError } from "@scalius/core/errors";
import { buildBatchGuard, chunkForD1, holdCacheClock, holdRows, isBatchGuardError, safeBatch, isDatabaseError, type Database } from "@scalius/database/client";
import type { BatchItem } from "drizzle-orm/batch";
import {
  assertDigitalStockInput,
  buildProductBundleCopyStatements,
  buildProductBundleReplaceStatements,
  buildProductContentBlockCopyStatements,
  buildProductContentBlockReplaceStatements,
  catalogPriceColumns,
  withKeptDiscount,
  catalogProjectionRefreshStatements,
  type CustomizationSchemaInput,
  type CustomizationView,
  defaultProductSkuValues,
  GIFT_CARD_PRODUCT_RULES_MESSAGE,
  MAX_PRODUCT_MEDIA_ASSOCIATIONS,
  normalizeOptionIdentity,
  planDigitalSkuWrites,
  PRODUCT_CONTENT_BLOCK_MEDIA_GUARD,
  PRODUCT_CONTENT_BLOCK_MEDIA_UNAVAILABLE_MESSAGE,
  PRODUCT_MEDIA_REORDER_OFFSET,
  rethrowDigitalStockRuleViolation,
  STOCK_CHANGED_MESSAGE,
  assertBuyerInputLimitsNamed,
  toStoredCustomizationSchema,
  productChannelChoiceStatement,
  buildUrlRedirectStatements,
  skuWarrantyColumns,
  productPath,
} from "../products";
import { storeCurrencyCodeSql, toStoreMinor, type StoreCurrency } from "../settings";
import { readStoreCurrency, storeCurrencyFromSql, storePriceIncrementSql } from "../markets";
import { percentToBps } from "@scalius/shared/money";
import {
    buildProductAggregateRevisionBump,
    buildProductAggregateRevisionGuard,
    executeProductAggregateMutationBatch,
    writeProducts,
    isProductAggregateRevisionConflict,
    productPriceMinorSql,
    readProductAggregateRevisionResult,
    rethrowProductAggregateRevisionConflictIfStale,
    type ProductAggregateRevisionResult,
} from "./aggregate-revision";
import {
    assertReadySwatchImages,
    optionMatrixBatchConflict,
    planProductOptionMatrix,
    readySwatchImageIds,
    swatchColumnsOf,
    swatchImagesGuard,
} from "./option-matrix";
import { assertLiveSkuWarrantyPolicies, assertLiveWarrantyPolicy, assertSkuWarrantyAllowed, liveWarrantyPolicyIds } from "./warranty";
import {
    resolveNewVariantBarcode,
    rethrowProductVariantIdentityConstraint,
    assertSkusFree,
    isVariantEditBatchConflict,
    planVariantUpdate,
    readableDefaultSku,
    reconcileVariantLowStockAlerts,
} from "./variants";
import {
  stockMoveStatements,
  type StockMove,
  inventoryLocationErrorFrom,
  isInventoryLevelShortfallError,
  isInventoryLocationRequiredError,
  unitCostToMinor,
} from "../inventory";
import { type PlannedProductAttributeValue, prepareProductAttributeValueRows } from "../attributes";
import { insertWithDerivedHandle } from "../../utils/derived-handle";
import { handleOrNumberedCopy } from "../../utils/text-match";
import { getProductDetails } from "./read";
import { COLLECTION_CONFIG_ID_LIMIT, normalizeCollectionConfig, stringifyCollectionConfig } from "../collections/browser";
import { qualifiedColumn } from "../../utils/qualified-column";
import { searchTextWithNames } from "../../search";
import { sanitizeRichText } from "../../utils/rich-text";
import { filterNull } from "../../utils/in-json-array";
import { namesLive } from "../../utils/live-refs";

export type SQLiteBatchItem = BatchItem<"sqlite">;

// Each D1 statement accepts at most 100 bound parameters. Keep multi-row
// product aggregate inserts comfortably below that boundary.
const PRODUCT_AGGREGATE_INSERT_CHUNK = 18;
const PRODUCT_MEDIA_INSERT_CHUNK = 12;

/** A brand a product may point at: it exists and is not in trash (draft is fine). */
/**
 * The category and brand a product names are in the store and not in the
 * trash, in one read for both. An unnamed one is not checked.
 */
async function assertLiveCatalogRefs(db: Database, refs: { categoryId?: string | null; brandId?: string | null }): Promise<void> {
    const { categoryId, brandId } = refs;
    if (!categoryId && !brandId) return;
    const live = await db.select({
        category: categoryId
            ? sql<unknown>`EXISTS (SELECT 1 FROM ${categories} WHERE ${categories.id} = ${categoryId} AND ${categories.deletedAt} IS NULL)`
            : sql<unknown>`1`,
        brand: brandId
            ? sql<unknown>`EXISTS (SELECT 1 FROM ${brands} WHERE ${brands.id} = ${brandId} AND ${brands.deletedAt} IS NULL)`
            : sql<unknown>`1`,
    }).from(sql`(SELECT 1) AS live_catalog_refs`).get();
    // SQLite answers EXISTS with 1 or 0, PostgreSQL with true or false.
    if (categoryId && !Number(live?.category)) {
        throw new ValidationError("That category is unavailable or in trash. Choose another category.", { field: "categoryId" });
    }
    if (brandId && !Number(live?.brand)) {
        throw new ValidationError("That brand is unavailable or in trash. Choose another brand.", { field: "brandId" });
    }
}

/**
 * A gift card has no warranty: the save that creates one, makes a product
 * one or edits one clears the product's policy (its SKUs inherit, so none of
 * them carries one either). The stored column is the one authority the
 * product page, the buy box and the checkout freeze read.
 */
function withoutGiftCardWarranty<T extends { warrantyPolicyId?: string | null | undefined }>(data: T, isGiftCard: boolean): T {
    return isGiftCard ? { ...data, warrantyPolicyId: null } : data;
}

/**
 * The save with its rich text (the description and each additional-information
 * item) sanitized before anything compares or stores it, and within the bound
 * unless no longer than what the product stores now (`productId`, an edit);
 * with the description's search text (`sanitizeRichText`), which the write
 * stores beside it (undefined: the description is not written).
 */
export async function withSanitizedProductHtml<T extends {
    description?: string | null;
    additionalInfo?: ReadonlyArray<{ id?: string; content: string }> | null;
}>(db: Database, data: T, productId?: string): Promise<{ data: T; descriptionSearchText: string | null | undefined }> {
    const items = data.additionalInfo ?? [];
    const { html, searchText } = await sanitizeRichText<string>({
        description: data.description,
        ...Object.fromEntries(items.map((item, index) => [`additionalInfo.${index}.content`, item.content])),
    }, productId ? async () => {
        const [product, content] = await Promise.all([
            db.select({ length: sql<number | null>`length(${products.description})` }).from(products).where(eq(products.id, productId)).get(),
            db.select({ id: productRichContent.id, length: sql<number>`length(${productRichContent.content})` })
                .from(productRichContent).where(eq(productRichContent.productId, productId)).all(),
        ]);
        const stored = new Map(content.map((row) => [row.id, row.length]));
        return {
            description: product?.length,
            ...Object.fromEntries(items.map((item, index) => [`additionalInfo.${index}.content`, item.id ? stored.get(item.id) : undefined])),
        };
    } : undefined);
    return {
        data: {
            ...data,
            description: html.description,
            ...(data.additionalInfo ? { additionalInfo: items.map((item, index) => ({ ...item, content: html[`additionalInfo.${index}.content`] ?? "" })) } : {}),
        },
        descriptionSearchText: searchText.description,
    };
}

export function defaultVariantValues(productId: string, priceMinor: number) {
    return defaultProductSkuValues(productId, priceMinor);
}

type ProductMediaInput = CreateProductInput["media"][number];
type ProductMediaPlanRow = ProductMediaInput & {
    productId: string;
    sortOrder: number;
    kind: "image" | "video";
    status: "ready" | "trashed" | "deleting" | "deleted";
    existing: boolean;
};

type ProductMediaPlan = {
    rows: ProductMediaPlanRow[];
    existingRows: Array<{ id: string; mediaId: string }>;
    retainedRows: ProductMediaPlanRow[];
    newRows: ProductMediaPlanRow[];
};

export class ProductMediaSkuReferenceConflictError extends AppError {
    constructor(details: {
        affectedCount: number;
        affectedAssociationIds: string[];
        affectedSkus: Array<{ id: string; sku: string; imageId: string }>;
    }) {
        super(
            409,
            "product_media_sku_reference_conflict",
            "One or more removed images are still assigned to SKUs. Confirm that those SKUs should use the featured fallback.",
            details,
        );
        this.name = "ProductMediaSkuReferenceConflictError";
    }
}

async function validateProductMediaPlan(
    db: Database,
    productId: string,
    submitted: CreateProductInput["media"],
    existingProduct: boolean,
): Promise<ProductMediaPlan> {
    if (submitted.length > MAX_PRODUCT_MEDIA_ASSOCIATIONS) {
        throw new ValidationError(`Attach at most ${MAX_PRODUCT_MEDIA_ASSOCIATIONS} media items to a product.`);
    }
    const associationIds = submitted.map((item) => item.id);
    const mediaIds = submitted.map((item) => item.mediaId);
    if (
        new Set(associationIds).size !== associationIds.length
        || new Set(mediaIds).size !== mediaIds.length
    ) {
        throw new ValidationError("Product media association and asset IDs must be unique.");
    }
    const primaryCount = submitted.filter((item) => item.isPrimary).length;
    if (submitted.length > 0 && primaryCount !== 1) {
        throw new ValidationError("Choose exactly one featured media item.");
    }

    const existingRows = existingProduct
        ? await db
            .select({ id: productMedia.id, mediaId: productMedia.mediaId })
            .from(productMedia)
            .where(eq(productMedia.productId, productId))
        : [];
    const existingById = new Map(existingRows.map((row) => [row.id, row]));

    const collisions = associationIds.length === 0
        ? []
        : await db
            .select({ id: productMedia.id, productId: productMedia.productId, mediaId: productMedia.mediaId })
            .from(productMedia)
            .where(sql`${productMedia.id} IN (
                SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(associationIds)})
            )`);
    const collisionById = new Map(collisions.map((row) => [row.id, row]));

    const assetRows = mediaIds.length === 0
        ? []
        : await db
            .select({ id: media.id, kind: media.kind, status: media.status })
            .from(media)
            .where(sql`${media.id} IN (
                SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(mediaIds)})
            )`);
    const assetById = new Map(assetRows.map((row) => [row.id, row]));

    const rows = submitted.map((item, sortOrder): ProductMediaPlanRow => {
        const existing = existingById.get(item.id);
        const collision = collisionById.get(item.id);
        if (collision && (collision.productId !== productId || collision.mediaId !== item.mediaId)) {
            throw new ValidationError("A product media association ID is already in use or points to another asset.");
        }
        if (existing && existing.mediaId !== item.mediaId) {
            throw new ValidationError("An existing product media association cannot be changed to another asset.");
        }
        const asset = assetById.get(item.mediaId);
        if (!asset) throw new ValidationError("One or more selected media assets no longer exist.");
        if (existing) {
            if (asset.status !== "ready" && asset.status !== "trashed") {
                throw new ValidationError("An attached media asset is no longer available.");
            }
        } else if (asset.status !== "ready") {
            throw new ValidationError("Only ready media assets can be newly attached to a product.");
        }
        return {
            ...item,
            productId,
            sortOrder,
            kind: asset.kind,
            status: asset.status,
            existing: Boolean(existing),
        };
    });

    return {
        rows,
        existingRows,
        retainedRows: rows.filter((row) => row.existing),
        newRows: rows.filter((row) => !row.existing),
    };
}

function assertSubmittedSkuImage(
    imageId: string | null,
    rows: readonly ProductMediaPlanRow[],
): void {
    if (!imageId) return;
    const association = rows.find((row) => row.id === imageId);
    if (!association || association.kind !== "image" || association.status !== "ready") {
        throw new ValidationError("A selected SKU image must be a ready image attached to this product.");
    }
}

function buildProductMediaInsertStatements(
    db: Database,
    rows: readonly ProductMediaPlanRow[],
): SQLiteBatchItem[] {
    const statements: SQLiteBatchItem[] = [];
    for (let index = 0; index < rows.length; index += PRODUCT_MEDIA_INSERT_CHUNK) {
        statements.push(db.insert(productMedia).values(
            rows.slice(index, index + PRODUCT_MEDIA_INSERT_CHUNK).map((row) => ({
                id: row.id,
                productId: row.productId,
                mediaId: row.mediaId,
                altText: row.altText,
                isPrimary: row.isPrimary,
                sortOrder: row.sortOrder,
                createdAt: sql`unixepoch()`,
                updatedAt: sql`unixepoch()`,
            })),
        ));
    }
    return statements;
}

/**
 * The removed gallery images SKUs still show, after the caller confirmed
 * them: the editor names each one (`acknowledgedAssociationIds`); "all" is a
 * whole-gallery replacement that lets those SKUs fall back to the featured
 * image without naming them.
 */
async function assertRemovedSkuImagesAcknowledged(
    db: Database,
    productId: string,
    removedAssociationIds: readonly string[],
    acknowledgedAssociationIds: readonly string[] | "all",
): Promise<string[]> {
    if (removedAssociationIds.length === 0) {
        if (acknowledgedAssociationIds !== "all" && acknowledgedAssociationIds.length > 0) {
            throw new ValidationError("SKU image fallback acknowledgement is stale. Reload the product and try again.");
        }
        return [];
    }
    const removedJson = JSON.stringify(removedAssociationIds);
    const affected = await db
        .select({
            id: productVariants.id,
            sku: productVariants.sku,
            imageId: productVariants.imageId,
        })
        .from(productVariants)
        .where(and(
            eq(productVariants.productId, productId),
            filterNull(productVariants.deletedAt),
            sql`${productVariants.imageId} IN (
                SELECT CAST(value AS TEXT) FROM json_each(${removedJson})
            )`,
        ));
    const affectedAssociationIds = [...new Set(
        affected.flatMap((row) => row.imageId ? [row.imageId] : []),
    )];
    if (acknowledgedAssociationIds === "all") return affectedAssociationIds;
    const affectedIdSet = new Set(affectedAssociationIds);
    const acknowledged = new Set(acknowledgedAssociationIds);
    if (acknowledgedAssociationIds.some((id) => !affectedIdSet.has(id))) {
        throw new ValidationError("SKU image fallback acknowledgement is stale. Reload the product and try again.");
    }
    if (affectedAssociationIds.some((id) => !acknowledged.has(id))) {
        throw new ProductMediaSkuReferenceConflictError({
            affectedCount: affected.length,
            affectedAssociationIds: affectedAssociationIds.slice(0, 20),
            affectedSkus: affected.slice(0, 5).map((row) => ({
                id: row.id,
                sku: row.sku,
                imageId: row.imageId!,
            })),
        });
    }
    return affectedAssociationIds;
}

function buildProductMediaUpdateStatements(
    db: Database,
    productId: string,
    plan: ProductMediaPlan,
    clearSkuImageIds: readonly string[],
): SQLiteBatchItem[] {
    const statements: SQLiteBatchItem[] = [];
    if (plan.existingRows.length > 0) {
        statements.push(db.update(productMedia).set({
            isPrimary: false,
            sortOrder: sql`${productMedia.sortOrder} + ${PRODUCT_MEDIA_REORDER_OFFSET}`,
            updatedAt: sql`unixepoch()`,
        }).where(eq(productMedia.productId, productId)));
    }
    if (clearSkuImageIds.length > 0) {
        statements.push(db.update(productVariants).set({
            imageId: null,
            updatedAt: sql`unixepoch()`,
        }).where(and(
            eq(productVariants.productId, productId),
            filterNull(productVariants.deletedAt),
            sql`${productVariants.imageId} IN (
                SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(clearSkuImageIds)})
            )`,
        )));
    }

    const submittedIds = plan.rows.map((row) => row.id);
    statements.push(submittedIds.length > 0
        ? db.delete(productMedia).where(and(
            eq(productMedia.productId, productId),
            sql`${productMedia.id} NOT IN (
                SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(submittedIds)})
            )`,
        ))
        : db.delete(productMedia).where(eq(productMedia.productId, productId)));

    if (plan.retainedRows.length > 0) {
        const retainedJson = JSON.stringify(plan.retainedRows.map((row) => ({
            id: row.id,
            altText: row.altText,
            isPrimary: row.isPrimary ? 1 : 0,
            sortOrder: row.sortOrder,
        })));
        statements.push(db.update(productMedia).set({
            altText: sql`(
                SELECT json_extract(value, '$.altText')
                FROM json_each(${retainedJson})
                WHERE json_extract(value, '$.id') = ${productMedia.id}
            )`,
            isPrimary: sql`(
                SELECT CAST(json_extract(value, '$.isPrimary') AS INTEGER)
                FROM json_each(${retainedJson})
                WHERE json_extract(value, '$.id') = ${productMedia.id}
            )`,
            sortOrder: sql`(
                SELECT CAST(json_extract(value, '$.sortOrder') AS INTEGER)
                FROM json_each(${retainedJson})
                WHERE json_extract(value, '$.id') = ${productMedia.id}
            )`,
            updatedAt: sql`unixepoch()`,
        }).where(and(
            eq(productMedia.productId, productId),
            sql`${productMedia.id} IN (
                SELECT CAST(json_extract(value, '$.id') AS TEXT)
                FROM json_each(${retainedJson})
            )`,
        )));
    }
    statements.push(...buildProductMediaInsertStatements(db, plan.newRows));
    return statements;
}

function isSimpleDefaultSkuSet(variants: Array<{ isDefault: boolean; optionCombinationKey: string | null }>): boolean {
    return variants.length === 1 && variants[0]?.isDefault === true && variants[0].optionCombinationKey === null;
}

function hasInvalidSkuTopology(variants: Array<{ isDefault: boolean; optionCombinationKey: string | null }>): boolean {
    const defaultSkuCount = variants.filter((variant) => variant.isDefault).length;
    if (isSimpleDefaultSkuSet(variants)) return false;
    return defaultSkuCount > 0 || variants.some((variant) => !variant.optionCombinationKey?.trim());
}

// ─────────────────────────────────────────
// Write operations (Admin CRUD)
// ─────────────────────────────────────────

/**
 * Creates a new product along with ordered media, rich content, and attributes.
 * A typed slug that is already in use is refused; an omitted one is derived
 * from the name and suffixed until it is free.
 * Returns the new product ID on success.
 */
/** A new SKU's cost per item in minor units (a cost may keep paisa), or null for none. */
function costMinorOf(cost: number | null | undefined, currency: { decimalPlaces: number }): number | null {
    return cost === null || cost === undefined ? null : unitCostToMinor(cost, currency);
}

function isProductSlugConstraintError(error: unknown): boolean {
    return isDatabaseError(error, "unique", ["products_slug_idx", "products.slug"]);
}

const PRODUCT_CREATE_COLLECTION_CONFLICT = "product_create_collection_conflict";

/**
 * The manual collections a new product joins, as statements for the create's
 * own batch: each collection is read now and written under the version read,
 * so a collection that changed meanwhile fails the whole create. A missing,
 * trashed, rule-based or full collection refuses it before anything is written.
 */
async function collectionJoinStatements(db: Database, productId: string, collectionIds: readonly string[]): Promise<SQLiteBatchItem[]> {
    if (collectionIds.length === 0) return [];
    const rows = await db.select({ id: collections.id, version: collections.version, config: collections.config })
        .from(collections)
        .where(and(
            sql`${collections.id} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(collectionIds)}))`,
            filterNull(collections.deletedAt),
        ));
    const byId = new Map(rows.map((row) => [row.id, row]));
    const statements: SQLiteBatchItem[] = holdRows(db, collections, collectionIds);
    collectionIds.forEach((collectionId, index) => {
        const field = `collectionIds.${index}`;
        const row = byId.get(collectionId);
        if (!row) throw new ValidationError("This collection is not in the store (or is in the trash).", { field });
        const config = normalizeCollectionConfig(row.config);
        if (config.source !== "manual") {
            throw new ValidationError("This collection picks products automatically. Change its rule instead.", { field });
        }
        if (config.productIds.length >= COLLECTION_CONFIG_ID_LIMIT) {
            throw new ValidationError(`This collection can hold ${COLLECTION_CONFIG_ID_LIMIT} products. Remove some first.`, { field });
        }
        statements.push(buildBatchGuard(db, sql`EXISTS (
            SELECT 1 FROM ${collections}
            WHERE ${collections.id} = ${collectionId} AND ${collections.version} = ${row.version} AND ${collections.deletedAt} IS NULL
        )`, PRODUCT_CREATE_COLLECTION_CONFLICT));
        statements.push(db.update(collections).set({
            config: stringifyCollectionConfig({ ...config, productIds: [...config.productIds, productId] }),
            version: sql`${collections.version} + 1`,
            updatedAt: sql`(unixepoch())`,
        }).where(and(eq(collections.id, collectionId), eq(collections.version, row.version))));
    });
    return statements;
}

/** The values of checks and reads that ran together, or the first refusal in list order. */
async function firstRefusal<T extends readonly unknown[]>(tasks: readonly [...T]): Promise<{ [K in keyof T]: Awaited<T[K]> }> {
    const settled = await Promise.allSettled(tasks);
    return settled.map((result) => {
        if (result.status === "rejected") throw result.reason;
        return result.value;
    }) as { [K in keyof T]: Awaited<T[K]> };
}

export async function createProduct(
    db: Database,
    data: CreateProductInput,
    options: {
        /** The new product's id when the caller derives one (a retry key); otherwise a fresh one. */
        id?: string;
        /**
         * The media list, supplied once every other check has passed (it replaces
         * `data.media`): the create route imports images named by address here,
         * so a create refused for its category, slug, SKUs or collections imports
         * nothing. Only the checks of the media themselves come after it.
         */
        media?: () => Promise<CreateProductInput["media"]>;
        /** The store currency, when the caller has read it (an import creates many products). */
        currency?: StoreCurrency;
    } = {},
): Promise<{ id: string; slug: string; aggregateRevision: number }> {
    const sanitized = await withSanitizedProductHtml(db, data);
    data = sanitized.data;
    // A digital SKU's stock is its licence keys (the schema refuses this too).
    assertDigitalStockInput(data);
    const assertSlugFree = async (slug: string) => {
        const taken = await db.select({ id: products.id }).from(products).where(eq(products.slug, slug)).get();
        if (taken) throw new ConflictError("A product with this slug already exists");
    };

    const productId = options.id ?? "prod_" + nanoid();
    data = withoutGiftCardWarranty(data, data.isGiftCard === true);
    (data.optionMatrix?.variants ?? []).forEach((variant, index) => assertSkuWarrantyAllowed(variant, {
        isDefault: false,
        isGiftCard: data.isGiftCard === true,
        field: `optionMatrix.variants.${index}.warrantyMode`,
    }));
    assertNoProductDiscountWithOptions(data, Boolean(data.optionMatrix));
    // Independent reads go together; the first refusal in this order is the one reported.
    const [currency] = await firstRefusal([
        options.currency ?? readStoreCurrency(db),
        data.slug ? assertSlugFree(data.slug) : undefined,
        assertLiveCatalogRefs(db, { categoryId: data.categoryId, brandId: data.brandId }),
        assertLiveWarrantyPolicy(db, data.warrantyPolicyId),
        assertLiveSkuWarrantyPolicies(db, (data.optionMatrix?.variants ?? []).map((variant, index) => ({
            policyId: variant.warrantyPolicyId,
            field: `optionMatrix.variants.${index}.warrantyPolicyId`,
        }))),
        assertSkusFree(db, data.optionMatrix
            ? data.optionMatrix.variants.map((variant, index) => ({ sku: variant.sku, field: `optionMatrix.variants.${index}.sku` }))
            : data.defaultSku?.sku ? [{ sku: data.defaultSku.sku, field: "defaultSku.sku" }] : []),
    ]);
    // Typed attribute value rows; unknown enum values are created here, so only for a product no check above refused.
    const attributeRows = await prepareProductAttributeValueRows(db, productId, data.attributes ?? []);
    const productPrice = catalogPriceColumns(data, currency);
    // With options, the product price is its lowest variant price (productPriceMinorSql).
    const priceMinor = data.optionMatrix?.variants.length
        ? Math.min(...data.optionMatrix.variants.map((variant) => toStoreMinor(variant.price, currency)))
        : toStoreMinor(data.price, currency);
    const isGiftCard = data.isGiftCard === true;
    const baseDefaultVariant = defaultVariantValues(productId, priceMinor);
    const defaultVariant = {
        ...baseDefaultVariant,
        sku: data.optionMatrix ? baseDefaultVariant.sku : data.defaultSku?.sku ?? await readableDefaultSku(db, data.name),
        // A gift card's SKUs are digital and untracked (validation refused anything else).
        trackInventory: isGiftCard ? false : data.defaultSku?.trackInventory ?? false,
        weight: data.defaultSku?.weight ?? null,
        costMinor: costMinorOf(data.defaultSku?.cost, currency),
        ...skuCustomsColumns(data.defaultSku?.customs),
        fulfillmentKind: isGiftCard ? "digital" as const : data.defaultSku?.fulfillmentKind ?? data.fulfillmentKind ?? "physical",
        ...(data.defaultSku?.barcode
            ? resolveNewVariantBarcode(baseDefaultVariant.id, data.defaultSku.barcode, data.defaultSku.barcodeType)
            : {}),
    };
    // Each value's swatch image is a ready image in Files, as in the matrix save.
    const swatchMedia = new Map<string, string>();
    (data.optionMatrix?.options ?? []).forEach((option, optionIndex) => option.values.forEach((value, valueIndex) => {
        const mediaId = value.swatch?.mediaId;
        if (mediaId && !swatchMedia.has(mediaId)) swatchMedia.set(mediaId, `optionMatrix.options.${optionIndex}.values.${valueIndex}.swatch.mediaId`);
    }));
    await assertReadySwatchImages(db, swatchMedia);
    const customizationSchema = toStoredCustomizationSchema(data.customizationSchema ?? null, currency);
    const shippingProfile = (await resolveProductShippingProfile(db, data))!;
    // Collections join in the product's own batch: a refused or changed one leaves nothing behind.
    const collectionJoins = await collectionJoinStatements(db, productId, data.collectionIds ?? []);
    // Every check that needs no media has passed: only now are the media supplied (imported) and checked.
    if (options.media) data = { ...data, media: await options.media() };
    const mediaPlan = await validateProductMediaPlan(db, productId, data.media, false);

    const productInsert = (slug: string) => db.insert(products).values({
            id: productId,
            name: data.name,
            description: data.description || null,
            // Search reads this, not the markup (sanitizeRichText).
            descriptionSearchText: data.description ? sanitized.descriptionSearchText : null,
            priceMinor,
            categoryId: data.categoryId,
            brandId: data.brandId ?? null,
            warrantyPolicyId: data.warrantyPolicyId ?? null,
            slug,
            metaTitle: data.metaTitle || null,
            metaDescription: data.metaDescription,
            canonicalPath: data.canonicalPath ?? null,
            noIndex: data.noIndex ?? false,
            excludeFromSitemap: data.excludeFromSitemap ?? false,
            productCondition: data.productCondition,
            isActive: data.isActive,
            discountType: data.discountType || "percentage",
            discountBps: (data.discountType || "percentage") === "percentage" ? (productPrice.discountBps ?? 0) : 0,
            discountAmountMinor: (data.discountType || "percentage") === "flat" ? (productPrice.discountAmountMinor ?? 0) : 0,
            freeDelivery: shippingProfile.freeDelivery,
            shippingProfileId: shippingProfile.shippingProfileId,
            isGiftCard,
            customizationSchema,
            createdAt: sql`unixepoch()`,
            updatedAt: sql`unixepoch()`,
            deletedAt: null,
        });
    const batchOps: SQLiteBatchItem[] = [];
    const initialStocks: StockMove[] = [];

    if (!data.optionMatrix) {
        batchOps.push(db.insert(productVariants).values(defaultVariant));
        const initialStock = data.defaultSku?.stock ?? 0;
        if (initialStock > 0) {
            initialStocks.push({ id: crypto.randomUUID(), variantId: defaultVariant.id, type: "adjusted", quantity: initialStock, notes: "Stocktake: Initial product stock" });
        }
    }

    batchOps.push(...buildProductMediaInsertStatements(db, mediaPlan.newRows));

    if (data.optionMatrix) {
        const definitionIdMap = new Map<string, string>();
        const valueIdMap = new Map<string, string>();
        for (const [position, option] of data.optionMatrix.options.entries()) {
            const optionId = `popt_${nanoid()}`;
            definitionIdMap.set(option.id, optionId);
            batchOps.push(db.insert(productOptionDefinitions).values({
                id: optionId,
                productId,
                name: option.name,
                normalizedName: normalizeOptionIdentity(option.name),
                position,
                standardMapping: option.standardMapping,
                createdAt: sql`unixepoch()`,
                updatedAt: sql`unixepoch()`,
                deletedAt: null,
            }));
            for (const [valuePosition, value] of option.values.entries()) {
                const valueId = `pval_${nanoid()}`;
                valueIdMap.set(value.id, valueId);
                batchOps.push(db.insert(productOptionValues).values({
                    id: valueId,
                    optionDefinitionId: optionId,
                    value: value.value,
                    normalizedValue: normalizeOptionIdentity(value.value),
                    position: valuePosition,
                    ...swatchColumnsOf(value.swatch),
                    createdAt: sql`unixepoch()`,
                    updatedAt: sql`unixepoch()`,
                    deletedAt: null,
                }));
            }
        }

        const assignmentRows: Array<{
            variantId: string;
            optionDefinitionId: string;
            optionValueId: string;
        }> = [];
        for (const matrixVariant of data.optionMatrix.variants) {
            const variantId = `var_${nanoid()}`;
            const selectedOptionValueIds = matrixVariant.selectedOptionValueIds.map((id) => {
                const valueId = valueIdMap.get(id);
                if (!valueId) throw new ValidationError("A selected option value is not in this product matrix.");
                return valueId;
            });
            assertSubmittedSkuImage(matrixVariant.imageId, mediaPlan.rows);
            const barcode = resolveNewVariantBarcode(
                variantId,
                matrixVariant.barcode,
                matrixVariant.barcodeType,
            );
            const variantFields = {
                id: variantId,
                productId,
                optionCombinationKey: selectedOptionValueIds.join("|"),
                imageId: matrixVariant.imageId,
                weight: matrixVariant.weight,
                sku: matrixVariant.sku.trim(),
                priceMinor: toStoreMinor(matrixVariant.price, currency),
                stock: 0,
                reservedStock: 0,
                preorderStock: 0,
                isDefault: false,
                trackInventory: isGiftCard ? false : matrixVariant.trackInventory,
                fulfillmentKind: isGiftCard ? "digital" as const : matrixVariant.fulfillmentKind ?? data.fulfillmentKind ?? "physical",
                barcode: barcode.barcode,
                barcodeType: barcode.barcodeType,
                discountType: matrixVariant.discountType,
                discountBps: matrixVariant.discountType === "percentage"
                    ? percentToBps(matrixVariant.discountPercentage)
                    : 0,
                discountAmountMinor: matrixVariant.discountType === "flat"
                    ? toStoreMinor(matrixVariant.discountAmount ?? 0, currency)
                    : 0,
                costMinor: costMinorOf(matrixVariant.cost, currency),
                ...skuWarrantyColumns(matrixVariant),
                ...skuCustomsColumns(matrixVariant.customs),
                version: 1,
                stockVersion: 1,
                allowPreorder: false,
                allowBackorder: false,
                backorderLimit: 0,
                createdAt: sql`unixepoch()`,
                updatedAt: sql`unixepoch()`,
                deletedAt: null,
            };
            batchOps.push(db.insert(productVariants).values(variantFields));
            for (const [optionIndex, option] of data.optionMatrix.options.entries()) {
                assignmentRows.push({
                    variantId,
                    optionDefinitionId: definitionIdMap.get(option.id)!,
                    optionValueId: selectedOptionValueIds[optionIndex]!,
                });
            }
            const initialStock = matrixVariant.stock ?? 0;
            if (initialStock > 0) {
                initialStocks.push({ id: crypto.randomUUID(), variantId, type: "adjusted", quantity: initialStock, notes: "Stocktake: Initial product option stock" });
            }
        }
        for (let index = 0; index < assignmentRows.length; index += 25) {
            batchOps.push(db.insert(productVariantOptionValues).values(
                assignmentRows.slice(index, index + 25),
            ));
        }
    }

    if (data.additionalInfo && data.additionalInfo.length > 0) {
        const richContentRows = data.additionalInfo.map((item) => ({
                    id: `prc_${nanoid()}`,
                    productId,
                    title: item.title,
                    content: item.content,
                    sortOrder: item.sortOrder,
                }));
        for (let index = 0; index < richContentRows.length; index += PRODUCT_AGGREGATE_INSERT_CHUNK) {
            batchOps.push(db.insert(productRichContent).values(
                richContentRows.slice(index, index + PRODUCT_AGGREGATE_INSERT_CHUNK),
            ));
        }
    }

    batchOps.push(...attributeRows.statements);

    const insertWithSlug = async (slug: string): Promise<string> => {
        await safeBatch(db, [
            ...namesLive(db, "category", [data.categoryId]),
            ...namesLive(db, "brand", [data.brandId]),
            ...(shippingProfile.createFreeProfile ? [createFreeShippingProfileStatement(db)] : []),
            productInsert(slug),
            // The insert published it to every channel (trigger); the form's choice narrows that.
            ...(data.salesChannelIds ? [productChannelChoiceStatement(db, productId, data.salesChannelIds)] : []),
            ...(swatchMedia.size > 0 ? swatchImagesGuard(db, [...swatchMedia.keys()]) : []),
            ...batchOps,
            ...stockMoveStatements(db, initialStocks, { marker: "product_initial_stock" }),
            ...collectionJoins,
            ...productRuleGuards(db, productId),
            ...catalogProjectionRefreshStatements(db, [productId]),
        ] as never);
        return slug;
    };
    let slug: string;
    try {
        if (data.slug) slug = await insertWithSlug(data.slug);
        else {
            slug = await insertWithDerivedHandle(
                { db, table: products, column: products.slug, isHandleConflict: isProductSlugConstraintError },
                data.name,
                "product",
                insertWithSlug,
            );
        }
    } catch (error) {
        if (isProductSlugConstraintError(error)) throw new ConflictError("A product with this slug already exists");
        if (isBatchGuardError(error, PRODUCT_CREATE_COLLECTION_CONFLICT)) {
            throw new ConflictError("A collection changed while the product was being created. Nothing was saved; try again.");
        }
        const swatchConflict = optionMatrixBatchConflict(error);
        if (swatchConflict) throw swatchConflict;
        rethrowProductRuleViolation(error);
        return rethrowProductVariantIdentityConstraint(error);
    }
    return { id: productId, slug, aggregateRevision: 1 };
}

type ProductSavePlan = {
    priceMinor: number;
    productPrice: ReturnType<typeof catalogPriceColumns>;
    customizationSchema: string | null | undefined;
    /** Null: left out, so as stored. */
    attributes: readonly PlannedProductAttributeValue[] | null;
    content: ReadonlyArray<{ id: string; title: string; content: string; sortOrder: number }> | null;
    activeVariants: ReadonlyArray<{
        isDefault: boolean;
        optionCombinationKey: string | null;
        priceMinor: number;
        discountType: string | null;
        discountBps: number;
        discountAmountMinor: number;
        fulfillmentKind: string;
        trackInventory: boolean;
    }>;
    mediaPlan: ProductMediaPlan;
    clearSkuImageIds: readonly string[];
};

/** Which parts of the product's details a save changes; `revision` when it changes none of them. */
type ProductSaveChanges = { media: boolean; attributes: boolean; content: boolean; revision: number | null };

/**
 * What saving `data`'s details would change of what they write (product
 * columns, the default SKU, SKU fulfilment kinds, media, attribute values,
 * rich content), so an unchanged part is not rewritten: the save's revision
 * guard keeps what was read here true. A stale revision or a trashed product
 * changes everything, so the guarded batch reports the conflict.
 */
async function productSaveChanges(
    db: Database,
    id: string,
    data: UpdateProductInput,
    plan: ProductSavePlan,
): Promise<ProductSaveChanges> {
    const [productRows, mediaRows, attributeRows, contentRows] = await db.batch([
        db.select({
            aggregateRevision: products.aggregateRevision,
            deletedAt: products.deletedAt,
            name: products.name,
            description: products.description,
            priceMinor: products.priceMinor,
            categoryId: products.categoryId,
            brandId: products.brandId,
            warrantyPolicyId: products.warrantyPolicyId,
            isGiftCard: products.isGiftCard,
            slug: products.slug,
            metaTitle: products.metaTitle,
            metaDescription: products.metaDescription,
            canonicalPath: products.canonicalPath,
            noIndex: products.noIndex,
            excludeFromSitemap: products.excludeFromSitemap,
            productCondition: products.productCondition,
            isActive: products.isActive,
            discountType: products.discountType,
            discountBps: products.discountBps,
            discountAmountMinor: products.discountAmountMinor,
            freeDelivery: products.freeDelivery,
            shippingProfileId: products.shippingProfileId,
            customizationSchema: products.customizationSchema,
            pageTemplate: products.pageTemplate,
            emiEligible: products.emiEligible,
        }).from(products).where(eq(products.id, id)),
        db.select({
            id: productMedia.id,
            altText: productMedia.altText,
            isPrimary: productMedia.isPrimary,
            sortOrder: productMedia.sortOrder,
        }).from(productMedia).where(eq(productMedia.productId, id)),
        db.select({
            attributeId: productAttributeValues.attributeId,
            value: productAttributeValues.value,
            valueNumber: productAttributeValues.valueNumber,
            valueId: productAttributeValues.valueId,
        }).from(productAttributeValues).where(eq(productAttributeValues.productId, id)),
        db.select({
            id: productRichContent.id,
            title: productRichContent.title,
            content: productRichContent.content,
            sortOrder: productRichContent.sortOrder,
        }).from(productRichContent).where(eq(productRichContent.productId, id)),
    ]);
    const current = productRows[0];
    if (!current || current.deletedAt !== null || current.aggregateRevision !== data.expectedAggregateRevision) {
        return { media: true, attributes: true, content: true, revision: null };
    }

    // Product columns: `undefined` is a column the save leaves alone.
    const discountType = data.discountType || "percentage";
    const optionPrices = plan.activeVariants
        .filter((variant) => !variant.isDefault && (variant.optionCombinationKey ?? "").trim() !== "")
        .map((variant) => variant.priceMinor);
    const expected: Record<string, unknown> = {
        name: data.name,
        description: data.description,
        priceMinor: optionPrices.length > 0 ? Math.min(...optionPrices) : plan.priceMinor,
        categoryId: data.categoryId,
        brandId: data.brandId,
        warrantyPolicyId: data.warrantyPolicyId,
        isGiftCard: data.isGiftCard,
        slug: data.slug,
        metaTitle: data.metaTitle,
        metaDescription: data.metaDescription,
        canonicalPath: data.canonicalPath ?? null,
        noIndex: data.noIndex,
        excludeFromSitemap: data.excludeFromSitemap,
        productCondition: data.productCondition,
        isActive: data.isActive,
        discountType,
        discountBps: discountType === "percentage" ? (plan.productPrice.discountBps ?? 0) : 0,
        discountAmountMinor: discountType === "flat" ? (plan.productPrice.discountAmountMinor ?? 0) : 0,
        freeDelivery: data.freeDelivery,
        // The default profile is stored as NULL.
        shippingProfileId: data.shippingProfileId === undefined
            ? undefined
            : (data.shippingProfileId?.trim() || DEFAULT_SHIPPING_PROFILE_ID) === DEFAULT_SHIPPING_PROFILE_ID ? null : data.shippingProfileId!.trim(),
        customizationSchema: plan.customizationSchema,
        pageTemplate: data.pageTemplate,
        emiEligible: data.emiEligible,
    };
    const stored = current as unknown as Record<string, unknown>;
    const columns = Object.entries(expected).some(([column, value]) => value !== undefined && (stored[column] ?? null) !== (value ?? null));

    // The simple product's one SKU: the product's price, without a discount of its own.
    const simpleSku = isSimpleDefaultSkuSet([...plan.activeVariants]) ? plan.activeVariants[0]! : null;
    const sku = simpleSku !== null && (simpleSku.priceMinor !== plan.priceMinor || simpleSku.discountType !== "percentage"
        || simpleSku.discountBps !== 0 || simpleSku.discountAmountMinor !== 0);
    const skuKinds = (data.isActive && plan.activeVariants.length === 0)
        || (data.fulfillmentKind !== undefined && plan.activeVariants.some((variant) => variant.fulfillmentKind !== data.fulfillmentKind))
        // A gift card forces every live SKU digital and untracked.
        || (data.isGiftCard === true && plan.activeVariants.some((variant) => variant.fulfillmentKind !== "digital" || variant.trackInventory));

    // Media: the same associations, each with the same alt text, flag and place.
    const storedMedia = new Map(mediaRows.map((row) => [row.id, row]));
    const media = plan.clearSkuImageIds.length > 0 || plan.mediaPlan.newRows.length > 0
        || plan.mediaPlan.rows.length !== mediaRows.length
        || plan.mediaPlan.rows.some((row) => {
            const was = storedMedia.get(row.id);
            return !was || (was.altText ?? null) !== (row.altText ?? null)
                || Boolean(was.isPrimary) !== Boolean(row.isPrimary) || was.sortOrder !== row.sortOrder;
        });

    // Attribute values: the same typed rows (a new enum value is a change).
    const valueKey = (row: { attributeId: string; value: string; valueNumber: number | null; valueId: string | null }) =>
        JSON.stringify([row.attributeId, row.value, row.valueNumber === null ? null : Number(row.valueNumber), row.valueId ?? null]);
    const attributes = plan.attributes !== null && (plan.attributes.some((row) => row.kind === "enum" && row.valueId === null)
        || JSON.stringify(plan.attributes.map(valueKey).sort()) !== JSON.stringify(attributeRows.map(valueKey).sort()));

    // Rich content: the same items.
    const contentKey = (row: { id: string; title: string; content: string; sortOrder: number }) =>
        JSON.stringify([row.id, row.title, row.content, row.sortOrder]);
    const content = plan.content !== null
        && JSON.stringify(plan.content.map(contentKey).sort()) !== JSON.stringify(contentRows.map(contentKey).sort());

    const unchanged = !columns && !sku && !skuKinds && !media && !attributes && !content;
    return { media, attributes, content, revision: unchanged ? current.aggregateRevision : null };
}

/**
 * A product with options keeps no product-level discount: each SKU carries its
 * own price and compare-at price (its own base price and discount), so a
 * variant priced on its own sells at exactly that price. A product discount
 * would reach every variant without one and silently reprice it (buyer QA B1).
 */
function assertNoProductDiscountWithOptions(data: { discountPercentage?: number | null; discountAmount?: number | null }, hasOptions: boolean): void {
    if (!hasOptions) return;
    if ((data.discountPercentage ?? 0) > 0 || (data.discountAmount ?? 0) > 0) {
        throw new ValidationError("A product with options has no product discount. Give each variant its own compare-at price instead.", { field: "discountAmount" });
    }
}

/** Clear errors for a gift-card save the batch guard would otherwise refuse. */
function assertGiftCardUpdateAllowed(
    data: UpdateProductInput,
    activeVariants: ReadonlyArray<{
        isDefault: boolean;
        trackInventory: boolean;
        reservedStock: number;
        discountBps: number;
        discountAmountMinor: number;
    }>,
): void {
    if ((data.discountPercentage ?? 0) > 0 || (data.discountAmount ?? 0) > 0) {
        throw new ValidationError("Gift cards can't be discounted. Set the discount to 0.", { field: "discountPercentage" });
    }
    if (data.fulfillmentKind !== undefined && data.fulfillmentKind !== "digital") {
        throw new ValidationError("Gift cards are delivered digitally.", { field: "fulfillmentKind" });
    }
    // This save resets the simple SKU's discount; option SKUs keep theirs.
    if (activeVariants.some((variant) => !variant.isDefault && (variant.discountBps > 0 || variant.discountAmountMinor > 0))) {
        throw new ValidationError(GIFT_CARD_PRODUCT_RULES_MESSAGE, { field: "isGiftCard" });
    }
    // Tracking turns off in this save, which open reservations forbid (as a SKU edit does).
    if (activeVariants.some((variant) => variant.trackInventory && variant.reservedStock > 0)) {
        throw new ConflictError("Release reserved stock before making this product a gift card: gift cards don't track quantity.");
    }
}

type ProductSaveComposition = {
    statements: SQLiteBatchItem[];
    changedStockVariantIds: string[];
    /** The SKUs the product sells after the save, by the id the request named them with. */
    variantIds: Map<string, string>;
};

/**
 * The options and SKUs an editor Save sends with the product (`optionMatrix`
 * for a product with options, `defaultSku` for the hidden SKU of one
 * without), checked and turned into writes for the product's own batch, or
 * null when the Save leaves them alone. Nothing is written here, so a refusal
 * leaves the whole product as it was.
 */
async function planProductSaveComposition(
    db: Database,
    id: string,
    data: UpdateProductInput,
    context: {
        priceMinor: number;
        activeVariants: ReadonlyArray<{ id: string; isDefault: boolean; optionCombinationKey: string | null; imageId: string | null }>;
        mediaPlan: ProductMediaPlan;
        adminUserId?: string;
        isGiftCard: boolean;
    },
): Promise<ProductSaveComposition | null> {
    if (data.optionMatrix) {
        return planProductOptionMatrix(db, id, data.optionMatrix, {
            isActive: data.isActive,
            adminUserId: context.adminUserId,
            isGiftCard: context.isGiftCard,
            fieldPrefix: "optionMatrix.",
            // The SKUs may show photos this same Save attaches (or no longer those it removes).
            attachedImages: new Map(context.mediaPlan.rows
                .filter((row) => row.kind === "image")
                .map((row) => [row.id, { status: row.status }])),
        });
    }
    if (!data.defaultSku) return null;
    const defaultSku = isSimpleDefaultSkuSet([...context.activeVariants]) ? context.activeVariants[0]! : null;
    if (!defaultSku) {
        throw new ConflictError("This product has options now. Reload the latest product and try again.");
    }
    const { stock, expectedStockVersion, ...sku } = data.defaultSku;
    const plan = await planVariantUpdate(db, id, defaultSku.id, {
        ...sku,
        ...(stock !== undefined ? { stock, expectedStockVersion } : {}),
        selectedOptionValueIds: [],
        imageId: defaultSku.imageId,
        price: data.price,
    }, { adminUserId: context.adminUserId, simplePriceMinor: context.priceMinor, fieldPrefix: "defaultSku." });
    return {
        statements: plan.statements,
        changedStockVariantIds: plan.movementIndex === null ? [] : [defaultSku.id],
        variantIds: new Map([[defaultSku.id, defaultSku.id]]),
    };
}

/**
 * The page's own sections a Save changed (content blocks, quantity bundles),
 * checked and turned into writes for the product's batch.
 */
async function planProductSaveSections(
    db: Database,
    id: string,
    data: UpdateProductInput,
    isGiftCard: boolean,
): Promise<SQLiteBatchItem[]> {
    const statements: SQLiteBatchItem[] = [];
    if (data.contentBlocks) {
        statements.push(...await buildProductContentBlockReplaceStatements(db, id, data.contentBlocks) ?? []);
    }
    if (data.bundles) {
        if (isGiftCard && data.bundles.length > 0) {
            throw new ValidationError("Gift cards are sold at their value, so they can't have quantity bundles.", { field: "bundles" });
        }
        statements.push(...await buildProductBundleReplaceStatements(db, id, data.bundles) ?? []);
    }
    return statements;
}

const SKU_COST_CHANGED_GUARD = "product_save_sku_cost_changed";

/**
 * The costs per item a Save changed, as two statements for the product's
 * batch (bounded parameters whatever the SKU count): a guard that every SKU
 * still has the cost the editor showed, then the update. A new option row is
 * named by its draft id and gets its new id here. Null when none changed.
 */
function planProductSaveCosts(
    db: Database,
    id: string,
    data: UpdateProductInput,
    context: {
        currency: { decimalPlaces: number };
        /** The SKUs the product sells after the save, by the request's id; the live SKUs when the save leaves them alone. */
        variantIds: ReadonlyMap<string, string>;
    },
): SQLiteBatchItem[] {
    if (!data.skuCosts || data.skuCosts.length === 0) return [];
    const seen = new Set<string>();
    const changes = data.skuCosts.map((item, index) => {
        const variantId = context.variantIds.get(item.variantId);
        if (!variantId) {
            throw new ValidationError("A SKU in this change no longer exists. Reload and try again.", { field: `skuCosts.${index}.variantId` });
        }
        if (seen.has(variantId)) throw new ValidationError("Each SKU's cost appears once.", { field: `skuCosts.${index}.variantId` });
        seen.add(variantId);
        return {
            id: variantId,
            cost: item.cost === null ? null : unitCostToMinor(item.cost, context.currency),
            expected: item.expectedCost === null ? null : unitCostToMinor(item.expectedCost, context.currency),
        };
    });
    const payload = JSON.stringify(changes);
    return [
        buildBatchGuard(db, sql`NOT EXISTS (
            SELECT 1 FROM json_each(${payload}) AS change
            LEFT JOIN ${productVariants} ON ${productVariants.id} = json_extract(change.value, '$.id')
              AND ${productVariants.productId} = ${id}
              AND ${productVariants.deletedAt} IS NULL
            WHERE ${productVariants.id} IS NULL
               OR NOT (${productVariants.costMinor} IS CAST(json_extract(change.value, '$.expected') AS INTEGER))
        )`, SKU_COST_CHANGED_GUARD),
        db.update(productVariants).set({
            costMinor: sql`(SELECT CAST(json_extract(change.value, '$.cost') AS INTEGER) FROM json_each(${payload}) AS change
                WHERE json_extract(change.value, '$.id') = ${productVariants.id})`,
            updatedAt: sql`unixepoch()`,
        }).where(and(
            eq(productVariants.productId, id),
            sql`${productVariants.id} IN (SELECT json_extract(value, '$.id') FROM json_each(${payload}))`,
        )),
    ];
}

/** A refusal raised inside the batch by the sections, options, SKUs or costs it saved. */
function rethrowProductSaveCompositionError(error: unknown): void {
    if (isBatchGuardError(error, PRODUCT_CONTENT_BLOCK_MEDIA_GUARD)) {
        throw new ValidationError(PRODUCT_CONTENT_BLOCK_MEDIA_UNAVAILABLE_MESSAGE, { field: "contentBlocks" });
    }
    if (isBatchGuardError(error, SKU_COST_CHANGED_GUARD)) {
        throw new ConflictError("A SKU's cost changed since you opened it. Reload and try again.");
    }
    const matrixConflict = optionMatrixBatchConflict(error);
    if (matrixConflict) throw matrixConflict;
    if (isVariantEditBatchConflict(error)) throw new ConflictError(STOCK_CHANGED_MESSAGE);
    // Editor quantities apply at the default location, which may hold fewer units than an edit removes.
    if (isInventoryLevelShortfallError(error) || isInventoryLocationRequiredError(error)) {
        throw inventoryLocationErrorFrom(error, "The default location");
    }
    if (!isProductAggregateRevisionConflict(error)) rethrowProductVariantIdentityConstraint(error);
}

/**
 * Updates an existing product, replacing ordered media, rich content, and attributes.
 * Validates that the product exists and the slug is not taken by another product.
 * Everything else an editor Save changed (options and SKUs, content blocks,
 * quantity bundles, page template, EMI, costs per item) is checked first and
 * written in the same guarded batch, so one Save is all-or-nothing. Product
 * details that did not change are not rewritten.
 */
export async function updateProduct(
    db: Database,
    id: string,
    data: UpdateProductInput,
    adminUserId?: string,
): Promise<ProductAggregateRevisionResult> {
    const sanitized = await withSanitizedProductHtml(db, data, id);
    data = sanitized.data;
    const existingProduct = await db
        .select({
            id: products.id,
            slug: products.slug,
            isGiftCard: products.isGiftCard,
            categoryId: products.categoryId,
            brandId: products.brandId,
            shippingProfileId: products.shippingProfileId,
            freeDelivery: products.freeDelivery,
            discountType: products.discountType,
            discountBps: products.discountBps,
            discountAmountMinor: products.discountAmountMinor,
            customizationSchema: products.customizationSchema,
            storeCurrencyCode: storeCurrencyCodeSql(),
            storePriceIncrementMinor: storePriceIncrementSql(),
            slugTaken: sql<boolean>`EXISTS (SELECT 1 FROM products AS slug_owner
                WHERE slug_owner.slug = ${data.slug} AND slug_owner.id <> ${id} AND slug_owner.deleted_at IS NULL)`
                .mapWith((value) => Number(value) === 1),
        })
        .from(products)
        .where(eq(products.id, id))
        .get();

    if (!existingProduct) {
        throw new NotFoundError("Product not found");
    }

    if (existingProduct.slugTaken) {
        throw new ConflictError("A product with this slug already exists");
    }

    // Attributes and detail tabs left out stay as they are; an empty list removes them.
    const attributeRows = data.attributes === undefined ? null : await prepareProductAttributeValueRows(db, id, data.attributes);
    await assertLiveCatalogRefs(db, { brandId: data.brandId });
    data = withoutGiftCardWarranty(data, data.isGiftCard ?? existingProduct.isGiftCard === true);
    await assertLiveWarrantyPolicy(db, data.warrantyPolicyId);
    const shippingProfile = await resolveProductShippingProfile(db, data, existingProduct);
    const currency = storeCurrencyFromSql(existingProduct.storeCurrencyCode, existingProduct.storePriceIncrementMinor);
    const priceMinor = toStoreMinor(data.price, currency);
    // Omitted keeps the stored buyer inputs; null removes them; a sent list says what each input it keeps costs.
    if (data.customizationSchema) assertBuyerInputLimitsNamed(existingProduct.customizationSchema, data.customizationSchema);
    const customizationSchema = data.customizationSchema === undefined
        ? undefined
        : toStoredCustomizationSchema(data.customizationSchema, currency);

    const contentToInsert = data.additionalInfo === undefined ? null : data.additionalInfo
        .filter((item) => item.title.trim() && item.content.trim())
        .map((item) => ({
            id: item.id.startsWith("item-") ? `prc_${nanoid()}` : item.id,
            productId: id,
            title: item.title,
            content: item.content,
            sortOrder: item.sortOrder,
        }));

    const activeVariants = await db
        .select({
            id: productVariants.id,
            isDefault: productVariants.isDefault,
            optionCombinationKey: productVariants.optionCombinationKey,
            priceMinor: productVariants.priceMinor,
            discountType: productVariants.discountType,
            discountBps: productVariants.discountBps,
            discountAmountMinor: productVariants.discountAmountMinor,
            fulfillmentKind: productVariants.fulfillmentKind,
            trackInventory: productVariants.trackInventory,
            stock: productVariants.stock,
            reservedStock: productVariants.reservedStock,
            sku: productVariants.sku,
            imageId: productVariants.imageId,
        })
        .from(productVariants)
        .where(and(eq(productVariants.productId, id), isNull(productVariants.deletedAt)));
    // Omitted keeps the flag. A gift card forces every live SKU digital and
    // untracked in this batch; discounts and open reservations are refused.
    const isGiftCard = data.isGiftCard ?? existingProduct.isGiftCard === true;
    if (isGiftCard) assertGiftCardUpdateAllowed(data, activeVariants);
    // Options sent with this save, or kept from before (a save without a simple SKU keeps them).
    const hasOptions = Boolean(data.optionMatrix) || (!data.defaultSku && activeVariants.some((variant) => !variant.isDefault));
    assertNoProductDiscountWithOptions(data, hasOptions);
    // A discount left out stays; a product with options or a gift card has none to keep.
    if (!hasOptions && !isGiftCard) data = withKeptDiscount(data, existingProduct, currency.decimalPlaces);
    const productPrice = catalogPriceColumns(data, currency);
    // The Shipping card's kind: a SKU turns digital only without stock (its
    // stock becomes its licence keys). Gift cards keep their own rules.
    const fulfillmentKind = data.fulfillmentKind;
    const digitalKindGuards = !isGiftCard && fulfillmentKind !== undefined
        ? await planDigitalSkuWrites(db, activeVariants.map((variant) => ({
            variantId: variant.id,
            sku: variant.sku,
            before: { kind: variant.fulfillmentKind, stock: variant.stock, trackInventory: variant.trackInventory },
            after: { kind: fulfillmentKind, stock: variant.stock, trackInventory: variant.trackInventory },
        })))
        : [];
    const mediaPlan = await validateProductMediaPlan(db, id, data.media, true);
    const submittedMediaIds = new Set(mediaPlan.rows.map((row) => row.id));
    const removedAssociationIds = mediaPlan.existingRows
        .map((row) => row.id)
        .filter((associationId) => !submittedMediaIds.has(associationId));
    const clearSkuImageIds = await assertRemovedSkuImagesAcknowledged(
        db,
        id,
        removedAssociationIds,
        data.acknowledgedSkuImageRemovalIds ?? [],
    );

    if (!(data.isActive && activeVariants.length === 0) && hasInvalidSkuTopology(activeVariants)) {
        throw new ValidationError("Product SKU data is invalid: only one default SKU is allowed, and every non-default SKU must include at least one customer option.");
    }

    // Every check of everything the Save sends runs before anything is written.
    const composition = await planProductSaveComposition(db, id, data, { priceMinor, activeVariants, mediaPlan, adminUserId, isGiftCard });
    const sectionStatements = await planProductSaveSections(db, id, data, isGiftCard);
    const costStatements = planProductSaveCosts(db, id, data, {
        currency,
        variantIds: composition?.variantIds ?? new Map(activeVariants.map((variant) => [variant.id, variant.id])),
    });

    // A part of the details that does not change is not rewritten (so no cache
    // dependency advances); a save that changes nothing at all bumps nothing.
    const changes = await productSaveChanges(db, id, data, {
        priceMinor,
        productPrice,
        customizationSchema,
        attributes: attributeRows?.planned ?? null,
        content: contentToInsert,
        activeVariants,
        mediaPlan,
        clearSkuImageIds,
    });
    const detailsChanged = changes.revision === null;
    if (!detailsChanged && !composition && sectionStatements.length === 0 && costStatements.length === 0) {
        return { aggregateRevision: changes.revision! };
    }

    // Drizzle D1 batch() requires specific tuple types
    const batchOps: unknown[] = [
        buildProductAggregateRevisionGuard(db, id, data.expectedAggregateRevision),
        ...(data.categoryId === existingProduct.categoryId ? [] : namesLive(db, "category", [data.categoryId])),
        ...(data.brandId === undefined || data.brandId === existingProduct.brandId ? [] : namesLive(db, "brand", [data.brandId])),
        ...(shippingProfile?.createFreeProfile ? [createFreeShippingProfileStatement(db)] : []),
        // Sections first, as when they saved on their own (moved tabs become blocks before the tabs go).
        ...sectionStatements,
    ];
    // Where the statement that bumps (and returns) the revision sits.
    let revisionIndex = -1;
    if (detailsChanged) revisionIndex = batchOps.push(
        db.update(products)
            .set({
                name: data.name,
                description: data.description,
                descriptionSearchText: searchTextWithNames("product", sanitized.descriptionSearchText),
                // The revision moves with the search text: the stale trigger keeps it.
                descriptionSearchRev: sanitized.descriptionSearchText === undefined ? undefined : sql`${products.descriptionSearchRev} + 1`,
                priceMinor: productPriceMinorSql(id, priceMinor),
                categoryId: data.categoryId,
                // Omitted keeps the stored brand; null removes it.
                ...(data.brandId !== undefined ? { brandId: data.brandId } : {}),
                // Omitted keeps the warranty; null removes it.
                ...(data.warrantyPolicyId !== undefined ? { warrantyPolicyId: data.warrantyPolicyId } : {}),
                slug: data.slug,
                metaTitle: data.metaTitle,
                metaDescription: data.metaDescription,
                canonicalPath: data.canonicalPath ?? null,
                // Omitted keeps both search switches.
                noIndex: data.noIndex,
                excludeFromSitemap: data.excludeFromSitemap,
                productCondition: data.productCondition,
                isActive: data.isActive,
                discountType: data.discountType || "percentage",
                discountBps: (data.discountType || "percentage") === "percentage" ? (productPrice.discountBps ?? 0) : 0,
                discountAmountMinor: (data.discountType || "percentage") === "flat" ? (productPrice.discountAmountMinor ?? 0) : 0,
                // Omitted keeps the shipping profile (and its free-delivery mirror).
                ...(shippingProfile ? { shippingProfileId: shippingProfile.shippingProfileId, freeDelivery: shippingProfile.freeDelivery } : {}),
                ...(data.isGiftCard !== undefined ? { isGiftCard: data.isGiftCard } : {}),
                ...(customizationSchema !== undefined ? { customizationSchema } : {}),
                // Omitted keeps the template and the EMI line.
                ...(data.pageTemplate !== undefined ? { pageTemplate: data.pageTemplate } : {}),
                ...(data.emiEligible !== undefined ? { emiEligible: data.emiEligible } : {}),
                aggregateRevision: sql`${products.aggregateRevision} + 1`,
                updatedAt: sql`unixepoch()`,
            })
            .where(eq(products.id, id))
            .returning({ aggregateRevision: products.aggregateRevision }),
    ) - 1;
    // A new URL handle: the old product address leads to the new one, in the same batch.
    if (detailsChanged && data.slug !== existingProduct.slug && data.redirectOldUrl !== false) {
        batchOps.push(...buildUrlRedirectStatements(db, productPath(existingProduct.slug), productPath(data.slug)));
    }
    if (changes.media) batchOps.push(...buildProductMediaUpdateStatements(db, id, mediaPlan, clearSkuImageIds));
    if (changes.attributes && attributeRows) batchOps.push(
        db.delete(productAttributeValues).where(eq(productAttributeValues.productId, id)),
        ...attributeRows.statements,
    );
    if (changes.content && contentToInsert) {
        batchOps.push(db.delete(productRichContent).where(eq(productRichContent.productId, id)));
        for (let index = 0; index < contentToInsert.length; index += PRODUCT_AGGREGATE_INSERT_CHUNK) {
            batchOps.push(db.insert(productRichContent).values(
                contentToInsert.slice(index, index + PRODUCT_AGGREGATE_INSERT_CHUNK),
            ));
        }
    }

    if (data.isActive && activeVariants.length === 0) {
        // Options sent with this save are the product's SKUs; otherwise it sells one hidden SKU.
        if (detailsChanged && !data.optionMatrix) {
            batchOps.push(db.insert(productVariants).values({
                ...defaultVariantValues(id, priceMinor),
                fulfillmentKind: isGiftCard ? "digital" : data.fulfillmentKind ?? "physical",
            }));
        }
    } else if (hasInvalidSkuTopology(activeVariants)) {
        throw new ValidationError("Product SKU data is invalid: only one default SKU is allowed, and every non-default SKU must include at least one customer option.");
    }

    if (detailsChanged && isSimpleDefaultSkuSet(activeVariants)) {
        // Judged as the batch runs, not as read above: a price written meanwhile never parts the SKU from its product.
        batchOps.push(
            db
                .update(productVariants)
                .set({
                    priceMinor,
                    discountType: "percentage",
                    discountBps: 0,
                    discountAmountMinor: 0,
                    updatedAt: sql`unixepoch()`,
                })
                .where(and(eq(productVariants.id, activeVariants[0]!.id), or(
                    ne(productVariants.priceMinor, priceMinor),
                    ne(productVariants.discountType, "percentage"),
                    ne(productVariants.discountBps, 0),
                    ne(productVariants.discountAmountMinor, 0),
                ))),
        );
    }

    if (composition) {
        batchOps.push(...composition.statements);
        // An optioned product's price is its cheapest SKU's, as the SKUs this batch saved leave it.
        if (data.optionMatrix && detailsChanged) {
            batchOps.push(db.update(products)
                .set({ priceMinor: productPriceMinorSql(id, sql`${products.priceMinor}`) })
                .where(eq(products.id, id)));
        }
    }
    batchOps.push(...costStatements);

    // The Shipping card's kind applies to every live SKU. Checkout refuses a
    // digital line until it is deliverable, so accepting the kind is safe.
    if (isGiftCard) {
        // A gift card's denominations have no warranty of their own.
        batchOps.push(db.update(productVariants)
            .set({ warrantyMode: "inherit", warrantyPolicyId: null, updatedAt: sql`unixepoch()` })
            .where(and(eq(productVariants.productId, id), sql`${productVariants.warrantyMode} <> 'inherit'`)));
        batchOps.push(db.update(productVariants)
            .set({ fulfillmentKind: "digital", trackInventory: false, updatedAt: sql`unixepoch()` })
            .where(and(
                eq(productVariants.productId, id),
                isNull(productVariants.deletedAt),
                sql`(${productVariants.fulfillmentKind} <> 'digital' OR ${productVariants.trackInventory} = 1)`,
                // A reservation that raced in keeps tracking on, and the guard refuses the save.
                sql`(${productVariants.trackInventory} = 0 OR ${productVariants.reservedStock} = 0)`,
            )));
    } else if (data.fulfillmentKind !== undefined) {
        batchOps.push(db.update(productVariants)
            .set({ fulfillmentKind: data.fulfillmentKind, updatedAt: sql`unixepoch()` })
            .where(and(
                eq(productVariants.productId, id),
                isNull(productVariants.deletedAt),
                sql`${productVariants.fulfillmentKind} <> ${data.fulfillmentKind}`,
            )));
        // SKUs that turned digital still hold no stock at commit.
        batchOps.push(...digitalKindGuards);
    }

    // Unchanged details leave the revision to the aggregate bump (which also re-derives the price).
    if (!detailsChanged) revisionIndex = batchOps.push(buildProductAggregateRevisionBump(db, id)) - 1;
    batchOps.push(...productRuleGuards(db, id));
    // The catalogue projections read this batch's own writes.
    batchOps.push(...catalogProjectionRefreshStatements(db, [id]));

    let saved: ProductAggregateRevisionResult;
    try {
        const save = () => writeProducts(db, [id], batchOps);
        // Many SKUs name the same cache keys; one product's own rows do not earn the two clock statements.
        const results = await (data.optionMatrix ? holdCacheClock(save) : save());
        saved = readProductAggregateRevisionResult(results[revisionIndex]);
    } catch (error) {
        rethrowProductRuleViolation(error);
        rethrowDigitalStockRuleViolation(error);
        rethrowProductSaveCompositionError(error);
        return rethrowProductAggregateRevisionConflictIfStale(
            db,
            id,
            data.expectedAggregateRevision,
            error,
        );
    }
    if (composition) await reconcileVariantLowStockAlerts(db, composition.changedStockVariantIds);
    return saved;
}

/**
 * Replaces only the bounded product-media aggregate while preserving the same
 * association, SKU-image fallback, and aggregate-revision invariants as the
 * full editor command. This is the semantic section command used by bounded
 * API clients; it deliberately does not load or rewrite unrelated product
 * text, attributes, rich content, options, or SKUs.
 */
/**
 * A gallery save's writes, without the revision guard, so a caller can put
 * them in one guarded batch with other sections. Null when the product does
 * not exist.
 */
export async function planProductMediaSection(
    db: Database,
    productId: string,
    submitted: UpdateProductInput["media"],
    acknowledgedSkuImageRemovalIds: readonly string[] | "all" = [],
): Promise<SQLiteBatchItem[] | null> {
    const product = await db
        .select({ id: products.id })
        .from(products)
        .where(eq(products.id, productId))
        .get();
    if (!product) return null;

    const mediaPlan = await validateProductMediaPlan(db, productId, submitted, true);
    const submittedMediaIds = new Set(mediaPlan.rows.map((row) => row.id));
    const removedAssociationIds = mediaPlan.existingRows
        .map((row) => row.id)
        .filter((associationId) => !submittedMediaIds.has(associationId));
    const clearSkuImageIds = await assertRemovedSkuImagesAcknowledged(
        db,
        productId,
        removedAssociationIds,
        acknowledgedSkuImageRemovalIds,
    );
    return buildProductMediaUpdateStatements(db, productId, mediaPlan, clearSkuImageIds);
}

export async function updateProductMediaSection(
    db: Database,
    productId: string,
    expectedAggregateRevision: number,
    submitted: UpdateProductInput["media"],
    acknowledgedSkuImageRemovalIds: readonly string[] = [],
): Promise<ProductAggregateRevisionResult | null> {
    const statements = await planProductMediaSection(db, productId, submitted, acknowledgedSkuImageRemovalIds);
    if (!statements) return null;
    const result = await executeProductAggregateMutationBatch(db, productId, expectedAggregateRevision, statements);
    return { aggregateRevision: result.aggregateRevision };
}

/**
 * A gallery given as media file ids in order (the first featured), as the
 * editor's media input: a file the product already shows keeps its use (id
 * and alt text); a new one gets a new use.
 */
export async function productMediaFromMediaIds(
    db: Database,
    productId: string,
    mediaIds: readonly string[],
): Promise<UpdateProductInput["media"]> {
    const existing = mediaIds.length === 0 ? [] : await db
        .select({ id: productMedia.id, mediaId: productMedia.mediaId, altText: productMedia.altText })
        .from(productMedia)
        .where(eq(productMedia.productId, productId));
    const byMediaId = new Map(existing.map((row) => [row.mediaId, row]));
    return mediaIds.map((mediaId, index) => {
        const kept = byMediaId.get(mediaId);
        return { id: kept?.id ?? `pmed_${nanoid()}`, mediaId, altText: kept?.altText ?? null, isPrimary: index === 0 };
    });
}

/** `${base}${suffix}` values that no SKU uses yet: BASE-COPY, then BASE-COPY-2 … */
async function freeCopySkus(db: Database, skus: string[]): Promise<string[]> {
    const stems = skus.map((sku) => `${sku.trim().slice(0, 90)}-COPY`);
    const taken = new Set<string>();
    // Three values a stem, within D1's 100 a statement.
    for (const chunk of chunkForD1(stems, 30)) {
        const rows = await db
            .select({ sku: productVariants.sku })
            .from(productVariants)
            .where(or(...chunk.map((stem) => handleOrNumberedCopy(sql`lower(trim(${productVariants.sku}))`, identityKey(stem)))));
        rows.forEach((row) => taken.add(identityKey(row.sku)));
    }
    return stems.map((stem) => {
        let candidate = stem;
        for (let suffix = 2; taken.has(identityKey(candidate)); suffix += 1) candidate = `${stem}-${suffix}`;
        taken.add(identityKey(candidate));
        return candidate;
    });
}

/** The stored buyer inputs back in the decimal editor contract, for a copy. */
function customizationInputFromView(view: CustomizationView | null): CustomizationSchemaInput | null {
    if (!view) return null;
    return {
        fields: view.fields.map((field) => ({
            key: field.key,
            label: field.label,
            type: field.type,
            required: field.required,
            help: field.help,
            ...(field.maxLength !== null ? { maxLength: field.maxLength } : {}),
            ...(field.digits ? { digits: true } : {}),
            ...(field.type === "select"
                ? { options: field.options.map((option) => ({ value: option.value, label: option.label, price: option.price })) }
                : { price: field.price }),
        })),
    };
}

/**
 * Copies a product as a new draft: text, pricing, media, attributes, extra
 * sections, content blocks, quantity bundles, the page template, buyer inputs,
 * EMI and tax class, custom fields, and its options with every live variant
 * (each with its cost per item, low-stock alert, backorder and preorder policy,
 * tax class and custom fields). Copies start with no stock, new SKUs (…-COPY)
 * and fresh generated barcodes, because stock, SKU and barcode identities
 * belong to one sellable item only.
 */
export async function duplicateProduct(
    db: Database,
    id: string,
    name: string,
): Promise<{ id: string; aggregateRevision: number }> {
    const source = await getProductDetails(db, id);
    if (!source || source.deletedAt) throw new NotFoundError("Product not found");

    let slug = `${source.slug.slice(0, 90)}-copy`;
    const slugRows = await db
        .select({ slug: products.slug })
        .from(products)
        .where(handleOrNumberedCopy(products.slug, slug));
    const slugs = new Set(slugRows.map((row) => row.slug));
    for (let suffix = 2; slugs.has(slug); suffix += 1) slug = `${source.slug.slice(0, 90)}-copy-${suffix}`;

    const readyMedia = source.media.filter((item) => item.status === "ready");
    const mediaIdMap = new Map(readyMedia.map((item) => [item.id, `pmed_${nanoid()}`]));
    const media = readyMedia.map((item, index) => ({
        id: mediaIdMap.get(item.id)!,
        mediaId: item.mediaId,
        altText: item.contextualAltText ?? null,
        isPrimary: readyMedia.some((entry) => entry.isPrimary) ? item.isPrimary : index === 0,
    }));
    const liveVariants = source.variants.filter((variant) => !variant.deletedAt);
    const optionVariants = liveVariants.filter((variant) => !variant.isDefault);
    // A copy keeps live warranties; an archived one is not offered to new
    // products, and a SKU whose own policy is archived already sells without one.
    const livePolicies = await liveWarrantyPolicyIds(db, [
        ...(source.warrantyPolicyId ? [source.warrantyPolicyId] : []),
        ...optionVariants.flatMap((variant) => variant.warrantyPolicyId ? [variant.warrantyPolicyId] : []),
    ]);
    const kits = await readKitItems(db, liveVariants.map((variant) => variant.id));
    // A kit's copy tracks its own stock (none) until it has the kit's items, in the second write below.
    const tracksStock = (variant: { id: string; trackInventory: boolean }) => variant.trackInventory || kits.has(variant.id);
    const skus = await freeCopySkus(db, liveVariants.map((variant) => variant.sku));
    const skuOf = new Map(liveVariants.map((variant, index) => [variant.id, skus[index]!]));

    // A value no live SKU sells (its SKU was removed) stays on the source
    // until the merchant edits the matrix, but a new product may only carry
    // values some SKU uses: the copy takes exactly the values its SKUs sell.
    const soldValueIds = new Set(optionVariants.flatMap((variant) =>
        variant.selectedOptions.map((option) => option.optionValueId)));
    // A copy keeps each value's swatch: its colour, and its image while that
    // is still a ready image in Files (one in trash is not offered to new products).
    const swatchMediaIds = [...new Set(source.options.flatMap((option) => option.values.flatMap((value) =>
        value.swatch?.mediaId ? [value.swatch.mediaId] : [])))];
    const readySwatchMedia = await readySwatchImageIds(db, swatchMediaIds);
    const copiedSwatch = (swatch: { color: string | null; mediaId: string | null } | null | undefined) => {
        const mediaId = swatch?.mediaId && readySwatchMedia.has(swatch.mediaId) ? swatch.mediaId : null;
        return swatch?.color || mediaId ? { color: swatch?.color ?? null, mediaId } : null;
    };
    const parsed = createProductSchema.safeParse({
        name: name.trim().slice(0, PRODUCT_NAME_MAX_LENGTH),
        description: source.description,
        price: source.price,
        categoryId: source.categoryId,
        brandId: source.brandId,
        warrantyPolicyId: source.warrantyPolicyId && livePolicies.has(source.warrantyPolicyId)
            ? source.warrantyPolicyId
            : null,
        isActive: false,
        discountType: source.discountType === "flat" ? "flat" : "percentage",
        discountPercentage: source.discountPercentage,
        discountAmount: source.discountAmount,
        shippingProfileId: source.shippingProfileId,
        isGiftCard: source.isGiftCard,
        metaTitle: source.metaTitle,
        metaDescription: source.metaDescription,
        canonicalPath: null,
        noIndex: source.noIndex,
        excludeFromSitemap: source.excludeFromSitemap,
        // A copy is published where its source is.
        salesChannelIds: source.salesChannelIds,
        productCondition: source.productCondition ?? DEFAULT_PRODUCT_CONDITION,
        slug,
        media,
        attributes: source.attributes,
        additionalInfo: source.additionalInfo.map((item) => ({ ...item, id: `prc_${nanoid()}` })),
        customizationSchema: customizationInputFromView(source.customizationSchema),
        ...(source.options.length > 0 && optionVariants.length > 0
            ? {
                optionMatrix: {
                    options: source.options.map((option) => ({
                        id: option.id,
                        name: option.name,
                        standardMapping: option.standardMapping,
                        values: option.values
                            .filter((value) => soldValueIds.has(value.id))
                            .map((value) => ({ id: value.id, value: value.value, swatch: copiedSwatch(value.swatch) })),
                    })),
                    variants: optionVariants.map((variant) => ({
                        id: variant.id,
                        selectedOptionValueIds: [...variant.selectedOptions]
                            .sort((a, b) => a.position - b.position)
                            .map((option) => option.optionValueId),
                        imageId: variant.imageId ? mediaIdMap.get(variant.imageId) ?? null : null,
                        sku: skuOf.get(variant.id)!,
                        price: variant.price,
                        stock: 0,
                        trackInventory: tracksStock(variant),
                        weight: variant.weight,
                        barcode: null,
                        barcodeType: null,
                        discountType: variant.discountType === "flat" ? "flat" : "percentage",
                        discountPercentage: variant.discountType === "flat" ? null : variant.discountPercentage,
                        discountAmount: variant.discountType === "flat" ? variant.discountAmount : null,
                        fulfillmentKind: variant.fulfillmentKind,
                        customs: variant.customs,
                        ...(variant.warrantyMode === "policy" && !livePolicies.has(variant.warrantyPolicyId ?? "")
                            ? { warrantyMode: "none" as const, warrantyPolicyId: null }
                            : { warrantyMode: variant.warrantyMode, warrantyPolicyId: variant.warrantyPolicyId }),
                    })),
                },
            }
            : {
                defaultSku: {
                    sku: liveVariants[0] ? skuOf.get(liveVariants[0].id) : undefined,
                    trackInventory: liveVariants[0] ? tracksStock(liveVariants[0]) : false,
                    stock: 0,
                    weight: liveVariants[0]?.weight ?? null,
                    customs: liveVariants[0]?.customs ?? undefined,
                    fulfillmentKind: liveVariants[0]?.fulfillmentKind ?? "physical",
                },
            }),
    });
    if (!parsed.success) {
        // A copy the product form could not save either: a 400 naming why.
        const issue = parsed.error.issues[0];
        throw new ValidationError(issue?.message ?? "This product cannot be copied.", {
            field: issue?.path.join("."),
        });
    }
    const copy = await createProduct(db, parsed.data);
    // Blocks, bundles, kits, page offers, the template, the SKUs' selling settings and
    // the custom fields are kept outside the create: one more guarded aggregate write on
    // the new draft (nobody else has it open yet).
    const [blocks, bundles, settings, copyVariants] = await Promise.all([
        buildProductContentBlockCopyStatements(db, id, copy.id),
        buildProductBundleCopyStatements(db, id, copy.id),
        db.select({
            pageTemplate: products.pageTemplate,
            emiEligible: products.emiEligible,
            // An archived tax class is not offered to new products.
            taxClassId: sql<string | null>`(SELECT ${taxClasses.id} FROM ${taxClasses} WHERE ${taxClasses.id} = ${qualifiedColumn(products.taxClassId)} AND ${taxClasses.deletedAt} IS NULL)`,
        }).from(products).where(eq(products.id, id)).get(),
        db.select({ id: productVariants.id, sku: productVariants.sku })
            .from(productVariants)
            .where(and(eq(productVariants.productId, copy.id), isNull(productVariants.deletedAt))),
    ]);
    // Each source SKU's copy, by the copy's new SKU code.
    const copyIdBySku = new Map(copyVariants.map((variant) => [identityKey(variant.sku), variant.id]));
    const copyIdOf = new Map(liveVariants.flatMap((variant) => {
        const copyId = copyIdBySku.get(identityKey(skuOf.get(variant.id)!));
        return copyId ? [[variant.id, copyId] as const] : [];
    }));
    const skuSettings = await buildSkuSettingsCopyStatements(db, copyIdOf);
    const statements: BatchItem<"sqlite">[] = [
        ...blocks,
        ...bundles,
        ...namesLive(db, "tax_class", [settings?.taxClassId, ...skuSettings.taxClassIds]),
        ...(settings && (settings.pageTemplate || settings.emiEligible || settings.taxClassId)
            ? [db.update(products).set({
                pageTemplate: settings.pageTemplate,
                emiEligible: settings.emiEligible,
                taxClassId: settings.taxClassId,
            }).where(eq(products.id, copy.id))]
            : []),
        ...skuSettings.statements,
        ...buildKitCopyStatements(db, { productId: id, kits }, { productId: copy.id, idOf: copyIdOf }),
        ...await buildCustomFieldValueCopyStatements(db, id, copy.id, copyIdOf),
    ];
    const result = await executeProductAggregateMutationBatch(db, copy.id, copy.aggregateRevision, statements);
    return { id: copy.id, aggregateRevision: result.aggregateRevision };
}

/**
 * A copy's SKUs keep what the merchant set on the source's: cost per item,
 * low-stock alert, backorder and preorder policy and tax class. Never stock,
 * SKU or barcode (those identify one sellable item).
 */
async function buildSkuSettingsCopyStatements(
    db: Database,
    copyIdOf: ReadonlyMap<string, string>,
): Promise<{ statements: BatchItem<"sqlite">[]; taxClassIds: Array<string | null> }> {
    if (copyIdOf.size === 0) return { statements: [], taxClassIds: [] };
    const sources = await db.select({
        id: productVariants.id,
        costMinor: productVariants.costMinor,
        lowStockThreshold: productVariants.lowStockThreshold,
        allowBackorder: productVariants.allowBackorder,
        backorderLimit: productVariants.backorderLimit,
        allowPreorder: productVariants.allowPreorder,
        preorderDate: productVariants.preorderDate,
        preorderMessage: productVariants.preorderMessage,
        taxClassId: sql<string | null>`(SELECT ${taxClasses.id} FROM ${taxClasses} WHERE ${taxClasses.id} = ${qualifiedColumn(productVariants.taxClassId)} AND ${taxClasses.deletedAt} IS NULL)`,
    }).from(productVariants)
        .where(sql`${productVariants.id} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify([...copyIdOf.keys()])}))`);
    const statements = sources.flatMap(({ id: sourceId, ...facts }) => {
        const copyId = copyIdOf.get(sourceId);
        const unset = facts.costMinor === null && facts.lowStockThreshold === null && !facts.allowBackorder
            && facts.backorderLimit === 0 && !facts.allowPreorder && facts.preorderDate === null
            && facts.preorderMessage === null && facts.taxClassId === null;
        return copyId && !unset
            ? [db.update(productVariants).set({ ...facts, updatedAt: sql`unixepoch()` }).where(eq(productVariants.id, copyId))]
            : [];
    });
    return { statements, taxClassIds: sources.map((source) => source.taxClassId) };
}

/**
 * The merchant's custom field values (namespace `custom`) of the product and
 * of each SKU, onto the copy and its SKUs. An app's own fields (its
 * namespace) stay with the source: they may name the source's records.
 */
async function buildCustomFieldValueCopyStatements(
    db: Database,
    sourceId: string,
    copyId: string,
    copyIdOf: ReadonlyMap<string, string>,
): Promise<BatchItem<"sqlite">[]> {
    const owners = JSON.stringify([sourceId, ...copyIdOf.keys()]);
    const values = await db.select({
        definitionId: customFieldValues.definitionId,
        ownerType: customFieldValues.ownerType,
        ownerId: customFieldValues.ownerId,
        value: customFieldValues.value,
    }).from(customFieldValues)
        .innerJoin(customFieldDefinitions, eq(customFieldDefinitions.id, customFieldValues.definitionId))
        .where(and(
            eq(customFieldDefinitions.namespace, "custom"),
            sql`${customFieldValues.ownerId} IN (SELECT CAST(value AS TEXT) FROM json_each(${owners}))`,
            sql`${customFieldValues.ownerType} IN ('product', 'variant')`,
        ));
    const rows = values.flatMap((row) => {
        const ownerId = row.ownerType === "product"
            ? row.ownerId === sourceId ? copyId : null
            : copyIdOf.get(row.ownerId) ?? null;
        return ownerId ? [{ ...row, ownerId }] : [];
    });
    const statements: BatchItem<"sqlite">[] = [];
    for (let index = 0; index < rows.length; index += PRODUCT_AGGREGATE_INSERT_CHUNK) {
        statements.push(db.insert(customFieldValues).values(rows.slice(index, index + PRODUCT_AGGREGATE_INSERT_CHUNK)));
    }
    return statements;
}
