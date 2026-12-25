// The dashboard's inventory list: one page of the tracked SKUs, read in the
// order it is shown in. By product name and by SKU that is an index walk; a
// search or a stock filter reads the SKUs it names (`utils/list-lead.ts`);
// the total stops at the lists' count cap. Only the sort by available stock
// reads every SKU: an index of it would be written by each stock change of
// each order line, and a row written costs a thousand rows read.
import type { Database } from "@scalius/database/client";
import { inventoryLocations, inventoryRestock, products, productVariants } from "@scalius/database/schema";
import { fromMinor } from "@scalius/shared/money";
import { getBarcodeIdentityKey } from "@scalius/shared/barcode-identity";
import { and, asc, desc, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import type { SelectedFields } from "drizzle-orm/sqlite-core";
import { ValidationError } from "../../errors";
import { searchKeyColumn, searchKeys, searchMatcher } from "../../search";
import { filterEquals, filterNull, inJsonArray } from "../../utils/in-json-array";
import { COUNT_PROBE_COLUMN, cappedCountQuery, numberedPagination } from "../../utils/keyset";
import { listTotal, planListRead, walkMatches, type ListSearch, type NamedSet } from "../../utils/list-lead";
import {
    buildInventoryLowStockCondition,
    operationalSkuRowPredicate,
    productVariantBarcodeIdentityEquals,
    storeDefaultLowStockThresholdSql,
    variantOptionLabelSql,
} from "../products";
import { storeCurrencyCodeSql, storeDecimalPlacesFromCode } from "../settings";
import { incomingUnitsSql } from "./inventory-insights";
import { locationOnHandSql } from "./locations";

const availableStockSql = sql<number>`(${productVariants.stock} - ${productVariants.reservedStock})`;

export type InventoryListSort = "productName" | "sku" | "available";
export type InventoryListStatus = "all" | "low" | "out" | "reserved";

const SORT_COLUMNS = {
    productName: sql`${products.name}`,
    // As the SKU index holds it: any case, no spaces around it.
    sku: sql`lower(trim(${productVariants.sku}))`,
    available: availableStockSql,
} as const satisfies Record<InventoryListSort, SQL>;

/** The SKUs a search finds: a word of the product's name or of the SKU, as the product list searches, or the exact barcode. */
function variantSearch(db: Database, term: string): ListSearch<{ productName: string; sku: string; barcode: string | null }> {
    const key = sql.raw(searchKeyColumn(db));
    const nameKeys = searchKeys(db, "products", term, { column: "name" });
    const skuKeys = searchKeys(db, "product_variants", term);
    const barcode = getBarcodeIdentityKey(term);
    const hasWords = searchMatcher(db, term);
    const sources: SQL[] = [
        ...(skuKeys ? [skuKeys] : []),
        // The products as the index finds them, so a count that stops early reads no more of them.
        ...(nameKeys ? [sql`SELECT named_sku.${key} FROM (SELECT NULL AS product_key WHERE 1 = 0 UNION ALL ${nameKeys}) AS found
            CROSS JOIN products AS named_product CROSS JOIN product_variants AS named_sku
            WHERE named_product.${key} = found.product_key AND named_sku.product_id = named_product.id`] : []),
        ...(barcode ? [sql`SELECT ${productVariants}.${key} FROM ${productVariants} WHERE ${productVariantBarcodeIdentityEquals(barcode)}`] : []),
    ];
    return {
        set: {
            key: sql`${productVariants}.${key}`,
            // A search of separators alone finds nothing.
            keys: sources.length > 0 ? sql.join(sources, sql` UNION ALL `) : sql`SELECT NULL WHERE 1 = 0`,
        },
        matches: (sku) => (hasWords?.([sku.productName]) ?? false) || (hasWords?.([sku.sku]) ?? false)
            || (barcode !== null && getBarcodeIdentityKey(sku.barcode) === barcode),
    };
}

/** The SKU whose own code is the search: its SKU in any case, or its barcode. */
function codeCondition(term: string): SQL {
    const barcode = getBarcodeIdentityKey(term);
    return or(sql`lower(trim(${productVariants.sku})) = lower(${term})`, ...(barcode ? [productVariantBarcodeIdentityEquals(barcode)] : []))!;
}

function statusCondition(status: InventoryListStatus): SQL[] {
    switch (status) {
        case "low": return [buildInventoryLowStockCondition()];
        case "out": return [sql`${availableStockSql} <= 0`];
        case "reserved": return [sql`${productVariants.reservedStock} > 0`];
        case "all": return [];
    }
}

/** The SKUs a stock filter reads: a sold-out or low SKU is among those to restock (`statusCondition` tells which it is). */
const restockSet = (): NamedSet => ({
    key: sql`${productVariants.id}`,
    keys: sql`SELECT ${inventoryRestock.variantId} FROM ${inventoryRestock}`,
    has: sql`1 = 1`,
});

/** One page of the tracked SKUs. */
export async function listInventoryVariants(db: Database, options: {
    search: string;
    status: InventoryListStatus;
    sort?: InventoryListSort;
    order?: "asc" | "desc";
    page: number;
    limit: number;
    /** Also return each SKU's on-hand at this location. */
    locationId?: string;
}) {
    const { status, sort = "productName", order = "asc", page, limit } = options;
    const locationId = options.locationId?.trim() || null;
    if (locationId) {
        const location = await db.select({ id: inventoryLocations.id }).from(inventoryLocations).where(eq(inventoryLocations.id, locationId)).get();
        if (!location) throw new ValidationError("Unknown inventory location");
    }

    const term = options.search.trim();
    // A picker's search: the SKU a typed or scanned code names comes before those that only hold it, so its matches are
    // read first, however many. Asked of the two code indexes: a search that names no code pays two seeks.
    const names = term && sort === "productName" ? codeCondition(term) : undefined;
    const named = names !== undefined && (await db.select({ id: productVariants.id }).from(productVariants).where(names).limit(1)).length > 0;
    const read = await planListRead(db, {
        table: sql`product_variants`,
        joins: sql` INNER JOIN products ON products.id = product_variants.product_id`,
        // Nearly every SKU is live and tracked, so neither names rows to enter the table by.
        conditions: (named) => [
            named || sort !== "productName" ? filterNull(products.deletedAt) : isNull(products.deletedAt),
            filterNull(productVariants.deletedAt),
            filterEquals(productVariants.trackInventory, true),
            operationalSkuRowPredicate(),
            ...statusCondition(status),
        ],
        sets: status === "low" || status === "out" ? [restockSet()] : [],
        search: term ? variantSearch(db, term) : undefined,
        unindexedOrder: sort === "available" || named,
    });

    const byDirection = order === "desc" ? desc : asc;
    // By name a product's SKUs stay together, also when another product has the same name.
    const orderBy = [
        ...(named ? [sql`CASE WHEN ${names} THEN 0 ELSE 1 END`] : []),
        ...[SORT_COLUMNS[sort], ...(sort === "productName" ? [products.id] : []), productVariants.id].map((column) => byDirection(column)),
    ];
    // A walk by name goes through the products in their name index's order, each with its SKUs.
    const pageRead = (fields: SelectedFields, where: SQL) => (sort === "productName" && where === read.where && !read.lead?.first
        ? db.select(fields).from(products).crossJoin(productVariants).where(and(eq(productVariants.productId, products.id), where))
        : db.select(fields).from(productVariants).crossJoin(products).where(and(eq(products.id, productVariants.productId), where)))
        .orderBy(...orderBy);
    const offset = (page - 1) * limit;
    // One row more than the page shows, to know that another page follows.
    const walked = read.walk && await walkMatches(
        offset + limit + 1,
        (window) => pageRead({ id: productVariants.id, productName: products.name, sku: productVariants.sku, barcode: productVariants.barcode }, read.where)
            .limit(window.limit).offset(window.offset) as unknown as Promise<Array<{ id: string; productName: string; sku: string; barcode: string | null }>>,
        read.walk.matches,
    );
    const where = walked ? read.where : read.walk?.where ?? read.where;

    // The page's ids first; the label, incoming and location subqueries then
    // run for those rows only.
    const variantsQuery = db
        .select({
            id: productVariants.id,
            productId: productVariants.productId,
            productName: products.name,
            sku: productVariants.sku,
            barcode: productVariants.barcode,
            barcodeType: productVariants.barcodeType,
            optionLabel: variantOptionLabelSql(productVariants.id),
            priceMinor: productVariants.priceMinor,
            stock: productVariants.stock,
            reservedStock: productVariants.reservedStock,
            available: availableStockSql,
            lowStockThreshold: productVariants.lowStockThreshold,
            version: productVariants.version,
            locationOnHand: locationId ? locationOnHandSql(locationId) : sql<number | null>`NULL`,
            // Open purchase order units and transfers in transit (at the location filter, if any).
            incoming: incomingUnitsSql(sql.raw('"product_variants"."id"'), locationId),
            costMinor: productVariants.costMinor,
            storeCurrencyCode: storeCurrencyCodeSql(),
        })
        .from(productVariants)
        .innerJoin(products, eq(products.id, productVariants.productId))
        .where(walked
            ? inJsonArray(productVariants.id, walked.rows.slice(offset, offset + limit + 1).map(({ id }) => id))
            : inArray(productVariants.id, pageRead({ id: productVariants.id }, where).limit(limit + 1).offset(offset)))
        .orderBy(...orderBy);

    const [fetched, [settings], counts = []] = await db.batch([
        variantsQuery,
        db.select({ defaultLowStockThreshold: storeDefaultLowStockThresholdSql() }).from(sql`(SELECT 1) AS store`),
        ...(read.lead ? [] : [cappedCountQuery(db, db.select(COUNT_PROBE_COLUMN)
            .from(productVariants)
            .innerJoin(products, eq(products.id, productVariants.productId))
            .where(where).$dynamic())]),
    ]);
    const rows = fetched.slice(0, limit);
    const total = listTotal(read.lead, {
        counted: read.lead ? undefined : Number(counts[0]?.count ?? 0),
        walked,
        page: { start: offset, rows: rows.length, more: fetched.length > limit },
    });

    return {
        variants: rows.map(({ priceMinor, costMinor, storeCurrencyCode, locationOnHand, incoming, ...variant }) => ({
            ...variant,
            price: fromMinor(priceMinor, storeDecimalPlacesFromCode(storeCurrencyCode)),
            cost: costMinor == null ? null : fromMinor(costMinor, storeDecimalPlacesFromCode(storeCurrencyCode)),
            incoming: Number(incoming ?? 0),
            // On-hand at the filtered location; null without a location filter.
            locationOnHand: locationId ? Number(locationOnHand ?? 0) : null,
        })),
        defaultLowStockThreshold: settings?.defaultLowStockThreshold ?? null,
        pagination: numberedPagination(total, { number: page, limit, rows: rows.length, more: fetched.length > limit }),
    };
}
