// Devices outside the dashboard (a phone app, a card reader) signed in to an
// app as a staff member: your own, and everyone's in one app.
import { queryOptions } from "@tanstack/react-query";
import { getApiV1AdminAppSignIns, getApiV1AdminAppSignInsAppsByAppId, getApiV1AdminAppSignInsTypedById } from "@scalius/api-client/sdk";
import { apiData, type ApiResult } from "../api";
import { queryKeys } from "../query-keys";

export type AppSignIn = ApiResult<typeof getApiV1AdminAppSignIns>["signIns"][number];

const STALE_TIME_MS = 1000 * 30;

export const myAppSignInsQueryOptions = () =>
  queryOptions({
    queryKey: queryKeys.auth.appSignIns(),
    queryFn: () => apiData(getApiV1AdminAppSignIns()),
    staleTime: STALE_TIME_MS,
    refetchOnMount: "always",
  });

/** The device behind a code this person typed: asked again until the device named itself. */
export const typedAppSignInQueryOptions = (id: string) =>
  queryOptions({
    queryKey: queryKeys.auth.typedAppSignIn(id),
    queryFn: () => apiData(getApiV1AdminAppSignInsTypedById({ path: { id } })),
    refetchInterval: ({ state }) => (state.data?.device || state.status === "error" ? false : 2_000),
    gcTime: 0,
    retry: false,
  });

export const appSignInsQueryOptions = (appId: string) =>
  queryOptions({
    queryKey: queryKeys.apps.signIns(appId),
    queryFn: () => apiData(getApiV1AdminAppSignInsAppsByAppId({ path: { appId } })),
    staleTime: STALE_TIME_MS,
    refetchOnMount: "always",
  });
