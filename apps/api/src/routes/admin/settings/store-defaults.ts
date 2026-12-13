// Settings → Store details → Store defaults (time zone, unit system, default
// weight unit) and the store setup step after the first admin (country,
// currency, language, time zone, units). docs/STORE-DEFAULTS.md.
import { createRoute, z } from "@hono/zod-openapi";
import { adminRouter } from "../admin-router";
import { TIME_ZONE_MAX_LENGTH } from "@scalius/shared/commerce-time";
import { SUPPORTED_CURRENCY_CODES } from "@scalius/shared/currency";
import { UNIT_SYSTEMS, WEIGHT_UNITS } from "@scalius/shared/store-defaults";
import { getStoreFormatting, saveStoreDefaults } from "@scalius/core/modules/platform";
import { settingsMirror } from "@scalius/core/settings-store";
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
import { requestActorId } from "../request-actor";
import { ok } from "../../../utils/api-response";
import { rebuildCatalogProjectionsAfterWrite } from "../../../background/catalog";
import { successEnvelope, conflictResponse, errorResponses, serviceUnavailableResponse } from "../../../schemas/responses";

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
});

const storeDefaultsReadSchema = storeDefaultsSchema.extend({
  countryCode: z.string().length(2).nullable().openapi({
    description: "The store's country (the backup market's, ISO 3166-1 alpha-2): numbers and dates are written, and weeks start, as there (CLDR). Null before the store has a market country.",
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
  responses: {
    200: { description: "Store defaults", content: { "application/json": { schema: successEnvelope(storeDefaultsReadSchema) } } },
    ...errorResponses,
  },
});

app.openapi(getStoreDefaultsRoute, async (c) => {
  c.header("Cache-Control", "private, no-store");
  return ok(c, await getStoreFormatting(c.get("db")));
});

const saveStoreDefaultsRoute = createRoute({
  method: "post",
  path: "/store-defaults",
  tags: ["Admin - Settings"],
  summary: "Save store defaults",
  description: "Change the store's time zone, unit system or default weight unit. A new unit system without a weight unit uses the system's default (kg, lb). Past orders keep their instants; reports regroup them by the new zone's days.",
  operationId: "dashboard.settings.store_defaults_update",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.object({
            expectedRevision: z.number().int().nonnegative(),
            timeZone: timeZoneSchema.optional(),
            unitSystem: unitSystemSchema.optional(),
            weightUnit: weightUnitSchema.optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: { description: "Store defaults saved", content: { "application/json": { schema: successEnvelope(storeDefaultsSchema) } } },
    409: conflictResponse,
    ...errorResponses,
  },
});

app.openapi(saveStoreDefaultsRoute, async (c) => {
  const { expectedRevision, ...patch } = c.req.valid("json");
  c.header("Cache-Control", "private, no-store");
  return ok(c, await saveStoreDefaults(c.get("db"), patch, settingsMirror(c.env), { expectedRevision }));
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
});

const getStoreSetupRoute = createRoute({
  method: "get",
  path: "/store-setup",
  tags: ["Admin - Settings"],
  summary: "Get store setup status",
  description: "Whether the new-store setup step still applies, and the store's current name, country, currency, language, time zone and units.",
  operationId: "dashboard.settings.store_setup_get",
  responses: {
    200: { description: "Store setup status", content: { "application/json": { schema: successEnvelope(storeSetupStatusSchema) } } },
    ...errorResponses,
  },
});

app.openapi(getStoreSetupRoute, async (c) => {
  c.header("Cache-Control", "private, no-store");
  const status = await getStoreSetupStatus(c.get("db"));
  return ok(c, { needed: status.needed, done: status.done, current: status.current, currencyLocked: status.currencyLocked });
});

const applyStoreSetupRoute = createRoute({
  method: "post",
  path: "/store-setup",
  tags: ["Admin - Settings"],
  summary: "Set up a new store",
  description: "Name a new store and set its country (the backup market's one country), currency (default: the country's), store language, time zone and units (default: the country's system) in one write. Creates no tax region and no shipping zone. A store that has an order or edited markets answers 409 store_setup_done and nothing changes.",
  operationId: "dashboard.settings.store_setup_apply",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.object({
            storeName: z.string().trim().min(1).max(STORE_NAME_MAX_LENGTH),
            countryCode: z.string().trim().length(2).openapi({ description: "ISO 3166-1 alpha-2, such as US or BD." }),
            currencyCode: z.string().trim().length(3).optional(),
            locale: z.string().trim().length(2).optional().openapi({ description: "The storefront's language: en or bn." }),
            timeZone: timeZoneSchema,
            unitSystem: unitSystemSchema.optional(),
            weightUnit: weightUnitSchema.optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: { description: "Store set up", content: { "application/json": { schema: successEnvelope(storeSetupValuesSchema) } } },
    409: conflictResponse,
    ...errorResponses,
  },
});

app.openapi(applyStoreSetupRoute, async (c) => {
  const body = c.req.valid("json");
  const result = await applyStoreSetup(c.get("db"), body, settingsMirror(c.env));
  // Card prices follow the price increment (cents instead of whole taka):
  // rebuild the catalogue projections off the request path.
  if (result.priceIncrementChanged) {
    await rebuildCatalogProjectionsAfterWrite(c, c.get("db"), "store-setup");
  }
  c.header("Cache-Control", "private, no-store");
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
  responses: {
    200: {
      description: "Sample catalog",
      content: {
        "application/json": {
          schema: successEnvelope(z.object({
            source: z.string(),
            currencyCode: z.string().length(3),
            items: z.array(productImportItemSchema),
          })),
        },
      },
    },
    409: conflictResponse,
    503: serviceUnavailableResponse,
    ...errorResponses,
  },
});

app.openapi(sampleCatalogRoute, async (c) => {
  const catalog = await readSampleCatalog(c.get("db"));
  c.header("Cache-Control", "private, no-store");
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
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: z.object({ items: z.array(productImportItemSchema).min(1).max(PRODUCT_IMPORT_BATCH_MAX) }) } },
    },
  },
  responses: {
    200: { description: "What happened to each item", content: { "application/json": { schema: successEnvelope(productBatchResponseSchema) } } },
    ...errorResponses,
  },
});

app.openapi(sampleProductsRoute, async (c) => {
  const { items } = c.req.valid("json");
  c.header("Cache-Control", "private, no-store");
  return ok(c, await importSampleProducts(c.get("db"), items, { actorId: requestActorId(c), rights: productImportRights(c) }));
});

const samplePhotosRoute = createRoute({
  method: "post",
  path: "/store-setup/sample-catalog/photos",
  tags: ["Admin - Settings"],
  summary: "Attach photos to sample products",
  description: "Attaches remote photos through the image import, only to products the sample import created and nobody has edited since; any other product is answered failed and left untouched. Images left `pending` ran out of the request's time budget: send them again.",
  operationId: "dashboard.settings.store_setup_sample_catalog_photos",
  request: { body: { required: true, content: { "application/json": { schema: productImageBatchSchema } } } },
  responses: {
    200: { description: "What happened to each image", content: { "application/json": { schema: successEnvelope(productImageBatchResponseSchema) } } },
    ...errorResponses,
  },
});

app.openapi(samplePhotosRoute, async (c) => {
  const batch = c.req.valid("json");
  const db = c.get("db");
  c.header("Cache-Control", "private, no-store");
  return ok(c, await importSamplePhotos(db, batch, { importMedia: remoteMediaImporter(db, c.env.BUCKET) }));
});

const trashSampleCatalogRoute = createRoute({
  method: "post",
  path: "/store-setup/sample-catalog/trash",
  tags: ["Admin - Settings"],
  summary: "Move sample products to the trash",
  description: "Goes through the next slice of the products the sample import created: each one nobody has edited moves to the trash, where it can be restored; one the merchant edited is kept as their own (kept) and no longer counts as a sample. Call again while remaining is above zero.",
  operationId: "dashboard.settings.store_setup_sample_catalog_trash",
  responses: {
    200: {
      description: "Sample products moved to the trash",
      content: {
        "application/json": {
          schema: successEnvelope(z.object({
            trashed: z.number().int().min(0),
            kept: z.number().int().min(0).openapi({ description: "Sample products the merchant edited: kept as their own." }),
            remaining: z.number().int().min(0),
          })),
        },
      },
    },
    409: conflictResponse,
    ...errorResponses,
  },
});

app.openapi(trashSampleCatalogRoute, async (c) => {
  const result = await trashSampleProducts(c.get("db"));
  c.header("Cache-Control", "private, no-store");
  return ok(c, result);
});

export { app as storeDefaultsSettingsRoutes };
export default app;
