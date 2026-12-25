// Market writes in the stable app API (operation-registry/README.md), mounted
// at /admin/resources beside the market reads (resources-settings.ts): a
// multi-currency or cross-border app creates, edits and deletes markets, and
// every write answers the written `MarketResource` (`{ market }`). The rules
// are core `markets` (one market per country, the backup market's rules, no
// delete of a market with orders) and market-writes.ts, which the dashboard's
// own edit runs too (an exchange rate app's rate asked now, a currency an
// active payment method charges, the catalogue rebuild after the backup
// market's price increment changes).
//
// Amounts are integer minor units of the market's currency; the exchange rate
// is an exact decimal string (a rate, not money); the price adjustment is
// basis points. An edit or delete names the market's `revision` as
// `expectedRevision` (stale: 409 `market_revision_conflict`). The scope is
// the Sensitive write_markets (settings.markets.edit). The backup market's
// language is the store's default language: changing it needs
// settings.general.edit, which no app scope confers (403).
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import { createMarket, deleteMarket } from "@scalius/core/modules/markets";
import { MARKET_HANDLE_MAX_LENGTH, MARKET_NAME_MAX_LENGTH, MAX_MARKET_COUNTRIES } from "@scalius/shared/markets";
import { MAX_STORE_LANGUAGES } from "@scalius/shared/translations";
import { MARKET_PRICE_ADJUSTMENT_MAX_BPS, MARKET_PRICE_ADJUSTMENT_MIN_BPS, MARKET_PRICE_MODES } from "@scalius/shared/market-pricing";
import { MAX_FX_LOCK_MINUTES, MIN_FX_LOCK_MINUTES } from "@scalius/shared/presentment";
import { MAX_MINOR_AMOUNT } from "@scalius/shared/money";
import { minorMoney } from "@scalius/shared/money-field";
import { created, ok } from "../../utils/api-response";
import { jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import { idempotencyKeyHeaderSchema } from "./idempotency";
import { MarketResource, marketResource } from "./resources-settings";
import { saveMarketEdit } from "./settings/market-writes";
import { MARKETS_EDIT } from "@scalius/core/auth/rbac/route-permissions/shared";

const app = adminRouter();

const TAG = "App API - Markets";
const idParam = z.object({ id: z.string().min(1).max(64) });
const marketEnvelope = successEnvelope(z.object({ market: MarketResource }));
const presenceInput = z.object({
  value: z.string().trim().max(5).openapi({ description: "The subfolder: the language and the country (`en-in`)." }),
  locale: z.string().trim().length(2).openapi({ description: "The language of its pages (ISO 639-1), the subfolder's first two letters." }),
}).strict();

const createBody = z.object({
  name: z.string().trim().min(1).max(MARKET_NAME_MAX_LENGTH),
  handle: z.string().trim().min(1).max(MARKET_HANDLE_MAX_LENGTH).optional().openapi({ description: "Lowercase letters, digits and single dashes; derived from the name when omitted." }),
  status: z.enum(["draft", "active"]).default("draft").openapi({ description: "Only an active market resolves for buyers (default draft)." }),
  countries: z.array(z.string().trim().length(2)).min(1).max(MAX_MARKET_COUNTRIES).openapi({ description: "ISO 3166-1 alpha-2 codes. A country belongs to one market: one another market sells to is refused with 409." }),
  presence: presenceInput.nullable().default(null).openapi({ description: "A subfolder web presence such as `{ value: \"en-in\", locale: \"en\" }`; an active market publishes its language. Null: none." }),
  languages: z.array(z.string().trim().length(2)).max(MAX_STORE_LANGUAGES).optional().openapi({ description: "The languages buyers can read (ISO 639-1), the one shown first at the start: one web address each (`nl`, `fr`: `/nl-be`, `/fr-be`), ending in the presence's country, else in the first country sent. An active market publishes them." }),
  pricesIncludeTax: z.boolean().optional().openapi({ description: "Whether its prices include tax; omitted: the backup market's." }),
}).strict();

const amountInMarketCurrency = (description: string) => minorMoney(z.number().int().min(1).max(MAX_MINOR_AMOUNT), "named").nullable().optional()
  .openapi({ description: `${description} In minor units of the market's currency (\`currency\` when sent, else its current one), a whole number of its price increments.` });

const updateBody = z.object({
  expectedRevision: z.number().int().min(1).openapi({ description: "The market's `revision` you read; a market changed since is refused with 409 and nothing changes." }),
  name: z.string().trim().min(1).max(MARKET_NAME_MAX_LENGTH).optional(),
  handle: z.string().trim().min(1).max(MARKET_HANDLE_MAX_LENGTH).optional(),
  status: z.enum(["draft", "active"]).optional().openapi({ description: "The backup market is always active." }),
  countries: z.array(z.string().trim().length(2)).max(MAX_MARKET_COUNTRIES).optional().openapi({ description: "The whole list (replaces it); a market other than the backup keeps at least one." }),
  presence: presenceInput.nullable().optional().openapi({ description: "Another market: its first subfolder (its other languages stay), or null to remove every subfolder. The backup market keeps the root (`value: \"\"`); its language is the store's default language: changing it needs settings.general.edit, which no app scope confers (403)." }),
  languages: z.array(z.string().trim().length(2)).max(MAX_STORE_LANGUAGES).optional().openapi({ description: "Another market: the languages buyers can read (ISO 639-1), the one shown first at the start; the whole list, and an empty one removes every subfolder." }),
  pricesIncludeTax: z.boolean().optional(),
  priceIncrementMinor: minorMoney(z.number().int().min(1).max(MAX_MINOR_AMOUNT), "named").optional().openapi({ description: "The backup market only: the step its prices move in, 1 (the minor unit) or the currency's whole unit (100 for BDT). A change reprices the catalogue's cards." }),
  currency: z.string().trim().length(3).nullable().optional().openapi({ description: "Another market: the currency it sells in (ISO 4217); null or the shop currency sells in the shop currency. Another currency needs an exchange rate and an active payment method that charges it. Open checkouts price again in the new currency; its rounding and ending are cleared unless sent." }),
  fxLockMinutes: z.number().int().min(MIN_FX_LOCK_MINUTES).max(MAX_FX_LOCK_MINUTES).optional().openapi({ description: "Minutes after placement an unpaid foreign-currency order may start a new payment session; placed amounts never change." }),
  priceMode: z.enum(MARKET_PRICE_MODES).optional().openapi({ description: "Another market: `fixed` (product prices and its fixed price lists) or `fx` (converted, adjusted and rounded). A market in its own currency is `fx`." }),
  fxRate: z.string().trim().min(1).max(25).nullable().optional().openapi({ description: "Units of `currency` per unit of the shop currency, an exact decimal string (`0.71`); a market in the shop currency converts at 1. Refused while an exchange rate app sets the rate (send `fxRateSource: \"manual\"` with it)." }),
  fxRateSource: z.string().trim().min(1).max(160).optional().openapi({ description: "Who sets the rate of a market in its own currency: `manual`, or an installed exchange rate app's provider (`<app id>:<provider id>`), which is asked for the rate now (the edit fails without a recent one) and refreshes it on the scheduled tick." }),
  priceAdjustmentBps: z.number().int().min(MARKET_PRICE_ADJUSTMENT_MIN_BPS).max(MARKET_PRICE_ADJUSTMENT_MAX_BPS).optional().openapi({ description: "Raises (positive) or lowers (negative) FX-derived prices, in basis points: 500 is +5%." }),
  priceRoundingMinor: amountInMarketCurrency("FX-derived prices round up to this step; null: the price increment."),
  priceEndingMinor: amountInMarketCurrency("What a rounded price ends in within its step (needs a rounding step, below it); null for none."),
}).strict();

app.openapi(createRoute({
  operationId: "dashboard.resources.markets.create",
  permission: MARKETS_EDIT,
  agent: { impact: "money", batch: "forbidden" },
  when: "Use when an app adds a market selling to new countries, with an optional web address subfolder.",
  method: "post",
  path: "/markets",
  tags: [TAG],
  summary: "Create a market",
  description: "A market sells to its countries (each country belongs to one market) in the shop currency until an edit gives it its own (markets.update). It may have a web address such as /en-in, one for each of its languages. A store has at most 50 markets. Only an active market resolves for buyers.",
  request: { headers: idempotencyKeyHeaderSchema, body: jsonBody(createBody) },
  responses: { 201: jsonResponse("The market", marketEnvelope) },
  errors: [409],
}), async (c) => {
  const market = await createMarket(c.get("db"), c.req.valid("json"));
  return created(c, { market: marketResource(market) });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.markets.update",
  permission: MARKETS_EDIT,
  agent: { impact: "money", revision: "required", batch: "forbidden" },
  when: "Use when an app changes a market's countries, currency, exchange rate, price adjustment, rounding, web address or status.",
  method: "patch",
  path: "/markets/{id}",
  tags: [TAG],
  summary: "Edit a market",
  description: "Changes the fields sent under the revision read; fields left out keep their value. Another market may sell in its own currency at its exchange rate, priced from the product prices converted, adjusted, rounded up to a step and ending in an amount, unless a price list fixes them. The backup market sells in the shop currency at the product prices; only its name, handle, countries, whether its prices include tax and its price increment change.",
  request: { headers: idempotencyKeyHeaderSchema, params: idParam, body: jsonBody(updateBody) },
  responses: { 200: jsonResponse("The market", marketEnvelope) },
  errors: [409],
}), async (c) => {
  const { currency, ...edit } = c.req.valid("json");
  const market = await saveMarketEdit(c, c.req.valid("param").id, {
    ...edit,
    ...(currency === undefined ? {} : { currencyCode: currency }),
  }, { refuseIgnoredRate: true });
  return ok(c, { market: marketResource(market) });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.markets.delete",
  permission: MARKETS_EDIT,
  agent: { risk: "destructive", revision: "required", batch: "forbidden" },
  when: "Use when an app deletes a market that took no orders.",
  method: "delete",
  path: "/markets/{id}",
  tags: [TAG],
  summary: "Delete a market that took no orders",
  description: "Its countries fall back to the backup market and its web addresses stop resolving. The backup market and a market that took orders are never deleted (set it to draft instead).",
  request: {
    headers: idempotencyKeyHeaderSchema,
    params: idParam,
    query: z.object({ expectedRevision: z.coerce.number().int().min(1).openapi({ description: "The market's `revision` you read." }) }),
  },
  responses: { 200: jsonResponse("Deleted", successEnvelope(z.object({ id: z.string(), deleted: z.literal(true) }))) },
  errors: [409],
}), async (c) => {
  const { id } = c.req.valid("param");
  await deleteMarket(c.get("db"), id, c.req.valid("query").expectedRevision);
  return ok(c, { id, deleted: true as const });
});

export { app as adminResourceMarketRoutes };
