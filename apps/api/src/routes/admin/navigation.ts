// src/server/routes/admin/navigation.ts
// Admin OpenAPI routes for navigation.

import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { NAVIGATION_SYSTEM_KEYS } from "@scalius/shared/navigation-system-targets";
import { adminRouter } from "./admin-router";
import {
    createNavigationMenu,
    createNavigationMenuItem,
    deleteNavigationMenuItem,
    getNavigationMenuItemAuthority,
    getNavigationMenuMoveOptions,
    getNavigationMenuAuthority,
    getNavigationPlacementManifest,
    getNavigationPreviewProductCount,
    listNavigationResources,
    listNavigationMenuItems,
    listNavigationMenuPublications,
    listNavigationMenus,
    listNavigationPlacements,
    moveNavigationMenuItem,
    NAVIGATION_PLACEMENT_SLOT_NAMES,
    NAVIGATION_PLACEMENT_SLOTS,
    NAVIGATION_PLACEMENT_SURFACES,
    publishNavigationMenu,
    restoreNavigationMenu,
    rollbackNavigationMenu,
    saveNavigationPlacement,
    searchNavigationMenuItems,
    trashNavigationMenu,
    updateNavigationMenuItem,
    updateNavigationMenuMetadata,
} from "@scalius/core/modules/navigation";
import { ValidationError } from "@scalius/core/errors";

import { ok } from "../../utils/api-response";
import { conflictResponse, errorResponses, jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import { requestActorId } from "./request-actor";
import { majorMoney } from "@scalius/shared/money-field";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const navigationResourceTypeSchema = z.enum([
    "page",
    "category",
    "collection",
    "product",
]);
const navigationResourceCursorSchema = z.object({
    name: z.string().max(200),
    id: z.string().min(1).max(200),
});
const navigationResourceOptionSchema = z.object({
    id: z.string(),
    name: z.string(),
    type: navigationResourceTypeSchema,
    url: z.string(),
    available: z.boolean(),
    contentType: z.enum(["page", "article"]).optional(),
});

const previewProductsQuerySchema = z
    .object({
        categoryId: z.string().min(1),
        search: z.string().optional(),
        minPrice: majorMoney(z.coerce.number()).optional(),
        maxPrice: majorMoney(z.coerce.number()).optional(),
        freeDelivery: z.enum(["true", "false"]).optional(),
        hasDiscount: z.enum(["true", "false"]).optional(),
    })
    .catchall(z.string().optional());

const RESERVED_PREVIEW_QUERY_KEYS = new Set([
    "categoryId",
    "search",
    "minPrice",
    "maxPrice",
    "freeDelivery",
    "hasDiscount",
    "page",
    "limit",
    "sort",
    "sortBy",
    "order",
]);

const app = adminRouter();

const menuTargetSchema = z.discriminatedUnion("type", [
    z.object({
        type: z.literal("resource"),
        resourceType: z.enum(["page", "category", "collection", "product"]),
        resourceId: z.string().trim().min(1).max(200),
        query: z.string().max(1024).optional(),
    }),
    z.object({
        type: z.literal("system"),
        key: z.enum(NAVIGATION_SYSTEM_KEYS),
    }),
    z.object({ type: z.literal("internal_path"), path: z.string().trim().min(1).max(2048) }),
    z.object({ type: z.literal("external_url"), url: z.string().trim().min(1).max(2048) }),
    z.object({ type: z.literal("label") }),
]);

const menuItemFieldsSchema = z.object({
    label: z.string().trim().min(1).max(100),
    labelMode: z.enum(["custom", "resource"]),
    target: menuTargetSchema,
    openInNewTab: z.boolean().optional(),
    isEnabled: z.boolean().optional(),
});

const flatMenuItemSchema = z.object({
    id: z.string(),
    menuId: z.string(),
    parentId: z.string().nullable(),
    position: z.number().int(),
    label: z.string(),
    labelMode: z.enum(["custom", "resource"]),
    targetType: z.string(),
    targetId: z.string().nullable(),
    targetValue: z.string().nullable(),
    targetQuery: z.string().nullable(),
    openInNewTab: z.boolean(),
    isEnabled: z.boolean(),
    createdAt: z.coerce.date(),
    updatedAt: z.coerce.date(),
});

function encodeCursor(value: Record<string, unknown> | null): string | null {
    if (!value) return null;
    return btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
}

function decodeCursor<T>(value: string | undefined): T | undefined {
    if (!value) return undefined;
    try {
        const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
        const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
        return JSON.parse(atob(padded)) as T;
    } catch {
        throw new ValidationError("Invalid navigation cursor.");
    }
}

// ── Search Navigation Resources ──

const listResourcesRoute = createRoute({
    method: "get",
    path: "/resources",
    tags: ["Admin - Navigation"],
    summary: "Search resources for navigation menu items",
    operationId: "dashboard.navigation.resources_search",
    permission: PERMISSIONS.SETTINGS_HEADER_EDIT,
    when: "Use when finding the page, collection, category or product a menu link should point to.",
    request: {
        query: z.object({
            type: navigationResourceTypeSchema,
            q: z.string().trim().max(100).optional().default(""),
            cursor: z.string().optional(),
            limit: z.coerce.number().int().min(1).max(100).optional().default(20),
            selectedId: z.string().trim().min(1).max(200).optional(),
        }),
    },
    responses: {
        200: jsonResponse("Keyset-paginated navigation resource options", successEnvelope(z.object({
            items: z.array(navigationResourceOptionSchema),
            selected: navigationResourceOptionSchema.nullable(),
            nextCursor: z.string().nullable(),
        }))),
        ...errorResponses,
    },
});

app.openapi(listResourcesRoute, async (c) => {
    const db = c.get("db");
    const query = c.req.valid("query");
    const decodedCursor = query.cursor
        ? navigationResourceCursorSchema.parse(decodeCursor<unknown>(query.cursor))
        : undefined;
    const result = await listNavigationResources(db, {
        type: query.type,
        query: query.q,
        cursor: decodedCursor,
        limit: query.limit,
        selectedId: query.selectedId,
    });
    return ok(c, {
        items: result.items,
        selected: result.selected,
        nextCursor: result.nextCursor
            ? encodeCursor({ name: result.nextCursor.name, id: result.nextCursor.id })
            : null,
    });
});

// ── Preview Dynamic Navigation Product Count ──

const previewProductsRoute = createRoute({
    method: "get",
    path: "/preview-products",
    tags: ["Admin - Navigation"],
    summary: "Preview dynamic navigation product count",
    operationId: "dashboard.navigation.products_preview_count",
    permission: PERMISSIONS.PRODUCTS_VIEW,
    agent: { limits: { response: 16_384 } },
    when: "Use when checking how many products a dynamic menu link would show.",
    request: { query: previewProductsQuerySchema },
    responses: {
        200: jsonResponse("Matching product count", successEnvelope(z.object({
            count: z.number(),
            countIsCapped: z.boolean().openapi({
                description: "More products match than `count` (a lower bound: 1,000; 10,000 at standard capacity).",
            }),
        }))),
        ...errorResponses,
    },
});

app.openapi(previewProductsRoute, async (c) => {
    const db = c.get("db");
    const query = c.req.valid("query") as Record<string, string | number | undefined> & {
        categoryId: string;
        search?: string;
        minPrice?: number;
        maxPrice?: number;
        freeDelivery?: "true" | "false";
        hasDiscount?: "true" | "false";
    };
    const {
        categoryId,
        search,
        minPrice,
        maxPrice,
        freeDelivery,
        hasDiscount,
        ...rawFilters
    } = query;
    const attributeFilters = Object.entries(rawFilters)
        .filter(([key, value]) => (
            !RESERVED_PREVIEW_QUERY_KEYS.has(key)
            && typeof value === "string"
            && value.trim().length > 0
        ))
        .map(([slug, value]) => ({ slug, value: value as string }));

    const result = await getNavigationPreviewProductCount(db, {
        categoryId,
        search,
        minPrice,
        maxPrice,
        freeDelivery,
        hasDiscount,
        attributeFilters,
    });

    return ok(c, result);
});

// ── Normalized Named Menus ──

const listMenusRoute = createRoute({
    method: "get",
    path: "/menus",
    tags: ["Admin - Navigation"],
    summary: "List reusable navigation menus",
    operationId: "dashboard.navigation.menus_list",
    permission: PERMISSIONS.SETTINGS_HEADER_EDIT,
    when: "Use when listing navigation menus (main menu, footer...) to find a menu id.",
    request: {
        query: z.object({
            limit: z.coerce.number().int().min(1).max(100).optional(),
            cursor: z.string().optional(),
            includeTrash: z.enum(["true", "false"]).optional(),
        }),
    },
    responses: {
        200: jsonResponse("Reusable navigation menus", successEnvelope(z.object({
            items: z.array(z.object({
                id: z.string(),
                name: z.string(),
                handle: z.string(),
                revision: z.number().int().positive(),
                publishedRevision: z.number().int().positive().nullable(),
                dependencyRevision: z.number().int().positive(),
                updatedAt: z.coerce.date(),
                deletedAt: z.coerce.date().nullable(),
                itemCount: z.number().int().nonnegative(),
                placementCount: z.number().int().nonnegative(),
            })),
            nextCursor: z.string().nullable(),
        }))),
        ...errorResponses,
    },
});

app.openapi(listMenusRoute, async (c) => {
    const query = c.req.valid("query");
    const cursor = decodeCursor<{ updatedAt: number; id: string }>(query.cursor);
    const result = await listNavigationMenus(c.get("db"), {
        limit: query.limit,
        includeTrash: query.includeTrash === "true",
        cursor: cursor
            ? { updatedAt: new Date(cursor.updatedAt), id: cursor.id }
            : undefined,
    });
    return ok(c, {
        items: result.items,
        nextCursor: encodeCursor(result.nextCursor
            ? { updatedAt: result.nextCursor.updatedAt.getTime(), id: result.nextCursor.id }
            : null),
    });
});

const createMenuRoute = createRoute({
    method: "post",
    path: "/menus",
    tags: ["Admin - Navigation"],
    summary: "Create a reusable navigation menu",
    operationId: "dashboard.navigation.menus_create",
    permission: PERMISSIONS.SETTINGS_HEADER_EDIT,
    when: "Use when creating a new navigation menu (header, footer or another menu).",
    request: {
        body: jsonBody(z.object({
            name: z.string().trim().min(1).max(100),
            handle: z.string().trim().max(80).optional(),
        })),
    },
    responses: {
        200: jsonResponse("Navigation menu created", successEnvelope(z.object({
            menu: z.record(z.string(), z.unknown()),
        }))),
        409: conflictResponse,
        ...errorResponses,
    },
});

app.openapi(createMenuRoute, async (c) => {
    const menu = await createNavigationMenu(c.get("db"), c.req.valid("json"));
    return ok(c, { menu });
});

const getMenuRoute = createRoute({
    method: "get",
    path: "/menus/{menuId}",
    tags: ["Admin - Navigation"],
    summary: "Get one reusable navigation menu",
    operationId: "dashboard.navigation.menus_get",
    permission: PERMISSIONS.SETTINGS_HEADER_EDIT,
    when: "Use when reading one navigation menu.",
    request: { params: z.object({ menuId: z.string().min(1) }) },
    responses: {
        200: jsonResponse("Navigation menu", successEnvelope(z.object({
            menu: z.record(z.string(), z.unknown()),
        }))),
        ...errorResponses,
    },
});

app.openapi(getMenuRoute, async (c) => {
    const { menuId } = c.req.valid("param");
    return ok(c, { menu: await getNavigationMenuAuthority(c.get("db"), menuId) });
});

const updateMenuRoute = createRoute({
    method: "patch",
    path: "/menus/{menuId}",
    tags: ["Admin - Navigation"],
    summary: "Update menu identity with revision protection",
    operationId: "dashboard.navigation.menus_update",
    permission: PERMISSIONS.SETTINGS_HEADER_EDIT,
    agent: { revision: "required" },
    when: "Use when renaming a navigation menu.",
    request: {
        params: z.object({ menuId: z.string().min(1) }),
        body: jsonBody(z.object({
            expectedRevision: z.number().int().positive(),
            name: z.string().trim().min(1).max(100),
            handle: z.string().trim().min(1).max(80),
        })),
    },
    responses: {
        200: jsonResponse("Navigation menu updated", successEnvelope(z.object({
            revision: z.number().int().positive(),
            name: z.string(),
            handle: z.string(),
        }))),
        409: conflictResponse,
        ...errorResponses,
    },
});

app.openapi(updateMenuRoute, async (c) => {
    const { menuId } = c.req.valid("param");
    return ok(c, await updateNavigationMenuMetadata(c.get("db"), menuId, c.req.valid("json")));
});

const trashMenuRoute = createRoute({
    method: "delete",
    path: "/menus/{menuId}",
    tags: ["Admin - Navigation"],
    summary: "Move an unplaced menu to Trash",
    operationId: "dashboard.navigation.menus_trash",
    permission: PERMISSIONS.SETTINGS_HEADER_EDIT,
    agent: { risk: "destructive", revision: "required", limits: { response: 16_384 } },
    when: "Use when moving an unused menu to trash.",
    request: {
        params: z.object({ menuId: z.string().min(1) }),
        body: jsonBody(z.object({
            expectedRevision: z.number().int().positive(),
        })),
    },
    responses: {
        200: jsonResponse("Menu moved to Trash", successEnvelope(z.object({
            revision: z.number().int().positive(),
        }))),
        409: conflictResponse,
        ...errorResponses,
    },
});

app.openapi(trashMenuRoute, async (c) => {
    const { menuId } = c.req.valid("param");
    const result = await trashNavigationMenu(c.get("db"), menuId, c.req.valid("json"));

    return ok(c, result);
});

const restoreMenuRoute = createRoute({
    method: "post",
    path: "/menus/{menuId}/restore",
    tags: ["Admin - Navigation"],
    summary: "Restore a menu from Trash",
    operationId: "dashboard.navigation.menus_restore",
    permission: PERMISSIONS.SETTINGS_HEADER_EDIT,
    agent: { revision: "required" },
    when: "Use when bringing a trashed menu back.",
    request: {
        params: z.object({ menuId: z.string().min(1) }),
        body: jsonBody(z.object({
            expectedRevision: z.number().int().positive(),
        })),
    },
    responses: {
        200: jsonResponse("Menu restored", successEnvelope(z.object({
            revision: z.number().int().positive(),
        }))),
        409: conflictResponse,
        ...errorResponses,
    },
});

app.openapi(restoreMenuRoute, async (c) => {
    const { menuId } = c.req.valid("param");
    const result = await restoreNavigationMenu(c.get("db"), menuId, c.req.valid("json"));

    return ok(c, result);
});

const listMenuItemsRoute = createRoute({
    method: "get",
    path: "/menus/{menuId}/items",
    tags: ["Admin - Navigation"],
    summary: "List one parent page of menu items",
    operationId: "dashboard.navigation.items_list",
    permission: PERMISSIONS.SETTINGS_HEADER_EDIT,
    when: "Use when listing the links of a menu, one level at a time.",
    request: {
        params: z.object({ menuId: z.string().min(1) }),
        query: z.object({
            parentId: z.string().optional(),
            limit: z.coerce.number().int().min(1).max(100).optional(),
            cursor: z.string().optional(),
        }),
    },
    responses: {
        200: jsonResponse("Paged menu items", successEnvelope(z.object({
            items: z.array(z.object({
                item: flatMenuItemSchema,
                childCount: z.number().int().nonnegative(),
                /** The linked page, product, category or collection's name; null for other links or a missing one. */
                targetTitle: z.string().nullable(),
            })),
            nextCursor: z.string().nullable(),
        }))),
        ...errorResponses,
    },
});

app.openapi(listMenuItemsRoute, async (c) => {
    const { menuId } = c.req.valid("param");
    const query = c.req.valid("query");
    const cursor = decodeCursor<{ position: number; id: string }>(query.cursor);
    const result = await listNavigationMenuItems(c.get("db"), menuId, {
        parentId: query.parentId || null,
        limit: query.limit,
        cursor,
    });
    return ok(c, {
        items: result.items,
        nextCursor: encodeCursor(result.nextCursor),
    });
});

const searchMenuItemsRoute = createRoute({
    method: "get",
    path: "/menus/{menuId}/search",
    tags: ["Admin - Navigation"],
    summary: "Search a large menu and include its ancestors",
    operationId: "dashboard.navigation.items_search",
    permission: PERMISSIONS.SETTINGS_HEADER_EDIT,
    when: "Use when finding a link inside a large menu.",
    request: {
        params: z.object({ menuId: z.string().min(1) }),
        query: z.object({
            q: z.string().trim().min(2).max(100),
            limit: z.coerce.number().int().min(1).max(100).optional(),
        }),
    },
    responses: {
        200: jsonResponse("Matching menu items with ancestor context", successEnvelope(z.object({
            items: z.array(z.object({
                item: flatMenuItemSchema,
                childCount: z.number().int().nonnegative(),
                isMatch: z.boolean(),
            })),
        }))),
        ...errorResponses,
    },
});

app.openapi(searchMenuItemsRoute, async (c) => {
    const { menuId } = c.req.valid("param");
    const query = c.req.valid("query");
    return ok(c, await searchNavigationMenuItems(c.get("db"), menuId, {
        query: query.q,
        limit: query.limit,
    }));
});

const getMenuItemRoute = createRoute({
    method: "get",
    path: "/menus/{menuId}/items/{itemId}",
    tags: ["Admin - Navigation"],
    summary: "Get one menu item",
    operationId: "dashboard.navigation.items_get",
    permission: PERMISSIONS.SETTINGS_HEADER_EDIT,
    when: "Use when reading one menu link.",
    request: { params: z.object({ menuId: z.string().min(1), itemId: z.string().min(1) }) },
    responses: {
        200: jsonResponse("Menu item", successEnvelope(z.object({
            item: flatMenuItemSchema,
            childCount: z.number().int().nonnegative(),
        }))),
        ...errorResponses,
    },
});

app.openapi(getMenuItemRoute, async (c) => {
    const { menuId, itemId } = c.req.valid("param");
    return ok(c, await getNavigationMenuItemAuthority(c.get("db"), menuId, itemId));
});

const getMenuMoveOptionsRoute = createRoute({
    method: "get",
    path: "/menus/{menuId}/items/{itemId}/move-options",
    tags: ["Admin - Navigation"],
    summary: "Get depth-safe exact move choices for one menu item",
    operationId: "dashboard.navigation.items_move_options",
    permission: PERMISSIONS.SETTINGS_HEADER_EDIT,
    when: "Use when finding the valid places a menu link can move to.",
    request: {
        params: z.object({ menuId: z.string().min(1), itemId: z.string().min(1) }),
        query: z.object({
            q: z.string().trim().min(2).max(100).optional(),
            limit: z.coerce.number().int().min(1).max(100).optional(),
            parentId: z.string().min(1).optional(),
            topLevel: z.enum(["true"]).optional(),
        }).refine((value) => !(value.parentId && value.topLevel), {
            message: "Choose one parent location.",
        }),
    },
    responses: {
        200: jsonResponse("Move context and bounded parent choices", successEnvelope(z.object({
            item: z.object({
                id: z.string(),
                label: z.string(),
                parentId: z.string().nullable(),
            }),
            subtreeDepth: z.number().int().positive(),
            currentPosition: z.number().int().positive(),
            selectedParentId: z.string().nullable(),
            positionCount: z.number().int().positive(),
            parents: z.array(z.object({
                id: z.string(),
                label: z.string(),
                pathLabel: z.string(),
                resultingLevel: z.number().int().min(2).max(3),
                childCount: z.number().int().nonnegative(),
            })),
        }))),
        ...errorResponses,
    },
});

app.openapi(getMenuMoveOptionsRoute, async (c) => {
    const { menuId, itemId } = c.req.valid("param");
    const query = c.req.valid("query");
    return ok(c, await getNavigationMenuMoveOptions(c.get("db"), menuId, itemId, {
        query: query.q,
        limit: query.limit,
        selectedParentId: query.topLevel ? null : query.parentId,
    }));
});

const createMenuItemRoute = createRoute({
    method: "post",
    path: "/menus/{menuId}/items",
    tags: ["Admin - Navigation"],
    summary: "Add one menu item",
    operationId: "dashboard.navigation.items_create",
    permission: PERMISSIONS.SETTINGS_HEADER_EDIT,
    agent: { revision: "required" },
    when: "Use when adding a link to a menu (main menu, header, footer): a page, collection, category, product or URL.",
    request: {
        params: z.object({ menuId: z.string().min(1) }),
        body: jsonBody(menuItemFieldsSchema.extend({
            expectedRevision: z.number().int().positive(),
            parentId: z.string().nullable().optional(),
        })),
    },
    responses: {
        200: jsonResponse("Menu item created", successEnvelope(z.object({
            item: z.unknown(),
            revision: z.number().int().positive(),
        }))),
        409: conflictResponse,
        ...errorResponses,
    },
});

app.openapi(createMenuItemRoute, async (c) => {
    const { menuId } = c.req.valid("param");
    return ok(c, await createNavigationMenuItem(c.get("db"), menuId, c.req.valid("json")));
});

const updateMenuItemRoute = createRoute({
    method: "patch",
    path: "/menus/{menuId}/items/{itemId}",
    tags: ["Admin - Navigation"],
    summary: "Update one menu item",
    operationId: "dashboard.navigation.items_update",
    permission: PERMISSIONS.SETTINGS_HEADER_EDIT,
    agent: { revision: "required" },
    when: "Use when renaming a menu link or changing where it points.",
    request: {
        params: z.object({ menuId: z.string().min(1), itemId: z.string().min(1) }),
        body: jsonBody(menuItemFieldsSchema.extend({
            expectedRevision: z.number().int().positive(),
        })),
    },
    responses: {
        200: jsonResponse("Menu item updated", successEnvelope(z.object({
            item: z.unknown(),
            revision: z.number().int().positive(),
        }))),
        409: conflictResponse,
        ...errorResponses,
    },
});

app.openapi(updateMenuItemRoute, async (c) => {
    const { menuId, itemId } = c.req.valid("param");
    return ok(c, await updateNavigationMenuItem(c.get("db"), menuId, itemId, c.req.valid("json")));
});

const moveMenuItemRoute = createRoute({
    method: "post",
    path: "/menus/{menuId}/items/{itemId}/move",
    tags: ["Admin - Navigation"],
    summary: "Move one menu item by stable destination identity",
    operationId: "dashboard.navigation.items_move",
    permission: PERMISSIONS.SETTINGS_HEADER_EDIT,
    agent: { revision: "required" },
    when: "Use when moving a menu link to another position or parent.",
    request: {
        params: z.object({ menuId: z.string().min(1), itemId: z.string().min(1) }),
        body: jsonBody(z.object({
            expectedRevision: z.number().int().positive(),
            parentId: z.string().nullable().optional(),
            beforeId: z.string().optional(),
            afterId: z.string().optional(),
            index: z.number().int().min(0).max(9_999).optional(),
        })),
    },
    responses: {
        200: jsonResponse("Menu item moved", successEnvelope(z.object({
            revision: z.number().int().positive(),
        }))),
        409: conflictResponse,
        ...errorResponses,
    },
});

app.openapi(moveMenuItemRoute, async (c) => {
    const { menuId, itemId } = c.req.valid("param");
    return ok(c, await moveNavigationMenuItem(c.get("db"), menuId, itemId, c.req.valid("json")));
});

const deleteMenuItemRoute = createRoute({
    method: "delete",
    path: "/menus/{menuId}/items/{itemId}",
    tags: ["Admin - Navigation"],
    summary: "Delete one menu item subtree",
    operationId: "dashboard.navigation.items_delete",
    permission: PERMISSIONS.SETTINGS_HEADER_EDIT,
    agent: { risk: "destructive", revision: "required", limits: { response: 16_384 } },
    when: "Use when removing a menu link and its sub-links.",
    request: {
        params: z.object({ menuId: z.string().min(1), itemId: z.string().min(1) }),
        body: jsonBody(z.object({
            expectedRevision: z.number().int().positive(),
        })),
    },
    responses: {
        200: jsonResponse("Menu item subtree deleted", successEnvelope(z.object({
            deletedCount: z.number().int().positive(),
            revision: z.number().int().positive(),
        }))),
        409: conflictResponse,
        ...errorResponses,
    },
});

app.openapi(deleteMenuItemRoute, async (c) => {
    const { menuId, itemId } = c.req.valid("param");
    const { expectedRevision } = c.req.valid("json");
    return ok(c, await deleteNavigationMenuItem(c.get("db"), menuId, itemId, expectedRevision));
});

const publishMenuRoute = createRoute({
    method: "post",
    path: "/menus/{menuId}/publish",
    tags: ["Admin - Navigation"],
    summary: "Publish an immutable menu revision",
    operationId: "dashboard.navigation.menus_publish",
    permission: PERMISSIONS.SETTINGS_HEADER_EDIT,
    agent: { revision: "required" },
    when: "Use when menu link changes should go live on the storefront.",
    request: {
        params: z.object({ menuId: z.string().min(1) }),
        body: jsonBody(z.object({
            expectedRevision: z.number().int().positive(),
        })),
    },
    responses: {
        200: jsonResponse("Menu published", successEnvelope(z.object({
            revision: z.number().int().positive(),
            publishedRevision: z.number().int().positive(),
            itemCount: z.number().int().nonnegative(),
            checksum: z.string(),
        }))),
        409: conflictResponse,
        ...errorResponses,
    },
});

app.openapi(publishMenuRoute, async (c) => {
    const { menuId } = c.req.valid("param");
    const result = await publishNavigationMenu(c.get("db"), menuId, {
        ...c.req.valid("json"),
        publishedBy: requestActorId(c),
    });

    return ok(c, result);
});

const listMenuPublicationsRoute = createRoute({
    method: "get",
    path: "/menus/{menuId}/publications",
    tags: ["Admin - Navigation"],
    summary: "List immutable menu publications",
    operationId: "dashboard.navigation.publications_list",
    permission: PERMISSIONS.SETTINGS_HEADER_EDIT,
    when: "Use when listing a menu's published versions.",
    request: {
        params: z.object({ menuId: z.string().min(1) }),
        query: z.object({
            limit: z.coerce.number().int().min(1).max(100).optional(),
            cursor: z.coerce.number().int().positive().optional(),
        }),
    },
    responses: {
        200: jsonResponse("Published menu history", successEnvelope(z.object({
            items: z.array(z.object({
                menuId: z.string(),
                revision: z.number().int().positive(),
                publishedAt: z.coerce.date(),
                publishedBy: z.string().nullable(),
                itemCount: z.number().int().nonnegative(),
                checksum: z.string(),
            })),
            nextCursor: z.number().int().positive().nullable(),
        }))),
        ...errorResponses,
    },
});

app.openapi(listMenuPublicationsRoute, async (c) => {
    const { menuId } = c.req.valid("param");
    const query = c.req.valid("query");
    return ok(c, await listNavigationMenuPublications(c.get("db"), menuId, {
        limit: query.limit,
        beforeRevision: query.cursor,
    }));
});

const rollbackMenuRoute = createRoute({
    method: "post",
    path: "/menus/{menuId}/rollback",
    tags: ["Admin - Navigation"],
    summary: "Restore a publication as a new immutable menu revision",
    operationId: "dashboard.navigation.menus_rollback",
    permission: PERMISSIONS.SETTINGS_HEADER_EDIT,
    agent: { revision: "required" },
    when: "Use when a menu should go back to an earlier published version.",
    request: {
        params: z.object({ menuId: z.string().min(1) }),
        body: jsonBody(z.object({
            expectedRevision: z.number().int().positive(),
            sourceRevision: z.number().int().positive(),
        })),
    },
    responses: {
        200: jsonResponse("Menu revision restored and republished", successEnvelope(z.object({
            revision: z.number().int().positive(),
            publishedRevision: z.number().int().positive(),
            sourceRevision: z.number().int().positive(),
            itemCount: z.number().int().nonnegative(),
            checksum: z.string(),
        }))),
        409: conflictResponse,
        ...errorResponses,
    },
});

app.openapi(rollbackMenuRoute, async (c) => {
    const { menuId } = c.req.valid("param");
    const result = await rollbackNavigationMenu(c.get("db"), menuId, {
        ...c.req.valid("json"),
        publishedBy: requestActorId(c),
    });

    return ok(c, result);
});

/** Every slot the theme offers, used or not: agents and the dashboard find one before placing a menu. */
const placementSlotsSchema = z.array(z.object({
    surface: z.string(),
    slot: z.string(),
    repeatable: z.boolean(),
    maxPositions: z.number().int().positive(),
    maxDepth: z.number().int().positive(),
    maxItems: z.number().int().positive(),
}));
const placementSlotChoices = NAVIGATION_PLACEMENT_SLOTS
    .map((definition) => `${definition.surface}.${definition.slot} (${definition.maxPositions === 1 ? "one menu" : `up to ${definition.maxPositions} menus at positions 0-${definition.maxPositions - 1}`})`)
    .join(", ");

const placementManifestRoute = createRoute({
    method: "get",
    path: "/placements",
    tags: ["Admin - Navigation"],
    summary: "Get current navigation placement manifest",
    operationId: "dashboard.navigation.placements_manifest",
    permission: PERMISSIONS.SETTINGS_HEADER_EDIT,
    when: "Use when reading the current menu placements of the theme.",
    responses: {
        200: jsonResponse("Navigation placements", successEnvelope(z.object({
            placements: z.array(z.record(z.string(), z.unknown())),
            slots: placementSlotsSchema,
        }))),
        ...errorResponses,
    },
});

app.openapi(placementManifestRoute, async (c) => {
    return ok(c, {
        placements: await getNavigationPlacementManifest(c.get("db")),
        slots: NAVIGATION_PLACEMENT_SLOTS,
    });
});

const listPlacementSettingsRoute = createRoute({
    method: "get",
    path: "/placement-settings",
    tags: ["Admin - Navigation"],
    summary: "List navigation placement settings",
    operationId: "dashboard.navigation.placements_list",
    permission: PERMISSIONS.SETTINGS_HEADER_EDIT,
    when: "Use when asked which menu sits in the header, footer and other theme slots.",
    responses: {
        200: jsonResponse("Navigation placement settings", successEnvelope(z.object({
            placements: z.array(z.record(z.string(), z.unknown())),
            slots: placementSlotsSchema,
        }))),
        ...errorResponses,
    },
});

app.openapi(listPlacementSettingsRoute, async (c) => {
    return ok(c, {
        placements: await listNavigationPlacements(c.get("db")),
        slots: NAVIGATION_PLACEMENT_SLOTS,
    });
});

const savePlacementRoute = createRoute({
    method: "put",
    path: "/placements/{placementId}",
    tags: ["Admin - Navigation"],
    summary: "Create or update one navigation placement with CAS",
    operationId: "dashboard.navigation.placements_save",
    permission: PERMISSIONS.SETTINGS_HEADER_EDIT,
    // Where a menu shows stays the merchant's choice: no app, first-party included,
    // places one (write_navigation reaches menus only; agents ignore the tier).
    agent: { stability: "internal", revision: "required" },
    when: "Use when choosing which menu shows in a theme slot (header, footer).",
    request: {
        params: z.object({ placementId: z.string().trim().min(1).max(160) }),
        body: jsonBody(z.object({
            expectedRevision: z.number().int().nonnegative().openapi({
                description: "The placement's revision from placements_list; 0 to create a placement under a new id (`footer-column-3`).",
                example: 0,
            }),
            surface: z.enum(NAVIGATION_PLACEMENT_SURFACES).describe(`The theme slot's surface; with slot, one of: ${placementSlotChoices}.`),
            slot: z.enum(NAVIGATION_PLACEMENT_SLOT_NAMES).describe(`The theme slot; with surface, one of: ${placementSlotChoices}.`),
            position: z.number().int().nonnegative().openapi({ description: "Where in the slot it goes, from 0 (first).", example: 0 }),
            menuId: z.string().trim().min(1).max(200),
            labelOverride: z.string().trim().max(100).nullable().optional(),
            isEnabled: z.boolean().optional(),
        })),
    },
    responses: {
        200: jsonResponse("Navigation placement saved", successEnvelope(z.object({
            placement: z.record(z.string(), z.unknown()),
        }))),
        409: conflictResponse,
        ...errorResponses,
    },
});

app.openapi(savePlacementRoute, async (c) => {
    const { placementId } = c.req.valid("param");
    const result = await saveNavigationPlacement(c.get("db"), {
        id: placementId,
        ...c.req.valid("json"),
    });

    return ok(c, result);
});

export { app as adminNavigationRoutes };
