import { OpenAPIHono, z } from "@hono/zod-openapi";
import { createRoute } from "../openapi/route";

import { analytics } from "@scalius/database/schema";
import { and, eq, isNull } from "drizzle-orm";
import { deps } from "@scalius/core/cache-deps";
import { SCRIPT_CONSENT_TYPES } from "@scalius/shared/tracking-consent";
import { ok } from "../utils/api-response";
import { errorResponses, jsonResponse, successEnvelope } from "../schemas/responses";
import {
  normalizeCloudflareWebAnalyticsConfig,
  processAnalyticsScript,
  shouldInjectAnalyticsScript,
  shouldUsePartytown
} from "@scalius/core/modules/analytics/browser";

const app = new OpenAPIHono<{ Bindings: Env }>();

// GET /analytics/configurations — get active analytics configurations
const getConfigurationsRoute = createRoute({
  agent: {
    exposure: "excluded",
    principals: ["internal"],
    reason: "Processed analytics snippets and trusted custom browser code are rendering infrastructure, not structured agent data.",
  },
  method: "get",
  path: "/configurations",
  tags: ["Analytics"],
  summary: "Get active analytics configurations",
  responses: {
    200: jsonResponse("Active analytics configurations", successEnvelope(z.object({
      analytics: z.array(z.object({
        id: z.string(),
        type: z.string(),
        config: z.string(),
        usePartytown: z.boolean(),
        location: z.string(),
        consentType: z.enum(SCRIPT_CONSENT_TYPES).nullable(),
      }).passthrough()),
    }))),
    500: errorResponses[500],
  }
});

app.openapi(getConfigurationsRoute, async (c) => {
  const db = c.get("db");
  deps.analytics();
  const activeAnalyticsScriptsFromDB = await db
    .select({
      id: analytics.id,
      type: analytics.type,
      config: analytics.config,
      isActive: analytics.isActive,
      usePartytown: analytics.usePartytown,
      location: analytics.location,
      consentType: analytics.consentType,
    })
    .from(analytics)
    .where(and(eq(analytics.isActive, true), isNull(analytics.deletedAt)))
    .all();

  const processedScripts = activeAnalyticsScriptsFromDB
    .filter(shouldInjectAnalyticsScript)
    .map((script) => {
      let processedConfig = script.type === "cloudflare_web_analytics"
        ? normalizeCloudflareWebAnalyticsConfig(script.config)
        : script.config;
      const processedScript = { ...script, config: processedConfig };
      if (shouldUsePartytown(processedScript)) {
        processedConfig = processAnalyticsScript(processedScript);
      }
      return {
        id: script.id,
        type: script.type,
        config: processedConfig,
        usePartytown: script.usePartytown,
        location: script.location,
        consentType: script.consentType,
      };
    });

  return ok(c, { analytics: processedScripts });
});

export { app as analyticsRoutes };
