// The sample catalog (store setup's optional last step, Bangladesh first):
// reads DummyJSON's placeholder products and hands the dashboard ordinary
// product import items (@scalius/shared/store-transfer/sample-catalog). The
// dashboard writes them through the product import and its image import,
// so the sample catalog has no write path of its own: the same validation,
// permissions, budgets and idempotency as a merchant's file. Removing the
// sample moves every product whose live SKUs are all samples to the trash,
// a slice at a time, under each product's aggregate revision.
import { sql } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { products, productVariants } from "@scalius/database/schema";
import {
    SAMPLE_CATALOG_CURRENCY,
    SAMPLE_CATALOG_SOURCE_URL,
    SAMPLE_SKU_PREFIX,
    parseSampleSource,
    sampleCatalogItems,
} from "@scalius/shared/store-transfer/sample-catalog";
import type { ProductImportItem } from "@scalius/shared/store-transfer/products";
import { AppError, ServiceUnavailableError } from "../../errors";
import { providerFetch } from "../../integrations/provider-fetch";
import { startsWithText } from "../../utils/text-match";
import { bulkDeleteProducts } from "../product-admin";
import { currencyDocument } from "../settings";

/** The source read's deadline: the staff request waits for it. */
export const SAMPLE_CATALOG_TIMEOUT_MS = 10_000;
/** Products moved to the trash per call (one batch; the dashboard calls again for the rest). */
export const SAMPLE_TRASH_SLICE = 25;
/** The refusal code when the store's currency is not the sample's. */
export const SAMPLE_CATALOG_CURRENCY_REFUSED = "sample_catalog_currency";

const UNAVAILABLE = "The sample products could not be loaded right now. Try again in a minute, or skip this step.";

/** A live product whose live SKUs are all sample SKUs (at least one). */
const sampleOnly = sql`EXISTS (
    SELECT 1 FROM ${productVariants} AS sample_sku
    WHERE sample_sku.product_id = ${products.id} AND sample_sku.deleted_at IS NULL
      AND ${startsWithText(sql`upper(sample_sku.sku)`, SAMPLE_SKU_PREFIX)}
) AND NOT EXISTS (
    SELECT 1 FROM ${productVariants} AS own_sku
    WHERE own_sku.product_id = ${products.id} AND own_sku.deleted_at IS NULL
      AND NOT (${startsWithText(sql`upper(own_sku.sku)`, SAMPLE_SKU_PREFIX)})
)`;

/** The SQL condition "this product is a sample" (for the setup guide). */
export function sampleProductSql() {
    return sampleOnly;
}

export interface SampleCatalog {
    items: ProductImportItem[];
    currencyCode: string;
}

/**
 * The sample catalog's import items. The store must sell in taka (the
 * sample's prices are whole taka); any other currency is a 409. The source
 * being slow, down or unreadable is a 503 that says to skip the step.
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
        body = await response.json();
    } catch {
        throw new ServiceUnavailableError(UNAVAILABLE);
    }
    const items = sampleCatalogItems(parseSampleSource(body));
    if (items.length === 0) throw new ServiceUnavailableError(UNAVAILABLE);
    return { items, currencyCode: currency.currencyCode };
}

/** How many live sample products the store has, up to `cap`. */
export async function countSampleProducts(db: Database, cap = 1000): Promise<number> {
    const row = await db
        .select({ count: sql<number>`(SELECT COUNT(*) FROM (
            SELECT 1 FROM ${products} WHERE ${products.deletedAt} IS NULL AND ${sampleOnly} LIMIT ${cap}
        ))` })
        .from(sql`(SELECT 1 AS one) AS sample_count`)
        .get();
    return Number(row?.count ?? 0);
}

export interface SampleTrashResult {
    trashed: number;
    /** Sample products still live after this slice (call again while above zero). */
    remaining: number;
}

/**
 * Moves the next slice of sample products to the trash (restorable from
 * Products → Trash). A product that changed between the read and the write
 * keeps its place and is tried again on the next call.
 */
export async function trashSampleProducts(db: Database): Promise<SampleTrashResult> {
    const claims = await db
        .select({ id: products.id, expectedAggregateRevision: products.aggregateRevision })
        .from(products)
        .where(sql`${products.deletedAt} IS NULL AND ${sampleOnly}`)
        .orderBy(products.id)
        .limit(SAMPLE_TRASH_SLICE);
    let trashed = 0;
    if (claims.length > 0) {
        const result = await bulkDeleteProducts(db, claims, false);
        trashed = result.outcomes.filter((outcome) => outcome.status === "trashed").length;
    }
    return { trashed, remaining: await countSampleProducts(db) };
}
