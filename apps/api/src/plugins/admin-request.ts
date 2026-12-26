// The admin auth branch for an in-process plugin dispatch (middleware/
// admin-auth.ts). The plugin's authority is resolved again from the database,
// the request must be a stable app operation within the risk ceiling,
// and the route's own RBAC mapping must be satisfied by the plugin's grant.
// Run by a staff member's admin-route request, the app acts as that person
// within its grant, and with what its rights lend them (authority.ts,
// `resolvePluginPrincipal`); with no operator
// (cron, events, jobs) it acts as its approving Super Admin.

import type { Context } from "hono";
import { requireRoutePermission, routeRuleAllows } from "@scalius/core/auth/rbac/route-permissions";
import { resolveDirectAgentOperation } from "../agent-access/direct-operation";
import { isAgentRiskAllowed, type PluginPrincipal } from "../agent-access/types";
import { ForbiddenError, UnauthorizedError } from "../utils/api-error";
import { routedApiPath } from "../utils/routed-path";
import { isOperationAvailableToPlugins, principalForOperation, resolvePluginPrincipal } from "./authority";

/** Operations behind `marketing.send` that send no marketing: a visitor's yes in an app's pop-up is written down with no staff member there. */
const SENDS_NO_MARKETING: ReadonlySet<string> = new Set(["dashboard.resources.customer_consents.create"]);

export async function authorizePluginAdminRequest(c: Context, dispatched: PluginPrincipal): Promise<void> {
  // The dispatcher's set of rights leaned on: its audit row names those the route asks for too.
  const principal = await resolvePluginPrincipal(c.get("db"), dispatched.pluginId, dispatched.operator, dispatched.lent?.used);
  if (!principal || principal.version !== dispatched.version || principal.actorUserId !== dispatched.actorUserId) {
    throw new UnauthorizedError("Plugin authority is no longer active");
  }
  const pathname = routedApiPath(c);
  const method = c.req.method as "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  // A wrong method or path is 405/404 before any app policy question.
  const routePermission = requireRoutePermission(pathname, method);
  const operation = resolveDirectAgentOperation(method, pathname);
  if (!operation || !isOperationAvailableToPlugins(operation) || !isAgentRiskAllowed(principal.riskCeiling, operation.risk)) {
    throw new ForbiddenError("This dashboard operation is not available to plugins");
  }
  // An app holds no person's own account, so `allowAnyAdmin` routes are not its.
  if (!routeRuleAllows(routePermission, principal.permissions, { anyAdmin: false })) throw new ForbiddenError("You do not have permission to perform this action");
  // A grant permits the app to offer marketing, not to send it unattended.
  // Scheduled jobs have no operator; their immutable approved runs use a separate consumer.
  if (routePermission.permission === "marketing.send" && !principal.operator && !SENDS_NO_MARKETING.has(operation.operationId)) {
    throw new ForbiddenError("A staff member with marketing.send must approve this action.");
  }
  c.set("pluginPrincipal", principalForOperation(principal, operation));
  c.set("user", {
    id: principal.operator?.userId ?? principal.actorUserId,
    email: "",
    name: principal.pluginName,
    role: "plugin",
    isSuperAdmin: false,
  });
  c.set("adminPermissions", principal.permissions);
  c.header("Cache-Control", "private, no-store");
}
