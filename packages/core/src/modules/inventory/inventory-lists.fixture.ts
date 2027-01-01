// What the inventory lists must answer, on every database: the set of SKUs to
// restock equals the rule asked of every SKU, whatever wrote them, and each
// page of the list is the page a plain filter and sort of every row gives.
import { and, eq, inArray, isNull } from "drizzle-orm";
import { expect } from "vitest";
import type { Database } from "@scalius/database/client";
import {
    inventoryLocations, inventoryRestock, inventoryTransferLines, inventoryTransfers, productLowStockAlerts, products, productVariants, purchaseOrderLines, purchaseOrders,
} from "@scalius/database/schema";
import { LIST_COUNT_CAP } from "@scalius/shared/pagination";
import { buildNeedsRestockCondition } from "../products";
import { setDefaultLowStockThreshold } from "./alerts";
import { getInventoryOverview } from "./inventory.service";

/** SQL every provider runs: four SKUs a product, a few products and SKUs out of the list, stock around the alert levels. */
export function inventoryListRows(skus: number): string {
    const count = Math.ceil(skus / 4);
    return `
        INSERT INTO products (id, name, slug, price_minor, deleted_at)
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
        SELECT 'prod_' || (10000 + (i * 31) % ${count}), CASE WHEN i % 300 = 7 THEN 'Rare kettle' WHEN i % 3 > 0 THEN 'Cotton shirt' ELSE 'Clay mug' END
            || CASE WHEN i % 2 = 0 THEN ' ' || (i % 40) ELSE '' END, 'slug-' || i, 1000, CASE WHEN i % 60 = 1 THEN 1700000000 END FROM n;
        INSERT INTO product_variants (id, product_id, sku, option_combination_key, is_default, price_minor, stock, reserved_stock, low_stock_threshold, track_inventory, deleted_at)
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count * 4})
        SELECT 'var_' || (100000 + (i * 17) % ${count * 4}), 'prod_' || (10000 + (i - 1) / 4), CASE WHEN i % 5 = 0 THEN 'mug-' ELSE 'SKU-' END || i, 'size:' || (i % 4), 0, 1000,
            CASE WHEN i % 11 = 0 THEN 0 WHEN i % 11 < 4 THEN 6 ELSE 40 + i % 9 END, CASE WHEN i % 11 > 0 AND i % 6 = 0 THEN 3 ELSE 0 END,
            CASE WHEN i % 4 = 0 THEN 5 WHEN i % 4 = 1 THEN 0 END, CASE WHEN i % 70 = 3 THEN 0 ELSE 1 END, CASE WHEN i % 90 = 4 THEN 1700000000 END FROM n;`;
}

const restockIds = async (db: Database) =>
    (await db.select({ id: inventoryRestock.variantId }).from(inventoryRestock)).map(({ id }) => id).sort();

/** The restock set as the rule would find it reading every SKU. */
export async function expectRestockSetExact(db: Database, after: string): Promise<number> {
    const rule = await db.select({ id: productVariants.id }).from(productVariants)
        .where(and(isNull(productVariants.deletedAt), eq(productVariants.trackInventory, true), buildNeedsRestockCondition()));
    const kept = await restockIds(db);
    expect(kept, after).toEqual(rule.map(({ id }) => id).sort());
    return kept.length;
}

/** A thousand and one ways stock moves, in a fixed order: every write a stock, level or catalogue change makes. */
export async function writeStockAtRandom(db: Database, writes: number): Promise<void> {
    let seed = 20261225;
    const random = (below: number) => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return Math.floor((seed / 2147483648) * below);
    };
    await db.insert(products).values(Array.from({ length: 6 }, (_, index) => ({ id: `prod_w${index}`, name: `Product ${index}`, slug: `w${index}`, priceMinor: 100 })));
    const ids: string[] = [];
    let changes = 0;
    let previous = 0;
    for (let step = 0; step < writes; step += 1) {
        const id = ids[random(ids.length)] ?? "";
        const reservedStock = random(4);
        const write = ids.length < 12 ? 0 : random(9);
        if (write === 0) {
            const added = `var_w${String(step).padStart(4, "0")}`;
            await db.insert(productVariants).values({
                id: added, productId: `prod_w${step % 6}`, sku: `W-${step}`, optionCombinationKey: `size:${step}`, priceMinor: 100,
                stock: reservedStock + random(9), reservedStock, lowStockThreshold: random(3) === 0 ? null : random(8), trackInventory: random(6) > 0,
            });
            ids.push(added);
        } else if (write <= 3) {
            await db.update(productVariants).set({ stock: reservedStock + random(9), reservedStock }).where(eq(productVariants.id, id));
        } else if (write === 4) {
            await db.update(productVariants).set({ lowStockThreshold: random(2) === 0 ? null : random(9) }).where(eq(productVariants.id, id));
        } else if (write === 5) {
            await db.update(productVariants).set({ trackInventory: random(2) === 0 }).where(eq(productVariants.id, id));
        } else if (write === 6) {
            await db.update(productVariants).set({ deletedAt: random(2) === 0 ? null : new Date(1_700_000_000_000) }).where(eq(productVariants.id, id));
        } else if (write === 7) {
            // One statement over many SKUs, as a bulk edit writes.
            await db.update(productVariants).set({ stock: reservedStock + random(7), reservedStock }).where(inArray(productVariants.id, ids.filter((_, index) => index % 3 === step % 3)));
        } else {
            await setDefaultLowStockThreshold(db, random(4) === 0 ? null : random(9));
        }
        const size = await expectRestockSetExact(db, `write ${step} (${write})`);
        if (size !== previous) changes += 1;
        previous = size;
    }
    // The writes did move SKUs in and out: an empty set would prove nothing.
    expect(changes).toBeGreaterThan(writes / 10);
}

/** Forty SKUs of one product: ten low, half of those marked as seen; twenty more had an alert once. */
export async function expectAlertsExact(db: Database): Promise<void> {
    const id = (index: number) => `var_${String(index).padStart(2, "0")}`;
    await db.insert(products).values({ id: "prod_tee", name: "Cotton tee", slug: "tee", priceMinor: 1000 });
    for (let index = 0; index < 40; index += 1) {
        await db.insert(productVariants).values({ id: id(index), productId: "prod_tee", sku: `TEE-${String(index).padStart(2, "0")}`, optionCombinationKey: `size:${index}`, priceMinor: 1000, stock: index < 10 ? index : 10 + index, lowStockThreshold: 9 });
        const status = index < 5 ? "acknowledged" : index >= 10 && index < 30 ? "resolved" : null;
        if (status) await db.insert(productLowStockAlerts).values({ id: `al_${index}`, variantId: id(index), productId: "prod_tee", currentQty: 1, threshold: 9, alertStatus: status });
    }
    // On their way: five of eight ordered and two of three shipped for SKU 7; a draft order brings nothing.
    await db.insert(inventoryLocations).values({ id: "loc_shop", name: "Shop", code: "SHOP" });
    await db.insert(purchaseOrders).values([
        { id: "po_open", number: 1, destinationLocationId: "loc_default", currencyCode: "BDT" },
        { id: "po_draft", number: 2, destinationLocationId: "loc_default", currencyCode: "BDT" },
    ]);
    await db.insert(purchaseOrderLines).values([
        { id: "pol_open", purchaseOrderId: "po_open", variantId: id(7), quantity: 8, unitCostMinor: 100 },
        { id: "pol_draft", purchaseOrderId: "po_draft", variantId: id(8), quantity: 4, unitCostMinor: 100 },
    ]);
    await db.insert(inventoryTransfers).values({ id: "tr_open", number: 1, originLocationId: "loc_default", destinationLocationId: "loc_shop" });
    await db.insert(inventoryTransferLines).values({ id: "trl_open", transferId: "tr_open", variantId: id(7), quantity: 3 });
    // A document takes its lines as a draft only.
    await db.update(purchaseOrders).set({ status: "ordered" }).where(eq(purchaseOrders.id, "po_open"));
    await db.update(purchaseOrderLines).set({ receivedQuantity: 3 }).where(eq(purchaseOrderLines.id, "pol_open"));
    await db.update(inventoryTransferLines).set({ shippedQuantity: 3, receivedQuantity: 1 }).where(eq(inventoryTransferLines.id, "trl_open"));
    await db.update(inventoryTransfers).set({ status: "in_transit" }).where(eq(inventoryTransfers.id, "tr_open"));
    const range = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => id(from + index));
    const expected = { acknowledged: range(0, 5), active: range(5, 10), resolved: range(10, 30), all: range(0, 30) };
    for (const [alertStatus, ids] of Object.entries(expected)) for (const search of ["", "cotton", "tee-07"]) for (const page of [1, 2]) {
        const listed = await getInventoryOverview(db, { section: "alerts", search, status: "all", alertStatus, page, limit: 8 }) as {
            alerts: Array<{ variantId: string; alertStatus: string; incoming: number }>; totals: { products: number; skus: number; atLeast: boolean }; pagination: { total: number };
        };
        const label = JSON.stringify({ alertStatus, search, page });
        const found = search === "tee-07" ? ids.filter((variant) => variant === id(7)) : ids;
        expect(listed.alerts.map(({ variantId }) => variantId), label).toEqual(found.slice((page - 1) * 8, page * 8));
        expect(listed.alerts.filter(({ incoming }) => incoming !== 0).map(({ variantId, incoming }) => [variantId, incoming]), label)
            .toEqual(listed.alerts.some(({ variantId }) => variantId === id(7)) ? [[id(7), 7]] : []);
        if (alertStatus !== "all") expect(listed.alerts.every((alert) => alert.alertStatus === alertStatus), label).toBe(true);
        expect(listed.totals, label).toEqual({ products: found.length > 0 ? 1 : 0, skus: found.length, atLeast: false });
        expect(listed.pagination.total, label).toBe(found.length);
    }
}

type ListQuery = { sort: "productName" | "sku" | "available"; order: "asc" | "desc"; status: "all" | "low" | "out" | "reserved"; search: string };
type Listed = { variants: Array<{ id: string }>; pagination: { total: number; totalIsCapped: boolean; totalPages: number } };

/** Every sort, direction, filter and search, on the first, second and last page. */
export async function expectListPagesExact(db: Database, limit: number): Promise<void> {
    const rows = await db.select({
        id: productVariants.id, productId: products.id, name: products.name, sku: productVariants.sku, stock: productVariants.stock,
        reserved: productVariants.reservedStock, own: productVariants.lowStockThreshold, tracked: productVariants.trackInventory,
        gone: productVariants.deletedAt, trashed: products.deletedAt,
    }).from(productVariants).innerJoin(products, eq(products.id, productVariants.productId));
    const words = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const found = (text: string, search: string) => words(search).every((word) => words(text).some((candidate) => candidate.startsWith(word)));
    const statuses = {
        all: () => true,
        out: (row) => row.stock - row.reserved <= 0,
        low: (row) => row.stock - row.reserved > 0 && row.own !== null && row.stock - row.reserved <= row.own,
        reserved: (row) => row.reserved > 0,
    } satisfies Record<ListQuery["status"], (row: (typeof rows)[number]) => boolean>;
    const compare = (left: Array<string | number>, right: Array<string | number>) => {
        for (const [index, value] of left.entries()) if (value !== right[index]) return value < right[index]! ? -1 : 1;
        return 0;
    };
    const keys = {
        productName: (row) => [row.name, row.productId, row.id],
        sku: (row) => [row.sku.trim().toLowerCase(), row.id],
        available: (row) => [row.stock - row.reserved, row.id],
    } satisfies Record<ListQuery["sort"], (row: (typeof rows)[number]) => Array<string | number>>;

    for (const sort of ["productName", "sku", "available"] as const) for (const order of ["asc", "desc"] as const) {
        for (const status of ["all", "low", "out", "reserved"] as const) for (const search of ["", "cott", "rare", "mug", "sku 12", "nothing"]) {
            const label = JSON.stringify({ sort, order, status, search });
            const expected = rows.filter((row) => row.tracked && !row.gone && !row.trashed && statuses[status](row) && (found(row.name, search) || found(row.sku, search)))
                .sort((left, right) => compare(keys[sort](left), keys[sort](right)) * (order === "asc" ? 1 : -1)).map(({ id }) => id);
            for (const page of new Set([1, 2, Math.max(1, Math.ceil(expected.length / limit))])) {
                const listed = await getInventoryOverview(db, { section: "variants", sort, order, status, search, page, limit }) as Listed;
                const shown = expected.slice((page - 1) * limit, page * limit);
                expect(listed.variants.map(({ id }) => id), `${label} page ${page}`).toEqual(shown);
                const { total, totalIsCapped, totalPages } = listed.pagination;
                // Exact, or a lower bound that says so and still leads to the next page.
                if (!totalIsCapped) expect(total, label).toBe(expected.length);
                else {
                    expect(expected.length, label).toBeGreaterThan(Math.min(total, LIST_COUNT_CAP));
                    expect(total, label).toBeLessThanOrEqual(expected.length);
                    if (page * limit < expected.length) expect(totalPages, label).toBeGreaterThan(page);
                }
            }
        }
    }
}
