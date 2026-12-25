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
import { and, eq, sql } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { orders, priceListPrices } from "@scalius/database/schema";
import type { ListPriceChoice } from "@scalius/shared/market-pricing";
import { getDecimalPlaces, normalizeSupportedCurrencyCode } from "@scalius/shared/currency";
import type { ProductImportBatch } from "@scalius/shared/store-transfer/products";
import type { BulkSetPricesRequest } from "../bulk-runs/inputs";
import type { AgentOperationInput } from "./dispatch-error";
import type { SummaryRow } from "./summary-rows";

/** What a settled request adds to what the owner reads: the records its names meant. */
export type LateRow = Omit<SummaryRow, "operationId">;

export interface SettledRequest {
  input: AgentOperationInput;
  rows?: LateRow[];
  /** Input fields those rows show in full (`body.variants.*.id`). */
  covers?: string[];
}

type Settle = (db: Database, input: AgentOperationInput) => Promise<SettledRequest>;

interface PriceChange {
  id: string;
  /** Major units; null when it has none. */
  before: number | null;
  after: number;
  from?: number;
}

/** Every price a change sets, beside the price now: one row, so none is ever left out of what the owner reads. */
function priceRow(changes: readonly PriceChange[], currency: string): LateRow {
  const decimals = getDecimalPlaces(currency);
  return {
    kind: "price", field: null, text: "", values: changes.map(({ id }) => id), type: "id", record: "variant", currency,
    prices: changes.map(({ before, after, from }) => [before === null ? null : before.toFixed(decimals), after.toFixed(decimals), from ?? 1]),
  };
}

/** SKU codes to ids, each held to the price it has now: the run leaves alone one that changed since. */
const settlePriceList: Settle = async (db, input) => {
  const [{ plannedPriceChanges, resolvePriceRequest }, { readStoreCurrency }] = await Promise.all([import("../bulk-runs/engine"), import("@scalius/core/modules/markets")]);
  const body = input.body as BulkSetPricesRequest;
  if (!body.variants) return { input };
  const named = await resolvePriceRequest(db, body);
  const [changes, currency] = await Promise.all([plannedPriceChanges(db, named), readStoreCurrency(db)]);
  const now = new Map(changes.map((change) => [change.id, change]));
  const major = (minor: number) => minor / 10 ** getDecimalPlaces(currency.code);
  // An id no live SKU has is shown as such: no price row can name it, so the change is not asked for.
  const all = named.variants!.map(({ id }) => now.get(id));
  return {
    input: {
      ...input,
      body: { ...body, variants: named.variants!.map((variant) => ({ ...variant, ...(variant.expectedPriceMinor === undefined && now.has(variant.id) ? { expectedPriceMinor: now.get(variant.id)!.beforeMinor } : {}) })) },
    },
    ...(all.every((change) => change !== undefined && Number.isSafeInteger(change.afterMinor)) ? {
      rows: [priceRow(all.map((change) => ({ id: change!.id, before: major(change!.beforeMinor), after: major(change!.afterMinor) })), currency.code)],
      covers: ["body.variants.*.id", "body.variants.*.amountMinor", "body.variants.*.expectedPriceMinor"],
    } : {}),
  };
};

/** A price list's new prices beside the ones it has now. */
const showListPrices: Settle = async (db, input) => {
  const body = input.body as { set?: Array<{ variantId: string; prices: Array<{ amount?: number; amountMinor?: number; minQuantity?: number }> }> };
  const listId = String(input.path?.id ?? input.path?.priceListId ?? "");
  if (!body.set || body.set.length === 0) return { input };
  const { getPriceList } = await import("@scalius/core/modules/price-lists");
  const { currencyCode } = await getPriceList(db, listId);
  const unit = 10 ** getDecimalPlaces(currencyCode);
  const now = await db.select({ id: priceListPrices.variantId, from: priceListPrices.minQuantity, minor: priceListPrices.amountMinor }).from(priceListPrices)
    .where(and(eq(priceListPrices.priceListId, listId), eq(priceListPrices.currencyCode, currencyCode), sql`${priceListPrices.variantId} IN (SELECT value FROM json_each(${JSON.stringify(body.set.map(({ variantId }) => variantId))}))`));
  const before = new Map(now.map((row) => [`${row.id}\n${row.from}`, row.minor / unit]));
  return {
    input,
    rows: [priceRow(body.set.flatMap(({ variantId, prices }) => prices.map((price) => ({
      id: variantId,
      from: price.minQuantity ?? 1,
      before: before.get(`${variantId}\n${price.minQuantity ?? 1}`) ?? null,
      after: price.amount ?? (price.amountMinor ?? Number.NaN) / unit,
    }))), currencyCode)],
    covers: ["body.set.*.variantId", "body.set.*.prices.*.amount", "body.set.*.prices.*.amountMinor", "body.set.*.prices.*.minQuantity"],
  };
};

/** Each row's product as its handle or SKU finds it now, held to its revision; and every price it changes. */
const settleProductImport: Settle = async (db, input) => {
  const batch = input.body as ProductImportBatch;
  const [{ importProducts, skusByCode }, { readStoreCurrency }] = await Promise.all([import("@scalius/core/modules/store-transfer"), import("@scalius/core/modules/markets")]);
  // The dry run writes nothing and creates no brand, category or attribute.
  const { results } = await importProducts(db, { ...batch, dryRun: true }, { rights: { brands: false, categories: false, attributes: false } });
  const found = batch.items.map((_item, index) => results[index]?.status === "would_update" ? results[index]! : null);
  const updated = found.flatMap((result, entry) => result?.productId ? [{ entry, id: result.productId }] : []);
  const variants = batch.items.flatMap((item, entry) => found[entry] ? item.variants.filter(({ sku }) => sku) : []);
  const [skus, currency] = await Promise.all([skusByCode(db, variants.map(({ sku }) => sku!)), readStoreCurrency(db)]);
  const changes = variants.flatMap((variant) => skus.has(variant.sku!) ? [{ id: skus.get(variant.sku!)!.id, before: skus.get(variant.sku!)!.price, after: variant.price }] : []);
  return {
    input: {
      ...input,
      body: { ...batch, items: batch.items.map((item, index) => found[index]?.productId && found[index]!.aggregateRevision
        ? { ...item, expected: { productId: found[index]!.productId!, aggregateRevision: found[index]!.aggregateRevision! } }
        : item) },
    },
    rows: updated.length === 0 ? [] : [
      { kind: "target", field: "items.*.productId", text: updated.map(({ id }) => id).join(", "), values: updated.map(({ id }) => id), type: "id", record: "product", entries: updated.map(({ entry }) => entry) },
      ...(changes.length > 0 ? [priceRow(changes, currency.code)] : []),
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

/** A capture names a hold, not an amount: what it takes now is what the order still owes of it, and nothing when it only releases it. */
const showCapture = async (db: Database, input: AgentOperationInput): Promise<SettledRequest> => {
  if (!input.path?.id) return { input };
  const { prepareAuthorizationCommand } = await import("@scalius/core/modules/payments");
  const plan = await prepareAuthorizationCommand(db, "capture", { paymentId: String(input.path.id), actor: { kind: "staff" } });
  const { amountMinor, currency } = plan.kind === "settled" ? plan.outcome : plan.base;
  const decimals = getDecimalPlaces(currency);
  return { input, rows: [{ kind: "money", field: "amountMinor", text: "", amount: (amountMinor / 10 ** decimals).toFixed(decimals), currency }] };
};

export const SETTLES: Readonly<Record<string, Settle>> = {
  "dashboard.resources.variants.bulk_set_prices": settlePriceList,
  "dashboard.import.products_batch": settleProductImport,
  "dashboard.settings.store_setup_sample_catalog_products": settleProductImport,
  "dashboard.resources.fulfillments.create": settleHandOver,
  "dashboard.resources.payments.charge": settleCharge,
};

/** Whether the units a refund names are still sent: its amount decides, against what they cost the buyer now. */
const showUnsentUnits: Settle = async (db, input) => {
  const { amountMinor, lines } = input.body as { amountMinor?: number; lines?: Array<{ orderItemId: string; quantity: number }> };
  if (typeof amountMinor !== "number" || !lines || lines.length === 0 || !input.path?.id) return { input };
  const { namedUnitsAfterRefund } = await import("@scalius/core/modules/payments");
  const unsent = await namedUnitsAfterRefund(db, { orderId: String(input.path.id), amountMinor, lines });
  return { input, ...(unsent ? { rows: [{ kind: "note", field: null, text: "", code: unsent === "still_sent" ? "units_still_sent" : "units_kept_back" }] } : {}) };
};

/** A market's new currency gives its price lists new prices: the ones they have in it already, the rest converted. */
const showMarketCurrency: Settle = async (db, input) => {
  const body = input.body as { currencyCode?: string | null; currency?: string | null; listPrices?: ListPriceChoice };
  const asked = body.currencyCode !== undefined ? body.currencyCode : body.currency;
  if (asked === undefined || !input.path?.id) return { input };
  const [{ countListPricesIn }, { getMarket }] = await Promise.all([import("@scalius/core/modules/price-lists"), import("@scalius/core/modules/markets")]);
  const market = await getMarket(db, String(input.path.id));
  const currency = normalizeSupportedCurrencyCode(asked) ?? market.shopCurrencyCode;
  if (currency === market.currencyCode) return { input };
  const { earlier, earlierChangedAt, converted } = await countListPricesIn(db, market, currency, body.listPrices);
  if (earlier + converted === 0) return { input };
  const day = earlierChangedAt?.toISOString() ?? null;
  return { input, rows: [{
    kind: "note", field: null, code: "list_prices", currency, count: earlier + converted, values: [earlier, converted, day],
    text: `${earlier + converted} price list prices change to ${currency}: ${earlier} as they last were in ${currency}${day ? ` (${day.slice(0, 10)})` : ""}, ${converted} converted at the new exchange rate`,
  }] };
};

/** Requests that name their records by id already, with what they come to now: the prices they replace, the units a refund still sends. */
const SHOWS_NOW: Readonly<Record<string, Settle>> = {
  "dashboard.orders.refund": showUnsentUnits,
  "dashboard.resources.refunds.create": showUnsentUnits,
  "dashboard.markets.update": showMarketCurrency,
  "dashboard.resources.markets.update": showMarketCurrency,
  "dashboard.price_lists.prices_set": showListPrices,
  "dashboard.resources.price_lists.prices_set": showListPrices,
};

/** The request with every name in it settled to what it means now. Throws the write's own refusal of a name nothing has. */
export async function settleLateNames(db: Database, operationId: string, input: AgentOperationInput): Promise<SettledRequest> {
  if (operationId === "dashboard.resources.payments.capture") return showCapture(db, input);
  const settle = [SETTLES, SHOWS_NOW].find((each) => Object.hasOwn(each, operationId))?.[operationId];
  return settle && input.body && typeof input.body === "object" && !Array.isArray(input.body) ? settle(db, input) : { input };
}
