// src/server/routes/admin/categories.ts
// Admin OpenAPI routes for categories.
// All DB logic is delegated to src/modules/categories/categories.service.ts.

import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import { ok, created, noContent } from "../../utils/api-response";
import { NotFoundError } from "../../utils/api-error";
import {
    listCategories,
    getCategoryById,
    createCategory,
    updateCategory,
    updateCategoryStatus,
    deleteCategory,
    bulkDeleteCategories,
    restoreCategories,
    permanentlyDeleteCategory,
    getCategoryPublishReadiness,
    categorySectionValues,
    categoryTextFieldValues,
    getCategorySection,
    listCategoryAgentSummaries,
    listCategoryChildren,
    getCategoryAncestors,
    moveCategory,
    CATEGORY_CHILDREN_LIMIT,
} from "@scalius/core/modules/categories";
import {
    createCategorySchema,
    updateCategorySchema,
    updateCategoryStatusSchema,
    categoryRevisionClaimSchema,
    moveCategorySchema,
    CATEGORY_BATCH_LIMIT,
} from "@scalius/core/modules/categories/browser";
import { categories } from "@scalius/database/schema";
import { asc, inArray, isNull } from "drizzle-orm";
import { LIMITS, storeLimits } from "@scalius/shared/capacity";
import { idempotencyKeyHeaderSchema } from "./idempotency";
import { batchItemKeySchema, batchRequestSchema, batchResultSchema, runBatchCreate, type BatchCreateData } from "./resources-batch";
import { CategoryResource, readCategoryResource, readCategoryResources, type CategoryResourceData } from "./resources-catalog-content";
import {
  conflictResponse,
  errorResponses,
  jsonBody,
  jsonResponse,
  noContentResponse,
  paginatedEnvelope,
  successEnvelope,
} from "../../schemas/responses";
import { categoryDetailSchema, categorySummarySchema } from "../../schemas/entities";
import { categoryStatusSchema } from "@scalius/shared/category-publication";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();
const categoryIdSchema = z.string().trim().min(1).max(180);
const categoryIdsSchema = z
    .array(categoryRevisionClaimSchema)
    .min(1)
    .max(CATEGORY_BATCH_LIMIT);
/** Every category write answers the category as `categories.get` reads it. */
const categoryEnvelope = successEnvelope(z.object({ category: CategoryResource }));
const expectedRevisionField = z.number().int().min(1).openapi({
    description: "The category's `revision` you read; a category changed since is refused with 409 and nothing changes.",
});
const categoryPublishReadinessSchema = z.object({
    ready: z.boolean(),
    eligibleProductCount: z.number().int().min(0),
    blockers: z.array(z.object({ code: z.string(), message: z.string() })),
    warnings: z.array(z.object({ code: z.string(), message: z.string() })),
});
const categorySectionSchema = z.enum(categorySectionValues);
const categoryTextFieldSchema = z.enum(categoryTextFieldValues);
const categoryAgentSummarySchema = z.object({
    id: z.string().max(180),
    name: z.string().max(100),
    slug: z.string().max(100),
    status: categoryStatusSchema,
    revision: z.number().int().min(1),
    productCount: z.number().int().nonnegative(),
    publishReady: z.boolean(),
});

// ── Form Options (lightweight for dropdowns) ──

const formOptionsRoute = createRoute({
    method: "get",
    path: "/form-options",
    operationId: "dashboard.categories.form_options",
    permission: { anyOf: [PERMISSIONS.CATEGORIES_VIEW, PERMISSIONS.PRODUCTS_VIEW, PERMISSIONS.SETTINGS_GENERAL_VIEW, PERMISSIONS.SETTINGS_HEADER_EDIT] },
    when: "Use when finding a category id by name, for example to assign products to it.",
    tags: ["Admin - Categories"],
    summary: "Get active categories for form dropdowns",
    responses: {
        200: jsonResponse("Category options", successEnvelope(z.object({
            categories: z.array(z.object({
                id: z.string(),
                name: z.string(),
                status: categoryStatusSchema,
                parentId: z.string().nullable(),
                depth: z.number().int().min(0).max(3),
            })),
        }))),
        ...errorResponses,
    }
});

app.openapi(formOptionsRoute, async (c) => {
    const db = c.get("db");
    const result = await db
        .select({
            id: categories.id,
            name: categories.name,
            status: categories.status,
            parentId: categories.parentId,
            depth: categories.depth,
        })
        .from(categories)
        .where(isNull(categories.deletedAt))
        .orderBy(asc(categories.name), asc(categories.id));
    return ok(c, { categories: result });
});

// ── Tree ──

const treeNodeSchema = z.object({
    id: z.string(),
    name: z.string(),
    slug: z.string(),
    status: categoryStatusSchema,
    revision: z.number().int().min(1),
    parentId: z.string().nullable(),
    depth: z.number().int().min(0).max(3),
    childCount: z.number().int().min(0),
});

const listChildrenRoute = createRoute({
    method: "get",
    path: "/children",
    operationId: "dashboard.categories.list_children",
    permission: PERMISSIONS.CATEGORIES_VIEW,
    when: "Use when browsing the category tree one level at a time.",
    tags: ["Admin - Categories"],
    summary: "List one level of the category tree",
    description: "Live categories directly under `parentId` (omitted: the top level), in name order, each with its live child count.",
    request: {
        query: z.object({
            parentId: categoryIdSchema.optional(),
            limit: z.coerce.number().int().min(1).max(CATEGORY_CHILDREN_LIMIT).optional().default(CATEGORY_CHILDREN_LIMIT),
        }),
    },
    responses: {
        200: jsonResponse("Child categories", successEnvelope(z.object({
            categories: z.array(treeNodeSchema).max(CATEGORY_CHILDREN_LIMIT),
        }))),
        ...errorResponses,
    },
});

app.openapi(listChildrenRoute, async (c) => {
    const { parentId, limit } = c.req.valid("query");
    return ok(c, { categories: await listCategoryChildren(c.get("db"), parentId ?? null, { limit }) });
});

// ── List Categories ──

const listRoute = createRoute({
    method: "get",
    path: "/",
    operationId: "dashboard.categories.list",
    // =============================================
    // Categories API
    // =============================================
    permission: PERMISSIONS.CATEGORIES_VIEW,
    agent: { exposure: "excluded", reason: "Legacy dashboard list may include oversized category rich text; use dashboard.categories.list_summaries." },
    tags: ["Admin - Categories"],
    summary: "List all categories",
    request: {
        query: z.object({
            page: z.coerce.number().int().min(1).max(100_000).default(1).openapi({ description: "Page number" }),
            limit: z.coerce.number().int().min(1).max(500).default(10).openapi({ description: "Items per page (max 500 for selector dropdowns)" }),
            search: z.string().trim().max(100).optional().default("").openapi({ description: "Search term" }),
            status: categoryStatusSchema.optional().openapi({ description: "Publication status" }),
            trashed: z.enum(["true", "false"]).optional().openapi({ description: "Show trashed items" }),
            sort: z.enum(["name", "status", "createdAt", "updatedAt", "tree"]).optional().default("updatedAt").openapi({ description: "Sort field; tree lists each parent followed by its children" }),
            order: z.enum(["asc", "desc"]).optional().default("desc").openapi({ description: "Sort order" })
        })
    },
    responses: { 200: jsonResponse("Category list with pagination", paginatedEnvelope("categories", categorySummarySchema)), ...errorResponses }
});

app.openapi(listRoute, async (c) => {
    const db = c.get("db");
    const query = c.req.valid("query");
    const result = await listCategories(db, {
        page: query.page,
        limit: query.limit,
        search: query.search || "",
        status: query.status,
        showTrashed: query.trashed === "true",
        sort: query.sort,
        order: query.order as "asc" | "desc" | undefined
    });
    return ok(c, result);
});

const listAgentSummariesRoute = createRoute({
    method: "get",
    path: "/summaries",
    operationId: "dashboard.categories.list_summaries",
    permission: PERMISSIONS.CATEGORIES_VIEW,
    // Page-numbered (dashboard-shaped): beta until a cursor list joins the stable API.
    when: "Use when listing or searching categories with their status and product counts.",
    tags: ["Admin - Categories"],
    summary: "List bounded category summaries",
    request: {
        query: z.object({
            page: z.coerce.number().int().min(1).max(100_000).default(1),
            limit: z.coerce.number().int().min(1).max(50).default(20),
            search: z.string().trim().max(100).optional().default(""),
            status: categoryStatusSchema.optional(),
            trashed: z.enum(["true", "false"]).optional(),
            sort: z.enum(["name", "status", "createdAt", "updatedAt"]).optional().default("updatedAt"),
            order: z.enum(["asc", "desc"]).optional().default("desc"),
        }),
    },
    responses: {
        200: jsonResponse("Bounded category summaries with pagination", paginatedEnvelope("categories", categoryAgentSummarySchema)),
        ...errorResponses,
    },
});

app.openapi(listAgentSummariesRoute, async (c) => {
    const query = c.req.valid("query");
    return ok(c, await listCategoryAgentSummaries(c.get("db"), {
        page: query.page,
        limit: query.limit,
        search: query.search,
        status: query.status,
        showTrashed: query.trashed === "true",
        sort: query.sort,
        order: query.order,
    }));
});

const getCategorySectionRoute = createRoute({
    method: "get",
    path: "/{id}/sections/{section}",
    operationId: "dashboard.categories.get_section",
    permission: PERMISSIONS.CATEGORIES_VIEW,
    // Editor-shaped (offset into one rich-text field): beta.
    when: "Use when reading one part of a category (details, SEO, media) before editing it.",
    tags: ["Admin - Categories"],
    summary: "Get a bounded category section",
    request: {
        params: z.object({ id: categoryIdSchema, section: categorySectionSchema }),
        query: z.object({
            field: categoryTextFieldSchema.optional(),
            offset: z.coerce.number().int().min(0).max(100_000).optional().default(0),
        }),
    },
    responses: {
        200: jsonResponse("Bounded category section", successEnvelope(z.union([
            z.object({
                section: z.literal("summary"),
                category: z.object({
                    id: z.string().max(180),
                    name: z.string().max(100),
                    slug: z.string().max(100),
                    imageUrl: z.string().max(2048).nullable(),
                    metaTitle: z.string().max(70).nullable(),
                    metaDescription: z.string().max(200).nullable(),
                    canonicalPath: z.string().max(120).nullable(),
                    noIndex: z.boolean(),
                    excludeFromSitemap: z.boolean(),
                    status: categoryStatusSchema,
                    revision: z.number().int().min(1),
                    descriptionCharacters: z.number().int().nonnegative(),
                    contentCharacters: z.number().int().nonnegative(),
                }),
            }),
            z.object({
                section: z.literal("text"),
                field: categoryTextFieldSchema,
                value: z.string().max(12_000),
                totalCharacters: z.number().int().nonnegative(),
                offset: z.number().int().nonnegative(),
                nextOffset: z.number().int().nonnegative().nullable(),
                isNull: z.boolean(),
            }),
        ]))),
        ...errorResponses,
    },
});

app.openapi(getCategorySectionRoute, async (c) => {
    const { id, section } = c.req.valid("param");
    const result = await getCategorySection(c.get("db"), id, section, c.req.valid("query"));
    if (!result) throw new NotFoundError("Category not found");
    return ok(c, result);
});

const publishReadinessRoute = createRoute({
    method: "get",
    path: "/{id}/publish-readiness",
    operationId: "dashboard.categories.publish_readiness",
    permission: PERMISSIONS.CATEGORIES_VIEW,
    when: "Use when checking whether a category can be published and what is missing.",
    tags: ["Admin - Categories"],
    summary: "Get category publication readiness",
    request: { params: z.object({ id: categoryIdSchema }) },
    responses: { 200: jsonResponse("Category publication readiness", successEnvelope(categoryPublishReadinessSchema)), ...errorResponses },
});

app.openapi(publishReadinessRoute, async (c) => {
    const readiness = await getCategoryPublishReadiness(c.get("db"), c.req.valid("param").id);
    if (!readiness) throw new NotFoundError("Category not found");
    return ok(c, readiness);
});

const ancestorsRoute = createRoute({
    method: "get",
    path: "/{id}/ancestors",
    operationId: "dashboard.categories.get_ancestors",
    permission: PERMISSIONS.CATEGORIES_VIEW,
    when: "Use when asked where a category sits in the tree (its parents up to the top).",
    tags: ["Admin - Categories"],
    summary: "Get a category's place in the tree",
    description: "The category's ancestors, root first, ending with the category (at most four).",
    request: { params: z.object({ id: categoryIdSchema }) },
    responses: {
        200: jsonResponse("Ancestors, root first", successEnvelope(z.object({
            ancestors: z.array(z.object({
                id: z.string(),
                name: z.string(),
                slug: z.string(),
                canonicalPath: z.string().nullable(),
                depth: z.number().int().min(0).max(3),
            })).min(1).max(4),
        }))),
        ...errorResponses,
    },
});

app.openapi(ancestorsRoute, async (c) => {
    const ancestors = await getCategoryAncestors(c.get("db"), c.req.valid("param").id);
    if (ancestors.length === 0) throw new NotFoundError("Category not found");
    return ok(c, { ancestors: ancestors.map((item) => ({ ...item, depth: Number(item.depth) })) });
});

const moveRoute = createRoute({
    method: "patch",
    path: "/{id}/parent",
    operationId: "dashboard.categories.move",
    permission: PERMISSIONS.CATEGORIES_EDIT,
    agent: { revision: "required" },
    when: "Use when moving a category (and its subcategories) under another parent.",
    tags: ["Admin - Categories"],
    summary: "Move a category in the tree",
    description:
        "Moves the category and its whole subtree under `parentId` (null: the top level). Refused (400 category_placement_refused) for a cycle, a fifth level, or a trashed or missing parent.",
    request: { params: z.object({ id: categoryIdSchema }), body: jsonBody(moveCategorySchema) },
    responses: {
        200: jsonResponse("Category moved (or already there)", successEnvelope(z.object({
            revision: z.number().int().min(1),
            parentId: z.string().nullable(),
            changed: z.boolean(),
        }))),
        ...errorResponses,
        409: conflictResponse,
    },
});

app.openapi(moveRoute, async (c) => {
    const result = await moveCategory(c.get("db"), c.req.valid("param").id, c.req.valid("json"));

    return ok(c, result);
});

// ── Get Category by ID ──

const getByIdRoute = createRoute({
    method: "get",
    path: "/{id}",
    operationId: "dashboard.categories.get",
    permission: PERMISSIONS.CATEGORIES_VIEW,
    agent: { exposure: "excluded", reason: "Legacy oversized category aggregate; use dashboard.categories.get_section." },
    tags: ["Admin - Categories"],
    summary: "Get a single category by ID",
    request: { params: z.object({ id: categoryIdSchema }) },
    responses: { 200: jsonResponse("Category details", successEnvelope(categoryDetailSchema)), ...errorResponses }
});

app.openapi(getByIdRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    const category = await getCategoryById(db, id);
    if (!category) throw new NotFoundError("Category not found");
    return ok(c, category);
});

// ── Create Category ──

const createCategoryRoute = createRoute({
    method: "post",
    path: "/",
    operationId: "dashboard.categories.create",
    permission: PERMISSIONS.CATEGORIES_CREATE,
    when: "Use when creating a product category (optionally under a parent category).",
    tags: ["Admin - Categories"],
    summary: "Create a category",
    request: { body: jsonBody(createCategorySchema) },
    responses: { 201: jsonResponse("The new category", categoryEnvelope), ...errorResponses, 409: conflictResponse }
});

app.openapi(createCategoryRoute, async (c) => {
    const db = c.get("db");
    const { id } = await createCategory(db, c.req.valid("json"));
    return created(c, { category: await readCategoryResource(db, id) });
});

// ── Batch create (stable app API, resources-batch.ts) ──
// Many categories per call, each item the create body plus its `key`,
// replayed per item (its id derives from the key). Bound: store limit `batchCreates.categories`
// (small capacity 12, standard capacity 50). A call costs 2 D1 calls and each category 2 (3 under a
// parent): twelve children are 38 D1 calls, 44 of small capacity's 50 with the platform's
// own (resources-batch.d1.test.ts).

const batchCreateBody = batchRequestSchema(
    createCategorySchema.safeExtend({ key: batchItemKeySchema }),
    LIMITS.batchCreates.categories.ceiling,
);

const batchCreateRoute = createRoute({
    method: "post",
    path: "/batch",
    operationId: "dashboard.categories.batch_create",
    // Many creates in one call (stable app API), under the permission of one.
    permission: PERMISSIONS.CATEGORIES_CREATE,
    // Many creates per call for importers: per-item keys, bounded by capacity (resources-batch.ts).
    agent: { idempotency: "supported", batch: "forbidden" },
    when: "Use when an importer or app adds many product categories at once, parents before children; each item has its own key, so a retry never duplicates.",
    tags: ["Admin - Categories"],
    summary: "Create many categories in one call",
    description: "Creates up to the store's bound of categories (50 at standard capacity, fewer at small capacity), each the body of `categories.create` plus a `key` of yours. Items run in order (put a parent before its children) and one refusal never stops the others: each result is `created`, `replayed` (that key already created its category earlier; nothing is created again) or `failed` with the refusal's code. Each result carries the category as `categories.get` reads it. Send an Idempotency-Key too: a repeat of the whole request returns the first response.",
    request: { headers: idempotencyKeyHeaderSchema, body: jsonBody(batchCreateBody) },
    responses: {
        200: jsonResponse("One result per item, in request order", successEnvelope(batchResultSchema("category", CategoryResource))),
        ...errorResponses,
        409: conflictResponse,
    },
});

app.openapi(batchCreateRoute, async (c) => {
    const db = c.get("db");
    const { items } = c.req.valid("json");
    const { data } = await runBatchCreate(c, {
        operationId: "dashboard.categories.batch_create",
        noun: "category",
        plural: "categories",
        items,
        bound: storeLimits().batchCreates.categories,
        idPrefix: "cat_",
        create: ({ key: _key, ...body }, id) => createCategory(db, body, { id }),
        existing: async (ids) => new Set((await db.select({ id: categories.id }).from(categories).where(inArray(categories.id, [...ids]))).map((row) => row.id)),
        readRefs: async (ids) => new Map((await readCategoryResources(db, ids)).flatMap((category) => (category.deletedAt ? [] : [[category.id, category] as const]))),
    });
    return ok(c, data as BatchCreateData<"category", CategoryResourceData>);
});

// ── Bulk Delete Categories ──

const bulkDeleteRoute = createRoute({
    method: "post",
    path: "/bulk-delete",
    operationId: "dashboard.categories.bulk_delete",
    permission: PERMISSIONS.CATEGORIES_DELETE,
    optionPermissions: { permanent: PERMISSIONS.CATEGORIES_PERMANENT_DELETE },
    agent: { risk: "destructive", revision: "required" },
    when: "Use when moving several categories to trash at once.",
    tags: ["Admin - Categories"],
    summary: "Bulk delete categories",
    request: {
        body: jsonBody(z.object({
            categories: categoryIdsSchema,
            permanent: z.boolean().default(false)
        }))
    },
    responses: { 204: noContentResponse, ...errorResponses, 409: conflictResponse }
});

app.openapi(bulkDeleteRoute, async (c) => {
    const db = c.get("db");
    const { categories: revisionClaims, permanent } = c.req.valid("json");
    await bulkDeleteCategories(db, revisionClaims, permanent);

    return noContent(c);
});

// ── Bulk Restore Categories ──

const bulkRestoreRoute = createRoute({
    method: "post",
    path: "/bulk-restore",
    operationId: "dashboard.categories.bulk_restore",
    permission: PERMISSIONS.CATEGORIES_RESTORE,
    agent: { revision: "required" },
    when: "Use when restoring several trashed categories at once.",
    tags: ["Admin - Categories"],
    summary: "Bulk restore categories",
    request: { body: jsonBody(z.object({ categories: categoryIdsSchema })) },
    responses: { 204: noContentResponse, ...errorResponses, 409: conflictResponse }
});

app.openapi(bulkRestoreRoute, async (c) => {
    const db = c.get("db");
    const { categories: revisionClaims } = c.req.valid("json");
    await restoreCategories(db, revisionClaims);

    return noContent(c);
});

// ── Update Category ──

const updateCategoryRoute = createRoute({
    method: "put",
    path: "/{id}",
    operationId: "dashboard.categories.update",
    permission: PERMISSIONS.CATEGORIES_EDIT,
    agent: { revision: "required" },
    when: "Use when editing a category's name, description, image or SEO fields.",
    tags: ["Admin - Categories"],
    summary: "Update a category",
    request: { params: z.object({ id: categoryIdSchema }), body: jsonBody(updateCategorySchema) },
    responses: { 200: jsonResponse("The category as updated", categoryEnvelope), ...errorResponses, 409: conflictResponse }
});

app.openapi(updateCategoryRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    await updateCategory(db, id, c.req.valid("json"));
    return ok(c, { category: await readCategoryResource(db, id) });
});

const updateStatusRoute = createRoute({
    method: "patch",
    path: "/{id}/status",
    operationId: "dashboard.categories.set_status",
    permission: PERMISSIONS.CATEGORIES_EDIT,
    agent: { revision: "required" },
    when: "Use when publishing, unpublishing (draft) or hiding (internal) a category.",
    tags: ["Admin - Categories"],
    summary: "Change category publication status",
    request: { params: z.object({ id: categoryIdSchema }), body: jsonBody(updateCategoryStatusSchema) },
    responses: { 200: jsonResponse("The category with its new status", categoryEnvelope), ...errorResponses, 409: conflictResponse },
});

app.openapi(updateStatusRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    await updateCategoryStatus(db, id, c.req.valid("json"));
    return ok(c, { category: await readCategoryResource(db, id) });
});

// ── Delete Category ──

const deleteCategoryRoute = createRoute({
    method: "delete",
    path: "/{id}",
    operationId: "dashboard.categories.trash",
    permission: PERMISSIONS.CATEGORIES_DELETE,
    agent: { risk: "destructive", revision: "required" },
    when: "Use when moving one category to trash.",
    tags: ["Admin - Categories"],
    summary: "Move a category to the trash",
    description: "The category goes to the trash (and becomes a draft); its products stay. Answers the trashed category.",
    request: {
        params: z.object({ id: categoryIdSchema }),
        query: z.object({ expectedRevision: z.coerce.number().int().min(1).openapi({ description: "The category's `revision` you read; a category changed since is refused with 409 and nothing changes." }) }),
    },
    responses: { 200: jsonResponse("The trashed category", categoryEnvelope), ...errorResponses, 409: conflictResponse }
});

app.openapi(deleteCategoryRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    await deleteCategory(db, id, c.req.valid("query").expectedRevision);
    return ok(c, { category: await readCategoryResource(db, id) });
});

// ── Permanent Delete Category ──

const permanentDeleteRoute = createRoute({
    method: "delete",
    path: "/{id}/permanent",
    operationId: "dashboard.categories.delete_permanently",
    permission: PERMISSIONS.CATEGORIES_PERMANENT_DELETE,
    agent: { risk: "destructive", revision: "required" },
    when: "Use when a trashed category must be deleted for good.",
    tags: ["Admin - Categories"],
    summary: "Permanently delete a category",
    request: {
        params: z.object({ id: categoryIdSchema }),
        body: jsonBody(z.object({
            expectedRevision: z.number().int().min(1),
        })),
    },
    responses: { 204: noContentResponse, ...errorResponses, 409: conflictResponse }
});

app.openapi(permanentDeleteRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    const { expectedRevision } = c.req.valid("json");
    await permanentlyDeleteCategory(db, id, expectedRevision);

    return noContent(c);
});

// ── Restore Category ──

const restoreCategoryRoute = createRoute({
    method: "post",
    path: "/{id}/restore",
    operationId: "dashboard.categories.restore",
    permission: PERMISSIONS.CATEGORIES_RESTORE,
    agent: { revision: "required" },
    when: "Use when bringing one trashed category back (it returns as draft).",
    tags: ["Admin - Categories"],
    summary: "Restore a category from the trash",
    description: "The category comes back as a draft. Answers the restored category.",
    request: {
        params: z.object({ id: categoryIdSchema }),
        body: jsonBody(z.object({
            expectedRevision: expectedRevisionField,
        })),
    },
    responses: { 200: jsonResponse("The restored category", categoryEnvelope), ...errorResponses, 409: conflictResponse }
});

app.openapi(restoreCategoryRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    const { expectedRevision } = c.req.valid("json");
    await restoreCategories(db, [{ id, expectedRevision }]);
    return ok(c, { category: await readCategoryResource(db, id) });
});

export { app as adminCategoryRoutes };
