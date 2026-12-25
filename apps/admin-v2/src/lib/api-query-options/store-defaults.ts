import { queryOptions, useQuery } from "@tanstack/react-query";
import {
  getApiV1AdminSettingsStoreDefaults,
  getApiV1AdminSettingsStoreSetup,
} from "@scalius/api-client/sdk";
import { apiData, type ApiResult } from "../api";
import { queryKeys } from "../query-keys";
import { setStoreFormatting } from "../store-time-zone";

const CONFIG_STALE_TIME_MS = 1000 * 60 * 30;

export type StoreDefaultsPayload = ApiResult<typeof getApiV1AdminSettingsStoreDefaults>;
export type StoreSetupStatus = ApiResult<typeof getApiV1AdminSettingsStoreSetup>;

/** The store's time zone, country and units: every staff screen formats with them, from the moment they are read. */
export async function readStoreDefaults() {
  const defaults = await apiData(getApiV1AdminSettingsStoreDefaults());
  setStoreFormatting(defaults);
  return defaults;
}

export const storeDefaultsQueryOptions = () =>
  queryOptions({
    queryKey: queryKeys.settings.storeDefaults(),
    queryFn: readStoreDefaults,
    staleTime: CONFIG_STALE_TIME_MS,
  });

/** Whether the new-store setup step still applies, and what the store has now. */
export const storeSetupQueryOptions = () =>
  queryOptions({
    queryKey: queryKeys.settings.storeSetup(),
    queryFn: () => apiData(getApiV1AdminSettingsStoreSetup()),
  });

/** The store's unit system and default weight unit (metric grams until the read returns). */
export function useStoreUnits(): Pick<StoreDefaultsPayload, "unitSystem" | "weightUnit"> {
  const { data } = useQuery(storeDefaultsQueryOptions());
  return { unitSystem: data?.unitSystem ?? "metric", weightUnit: data?.weightUnit ?? "g" };
}
