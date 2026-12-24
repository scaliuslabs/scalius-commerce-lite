// Settings → Markets (docs/MARKETS-DESIGN.md D4), mounted at
// /admin/settings/markets. A market is its row, countries and presences under
// one revision; the database keeps one backup market, one market per country
// and the root URL for the backup alone. Triggers advance the market cache
// keys and the checkout authority fence in the write transaction. An edit runs
// through market-writes.ts, which the stable app API's markets.update shares.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../../openapi/route";
import { adminRouter } from "../admin-router";
import type { Context } from "hono";
import { createMarket, deleteMarket, getMarket, listMarkets, listOwnMarketCurrencies, readStoreCurrency } from "@scalius/core/modules/markets";
import { normalizeSupportedCurrencyCode } from "@scalius/shared/currency";
import { created, ok } from "../../../utils/api-response";
import { chargeableCurrencies, saveMarketEdit } from "./market-writes";
import { conflictResponse, errorResponses, jsonBody, jsonResponse, successEnvelope } from "../../../schemas/responses";
import { createMarketSchema, marketPricingInput, marketRecordSchema, presentMarket, updateMarketSchema } from "../../../schemas/markets";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { MARKETS_EDIT, MARKETS_VIEW } from "@scalius/core/auth/rbac/route-permissions/shared";

const app = adminRouter();

const TAG = "Admin - Markets";
const marketParam = z.object({ id: z.string().min(1).max(64) });
const marketEnvelope = successEnvelope(z.object({ market: marketRecordSchema }));
const writeResponses = { ...errorResponses, 409: conflictResponse };

function noStore(c: Context) {
  c.header("Cache-Control", "private, no-store");
}

app.openapi(createRoute({
  operationId: "dashboard.markets.list",
  // Settings → Markets: countries, web presences and the backup market's price increment.
  // Translate & adapt reads the market list too (adapting copy per market).
  // Writes take the narrow markets permission or settings.general.edit, which
  // includes it (changing the backup market's root language, the store's
  // default language, needs settings.general.edit itself).
  permission: { anyOf: [PERMISSIONS.TRANSLATIONS_VIEW, PERMISSIONS.PRODUCTS_VIEW, PERMISSIONS.COLLECTIONS_VIEW, PERMISSIONS.CATEGORIES_VIEW, PERMISSIONS.PAGES_VIEW, PERMISSIONS.SETTINGS_HEADER_EDIT, PERMISSIONS.SETTINGS_SHIPPING_METHODS_VIEW, PERMISSIONS.SETTINGS_GENERAL_VIEW, PERMISSIONS.SETTINGS_MARKETS_EDIT] },
  when: "Use when asked which markets or countries the store sells to and in which currencies.",
  method: "get",
  path: "/",
  tags: [TAG],
  summary: "Markets: the backup market first, then by name",
  description: "Each market with its status, countries, currency and web presence. The backup market sells in the shop currency; another market sells in it or in its own currency.",
  responses: { 200: jsonResponse("Markets", successEnvelope(z.object({ items: z.array(marketRecordSchema) }))), ...errorResponses },
}), async (c) => {
  noStore(c);
  return ok(c, { items: (await listMarkets(c.get("db"))).map(presentMarket) });
});

app.openapi(createRoute({
  operationId: "dashboard.markets.currencies",
  permission: MARKETS_VIEW,
  when: "Use when asked which currencies a market can sell in.",
  method: "get",
  path: "/currencies",
  tags: [TAG],
  summary: "The currencies a market can sell in",
  description: "The shop currency, the currencies the store's active payment methods can charge (`any` when one charges every currency) and the currencies markets sell in now. A market may sell in its own currency only when an active payment method charges it (MARKETS-DESIGN step 6).",
  responses: {
    200: jsonResponse("Market currencies", successEnvelope(z.object({
      shopCurrencyCode: z.string(),
      chargeable: z.union([z.literal("any"), z.array(z.string())]),
      marketCurrencies: z.array(z.string()),
    }))),
    ...errorResponses,
  },
}), async (c) => {
  noStore(c);
  const db = c.get("db");
  const [currency, chargeable, marketCurrencies] = await Promise.all([
    readStoreCurrency(db),
    chargeableCurrencies(c),
    listOwnMarketCurrencies(db),
  ]);
  return ok(c, { shopCurrencyCode: currency.code, chargeable: chargeable === "any" ? "any" as const : [...chargeable], marketCurrencies });
});

app.openapi(createRoute({
  operationId: "dashboard.markets.get",
  // The currencies a market can sell in (MARKETS-DESIGN step 6) and every market by id.
  permission: MARKETS_VIEW,
  when: "Use when reading one market's countries, currency, presence and pricing rules.",
  method: "get",
  path: "/{id}",
  tags: [TAG],
  summary: "One market",
  request: { params: marketParam },
  responses: { 200: jsonResponse("The market", marketEnvelope), ...errorResponses },
}), async (c) => {
  noStore(c);
  return ok(c, { market: presentMarket(await getMarket(c.get("db"), c.req.valid("param").id)) });
});

app.openapi(createRoute({
  operationId: "dashboard.markets.create",
  permission: MARKETS_EDIT,
  agent: { impact: "money" },
  when: "Use when selling to new countries as a market with its own currency, prices or web address (subfolder).",
  method: "post",
  path: "/",
  tags: [TAG],
  summary: "Create a market",
  description: "A market sells to its countries (each country belongs to one market) and can have a subfolder presence such as /en-in. Only active markets resolve for buyers.",
  request: { body: jsonBody(createMarketSchema) },
  responses: { 201: jsonResponse("The new market", marketEnvelope), ...writeResponses },
}), async (c) => {
  noStore(c);
  const market = await createMarket(c.get("db"), c.req.valid("json"));
  return created(c, { market: presentMarket(market) });
});

app.openapi(createRoute({
  operationId: "dashboard.markets.update",
  permission: MARKETS_EDIT,
  agent: { impact: "money", revision: "required" },
  when: "Use when changing a market's countries, currency, rounding, web address or status.",
  method: "patch",
  path: "/{id}",
  tags: [TAG],
  summary: "Edit a market under the revision the editor loaded",
  description: "Fields left out keep their value. The backup market stays active at the root URL, sells in the shop currency and alone sets a price increment. Another market may sell in its own currency (one an active payment method charges) at its exchange rate, and may price by FX: product prices converted, adjusted by a percentage, rounded up to a step and ending in an amount (MARKETS-DESIGN D5, step 6). A currency change makes open checkouts price again in the new currency.",
  request: { params: marketParam, body: jsonBody(updateMarketSchema) },
  responses: { 200: jsonResponse("The saved market", marketEnvelope), ...writeResponses },
}), async (c) => {
  noStore(c);
  const { priceMode, fxRate, priceAdjustmentPercent, priceRounding, priceEnding, ...body } = c.req.valid("json");
  const id = c.req.valid("param").id;
  // Pricing amounts arrive in major units of the currency the market will sell in.
  const amounts = priceRounding !== undefined || priceEnding !== undefined;
  const currencyCode = amounts ? await currencyAfterEdit(c.get("db"), id, body.currencyCode) : "BDT";
  const pricing = marketPricingInput({ priceMode, fxRate, priceAdjustmentPercent, priceRounding, priceEnding }, currencyCode);
  const market = await saveMarketEdit(c, id, { ...body, ...pricing });
  return ok(c, { market: presentMarket(market) });
});

/** The currency a market sells in after an edit that names `currencyCode` (or not). */
async function currencyAfterEdit(db: Parameters<typeof getMarket>[0], id: string, currencyCode: string | null | undefined): Promise<string> {
  const current = await getMarket(db, id);
  if (currencyCode === undefined) return current.currencyCode;
  return normalizeSupportedCurrencyCode(currencyCode) ?? current.shopCurrencyCode;
}

app.openapi(createRoute({
  operationId: "dashboard.markets.delete",
  permission: MARKETS_EDIT,
  agent: { risk: "destructive", revision: "required" },
  when: "Use when deleting a market that took no orders.",
  method: "delete",
  path: "/{id}",
  tags: [TAG],
  summary: "Delete a market that took no orders",
  description: "Its countries fall back to the backup market and its subfolder stops resolving. The backup market and markets with orders cannot be deleted.",
  request: { params: marketParam, query: z.object({ expectedRevision: z.coerce.number().int().positive() }) },
  responses: { 200: jsonResponse("Deleted", successEnvelope(z.object({ id: z.string() }))), ...writeResponses },
}), async (c) => {
  noStore(c);
  const { id } = c.req.valid("param");
  await deleteMarket(c.get("db"), id, c.req.valid("query").expectedRevision);
  return ok(c, { id });
});

export { app as marketsSettingsRoutes };
