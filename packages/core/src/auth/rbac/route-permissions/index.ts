// Which permission each dashboard API request needs. A route says its own in
// its `createRoute` config (`permission`, apps/api/src/openapi/route.ts); the
// contract generator writes them here by path (routes.gen.ts), so the admin
// boundary, the dashboard's page tests and the agent contract read one answer.

import { trimTrailingCharacter } from "@scalius/shared/text-scan";
import { MethodNotAllowedError, NotFoundError } from "../../../errors";
import { holdsAppPermission } from "../app-rights";
import { PERMISSIONS } from "../permissions";
import { ROUTE_PERMISSIONS } from "./routes.gen";
import type { HttpMethod, RoutePermission, RoutePermissionTable } from "./shared";

const HTTP_METHODS: readonly HttpMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];

/**
 * An app's own dashboard routes (`/api/v1/plugins/<id>/admin/<route>/...`), at
 * any depth, and its files (`/files/<id>`): apps declare them, so the contract does not. Reading an app's
 * pages needs apps.view; its mutating actions also need apps.use; either way
 * a permission of this one app will do, as far as its manifest lets it.
 */
const APP_ADMIN_ROUTE = /^\/api\/v1\/plugins\/([^/]+)\/(?:admin|files)\/./;
const APP_ADMIN_READ: RoutePermission = { permission: PERMISSIONS.APPS_VIEW };
const APP_ADMIN_WRITE: RoutePermission = { allOf: [PERMISSIONS.APPS_VIEW, PERMISSIONS.APPS_USE] };

/** One path segment of the route table: its literal children, its `{parameter}` child, and the rules of a route ending here. */
interface RouteNode {
  literals: Map<string, RouteNode>;
  parameter?: RouteNode;
  rules?: RoutePermissionTable[string];
}

/** Filled by the first lookup, so an isolate that never asks builds nothing. */
const TABLE: RouteNode = { literals: new Map() };

function routeTable(): RouteNode {
  if (TABLE.literals.size > 0) return TABLE;
  for (const [template, rules] of Object.entries(ROUTE_PERMISSIONS)) {
    let node = TABLE;
    for (const segment of template.split("/").slice(1)) {
      let next = segment === "*" ? node.parameter : node.literals.get(segment);
      if (!next) {
        next = { literals: new Map() };
        if (segment === "*") node.parameter = next;
        else node.literals.set(segment, next);
      }
      node = next;
    }
    node.rules = rules;
  }
  return TABLE;
}

/** The rule of the most specific route taking this path and method: at each segment a literal wins over a parameter. */
function find(node: RouteNode, segments: readonly string[], index: number, method: HttpMethod): RoutePermission | null {
  if (index === segments.length) {
    const rule = node.rules?.[method];
    return typeof rule === "string" ? { permission: rule } : rule ?? null;
  }
  const segment = segments[index]!;
  const literal = node.literals.get(segment);
  return (literal && find(literal, segments, index + 1, method))
    ?? (node.parameter && segment !== "" ? find(node.parameter, segments, index + 1, method) : null);
}

export function getRoutePermission(pathname: string, method: HttpMethod): RoutePermission | null {
  const path = `/${trimTrailingCharacter(pathname.replace(/^\//, ""), "/")}`;
  const pluginId = APP_ADMIN_ROUTE.exec(path)?.[1];
  if (pluginId) return HTTP_METHODS.includes(method) ? { ...(method === "GET" ? APP_ADMIN_READ : APP_ADMIN_WRITE), orOfApp: pluginId } : null;
  return find(routeTable(), path.split("/").slice(1), 0, method);
}

/**
 * The rule for a request, or the refusal for a request no rule names: 405
 * with the methods the path takes (sent as Allow), or 404. Every admin lane
 * asks this first, so a wrong method is never reported as a permission problem.
 */
export function requireRoutePermission(pathname: string, method: string): RoutePermission {
  const upper = method.toUpperCase();
  const permission = (HTTP_METHODS as readonly string[]).includes(upper)
    ? getRoutePermission(pathname, upper as HttpMethod)
    : null;
  if (permission) return permission;
  const allow = HTTP_METHODS.filter((each) => getRoutePermission(pathname, each) !== null);
  if (allow.length > 0) throw new MethodNotAllowedError(allow);
  throw new NotFoundError("No dashboard API endpoint has this path");
}

/**
 * Whether these permissions satisfy a route's rule: the one permission check
 * every admin lane (staff sessions, scanner devices, agent connections,
 * in-process apps) runs. `anyAdmin` answers an `allowAnyAdmin` rule, which is
 * about the signed-in person's own account, so each lane says whether it
 * holds one.
 */
export function routeRuleAllows(
  rule: RoutePermission,
  permissions: ReadonlySet<string>,
  options: { anyAdmin: boolean },
): boolean {
  if (rule.allowAnyAdmin) return options.anyAdmin;
  if (rule.orOfApp && holdsAppPermission(permissions, rule.orOfApp)) return true;
  if (rule.permission) return permissions.has(rule.permission);
  if (rule.anyOf) return rule.anyOf.some((permission) => permissions.has(permission));
  if (rule.allOf) return rule.allOf.every((permission) => permissions.has(permission));
  return false;
}
