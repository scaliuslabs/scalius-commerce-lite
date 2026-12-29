// src/modules/products/products.validation.ts
// Zod schemas for product create/update operations.
// Imported by both admin API routes and service methods.

import { skuCustomsInputSchema } from "@scalius/shared/sku-customs";
import { unsellablePriceIndex } from "./sellable-price";
import { isSalesChannelId, SALES_CHANNEL_ID_MAX_LENGTH } from "@scalius/shared/sales-channels";
import { nanoid } from "nanoid";
import { z } from "zod";
import {
    isValidResourceCanonicalPath,
    normalizeCanonicalPathInput,
} from "@scalius/shared/seo-canonical";
import {
    PRODUCT_CONDITION_VALUES,
} from "@scalius/shared/product-condition";
import { isBrandId } from "@scalius/shared/catalog-brand";
import { ATTRIBUTE_VALUE_MAX_LENGTH } from "@scalius/shared/catalog-attributes";
import {
  addGiftCardInputIssues,
  catalogMoneySchema,
  customizationSchemaInputSchema,
  DIGITAL_STOCK_IS_KEYS_REASON,
  digitalStockInputIssues,
  editableFulfillmentKindSchema,
  expectedStockVersionSchema,
  MAX_PRODUCT_MEDIA_ASSOCIATIONS,
  productBundleTierInputListSchema,
  productContentBlockInputListSchema,
  skuStockSchema,
  skuWeightSchema,
  warrantyPolicyIdSchema,
} from "../products";
import { createProductOptionMatrixSchema, productOptionMatrixBodySchema } from "./option-matrix";
import { unitCostAmountSchema } from "../inventory";
import { layoutChoiceSchema } from "@scalius/shared/catalog-tree";
import { MAX_PRODUCT_OPTION_COMBINATIONS } from "@scalius/shared/product-options";
import { checkOutboundUrl, describeOutboundUrlIssue, OUTBOUND_URL_MAX_LENGTH } from "@scalius/shared/outbound-url";
import { LIMITS } from "@scalius/shared/capacity";

const MIB = 1024 * 1024;

const canonicalPathSchema = z
    .string()
    .nullable()
    .optional()
    .transform((value) => normalizeCanonicalPathInput(value))
    .refine((value) => value === null || isValidResourceCanonicalPath("product", value), {
        message: "Canonical path must be a product route such as /products/main-shoe.",
    });

const productConditionSchema = z.enum(PRODUCT_CONDITION_VALUES);

/** A live brand's id; null clears the product's brand. */
export const productBrandIdSchema = z
    .string()
    .trim()
    .refine(isBrandId, "Choose a brand from the list.")
    .nullable();

export const productMediaAssociationIdSchema = z.string()
    .trim()
    .min(10)
    .max(80)
    .regex(
        /^pmed_[A-Za-z0-9_-]+$/u,
        "Expected this product's own attachment id: pmed_ followed by letters, digits, _ or -. It is not the media file's id (that goes in mediaId).",
    );

const globalMediaIdSchema = z.string()
    .trim()
    .min(8)
    .max(160)
    .regex(/^[A-Za-z0-9_-]+$/u, "Media ID is invalid.")
    .describe("The media file's id: the id a media upload or URL import returns.");

const altTextSchema = z.string().trim().max(500).nullable()
    .transform((value) => value?.trim() ? value.trim() : null);

type MediaListItem = { id?: string; mediaId?: string; sourceUrl?: string; isPrimary?: boolean };

/** Unique attachments and files; at most one featured item, and exactly one once every item says. */
function productMediaListIssues(items: readonly MediaListItem[], context: z.RefinementCtx): void {
    const ids = new Set<string>();
    const files = new Set<string>();
    let primaryCount = 0;
    items.forEach((item, index) => {
        if (item.id !== undefined && ids.has(item.id)) {
            context.addIssue({ code: "custom", path: [index, "id"], message: "Each product media association ID must be unique." });
        }
        // A file is named by its media id, or by the address it is imported from (one URL is one file).
        const file = item.mediaId !== undefined ? `id:${item.mediaId}` : item.sourceUrl !== undefined ? `url:${item.sourceUrl}` : undefined;
        if (file !== undefined && files.has(file)) {
            context.addIssue({ code: "custom", path: [index, item.mediaId !== undefined ? "mediaId" : "sourceUrl"], message: "The same media asset can be attached only once." });
        }
        if (item.id !== undefined) ids.add(item.id);
        if (file !== undefined) files.add(file);
        if (item.isPrimary === true) primaryCount += 1;
    });
    const unsaid = items.some((item) => item.isPrimary === undefined);
    if (items.length > 0 && (primaryCount > 1 || (primaryCount === 0 && !unsaid))) {
        context.addIssue({
            code: "custom",
            message: "Choose exactly one featured media item.",
            path: [Math.max(0, items.findIndex((item) => item.isPrimary)), "isPrimary"],
        });
    }
}

/** Ordered product association contract; request order becomes dense sortOrder. */
export const productMediaInputSchema = z.array(z.object({
    id: productMediaAssociationIdSchema,
    mediaId: globalMediaIdSchema,
    altText: altTextSchema,
    isPrimary: z.boolean(),
})).max(
    MAX_PRODUCT_MEDIA_ASSOCIATIONS,
    `Attach at most ${MAX_PRODUCT_MEDIA_ASSOCIATIONS} media items to a product.`,
).superRefine(productMediaListIssues);

/** A new product's attachment ids and featured item: an omitted id is made; without a featured item the first is. */
function withAttachmentDefaults<Item extends { id?: string; altText?: string | null; isPrimary?: boolean }>(items: readonly Item[]) {
    const featured = items.some((item) => item.isPrimary === true)
        ? -1
        : items.findIndex((item) => item.isPrimary === undefined);
    return items.map((item, index) => ({
        ...item,
        id: item.id ?? `pmed_${nanoid()}`,
        altText: item.altText ?? null,
        isPrimary: item.isPrimary ?? index === featured,
    }));
}

const createMediaAttachmentFields = {
    id: productMediaAssociationIdSchema.optional()
        .describe("Optional pmed_ id of your choosing, for a SKU's imageId to name this attachment. Omit it and one is made."),
    altText: altTextSchema.optional(),
    isPrimary: z.boolean().optional().describe("The featured image. Omit on every item and the first is featured."),
};

/**
 * A new product's media: the files by `mediaId` (the id a media upload
 * returns). The attachment `id` (pmed_) is needed only when a SKU's imageId
 * names it; omitted, one is made. Without a featured item the first is.
 */
export const createProductMediaInputSchema = z.array(z.object({
    id: createMediaAttachmentFields.id,
    mediaId: globalMediaIdSchema,
    altText: createMediaAttachmentFields.altText,
    isPrimary: createMediaAttachmentFields.isPrimary,
})).max(
    MAX_PRODUCT_MEDIA_ASSOCIATIONS,
    `Attach at most ${MAX_PRODUCT_MEDIA_ASSOCIATIONS} media items to a product.`,
).superRefine(productMediaListIssues).transform((items) => withAttachmentDefaults(items).map((item) => ({
    id: item.id,
    mediaId: item.mediaId,
    altText: item.altText,
    isPrimary: item.isPrimary,
})));

/** A public HTTPS address the one outbound guard allows: the create imports the image from it. */
export const productMediaSourceUrlSchema = z.string().trim().max(OUTBOUND_URL_MAX_LENGTH).superRefine((value, context) => {
    const checked = checkOutboundUrl(value);
    if (!checked.ok) context.addIssue({ code: "custom", message: describeOutboundUrlIssue(checked.issue) });
}).describe(`A public HTTPS image address, instead of mediaId: the create downloads it into the media library (once per store: a URL imported before is reused) and attaches it. One create imports a few addresses (${LIMITS.productImageImports.perCreate.ceiling} at most, and files up to ${LIMITS.productImageImports.maxBytes.ceiling / MIB} MB; fewer and smaller where the store's host allows less, and the refusal names the number); import more or larger files with dashboard.media.import_url and name them by mediaId.`);

/**
 * The create request's media: each item names its file by `mediaId` or by
 * `sourceUrl` (exactly one); the route imports the `sourceUrl` ones before
 * it creates the product (`createProductSchema` holds only media ids).
 */
export const createProductMediaRequestSchema = z.array(z.object({
    id: createMediaAttachmentFields.id,
    mediaId: globalMediaIdSchema.optional(),
    sourceUrl: productMediaSourceUrlSchema.optional(),
    altText: createMediaAttachmentFields.altText,
    isPrimary: createMediaAttachmentFields.isPrimary,
})).max(
    MAX_PRODUCT_MEDIA_ASSOCIATIONS,
    `Attach at most ${MAX_PRODUCT_MEDIA_ASSOCIATIONS} media items to a product.`,
).superRefine((items, context) => {
    items.forEach((item, index) => {
        if ((item.mediaId === undefined) === (item.sourceUrl === undefined)) {
            context.addIssue({
                code: "custom",
                path: [index, item.mediaId === undefined ? "mediaId" : "sourceUrl"],
                message: "Name each image by exactly one of mediaId (a file in the media library) or sourceUrl (a public HTTPS address to import).",
            });
        }
    });
    productMediaListIssues(items, context);
}).transform((items) => withAttachmentDefaults(items));

/** Shared attribute schema used in create and update */
const productAttributeSchema = z.array(
    z.object({
        attributeId: z.string().trim().min(1).max(100),
        value: z.string().trim().min(1).max(ATTRIBUTE_VALUE_MAX_LENGTH),
    }),
)
    .max(90, "Assign at most 90 attributes to a product")
    .superRefine((assignments, context) => {
        const seenAttributeIds = new Set<string>();
        assignments.forEach((assignment, index) => {
            const key = assignment.attributeId.toLowerCase();
            if (seenAttributeIds.has(key)) {
                context.addIssue({
                    code: "custom",
                    path: [index, "attributeId"],
                    message: "Each attribute can be assigned only once",
                });
            }
            seenAttributeIds.add(key);
        });
    })
    .optional();

/** Sales channel ids (`sc_online_store`, an app's `<plugin id>:<id>`), each once. */
export const productSalesChannelIdsSchema = z.array(
    z.string().max(SALES_CHANNEL_ID_MAX_LENGTH).refine(isSalesChannelId, "Use a sales channel id."),
).max(50).refine((ids) => new Set(ids).size === ids.length, "Name each sales channel once.");

/** Shared additional info schema used in create and update */
const productAdditionalInfoSchema = z.array(
    z.object({
        id: z.string(),
        title: z.string(),
        content: z.string(),
        sortOrder: z.number(),
    }),
).optional();

/** A product title is 1 to 255 characters, as Shopify's: "TV" is a title, and long Bangladesh listing titles fit. */
export const PRODUCT_NAME_MAX_LENGTH = 255;

/** Base product fields shared between create and update */
const productBaseSchema = z.object({
    name: z.string().trim().min(1).max(PRODUCT_NAME_MAX_LENGTH),
    /** Any length, empty included: the editor imposes no minimum. */
    description: z.string().nullable(),
    price: catalogMoneySchema,
    categoryId: z.string().min(1).nullable(),
    /** Omit to keep the product's brand; null removes it. */
    brandId: productBrandIdSchema.optional()
        .describe("A live brand id (brd_…). Omit to keep the current brand; null removes it."),
    isActive: z.boolean(),
    discountType: z.enum(["percentage", "flat"]).optional(),
    discountPercentage: z.number().min(0).max(100).nullish(),
    discountAmount: catalogMoneySchema.nullish(),
    /** The product's shipping profile; null: the default profile. Omit to keep it. */
    shippingProfileId: z.string().trim().min(1).max(128).nullable().optional()
        .describe("A shipping profile id (shp_…); null is the default profile. Omit to keep the current one."),
    /** Deprecated: use `shippingProfileId`. True puts the product in the free-delivery profile. */
    freeDelivery: z.boolean().optional(),
    metaTitle: z.string().nullable(),
    metaDescription: z.string().nullable().refine(
        (value) => !value?.includes("<!--variant_images:"),
        "Legacy variant-image metadata is not allowed. Assign images directly to SKUs.",
    ),
    canonicalPath: canonicalPathSchema,
    /** An edit that omits either keeps it; a create starts with both off. */
    noIndex: z.boolean().optional(),
    excludeFromSitemap: z.boolean().optional(),
    productCondition: productConditionSchema.nullable(),
    slug: z
        .string()
        .min(3)
        .max(100)
        .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    media: productMediaInputSchema,
    attributes: productAttributeSchema,
    additionalInfo: productAdditionalInfoSchema,
    /** Buyer inputs (engraving, gift wrap, a fit choice). Omit to keep; null to remove all. */
    customizationSchema: customizationSchemaInputSchema.nullable().optional(),
    /** Sets every live SKU's fulfilment kind at once (the Shipping card's select). Omit to keep. */
    fulfillmentKind: editableFulfillmentKindSchema.optional(),
    /** Gift-card product: every SKU is a digital, untracked, undiscounted denomination. Omit to keep (a new product is not). */
    isGiftCard: z.boolean().optional()
        .describe("Gift-card product: every SKU is a fixed denomination, delivered digitally, untracked and never discounted. Omit to keep."),
    /** A live warranty policy (wrp_…); null removes it. Omit to keep. */
    warrantyPolicyId: warrantyPolicyIdSchema.nullable().optional()
        .describe("A live warranty policy id (wrp_…). Omit to keep the current warranty; null removes it."),
});

function requireCanonicalProductHandle(
    value: { slug?: string; canonicalPath?: string | null },
    context: z.RefinementCtx,
): void {
    if (value.canonicalPath !== null && (value.slug === undefined || value.canonicalPath !== `/products/${value.slug}`)) {
        context.addIssue({
            code: "custom",
            path: ["canonicalPath"],
            message: "Canonical path must use this product's current slug until URL aliases are supported.",
        });
    }
}

/** An active product's price (`unsellablePriceIndex`), and a fixed discount can't exceed the price. */
function requireSellableInput(
    value: { isActive: boolean; price: number; discountType?: "percentage" | "flat"; discountAmount?: number | null },
    context: z.RefinementCtx,
): void {
    if (unsellablePriceIndex(value.isActive, [value.price]) >= 0) {
        context.addIssue({ code: "custom", path: ["price"], message: "Enter a price above 0 to make this product active." });
    }
    if (value.discountType === "flat" && (value.discountAmount ?? 0) > value.price) {
        context.addIssue({ code: "custom", path: ["discountAmount"], message: "A discount can't be more than the price." });
    }
}

/** Inventory facts for the hidden SKU of a product created without options. */
const defaultSkuInputSchema = z.object({
    sku: z.string().trim().min(3).max(100).optional()
        .describe("Omit to generate a readable SKU from the product title."),
    trackInventory: z.boolean(),
    stock: skuStockSchema.describe("Initial on-hand quantity; must be 0 when inventory is not tracked."),
    barcode: z.string().trim().max(50).nullable().optional()
        .describe("Scanned or printed barcode. Omit or null to generate an internal Code 128 barcode."),
    barcodeType: z.enum(["ean13", "upc", "isbn", "gtin", "code128", "custom"]).nullable().optional(),
    weight: skuWeightSchema.nullable().optional(),
    customs: skuCustomsInputSchema.nullable().optional(),
    fulfillmentKind: editableFulfillmentKindSchema.optional(),
    cost: unitCostAmountSchema.nullable().optional()
        .describe("Cost per item in major units of the store currency. Omit or null for none."),
}).refine((value) => value.trackInventory || value.stock === 0, {
    message: "Turn on quantity tracking before setting a quantity.",
    path: ["stock"],
});

/** Manual collections a new product joins, at most this many per create. */
export const PRODUCT_CREATE_COLLECTIONS_MAX = 20;

export const productCollectionIdsSchema = z.array(z.string().trim().min(1).max(180))
    .max(PRODUCT_CREATE_COLLECTIONS_MAX)
    .refine((ids) => new Set(ids).size === ids.length, "Name each collection once.");

/** A create body with the given media list: `createProductSchema` (media ids) or `createProductRequestSchema` (ids or URLs). */
function createProductBody<Media extends z.ZodType>(media: Media) {
    return productBaseSchema
    .extend({
        noIndex: z.boolean().optional().default(false),
        excludeFromSitemap: z.boolean().optional().default(false),
        slug: productBaseSchema.shape.slug.optional()
            .describe("Omit to derive the web address from the name; a taken one gets a -2, -3… suffix."),
        productCondition: productConditionSchema,
        media,
        optionMatrix: createProductOptionMatrixSchema.optional(),
        defaultSku: defaultSkuInputSchema.optional()
            .describe("Inventory for a product without options. Omit for an untracked SKU. Not allowed with optionMatrix."),
        salesChannelIds: productSalesChannelIdsSchema.optional()
            .describe("The sales channels to publish the new product to. Omit to publish it to every channel."),
        collectionIds: productCollectionIdsSchema.optional()
            .describe("Manual collections (their ids) to add the new product to, in the same write: a missing, trashed or rule-based collection refuses the whole create. A collection a discount targets makes this a money change."),
    })
    .superRefine(requireCanonicalProductHandle)
    .superRefine(requireSellableInput)
    .superRefine((value, context) => {
        const index = unsellablePriceIndex(value.isActive, value.optionMatrix?.variants.map((variant) => variant.price) ?? []);
        if (index >= 0) {
            context.addIssue({
                code: "custom",
                path: ["optionMatrix", "variants", index, "price"],
                message: "Enter a price above 0 for every variant of an active product.",
            });
        }
    })
    .superRefine(addGiftCardInputIssues)
    // A digital SKU's stock is its licence keys: it is created without a quantity.
    .superRefine((value, context) => {
        for (const issue of digitalStockInputIssues(value)) {
            context.addIssue({ code: "custom", path: issue.path, message: issue.message, params: { reason: DIGITAL_STOCK_IS_KEYS_REASON } });
        }
    })
    .refine((value) => !(value.optionMatrix && value.defaultSku), {
        message: "Send either optionMatrix or defaultSku, not both.",
        path: ["defaultSku"],
    });
}

/** Schema for creating a new product (POST /api/products): its media are files of the media library. */
export const createProductSchema = createProductBody(createProductMediaInputSchema.default([]));

/** The create route's body: media items may name a public image address (`sourceUrl`) instead of a media id. */
export const createProductRequestSchema = createProductBody(createProductMediaRequestSchema.default([]));

/** Edits to the hidden SKU of a product without options, saved with the product. */
const defaultSkuUpdateSchema = z.object({
    sku: z.string().trim().min(3).max(100),
    trackInventory: z.boolean(),
    stock: skuStockSchema.optional()
        .describe("New on-hand quantity. Omit to keep the current quantity."),
    expectedStockVersion: expectedStockVersionSchema.optional(),
    barcode: z.string().trim().max(50).nullable(),
    barcodeType: z.enum(["ean13", "upc", "isbn", "gtin", "code128", "custom"]).nullable(),
    weight: skuWeightSchema.nullable(),
    customs: skuCustomsInputSchema.nullable().optional(),
}).refine((value) => value.stock === undefined || value.expectedStockVersion !== undefined, {
    message: "Send expectedStockVersion with stock.",
    path: ["expectedStockVersion"],
});

/** A SKU's new cost per item, with the cost the editor showed (a receipt that moved it since refuses the save). */
const skuCostChangeSchema = z.object({
    /** A saved SKU's id, or a new row's id in this save's optionMatrix. */
    variantId: z.string().trim().min(1).max(100),
    cost: unitCostAmountSchema.nullable(),
    expectedCost: unitCostAmountSchema.nullable(),
});

/** Schema for updating an existing product (PUT /api/products/[id]) */
export const updateProductSchema = productBaseSchema
    .extend({
        id: z.string(),
        expectedAggregateRevision: z.number().int().min(1),
        /**
         * When the URL handle changes: the old product address leads to the
         * new one (a URL redirect written with the change). On unless false.
         */
        redirectOldUrl: z.boolean().optional(),
        acknowledgedSkuImageRemovalIds: z.array(productMediaAssociationIdSchema)
            .max(MAX_PRODUCT_MEDIA_ASSOCIATIONS)
            .refine((ids) => new Set(ids).size === ids.length, {
                message: "Each acknowledged product media association must be unique.",
            })
            .optional(),
        optionMatrix: productOptionMatrixBodySchema.optional()
            .describe("The complete option matrix, saved in the same write as the product. Omit to keep the options and SKUs."),
        defaultSku: defaultSkuUpdateSchema.optional()
            .describe("Edits to the hidden SKU of a product without options, saved in the same write. Not allowed with optionMatrix."),
        layout: layoutChoiceSchema.optional()
            .describe("The layout its page uses: an id from dashboard.theme.layouts_list, \"default\" for the theme's own, or null to follow its category. Omit to keep."),
        emiEligible: z.boolean().optional()
            .describe("Shows the store's EMI line on the product page. Omit to keep."),
        contentBlocks: productContentBlockInputListSchema.optional()
            .describe("Every editable content block, in page order within each placement, as dashboard.products.update_section takes them. Omit to keep."),
        bundles: productBundleTierInputListSchema.optional()
            .describe("Every quantity-bundle tier in display order; an empty list removes them. Omit to keep."),
        skuCosts: z.array(skuCostChangeSchema).max(MAX_PRODUCT_OPTION_COMBINATIONS).optional()
            .describe("Changed costs per item. A new optionMatrix row is named by its draft id. Each names the cost it replaces; omit to keep."),
    })
    .superRefine(requireCanonicalProductHandle)
    .superRefine(requireSellableInput)
    .superRefine(addGiftCardInputIssues)
    .refine((value) => !(value.optionMatrix && value.defaultSku), {
        message: "Send either optionMatrix or defaultSku, not both.",
        path: ["defaultSku"],
    });

export type CreateProductInput = z.infer<typeof createProductSchema>;
export type CreateProductRequest = z.infer<typeof createProductRequestSchema>;
export type UpdateProductInput = z.infer<typeof updateProductSchema>;
