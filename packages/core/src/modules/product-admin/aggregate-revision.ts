import { products, productVariants } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import {
    buildBatchGuard,
    holdRow,
    holdRows,
    isBatchGuardError,
    safeBatch,
} from "@scalius/database/client";
import { registeredSnapshotWrites } from "@scalius/database/provider";
import { writtenTable } from "@scalius/database/read-observer";
import type { BatchItem } from "drizzle-orm/batch";
import { eq, sql, type SQL } from "drizzle-orm";
import { AppError, ConflictError } from "@scalius/core/errors";
import {
  catalogProjectionRefreshStatements,
  rethrowDigitalStockRuleViolation,
} from "../products";
import {
  inventoryLocationErrorFrom,
  isInventoryLevelShortfallError,
  isInventoryLocationRequiredError,
} from "../inventory";
import { inJsonArray } from "../../utils/in-json-array";
import { rethrowGoneReference } from "../../utils/live-refs";
import { productRuleGuards, rethrowProductRuleViolation } from "./sellable-price";

export const PRODUCT_AGGREGATE_REVISION_CONFLICT =
    "product_aggregate_revision_conflict";

export type ProductAggregateRevisionResult = {
    aggregateRevision: number;
};

export type ProductAggregateLifecycle = "active" | "trashed";

export class ProductRevisionConflictError extends AppError {
    constructor(expectedRevision: number, currentRevision: number | null) {
        super(
            409,
            "product_revision_conflict",
            "This product changed while you were editing. Reload the latest product and try again.",
            { expectedRevision, currentRevision },
        );
        this.name = "ProductRevisionConflictError";
    }
}

export class ProductStateConflictError extends AppError {
    constructor(requiredState: ProductAggregateLifecycle) {
        super(
            409,
            "product_state_conflict",
            requiredState === "active"
                ? "This product is no longer active. Return to products and reload."
                : "This product is not in trash. Return to products and reload.",
            { requiredState },
        );
        this.name = "ProductStateConflictError";
    }
}

/**
 * A zero-row UPDATE does not make an atomic batch fail. This guard deliberately
 * raises the provider-neutral batch-guard error when the expected revision is
 * stale, so every later statement in the same batch is rolled back atomically.
 */
export function buildProductAggregateRevisionGuard(
    db: Database,
    productId: string,
    expectedAggregateRevision: number,
    requiredState: ProductAggregateLifecycle = "active",
): BatchItem<"sqlite"> {
    return buildBatchGuard(db, sql`EXISTS (
            SELECT 1 FROM ${products}
            WHERE ${products.id} = ${productId}
              AND ${products.aggregateRevision} = ${expectedAggregateRevision}
              AND ${requiredState === "active"
                ? sql`${products.deletedAt} IS NULL`
                : sql`${products.deletedAt} IS NOT NULL`}
        )`, PRODUCT_AGGREGATE_REVISION_CONFLICT);
}

/**
 * A product with options sells only its option SKUs, so its product-level
 * price is not the merchant's to edit: the server keeps it equal to the lowest
 * active option SKU price. A product without options keeps `fallback` (the
 * merchant's price, mirrored onto its hidden default SKU).
 */
export function productPriceMinorSql(productId: string, fallback: SQL | number): SQL<number> {
    return sql<number>`COALESCE((
        SELECT MIN(${productVariants.priceMinor}) FROM ${productVariants}
        WHERE ${productVariants.productId} = ${productId}
          AND ${productVariants.deletedAt} IS NULL
          AND ${productVariants.isDefault} = 0
          AND trim(coalesce(${productVariants.optionCombinationKey}, '')) <> ''
    ), ${fallback})`;
}

/**
 * The rows a write of these products decides on, held first: their SKUs when
 * one of its statements changes some, in the order an order takes them, then
 * the products, which an order takes last (at its commit). Every other write
 * of a product's own facts holds the product too, so what the batch reads of
 * its options, prices and SKUs is final. `otherSkus`: SKUs of other products
 * the write decides on (a kit's items).
 */
async function productWriteHolds(
    db: Database,
    productIds: readonly string[],
    statements: readonly unknown[],
    otherSkus: readonly string[],
): Promise<BatchItem<"sqlite">[]> {
    const writesSkus = statements.some((statement) => {
        const text = (statement as { toSQL?(): { sql: string } }).toSQL?.().sql ?? "";
        return writtenTable(text) === "product_variants" && !/^\s*insert/i.test(text);
    });
    const ofProducts = inJsonArray(productVariants.productId, productIds);
    const skus = !writesSkus ? holdRows(db, productVariants, otherSkus)
        : registeredSnapshotWrites(db)
            ? holdRows(db, productVariants, [...otherSkus, ...(await db.select({ id: productVariants.id }).from(productVariants).where(ofProducts)).map((sku) => sku.id)])
            : [holdRow(db, productVariants, ofProducts)];
    return [...skus, ...holdRows(db, products, productIds)];
}

/** One batch that writes these products, behind their holds (`productWriteHolds`); the statements' own results. */
export async function writeProducts(db: Database, productIds: readonly string[], statements: readonly unknown[], otherSkus: readonly string[] = []): Promise<unknown[]> {
    const holds = await productWriteHolds(db, productIds, statements, otherSkus);
    try {
        return (await safeBatch(db, [...holds, ...statements] as never) as unknown[]).slice(holds.length);
    } catch (error) {
        rethrowGoneReference(error);
        throw error;
    }
}

/**
 * Must be included exactly once in the guarded aggregate mutation batch. It
 * runs after the batch's SKU writes, so it also re-derives an optioned
 * product's price from the SKUs those writes left.
 */
export function buildProductAggregateRevisionBump(
    db: Database,
    productId: string,
): BatchItem<"sqlite"> {
    return db
        .update(products)
        .set({
            aggregateRevision: sql`${products.aggregateRevision} + 1`,
            priceMinor: productPriceMinorSql(productId, sql`${products.priceMinor}`),
            updatedAt: sql`unixepoch()`,
        })
        .where(sql`${products.id} = ${productId}`)
        .returning({ aggregateRevision: products.aggregateRevision });
}

export function isProductAggregateRevisionConflict(error: unknown): boolean {
    return isBatchGuardError(error, PRODUCT_AGGREGATE_REVISION_CONFLICT);
}

/**
 * Translates only a genuinely stale aggregate guard. Other malformed-JSON
 * sentinels (for example a SKU stock-version guard) retain their own error.
 */
export async function rethrowProductAggregateRevisionConflictIfStale(
    db: Database,
    productId: string,
    expectedRevision: number,
    error: unknown,
    requiredState: ProductAggregateLifecycle = "active",
): Promise<never> {
    if (isProductAggregateRevisionConflict(error)) {
        const current = await db
            .select({
                aggregateRevision: products.aggregateRevision,
                deletedAt: products.deletedAt,
            })
            .from(products)
            .where(eq(products.id, productId))
            .get();
        if (current?.aggregateRevision !== expectedRevision) {
            throw new ProductRevisionConflictError(
                expectedRevision,
                current?.aggregateRevision ?? null,
            );
        }
        const stateMatches = requiredState === "active"
            ? current.deletedAt === null
            : current.deletedAt !== null;
        if (!stateMatches) throw new ProductStateConflictError(requiredState);
    }
    throw error;
}

export function readProductAggregateRevisionResult(
    rows: unknown,
): ProductAggregateRevisionResult {
    const result = Array.isArray(rows) ? rows[0] : undefined;
    if (
        !result
        || typeof result !== "object"
        || typeof (result as { aggregateRevision?: unknown }).aggregateRevision !== "number"
    ) {
        throw new ConflictError(
            "The product change could not be confirmed. Reload the latest product and try again.",
        );
    }
    return result as ProductAggregateRevisionResult;
}

/**
 * What closes every guarded product write, after its own statements: the
 * revision bump (first, so its row is the write's new revision), the gift-card
 * rules guard and the catalogue projections' refresh. A batch that commits a
 * product write with other work (a stock command's document writes) ends with
 * it too.
 */
export function productAggregateMutationTail(db: Database, productId: string): BatchItem<"sqlite">[] {
    return [
        buildProductAggregateRevisionBump(db, productId),
        // Gift cards stay digital, untracked and undiscounted; an active product stays priced above 0.
        ...productRuleGuards(db, productId),
        // The catalogue projections read this batch's own writes.
        ...catalogProjectionRefreshStatements(db, [productId]),
    ] as BatchItem<"sqlite">[];
}

export async function executeProductAggregateMutationBatch(
    db: Database,
    productId: string,
    expectedAggregateRevision: number,
    mutationStatements: BatchItem<"sqlite">[],
    requiredState: ProductAggregateLifecycle = "active",
    otherSkus: readonly string[] = [],
): Promise<{
    mutationResults: unknown[];
    aggregateRevision: number;
}> {
    try {
        const results = await writeProducts(db, [productId], [
            buildProductAggregateRevisionGuard(
                db,
                productId,
                expectedAggregateRevision,
                requiredState,
            ),
            ...mutationStatements,
            ...productAggregateMutationTail(db, productId),
        ], otherSkus);
        const revision = readProductAggregateRevisionResult(results[1 + mutationStatements.length]);
        return {
            mutationResults: results.slice(1, 1 + mutationStatements.length),
            aggregateRevision: revision.aggregateRevision,
        };
    } catch (error) {
        rethrowProductRuleViolation(error);
        // A SKU that turned digital or lost tracking under a concurrent write.
        rethrowDigitalStockRuleViolation(error);
        // Editor stock edits apply at the default location; it may hold
        // fewer units than the edit removes when stock sits elsewhere.
        if (isInventoryLevelShortfallError(error) || isInventoryLocationRequiredError(error)) {
            throw inventoryLocationErrorFrom(error, "The default location");
        }
        return rethrowProductAggregateRevisionConflictIfStale(
            db,
            productId,
            expectedAggregateRevision,
            error,
            requiredState,
        );
    }
}
