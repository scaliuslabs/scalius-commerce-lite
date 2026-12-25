// Catalog prices are integer minor units of the store currency (locked once
// products exist). Reads convert them to the decimal HTTP contract here.

import type { Database } from "@scalius/database/client";
import { bpsToPercent, discountedPriceMinor, fromMinor, percentToBps, toMinor } from "@scalius/shared/money";
import { sql, type SQL } from "drizzle-orm";
import { ValidationError } from "@scalius/core/errors";
import {
    DEFAULT_CURRENCY,
    getDecimalPlaces,
    normalizeSupportedCurrencyCode,
    SUPPORTED_CURRENCY_CODES,
} from "@scalius/shared/currency";
import { getCurrencyConfig, type StoreCurrency, storeCurrencyCodeSql, storeCurrencyFromCode, storeDecimalPlacesFromCode, toStoreMinor } from "../settings";
import { STORE_PRICE_INCREMENTS, storePriceIncrementSql } from "../markets";
import type { BuyerCatalogPricingProjection } from "./buyer-projection";

export interface CatalogPriceMinor {
    priceMinor: number;
    discountType: string | null;
    discountBps: number | null;
    discountAmountMinor: number | null;
}

export async function readStoreDecimalPlaces(db: Database): Promise<number> {
    return (await getCurrencyConfig(db)).decimalPlaces;
}

const DEFAULT_MINOR_SCALE = 10 ** getDecimalPlaces(DEFAULT_CURRENCY.code);
// Supported codes are fixed ISO literals, so they are inlined rather than bound.
const STORE_MINOR_SCALE_CASES = SUPPORTED_CURRENCY_CODES
    .filter((code) => 10 ** getDecimalPlaces(code) !== DEFAULT_MINOR_SCALE)
    .map((code) => `WHEN '${code}' THEN ${10 ** getDecimalPlaces(code)}`)
    .join(" ");

/**
 * A decimal amount from a request in store-currency minor units, resolved in
 * SQL so a catalog read needs no separate currency lookup. Mirrors
 * `storeDecimalPlacesFromCode`; used only for filter bounds.
 */
export function storeDecimalToMinorSql(amount: number): SQL<number> {
    const scale = sql.raw(`(CASE upper(trim(coalesce(`)
        .append(storeCurrencyCodeSql())
        .append(sql.raw(`, ''))) ${STORE_MINOR_SCALE_CASES} ELSE ${DEFAULT_MINOR_SCALE} END)`));
    return sql<number>`CAST(round(CAST(${amount} AS DOUBLE PRECISION) * ${scale}, 0) AS INTEGER)`;
}

/**
 * Replaces stored catalog money columns with the decimal fields of the HTTP
 * contract. A staff read of a whole SKU row also carries its unit cost
 * (`costMinor` → `cost`, migration 0109); buyer reads project explicit
 * columns without it, so they never see one.
 */
export function presentCatalogPrice<T extends CatalogPriceMinor & { costMinor?: number | null }>(row: T, decimalPlaces: number) {
    const { priceMinor, discountBps, discountAmountMinor, costMinor, ...rest } = row;
    return {
        ...rest,
        price: fromMinor(priceMinor, decimalPlaces),
        discountPercentage: bpsToPercent(discountBps ?? 0),
        discountAmount: fromMinor(discountAmountMinor ?? 0, decimalPlaces),
        ...(costMinor === undefined ? {} : { cost: costMinor === null ? null : fromMinor(costMinor, decimalPlaces) }),
    };
}

/** The buyer price of a catalog row at the store's price increment, in major units. */
export function catalogDiscountedPrice(row: CatalogPriceMinor, currencyCode: string, priceIncrementMinor: number): number {
    return fromMinor(
        discountedPriceMinor(row.priceMinor, row.discountType, row.discountBps, row.discountAmountMinor, priceIncrementMinor),
        getDecimalPlaces(currencyCode),
    );
}

/** `(kept + increment × 5000) / (increment × 10000) × increment` for every increment the store can have. */
function roundedPercentagePriceSql(kept: SQL): SQL<number> {
    const branches = STORE_PRICE_INCREMENTS.filter((increment) => increment > 1).map((increment) =>
        sql` WHEN ${sql.raw(String(increment))} THEN ((${kept} + ${sql.raw(String(increment * 5_000))}) / ${sql.raw(String(increment * 10_000))}) * ${sql.raw(String(increment))}`);
    return sql<number>`CASE ${storePriceIncrementSql()}${sql.join(branches, sql.raw(""))}
                ELSE (${kept} + 5000) / 10000
            END`;
}

/**
 * SQL twin of `discountedPriceMinor`: a SKU's own discount wins over the
 * product discount; percentage prices round half-up in integer arithmetic to
 * the store's price increment (a BDT store's default: whole taka), never
 * above the SKU price. The percentage branch appears once so the settings
 * lookup does.
 */
export function effectivePriceMinorSql(sku: {
    priceMinor: SQL;
    discountType: SQL;
    discountBps: SQL;
    discountAmountMinor: SQL;
}, product: {
    discountType: SQL;
    discountBps: SQL;
    discountAmountMinor: SQL;
}): SQL<number> {
    const price = sku.priceMinor;
    const skuPercentage = sql`(${sku.discountType} = 'percentage' AND ${sku.discountBps} > 0)`;
    const bps = sql`MIN(CASE WHEN ${skuPercentage} THEN ${sku.discountBps} ELSE ${product.discountBps} END, 10000)`;
    const kept = sql`(${price} * (10000 - ${bps}))`;
    return sql<number>`CASE
        WHEN ${sku.discountType} = 'flat' AND ${sku.discountAmountMinor} > 0
            THEN MAX(${price} - ${sku.discountAmountMinor}, 0)
        WHEN NOT ${skuPercentage} AND ${product.discountType} = 'flat' AND ${product.discountAmountMinor} > 0
            THEN MAX(${price} - ${product.discountAmountMinor}, 0)
        WHEN ${skuPercentage} OR (${product.discountType} = 'percentage' AND ${product.discountBps} > 0)
            THEN MIN(${price}, ${roundedPercentagePriceSql(kept)})
        ELSE ${price}
    END`;
}

export interface BuyerPricingMinor {
    basePriceMinor: number;
    discountType: string | null;
    discountBps: number | null;
    discountAmountMinor: number | null;
    effectivePriceMinor: number;
    maxBuyerPriceMinor: number;
}

/** Columns every buyer card reads from `buildBuyerCatalogPricingProjection`. */
export function buyerPricingSelection(pricing: BuyerCatalogPricingProjection) {
    return {
        basePriceMinor: pricing.basePriceMinor,
        discountType: pricing.discountType,
        discountBps: pricing.discountBps,
        discountAmountMinor: pricing.discountAmountMinor,
        effectivePriceMinor: pricing.effectivePriceMinor,
        maxBuyerPriceMinor: pricing.maxBuyerPriceMinor,
    };
}

/** Buyer card pricing in the decimal HTTP contract. */
export function presentBuyerPricing<T extends BuyerPricingMinor>(row: T, decimalPlaces: number) {
    const {
        basePriceMinor,
        discountBps,
        discountAmountMinor,
        effectivePriceMinor,
        maxBuyerPriceMinor,
        ...rest
    } = row;
    return {
        ...rest,
        price: fromMinor(basePriceMinor, decimalPlaces),
        discountPercentage: bpsToPercent(discountBps ?? 0),
        discountAmount: fromMinor(discountAmountMinor ?? 0, decimalPlaces),
        discountedPrice: fromMinor(effectivePriceMinor, decimalPlaces),
        priceVaries: maxBuyerPriceMinor > effectivePriceMinor,
    };
}

export interface CatalogPriceInput {
    price?: number;
    discountPercentage?: number | null;
    discountAmount?: number | null;
}

/** Decimal catalog price fields from a request as stored minor-unit columns (only the fields present). */
export function catalogPriceColumns(input: CatalogPriceInput, currency: StoreCurrency) {
    return {
        ...(input.price !== undefined ? { priceMinor: toStoreMinor(input.price, currency) } : {}),
        ...(input.discountPercentage !== undefined
            ? { discountBps: percentToBps(input.discountPercentage) }
            : {}),
        ...(input.discountAmount !== undefined
            ? { discountAmountMinor: input.discountAmount == null ? 0 : toStoreMinor(input.discountAmount, currency) }
            : {}),
    };
}

interface StoredDiscount {
    discountType: string | null;
    discountBps: number | null;
    discountAmountMinor: number | null;
}

/**
 * A price edit with the stored discount under it when it names none of the
 * discount's fields: a new price or title never ends a sale by leaving the
 * sale out. Naming any of the three replaces the discount.
 */
export function withKeptDiscount<T extends CatalogPriceInput & { price: number; discountType?: "percentage" | "flat" }>(
    input: T,
    stored: StoredDiscount,
    decimalPlaces: number,
): T {
    if (input.discountType !== undefined || input.discountPercentage !== undefined || input.discountAmount !== undefined) return input;
    const flat = stored.discountType === "flat";
    const discountAmount = flat ? fromMinor(stored.discountAmountMinor ?? 0, decimalPlaces) : 0;
    if (discountAmount > input.price) {
        throw new ValidationError("The current discount is more than this price. Send the discount it should have too.", { field: "discountAmount" });
    }
    return { ...input, discountType: flat ? "flat" : "percentage", discountPercentage: flat ? 0 : bpsToPercent(stored.discountBps ?? 0), discountAmount };
}
