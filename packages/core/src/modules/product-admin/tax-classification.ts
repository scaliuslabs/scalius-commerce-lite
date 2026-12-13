// src/modules/product-admin/tax-classification.ts
// The tax class a product or SKU carries: the dashboard's classification list
// and the guarded change, committed under the product aggregate revision, and
// the app API's batch of target classes (`setTaxClassifications`).

import { buildBatchGuard, isBatchGuardError, type Database } from "@scalius/database/client";
import { productVariants, products, taxClasses } from "@scalius/database/schema";
import { AppError, ConflictError } from "@scalius/core/errors";
import { and, asc, desc, eq, isNull, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { containsText } from "../../utils/text-match";
import { inJsonArray } from "../../utils/in-json-array";
import { assertActiveTaxClass } from "../tax";
import { variantOptionLabelSql } from "../products";
import { executeProductAggregateMutationBatch } from "./aggregate-revision";

export type TaxClassificationKind = "product" | "variant";

const CLASSIFICATION_CONFLICT = "tax_classification_conflict";
const CLASSIFICATION_CONFLICT_MESSAGE = "Tax classification changed or the catalog item is unavailable. Reload and try again.";

export async function listTaxClassifications(db: Database, input: {
    kind: TaxClassificationKind;
    page: number;
    limit: number;
    search?: string;
}) {
    const offset = (input.page - 1) * input.limit;
    const search = input.search?.trim();
    if (input.kind === "product") {
        const where = and(
            isNull(products.deletedAt),
            search ? or(containsText(products.name, search), containsText(products.slug, search)) : undefined,
        );
        const [rows, totalRow] = await Promise.all([
            db.select({
                id: products.id,
                productId: products.id,
                productName: products.name,
                label: products.name,
                sku: sql<string | null>`NULL`,
                taxClassId: products.taxClassId,
                taxClassName: taxClasses.name,
                version: products.taxClassificationVersion,
                aggregateRevision: products.aggregateRevision,
            }).from(products).leftJoin(taxClasses, eq(products.taxClassId, taxClasses.id))
                .where(where).orderBy(desc(products.updatedAt), asc(products.id)).limit(input.limit).offset(offset),
            db.select({ count: sql<number>`count(*)` }).from(products).where(where).get(),
        ]);
        return { items: rows.map((row) => ({ ...row, kind: "product" as const })), total: totalRow?.count ?? 0 };
    }

    const where = and(
        isNull(productVariants.deletedAt),
        isNull(products.deletedAt),
        search ? or(
            containsText(products.name, search),
            containsText(productVariants.sku, search),
            containsText(variantOptionLabelSql(productVariants.id), search),
        ) : undefined,
    );
    const [rows, totalRow] = await Promise.all([
        db.select({
            id: productVariants.id,
            productId: products.id,
            productName: products.name,
            label: sql<string>`trim(${products.name} || CASE WHEN ${variantOptionLabelSql(productVariants.id)} <> '' THEN ' · ' || ${variantOptionLabelSql(productVariants.id)} ELSE '' END)`,
            sku: productVariants.sku,
            taxClassId: productVariants.taxClassId,
            taxClassName: taxClasses.name,
            version: productVariants.taxClassificationVersion,
            aggregateRevision: products.aggregateRevision,
        }).from(productVariants).innerJoin(products, eq(productVariants.productId, products.id))
            .leftJoin(taxClasses, eq(productVariants.taxClassId, taxClasses.id))
            .where(where).orderBy(desc(productVariants.updatedAt), asc(productVariants.id)).limit(input.limit).offset(offset),
        db.select({ count: sql<number>`count(*)` }).from(productVariants)
            .innerJoin(products, eq(productVariants.productId, products.id)).where(where).get(),
    ]);
    return { items: rows.map((row) => ({ ...row, kind: "variant" as const })), total: totalRow?.count ?? 0 };
}

interface ClassificationWrite {
    kind: TaxClassificationKind;
    id: string;
    productId: string;
    taxClassId: string | null;
    /** The product's or SKU's classification version it was read at. */
    expectedVersion: number;
}

/**
 * The guarded class change of one product or SKU: its classification version
 * must still be `expectedVersion` and the row live.
 */
function classificationWrites(db: Database, target: ClassificationWrite): BatchItem<"sqlite">[] {
    if (target.kind === "product") {
        return [
            buildBatchGuard(db, sql`EXISTS (
                SELECT 1 FROM ${products}
                WHERE ${products.id} = ${target.id}
                  AND ${products.taxClassificationVersion} = ${target.expectedVersion}
                  AND ${products.deletedAt} IS NULL
            )`, CLASSIFICATION_CONFLICT),
            db.update(products).set({
                taxClassId: target.taxClassId,
                taxClassificationVersion: sql`${products.taxClassificationVersion} + 1`,
                updatedAt: sql`unixepoch()`,
            }).where(and(eq(products.id, target.id), isNull(products.deletedAt)))
                .returning({ id: products.id, taxClassId: products.taxClassId, version: products.taxClassificationVersion }),
        ];
    }
    return [
        buildBatchGuard(db, sql`EXISTS (
            SELECT 1 FROM ${productVariants}
            WHERE ${productVariants.id} = ${target.id}
              AND ${productVariants.productId} = ${target.productId}
              AND ${productVariants.taxClassificationVersion} = ${target.expectedVersion}
              AND ${productVariants.deletedAt} IS NULL
        )`, CLASSIFICATION_CONFLICT),
        db.update(productVariants).set({
            taxClassId: target.taxClassId,
            taxClassificationVersion: sql`${productVariants.taxClassificationVersion} + 1`,
            updatedAt: sql`unixepoch()`,
        }).where(and(eq(productVariants.id, target.id), isNull(productVariants.deletedAt)))
            .returning({ id: productVariants.id, taxClassId: productVariants.taxClassId, version: productVariants.taxClassificationVersion }),
    ];
}

/** Commits one change inside the product's aggregate batch: the written row and the product's new revision. */
async function commitClassification(db: Database, target: ClassificationWrite, expectedAggregateRevision: number) {
    try {
        const result = await executeProductAggregateMutationBatch(db, target.productId, expectedAggregateRevision, classificationWrites(db, target));
        const row = (result.mutationResults[1] as Array<{ id: string; taxClassId: string | null; version: number }> | undefined)?.[0];
        if (row) return { ...row, kind: target.kind, aggregateRevision: result.aggregateRevision };
    } catch (error) {
        if (isBatchGuardError(error, CLASSIFICATION_CONFLICT)) throw new ConflictError(CLASSIFICATION_CONFLICT_MESSAGE);
        throw error;
    }
    throw new ConflictError(CLASSIFICATION_CONFLICT_MESSAGE);
}

export async function updateTaxClassification(db: Database, input: {
    kind: TaxClassificationKind;
    id: string;
    taxClassId: string | null;
    expectedVersion: number;
    expectedAggregateRevision: number;
}) {
    await assertActiveTaxClass(db, input.taxClassId, "Tax class");
    let productId = input.id;
    if (input.kind === "variant") {
        const variant = await db
            .select({ productId: productVariants.productId })
            .from(productVariants)
            .where(and(eq(productVariants.id, input.id), isNull(productVariants.deletedAt)))
            .get();
        if (!variant) throw new ConflictError(CLASSIFICATION_CONFLICT_MESSAGE);
        productId = variant.productId;
    }
    return commitClassification(db, { ...input, productId }, input.expectedAggregateRevision);
}

// ── The app API: classifications as a resource ─────────────────────────────

/** A product's or SKU's tax class as the app API reads it. */
export interface TaxClassificationRecord {
    kind: TaxClassificationKind;
    /** The product's id, or the SKU's. */
    id: string;
    productId: string;
    /** Null: a product uses the store's default class, a SKU its product's class. */
    taxClassId: string | null;
    /** The product's aggregate revision (a SKU's is its product's). */
    revision: number;
    updatedAt: Date;
}

/** Live products (kind `product`) or SKUs of live products (kind `variant`) by id, in the order asked. */
export async function readTaxClassifications(db: Database, kind: TaxClassificationKind, ids: readonly string[]): Promise<TaxClassificationRecord[]> {
    if (ids.length === 0) return [];
    const rows = kind === "product"
        ? await db.select({
            id: products.id,
            productId: products.id,
            taxClassId: products.taxClassId,
            revision: products.aggregateRevision,
            updatedAt: products.updatedAt,
        }).from(products).where(and(inJsonArray(products.id, ids), sql`+${products.deletedAt} IS NULL`))
        : await db.select({
            id: productVariants.id,
            productId: productVariants.productId,
            taxClassId: productVariants.taxClassId,
            revision: products.aggregateRevision,
            updatedAt: productVariants.updatedAt,
        }).from(productVariants).innerJoin(products, eq(products.id, productVariants.productId))
            .where(and(inJsonArray(productVariants.id, ids), sql`+${productVariants.deletedAt} IS NULL`, sql`+${products.deletedAt} IS NULL`));
    const byId = new Map(rows.map((row) => [row.id, row]));
    return ids.flatMap((id) => {
        const row = byId.get(id);
        return row ? [{ kind, id: row.id, productId: row.productId, taxClassId: row.taxClassId ?? null, revision: row.revision, updatedAt: row.updatedAt }] : [];
    });
}

/** One target of `setTaxClassifications`. */
export interface TaxClassificationTarget {
    productId: string;
    /** A SKU of the product; null or absent: the product itself. */
    variantId?: string | null;
    /** An active tax class, or null (the store default for a product, the product's class for a SKU). */
    taxClassId: string | null;
    /** The product's revision the caller read; absent: whatever it is now (a target-state set). */
    expectedRevision?: number;
}

export type TaxClassificationResult =
    | { outcome: "updated" | "unchanged"; classification: TaxClassificationRecord; error: null }
    | { outcome: "failed"; classification: null; error: { code: string; message: string } };

type Settled =
    | { kind: TaxClassificationKind; id: string; outcome: "updated" | "unchanged" }
    | { error: { code: string; message: string } };

/**
 * Sets each target's tax class in request order, one product aggregate write
 * per change; a refused target (an unknown or deleted class, product or SKU, a
 * stale `expectedRevision`) never stops the others. A target already in its
 * class writes nothing (`unchanged`), so a repeat changes nothing. D1 calls:
 * one batched read up front, one batch per change, two reads at the end.
 */
export async function setTaxClassifications(db: Database, targets: readonly TaxClassificationTarget[]): Promise<TaxClassificationResult[]> {
    const classIds = [...new Set(targets.flatMap((target) => target.taxClassId ? [target.taxClassId] : []))];
    const productIds = [...new Set(targets.map((target) => target.productId))];
    const variantIds = [...new Set(targets.flatMap((target) => target.variantId ? [target.variantId] : []))];
    const [classRows, productRows, variantRows] = await db.batch([
        db.select({ id: taxClasses.id }).from(taxClasses).where(and(inJsonArray(taxClasses.id, classIds), sql`+${taxClasses.deletedAt} IS NULL`)),
        db.select({
            id: products.id,
            taxClassId: products.taxClassId,
            version: products.taxClassificationVersion,
            revision: products.aggregateRevision,
        }).from(products).where(and(inJsonArray(products.id, productIds), sql`+${products.deletedAt} IS NULL`)),
        db.select({
            id: productVariants.id,
            productId: productVariants.productId,
            taxClassId: productVariants.taxClassId,
            version: productVariants.taxClassificationVersion,
        }).from(productVariants).where(and(inJsonArray(productVariants.id, variantIds), sql`+${productVariants.deletedAt} IS NULL`)),
    ]);
    const activeClasses = new Set(classRows.map((row) => row.id));
    // `readRevision`: the revision before this call, which every target's expectedRevision names.
    const productById = new Map(productRows.map((row) => [row.id, { ...row, readRevision: row.revision }]));
    const variantById = new Map(variantRows.map((row) => [row.id, { ...row }]));

    const settled: Settled[] = [];
    for (const target of targets) {
        const fail = (code: string, message: string) => settled.push({ error: { code, message } });
        if (target.taxClassId && !activeClasses.has(target.taxClassId)) {
            fail("validation_error", "Tax class is not an active tax class.");
            continue;
        }
        const product = productById.get(target.productId);
        const variant = target.variantId ? variantById.get(target.variantId) : undefined;
        if (!product || (target.variantId && (!variant || variant.productId !== product.id))) {
            fail("not_found", target.variantId ? "SKU not found on this product." : "Product not found.");
            continue;
        }
        if (target.expectedRevision !== undefined && target.expectedRevision !== product.readRevision) {
            fail("product_revision_conflict", "The product changed since its revision was read. Read it again, then retry.");
            continue;
        }
        const kind: TaxClassificationKind = variant ? "variant" : "product";
        const row = variant ?? product;
        if ((row.taxClassId ?? null) === target.taxClassId) {
            settled.push({ kind, id: row.id, outcome: "unchanged" });
            continue;
        }
        try {
            const written = await commitClassification(db, {
                kind,
                id: row.id,
                productId: product.id,
                taxClassId: target.taxClassId,
                expectedVersion: row.version,
            }, product.revision);
            // A later target of the same product builds on this write (its expectedRevision still names readRevision).
            product.revision = written.aggregateRevision;
            row.version = written.version;
            row.taxClassId = written.taxClassId;
            settled.push({ kind, id: row.id, outcome: "updated" });
        } catch (error) {
            if (!(error instanceof AppError) || error.status >= 500) throw error;
            fail(error.code, error.message);
        }
    }

    const idsOf = (kind: TaxClassificationKind) => settled.flatMap((each) => "kind" in each && each.kind === kind ? [each.id] : []);
    const [productRecords, variantRecords] = await Promise.all([
        readTaxClassifications(db, "product", idsOf("product")),
        readTaxClassifications(db, "variant", idsOf("variant")),
    ]);
    const records = new Map([...productRecords, ...variantRecords].map((record) => [`${record.kind}:${record.id}`, record]));
    return settled.map((each): TaxClassificationResult => {
        if ("error" in each) return { outcome: "failed", classification: null, error: each.error };
        const classification = records.get(`${each.kind}:${each.id}`);
        if (!classification) return { outcome: "failed", classification: null, error: { code: "not_found", message: "The catalog item was removed while it was classified." } };
        return { outcome: each.outcome, classification, error: null };
    });
}
