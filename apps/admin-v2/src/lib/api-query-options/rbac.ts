import {
  getApiV1AdminAuthUsers,
  getApiV1AdminRbacPermissions,
  getApiV1AdminRbacRoles,
  getApiV1AdminRbacRolesById,
} from "@scalius/api-client/sdk";
import { apiData, type ApiResult } from "../api";
import { queryOptions } from "@tanstack/react-query";
import { queryKeys } from "../query-keys";

export type RbacRole = ApiResult<typeof getApiV1AdminRbacRoles>["roles"][number];
export type AppPermissions = ApiResult<typeof getApiV1AdminRbacPermissions>["apps"][number];
export type AdminUser = ApiResult<typeof getApiV1AdminAuthUsers>["users"][number];

/** Every role; the API pages roles one at a time to bound permission enrichment. */
export async function getRbacRoles(): Promise<RbacRole[]> {
  const roles: RbacRole[] = [];
  for (let page = 1; page <= 1_000; page += 1) {
    const result = await apiData(getApiV1AdminRbacRoles({ query: { page, limit: 1 } }));
    roles.push(...result.roles);
    if (!result.pagination.hasMore) return roles;
  }
  throw new Error("Role list exceeded the supported page limit");
}

/** Every staff member; the API pages this list in small pages. */
export async function getAdminUsers(): Promise<AdminUser[]> {
  const users: AdminUser[] = [];
  for (let page = 1; page <= 1_000; page += 1) {
    const result = await apiData(getApiV1AdminAuthUsers({ query: { page, limit: 2 } }));
    users.push(...result.users);
    if (!result.pagination.hasMore) return users;
  }
  throw new Error("Staff list exceeded the supported page limit");
}

/** What each approved app adds to a role: its use, and its own rights with the access each lends. */
export const appPermissionsQueryOptions = () => queryOptions({
  queryKey: queryKeys.rbac.permissions(),
  queryFn: async (): Promise<AppPermissions[]> => (await apiData(getApiV1AdminRbacPermissions())).apps,
});

/** A role editor reads just its role, not every paged role in the store. */
export const roleQueryOptions = (id: string) => queryOptions({
  queryKey: queryKeys.rbac.role(id),
  queryFn: async () => (await apiData(getApiV1AdminRbacRolesById({ path: { id } }))).role,
});
