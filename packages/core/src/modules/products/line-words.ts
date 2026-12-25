// A cart's or an order's lines as their buyer reads them. A buyer's cart check
// reads its lines in the page's language (`CartBuyerRead`):
// every line's product name and option label, and a kit line's contents
// (`kitItems` on the cart check's line: each item's name and option values,
// its units per kit and its picture, in the kit's order). Built from the rows
// the cart check already reads: its products (and its kits' items' products)
// carry their translations as a column when a presence asks, its SKUs their
// option values in place of their label, and a kit's components their option
// values (`kitComponentsSql` with `items`). No statement of its own; a check at
// the store's own language reads what it read before, a kit's options aside. An
// order (placed or amended) reads the same rows and keeps both names: the
// merchant's as the record, the buyer's beside them (`orderBuyerRead`).
import { sql, type SQL } from "drizzle-orm";
import { parseVariantOptionValues, variantOptionValuesSql, type KitComponentRef, type KitItem } from "./kits";
import { resolveSkuImageRepresentation, type ProductMediaProjection } from "./media";
import { variantOptionLabelSql } from "./option-model";
import { applyTranslation, foldedProductChains, productTranslationRowsSql, translationScope, type TranslationScope } from "../translations";
import type { TranslationRow } from "@scalius/shared/translations";

/** A buyer's cart check: its lines read in the presence's language, a kit line answers its items. */
export interface CartBuyerRead {
    translation: TranslationScope | null;
    /** The order's own validation: its lines keep the merchant's names, and only `words` reads as the buyer does. */
    order?: true;
}

/** What placing or amending an order reads of the buyer's language: nothing at the store's own. */
export function orderBuyerRead(presence: string | null | undefined): CartBuyerRead | undefined {
    const translation = translationScope(presence);
    return translation ? { translation, order: true } : undefined;
}

/** The product rows' column of their translations (product, SKUs, options, values), only when a presence asks. */
export function cartProductTranslationsSql(read: CartBuyerRead | undefined, productId: SQL): { translations?: SQL<string | null> } {
    return read?.translation ? { translations: productTranslationRowsSql(read.translation, productId) } : {};
}

/**
 * Each SKU's option label ("Red / L"); in a buyer's cart check its option
 * values instead, the same rows (`translateCartRows` words the label from them).
 */
export function cartVariantOptionsSql(read: CartBuyerRead | undefined, variantId: SQL): { optionLabel: SQL<string | null>; optionValues?: SQL<string | null> } {
    return read ? { optionLabel: sql<string | null>`NULL`, optionValues: variantOptionValuesSql(variantId) } : { optionLabel: variantOptionLabelSql(variantId) };
}

type Chains = Map<string, TranslationRow[]>;

function optionWords(chains: Chains | null) {
    return chains ? {
        option: (id: string, name: string) => applyTranslation({ name }, chains.get(`product_option:${id}`) ?? [], { name: "name" }).name,
        value: (id: string, text: string) => applyTranslation({ value: text }, chains.get(`product_option_value:${id}`) ?? [], { value: "value" }).value,
    } : undefined;
}

/**
 * The cart's rows in the presence's language: each product's name, and each
 * cart SKU's options and label (its values in option order, " / " between, as
 * `variantOptionLabelSql` writes it). Every line, issue and kit item of the
 * check then reads one language. An order's rows keep the merchant's names, the
 * buyer's beside them. Without a buyer's read, the rows as they are.
 */
export function translateCartRows<
    P extends { id: string; name: string; translations?: string | null },
    V extends { productId: string; optionLabel: string | null; optionValues?: string | null },
>(read: CartBuyerRead | undefined, productRows: readonly P[], variantRows: readonly V[]): { productRows: Array<P & { buyerName?: string }>; variantRows: Array<V & { options?: KitItem["options"] }>; chains: Map<string, Chains> } {
    const chains = new Map<string, Chains>();
    if (!read) return { productRows: [...productRows], variantRows: [...variantRows], chains };
    for (const row of productRows) {
        if (read.translation && row.translations) chains.set(row.id, foldedProductChains(read.translation, row.translations));
    }
    return {
        chains,
        productRows: productRows.map((row) => {
            const own = chains.get(row.id);
            if (!own) return row;
            const buyerName = applyTranslation({ name: row.name }, own.get(`product:${row.id}`) ?? [], { name: "name" }).name;
            return read.order ? { ...row, buyerName } : { ...row, name: buyerName };
        }),
        variantRows: variantRows.map((row) => {
            if (!row.optionValues) return row;
            const options = parseVariantOptionValues(row.optionValues, optionWords(chains.get(row.productId) ?? null));
            const named = read.order ? parseVariantOptionValues(row.optionValues) : options;
            return { ...row, options, optionLabel: named.map((option) => option.value).join(" / ") || null };
        }),
    };
}

/**
 * A kit's items for its buyer line, or null when one can't be named (its
 * product or SKU is not in the cart's rows: the kit is refused anyway). The
 * rows are the check's, already in the presence's language (`translateCartRows`).
 */
export function cartKitItems(
    components: readonly KitComponentRef[],
    rows: {
        products: ReadonlyMap<string, { name: string }>;
        variants: ReadonlyMap<string, { imageId: string | null }>;
        mediaByProduct: ReadonlyMap<string, ProductMediaProjection[]>;
        chains: ReadonlyMap<string, Chains>;
    },
): KitItem[] | null {
    const items: KitItem[] = [];
    for (const component of components) {
        const product = component.productId ? rows.products.get(component.productId) : undefined;
        const variant = rows.variants.get(component.variantId);
        if (!component.productId || !product || !variant) return null;
        const picture = resolveSkuImageRepresentation(rows.mediaByProduct.get(component.productId) ?? [], variant.imageId);
        items.push({
            variantId: component.variantId,
            productId: component.productId,
            productName: product.name,
            options: parseVariantOptionValues(component.facts?.options ?? null, optionWords(rows.chains.get(component.productId) as Chains | undefined ?? null)),
            quantity: component.quantity,
            imageUrl: picture?.url ?? null,
            imageMediaId: picture?.mediaId ?? null,
            imageAlt: picture?.altText ?? null,
        });
    }
    return items;
}
