// A gated request can name what it changes by something found only when it
// runs: a SKU code, a handle, "all", "the whole balance". What the name means
// can move between the owner's approval and the run (a code is edited without
// one), so before anyone is asked each is settled: to the ids it means now,
// with today's value as the write's own precondition. The owner reads the
// settled request, and the settled request is what runs.
//
// Every gated operation that takes such a name is here, or in
// late-names.census.test.ts with why the name cannot move. Whatever else the
// page shows (a record's name, a balance) is compared again before the run:
// approvals.ts `shown`.
import { and, inArray, isNull, eq } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { orders, productVariants } from "@scalius/database/schema";
import type { ProductImportBatch } from "@scalius/shared/store-transfer/products";
import type { BulkSetPricesRequest } from "../bulk-runs/inputs";
import type { AgentOperationInput } from "./dispatch-error";
import type { SummaryRow } from "./summary-rows";

/** What a settled request adds to what the owner reads: the records its names meant. */
export type LateRow = Omit<SummaryRow, "operationId">;

export interface SettledRequest {
  input: AgentOperationInput;
  rows?: LateRow[];
}

type Settle = (db: Database, input: AgentOperationInput) => Promise<SettledRequest>;

const CHUNK = 90;

/** Current prices in minor units, by SKU id. */
async function pricesNow(db: Database, ids: readonly string[]): Promise<Map<string, number>> {
  const prices = new Map<string, number>();
  for (let at = 0; at < ids.length; at += CHUNK) {
    for (const row of await db.select({ id: productVariants.id, priceMinor: productVariants.priceMinor }).from(productVariants)
      .where(and(inArray(productVariants.id, ids.slice(at, at + CHUNK)), isNull(productVariants.deletedAt)))) prices.set(row.id, row.priceMinor);
  }
  return prices;
}

/** SKU codes to ids, each held to the price it has now: the run leaves alone one that changed since. */
const settlePriceList: Settle = async (db, input) => {
  const { resolvePriceRequest } = await import("../bulk-runs/engine");
  const body = input.body as BulkSetPricesRequest;
  if (!body.variants) return { input };
  const named = await resolvePriceRequest(db, body);
  const prices = await pricesNow(db, named.variants!.map(({ id }) => id));
  return {
    input: {
      ...input,
      body: { ...body, variants: named.variants!.map((variant) => ({ ...variant, ...(variant.expectedPriceMinor === undefined && prices.has(variant.id) ? { expectedPriceMinor: prices.get(variant.id) } : {}) })) },
    },
  };
};

/** Each row's product as its handle or SKU finds it now, held to its revision; and what its SKUs cost now. */
const settleProductImport: Settle = async (db, input) => {
  const batch = input.body as ProductImportBatch;
  const { importProducts } = await import("@scalius/core/modules/store-transfer");
  // The dry run writes nothing and creates no brand, category or attribute.
  const { results } = await importProducts(db, { ...batch, dryRun: true }, { rights: { brands: false, categories: false, attributes: false } });
  const found = batch.items.map((_item, index) => results[index]?.status === "would_update" ? results[index]! : null);
  const codes = batch.items.flatMap((item, entry) => found[entry] ? item.variants.flatMap(({ sku }) => sku ? [{ entry, sku }] : []) : []);
  const { priceOfSkuCodes } = await import("@scalius/core/modules/store-transfer");
  const prices = await priceOfSkuCodes(db, codes.map(({ sku }) => sku));
  const priced = codes.flatMap(({ entry, sku }) => prices.has(sku) ? [{ entry, minor: prices.get(sku)! }] : []);
  const updated = found.flatMap((result, entry) => result?.productId ? [{ entry, id: result.productId }] : []);
  return {
    input: {
      ...input,
      body: { ...batch, items: batch.items.map((item, index) => found[index]?.productId && found[index]!.aggregateRevision
        ? { ...item, expected: { productId: found[index]!.productId!, aggregateRevision: found[index]!.aggregateRevision! } }
        : item) },
    },
    rows: updated.length === 0 ? [] : [
      { kind: "target", field: "items.*.productId", text: updated.map(({ id }) => id).join(", "), values: updated.map(({ id }) => id), type: "id", record: "product", entries: updated.map(({ entry }) => entry) },
      ...(priced.length > 0 ? [{ kind: "money" as const, field: "items.*.variants.*.expectedPriceMinor", text: "", values: priced.map(({ minor }) => minor), entries: priced.map(({ entry }) => entry) }] : []),
    ],
  };
};

/** "Everything still to hand over" as the lines and units it is now. */
const settleHandOver: Settle = async (db, input) => {
  const body = input.body as { kind: "ship" | "pickup" | "service"; lines: unknown };
  if (body.lines !== "all" || !input.path?.id) return { input };
  const { readLinesToHandOver } = await import("@scalius/core/modules/fulfilment");
  return { input: { ...input, body: { ...body, lines: await readLinesToHandOver(db, String(input.path.id), body.kind) } } };
};

/** "The whole balance" held to the order as it is now: its route refuses any other revision. */
const settleCharge: Settle = async (db, input) => {
  const body = input.body as { amountMinor: unknown; expectedRevision?: number };
  if (body.amountMinor !== "balance" || body.expectedRevision !== undefined || !input.path?.id) return { input };
  const order = await db.select({ version: orders.version }).from(orders).where(eq(orders.id, String(input.path.id))).get();
  return order ? { input: { ...input, body: { ...body, expectedRevision: order.version } } } : { input };
};

export const SETTLES: Readonly<Record<string, Settle>> = {
  "dashboard.resources.variants.bulk_set_prices": settlePriceList,
  "dashboard.import.products_batch": settleProductImport,
  "dashboard.settings.store_setup_sample_catalog_products": settleProductImport,
  "dashboard.resources.fulfillments.create": settleHandOver,
  "dashboard.resources.payments.charge": settleCharge,
};

/** The request with every name in it settled to what it means now. Throws the write's own refusal of a name nothing has. */
export async function settleLateNames(db: Database, operationId: string, input: AgentOperationInput): Promise<SettledRequest> {
  const settle = Object.hasOwn(SETTLES, operationId) ? SETTLES[operationId] : undefined;
  return settle && input.body && typeof input.body === "object" && !Array.isArray(input.body) ? settle(db, input) : { input };
}
