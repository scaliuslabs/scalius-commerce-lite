import { z } from "@hono/zod-openapi";
import { createRoute } from "../../../openapi/route";
import { adminRouter } from "../admin-router";
import { STORE_POLICY_KINDS } from "@scalius/core/modules/settings";
import { getStorePolicies, saveStorePolicies } from "@scalius/core/modules/pages";

import { ok } from "../../../utils/api-response";

import { conflictResponse, errorResponses, jsonBody, jsonResponse, successEnvelope } from "../../../schemas/responses";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

const pageIdSchema = z.string().trim().min(1).max(64).nullable();
const policiesSchema = z.object(
  Object.fromEntries(STORE_POLICY_KINDS.map((kind) => [kind, pageIdSchema])) as Record<
    (typeof STORE_POLICY_KINDS)[number],
    typeof pageIdSchema
  >,
);
const policiesPayloadSchema = policiesSchema.extend({ revision: z.number().int().nonnegative() });

const getPoliciesRoute = createRoute({
  method: "get",
  path: "/policies",
  operationId: "dashboard.policies.get",
  permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  when: "Use when asked which pages are the return, privacy, terms, shipping and contact policies.",
  tags: ["Admin - Settings"],
  summary: "Get store policy pages",
  description: "Which of the store's content pages is its return and refund, privacy, terms of service, shipping and contact policy (page ids; null when not set).",
  responses: { 200: jsonResponse("Store policy pages", successEnvelope(policiesPayloadSchema)), ...errorResponses },
});

app.openapi(getPoliciesRoute, async (c) => ok(c, await getStorePolicies(c.get("db"))));

const savePoliciesRoute = createRoute({
  method: "put",
  path: "/policies",
  operationId: "dashboard.policies.update",
  permission: PERMISSIONS.SETTINGS_SEO_EDIT,
  agent: { revision: "required" },
  when: "Use when choosing the page that holds the return, privacy, terms and conditions, shipping or contact policy.",
  tags: ["Admin - Settings"],
  summary: "Link store policies to pages",
  description: "Links each policy to one of the store's own content pages, or clears it. Unknown or trashed pages are refused against their field.",
  request: { body: jsonBody(policiesSchema.partial().extend({ expectedRevision: z.number().int().nonnegative() }).strict()) },
  responses: { 200: jsonResponse("Store policy pages saved", successEnvelope(policiesPayloadSchema)), ...errorResponses, 409: conflictResponse },
});

app.openapi(savePoliciesRoute, async (c) => {
  const { expectedRevision, ...patch } = c.req.valid("json");
  const saved = await saveStorePolicies(c.get("db"), patch, { expectedRevision });
  // The storefront footer and checkout link these pages.

  return ok(c, saved);
});

export { app as storePoliciesRoutes };
