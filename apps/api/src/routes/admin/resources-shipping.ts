// Shipping setup in the stable app API (operation-registry/README.md),
// mounted at /admin/resources: what a shipping, courier or shipping-rules app
// writes so the store delivers, and what the dashboard's shipping page saves
// with. The rules are the core's (`@scalius/core/modules/delivery`): a region
// and a place belong to one zone, rate names are unique in their zone, a free
// profile has no rates, the default profile has none of its own and is never
// deleted.
//
//   - `shipping_zones.create`, `.update`, `.delete` (write_shipping): a
//     delivery zone with its regions, places and rates, answering the sealed
//     `ShippingZoneResource` (`shipping_zones.get`, resources-settings.ts).
//     Rates are edited inside their zone under the zone's revision: they
//     have no revision of their own and share the zone's invariants (unique
//     names, at most 20, their order), so the zone's revision is the one
//     precondition two apps editing at once need. `rates` is the zone's whole
//     list in order; an entry with an `id` keeps that rate and changes only
//     the fields it sends. Local pickup is the zone `pickup`: only its rates
//     change, under its own revision (0 until first saved).
//   - `shipping_profiles.*` (read_settings reads, write_shipping writes):
//     `ShippingProfileResource`, a profile with its rates behind delivery
//     options (weight and order-value bands).
//   - `product_shipping_profiles.list` and `.set` (a shipping scope or a
//     products scope): which profile each product ships under, and moving
//     products between profiles under the product's revision. The field has
//     this one owner, so the product representation stays as it is.
//   - `delivery_locations.list` (read_settings, write_shipping or
//     write_places): the store's delivery places by name, what a zone's
//     `placeIds` name and what `delivery_locations.import` loads.
//
// Money is integer minor units of the store currency (`currency` beside it);
// weights are grams. A stale revision is 409 `shipping_zone_revision_conflict`
// or `shipping_profile_revision_conflict` and nothing changes.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { eq, isNull, sql, type SQL } from "drizzle-orm";
import { DEFAULT_SHIPPING_PROFILE_ID, placeAddressFieldSql, places, products } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import {
  MAX_PROFILE_RATES,
  MAX_SHIPPING_PROFILES,
  MAX_SHIPPING_WEIGHT_GRAMS,
  MAX_ZONE_LOCATIONS,
  MAX_ZONE_RATES,
  MAX_ZONE_REGIONS,
  PICKUP_ZONE_ID,
  createDeliveryZone,
  createShippingProfile,
  deleteDeliveryZone,
  deleteShippingProfile,
  getShippingProfile,
  listShippingProfiles,
  parseJsonObject,
  updateDeliveryZone,
  updatePickupRates,
  updateShippingProfile,
  type ShippingProfileView,
} from "@scalius/core/modules/delivery";
import { readStoreCurrency } from "@scalius/core/modules/markets";
import {
  MAX_PRODUCT_SHIPPING_PROFILE_TARGETS,
  setProductShippingProfiles,
  type ProductShippingProfileRecord,
} from "@scalius/core/modules/product-admin";
import { filterNull, inJsonArray } from "@scalius/core/utils/in-json-array";
import { containsText } from "@scalius/core/utils/text-match";
import { keysetCondition, keysetOrderBy, type KeysetOrder } from "@scalius/core/utils/keyset";
import { MAX_DELIVERY_DAYS } from "@scalius/shared/delivery-promise";
import { MAX_MINOR_AMOUNT } from "@scalius/shared/money";
import { minorMoney } from "@scalius/shared/money-field";
import { PLACE_MAX_LEVEL } from "@scalius/shared/places";
import type { ListCursorShape } from "@scalius/shared/pagination";
import { adminRouter } from "./admin-router";
import { created, ok } from "../../utils/api-response";
import { ValidationError } from "../../utils/api-error";
import { jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import { boundedPage, boundedPageQuery, nextCursorSchema } from "../../utils/bounded-page";
import { keysetRowsPage, resourcePageQueryWith, updatedOrder, updatedSeconds } from "../../utils/resource-page";
import { isoTimestampSchema } from "../../schemas/timestamps";
import { idempotencyKeyHeaderSchema } from "./idempotency";
import { ShippingZoneResource, byKey } from "./resources-settings";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

const idParam = z.object({ id: z.string().min(1).max(128) });
const deletedEnvelope = successEnvelope(z.object({ id: z.string(), deleted: z.literal(true) }));

const amountMinor = minorMoney(z.number().int().min(0).max(MAX_MINOR_AMOUNT));
const grams = z.number().int().min(0).max(MAX_SHIPPING_WEIGHT_GRAMS);

// ─── Shipping zones ─────────────────────────────────────────────────────────

const ShippingZoneRegionInput = z.object({
  countryCode: z.string().trim().length(2).openapi({ description: "ISO 3166-1 alpha-2." }),
  scope: z.enum(["country", "admin_area", "postal_prefix"]).optional().openapi({ description: "Optional, as the zone reads it back: `country` with neither `adminArea` nor `postalPrefix`, `admin_area` with `adminArea`, `postal_prefix` with `postalPrefix`." }),
  adminArea: z.string().trim().max(120).nullable().optional().openapi({ description: "One admin area (state, province, division) of the country: its address rules' code or name. Bangladesh is served whole or through `placeIds`." }),
  postalPrefix: z.string().trim().max(20).nullable().optional().openapi({ description: "Postal codes that start with these letters and digits (spaces and dashes ignored, at most 10)." }),
}).strict().superRefine((region, ctx) => {
  const scope = region.postalPrefix ? "postal_prefix" : region.adminArea ? "admin_area" : "country";
  if (region.adminArea && region.postalPrefix) ctx.addIssue({ code: "custom", path: ["postalPrefix"], message: "Choose an admin area or a postal prefix, not both." });
  else if (region.scope !== undefined && region.scope !== scope) ctx.addIssue({ code: "custom", path: ["scope"], message: `This region is a ${scope.replace("_", " ")}.` });
});

const ShippingRateInput = z.object({
  id: z.string().min(1).max(128).optional().openapi({ description: "A rate of this zone to keep (its `id` as read): the fields left out keep their value, and orders and profile rates that name it stay with it. Leave it out for a new rate." }),
  name: z.string().trim().min(1).max(100).optional().openapi({ description: "What the buyer sees; unique in the zone (any case). Required for a new rate." }),
  feeMinor: amountMinor.optional().openapi({ description: "The charge, on the store's price increment. Required for a new rate." }),
  freeOverMinor: amountMinor.nullable().optional().openapi({ description: "The items subtotal (before discounts) from which the charge is waived; null: never." }),
  rateSource: z.string().max(160).optional().openapi({ description: "`flat` (the default: `feeMinor`), or a courier app's rate provider (`<app id>:<provider id>`), which quotes at checkout and falls back to `fallbackFeeMinor` (delivery zones only)." }),
  rateService: z.string().trim().max(128).nullable().optional().openapi({ description: "The courier service the provider quotes; a flat rate has none (setting `rateSource: flat` clears it)." }),
  fallbackFeeMinor: amountMinor.nullable().optional().openapi({ description: "What a provider-quoted rate charges when no quote comes; a flat rate has none (setting `rateSource: flat` clears it)." }),
  description: z.string().trim().max(255).nullable().optional().openapi({ description: "A line under the name. For how long it takes use `deliveryDays`: buyers then read dates." }),
  pickupAddress: z.string().trim().max(500).nullable().optional().openapi({ description: "Local pickup only (zone `pickup`): where buyers collect the order. Required for a new pickup point." }),
  pickupHours: z.string().trim().max(120).nullable().optional().openapi({ description: "Local pickup only (zone `pickup`): when buyers can collect." }),
  deliveryDays: z.object({
    from: z.number().int().min(0).max(MAX_DELIVERY_DAYS).nullable().optional().openapi({ description: "The earliest day it arrives; leave it out to name only the latest." }),
    to: z.number().int().min(0).max(MAX_DELIVERY_DAYS).openapi({ description: "The latest day it arrives." }),
  }).strict().nullable().optional().openapi({ description: "Deliveries only: calendar days after the day of the order in the store's time zone, packing, weekends and holidays counted in (0 is the same day). Buyers read dates (\"2 to 4 January\") on the product page, at checkout and in their messages, and the order keeps them. Null: nothing is promised." }),
  isActive: z.boolean().optional().openapi({ description: "Offered at checkout; a new rate is active unless false." }),
}).strict();

const ratesInput = z.array(ShippingRateInput).max(MAX_ZONE_RATES).openapi({
  description: "The zone's whole rate list, in the order checkout offers it: an entry with `id` keeps that rate (send `{ id }` alone to leave it as it is), one without is a new rate, and a rate left out is removed (orders keep what they were charged).",
});
const regionsInput = z.array(ShippingZoneRegionInput).max(MAX_ZONE_REGIONS).openapi({
  description: "Every country, admin area and postal prefix the zone serves; a region belongs to one zone. A country the zone serves in part is served whole only with `scope: country` (or a null part). The regions `shipping_zones.get` reads can be sent back as they are.",
});
const placeIdsInput = z.array(z.string().trim().min(1).max(128)).max(MAX_ZONE_LOCATIONS).openapi({
  description: "Every delivery place (`delivery_locations.list`: a Bangladesh city, thana or area) the zone serves; a place belongs to one zone.",
});

const zoneEnvelope = successEnvelope(z.object({ shippingZone: ShippingZoneResource }));

app.openapi(createRoute({
  operationId: "dashboard.resources.shipping_zones.create",
  permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT,
  // Shipping setup an app writes (routes/admin/resources-shipping.ts, Sensitive write_shipping):
  // zones with their regions, places and rates under the zone's revision, local
  // pickup under its own, shipping profiles and the products in them; the
  // delivery locations zones name.
  agent: { impact: "money" },
  when: "Use when adding a shipping zone with its countries, regions or places and its delivery rates: flat, free over an amount, or a courier app's quote.",
  method: "post",
  path: "/shipping-zones",
  tags: ["App API - Shipping"],
  summary: "Create a delivery zone with its regions, places and rates",
  description: "A zone serves countries, admin areas, postal prefixes and Bangladesh places (at least one), each in no other zone, and offers its rates there: a flat charge, free over an items subtotal, or a courier app's quote with a fallback charge. Amounts are minor units of the store currency on its price increment. A destination takes its most specific zone (`shipping_zones.list`).",
  request: {
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
      name: z.string().trim().min(1).max(100).openapi({ description: "The zone's name in the dashboard and reports." }),
      regions: regionsInput.optional(),
      placeIds: placeIdsInput.optional(),
      rates: ratesInput.optional(),
    }).strict()),
  },
  responses: { 201: jsonResponse("The zone", zoneEnvelope) },
  errors: [409],
}), async (c) => {
  const db = c.get("db");
  const currency = await readStoreCurrency(db);
  return created(c, { shippingZone: { ...await createDeliveryZone(db, c.req.valid("json"), currency), currency: currency.code } });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.shipping_zones.update",
  permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT,
  agent: { impact: "money", revision: "required" },
  when: "Use when changing a shipping zone's name, regions, places or whole rate list, or letting buyers pick up from the shop (zone id pickup).",
  method: "patch",
  path: "/shipping-zones/{id}",
  tags: ["App API - Shipping"],
  summary: "Change a delivery zone, or local pickup, under the revision you read",
  description: "Fields left out keep their value. `regions` and `placeIds` replace the zone's whole lists; `rates` is the zone's whole rate list, where an entry with `id` keeps that rate and changes only the fields it sends. Local pickup is the zone `pickup`: send only its `rates` (each with a `pickupAddress`), under its revision (0 until first saved). A zone changed since `expectedRevision` is refused with 409 `shipping_zone_revision_conflict` and nothing changes.",
  request: {
    params: idParam,
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
      expectedRevision: z.number().int().min(0).openapi({ description: "The zone's `revision` you read." }),
      name: z.string().trim().min(1).max(100).optional(),
      regions: regionsInput.optional(),
      placeIds: placeIdsInput.optional(),
      rates: ratesInput.optional(),
    }).strict().refine((body) => Object.keys(body).length > 1, "Send at least one field to change.")),
  },
  responses: { 200: jsonResponse("The zone", zoneEnvelope) },
  errors: [409],
}), async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const { expectedRevision, ...change } = c.req.valid("json");
  const currency = await readStoreCurrency(db);
  if (id === PICKUP_ZONE_ID) {
    const issues = (["name", "regions", "placeIds"] as const).filter((field) => change[field] !== undefined)
      .map((field) => ({ path: [field], message: "Local pickup is offered to every buyer: only its rates change." }));
    if (issues.length > 0) throw new ValidationError(issues[0]!.message, { issues });
  }
  const zone = id === PICKUP_ZONE_ID
    ? await updatePickupRates(db, change.rates, expectedRevision, currency)
    : await updateDeliveryZone(db, id, change, expectedRevision, currency);
  return ok(c, { shippingZone: { ...zone, currency: currency.code } });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.shipping_zones.delete",
  permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT,
  agent: { risk: "destructive", revision: "required" },
  when: "Use when deleting a shipping zone; its addresses fall to the next matching zone.",
  method: "delete",
  path: "/shipping-zones/{id}",
  tags: ["App API - Shipping"],
  summary: "Delete a delivery zone",
  description: "Its rates stop being offered (orders keep what they were charged; the profile rates behind them go too) and its addresses fall to the next matching zone, or get no delivery. Local pickup is never deleted (409 `conflict`): update it with `rates: []` to offer none. A zone changed since `expectedRevision` is refused with 409 `shipping_zone_revision_conflict`.",
  request: { params: idParam, query: z.object({ expectedRevision: z.coerce.number().int().positive().openapi({ description: "The zone's `revision` you read." }) }) },
  responses: { 200: jsonResponse("Deleted", deletedEnvelope) },
  errors: [409],
}), async (c) => {
  const { id } = c.req.valid("param");
  await deleteDeliveryZone(c.get("db"), id, c.req.valid("query").expectedRevision);
  return ok(c, { id, deleted: true as const });
});

// ─── Shipping profiles ──────────────────────────────────────────────────────

const ShippingProfileRate = z.object({
  shippingRateId: z.string().openapi({ description: "The delivery option it prices for this profile's items: a rate `id` of a shipping zone, or of local pickup." }),
  feeMinor: z.number().int(),
  minWeightGrams: z.number().int().nullable(),
  maxWeightGrams: z.number().int().nullable(),
  minSubtotalMinor: z.number().int().nullable().openapi({ description: "The profile's items subtotal (before discounts) it starts at; null: no lower bound." }),
  maxSubtotalMinor: z.number().int().nullable(),
  freeOverMinor: z.number().int().nullable().openapi({ description: "Free once the profile's items reach this subtotal (before discounts); null: never." }),
});

const ShippingProfileResource = z.object({
  id: z.string(),
  name: z.string().openapi({ description: "1 to 80 characters, unique in the store (any case)." }),
  isDefault: z.boolean().openapi({ description: "The default profile holds every product without another: its items pay each delivery option's own charge, so it has no rates of its own and is never deleted." }),
  freeShipping: z.boolean().openapi({ description: "Its products ship free on every delivery option. Fixed when the profile is created; such a profile has no rates." }),
  defaultWeightGrams: z.number().int().nullable().openapi({ description: "What an item of this profile without its own weight weighs; null: the default profile's, else 0." }),
  revision: z.number().int().positive().openapi({ description: "Send it as `expectedRevision` to change or delete the profile." }),
  productCount: z.number().int().openapi({ description: "Live products in it that ship (a physical SKU, never a gift card)." }),
  unweighedProductCount: z.number().int().openapi({ description: "Of those, products with a physical SKU without a weight." }),
  currency: z.string().length(3).openapi({ description: "The store currency: every `*Minor` amount of the profile is in it." }),
  rates: z.array(ShippingProfileRate).openapi({ description: "The profile's own rates behind delivery options. On an option where it has rates, its items pay the cheapest whose weight and subtotal bounds hold (none holding: the option is not offered for them); on an option where it has none, the option's own charge." }),
}).openapi("ShippingProfileResource");

/** The list order: the default profile first, then by name. */
const profileSortKey = (profile: ShippingProfileView) => `${profile.isDefault ? 0 : 1}:${profile.name}`;

const profileEnvelope = successEnvelope(z.object({ shippingProfile: ShippingProfileResource }));

const ShippingProfileRateInput = z.object({
  shippingRateId: z.string().trim().min(1).max(128).openapi({ description: "A live rate `id` of a shipping zone, or of local pickup." }),
  feeMinor: amountMinor.openapi({ description: "What the profile's items pay on that option, on the store's price increment." }),
  minWeightGrams: grams.nullable().optional(),
  maxWeightGrams: grams.nullable().optional(),
  minSubtotalMinor: amountMinor.nullable().optional(),
  maxSubtotalMinor: amountMinor.nullable().optional(),
  freeOverMinor: amountMinor.nullable().optional(),
}).strict();

const profileRatesInput = z.array(ShippingProfileRateInput).max(MAX_PROFILE_RATES).openapi({
  description: "The profile's whole rate list; several rates on one option make bands (by weight or subtotal). In an update a bound (`minWeightGrams`, `freeOverMinor`...) a rate of the option had is sent, or null to take it off.",
});

app.openapi(createRoute({
  operationId: "dashboard.resources.shipping_profiles.list",
  permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_VIEW,
  when: "Use when reading shipping profiles: which products ship free or differently, and each profile's weight and order-value rates.",
  method: "get",
  path: "/shipping-profiles",
  tags: ["App API - Shipping"],
  summary: "List shipping profiles, the default first",
  description: `Each profile (a store has at most ${MAX_SHIPPING_PROFILES}) with its product counts and its own rates behind delivery options, in minor units of the store currency. The default profile first, then by name.`,
  request: { query: z.object(boundedPageQuery(MAX_SHIPPING_PROFILES)) },
  responses: { 200: jsonResponse("Shipping profiles", successEnvelope(z.object({ shippingProfiles: z.array(ShippingProfileResource), nextCursor: nextCursorSchema }))) },
}), async (c) => {
  const db = c.get("db");
  const query = c.req.valid("query");
  const [{ code: currency }, profiles] = await Promise.all([readStoreCurrency(db), listShippingProfiles(db)]);
  const page = boundedPage(profiles.sort(byKey(profileSortKey, (profile) => profile.id)), {
    name: "shipping_profiles",
    cursor: query.cursor,
    limit: query.limit,
    id: (profile) => profile.id,
    sort: { kind: "text", value: profileSortKey },
  });
  return ok(c, { shippingProfiles: page.items.map((profile) => ({ ...profile, currency })), nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.shipping_profiles.get",
  permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_VIEW,
  when: "Use when reading one shipping profile with its product counts and rates behind each delivery option.",
  method: "get",
  path: "/shipping-profiles/{id}",
  tags: ["App API - Shipping"],
  summary: "Get one shipping profile",
  request: { params: idParam },
  responses: { 200: jsonResponse("The profile", profileEnvelope) },
}), async (c) => {
  const db = c.get("db");
  const [{ code: currency }, profile] = await Promise.all([readStoreCurrency(db), getShippingProfile(db, c.req.valid("param").id)]);
  return ok(c, { shippingProfile: { ...profile, currency } });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.shipping_profiles.create",
  permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT,
  agent: { impact: "money" },
  when: "Use when adding a shipping profile for products that ship differently, such as bulky goods or items that ship free.",
  method: "post",
  path: "/shipping-profiles",
  tags: ["App API - Shipping"],
  summary: "Create a shipping profile",
  description: `A profile groups products that ship differently (bulky goods, items that ship free); a store has at most ${MAX_SHIPPING_PROFILES}. Put products in it with \`products.update\` (\`shippingProfileId\`).`,
  request: {
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
      name: z.string().trim().min(1).max(80).openapi({ description: "Unique in the store (any case)." }),
      freeShipping: z.boolean().optional().openapi({ description: "Its products ship free on every delivery option; fixed for the profile's life. Such a profile takes no rates." }),
      defaultWeightGrams: grams.nullable().optional(),
      rates: profileRatesInput.optional(),
    }).strict()),
  },
  responses: { 201: jsonResponse("The profile", profileEnvelope) },
  errors: [409],
}), async (c) => {
  const db = c.get("db");
  const currency = await readStoreCurrency(db);
  return created(c, { shippingProfile: { ...await createShippingProfile(db, c.req.valid("json"), currency), currency: currency.code } });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.shipping_profiles.update",
  permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT,
  agent: { impact: "money", revision: "required" },
  when: "Use when changing a shipping profile's name, default weight or its rates behind each delivery option.",
  method: "patch",
  path: "/shipping-profiles/{id}",
  tags: ["App API - Shipping"],
  summary: "Change a shipping profile under the revision you read",
  description: "Fields left out keep their value, null clears; `rates` replaces the profile's whole rate list. The default profile and a free-shipping profile take no rates. A profile changed since `expectedRevision` is refused with 409 `shipping_profile_revision_conflict` and nothing changes.",
  request: {
    params: idParam,
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
      expectedRevision: z.number().int().positive().openapi({ description: "The profile's `revision` you read." }),
      name: z.string().trim().min(1).max(80).optional(),
      defaultWeightGrams: grams.nullable().optional(),
      rates: profileRatesInput.optional(),
    }).strict().refine((body) => Object.keys(body).length > 1, "Send at least one field to change.")),
  },
  responses: { 200: jsonResponse("The profile", profileEnvelope) },
  errors: [409],
}), async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const { expectedRevision, ...change } = c.req.valid("json");
  const currency = await readStoreCurrency(db);
  return ok(c, { shippingProfile: { ...await updateShippingProfile(db, id, change, expectedRevision, currency), currency: currency.code } });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.shipping_profiles.delete",
  permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT,
  agent: { risk: "destructive", revision: "required" },
  when: "Use when deleting a shipping profile; its products move to the default profile.",
  method: "delete",
  path: "/shipping-profiles/{id}",
  tags: ["App API - Shipping"],
  summary: "Delete a shipping profile",
  description: "Its products move to the default profile and pay each delivery option's own charge; its rates go with it. The default profile is never deleted (409 `conflict`). A profile changed since `expectedRevision` is refused with 409 `shipping_profile_revision_conflict`.",
  request: { params: idParam, query: z.object({ expectedRevision: z.coerce.number().int().positive().openapi({ description: "The profile's `revision` you read." }) }) },
  responses: { 200: jsonResponse("Deleted", deletedEnvelope) },
  errors: [409],
}), async (c) => {
  const { id } = c.req.valid("param");
  await deleteShippingProfile(c.get("db"), id, c.req.valid("query").expectedRevision);
  return ok(c, { id, deleted: true as const });
});

// ─── A product's shipping profile ───────────────────────────────────────────

const ProductShippingProfileResource = z.object({
  productId: z.string(),
  shippingProfileId: z.string().openapi({ description: "The profile its items ship under (`shipping_profiles.get`); the default profile's id when it has no other." }),
  revision: z.number().int().positive().openapi({ description: "The product's revision (as `products.get` reads it): send it as `expectedRevision` to move the product only if nothing changed it since." }),
  updatedAt: isoTimestampSchema.openapi({ description: "When the product last changed: keep the last one you saw to resume a sync with `updatedSince`." }),
}).openapi("ProductShippingProfileResource");

type ProductShippingProfileData = z.infer<typeof ProductShippingProfileResource>;

const productShippingProfile = (record: ProductShippingProfileRecord): ProductShippingProfileData => ({
  productId: record.productId,
  shippingProfileId: record.shippingProfileId,
  revision: record.revision,
  updatedAt: record.updatedAt.toISOString(),
});

const MAX_LISTED_PRODUCT_IDS = 100;
const PRODUCT_ORDER = updatedOrder(products.updatedAt, products.id);
const PRODUCT_CURSOR: ListCursorShape = { sort: "updatedAt", direction: "asc", kinds: ["number"] };

app.openapi(createRoute({
  operationId: "dashboard.resources.product_shipping_profiles.list",
  // Which shipping profile each product ships under: what the shipping page
  // sets for products, as the product editor does (an app: write_shipping,
  // or a products scope).
  permission: { anyOf: [PERMISSIONS.SETTINGS_SHIPPING_METHODS_VIEW, PERMISSIONS.PRODUCTS_VIEW] },
  when: "Use when an app reads which shipping profile each product ships under, or which products a profile holds.",
  method: "get",
  path: "/product-shipping-profiles",
  tags: ["App API - Shipping"],
  summary: "List the shipping profile each product ships under, least recently changed first",
  description: "Each live product with the shipping profile its items ship under and its revision, in (updatedAt, id) order. Narrow by products or by profile; start a sync with `updatedSince` and follow `nextCursor`.",
  request: {
    query: z.object({
      ...resourcePageQueryWith(250, 100, "product_shipping_profiles.list"),
      productIds: z.string().max(MAX_LISTED_PRODUCT_IDS * 129).optional()
        .transform((value) => value === undefined ? undefined : [...new Set(value.split(",").map((part) => part.trim()).filter(Boolean))])
        .refine((ids) => ids === undefined || (ids.length >= 1 && ids.length <= MAX_LISTED_PRODUCT_IDS && ids.every((id) => id.length <= 128)), {
          message: `Name 1 to ${MAX_LISTED_PRODUCT_IDS} product ids, comma separated.`,
        })
        .openapi({ type: "string", description: `Only these products: 1 to ${MAX_LISTED_PRODUCT_IDS} product ids, comma separated.` }),
      shippingProfileId: z.string().trim().min(1).max(128).optional().openapi({ description: "Only the products in this profile (the default profile's id: every product without another)." }),
    }),
  },
  responses: {
    200: jsonResponse("A page of products' shipping profiles", successEnvelope(z.object({ productShippingProfiles: z.array(ProductShippingProfileResource), nextCursor: nextCursorSchema }))),
  },
}), async (c) => {
  const db = c.get("db");
  const query = c.req.valid("query");
  const where: SQL[] = [query.productIds ? filterNull(products.deletedAt) : isNull(products.deletedAt)];
  if (query.productIds) where.push(inJsonArray(products.id, query.productIds));
  if (query.shippingProfileId) {
    where.push(query.shippingProfileId === DEFAULT_SHIPPING_PROFILE_ID
      ? isNull(products.shippingProfileId)
      : eq(products.shippingProfileId, query.shippingProfileId));
  }
  const page = await keysetRowsPage({
    shape: PRODUCT_CURSOR,
    after: (cursor) => keysetCondition(PRODUCT_ORDER, cursor),
    db,
    query,
    updated: products.updatedAt,
    where,
    rows: (condition, limit) => db.select({
      productId: products.id,
      shippingProfileId: products.shippingProfileId,
      revision: products.aggregateRevision,
      updatedAt: products.updatedAt,
    }).from(products).where(condition).orderBy(...keysetOrderBy(PRODUCT_ORDER)).limit(limit).all(),
    load: (rows) => rows.map((row) => productShippingProfile({ ...row, shippingProfileId: row.shippingProfileId ?? DEFAULT_SHIPPING_PROFILE_ID })),
    position: (row) => ({ values: [updatedSeconds(row.updatedAt)], id: row.productId }),
    key: { row: (row) => row.productId, item: (item) => item.productId },
  });
  return ok(c, { productShippingProfiles: page.items, nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.product_shipping_profiles.set",
  permission: { anyOf: [PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT, PERMISSIONS.PRODUCTS_EDIT] },
  // A target-state move per product: each item may name the product's revision.
  agent: { impact: "money", revision: "optional", batch: "forbidden" },
  when: "Use when an app moves products into a shipping profile, such as bulky goods or items that ship free.",
  method: "post",
  path: "/product-shipping-profiles",
  tags: ["App API - Shipping"],
  summary: "Move products into shipping profiles",
  description: `Puts each product in its shipping profile, in order, at most ${MAX_PRODUCT_SHIPPING_PROFILE_TARGETS} per call; its items then pay that profile's rates (a free-shipping profile ships them free). Each item answers alone: \`updated\`, \`unchanged\` (already there: nothing written, so a repeat changes nothing) or \`failed\` with its \`error\` (\`not_found\`, \`validation_error\` for an unknown profile, \`product_revision_conflict\` when \`expectedRevision\` is stale); a failed item never stops the others.`,
  request: {
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
            items: z.array(z.object({
              productId: z.string().trim().min(1).max(128),
              shippingProfileId: z.string().trim().min(1).max(128).openapi({ description: "The profile to ship under (`shipping_profiles.list`); the default profile's id puts the product back in the default profile." }),
              expectedRevision: z.number().int().positive().optional().openapi({ description: "The product's `revision` you read: a product changed since fails alone with `product_revision_conflict`. Leave it out to move the product whatever changed." }),
            }).strict()).min(1).max(MAX_PRODUCT_SHIPPING_PROFILE_TARGETS),
          }).strict()),
  },
  responses: {
    200: jsonResponse("One result per item, in request order", successEnvelope(z.object({
      items: z.array(z.object({
        outcome: z.enum(["updated", "unchanged", "failed"]),
        productShippingProfile: ProductShippingProfileResource.nullable().openapi({ description: "The product as it is now; null when the item failed." }),
        error: z.object({ code: z.string().max(64), message: z.string().max(500) }).nullable(),
      })).max(MAX_PRODUCT_SHIPPING_PROFILE_TARGETS),
    }))),
  },
  errors: [409],
}), async (c) => {
  const results = await setProductShippingProfiles(c.get("db"), c.req.valid("json").items);
  return ok(c, {
    items: results.map((result) => ({
      outcome: result.outcome,
      productShippingProfile: result.productShippingProfile ? productShippingProfile(result.productShippingProfile) : null,
      error: result.error,
    })),
  });
});

// ─── Delivery locations ─────────────────────────────────────────────────────

const DeliveryLocationResource = z.object({
  id: z.string(),
  name: z.string(),
  countryCode: z.string().length(2),
  level: z.number().int().openapi({ description: `1 is the top level, at most ${PLACE_MAX_LEVEL} (Bangladesh: 1 city, 2 thana, 3 area).` }),
  type: z.enum(["city", "zone", "area"]).nullable().openapi({ description: "The address field it fills (`city`, `zone` for a thana, `area`); null below the third level." }),
  parentId: z.string().nullable(),
  isActive: z.boolean().openapi({ description: "Buyers pick only active places." }),
  sourceKey: z.string().nullable().openapi({ description: "The stable key the place dataset gave it (`pathao:area:13193`); null for the merchant's own." }),
  externalIds: z.record(z.string(), z.union([z.string(), z.number()])).openapi({ description: "Couriers' own ids for the place, by courier (`{ \"pathao\": \"32\" }`)." }),
}).openapi("DeliveryLocationResource");

const PLACE_ORDER: KeysetOrder = { column: places.name, id: places.id, direction: "asc" };
const PLACE_CURSOR: ListCursorShape = { sort: "name", direction: "asc", kinds: ["text"] };

app.openapi(createRoute({
  operationId: "dashboard.resources.delivery_locations.list",
  // The delivery places a zone or tax region names: whoever edits zones picks them, as whoever manages places reads them.
  permission: { anyOf: [PERMISSIONS.SETTINGS_SHIPPING_METHODS_VIEW, PERMISSIONS.SETTINGS_DELIVERY_LOCATIONS_VIEW] },
  when: "Use when an app finds the delivery places (cities, thanas, areas) a shipping zone or tax region names, by name, parent or level.",
  method: "get",
  path: "/delivery-locations",
  tags: ["App API - Shipping"],
  summary: "List delivery locations (places) by name",
  description: "The store's delivery places (cities, thanas and areas in Bangladesh) by name, with their parent, courier ids and dataset key: what a shipping zone's `placeIds` name and what `delivery_locations.import` loads. Narrow by country, level, parent or part of the name.",
  request: {
    query: z.object({
      cursor: z.string().max(1024).optional().openapi({ description: "The `nextCursor` of the page before; leave it out for the first page." }),
      limit: z.coerce.number().int().min(1).max(200).default(100).openapi({ description: "At most this many places (default 100); a page may hold fewer to stay within the response budget." }),
      countryCode: z.string().trim().length(2).optional().openapi({ description: "Only this country's places (ISO 3166-1 alpha-2)." }),
      level: z.coerce.number().int().min(1).max(PLACE_MAX_LEVEL).optional(),
      parentId: z.string().trim().min(1).max(128).optional().openapi({ description: "Only the places directly under this one." }),
      search: z.string().trim().min(1).max(120).optional().openapi({ description: "Only places whose name contains this text (any case)." }),
    }),
  },
  responses: { 200: jsonResponse("Places", successEnvelope(z.object({ deliveryLocations: z.array(DeliveryLocationResource), nextCursor: nextCursorSchema }))) },
}), async (c) => {
  const db = c.get("db");
  const query = c.req.valid("query");
  const where: SQL[] = [isNull(places.deletedAt)];
  if (query.countryCode) where.push(eq(places.countryCode, query.countryCode.toUpperCase()));
  if (query.level) where.push(eq(places.level, query.level));
  if (query.parentId) where.push(eq(places.parentId, query.parentId));
  if (query.search) where.push(containsText(places.name, query.search));
  const page = await keysetRowsPage({
    shape: PLACE_CURSOR,
    after: (cursor) => keysetCondition(PLACE_ORDER, cursor),
    query,
    where,
    rows: (condition, limit) => db.select({
      id: places.id,
      name: places.name,
      countryCode: places.countryCode,
      level: places.level,
      type: sql<"city" | "zone" | "area" | null>`${placeAddressFieldSql}`,
      parentId: places.parentId,
      isActive: places.isActive,
      sourceKey: places.sourceKey,
      externalIds: places.externalIds,
    }).from(places).where(condition).orderBy(...keysetOrderBy(PLACE_ORDER)).limit(limit).all(),
    load: (rows) => rows.map((row) => ({
      ...row,
      type: row.type ?? null,
      parentId: row.parentId ?? null,
      sourceKey: row.sourceKey ?? null,
      externalIds: Object.fromEntries(Object.entries(parseJsonObject(row.externalIds))
        .filter((entry): entry is [string, string | number] => typeof entry[1] === "string" || typeof entry[1] === "number")),
    })),
    position: (row) => ({ values: [row.name], id: row.id }),
    key: { row: (row) => row.id, item: (item) => item.id },
  });
  return ok(c, { deliveryLocations: page.items, nextCursor: page.nextCursor });
});

export { app as adminResourceShippingRoutes };
