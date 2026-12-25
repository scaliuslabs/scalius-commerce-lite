// A market with price lists that changes its currency, takes an earlier one
// again and changes once more, for every database.
import { asc } from "drizzle-orm";
import { expect } from "vitest";
import type { Database } from "@scalius/database/client";
import { priceListPrices, productVariants, products } from "@scalius/database/schema";
import { ConflictError } from "@scalius/core/errors";
import { createMarket, getMarket, marketCurrencyChange, updateMarket, type MarketUpdate } from "../markets";
import type { ListPriceChoice } from "@scalius/shared/market-pricing";
import { countListPricesIn, marketPriceListWrites, previewMarketCurrency } from "./market-currency";
import { createPriceList, getPriceList, setPriceListPrices } from "./price-lists.service";

export async function seedMarketWithLists(db: Database) {
    for (const name of ["tea", "cup", "pen"]) {
        await db.insert(products).values({ id: `p_${name}`, name, slug: name, priceMinor: 500_000 });
        await db.insert(productVariants).values({ id: `v_${name}`, productId: `p_${name}`, sku: name, priceMinor: 500_000, isDefault: true });
    }
    const market = await createMarket(db, { name: "Europe", status: "active", countries: ["DE"], presence: null });
    await updateMarket(db, market.id, { expectedRevision: 1, currencyCode: "USD", fxRate: "0.008", priceAdjustmentBps: 500 });
    const list = await createPriceList(db, { name: "Europe", kind: "market", marketId: market.id, status: "active" });
    const sale = await createPriceList(db, { name: "Sale", kind: "sale", marketId: market.id });
    await setPriceListPrices(db, list.id, { expectedRevision: 1, set: [
        { variantId: "v_tea", prices: [{ amount: 49, compareAt: 49.5 }, { amount: 45, minQuantity: 10 }] },
        { variantId: "v_cup", prices: [{ amount: 12.5, compareAt: 20 }] },
    ] });
    await setPriceListPrices(db, sale.id, { expectedRevision: 1, set: [{ variantId: "v_cup", prices: [{ amount: 0.01 }] }] });
    return { id: market.id, list: list.id, sale: sale.id };
}

/** The save every caller makes: the market and its lists together. */
export const changeCurrency = (db: Database, id: string, update: MarketUpdate, choice?: ListPriceChoice) =>
    updateMarket(db, id, update, { chargeable: "any" }, (change) => marketPriceListWrites(db, change, choice));

export async function expectListsToFollowTheCurrency(db: Database): Promise<void> {
    const { id, list, sale } = await seedMarketWithLists(db);
    const stored = async (currency: string) => (await db.select().from(priceListPrices)
        .orderBy(asc(priceListPrices.variantId), asc(priceListPrices.minQuantity), asc(priceListPrices.amountMinor)))
        .filter((row) => row.currencyCode === currency)
        .map((row) => `${row.priceListId === sale ? "sale " : ""}${row.variantId} ${row.minQuantity} ${row.amountMinor}${row.compareAtMinor === null ? "" : `/${row.compareAtMinor}`}`);
    const preview = async (to: Parameters<typeof marketCurrencyChange>[2], choice?: ListPriceChoice) =>
        previewMarketCurrency(db, await marketCurrencyChange(db, await getMarket(db, id), to), choice);
    const shown = (samples: Awaited<ReturnType<typeof preview>>["samples"]) => samples.map((sample) => [sample.productName, sample.minQuantity, sample.todayMinor, sample.exactMinor, sample.amountMinor]);
    const dollars = ["sale v_cup 1 1", "v_cup 1 1250/2000", "v_tea 1 4900/4950", "v_tea 10 4500"];
    expect(await stored("USD")).toEqual(dollars);

    // The preview says what the save does: 0.0074 over 0.008, up to the euro, ending in .99.
    const euros = { currencyCode: "EUR", fxRate: "0.0074", priceRoundingMinor: 100, priceEndingMinor: 99 };
    const first = await preview(euros);
    expect(first).toMatchObject({ fromCurrencyCode: "USD", currencyCode: "EUR", rate: "0.925", prices: 4, converted: 4, earlier: null, compareAtDropped: 1 });
    expect(shown(first.samples)).toEqual([["cup", 1, 1, 1, 99], ["cup", 1, 1_250, 1_156, 1_199], ["tea", 10, 4_500, 4_163, 4_199], ["tea", 1, 4_900, 4_533, 4_599]]);
    await changeCurrency(db, id, { expectedRevision: 2, ...euros });
    expect(await stored("EUR")).toEqual(["sale v_cup 1 99", "v_cup 1 1199/1899", "v_tea 1 4599", "v_tea 10 4199"]);
    expect(await stored("USD")).toEqual(dollars);
    expect(await getPriceList(db, list)).toMatchObject({ currencyCode: "EUR", priceCount: 3, revision: 3 });

    // Priced in euros since: the pen has no dollar price, and the tea costs less.
    await setPriceListPrices(db, list, { expectedRevision: 3, set: [{ variantId: "v_pen", prices: [{ amount: 3 }] }, { variantId: "v_tea", prices: [{ amount: 44, minQuantity: 1 }] }] });

    // Dollars again: his own prices of then, and only the pen converted, at a rate he gives anew.
    const again = { currencyCode: "USD", fxRate: "0.009" };
    const back = await preview(again);
    expect(back).toMatchObject({ prices: 5, converted: 1, earlier: { prices: 4, changedAt: expect.any(Date) } });
    expect(shown(back.samples)).toEqual([["cup", 1, 99, null, 1], ["pen", 1, 300, 365, 365], ["cup", 1, 1_199, null, 1_250], ["tea", 10, null, null, 4_500], ["tea", 1, 4_400, null, 4_900]]);
    expect(await countListPricesIn(db, await getMarket(db, id), "USD")).toEqual({ earlier: 4, earlierChangedAt: back.earlier!.changedAt, converted: 1 });
    expect(await preview(again, "today")).toMatchObject({ prices: 4, converted: 4, earlier: { prices: 4 } });
    const { revision } = await getMarket(db, id);
    await expect(updateMarket(db, id, { expectedRevision: revision, currencyCode: "USD" })).rejects.toThrow(/exchange rate/i);
    expect((await changeCurrency(db, id, { expectedRevision: revision, ...again })).market).toMatchObject({ currencyCode: "USD", fxRate: "0.009" });
    expect(await stored("USD")).toEqual(["sale v_cup 1 1", "v_cup 1 1250/2000", "v_pen 1 365", "v_tea 1 4900/4950", "v_tea 10 4500"]);

    // Euros again, but today's prices converted: the earlier euros go, whole.
    await changeCurrency(db, id, { expectedRevision: revision + 1, currencyCode: "EUR", fxRate: "0.009" }, "today");
    expect(await stored("EUR")).toEqual(["sale v_cup 1 1", "v_cup 1 1250/2000", "v_pen 1 365", "v_tea 1 4900/4950", "v_tea 10 4500"]);

    // To a currency without decimals, and nothing where the save is refused.
    const yen = { currencyCode: "JPY", fxRate: "1.44" };
    await expect(changeCurrency(db, id, { expectedRevision: revision, ...yen })).rejects.toBeInstanceOf(ConflictError);
    expect(await stored("JPY")).toEqual([]);
    await changeCurrency(db, id, { expectedRevision: revision + 2, ...yen });
    expect(await stored("JPY")).toEqual(["sale v_cup 1 2", "v_cup 1 2000/3200", "v_pen 1 584", "v_tea 1 7840/7920", "v_tea 10 7200"]);
}
