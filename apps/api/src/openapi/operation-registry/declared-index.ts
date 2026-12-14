// What the registry, the permission resolver and the prepare table read of
// the declared operations: their generated index, a few hundred bytes, never
// the declarations themselves (define.ts).
import type { RoutePermissionMap } from "@scalius/core/auth/rbac/route-permissions/shared";
import { DECLARED_OPERATION_INDEX } from "../../generated/declared-operations.gen";
import type { OperationRegistryEntry } from "./entry";

/** Their registry rows, by operation id. */
export const DECLARED_OPERATION_ROWS: Readonly<Record<string, OperationRegistryEntry>> = Object.fromEntries(
  DECLARED_OPERATION_INDEX.map((row) => [row.operationId, row.agent]),
);

/** Their "Use when" lines, by operation id. */
export const DECLARED_WHEN: Readonly<Record<string, string>> = Object.fromEntries(
  DECLARED_OPERATION_INDEX.map((row) => [row.operationId, row.when]),
);

/** The declared operations that carry a prepare. */
export const DECLARED_PREPARED: ReadonlySet<string> = new Set(
  DECLARED_OPERATION_INDEX.filter((row) => row.prepared).map((row) => row.operationId),
);

/** Their staff permissions, by path pattern and method (merged with core's maps: route-permissions.ts). */
export const DECLARED_ROUTE_PERMISSIONS: RoutePermissionMap = DECLARED_OPERATION_INDEX.reduce<RoutePermissionMap>((map, row) => {
  const method = row.method as keyof RoutePermissionMap[string];
  if (map[row.permissionPattern]?.[method]) throw new Error(`${row.operationId}: ${method} ${row.permissionPattern} is declared twice.`);
  map[row.permissionPattern] = { ...map[row.permissionPattern], [method]: row.permission };
  return map;
}, {});
