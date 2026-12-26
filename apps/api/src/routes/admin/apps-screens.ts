// The document of an app's full screen (`admin.screens`,
// packages/shared/src/plugins/screens.ts): the app's built script and
// stylesheet in the store's own page, served for the dashboard's frame alone.
// Its policy seals it wherever it is opened: an opaque origin without the
// dashboard's cookies, no network, pictures only from the store's media.
//
//   GET /api/v1/admin/apps/{id}/screens/{screen}
//
// The dashboard's page around the frame (apps/admin-v2, components/admin/app-screen)
// makes the calls. Registered by apps.ts.
import { z, type OpenAPIHono } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { getActivePluginInstallation } from "@scalius/core/modules/plugins";
import { resolveMediaUrl } from "@scalius/shared/media-url";
import { PLUGIN_ID_PATTERN, PLUGIN_URL_NAME_PATTERN } from "@scalius/shared/plugins";
import { checkPluginAsset } from "@scalius/shared/plugins/assets";
import { screenFrameDocument, screenScriptFile, screenStyleFile } from "@scalius/shared/plugins/screens";
import { installedPluginAsset } from "../../plugins/listing";
import { staffInApp } from "../../plugins/staff-in-app";
import { ForbiddenError, NotFoundError, ServiceUnavailableError } from "../../utils/api-error";
import { errorResponses, serviceUnavailableResponse } from "../../schemas/responses";

const screenRoute = createRoute({
  method: "get",
  path: "/{id}/screens/{screen}",
  operationId: "dashboard.apps.screen_get",
  // What an app's pages need; the calls the screen makes are each checked by the route they reach.
  permission: { permission: PERMISSIONS.APPS_VIEW, orOfApp: true },
  agent: {
    exposure: "excluded",
    reason: "The document of an app's full screen, for the dashboard's sealed frame; agents call the app's routes and the stable API instead.",
    stability: "internal",
  },
  tags: ["Admin - Apps"],
  summary: "Read the document of an app's full screen",
  description: "The app's own script and stylesheet in a page of the store, whose policy gives it an opaque origin and no network. Needs apps.view, or a right of the app that opens the screen, and the scope's staff permission when the screen names one.",
  request: {
    params: z.object({
      id: z.string().regex(PLUGIN_ID_PATTERN).openapi({ description: "The app's id (vendor.name)." }),
      screen: z.string().regex(PLUGIN_URL_NAME_PATTERN).openapi({ description: "The screen's id in the manifest." }),
    }),
  },
  responses: {
    200: { description: "The document", content: { "text/html": { schema: z.string() } } },
    ...errorResponses,
    503: serviceUnavailableResponse,
  },
});

export function registerAppScreenRoutes(app: OpenAPIHono<{ Bindings: Env }>): void {
  app.openapi(screenRoute, async (c) => {
    const { id, screen: screenId } = c.req.valid("param");
    const installation = await getActivePluginInstallation(c.get("db"), id);
    const screen = installation?.grant ? installation.manifest.admin.screens.find((entry) => entry.id === screenId) : undefined;
    if (!installation || !screen) throw new NotFoundError("This app has no such screen.");
    if (!staffInApp(installation, c.get("adminPermissions")).opens(screen, "GET")) {
      throw new ForbiddenError("You do not have permission to perform this action.");
    }
    const read = async (path: string, role: "screen-script" | "screen-style") => {
      const file = await installedPluginAsset(c.env, installation, path);
      // A bundled app whose installed version is not the deployed one: its manifest and files belong to different releases.
      if (!file || !file.deployed || checkPluginAsset(path, file.bytes, role) !== null) throw new ServiceUnavailableError("The app's screen is not available now. Try again in a few seconds.");
      return new TextDecoder().decode(file.bytes);
    };
    const [code, css] = await Promise.all([read(screenScriptFile(screen.id), "screen-script"), read(screenStyleFile(screen.id), "screen-style")]);
    const media = resolveMediaUrl("image", c.env.CDN_DOMAIN_URL);
    const { html, policy } = await screenFrameDocument({ title: screen.title, code, css, mediaOrigin: URL.canParse(media) ? new URL(media).origin : null });
    return new Response(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": policy,
        "Cache-Control": "private, no-store",
        "Referrer-Policy": "no-referrer",
      },
    });
  });
}
