import { OpenAPIHono, z } from "@hono/zod-openapi";
import { createRoute } from "../openapi/route";

import { deliveryRateInCurrency, expectedDeliveryToday, listDeliveryRatesForDestination, presenceMarketCurrency } from "@scalius/core/modules/delivery";
import { readCountryMarketCurrency } from "@scalius/core/modules/markets";
import { applyTranslation, readTranslationChains } from "@scalius/core/modules/translations";
import { publicMarketPresence, publicTranslation } from "../utils/public-market";
import { marketPresentment } from "@scalius/shared/presentment";
import { isFxRate } from "@scalius/shared/money-chain";
import { getCurrencyConfig } from "@scalius/core/modules/settings";
import { fromMinor } from "@scalius/shared/money";

import { ok } from "../utils/api-response";
import { deliveryDaysSchema, deliveryPromiseSchema } from "../schemas/delivery-promise";
import { jsonResponse, successEnvelope } from "../schemas/responses";
const app = new OpenAPIHono<{ Bindings: Env }>();

const locationId = z.string().trim().min(1).max(128).optional();

// GET /shipping-methods — the delivery rates offered for a destination
const listShippingMethodsRoute = createRoute({
  method: "get",
  path: "/",
  operationId: "storefront.shipping_methods.list",
  agent: { limits: { request: 16_384, response: 32_768 } },
  when: "Use when a buyer asks what delivery to their city costs, whether the shop delivers there, or where they can pick up.",
  tags: ["Shipping Methods"],
  summary: "List the delivery rates offered for a destination",
  description:
    "With a destination, returns the rates of the shipping zone it belongs to plus every local pickup rate (`kind: \"pickup\"`); no delivery rate means the store doesn't deliver there. A destination is Bangladesh's cityId (plus zoneId/areaId when chosen), or another country's countryCode with its adminArea and postalCode when known. Its zone is the most specific match: Bangladesh location, then postal-code prefix, then admin area, then the whole country. Without a destination, returns every active rate. `fee` is the rate's charge; checkout charges nothing once the items subtotal (before discounts) reaches `freeOver`. `countries` are the countries the rate's zone serves, `entire` when every address there gets this zone. Amounts are in `currencyCode`, as checkout charges them: delivery in the currency of the market selling to the destination (without one, the presence's market's), pickup in the store's own.",
  request: {
    query: z.object({
      countryCode: z.string().trim().regex(/^[A-Za-z]{2}$/, "Use a two-letter ISO country code.").optional(),
      cityId: locationId,
      zoneId: locationId,
      areaId: locationId,
      adminArea: z.string().trim().min(1).max(120).optional(),
      postalCode: z.string().trim().min(1).max(20).optional(),
    }),
  },
  responses: {
    200: jsonResponse("Shipping methods list", successEnvelope(z.object({
      shippingMethods: z.array(z.object({
        id: z.string().max(128),
        name: z.string().max(100),
        fee: z.number().min(0),
        currencyCode: z.string().length(3).openapi({ description: "The currency of every amount of this rate." }),
        rateSource: z.string().max(200).openapi({ description: "flat for a configured fee; otherwise the courier provider. Calculated fees are available only in the checkout quote." }),
        freeOver: z.number().min(0).nullable(),
        kind: z.enum(["delivery", "pickup"]),
        countries: z.array(z.object({
          code: z.string().length(2),
          entire: z.boolean().openapi({
            description: "True when every address in the country gets this rate's zone; false when only part of it does (a region, postal codes or Bangladesh delivery areas, or another zone holds part of it).",
          }),
        })).max(250).openapi({
          description: "The countries the rate's shipping zone serves. Empty for local pickup, which is offered to every buyer.",
        }),
        pickupAddress: z.string().max(500).nullable(),
        pickupHours: z.string().max(120).nullable(),
        description: z.string().max(255).nullable(),
        deliveryDays: deliveryDaysSchema.nullable().openapi({ description: "How many days the delivery takes; null: nothing is promised (always for pickup)." }),
        expectedDelivery: deliveryPromiseSchema.nullable().openapi({ description: "The same as dates, for an order placed today in the store's time zone." }),
        isActive: z.boolean(),
        sortOrder: z.number().int(),
        createdAt: z.string().nullable(),
        profileRates: z.array(z.object({
          profileId: z.string().max(128),
          fee: z.number().min(0),
          minWeightGrams: z.number().int().nullable(),
          maxWeightGrams: z.number().int().nullable(),
          minSubtotal: z.number().min(0).nullable(),
          maxSubtotal: z.number().min(0).nullable(),
          freeOver: z.number().min(0).nullable(),
        })).max(200).openapi({
          description: "Shipping profiles' own rates behind this option: a product of `profileId` pays the cheapest one its items fit (weight and order-value bands), not `fee`. A product whose profile has none here pays as the default profile's (`shp_default`) do. Empty: every product pays `fee`.",
        }),
      })).max(100),
    }))),
  },
  onlyErrors: [400, 500],
});

app.openapi(listShippingMethodsRoute, async (c) => {
  const db = c.get("db");
  const { countryCode, cityId, zoneId, areaId, adminArea, postalCode } = c.req.valid("query");
  const foreign = countryCode !== undefined && countryCode.toUpperCase() !== "BD";
  // Bangladesh is a destination once its city is known; another country by itself.
  const destination = foreign
    ? { countryCode, adminArea, postalCode }
    : cityId ? { countryCode: "BD", city: cityId, zone: zoneId, area: areaId } : null;
  // A presence's market currency and rate ride in the rate statement (MARKETS-DESIGN step 6); an
  // address is priced in the market selling to its country, whatever page asks (`pricingMarketOf`).
  const presence = publicMarketPresence(c);
  const [rates, currency, destinationMarket] = await Promise.all([
    listDeliveryRatesForDestination(db, destination, { presence: presence || null }),
    getCurrencyConfig(db),
    destination ? readCountryMarketCurrency(db, destination.countryCode) : null,
  ]);
  // In a market's own currency, fees and free-over amounts are converted at
  // its rate and rounded to its increment, as checkout charges them; no
  // usable rate shows no delivery (fail closed).
  const own = destination ? destinationMarket : presence ? presenceMarketCurrency(rates[0]?.presenceMarket) : null;
  const money = own && own.currencyCode !== currency.code
    ? own.rate && isFxRate(own.rate)
      ? marketPresentment({
        shop: { code: currency.code, decimalPlaces: currency.decimalPlaces, priceIncrementMinor: 1 },
        currencyCode: own.currencyCode,
        rate: own.rate,
      })
      : null
    : undefined;
  // Pickup is sold in the shop's own market, whatever page or address lists it.
  const offered = rates.flatMap((rate) => {
    const own = rate.kind === "pickup" ? undefined : money;
    if (own === null) return [];
    const decimalPlaces = own?.decimalPlaces ?? currency.decimalPlaces;
    return [{
      // The conversion checkout itself uses, the bands of a shipping profile included.
      rate: deliveryRateInCurrency(rate, own),
      currencyCode: own?.currencyCode ?? currency.code,
      amount: (minor: number) => fromMinor(minor, decimalPlaces),
      amountOrNull: (minor: number | null) => minor === null ? null : fromMinor(minor, decimalPlaces),
    }];
  });
  // A presence's rate names in its language (MARKETS-DESIGN D9); one more statement there, none at the root.
  const translation = publicTranslation(c);
  const chains = await readTranslationChains(db, translation, "shipping_method", rates.map((rate) => rate.id));

  return ok(c, {
    // zoneId and updatedAt are left out: they change without changing what a buyer sees.
    shippingMethods: offered.map(({ currencyCode, amount, amountOrNull, rate: { zoneId: _zoneId, feeMinor, freeOverMinor, createdAt, updatedAt: _updatedAt, presenceMarket: _presenceMarket, rateService: _rateService, fallbackFeeMinor: _fallbackFeeMinor, rateToken: _rateToken, rateCurrency: _rateCurrency, rateCod: _rateCod, profileRates, ...rate } }) => ({
      ...applyTranslation(rate, chains.get(rate.id) ?? [], { name: "name", description: "description", pickupHours: "pickupHours" }),
      rateSource: rate.rateSource ?? "flat",
      fee: amount(feeMinor),
      currencyCode,
      expectedDelivery: expectedDeliveryToday(rate),
      freeOver: amountOrNull(freeOverMinor),
      createdAt: createdAt instanceof Date ? createdAt.toISOString() : null,
      profileRates: profileRates.map((profileRate) => ({
        profileId: profileRate.profileId,
        fee: amount(profileRate.feeMinor),
        minWeightGrams: profileRate.minWeightGrams,
        maxWeightGrams: profileRate.maxWeightGrams,
        minSubtotal: amountOrNull(profileRate.minSubtotalMinor),
        maxSubtotal: amountOrNull(profileRate.maxSubtotalMinor),
        freeOver: amountOrNull(profileRate.freeOverMinor),
      })),
    })),
  });
});

export { app as shippingMethodRoutes };
