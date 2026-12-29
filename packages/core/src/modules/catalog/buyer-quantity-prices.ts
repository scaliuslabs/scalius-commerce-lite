// What a signed-in buyer pays for a product's SKUs at each quantity in the
// page's market, where the price lists of his customer segments make it another
// price than the page shows. The page itself is shared between buyers and never
// holds these: this read is private and is never cached. It prices as the cart
// does (`resolveCheckoutPriceScope`): the same lists, market, moment and
// membership. An app's own price for a line (`cart.line_prices`) is known only
// to the cart.
import type { Database } from "@scalius/database/client";
import { products, productVariants } from "@scalius/database/schema";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { applicablePriceListPrices, quantityPrices } from "@scalius/shared/market-pricing";
import { discountedPriceMinor } from "@scalius/shared/money";
import { and, eq, isNull, sql } from "drizzle-orm";
import { storeCurrencyFromSql, storePriceIncrementSql } from "../markets";
import { checkoutListPricesSql, marketPricingMatrixSql, parseMarketListPrices, resolveCheckoutPriceScope } from "../price-lists";
import { isKitSql, publicProductBaseConditions } from "../products";
import { storeCurrencyCodeSql } from "../settings";
import { presentQuantityPrices } from "./product-page";

export interface BuyerQuantityPrices {
    currencyCode: string;
    /** The SKUs this buyer pays another price for than the page shows, each from one unit on; empty for most buyers. */
    variants: Array<{ variantId: string; quantityPrices: Array<{ minQuantity: number; price: number }> }>;
}

/** Null when no buyer can see the product. */
export async function readBuyerQuantityPrices(
    db: Database,
    input: { productId: string; customerId: string; presence?: string | null },
): Promise<BuyerQuantityPrices | null> {
    const [productRows, skus] = await db.batch([
        db.select({
            id: products.id,
            isGiftCard: products.isGiftCard,
            discountType: products.discountType,
            discountBps: products.discountBps,
            discountAmountMinor: products.discountAmountMinor,
            pricingMatrix: marketPricingMatrixSql(),
            currencyCode: storeCurrencyCodeSql(),
            incrementMinor: storePriceIncrementSql(),
        }).from(products).where(and(eq(products.id, input.productId), ...publicProductBaseConditions())),
        db.select({
            id: productVariants.id,
            productId: productVariants.productId,
            fulfillmentKind: productVariants.fulfillmentKind,
            priceMinor: productVariants.priceMinor,
            discountType: productVariants.discountType,
            discountBps: productVariants.discountBps,
            discountAmountMinor: productVariants.discountAmountMinor,
            listPrices: checkoutListPricesSql(),
        }).from(productVariants).where(and(
            eq(productVariants.productId, input.productId),
            isNull(productVariants.deletedAt),
            // A kit's price is capped by its items': the cart says it.
            sql`NOT ${isKitSql(sql`${productVariants.id}`)}`,
        )),
    ]);
    const product = productRows[0];
    if (!product) return null;
    const currency = storeCurrencyFromSql(product.currencyCode, product.incrementMinor);
    const scope = await resolveCheckoutPriceScope(db, {
        items: skus.map((sku) => ({ productId: product.id, variantId: sku.id })),
        productRows,
        variantRows: skus,
        currency: { code: currency.code, incrementMinor: currency.priceIncrementMinor },
        signals: { presence: input.presence, customerId: input.customerId },
    });
    const market = scope?.market;
    const answer: BuyerQuantityPrices = { currencyCode: scope?.currencyCode ?? currency.code, variants: [] };
    if (!scope || !market || scope.segmentIds.size === 0) return answer;
    const decimalPlaces = getDecimalPlaces(scope.currencyCode);
    for (const sku of skus) {
        const lists = parseMarketListPrices(sku.listPrices);
        const own = (sku.discountType === "percentage" && sku.discountBps > 0) || (sku.discountType === "flat" && sku.discountAmountMinor > 0);
        const discount = own ? sku : product;
        const pricesFor = (segmentIds: ReadonlySet<string> | "public") => quantityPrices({
            base: {
                priceMinor: sku.priceMinor,
                effectiveMinor: discountedPriceMinor(sku.priceMinor, discount.discountType, discount.discountBps, discount.discountAmountMinor, currency.priceIncrementMinor),
            },
            fx: market.fx,
            incrementMinor: scope.incrementMinor,
            prices: applicablePriceListPrices(lists, { marketId: market.id, currencyCode: scope.currencyCode, atSeconds: scope.atSeconds, segmentIds }),
        });
        const his = pricesFor(scope.segmentIds);
        if (JSON.stringify(his) !== JSON.stringify(pricesFor("public"))) {
            answer.variants.push({ variantId: sku.id, quantityPrices: presentQuantityPrices(his, decimalPlaces) });
        }
    }
    return answer;
}
