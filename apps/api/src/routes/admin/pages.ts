// src/server/routes/admin/pages.ts
// Admin OpenAPI routes for CMS pages.

import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import {
  listPages,
  getPageById,
  createPage,
  updatePage,
  deletePage,
  bulkDeletePages,
  bulkPublishPages,
  bulkUnpublishPages,
  restorePages,
  listMatchingPageClaims,
} from "@scalius/core/modules/pages";
import { readMatchingCursor } from "@scalius/core/utils/bulk-matching";
import { matchingResultSchema, matchingSchema, requireOneSelection, type MatchingResult } from "../../schemas/bulk-matching";
import type { Database } from "@scalius/database/client";
import {
  createPageSchema,
  updatePageSchema,
  pageRevisionClaimSchema,
  pageRevisionClaimsSchema,
} from "@scalius/core/modules/pages/browser";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { dashboardReservedSegment } from "@scalius/shared/platform-config";
import { NotFoundError } from "../../utils/api-error";
import {
  conflictResponse,
  errorResponses,
  jsonBody,
  jsonResponse,
  messageResponse,
  noContentResponse,
  paginatedEnvelope,
  successEnvelope,
} from "../../schemas/responses";
import { pageSchema } from "../../schemas/entities";
import { PageResource } from "../../schemas/catalog-resources";

import { ok, created, noContent } from "../../utils/api-response";
const app = adminRouter();

const pageEnvelope = successEnvelope(z.object({ page: PageResource }));

/** The page as it is now (not in the trash). */
async function readPage(db: Database, id: string) {
  const page = await getPageById(db, id);
  if (!page) throw new NotFoundError("Page not found");
  return page;
}
const pageRevisionBodySchema = pageRevisionClaimSchema.omit({ id: true });

/**
 * The pages and blog posts list's filter for "all matching" bulk actions.
 * The tab (Trash or not) is the action's own.
 */
const pageMatchingSchema = matchingSchema(z.object({
  search: z.string().trim().max(120).optional(),
  status: z.enum(["draft", "scheduled", "published"]).optional(),
  contentType: z.enum(["page", "article"]).default("page"),
}).strict());
type PageMatching = z.infer<typeof pageMatchingSchema>;

/** A bulk body names its pages one way: the claims, or every page the filter matches. */
const pageSelectionSchema = z.object({
  pages: pageRevisionClaimsSchema.shape.pages.optional(),
  matching: pageMatchingSchema.optional(),
});
const pageBulkResult = jsonResponse("Pages changed; with `matching`, where the next slice starts", successEnvelope(z.object({ matching: matchingResultSchema.optional() })));

/** Runs one bulk page write on the listed claims, or on one slice of the matching pages. */
async function runPageBulk(
  db: Database,
  body: { pages?: Array<{ id: string; expectedRevision: number }>; matching?: PageMatching },
  trashed: boolean,
  write: (claims: Array<{ id: string; expectedRevision: number }>) => Promise<void>,
): Promise<{ matching?: MatchingResult }> {
  requireOneSelection(body.pages, body.matching);
  if (!body.matching) {
    await write(body.pages!);
    return {};
  }
  const { filter, cursor } = body.matching;
  const slice = await listMatchingPageClaims(db, {
    search: filter.search || undefined,
    status: trashed ? undefined : filter.status,
    contentType: filter.contentType,
    showTrashed: trashed,
  }, readMatchingCursor(cursor));
  if (slice.claims.length > 0) await write(slice.claims);
  return { matching: { processed: slice.claims.length, skipped: 0, next: slice.next } };
}

// ── List Pages ──

const listRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["Admin - Pages"],
  summary: "List all pages",
  operationId: "dashboard.content.list",
  // =============================================
  // Pages API
  // =============================================
  permission: PERMISSIONS.PAGES_VIEW,
  // Page-numbered (dashboard-shaped): beta until a cursor list joins the stable API.
  when: "Use when listing or searching content pages and articles, published or draft.",
  request: {
    query: z.object({
      page: z.coerce
        .number()
        .default(1)
        .openapi({ description: "Page number" }),
      limit: z.coerce
        .number()
        .max(100)
        .default(10)
        .openapi({ description: "Items per page" }),
      search: z
        .string()
        .optional()
        .default("")
        .openapi({ description: "Search term" }),
      trashed: z
        .string()
        .optional()
        .openapi({ description: "Show trashed items" }),
      status: z
        .enum(["draft", "scheduled", "published"])
        .optional()
        .openapi({ description: "Lifecycle status" }),
      contentType: z
        .enum(["page", "article"])
        .optional()
        .default("page")
        .openapi({ description: "Content type" }),
      sort: z
        .enum(["title", "createdAt", "updatedAt"])
        .optional()
        .default("updatedAt")
        .openapi({ description: "Sort field" }),
      order: z
        .enum(["asc", "desc"])
        .optional()
        .default("desc")
        .openapi({ description: "Sort order" }),
    }),
  },
  responses: { 200: jsonResponse("Page list with pagination", paginatedEnvelope("pages", pageSchema)), ...errorResponses },
});

app.openapi(listRoute, async (c) => {
  const db = c.get("db");
  const q = c.req.valid("query");
  const result = await listPages(db, {
    page: q.page,
    limit: q.limit,
    search: q.search || "",
    showTrashed: q.trashed === "true",
    status: q.status,
    contentType: q.contentType,
    sort: q.sort,
    order: q.order,
  });
  return ok(c, result);
});

// ── Create Page ──

const createPageRoute = createRoute({
  method: "post",
  path: "/",
  tags: ["Admin - Pages"],
  summary: "Create a page",
  operationId: "dashboard.content.create",
  permission: PERMISSIONS.PAGES_CREATE,
  when: "Use when writing a new content page or article, such as About Us, FAQ, size guide or a blog post (publish it with publishedAt).",
  request: { body: jsonBody(createPageSchema) },
  responses: { 201: jsonResponse("The new page", pageEnvelope), ...errorResponses, 409: conflictResponse },
});

/** The dashboard's first path segment is never a valid CMS page slug on a shared host. */
function reservedDashboardSlugs(env: Env): ReadonlySet<string> {
  const platform = env.PLATFORM_CONFIG;
  const segment = dashboardReservedSegment(platform?.dashboardUrl, platform?.storefrontUrl);
  return new Set(segment ? [segment] : []);
}

app.openapi(createPageRoute, async (c) => {
  const db = c.get("db");
  const { id } = await createPage(db, c.req.valid("json"), {
    canPublish: c.get("adminPermissions").has(PERMISSIONS.PAGES_PUBLISH),
    reservedSlugs: reservedDashboardSlugs(c.env),
  });
  return created(c, { page: await readPage(db, id) });
});

// ── Bulk Delete Pages ──

const bulkDeleteRoute = createRoute({
  method: "post",
  path: "/bulk-delete",
  tags: ["Admin - Pages"],
  summary: "Bulk delete pages",
  operationId: "dashboard.content.bulk_delete",
  permission: PERMISSIONS.PAGES_DELETE,
  optionPermissions: { permanent: PERMISSIONS.PAGES_DELETE },
  agent: { risk: "destructive", revision: "required", limits: { response: 16_384 } },
  when: "Use when moving several content pages to trash at once.",
  request: {
    body: jsonBody(pageSelectionSchema.extend({
      permanent: z.boolean().default(false),
    })),
  },
  responses: { 200: pageBulkResult, ...errorResponses, 409: conflictResponse },
});

app.openapi(bulkDeleteRoute, async (c) => {
  const db = c.get("db");
  const body = c.req.valid("json");
  return ok(c, await runPageBulk(db, body, body.permanent, (claims) => bulkDeletePages(db, claims, body.permanent)));
});

// ── Bulk Publish Pages ──

const bulkPublishRoute = createRoute({
  method: "post",
  path: "/bulk-publish",
  tags: ["Admin - Pages"],
  summary: "Bulk publish pages",
  operationId: "dashboard.content.bulk_publish",
  permission: PERMISSIONS.PAGES_PUBLISH,
  agent: { revision: "required", limits: { response: 16_384 } },
  when: "Use when publishing several content pages at once.",
  request: { body: jsonBody(pageSelectionSchema) },
  responses: { 200: pageBulkResult, ...errorResponses, 409: conflictResponse },
});

app.openapi(bulkPublishRoute, async (c) => {
  const db = c.get("db");
  return ok(c, await runPageBulk(db, c.req.valid("json"), false, (claims) => bulkPublishPages(db, claims)));
});

// ── Bulk Unpublish Pages ──

const bulkUnpublishRoute = createRoute({
  method: "post",
  path: "/bulk-unpublish",
  tags: ["Admin - Pages"],
  summary: "Bulk unpublish pages",
  operationId: "dashboard.content.bulk_unpublish",
  permission: PERMISSIONS.PAGES_PUBLISH,
  agent: { revision: "required", limits: { response: 16_384 } },
  when: "Use when hiding several published content pages at once.",
  request: { body: jsonBody(pageSelectionSchema) },
  responses: { 200: pageBulkResult, ...errorResponses, 409: conflictResponse },
});

app.openapi(bulkUnpublishRoute, async (c) => {
  const db = c.get("db");
  return ok(c, await runPageBulk(db, c.req.valid("json"), false, (claims) => bulkUnpublishPages(db, claims)));
});

// ── Bulk Restore Pages ──

const bulkRestoreRoute = createRoute({
  method: "post",
  path: "/bulk-restore",
  tags: ["Admin - Pages"],
  summary: "Bulk restore pages",
  operationId: "dashboard.content.bulk_restore",
  permission: PERMISSIONS.PAGES_EDIT,
  agent: { revision: "required", limits: { response: 16_384 } },
  when: "Use when restoring several trashed content pages at once.",
  request: { body: jsonBody(pageSelectionSchema) },
  responses: { 200: pageBulkResult, ...errorResponses, 409: conflictResponse },
});

app.openapi(bulkRestoreRoute, async (c) => {
  const db = c.get("db");
  return ok(c, await runPageBulk(db, c.req.valid("json"), true, (claims) => restorePages(db, claims)));
});

// ── Restore Page ──

const restoreRoute = createRoute({
  method: "post",
  path: "/{id}/restore",
  tags: ["Admin - Pages"],
  summary: "Restore a soft-deleted page",
  operationId: "dashboard.content.restore",
  permission: PERMISSIONS.PAGES_EDIT,
  agent: { revision: "required", limits: { response: 16_384 } },
  when: "Use when bringing one trashed content page back.",
  request: { params: z.object({ id: z.string() }), body: jsonBody(pageRevisionBodySchema) },
  responses: { 200: jsonResponse("Page restored", messageResponse), ...errorResponses, 409: conflictResponse },
});

app.openapi(restoreRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  // Note: do NOT call getPageById here — it filters deletedAt IS NULL,
  // which would always 404 for soft-deleted pages being restored
  await restorePages(db, [
    { id, expectedRevision: c.req.valid("json").expectedRevision },
  ]);

  return ok(c, { message: "Page restored" });
});

// ── Get Page By ID ──

const getByIdRoute = createRoute({
  method: "get",
  path: "/{id}",
  tags: ["Admin - Pages"],
  summary: "Get a page by ID",
  operationId: "dashboard.content.get",
  permission: PERMISSIONS.PAGES_VIEW,
  when: "Use when reading one content page (About Us, FAQ, policy, article) before editing it.",
  request: { params: z.object({ id: z.string() }) },
  responses: { 200: jsonResponse("The page", pageEnvelope), ...errorResponses },
});

app.openapi(getByIdRoute, async (c) => {
  const db = c.get("db");
  return ok(c, { page: await readPage(db, c.req.valid("param").id) });
});

// ── Update Page ──

const updatePageRoute = createRoute({
  method: "put",
  path: "/{id}",
  tags: ["Admin - Pages"],
  summary: "Update a page",
  operationId: "dashboard.content.update",
  permission: PERMISSIONS.PAGES_EDIT,
  agent: { revision: "required" },
  when: "Use when editing a content page's text, slug, SEO, or publishing/unpublishing it.",
  request: { params: z.object({ id: z.string() }), body: jsonBody(updatePageSchema) },
  responses: { 200: jsonResponse("The page as updated", pageEnvelope), ...errorResponses, 409: conflictResponse },
});

app.openapi(updatePageRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  await updatePage(db, id, c.req.valid("json"), {
    canPublish: c.get("adminPermissions").has(PERMISSIONS.PAGES_PUBLISH),
    reservedSlugs: reservedDashboardSlugs(c.env),
  });
  return ok(c, { page: await readPage(db, id) });
});

// ── Delete Page ──

const deletePageRoute = createRoute({
  method: "delete",
  path: "/{id}",
  tags: ["Admin - Pages"],
  summary: "Soft-delete a page",
  operationId: "dashboard.content.trash",
  permission: PERMISSIONS.PAGES_DELETE,
  agent: { risk: "destructive", revision: "required", limits: { response: 16_384 } },
  when: "Use when removing a page or article from the website (it goes to the trash).",
  request: { params: z.object({ id: z.string() }), body: jsonBody(pageRevisionBodySchema) },
  responses: { 204: noContentResponse, ...errorResponses, 409: conflictResponse },
});

app.openapi(deletePageRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  await deletePage(db, id, c.req.valid("json").expectedRevision);

  return noContent(c);
});

// ── Permanent Delete Page ──

const permanentDeleteRoute = createRoute({
  method: "delete",
  path: "/{id}/permanent",
  tags: ["Admin - Pages"],
  summary: "Permanently delete a page",
  operationId: "dashboard.content.permanently_delete",
  permission: PERMISSIONS.PAGES_DELETE,
  agent: { risk: "destructive", revision: "required", limits: { response: 16_384 } },
  when: "Use when a trashed content page must be deleted for good.",
  request: { params: z.object({ id: z.string() }), body: jsonBody(pageRevisionBodySchema) },
  responses: { 204: noContentResponse, ...errorResponses, 409: conflictResponse },
});

app.openapi(permanentDeleteRoute, async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  await bulkDeletePages(
    db,
    [{ id, expectedRevision: c.req.valid("json").expectedRevision }],
    true,
  );

  return noContent(c);
});

export { app as adminPageRoutes };
