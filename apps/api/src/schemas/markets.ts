// Markets on the wire (docs/MARKETS-DESIGN.md D4): the public presence matrix
// the storefront resolves pages against, and the dashboard's market record.
import { z } from "@hono/zod-openapi";
import {
  MARKET_HANDLE_MAX_LENGTH,
  MARKET_NAME_MAX_LENGTH,
  MAX_MARKET_COUNTRIES,
  MAX_MARKETS,
} from "@scalius/shared/markets";
import { MAX_STORE_LANGUAGES } from "@scalius/shared/translations";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { LIST_PRICE_CHOICES } from "@scalius/shared/market-pricing";
import { fromMinor, toMinor } from "@scalius/shared/money";
import { minorMoney } from "@scalius/shared/money-field";

const presenceFields = {
  value: z.string().max(5).openapi({ description: "The subfolder (`en-in`: the language and the country), or `''` for the root URL, which only the backup market holds." }),
  locale: z.string().length(2).openapi({ description: "The language of the presence's pages (ISO 639-1)." }),
};

const marketPresenceSchema = z.object(presenceFields).openapi("MarketPresence");

const publicMarketSchema = z.object({
  id: z.string(),
  handle: z.string(),
  name: z.string(),
  isBackup: z.boolean().openapi({ description: "The backup market catches every buyer no other market matches and is sold at the root URL." }),
  currencyCode: z.string().length(3).optional().openapi({ description: "The currency it sells in when it is not the shop currency (absent: the shop currency)." }),
  countries: z.array(z.string().length(2)).max(MAX_MARKET_COUNTRIES),
  presences: z.array(marketPresenceSchema).max(MAX_MARKETS),
}).openapi("PublicMarket");

export const marketMatrixSchema = z.object({
  markets: z.array(publicMarketSchema).max(MAX_MARKETS),
}).openapi("MarketMatrix", {
  description: "Every active market with its countries and subfolder presences, backup first. Draft markets are left out.",
});

export const marketRecordSchema = z.object({
  id: z.string(),
  handle: z.string(),
  name: z.string(),
  status: z.enum(["draft", "active"]).openapi({ description: "Only active markets resolve for buyers." }),
  isBackup: z.boolean(),
  revision: z.number().int().positive(),
  countries: z.array(z.string().length(2)).max(MAX_MARKET_COUNTRIES),
  // Inline, not the named component: a nullable reference loses its null in the generated client types.
  presence: z.object(presenceFields).nullable().openapi({ description: "The root presence of the backup market, or the market's first subfolder; null when it has none." }),
  languages: z.array(z.string().length(2)).openapi({ description: "The languages buyers can read the market in, the one shown first at the start: one web address each, with the market's ending (`nl`, `fr`: `/nl-be`, `/fr-be`). The backup market's is the store's default language; it is also read in every other published language." }),
  currencyCode: z.string().openapi({ description: "The currency it sells in: its own, else the shop currency. The backup market always sells in the shop currency." }),
  shopCurrencyCode: z.string().openapi({ description: "The shop currency: the store's books." }),
  ownCurrency: z.boolean().openapi({ description: "True when it sells in its own currency: its prices are your product prices converted at its exchange rate, unless a price list fixes them." }),
  priceIncrementMinor: minorMoney(z.number().int().positive(), "named").openapi({ description: "The price increment its prices use, in minor units: the backup market's own, inherited by every market in the shop currency; a market in its own currency uses that currency's (whole taka for BDT, else the minor unit)." }),
  priceIncrementInherited: z.boolean(),
  pricesIncludeTax: z.boolean().openapi({ description: "Whether the market's prices include tax: checkout adds tax on top when false, and shows it as included when true." }),
  priceMode: z.enum(["fixed", "fx"]).openapi({ description: "`fixed`: product prices and the market's fixed price lists. `fx`: product prices converted at its exchange rate, adjusted, rounded up and ending as set. The backup market is always `fixed`." }),
  fxRate: z.string().nullable().openapi({ description: "The manual exchange rate (market currency per shop currency unit); null uses the rate source. A market in the shop currency converts at 1." }),
  fxRateAsOf: z.string().nullable().openapi({ format: "date-time", description: "When the rate was last set: by the merchant, or taken from the exchange rate app." }),
  fxRateSource: z.string().openapi({ description: "Who sets the rate: `manual` (the merchant) or an exchange rate app provider (`<plugin id>:<provider id>`), whose rate is refreshed on the scheduled tick." }),
  fxLockMinutes: z.number().int().openapi({ description: "Deadline after placement to start a new buyer payment session for a wholly unpaid foreign-currency order (5 to 1,440 minutes). Placed amounts never change." }),
  priceAdjustmentPercent: z.number().openapi({ description: "Raises (positive) or lowers (negative) FX-derived prices by this percentage." }),
  priceRounding: z.number().nullable().openapi({ description: "FX-derived prices round up to this step (major units, such as 10 for 10 taka); null rounds to the price increment." }),
  priceEnding: z.number().nullable().openapi({ description: "What a rounded price ends in within its step (major units: 9 with a step of 10 ends prices in 9); null for none." }),
  hasOrders: z.boolean().openapi({ description: "A market that took orders cannot be deleted; set it to draft instead." }),
  createdAt: z.string().openapi({ format: "date-time" }),
  updatedAt: z.string().openapi({ format: "date-time" }),
}).openapi("Market");

const presenceInputSchema = z.object({
  value: z.string().trim().max(5),
  locale: z.string().trim().length(2),
});

export const createMarketSchema = z.object({
  name: z.string().trim().min(1).max(MARKET_NAME_MAX_LENGTH),
  handle: z.string().trim().min(1).max(MARKET_HANDLE_MAX_LENGTH).optional().openapi({ description: "Derived from the name when omitted." }),
  status: z.enum(["draft", "active"]).default("draft"),
  countries: z.array(z.string().trim().length(2)).min(1).max(MAX_MARKET_COUNTRIES),
  presence: presenceInputSchema.nullable().default(null).openapi({ description: "A subfolder presence such as `{ value: \"en-in\", locale: \"en\" }`." }),
  languages: z.array(z.string().trim().length(2)).max(MAX_STORE_LANGUAGES).optional().openapi({ description: "The languages buyers can read, the one shown first at the start: one web address each, ending in the presence's country, else in the market's first country." }),
  pricesIncludeTax: z.boolean().optional().openapi({ description: "Whether its prices include tax; omitted: the backup market's." }),
}).strict();

const listPricesSchema = z.enum(LIST_PRICE_CHOICES).openapi({ description: "With a new currency, what the market's price lists charge in it. `earlier` (the default): the prices they have in it from when the market last sold in it, and today's converted for a SKU without one. `today`: today's prices converted for all; the earlier ones go." });

export const updateMarketSchema = z.object({
  expectedRevision: z.number().int().positive(),
  name: z.string().trim().min(1).max(MARKET_NAME_MAX_LENGTH).optional(),
  handle: z.string().trim().min(1).max(MARKET_HANDLE_MAX_LENGTH).optional(),
  status: z.enum(["draft", "active"]).optional(),
  countries: z.array(z.string().trim().length(2)).max(MAX_MARKET_COUNTRIES).optional(),
  presence: presenceInputSchema.nullable().optional().openapi({ description: "Backup market: only the root's language. Other markets: the first subfolder (its other languages stay), or null to remove every subfolder." }),
  languages: z.array(z.string().trim().length(2)).max(MAX_STORE_LANGUAGES).optional().openapi({ description: "Other markets: the languages buyers can read, the one shown first at the start; the whole list. An empty list removes every subfolder. A language taken out stops being served: its addresses lead to the same page in the market's first language." }),
  priceIncrementMinor: minorMoney(z.number().int().positive().max(1_000), "named").optional().openapi({ description: "Backup market only: 1 (minor units) or the currency's whole unit (100 for BDT)." }),
  currencyCode: z.string().trim().length(3).nullable().optional().openapi({ description: "Non-backup markets: the currency it sells in (ISO 4217); null or the shop currency sells in the shop currency. Another currency needs `fxRate` and at least one active payment method that charges it. Open checkouts price again in the new currency." }),
  fxLockMinutes: z.number().int().min(5).max(1_440).optional().openapi({ description: "Minutes after placement to start a new buyer payment session while wholly unpaid in a foreign currency (default 30). Placed amounts never change." }),
  pricesIncludeTax: z.boolean().optional().openapi({ description: "Whether its prices include tax (checkout and the order's tax read the order's market)." }),
  // How a non-backup market prices (MARKETS-DESIGN D5).
  priceMode: z.enum(["fixed", "fx"]).optional().openapi({ description: "Non-backup markets: `fixed` or `fx` (product prices converted, adjusted and rounded)." }),
  fxRate: z.string().trim().max(25).nullable().optional().openapi({ description: "The manual exchange rate: units of the market currency per shop currency unit (a market in the shop currency converts at 1). Ignored while an app sets the rate." }),
  fxRateSource: z.string().trim().min(1).max(160).optional().openapi({ description: "Non-backup markets in their own currency: `manual`, or an exchange rate app provider (`<plugin id>:<provider id>`, from `GET /admin/settings/providers?kind=fx`). Choosing an app asks it for the rate now; the save fails when it cannot answer." }),
  priceAdjustmentPercent: z.number().min(-99).max(1_000).optional().openapi({ description: "Raises or lowers FX-derived prices by this percentage (two decimals)." }),
  priceRounding: z.number().positive().nullable().optional().openapi({ description: "Round FX-derived prices up to this step (major units); null: the price increment." }),
  priceEnding: z.number().positive().nullable().optional().openapi({ description: "End rounded prices in this amount within the step (major units); null for none." }),
  listPrices: listPricesSchema.optional(),
}).strict();

/** What a change of currency would do to the market's price lists, as the save would. */
export const marketCurrencyPreviewQuery = z.object({
  currencyCode: z.string().trim().length(3),
  fxRate: z.string().trim().max(25).optional(),
  fxRateSource: z.string().trim().min(1).max(160).optional(),
  priceRounding: z.coerce.number().positive().optional(),
  priceEnding: z.coerce.number().positive().optional(),
  listPrices: listPricesSchema.optional(),
});

export const marketCurrencyPreviewSchema = z.object({
  fromCurrencyCode: z.string(),
  currencyCode: z.string(),
  rate: z.string().openapi({ description: "Units of the new currency per unit of the old one." }),
  prices: z.number().int(),
  converted: z.number().int().openapi({ description: "How many of them are today's prices, converted." }),
  earlier: z.object({ prices: z.number().int(), changedAt: z.iso.datetime() }).nullable().openapi({ description: "The prices the lists have in the new currency already, and when they last changed; null: none." }),
  compareAtDropped: z.number().int().openapi({ description: "Struck-through prices rounding leaves no higher than their price: they are removed." }),
  samples: z.array(z.object({
    productName: z.string(),
    variantLabel: z.string().nullable(),
    minQuantity: z.number().int(),
    todayMinor: minorMoney(z.number().int(), "named").nullable().openapi({ description: "Today's price, in the old currency; null: none." }),
    exactMinor: minorMoney(z.number().int(), "named").nullable().openapi({ description: "Today's price at the rate, before rounding; null for an earlier price." }),
    amountMinor: minorMoney(z.number().int(), "named").openapi({ description: "The new price." }),
  })),
});

/** The dashboard record with dates as ISO strings and pricing amounts in major units. */
export function presentMarket<T extends {
  createdAt: Date;
  updatedAt: Date;
  currencyCode: string;
  priceAdjustmentBps: number;
  priceRoundingMinor: number | null;
  priceEndingMinor: number | null;
  fxRateAsOf: Date | null;
}>(market: T) {
  const { priceAdjustmentBps, priceRoundingMinor, priceEndingMinor, fxRateAsOf, ...rest } = market;
  const places = getDecimalPlaces(market.currencyCode);
  return {
    ...rest,
    fxRateAsOf: fxRateAsOf ? fxRateAsOf.toISOString() : null,
    priceAdjustmentPercent: priceAdjustmentBps / 100,
    priceRounding: priceRoundingMinor === null ? null : fromMinor(priceRoundingMinor, places),
    priceEnding: priceEndingMinor === null ? null : fromMinor(priceEndingMinor, places),
    createdAt: market.createdAt.toISOString(),
    updatedAt: market.updatedAt.toISOString(),
  };
}

/** A market update's pricing fields in the service's minor units and basis points. */
export function marketPricingInput(
  input: { priceMode?: "fixed" | "fx"; fxRate?: string | null; priceAdjustmentPercent?: number; priceRounding?: number | null; priceEnding?: number | null },
  currencyCode: string,
) {
  const places = getDecimalPlaces(currencyCode);
  const minor = (value: number | null | undefined) => value === undefined ? undefined : value === null ? null : toMinor(value, places);
  return {
    ...(input.priceMode === undefined ? {} : { priceMode: input.priceMode }),
    ...(input.fxRate === undefined ? {} : { fxRate: input.fxRate }),
    ...(input.priceAdjustmentPercent === undefined ? {} : { priceAdjustmentBps: Math.round(input.priceAdjustmentPercent * 100) }),
    ...(input.priceRounding === undefined ? {} : { priceRoundingMinor: minor(input.priceRounding) }),
    ...(input.priceEnding === undefined ? {} : { priceEndingMinor: minor(input.priceEnding) }),
  };
}

/**
 * The page's market presence on a market-keyed public read (MARKETS-DESIGN
 * D4, D5): its market prices the products the read shows.
 */
export const marketPresenceQueryField = z.string().max(5).optional().openapi({
  description: "The page's subfolder presence (`en-in`); its market prices the products shown. Omit for the root (the backup market). An inactive or unknown presence answers 404.",
});

export const marketPresenceQuerySchema = z.object({ presence: marketPresenceQueryField });

/** The rate a checkout in a market's own currency converts shop amounts at (MARKETS-DESIGN step 6). */
export const checkoutFxSchema = z.object({
  shopCurrencyCode: z.string().openapi({ description: "The shop currency: the store's books." }),
  rate: z.string().openapi({ description: "Units of the checkout currency per shop currency unit (an exact decimal)." }),
  source: z.string().openapi({ description: "`manual`: the market's rate set by the merchant; else a rate provider's id." }),
  asOf: z.string().nullable().openapi({ format: "date-time", description: "When the rate was set." }),
  lockedUntil: z.string().openapi({ format: "date-time", description: "An order placed now keeps this rate until then." }),
}).nullable().openapi({ description: "Null when the checkout is in the shop currency." });
