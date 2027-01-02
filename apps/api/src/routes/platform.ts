// apps/api/src/routes/platform.ts
// Public platform origins. The storefront Worker and the dashboard read this at
// request time instead of carrying their own URL configuration.
import { OpenAPIHono, z } from "@hono/zod-openapi";
import { createRoute } from "../openapi/route";
import { getPlatformSettings } from "@scalius/core/modules/platform";
import { CHAT_EXTENSION_ORIGIN } from "@scalius/shared/chat-extension";
import { ok } from "../utils/api-response";
import { jsonResponse, successEnvelope } from "../schemas/responses";

const app = new OpenAPIHono<{ Bindings: Env }>();

const publicPlatformConfigSchema = z.object({
  storefrontUrl: z.string(),
  apiUrl: z.string(),
  /** May carry a path prefix when the dashboard is served below a host root. */
  dashboardUrl: z.string(),
  mediaUrl: z.string(),
  /** Opt-in automation contracts. Dashboard sign-in verifies handoff tokens with these. */
  setupTokenRequired: z.boolean(),
  identityHandoff: z.object({
    enabled: z.boolean(),
    issuer: z.string(),
    audience: z.string(),
    jwksUrl: z.string(),
    localLoginDisabled: z.boolean(),
    /** What the sign-in page shows anybody: the service's name and where signing in begins. */
    name: z.string(),
    signInUrl: z.string(),
  }),
});

const getPlatformRoute = createRoute({
  method: "get",
  path: "/",
  operationId: "storefront.platform.get",
  agent: { limits: { request: 16_384, response: 8192 } },
  when: "Use when reading the store's public web addresses.",
  tags: ["Platform"],
  summary: "Get the public origins of this deployment",
  responses: { 200: jsonResponse("Public platform origins", successEnvelope(publicPlatformConfigSchema)) },
  onlyErrors: [500],
});

app.openapi(getPlatformRoute, async (c) => {
  // The Worker-entry mirror is a per-colo hint (up to 60 s old). Origin changes must be
  // visible on this configuration read immediately after a successful save.
  const platform = await getPlatformSettings(c.get("db"));
  c.header("Cache-Control", "no-store");
  c.header("Cloudflare-CDN-Cache-Control", "no-store");
  // The chat extension reads these public addresses to ask staff for access to exactly those hosts.
  if (c.req.header("Origin") === CHAT_EXTENSION_ORIGIN) c.header("Access-Control-Allow-Origin", CHAT_EXTENSION_ORIGIN);
  return ok(c, {
    storefrontUrl: platform.storefrontUrl,
    apiUrl: platform.apiUrl,
    dashboardUrl: platform.dashboardUrl,
    mediaUrl: platform.mediaUrl,
    setupTokenRequired: platform.setupTokenRequired,
    identityHandoff: { ...platform.identityHandoff },
  });
});

export { app as platformRoutes };
