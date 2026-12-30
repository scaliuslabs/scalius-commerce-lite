// The buyer product page read.
import {
  catalogDiscountedPrice,
  effectiveLowStockThresholdSql,
  loadProductMediaProjections,
  loadProductOptions,
  loadProductPageBlockMedia,
  loadVariantSelectedOptions,
  normalizeDefaultSkuOptions,
  parseStoredEmiSettings,
  presentCatalogPrice,
  presentProductBundleTier,
  type CatalogPriceMinor,
  type ProductBundleRow,
  productBundleTiersByProduct,
  productEmiOffer,
  type ProductMediaProjection,
  type ProductMediaProjectionRow,
  type ProductPageBlockMedia,
  type ProductPageContentBlockRow,
  channelOnHandSql,
  publicProductBaseConditions,
  readStoredCustomization,
  resolveProductImageRepresentation,
  resolveProductPageContentBlocks,
  resolveSkuImageRepresentation,
  selectActiveProductBundleRows,
  selectProductPageContentBlockRows,
  storeEmiSettingsSql,
  type SkuWarrantyMode,
  buyerStockColumns,
} from "../products";
import {
    products,
    categories,
    productVariants,
    productAttributeValues,
    productAttributes,
    attributeGroups,
    productBuyerState,
    brands,
    productReviewStats,
    warrantyPolicies,
} from "@scalius/database/schema";
import { and, asc, sql, eq, isNull } from "drizzle-orm";
import { unixToDate } from "@scalius/shared/utils";
import { readWarrantyDuration } from "@scalius/shared/warranty";
import { fromMinor } from "@scalius/shared/money";
import type { QuantityPrice } from "@scalius/shared/market-pricing";
import { cashPayable } from "@scalius/shared/fulfilment";
import { isCustomFieldMoney } from "@scalius/shared/custom-fields";
import { listProductBuyGetOffers } from "../promotions";
import { maskPublicBuyerAvailability } from "@scalius/shared/buyer-availability";
import type { Database } from "@scalius/database/client";
import { storeCurrencyCodeSql, storeDecimalPlacesFromCode } from "../settings";
import { storeCurrencyFromSql, storePriceIncrementSql } from "../markets";
import {
    marketDecimalPlaces,
    marketListPricesSql,
    marketPriceContextOf,
    isNeutralMarketPricing,
    marketShopAmountMinor,
    marketShopAmounts,
    priceProductSkus,
    type MarketPriceContext,
    type MarketPricing,
} from "../price-lists";
import { publicCategoryConditions } from "../categories";
import { publicBrandJoinCondition } from "../brands";
import { productPageReviews, reviewStatsSelection } from "./product-reviews";
import {
    DEFAULT_RECOMMENDATION_LIMIT,
    getStorefrontProductRecommendations,
    type ProductRecommendations,
} from "./recommendations";
import { cardFieldsThemeSql, cardReadsOfTheme } from "./card-fields";
import { declareProductGallery, deps, withLookupScope } from "./declare-deps";
import {
    pageSkuBuyerMinor,
    productPageHasKitsSql,
    resolveProductPageKits,
    selectProductPageKitMediaRows,
    selectProductPageKitRows,
    type ProductPageKitRow,
    type StorefrontKit,
} from "./kit-offers";
import {
    applyTranslation,
    foldedProductChains,
    foldedTranslationChain,
    localizedSlugSql,
    localizedSlugsSql,
    parseLocalizedSlugs,
    productTranslationRowsSql,
    translationRowsSql,
    translationScopeOf,
    PRODUCT_PAGE_FIELDS,
    type TranslationScope,
} from "../translations";
import type { TranslationRow } from "@scalius/shared/translations";
import {
  groupStorefrontCustomFields,
  presentStorefrontCustomFields,
  selectStorefrontCustomFieldRows,
  selectStorefrontVariantCustomFieldRows,
  type StorefrontCustomFieldRow,
} from "../custom-fields";
import { categoryProductLayoutsSql, readCategoryProductLayouts } from "./category-layouts";
import { shownAddress } from "../media-references";

// ─────────────────────────────────────────
// Private helpers
// ─────────────────────────────────────────

function extractFeatures(description: string | null): string[] {
    if (!description) return [];
    const features: string[] = [];
    const lines = description.split("\n");
    for (const line of lines) {
        if (line.trim().match(/^[-*•]|^\d+\./) && line.trim().length > 2) {
            features.push(line.trim().replace(/^[-*•]|^\d+\./, "").trim());
        }
    }
    return features;
}

/**
 * Returns full storefront product details (variants, images, attributes, related products)
 * for a single product identified by slug.
 */
export async function getStorefrontProductBySlug(db: Database, slug: string, pricing: MarketPricing | null = null) {
    // A presence page in its language (MARKETS-DESIGN D9): the product, its
    // options, values and SKUs, its category and brand, folded into this
    // first statement; nothing at the root but the localized handles.
    const translation = translationScopeOf(pricing);
    // "Found" is decided in this statement (active, published, a resolvable SKU): a miss
    // depends on every table it reads (withLookupScope), never only on the products table.
    const productRow = await withLookupScope(() => db
        .select({
            id: products.id,
            name: products.name,
            description: products.description,
            priceMinor: products.priceMinor,
            categoryId: products.categoryId,
            productBrandId: products.brandId,
            slug: products.slug,
            metaTitle: products.metaTitle,
            metaDescription: products.metaDescription,
            canonicalPath: products.canonicalPath,
            productCondition: products.productCondition,
            noIndex: products.noIndex,
            // Its handle in every language (hreflang alternates), at the root too.
            localizedSlugs: localizedSlugsSql("product", products.id),
            ...(translation ? {
                trRows: productTranslationRowsSql(translation, products.id),
                trSlug: localizedSlugSql(translation, "product", products.id),
                categoryTrRows: translationRowsSql(translation, "category", categories.id, Object.values(CATEGORY_PAGE_FIELDS)),
                categoryTrSlug: localizedSlugSql(translation, "category", categories.id),
                brandTrRows: translationRowsSql(translation, "brand", brands.id, ["name"]),
                brandTrSlug: localizedSlugSql(translation, "brand", brands.id),
            } : {}),
            discountType: products.discountType,
            discountBps: products.discountBps,
            discountAmountMinor: products.discountAmountMinor,
            freeDelivery: products.freeDelivery,
            shippingProfileId: products.shippingProfileId,
            isActive: products.isActive,
            isGiftCard: products.isGiftCard,
            customizationSchema: products.customizationSchema,
            layout: products.layout,
            categoryLayouts: categoryProductLayoutsSql(products.categoryId),
            emiEligible: products.emiEligible,
            // The lowest buyer price (the "from" price) for the EMI line.
            buyerFromMinor: productBuyerState.fromMinor,
            storeEmiSettings: storeEmiSettingsSql(),
            // Whether the related products' cards show facts: only then are they read.
            cardTheme: cardFieldsThemeSql(),
            storeCurrencyCode: storeCurrencyCodeSql(),
            storePriceIncrementMinor: storePriceIncrementSql(),
            // Kits or placed offers on this page: only then does the content wave read them.
            hasKits: productPageHasKitsSql(sql`${products.id}`),
            deletedAt: sql<number | null>`CAST(${products.deletedAt} AS INTEGER)`,
            createdAt: sql<number>`CAST(${products.createdAt} AS INTEGER)`,
            category: {
                id: categories.id,
                name: categories.name,
                slug: categories.slug,
                description: categories.description,
                imageUrl: shownAddress(categories.imageUrl),
                metaTitle: categories.metaTitle,
                metaDescription: categories.metaDescription,
                canonicalPath: categories.canonicalPath,
                noIndex: categories.noIndex,
                excludeFromSitemap: categories.excludeFromSitemap,
            },
            // Review stats come with the row (a PK join on the projection).
            ...reviewStatsSelection(),
            // The product's live warranty policy (Wave B §5): what its inheriting SKUs sell with.
            warranty: {
                id: warrantyPolicies.id,
                name: warrantyPolicies.name,
                provider: warrantyPolicies.provider,
                durationValue: warrantyPolicies.durationValue,
                durationUnit: warrantyPolicies.durationUnit,
                lifetime: warrantyPolicies.lifetime,
                replacementDays: warrantyPolicies.replacementDays,
                terms: warrantyPolicies.terms,
            },
            // The published brand record only (never a "Brand" attribute).
            brand: {
                id: brands.id,
                name: brands.name,
                slug: brands.slug,
                canonicalPath: brands.canonicalPath,
            },
        })
        .from(products)
        .leftJoin(categories, and(
            eq(products.categoryId, categories.id),
            ...publicCategoryConditions(),
        ))
        .leftJoin(brands, publicBrandJoinCondition(products.brandId))
        // Only a public projection row prices the EMI line: its cache rules
        // advance p:<id> for public rows (cache-deps product_buyer_state).
        .leftJoin(productBuyerState, and(eq(productBuyerState.productId, products.id), eq(productBuyerState.isPublic, true)))
        .leftJoin(productReviewStats, eq(productReviewStats.productId, products.id))
        // A gift card has no warranty, whatever a row saved before gift cards cleared it names.
        .leftJoin(warrantyPolicies, and(
            eq(warrantyPolicies.id, products.warrantyPolicyId),
            isNull(warrantyPolicies.archivedAt),
            sql`${products.isGiftCard} = 0`,
        ))
        .where(and(
            productBySlugCondition(slug, translation),
            ...publicProductBaseConditions(),
        ))
        .get(), { nothingFound: (row) => !row });

    if (!productRow) {
        // A localized handle can come to name one.
        deps.localizedSlugSpace("product");
        return null;
    }
    const {
        productBrandId,
        category,
        brand,
        storeCurrencyCode,
        storePriceIncrementMinor,
        hasKits,
        customizationSchema: storedCustomization,
        layout,
        categoryLayouts: categoryLayoutsText,
        emiEligible,
        buyerFromMinor,
        storeEmiSettings,
        cardTheme,
        warranty,
        reviewsEnabled,
        reviewCount,
        ratingAvgCenti,
        count1,
        count2,
        count3,
        count4,
        count5,
        localizedSlugs: localizedSlugsText,
        trRows,
        trSlug,
        categoryTrRows,
        categoryTrSlug,
        brandTrRows,
        brandTrSlug,
        ...sourceProduct
    } = productRow as typeof productRow & {
        trRows?: string | null;
        trSlug?: string | null;
        categoryTrRows?: string | null;
        categoryTrSlug?: string | null;
        brandTrRows?: string | null;
        brandTrSlug?: string | null;
    };
    // The product's own text and handle in the presence's language.
    const productChains = translation ? foldedProductChains(translation, trRows) : new Map<string, TranslationRow[]>();
    const product = translation
        ? applyTranslation(sourceProduct, productChains.get(`product:${sourceProduct.id}`) ?? [], PRODUCT_PAGE_FIELDS, trSlug ?? null)
        : sourceProduct;
    // Its handle in every language, and the source one: the page's alternates.
    const alternateSlugs = parseLocalizedSlugs(localizedSlugsText);
    deps.resourceHandles(translation !== null, "product", product.id);
    // Found by a localized handle: another product can take that handle in the page's language.
    if (sourceProduct.slug !== slug) deps.localizedSlugSpace("product");
    // The product (row, SKUs, options, attributes, content, bundles) and the
    // category and brand rows it joins, published or not.
    deps.product(product.id);
    // Without a category or brand the joined table's rows cannot change the
    // page (the product row would); only its "any row" key covers the read.
    if (product.categoryId) deps.category(product.categoryId);
    else deps.anyCategory();
    const categoryLayouts = readCategoryProductLayouts(categoryLayoutsText);
    if (productBrandId) deps.brand(productBrandId);
    else deps.anyBrand();
    if (translation) {
        deps.translation("category", category?.id);
        deps.translation("brand", brand?.id);
    }
    const translatedCategory = translation && category?.id
        ? applyTranslation(category, foldedTranslationChain(translation, categoryTrRows), CATEGORY_PAGE_FIELDS, categoryTrSlug ?? null)
        : category;
    const translatedBrand = translation && brand?.id
        ? applyTranslation(brand, foldedTranslationChain(translation, brandTrRows), { name: "name" }, brandTrSlug ?? null)
        : brand;
    const storeCurrency = storeCurrencyFromSql(storeCurrencyCode, storePriceIncrementMinor);
    // A presence of a market in its own currency (MARKETS-DESIGN step 6) shows
    // every amount in it: prices from the market rule, and shop-currency
    // amounts (surcharges, bundle prices, offer thresholds) converted at its
    // rate and rounded to its increment, as checkout charges them.
    // (The context was read beside the product row; it is awaited where amounts are presented.)
    const pageMarketPromise = marketPriceContextOf(pricing);
    const mediaMapPromise = loadProductMediaProjections(db, [product.id]);

    const variantRowsPromise = db.select({
        id: productVariants.id,
        productId: productVariants.productId,
        optionCombinationKey: productVariants.optionCombinationKey,
        imageId: productVariants.imageId,
        weight: productVariants.weight,
        sku: productVariants.sku,
        priceMinor: productVariants.priceMinor,
        // The units the online store sells (its linked locations' on-hand).
        // A kit's stock is its items' (`buyerStockColumns`), any other SKU's its own.
        ...buyerStockColumns(),
        isDefault: productVariants.isDefault,
        lowStockThreshold: effectiveLowStockThresholdSql(),
        barcode: productVariants.barcode,
        barcodeType: productVariants.barcodeType,
        discountType: productVariants.discountType,
        discountBps: productVariants.discountBps,
        discountAmountMinor: productVariants.discountAmountMinor,
        fulfillmentKind: productVariants.fulfillmentKind,
        createdAt: sql<number>`CAST(${productVariants.createdAt} AS INTEGER)`,
        deletedAt: sql<number | null>`CAST(${productVariants.deletedAt} AS INTEGER)`,
        // A presence page's market list prices ride on the SKU rows (none at the root).
        ...(pricing ? { listPrices: marketListPricesSql(sql.raw('"product_variants"."id"'), { presence: pricing.presence }) } : {}),
        // The SKU's warranty (0189): its mode, and its own live policy's current terms.
        warrantyMode: productVariants.warrantyMode,
        ownWarranty: {
            id: warrantyPolicies.id,
            name: warrantyPolicies.name,
            provider: warrantyPolicies.provider,
            durationValue: warrantyPolicies.durationValue,
            durationUnit: warrantyPolicies.durationUnit,
            lifetime: warrantyPolicies.lifetime,
            replacementDays: warrantyPolicies.replacementDays,
            terms: warrantyPolicies.terms,
        },
    }).from(productVariants)
        .leftJoin(warrantyPolicies, and(
            eq(warrantyPolicies.id, productVariants.warrantyPolicyId),
            isNull(warrantyPolicies.archivedAt),
        ))
        .where(and(eq(productVariants.productId, product.id), isNull(productVariants.deletedAt)))
        .orderBy(productVariants.createdAt, productVariants.id)
        .all();

    // Content blocks (page order), active bundle tiers and the storefront-visible
    // custom fields of the product and its SKUs: one round trip in the second
    // wave, where the legacy rich-content read used to be.
    // A page with kits or placed offers reads them in the same batch (two statements more).
    const withKits = Number(hasKits) === 1;
    const contentPromise = db.batch([
        selectProductPageContentBlockRows(db, product.id),
        selectActiveProductBundleRows(db, [product.id]),
        selectStorefrontCustomFieldRows(db, "product", product.id),
        // With placed offers, their SKUs' fields too (a chip from a flag), in the same statement.
        selectStorefrontVariantCustomFieldRows(db, product.id, { placedOffers: withKits }),
        ...(withKits ? [selectProductPageKitRows(db, product.id, pricing, translation), selectProductPageKitMediaRows(db, product.id)] : []),
    ] as never).then((results) => {
        const [blockRows, bundleRows, productFieldRows, variantFieldRows, kitRows, kitMediaRows] = results as unknown as [
            ProductPageContentBlockRow[],
            ProductBundleRow[],
            StorefrontCustomFieldRow[],
            StorefrontCustomFieldRow[],
            ProductPageKitRow[] | undefined,
            ProductMediaProjectionRow[] | undefined,
        ];
        return {
            blocks: resolveProductPageContentBlocks(blockRows),
            bundles: productBundleTiersByProduct(bundleRows).get(product.id) ?? [],
            customFields: presentStorefrontCustomFields(productFieldRows),
            variantCustomFields: groupStorefrontCustomFields(variantFieldRows),
            kitRows: kitRows ?? [],
            kitMediaRows: kitMediaRows ?? [],
        };
    });
    // Files the blocks show: a third-wave read, only when a block names one.
    const blockMediaPromise = contentPromise.then(({ blocks }) => loadProductPageBlockMedia(db, blocks.mediaIds));

    const promises: Promise<{ type: string; data: unknown }>[] = [
        mediaMapPromise.then((mediaMap) => ({
            type: "media",
            // Buyers never need the file's name in Files.
            data: (mediaMap.get(product.id) ?? []).map(({ filename: _filename, ...item }) => item),
        })),

        variantRowsPromise.then((res) => ({ type: "variants", data: res })),

        contentPromise.then((data) => ({ type: "content", data })),

        listProductBuyGetOffers(db, product.id, storeCurrency)
            .then(async (offers) => {
                const market = await pageMarketPromise;
                const places = marketDecimalPlaces(market, storeDecimalPlacesFromCode(storeCurrencyCode));
                return {
                    type: "offers",
                    data: offers.map(({ buyAmountMinor, basisPoints, ...offer }) => ({
                        ...offer,
                        // Offer products show base prices: none in another currency (MARKETS-DESIGN step 6).
                        ...(market && market.currencyCode !== market.shopCurrencyCode
                            ? { products: offer.products.map((item) => ({ ...item, price: null })) }
                            : {}),
                        buyAmount: buyAmountMinor === null ? null : fromMinor(marketShopAmountMinor(market, buyAmountMinor, "fee"), places),
                        percentOff: basisPoints / 100,
                    })),
                };
            }),

        // The specification table: grouped rows in the merchant's order (one
        // statement; the group join adds no round trip).
        db.select({
            name: productAttributes.name,
            value: productAttributeValues.value,
            slug: productAttributes.slug,
            group: attributeGroups.name,
            unit: productAttributes.unit,
            keySpec: productAttributes.keySpec,
            // A number attribute's number, so the page writes it in its own digits.
            number: sql<number | null>`CASE WHEN ${productAttributes.valueType} = 'number' THEN ${productAttributeValues.valueNumber} END`,
        }).from(productAttributeValues)
            .innerJoin(productAttributes, and(
                eq(productAttributeValues.attributeId, productAttributes.id),
                isNull(productAttributes.deletedAt),
            ))
            .leftJoin(attributeGroups, and(
                eq(attributeGroups.id, productAttributes.groupId),
                isNull(attributeGroups.deletedAt),
            ))
            .where(eq(productAttributeValues.productId, product.id))
            .orderBy(
                sql`${attributeGroups.id} IS NULL`,
                asc(attributeGroups.sortOrder),
                asc(attributeGroups.name),
                asc(productAttributes.sortOrder),
                asc(productAttributes.name),
            )
            .then((res: Array<{ name: string; value: string; slug: string; group: string | null; unit: string | null; keySpec: boolean; number: number | null }>) => ({
                type: "attributes",
                data: res.map((row) => ({ ...row, keySpec: Boolean(row.keySpec), number: row.number === null ? null : Number(row.number) })),
            })),
    ];

    // Published reviews: one indexed read in this wave, only when the product
    // has any (the stats came with the product row).
    const reviewsPromise = productPageReviews(db, product.id, {
        reviewsEnabled, reviewCount, ratingAvgCenti, count1, count2, count3, count4, count5,
    });

    promises.push(
        getStorefrontProductRecommendations(db, {
            productIds: [product.id],
            limit: DEFAULT_RECOMMENDATION_LIMIT,
            pricing,
            card: cardReadsOfTheme(cardTheme),
        }).then((data) => ({ type: "recommendations", data })),
    );

    // Options need only the product id, so they join this wave; selected
    // options follow the SKU read while recommendations are still loading,
    // so neither adds a wave of its own.
    const optionMapPromise = loadProductOptions(db, [product.id]);
    const selectedOptionMapPromise = variantRowsPromise.then((rows) =>
        loadVariantSelectedOptions(db, rows.map((variant) => variant.id)));
    const [results, optionMap, selectedOptionMap, blockMedia, reviews] = await Promise.all([
        Promise.all(promises),
        optionMapPromise,
        selectedOptionMapPromise,
        blockMediaPromise,
        reviewsPromise,
    ]);

    const mediaItems = (results.find((r) => r.type === "media")?.data as ProductMediaProjection[]) || [];
    const variants = (results.find((r) => r.type === "variants")?.data as unknown[]) || [];
    const content = results.find((r) => r.type === "content")!.data as Awaited<typeof contentPromise>;
    // The classic page's tabs: every rich-text block in `tabs` (legacy tabs keep their ids).
    const additionalInfo = content.blocks.tabs;
    const recommendations = results.find((r) => r.type === "recommendations")!.data as ProductRecommendations;
    const attributes = (results.find((r) => r.type === "attributes")?.data as unknown[]) || [];
    const offers = (results.find((r) => r.type === "offers")?.data as unknown[]) || [];
    // Gallery and SKU images, the files content blocks show, and attribute
    // names (any definition can be renamed, trashed or restored).
    declareProductGallery(product.id, mediaItems);
    deps.mediaItems(content.blocks.mediaIds);
    // An option value's swatch image (its file's status and renditions; the value row is the product's).
    deps.mediaItems((optionMap.get(product.id) ?? []).flatMap((option) =>
        option.values.flatMap((value) => (value.swatch?.mediaId ? [value.swatch.mediaId] : []))));
    deps.anyAttribute();

    interface VariantResult { id: string; productId: string; optionCombinationKey: string | null; imageId: string | null; weight: number | null; sku: string; priceMinor: number; stock: number; reservedStock: number; isDefault: boolean; trackInventory: boolean; lowStockThreshold: number | null; barcode: string | null; barcodeType: string | null; discountType: string | null; discountBps: number; discountAmountMinor: number; fulfillmentKind: string; createdAt: number; deletedAt: number | null; listPrices?: string | null; warrantyMode: SkuWarrantyMode; ownWarranty: WarrantyRow | null; }
    // The page's market: its SKUs, "from" price and EMI line in its prices
    // (a neutral market and the root keep the rows as read).
    const pageMarket = await pageMarketPromise;
    // Surcharges and fixed bundle tiers take the market's policy as checkout does;
    // a neutral market keeps them as read.
    const priced = pageMarket !== null && !isNeutralMarketPricing(pageMarket);
    const presentSurcharge = marketShopAmounts(pageMarket, "add_on");
    const presentTierPrice = marketShopAmounts(pageMarket, "price");
    const foreign = pageMarket !== null && pageMarket.currencyCode !== pageMarket.shopCurrencyCode;
    const decimalPlaces = marketDecimalPlaces(pageMarket, storeDecimalPlacesFromCode(storeCurrencyCode));
    const pageCurrency = pageMarket ? { code: pageMarket.currencyCode, priceIncrementMinor: pageMarket.incrementMinor } : storeCurrency;
    const customization = readStoredCustomization(storedCustomization, decimalPlaces, {
        giftCard: product.isGiftCard === true,
        ...(priced ? { presentShopAmount: presentSurcharge } : {}),
    });
    const marketPage = priceProductPageInMarket(
        pageMarket,
        product,
        variants as VariantResult[],
        storeCurrency.priceIncrementMinor,
        buyerFromMinor,
    );
    const typedVariants = marketPage.variants;
    const pricedProduct = marketPage.product;
    // Kits (its own kit SKUs and theirs) and the SKUs placed under its offers, priced in the page's market.
    const pageKits = withKits
        ? resolveProductPageKits(content.kitRows, content.kitMediaRows, {
            market: pageMarket,
            storeIncrementMinor: storeCurrency.priceIncrementMinor,
            decimalPlaces,
            translation,
            ownKitPrices: new Map((variants as VariantResult[]).map((variant) => [variant.id, {
                priceMinor: pageSkuBuyerMinor({
                    ...variant,
                    productId: product.id,
                    productDiscountType: product.discountType,
                    productDiscountBps: product.discountBps,
                    productDiscountAmountMinor: product.discountAmountMinor,
                }, pageMarket, storeCurrency.priceIncrementMinor),
                lowStockThreshold: variant.lowStockThreshold,
            }])),
        })
        : { kits: new Map<string, StorefrontKit>(), placedOffers: [] };
    const productImage = resolveProductImageRepresentation(mediaItems);
    const publicMedia = mediaItems.map((item) => ({
        id: item.id,
        mediaId: item.mediaId,
        kind: item.kind,
        url: item.url,
        posterMediaId: item.posterMediaId,
        posterUrl: item.posterUrl,
        altText: item.altText,
        caption: item.caption,
        width: item.width,
        height: item.height,
        durationMs: item.durationMs,
        isPrimary: item.isPrimary,
        sortOrder: item.sortOrder,
        status: item.status,
    }));
    const hasVariants = typedVariants.some((variant) =>
        variant.isDefault !== true && Boolean(variant.optionCombinationKey?.trim()),
    );

    // Each SKU's effective warranty: its own live policy, none, or the product's.
    // The page lists each policy once (`warranties`); a SKU names one by id.
    const warranties = new Map<string, ReturnType<typeof presentWarranty>>();
    const effectiveWarrantyId = (variant: Pick<VariantResult, "warrantyMode" | "ownWarranty">): string | null => {
        if (product.isGiftCard === true) return null;
        const row = variant.warrantyMode === "none" ? null : variant.warrantyMode === "policy" ? variant.ownWarranty : warranty;
        if (!row?.id) return null;
        if (!warranties.has(row.id)) warranties.set(row.id, presentWarranty(row));
        return row.id;
    };

    const formattedVariants = typedVariants.map((variant) => {
        const { warrantyMode: _warrantyMode, ownWarranty: _ownWarranty, ...sku } = variant;
        const kit = pageKits.kits.get(variant.id) ?? null;
        // A kit's stock facts are its items' (`buyerStockColumns`): its band comes out as any SKU's.
        const v = maskPublicBuyerAvailability(normalizeDefaultSkuOptions(
            presentCatalogPrice(sku, decimalPlaces),
        ));
        const variantImage = resolveSkuImageRepresentation(mediaItems, v.imageId);
        return {
            ...v,
            imageUrl: variantImage?.url ?? null,
            imageMediaId: variantImage?.mediaId ?? null,
            selectedOptions: translateSelectedOptions(translation, productChains, selectedOptionMap.get(variant.id) ?? []),
            /** Storefront-visible custom fields of this SKU, in definition order. */
            customFields: foreign
                ? customFieldsInMarket(content.variantCustomFields.get(variant.id) ?? [], pageMarket!)
                : content.variantCustomFields.get(variant.id) ?? [],
            createdAt: unixToDate(v.createdAt)?.toISOString() || null,
            deletedAt: v.deletedAt ? unixToDate(v.deletedAt)?.toISOString() : null,
            /** This SKU's effective warranty (an id in `product.warranties`); null without one. */
            warrantyId: effectiveWarrantyId(variant),
            /** A kit's contents, its price against them and its band; null for a SKU that is not a kit. */
            kit,
            /** The unit prices from more units on, as the cart charges them; none for a kit. */
            quantityPrices: kit ? [] : presentQuantityPrices(marketPage.quantityPrices.get(variant.id) ?? [], decimalPlaces),
            // A kit sells what its items sell (its own SKU's setting is not used).
            fulfillmentKind: kit ? kit.fulfillmentKind : v.fulfillmentKind,
            /** Whether cash can pay for it: false for a key, a download, a gift card, or a kit holding one. */
            cashPayable: kit ? kit.cashPayable : cashPayable({ fulfillmentKind: v.fulfillmentKind, isGiftCard: product.isGiftCard === true }),
        };
    });
    const productPrice = presentCatalogPrice(pricedProduct, decimalPlaces);
    return {
        product: {
            ...productPrice,
            categoryId: category ? product.categoryId : null,
            hasVariants,
            imageUrl: productImage?.url ?? null,
            imageMediaId: productImage?.mediaId ?? null,
            imageAlt: productImage?.altText ?? null,
            createdAt: unixToDate(product.createdAt)?.toISOString() || null,
            deletedAt: product.deletedAt ? unixToDate(product.deletedAt)?.toISOString() : null,
            options: translateOptions(translation, productChains, optionMap.get(product.id) ?? []),
            discountType: pricedProduct.discountType || "percentage",
            freeDelivery: product.freeDelivery || false,
            shippingProfileId: product.shippingProfileId ?? null,
            features: extractFeatures(product.description),
            isGiftCard: product.isGiftCard === true,
            customization: customization.customization,
            requiresCustomization: customization.requiresCustomization,
            // A malformed schema is a product error: checkout refuses the product.
            customizationUnavailable: customization.invalid,
            discountedPrice: catalogDiscountedPrice(pricedProduct, pageCurrency.code, pageCurrency.priceIncrementMinor),
            attributes,
            additionalInfo,
            offers,
            brand: translatedBrand?.id ? translatedBrand : null,
            /**
             * The product's handle by language (`localized_slugs`) and its source
             * handle, its hreflang alternates; absent without a localized handle.
             */
            ...(Object.keys(alternateSlugs).length > 0 ? { localizedSlugs: alternateSlugs, sourceSlug: sourceProduct.slug } : {}),
            /** The layout the product names; null follows its category. */
            layout,
            /** The layouts its categories name for the products below them, the nearest first (layouts.ts decides which one draws). */
            categoryLayouts: categoryLayouts.flatMap((category) => category.layout ?? []),
            /** Blocks other than the tabs, in placement then page order. */
            contentBlocks: content.blocks.blocks,
            /** The ready files those blocks name. */
            contentBlockMedia: blockMedia satisfies ProductPageBlockMedia[],
            /** SKUs of other products shown under this page's own offers, in order (a kit, a cross-sold SKU). */
            placedOffers: pageKits.placedOffers.map((offer) => {
                // The offered SKU's storefront-visible custom fields, as `variants[]` carries its own SKUs'.
                const fields = content.variantCustomFields.get(offer.variantId) ?? [];
                return { ...offer, customFields: foreign ? customFieldsInMarket(fields, pageMarket!) : fields };
            }),
            /** Active quantity tiers, priced by checkout exactly as shown. */
            bundles: content.bundles.map((tier) => presentProductBundleTier(
                priced && tier.discountType === "fixed_price" ? { ...tier, priceMinor: presentTierPrice(tier.priceMinor) } : tier,
                decimalPlaces,
            )),
            /** Storefront-visible custom fields, in definition order (money as `{ amountMinor, currency }` in the page's currency). */
            customFields: foreign ? customFieldsInMarket(content.customFields, pageMarket!) : content.customFields,
            /** Published reviews (summary and the first page); null when the store's reviews are off. */
            reviews,
            /** Every warranty a SKU of this page has (its `warrantyId`), each once. */
            warranties: [...warranties].map(([id, view]) => ({ id, ...view })),
            // EMI plans are the shop currency's bank offers: none in another currency.
            emi: foreign ? null : productEmiOffer({
                emiEligible: emiEligible === true,
                priceMinor: marketPage.fromMinor,
                settings: parseStoredEmiSettings(storeEmiSettings),
                priceIncrementMinor: storeCurrency.priceIncrementMinor,
                decimalPlaces,
            }),
        },
        category: translatedCategory,
        media: publicMedia,
        variants: formattedVariants,
        recommendations,
    };
}

/** Quantity prices as a buyer reads them, in major units. */
export const presentQuantityPrices = (prices: readonly QuantityPrice[], decimalPlaces: number) =>
    prices.map(({ minQuantity, amountMinor }) => ({ minQuantity, price: fromMinor(amountMinor, decimalPlaces) }));

type WarrantyRow = {
    id: string | null;
    name: string | null;
    provider: string | null;
    durationValue: number | null;
    durationUnit: string | null;
    lifetime: number | null;
    replacementDays: number | null;
    terms: string | null;
};

/** A live policy's buyer-facing terms, as the product page shows them; a lifetime one is `{ value: null, unit: "lifetime" }`. */
function presentWarranty(row: WarrantyRow) {
    const duration = readWarrantyDuration({ durationValue: row.durationValue ?? 0, durationUnit: row.durationUnit ?? "", lifetime: row.lifetime ?? 0 });
    return {
        name: row.name ?? "",
        provider: row.provider,
        duration: { value: duration.durationValue, unit: duration.durationUnit },
        replacementDays: row.replacementDays,
        terms: row.terms,
    };
}

/** Money custom fields (shop-currency `{ amountMinor, currency }`) in a foreign market's currency (MARKETS-DESIGN step 6). */
function customFieldsInMarket<T extends { type: string; value: unknown }>(fields: readonly T[], market: MarketPriceContext): T[] {
    const present = (value: unknown) => isCustomFieldMoney(value) && value.currency === market.shopCurrencyCode
        ? { amountMinor: marketShopAmountMinor(market, value.amountMinor, "fee"), currency: market.currencyCode }
        : value;
    return fields.map((field) => {
        if (field.type === "money") return { ...field, value: present(field.value) };
        if (field.type === "list.money" && Array.isArray(field.value)) return { ...field, value: field.value.map(present) };
        return field;
    });
}

/** A category named on its product's page (breadcrumb, description, meta). */
const CATEGORY_PAGE_FIELDS = { name: "name", description: "description", metaTitle: "metaTitle", metaDescription: "metaDescription" } as const;

/**
 * The product a slug names: its source handle first, else a localized handle
 * (the page's language first, else any): a buyer who switched language on a
 * localized URL still reaches the product, whose canonical names its handle.
 */
export function productBySlugCondition(slug: string, translation: TranslationScope | null) {
    const preferred = translation ? sql.raw(`'${translation.locale}'`) : sql`''`;
    return sql`${products.id} = coalesce(
        (SELECT source_product.id FROM ${products} AS source_product WHERE source_product.slug = ${slug}),
        (SELECT handle.resource_id FROM localized_slugs AS handle
            WHERE handle.resource_type = 'product' AND handle.slug = ${slug}
            ORDER BY handle.locale = ${preferred} DESC, handle.locale LIMIT 1)
    )`;
}

function translateOptions<T extends { id: string; name: string; values: Array<{ id: string; value: string }> }>(
    translation: TranslationScope | null,
    chains: ReadonlyMap<string, TranslationRow[]>,
    options: readonly T[],
): T[] {
    if (!translation || chains.size === 0) return options as T[];
    return options.map((option) => ({
        ...applyTranslation(option, chains.get(`product_option:${option.id}`) ?? [], { name: "name" }),
        values: option.values.map((value) => applyTranslation(value, chains.get(`product_option_value:${value.id}`) ?? [], { value: "value" })),
    }));
}

function translateSelectedOptions<T extends { optionDefinitionId: string; optionValueId: string; name: string; value: string }>(
    translation: TranslationScope | null,
    chains: ReadonlyMap<string, TranslationRow[]>,
    selected: readonly T[],
): T[] {
    if (!translation || chains.size === 0) return selected as T[];
    return selected.map((option) => applyTranslation(
        applyTranslation(option, chains.get(`product_option:${option.optionDefinitionId}`) ?? [], { name: "name" }),
        chains.get(`product_option_value:${option.optionValueId}`) ?? [],
        { value: "value" },
    ));
}


/**
 * The product page in its market (MARKETS-DESIGN D5): each SKU's price and
 * discount become its resolved market price (`priceProductSkus`), and the
 * product's price and "from" price (the EMI line) are its card's. A neutral
 * market (and the root) returns the rows exactly as read.
 */
function priceProductPageInMarket<
    TProduct extends CatalogPriceMinor & { id: string },
    TVariant extends CatalogPriceMinor & { id: string; productId: string; isDefault: boolean; optionCombinationKey: string | null; trackInventory: boolean; stock: number; reservedStock: number; listPrices?: string | null },
>(
    market: MarketPriceContext | null,
    product: TProduct,
    variants: readonly TVariant[],
    priceIncrementMinor: number,
    buyerFromMinor: number | null,
): { product: TProduct; variants: Array<Omit<TVariant, "listPrices">>; fromMinor: number | null; quantityPrices: ReadonlyMap<string, QuantityPrice[]> } {
    const priced = priceProductSkus(market, new Map([[product.id, product]]), variants, priceIncrementMinor);
    const card = priced.productPrices.get(product.id);
    return {
        product: card ? { ...product, ...card } : product,
        variants: priced.skus,
        fromMinor: card ? card.priceMinor - Number(card.discountAmountMinor ?? 0) : buyerFromMinor ?? null,
        quantityPrices: priced.quantityPrices,
    };
}
