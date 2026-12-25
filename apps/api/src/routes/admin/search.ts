// src/server/routes/admin/search.ts
// Admin OpenAPI routes for search: the dashboard's global search (⌘K).

import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import { getRoutePermission, routeRuleAllows } from "@scalius/core/auth/rbac/route-permissions";
import { ok } from "../../utils/api-response";
import { GLOBAL_SEARCH_KINDS, GLOBAL_SEARCH_LIMIT, globalSearch, type GlobalSearchKind } from "./global-search";
import { errorResponses, jsonResponse, successEnvelope } from "../../schemas/responses";
import { protectedField as pii } from "../../schemas/protected";
const app = adminRouter();

// ── Global search (the dashboard's ⌘K) ──

/** Each kind is searched only when the caller may read that kind's list. */
const KIND_LIST_PATHS: Record<GlobalSearchKind, string> = {
    orders: "/api/v1/admin/orders",
    customers: "/api/v1/admin/customers",
    products: "/api/v1/admin/products",
    discounts: "/api/v1/admin/discounts",
    collections: "/api/v1/admin/collections",
    categories: "/api/v1/admin/categories",
    pages: "/api/v1/admin/pages",
};

export function readableSearchKinds(permissions: ReadonlySet<string>): GlobalSearchKind[] {
    return GLOBAL_SEARCH_KINDS.filter((kind) => {
        const rule = getRoutePermission(KIND_LIST_PATHS[kind], "GET");
        return rule !== null && routeRuleAllows(rule, permissions, { anyAdmin: true });
    });
}

const globalSearchRoute = createRoute({
    method: "get",
    path: "/global",
    operationId: "dashboard.search.global",
    // =============================================
    // Search API
    // =============================================
    // The ⌘K search: open to any staff member; each kind of record is searched
    // only when the caller may read that kind's list (checked in the route).
    permission: { allowAnyAdmin: true },
    // The command palette's bounded, permission-filtered cross-resource find: an
    // agent resolves "order 1042" or "Rahim" in one read, then reads the record.
    agent: { limits: { request: 16_384 } },
    when: "Use when finding any record by name, number or code across orders, customers, products, discounts, collections and pages.",
    tags: ["Admin - Search"],
    summary: "Find a few orders, customers, products, discounts, collections, categories and pages for one term",
    request: {
        query: z.object({
            q: z.string().trim().max(100).openapi({ description: "What the staff member typed (2 characters or more)" }),
        }),
    },
    responses: {
        200: jsonResponse(`Up to ${GLOBAL_SEARCH_LIMIT} records of each kind the caller may read`, successEnvelope(z.object({
            query: z.string(),
            orders: z.array(z.object({ id: z.string(), orderNumber: z.number().int().nullable(), customerName: pii("name", z.string()), status: z.string() })).max(GLOBAL_SEARCH_LIMIT),
            customers: z.array(z.object({
                id: z.string(),
                name: pii("name", z.string()),
                phone: pii("phone", z.string().nullable()),
                email: pii("email", z.string().nullable()),
                origin: z.string(),
                latestOrderName: pii("name", z.string().nullable()),
            })).max(GLOBAL_SEARCH_LIMIT),
            products: z.array(z.object({ id: z.string(), name: z.string(), isActive: z.boolean(), matchedSku: z.string().nullable() })).max(GLOBAL_SEARCH_LIMIT),
            discounts: z.array(z.object({ id: z.string(), name: z.string(), code: z.string().nullable(), status: z.string() })).max(GLOBAL_SEARCH_LIMIT),
            collections: z.array(z.object({ id: z.string(), name: z.string() })).max(GLOBAL_SEARCH_LIMIT),
            categories: z.array(z.object({ id: z.string(), name: z.string() })).max(GLOBAL_SEARCH_LIMIT),
            pages: z.array(z.object({ id: z.string(), title: z.string(), contentType: z.string() })).max(GLOBAL_SEARCH_LIMIT),
        }))),
        ...errorResponses,
    },
});

app.openapi(globalSearchRoute, async (c) => {
    const { q } = c.req.valid("query");
    const permissions: ReadonlySet<string> = c.get("adminPermissions") ?? new Set();
    const result = await globalSearch(c.get("db"), q, readableSearchKinds(permissions));
    return ok(c, { query: q, ...result });
});

export { app as adminSearchRoutes };
