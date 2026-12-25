import { z } from "@hono/zod-openapi";
import { createRoute } from "../../../openapi/route";
import { adminRouter } from "../admin-router";
import {
    MAX_DELIVERY_AMOUNT,
    applyDeliveryZoneTemplate,
    isDeliveryZoneTemplateLanguage,
    updateDeliveryZoneRate,
} from "@scalius/core/modules/delivery";
import { readStoreCurrency } from "@scalius/core/modules/markets";
import { readDefaultStoreLanguage } from "@scalius/core/modules/translations";
import { DELIVERY_ZONE_TEMPLATES, type DeliveryZoneTemplate } from "@scalius/shared/delivery-zone-templates";

import { ok, noContent } from "../../../utils/api-response";
import { jsonBody, jsonResponse, noContentResponse, successEnvelope } from "../../../schemas/responses";
import { majorMoney, minorMoney } from "@scalius/shared/money-field";
import { MAX_MINOR_AMOUNT } from "@scalius/shared/money";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { DELIVERY_METHODS_READ } from "@scalius/core/auth/rbac/route-permissions/shared";
import { ShippingZoneResource, readShippingZones } from "../resources-settings";

// The shipping page's own operations beside the zones and profiles every
// caller changes one way (resources-shipping.ts): the one read of all zones,
// also for whoever takes orders, a new store's Dhaka zones in one step, and
// one rate's charge on its own.
const app = adminRouter();

const TAGS = ["Admin - Shipping Zones"];

const templateFee = majorMoney(z.number().min(0, "Enter 0 or more.").max(MAX_DELIVERY_AMOUNT, "Enter a charge up to 1,00,000."));
const amountMinor = minorMoney(z.number().int().min(0).max(MAX_MINOR_AMOUNT));

const listRoute = createRoute({
    method: "get",
    path: "/",
    operationId: "dashboard.shipping_methods.list",
    // Admin Settings
    permission: DELIVERY_METHODS_READ,
    when: "Use when reading delivery zones and each zone's rates with their fees (zones[].rates[].feeMinor), and local pickup.",
    tags: TAGS,
    summary: "List every shipping zone (its regions, delivery areas and rates) in the store's order, then local pickup",
    responses: { 200: jsonResponse("Shipping zones", successEnvelope(z.object({ zones: z.array(ShippingZoneResource), pickup: ShippingZoneResource }))) },
});

app.openapi(listRoute, async (c) => {
    const zones = await readShippingZones(c.get("db"));
    return ok(c, { zones: zones.slice(0, -1), pickup: zones.at(-1)! });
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
                inside: templateFee.optional(),
                near: templateFee.optional(),
                outside: templateFee.optional(),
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

const rateParams = z.object({ id: z.string().min(1).max(128), rateId: z.string().min(1).max(128) });

const updateRateRoute = createRoute({
    method: "patch",
    path: "/{id}/rates/{rateId}",
    operationId: "dashboard.shipping_zones.rate_update",
    permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT,
    agent: { impact: "money", revision: "required", limits: { request: 16_384, response: 8192 } },
    when: "Use when changing a delivery charge, or making delivery free (ship for nothing) from an order amount, in one zone.",
    tags: TAGS,
    summary: "Set one delivery rate's fee, free-delivery threshold or availability in a zone",
    description: "A narrow change to one rate: the zone id, its revision and the rate id come from dashboard.shipping_methods.list (zones[].id, zones[].revision, zones[].rates[].id). Amounts are minor units of the store currency, as that read returns them (6000 is ৳60 in a BDT store); freeOverMinor null removes the threshold. Everything else in the zone stays as it is.",
    request: {
        params: rateParams,
        body: jsonBody(z.object({
            expectedRevision: z.number().int().min(1).openapi({ description: "The zone's revision from the read." }),
            feeMinor: amountMinor.optional().openapi({ description: "The delivery charge." }),
            freeOverMinor: amountMinor.nullable().optional().openapi({
                description: "Free delivery from this order subtotal; null removes it.",
            }),
            isActive: z.boolean().optional(),
        })),
    },
    responses: { 200: jsonResponse("Rate saved", successEnvelope(z.object({ id: z.string(), revision: z.number().int() }))) },
    errors: [409],
});

app.openapi(updateRateRoute, async (c) => {
    const db = c.get("db");
    const { id, rateId } = c.req.valid("param");
    const { expectedRevision, ...patch } = c.req.valid("json");
    const result = await updateDeliveryZoneRate(db, id, rateId, patch, expectedRevision, await readStoreCurrency(db));

    return ok(c, result);
});

export { app as shippingMethodsSettingsRoutes };
