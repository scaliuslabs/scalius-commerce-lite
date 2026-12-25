// The sample catalog (store setup's optional last step, Bangladesh first):
// reads DummyJSON's placeholder products and hands the dashboard ordinary
// product import items (@scalius/shared/store-transfer/sample-catalog). The
// dashboard sends them back through the sample import below, which is the
// product import and its image import (the same validation, permissions,
// budgets and idempotency as a merchant's file) plus one record: the
// products it created.
//
// Which products are samples is that record, never a guess from SKUs or
// names: a `system_kv` row per created product (`sample-product:<id>`)
// holding the aggregate revision the sample import itself left it at. A
// product whose revision moved since (the merchant edited it) is the
// merchant's own: the setup guide counts it, and removing the sample keeps
// it. Every read of the record is bounded by the rows the sample import
// wrote (at most SAMPLE_CATALOG_MAX per run), never by the catalogue.
import { and, asc, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { products, systemKv } from "@scalius/database/schema";
import {
    SAMPLE_CATALOG_CURRENCY,
    SAMPLE_CATALOG_SOURCE_URL,
    isSampleImportItem,
    parseSampleSource,
    sampleCatalogItems,
} from "@scalius/shared/store-transfer/sample-catalog";
import type { ProductImageBatch, ProductImportItem } from "@scalius/shared/store-transfer/products";
import { readLimitedResponseText } from "@scalius/shared/request-body-limit";
import { AppError, ServiceUnavailableError, ValidationError } from "../../errors";
import { providerFetch } from "../../integrations/provider-fetch";
import { bulkDeleteProducts } from "../product-admin";
import { currencyDocument } from "../settings";
import {
    importProductImages,
    importProducts,
    type ImportBudget,
    type ProductImageImportResponse,
    type ProductImageImportResult,
    type ProductImportContext,
    type ProductImportResponse,
    type RemoteMediaImporter,
} from "../store-transfer";

/** The source read's deadline: the staff request waits for it. */
export const SAMPLE_CATALOG_TIMEOUT_MS = 10_000;
/** The most the source's answer may hold (the whole list is about 150 KB). */
export const SAMPLE_CATALOG_MAX_BYTES = 1024 * 1024;
/** Sample records gone through per removal call (one product trash batch; the dashboard calls again for the rest). */
export const SAMPLE_TRASH_SLICE = 25;
/** The refusal code when the store's currency is not the sample's. */
export const SAMPLE_CATALOG_CURRENCY_REFUSED = "sample_catalog_currency";
/** The `system_kv` key prefix of the sample import's record: `sample-product:<productId>` -> its revision. */
export const SAMPLE_PRODUCT_KEY_PREFIX = "sample-product:";

const UNAVAILABLE = "The sample products could not be loaded right now. Try again in a minute, or skip this step.";
const NOT_A_SAMPLE = "This product is not one the sample import added, or it was edited since: its photos are left to you.";
/** ":" + 1: every record key sorts between the prefix and this, so a range reads only the record. */
const KEY_END = `${SAMPLE_PRODUCT_KEY_PREFIX.slice(0, -1)};`;
const KEY_PRODUCT_START = SAMPLE_PRODUCT_KEY_PREFIX.length + 1;
const keyOf = (productId: string) => `${SAMPLE_PRODUCT_KEY_PREFIX}${productId}`;
const inRecord = and(gt(systemKv.key, SAMPLE_PRODUCT_KEY_PREFIX), lt(systemKv.key, KEY_END))!;
const recordedProductId = sql`substr(${systemKv.key}, ${sql.raw(String(KEY_PRODUCT_START))})`;
/** The product is as the sample import left it. */
const unedited = sql`${systemKv.value} = CAST(${products.aggregateRevision} AS TEXT)`;

/**
 * The SQL condition "this product (the outer `products` row) is a sample the
 * merchant has not edited": one primary-key read of its record.
 */
export function sampleProductSql() {
    return sql`EXISTS (SELECT 1 FROM ${systemKv} AS sample_record
        WHERE sample_record.key = ${SAMPLE_PRODUCT_KEY_PREFIX} || ${products.id}
          AND sample_record.value = CAST(${products.aggregateRevision} AS TEXT))`;
}

/** The SQL count of live, unedited sample products, up to `cap`: a range of the record, each a product primary-key read. */
export function sampleProductCountSql(cap: number) {
    return sql<number>`(SELECT COUNT(*) FROM (
        SELECT 1 FROM ${systemKv} JOIN ${products} ON ${products.id} = ${recordedProductId}
        WHERE ${inRecord} AND ${products.deletedAt} IS NULL AND ${unedited}
        LIMIT ${cap}
    ) AS sample_rows)`;
}

export interface SampleCatalog {
    items: ProductImportItem[];
    currencyCode: string;
}

/**
 * The sample catalog's import items. The store must sell in taka (the
 * sample's prices are whole taka); any other currency is a 409. The source
 * being slow, down, too large or unreadable is a 503 that says to skip the step.
 */
export async function readSampleCatalog(db: Database, fetcher?: typeof fetch): Promise<SampleCatalog> {
    const currency = await currencyDocument.read(db);
    if (currency.currencyCode !== SAMPLE_CATALOG_CURRENCY) {
        throw new AppError(409, SAMPLE_CATALOG_CURRENCY_REFUSED, `Sample products are priced in ${SAMPLE_CATALOG_CURRENCY}; this store sells in ${currency.currencyCode}.`);
    }
    let response: Response;
    try {
        response = await providerFetch(SAMPLE_CATALOG_SOURCE_URL, {
            method: "GET",
            headers: { Accept: "application/json" },
            // Workers support only follow and manual: a redirect is a non-2xx answer here.
            redirect: "manual",
        }, { timeoutMs: SAMPLE_CATALOG_TIMEOUT_MS, withinRequest: true, ...(fetcher ? { fetcher } : {}) });
    } catch {
        // Slow, down or refused (a timeout is ProviderTimeoutError): the step can be skipped.
        throw new ServiceUnavailableError(UNAVAILABLE);
    }
    if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new ServiceUnavailableError(UNAVAILABLE);
    }
    let body: unknown;
    try {
        // Counted as it streams: a source answering more than the cap is never buffered whole.
        body = JSON.parse(await readLimitedResponseText(response, SAMPLE_CATALOG_MAX_BYTES));
    } catch {
        throw new ServiceUnavailableError(UNAVAILABLE);
    }
    const items = sampleCatalogItems(parseSampleSource(body));
    if (items.length === 0) throw new ServiceUnavailableError(UNAVAILABLE);
    return { items, currencyCode: currency.currencyCode };
}

/**
 * Creates sample products through the product import (mode create) and
 * records each one it created, at the revision the import left it. Only the
 * sample catalog's own items are taken. An item the store already has (its
 * SKU or name matches a product) is skipped and not recorded: it may be the
 * merchant's.
 */
export async function importSampleProducts(
    db: Database,
    items: readonly ProductImportItem[],
    context: ProductImportContext = {},
): Promise<ProductImportResponse> {
    if (!items.every(isSampleImportItem)) {
        throw new ValidationError("Only the sample catalog's own items can be added as sample products. Import other products with the product import.");
    }
    const response = await importProducts(db, { mode: "create", dryRun: false, items: [...items] }, context);
    const created = response.results.flatMap((result) =>
        result.status === "created" && result.productId && result.aggregateRevision !== null
            ? [{ key: keyOf(result.productId), value: String(result.aggregateRevision), expiresAt: null }]
            : []);
    // Three bound values a row: 30 rows stay under D1's 100.
    for (let start = 0; start < created.length; start += 30) {
        await db.insert(systemKv).values(created.slice(start, start + 30)).onConflictDoUpdate({
            target: systemKv.key,
            set: { value: sql`excluded.value`, expiresAt: sql`excluded.expires_at` },
        });
    }
    return response;
}

/** The live, unedited sample products among `productIds`, with their revisions. */
async function uneditedSamples(db: Database, productIds: readonly string[]): Promise<Map<string, number>> {
    const ids = [...new Set(productIds)];
    if (ids.length === 0) return new Map();
    const rows = await db.select({ id: products.id, revision: products.aggregateRevision })
        .from(systemKv)
        .innerJoin(products, eq(products.id, recordedProductId))
        .where(and(inArray(systemKv.key, ids.map(keyOf)), isNull(products.deletedAt), unedited))
        .all();
    return new Map(rows.map((row) => [row.id, row.revision]));
}

/**
 * Attaches photos to sample products through the image import, only to
 * products the sample import created and nobody has edited since; any other
 * product is answered failed and left untouched. A product the photos were
 * attached to keeps counting as unedited only when the attach was the one
 * write since (its revision moved by exactly one): a merchant's save in
 * between makes it the merchant's.
 */
export async function importSamplePhotos(
    db: Database,
    batch: ProductImageBatch,
    options: { importMedia: RemoteMediaImporter; budget?: ImportBudget },
): Promise<ProductImageImportResponse> {
    const samples = await uneditedSamples(db, batch.items.map((item) => item.productId));
    const own = batch.items.filter((item) => samples.has(item.productId));
    const imported = own.length > 0
        ? await importProductImages(db, { items: own }, options)
        : { results: [], stoppedEarly: false };
    const byProduct = new Map(imported.results.map((result) => [result.productId, result]));
    for (const result of imported.results) {
        const before = samples.get(result.productId);
        if (before === undefined || result.aggregateRevision !== before + 1) continue;
        await db.update(systemKv)
            .set({ value: String(result.aggregateRevision) })
            .where(and(eq(systemKv.key, keyOf(result.productId)), eq(systemKv.value, String(before))));
    }
    const results = batch.items.map((item): ProductImageImportResult => byProduct.get(item.productId) ?? {
        productId: item.productId,
        aggregateRevision: null,
        error: NOT_A_SAMPLE,
        images: item.images.map((image) => ({ url: image.url, status: "failed", mediaId: null, message: NOT_A_SAMPLE })),
    });
    return { results, stoppedEarly: imported.stoppedEarly };
}

/** How many live, unedited sample products the store has, up to `cap`. */
export async function countSampleProducts(db: Database, cap = 1000): Promise<number> {
    const row = await db
        .select({ count: sampleProductCountSql(cap) })
        .from(sql`(SELECT 1 AS one) AS sample_count`)
        .get();
    return Number(row?.count ?? 0);
}

export interface SampleTrashResult {
    /** Sample products moved to the trash by this call. */
    trashed: number;
    /** Sample products the merchant edited since: kept as the merchant's own, no longer samples. */
    kept: number;
    /** Sample records still to go through (call again while above zero). */
    remaining: number;
}

/**
 * Goes through the next slice of the sample record: an unedited sample
 * product moves to the trash (restorable from Products → Trash), an edited
 * one is kept as the merchant's own, one already gone is forgotten. Every
 * record in the slice is settled, so each call makes progress. A product the
 * merchant saves between this read and the trash write is kept too: the
 * trash batch is refused as a whole (one revision guard per product), so the
 * changed products are found, kept, and the rest trashed again.
 */
export async function trashSampleProducts(db: Database): Promise<SampleTrashResult> {
    const slice = await db
        .select({
            key: systemKv.key,
            value: systemKv.value,
            productId: products.id,
            revision: products.aggregateRevision,
            deletedAt: products.deletedAt,
        })
        .from(systemKv)
        .leftJoin(products, eq(products.id, recordedProductId))
        .where(inRecord)
        .orderBy(asc(systemKv.key))
        .limit(SAMPLE_TRASH_SLICE)
        .all();
    let claims = slice.flatMap((row) =>
        row.productId && row.deletedAt === null && row.value === String(row.revision)
            ? [{ id: row.productId, expectedAggregateRevision: row.revision! }]
            : []);
    let kept = slice.filter((row) => row.productId && row.deletedAt === null && row.value !== String(row.revision)).length;
    let trashed = 0;
    for (let attempt = 0; claims.length > 0; attempt += 1) {
        try {
            const result = await bulkDeleteProducts(db, claims, false);
            trashed = result.outcomes.filter((outcome) => outcome.status === "trashed").length;
            break;
        } catch (error) {
            // Refused as a whole: keep the products that changed since the read, trash the rest.
            const current = await db.select({ id: products.id, revision: products.aggregateRevision, deletedAt: products.deletedAt })
                .from(products)
                .where(inArray(products.id, claims.map((claim) => claim.id)))
                .all();
            const now = new Map(current.map((row) => [row.id, row]));
            const still = claims.filter((claim) => {
                const row = now.get(claim.id);
                return row !== undefined && row.deletedAt === null && row.revision === claim.expectedAggregateRevision;
            });
            if (still.length === claims.length || attempt >= 2) throw error;
            kept += claims.filter((claim) => {
                const row = now.get(claim.id);
                return row !== undefined && row.deletedAt === null;
            }).length - still.length;
            claims = still;
        }
    }
    if (slice.length > 0) {
        await db.delete(systemKv).where(inArray(systemKv.key, slice.map((row) => row.key)));
    }
    const left = await db.select({ count: sql<number>`COUNT(*)` }).from(systemKv).where(inRecord).get();
    return { trashed, kept, remaining: Number(left?.count ?? 0) };
}
