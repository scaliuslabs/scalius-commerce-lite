import { z } from "@hono/zod-openapi";
import { createRoute } from "../../../openapi/route";
import { adminRouter } from "../admin-router";
import {
    MAX_DELIVERY_AMOUNT,
    MAX_PROFILE_RATES,
    MAX_SHIPPING_WEIGHT_GRAMS,
    MAX_ZONE_LOCATIONS,
    createShippingProfile,
    deleteShippingProfile,
    listShippingProfiles,
    updateShippingProfile,
    MAX_ZONE_RATES,
    MAX_ZONE_REGIONS,
    applyDeliveryZoneTemplate,
    isDeliveryZoneTemplateLanguage,
    createDeliveryZone,
    deleteDeliveryZone,
    listDeliveryZones,
    updateDeliveryZone,
    updateDeliveryZoneRate,
    updatePickupRates,
} from "@scalius/core/modules/delivery";
import { getCurrencyConfig } from "@scalius/core/modules/settings";
import { readStoreCurrency } from "@scalius/core/modules/markets";
import { readDefaultStoreLanguage } from "@scalius/core/modules/translations";
import { DELIVERY_ZONE_TEMPLATES, type DeliveryZoneTemplate } from "@scalius/shared/delivery-zone-templates";
import { isQualifiedProviderId } from "@scalius/shared/plugins/providers/kinds";

import { ok, created, noContent } from "../../../utils/api-response";
import {
  jsonBody,
  jsonResponse,
  noContentResponse,
  successEnvelope,
} from "../../../schemas/responses";
import { majorMoney } from "@scalius/shared/money-field";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { DELIVERY_METHODS_READ } from "@scalius/core/auth/rbac/route-permissions/shared";

// Shipping zones (Shopify's model, MARKETS-DESIGN step 3b): the countries,
// admin areas, postal-code prefixes and Bangladesh delivery areas each zone
// serves, its delivery rates, and local pickup. Rates are checkout data and
// feed Product/Offer JSON-LD and catalog feeds on cached pages; database
// triggers advance dependencies.
const app = adminRouter();

const TAGS = ["Admin - Shipping Zones"];

const amount = (message: string) => majorMoney(z.number().min(0, "Enter 0 or more.").max(MAX_DELIVERY_AMOUNT, message));

const rateInputSchema = z.object({
    id: z.string().max(128).optional().nullable(),
    name: z.string().trim().min(1, "Enter a name buyers will see.").max(100),
    fee: amount("Enter a charge up to 1,00,000."),
    freeOver: amount("Enter an amount up to 1,00,000.").optional().nullable(),
    rateSource: z.string().max(160).refine((value) => value === "flat" || isQualifiedProviderId(value), "Choose a courier app or a fixed charge.").optional()
        .openapi({ description: "`flat` or a courier app's rate provider. A new rate without it is flat; a kept one keeps its own." }),
    rateService: z.string().trim().max(128).optional().nullable(),
    fallbackFee: amount("Enter a fallback charge up to 1,00,000.").optional().nullable(),
    description: z.string().max(255).optional().nullable(),
    kind: z.enum(["delivery", "pickup"]).optional(),
    pickupAddress: z.string().max(500, "Use 500 characters or fewer.").optional().nullable(),
    pickupHours: z.string().max(120, "Use 120 characters or fewer.").optional().nullable(),
    isActive: z.boolean(),
}).superRefine((rate, ctx) => {
    if (rate.kind === "pickup" && rate.rateSource !== undefined && rate.rateSource !== "flat") {
        ctx.addIssue({ code: "custom", path: ["rateSource"], message: "Pickup uses a fixed charge." });
    }
    if (rate.rateSource === "flat") {
        if (rate.rateService?.trim()) ctx.addIssue({ code: "custom", path: ["rateService"], message: "A fixed charge has no courier service." });
        if (rate.fallbackFee != null) ctx.addIssue({ code: "custom", path: ["fallbackFee"], message: "A fixed charge has no fallback charge." });
    }
});
const ratesSchema = z.array(rateInputSchema).max(MAX_ZONE_RATES)
    .openapi({ description: "The whole rate list: an entry with `id` keeps that rate and the fields it leaves out, one without is new, and a rate left out is removed." });

const regionInputSchema = z.object({
    countryCode: z.string().trim().length(2, "Use a two-letter ISO country code."),
    adminArea: z.string().trim().max(120).optional().nullable().openapi({
        description: "One admin area (state, province, division) of the country: its address rules' code or name. Null for the whole country.",
    }),
    postalPrefix: z.string().trim().max(20).optional().nullable().openapi({
        description: "Postal codes that start with these letters and digits (spaces and dashes are ignored, at most 10). Null for the whole country.",
    }),
});

const zoneInputSchema = z.object({
    name: z.string().trim().min(1, "Enter a zone name.").max(100),
    regions: z.array(regionInputSchema).max(MAX_ZONE_REGIONS).optional().openapi({
        description: "Countries, admin areas and postal-code prefixes. Omit to keep an existing zone's; [] removes them. A region belongs to one zone. Bangladesh is served whole here or through `locationIds`.",
    }),
    locationIds: z.array(z.string().trim().min(1).max(128))
        .max(MAX_ZONE_LOCATIONS)
        .optional()
        .openapi({ description: "Bangladesh delivery areas (cities, thanas, areas). Omit to keep an existing zone's; [] removes them. A place belongs to one zone." }),
    rates: ratesSchema,
});

const rateSchema = z.object({
    id: z.string(),
    kind: z.enum(["delivery", "pickup"]),
    name: z.string(),
    fee: majorMoney(z.number()),
    freeOver: majorMoney(z.number()).nullable(),
    rateSource: z.string(),
    rateService: z.string().nullable(),
    fallbackFee: majorMoney(z.number()).nullable(),
    description: z.string().nullable(),
    pickupAddress: z.string().nullable(),
    pickupHours: z.string().nullable(),
    isActive: z.boolean(),
});

const zonesSchema = z.object({
    zones: z.array(z.object({
        id: z.string(),
        name: z.string(),
        revision: z.number().int(),
        regions: z.array(z.object({
            countryCode: z.string(),
            adminArea: z.string().nullable(),
            postalPrefix: z.string().nullable(),
        })),
        locations: z.array(z.object({
            id: z.string(),
            name: z.string(),
            type: z.enum(["city", "zone", "area"]),
            parentName: z.string().nullable(),
        })),
        rates: z.array(rateSchema),
    })),
    pickup: z.object({ revision: z.number().int(), rates: z.array(rateSchema) }),
});

const revisionSchema = z.object({ id: z.string().optional(), revision: z.number().int() });
const deleteQuery = (description: string) => z.object({
    expectedRevision: z.coerce.number().int().min(1).optional().openapi({ description }),
});
const zoneParams = z.object({ id: z.string().min(1).max(128) });

async function storeDecimalPlaces(db: Parameters<typeof getCurrencyConfig>[0]): Promise<number> {
    return (await getCurrencyConfig(db)).decimalPlaces;
}

const listRoute = createRoute({
    method: "get",
    path: "/",
    operationId: "dashboard.shipping_methods.list",
    // Admin Settings
    permission: DELIVERY_METHODS_READ,
    when: "Use when reading delivery zones and each zone's rates with their fees (zones[].rates[].fee), and local pickup.",
    tags: TAGS,
    summary: "List shipping zones (their regions, delivery areas and rates) and local pickup",
    responses: { 200: jsonResponse("Delivery zones", successEnvelope(zonesSchema)) },
});

app.openapi(listRoute, async (c) => {
    const db = c.get("db");
    return ok(c, await listDeliveryZones(db, await storeDecimalPlaces(db)));
});

const createZoneRoute = createRoute({
    method: "post",
    path: "/",
    operationId: "dashboard.shipping_zones.create",
    permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT,
    agent: { impact: "money" },
    when: "Use when adding a shipping zone with its regions and delivery rates.",
    tags: TAGS,
    summary: "Create a shipping zone with its regions, delivery areas and rates",
    request: { body: jsonBody(zoneInputSchema) },
    responses: { 201: jsonResponse("Zone created", successEnvelope(revisionSchema)) },
    errors: [409],
});

app.openapi(createZoneRoute, async (c) => {
    const db = c.get("db");
    const result = await createDeliveryZone(db, c.req.valid("json"), await readStoreCurrency(db));

    return created(c, result);
});

const pickupRoute = createRoute({
    method: "put",
    path: "/pickup",
    operationId: "dashboard.shipping_zones.pickup_update",
    permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT,
    agent: { impact: "money", revision: "required" },
    when: "Use when letting buyers pick up from the shop instead of delivery, or changing pickup charges.",
    tags: TAGS,
    summary: "Replace the local pickup rates (offered to every buyer)",
    request: { body: jsonBody(z.object({ rates: ratesSchema, expectedRevision: z.number().int().min(0) })) },
    responses: { 200: jsonResponse("Rates saved", successEnvelope(revisionSchema)) },
    errors: [409],
});

app.openapi(pickupRoute, async (c) => {
    const db = c.get("db");
    const { rates, expectedRevision } = c.req.valid("json");
    const result = await updatePickupRates(db, rates, expectedRevision, await readStoreCurrency(db));

    return ok(c, result);
});

const templateRoute = createRoute({
    method: "put",
    path: "/template",
    operationId: "dashboard.shipping_zones.apply_template",
    permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT,
    // Only for a store without zones: the batch refuses a second start.
    agent: { impact: "money", batch: "forbidden" },
    when: "Use when setting delivery charges inside and outside Dhaka (two or three zones) on a store without zones yet.",
    tags: TAGS,
    summary: "Start from Dhaka-centric zones (inside/outside, or inside/near/outside Dhaka), only without zones; charges default to the template's",
    request: {
        body: jsonBody(z.object({
            template: z.enum(DELIVERY_ZONE_TEMPLATES as [DeliveryZoneTemplate, ...DeliveryZoneTemplate[]]),
            language: z.enum(["en", "bn"]).optional().openapi({ description: "The language of the zone names; default the store's default language (English when it is neither)." }),
            fees: z.object({
                inside: amount("Enter a charge up to 1,00,000.").optional(),
                near: amount("Enter a charge up to 1,00,000.").optional(),
                outside: amount("Enter a charge up to 1,00,000.").optional(),
            }).optional().openapi({ description: "Charges in major units (taka) instead of the template's: inside Dhaka 70, near Dhaka 110, outside Dhaka 130." }),
            deliveryTimes: z.object({
                inside: z.string().trim().max(120).optional(),
                near: z.string().trim().max(120).optional(),
                outside: z.string().trim().max(120).optional(),
            }).optional().openapi({ description: "How long delivery takes, in the merchant's words (\"1–2 days\"): buyers read it at checkout and in their messages. Left out, nothing is promised." }),
        })),
    },
    responses: { 204: noContentResponse },
    errors: [409],
});

app.openapi(templateRoute, async (c) => {
    const db = c.get("db");
    const { template, language, fees, deliveryTimes } = c.req.valid("json");
    // Zone and rate names are buyer-facing: the storefront's default language unless asked otherwise.
    const storeLanguage = language ?? await readDefaultStoreLanguage(db);
    await applyDeliveryZoneTemplate(
        db,
        template,
        await readStoreCurrency(db),
        isDeliveryZoneTemplateLanguage(storeLanguage) ? storeLanguage : "en",
        fees,
        deliveryTimes,
    );

    return noContent(c);
});

const updateZoneRoute = createRoute({
    method: "put",
    path: "/{id}",
    operationId: "dashboard.shipping_zones.update",
    permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT,
    agent: { impact: "money", revision: "required" },
    when: "Use when replacing a shipping zone's regions, areas and whole rate list.",
    tags: TAGS,
    summary: "Replace a shipping zone's name, regions, delivery areas and rates",
    request: { params: zoneParams, body: jsonBody(zoneInputSchema.extend({ expectedRevision: z.number().int().min(1) })) },
    responses: { 200: jsonResponse("Zone saved", successEnvelope(revisionSchema)) },
    errors: [409],
});

app.openapi(updateZoneRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    const { expectedRevision, ...zone } = c.req.valid("json");
    const result = await updateDeliveryZone(db, id, zone, expectedRevision, await readStoreCurrency(db));

    return ok(c, result);
});

const rateParams = zoneParams.extend({ rateId: z.string().min(1).max(128) });

const updateRateRoute = createRoute({
    method: "patch",
    path: "/{id}/rates/{rateId}",
    operationId: "dashboard.shipping_zones.rate_update",
    permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT,
    agent: { impact: "money", revision: "required", limits: { request: 16_384, response: 8192 } },
    when: "Use when changing a delivery charge, or making delivery free (ship for nothing) from an order amount, in one zone.",
    tags: TAGS,
    summary: "Set one delivery rate's fee, free-delivery threshold or availability in a zone",
    description: "A narrow change to one rate: the zone id, its revision and the rate id come from dashboard.shipping_methods.list (zones[].id, zones[].revision, zones[].rates[].id). Amounts are decimal major units in the store currency, as that read returns them (60 is ৳60 in a BDT store); freeOver null removes the threshold. Everything else in the zone stays as it is.",
    request: {
        params: rateParams,
        body: jsonBody(z.object({
            expectedRevision: z.number().int().min(1).openapi({ description: "The zone's revision from the read." }),
            fee: amount("Enter a charge up to 1,00,000.").optional().openapi({ description: "The delivery charge, in major units." }),
            freeOver: amount("Enter an amount up to 1,00,000.").nullable().optional().openapi({
                description: "Free delivery from this order subtotal, in major units; null removes it.",
            }),
            isActive: z.boolean().optional(),
        }).refine((body) => body.fee !== undefined || body.freeOver !== undefined || body.isActive !== undefined, {
            message: "Change the fee, the free-delivery threshold or whether the rate is active.",
        })),
    },
    responses: { 200: jsonResponse("Rate saved", successEnvelope(revisionSchema)) },
    errors: [409],
});

app.openapi(updateRateRoute, async (c) => {
    const db = c.get("db");
    const { id, rateId } = c.req.valid("param");
    const { expectedRevision, ...patch } = c.req.valid("json");
    const result = await updateDeliveryZoneRate(db, id, rateId, patch, expectedRevision, await readStoreCurrency(db));

    return ok(c, result);
});

const deleteZoneRoute = createRoute({
    method: "delete",
    path: "/{id}",
    operationId: "dashboard.shipping_zones.delete",
    permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT,
    agent: { risk: "destructive", revision: "optional" },
    when: "Use when deleting a shipping zone.",
    tags: TAGS,
    summary: "Delete a shipping zone; its addresses fall to the next matching zone, or get no delivery rate",
    request: { params: zoneParams, query: deleteQuery("The zone's revision you read: a zone changed since is refused with 409.") },
    responses: { 204: noContentResponse },
    errors: [409],
});

app.openapi(deleteZoneRoute, async (c) => {
    const db = c.get("db");
    await deleteDeliveryZone(db, c.req.valid("param").id, c.req.valid("query").expectedRevision);

    return noContent(c);
});

// ── Shipping profiles (rules/decisions/2026-10-24-shipping-profiles.md) ──

const grams = z.number().int("Enter whole grams.").min(0, "Enter 0 or more.").max(MAX_SHIPPING_WEIGHT_GRAMS, "Enter up to 1,000,000 grams.");

const profileRateInputSchema = z.object({
    methodId: z.string().trim().min(1).max(128).openapi({ description: "The delivery option (zones[].rates[].id or pickup.rates[].id from dashboard.shipping_methods.list)." }),
    fee: amount("Enter a charge up to 1,00,000."),
    minWeightGrams: grams.nullable().optional(),
    maxWeightGrams: grams.nullable().optional(),
    minSubtotal: amount("Enter an amount up to 1,00,000.").nullable().optional(),
    maxSubtotal: amount("Enter an amount up to 1,00,000.").nullable().optional(),
    freeOver: amount("Enter an amount up to 1,00,000.").nullable().optional().openapi({
        description: "Free once this profile's shipped items reach this value (before discounts), in major units.",
    }),
});

const profileInputSchema = z.object({
    name: z.string().trim().min(1, "Enter a profile name.").max(80),
    defaultWeightGrams: grams.nullable().optional().openapi({
        description: "What an item of this profile without its own weight weighs, in grams (the default profile's is the store's).",
    }),
    rates: z.array(profileRateInputSchema).max(MAX_PROFILE_RATES).optional().openapi({
        description: "The profile's own rates behind delivery options; an option without one prices the profile's items with the default profile's. Omit to keep them.",
    }),
});

const profileSchema = z.object({
    id: z.string(),
    name: z.string(),
    isDefault: z.boolean(),
    freeDelivery: z.boolean(),
    defaultWeightGrams: z.number().int().nullable(),
    revision: z.number().int(),
    productCount: z.number().int().openapi({ description: "Live products in the profile that ship: a physical SKU, never a gift card." }),
    unweighedProductCount: z.number().int().openapi({ description: "Of those, products with a physical SKU without a weight: they weigh the profile's default weight, else the store's, else 0 g." }),
    rates: z.array(z.object({
        id: z.string(),
        methodId: z.string(),
        fee: majorMoney(z.number()),
        minWeightGrams: z.number().int().nullable(),
        maxWeightGrams: z.number().int().nullable(),
        minSubtotal: majorMoney(z.number()).nullable(),
        maxSubtotal: majorMoney(z.number()).nullable(),
        freeOver: majorMoney(z.number()).nullable(),
    })),
});

const PROFILE_TAGS = ["Admin - Shipping Profiles"];
const profileParams = z.object({ id: z.string().min(1).max(128) });

app.openapi(createRoute({
    method: "get",
    path: "/profiles",
    operationId: "dashboard.shipping_profiles.list",
    // Shipping profiles: who ships free and each profile's own rates.
    permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_VIEW,
    when: "Use when reading shipping profiles: which products ship free, and each profile's own rates (weight and order-value bands) behind each delivery option.",
    tags: PROFILE_TAGS,
    summary: "List shipping profiles with their product counts and their own rates behind each delivery option",
    responses: { 200: jsonResponse("Shipping profiles", successEnvelope(z.object({ profiles: z.array(profileSchema) }))) },
}), async (c) => {
    const db = c.get("db");
    return ok(c, { profiles: await listShippingProfiles(db, await storeDecimalPlaces(db)) });
});

app.openapi(createRoute({
    method: "post",
    path: "/profiles",
    operationId: "dashboard.shipping_profiles.create",
    permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT,
    agent: { impact: "money" },
    when: "Use when grouping products that ship differently, such as bulky items or free-delivery products.",
    tags: PROFILE_TAGS,
    summary: "Create a shipping profile; a free delivery profile ships its products free on every delivery option",
    request: {
        body: jsonBody(profileInputSchema.extend({
            freeDelivery: z.boolean().optional().openapi({ description: "Products in this profile ship free on every delivery option. Fixed once the profile exists." }),
        })),
    },
    responses: { 201: jsonResponse("Profile created", successEnvelope(revisionSchema)) },
}), async (c) => {
    const db = c.get("db");
    return created(c, await createShippingProfile(db, c.req.valid("json"), await readStoreCurrency(db)));
});

app.openapi(createRoute({
    method: "put",
    path: "/profiles/{id}",
    operationId: "dashboard.shipping_profiles.update",
    permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT,
    agent: { impact: "money", revision: "required" },
    when: "Use when changing a shipping profile's name, default weight or its rates behind each delivery option.",
    tags: PROFILE_TAGS,
    summary: "Replace a shipping profile's name, default weight and rates",
    request: { params: profileParams, body: jsonBody(profileInputSchema.extend({ expectedRevision: z.number().int().min(1) })) },
    responses: { 200: jsonResponse("Profile saved", successEnvelope(revisionSchema)) },
    errors: [409],
}), async (c) => {
    const db = c.get("db");
    const { expectedRevision, ...profile } = c.req.valid("json");
    return ok(c, await updateShippingProfile(db, c.req.valid("param").id, profile, expectedRevision, await readStoreCurrency(db)));
});

app.openapi(createRoute({
    method: "delete",
    path: "/profiles/{id}",
    operationId: "dashboard.shipping_profiles.delete",
    permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT,
    agent: { risk: "destructive", revision: "optional" },
    when: "Use when deleting a shipping profile; its products move to the default profile.",
    tags: PROFILE_TAGS,
    summary: "Delete a shipping profile; its products move to the default profile",
    request: { params: profileParams, query: deleteQuery("The profile's revision you read: a profile changed since is refused with 409.") },
    responses: { 204: noContentResponse },
    errors: [409],
}), async (c) => {
    await deleteShippingProfile(c.get("db"), c.req.valid("param").id, c.req.valid("query").expectedRevision);
    return noContent(c);
});

export { app as shippingMethodsSettingsRoutes };
