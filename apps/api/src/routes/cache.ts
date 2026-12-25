import { OpenAPIHono } from "@hono/zod-openapi";
import { createRoute } from "../openapi/route";

import { getDb } from "@scalius/database/client";
import { advanceCacheDeps } from "@scalius/database/cache-dep-writes";
import { ok } from "../utils/api-response";
import { errorResponses, jsonResponse, messageResponse } from "../schemas/responses";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = new OpenAPIHono<{ Bindings: Env }>();

const refreshRoute = createRoute({
  method: "post",
  path: "/clear",
  tags: ["Cache"],
  summary: "Refresh the storefront",
  description:
    "Invalidates all public pages through the store dependency clock. Normal writes invalidate their affected data automatically.",
  operationId: "dashboard.cache.purge_all",
  // =============================================
  // Settings API (SENSITIVE)
  // =============================================
  permission: PERMISSIONS.SETTINGS_CACHE_MANAGE,
  agent: { stability: "internal", limits: { request: 16_384, response: 8192 } },
  when: "Use when the merchant insists the storefront shows stale content after a change; refreshes every public page.",
  responses: { 200: jsonResponse("Public store dependency advanced", messageResponse), ...errorResponses },
});

app.openapi(refreshRoute, async (c) => {
  const db = getDb(c.env);
  await advanceCacheDeps(db, ["store"]);
  return ok(c, { message: "Store refreshed" });
});

export { app as cacheControlRoutes };
