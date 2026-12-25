// src/server/routes/admin/attributes.ts
// The attribute page's own operations beside the ones every caller changes an
// attribute, a value, a group or a category's set with (resources-attributes.ts):
// its lists with counts, many at once, the group order, a rename or removal by
// text on every product, and the type conversion.

import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import {
    bulkActionSchema,
    bulkRestoreSchema,
    convertAttributeTypeSchema,
    deleteValueSchema,
    reorderAttributeGroupsSchema,
    updateValueSchema,
} from "@scalius/core/modules/attributes/browser";
import {
    listAttributes,
    permanentlyDeleteAttribute,
    bulkDeleteAttributes,
    bulkRestoreAttributes,
    convertAttributeValueType,
    listAttributeGroups,
    listAttributeValues,
    renameAttributeValue,
    deleteAttributeValue,
    reorderAttributeGroups,
    type CatalogProjectionRefresh,
} from "@scalius/core/modules/attributes";
import { catalogProjectionRefreshStatements } from "@scalius/core/modules/products";
import type { Database } from "@scalius/database/client";
import { ok, noContent } from "../../utils/api-response";
import {
  jsonBody,
  jsonResponse,
  messageResponse,
  noContentResponse,
  paginatedEnvelope,
  successEnvelope,
} from "../../schemas/responses";
import { attributeSchema } from "../../schemas/entities";
import { timestampSchema } from "../../schemas/timestamps";

import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
const app = adminRouter();

/** The catalogue projection refresh the attribute writes append to their batches. */
export function projectionRefresh(db: Database): CatalogProjectionRefresh {
    return (productIds) => catalogProjectionRefreshStatements(db, productIds);
}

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
      reason: "Legacy dashboard list may include up to 500 preset values per attribute; use dashboard.resources.attributes.list and dashboard.attribute_values.list.",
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
        200: jsonResponse("Attribute list with pagination", paginatedEnvelope("attributes", attributeSchema.extend({ valueCount: z.number(), revision: z.number().int(), ...typedAttributeFields }))),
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
    responses: { 204: noContentResponse }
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
    responses: { 204: noContentResponse }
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
    responses: { 204: noContentResponse }
});

app.openapi(bulkRestoreRoute, async (c) => {
    const db = c.get("db");
    const { ids } = c.req.valid("json");
    await bulkRestoreAttributes(db, ids);

    return noContent(c);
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
    responses: { 200: jsonResponse("Value updated", messageResponse) },
    errors: [409],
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
    responses: { 200: jsonResponse("Value deleted", messageResponse) }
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

// ── Attribute groups ──

const groupListSchema = z.object({ groups: z.array(z.object({
    id: z.string().max(80),
    name: z.string().max(80),
    sortOrder: z.number().int(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    revision: z.number().int(),
    attributeCount: z.number().int().nonnegative(),
})).max(500) });

app.openapi(createRoute({
    method: "get",
    path: "/groups",
    operationId: "dashboard.attribute_groups.list",
    // The product form groups the specs it shows.
    permission: { anyOf: [PERMISSIONS.ATTRIBUTES_VIEW, PERMISSIONS.PRODUCTS_VIEW] },
    when: "Use when listing the spec-table attribute groups in display order.",
    tags: ["Admin - Attributes"],
    summary: "List attribute groups",
    description: "Live spec-table groups in display order, each with its live attribute count.",
    responses: { 200: jsonResponse("Attribute groups", successEnvelope(groupListSchema)) },
}), async (c) => ok(c, await listAttributeGroups(c.get("db"))));

app.openapi(createRoute({
    method: "put",
    path: "/groups/order",
    operationId: "dashboard.attribute_groups.reorder",
    permission: PERMISSIONS.ATTRIBUTES_EDIT,
    when: "Use when changing the display order of product spec attribute groups.",
    tags: ["Admin - Attributes"],
    summary: "Reorder attribute groups",
    request: { body: jsonBody(reorderAttributeGroupsSchema) },
    responses: { 200: jsonResponse("Groups reordered", successEnvelope(groupListSchema)) },
}), async (c) => {
    const result = await reorderAttributeGroups(c.get("db"), c.req.valid("json").items);

    return ok(c, result);
});

// ── Value type conversion ──

app.openapi(createRoute({
    method: "post",
    path: "/{id}/convert-type",
    operationId: "dashboard.attributes.convert_type",
    permission: PERMISSIONS.ATTRIBUTES_EDIT,
    when: "Use when an attribute must change value type (text to number, list, and so on); refuses if any product value would not fit.",
    tags: ["Admin - Attributes"],
    summary: "Convert an attribute to another value type",
    description:
        "Validates every product value first and refuses the whole conversion (count and up to 10 samples) "
        + "when any does not convert; `dryRun` returns that preview without writing. Otherwise switches the "
        + "type, then rewrites product values 90 products per batch with their projection refresh. Repeating "
        + "a conversion continues with the values not yet converted. A number kept a number under a new unit "
        + "rewrites each value's text from its number first and switches the unit last.",
    request: { params: z.object({ id: z.string().trim().min(1).max(180) }), body: jsonBody(convertAttributeTypeSchema) },
    responses: {
        200: jsonResponse("Conversion preview or result", successEnvelope(z.object({
            attributeId: z.string().max(180),
            fromType: typedAttributeFields.valueType,
            valueType: typedAttributeFields.valueType,
            facetDisplay: typedAttributeFields.facetDisplay,
            unit: z.string().max(16).nullable(),
            dryRun: z.boolean(),
            rows: z.number().int().nonnegative(),
            distinctValues: z.number().int().nonnegative(),
            newValues: z.number().int().nonnegative(),
            unconvertibleCount: z.number().int().nonnegative(),
            unconvertibleSamples: z.array(z.string().max(2000)).max(10),
            converted: z.number().int().nonnegative(),
            skipped: z.number().int().nonnegative(),
            skippedSamples: z.array(z.string().max(2000)).max(10),
            changed: z.boolean(),
        }))),
    },
}), async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const result = await convertAttributeValueType(db, { attributeId: id, ...body }, projectionRefresh(db));

    return ok(c, result);
});

export { app as adminAttributesRoutes };
