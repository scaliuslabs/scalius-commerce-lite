import { productVariants, products, inventoryLocations, inventoryMovements, inventoryOperations, orders, user as adminUsers } from "@scalius/database/schema";
import { eq, sql, and, desc, or } from "drizzle-orm";
import { filterNull } from "../../utils/in-json-array";
import { containsText } from "../../utils/text-match";
import type { Database } from "@scalius/database/client";
import type { SQL } from "drizzle-orm";
import { ValidationError } from "@scalius/core/errors";
import { discountedPriceMinor, fromMinor } from "@scalius/shared/money";
import { readStoreCurrency } from "../markets";
import { operationalSkuRowPredicate, variantOptionLabelSql } from "../products";

const availableStockSql = sql<number>`(${productVariants.stock} - ${productVariants.reservedStock})`;
import { adjustInventorySchema } from "./inventory.validation";
import { executeInventoryOperation, type InventoryReadAfter } from "./inventory-operations";
import { commandActorName, commandActorType } from "./stock-commands";
import { listRestockAlerts, type AlertListStatus } from "./alerts";
import { listInventoryVariants, type InventoryListSort, type InventoryListStatus } from "./variant-list";

const ALLOWED_INVENTORY_SECTIONS: ReadonlySet<string> = new Set(["variants", "movements", "alerts"]);
const ALLOWED_INVENTORY_STATUSES: ReadonlySet<string> = new Set(["all", "low", "out", "reserved"]);
const ALLOWED_ALERT_STATUSES: ReadonlySet<string> = new Set(["active", "acknowledged", "resolved", "all"]);
const ALLOWED_INVENTORY_SORTS: ReadonlySet<string> = new Set(["productName", "sku", "available"]);
const ALLOWED_SORT_ORDERS: ReadonlySet<string> = new Set(["asc", "desc"]);
const ALLOWED_MOVEMENT_TYPES: ReadonlySet<string> = new Set([
    "all",
    "reserved",
    "deducted",
    "released",
    "adjusted",
    "restored",
    "preorder_reserved",
    "preorder_deducted",
    "received",
    "transfer_out",
    "transfer_in",
    "transfer_lost",
]);
const MAX_MOVEMENT_CURSOR_LENGTH = 512;
export const INVENTORY_LABEL_VARIANT_LIMIT = 150;

type InventoryLabelPricingFacts = {
    priceMinor: number;
    variantDiscountType: string | null;
    variantDiscountBps: number;
    variantDiscountAmountMinor: number;
    productDiscountType: string | null;
    productDiscountBps: number;
    productDiscountAmountMinor: number;
};

/**
 * Barcode price labels must match the automatic catalog price a buyer sees.
 * A positive SKU discount takes precedence; otherwise the product discount
 * applies, matching checkout and the buyer catalog projection.
 */
export function calculateInventoryLabelEffectivePriceMinor(
    facts: InventoryLabelPricingFacts,
    /** The store's price increment. */
    priceIncrementMinor: number,
): number {
    const hasVariantDiscount =
        (facts.variantDiscountType === "percentage" && facts.variantDiscountBps > 0)
        || (facts.variantDiscountType === "flat" && facts.variantDiscountAmountMinor > 0);

    return discountedPriceMinor(
        facts.priceMinor,
        hasVariantDiscount ? facts.variantDiscountType : facts.productDiscountType,
        hasVariantDiscount ? facts.variantDiscountBps : facts.productDiscountBps,
        hasVariantDiscount ? facts.variantDiscountAmountMinor : facts.productDiscountAmountMinor,
        priceIncrementMinor,
    );
}

type InventoryMovementCursor = {
    createdAt: number;
    id: string;
};

export function encodeInventoryMovementCursor(cursor: InventoryMovementCursor): string {
    return `${cursor.createdAt}|${encodeURIComponent(cursor.id)}`;
}

export function decodeInventoryMovementCursor(value: string): InventoryMovementCursor {
    if (!value || value.length > MAX_MOVEMENT_CURSOR_LENGTH) {
        throw new ValidationError("Invalid inventory movement cursor");
    }
    const separator = value.indexOf("|");
    if (separator < 1) throw new ValidationError("Invalid inventory movement cursor");
    const createdAt = Number(value.slice(0, separator));
    let id: string;
    try {
        id = decodeURIComponent(value.slice(separator + 1));
    } catch {
        throw new ValidationError("Invalid inventory movement cursor");
    }
    if (!Number.isSafeInteger(createdAt) || createdAt < 0 || !id || id.length > 256) {
        throw new ValidationError("Invalid inventory movement cursor");
    }
    return { createdAt, id };
}

function movementTimestampSeconds(value: Date | number | string): number {
    if (value instanceof Date) return Math.floor(value.getTime() / 1000);
    if (typeof value === "number") return value > 10_000_000_000 ? Math.floor(value / 1000) : Math.floor(value);
    const parsed = new Date(value).getTime();
    if (!Number.isFinite(parsed)) throw new ValidationError("Inventory movement timestamp is invalid");
    return Math.floor(parsed / 1000);
}

/**
 * The location's on-hand before and after a movement, when the operation that
 * wrote it recorded them (`previousStock`/`newStock` are the SKU's total across
 * every location). Null for movements without one (orders, purchase orders,
 * transfers): History then names the location and labels the total.
 */
export function movementLocationCounts(
    operationPayload: string | null,
    locationId: string | null,
): { locationPreviousStock: number | null; locationNewStock: number | null } {
    const none = { locationPreviousStock: null, locationNewStock: null };
    if (!operationPayload || !locationId) return none;
    try {
        const result = JSON.parse(operationPayload) as Record<string, unknown>;
        const previous = result.locationPreviousStock;
        const next = result.locationNewStock;
        if (result.locationId !== locationId || !Number.isSafeInteger(previous) || !Number.isSafeInteger(next)) return none;
        return { locationPreviousStock: previous as number, locationNewStock: next as number };
    } catch {
        return none;
    }
}

export async function listInventoryMovements(db: Database, params: {
    search?: string;
    movementType?: string;
    orderId?: string;
    /** Only movements that moved physical stock at this location. */
    locationId?: string;
    startDate?: Date;
    endDate?: Date;
    cursor?: string;
    limit: number;
}) {
    const search = params.search?.trim() ?? "";
    const orderId = params.orderId?.trim() ?? "";
    const locationId = params.locationId?.trim() ?? "";
    if (search.length > 120) throw new ValidationError("Inventory search must be at most 120 characters");
    if (orderId.length > 100) throw new ValidationError("Inventory order ID must be at most 100 characters");
    if (locationId.length > 100) throw new ValidationError("Inventory location ID must be at most 100 characters");
    if (params.movementType && !ALLOWED_MOVEMENT_TYPES.has(params.movementType)) {
        throw new ValidationError("Invalid movement type parameter");
    }
    if (!Number.isSafeInteger(params.limit) || params.limit < 1 || params.limit > 100) {
        throw new ValidationError("Inventory movement page size must be between 1 and 100");
    }
    if (params.startDate && !Number.isFinite(params.startDate.getTime())) {
        throw new ValidationError("Inventory movement start date is invalid");
    }
    if (params.endDate && !Number.isFinite(params.endDate.getTime())) {
        throw new ValidationError("Inventory movement end date is invalid");
    }
    if (params.startDate && params.endDate && params.startDate > params.endDate) {
        throw new ValidationError("Inventory movement start date must not be after end date");
    }

    const conditions: SQL[] = [];
    if (params.movementType && params.movementType !== "all") {
        conditions.push(eq(inventoryMovements.type, params.movementType));
    }
    if (search) {
        conditions.push(or(
            containsText(productVariants.sku, search),
            containsText(products.name, search),
        )!);
    }
    if (orderId) conditions.push(eq(inventoryMovements.orderId, orderId));
    if (locationId) conditions.push(eq(inventoryMovements.locationId, locationId));
    if (params.startDate) {
        conditions.push(sql`CAST(${inventoryMovements.createdAt} AS INTEGER) >= ${Math.floor(params.startDate.getTime() / 1000)}`);
    }
    if (params.endDate) {
        conditions.push(sql`CAST(${inventoryMovements.createdAt} AS INTEGER) <= ${Math.floor(params.endDate.getTime() / 1000)}`);
    }
    if (params.cursor) {
        const cursor = decodeInventoryMovementCursor(params.cursor);
        conditions.push(sql`(
            CAST(${inventoryMovements.createdAt} AS INTEGER) < ${cursor.createdAt}
            OR (
                CAST(${inventoryMovements.createdAt} AS INTEGER) = ${cursor.createdAt}
                AND ${inventoryMovements.id} < ${cursor.id}
            )
        )`);
    }

    const rows = await db
        .select({
            id: inventoryMovements.id,
            variantId: inventoryMovements.variantId,
            orderId: inventoryMovements.orderId,
            /** The short number merchants know the order by (#1073). */
            orderNumber: orders.orderNumber,
            type: inventoryMovements.type,
            quantity: inventoryMovements.quantity,
            previousStock: inventoryMovements.previousStock,
            newStock: inventoryMovements.newStock,
            notes: inventoryMovements.notes,
            createdBy: inventoryMovements.createdBy,
            actorDisplayName: adminUsers.name,
            ledgerVersion: inventoryMovements.ledgerVersion,
            pool: inventoryMovements.pool,
            reservationGeneration: inventoryMovements.reservationGeneration,
            stockVersionBefore: inventoryMovements.stockVersionBefore,
            stockVersionAfter: inventoryMovements.stockVersionAfter,
            stockDelta: inventoryMovements.stockDelta,
            previousReservedStock: inventoryMovements.previousReservedStock,
            newReservedStock: inventoryMovements.newReservedStock,
            reservedStockDelta: inventoryMovements.reservedStockDelta,
            previousPreorderStock: inventoryMovements.previousPreorderStock,
            newPreorderStock: inventoryMovements.newPreorderStock,
            preorderStockDelta: inventoryMovements.preorderStockDelta,
            createdAt: inventoryMovements.createdAt,
            locationId: inventoryMovements.locationId,
            locationName: inventoryLocations.name,
            variantSku: productVariants.sku,
            optionLabel: variantOptionLabelSql(productVariants.id),
            productName: products.name,
            // A merchant operation (adjustment, count, scan, licence keys) keeps
            // the location's own count before and after; read it from there.
            operationPayload: inventoryOperations.resultPayload,
        })
        .from(inventoryMovements)
        .leftJoin(inventoryOperations, eq(inventoryOperations.movementId, inventoryMovements.id))
        .leftJoin(inventoryLocations, eq(inventoryLocations.id, inventoryMovements.locationId))
        .leftJoin(productVariants, eq(productVariants.id, inventoryMovements.variantId))
        .leftJoin(products, eq(products.id, productVariants.productId))
        .leftJoin(adminUsers, eq(adminUsers.id, inventoryMovements.createdBy))
        .leftJoin(orders, eq(orders.id, inventoryMovements.orderId))
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(inventoryMovements.createdAt), desc(inventoryMovements.id))
        .limit(params.limit + 1)
        .all();

    const hasMore = rows.length > params.limit;
    const pageRows = rows.slice(0, params.limit);
    const movements = pageRows.map(({ actorDisplayName, operationPayload, ...row }) => ({
        ...row,
        ...movementLocationCounts(operationPayload, row.locationId),
        // An app's stock write names the app (`app:<id>`), never a removed admin.
        actorName: commandActorName(row.createdBy, actorDisplayName),
        actorType: commandActorType(row.createdBy, actorDisplayName),
    }));
    const last = pageRows.at(-1);

    return {
        movements,
        pageInfo: {
            limit: params.limit,
            hasMore,
            nextCursor: hasMore && last
                ? encodeInventoryMovementCursor({
                    createdAt: movementTimestampSeconds(last.createdAt),
                    id: last.id,
                })
                : null,
        },
    };
}

export async function getInventoryLedgerHealth(db: Database) {
    const result = await db.select({
        v2Rows: sql<number>`COALESCE(SUM(CASE WHEN ${inventoryMovements.ledgerVersion} = 2 THEN 1 ELSE 0 END), 0)`,
        v2Variants: sql<number>`COUNT(DISTINCT CASE WHEN ${inventoryMovements.ledgerVersion} = 2 THEN ${inventoryMovements.variantId} END)`,
        invalidV2Rows: sql<number>`COALESCE(SUM(CASE WHEN ${inventoryMovements.ledgerVersion} = 2 AND (
            ${inventoryMovements.pool} IS NULL
            OR ${inventoryMovements.pool} NOT IN ('regular', 'preorder', 'backorder')
            OR ${inventoryMovements.stockVersionBefore} IS NULL
            OR ${inventoryMovements.stockVersionAfter} <> ${inventoryMovements.stockVersionBefore} + 1
            OR ${inventoryMovements.stockDelta} IS NULL
            OR ${inventoryMovements.previousReservedStock} IS NULL
            OR ${inventoryMovements.newReservedStock} IS NULL
            OR ${inventoryMovements.reservedStockDelta} IS NULL
            OR ${inventoryMovements.previousPreorderStock} IS NULL
            OR ${inventoryMovements.newPreorderStock} IS NULL
            OR ${inventoryMovements.preorderStockDelta} IS NULL
            OR ${inventoryMovements.newStock} - ${inventoryMovements.previousStock} <> ${inventoryMovements.stockDelta}
            OR ${inventoryMovements.newReservedStock} - ${inventoryMovements.previousReservedStock} <> ${inventoryMovements.reservedStockDelta}
            OR ${inventoryMovements.newPreorderStock} - ${inventoryMovements.previousPreorderStock} <> ${inventoryMovements.preorderStockDelta}
        ) THEN 1 ELSE 0 END), 0)`,
    }).from(inventoryMovements).get();

    return result ?? { v2Rows: 0, v2Variants: 0, invalidV2Rows: 0 };
}

export async function getInventoryLabelVariants(
    db: Database,
    requestedVariantIds: readonly string[],
) {
    const variantIds = Array.from(new Set(
        requestedVariantIds.map((id) => id.trim()).filter(Boolean),
    ));
    if (variantIds.length === 0) {
        throw new ValidationError("Select at least one SKU to print labels.");
    }
    if (variantIds.length > INVENTORY_LABEL_VARIANT_LIMIT) {
        throw new ValidationError(
            `A label batch can contain at most ${INVENTORY_LABEL_VARIANT_LIMIT} SKUs.`,
        );
    }
    if (variantIds.some((id) => id.length > 100)) {
        throw new ValidationError("A selected SKU identity is invalid.");
    }

    const variantIdSet = JSON.stringify(variantIds);
    const currencyRead = readStoreCurrency(db);
    const rows = await db
        .select({
            id: productVariants.id,
            productId: productVariants.productId,
            productName: products.name,
            sku: productVariants.sku,
            optionLabel: variantOptionLabelSql(productVariants.id),
            priceMinor: productVariants.priceMinor,
            variantDiscountType: productVariants.discountType,
            variantDiscountBps: productVariants.discountBps,
            variantDiscountAmountMinor: productVariants.discountAmountMinor,
            productDiscountType: products.discountType,
            productDiscountBps: products.discountBps,
            productDiscountAmountMinor: products.discountAmountMinor,
            stock: productVariants.stock,
            reservedStock: productVariants.reservedStock,
            available: availableStockSql,
            barcode: productVariants.barcode,
            barcodeType: productVariants.barcodeType,
            trackInventory: productVariants.trackInventory,
        })
        .from(productVariants)
        .innerJoin(products, eq(products.id, productVariants.productId))
        .where(and(
            sql`${productVariants.id} IN (
                SELECT CAST(value AS TEXT) FROM json_each(${variantIdSet})
            )`,
            filterNull(productVariants.deletedAt),
            filterNull(products.deletedAt),
            operationalSkuRowPredicate(),
        ))
        .all();

    const rowById = new Map(rows.map((row) => [row.id, row]));
    const { decimalPlaces, priceIncrementMinor } = await currencyRead;
    return {
        variants: variantIds.flatMap((id) => {
            const row = rowById.get(id);
            if (!row) return [];
            const {
                priceMinor,
                variantDiscountType: _variantDiscountType,
                variantDiscountBps: _variantDiscountBps,
                variantDiscountAmountMinor: _variantDiscountAmountMinor,
                productDiscountType: _productDiscountType,
                productDiscountBps: _productDiscountBps,
                productDiscountAmountMinor: _productDiscountAmountMinor,
                ...variant
            } = row;
            return [{
                ...variant,
                price: fromMinor(priceMinor, decimalPlaces),
                effectivePrice: fromMinor(calculateInventoryLabelEffectivePriceMinor(row, priceIncrementMinor), decimalPlaces),
            }];
        }),
        missingVariantIds: variantIds.filter((id) => !rowById.has(id)),
    };
}

export async function getInventoryOverview(db: Database, params: {
    section: string;
    search: string;
    status: string;
    page: number;
    limit: number;
    alertStatus?: string;
    movementType?: string;
    movementOrderId?: string;
    movementStartDate?: Date;
    movementEndDate?: Date;
    movementCursor?: string;
    movementHealthOnly?: boolean;
    sort?: string;
    order?: string;
    /** Variants section: also return each SKU's on-hand at this location. */
    locationId?: string;
    /** Movements section: only movements at this location. */
    movementLocationId?: string;
}) {
    const { section, search, status, page, limit, alertStatus, movementType, sort, order } = params;

    if (!ALLOWED_INVENTORY_SECTIONS.has(section)) {
        throw new ValidationError("Invalid section parameter");
    }
    if (!ALLOWED_INVENTORY_STATUSES.has(status)) {
        throw new ValidationError("Invalid inventory status parameter");
    }
    if (alertStatus && !ALLOWED_ALERT_STATUSES.has(alertStatus)) {
        throw new ValidationError("Invalid alert status parameter");
    }
    if (movementType && !ALLOWED_MOVEMENT_TYPES.has(movementType)) {
        throw new ValidationError("Invalid movement type parameter");
    }
    if (sort && !ALLOWED_INVENTORY_SORTS.has(sort)) {
        throw new ValidationError("Invalid inventory sort parameter");
    }
    if (order && !ALLOWED_SORT_ORDERS.has(order)) {
        throw new ValidationError("Invalid inventory sort order parameter");
    }
    if (!Number.isSafeInteger(page) || page < 1) {
        throw new ValidationError("Inventory page must be a positive safe integer");
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw new ValidationError("Inventory page size must be between 1 and 100");
    }
    if (search.length > 120) {
        throw new ValidationError("Inventory search must be at most 120 characters");
    }
    if (!Number.isSafeInteger((page - 1) * limit)) {
        throw new ValidationError("Inventory page offset exceeds the safe integer range");
    }

    if (section === "variants") {
        return listInventoryVariants(db, {
            search,
            status: status as InventoryListStatus,
            sort: sort as InventoryListSort | undefined,
            order: order as "asc" | "desc" | undefined,
            page,
            limit,
            locationId: params.locationId,
        });
    }

    if (section === "movements") {
        if (params.movementHealthOnly) {
            return { ledgerHealth: await getInventoryLedgerHealth(db) };
        }
        return listInventoryMovements(db, {
            search,
            movementType,
            orderId: params.movementOrderId,
            locationId: params.movementLocationId,
            startDate: params.movementStartDate,
            endDate: params.movementEndDate,
            cursor: params.movementCursor,
            limit,
        });
    }

    if (section === "alerts") {
        return listRestockAlerts(db, { search, status: (alertStatus ?? "active") as AlertListStatus, page, limit });
    }
    throw new ValidationError("Invalid section parameter");
}

export async function adjustInventory(db: Database, variantId: string, payload: {
    operationKey: string;
    delta: number;
    reason: string;
    notes?: string;
    pool?: string;
    locationId?: string;
    /** The SKU's stockVersion the caller read; a change since refuses (409). */
    expectedStockVersion?: number;
}, adminUserId?: string, options: { readAfter?: InventoryReadAfter } = {}) {
    const parsedPayload = adjustInventorySchema.safeParse(payload);
    if (!parsedPayload.success) {
        throw new ValidationError(
            parsedPayload.error.issues[0]?.message ?? "Invalid stock adjustment",
        );
    }
    const { operationKey, pool, delta, reason, notes, locationId } = parsedPayload.data;
    return executeInventoryOperation(db, {
        operationKey,
        ...(payload.expectedStockVersion !== undefined ? { expectedStockVersion: payload.expectedStockVersion } : {}),
        operationType: "manual_adjustment",
        variantId,
        pool,
        mode: "relative",
        delta,
        reason,
        ...(notes ? { notes } : {}),
        ...(locationId ? { locationId } : {}),
    }, adminUserId, options.readAfter ? { readAfter: options.readAfter } : {});
}
