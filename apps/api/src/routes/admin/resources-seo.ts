// Search engine settings in the stable app API (operation-registry/README.md),
// mounted at /admin/resources: what an SEO app reads and changes, all under
// write_seo (`settings.seo.edit`), so it needs no product, content or menu
// scope.
//
//   - `seo_settings.*`: the store's SEO settings document (homepage title and
//     description, social image, product feed and return policy markup), the
//     dashboard's own (core `settings`), under its revision.
//   - `url_redirects.*`: old store addresses that lead to new ones (core
//     `products/url-redirects.ts`), one at a time under each redirect's
//     revision, or `batch_create` for an import of up to 500 per call
//     (atomic: a refused item names itself and nothing is written).
//   - `seo_fields.*`: each product's, category's, collection's, brand's and
//     page's own search engine fields (meta title and description, canonical
//     path, noindex, sitemap), apart from the resource's representation so
//     a field has one owner; a write goes through the resource's own core
//     write under its revision (the `revision` its own resource exposes).
//
// Reads of the settings document also answer read_settings.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { and, gte, inArray, isNull, type SQL, type SQLWrapper } from "drizzle-orm";
import { adminRouter } from "./admin-router";
import type { Database } from "@scalius/database/client";
import { brands, categories, collections, pages, products, urlRedirects } from "@scalius/database/schema";
import { readSettingsForEdit, saveSeoSettings, seoDocument } from "@scalius/core/modules/settings";
import {
  URL_REDIRECT_IMPORT_MAX,
  URL_REDIRECT_PATH_MAX,
  createUrlRedirect,
  deleteUrlRedirect,
  getUrlRedirect,
  getUrlRedirectsByIds,
  importUrlRedirects,
  redirectSearchCondition,
  updateUrlRedirect,
} from "@scalius/core/modules/products";
import { updateProductResourceSections } from "@scalius/core/modules/product-admin";
import { updateCategorySeo } from "@scalius/core/modules/categories";
import { updateBrandSeo } from "@scalius/core/modules/brands";
import { updateCollection, updateCollectionSchema } from "@scalius/core/modules/collections";
import { updatePage, updatePageSchema } from "@scalius/core/modules/pages";
import { keysetCondition, keysetOrderBy } from "@scalius/core/utils/keyset";
import { AppError, NotFoundError, ValidationError } from "../../utils/api-error";
import { created, ok } from "../../utils/api-response";
import { conflictResponse, errorResponses, jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import { isoTimestampSchema } from "../../schemas/timestamps";
import { nextCursorSchema } from "../../utils/bounded-page";
import { epochSeconds, keysetRowsPage, resourcePage, resourcePageQuery, updatedOrder, updatedSeconds } from "../../utils/resource-page";
import type { ListCursorShape } from "@scalius/shared/pagination";
import { projectSeoSettings, saveSeoSchema, seoSettingsSchema } from "../../schemas/seo-settings";
import { idempotencyKeyHeaderSchema } from "./idempotency";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

app.use("*", async (c, next) => {
  await next();
  c.header("Cache-Control", "private, no-store");
});

const readResponses = { 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404], 429: errorResponses[429], 500: errorResponses[500] };
const writeResponses = { ...errorResponses, 409: conflictResponse };

// ── seo_settings.* ───────────────────────────────────────────────────────────

const SeoSettingsResource = seoSettingsSchema.openapi("SeoSettingsResource");
const seoSettingsEnvelope = successEnvelope(z.object({ seoSettings: SeoSettingsResource }));

async function readSeoSettings(db: Database) {
  const { value, revision } = await readSettingsForEdit(db, seoDocument);
  return { ...projectSeoSettings(value), revision };
}

app.openapi(createRoute({
  operationId: "dashboard.resources.seo_settings.get",
  // The stable app API's SEO settings (resources-seo.ts): read with the store
  // settings (read_settings) or the SEO permission (write_seo).
  permission: { anyOf: [PERMISSIONS.SETTINGS_GENERAL_VIEW, PERMISSIONS.SETTINGS_SEO_EDIT] },
  // SEO (routes/admin/resources-seo.ts, write_seo): the settings document,
  // URL redirects and each resource's search engine fields.
  when: "Use when an app reads the store's SEO settings: homepage title and description, social image, feed and return policy markup.",
  method: "get",
  path: "/seo-settings",
  tags: ["App API - SEO"],
  summary: "Get the store's SEO settings",
  description: "The homepage title and meta description, the social sharing image, the product feed options and the return policy markup search engines read, with the revision to change them at.",
  responses: { 200: jsonResponse("The SEO settings", seoSettingsEnvelope), ...readResponses },
}), async (c) => ok(c, { seoSettings: await readSeoSettings(c.get("db")) }));

app.openapi(createRoute({
  operationId: "dashboard.resources.seo_settings.update",
  permission: PERMISSIONS.SETTINGS_SEO_EDIT,
  // returnFees labels the return policy in feeds; it charges nothing (money-impact.test.ts).
  agent: { revision: "required", batch: "forbidden" },
  when: "Use when an app changes the store's homepage title, meta description, social image or feed options.",
  method: "patch",
  path: "/seo-settings",
  tags: ["App API - SEO"],
  summary: "Change the store's SEO settings under the revision you read",
  description: "Patch semantics: fields left out (and feed or return policy fields left out) keep their value. The social image is a ready image from Files (`media.import_url`), or empty for none; the return policy's page is one of the store's. A settings change since your read is refused with 409.",
  request: { headers: idempotencyKeyHeaderSchema, body: jsonBody(saveSeoSchema.strict()) },
  responses: { 200: jsonResponse("The SEO settings", seoSettingsEnvelope), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  const { expectedRevision, ...data } = c.req.valid("json");
  await saveSeoSettings(db, data, { expectedRevision });
  return ok(c, { seoSettings: await readSeoSettings(db) });
});

// ── url_redirects.* ──────────────────────────────────────────────────────────

const PATH_INPUT_MAX = 2048;
const redirectPathInput = z.string().trim().min(1).max(PATH_INPUT_MAX);

const UrlRedirectResource = z.object({
  id: z.string(),
  fromPath: z.string().openapi({ description: "The old address, a path on the store (`/products/old-name`)." }),
  toPath: z.string().openapi({ description: "Where it leads, a path on the store. Never itself an old address: a chain is collapsed when written, so a lookup is one hop." }),
  revision: z.number().int().min(1).openapi({ description: "Send it as `expectedRevision` to change or delete the redirect; it advances with every change, a re-point by another redirect's write included." }),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
}).openapi("UrlRedirectResource");

const urlRedirectEnvelope = successEnvelope(z.object({ urlRedirect: UrlRedirectResource }));
const redirectParams = z.object({ id: z.string().min(1).max(64) });

app.openapi(createRoute({
  operationId: "dashboard.resources.url_redirects.list",
  // The stable app API's URL redirects (resources-seo.ts): the SEO settings
  // permission only (write_seo), so write_navigation never gains them.
  permission: PERMISSIONS.SETTINGS_SEO_EDIT,
  when: "Use when an app lists or searches the old store addresses that redirect elsewhere.",
  method: "get",
  path: "/url-redirects",
  tags: ["App API - SEO"],
  summary: "List URL redirects, least recently updated first",
  description: "Every redirect in (updatedAt, id) order. Start a sync with updatedSince and follow nextCursor; `search` keeps those whose old or new path contains it.",
  request: {
    query: z.object({
      ...resourcePageQuery,
      search: z.string().trim().min(1).max(URL_REDIRECT_PATH_MAX).optional(),
    }),
  },
  responses: {
    200: jsonResponse("A page of redirects", successEnvelope(z.object({ urlRedirects: z.array(UrlRedirectResource), nextCursor: nextCursorSchema }))),
    ...readResponses,
  },
}), async (c) => {
  const db = c.get("db");
  const query = c.req.valid("query");
  const where: SQL[] = [];
  if (query.search) where.push(redirectSearchCondition(query.search));
  if (query.updatedSince) where.push(gte(urlRedirects.updatedAt, new Date(epochSeconds(query.updatedSince) * 1000)));
  const order = updatedOrder(urlRedirects.updatedAt, urlRedirects.id);
  const page = await resourcePage({
    order,
    cursor: query.cursor,
    limit: query.limit,
    where,
    ids: (condition, limit) => db.select({ id: urlRedirects.id }).from(urlRedirects).where(condition).orderBy(...keysetOrderBy(order)).limit(limit).all(),
    load: async (ids) => {
      const byId = new Map((await getUrlRedirectsByIds(db, ids)).map((redirect) => [redirect.id, redirect]));
      return ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
    },
  });
  return ok(c, { urlRedirects: page.items, nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.url_redirects.get",
  permission: PERMISSIONS.SETTINGS_SEO_EDIT,
  when: "Use when an app reads one URL redirect with the revision to change it at.",
  method: "get",
  path: "/url-redirects/{id}",
  tags: ["App API - SEO"],
  summary: "Get a URL redirect",
  request: { params: redirectParams },
  responses: { 200: jsonResponse("The redirect", urlRedirectEnvelope), ...readResponses },
}), async (c) => ok(c, { urlRedirect: await getUrlRedirect(c.get("db"), c.req.valid("param").id) }));

app.openapi(createRoute({
  operationId: "dashboard.resources.url_redirects.create",
  permission: PERMISSIONS.SETTINGS_SEO_EDIT,
  // A natural key (the old address): a repeat is refused (409), never a second redirect.
  agent: { batch: "forbidden" },
  when: "Use when an app makes one old store address lead to a new one.",
  method: "post",
  path: "/url-redirects",
  tags: ["App API - SEO"],
  summary: "Add a URL redirect",
  description: "Makes an old store address lead to another (a path, or the store's full URL whose path is taken). A target that itself redirects is followed (one hop), and redirects that led to the old address now lead to the new one. An old address that already redirects is refused with 409 (details.id names that redirect: change it with `url_redirects.update`).",
  request: { headers: idempotencyKeyHeaderSchema, body: jsonBody(z.object({ fromPath: redirectPathInput, toPath: redirectPathInput }).strict()) },
  responses: { 201: jsonResponse("The redirect", urlRedirectEnvelope), ...writeResponses },
}), async (c) => created(c, { urlRedirect: await createUrlRedirect(c.get("db"), c.req.valid("json"), { replaceExisting: false }) }));

app.openapi(createRoute({
  operationId: "dashboard.resources.url_redirects.update",
  permission: PERMISSIONS.SETTINGS_SEO_EDIT,
  agent: { revision: "required", batch: "forbidden" },
  when: "Use when an app re-points a URL redirect or changes its old address.",
  method: "patch",
  path: "/url-redirects/{id}",
  tags: ["App API - SEO"],
  summary: "Change a URL redirect under the revision you read",
  description: "Changes its old address and/or where it leads. The target is followed one hop; a new old address that another redirect leads from is refused with 409, and the redirects that led to it follow it.",
  request: {
    params: redirectParams,
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
      expectedRevision: z.number().int().min(1).openapi({ description: "The redirect's `revision` you read; a redirect changed since is refused with 409 and nothing is saved." }),
      fromPath: redirectPathInput.optional(),
      toPath: redirectPathInput.optional(),
    }).strict().refine((value) => value.fromPath !== undefined || value.toPath !== undefined, "Send fromPath, toPath or both.")),
  },
  responses: { 200: jsonResponse("The redirect", urlRedirectEnvelope), ...writeResponses },
}), async (c) => {
  const { expectedRevision, ...input } = c.req.valid("json");
  return ok(c, { urlRedirect: await updateUrlRedirect(c.get("db"), c.req.valid("param").id, input, { expectedRevision }) });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.url_redirects.delete",
  permission: PERMISSIONS.SETTINGS_SEO_EDIT,
  agent: { risk: "destructive", revision: "required", batch: "forbidden" },
  when: "Use when an app stops an old store address from redirecting.",
  method: "delete",
  path: "/url-redirects/{id}",
  tags: ["App API - SEO"],
  summary: "Delete a URL redirect",
  description: "The old address answers not found again (unless a page takes it). A redirect changed since your read is refused with 409.",
  request: {
    params: redirectParams,
    headers: idempotencyKeyHeaderSchema,
    query: z.object({ expectedRevision: z.coerce.number().int().min(1).openapi({ description: "The redirect's `revision` you read." }) }),
  },
  responses: { 200: jsonResponse("Deleted", successEnvelope(z.object({ id: z.string(), deleted: z.literal(true) }))), ...writeResponses },
}), async (c) => {
  const { id } = c.req.valid("param");
  await deleteUrlRedirect(c.get("db"), id, { expectedRevision: c.req.valid("query").expectedRevision });
  return ok(c, { id, deleted: true as const });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.url_redirects.batch_create",
  permission: PERMISSIONS.SETTINGS_SEO_EDIT,
  // Up to 500 redirects per call, atomic; a repeat leaves them `unchanged`.
  agent: { batch: "forbidden" },
  when: "Use when an app imports many URL redirects at once, such as after moving from another platform.",
  method: "post",
  path: "/url-redirects/batch",
  tags: ["App API - SEO"],
  summary: "Import many URL redirects in one call",
  description: `Adds up to ${URL_REDIRECT_IMPORT_MAX} redirects in one atomic write (an import from another platform), each as \`url_redirects.create\` would in list order. An old address that already leads to the same place is \`unchanged\`, so a repeated import writes nothing; one that leads elsewhere is re-pointed (\`updated\`) only with \`replaceExisting\`. A malformed item (400, details.issues names the first 20) or a loop or an existing redirect it may not replace (409, its message names the first 20 as \`redirects.<index>\`) refuses the whole call; nothing is written. Results come in request order; read a redirect with \`url_redirects.get\`.`,
  request: {
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
      redirects: z.array(z.object({ fromPath: redirectPathInput, toPath: redirectPathInput }).strict()).min(1).max(URL_REDIRECT_IMPORT_MAX),
      replaceExisting: z.boolean().default(false).openapi({ description: "Re-point an old address that already redirects elsewhere; otherwise it refuses the call (409)." }),
    }).strict()),
  },
  responses: {
    200: jsonResponse("One result per redirect, in request order", successEnvelope(z.object({
      items: z.array(z.object({
        outcome: z.enum(["created", "updated", "unchanged"]),
        id: z.string(),
        revision: z.number().int().min(1),
      })).max(URL_REDIRECT_IMPORT_MAX),
    }))),
    ...writeResponses,
  },
}), async (c) => {
  const body = c.req.valid("json");
  return ok(c, { items: await importUrlRedirects(c.get("db"), body.redirects, { replaceExisting: body.replaceExisting }) });
});

// ── seo_fields.* ─────────────────────────────────────────────────────────────

const SEO_RESOURCE_TYPES = ["product", "category", "collection", "brand", "page"] as const;
type SeoResourceType = (typeof SEO_RESOURCE_TYPES)[number];

/** Each type's columns: its handle, the revision its own resource exposes, and its search engine fields. */
const SEO_TABLES = {
  product: { table: products, handle: products.slug, revision: products.aggregateRevision, deletedAt: products.deletedAt },
  category: { table: categories, handle: categories.slug, revision: categories.revision, deletedAt: categories.deletedAt },
  collection: { table: collections, handle: collections.slug, revision: collections.version, deletedAt: collections.deletedAt },
  brand: { table: brands, handle: brands.slug, revision: brands.revision, deletedAt: brands.deletedAt },
  page: { table: pages, handle: pages.slug, revision: pages.revision, deletedAt: pages.deletedAt },
} as const;

/** The editor's bounds of each type's meta title and description. */
const META_LIMITS: Record<SeoResourceType, { title: number; description: number }> = {
  product: { title: 200, description: 500 },
  category: { title: 70, description: 200 },
  collection: { title: 70, description: 200 },
  brand: { title: 70, description: 200 },
  page: { title: 1_000, description: 2_000 },
};

const seoResourceTypeSchema = z.enum(SEO_RESOURCE_TYPES).openapi({ description: "`product`, `category`, `collection`, `brand` or `page` (pages and articles). The list may grow." });

const SeoFieldsResource = z.object({
  resourceType: seoResourceTypeSchema,
  resourceId: z.string(),
  handle: z.string().nullable().openapi({ description: "The resource's web address handle (`/products/<handle>`)." }),
  metaTitle: z.string().nullable().openapi({ description: "The title search engines show; null uses the resource's name." }),
  metaDescription: z.string().nullable().openapi({ description: "The description search engines show; null derives one." }),
  canonicalPath: z.string().nullable().openapi({ description: "The canonical address override; null is the resource's own address." }),
  noIndex: z.boolean().openapi({ description: "Asks search engines not to index the page." }),
  excludeFromSitemap: z.boolean().openapi({ description: "Leaves the page out of the sitemap." }),
  revision: z.number().int().min(1).openapi({ description: "The resource's own revision (the one its resource exposes): send it as `expectedRevision` to change these fields." }),
  updatedAt: isoTimestampSchema,
}).openapi("SeoFieldsResource");

type SeoFieldsData = z.infer<typeof SeoFieldsResource>;

/** The (updatedAt, id) cursor of every resource list (utils/resource-page.ts). */
const UPDATED_CURSOR: ListCursorShape = { sort: "updatedAt", direction: "asc", kinds: ["number"] };

async function readSeoFields(db: Database, type: SeoResourceType, ids: readonly string[]): Promise<SeoFieldsData[]> {
  if (ids.length === 0) return [];
  const spec = SEO_TABLES[type];
  const table = spec.table as unknown as typeof categories;
  const rows = await db.select({
    id: table.id,
    handle: spec.handle as SQLWrapper as typeof categories.slug,
    metaTitle: table.metaTitle,
    metaDescription: table.metaDescription,
    canonicalPath: table.canonicalPath,
    noIndex: table.noIndex,
    excludeFromSitemap: table.excludeFromSitemap,
    revision: spec.revision as SQLWrapper as typeof categories.revision,
    updatedAt: table.updatedAt,
  }).from(table).where(and(inArray(table.id, [...ids]), isNull(spec.deletedAt as SQLWrapper as typeof categories.deletedAt)));
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [{
      resourceType: type,
      resourceId: row.id,
      handle: row.handle ?? null,
      metaTitle: row.metaTitle ?? null,
      metaDescription: row.metaDescription ?? null,
      canonicalPath: row.canonicalPath ?? null,
      noIndex: Boolean(row.noIndex),
      excludeFromSitemap: Boolean(row.excludeFromSitemap),
      revision: row.revision,
      updatedAt: row.updatedAt.toISOString(),
    }] : [];
  });
}

app.openapi(createRoute({
  operationId: "dashboard.resources.seo_fields.list",
  // Each product's, category's, collection's, brand's and page's search engine
  // fields on their own (resources-seo.ts, write_seo): the SEO permission,
  // without the resources' own.
  permission: PERMISSIONS.SETTINGS_SEO_EDIT,
  when: "Use when an app reads products', categories' or pages' meta titles, descriptions, canonical paths and noindex flags.",
  method: "get",
  path: "/seo-fields",
  tags: ["App API - SEO"],
  summary: "List one kind of resource's search engine fields",
  description: "Each live resource of `resourceType` with its meta title and description, canonical path, noindex and sitemap flags, in (updatedAt, id) order. `ids` reads those resources only (a trashed or unknown id is left out). Start a sync with updatedSince and follow nextCursor.",
  request: {
    query: z.object({
      resourceType: seoResourceTypeSchema,
      ids: z.string().max(4_000).optional().openapi({ description: "Comma-separated resource ids, at most 50." }),
      ...resourcePageQuery,
    }),
  },
  responses: {
    200: jsonResponse("A page of search engine fields", successEnvelope(z.object({ seoFields: z.array(SeoFieldsResource), nextCursor: nextCursorSchema }))),
    ...readResponses,
  },
}), async (c) => {
  const db = c.get("db");
  const query = c.req.valid("query");
  const spec = SEO_TABLES[query.resourceType];
  const table = spec.table as unknown as typeof categories;
  const deletedAt = spec.deletedAt as SQLWrapper as typeof categories.deletedAt;
  const where: SQL[] = [isNull(deletedAt)];
  if (query.ids !== undefined) {
    const ids = [...new Set(query.ids.split(",").map((id) => id.trim()).filter(Boolean))];
    if (ids.length === 0 || ids.length > 50) throw new ValidationError("Name 1 to 50 ids.", { field: "ids" });
    where.push(inArray(table.id, ids));
  }
  if (query.updatedSince) where.push(gte(table.updatedAt, new Date(epochSeconds(query.updatedSince) * 1000)));
  const order = updatedOrder(table.updatedAt, table.id);
  const page = await keysetRowsPage({
    shape: UPDATED_CURSOR,
    after: (cursor) => keysetCondition(order, cursor),
    cursor: query.cursor,
    limit: query.limit,
    where,
    rows: (condition, limit) => db.select({ id: table.id }).from(table).where(condition).orderBy(...keysetOrderBy(order)).limit(limit).all(),
    load: (rows) => readSeoFields(db, query.resourceType, rows.map((row) => row.id)),
    position: (item) => ({ values: [updatedSeconds(item.updatedAt)], id: item.resourceId }),
  });
  return ok(c, { seoFields: page.items, nextCursor: page.nextCursor });
});

const seoFieldsBody = z.object({
  expectedRevision: z.number().int().min(1).openapi({ description: "The resource's `revision` you read (`seo_fields.list`, or its own resource's); a resource changed since is refused with 409 and nothing is saved." }),
  metaTitle: z.string().max(1_000).nullable().optional().openapi({ description: "Null or empty clears it. Products allow 200 characters, categories, collections and brands 70." }),
  metaDescription: z.string().max(2_000).nullable().optional().openapi({ description: "Null or empty clears it. Products allow 500 characters, categories, collections and brands 200." }),
  canonicalPath: z.string().max(2_048).nullable().optional().openapi({ description: "Null or empty is the resource's own address. A product, category or brand takes only its own route; a collection its own id route; a page or article another page or article route." }),
  noIndex: z.boolean().optional(),
  excludeFromSitemap: z.boolean().optional(),
}).strict().refine((value) => Object.keys(value).length > 1, "Send at least one field to change.");

type SeoPatch = Omit<z.infer<typeof seoFieldsBody>, "expectedRevision">;

/** Writes the fields through the resource's own core write; the type's editor bounds first. */
async function writeSeoFields(db: Database, type: SeoResourceType, id: string, expectedRevision: number, patch: SeoPatch): Promise<void> {
  const limits = META_LIMITS[type];
  if ((patch.metaTitle?.length ?? 0) > limits.title) throw new ValidationError(`A ${type}'s meta title has at most ${limits.title} characters.`, { field: "metaTitle" });
  if ((patch.metaDescription?.length ?? 0) > limits.description) throw new ValidationError(`A ${type}'s meta description has at most ${limits.description} characters.`, { field: "metaDescription" });
  const issuesError = (error: z.ZodError) => new ValidationError(error.issues[0]?.message ?? "Check the fields.", {
    issues: error.issues.map((issue) => ({ path: issue.path.filter((key) => typeof key !== "symbol"), message: issue.message })),
  });
  switch (type) {
    case "product": {
      const result = await updateProductResourceSections(db, id, expectedRevision, {
        base: {
          ...(patch.metaTitle !== undefined ? { metaTitle: patch.metaTitle?.trim() || null } : {}),
          ...(patch.metaDescription !== undefined ? { metaDescription: patch.metaDescription?.trim() || null } : {}),
          // The editor's form: blank is the product's own address; any other must be it (the section write checks).
          ...(patch.canonicalPath !== undefined ? { canonicalPath: patch.canonicalPath?.trim() || null } : {}),
          ...(patch.noIndex !== undefined ? { noIndex: patch.noIndex } : {}),
          ...(patch.excludeFromSitemap !== undefined ? { excludeFromSitemap: patch.excludeFromSitemap } : {}),
        },
      });
      if (!result) throw new NotFoundError("Product not found");
      return;
    }
    case "category":
      await updateCategorySeo(db, id, patch, expectedRevision);
      return;
    case "brand":
      await updateBrandSeo(db, id, patch, expectedRevision);
      return;
    case "collection": {
      const parsed = updateCollectionSchema.safeParse({ expectedVersion: expectedRevision, ...patch });
      if (!parsed.success) throw issuesError(parsed.error);
      await updateCollection(db, id, parsed.data);
      return;
    }
    case "page": {
      const parsed = updatePageSchema.safeParse({ expectedRevision, ...patch });
      if (!parsed.success) throw issuesError(parsed.error);
      await updatePage(db, id, parsed.data);
      return;
    }
  }
}

app.openapi(createRoute({
  operationId: "dashboard.resources.seo_fields.update",
  permission: PERMISSIONS.SETTINGS_SEO_EDIT,
  agent: { revision: "required", batch: "forbidden" },
  when: "Use when an app changes one product's, category's or page's meta title, meta description, canonical path or noindex.",
  method: "patch",
  path: "/seo-fields/{resourceType}/{resourceId}",
  tags: ["App API - SEO"],
  summary: "Change one resource's search engine fields under its revision",
  description: "Patch semantics: fields left out keep their value. Changes only the meta title and description, canonical path, noindex and sitemap flags, through the resource's own write: its revision advances once (as its own resource shows it) and a stale one is refused with 409.",
  request: {
    params: z.object({ resourceType: seoResourceTypeSchema, resourceId: z.string().min(1).max(180) }),
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(seoFieldsBody),
  },
  responses: { 200: jsonResponse("The search engine fields", successEnvelope(z.object({ seoFields: SeoFieldsResource }))), ...writeResponses },
}), async (c) => {
  const db = c.get("db");
  const { resourceType, resourceId } = c.req.valid("param");
  const { expectedRevision, ...patch } = c.req.valid("json");
  await writeSeoFields(db, resourceType, resourceId, expectedRevision, patch);
  const [fields] = await readSeoFields(db, resourceType, [resourceId]);
  if (!fields) throw new AppError(404, "not_found", "Not found");
  return ok(c, { seoFields: fields });
});

export { app as adminResourceSeoRoutes };
