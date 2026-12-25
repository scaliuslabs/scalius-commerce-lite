// Admin brand routes: list, picker options, detail and revision-guarded
// writes. Every write is buyer-visible (brand page, product brand line, feed
// and JSON-LD brand); database triggers advance the affected dependencies.
import { z } from "@hono/zod-openapi";
import { createRoute, type OperationPolicy } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import { BrandResource, brandRowSchema } from "../../schemas/catalog-resources";
import {
  createBrand,
  getBrandById,
  getBrandsByIds,
  listBrandOptions,
  listBrands,
  permanentlyDeleteBrands,
  restoreBrands,
  trashBrands,
  updateBrand,
  updateBrandStatus,
  BRAND_OPTIONS_LIMIT,
} from "@scalius/core/modules/brands";
import {
  BRAND_BATCH_LIMIT,
  brandIdSchema,
  brandRevisionClaimSchema,
  brandStatusSchema,
  createBrandSchema,
  updateBrandSchema,
  updateBrandStatusSchema,
} from "@scalius/core/modules/brands/browser";
import { brands as brandsTable } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { inArray } from "drizzle-orm";
import { LIMITS, storeLimits } from "@scalius/shared/capacity";
import { idempotencyKeyHeaderSchema } from "./idempotency";
import { batchItemKeySchema, batchRequestSchema, batchResultSchema, runBatchCreate, type BatchCreateData } from "./resources-batch";
import { ok, created } from "../../utils/api-response";
import { NotFoundError } from "../../utils/api-error";
import {
  conflictResponse,
  errorResponses,
  jsonBody,
  jsonResponse,
  paginatedEnvelope,
  successEnvelope,
} from "../../schemas/responses";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();
const TAGS = ["Admin - Brands"];

type BrandResourceData = NonNullable<Awaited<ReturnType<typeof getBrandById>>>;

const brandEnvelope = successEnvelope(z.object({ brand: BrandResource }));

/** The brand as it is now, in the trash or not. */
async function readBrand(db: Database, id: string): Promise<BrandResourceData> {
  const brand = await getBrandById(db, id);
  if (!brand) throw new NotFoundError("Brand not found");
  return brand;
}
const claimsBodySchema = z.object({
  brands: z.array(brandRevisionClaimSchema).min(1).max(BRAND_BATCH_LIMIT),
});
const idParams = z.object({ id: brandIdSchema });

// ── Reads ──

const listRoute = createRoute({
  method: "get",
  path: "/",
  operationId: "dashboard.brands.list",
  permission: PERMISSIONS.CATEGORIES_VIEW,
  // Page-numbered (dashboard-shaped): beta until a cursor list joins the stable API.
  when: "Use when listing or searching the store's brands.",
  tags: TAGS,
  summary: "List brands",
  request: {
    query: z.object({
      page: z.coerce.number().int().min(1).max(100_000).default(1),
      limit: z.coerce.number().int().min(1).max(100).default(20),
      search: z.string().trim().max(100).optional(),
      status: brandStatusSchema.optional(),
      trashed: z.enum(["true", "false"]).optional(),
      sort: z.enum(["name", "sortOrder", "createdAt", "updatedAt"]).optional().default("updatedAt"),
      order: z.enum(["asc", "desc"]).optional(),
    }),
  },
  responses: { 200: jsonResponse("Brands with pagination", paginatedEnvelope("brands", brandRowSchema)), ...errorResponses },
});

app.openapi(listRoute, async (c) => {
  const query = c.req.valid("query");
  return ok(c, await listBrands(c.get("db"), {
    page: query.page,
    limit: query.limit,
    search: query.search,
    status: query.status,
    showTrashed: query.trashed === "true",
    sort: query.sort,
    order: query.order,
  }));
});

const formOptionsRoute = createRoute({
  method: "get",
  path: "/form-options",
  operationId: "dashboard.brands.form_options",
  permission: { anyOf: [PERMISSIONS.CATEGORIES_VIEW, PERMISSIONS.PRODUCTS_VIEW] },
  when: "Use when finding a brand's id by name to assign it to a product.",
  tags: TAGS,
  summary: "Search live brands for a brand picker",
  request: { query: z.object({ search: z.string().trim().max(100).optional() }) },
  responses: {
    200: jsonResponse("Live brands in name order", successEnvelope(z.object({
      brands: z.array(z.object({ id: z.string(), name: z.string(), status: brandStatusSchema })).max(BRAND_OPTIONS_LIMIT),
    }))),
    ...errorResponses,
  },
});

app.openapi(formOptionsRoute, async (c) => {
  return ok(c, { brands: await listBrandOptions(c.get("db"), { search: c.req.valid("query").search }) });
});

const getRoute = createRoute({
  method: "get",
  path: "/{id}",
  operationId: "dashboard.brands.get",
  permission: PERMISSIONS.CATEGORIES_VIEW,
  when: "Use when reading one brand's details, status and SEO fields.",
  tags: TAGS,
  summary: "Get a brand",
  request: { params: idParams },
  responses: { 200: jsonResponse("Brand", brandEnvelope), ...errorResponses },
});

app.openapi(getRoute, async (c) => {
  return ok(c, { brand: await readBrand(c.get("db"), c.req.valid("param").id) });
});

// ── Writes ──

const createRouteDef = createRoute({
  method: "post",
  path: "/",
  operationId: "dashboard.brands.create",
  permission: PERMISSIONS.CATEGORIES_CREATE,
  when: "Use when adding a brand record that products can belong to.",
  tags: TAGS,
  summary: "Create a brand",
  request: { body: jsonBody(createBrandSchema) },
  responses: { 201: jsonResponse("The new brand", brandEnvelope), ...errorResponses, 409: conflictResponse },
});

app.openapi(createRouteDef, async (c) => {
  const db = c.get("db");
  const { id } = await createBrand(db, c.req.valid("json"));
  return created(c, { brand: await readBrand(db, id) });
});

// Batch create (stable app API, resources-batch.ts): many brands per call,
// each item the create body plus its `key`, replayed per item (its id derives from the key).
// Bound: store limit `batchCreates.brands` (small capacity 19, standard capacity 50). A call costs 2
// D1 calls and each brand 2: nineteen brands are 40 D1 calls, 46 of small capacity's 50
// with the platform's own (resources-batch.d1.test.ts).
const batchCreateBody = batchRequestSchema(
  createBrandSchema.safeExtend({ key: batchItemKeySchema }),
  LIMITS.batchCreates.brands.ceiling,
);

const batchCreateRoute = createRoute({
  method: "post",
  path: "/batch",
  operationId: "dashboard.brands.batch_create",
  permission: PERMISSIONS.CATEGORIES_CREATE,
  // Many creates per call for importers: per-item keys, bounded by capacity (resources-batch.ts).
  agent: { idempotency: "supported", batch: "forbidden" },
  when: "Use when an importer or app adds many brands at once (up to the store's bound per call); each item has its own key, so a retry never duplicates.",
  tags: TAGS,
  summary: "Create many brands in one call",
  description: "Creates up to the store's bound of brands (50 at standard capacity, fewer at small capacity), each the body of `brands.create` plus a `key` of yours. Items run in order and one refusal never stops the others: each result is `created`, `replayed` (that key already created its brand earlier; nothing is created again) or `failed` with the refusal's code. Each result carries the brand as `brands.get` reads it. Send an Idempotency-Key too: a repeat of the whole request returns the first response.",
  request: { headers: idempotencyKeyHeaderSchema, body: jsonBody(batchCreateBody) },
  responses: {
    200: jsonResponse("One result per item, in request order", successEnvelope(batchResultSchema("brand", BrandResource))),
    ...errorResponses,
    409: conflictResponse,
  },
});

app.openapi(batchCreateRoute, async (c) => {
  const db = c.get("db");
  const { items } = c.req.valid("json");
  const { data } = await runBatchCreate(c, {
    operationId: "dashboard.brands.batch_create",
    noun: "brand",
    plural: "brands",
    items,
    bound: storeLimits().batchCreates.brands,
    idPrefix: "brd_",
    create: ({ key: _key, ...body }, id) => createBrand(db, body, { id }),
    existing: async (ids) => new Set((await db.select({ id: brandsTable.id }).from(brandsTable).where(inArray(brandsTable.id, [...ids]))).map((row) => row.id)),
    readRefs: async (ids) => new Map((await getBrandsByIds(db, ids)).flatMap((brand) => (brand.deletedAt ? [] : [[brand.id, brand] as const]))),
  });
  return ok(c, data as BatchCreateData<"brand", BrandResourceData>);
});

const updateRoute = createRoute({
  method: "put",
  path: "/{id}",
  operationId: "dashboard.brands.update",
  permission: PERMISSIONS.CATEGORIES_EDIT,
  agent: { revision: "required" },
  when: "Use when editing a brand's name, description, logo or SEO fields.",
  tags: TAGS,
  summary: "Update a brand",
  request: { params: idParams, body: jsonBody(updateBrandSchema) },
  responses: { 200: jsonResponse("The brand as updated", brandEnvelope), ...errorResponses, 409: conflictResponse },
});

app.openapi(updateRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  await updateBrand(db, id, c.req.valid("json"));
  return ok(c, { brand: await readBrand(db, id) });
});

const statusRoute = createRoute({
  method: "patch",
  path: "/{id}/status",
  operationId: "dashboard.brands.set_status",
  permission: PERMISSIONS.CATEGORIES_EDIT,
  agent: { revision: "required" },
  when: "Use when publishing or unpublishing a brand on the storefront.",
  tags: TAGS,
  summary: "Publish or unpublish a brand",
  request: { params: idParams, body: jsonBody(updateBrandStatusSchema) },
  responses: { 200: jsonResponse("The brand with its new status", brandEnvelope), ...errorResponses, 409: conflictResponse },
});

app.openapi(statusRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  await updateBrandStatus(db, id, c.req.valid("json"));
  return ok(c, { brand: await readBrand(db, id) });
});

// Trash and restore answer the brands they moved, as `brands.get` reads them.
function claimsRoute(
  path: string,
  operationId: string,
  summary: string,
  policy: OperationPolicy,
  run: typeof trashBrands,
) {
  const route = createRoute({
    method: "post",
    path,
    operationId,
    ...policy,
    tags: TAGS,
    summary,
    request: { body: jsonBody(claimsBodySchema) },
    responses: {
      200: jsonResponse("The brands, in request order", successEnvelope(z.object({ brands: z.array(BrandResource).max(BRAND_BATCH_LIMIT) }))),
      ...errorResponses,
      409: conflictResponse,
    },
  });
  app.openapi(route, async (c) => {
    const db = c.get("db");
    const { brands } = c.req.valid("json");
    await run(db, brands);
    return ok(c, { brands: await getBrandsByIds(db, brands.map((claim) => claim.id)) });
  });
}

claimsRoute("/trash", "dashboard.brands.trash", "Move brands to trash", {
  permission: PERMISSIONS.CATEGORIES_DELETE,
  agent: { risk: "destructive", revision: "required" },
  when: "Use when moving brands to trash.",
}, trashBrands);
claimsRoute("/restore", "dashboard.brands.restore", "Restore brands from trash", {
  permission: PERMISSIONS.CATEGORIES_RESTORE,
  agent: { revision: "required" },
  when: "Use when bringing trashed brands back.",
}, restoreBrands);

// Permanent delete answers how many brands it removed (they no longer exist).
function deleteRoute(
  path: string,
  operationId: string,
  summary: string,
  policy: OperationPolicy,
  run: typeof permanentlyDeleteBrands,
) {
  const route = createRoute({
    method: "post",
    path,
    operationId,
    ...policy,
    tags: TAGS,
    summary,
    request: { body: jsonBody(claimsBodySchema) },
    responses: {
      200: jsonResponse(summary, successEnvelope(z.object({ count: z.number().int().min(1) }))),
      ...errorResponses,
      409: conflictResponse,
    },
  });
  app.openapi(route, async (c) => {
    const { brands } = c.req.valid("json");
    await run(c.get("db"), brands);

    return ok(c, { count: brands.length });
  });
}

deleteRoute("/delete-permanently", "dashboard.brands.delete_permanently", "Permanently delete brands in trash", {
  permission: PERMISSIONS.CATEGORIES_PERMANENT_DELETE,
  agent: { risk: "destructive", revision: "required" },
  when: "Use when trashed brands must be deleted for good.",
}, permanentlyDeleteBrands);

export { app as adminBrandRoutes };
