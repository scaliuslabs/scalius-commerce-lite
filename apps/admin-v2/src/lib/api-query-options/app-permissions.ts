// Apart from rbac.ts, which many lists load: only the role and staff pages ask this.
import { getApiV1AdminRbacPermissions } from "@scalius/api-client/sdk";
import { queryOptions } from "@tanstack/react-query";
import { apiData, type ApiResult } from "../api";
import { queryKeys } from "../query-keys";

export type AppPermissions = ApiResult<typeof getApiV1AdminRbacPermissions>["apps"][number];

/** What each approved app adds to a role: its use, and its own rights with the access each lends. */
export const appPermissionsQueryOptions = () => queryOptions({
  queryKey: queryKeys.rbac.permissions(),
  queryFn: async (): Promise<AppPermissions[]> => (await apiData(getApiV1AdminRbacPermissions())).apps,
});
