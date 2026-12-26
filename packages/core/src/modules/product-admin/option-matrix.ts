import { skuCustomsColumns, skuCustomsInputSchema } from "@scalius/shared/sku-customs";
import { z } from "zod";
import { unsellablePriceIndex } from "./sellable-price";
import { filterEquals, filterNull, inJsonArray } from "../../utils/in-json-array";
import { identityKey } from "@scalius/shared/identity-key";
import { percentToBps, toMinor } from "@scalius/shared/money";
import { toStoreMinor } from "../settings";
import { readStoreCurrency } from "../markets";
import { ConflictError, NotFoundError, ValidationError } from "@scalius/core/errors";
import {
  buildBatchGuard,
  chunkForD1,
  isBatchGuardError,
  isDatabaseError,
  CONSTRAINT_KINDS,
  type Database,
} from "@scalius/database/client";
import {
    orderItems,
    orders,
    OrderStatus,
    productMedia,
    media,
    productOptionDefinitions,
    productOptionValues,
    productVariantOptionValues,
    productVariants,
    products,
} from "@scalius/database/schema";
import { and, eq, getTableColumns, inArray, isNull, not, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { nanoid } from "nanoid";
import {
  catalogMoneySchema,
  DIGITAL_STOCK_CANT_SPLIT_MESSAGE,
  digitalStockError,
  editableFulfillmentKindSchema,
  expectedProductAggregateRevisionSchema,
  expectedStockVersionSchema,
  isDigitalKind,
  loadVariantSelectedOptions,
  MAX_PRODUCT_OPTION_AXES,
  MAX_PRODUCT_OPTION_COMBINATIONS,
  normalizeOptionIdentity,
  planDigitalSkuWrites,
  addSkuWarrantyIssues,
  skuStockSchema,
  skuWarrantyInputShape,
  skuWeightSchema,
  STOCK_CHANGED_MESSAGE,
} from "../products";
import { planMatrixSkuWarranties } from "./warranty";
import {
    normalizeVariantBarcode,
    resolveNewVariantBarcode,
    assertUniqueVariantBarcodes,
    reconcileVariantLowStockAlerts,
    assertSkusFree,
} from "./variants";
import { getBarcodeIdentityKey } from "@scalius/shared/barcode-identity";
import {
    executeProductAggregateMutationBatch,
    isProductAggregateRevisionConflict,
} from "./aggregate-revision";
import {
  buildStockMovementClaim,
  getDefaultInventoryLocation,
  readVariantStockAwayFromDefault,
  unitCostAmountSchema,
} from "../inventory";

/**
 * An option value's swatch (0196): a colour (`#rrggbb`, stored lowercase)
 * and/or an image from Files by media id. Null clears it; left out, a value
 * keeps its stored swatch (a new value has none), so a client that never
 * edits swatches never clears one.
 */
export const optionValueSwatchInputSchema = z.object({
    color: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, "Use a colour like #1f6feb.")
        .transform((color) => color.toLowerCase()).nullable(),
    mediaId: z.string().trim().min(1).max(180).nullable(),
}).strict();

const optionValueInputSchema = z.object({
    id: z.string().trim().min(1),
    value: z.string().trim().min(1).max(100),
    swatch: optionValueSwatchInputSchema.nullable().optional(),
});

export const OPTION_SWATCH_IMAGE_MESSAGE = "Choose a ready image from Files for the swatch.";

/**
 * Swatch images a write newly names (media id -> the input field naming it)
 * must be ready images in Files. Every write that stores an option value's
 * swatch (the matrix save, a product create, a copy) checks through this,
 * and adds `swatchImagesGuard` to its batch.
 */
export async function assertReadySwatchImages(db: Database, named: ReadonlyMap<string, string>): Promise<void> {
    if (named.size === 0) return;
    const ready = await readySwatchImageIds(db, [...named.keys()]);
    for (const [mediaId, field] of named) {
        if (!ready.has(mediaId)) throw new ValidationError(OPTION_SWATCH_IMAGE_MESSAGE, { field });
    }
}

/** Which of these files are ready images in Files (one bound list, any length). */
export async function readySwatchImageIds(db: Database, mediaIds: readonly string[]): Promise<Set<string>> {
    if (mediaIds.length === 0) return new Set();
    return new Set((await db.select({ id: media.id }).from(media).where(and(
        sql`${media.id} IN (SELECT value FROM json_each(${JSON.stringify(mediaIds)}))`,
        filterEquals(media.kind, "image"),
        filterEquals(media.status, "ready"),
    ))).map((row) => row.id));
}

/** A newly named swatch image is not one Files is deleting by the time the batch writes it. */
export function swatchImagesGuard(db: Database, mediaIds: readonly string[]) {
    return buildBatchGuard(db, sql`NOT EXISTS (
        SELECT 1 FROM ${media}
        WHERE ${media.id} IN (SELECT value FROM json_each(${JSON.stringify(mediaIds)}))
          AND +${media.status} IN ('deleting', 'deleted')
    )`, "option_matrix_swatch_media_conflict");
}

/** An option value's stored swatch columns from its input swatch (none for a value without one). */
export function swatchColumnsOf(swatch: { color: string | null; mediaId: string | null } | null | undefined) {
    return { swatchColor: swatch?.color ?? null, swatchMediaId: swatch?.mediaId ?? null };
}

const optionDefinitionInputSchema = z.object({
    id: z.string().trim().min(1),
    name: z.string().trim().min(1).max(40),
    standardMapping: z.enum(["size", "color", "material", "pattern", "none"]),
    values: z.array(optionValueInputSchema).min(1).max(MAX_PRODUCT_OPTION_COMBINATIONS),
});

const matrixVariantInputSchema = z.object({
    id: z.string().trim().min(1),
    selectedOptionValueIds: z.array(z.string().trim().min(1))
        .min(1)
        .max(MAX_PRODUCT_OPTION_AXES),
    imageId: z.string().trim().min(10).max(80)
        .regex(/^pmed_[A-Za-z0-9_-]+$/u, "Expected the pmed_ id of one of this product's media items (media[].id), or null for the featured image.")
        .nullable(),
    sku: z.string().trim().min(3).max(100),
    price: catalogMoneySchema,
    stock: skuStockSchema.optional()
        .describe("On-hand quantity. New rows default to 0; omit on saved rows to keep the current quantity."),
    expectedStockVersion: expectedStockVersionSchema.optional(),
    trackInventory: z.boolean(),
    weight: skuWeightSchema.nullable(),
    barcode: z.string().trim().max(50).nullable(),
    barcodeType: z.enum(["ean13", "upc", "isbn", "gtin", "code128", "custom"]).nullable(),
    discountType: z.enum(["percentage", "flat"]),
    discountPercentage: z.number().min(0).max(100).nullable(),
    discountAmount: catalogMoneySchema.nullable(),
    /** Omit to keep a saved row's kind (new rows are physical). */
    fulfillmentKind: editableFulfillmentKindSchema.optional(),
    /** Omit both to keep a saved row's warranty (new rows inherit the product's). */
    ...skuWarrantyInputShape,
    /** Omit to keep a saved row's customs facts; null clears them. */
    customs: skuCustomsInputSchema.nullable().optional(),
});

const productOptionMatrixBaseSchema = z.object({
    options: z.array(optionDefinitionInputSchema).min(1).max(MAX_PRODUCT_OPTION_AXES),
    variants: z.array(matrixVariantInputSchema).min(1).max(MAX_PRODUCT_OPTION_COMBINATIONS),
});

type MatrixBarcodeType = z.infer<typeof matrixVariantInputSchema>["barcodeType"];

/**
 * Draft restoration rows may explicitly rename the SKU and may explicitly
 * replace a barcode. Null barcode means "use the retired identity". Inventory
 * remains authoritative on the retired row and can be edited after restore.
 */
export function mergeRetiredVariantRestoreFacts(
    input: {
        sku: string;
        stock?: number;
        trackInventory: boolean;
        barcode: string | null;
        barcodeType: MatrixBarcodeType;
    },
    retired: {
        id: string;
        stock: number;
        trackInventory: boolean;
        barcode: string | null;
        barcodeType: MatrixBarcodeType;
    },
) {
    return {
        id: retired.id,
        sku: input.sku,
        stock: retired.stock,
        trackInventory: retired.trackInventory,
        barcode: input.barcode ?? retired.barcode,
        barcodeType: input.barcode === null ? retired.barcodeType : input.barcodeType,
    };
}

function validateOptionMatrix(
    input: z.infer<typeof productOptionMatrixBaseSchema>,
    ctx: z.RefinementCtx,
) {
    const optionNames = new Set<string>();
    const standardMappings = new Set<string>();
    const definitionIds = new Set<string>();
    const valueOwner = new Map<string, string>();

    input.options.forEach((option, optionIndex) => {
        const normalizedName = normalizeOptionIdentity(option.name);
        if (optionNames.has(normalizedName)) {
            ctx.addIssue({
                code: "custom",
                message: "Each product option needs a unique name.",
                path: ["options", optionIndex, "name"],
            });
        }
        optionNames.add(normalizedName);
        if (option.standardMapping !== "none") {
            if (standardMappings.has(option.standardMapping)) {
                ctx.addIssue({
                    code: "custom",
                    message: `Only one product option can map to ${option.standardMapping}.`,
                    path: ["options", optionIndex, "standardMapping"],
                });
            }
            standardMappings.add(option.standardMapping);
        }
        if (definitionIds.has(option.id)) {
            ctx.addIssue({ code: "custom", message: "Duplicate option identity.", path: ["options", optionIndex, "id"] });
        }
        definitionIds.add(option.id);

        const values = new Set<string>();
        option.values.forEach((value, valueIndex) => {
            const normalizedValue = normalizeOptionIdentity(value.value);
            if (values.has(normalizedValue)) {
                ctx.addIssue({
                    code: "custom",
                    message: `Each ${option.name} value must be unique.`,
                    path: ["options", optionIndex, "values", valueIndex, "value"],
                });
            }
            values.add(normalizedValue);
            if (valueOwner.has(value.id)) {
                ctx.addIssue({ code: "custom", message: "Duplicate option value identity.", path: ["options", optionIndex, "values", valueIndex, "id"] });
            }
            valueOwner.set(value.id, option.id);
        });
    });

    const expectedCount = input.options.reduce(
        (count, option) => count * option.values.length,
        1,
    );
    if (expectedCount > MAX_PRODUCT_OPTION_COMBINATIONS) {
        ctx.addIssue({
            code: "custom",
            message: `This option set creates ${expectedCount} combinations. The limit is ${MAX_PRODUCT_OPTION_COMBINATIONS}.`,
            path: ["options"],
        });
    }
    const combinationKeys = new Set<string>();
    const variantIds = new Set<string>();
    const skus = new Set<string>();
    const barcodes = new Set<string>();
    const selectedValueIds = new Set<string>();
    input.variants.forEach((variant, variantIndex) => {
        if (variantIds.has(variant.id)) {
            ctx.addIssue({ code: "custom", message: "Duplicate SKU row identity.", path: ["variants", variantIndex, "id"] });
        }
        variantIds.add(variant.id);

        const selectedByDefinition = new Map<string, string>();
        for (const valueId of variant.selectedOptionValueIds) {
            const owner = valueOwner.get(valueId);
            if (!owner) {
                ctx.addIssue({ code: "custom", message: "A selected value is not in this option set.", path: ["variants", variantIndex, "selectedOptionValueIds"] });
                continue;
            }
            if (selectedByDefinition.has(owner)) {
                ctx.addIssue({ code: "custom", message: "Select only one value per option.", path: ["variants", variantIndex, "selectedOptionValueIds"] });
            }
            selectedByDefinition.set(owner, valueId);
            selectedValueIds.add(valueId);
        }
        const orderedValueIds = input.options.flatMap((option) => {
            const valueId = selectedByDefinition.get(option.id);
            return valueId ? [valueId] : [];
        });
        if (orderedValueIds.length !== input.options.length) {
            ctx.addIssue({ code: "custom", message: "Select one value for every option.", path: ["variants", variantIndex, "selectedOptionValueIds"] });
        }
        const combinationKey = orderedValueIds.join("|");
        if (combinationKeys.has(combinationKey)) {
            ctx.addIssue({ code: "custom", message: "Duplicate option combination.", path: ["variants", variantIndex, "selectedOptionValueIds"] });
        }
        combinationKeys.add(combinationKey);

        const skuKey = identityKey(variant.sku);
        if (skus.has(skuKey)) {
            ctx.addIssue({ code: "custom", message: "Each SKU must be unique.", path: ["variants", variantIndex, "sku"] });
        }
        skus.add(skuKey);

        const barcodeKey = getBarcodeIdentityKey(variant.barcode);
        if (barcodeKey) {
            if (barcodes.has(barcodeKey)) {
                ctx.addIssue({ code: "custom", message: "Each barcode must be unique.", path: ["variants", variantIndex, "barcode"] });
            }
            barcodes.add(barcodeKey);
        }
        if ((variant.barcode === null) !== (variant.barcodeType === null)) {
            ctx.addIssue({ code: "custom", message: "Barcode and barcode type must be supplied together.", path: ["variants", variantIndex, "barcode"] });
        }
        if (variant.discountType === "percentage" && variant.discountAmount) {
            ctx.addIssue({ code: "custom", message: "Percentage discounts cannot include a flat amount.", path: ["variants", variantIndex, "discountAmount"] });
        }
        if (variant.discountType === "flat" && variant.discountPercentage) {
            ctx.addIssue({ code: "custom", message: "Flat discounts cannot include a percentage.", path: ["variants", variantIndex, "discountPercentage"] });
        }
        if (
            variant.discountType === "flat"
            && variant.discountAmount !== null
            && variant.discountAmount > variant.price
        ) {
            ctx.addIssue({ code: "custom", message: "A flat discount cannot exceed the SKU price.", path: ["variants", variantIndex, "discountAmount"] });
        }
        addSkuWarrantyIssues(variant, ctx, ["variants", variantIndex]);
    });

    input.options.forEach((option, optionIndex) => {
        option.values.forEach((value, valueIndex) => {
            if (!selectedValueIds.has(value.id)) {
                ctx.addIssue({
                    code: "custom",
                    message: `${option.name} value ${value.value} is not used by any active SKU. Remove the value or add a combination that uses it.`,
                    path: ["options", optionIndex, "values", valueIndex],
                });
            }
        });
    });
}

/**
 * A new product's SKUs may start with a cost per item (later edits use PUT
 * /inventory/costs). A new SKU has nothing to keep, so what it leaves out is
 * none (no image, weight, barcode or discount) and its stock is tracked:
 * an agent creating a product with options sends only what it sets. Edits
 * keep the full shape, where an absent field could mean "keep".
 */
const createMatrixVariantInputSchema = matrixVariantInputSchema.extend({
    imageId: matrixVariantInputSchema.shape.imageId.default(null),
    trackInventory: matrixVariantInputSchema.shape.trackInventory.default(true),
    weight: matrixVariantInputSchema.shape.weight.default(null),
    barcode: matrixVariantInputSchema.shape.barcode.default(null),
    barcodeType: matrixVariantInputSchema.shape.barcodeType.default(null),
    discountType: matrixVariantInputSchema.shape.discountType.default("percentage"),
    discountPercentage: matrixVariantInputSchema.shape.discountPercentage.default(null),
    discountAmount: matrixVariantInputSchema.shape.discountAmount.default(null),
    cost: unitCostAmountSchema.nullable().optional()
        .describe("Cost per item in major units of the store currency. Omit or null for none."),
});

export const createProductOptionMatrixSchema = productOptionMatrixBaseSchema
    .extend({ variants: z.array(createMatrixVariantInputSchema).min(1).max(MAX_PRODUCT_OPTION_COMBINATIONS) })
    .superRefine(validateOptionMatrix);

/** The matrix a product save carries with its details (no expected revision of its own). */
export const productOptionMatrixBodySchema = productOptionMatrixBaseSchema
    .superRefine(validateOptionMatrix);

export const productOptionMatrixSchema = productOptionMatrixBaseSchema
    .extend({ expectedAggregateRevision: expectedProductAggregateRevisionSchema })
    .superRefine(validateOptionMatrix);

export type ProductOptionMatrixInput = z.infer<typeof productOptionMatrixSchema>;

export function parseProductOptionMatrix(input: unknown): ProductOptionMatrixInput {
    const result = productOptionMatrixSchema.safeParse(input);
    if (!result.success) {
        throw new ValidationError(result.error.issues[0]?.message ?? "The option matrix is invalid.");
    }
    return result.data;
}

const CLOSED_ORDER_STATUSES = [
    OrderStatus.COMPLETED,
    OrderStatus.CANCELLED,
    OrderStatus.RETURNED,
    OrderStatus.REFUNDED,
];

function isDraftId(id: string): boolean {
    return id.startsWith("draft_") || id.startsWith("temp_") || id.startsWith("new_");
}

type MatrixOptionIdentity = {
    id: string;
    values: ReadonlyArray<{ id: string }>;
};

/**
 * Combination identity is always axis ordered. Request order must never create
 * a second identity for the same selected values.
 */
export function orderSelectedOptionValueIds(
    options: readonly MatrixOptionIdentity[],
    selectedOptionValueIds: readonly string[],
): string[] {
    const selected = new Set(selectedOptionValueIds);
    return options.flatMap((option) => {
        const value = option.values.find((candidate) => selected.has(candidate.id));
        return value ? [value.id] : [];
    });
}

/** A product image association's media status, as SKU image checks read it. */
export type SkuImageStatus = "ready" | "trashed" | "deleting" | "deleted";

export function assertVariantImageOwnership(
    imageId: string | null,
    attachedSkuImages: ReadonlyMap<string, { status: SkuImageStatus }>,
    retainedImageId: string | null = null,
): void {
    if (!imageId) return;
    const association = attachedSkuImages.get(imageId);
    if (!association || (
        association.status !== "ready"
        && !(association.status === "trashed" && imageId === retainedImageId)
    )) throw new ValidationError("A selected SKU image must be a ready image attached to this product.");
}

type RetiredCombinationCandidate = {
    id: string;
    canonicalCombinationKey: string;
};

export function buildRetiredCombinationCandidates<T extends { id: string }>(
    options: readonly {
        id: string;
        values: ReadonlyArray<{ id: string }>;
    }[],
    retiredVariants: readonly T[],
    selectedOptionsByVariant: ReadonlyMap<string, readonly {
        optionDefinitionId: string;
        optionValueId: string;
    }[]>,
): Array<T & RetiredCombinationCandidate> {
    return retiredVariants.flatMap((variant) => {
        const selectedOptions = selectedOptionsByVariant.get(variant.id) ?? [];
        if (selectedOptions.length !== options.length) return [];
        const orderedValueIds = options.flatMap((option) => {
            const allowedValueIds = new Set(option.values.map((value) => value.id));
            const selected = selectedOptions.find((item) =>
                item.optionDefinitionId === option.id
                && allowedValueIds.has(item.optionValueId)
            );
            return selected ? [selected.optionValueId] : [];
        });
        return orderedValueIds.length === options.length
            ? [{ ...variant, canonicalCombinationKey: orderedValueIds.join("|") }]
            : [];
    });
}

/**
 * A retired combination is SKU history, not a disposable template. Restoring
 * an exact combination must reuse that identity; ambiguous history fails
 * closed instead of guessing which stock ledger to revive.
 */
export function resolveRetiredCombinationCandidate<T extends RetiredCombinationCandidate>(
    candidates: readonly T[],
    canonicalCombinationKey: string,
): T | null {
    const matches = candidates.filter(
        (candidate) => candidate.canonicalCombinationKey === canonicalCombinationKey,
    );
    if (matches.length > 1) {
        throw new ConflictError(
            "More than one retired SKU uses this option combination. Resolve the duplicate SKU history before restoring it.",
        );
    }
    return matches[0] ?? null;
}

type StockAllocationVariant = {
    isDefault?: boolean;
    stock: number;
    reservedStock?: number;
    preorderStock?: number;
    trackInventory: boolean;
    /** Digital stock is licence keys, which stay with their SKU: never allocated. */
    fulfillmentKind?: string;
};

/** Units a replaced or new combination brings to an allocation (physical, tracked). */
function allocatableUnits(variant: Pick<StockAllocationVariant, "stock" | "trackInventory" | "fulfillmentKind">): number {
    return variant.trackInventory && !isDigitalKind(variant.fulfillmentKind) ? variant.stock : 0;
}

/**
 * Converting a tracked simple SKU to an option matrix is a stock allocation,
 * not a stock creation or deletion. Existing optioned products are unaffected.
 * A simple SKU with nothing on hand has nothing to allocate: its new
 * combinations start with the quantities typed, each booked as an initial
 * stocktake (as a combination added to an optioned product is).
 */
export function assertOptionMatrixStockAllocation(
    currentVariants: readonly StockAllocationVariant[],
    nextVariants: readonly Pick<StockAllocationVariant, "stock" | "trackInventory">[],
): void {
    const wasSimple = currentVariants.every((variant) => variant.isDefault);
    const defaultSku = currentVariants.find((variant) => variant.isDefault);
    if (!wasSimple || !defaultSku) return;

    if ((defaultSku.reservedStock ?? 0) > 0 || (defaultSku.preorderStock ?? 0) > 0) {
        throw new ConflictError(
            "Release reserved or preorder stock before converting this product to options.",
        );
    }
    if (!defaultSku.trackInventory || defaultSku.stock === 0) return;

    const allocated = nextVariants.reduce(
        (total, variant) => total + (variant.trackInventory ? variant.stock : 0),
        0,
    );
    if (allocated !== defaultSku.stock) {
        throw new ValidationError(
            `Allocate exactly ${defaultSku.stock} on-hand units across the new combinations. Currently allocated: ${allocated}.`,
        );
    }
}

/**
 * Adding options moves a simple product's units onto its new option SKUs at
 * the default location: the matrix counts one quantity per combination and
 * books it there. Units the simple SKU holds at another location cannot be
 * assigned to a combination (nobody said which ones they are) and must not
 * silently move or vanish, so the conversion is refused until they are moved
 * to the default location or counted to zero. Every level change is a
 * ledger-v2 movement that bumps the SKU's stock version, so the default-SKU
 * version guard in the conversion batch keeps this true until it commits.
 */
export async function assertSimpleConversionStockAtDefaultLocation(
    db: Database,
    defaultSkuId: string,
): Promise<void> {
    const away = await readVariantStockAwayFromDefault(db, defaultSkuId);
    if (away.length === 0) return;
    const home = await getDefaultInventoryLocation(db);
    const units = away.reduce((total, level) => total + level.onHand, 0);
    const named = away.slice(0, 3).map((level) => level.name);
    const places = away.length > 3
        ? `${named.join(", ")} and ${away.length - 3} more location${away.length - 3 === 1 ? "" : "s"}`
        : named.length > 1 ? `${named.slice(0, -1).join(", ")} and ${named.at(-1)}` : named[0]!;
    throw new ConflictError(
        `${places} still hold${away.length === 1 ? "s" : ""} ${units} unit${units === 1 ? "" : "s"} of this product. `
            + `Options start with all stock at ${home.name}: move those units there or count them to zero in Inventory, then add options.`,
    );
}

/**
 * Preserve physical stock when a topology edit replaces old combinations
 * (replaced combinations with nothing on hand leave nothing to move).
 */
export function assertOptionMatrixReplacementStockAllocation(
    retiringVariants: readonly Pick<StockAllocationVariant, "stock" | "trackInventory" | "fulfillmentKind">[],
    creatingVariants: readonly Pick<StockAllocationVariant, "stock" | "trackInventory" | "fulfillmentKind">[],
): void {
    if (retiringVariants.length === 0 || creatingVariants.length === 0) return;
    const retiringStock = retiringVariants.reduce((total, variant) => total + allocatableUnits(variant), 0);
    if (retiringStock === 0) return;
    const creatingStock = creatingVariants.reduce((total, variant) => total + allocatableUnits(variant), 0);
    if (creatingStock !== retiringStock) {
        throw new ValidationError(
            `Allocate exactly ${retiringStock} on-hand units from the replaced combinations. Currently allocated: ${creatingStock}.`,
        );
    }
}

/** The options and SKUs of one matrix save, without the revision it saves against. */
export type ProductOptionMatrixBody = z.infer<typeof productOptionMatrixBodySchema>;

export type ProductOptionMatrixPlan = {
    /** The matrix's writes, for one guarded product aggregate batch. */
    statements: BatchItem<"sqlite">[];
    /** SKUs whose stock this save changes or revives (low-stock alerts are reconciled after the batch). */
    changedStockVariantIds: string[];
    /** Each submitted row's SKU id after the save (a draft row's new id). */
    variantIds: Map<string, string>;
};

/**
 * Checks a matrix save against the product as stored and returns its writes
 * without writing anything. Every refusal (a taken SKU, stock that must be
 * allocated, a row that no longer exists) happens here, so a caller can put
 * these statements in the same batch as the rest of one Save and keep the
 * Save all-or-nothing.
 */
export async function planProductOptionMatrix(
    db: Database,
    productId: string,
    input: ProductOptionMatrixBody,
    context: {
        /** The product's status after this save: an active product's variants need a price. */
        isActive: boolean;
        adminUserId?: string;
        /** Where the matrix sits in the request body (`optionMatrix.`), for the field a refusal names. */
        fieldPrefix?: string;
        /** The product's image associations after this save, when the same batch changes them. */
        attachedImages?: ReadonlyMap<string, { status: SkuImageStatus }>;
        /** Whether the product is a gift card after this save (its SKUs keep the product's warranty). */
        isGiftCard: boolean;
        /**
         * A row that brings a retired SKU back and names no warranty keeps
         * that SKU's (the app API's restore and add: "the same row"). The
         * editor's draft rows leave it off: a restored combination starts at
         * the product's warranty unless the row names one.
         */
        restoredRowsKeepWarranty?: boolean;
    },
): Promise<ProductOptionMatrixPlan> {
    const { adminUserId, fieldPrefix = "" } = context;
    const currency = await readStoreCurrency(db);
    const unpriced = unsellablePriceIndex(context.isActive, input.variants.map((variant) => variant.price));
    if (unpriced >= 0) {
        throw new ValidationError("Enter a price above 0 for every variant of an active product.", {
            field: `${fieldPrefix}variants.${unpriced}.price`,
        });
    }
    await assertSkusFree(
        db,
        input.variants.map((variant, index) => ({ sku: variant.sku, field: `${fieldPrefix}variants.${index}.sku` })),
        productId,
    );

    const [existingDefinitions, existingValues, allProductVariants, productImageRows] = await Promise.all([
        db.select().from(productOptionDefinitions).where(eq(productOptionDefinitions.productId, productId)),
        db.select({
            id: productOptionValues.id,
            optionDefinitionId: productOptionValues.optionDefinitionId,
            value: productOptionValues.value,
            position: productOptionValues.position,
            deletedAt: productOptionValues.deletedAt,
            swatchColor: productOptionValues.swatchColor,
            swatchMediaId: productOptionValues.swatchMediaId,
        }).from(productOptionValues)
            .innerJoin(
                productOptionDefinitions,
                eq(productOptionDefinitions.id, productOptionValues.optionDefinitionId),
            )
            .where(eq(productOptionDefinitions.productId, productId)),
        db.select(getTableColumns(productVariants)).from(productVariants).where(eq(productVariants.productId, productId)),
        db.select({ id: productMedia.id, status: media.status })
            .from(productMedia)
            .innerJoin(media, eq(media.id, productMedia.mediaId))
            .where(and(eq(productMedia.productId, productId), eq(media.kind, "image"))),
    ]);

    const existingVariants = allProductVariants.filter((variant) => variant.deletedAt === null);
    const retiredVariants = allProductVariants.filter((variant) =>
        variant.deletedAt !== null && !variant.isDefault
    );
    const retiredSelections = await loadVariantSelectedOptions(
        db,
        retiredVariants.map((variant) => variant.id),
    );
    const definitionById = new Map(existingDefinitions.map((definition) => [definition.id, definition]));
    const valueById = new Map(existingValues.map((value) => [value.id, value]));
    const activeVariantById = new Map(existingVariants.map((variant) => [variant.id, variant]));
    const attachedSkuImages: ReadonlyMap<string, { status: SkuImageStatus }> = context.attachedImages
        ?? new Map(productImageRows.map((image) => [image.id, { status: image.status }]));
    const definitionIdMap = new Map<string, string>();
    const valueIdMap = new Map<string, string>();

    for (const option of input.options) {
        if (!isDraftId(option.id) && !definitionById.has(option.id)) {
            throw new ValidationError("A product option changed or no longer exists. Reload and try again.");
        }
        definitionIdMap.set(option.id, definitionById.has(option.id) ? option.id : `popt_${nanoid()}`);
        for (const value of option.values) {
            const existing = valueById.get(value.id);
            if (!isDraftId(value.id) && !existing) {
                throw new ValidationError("An option value changed or no longer exists. Reload and try again.");
            }
            if (existing && existing.optionDefinitionId !== option.id) {
                throw new ValidationError("An option value belongs to a different option.");
            }
            // A value removed earlier and typed again revives its old identity, so the
            // variants retired with it (and their stock) come back instead of colliding.
            const revived = existing ? null : existingValues.find((candidate) =>
                candidate.deletedAt !== null
                && candidate.optionDefinitionId === option.id
                && normalizeOptionIdentity(candidate.value) === normalizeOptionIdentity(value.value)
                && ![...valueIdMap.values()].includes(candidate.id));
            valueIdMap.set(value.id, existing ? value.id : revived?.id ?? `pval_${nanoid()}`);
        }
    }

    // Each value's swatch after this save: the input's, else the stored one.
    // A swatch image newly named must be a ready image in Files; a stored one
    // stays as it is (even trashed), so an unrelated edit never fails on it.
    // A removed value brought back keeps its stored swatch, its image only
    // while that is still ready (Files did not count it while it was removed).
    const swatchByValueId = new Map<string, { color: string | null; mediaId: string | null }>();
    const newSwatchMedia = new Map<string, string>();
    const revivedSwatchMedia = new Set<string>();
    input.options.forEach((option, optionIndex) => option.values.forEach((value, valueIndex) => {
        const valueId = valueIdMap.get(value.id)!;
        const stored = valueById.get(valueId) ?? existingValues.find((candidate) => candidate.id === valueId);
        const swatch = value.swatch === undefined
            ? (stored ? { color: stored.swatchColor, mediaId: stored.swatchMediaId } : { color: null, mediaId: null })
            : { color: value.swatch?.color ?? null, mediaId: value.swatch?.mediaId ?? null };
        swatchByValueId.set(valueId, swatch);
        if (value.swatch === undefined && stored?.deletedAt != null && swatch.mediaId) revivedSwatchMedia.add(swatch.mediaId);
        if (swatch.mediaId && swatch.mediaId !== stored?.swatchMediaId && !newSwatchMedia.has(swatch.mediaId)) {
            newSwatchMedia.set(swatch.mediaId, `${fieldPrefix}options.${optionIndex}.values.${valueIndex}.swatch.mediaId`);
        }
    }));
    if (revivedSwatchMedia.size > 0) {
        const ready = await readySwatchImageIds(db, [...revivedSwatchMedia]);
        for (const [valueId, swatch] of swatchByValueId) {
            const stored = valueById.get(valueId);
            if (stored?.deletedAt == null || !swatch.mediaId || ready.has(swatch.mediaId) || swatch.mediaId !== stored.swatchMediaId) continue;
            swatchByValueId.set(valueId, { color: swatch.color, mediaId: null });
        }
    }
    await assertReadySwatchImages(db, newSwatchMedia);

    const persistedOptions = input.options.map((option) => ({
        id: definitionIdMap.get(option.id)!,
        values: option.values.map((value) => ({ id: valueIdMap.get(value.id)! })),
    }));
    const retiredCandidates = buildRetiredCombinationCandidates(
        persistedOptions,
        retiredVariants,
        retiredSelections,
    );
    const restoredVariantById = new Map<string, (typeof retiredVariants)[number]>();

    const normalizedVariants = input.variants.map((variant) => {
        if (!isDraftId(variant.id) && !activeVariantById.has(variant.id)) {
            throw new ValidationError("A SKU changed or no longer exists. Reload and try again.");
        }
        const orderedInputValueIds = orderSelectedOptionValueIds(
            input.options,
            variant.selectedOptionValueIds,
        );
        const selectedOptionValueIds = orderedInputValueIds.map((id) => {
            const mapped = valueIdMap.get(id);
            if (!mapped) throw new ValidationError("A selected option value is not in this matrix.");
            return mapped;
        });
        const optionCombinationKey = selectedOptionValueIds.join("|");
        const activeVariant = activeVariantById.get(variant.id);
        const retiredVariant = activeVariant || !isDraftId(variant.id)
            ? null
            : resolveRetiredCombinationCandidate(retiredCandidates, optionCombinationKey);
        assertVariantImageOwnership(
            variant.imageId,
            attachedSkuImages,
            activeVariant?.imageId ?? retiredVariant?.imageId ?? null,
        );
        if (retiredVariant) {
            if (retiredVariant.reservedStock > 0 || retiredVariant.preorderStock > 0) {
                throw new ConflictError(
                    "Release reserved or preorder stock before restoring this combination.",
                );
            }
            restoredVariantById.set(retiredVariant.id, retiredVariant);
        }
        const restoredFacts = retiredVariant
            ? mergeRetiredVariantRestoreFacts(variant, retiredVariant)
            : null;
        const persistedVariantId = activeVariant?.id ?? restoredFacts?.id ?? `var_${nanoid()}`;
        // A saved row's quantity is a compare-and-set against the stockVersion
        // the editor read; omitting it keeps whatever sales left on hand.
        if (activeVariant && variant.stock !== undefined) {
            if (variant.expectedStockVersion === undefined) {
                throw new ValidationError("Send expectedStockVersion with stock for a saved SKU.");
            }
            if (variant.expectedStockVersion !== activeVariant.stockVersion) {
                throw new ConflictError(STOCK_CHANGED_MESSAGE);
            }
        }
        const barcode = activeVariant
            ? normalizeVariantBarcode(variant.barcode, variant.barcodeType)
            : retiredVariant
                ? normalizeVariantBarcode(restoredFacts!.barcode, restoredFacts!.barcodeType)
                : resolveNewVariantBarcode(persistedVariantId, variant.barcode, variant.barcodeType);
        return {
            ...variant,
            id: persistedVariantId,
            selectedOptionValueIds,
            optionCombinationKey,
            // A draft row cannot authoritatively replace historical physical
            // stock. Restore first, then edit the persisted SKU if needed.
            stock: restoredFacts?.stock ?? variant.stock ?? activeVariant?.stock ?? 0,
            trackInventory: restoredFacts?.trackInventory ?? variant.trackInventory,
            ...barcode,
        };
    });

    const variantById = new Map([
        ...activeVariantById,
        ...restoredVariantById,
    ]);
    // A restored combination's SKU is new to the merchant, like a new row:
    // only a live saved SKU has a warranty to keep.
    const plannedWarranties = await planMatrixSkuWarranties(db, normalizedVariants.map((variant, index) => ({
        input: context.restoredRowsKeepWarranty && variant.warrantyMode === undefined && restoredVariantById.has(variant.id)
            ? restoredVariantById.get(variant.id)!
            : variant,
        savedPolicyId: activeVariantById.has(variant.id) ? activeVariantById.get(variant.id)!.warrantyPolicyId : undefined,
        field: `${fieldPrefix}variants.${index}.warrantyPolicyId`,
    })), context.isGiftCard);
    const warrantyByVariantId = new Map(normalizedVariants.map((variant, index) => [variant.id, plannedWarranties[index]]));

    // A digital SKU's stock is its licence keys: new digital rows start at 0,
    // saved digital rows keep their stock, rows turning digital hold none, and
    // a digital row with a key pool keeps tracking. The guards run after the
    // row updates, so a stock change racing this save cannot slip through.
    const digitalGuards = await planDigitalSkuWrites(db, normalizedVariants.map((variant, index) => {
        const existing = variantById.get(variant.id);
        return {
            variantId: variant.id,
            sku: variant.sku,
            fieldPrefix: `variants.${index}`,
            before: existing
                ? { kind: existing.fulfillmentKind, stock: existing.stock, trackInventory: existing.trackInventory }
                : null,
            after: {
                kind: variant.fulfillmentKind ?? existing?.fulfillmentKind ?? "physical",
                stock: variant.stock,
                trackInventory: variant.trackInventory,
            },
        };
    }));

    for (const variant of normalizedVariants) {
        const existing = variantById.get(variant.id);
        if (!existing || existing.reservedStock === 0) continue;
        if (!variant.trackInventory || variant.stock < existing.reservedStock) {
            throw new ConflictError(
                "Release reserved stock before lowering a SKU below its reservations or disabling inventory tracking.",
            );
        }
    }

    // A product getting its first option hands its one SKU's barcode to a new
    // row (printed labels keep scanning); the retiring SKU lets go of it below.
    const simpleSku = existingVariants.length > 0 && existingVariants.every((variant) => variant.isDefault)
        ? existingVariants[0]!
        : undefined;
    const simpleBarcodeKey = getBarcodeIdentityKey(simpleSku?.barcode ?? null);
    const handsBarcode = simpleBarcodeKey !== null && normalizedVariants.some((variant) =>
        !variantById.has(variant.id) && getBarcodeIdentityKey(variant.barcode) === simpleBarcodeKey);
    await assertUniqueVariantBarcodes(db, normalizedVariants.map((variant) => ({
        id: variantById.has(variant.id) ? variant.id : undefined,
        barcode: variant.barcode,
        barcodeType: variant.barcodeType,
    })), handsBarcode ? new Set([simpleSku!.id]) : undefined);

    const finalSkuOwner = new Map(
        normalizedVariants.map((variant) => [
            identityKey(variant.sku),
            variant.id,
        ]),
    );
    const finalSkuByVariantId = new Map(
        normalizedVariants.map((variant) => [
            variant.id,
            identityKey(variant.sku),
        ]),
    );
    const skuCollisions = await db.select({ id: productVariants.id, sku: productVariants.sku })
        .from(productVariants)
        .where(sql`lower(trim(${productVariants.sku})) IN (
            SELECT value
            FROM json_each(${JSON.stringify([...finalSkuOwner.keys()])})
        )`);
    for (const row of skuCollisions) {
        const currentKey = identityKey(row.sku);
        const plannedKey = finalSkuByVariantId.get(row.id);
        if (plannedKey !== undefined && plannedKey !== currentKey) continue;
        if (finalSkuOwner.get(currentKey) !== row.id) {
            throw new ConflictError(`SKU ${row.sku} is already in use.`);
        }
    }

    const defaultSku = existingVariants.find((variant) => variant.isDefault);
    const wasSimple = existingVariants.length > 0 && existingVariants.every((variant) => variant.isDefault);
    if (!wasSimple && defaultSku && (
        defaultSku.stock > 0
        || defaultSku.reservedStock > 0
        || defaultSku.preorderStock > 0
    )) {
        throw new ConflictError("Resolve stock on the legacy default SKU before saving this option matrix.");
    }

    const submittedVariantIds = new Set(normalizedVariants.map((variant) => variant.id));
    const retiringVariants = existingVariants.filter((variant) =>
        !variant.isDefault && !submittedVariantIds.has(variant.id)
    );
    const variantsRequiringRetirement = defaultSku
        ? [...retiringVariants, defaultSku]
        : retiringVariants;
    const creatingVariants = normalizedVariants.filter((variant) => !variantById.has(variant.id));
    assertOptionMatrixReplacementStockAllocation(retiringVariants, creatingVariants);
    if (variantsRequiringRetirement.some((variant) => variant.reservedStock > 0 || variant.preorderStock > 0)) {
        throw new ConflictError("Release reserved or preorder stock before retiring combinations.");
    }
    if (variantsRequiringRetirement.length > 0) {
        const openOrder = await db.select({ variantId: orderItems.variantId })
            .from(orderItems)
            .innerJoin(orders, eq(orders.id, orderItems.orderId))
            .where(and(
                inJsonArray(orderItems.variantId, variantsRequiringRetirement.map((variant) => variant.id)),
                filterNull(orders.deletedAt),
                not(inArray(orders.status, CLOSED_ORDER_STATUSES)),
            ))
            .get();
        if (openOrder) throw new ConflictError("Finish or cancel open orders before retiring combinations.");
    }

    // Adding options zeroes the simple SKU's stock; a digital one's is its keys.
    if (wasSimple && defaultSku && isDigitalKind(defaultSku.fulfillmentKind) && defaultSku.stock !== 0) {
        throw digitalStockError(
            { field: "variants", sku: defaultSku.sku, variantId: defaultSku.id },
            DIGITAL_STOCK_CANT_SPLIT_MESSAGE,
        );
    }
    assertOptionMatrixStockAllocation(existingVariants, normalizedVariants);
    if (wasSimple && defaultSku && defaultSku.stock > 0) {
        await assertSimpleConversionStockAtDefaultLocation(db, defaultSku.id);
    }

    const statements: BatchItem<"sqlite">[] = [];
    const submittedDefinitionIds = new Set<string>();
    const submittedValueIds = new Set<string>();

    // Temporarily release normalized identities so valid SKU/barcode swaps do
    // not hit SQLite's immediate unique indexes midway through the D1 batch.
    for (const variant of normalizedVariants) {
        const existing = variantById.get(variant.id);
        if (!existing) continue;
        const skuChanged = identityKey(existing.sku)
            !== identityKey(variant.sku);
        const barcodeChanged = getBarcodeIdentityKey(existing.barcode)
            !== getBarcodeIdentityKey(variant.barcode);
        if (!skuChanged && !barcodeChanged) continue;
        statements.push(db.update(productVariants)
            .set({
                ...(skuChanged ? { sku: `matrix_staging_${nanoid()}` } : {}),
                ...(barcodeChanged ? { barcode: null, barcodeType: null } : {}),
                updatedAt: sql`unixepoch()`,
            })
            .where(and(
                eq(productVariants.id, variant.id),
                eq(productVariants.productId, productId),
                existing.deletedAt === null
                    ? isNull(productVariants.deletedAt)
                    : not(isNull(productVariants.deletedAt)),
            )));
    }

    if (handsBarcode) {
        statements.push(db.update(productVariants)
            .set({ barcode: null, barcodeType: null, updatedAt: sql`unixepoch()` })
            .where(and(eq(productVariants.id, simpleSku!.id), eq(productVariants.isDefault, true))));
    }

    // Release partial unique indexes before reordering. Definition positions
    // are CHECK-constrained to 0..4, so out-of-range staging is not valid.
    for (const definition of existingDefinitions.filter((item) => item.deletedAt === null)) {
        statements.push(db.update(productOptionDefinitions)
            .set({ deletedAt: sql`unixepoch()`, updatedAt: sql`unixepoch()` })
            .where(eq(productOptionDefinitions.id, definition.id)));
    }
    for (const value of existingValues.filter((item) => item.deletedAt === null)) {
        statements.push(db.update(productOptionValues)
            .set({ deletedAt: sql`unixepoch()`, updatedAt: sql`unixepoch()` })
            .where(eq(productOptionValues.id, value.id)));
    }

    // A swatch image newly named is not one Files is deleting by the time the batch writes it.
    if (newSwatchMedia.size > 0) statements.push(swatchImagesGuard(db, [...newSwatchMedia.keys()]));

    input.options.forEach((option, optionPosition) => {
        const optionId = definitionIdMap.get(option.id)!;
        submittedDefinitionIds.add(optionId);
        const definitionValues = {
            productId,
            name: option.name,
            normalizedName: normalizeOptionIdentity(option.name),
            position: optionPosition,
            standardMapping: option.standardMapping,
            updatedAt: sql`unixepoch()`,
            deletedAt: null,
        };
        if (definitionById.has(optionId)) {
            statements.push(db.update(productOptionDefinitions)
                .set(definitionValues)
                .where(eq(productOptionDefinitions.id, optionId)));
        } else {
            statements.push(db.insert(productOptionDefinitions).values({
                id: optionId,
                ...definitionValues,
                createdAt: sql`unixepoch()`,
            }));
        }
        option.values.forEach((value, valuePosition) => {
            const valueId = valueIdMap.get(value.id)!;
            submittedValueIds.add(valueId);
            const swatch = swatchByValueId.get(valueId) ?? { color: null, mediaId: null };
            const valueFields = {
                optionDefinitionId: optionId,
                value: value.value,
                normalizedValue: normalizeOptionIdentity(value.value),
                position: valuePosition,
                swatchColor: swatch.color,
                swatchMediaId: swatch.mediaId,
                updatedAt: sql`unixepoch()`,
                deletedAt: null,
            };
            if (valueById.has(valueId)) {
                statements.push(db.update(productOptionValues)
                    .set(valueFields)
                    .where(eq(productOptionValues.id, valueId)));
            } else {
                statements.push(db.insert(productOptionValues).values({
                    id: valueId,
                    ...valueFields,
                    createdAt: sql`unixepoch()`,
                }));
            }
        });
    });

    for (const definition of existingDefinitions) {
        if (definition.deletedAt === null && !submittedDefinitionIds.has(definition.id)) {
            statements.push(db.update(productOptionDefinitions)
                .set({ deletedAt: sql`unixepoch()`, updatedAt: sql`unixepoch()` })
                .where(eq(productOptionDefinitions.id, definition.id)));
        }
    }
    // A removed value keeps its swatch, so bringing it back (a SKU moved back,
    // a retired SKU restored) restores it; Files does not count it meanwhile.
    for (const value of existingValues) {
        if (value.deletedAt === null && !submittedValueIds.has(value.id)) {
            statements.push(db.update(productOptionValues)
                .set({ deletedAt: sql`unixepoch()`, updatedAt: sql`unixepoch()` })
                .where(eq(productOptionValues.id, value.id)));
        }
    }

    const assignmentRows: Array<{ variantId: string; optionDefinitionId: string; optionValueId: string }> = [];
    const changedStockVariantIds: string[] = [];

    // Stock can change independently of product metadata. Guard every edited
    // stock row inside the same D1 batch so a stale matrix never overwrites a
    // checkout, return, scanner, or inventory adjustment.
    for (const variant of normalizedVariants) {
        const existing = variantById.get(variant.id);
        if (!existing || variant.stock === existing.stock) continue;
        statements.push(buildBatchGuard(db, sql`EXISTS (
                SELECT 1 FROM ${productVariants}
                WHERE ${productVariants.id} = ${variant.id}
                  AND ${productVariants.productId} = ${productId}
                  AND ${productVariants.stockVersion} = ${existing.stockVersion}
                  AND ${productVariants.reservedStock} <= ${variant.stock}
                  AND ${productVariants.deletedAt} IS NULL
            )`, "option_matrix_stock_conflict"));
    }
    for (const restored of restoredVariantById.values()) {
        statements.push(buildBatchGuard(db, sql`EXISTS (
                SELECT 1 FROM ${productVariants}
                WHERE ${productVariants.id} = ${restored.id}
                  AND ${productVariants.productId} = ${productId}
                  AND ${productVariants.version} = ${restored.version}
                  AND ${productVariants.stockVersion} = ${restored.stockVersion}
                  AND ${productVariants.reservedStock} = 0
                  AND ${productVariants.preorderStock} = 0
                  AND ${productVariants.deletedAt} IS NOT NULL
            )`, "option_matrix_restore_conflict"));
    }
    if (retiringVariants.length > 0) {
        const retiringIds = JSON.stringify(retiringVariants.map((variant) => variant.id));
        statements.push(buildBatchGuard(db, sql`(
                SELECT count(*) FROM ${productVariants}
                WHERE ${productVariants.id} IN (
                    SELECT CAST(value AS TEXT) FROM json_each(${retiringIds})
                )
                  AND ${productVariants.productId} = ${productId}
                  AND ${productVariants.isDefault} = 0
                  AND ${productVariants.reservedStock} = 0
                  AND ${productVariants.preorderStock} = 0
                  AND +${productVariants.deletedAt} IS NULL
            ) = ${retiringVariants.length} AND NOT EXISTS (
                SELECT 1 FROM ${orderItems}
                INNER JOIN ${orders}
                  ON ${sql.raw('"orders"."id"')} = ${sql.raw('"order_items"."order_id"')}
                WHERE ${sql.raw('"order_items"."variant_id"')} IN (
                    SELECT CAST(value AS TEXT) FROM json_each(${retiringIds})
                )
                  AND ${sql.raw('"orders"."deleted_at"')} IS NULL
                  AND ${not(inArray(orders.status, CLOSED_ORDER_STATUSES))}
            )`, "option_matrix_retire_conflict"));
    }
    if (defaultSku) {
        statements.push(buildBatchGuard(db, sql`EXISTS (
                SELECT 1 FROM ${productVariants}
                WHERE ${productVariants.id} = ${defaultSku.id}
                  AND ${productVariants.productId} = ${productId}
                  AND ${productVariants.version} = ${defaultSku.version}
                  AND ${productVariants.stockVersion} = ${defaultSku.stockVersion}
                  AND ${productVariants.reservedStock} = 0
                  AND ${productVariants.preorderStock} = 0
                  AND ${productVariants.deletedAt} IS NULL
            )`, "option_matrix_default_retire_conflict"));
    }
    for (const variant of normalizedVariants) {
        const existing = variantById.get(variant.id);
        const selectedByInputId = new Map(
            variant.selectedOptionValueIds.map((valueId) => [valueId, valueId]),
        );
        const selectedDefinitions = input.options.map((option) => {
            const optionDefinitionId = definitionIdMap.get(option.id)!;
            const optionValueId = option.values
                .map((value) => valueIdMap.get(value.id)!)
                .find((valueId) => selectedByInputId.has(valueId));
            if (!optionValueId) throw new ValidationError(`Select one ${option.name} value.`);
            return { optionDefinitionId, optionValueId };
        });
        assignmentRows.push(...selectedDefinitions.map((assignment) => ({ variantId: variant.id, ...assignment })));

        const fields = {
            optionCombinationKey: variant.optionCombinationKey,
            imageId: variant.imageId,
            weight: variant.weight,
            sku: variant.sku,
            priceMinor: toStoreMinor(variant.price, currency),
            trackInventory: variant.trackInventory,
            barcode: variant.barcode,
            barcodeType: variant.barcodeType,
            discountType: variant.discountType,
            discountBps: variant.discountType === "percentage" ? percentToBps(variant.discountPercentage) : 0,
            discountAmountMinor: variant.discountType === "flat" ? toStoreMinor(variant.discountAmount ?? 0, currency) : 0,
            // Omitted keeps a saved row's kind and warranty (planMatrixSkuWarranties).
            ...(variant.fulfillmentKind !== undefined ? { fulfillmentKind: variant.fulfillmentKind } : {}),
            ...warrantyByVariantId.get(variant.id),
            ...skuCustomsColumns(variant.customs),
            updatedAt: sql`unixepoch()`,
        };
        if (!existing) {
            statements.push(db.insert(productVariants).values({
                id: variant.id,
                productId,
                ...fields,
                fulfillmentKind: variant.fulfillmentKind ?? "physical",
                stock: variant.stock > 0 ? 0 : variant.stock,
                reservedStock: 0,
                preorderStock: 0,
                isDefault: false,
                version: 1,
                stockVersion: 1,
                allowPreorder: false,
                allowBackorder: false,
                backorderLimit: 0,
                createdAt: sql`unixepoch()`,
                deletedAt: null,
            }));
            if (variant.stock > 0) {
                statements.push(buildStockMovementClaim(db, {
                    movementId: crypto.randomUUID(), variantId: variant.id, pool: "regular", quantity: variant.stock,
                    before: { stock: 0, reservedStock: 0, preorderStock: 0, stockVersion: 1 },
                    after: { stock: variant.stock, reservedStock: 0, preorderStock: 0, stockVersion: 2 },
                    notes: "Stocktake: Initial option matrix stock", adminUserId,
                }));
                statements.push(db.update(productVariants)
                    .set({ stock: variant.stock, stockVersion: 2, updatedAt: sql`unixepoch()` })
                    .where(and(eq(productVariants.id, variant.id), eq(productVariants.stockVersion, 1))));
                changedStockVariantIds.push(variant.id);
            }
        } else {
            if (existing.isDefault) throw new ValidationError("The protected default SKU cannot become a combination row.");
            if (variant.stock !== existing.stock) {
                statements.push(buildStockMovementClaim(db, {
                    movementId: crypto.randomUUID(), variantId: variant.id, pool: "regular", quantity: variant.stock - existing.stock,
                    before: { stock: existing.stock, reservedStock: existing.reservedStock, preorderStock: existing.preorderStock, stockVersion: existing.stockVersion },
                    after: { stock: variant.stock, reservedStock: existing.reservedStock, preorderStock: existing.preorderStock, stockVersion: existing.stockVersion + 1 },
                    notes: "Stocktake: Option matrix edit", adminUserId,
                }));
                changedStockVariantIds.push(variant.id);
            }
            statements.push(db.update(productVariants).set({
                ...fields,
                deletedAt: null,
                version: sql`${productVariants.version} + 1`,
                // Unchanged stock is never rewritten: the row may have sold since it was read.
                ...(variant.stock !== existing.stock
                    ? { stock: variant.stock, stockVersion: sql`${productVariants.stockVersion} + 1` }
                    : {}),
            }).where(and(
                eq(productVariants.id, variant.id),
                eq(productVariants.version, existing.version),
                ...(variant.stock !== existing.stock || existing.deletedAt !== null
                    ? [eq(productVariants.stockVersion, existing.stockVersion)]
                    : []),
                ...(variant.trackInventory === false
                    ? [eq(productVariants.reservedStock, 0)]
                    : []),
                ...(variant.stock !== existing.stock
                    ? [sql`${productVariants.reservedStock} <= ${variant.stock}`]
                    : []),
                existing.deletedAt === null
                    ? isNull(productVariants.deletedAt)
                    : not(isNull(productVariants.deletedAt)),
            )));
            statements.push(db.delete(productVariantOptionValues)
                .where(eq(productVariantOptionValues.variantId, variant.id)));
            if (existing.deletedAt !== null) changedStockVariantIds.push(variant.id);
        }
    }

    for (const rows of chunkForD1(assignmentRows, 25)) {
        statements.push(db.insert(productVariantOptionValues).values(rows));
    }
    for (const variant of retiringVariants) {
        statements.push(db.update(productVariants)
            .set({ deletedAt: sql`unixepoch()`, version: sql`${productVariants.version} + 1`, updatedAt: sql`unixepoch()` })
            .where(and(eq(productVariants.id, variant.id), isNull(productVariants.deletedAt))));
    }
    if (wasSimple && defaultSku && defaultSku.stock > 0) {
        statements.push(buildStockMovementClaim(db, {
            movementId: crypto.randomUUID(), variantId: defaultSku.id, pool: "regular", quantity: -defaultSku.stock,
            before: { stock: defaultSku.stock, reservedStock: defaultSku.reservedStock, preorderStock: defaultSku.preorderStock, stockVersion: defaultSku.stockVersion },
            after: { stock: 0, reservedStock: defaultSku.reservedStock, preorderStock: defaultSku.preorderStock, stockVersion: defaultSku.stockVersion + 1 },
            notes: "Stocktake: Allocated default SKU stock to option matrix", adminUserId,
        }));
        statements.push(db.update(productVariants)
            .set({ stock: 0, stockVersion: sql`${productVariants.stockVersion} + 1`, updatedAt: sql`unixepoch()` })
            .where(and(eq(productVariants.id, defaultSku.id), eq(productVariants.stockVersion, defaultSku.stockVersion))));
    }
    if (defaultSku) {
        statements.push(db.update(productVariants)
            .set({
                deletedAt: sql`unixepoch()`,
                version: sql`${productVariants.version} + 1`,
                updatedAt: sql`unixepoch()`,
            })
            .where(and(
                eq(productVariants.id, defaultSku.id),
                eq(productVariants.version, defaultSku.version),
                isNull(productVariants.deletedAt),
            )));
    }
    statements.push(...digitalGuards);

    return {
        statements,
        changedStockVariantIds,
        variantIds: new Map(input.variants.map((variant, index) => [variant.id, normalizedVariants[index]!.id])),
    };
}

const OPTION_MATRIX_CHANGED_MESSAGE = "This product changed while you were editing. Reload the latest matrix and try again.";

/**
 * The refusal one of the matrix batch's own guards raised (stock or SKU rows
 * changed after the plan read them), or null when the error is not theirs.
 */
export function optionMatrixBatchConflict(error: unknown): ConflictError | null {
    if (isBatchGuardError(error, "option_matrix_stock_conflict")) {
        return new ConflictError(STOCK_CHANGED_MESSAGE);
    }
    if (isBatchGuardError(error, "option_matrix_swatch_media_conflict")) {
        return new ConflictError(OPTION_SWATCH_IMAGE_MESSAGE);
    }
    if (
        isBatchGuardError(error, "option_matrix_restore_conflict")
        || isBatchGuardError(error, "option_matrix_retire_conflict")
        || isBatchGuardError(error, "option_matrix_default_retire_conflict")
    ) {
        return new ConflictError(OPTION_MATRIX_CHANGED_MESSAGE);
    }
    return null;
}

export async function saveProductOptionMatrix(
    db: Database,
    productId: string,
    rawInput: unknown,
    adminUserId?: string,
): Promise<{ aggregateRevision: number }> {
    const { expectedAggregateRevision, ...input } = parseProductOptionMatrix(rawInput);
    const product = await db.select({ id: products.id, isActive: products.isActive, isGiftCard: products.isGiftCard })
        .from(products)
        .where(and(eq(products.id, productId), isNull(products.deletedAt)))
        .get();
    if (!product) throw new NotFoundError("Product not found");
    const plan = await planProductOptionMatrix(db, productId, input, {
        isActive: product.isActive,
        adminUserId,
        isGiftCard: product.isGiftCard === true,
    });
    const { aggregateRevision } = await commitProductOptionMatrixPlan(db, productId, expectedAggregateRevision, plan);
    return { aggregateRevision };
}

/**
 * Writes a planned matrix save in one guarded aggregate batch (the revision
 * advances once) and reconciles the low-stock alerts of the SKUs it touched.
 */
export async function commitProductOptionMatrixPlan(
    db: Database,
    productId: string,
    expectedAggregateRevision: number,
    plan: ProductOptionMatrixPlan,
): Promise<{ aggregateRevision: number }> {
    let result;
    try {
        result = await executeProductAggregateMutationBatch(
            db,
            productId,
            expectedAggregateRevision,
            [
                ...plan.statements,
                // The rows carry every price: a product discount would reprice the variants without their own.
                db.update(products)
                    .set({ discountType: "percentage", discountBps: 0, discountAmountMinor: 0 })
                    .where(and(eq(products.id, productId), sql`(${products.discountBps} <> 0 OR ${products.discountAmountMinor} <> 0)`)),
            ],
        );
    } catch (error) {
        const conflict = optionMatrixBatchConflict(error);
        if (conflict) throw conflict;
        if (isProductAggregateRevisionConflict(error) || isDatabaseError(error, CONSTRAINT_KINDS)) {
            throw new ConflictError(OPTION_MATRIX_CHANGED_MESSAGE);
        }
        throw error;
    }
    await reconcileVariantLowStockAlerts(db, plan.changedStockVariantIds);
    return { aggregateRevision: result.aggregateRevision };
}
