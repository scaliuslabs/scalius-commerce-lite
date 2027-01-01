// Bulk runs (packages/database/src/schema/bulk-runs.ts): the five reviewed
// bulk changes behind /api/v1/admin/resources/*/bulk-*.
//
// A run walks its selection in id order, BULK_CHUNK_ITEMS at a time. Every
// chunk commits its writes and the run's progress in one batch, guarded on
// the chunk counter it read, so a repeat or a second drain never applies a
// chunk twice and a crash between chunks loses nothing:
//
//   - prices: the SKU price updates (compare-and-set on the price read), the
//     products' derived price, the buyer-state refresh and the run advance
//     in one batch. Field-level: no product aggregateRevision churn. SQL
//     triggers advance the cache dependencies of every row it writes.
//   - stock: one multi-SKU stock command (ledger-v2 `adjusted` movements and
//     the stockVersion CAS of each SKU, inventory/stock-commands.ts) whose
//     subject is the run: the run advance is the command's document write.
//   - status: the products' own bulk write and the run advance in one batch.
//   - tags, publishing: the domain's own idempotent bulk write, then the run
//     advance; a chunk repeated after a crash changes nothing more.
//
// A dry run reads the same selection and plans every item without a write.
//
// App background jobs (`app.job` rows, plugins/jobs.ts) ride the same rows,
// lease and drain: the drain hands them to `advanceAppJob` with the Worker
// runtime it was given. A drain without one (tests, scripts) leaves them
// for a drain that has one; staff reads never show them.
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { buildBatchGuard, holdCacheClock, holdRows, isBatchGuardError, safeBatch, type Database } from "@scalius/database/client";
import { isDatabaseError } from "@scalius/database/errors";
import { APP_JOB_RUN_KIND, bulkRuns, customerOrderStats, customerTagLinks, customers, inventoryLevels, productVariants, products, type BulkRunKind } from "@scalius/database/schema";
import { filterNull } from "@scalius/core/utils/in-json-array";
import type { AppJobRuntime } from "../plugins/jobs";
import { roundToIncrementMinor } from "@scalius/shared/money";
import { runCountingDatabaseCalls, type DatabaseCalls } from "@scalius/database/read-observer";
import { BULK_RUN_MAX_STALLS, dueBulkRunCondition, handBack, nextDueBulkRuns, staffBulkRunCondition } from "./due";
import { RUNNER_NEVER_FINISHED } from "@scalius/core/utils/queue-claim";
import { AppError, ConflictError, NotFoundError, ServiceUnavailableError, ValidationError } from "@scalius/core/errors";
import { readStoreCurrency } from "@scalius/core/modules/markets";
import { catalogBuyerStateRefreshStatementsForSkus, isDigitalKind } from "@scalius/core/modules/products";
import { bulkUpdateProducts, PRODUCT_BULK_UPDATE_MOVED, productListConditions, productListLeads } from "@scalius/core/modules/product-admin";
import { addTagsToCustomers, removeTagsFromCustomers } from "@scalius/core/modules/customers";
import { setProductPublications } from "@scalius/core/modules/sales-channels";
import {
  countNote,
  executeStockCommand,
  resolveActiveInventoryLocation,
  StockCommandSubjectMovedError,
  type InventoryLocationRef,
  type StockCommandLine,
} from "@scalius/core/modules/inventory";
import {
  BULK_CHUNK_ITEMS,
  BULK_RUN_MAX_ITEMS,
  BULK_SAMPLE_MAX,
  type BulkProductFilter,
  type BulkPublishProductsInput,
  type BulkRunInput,
  type BulkSetPricesInput,
  type BulkSetPricesRequest,
  type BulkSetProductStatusInput,
  type BulkSetStockInput,
  type BulkTagCustomersInput,
} from "./inputs";

type BulkSampleValue = string | number | boolean | null;
type BulkSample = Record<string, BulkSampleValue>;
type BulkFailure = { id: string; code: string };

/** One chunk's plan: what it changes, refuses and leaves alone. */
type ChunkPlan = {
  /** Ids the walk covered (the next cursor is the last). */
  ids: string[];
  sample: BulkSample[];
  failures: BulkFailure[];
  changed: number;
  unchanged: number;
};

export type BulkRunRow = typeof bulkRuns.$inferSelect;

export type BulkRunView = {
  id: string | null;
  kind: BulkRunKind;
  status: "preview" | "running" | "done" | "failed";
  dryRun: boolean;
  total: number;
  processed: number;
  changed: number;
  unchanged: number;
  failed: number;
  currency: string | null;
  sample: BulkSample[];
  failures: BulkFailure[];
  errorCode: string | null;
  createdAt: string | null;
  finishedAt: string | null;
};

const RUN_MOVED = "BULK_RUN_MOVED";
const PRICE_CAS = "BULK_PRICE_CAS";
const LEASE_SECONDS = 120;
/** A dry run reads its selection this many rows per query. */
const PREVIEW_PAGE = 500;

const nowSeconds = () => Math.floor(Date.now() / 1000);
const json = (value: unknown) => JSON.stringify(value);
const inJson = (column: SQL | typeof productVariants.id, ids: readonly string[]) =>
  sql`${column} IN (SELECT value FROM json_each(${json(ids)}))`;

// ─── Selections ─────────────────────────────────────────────────────────────

async function productConditions(db: Database, filter: BulkProductFilter): Promise<SQL[]> {
  return productListConditions(db, {
    search: filter.search,
    categoryId: filter.category,
    status: filter.status,
    salesChannelId: filter.salesChannel,
    leadWithMatches: await productListLeads(db, { search: filter.search }),
  }).conditions;
}

/** A price request with every SKU named by its id: a price list names the codes. Refuses a code no live SKU has, and a SKU named twice. */
export async function resolvePriceRequest(db: Database, request: BulkSetPricesRequest): Promise<BulkSetPricesInput> {
  const { variants, ...rest } = request;
  if (!variants) return rest;
  const identity = (sku: string) => sku.trim().toLowerCase();
  const codes = variants.flatMap((variant) => variant.sku === undefined ? [] : [identity(variant.sku)]);
  const found = codes.length === 0 ? [] : await db.select({ id: productVariants.id, sku: productVariants.sku })
    .from(productVariants)
    .where(and(inJson(sql`lower(trim(${productVariants.sku}))`, codes), isNull(productVariants.deletedAt)));
  const byCode = new Map(found.map((row) => [identity(row.sku), row.id]));
  const unknown = variants.flatMap((variant) => variant.sku !== undefined && !byCode.has(identity(variant.sku)) ? [variant.sku] : []);
  if (unknown.length > 0) {
    throw new ValidationError(`No SKU for sale has the code ${unknown.slice(0, 20).join(", ")}${unknown.length > 20 ? ` (and ${unknown.length - 20} more)` : ""}. Nothing was changed.`, { field: "variants" });
  }
  const named = variants.map(({ id, sku, ...own }) => ({ ...own, id: id ?? byCode.get(identity(sku!))! }));
  if (new Set(named.map((variant) => variant.id)).size !== named.length) throw new ValidationError("Each SKU appears once.", { field: "variants" });
  return { ...rest, variants: named };
}

type PriceRow = { id: string; productId: string; sku: string; priceMinor: number };

async function priceWhere(db: Database, input: BulkSetPricesInput, cursor: string | null): Promise<SQL | undefined> {
  return and(
    input.variants ? filterNull(productVariants.deletedAt) : isNull(productVariants.deletedAt),
    input.variants ? filterNull(products.deletedAt) : isNull(products.deletedAt),
    cursor ? gt(productVariants.id, cursor) : undefined,
    input.variants ? inJson(productVariants.id, input.variants.map((variant) => variant.id)) : undefined,
    ...(input.filter ? await productConditions(db, input.filter) : []),
  );
}

async function pricePage(db: Database, input: BulkSetPricesInput, cursor: string | null, limit: number): Promise<PriceRow[]> {
  return db.select({
    id: productVariants.id,
    productId: productVariants.productId,
    sku: productVariants.sku,
    priceMinor: productVariants.priceMinor,
  })
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(await priceWhere(db, input, cursor))
    .orderBy(asc(productVariants.id))
    .limit(limit);
}

type StockRow = {
  id: string;
  sku: string | null;
  quantity: number;
  expectedOnHand: number | undefined;
  expectedStockVersion: number | undefined;
  stock: number;
  reservedStock: number;
  preorderStock: number;
  stockVersion: number;
  fulfillmentKind: string | null;
  deletedAt: Date | null;
  exists: boolean;
  onHand: number;
};

function stockItemsAfter(input: BulkSetStockInput, cursor: string | null, limit: number) {
  return [...input.items]
    .sort((left, right) => (left.variantId < right.variantId ? -1 : left.variantId > right.variantId ? 1 : 0))
    .filter((item) => cursor === null || item.variantId > cursor)
    .slice(0, limit);
}

async function stockPage(
  db: Database,
  input: BulkSetStockInput,
  location: InventoryLocationRef,
  cursor: string | null,
  limit: number,
): Promise<StockRow[]> {
  const items = stockItemsAfter(input, cursor, limit);
  if (items.length === 0) return [];
  const ids = items.map((item) => item.variantId);
  // One JSON parameter per read, whatever the page size (D1's 100 bound values).
  const [skus, levels] = await Promise.all([
    db.select({
      id: productVariants.id,
      sku: productVariants.sku,
      stock: productVariants.stock,
      reservedStock: productVariants.reservedStock,
      preorderStock: productVariants.preorderStock,
      stockVersion: productVariants.stockVersion,
      fulfillmentKind: productVariants.fulfillmentKind,
      deletedAt: productVariants.deletedAt,
    }).from(productVariants).where(inJson(productVariants.id, ids)),
    db.select({ variantId: inventoryLevels.variantId, onHand: inventoryLevels.onHand })
      .from(inventoryLevels)
      .where(and(eq(inventoryLevels.locationId, location.id), inJson(sql`${inventoryLevels.variantId}`, ids))),
  ]);
  const byId = new Map(skus.map((row) => [row.id, row]));
  const onHand = new Map(levels.map((row) => [row.variantId, row.onHand]));
  return items.map((item) => {
    const sku = byId.get(item.variantId);
    return {
      id: item.variantId,
      sku: sku?.sku ?? null,
      quantity: item.quantity,
      expectedOnHand: item.expectedOnHand,
      expectedStockVersion: item.expectedStockVersion,
      stock: sku?.stock ?? 0,
      reservedStock: sku?.reservedStock ?? 0,
      preorderStock: sku?.preorderStock ?? 0,
      stockVersion: sku?.stockVersion ?? 0,
      fulfillmentKind: sku?.fulfillmentKind ?? null,
      deletedAt: sku?.deletedAt ?? null,
      exists: sku !== undefined,
      onHand: onHand.get(item.variantId) ?? 0,
    };
  });
}

type CustomerRow = { id: string; totalOrders: number };

/** Every customer has a stats row (a trigger writes it), kept by the database on each order write: the count the list shows. */
function customerWhere(input: BulkTagCustomersInput, cursor: string | null): SQL | undefined {
  const filter = input.filter;
  return and(
    input.customerIds ? filterNull(customers.deletedAt) : isNull(customers.deletedAt),
    cursor ? gt(customers.id, cursor) : undefined,
    input.customerIds ? inJson(sql`${customers.id}`, input.customerIds) : undefined,
    filter?.minOrders !== undefined ? sql`${customerOrderStats.ordersCount} >= ${filter.minOrders}` : undefined,
    filter?.maxOrders !== undefined ? sql`${customerOrderStats.ordersCount} <= ${filter.maxOrders}` : undefined,
    filter?.tag !== undefined
      ? sql`EXISTS (SELECT 1 FROM ${customerTagLinks} WHERE ${customerTagLinks.customerId} = ${customers.id} AND ${customerTagLinks.tag} = ${filter.tag.toLowerCase()})`
      : undefined,
  );
}

async function customerPage(db: Database, input: BulkTagCustomersInput, cursor: string | null, limit: number): Promise<CustomerRow[]> {
  return db.select({ id: customers.id, totalOrders: customerOrderStats.ordersCount })
    .from(customers)
    .innerJoin(customerOrderStats, eq(customerOrderStats.customerId, customers.id))
    .where(customerWhere(input, cursor))
    .orderBy(asc(customers.id))
    .limit(limit);
}

type ProductRow = { id: string; aggregateRevision: number; isActive: boolean };

async function productWhere(
  db: Database,
  input: BulkSetProductStatusInput | BulkPublishProductsInput,
  cursor: string | null,
): Promise<SQL | undefined> {
  const ids = "products" in input && input.products
    ? input.products.map((product) => product.id)
    : "productIds" in input ? input.productIds : undefined;
  return and(
    ids ? filterNull(products.deletedAt) : isNull(products.deletedAt),
    cursor ? gt(products.id, cursor) : undefined,
    ids ? inJson(sql`${products.id}`, ids) : undefined,
    ...(input.filter ? await productConditions(db, input.filter) : []),
  );
}

async function productPage(
  db: Database,
  input: BulkSetProductStatusInput | BulkPublishProductsInput,
  cursor: string | null,
  limit: number,
): Promise<ProductRow[]> {
  return db.select({ id: products.id, aggregateRevision: products.aggregateRevision, isActive: products.isActive })
    .from(products)
    .where(await productWhere(db, input, cursor))
    .orderBy(asc(products.id))
    .limit(limit);
}

/** The ids a request names, each once; null for a filter. */
function namedIds(run: BulkRunInput): string[] | null {
  const ids = run.kind === "variants.set_prices" ? run.input.variants?.map((variant) => variant.id)
    : run.kind === "customers.tag" ? run.input.customerIds
      : run.kind === "products.set_status" ? run.input.products?.map((product) => product.id)
        : run.kind === "products.publish" ? run.input.productIds : undefined;
  return ids ? [...new Set(ids)] : null;
}

/**
 * What the run starts with: how many items it was asked for, and the ids
 * it names that no live record has. Those are refused and listed, as a stock
 * count lists them: "42 changed" must never hide the 3 that were not found.
 */
async function openSelection(db: Database, run: BulkRunInput): Promise<{ total: number; gone: BulkFailure[] }> {
  const held = await countSelection(db, run);
  const named = namedIds(run);
  assertSelectionSize(Math.max(held, named?.length ?? 0));
  if (!named || named.length === held) return { total: held, gone: [] };
  const rows: Array<{ id: string }> = run.kind === "variants.set_prices"
    ? await db.select({ id: productVariants.id }).from(productVariants).innerJoin(products, eq(products.id, productVariants.productId)).where(await priceWhere(db, run.input, null))
    : run.kind === "customers.tag"
      ? await db.select({ id: customers.id }).from(customers).where(customerWhere(run.input, null))
      : run.kind === "variants.set_stock" ? []
        : await db.select({ id: products.id }).from(products).where(await productWhere(db, run.input, null));
  const found = new Set(rows.map((row) => row.id));
  return { total: named.length, gone: named.filter((id) => !found.has(id)).map((id) => ({ id, code: "not_found" })) };
}

/** How many items the run's selection holds now. */
async function countSelection(db: Database, run: BulkRunInput): Promise<number> {
  const count = sql<number>`count(*)`;
  switch (run.kind) {
    case "variants.set_prices": {
      const [row] = await db.select({ count }).from(productVariants)
        .innerJoin(products, eq(products.id, productVariants.productId))
        .where(await priceWhere(db, run.input, null));
      return Number(row?.count ?? 0);
    }
    case "variants.set_stock":
      return run.input.items.length;
    case "customers.tag": {
      const [row] = await db.select({ count }).from(customers)
        .innerJoin(customerOrderStats, eq(customerOrderStats.customerId, customers.id))
        .where(customerWhere(run.input, null));
      return Number(row?.count ?? 0);
    }
    case "products.set_status":
    case "products.publish": {
      const [row] = await db.select({ count }).from(products).where(await productWhere(db, run.input, null));
      return Number(row?.count ?? 0);
    }
  }
}

// ─── Planning (pure) ────────────────────────────────────────────────────────

type PricePlanItem = { row: PriceRow; afterMinor: number };

function newPriceMinor(before: number, change: BulkSetPricesInput["change"], own: number | undefined, increment: number): number {
  switch (change.mode) {
    case "each":
      return own ?? Number.NaN;
    case "set":
      return change.amountMinor;
    case "percent": {
      // Exact basis-point arithmetic, then half up to the increment.
      const bps = Math.round(change.percent * 100);
      const raw = Number((BigInt(before) * BigInt(10_000 + bps) * 2n + 10_000n) / 20_000n);
      return roundToIncrementMinor(raw, increment);
    }
    case "amount":
      return roundToIncrementMinor(before + change.amountMinor, increment);
  }
}

/** What a price request does to each SKU it names, as the run would compute it now. A SKU that is gone is not in it. */
export async function plannedPriceChanges(db: Database, input: BulkSetPricesInput): Promise<Array<{ id: string; beforeMinor: number; afterMinor: number }>> {
  const { priceIncrementMinor } = await readStoreCurrency(db);
  const named = new Map((input.variants ?? []).map((variant) => [variant.id, variant]));
  const rows = await pricePage(db, input, null, named.size);
  return rows.map((row) => ({ id: row.id, beforeMinor: row.priceMinor, afterMinor: newPriceMinor(row.priceMinor, input.change, named.get(row.id)?.amountMinor, priceIncrementMinor) }));
}

function planPrices(rows: readonly PriceRow[], input: BulkSetPricesInput, increment: number) {
  const named = new Map((input.variants ?? []).map((variant) => [variant.id, variant]));
  const items: PricePlanItem[] = [];
  const plan: ChunkPlan = { ids: rows.map((row) => row.id), sample: [], failures: [], changed: 0, unchanged: 0 };
  for (const row of rows) {
    const wanted = named.get(row.id)?.expectedPriceMinor;
    if (wanted !== undefined && wanted !== row.priceMinor) {
      plan.failures.push({ id: row.id, code: "price_changed" });
      continue;
    }
    const afterMinor = newPriceMinor(row.priceMinor, input.change, named.get(row.id)?.amountMinor, increment);
    if (!Number.isSafeInteger(afterMinor) || afterMinor <= 0) {
      plan.failures.push({ id: row.id, code: "price_not_positive" });
      continue;
    }
    if (afterMinor === row.priceMinor) {
      plan.unchanged += 1;
      continue;
    }
    items.push({ row, afterMinor });
    plan.changed += 1;
    plan.sample.push({ variantId: row.id, productId: row.productId, sku: row.sku, beforeMinor: row.priceMinor, afterMinor });
  }
  return { plan, items };
}

/** The stock is no longer what the caller counted against: the units at the location, or the SKU's version. */
const movedSinceRead = (row: StockRow) =>
  (row.expectedOnHand !== undefined && row.expectedOnHand !== row.onHand) ||
  (row.expectedStockVersion !== undefined && row.expectedStockVersion !== row.stockVersion);

/** `moving`: SKUs whose stock never held still long enough to count (`runStockChunk`). */
function planStock(rows: readonly StockRow[], location: InventoryLocationRef, moving: ReadonlySet<string> = new Set()) {
  const plan: ChunkPlan = { ids: rows.map((row) => row.id), sample: [], failures: [], changed: 0, unchanged: 0 };
  const lines: Array<{ row: StockRow; delta: number }> = [];
  for (const row of rows) {
    const refusal = !row.exists ? "not_found"
      : row.deletedAt ? "retired"
        : row.fulfillmentKind && isDigitalKind(row.fulfillmentKind) ? "digital_stock"
          : row.fulfillmentKind !== "physical" ? "not_physical"
            : moving.has(row.id) || movedSinceRead(row) ? "stock_version_conflict"
              : null;
    if (refusal) {
      plan.failures.push({ id: row.id, code: refusal });
      continue;
    }
    const delta = row.quantity - row.onHand;
    if (delta === 0) {
      plan.unchanged += 1;
      continue;
    }
    if (row.stock + delta < row.reservedStock) {
      plan.failures.push({ id: row.id, code: "below_reserved" });
      continue;
    }
    lines.push({ row, delta });
    plan.changed += 1;
    plan.sample.push({ variantId: row.id, sku: row.sku, locationId: location.id, beforeOnHand: row.onHand, afterOnHand: row.quantity });
  }
  return { plan, lines };
}

function planCustomers(rows: readonly CustomerRow[]): ChunkPlan {
  return {
    ids: rows.map((row) => row.id),
    sample: rows.map((row) => ({ customerId: row.id, totalOrders: row.totalOrders })),
    failures: [],
    changed: rows.length,
    unchanged: 0,
  };
}

function planStatus(rows: readonly ProductRow[], input: BulkSetProductStatusInput) {
  const expected = new Map((input.products ?? []).map((product) => [product.id, product.expectedRevision]));
  const active = input.status === "active";
  const plan: ChunkPlan = { ids: rows.map((row) => row.id), sample: [], failures: [], changed: 0, unchanged: 0 };
  const claims: Array<{ id: string; expectedAggregateRevision: number }> = [];
  for (const row of rows) {
    const wanted = expected.get(row.id);
    if (wanted !== undefined && wanted !== row.aggregateRevision) {
      plan.failures.push({ id: row.id, code: "product_revision_conflict" });
    } else if (row.isActive === active) {
      plan.unchanged += 1;
    } else {
      claims.push({ id: row.id, expectedAggregateRevision: row.aggregateRevision });
      plan.changed += 1;
      plan.sample.push({ productId: row.id, before: row.isActive ? "active" : "draft", after: input.status });
    }
  }
  return { plan, claims };
}

function planPublish(rows: readonly ProductRow[], input: BulkPublishProductsInput): ChunkPlan {
  return {
    ids: rows.map((row) => row.id),
    sample: rows.map((row) => ({ productId: row.id, action: input.action })),
    failures: [],
    changed: rows.length,
    unchanged: 0,
  };
}

// ─── Dry run ────────────────────────────────────────────────────────────────

function emptyView(kind: BulkRunKind, currency: string | null): BulkRunView {
  return {
    id: null, kind, status: "preview", dryRun: true, total: 0, processed: 0, changed: 0, unchanged: 0, failed: 0,
    currency, sample: [], failures: [], errorCode: null, createdAt: null, finishedAt: null,
  };
}

function absorb(view: BulkRunView, plan: ChunkPlan): void {
  view.processed += plan.ids.length;
  view.changed += plan.changed;
  view.unchanged += plan.unchanged;
  view.failed += plan.failures.length;
  view.sample.push(...plan.sample.slice(0, BULK_SAMPLE_MAX - view.sample.length));
  view.failures.push(...plan.failures.slice(0, BULK_SAMPLE_MAX - view.failures.length));
}

/** Plans every item of the selection (at most BULK_RUN_MAX_ITEMS) and writes nothing. */
export async function previewBulkRun(db: Database, run: BulkRunInput): Promise<BulkRunView> {
  const { total, gone } = await openSelection(db, run);
  const currency = run.kind === "variants.set_prices" ? await readStoreCurrency(db) : null;
  const view = emptyView(run.kind, currency?.code ?? null);
  view.total = total;
  absorb(view, { ids: gone.map(({ id }) => id), sample: [], failures: gone, changed: 0, unchanged: 0 });
  const location = run.kind === "variants.set_stock" ? await resolveActiveInventoryLocation(db, run.input.locationId) : null;
  let cursor: string | null = null;
  for (let read = 0; read * PREVIEW_PAGE < BULK_RUN_MAX_ITEMS; read += 1) {
    let plan: ChunkPlan;
    switch (run.kind) {
      case "variants.set_prices":
        plan = planPrices(await pricePage(db, run.input, cursor, PREVIEW_PAGE), run.input, currency!.priceIncrementMinor).plan;
        break;
      case "variants.set_stock":
        plan = planStock(await stockPage(db, run.input, location!, cursor, PREVIEW_PAGE), location!).plan;
        break;
      case "customers.tag":
        plan = planCustomers(await customerPage(db, run.input, cursor, PREVIEW_PAGE));
        break;
      case "products.set_status":
        plan = planStatus(await productPage(db, run.input, cursor, PREVIEW_PAGE), run.input).plan;
        break;
      case "products.publish":
        plan = planPublish(await productPage(db, run.input, cursor, PREVIEW_PAGE), run.input);
        break;
    }
    absorb(view, plan);
    if (plan.ids.length < PREVIEW_PAGE) break;
    cursor = plan.ids.at(-1)!;
  }
  view.status = "preview";
  return view;
}

function assertSelectionSize(total: number): void {
  if (total > BULK_RUN_MAX_ITEMS) {
    throw new ValidationError(`This selection holds ${total} items; a bulk run changes at most ${BULK_RUN_MAX_ITEMS}. Narrow the filter.`, {
      code: "bulk_selection_too_large",
      total,
    });
  }
}

// ─── Runs ───────────────────────────────────────────────────────────────────

async function requestHash(run: BulkRunInput): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(json({ kind: run.kind, input: run.input })));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function readResults(row: BulkRunRow): { sample: BulkSample[]; failures: BulkFailure[] } {
  try {
    const parsed = JSON.parse(row.results) as { sample?: BulkSample[]; failures?: BulkFailure[] };
    return { sample: parsed.sample ?? [], failures: parsed.failures ?? [] };
  } catch {
    return { sample: [], failures: [] };
  }
}

/** Whether a row is a staff bulk run (app jobs are never shown by the bulk-run reads). */
export function isStaffBulkRun(row: BulkRunRow): row is BulkRunRow & { kind: BulkRunKind } {
  return row.kind !== APP_JOB_RUN_KIND;
}

export function presentBulkRun(row: BulkRunRow & { kind: BulkRunKind }, currency: string | null): BulkRunView {
  const results = readResults(row);
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    dryRun: false,
    total: row.total,
    processed: row.processed,
    changed: row.changed,
    unchanged: Math.max(0, row.processed - row.changed - row.failed),
    failed: row.failed,
    currency,
    sample: results.sample,
    failures: results.failures,
    errorCode: row.errorCode,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
  };
}

function bulkRunInput(row: BulkRunRow): BulkRunInput {
  return { kind: row.kind, input: JSON.parse(row.input) } as BulkRunInput;
}

/** How long a failed run with work left stands in the way of an identical one. */
const UNFINISHED_RUN_DAYS = 7;

/**
 * A price raised by a percent or an amount is raised again by an identical run
 * (+10% twice is +21%). Every other run sets a target, so repeating one is safe.
 */
async function refuseBesideUnfinishedRun(db: Database, run: BulkRunInput, hash: string): Promise<void> {
  if (run.kind !== "variants.set_prices" || run.input.change.mode === "set") return;
  const unfinished = await db.select({ id: bulkRuns.id, processed: bulkRuns.processed, total: bulkRuns.total }).from(bulkRuns)
    .where(and(
      staffBulkRunCondition("failed"),
      gt(bulkRuns.createdAt, sql`unixepoch() - ${UNFINISHED_RUN_DAYS * 86_400}`),
      eq(bulkRuns.kind, run.kind),
      eq(bulkRuns.requestHash, hash),
      gt(bulkRuns.chunks, 0),
    ))
    .orderBy(desc(bulkRuns.createdAt))
    .limit(1)
    .get();
  if (!unfinished) return;
  throw new AppError(
    409,
    "bulk_run_unfinished",
    `The same price change stopped after ${unfinished.processed} of ${unfinished.total} SKUs. Send this request again with continueRunId "${unfinished.id}" to finish it: a new run would change those ${unfinished.processed} a second time.`,
    { runId: unfinished.id, processed: unfinished.processed, total: unfinished.total },
  );
}

/** Puts a failed run back to running where it stopped. One already running or done is answered as it stands. */
async function continueBulkRun(db: Database, id: string, run: BulkRunInput, hash: string, lease: boolean): Promise<{ row: BulkRunRow; created: boolean }> {
  const row = await readRun(db, id);
  if (!row || !isStaffBulkRun(row)) throw new NotFoundError("Bulk run not found");
  if (row.kind !== run.kind || row.requestHash !== hash) {
    throw new AppError(422, "bulk_run_request_differs", "This run was started with another request. Send the one it was started with.");
  }
  const [continued] = await db.update(bulkRuns).set({
    status: "running",
    errorCode: null,
    finishedAt: null,
    ...handBack(lease ? nowSeconds() + LEASE_SECONDS : null),
    updatedAt: sql`unixepoch()`,
  }).where(and(eq(bulkRuns.id, id), eq(bulkRuns.status, "failed"))).returning();
  return continued ? { row: continued, created: true } : { row: (await readRun(db, id)) ?? row, created: false };
}

/**
 * Starts a run, or returns the run an earlier request under the same key
 * started (a different request under it is refused). `continueRunId` takes a
 * failed run up again instead. `lease` holds it for the caller that drives it
 * inline.
 */
export async function createBulkRun(
  db: Database,
  run: BulkRunInput,
  options: { operationKey: string; createdBy: string | null; lease: boolean; continueRunId?: string },
): Promise<{ row: BulkRunRow; created: boolean }> {
  const hash = await requestHash(run);
  if (options.continueRunId) return continueBulkRun(db, options.continueRunId, run, hash, options.lease);
  const existing = await db.select().from(bulkRuns).where(eq(bulkRuns.operationKey, options.operationKey)).get();
  if (existing) {
    if (existing.requestHash !== hash || existing.kind !== run.kind) {
      throw new AppError(422, "idempotency_key_reused", "This Idempotency-Key started a different bulk run.");
    }
    return { row: existing, created: false };
  }
  await refuseBesideUnfinishedRun(db, run, hash);
  const { total, gone } = await openSelection(db, run);
  const id = `bulk_${Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  const [row] = await db.insert(bulkRuns).values({
    id,
    kind: run.kind,
    operationKey: options.operationKey,
    requestHash: hash,
    input: json(run.input),
    total,
    processed: gone.length,
    failed: gone.length,
    ...(gone.length > 0 ? { results: json({ sample: [], failures: gone.slice(0, BULK_SAMPLE_MAX) }) } : {}),
    createdBy: options.createdBy,
    leaseUntil: options.lease ? nowSeconds() + LEASE_SECONDS : null,
  }).onConflictDoNothing().returning();
  if (!row) {
    // A concurrent request under the same key won the insert.
    const raced = await db.select().from(bulkRuns).where(eq(bulkRuns.operationKey, options.operationKey)).get();
    if (!raced || raced.requestHash !== hash) throw new ConflictError("This bulk run is starting in another request. Read it again.");
    return { row: raced, created: false };
  }
  return { row, created: true };
}

/** The run's progress write: the chunk counter it read moves on by one. */
function runAdvance(db: Database, row: BulkRunRow, plan: ChunkPlan, done: boolean): BatchItem<"sqlite"> {
  const results = readResults(row);
  const sample = [...results.sample, ...plan.sample].slice(0, BULK_SAMPLE_MAX);
  const failures = [...results.failures, ...plan.failures].slice(0, BULK_SAMPLE_MAX);
  return db.update(bulkRuns).set({
    chunks: sql`${bulkRuns.chunks} + 1`,
    // A claim that commits a chunk made progress: it is no stall.
    stalls: 0,
    cursor: plan.ids.at(-1) ?? row.cursor,
    processed: sql`${bulkRuns.processed} + ${plan.ids.length}`,
    changed: sql`${bulkRuns.changed} + ${plan.changed}`,
    failed: sql`${bulkRuns.failed} + ${plan.failures.length}`,
    results: json({ sample, failures }),
    ...(done ? { status: "done" as const, finishedAt: sql`unixepoch()`, leaseUntil: null } : {}),
    updatedAt: sql`unixepoch()`,
  }).where(and(eq(bulkRuns.id, row.id), eq(bulkRuns.chunks, row.chunks), eq(bulkRuns.status, "running"))) as unknown as BatchItem<"sqlite">;
}

/** True while the run is still at the chunk this plan was read from. */
function runAtChunkSql(row: BulkRunRow): SQL {
  return sql`EXISTS (SELECT 1 FROM ${bulkRuns} WHERE ${bulkRuns.id} = ${row.id} AND ${bulkRuns.chunks} = ${row.chunks} AND ${bulkRuns.status} = 'running')`;
}

function advanceStatements(db: Database, row: BulkRunRow, plan: ChunkPlan, done: boolean, writes: BatchItem<"sqlite">[] = []): BatchItem<"sqlite">[] {
  return [...holdRows(db, bulkRuns, row.id), buildBatchGuard(db, runAtChunkSql(row), RUN_MOVED), ...writes, runAdvance(db, row, plan, done)];
}

async function commitAdvance(db: Database, row: BulkRunRow, plan: ChunkPlan, done: boolean, writes: BatchItem<"sqlite">[] = []): Promise<void> {
  await safeBatch(db, advanceStatements(db, row, plan, done, writes));
}

/** The products' own price follows their SKUs: the lowest optioned SKU, else the simple product's hidden SKU. */
function productPriceRefresh(db: Database, productIds: readonly string[]): BatchItem<"sqlite"> {
  return db.update(products).set({
    priceMinor: sql`COALESCE(
      (SELECT MIN(sku.price_minor) FROM ${productVariants} AS sku
        WHERE sku.product_id = ${products.id} AND sku.deleted_at IS NULL AND sku.is_default = 0
          AND trim(coalesce(sku.option_combination_key, '')) <> ''),
      (SELECT sku.price_minor FROM ${productVariants} AS sku
        WHERE sku.product_id = ${products.id} AND sku.deleted_at IS NULL AND sku.is_default = 1 LIMIT 1),
      ${products.priceMinor})`,
    updatedAt: sql`unixepoch()`,
  }).where(inJson(sql`${products.id}`, productIds)) as unknown as BatchItem<"sqlite">;
}

async function runPriceChunk(db: Database, row: BulkRunRow, input: BulkSetPricesInput): Promise<boolean> {
  const currency = await readStoreCurrency(db);
  const rows = await pricePage(db, input, row.cursor, BULK_CHUNK_ITEMS);
  const { plan, items } = planPrices(rows, input, currency.priceIncrementMinor);
  const done = rows.length < BULK_CHUNK_ITEMS;
  const writes: BatchItem<"sqlite">[] = items.map((item) => db.update(productVariants).set({
    priceMinor: item.afterMinor,
    version: sql`${productVariants.version} + 1`,
    updatedAt: sql`unixepoch()`,
  }).where(and(
    eq(productVariants.id, item.row.id),
    eq(productVariants.priceMinor, item.row.priceMinor),
    isNull(productVariants.deletedAt),
  )) as unknown as BatchItem<"sqlite">);
  if (items.length > 0) {
    const landed = json(items.map((item) => ({ id: item.row.id, p: item.afterMinor })));
    // A price changed since the read loses the compare-and-set: the chunk aborts and is read again.
    writes.push(buildBatchGuard(db, sql`NOT EXISTS (
      SELECT 1 FROM json_each(${landed}) AS planned
      JOIN ${productVariants} AS sku ON sku.id = json_extract(planned.value, '$.id')
      WHERE sku.price_minor <> CAST(json_extract(planned.value, '$.p') AS INTEGER) OR sku.deleted_at IS NOT NULL
    )`, PRICE_CAS));
    const productIds = [...new Set(items.map((item) => item.row.productId))];
    // Held, then worked out: a product's price is the lowest of its SKUs', and another write may be moving one of the others.
    writes.push(...holdRows(db, products, productIds), productPriceRefresh(db, productIds));
    writes.push(...catalogBuyerStateRefreshStatementsForSkus(db, items.map((item) => item.row.id)) as BatchItem<"sqlite">[]);
  }
  await commitAdvance(db, row, plan, done, writes);
  return done;
}

/** Plans a SKU may move under before it is left out as a failure: once more than this. */
const SKU_MOVES_FOLLOWED = 3;
/** Plans a chunk follows moves for, whichever SKUs moved: past them each SKU that moves is left out at once, so a busy chunk ends. */
const CHUNK_MOVES_FOLLOWED = 12;

async function runStockChunk(db: Database, row: BulkRunRow, input: BulkSetStockInput): Promise<boolean> {
  const moves = new Map<string, number>();
  const moving = new Set<string>();
  for (let plans = 1; ; plans += 1) {
    try {
      return await countStockChunk(db, row, input, moving);
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== "stock_version_conflict") throw error;
      const { variantId } = error.details as { variantId: string };
      const moved = (moves.get(variantId) ?? 0) + 1;
      moves.set(variantId, moved);
      if (moved > SKU_MOVES_FOLLOWED || plans > CHUNK_MOVES_FOLLOWED) moving.add(variantId);
    }
  }
}

async function countStockChunk(db: Database, row: BulkRunRow, input: BulkSetStockInput, moving: ReadonlySet<string>): Promise<boolean> {
  const location = await resolveActiveInventoryLocation(db, input.locationId);
  type Read = { planned: ReturnType<typeof planStock>; done: boolean };
  const read = async (): Promise<Read> => {
    const rows = await stockPage(db, input, location, row.cursor, BULK_CHUNK_ITEMS);
    return { planned: planStock(rows, location, moving), done: rows.length < BULK_CHUNK_ITEMS };
  };
  const first = await read();
  if (first.planned.lines.length === 0) {
    await commitAdvance(db, row, first.planned.plan, first.done);
    return first.done;
  }
  const reason = input.reason ?? "Bulk stock count";
  // The first attempt uses the plan read above; a lost SKU race re-reads.
  let reuse: Read | null = first;
  let committed: Read = first;
  await executeStockCommand(db, {
    operationKey: `bulk-${row.id}-chunk-${row.chunks + 1}`,
    replay: "subject",
    commandType: "bulk_set_quantities",
    subjectId: row.id,
    request: { locationId: location.id, items: first.planned.lines.map((line) => [line.row.id, line.row.quantity]) },
    createdBy: row.createdBy,
    plan: async () => {
      const current = reuse ?? await read();
      reuse = null;
      committed = current;
      // Nothing left to move after a race: the run's own retry commits the advance alone.
      if (current.planned.lines.length === 0) throw new ConflictError("Stock changed while this chunk was planned.");
      const lines: StockCommandLine[] = current.planned.lines.map((line) => ({
        variantId: line.row.id,
        location,
        type: "adjusted",
        quantity: line.delta,
        // The delta is the count less the on-hand of this read, so it books only on that stock: when units left meanwhile the chunk is planned again.
        expectedOnHand: line.row.onHand,
        ...(line.row.expectedStockVersion === undefined ? {} : { expectedStockVersion: line.row.expectedStockVersion }),
        notes: countNote(reason, line.row.onHand, line.row.quantity),
      }));
      return {
        lines,
        holds: holdRows(db, bulkRuns, row.id),
        subjectGuard: runAtChunkSql(row),
        subjectRevisionAfter: row.chunks + 1,
        documentStatements: () => [runAdvance(db, row, current.planned.plan, current.done)],
        result: () => null,
      };
    },
  });
  return committed.done;
}

async function runCustomerChunk(db: Database, row: BulkRunRow, input: BulkTagCustomersInput): Promise<boolean> {
  const rows = await customerPage(db, input, row.cursor, BULK_CHUNK_ITEMS);
  const plan = planCustomers(rows);
  const ids = rows.map((customer) => customer.id);
  if (ids.length > 0 && input.add) await addTagsToCustomers(db, { customerIds: ids, tags: input.add });
  if (ids.length > 0 && input.remove) await removeTagsFromCustomers(db, { customerIds: ids, tags: input.remove });
  const done = rows.length < BULK_CHUNK_ITEMS;
  await commitAdvance(db, row, plan, done);
  return done;
}

async function runStatusChunk(db: Database, row: BulkRunRow, input: BulkSetProductStatusInput): Promise<boolean> {
  const rows = await productPage(db, input, row.cursor, BULK_CHUNK_ITEMS);
  const { plan, claims } = planStatus(rows, input);
  const done = rows.length < BULK_CHUNK_ITEMS;
  if (claims.length === 0) {
    await commitAdvance(db, row, plan, done);
    return done;
  }
  await bulkUpdateProducts(db, claims, { isActive: input.status === "active" }, (skipped) => {
    const refused = new Set(skipped.map((product) => product.id));
    plan.changed -= refused.size;
    plan.sample = plan.sample.filter((entry) => !refused.has(String(entry.productId)));
    plan.failures.push(...skipped.map((product) => ({ id: product.id, code: product.reason })));
    return advanceStatements(db, row, plan, done);
  });
  return done;
}

async function runPublishChunk(db: Database, row: BulkRunRow, input: BulkPublishProductsInput): Promise<boolean> {
  const rows = await productPage(db, input, row.cursor, BULK_CHUNK_ITEMS);
  const plan = planPublish(rows, input);
  if (rows.length > 0) {
    await setProductPublications(db, { productIds: rows.map((product) => product.id), channelIds: input.channelIds, action: input.action });
  }
  const done = rows.length < BULK_CHUNK_ITEMS;
  await commitAdvance(db, row, plan, done);
  return done;
}

async function runChunk(db: Database, row: BulkRunRow): Promise<boolean> {
  const run = bulkRunInput(row);
  switch (run.kind) {
    case "variants.set_prices": return runPriceChunk(db, row, run.input);
    case "variants.set_stock": return runStockChunk(db, row, run.input);
    case "customers.tag": return runCustomerChunk(db, row, run.input);
    case "products.set_status": return runStatusChunk(db, row, run.input);
    case "products.publish": return runPublishChunk(db, row, run.input);
  }
}

/** A lost race: another writer moved the run, a price or a SKU on since the read. */
function isRetryable(error: unknown): boolean {
  return error instanceof StockCommandSubjectMovedError ||
    isBatchGuardError(error, RUN_MOVED) ||
    isBatchGuardError(error, PRICE_CAS) ||
    isBatchGuardError(error, PRODUCT_BULK_UPDATE_MOVED) ||
    error instanceof ConflictError ||
    error instanceof ServiceUnavailableError;
}

/** Seconds a run waits after a failure that passes by itself, and how long it may make no progress before it is failed. */
const PASSING_FAILURE_WAIT_SECONDS = 60;
const NO_PROGRESS_LIMIT_SECONDS = 24 * 60 * 60;

/**
 * A failure that says nothing about the chunk: the database was unreachable or
 * overloaded, the connection dropped (`unknown`: the write may have landed,
 * which the run's chunk count then shows), or others kept moving the rows.
 */
function passesByItself(error: unknown): boolean {
  return isDatabaseError(error, ["unavailable", "write_conflict", "unknown"]) ||
    error instanceof StockCommandSubjectMovedError ||
    isBatchGuardError(error, RUN_MOVED) ||
    isBatchGuardError(error, PRICE_CAS) ||
    isBatchGuardError(error, PRODUCT_BULK_UPDATE_MOVED) ||
    error instanceof ServiceUnavailableError;
}

async function readRun(db: Database, id: string): Promise<BulkRunRow | undefined> {
  return db.select().from(bulkRuns).where(eq(bulkRuns.id, id)).get();
}

/**
 * Commits up to `maxChunks` chunks of one run, the ones after the first while
 * there is `more` room. A lost race re-reads the run
 * and tries the chunk again (a few times). A failure that passes by itself
 * hands the run back, to go on from its last committed chunk in a minute: a run
 * stopped part way invites a second one, which would raise the finished prices
 * again. Any other error, or a day without progress, stops the run as failed
 * with its code. Returns the run as it stands. An app job runs its steps only
 * with a Worker `runtime` (left as it is without one). `run` is its id, or its
 * row as a claim just returned it.
 */
export async function advanceBulkRun(db: Database, run: string | BulkRunRow, maxChunks: number, runtime?: AppJobRuntime, more: () => boolean = () => true): Promise<BulkRunRow | undefined> {
  let row = typeof run === "string" ? await readRun(db, run) : run;
  if (row?.kind === APP_JOB_RUN_KIND) {
    if (!runtime) return row;
    const { advanceAppJob } = await import("../plugins/jobs");
    return advanceAppJob(db, row, maxChunks, runtime, more);
  }
  let races = 0;
  for (let chunk = 0; row && row.status === "running" && chunk < maxChunks && (chunk === 0 || more());) {
    try {
      // A chunk's 90 items advance the keys they share once, so a 5,000-item
      // run fits small capacity's daily writes.
      const current = row;
      await holdCacheClock(() => runChunk(db, current));
      chunk += 1;
      races = 0;
    } catch (error) {
      if (!isRetryable(error) || races >= 3) {
        if (passesByItself(error) && nowSeconds() - row.updatedAt.getTime() / 1000 < NO_PROGRESS_LIMIT_SECONDS) {
          console.warn("[bulk-runs] run waits", { kind: row.kind, chunks: row.chunks });
          await db.update(bulkRuns).set(handBack(nowSeconds() + PASSING_FAILURE_WAIT_SECONDS))
            .where(and(eq(bulkRuns.id, row.id), eq(bulkRuns.status, "running"), eq(bulkRuns.chunks, row.chunks)));
          return readRun(db, row.id);
        }
        const code = error instanceof AppError ? error.code : "chunk_failed";
        console.warn("[bulk-runs] run stopped", { kind: row.kind, code });
        await db.update(bulkRuns).set({
          status: "failed",
          errorCode: code.slice(0, 64),
          finishedAt: sql`unixepoch()`,
          leaseUntil: null,
          updatedAt: sql`unixepoch()`,
        }).where(and(eq(bulkRuns.id, row.id), eq(bulkRuns.status, "running")));
        return readRun(db, row.id);
      }
      races += 1;
    }
    row = await readRun(db, row.id);
  }
  if (row?.status === "running") {
    await db.update(bulkRuns).set(handBack(null)).where(eq(bulkRuns.id, row.id));
  }
  return row;
}

/**
 * Claims those of `ids` nobody holds and returns their rows, counting the claim as a stall until the
 * drain hands the run back. A run whose drain died `BULK_RUN_MAX_STALLS` times
 * in a row is failed by the same batch instead (`runner_never_finished`; an
 * app job's `job_step_failed`, its code for a step that never finishes).
 */
async function claimRuns(db: Database, ids: string[]): Promise<BulkRunRow[]> {
  const now = nowSeconds();
  const due = and(inArray(bulkRuns.id, ids), dueBulkRunCondition(now));
  const [gaveUp, claimed] = await safeBatch(db, [
    db.update(bulkRuns).set({
      status: "failed",
      errorCode: sql`CASE WHEN ${bulkRuns.kind} = ${APP_JOB_RUN_KIND} THEN 'job_step_failed' ELSE ${RUNNER_NEVER_FINISHED} END`,
      finishedAt: sql`unixepoch()`,
      leaseUntil: null,
      updatedAt: sql`unixepoch()`,
    }).where(and(due, gte(bulkRuns.stalls, BULK_RUN_MAX_STALLS))).returning({ id: bulkRuns.id }),
    db.update(bulkRuns).set({ leaseUntil: now + LEASE_SECONDS, stalls: sql`${bulkRuns.stalls} + 1` })
      .where(and(due, lt(bulkRuns.stalls, BULK_RUN_MAX_STALLS))).returning(),
  ]);
  if ((gaveUp as unknown[]).length > 0) console.warn("[bulk-runs] run stopped", { code: RUNNER_NEVER_FINISHED });
  return claimed as BulkRunRow[];
}

/** App jobs a drain runs side by side at most: a step mostly waits for a provider. */
export const JOBS_TOGETHER = 5;
/** Runs one look finds in the lane by time: several groups' worth, so a backlog is not looked up again for each. */
const LOOKED_UP = 20;
/** Database calls to keep for each of them (an app's run makes about 20 and the host 10). */
const JOB_STEP_CALLS = 30;

/** The first run, with the app jobs after it that may run beside it: none that died before, so a death never counts against a neighbour twice. */
function togetherFrom<T extends { kind: string; stalls: number }>(runs: readonly T[], most: number): T[] {
  const apart = runs.findIndex((run) => run.kind !== APP_JOB_RUN_KIND || run.stalls > 0);
  return runs.slice(0, Math.max(1, Math.min(most, apart === -1 ? runs.length : apart)));
}

/** Seconds a drain goes on taking steps: on the tick, and after a response, where the host ends the run half a minute later. */
const TICK_DRAIN_SECONDS = 40;
export const AFTER_RESPONSE_DRAIN_SECONDS = 10;

/**
 * The background drain (right after a large run's request or an app job's
 * start, and on every tick): steps of due runs until it has made `calls`
 * database calls or its `seconds` are over. What was just started goes first
 * and takes at most half of what is left while other work is due; the rest
 * goes by time, so neither waits for the other. App jobs run only with a
 * Worker `runtime`. Returns the turns it gave.
 */
export async function drainBulkRuns(db: Database, calls: number, runtime?: AppJobRuntime, seconds = TICK_DRAIN_SECONDS): Promise<number> {
  const spent: DatabaseCalls = { made: 0 };
  const deadline = Date.now() + seconds * 1000;
  const roomTo = (end: number) => () => spent.made < end && Date.now() < deadline;
  return runCountingDatabaseCalls(spent, async () => {
    let turns = 0;
    do {
      const due = await nextDueBulkRuns(db, nowSeconds(), runtime !== undefined, LOOKED_UP);
      const lanes = [due.started, due.byTime].filter((lane) => lane.length > 0);
      if (lanes.length === 0) break;
      for (const [index, lane] of lanes.entries()) {
        const turnEnds = spent.made + (calls - spent.made) / (lanes.length - index);
        const more = roomTo(turnEnds);
        for (let waiting = lane; waiting.length > 0 && (waiting === lane || more());) {
          const group = togetherFrom(waiting, Math.min(JOBS_TOGETHER, Math.floor((turnEnds - spent.made) / JOB_STEP_CALLS)));
          waiting = waiting.slice(group.length);
          const claimed = await claimRuns(db, group.map((run) => run.id));
          const ended = await Promise.allSettled(claimed.map((run) => advanceBulkRun(db, run, Number.POSITIVE_INFINITY, runtime, more)));
          turns += claimed.length;
          const died = ended.find((run) => run.status === "rejected");
          if (died) throw died.reason;
        }
        if (!roomTo(calls)()) break;
      }
    } while (roomTo(calls)());
    return turns;
  });
}

export async function readBulkRun(db: Database, id: string): Promise<BulkRunRow | undefined> {
  return readRun(db, id);
}
