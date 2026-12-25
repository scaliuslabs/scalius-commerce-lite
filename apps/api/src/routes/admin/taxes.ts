// What the taxes screen has beside the tax operations (resources-tax.ts): the one read that opens it, made of
// the same resources, and the sample order that shows what a buyer at an address would pay.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import { MAX_LINE_QUANTITY } from "@scalius/shared/order-limits";
import { toMinor } from "@scalius/shared/money";
import { calculateStorefrontTaxQuote, getTaxConfiguration } from "@scalius/core/modules/tax";
import { resolveActiveDeliveryLocationNames } from "@scalius/core/modules/delivery";
import { readStoreCurrency } from "@scalius/core/modules/markets";
import { requestAppProviders } from "../../plugins/providers/app-providers";
import { ok } from "../../utils/api-response";
import { jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import { majorMoney, minorMoney } from "@scalius/shared/money-field";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { taxRegionResource, TaxRegionResource } from "./resources-settings";
import { classResource, settingsResource, TaxClassResource, TaxSettingsResource } from "./resources-tax";

const app = adminRouter();

app.openapi(createRoute({
  method: "get",
  path: "/",
  operationId: "dashboard.taxes.configuration_get",
  permission: PERMISSIONS.TAXES_VIEW,
  agent: {
    exposure: "excluded",
    reason: "The taxes screen's opening read: every class and region at once can exceed the 65,536-byte structured-result ceiling. Use dashboard.resources.tax_settings.get, tax_classes.list and tax_regions.list.",
  },
  tags: ["Admin - Taxes"],
  summary: "Get everything the taxes screen shows",
  responses: { 200: jsonResponse("Tax configuration", successEnvelope(z.object({
    taxSettings: TaxSettingsResource,
    taxClasses: z.array(TaxClassResource),
    taxRegions: z.array(TaxRegionResource),
  }))) },
}), async (c) => {
  const { settings, classes, regions } = await getTaxConfiguration(c.get("db"));
  return ok(c, { taxSettings: settingsResource(settings), taxClasses: classes.map(classResource), taxRegions: regions.map(taxRegionResource) });
});

const previewRoute = createRoute({
  method: "post",
  path: "/preview",
  operationId: "dashboard.taxes.preview",
  permission: PERMISSIONS.TAXES_VIEW,
  agent: { risk: "read" },
  when: "Use when checking what tax a sample order at an address would pay.",
  tags: ["Admin - Taxes"],
  summary: "Preview the tax of a sample order at an address, server-side",
  description: "Uses the saved regions, rates and provider, also while tax is turned off, and the market of the address's country for whether prices include tax. A Bangladesh address names its City and Thana (and Area); another country's names its admin area or postal code. Without an address the order is taxed where the store ships from.",
  request: { body: jsonBody(z.object({
    amount: majorMoney(z.number().min(0).max(1_000_000_000)),
    quantity: z.number().int().min(1).max(MAX_LINE_QUANTITY).default(1),
    taxClassId: z.string().max(180).nullable().optional(),
    shippingAmount: majorMoney(z.number().min(0).max(1_000_000_000)).default(0),
    discountAmount: majorMoney(z.number().min(0).max(1_000_000_000)).default(0),
    countryCode: z.string().trim().length(2).nullable().optional(),
    adminArea: z.string().trim().max(120).nullable().optional(),
    postalCode: z.string().trim().max(40).nullable().optional(),
    city: z.string().min(1).max(180).nullable().optional(),
    zone: z.string().min(1).max(180).nullable().optional(),
    area: z.string().max(180).nullable().optional(),
  }).strict()) },
  responses: {
    200: jsonResponse("Tax preview", successEnvelope(z.object({
      displayLabel: z.string(),
      pricesIncludeTax: z.boolean(),
      currencyCode: z.string(),
      decimalPlaces: z.number().int(),
      taxMinor: minorMoney(z.number().int(), "named"),
      totalMinor: minorMoney(z.number().int(), "named"),
      countryCode: z.string().length(2).openapi({ description: "The country taxed." }),
      providerId: z.string().openapi({ description: "The provider that calculated." }),
      taxRegionId: z.string().nullable().openapi({ description: "The most specific region whose rates applied to the item." }),
      components: z.array(z.object({ name: z.string(), rateBps: z.number(), amountMinor: z.number().int() }).passthrough()),
    }))),
  },
  onlyErrors: [400, 401, 403],
});

app.openapi(previewRoute, async (c) => {
  const db = c.get("db");
  const body = c.req.valid("json");
  const city = body.city?.trim() || null;
  const zone = body.zone?.trim() || null;
  const area = body.area?.trim() || null;
  const locationNames = city
    ? await resolveActiveDeliveryLocationNames(db, { city, zone: zone ?? "", area })
    : { cityName: null, zoneName: null, areaName: null };
  const hasAddress = Boolean(city || body.countryCode);
  const currency = await readStoreCurrency(db);
  const quote = await calculateStorefrontTaxQuote(db, {
    destination: {
      city,
      zone,
      area,
      ...locationNames,
      ...(hasAddress ? {
        countryCode: body.countryCode?.toUpperCase() ?? null,
        adminArea: body.adminArea ?? null,
        postalCode: body.postalCode ?? null,
      } : {}),
    },
    lines: [{
      lineId: "preview",
      productId: "preview",
      variantId: "preview",
      unitPriceMinor: toMinor(body.amount, currency.decimalPlaces),
      quantity: body.quantity,
      taxClassId: body.taxClassId ?? null,
    }],
    shippingMinor: toMinor(body.shippingAmount, currency.decimalPlaces),
    discountMinor: toMinor(body.discountAmount, currency.decimalPlaces),
    currency: { code: currency.code, decimalPlaces: currency.decimalPlaces, priceIncrementMinor: currency.priceIncrementMinor },
  }, undefined, { apps: requestAppProviders(c), sample: true });
  return ok(c, {
    displayLabel: quote.displayLabel,
    pricesIncludeTax: quote.pricesIncludeTax,
    currencyCode: quote.currencyCode,
    decimalPlaces: quote.decimalPlaces,
    taxMinor: quote.taxMinor,
    totalMinor: quote.totalMinor,
    countryCode: quote.jurisdiction.countryCode,
    providerId: quote.jurisdiction.providerId,
    taxRegionId: quote.lines[0]?.taxRegionId ?? null,
    components: [
      ...quote.lines.flatMap((line) => line.components),
      ...quote.shipping.components,
    ],
  });
});

export { app as adminTaxRoutes };
