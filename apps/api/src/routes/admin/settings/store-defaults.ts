// Settings → Store details → Store defaults (time zone, unit system, default
// weight unit) and the store setup step after the first admin (country,
// currency, language, time zone, units). docs/STORE-DEFAULTS.md.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../../openapi/route";
import { adminRouter } from "../admin-router";
import { TIME_ZONE_MAX_LENGTH } from "@scalius/shared/commerce-time";
import { SUPPORTED_CURRENCY_CODES } from "@scalius/shared/currency";
import { UNIT_SYSTEMS, WEIGHT_UNITS } from "@scalius/shared/store-defaults";
import { getStoreFormatting, platformDocument, saveStoreDefaults } from "@scalius/core/modules/platform";
import { settingsMirror, withScopedReads } from "@scalius/core/settings-store";
import { getEmailProviderReadiness } from "@scalius/core/integrations/email";
import { isReady } from "@scalius/shared/readiness";
import {
  STORE_NAME_MAX_LENGTH,
  applyStoreSetup,
  getStoreSetupStatus,
  importSamplePhotos,
  importSampleProducts,
  readSampleCatalog,
  trashSampleProducts,
} from "@scalius/core/modules/onboarding";
import { PRODUCT_IMPORT_BATCH_MAX, productImageBatchSchema, productImportItemSchema } from "@scalius/shared/store-transfer/products";
import { SAMPLE_CATALOG_SOURCE_HOST } from "@scalius/shared/store-transfer/sample-catalog";
import {
  assertBodySize,
  productBatchResponseSchema,
  productImageBatchResponseSchema,
  productImportRights,
  remoteMediaImporter,
} from "../store-transfer";
import { requestActorId, requestStaffUser } from "../request-actor";
import { requestAppProviders } from "../../../plugins/providers/app-providers";
import { getCredentialEncryptionKey } from "../../../utils/encryption-key";
import { ok } from "../../../utils/api-response";
import { rebuildCatalogProjectionsAfterWrite } from "../../../background/catalog";
import {
  fixedByHostSchema,
  jsonBody,
  jsonResponse,
  successEnvelope,
} from "../../../schemas/responses";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { STORE_FACTS_READ } from "@scalius/core/auth/rbac/route-permissions/shared";

const app = adminRouter();

const timeZoneSchema = z.string().trim().min(1).max(TIME_ZONE_MAX_LENGTH).openapi({
  description: "An IANA time zone, such as America/New_York or Asia/Dhaka. Days, weeks and months of reports, date filters and scheduled app jobs are store calendar days in it; daylight saving time is followed.",
});
const unitSystemSchema = z.enum(UNIT_SYSTEMS).openapi({ description: "metric (kilograms, grams) or imperial (pounds, ounces)." });
const weightUnitSchema = z.enum(WEIGHT_UNITS).openapi({
  description: "The unit the dashboard shows and accepts weights in: kg or g for metric, lb or oz for imperial. Weights are stored in grams.",
});

const storeDefaultsSchema = z.object({
  timeZone: z.string().max(TIME_ZONE_MAX_LENGTH),
  unitSystem: unitSystemSchema,
  weightUnit: weightUnitSchema,
  /** The platform document's revision (store defaults live there). */
  revision: z.number().int().nonnegative(),
  fixed: fixedByHostSchema,
});

const STORE_DEFAULT_FIELDS = ["timeZone", "unitSystem", "weightUnit"] as const;
/** Of the platform document, this screen's part of what the host fixes. */
const fixedStoreDefaults = () => STORE_DEFAULT_FIELDS.filter((field) => platformDocument.fixedByHost().includes(field));

const storeDefaultsReadSchema = storeDefaultsSchema.extend({
  countryCode: z.string().length(2).nullable().openapi({
    description: "The store's country (the backup market's, ISO 3166-1 alpha-2): numbers and dates are written, and weeks start, as there (CLDR). Null before the store has a market country.",
  }),
  phoneCountries: z.array(z.string().length(2)).openapi({
    description: "The countries the main market sells to. With one, a phone typed without its country code is read in it; with several the number must name its country (`+33…`).",
  }),
});

// ─────────────────────────────────────────
// Store defaults
// ─────────────────────────────────────────

const getStoreDefaultsRoute = createRoute({
  method: "get",
  path: "/store-defaults",
  tags: ["Admin - Settings"],
  summary: "Get store defaults",
  description: "The store's time zone, unit system and default weight unit (Settings → Store details → Store defaults), and its country.",
  operationId: "dashboard.settings.store_defaults_get",
  permission: STORE_FACTS_READ,
  agent: { limits: { request: 16_384, response: 8192 } },
  when: "Use when reading the store time zone, unit system and weight unit.",
  responses: { 200: jsonResponse("Store defaults", successEnvelope(storeDefaultsReadSchema)) },
});

app.openapi(getStoreDefaultsRoute, async (c) => {
  return ok(c, { ...await getStoreFormatting(c.get("db")), fixed: fixedStoreDefaults() });
});

const saveStoreDefaultsRoute = createRoute({
  method: "post",
  path: "/store-defaults",
  tags: ["Admin - Settings"],
  summary: "Save store defaults",
  description: "Change the store's time zone, unit system or default weight unit. A new unit system without a weight unit uses the system's default (kg, lb). Past orders keep their instants; reports regroup them by the new zone's days.",
  operationId: "dashboard.settings.store_defaults_update",
  permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
  agent: { revision: "required", limits: { request: 16_384, response: 8192 } },
  when: "Use when changing the store time zone, unit system or weight unit.",
  request: {
    body: jsonBody(z.object({
      expectedRevision: z.number().int().nonnegative(),
      timeZone: timeZoneSchema.optional(),
      unitSystem: unitSystemSchema.optional(),
      weightUnit: weightUnitSchema.optional(),
    })),
  },
  responses: { 200: jsonResponse("Store defaults saved", successEnvelope(storeDefaultsSchema)) },
  errors: [409],
});

app.openapi(saveStoreDefaultsRoute, async (c) => {
  const { expectedRevision, ...patch } = c.req.valid("json");
  return ok(c, { ...await saveStoreDefaults(c.get("db"), patch, settingsMirror(c.env), { expectedRevision }), fixed: fixedStoreDefaults() });
});

// ─────────────────────────────────────────
// Store setup (after the first admin)
// ─────────────────────────────────────────

const storeSetupValuesSchema = z.object({
  storeName: z.string().max(STORE_NAME_MAX_LENGTH),
  countryCode: z.string().length(2),
  currencyCode: z.enum(SUPPORTED_CURRENCY_CODES),
  locale: z.string().length(2),
  timeZone: z.string().max(TIME_ZONE_MAX_LENGTH),
  unitSystem: unitSystemSchema,
  weightUnit: weightUnitSchema,
});

const storeSetupStatusSchema = z.object({
  needed: z.boolean().openapi({ description: "True while the store is new: no order yet, and Settings → Markets untouched." }),
  done: z.enum(["has_orders", "markets_configured"]).nullable(),
  current: storeSetupValuesSchema,
  currencyLocked: z.boolean().openapi({ description: "Products or delivery methods exist, so setup keeps the current currency." }),
  emailReady: z.boolean().openapi({ description: "Email can be sent. False: order emails wait until it is set up (Settings → Notifications)." }),
});

const getStoreSetupRoute = createRoute({
  method: "get",
  path: "/store-setup",
  tags: ["Admin - Settings"],
  summary: "Get store setup status",
  description: "Whether the new-store setup step still applies, the store's current name, country, currency, language, time zone and units, and whether email can be sent yet.",
  operationId: "dashboard.settings.store_setup_get",
  // The new-store setup step (country, currency, language, time zone, units).
  permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  agent: { limits: { request: 16_384, response: 8192 } },
  when: "Use when checking whether the new-store setup step (name, country, currency) is still pending.",
  responses: { 200: jsonResponse("Store setup status", successEnvelope(storeSetupStatusSchema)) },
});

app.openapi(getStoreSetupRoute, async (c) => {
  const db = withScopedReads(c.get("db"));
  const env = c.env as unknown as Record<string, unknown>;
  const status = await getStoreSetupStatus(db);
  const email = await getEmailProviderReadiness({ db, env, encryptionKey: getCredentialEncryptionKey(env), appProviders: requestAppProviders(c) });
  return ok(c, { needed: status.needed, done: status.done, current: status.current, currencyLocked: status.currencyLocked, emailReady: isReady(email) });
});

const applyStoreSetupRoute = createRoute({
  method: "post",
  path: "/store-setup",
  tags: ["Admin - Settings"],
  summary: "Set up a new store",
  description: "Name a new store and set its country (the backup market's one country), currency (default: the country's), store language, time zone and units (default: the country's system) in one write. Creates no tax region and no shipping zone. A store that has an order or edited markets answers 409 store_setup_done and nothing changes.",
  operationId: "dashboard.settings.store_setup_apply",
  permission: PERMISSIONS.SETTINGS_GENERAL_EDIT,
  agent: { impact: "money", limits: { request: 16_384, response: 8192 } },
  when: "Use when setting up a brand-new store: name, country, currency, language.",
  request: {
    body: jsonBody(z.object({
      storeName: z.string().trim().min(1).max(STORE_NAME_MAX_LENGTH),
      countryCode: z.string().trim().length(2).openapi({ description: "ISO 3166-1 alpha-2, such as US or BD." }),
      currencyCode: z.string().trim().length(3).optional(),
      locale: z.string().trim().length(2).optional().openapi({ description: "The storefront's language: en or bn." }),
      timeZone: timeZoneSchema,
      unitSystem: unitSystemSchema.optional(),
      weightUnit: weightUnitSchema.optional(),
      emailNewOrders: z.boolean().optional().openapi({ description: "Whether the signed-in person gets each new order by email (Settings → Notifications)." }),
    })),
  },
  responses: { 200: jsonResponse("Store set up", successEnvelope(storeSetupValuesSchema)) },
  errors: [409],
});

app.openapi(applyStoreSetupRoute, async (c) => {
  const { emailNewOrders, ...body } = c.req.valid("json");
  const email = requestStaffUser(c)?.email?.toLowerCase();
  const result = await applyStoreSetup(c.get("db"), {
    ...body,
    ...(emailNewOrders === undefined || !email ? {} : { orderEmail: { email, on: emailNewOrders } }),
  }, settingsMirror(c.env));
  // Card prices follow the price increment (cents instead of whole taka):
  // rebuild the catalogue projections off the request path.
  if (result.priceIncrementChanged) {
    await rebuildCatalogProjectionsAfterWrite(c, c.get("db"), "store-setup");
  }
  return ok(c, result.values);
});

// ─────────────────────────────────────────
// Sample catalog (store setup's optional last step)
// ─────────────────────────────────────────

const sampleCatalogRoute = createRoute({
  method: "get",
  path: "/store-setup/sample-catalog",
  tags: ["Admin - Settings"],
  summary: "Get the sample catalog's import items",
  description: `Placeholder products from ${SAMPLE_CATALOG_SOURCE_HOST} as product import items (whole-taka prices; every SKU tracks stock and has none, so samples show sold out and cannot be ordered), for a taka store to send to dashboard.settings.store_setup_sample_catalog_products, then their photos to dashboard.settings.store_setup_sample_catalog_photos. Writes nothing. 409 sample_catalog_currency when the store does not sell in BDT; 503 when the source cannot be read.`,
  operationId: "dashboard.settings.store_setup_sample_catalog",
  // Store setup's sample catalog: reading it writes nothing; adding it is the
  // product import and its image import (their permissions); emptying it is a bulk trash.
  permission: PERMISSIONS.PRODUCTS_CREATE,
  // The dashboard's own onboarding step: agents add products through the import.
  agent: { stability: "internal", limits: { request: 1024, response: 65_536 } },
  when: "Use when loading the sample products (DummyJSON, in taka) to import into a new taka store.",
  responses: {
    200: jsonResponse("Sample catalog", successEnvelope(z.object({
      source: z.string(),
      currencyCode: z.string().length(3),
      items: z.array(productImportItemSchema),
    }))),
  },
  errors: [409, 503],
});

app.openapi(sampleCatalogRoute, async (c) => {
  const catalog = await readSampleCatalog(c.get("db"));
  return ok(c, { source: SAMPLE_CATALOG_SOURCE_HOST, currencyCode: catalog.currencyCode, items: catalog.items });
});

// Before the body is parsed: an oversized batch is refused without reading it.
for (const path of ["/store-setup/sample-catalog/products", "/store-setup/sample-catalog/photos"]) {
  app.use(path, async (c, next) => {
    assertBodySize(c);
    await next();
  });
}

const sampleProductsRoute = createRoute({
  method: "post",
  path: "/store-setup/sample-catalog/products",
  tags: ["Admin - Settings"],
  summary: "Add a batch of sample products",
  description: "Creates the sample catalog's items (as dashboard.settings.store_setup_sample_catalog gives them, unchanged) through the product import, mode create, and records the products it created: only those count as samples, and only those are removed by dashboard.settings.store_setup_sample_catalog_trash. An item the store already has (same SKU or name) is skipped and never recorded. Re-sending is a no-op; when `processed` is less than the items sent, send the rest again. 400 for an item that is not the sample's.",
  operationId: "dashboard.settings.store_setup_sample_catalog_products",
  permission: PERMISSIONS.PRODUCTS_CREATE,
  agent: { stability: "internal", impact: "money", idempotency: "supported", batch: "sequential", limits: { request: 1024 * 1024 } },
  when: "Use when adding the sample catalog's products to a new taka store (the items as loaded, unchanged).",
  request: { body: jsonBody(z.object({ items: z.array(productImportItemSchema).min(1).max(PRODUCT_IMPORT_BATCH_MAX) })) },
  responses: { 200: jsonResponse("What happened to each item", successEnvelope(productBatchResponseSchema)) },
});

app.openapi(sampleProductsRoute, async (c) => {
  const { items } = c.req.valid("json");
  return ok(c, await importSampleProducts(c.get("db"), items, { actorId: requestActorId(c), rights: productImportRights(c) }));
});

const samplePhotosRoute = createRoute({
  method: "post",
  path: "/store-setup/sample-catalog/photos",
  tags: ["Admin - Settings"],
  summary: "Attach photos to sample products",
  description: "Attaches remote photos through the image import, only to products the sample import created and nobody has edited since; any other product is answered failed and left untouched. Images left `pending` ran out of the request's time budget: send them again.",
  operationId: "dashboard.settings.store_setup_sample_catalog_photos",
  permission: { allOf: [PERMISSIONS.PRODUCTS_EDIT, PERMISSIONS.MEDIA_UPLOAD] },
  agent: { stability: "internal", openWorld: true, idempotency: "supported", batch: "sequential", limits: { request: 1024 * 1024 } },
  when: "Use when attaching the sample catalog's photos to the sample products it created.",
  request: { body: jsonBody(productImageBatchSchema) },
  responses: { 200: jsonResponse("What happened to each image", successEnvelope(productImageBatchResponseSchema)) },
});

app.openapi(samplePhotosRoute, async (c) => {
  const batch = c.req.valid("json");
  const db = c.get("db");
  return ok(c, await importSamplePhotos(db, batch, { importMedia: remoteMediaImporter(db, c.env.BUCKET) }));
});

const trashSampleCatalogRoute = createRoute({
  method: "post",
  path: "/store-setup/sample-catalog/trash",
  tags: ["Admin - Settings"],
  summary: "Move sample products to the trash",
  description: "Goes through the next slice of the products the sample import created: each one nobody has edited moves to the trash, where it can be restored; one the merchant edited is kept as their own (kept) and no longer counts as a sample. Call again while remaining is above zero.",
  operationId: "dashboard.settings.store_setup_sample_catalog_trash",
  permission: PERMISSIONS.PRODUCTS_BULK_OPERATIONS,
  agent: { stability: "internal", risk: "destructive", limits: { request: 1024, response: 1024 } },
  when: "Use when removing the sample products the sample import created to the trash, a slice per call (edited ones are kept).",
  responses: {
    200: jsonResponse("Sample products moved to the trash", successEnvelope(z.object({
      trashed: z.number().int().min(0),
      kept: z.number().int().min(0).openapi({ description: "Sample products the merchant edited: kept as their own." }),
      remaining: z.number().int().min(0),
    }))),
  },
  errors: [409],
});

app.openapi(trashSampleCatalogRoute, async (c) => {
  const result = await trashSampleProducts(c.get("db"));
  return ok(c, result);
});

export { app as storeDefaultsSettingsRoutes };
