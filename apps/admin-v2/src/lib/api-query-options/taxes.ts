import { queryOptions } from "@tanstack/react-query";
import {
  getApiV1AdminTaxes,
  getApiV1AdminTaxesClassifications,
  getApiV1AdminTaxesRegionsById,
  getApiV1AdminTaxesSettings,
} from "@scalius/api-client/sdk";

import { apiData, type ApiResult } from "../api";
import { queryKeys } from "../query-keys";

export type TaxConfigurationPayload = ApiResult<typeof getApiV1AdminTaxes>;
export type TaxSettingsRecord = TaxConfigurationPayload["settings"];
export type TaxClassRecord = TaxConfigurationPayload["classes"][number];
export type TaxRateRecord = TaxConfigurationPayload["rates"][number];
export type TaxRegionRecord = TaxConfigurationPayload["regions"][number];
export type TaxClassificationItem =
  ApiResult<typeof getApiV1AdminTaxesClassifications>["items"][number];
export type TaxClassificationKind = TaxClassificationItem["kind"];

/** Settings, groups, regions, rates and delivery places. */
export const taxConfigurationQueryOptions = () =>
  queryOptions({
    queryKey: queryKeys.settings.taxes(),
    queryFn: () => apiData(getApiV1AdminTaxes()),
  });

/** Tax settings with their version as the `revision` a settings card saves against. */
export const withTaxRevision = (settings: TaxSettingsRecord) => ({ ...settings, revision: settings.version });
export const fetchTaxSettings = async () => withTaxRevision((await apiData(getApiV1AdminTaxesSettings())).settings);

/** The versioned settings document (nested under the configuration key). */
export const taxSettingsQueryOptions = () =>
  queryOptions({
    queryKey: [...queryKeys.settings.taxes(), "settings"] as const,
    queryFn: fetchTaxSettings,
  });

export const taxClassificationsQueryOptions = (input: {
  kind: TaxClassificationKind;
  page: number;
  limit: number;
  search?: string;
}) => {
  const query = { kind: input.kind, page: input.page, limit: input.limit, ...(input.search ? { search: input.search } : {}) };
  return queryOptions({
    queryKey: queryKeys.settings.taxClassifications(query),
    queryFn: () => apiData(getApiV1AdminTaxesClassifications({ query })),
    staleTime: 15_000,
  });
};

export const OVERRIDES_PAGE_SIZE = 25;

/** The first page of product tax overrides, as the taxes screen opens. */
export const firstTaxOverridesQuery = taxClassificationsQueryOptions({
  kind: "product",
  page: 1,
  limit: OVERRIDES_PAGE_SIZE,
});

/** One country's tax: its region, its regions and their rates. */
export const taxRegionQueryOptions = (regionId: string) =>
  queryOptions({
    queryKey: [...queryKeys.settings.taxes(), "region", regionId] as const,
    queryFn: () => apiData(getApiV1AdminTaxesRegionsById({ path: { id: regionId } })),
  });
