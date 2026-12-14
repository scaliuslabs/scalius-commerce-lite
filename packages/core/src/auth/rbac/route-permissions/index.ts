// Maps admin API routes to the permissions they require. Each domain keeps its
// routes in its own file beside this one; this file merges them and resolves a
// request path to its rule.

import { AGENT_ACCESS_ROUTE_PERMISSIONS } from "./agent-access";
import { PRODUCT_ROUTE_PERMISSIONS } from "./products";
import { CATALOG_ROUTE_PERMISSIONS } from "./catalog";
import { ORDER_ROUTE_PERMISSIONS } from "./orders";
import { CUSTOMER_ROUTE_PERMISSIONS } from "./customers";
import { DISCOUNT_ROUTE_PERMISSIONS } from "./discounts";
import { CONTENT_ROUTE_PERMISSIONS } from "./content";
import { DASHBOARD_ROUTE_PERMISSIONS } from "./dashboard";
import { SETTINGS_ROUTE_PERMISSIONS } from "./settings";
import { INVENTORY_ROUTE_PERMISSIONS } from "./inventory";
import { STAFF_ROUTE_PERMISSIONS } from "./staff";
import { CONVERSATION_ROUTE_PERMISSIONS } from "./conversations";
import { BRAND_ROUTE_PERMISSIONS } from "./brands";
import { CATALOG_PROJECTION_ROUTE_PERMISSIONS } from "./catalog-projections";
import { MERCHANDISING_ROUTE_PERMISSIONS } from "./merchandising";
import { ATTRIBUTE_TYPED_ROUTE_PERMISSIONS } from "./attributes-typed";
import { REVIEW_ROUTE_PERMISSIONS } from "./reviews";
import { GIFT_CARD_ROUTE_PERMISSIONS } from "./gift-cards";
import { DIGITAL_ROUTE_PERMISSIONS } from "./digital";
import { WARRANTY_ROUTE_PERMISSIONS } from "./warranty";
import { WEBHOOK_ROUTE_PERMISSIONS } from "./webhooks";
import { CUSTOM_FIELD_ROUTE_PERMISSIONS } from "./custom-fields";
import { APP_ROUTE_PERMISSIONS } from "./apps";
import { STORE_TRANSFER_ROUTE_PERMISSIONS } from "./store-transfer";
import { OBJECT_ROUTE_PERMISSIONS } from "./objects";
import { RESOURCE_ROUTE_PERMISSIONS } from "./resources";
import { MethodNotAllowedError, NotFoundError } from "../../../errors";
import type { HttpMethod, RoutePermission, RoutePermissionMap } from "./shared";

const HTTP_METHODS: readonly HttpMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];

/**
 * Every domain's route map. A path pattern belongs to exactly one map
 * (route-permissions.test.ts); the merged key order is the lookup tie-break
 * order, so append new maps rather than reordering.
 */
export const ROUTE_PERMISSION_MAPS: readonly RoutePermissionMap[] = [
  AGENT_ACCESS_ROUTE_PERMISSIONS,
  PRODUCT_ROUTE_PERMISSIONS,
  CATALOG_ROUTE_PERMISSIONS,
  ORDER_ROUTE_PERMISSIONS,
  CUSTOMER_ROUTE_PERMISSIONS,
  DISCOUNT_ROUTE_PERMISSIONS,
  CONTENT_ROUTE_PERMISSIONS,
  DASHBOARD_ROUTE_PERMISSIONS,
  SETTINGS_ROUTE_PERMISSIONS,
  INVENTORY_ROUTE_PERMISSIONS,
  STAFF_ROUTE_PERMISSIONS,
  CONVERSATION_ROUTE_PERMISSIONS,
  BRAND_ROUTE_PERMISSIONS,
  CATALOG_PROJECTION_ROUTE_PERMISSIONS,
  MERCHANDISING_ROUTE_PERMISSIONS,
  ATTRIBUTE_TYPED_ROUTE_PERMISSIONS,
  REVIEW_ROUTE_PERMISSIONS,
  GIFT_CARD_ROUTE_PERMISSIONS,
  DIGITAL_ROUTE_PERMISSIONS,
  WARRANTY_ROUTE_PERMISSIONS,
  WEBHOOK_ROUTE_PERMISSIONS,
  CUSTOM_FIELD_ROUTE_PERMISSIONS,
  APP_ROUTE_PERMISSIONS,
  STORE_TRANSFER_ROUTE_PERMISSIONS,
  OBJECT_ROUTE_PERMISSIONS,
  RESOURCE_ROUTE_PERMISSIONS,
];

/**
 * Route permission mapping
 * Keys are URL patterns (glob-like)
 * Values define required permissions per HTTP method
 */
export const ROUTE_PERMISSIONS: RoutePermissionMap = Object.assign({}, ...ROUTE_PERMISSION_MAPS);

interface WildcardRoute {
  readonly pattern: string;
  readonly regex: RegExp;
}

/** How a request path resolves to its permission rule, for one set of route maps. */
export interface RoutePermissionResolver {
  /** The permission configuration for a route and method. */
  getRoutePermission(pathname: string, method: HttpMethod): RoutePermission | null;
  /** The methods the dashboard API maps at this path, in a fixed order. */
  getRouteMethods(pathname: string): HttpMethod[];
  /**
   * The permission rule for a request, or the refusal for a request no rule
   * names: 405 with the methods the path takes (sent as Allow), or 404 for a
   * path the dashboard API does not have. Every admin lane (staff sessions,
   * agent connections, in-process apps) asks this before anything else, so a
   * wrong method is never reported as a permission problem.
   */
  requireRoutePermission(pathname: string, method: string): RoutePermission;
}

/**
 * A resolver over these maps, merged pattern by pattern and method by method
 * (the API adds the permissions its declared operations carry,
 * apps/api/src/openapi/operation-registry/define.ts). Wildcard patterns are
 * tried most specific first (more path segments, then fewer wildcards; ties
 * keep merged key order), each compiled once; a pattern without a wildcard
 * only matches its own path, which the exact lookup already answered.
 */
export function createRoutePermissionResolver(maps: readonly RoutePermissionMap[]): RoutePermissionResolver {
  const merged: RoutePermissionMap = {};
  for (const map of maps) {
    for (const [pattern, methods] of Object.entries(map)) merged[pattern] = { ...merged[pattern], ...methods };
  }
  const wildcards: readonly WildcardRoute[] = Object.keys(merged)
    .filter((pattern) => pattern.includes("*"))
    .sort((a, b) => {
      const aSegments = a.split("/").length;
      const bSegments = b.split("/").length;
      if (aSegments !== bSegments) return bSegments - aSegments;
      return (a.match(/\*/g) || []).length - (b.match(/\*/g) || []).length;
    })
    .map((pattern) => ({ pattern, regex: compilePattern(pattern) }));

  function getRoutePermission(pathname: string, method: HttpMethod): RoutePermission | null {
    const normalizedPathname = normalizePathname(pathname);
    const exactMatch = merged[normalizedPathname]?.[method];
    if (exactMatch) return exactMatch;
    for (const { pattern, regex } of wildcards) {
      if (regex.test(normalizedPathname)) {
        const rule = merged[pattern]?.[method];
        if (rule) return rule;
      }
    }
    return null;
  }

  function getRouteMethods(pathname: string): HttpMethod[] {
    return HTTP_METHODS.filter((method) => getRoutePermission(pathname, method) !== null);
  }

  function requireRoutePermission(pathname: string, method: string): RoutePermission {
    const upper = method.toUpperCase();
    const permission = (HTTP_METHODS as readonly string[]).includes(upper)
      ? getRoutePermission(pathname, upper as HttpMethod)
      : null;
    if (permission) return permission;
    const allow = getRouteMethods(pathname);
    if (allow.length > 0) throw new MethodNotAllowedError(allow);
    throw new NotFoundError("No dashboard API endpoint has this path");
  }

  return { getRoutePermission, getRouteMethods, requireRoutePermission };
}

/**
 * Core's own maps. The API resolves with these plus its declared operations
 * (apps/api/src/openapi/operation-registry/route-permissions.ts): a request
 * there never asks this one directly.
 */
export const { getRoutePermission, getRouteMethods, requireRoutePermission } = createRoutePermissionResolver(ROUTE_PERMISSION_MAPS);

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
  if (rule.permission) return permissions.has(rule.permission);
  if (rule.anyOf) return rule.anyOf.some((permission) => permissions.has(permission));
  if (rule.allOf) return rule.allOf.every((permission) => permissions.has(permission));
  return false;
}

function normalizePathname(pathname: string): string {
  const normalized = pathname.startsWith("/") ? pathname : `/${pathname}`;
  let end = normalized.length;
  while (end > 1 && normalized[end - 1] === "/") end -= 1;
  return normalized.slice(0, end);
}

/**
 * Compiles a wildcard pattern: `*` is one path segment, `**` one or more (only
 * plugin route families use it, whose sub-paths belong to the plugin).
 */
function compilePattern(pattern: string): RegExp {
  // Escape special regex chars (including backslash) before converting globs
  const regexPattern = pattern
    .replace(/[\\^$.|?+()[\]{}]/g, "\\$&") // Escape regex special chars
    .replace(/\*\*/g, "\uE000") // ** (one or more segments), expanded below
    .replace(/\*/g, "[^/]+") // * matches anything except /
    .replace(/\uE000/g, "[^/]+(?:/[^/]+)*")
    .replace(/\//g, "\\/"); // Escape forward slashes

  return new RegExp(`^${regexPattern}$`);
}
