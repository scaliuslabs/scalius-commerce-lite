// The store's languages, apart from Translate & adapt's reads and commands:
// screens that only name or offer them read this.
import { queryOptions } from "@tanstack/react-query";
import { getApiV1AdminSettingsLanguages } from "@scalius/api-client/sdk";
import { apiData, type ApiResult } from "../api";
import { STORE_LANGUAGES_QUERY_KEY } from "../translation-types";

export type StoreLanguage = ApiResult<typeof getApiV1AdminSettingsLanguages>["languages"][number];

/** The store's languages, the default first. */
export const storeLanguagesQueryOptions = () =>
  queryOptions({
    queryKey: STORE_LANGUAGES_QUERY_KEY,
    queryFn: async () => (await apiData(getApiV1AdminSettingsLanguages())).languages,
    staleTime: 30_000,
  });
