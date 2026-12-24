// Shipping setup in the stable app API (operation-registry/README.md),
// mounted at /admin/resources: what a shipping, courier or shipping-rules app
// writes so the store delivers, with no core change. Every write runs the
// dashboard's own core command (`@scalius/core/modules/delivery`), so its
// rules hold for apps too: a region and a place belong to one zone, rate
// names are unique in their zone, a free profile has no rates, the default
// profile has none of its own and is never deleted.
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
import type { MiddlewareHandler } from "hono";
import { eq, gte, isNull, sql, type SQL } from "drizzle-orm";
import { DEFAULT_SHIPPING_PROFILE_ID, placeAddressFieldSql, places, products } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import {
  MAX_PROFILE_RATES,
  MAX_SHIPPING_PROFILES,
  MAX_SHIPPING_WEIGHT_GRAMS,
  MAX_ZONE_LOCATIONS,
  MAX_ZONE_RATES,
  MAX_ZONE_REGIONS,
  createDeliveryZone,
  createShippingProfile,
  deleteDeliveryZone,
  deleteShippingProfile,
  listShippingProfiles,
  parseJsonObject,
  updateDeliveryZone,
  updatePickupRates,
  updateShippingProfile,
  type DeliveryRateInput,
  type ShippingProfileRateInput,
} from "@scalius/core/modules/delivery";
import { readStoreCurrency } from "@scalius/core/modules/markets";
import {
  MAX_PRODUCT_SHIPPING_PROFILE_TARGETS,
  setProductShippingProfiles,
  type ProductShippingProfileRecord,
} from "@scalius/core/modules/product-admin";
import { inJsonArray } from "@scalius/core/utils/in-json-array";
import { SettingsRevisionConflictError } from "@scalius/core/settings-store";
import { containsText } from "@scalius/core/utils/text-match";
import { keysetCondition, keysetOrderBy, type KeysetOrder } from "@scalius/core/utils/keyset";
import { fromMinor, MAX_MINOR_AMOUNT } from "@scalius/shared/money";
import { minorMoney } from "@scalius/shared/money-field";
import { PLACE_MAX_LEVEL } from "@scalius/shared/places";
import type { ListCursorShape } from "@scalius/shared/pagination";
import { adminRouter } from "./admin-router";
import { created, ok } from "../../utils/api-response";
import { AppError, ConflictError, NotFoundError, ValidationError } from "../../utils/api-error";
import { conflictResponse, errorResponses, jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import { boundedPage, boundedPageQuery, nextCursorSchema } from "../../utils/bounded-page";
import { epochSeconds, keysetRowsPage, resourcePageQueryWith, updatedOrder, updatedSeconds } from "../../utils/resource-page";
import { isoTimestampSchema } from "../../schemas/timestamps";
import { idempotencyKeyHeaderSchema } from "./idempotency";
import { PICKUP_ZONE_ID, ShippingZoneResource, readShippingZones, type ShippingZone } from "./resources-settings";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

const noStore: MiddlewareHandler = async (c, next) => {
  await next();
  c.header("Cache-Control", "private, no-store");
};
app.use("*", noStore);

const readResponses = { 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404], 429: errorResponses[429], 500: errorResponses[500] };
const writeResponses = { ...errorResponses, 409: conflictResponse };
const idParam = z.object({ id: z.string().min(1).max(128) });
const deletedEnvelope = successEnvelope(z.object({ id: z.string(), deleted: z.literal(true) }));

const amountMinor = minorMoney(z.number().int().min(0).max(MAX_MINOR_AMOUNT));
const grams = z.number().int().min(0).max(MAX_SHIPPING_WEIGHT_GRAMS);

interface Issue { path: Array<string | number>; message: string }

function refuse(issues: readonly Issue[]): void {
  if (issues.length > 0) throw new ValidationError(issues[0]!.message, { issues });
}

interface RevisionConflict { code: string; message: string }

/**
 * A core refusal as this operation answers it: issue paths named as its
 * input names them (`fee` is `feeMinor` here), and a stale revision as the
 * resource's own sealed code.
 */
function asInputError(error: unknown, names: Readonly<Record<string, string>>, conflict: RevisionConflict): unknown {
  if (error instanceof SettingsRevisionConflictError) return new AppError(409, conflict.code, conflict.message);
  if (!(error instanceof ValidationError)) return error;
  const details = error.details as { issues?: Issue[] } | undefined;
  if (!Array.isArray(details?.issues)) return error;
  return new ValidationError(error.message, {
    ...details,
    issues: details.issues.map((issue) => ({ ...issue, path: issue.path.map((key) => (typeof key === "string" ? names[key] ?? key : key)) })),
  });
}

async function attempt<T>(run: () => Promise<T>, names: Readonly<Record<string, string>>, conflict: RevisionConflict): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw asInputError(error, names, conflict);
  }
}

// ─── Shipping zones ─────────────────────────────────────────────────────────

const ZONE_CONFLICT: RevisionConflict = { code: "shipping_zone_revision_conflict", message: "The shipping zone changed since its revision was read. Read it again, then retry." };
const ZONE_INPUT_NAMES = { locationIds: "placeIds", fee: "feeMinor", freeOver: "freeOverMinor", fallbackFee: "fallbackFeeMinor" };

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
  description: z.string().trim().max(255).nullable().optional().openapi({ description: "A line under the name, such as the delivery promise." }),
  pickupAddress: z.string().trim().max(500).nullable().optional().openapi({ description: "Local pickup only (zone `pickup`): where buyers collect the order. Required for a new pickup point." }),
  pickupHours: z.string().trim().max(120).nullable().optional().openapi({ description: "Local pickup only (zone `pickup`): when buyers can collect." }),
  isActive: z.boolean().optional().openapi({ description: "Offered at checkout; a new rate is active unless false." }),
}).strict();

type RateInput = z.infer<typeof ShippingRateInput>;
type ZoneRate = ShippingZone["rates"][number];

const ratesInput = z.array(ShippingRateInput).max(MAX_ZONE_RATES).openapi({
  description: "The zone's whole rate list, in the order checkout offers it: an entry with `id` keeps that rate (send `{ id }` alone to leave it as it is), one without is a new rate, and a rate left out is removed (orders keep what they were charged).",
});
const regionsInput = z.array(ShippingZoneRegionInput).max(MAX_ZONE_REGIONS).openapi({
  description: "Every country, admin area and postal prefix the zone serves; a region belongs to one zone. The regions `shipping_zones.get` reads can be sent back as they are.",
});
const placeIdsInput = z.array(z.string().trim().min(1).max(128)).max(MAX_ZONE_LOCATIONS).openapi({
  description: "Every delivery place (`delivery_locations.list`: a Bangladesh city, thana or area) the zone serves; a place belongs to one zone.",
});

/**
 * The rates as the core command takes them: each entry over the rate it keeps
 * (fields left out keep their value), amounts in the store's major units.
 */
function zoneRateInputs(inputs: readonly RateInput[] | undefined, zone: ShippingZone | null, kind: "delivery" | "pickup", decimalPlaces: number): DeliveryRateInput[] {
  const major = (minor: number) => fromMinor(minor, decimalPlaces);
  const majorOrNull = (minor: number | null) => (minor === null ? null : major(minor));
  if (inputs === undefined) {
    return (zone?.rates ?? []).map((rate: ZoneRate) => ({
      id: rate.id,
      kind,
      name: rate.name,
      fee: major(rate.feeMinor),
      freeOver: majorOrNull(rate.freeOverMinor),
      rateSource: rate.rateSource,
      rateService: rate.rateService,
      fallbackFee: majorOrNull(rate.fallbackFeeMinor),
      description: rate.description,
      pickupAddress: rate.pickupAddress,
      pickupHours: rate.pickupHours,
      isActive: rate.isActive,
    }));
  }
  const issues: Issue[] = [];
  const kept = new Set<string>();
  const rates = inputs.map((input, index): DeliveryRateInput => {
    const path = (field: string) => ["rates", index, field];
    const current = input.id === undefined ? undefined : zone?.rates.find((rate) => rate.id === input.id);
    if (input.id !== undefined && !current) {
      issues.push({ path: path("id"), message: zone ? "No rate of this zone has this id; leave it out for a new rate." : "A new zone's rates are new: leave id out." });
    } else if (current && kept.has(current.id)) {
      issues.push({ path: path("id"), message: "This rate is already in the list: send each rate once." });
    }
    if (current) kept.add(current.id);
    if (input.id === undefined && input.name === undefined) issues.push({ path: path("name"), message: "A new rate needs a name." });
    if (input.id === undefined && input.feeMinor === undefined) issues.push({ path: path("feeMinor"), message: "A new rate needs feeMinor." });
    if (kind === "delivery") {
      for (const field of ["pickupAddress", "pickupHours"] as const) {
        if (input[field] != null) issues.push({ path: path(field), message: "Only local pickup (zone `pickup`) has a pickup address and hours." });
      }
    }
    const rateSource = input.rateSource ?? current?.rateSource ?? "flat";
    // A flat rate has no courier service or fallback: switching to flat clears what was not sent.
    const rateService = input.rateService !== undefined ? input.rateService : rateSource === "flat" ? null : current?.rateService ?? null;
    const fallbackFeeMinor = input.fallbackFeeMinor !== undefined ? input.fallbackFeeMinor : rateSource === "flat" ? null : current?.fallbackFeeMinor ?? null;
    return {
      id: current?.id ?? null,
      kind,
      name: input.name ?? current?.name ?? "",
      fee: major(input.feeMinor ?? current?.feeMinor ?? 0),
      freeOver: majorOrNull(input.freeOverMinor !== undefined ? input.freeOverMinor : current?.freeOverMinor ?? null),
      rateSource,
      rateService,
      fallbackFee: majorOrNull(fallbackFeeMinor),
      description: input.description !== undefined ? input.description : current?.description ?? null,
      pickupAddress: kind === "pickup" ? (input.pickupAddress !== undefined ? input.pickupAddress : current?.pickupAddress ?? null) : null,
      pickupHours: kind === "pickup" ? (input.pickupHours !== undefined ? input.pickupHours : current?.pickupHours ?? null) : null,
      isActive: input.isActive ?? current?.isActive ?? true,
    };
  });
  refuse(issues);
  return rates;
}

const regionInputs = (regions: ReadonlyArray<{ countryCode: string; adminArea?: string | null; postalPrefix?: string | null }>) =>
  regions.map((region) => ({ countryCode: region.countryCode, adminArea: region.adminArea ?? null, postalPrefix: region.postalPrefix ?? null }));

async function readZone(db: Database, id: string): Promise<ShippingZone> {
  const zone = (await readShippingZones(db)).find((candidate) => candidate.id === id);
  if (!zone) throw new NotFoundError("Shipping zone not found");
  return zone;
}

const zoneEnvelope = successEnvelope(z.object({ shippingZone: ShippingZoneResource }));

app.openapi(createRoute({
  operationId: "dashboard.resources.shipping_zones.create",
  permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT,
  // Shipping setup an app writes (routes/admin/resources-shipping.ts, Sensitive write_shipping):
  // zones with their regions, places and rates under the zone's revision, local
  // pickup under its own, shipping profiles and the products in them; the
  // delivery locations zones name.
  agent: { impact: "money", batch: "forbidden" },
  when: "Use when a shipping or courier app adds a delivery zone with its countries, regions or places and its rates: flat, free over an amount, or a courier quote.",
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
  responses: { 201: jsonResponse("The zone", zoneEnvelope), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  const body = c.req.valid("json");
  const currency = await readStoreCurrency(db);
  const rates = zoneRateInputs(body.rates ?? [], null, "delivery", currency.decimalPlaces);
  const { id } = await attempt(() => createDeliveryZone(db, {
    name: body.name,
    regions: regionInputs(body.regions ?? []),
    locationIds: body.placeIds ?? [],
    rates,
  }, currency), ZONE_INPUT_NAMES, ZONE_CONFLICT);
  return created(c, { shippingZone: await readZone(db, id) });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.shipping_zones.update",
  permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT,
  agent: { impact: "money", revision: "required", batch: "forbidden" },
  when: "Use when an app changes a delivery zone's name, regions, places or rates, or the local pickup points, at the revision it read.",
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
  responses: { 200: jsonResponse("The zone", zoneEnvelope), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const [zone, currency] = await Promise.all([readZone(db, id), readStoreCurrency(db)]);
  // The merge below reads the zone as it is now, so only that revision may change.
  if (zone.revision !== body.expectedRevision) throw new AppError(409, "shipping_zone_revision_conflict", ZONE_CONFLICT.message);
  if (zone.kind === "pickup") {
    refuse((["name", "regions", "placeIds"] as const).filter((field) => body[field] !== undefined)
      .map((field) => ({ path: [field], message: "Local pickup is offered to every buyer: only its rates change." })));
    const rates = zoneRateInputs(body.rates, zone, "pickup", currency.decimalPlaces);
    await attempt(() => updatePickupRates(db, rates, body.expectedRevision, currency), ZONE_INPUT_NAMES, ZONE_CONFLICT);
  } else {
    const rates = zoneRateInputs(body.rates, zone, "delivery", currency.decimalPlaces);
    await attempt(() => updateDeliveryZone(db, id, {
      name: body.name ?? zone.name,
      regions: regionInputs(body.regions ?? zone.regions),
      locationIds: body.placeIds ?? zone.places.map((place) => place.id),
      rates,
    }, body.expectedRevision, currency), ZONE_INPUT_NAMES, ZONE_CONFLICT);
  }
  return ok(c, { shippingZone: await readZone(db, id) });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.shipping_zones.delete",
  permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT,
  agent: { risk: "destructive", revision: "required" },
  when: "Use when an app removes a delivery zone it no longer serves; its addresses fall to the next matching zone.",
  method: "delete",
  path: "/shipping-zones/{id}",
  tags: ["App API - Shipping"],
  summary: "Delete a delivery zone",
  description: "Its rates stop being offered (orders keep what they were charged; the profile rates behind them go too) and its addresses fall to the next matching zone, or get no delivery. Local pickup is never deleted (409 `conflict`): update it with `rates: []` to offer none. A zone changed since `expectedRevision` is refused with 409 `shipping_zone_revision_conflict`.",
  request: { params: idParam, query: z.object({ expectedRevision: z.coerce.number().int().positive().openapi({ description: "The zone's `revision` you read." }) }) },
  responses: { 200: jsonResponse("Deleted", deletedEnvelope), ...writeResponses },
}), async (c) => {
  const { id } = c.req.valid("param");
  if (id === PICKUP_ZONE_ID) throw new ConflictError("Local pickup can't be deleted: update it with no rates to offer none.");
  await attempt(() => deleteDeliveryZone(c.get("db"), id, c.req.valid("query").expectedRevision), ZONE_INPUT_NAMES, ZONE_CONFLICT);
  return ok(c, { id, deleted: true as const });
});

// ─── Shipping profiles ──────────────────────────────────────────────────────

const PROFILE_CONFLICT: RevisionConflict = { code: "shipping_profile_revision_conflict", message: "The shipping profile changed since its revision was read. Read it again, then retry." };
const PROFILE_INPUT_NAMES = {
  methodId: "shippingRateId",
  fee: "feeMinor",
  minSubtotal: "minSubtotalMinor",
  maxSubtotal: "maxSubtotalMinor",
  freeOver: "freeOverMinor",
  freeDelivery: "freeShipping",
};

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

type ShippingProfileData = z.infer<typeof ShippingProfileResource>;

/** The list order: the default profile first, then by name. */
const profileSortKey = (profile: ShippingProfileData) => `${profile.isDefault ? 0 : 1}:${profile.name}`;

/** Every profile in minor units (`listShippingProfiles` at 0 decimals converts nothing), in list order. */
async function readShippingProfiles(db: Database): Promise<ShippingProfileData[]> {
  const [{ code: currency }, profiles] = await Promise.all([readStoreCurrency(db), listShippingProfiles(db, 0)]);
  return profiles.map((profile): ShippingProfileData => ({
    id: profile.id,
    name: profile.name,
    isDefault: profile.isDefault,
    freeShipping: profile.freeDelivery,
    defaultWeightGrams: profile.defaultWeightGrams,
    revision: profile.revision,
    productCount: profile.productCount,
    unweighedProductCount: profile.unweighedProductCount,
    currency,
    rates: profile.rates.map((rate) => ({
      shippingRateId: rate.methodId,
      feeMinor: rate.fee,
      minWeightGrams: rate.minWeightGrams,
      maxWeightGrams: rate.maxWeightGrams,
      minSubtotalMinor: rate.minSubtotal,
      maxSubtotalMinor: rate.maxSubtotal,
      freeOverMinor: rate.freeOver,
    })),
  })).sort((left, right) => {
    // Code-unit order: the order `boundedPage` compares cursor values in.
    const a = profileSortKey(left);
    const b = profileSortKey(right);
    if (a !== b) return a < b ? -1 : 1;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
}

async function readProfile(db: Database, id: string): Promise<ShippingProfileData> {
  const profile = (await readShippingProfiles(db)).find((candidate) => candidate.id === id);
  if (!profile) throw new NotFoundError("Shipping profile not found");
  return profile;
}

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
  description: "The profile's whole rate list; several rates on one option make bands (by weight or subtotal).",
});

function profileRateInputs(rates: ReadonlyArray<z.infer<typeof ShippingProfileRateInput>>, decimalPlaces: number): ShippingProfileRateInput[] {
  const majorOrNull = (minor: number | null | undefined) => (minor == null ? null : fromMinor(minor, decimalPlaces));
  return rates.map((rate) => ({
    methodId: rate.shippingRateId,
    fee: fromMinor(rate.feeMinor, decimalPlaces),
    minWeightGrams: rate.minWeightGrams ?? null,
    maxWeightGrams: rate.maxWeightGrams ?? null,
    minSubtotal: majorOrNull(rate.minSubtotalMinor),
    maxSubtotal: majorOrNull(rate.maxSubtotalMinor),
    freeOver: majorOrNull(rate.freeOverMinor),
  }));
}

app.openapi(createRoute({
  operationId: "dashboard.resources.shipping_profiles.list",
  permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_VIEW,
  when: "Use when an app reads the store's shipping profiles: which products ship differently and their weight and order-value rates.",
  method: "get",
  path: "/shipping-profiles",
  tags: ["App API - Shipping"],
  summary: "List shipping profiles, the default first",
  description: `Each profile (a store has at most ${MAX_SHIPPING_PROFILES}) with its product counts and its own rates behind delivery options, in minor units of the store currency. The default profile first, then by name.`,
  request: { query: z.object(boundedPageQuery(MAX_SHIPPING_PROFILES)) },
  responses: {
    200: jsonResponse("Shipping profiles", successEnvelope(z.object({ shippingProfiles: z.array(ShippingProfileResource), nextCursor: nextCursorSchema }))),
    ...readResponses,
  },
}), async (c) => {
  const query = c.req.valid("query");
  const page = boundedPage(await readShippingProfiles(c.get("db")), {
    name: "shipping_profiles",
    cursor: query.cursor,
    limit: query.limit,
    id: (profile) => profile.id,
    sort: { kind: "text", value: profileSortKey },
  });
  return ok(c, { shippingProfiles: page.items, nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.shipping_profiles.get",
  permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_VIEW,
  when: "Use when an app reads one shipping profile with its product counts and rates behind each delivery option.",
  method: "get",
  path: "/shipping-profiles/{id}",
  tags: ["App API - Shipping"],
  summary: "Get one shipping profile",
  request: { params: idParam },
  responses: { 200: jsonResponse("The profile", profileEnvelope), ...readResponses },
}), async (c) => ok(c, { shippingProfile: await readProfile(c.get("db"), c.req.valid("param").id) }));

app.openapi(createRoute({
  operationId: "dashboard.resources.shipping_profiles.create",
  permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT,
  agent: { impact: "money", batch: "forbidden" },
  when: "Use when an app adds a shipping profile for products that ship differently, such as bulky goods or items that ship free.",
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
  responses: { 201: jsonResponse("The profile", profileEnvelope), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  const body = c.req.valid("json");
  const currency = await readStoreCurrency(db);
  const { id } = await attempt(() => createShippingProfile(db, {
    name: body.name,
    freeDelivery: body.freeShipping === true,
    defaultWeightGrams: body.defaultWeightGrams ?? null,
    rates: profileRateInputs(body.rates ?? [], currency.decimalPlaces),
  }, currency), PROFILE_INPUT_NAMES, PROFILE_CONFLICT);
  return created(c, { shippingProfile: await readProfile(db, id) });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.shipping_profiles.update",
  permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT,
  agent: { impact: "money", revision: "required", batch: "forbidden" },
  when: "Use when an app renames a shipping profile or replaces its weight and order-value rates at the revision it read.",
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
  responses: { 200: jsonResponse("The profile", profileEnvelope), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const [current, currency] = await Promise.all([readProfile(db, id), readStoreCurrency(db)]);
  await attempt(() => updateShippingProfile(db, id, {
    name: body.name ?? current.name,
    defaultWeightGrams: body.defaultWeightGrams !== undefined ? body.defaultWeightGrams : current.defaultWeightGrams,
    ...(body.rates !== undefined ? { rates: profileRateInputs(body.rates, currency.decimalPlaces) } : {}),
  }, body.expectedRevision, currency), PROFILE_INPUT_NAMES, PROFILE_CONFLICT);
  return ok(c, { shippingProfile: await readProfile(db, id) });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.shipping_profiles.delete",
  permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT,
  agent: { risk: "destructive", revision: "required" },
  when: "Use when an app removes a shipping profile; its products move to the default profile.",
  method: "delete",
  path: "/shipping-profiles/{id}",
  tags: ["App API - Shipping"],
  summary: "Delete a shipping profile",
  description: "Its products move to the default profile and pay each delivery option's own charge; its rates go with it. The default profile is never deleted (409 `conflict`). A profile changed since `expectedRevision` is refused with 409 `shipping_profile_revision_conflict`.",
  request: { params: idParam, query: z.object({ expectedRevision: z.coerce.number().int().positive().openapi({ description: "The profile's `revision` you read." }) }) },
  responses: { 200: jsonResponse("Deleted", deletedEnvelope), ...writeResponses },
}), async (c) => {
  const { id } = c.req.valid("param");
  await attempt(() => deleteShippingProfile(c.get("db"), id, c.req.valid("query").expectedRevision), PROFILE_INPUT_NAMES, PROFILE_CONFLICT);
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
      ...resourcePageQueryWith(250, 100),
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
    ...readResponses,
  },
}), async (c) => {
  const db = c.get("db");
  const query = c.req.valid("query");
  const where: SQL[] = [isNull(products.deletedAt)];
  if (query.productIds) where.push(inJsonArray(products.id, query.productIds));
  if (query.shippingProfileId) {
    where.push(query.shippingProfileId === DEFAULT_SHIPPING_PROFILE_ID
      ? isNull(products.shippingProfileId)
      : eq(products.shippingProfileId, query.shippingProfileId));
  }
  if (query.updatedSince) where.push(gte(sql`${products.updatedAt}`, epochSeconds(query.updatedSince)));
  const page = await keysetRowsPage({
    shape: PRODUCT_CURSOR,
    after: (cursor) => keysetCondition(PRODUCT_ORDER, cursor),
    cursor: query.cursor,
    limit: query.limit,
    where,
    rows: (condition, limit) => db.select({
      productId: products.id,
      shippingProfileId: products.shippingProfileId,
      revision: products.aggregateRevision,
      updatedAt: products.updatedAt,
    }).from(products).where(condition).orderBy(...keysetOrderBy(PRODUCT_ORDER)).limit(limit).all(),
    load: (rows) => rows.map((row) => productShippingProfile({ ...row, shippingProfileId: row.shippingProfileId ?? DEFAULT_SHIPPING_PROFILE_ID })),
    position: (item) => ({ values: [updatedSeconds(item.updatedAt)], id: item.productId }),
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
    ...writeResponses,
  },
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
  responses: {
    200: jsonResponse("Places", successEnvelope(z.object({ deliveryLocations: z.array(DeliveryLocationResource), nextCursor: nextCursorSchema }))),
    ...readResponses,
  },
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
    cursor: query.cursor,
    limit: query.limit,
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
    position: (place) => ({ values: [place.name], id: place.id }),
  });
  return ok(c, { deliveryLocations: page.items, nextCursor: page.nextCursor });
});

export { app as adminResourceShippingRoutes };
