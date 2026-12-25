// src/server/routes/admin/attributes.ts
// Admin OpenAPI routes for product attributes.
// Thin HTTP layer: validate → delegate to core → respond.

import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import {
    createAttributeSchema,
    updateAttributeSchema,
    bulkActionSchema,
    bulkRestoreSchema,
    addValueSchema,
    updateValueSchema,
    deleteValueSchema,
} from "@scalius/core/modules/attributes/browser";
import {
    listAttributes,
    listAttributeAgentSummaries,
    createAttribute,
    updateAttribute,
    deleteAttribute,
    permanentlyDeleteAttribute,
    bulkDeleteAttributes,
    bulkRestoreAttributes,
    restoreAttribute,
    listAttributeValues,
    addAttributeValue,
    renameAttributeValue,
    deleteAttributeValue,
} from "@scalius/core/modules/attributes";
import { ok, created, noContent } from "../../utils/api-response";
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
import { attributeSchema } from "../../schemas/entities";

import { adminAttributesTypedRoutes, projectionRefresh } from "./attributes-typed";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
const app = adminRouter();
// Typed-attribute routes (groups, value vocabulary, conversion, category
// sets) register first so their literal segments win over `/{id}` routes.
app.route("/", adminAttributesTypedRoutes);

/** Typed definition fields (migration 0090), carried by every attribute response. */
const typedAttributeFields = {
    groupId: z.string().max(80).nullable(),
    valueType: z.enum(["text", "number", "boolean", "enum"]),
    unit: z.string().max(16).nullable(),
    sortOrder: z.number().int(),
    keySpec: z.boolean(),
    highlight: z.boolean(),
    facetDisplay: z.enum(["checkbox", "range", "swatch", "search_list"]),
};
const attributeMutationResultSchema = z.object({
    id: z.string().max(180),
    name: z.string().max(100),
    slug: z.string().max(100),
    filterable: z.boolean(),
    ...typedAttributeFields,
});
const attributeAgentSummarySchema = attributeMutationResultSchema.extend({
    deletedAt: z.union([z.string(), z.number()]).nullable(),
});

// ── List Attributes ──

const listRoute = createRoute({
    method: "get",
    path: "/",
    operationId: "dashboard.attributes.list",
    // =============================================
    // Attributes API (under /api/v1/admin/)
    // =============================================
    // The product page names the attributes a product carries.
    permission: { anyOf: [PERMISSIONS.ATTRIBUTES_VIEW, PERMISSIONS.PRODUCTS_VIEW] },
    agent: {
      exposure: "excluded",
      reason: "Legacy dashboard list may include up to 500 preset values per attribute; use dashboard.attributes.list_summaries and dashboard.attribute_values.list.",
    },
    tags: ["Admin - Attributes"],
    summary: "List all product attributes",
    request: {
        query: z.object({
            page: z.coerce.number().int().min(1).default(1).openapi({ description: "Page number" }),
            limit: z.coerce.number().int().min(1).max(500).default(10).openapi({ description: "Items per page (max 500)" }),
            search: z.string().trim().max(120).optional().default("").openapi({ description: "Search term" }),
            sort: z.enum(["name", "slug", "filterable", "createdAt", "updatedAt", "sortOrder"]).optional().default("name").openapi({ description: "Sort field" }),
            order: z.enum(["asc", "desc"]).optional().default("asc").openapi({ description: "Sort order" }),
            ids: z.string().max(9000).optional().openapi({ description: "Comma-separated attribute IDs (max 90)" }),
            trashed: z.enum(["true", "false"]).optional().openapi({ description: "Show trashed items" })
        })
    },
    responses: {
        200: jsonResponse("Attribute list with pagination", paginatedEnvelope("attributes", attributeSchema.extend({ valueCount: z.number(), ...typedAttributeFields }))),
        ...errorResponses,
    }
});

app.openapi(listRoute, async (c) => {
    const db = c.get("db");
    const query = c.req.valid("query");
    const result = await listAttributes(db, {
        page: query.page,
        limit: query.limit,
        search: query.search || "",
        sort: query.sort || "name",
        order: query.order || "asc",
        ids: query.ids?.split(","),
        showTrashed: query.trashed === "true",
    });
    return ok(c, result);
});

const listAgentSummariesRoute = createRoute({
    method: "get",
    path: "/summaries",
    operationId: "dashboard.attributes.list_summaries",
    permission: PERMISSIONS.ATTRIBUTES_VIEW,
    when: "Use when listing or searching product attributes (spec fields, filters).",
    tags: ["Admin - Attributes"],
    summary: "List bounded attribute summaries",
    request: {
        query: z.object({
            page: z.coerce.number().int().min(1).default(1),
            limit: z.coerce.number().int().min(1).max(50).default(20),
            search: z.string().trim().max(120).optional().default(""),
            sort: z.enum(["name", "slug", "filterable", "createdAt", "updatedAt", "sortOrder"]).optional().default("name"),
            order: z.enum(["asc", "desc"]).optional().default("asc"),
            ids: z.string().max(9000).optional(),
            trashed: z.enum(["true", "false"]).optional(),
        }),
    },
    responses: {
        200: jsonResponse("Bounded attribute summaries with pagination", paginatedEnvelope("attributes", attributeAgentSummarySchema)),
        ...errorResponses,
    },
});

app.openapi(listAgentSummariesRoute, async (c) => {
    const query = c.req.valid("query");
    return ok(c, await listAttributeAgentSummaries(c.get("db"), {
        page: query.page,
        limit: query.limit,
        search: query.search,
        sort: query.sort,
        order: query.order,
        ids: query.ids?.split(","),
        showTrashed: query.trashed === "true",
    }));
});

// ── Create Attribute ──

const createAttributeRoute = createRoute({
    method: "post",
    path: "/",
    operationId: "dashboard.attributes.create",
    permission: PERMISSIONS.ATTRIBUTES_CREATE,
    when: "Use when creating a product attribute or spec field (material, fit, warranty...) shown on product pages and filters.",
    tags: ["Admin - Attributes"],
    summary: "Create a product attribute",
    request: { body: jsonBody(createAttributeSchema) },
    responses: {
        201: jsonResponse("Attribute created", successEnvelope(z.object({ attribute: attributeMutationResultSchema }))),
        ...errorResponses,
        409: conflictResponse,
    }
});

app.openapi(createAttributeRoute, async (c) => {
    const db = c.get("db");
    const data = c.req.valid("json");
    const result = await createAttribute(db, data);

    return created(c, result);
});

// ── Update Attribute ──

const updateAttributeRoute = createRoute({
    method: "put",
    path: "/{id}",
    operationId: "dashboard.attributes.update",
    permission: PERMISSIONS.ATTRIBUTES_EDIT,
    when: "Use when renaming a product attribute or changing whether it filters, shows or is required.",
    tags: ["Admin - Attributes"],
    summary: "Update a product attribute",
    request: { params: z.object({ id: z.string() }), body: jsonBody(updateAttributeSchema) },
    responses: {
        200: jsonResponse("Attribute updated", successEnvelope(z.object({ attribute: attributeMutationResultSchema }))),
        ...errorResponses,
        409: conflictResponse,
    }
});

app.openapi(updateAttributeRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    const data = c.req.valid("json");
    const result = await updateAttribute(db, id, data, projectionRefresh(db));

    return ok(c, result);
});

// ── Delete Attribute ──

const deleteAttributeRoute = createRoute({
    method: "delete",
    path: "/{id}",
    operationId: "dashboard.attributes.trash",
    permission: PERMISSIONS.ATTRIBUTES_DELETE,
    agent: { risk: "destructive" },
    when: "Use when moving one product attribute to trash.",
    tags: ["Admin - Attributes"],
    summary: "Soft-delete a product attribute",
    request: { params: z.object({ id: z.string() }) },
    responses: { 204: noContentResponse, ...errorResponses, 409: conflictResponse }
});

app.openapi(deleteAttributeRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    await deleteAttribute(db, id);

    return noContent(c);
});

// ── Permanent Delete Attribute ──

const permanentDeleteRoute = createRoute({
    method: "delete",
    path: "/{id}/permanent",
    operationId: "dashboard.attributes.delete_permanently",
    permission: PERMISSIONS.ATTRIBUTES_DELETE,
    agent: { risk: "destructive" },
    when: "Use when a trashed product attribute must be deleted for good.",
    tags: ["Admin - Attributes"],
    summary: "Permanently delete a product attribute",
    request: { params: z.object({ id: z.string() }) },
    responses: { 204: noContentResponse, ...errorResponses }
});

app.openapi(permanentDeleteRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    await permanentlyDeleteAttribute(db, id);

    return noContent(c);
});

// ── Bulk Delete Attributes ──

const bulkDeleteRoute = createRoute({
    method: "post",
    path: "/bulk-delete",
    operationId: "dashboard.attributes.bulk_delete",
    permission: PERMISSIONS.ATTRIBUTES_DELETE,
    optionPermissions: { permanent: PERMISSIONS.ATTRIBUTES_DELETE },
    agent: { risk: "destructive" },
    when: "Use when moving several product attributes to trash at once.",
    tags: ["Admin - Attributes"],
    summary: "Bulk delete attributes",
    request: { body: jsonBody(bulkActionSchema) },
    responses: { 204: noContentResponse, ...errorResponses }
});

app.openapi(bulkDeleteRoute, async (c) => {
    const db = c.get("db");
    const { ids, permanent } = c.req.valid("json");
    await bulkDeleteAttributes(db, ids, permanent);

    return noContent(c);
});

// ── Bulk Restore Attributes ──

const bulkRestoreRoute = createRoute({
    method: "post",
    path: "/bulk-restore",
    operationId: "dashboard.attributes.bulk_restore",
    permission: PERMISSIONS.ATTRIBUTES_EDIT,
    when: "Use when restoring several trashed product attributes at once.",
    tags: ["Admin - Attributes"],
    summary: "Bulk restore attributes",
    request: { body: jsonBody(bulkRestoreSchema) },
    responses: { 204: noContentResponse, ...errorResponses }
});

app.openapi(bulkRestoreRoute, async (c) => {
    const db = c.get("db");
    const { ids } = c.req.valid("json");
    await bulkRestoreAttributes(db, ids);

    return noContent(c);
});

// ── Restore Attribute ──

const restoreRoute = createRoute({
    method: "post",
    path: "/{id}/restore",
    operationId: "dashboard.attributes.restore",
    permission: PERMISSIONS.ATTRIBUTES_EDIT,
    when: "Use when bringing one trashed product attribute back.",
    tags: ["Admin - Attributes"],
    summary: "Restore a soft-deleted product attribute",
    request: { params: z.object({ id: z.string() }) },
    responses: { 200: jsonResponse("Attribute restored", messageResponse), ...errorResponses, 409: conflictResponse }
});

app.openapi(restoreRoute, async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    await restoreAttribute(db, id);

    return ok(c, { message: "Attribute restored" });
});

// ── List Attribute Values ──

const listValuesRoute = createRoute({
    method: "get",
    path: "/{id}/values",
    operationId: "dashboard.attribute_values.list",
    permission: PERMISSIONS.ATTRIBUTES_VIEW,
    when: "Use when listing the distinct values products use for one attribute.",
    tags: ["Admin - Attributes"],
    summary: "List all unique values for an attribute",
    request: {
        params: z.object({ id: z.string() }),
        query: z.object({
            search: z.string().trim().max(120).optional().openapi({ description: "Filter values" }),
            sort: z.enum(["asc", "desc"]).optional().default("desc").openapi({ description: "Sort order" }),
            page: z.coerce.number().int().min(1).default(1).openapi({ description: "Page number" }),
            limit: z.coerce.number().int().min(1).max(50).default(20).openapi({ description: "Items per page (max 50)" })
        })
    },
    responses: {
        200: jsonResponse("Attribute values", successEnvelope(z.object({
            attributeId: z.string().max(180),
            attributeName: z.string().max(100),
            values: z.array(z.object({
                value: z.string().max(100),
                productCount: z.number(),
                createdAt: z.union([z.string(), z.number()]),
                isPreset: z.boolean(),
                sampleProducts: z.array(z.string().max(100)).max(5),
            })).max(50),
            totalValues: z.number(),
            totalProducts: z.number(),
            page: z.number(),
            limit: z.number(),
            totalPages: z.number(),
        }))),
        ...errorResponses,
    }
});

app.openapi(listValuesRoute, async (c) => {
    const db = c.get("db");
    const { id: attributeId } = c.req.valid("param");
    const query = c.req.valid("query");
    const result = await listAttributeValues(db, attributeId, {
        search: query.search,
        sort: query.sort || "desc",
        page: query.page,
        limit: query.limit,
    });
    return ok(c, result);
});

// ── Add Attribute Value ──

const addValueRoute = createRoute({
    method: "post",
    path: "/{id}/values",
    operationId: "dashboard.attribute_values.create",
    permission: PERMISSIONS.ATTRIBUTES_EDIT,
    when: "Use when adding a preset value to a product attribute.",
    tags: ["Admin - Attributes"],
    summary: "Add a preset value to an attribute",
    request: { params: z.object({ id: z.string() }), body: jsonBody(addValueSchema) },
    responses: { 200: jsonResponse("Value added", successEnvelope(z.object({}))), ...errorResponses, 409: conflictResponse }
});

app.openapi(addValueRoute, async (c) => {
    const db = c.get("db");
    const { id: attributeId } = c.req.valid("param");
    const { value } = c.req.valid("json");
    await addAttributeValue(db, attributeId, value);

    return ok(c, {});
});

// ── Update Attribute Value ──

const updateValueRoute = createRoute({
    method: "put",
    path: "/{id}/values",
    operationId: "dashboard.attribute_values.rename",
    permission: PERMISSIONS.ATTRIBUTES_EDIT,
    when: "Use when renaming an attribute value across all products (for example one material name to another).",
    tags: ["Admin - Attributes"],
    summary: "Rename an attribute value across all products",
    request: { params: z.object({ id: z.string() }), body: jsonBody(updateValueSchema) },
    responses: { 200: jsonResponse("Value updated", messageResponse), ...errorResponses, 409: conflictResponse }
});

app.openapi(updateValueRoute, async (c) => {
    const db = c.get("db");
    const { id: attributeId } = c.req.valid("param");
    const { oldValue, newValue } = c.req.valid("json");
    await renameAttributeValue(db, attributeId, oldValue, newValue, projectionRefresh(db));

    return ok(c, {
        message: `Value "${oldValue}" renamed to "${newValue}"`
    });
});

// ── Delete Attribute Value ──

const deleteValueRoute = createRoute({
    method: "delete",
    path: "/{id}/values",
    operationId: "dashboard.attribute_values.delete",
    permission: PERMISSIONS.ATTRIBUTES_EDIT,
    agent: { risk: "destructive" },
    when: "Use when an attribute value must be removed from every product that uses it.",
    tags: ["Admin - Attributes"],
    summary: "Delete an attribute value from all products",
    request: { params: z.object({ id: z.string() }), body: jsonBody(deleteValueSchema) },
    responses: { 200: jsonResponse("Value deleted", messageResponse), ...errorResponses }
});

app.openapi(deleteValueRoute, async (c) => {
    const db = c.get("db");
    const { id: attributeId } = c.req.valid("param");
    const { value } = c.req.valid("json");
    await deleteAttributeValue(db, attributeId, value, projectionRefresh(db));

    return ok(c, {
        message: `Value "${value}" deleted from all products`
    });
});

export { app as adminAttributesRoutes };
