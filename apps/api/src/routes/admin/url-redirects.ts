// URL redirects (Online store -> Navigation -> URL redirects): list, add and
// delete. A product's URL handle change writes its own (products routes); an
// app manages them through `url_redirects.*` (resources-seo.ts).
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import {
  createUrlRedirect,
  deleteUrlRedirect,
  listUrlRedirects,
  URL_REDIRECT_LIST_MAX,
  URL_REDIRECT_PATH_MAX,
} from "@scalius/core/modules/products";
import { ok, created } from "../../utils/api-response";
import { conflictResponse, errorResponses, jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();
const TAGS = ["Admin - URL redirects"];

const UrlRedirectResource = z.object({
  id: z.string(),
  fromPath: z.string().openapi({ description: "The old address, a path on the store (/products/old-name)." }),
  toPath: z.string().openapi({ description: "Where it leads, a path on the store." }),
  revision: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
}).openapi("UrlRedirect");

app.openapi(createRoute({
  method: "get",
  path: "/",
  operationId: "dashboard.url_redirects.list",
  // =============================================
  // Navigation API
  // =============================================
  // URL redirects sit with the menus (Online store -> Navigation) and with
  // the SEO settings: either permission manages them.
  permission: { anyOf: [PERMISSIONS.SETTINGS_HEADER_EDIT, PERMISSIONS.SETTINGS_SEO_EDIT] },
  when: "Use when checking which old store addresses lead elsewhere.",
  tags: TAGS,
  summary: "List URL redirects",
  description: `The newest ${URL_REDIRECT_LIST_MAX} redirects, optionally those whose old or new path contains \`search\`; \`truncated\` says more exist.`,
  request: { query: z.object({ search: z.string().trim().max(URL_REDIRECT_PATH_MAX).optional() }) },
  responses: {
    200: jsonResponse("URL redirects", successEnvelope(z.object({ redirects: z.array(UrlRedirectResource), truncated: z.boolean() }))),
    ...errorResponses,
  },
}), async (c) => ok(c, await listUrlRedirects(c.get("db"), { search: c.req.valid("query").search })));

app.openapi(createRoute({
  method: "post",
  path: "/",
  operationId: "dashboard.url_redirects.create",
  permission: { anyOf: [PERMISSIONS.SETTINGS_HEADER_EDIT, PERMISSIONS.SETTINGS_SEO_EDIT] },
  when: "Use when an old link or store address (a renamed product, a removed page) should go to a new one.",
  tags: TAGS,
  summary: "Add a URL redirect",
  description: "Makes an old store address lead to another. A target that itself redirects is followed (one hop), redirects that led to the old address now lead to the new one, and an existing redirect from the same address is re-pointed.",
  request: {
    body: jsonBody(z.object({
      fromPath: z.string().trim().min(1).max(2048),
      toPath: z.string().trim().min(1).max(2048),
    }).strict()),
  },
  responses: {
    201: jsonResponse("The redirect", successEnvelope(z.object({ redirect: UrlRedirectResource }))),
    ...errorResponses,
    409: conflictResponse,
  },
}), async (c) => created(c, { redirect: await createUrlRedirect(c.get("db"), c.req.valid("json")) }));

app.openapi(createRoute({
  method: "delete",
  path: "/{id}",
  operationId: "dashboard.url_redirects.delete",
  permission: { anyOf: [PERMISSIONS.SETTINGS_HEADER_EDIT, PERMISSIONS.SETTINGS_SEO_EDIT] },
  agent: { risk: "destructive" },
  when: "Use when an old store address should stop redirecting.",
  tags: TAGS,
  summary: "Delete a URL redirect",
  request: { params: z.object({ id: z.string().min(1).max(64) }) },
  responses: { 200: jsonResponse("Deleted", successEnvelope(z.object({ id: z.string() }))), ...errorResponses },
}), async (c) => {
  const { id } = c.req.valid("param");
  await deleteUrlRedirect(c.get("db"), id);
  return ok(c, { id });
});

export { app as adminUrlRedirectRoutes };
