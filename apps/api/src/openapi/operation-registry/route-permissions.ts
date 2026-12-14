// The dashboard API's permission rules: core's route maps plus the ones the
// declared operations carry (declared.ts). Every admin lane (staff sessions,
// agent connections, in-process apps) and the contract read this resolver,
// never core's alone.
import { createRoutePermissionResolver, ROUTE_PERMISSION_MAPS } from "@scalius/core/auth/rbac/route-permissions";
import { DECLARED_ROUTE_PERMISSIONS } from "./declared-index";

export { routeRuleAllows } from "@scalius/core/auth/rbac/route-permissions";

export const { getRoutePermission, getRouteMethods, requireRoutePermission } = createRoutePermissionResolver([
  ...ROUTE_PERMISSION_MAPS,
  DECLARED_ROUTE_PERMISSIONS,
]);
