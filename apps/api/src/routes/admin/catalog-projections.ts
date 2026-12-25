// Admin: rebuild the catalogue projections (product_buyer_state and
// product_facet_values) from their sources. Every product, SKU and stock
// write keeps them current in its own batch; this heals drift and fills
// them the first time (a release that adds them runs it once before the
// readers depend on them). The nightly cron queues the same rebuild.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import {
    CATALOG_PROJECTION_REBUILD_DEFAULT_LIMIT,
    CATALOG_PROJECTION_REBUILD_MAX_LIMIT,
    rebuildCatalogProjections,
} from "@scalius/core/modules/products";

import { maintainDerivedProjections } from "../../scheduled/derived-projections";
import { ok } from "../../utils/api-response";
import { errorResponses, jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

const rebuildRoute = createRoute({
    method: "post",
    path: "/projections/rebuild",
    operationId: "dashboard.catalog_projections.rebuild",
    permission: PERMISSIONS.PRODUCTS_EDIT,
    // Maintenance, not a merchant intent: the nightly cron queues the same rebuild.
    agent: { stability: "internal", batch: "forbidden" },
    when: "Use when product listings, filters or counts look wrong after a bulk change: recomputes the stored catalogue projections.",
    tags: ["Admin - Catalog"],
    summary: "Rebuild the catalogue listing projections",
    description:
        "Recomputes the stored buyer state and facet rows of the next `limit` products after `afterProductId` "
        + "(product id order). Send `{}` to start, then call again with the returned cursor until `done`; the "
        + "database triggers invalidate rebuilt rows. Stock and checkout are unaffected.",
    request: {
        body: jsonBody(z.object({
            afterProductId: z.string().trim().min(1).max(180).nullable().optional()
                .openapi({ description: "Cursor from the previous call; omit or null to start." }),
            limit: z.number().int().min(1).max(CATALOG_PROJECTION_REBUILD_MAX_LIMIT).optional()
                .openapi({ description: `Products this call recomputes (default ${CATALOG_PROJECTION_REBUILD_DEFAULT_LIMIT}).` }),
        }).strict()),
    },
    responses: {
        200: jsonResponse("One rebuild chunk committed", successEnvelope(z.object({
            processed: z.number().int().nonnegative(),
            nextAfterProductId: z.string().nullable(),
            done: z.boolean(),
        }))),
        ...errorResponses,
    },
});

app.openapi(rebuildRoute, async (c) => {
    const body = c.req.valid("json");
    const result = await rebuildCatalogProjections(c.get("db"), {
        afterProductId: body.afterProductId ?? null,
        limit: body.limit,
    });
    // Rebuilt rows are buyer-visible (listings, counts, sitemaps).

    return ok(c, result);
});

const checked = z.object({ drift: z.number().int().nonnegative(), repaired: z.boolean() });
const derivedRoute = createRoute({
    method: "post",
    path: "/projections/derived",
    operationId: "dashboard.derived_projections.maintain",
    permission: PERMISSIONS.ANALYTICS_EDIT,
    // Projection drift repair; nightly maintenance runs the sampled check.
    agent: { stability: "internal", batch: "forbidden" },
    when: "Use when analytics or recommendations look out of date: checks, repairs or rebuilds the derived order projections.",
    tags: ["Admin - Catalog"],
    summary: "Check, repair or rebuild the derived order projections",
    description:
        "Seals finished analytics days, then compares the analytics facts and sealed days, recommendation order "
        + "pairs, inbox counters and discount code uses with their sources and rewrites what differs. `rebuild` recomputes the next 500 "
        + "orders after `afterOrderId` instead of a sample: call again with the returned cursor until `done`.",
    request: {
        body: jsonBody(z.object({
            rebuild: z.boolean().optional(),
            afterOrderId: z.string().trim().min(1).max(180).nullable().optional(),
        }).strict()),
    },
    responses: {
        200: jsonResponse("Projections checked", successEnvelope(z.object({
            sealedDays: z.number().int().nonnegative(),
            analytics: checked, recommendations: checked, inbox: checked, discountUses: checked,
            nextAfterOrderId: z.string().nullable().optional(),
            done: z.boolean().optional(),
        }))),
        ...errorResponses,
    },
});

app.openapi(derivedRoute, async (c) => {
    const body = c.req.valid("json");
    return ok(c, await maintainDerivedProjections(c.get("db"), { rebuild: body.rebuild, afterOrderId: body.afterOrderId ?? null }));
});

export { app as adminCatalogProjectionRoutes };
