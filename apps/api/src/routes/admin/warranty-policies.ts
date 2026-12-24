// Dashboard warranty-policy routes, mounted at /admin/warranty-policies (admin
// catalog family; Wave B design §5.1, §7.2).
// An edit makes the
// next immutable revision; archive hides a policy from buyers and the editor.
// Database triggers advance affected product-page dependencies in the write transaction.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import type { Context } from "hono";
import {
  archiveWarrantyPolicy,
  createWarrantyPolicy,
  getWarrantyPolicy,
  listWarrantyPolicies,
  restoreWarrantyPolicy,
  updateWarrantyPolicy,
} from "@scalius/core/modules/warranty";
import { created, ok } from "../../utils/api-response";
import { conflictResponse, errorResponses, jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import {
  presentWarrantyPolicy,
  warrantyPolicyBodySchema,
  warrantyPolicyIdSchema,
  warrantyPolicySchema,
  warrantyPolicyUpdateBodySchema,
} from "../../schemas/warranty";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

const TAG = "Admin - Warranty policies";
const policyParam = z.object({ id: warrantyPolicyIdSchema });
const policyEnvelope = successEnvelope(z.object({ policy: warrantyPolicySchema }));
const writeResponses = { ...errorResponses, 409: conflictResponse };

function noStore(c: Context) {
  c.header("Cache-Control", "private, no-store");
}

app.openapi(createRoute({
  operationId: "dashboard.warranty_policies.list",
  permission: PERMISSIONS.PRODUCTS_VIEW,
  when: "Use when listing warranty policies.",
  method: "get",
  path: "/",
  tags: [TAG],
  summary: "Warranty policies by name, with how many products use each",
  request: {
    query: z.object({
      archived: z.enum(["include"]).optional().openapi({ description: "`include` lists archived policies too (after the live ones)" }),
    }),
  },
  responses: { 200: jsonResponse("Policies", successEnvelope(z.object({ items: z.array(warrantyPolicySchema) }))), ...errorResponses },
}), async (c) => {
  noStore(c);
  const policies = await listWarrantyPolicies(c.get("db"), { includeArchived: c.req.valid("query").archived === "include" });
  return ok(c, { items: policies.map(presentWarrantyPolicy) });
});

app.openapi(createRoute({
  operationId: "dashboard.warranty_policies.get",
  permission: PERMISSIONS.PRODUCTS_VIEW,
  when: "Use when reading one warranty policy.",
  method: "get",
  path: "/{id}",
  tags: [TAG],
  summary: "One warranty policy",
  request: { params: policyParam },
  responses: { 200: jsonResponse("The policy", policyEnvelope), ...errorResponses },
}), async (c) => {
  noStore(c);
  return ok(c, { policy: presentWarrantyPolicy(await getWarrantyPolicy(c.get("db"), c.req.valid("param").id)) });
});

app.openapi(createRoute({
  operationId: "dashboard.warranty_policies.create",
  permission: PERMISSIONS.PRODUCTS_EDIT,
  when: "Use when adding a warranty policy products can carry.",
  method: "post",
  path: "/",
  tags: [TAG],
  summary: "Add a warranty policy (its first revision)",
  request: { body: jsonBody(warrantyPolicyBodySchema) },
  responses: { 201: jsonResponse("The new policy", policyEnvelope), ...writeResponses },
}), async (c) => {
  noStore(c);
  const policy = await createWarrantyPolicy(c.get("db"), c.req.valid("json"));
  return created(c, { policy: presentWarrantyPolicy(policy) });
});

app.openapi(createRoute({
  operationId: "dashboard.warranty_policies.update",
  permission: PERMISSIONS.PRODUCTS_EDIT,
  agent: { revision: "required" },
  when: "Use when editing a warranty policy (a new revision).",
  method: "put",
  path: "/{id}",
  tags: [TAG],
  summary: "Edit a policy: a change makes the next revision (orders keep the one they bought)",
  request: { params: policyParam, body: jsonBody(warrantyPolicyUpdateBodySchema) },
  responses: { 200: jsonResponse("The policy", policyEnvelope), ...writeResponses },
}), async (c) => {
  noStore(c);
  const policy = await updateWarrantyPolicy(c.get("db"), c.req.valid("param").id, c.req.valid("json"));

  return ok(c, { policy: presentWarrantyPolicy(policy) });
});

app.openapi(createRoute({
  operationId: "dashboard.warranty_policies.archive",
  permission: PERMISSIONS.PRODUCTS_EDIT,
  agent: { risk: "destructive" },
  when: "Use when retiring a warranty policy.",
  method: "delete",
  path: "/{id}",
  tags: [TAG],
  summary: "Archive a policy: buyers stop seeing it and new orders stop freezing it (orders keep theirs)",
  request: { params: policyParam },
  responses: { 200: jsonResponse("The archived policy", policyEnvelope), ...writeResponses },
}), async (c) => {
  noStore(c);
  const policy = await archiveWarrantyPolicy(c.get("db"), c.req.valid("param").id);

  return ok(c, { policy: presentWarrantyPolicy(policy) });
});

app.openapi(createRoute({
  operationId: "dashboard.warranty_policies.restore",
  permission: PERMISSIONS.PRODUCTS_EDIT,
  when: "Use when bringing an archived warranty policy back.",
  method: "post",
  path: "/{id}/restore",
  tags: [TAG],
  summary: "Restore an archived policy; products still using it show it again",
  request: { params: policyParam },
  responses: { 200: jsonResponse("The restored policy", policyEnvelope), ...writeResponses },
}), async (c) => {
  noStore(c);
  const policy = await restoreWarrantyPolicy(c.get("db"), c.req.valid("param").id);

  return ok(c, { policy: presentWarrantyPolicy(policy) });
});

export { app as adminWarrantyPolicyRoutes };
