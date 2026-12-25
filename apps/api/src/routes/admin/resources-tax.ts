// Tax setup in the stable app API (operation-registry/README.md), mounted at
// /admin/resources beside the tax region reads (resources-settings.ts): what a
// tax app (a country's VAT or GST rules, a US sales tax provider) needs to set
// the store up with no core change. Each operation runs the dashboard's own
// rules (core `tax`, `product-admin` tax classification): the readiness guard
// that keeps every taxable default or shipping class covered while tax is on,
// one region per scope, a class in use never deleted.
//
//   - `tax_regions.*`: a registration (kind `country`) or a region of one;
//     each write answers `{ taxRegion }` with its rates.
//   - `tax_rates.*`: a rate of one class in one region, its own resource with
//     its own revision (a region's revision does not move with its rates, so
//     two rates are edited without one refusing the other).
//   - `tax_classes.*`: product tax classes, exempt or not.
//   - `tax_classifications.*`: which class each product and SKU is in, set in
//     batches under each product's revision.
//   - `tax_settings.*`: the store's switches (collect tax, tax shipping, the
//     default and shipping classes, the label, the store-wide provider).
//
// Rates are basis points; instants ISO 8601. Every write that is not a create
// names the record's `revision` as `expectedRevision` (stale: 409
// `tax_<record>_revision_conflict`); the scope is the Sensitive write_taxes.
// No tax preview: `orders.quote` already prices an order's tax at an address.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { eq, gte, isNull, type SQL } from "drizzle-orm";
import { adminRouter } from "./admin-router";
import type { Database } from "@scalius/database/client";
import { productVariants, products, taxClasses } from "@scalius/database/schema";
import {
  createTaxClass,
  createTaxRate,
  createTaxRegion,
  deleteTaxClass,
  deleteTaxRate,
  deleteTaxRegion,
  getTaxClass,
  getTaxClassesByIds,
  getTaxRate,
  getTaxSettingsDocument,
  updateTaxClass,
  updateTaxRate,
  updateTaxRegion,
  updateTaxSettings,
  type TaxClassRecord,
  type TaxRateRecord,
  type TaxRegionRecord,
} from "@scalius/core/modules/tax";
import { readTaxClassifications, setTaxClassifications, type TaxClassificationRecord } from "@scalius/core/modules/product-admin";
import { keysetOrderBy } from "@scalius/core/utils/keyset";
import { created, ok } from "../../utils/api-response";
import { conflictResponse, errorResponses, jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import { isoTimestampSchema, nullableIsoTimestampSchema } from "../../schemas/timestamps";
import { nextCursorSchema } from "../../utils/bounded-page";
import { epochSeconds, resourcePage, resourcePageQuery, updatedOrder } from "../../utils/resource-page";
import { assertProviderChoiceInstalled } from "../../plugins/providers/app-providers";
import { idempotencyKeyHeaderSchema } from "./idempotency";
import { TaxRegionResource, taxRegionResources } from "./resources-settings";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

const TAG = "App API - Tax";
const idParam = z.object({ id: z.string().min(1).max(180) });
const readResponses = { 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404], 429: errorResponses[429], 500: errorResponses[500] };
const writeResponses = { ...errorResponses, 409: conflictResponse };
const deletedEnvelope = successEnvelope(z.object({ id: z.string(), deleted: z.literal(true) }));
const revisionQuery = (record: string) => z.object({
  expectedRevision: z.coerce.number().int().min(1).openapi({ description: `The ${record}'s \`revision\` you read.` }),
});
const expectedRevision = (record: string) => z.number().int().min(1)
  .openapi({ description: `The ${record}'s \`revision\` you read; one changed since is refused with 409 and nothing changes.` });

const iso = (value: unknown): string => (value instanceof Date ? value.toISOString() : new Date(0).toISOString());
const nullableIso = (value: unknown): string | null => (value instanceof Date ? value.toISOString() : null);

const providerIdInput = z.string().trim().min(1).max(120)
  .openapi({ description: "`system` (the store's own rates) or an installed app's tax provider, `<app id>:<provider id>` (the calling app's own included)." });

// ─── Tax regions ────────────────────────────────────────────────────────────

const regionEnvelope = successEnvelope(z.object({ taxRegion: TaxRegionResource }));

async function regionResource(db: Database, record: TaxRegionRecord) {
  const [taxRegion] = await taxRegionResources(db, [record]);
  return taxRegion!;
}

app.openapi(createRoute({
  operationId: "dashboard.resources.tax_regions.create",
  permission: PERMISSIONS.TAXES_MANAGE,
  // A tax app (write_taxes) and a multi-currency app (write_markets) set the
  // store up: each write changes what buyers pay at once, so it is money
  // impact; deletes are destructive. A classification set is a batch of
  // target classes, each under an optional product revision.
  agent: { impact: "money", batch: "forbidden" },
  when: "Use when an app starts collecting tax in a country, or adds a state, province, postal-code or place region of one.",
  method: "post",
  path: "/tax-regions",
  tags: [TAG],
  summary: "Start collecting tax in a country, or add a region of one",
  description: "Only `countryCode`: the registration (kind `country`); an address in a country without one pays no tax. With one of `adminArea` (a region of the country's address rules), `postalPrefix` (postal codes that start with it, up to 10 letters or digits) or `placeId` (a Bangladesh City, Thana or Area): a region of a registered country, whose rates replace the country's for its addresses (or add to them, `combinable`). Add rates with tax_rates.create. Only a country chooses a tax provider. A scope that already has a region is refused with 409; while tax is on, a new country whose provider is `system` needs rates before tax can be collected there (409).",
  request: {
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
      countryCode: z.string().trim().length(2).openapi({ description: "ISO 3166-1 alpha-2." }),
      adminArea: z.string().trim().min(1).max(120).nullable().optional().openapi({ description: "An admin area of the country (its code or name), not Bangladesh." }),
      postalPrefix: z.string().trim().min(1).max(20).nullable().optional().openapi({ description: "Postal codes starting with it, not Bangladesh." }),
      placeId: z.string().trim().min(1).max(180).nullable().optional().openapi({ description: "A Bangladesh delivery place (a City, Thana or Area id)." }),
      providerId: providerIdInput.nullable().optional().openapi({ description: "A country's tax provider; null or omitted uses the store-wide one (tax_settings)." }),
    }).strict()),
  },
  responses: { 201: jsonResponse("The tax region", regionEnvelope), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  const body = c.req.valid("json");
  await assertProviderChoiceInstalled(db, "tax", body.providerId);
  return created(c, { taxRegion: await regionResource(db, await createTaxRegion(db, body)) });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.tax_regions.update",
  permission: PERMISSIONS.TAXES_MANAGE,
  agent: { impact: "money", revision: "required", batch: "forbidden" },
  when: "Use when an app chooses which tax provider calculates a country's tax.",
  method: "patch",
  path: "/tax-regions/{id}",
  tags: [TAG],
  summary: "Choose a country's tax provider",
  description: "A registration (kind `country`) chooses who calculates its tax: `system` (its rates), an installed app's provider, or null for the store-wide one. A region of a country uses its country's. While tax is on, a country moved to `system` needs an active rate on each taxable default or shipping class (409).",
  request: {
    headers: idempotencyKeyHeaderSchema,
    params: idParam,
    body: jsonBody(z.object({
      expectedRevision: expectedRevision("region"),
      providerId: providerIdInput.nullable().openapi({ description: "Null uses the store-wide provider." }),
    }).strict()),
  },
  responses: { 200: jsonResponse("The tax region", regionEnvelope), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  const { expectedRevision: revision, providerId } = c.req.valid("json");
  await assertProviderChoiceInstalled(db, "tax", providerId);
  const record = await updateTaxRegion(db, c.req.valid("param").id, { expectedVersion: revision, providerId });
  return ok(c, { taxRegion: await regionResource(db, record) });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.tax_regions.delete",
  permission: PERMISSIONS.TAXES_MANAGE,
  agent: { risk: "destructive", revision: "required", batch: "forbidden" },
  when: "Use when an app stops collecting tax in a country or region.",
  method: "delete",
  path: "/tax-regions/{id}",
  tags: [TAG],
  summary: "Stop collecting tax in a region",
  description: "Deletes the region and its rates (orders keep their own copy); a country takes its regions and theirs along. Refused with 409 while tax is on and a taxable default or shipping class would be left without an active rate.",
  request: { headers: idempotencyKeyHeaderSchema, params: idParam, query: revisionQuery("region") },
  responses: { 200: jsonResponse("Deleted", deletedEnvelope), ...writeResponses },
}), async (c) => {
  const { id } = c.req.valid("param");
  await deleteTaxRegion(c.get("db"), id, c.req.valid("query").expectedRevision);
  return ok(c, { id, deleted: true as const });
});

// ─── Tax rates ──────────────────────────────────────────────────────────────

const TaxRateResource = z.object({
  id: z.string(),
  taxRegionId: z.string().openapi({ description: "The region the rate applies in (tax_regions.get)." }),
  name: z.string().openapi({ description: "What the buyer's receipt shows (`VAT`, `State tax`)." }),
  taxClass: z.object({
    id: z.string(),
    name: z.string(),
    isExempt: z.boolean().openapi({ description: "Products of an exempt class pay no tax." }),
  }).openapi({ description: "The tax class the rate applies to." }),
  rateBps: z.number().int().openapi({ description: "The rate in basis points: 1500 is 15.00%." }),
  priority: z.number().int().openapi({ description: "Lower first; a compound rate applies on top of the tax before it." }),
  isCompound: z.boolean(),
  combinable: z.boolean().openapi({ description: "Applies together with the broader regions' rates of its class instead of replacing them." }),
  isActive: z.boolean().openapi({ description: "Only an active rate is charged." }),
  revision: z.number().int().positive().openapi({ description: "Send it as `expectedRevision` to change or delete the rate; every change advances it." }),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
}).openapi("TaxRateResource");

const rateEnvelope = successEnvelope(z.object({ taxRate: TaxRateResource }));

async function rateResource(db: Database, rate: TaxRateRecord): Promise<z.infer<typeof TaxRateResource>> {
  const [taxClass] = await getTaxClassesByIds(db, [rate.taxClassId]);
  return {
    id: rate.id,
    taxRegionId: rate.taxRegionId,
    name: rate.name,
    taxClass: { id: rate.taxClassId, name: taxClass?.name ?? rate.taxClassId, isExempt: taxClass?.isExempt ?? false },
    rateBps: rate.rateBps,
    priority: rate.priority,
    isCompound: rate.isCompound,
    combinable: rate.combinable,
    isActive: rate.isActive,
    revision: rate.version,
    createdAt: iso(rate.createdAt),
    updatedAt: iso(rate.updatedAt),
  };
}

const rateFields = {
  taxRegionId: z.string().trim().min(1).max(180).openapi({ description: "The region it applies in." }),
  taxClassId: z.string().trim().min(1).max(180).openapi({ description: "An active tax class (tax_classes.list)." }),
  name: z.string().trim().min(1).max(120),
  rateBps: z.number().int().min(0).max(10_000).openapi({ description: "Basis points, 0 to 10000: 1500 is 15.00%." }),
  priority: z.number().int().min(0).max(1_000).openapi({ description: "Lower first (default 0); a compound rate applies on top of the tax before it." }),
  isCompound: z.boolean(),
  combinable: z.boolean().openapi({ description: "Applies with the broader regions' rates of its class instead of replacing them (default false)." }),
  isActive: z.boolean(),
};

app.openapi(createRoute({
  operationId: "dashboard.resources.tax_rates.get",
  permission: PERMISSIONS.TAXES_VIEW,
  when: "Use when an app reads one tax rate with its class and revision.",
  method: "get",
  path: "/tax-rates/{id}",
  tags: [TAG],
  summary: "Get one tax rate",
  description: "A rate with its class and revision; tax_regions.get lists a region's rates.",
  request: { params: idParam },
  responses: { 200: jsonResponse("The tax rate", rateEnvelope), ...readResponses },
}), async (c) => {
  const db = c.get("db");
  return ok(c, { taxRate: await rateResource(db, await getTaxRate(db, c.req.valid("param").id)) });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.tax_rates.create",
  permission: PERMISSIONS.TAXES_MANAGE,
  agent: { impact: "money", batch: "forbidden" },
  when: "Use when an app adds a tax rate for a tax class in a country or region.",
  method: "post",
  path: "/tax-rates",
  tags: [TAG],
  summary: "Add a tax rate to a region",
  description: "A rate of one tax class in one region, charged from the next checkout. The most specific region with an active rate of a line's class applies; a `combinable` rate adds to the broader regions' instead. Whether prices include the tax is each market's `pricesIncludeTax`.",
  request: {
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
      ...rateFields,
      priority: rateFields.priority.default(0),
      isCompound: rateFields.isCompound.default(false),
      combinable: rateFields.combinable.default(false),
      isActive: rateFields.isActive.default(true),
    }).strict()),
  },
  responses: { 201: jsonResponse("The tax rate", rateEnvelope), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  return created(c, { taxRate: await rateResource(db, await createTaxRate(db, c.req.valid("json"))) });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.tax_rates.update",
  permission: PERMISSIONS.TAXES_MANAGE,
  agent: { impact: "money", revision: "required", batch: "forbidden" },
  when: "Use when an app changes a tax rate's percentage, class, order, compounding or whether it is charged.",
  method: "patch",
  path: "/tax-rates/{id}",
  tags: [TAG],
  summary: "Change a tax rate",
  description: "Changes the fields sent under the revision read; fields left out keep their value. While tax is on, a change that leaves a taxable default or shipping class without an active rate (deactivating it, moving it to another class or region) is refused with 409.",
  request: {
    headers: idempotencyKeyHeaderSchema,
    params: idParam,
    body: jsonBody(z.object({
      expectedRevision: expectedRevision("rate"),
      taxRegionId: rateFields.taxRegionId.optional(),
      taxClassId: rateFields.taxClassId.optional(),
      name: rateFields.name.optional(),
      rateBps: rateFields.rateBps.optional(),
      priority: rateFields.priority.optional(),
      isCompound: rateFields.isCompound.optional(),
      combinable: rateFields.combinable.optional(),
      isActive: rateFields.isActive.optional(),
    }).strict()),
  },
  responses: { 200: jsonResponse("The tax rate", rateEnvelope), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  const { expectedRevision: revision, ...edit } = c.req.valid("json");
  const rate = await updateTaxRate(db, c.req.valid("param").id, { ...edit, expectedVersion: revision });
  return ok(c, { taxRate: await rateResource(db, rate) });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.tax_rates.delete",
  permission: PERMISSIONS.TAXES_MANAGE,
  agent: { risk: "destructive", revision: "required", batch: "forbidden" },
  when: "Use when an app removes a tax rate.",
  method: "delete",
  path: "/tax-rates/{id}",
  tags: [TAG],
  summary: "Delete a tax rate",
  description: "Orders keep their own copy. While tax is on, deleting the last active rate of a taxable default or shipping class is refused with 409.",
  request: { headers: idempotencyKeyHeaderSchema, params: idParam, query: revisionQuery("rate") },
  responses: { 200: jsonResponse("Deleted", deletedEnvelope), ...writeResponses },
}), async (c) => {
  const { id } = c.req.valid("param");
  await deleteTaxRate(c.get("db"), id, c.req.valid("query").expectedRevision);
  return ok(c, { id, deleted: true as const });
});

// ─── Tax classes ────────────────────────────────────────────────────────────

const TaxClassResource = z.object({
  id: z.string(),
  name: z.string().openapi({ description: "Unique in the store (any case)." }),
  description: z.string().nullable(),
  isExempt: z.boolean().openapi({ description: "Products and SKUs of an exempt class pay no tax, wherever they ship." }),
  revision: z.number().int().positive().openapi({ description: "Send it as `expectedRevision` to change or delete the class; every change advances it." }),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
}).openapi("TaxClassResource");

type TaxClassData = z.infer<typeof TaxClassResource>;

const classEnvelope = successEnvelope(z.object({ taxClass: TaxClassResource }));

function classResource(row: TaxClassRecord): TaxClassData {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    isExempt: row.isExempt,
    revision: row.version,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

const classFields = {
  name: z.string().trim().min(1).max(120).openapi({ description: "Unique in the store (any case): a name another class has is refused with 409." }),
  description: z.string().trim().max(500).nullable().openapi({ description: "Empty or null clears it." }),
  isExempt: z.boolean(),
};

app.openapi(createRoute({
  operationId: "dashboard.resources.tax_classes.list",
  permission: PERMISSIONS.TAXES_VIEW,
  when: "Use when an app needs the store's tax classes, such as standard, reduced or exempt.",
  method: "get",
  path: "/tax-classes",
  tags: [TAG],
  summary: "List tax classes, least recently updated first",
  description: "The store's tax classes in (updatedAt, id) order. A product or SKU without a class uses the store's default class (tax_settings); a rate applies to one class.",
  request: { query: z.object(resourcePageQuery) },
  responses: {
    200: jsonResponse("A page of tax classes", successEnvelope(z.object({ taxClasses: z.array(TaxClassResource), nextCursor: nextCursorSchema }))),
    ...readResponses,
  },
}), async (c) => {
  const query = c.req.valid("query");
  const db = c.get("db");
  const where: SQL[] = [isNull(taxClasses.deletedAt)];
  if (query.updatedSince) where.push(gte(taxClasses.updatedAt, new Date(epochSeconds(query.updatedSince) * 1000)));
  const order = updatedOrder(taxClasses.updatedAt, taxClasses.id);
  const page = await resourcePage({
    order,
    cursor: query.cursor,
    limit: query.limit,
    where,
    ids: (condition, limit) => db.select({ id: taxClasses.id }).from(taxClasses).where(condition).orderBy(...keysetOrderBy(order)).limit(limit).all(),
    load: async (ids) => (await getTaxClassesByIds(db, ids)).map(classResource),
  });
  return ok(c, { taxClasses: page.items, nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.tax_classes.get",
  permission: PERMISSIONS.TAXES_VIEW,
  when: "Use when an app reads one tax class.",
  method: "get",
  path: "/tax-classes/{id}",
  tags: [TAG],
  summary: "Get one tax class",
  request: { params: idParam },
  responses: { 200: jsonResponse("The tax class", classEnvelope), ...readResponses },
}), async (c) => ok(c, { taxClass: classResource(await getTaxClass(c.get("db"), c.req.valid("param").id)) }));

app.openapi(createRoute({
  operationId: "dashboard.resources.tax_classes.create",
  permission: PERMISSIONS.TAXES_MANAGE,
  agent: { impact: "money", batch: "forbidden" },
  when: "Use when an app adds a tax class, such as reduced rate goods or an exempt class.",
  method: "post",
  path: "/tax-classes",
  tags: [TAG],
  summary: "Create a tax class",
  description: "A class products and SKUs are put in (tax_classifications.set) and rates apply to (tax_rates.create): `Standard`, `Reduced`, `Books`. An exempt class pays no tax anywhere.",
  request: {
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
      name: classFields.name,
      description: classFields.description.optional(),
      isExempt: classFields.isExempt.default(false),
    }).strict()),
  },
  responses: { 201: jsonResponse("The tax class", classEnvelope), ...writeResponses },
}), async (c) => created(c, { taxClass: classResource(await createTaxClass(c.get("db"), c.req.valid("json"))) }));

app.openapi(createRoute({
  operationId: "dashboard.resources.tax_classes.update",
  permission: PERMISSIONS.TAXES_MANAGE,
  agent: { impact: "money", revision: "required", batch: "forbidden" },
  when: "Use when an app renames a tax class or makes it exempt or taxable.",
  method: "patch",
  path: "/tax-classes/{id}",
  tags: [TAG],
  summary: "Change a tax class",
  description: "Changes the fields sent under the revision read. While tax is on, making an exempt class taxable needs an active rate for it where it is the default or shipping class (409).",
  request: {
    headers: idempotencyKeyHeaderSchema,
    params: idParam,
    body: jsonBody(z.object({
      expectedRevision: expectedRevision("class"),
      name: classFields.name.optional(),
      description: classFields.description.optional(),
      isExempt: classFields.isExempt.optional(),
    }).strict()),
  },
  responses: { 200: jsonResponse("The tax class", classEnvelope), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  const id = c.req.valid("param").id;
  const { expectedRevision: revision, ...edit } = c.req.valid("json");
  const current = await getTaxClass(db, id);
  const taxClass = await updateTaxClass(db, id, { ...edit, name: edit.name ?? current.name, expectedVersion: revision });
  return ok(c, { taxClass: classResource(taxClass) });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.tax_classes.delete",
  permission: PERMISSIONS.TAXES_MANAGE,
  agent: { risk: "destructive", revision: "required", batch: "forbidden" },
  when: "Use when an app removes a tax class no rate, product or setting uses.",
  method: "delete",
  path: "/tax-classes/{id}",
  tags: [TAG],
  summary: "Delete an unused tax class",
  description: "Refused with 409 while any rate, product or SKU is in it or the store's settings name it as the default or shipping class: move them first.",
  request: { headers: idempotencyKeyHeaderSchema, params: idParam, query: revisionQuery("class") },
  responses: { 200: jsonResponse("Deleted", deletedEnvelope), ...writeResponses },
}), async (c) => {
  const { id } = c.req.valid("param");
  await deleteTaxClass(c.get("db"), id, c.req.valid("query").expectedRevision);
  return ok(c, { id, deleted: true as const });
});

// ─── Tax classifications ────────────────────────────────────────────────────

/** The most targets one set changes: each change is its own product write (small capacity: 50 subrequests). */
const MAX_CLASSIFICATION_TARGETS = 25;

const TaxClassificationResource = z.object({
  kind: z.enum(["product", "variant"]).openapi({ description: "A product, or one of its SKUs." }),
  id: z.string().openapi({ description: "The product's id, or the SKU's." }),
  productId: z.string(),
  taxClassId: z.string().nullable().openapi({ description: "Its class; null: a product uses the store's default class (tax_settings), a SKU its product's class." }),
  revision: z.number().int().positive().openapi({ description: "The product's revision (a SKU's is its product's): send it as `expectedRevision`. Any product write advances it." }),
  updatedAt: isoTimestampSchema,
}).openapi("TaxClassificationResource");

type TaxClassificationData = z.infer<typeof TaxClassificationResource>;

function classificationResource(record: TaxClassificationRecord): TaxClassificationData {
  return { kind: record.kind, id: record.id, productId: record.productId, taxClassId: record.taxClassId, revision: record.revision, updatedAt: iso(record.updatedAt) };
}

app.openapi(createRoute({
  operationId: "dashboard.resources.tax_classifications.list",
  permission: PERMISSIONS.TAXES_VIEW,
  when: "Use when an app needs which tax class each product or SKU is in.",
  method: "get",
  path: "/tax-classifications",
  tags: [TAG],
  summary: "List the tax class of each product or SKU",
  description: "Products (`kind` product, the default) or SKUs (`kind` variant) with the class each is in, least recently updated first; a line is taxed by its SKU's class, else its product's, else the store's default class. Filter by product or by class; start a sync with updatedSince and follow nextCursor.",
  request: { query: z.object({
    ...resourcePageQuery,
    kind: z.enum(["product", "variant"]).default("product"),
    productId: z.string().trim().min(1).max(180).optional().openapi({ description: "Only this product (kind product) or its SKUs (kind variant)." }),
    taxClassId: z.string().trim().min(1).max(180).optional().openapi({ description: "Only products or SKUs put in this class." }),
  }) },
  responses: {
    200: jsonResponse("A page of classifications", successEnvelope(z.object({ taxClassifications: z.array(TaxClassificationResource), nextCursor: nextCursorSchema }))),
    ...readResponses,
  },
}), async (c) => {
  const query = c.req.valid("query");
  const db = c.get("db");
  const since = query.updatedSince ? new Date(epochSeconds(query.updatedSince) * 1000) : null;
  const page = query.kind === "product"
    ? await resourcePage({
      order: updatedOrder(products.updatedAt, products.id),
      cursor: query.cursor,
      limit: query.limit,
      where: [
        isNull(products.deletedAt),
        ...(query.productId ? [eq(products.id, query.productId)] : []),
        ...(query.taxClassId ? [eq(products.taxClassId, query.taxClassId)] : []),
        ...(since ? [gte(products.updatedAt, since)] : []),
      ],
      ids: (condition, limit) => db.select({ id: products.id }).from(products).where(condition)
        .orderBy(...keysetOrderBy(updatedOrder(products.updatedAt, products.id))).limit(limit).all(),
      load: async (ids) => (await readTaxClassifications(db, "product", ids)).map(classificationResource),
    })
    : await resourcePage({
      order: updatedOrder(productVariants.updatedAt, productVariants.id),
      cursor: query.cursor,
      limit: query.limit,
      where: [
        isNull(productVariants.deletedAt),
        isNull(products.deletedAt),
        ...(query.productId ? [eq(productVariants.productId, query.productId)] : []),
        ...(query.taxClassId ? [eq(productVariants.taxClassId, query.taxClassId)] : []),
        ...(since ? [gte(productVariants.updatedAt, since)] : []),
      ],
      ids: (condition, limit) => db.select({ id: productVariants.id }).from(productVariants)
        .innerJoin(products, eq(products.id, productVariants.productId)).where(condition)
        .orderBy(...keysetOrderBy(updatedOrder(productVariants.updatedAt, productVariants.id))).limit(limit).all(),
      load: async (ids) => (await readTaxClassifications(db, "variant", ids)).map(classificationResource),
    });
  return ok(c, { taxClassifications: page.items, nextCursor: page.nextCursor });
});

/** Which SKU an item classes, or null for the product, always said: a SKU's id lost on the way would class every SKU of the product. */
const classifiedVariantId = z.string({
  error: (issue) => (issue.input === undefined ? "Say what is classed: a SKU's `variantId`, or null for the product itself." : undefined),
}).trim().min(1).max(180).nullable()
  .openapi({ description: "A SKU of the product; null: the product itself, and with it every SKU without a class of its own." });

app.openapi(createRoute({
  operationId: "dashboard.resources.tax_classifications.set",
  permission: PERMISSIONS.TAXES_MANAGE,
  agent: { impact: "money", revision: "optional", batch: "forbidden" },
  when: "Use when an app puts products or SKUs into tax classes, a batch at a time.",
  method: "put",
  path: "/tax-classifications",
  tags: [TAG],
  summary: "Put products and SKUs in tax classes",
  description: `Sets the class of up to ${MAX_CLASSIFICATION_TARGETS} products or SKUs, in order, each as its own product write: a refused one (an unknown or deleted class, product or SKU, a stale \`expectedRevision\`) never stops the others. One already in its class changes nothing (\`unchanged\`), so a repeat is harmless. With \`expectedRevision\` (the product's revision you read) a product changed since is refused (\`product_revision_conflict\`); without it the class is set whatever else changed.`,
  request: {
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
      items: z.array(z.object({
        productId: z.string().trim().min(1).max(180),
        variantId: classifiedVariantId,
        taxClassId: z.string().trim().min(1).max(180).nullable().openapi({ description: "An active class; null: a product uses the store's default class, a SKU its product's." }),
        expectedRevision: z.number().int().min(1).optional().openapi({ description: "The product's `revision` you read; several items of one product all name the one read before this call." }),
      }).strict()).min(1).max(MAX_CLASSIFICATION_TARGETS),
    }).strict()),
  },
  responses: {
    200: jsonResponse("Each item's outcome, in order", successEnvelope(z.object({
      items: z.array(z.object({
        outcome: z.enum(["updated", "unchanged", "failed"]).openapi({ description: "`updated` now; `unchanged` was already in that class; `failed` was refused, see `error` (the other items are unaffected)." }),
        taxClassification: TaxClassificationResource.nullable().openapi({ description: "The product or SKU after the set; null when it failed." }),
        error: z.object({ code: z.string().max(64), message: z.string().max(300) }).nullable(),
      })).max(MAX_CLASSIFICATION_TARGETS),
    }))),
    ...writeResponses,
  },
}), async (c) => {
  const results = await setTaxClassifications(c.get("db"), c.req.valid("json").items);
  return ok(c, {
    items: results.map((result) => ({
      outcome: result.outcome,
      taxClassification: result.classification ? classificationResource(result.classification) : null,
      error: result.error,
    })),
  });
});

// ─── Tax settings ───────────────────────────────────────────────────────────

const TaxSettingsResource = z.object({
  enabled: z.boolean().openapi({ description: "Whether the store collects tax at all." }),
  taxShipping: z.boolean().openapi({ description: "Whether delivery charges are taxed (in the shipping class, else the default class)." }),
  defaultTaxClassId: z.string().nullable().openapi({ description: "The class of a product or SKU without one; collecting tax needs it." }),
  shippingTaxClassId: z.string().nullable().openapi({ description: "The class delivery charges are taxed in; null: the default class." }),
  displayLabel: z.string().openapi({ description: "What checkout calls the tax (`Tax`, `VAT`, `GST`)." }),
  providerId: z.string().openapi({ description: "The store-wide tax provider: `system` (the store's rates) or an app's (`<app id>:<provider id>`); a country may choose its own (tax_regions)." }),
  revision: z.number().int().nonnegative().openapi({ description: "Send it as `expectedRevision` to change the settings; 0 until they are first saved." }),
  createdAt: nullableIsoTimestampSchema.openapi({ description: "Null until first saved." }),
  updatedAt: nullableIsoTimestampSchema,
}).openapi("TaxSettingsResource");

const settingsEnvelope = successEnvelope(z.object({ taxSettings: TaxSettingsResource }));

function settingsResource(row: Awaited<ReturnType<typeof getTaxSettingsDocument>>): z.infer<typeof TaxSettingsResource> {
  return {
    enabled: row.enabled,
    taxShipping: row.taxShipping,
    defaultTaxClassId: row.defaultTaxClassId,
    shippingTaxClassId: row.shippingTaxClassId,
    displayLabel: row.displayLabel,
    providerId: row.providerId,
    revision: row.version,
    createdAt: nullableIso(row.createdAt),
    updatedAt: nullableIso(row.updatedAt),
  };
}

app.openapi(createRoute({
  operationId: "dashboard.resources.tax_settings.get",
  permission: PERMISSIONS.TAXES_VIEW,
  when: "Use when an app reads whether the store collects tax, taxes shipping, its default classes, label and provider.",
  method: "get",
  path: "/tax-settings",
  tags: [TAG],
  summary: "Get the store's tax settings",
  responses: { 200: jsonResponse("The tax settings", settingsEnvelope), ...readResponses },
}), async (c) => ok(c, { taxSettings: settingsResource(await getTaxSettingsDocument(c.get("db"))) }));

app.openapi(createRoute({
  operationId: "dashboard.resources.tax_settings.update",
  permission: PERMISSIONS.TAXES_MANAGE,
  agent: { impact: "money", revision: "required", batch: "forbidden" },
  when: "Use when an app turns tax collection or shipping tax on or off, or sets the default classes, label or store-wide provider.",
  method: "patch",
  path: "/tax-settings",
  tags: [TAG],
  summary: "Change the store's tax settings",
  description: "Changes the fields sent under the revision read (0 before the first save). Collecting tax needs a default class; with the `system` provider, every taxable default or shipping class needs an active rate in each country using it (400, or 409 when a racing change removed one). Checkout charges the new settings at once.",
  request: {
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
      expectedRevision: z.number().int().min(0).openapi({ description: "The settings' `revision` you read (0 before the first save); changed since is refused with 409 and nothing changes." }),
      enabled: z.boolean().optional(),
      taxShipping: z.boolean().optional(),
      defaultTaxClassId: z.string().trim().min(1).max(180).nullable().optional(),
      shippingTaxClassId: z.string().trim().min(1).max(180).nullable().optional(),
      displayLabel: z.string().trim().min(1).max(80).optional(),
      providerId: providerIdInput.optional(),
    }).strict()),
  },
  responses: { 200: jsonResponse("The tax settings", settingsEnvelope), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  const { expectedRevision: revision, ...edit } = c.req.valid("json");
  await assertProviderChoiceInstalled(db, "tax", edit.providerId);
  const current = await getTaxSettingsDocument(db);
  const settings = await updateTaxSettings(db, {
    expectedVersion: revision,
    enabled: edit.enabled ?? current.enabled,
    taxShipping: edit.taxShipping ?? current.taxShipping,
    defaultTaxClassId: edit.defaultTaxClassId === undefined ? current.defaultTaxClassId : edit.defaultTaxClassId,
    shippingTaxClassId: edit.shippingTaxClassId === undefined ? current.shippingTaxClassId : edit.shippingTaxClassId,
    displayLabel: edit.displayLabel ?? current.displayLabel,
    ...(edit.providerId === undefined ? {} : { providerId: edit.providerId }),
  });
  return ok(c, { taxSettings: settingsResource(settings) });
});

export { app as adminResourceTaxRoutes };
