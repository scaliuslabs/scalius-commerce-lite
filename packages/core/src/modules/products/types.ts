// src/modules/products/products.types.ts
// Zod schemas and TypeScript interfaces shared across product modules.
import { skuCustomsInputSchema, type SkuCustoms, type SkuCustomsColumns } from "@scalius/shared/sku-customs";
import type { CatalogChannelId } from "@scalius/shared/sales-channels";
import { z } from "zod";
import type { BuyerPriceRange } from "./buyer-projection";
import type { Product, ProductVariant } from "@scalius/database/schema";
import type {
    ProductOptionDefinitionRecord,
    ProductOptionStandardMapping,
    SelectedProductOption,
} from "./option-model";
import type { ProductCondition } from "@scalius/shared/product-condition";
import type { StorefrontSearchSort } from "@scalius/shared/listing-sorts";
import type { ProductMediaProjection } from "./media";
import type { BuyerAvailabilityBand } from "@scalius/shared/buyer-availability";
import {
    MAX_SKU_STOCK,
    MAX_SKU_WEIGHT_GRAMS,
} from "@scalius/shared/product-options";
import { editableFulfillmentKindSchema } from "./customization-schema";
import { addSkuWarrantyIssues, skuWarrantyInputShape } from "./sku-warranty";
import type { CustomizationView } from "./customization";
import { formatUnit } from "@scalius/shared/locale-words";
import { MAX_MAJOR_AMOUNT } from "@scalius/shared/money";
import { majorMoney } from "@scalius/shared/money-field";

// ─────────────────────────────────────────
// Variant Validation Schemas
// ─────────────────────────────────────────

export { MAX_SKU_STOCK, MAX_SKU_WEIGHT_GRAMS };

/**
 * A catalog price or amount in major units. The schema states the bound of any
 * currency (`MAX_MAJOR_AMOUNT`); the store currency's exact one
 * (`MAX_MINOR_AMOUNT` minor units) applies when it is converted (`toStoreMinor`).
 */
export const catalogMoneySchema = majorMoney(z
    .number()
    .min(0, "Enter 0 or more.")
    .max(MAX_MAJOR_AMOUNT, `Enter ${MAX_MAJOR_AMOUNT} or less.`));

/** An on-hand quantity. */
export const skuStockSchema = z.number()
    .int("Enter a whole number.")
    .min(0, "Enter 0 or more.")
    .max(MAX_SKU_STOCK, `Enter ${MAX_SKU_STOCK} or less.`);

/** A SKU weight in grams. */
export const skuWeightSchema = z.number()
    .min(0, "Enter 0 or more.")
    .max(MAX_SKU_WEIGHT_GRAMS, `Enter ${formatUnit(MAX_SKU_WEIGHT_GRAMS, "gram", "en")} or less.`)
    .describe("Weight in grams.");

const variantPriceSchema = catalogMoneySchema;

export const expectedProductAggregateRevisionSchema = z
    .number()
    .int("Product revision must be a whole number")
    .min(1, "Product revision must be at least 1");

const variantMutationSchema = z.object({
    selectedOptionValueIds: z.array(z.string().trim().min(1)).max(5),
    imageId: z.string().trim().min(10).max(80)
        .regex(/^pmed_[A-Za-z0-9_-]+$/u)
        .nullable(),
    weight: skuWeightSchema.nullable(),
    sku: z.string().min(3, "SKU must be at least 3 characters").max(100),
    price: variantPriceSchema,
    stock: skuStockSchema,
    trackInventory: z.boolean().optional(),
    barcode: z.string().max(50).optional().nullable(),
    barcodeType: z.enum(["ean13", "upc", "isbn", "gtin", "code128", "custom"]).optional().nullable(),
    discountType: z.enum(["percentage", "flat"]).optional(),
    discountPercentage: z.number().min(0).max(100).nullable().optional(),
    discountAmount: catalogMoneySchema.nullable().optional(),
    /** Omit to keep (a new SKU is physical). */
    fulfillmentKind: editableFulfillmentKindSchema.optional(),
    ...skuWarrantyInputShape,
    /** Omit to keep its customs facts; null clears them. */
    customs: skuCustomsInputSchema.nullable().optional(),
});

export const createVariantSchema = variantMutationSchema.extend({
    expectedAggregateRevision: expectedProductAggregateRevisionSchema,
}).superRefine((value, context) => addSkuWarrantyIssues(value, context));

/** Shown whenever a quantity edit was based on stock that has since changed. */
export const STOCK_CHANGED_MESSAGE = "Stock changed since you opened this product. Reload to see the latest.";

/**
 * A quantity edit is a compare-and-set: the caller names the stockVersion it
 * read, so a sale or adjustment in between fails the save instead of being
 * overwritten. Omit both to keep the current quantity.
 */
export const expectedStockVersionSchema = z.number().int().min(0)
    .describe("The SKU stockVersion the new quantity was based on. Required with stock.");

export const updateVariantSchema = variantMutationSchema.extend({
    stock: variantMutationSchema.shape.stock.optional()
        .describe("New on-hand quantity. Omit to keep the current quantity."),
    expectedStockVersion: expectedStockVersionSchema.optional(),
    expectedAggregateRevision: expectedProductAggregateRevisionSchema,
}).refine((value) => value.stock === undefined || value.expectedStockVersion !== undefined, {
    message: "Send expectedStockVersion with stock.",
    path: ["expectedStockVersion"],
}).superRefine((value, context) => addSkuWarrantyIssues(value, context));

// ─────────────────────────────────────────
// Types
// ─────────────────────────────────────────

/** Stored catalog money columns replaced by the decimal HTTP fields. */
export type CatalogMoneyView<T> = Omit<T, "priceMinor" | "discountBps" | "discountAmountMinor"> & {
    price: number;
    discountPercentage: number;
    discountAmount: number;
};

export interface ProductWithDetails extends Omit<CatalogMoneyView<Product>, "customizationSchema"> {
    /** Buyer inputs in the decimal HTTP contract; null when none (or unreadable). */
    customizationSchema: CustomizationView | null;
    /** The stored schema does not validate: a readiness issue, checkout refuses the product. */
    customizationSchemaInvalid: boolean;
    category: { name: string };
    /** The brand's name, for the editor's brand picker; null without a brand. */
    brandName: string | null;
    variants: Array<Omit<CatalogMoneyView<ProductVariant>, keyof SkuCustomsColumns> & { customs: SkuCustoms | null;  selectedOptions: SelectedProductOption[] }>;
    options: ProductOptionDefinitionRecord[];
    media: ProductMediaProjection[];
    additionalInfo: Array<{ id: string; title: string; content: string; sortOrder: number }>;
    attributes: Array<{ attributeId: string; value: string }>;
    /** The sales channels the product is published to, sorted (MARKETS-DESIGN D6). */
    salesChannelIds: string[];
}

export interface ProductListItem {
    id: string;
    name: string;
    slug: string;
    price: number;
    /** What buyers pay (the storefront's range); null when the product has no live SKU. */
    priceRange: BuyerPriceRange | null;
    description: string | null;
    isActive: boolean;
    discountPercentage: number;
    discountType: string;
    discountAmount: number;
    /** Its shipping profile ships free (the profile's mirror). */
    freeDelivery: boolean;
    /** Null: the default profile. */
    shippingProfileId: string | null;
    aggregateRevision: number;
    createdAt: Date;
    updatedAt: Date;
    category: {
        name: string;
    };
    variantCount: number;
    onHand: number | null;
    available: number | null;
    hasVariantDiscount: boolean;
    hasStockHistory: boolean;
    mediaCount: number;
    primaryImage: string | null;
    sku?: string;
    /** The sales channels the product is published to, sorted (MARKETS-DESIGN D6). */
    salesChannelIds: string[];
}

/**
 * What a search app answered for a buyer's words: the products of the search,
 * best first, each once. The store's own work (public, price, filters,
 * facets, counts) runs over them.
 */
export interface SearchRanking {
    /** What the later pages of the search send back (`rankingId`) to read this very list. */
    readonly id: string;
    readonly productIds: readonly string[];
    /** More products match than these, so a count over them is "300+". */
    readonly hasMore: boolean;
    /** The app searched for these words instead (a typo). */
    readonly correctedQuery: string | null;
}

export interface StorefrontProductFilterInput {
    category?: string;
    search?: string;
    /** The store's search app ranked these words: `search` is then its products, in its order, instead of built-in search. */
    ranking?: SearchRanking | null;
    /** While a search app is on: the id of who answered this search, for the listing to hand out (`pageInfo.rankingId`). */
    rankedBy?: string;
    /** The language of the page that searches, when it is not the store's own: a category's name in it finds its products. */
    searchLocale?: string;
    page?: number;
    limit?: number;
    /**
     * Continue after the last card of the previous page (`pageInfo.endCursor`):
     * newest, price-asc, price-desc and popular only, never with `page` beyond 1.
     */
    cursor?: string;
    /**
     * Omitted: a `cursor`'s own order, "relevance" for a search where the
     * listing ranks by it, a collection's own order (picked products), else
     * the store's default listing order (`storefrontListingSort`).
     * `rating`: the Bayesian review rank (`product_review_stats.rating_rank_milli`), unreviewed products last.
     * `popular`: units sold in 30 days (`product_sales_stats`) from MIN_POPULAR_UNITS, then newest.
     */
    sort?: StorefrontSearchSort;
    /**
     * "N★ & up": only products whose published-review average is at least N
     * (`rating_avg_centi >= N * 100`). Whole stars 1-4; anything else is ignored.
     */
    minRating?: number;
    minPrice?: number;
    maxPrice?: number;
    freeDelivery?: "true" | "false";
    hasDiscount?: "true" | "false";
    /** "true": only products a buyer can buy now (the stored availability band). */
    inStock?: "true";
    ids?: string;
    /**
     * Resolved facet filters (catalog/facets.ts `resolvePublicAttributeFilters`):
     * typed attributes by slug, product option axes as `option.<axis>`
     * (e.g. `option.size`) and the brand entity as `brand`.
     */
    attributeFilters?: CatalogFacetFilter[];
}

/** One listing facet filter, as the catalogue projections store it. */
export interface CatalogFacetFilter {
    kind: "attribute" | "option" | "brand";
    /** The attribute id, `option.<axis>`, or `brand`. */
    id: string;
    name: string;
    /** The query key: attribute slug, `option.<axis>` or `brand`. */
    slug: string;
    /** The normalised URL values, echoed as the applied filter. */
    values: string[];
    /** Buyer-facing text of each value (same order), for a selection nothing in scope carries. */
    labels?: string[];
    /** What `product_facet_values.value_key` (attributes, options) or `product_buyer_state.brand_id` holds. */
    keys: string[];
    /** Number attributes: the `<slug>.min` / `<slug>.max` bounds (inclusive). */
    range?: { min: number | null; max: number | null };
}

export type StorefrontFeedProductFilterInput = Pick<
    StorefrontProductFilterInput,
    "category" | "search" | "ranking" | "page" | "limit" | "sort" | "minPrice" | "maxPrice" | "ids"
> & {
    cursor?: string;
    /**
     * The catalogue channel the read serves (sales channels, 0122): the Google
     * feed (default), the Meta feed or AI agents (UCP). A row needs the
     * product published to it and to the online store (its page).
     */
    channel?: CatalogChannelId;
    /** A feed file's range (`@scalius/shared/catalog-feed-files`): products at or after this position... */
    fileFrom?: { second: number; id: string | null };
    /** ...and before this one. */
    fileBefore?: { second: number; id: string | null };
};

export interface StorefrontFeedPagination {
    limit: number;
    cursor?: string;
    hasNextPage: boolean;
}

export interface StorefrontFeedProductPage {
    products: StorefrontFeedProduct[];
    pagination: StorefrontFeedPagination;
}

export interface StorefrontFeedProductAttribute {
    name: string;
    slug: string;
    value: string;
}

export interface StorefrontFeedProductVariant {
    id: string;
    productId: string;
    optionCombinationKey?: string | null;
    imageId: string | null;
    imageMediaId: string | null;
    imageUrl: string | null;
    selectedOptions: SelectedProductOption[];
    weight: number | null;
    sku: string;
    price: number;
    stock: number;
    reservedStock: number;
    lowStockThreshold: number | null;
    availabilityBand: BuyerAvailabilityBand;
    isDefault: boolean;
    trackInventory: boolean;
    barcode: string | null;
    barcodeType: string | null;
    discountType: string | null;
    discountPercentage: number | null;
    discountAmount: number | null;
    deletedAt: string | null;
}

export interface StorefrontFeedProduct {
    id: string;
    name: string;
    slug: string;
    canonicalPath: string | null;
    options: Array<{
        id: string;
        name: string;
        position: number;
        standardMapping: ProductOptionStandardMapping;
    }>;
    description: string | null;
    price: number;
    discountType: string | null;
    discountPercentage: number | null;
    discountAmount: number | null;
    discountedPrice: number;
    freeDelivery: boolean;
    /** The shipping profile (null: the default): the feed prices its delivery with it. */
    shippingProfileId: string | null;
    categoryId: string | null;
    /** A buyer input is required: agent carts (variant + quantity only) can't buy it. */
    requiresCustomization: boolean;
    productCondition: ProductCondition | null;
    hasVariants: boolean;
    availableForSale: boolean;
    imageUrl: string | null;
    imageMediaId: string | null;
    imageAlt: string | null;
    category: { id: string; name: string; slug: string } | null;
    /** The product's published brand record; null omits `<g:brand>` (never a placeholder). */
    brand: { id: string; name: string; slug: string } | null;
    attributes: StorefrontFeedProductAttribute[];
    /** The published-review average and count; null without one or while the store's reviews are off. */
    rating: { average: number; count: number } | null;
    variants: StorefrontFeedProductVariant[];
    updatedAt: string | null;
}
