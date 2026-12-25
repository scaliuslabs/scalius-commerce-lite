// A SKU priced again in the market's new currency, for every database: its
// prices in the old one stay, and one taken out of the list leaves in both.
import { expect } from "vitest";
import type { Database } from "@scalius/database/client";
import { priceListPrices, productVariants, products } from "@scalius/database/schema";
import { asc } from "drizzle-orm";
import { ConflictError } from "@scalius/core/errors";
import { createMarket, updateMarket } from "../markets";
import { createPriceList, getPriceList, setPriceListPrices } from "./price-lists.service";

export async function expectEachCurrencyToKeepItsPrices(db: Database): Promise<void> {
    for (const name of ["tea", "cup"]) {
        await db.insert(products).values({ id: `p_${name}`, name, slug: name, priceMinor: 50_000 });
        await db.insert(productVariants).values({ id: `v_${name}`, productId: `p_${name}`, sku: name, priceMinor: 50_000, isDefault: true });
    }
    const market = await createMarket(db, { name: "India", status: "active", countries: ["IN"], presence: null });
    const list = await createPriceList(db, { name: "India", kind: "market", marketId: market.id });
    const stored = async () => (await db.select().from(priceListPrices).orderBy(asc(priceListPrices.variantId), asc(priceListPrices.currencyCode), asc(priceListPrices.minQuantity)))
        .map((row) => `${row.variantId} ${row.currencyCode} ${row.minQuantity} ${row.amountMinor}`);
    const set = (expectedRevision: number, amounts: Record<string, number[]>, remove: string[] = []) => setPriceListPrices(db, list.id, {
        expectedRevision,
        set: Object.entries(amounts).map(([variantId, prices]) => ({ variantId, prices: prices.map((amount, index) => ({ amount, minQuantity: index * 10 || 1 })) })),
        remove,
    });
    await set(1, { v_tea: [420, 400], v_cup: [150] });
    await updateMarket(db, market.id, { expectedRevision: 1, currencyCode: "INR", fxRate: "0.7" });
    // The change of currency advanced the list too: an editor still holding taka amounts is refused.
    await expect(set(2, { v_tea: [420] })).rejects.toBeInstanceOf(ConflictError);
    await set(3, { v_tea: [300], v_cup: [99.5] });
    // Priced again, only the rupees change; the taka's quantity breaks do not ask which quantity this rupee price is for.
    await setPriceListPrices(db, list.id, { expectedRevision: 4, set: [{ variantId: "v_tea", prices: [{ amount: 310 }] }] });
    expect(await stored()).toEqual(["v_cup BDT 1 15000", "v_cup INR 1 9950", "v_tea BDT 1 42000", "v_tea BDT 10 40000", "v_tea INR 1 31000"]);
    await set(5, {}, ["v_cup"]);
    expect(await stored()).toEqual(["v_tea BDT 1 42000", "v_tea BDT 10 40000", "v_tea INR 1 31000"]);
    await updateMarket(db, market.id, { expectedRevision: 2, currencyCode: null });
    expect(await getPriceList(db, list.id)).toMatchObject({ currencyCode: "BDT", priceCount: 2, variantCount: 1 });
}
