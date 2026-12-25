// A market's price lists when its currency changes: priced in the new one by
// the batch that changes it (`updateMarket`). A price keeps its currency in its
// key, so the old ones stay, price nothing, and are there when the merchant
// picks that currency again.
import { and, eq, inArray, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { priceListPrices, priceLists, productVariants, products } from "@scalius/database/schema";
import { buildBatchGuard, type Database } from "@scalius/database/client";
import { currencyExponent } from "@scalius/shared/currency-policy";
import { fxPriceMinor, marketFxRate, type FxConversion, type ListPriceChoice } from "@scalius/shared/market-pricing";
import { storeLimits } from "@scalius/shared/capacity";
import { crossFxRate, shortFxRate } from "@scalius/shared/presentment";
import { ValidationError } from "@scalius/core/errors";
import { MARKET_PRICE_LISTS_CHANGED, type MarketCurrencyChange, type MarketRecord } from "../markets";
import { variantOptionLabelSql } from "../products";
import { priceListPriceInsert } from "./price-lists.service";

type SQLiteBatchItem = BatchItem<"sqlite">;

/** Prices read to work out a change: two currencies of the most any store may write. */
const READ_LIMIT = 20_000;
/** Prices in one insert's JSON parameter. */
const PRICES_PER_INSERT = 2_500;
const PREVIEW_SAMPLES = 6;

interface NewPrice {
    listId: string;
    variantId: string;
    minQuantity: number;
    /** Today's price; null for an earlier price of a SKU without one today. */
    todayMinor: number | null;
    /** Today's price at the rate, before rounding; null for an earlier price. */
    exactMinor: number | null;
    amountMinor: number;
    compareAtMinor: number | null;
    /** Rounding left its compare-at no higher than its price. */
    compareAtDropped: boolean;
}

/** The rate a market's list prices convert at: its new exchange rate over its old, to the six digits the merchant is shown. */
function listPriceRate(change: MarketCurrencyChange): string {
    return shortFxRate(crossFxRate(change.fxRate, marketFxRate(change.market, change.market.shopCurrencyCode) ?? "1"));
}

const sku = (row: { listId: string; variantId: string }) => `${row.listId} ${row.variantId}`;

/** The market's lists, and their prices of today and those they have in `currencyCode` already; `kept`: the SKUs that take the latter. */
async function readListPrices(db: Database, market: Pick<MarketRecord, "id" | "currencyCode">, currencyCode: string, choice: ListPriceChoice) {
    const [lists, rows] = await Promise.all([
        db.select({ id: priceLists.id, revision: priceLists.revision }).from(priceLists).where(eq(priceLists.marketId, market.id)),
        db.select({
            listId: priceListPrices.priceListId,
            variantId: priceListPrices.variantId,
            currencyCode: priceListPrices.currencyCode,
            amountMinor: priceListPrices.amountMinor,
            compareAtMinor: priceListPrices.compareAtMinor,
            minQuantity: priceListPrices.minQuantity,
            updatedAt: priceListPrices.updatedAt,
        }).from(priceListPrices)
            .innerJoin(priceLists, eq(priceLists.id, priceListPrices.priceListId))
            .where(and(eq(priceLists.marketId, market.id), inArray(priceListPrices.currencyCode, [market.currencyCode, currencyCode])))
            .limit(READ_LIMIT + 1),
    ]);
    const today = rows.filter((row) => row.currencyCode === market.currencyCode);
    const earlier = rows.filter((row) => row.currencyCode === currencyCode);
    const kept = new Set(choice === "earlier" ? earlier.map(sku) : []);
    const toConvert = today.filter((row) => !kept.has(sku(row)));
    // The prices written, and those of before taken away for them.
    const written = toConvert.length + (choice === "today" ? earlier.length : 0);
    const most = storeLimits().priceLists.pricesPerCurrencyChange;
    if (rows.length > READ_LIMIT || written > most) {
        throw new ValidationError(`This change would write ${rows.length > READ_LIMIT ? `more than ${READ_LIMIT}` : written} list prices, and your store can write ${most} at once. Nothing was changed. Take products out of this market's price lists, or delete a list you no longer use, then try again.`);
    }
    return { lists, today, earlier, toConvert };
}

const lastChange = (rows: ReadonlyArray<{ updatedAt: Date }>) => new Date(Math.max(...rows.map((row) => row.updatedAt.getTime())));

/** How many list prices a change to `currencyCode` brings: those the lists have in it, when they last changed, and those converted. */
export async function countListPricesIn(db: Database, market: Pick<MarketRecord, "id" | "currencyCode">, currencyCode: string, choice: ListPriceChoice = "earlier") {
    const { earlier, toConvert } = await readListPrices(db, market, currencyCode, choice);
    const back = choice === "earlier" ? earlier : [];
    return { earlier: back.length, earlierChangedAt: back.length === 0 ? null : lastChange(back), converted: toConvert.length };
}

/** Every price the market's lists have after the change. */
async function planListPrices(db: Database, change: MarketCurrencyChange, choice: ListPriceChoice) {
    const { market } = change;
    const { lists, today, earlier, toConvert } = await readListPrices(db, market, change.currencyCode, choice);
    const conversion = (roundingMinor: number | null, endingMinor: number | null): FxConversion => ({
        policy: { rate: listPriceRate(change), adjustmentBps: 0, roundingMinor, endingMinor },
        fromDecimalPlaces: currencyExponent(market.currencyCode),
        toDecimalPlaces: currencyExponent(change.currencyCode),
        incrementMinor: change.incrementMinor,
    });
    const rounded = conversion(change.roundingMinor, change.endingMinor);
    const exact = conversion(null, null);
    const converted = toConvert.map((row): NewPrice => {
        const amountMinor = fxPriceMinor(row.amountMinor, rounded);
        const compareAt = row.compareAtMinor === null ? null : fxPriceMinor(row.compareAtMinor, rounded);
        const compareAtMinor = compareAt !== null && compareAt > amountMinor ? compareAt : null;
        return {
            listId: row.listId, variantId: row.variantId, minQuantity: row.minQuantity, todayMinor: row.amountMinor,
            exactMinor: fxPriceMinor(row.amountMinor, exact), amountMinor, compareAtMinor, compareAtDropped: compareAt !== null && compareAtMinor === null,
        };
    });
    const todayOf = new Map(today.map((row) => [`${sku(row)} ${row.minQuantity}`, row.amountMinor]));
    const back = choice === "today" ? [] : earlier.map((row): NewPrice => ({
        listId: row.listId, variantId: row.variantId, minQuantity: row.minQuantity, todayMinor: todayOf.get(`${sku(row)} ${row.minQuantity}`) ?? null,
        exactMinor: null, amountMinor: row.amountMinor, compareAtMinor: row.compareAtMinor, compareAtDropped: false,
    }));
    return { lists, earlier, converted, back };
}

/** The writes that price the market's lists in its new currency, for `updateMarket`'s batch: refused when a list changed since it was read. */
export async function marketPriceListWrites(db: Database, change: MarketCurrencyChange, choice: ListPriceChoice = "earlier"): Promise<SQLiteBatchItem[]> {
    const { market, currencyCode } = change;
    const { lists, earlier, converted } = await planListPrices(db, change, choice);
    if (lists.length === 0) return [];
    const read = JSON.stringify(lists.map((list) => ({ i: list.id, r: list.revision })));
    const tiers = converted.map((price) => ({ l: price.listId, v: price.variantId, c: currencyCode, a: price.amountMinor, x: price.compareAtMinor, q: price.minQuantity }));
    return [
        buildBatchGuard(db, sql`(SELECT count(*) FROM price_lists AS market_list WHERE market_list.market_id = ${market.id}) = ${lists.length}
            AND (SELECT count(*) FROM json_each(${read}) AS read_list JOIN price_lists AS same_list
                ON same_list.id = CAST(json_extract(read_list.value, '$.i') AS TEXT) AND same_list.revision = CAST(json_extract(read_list.value, '$.r') AS INTEGER)) = ${lists.length}`,
        MARKET_PRICE_LISTS_CHANGED),
        ...(choice === "today" && earlier.length > 0 ? [db.delete(priceListPrices).where(and(
            sql`${priceListPrices.priceListId} IN (SELECT market_list.id FROM price_lists AS market_list WHERE market_list.market_id = ${market.id})`,
            eq(priceListPrices.currencyCode, currencyCode),
        ))] : []),
        ...Array.from({ length: Math.ceil(tiers.length / PRICES_PER_INSERT) }, (_, index) =>
            priceListPriceInsert(db, tiers.slice(index * PRICES_PER_INSERT, (index + 1) * PRICES_PER_INSERT))),
    ];
}

/** What a change of currency does to the market's lists: counts, and a few prices from the cheapest to the dearest. */
export async function previewMarketCurrency(db: Database, change: MarketCurrencyChange, choice: ListPriceChoice = "earlier") {
    const { earlier, converted, back } = await planListPrices(db, change, choice);
    const all = [...converted, ...back].sort((left, right) => left.amountMinor - right.amountMinor || (left.variantId < right.variantId ? -1 : 1) || left.minQuantity - right.minQuantity);
    // Evenly from the cheapest to the dearest: rounding weighs most on the cheap ones.
    const steps = Math.max(1, Math.min(PREVIEW_SAMPLES, all.length) - 1);
    const picked = all.length === 0 ? [] : [...new Set(Array.from({ length: steps + 1 }, (_, index) => Math.round(index * (all.length - 1) / steps)))].map((index) => all[index]!);
    const names = await namesOf(db, picked.map((price) => price.variantId));
    return {
        fromCurrencyCode: change.market.currencyCode,
        currencyCode: change.currencyCode,
        /** What one unit of the old currency is in the new one. */
        rate: listPriceRate(change),
        prices: all.length,
        converted: converted.length,
        /** The lists' own prices in the new currency, from when the market last sold in it. */
        earlier: earlier.length === 0 ? null : { prices: earlier.length, changedAt: lastChange(earlier) },
        compareAtDropped: converted.filter((price) => price.compareAtDropped).length,
        samples: picked.map(({ variantId, minQuantity, todayMinor, exactMinor, amountMinor }) => ({
            productName: names.get(variantId)?.productName ?? "", variantLabel: names.get(variantId)?.variantLabel ?? null, minQuantity, todayMinor, exactMinor, amountMinor,
        })),
    };
}

async function namesOf(db: Database, variantIds: readonly string[]) {
    const rows = variantIds.length === 0 ? [] : await db.select({
        id: productVariants.id,
        isDefault: productVariants.isDefault,
        productName: products.name,
        variantLabel: variantOptionLabelSql(productVariants.id),
    }).from(productVariants).innerJoin(products, eq(products.id, productVariants.productId))
        .where(sql`${productVariants.id} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(variantIds)}))`);
    return new Map(rows.map((row) => [row.id, { productName: row.productName, variantLabel: row.isDefault ? null : row.variantLabel }]));
}
