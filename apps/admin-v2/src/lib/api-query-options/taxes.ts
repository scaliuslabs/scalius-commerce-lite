import { queryOptions } from "@tanstack/react-query";
import {
  getApiV1AdminResourcesTaxClassifications,
  getApiV1AdminResourcesTaxSettings,
  getApiV1AdminTaxes,
} from "@scalius/api-client/sdk";

import { apiData, type ApiResult } from "../api";
import { queryKeys } from "../query-keys";

type TaxScreen = ApiResult<typeof getApiV1AdminTaxes>;
export type TaxSettingsRecord = TaxScreen["taxSettings"];
export type TaxClassRecord = TaxScreen["taxClasses"][number];
export type TaxRegionRecord = TaxScreen["taxRegions"][number];
/** A rate with the region it is listed under. */
export type TaxRateRecord = TaxRegionRecord["rates"][number] & { taxRegionId: string };
export type TaxClassificationItem =
  ApiResult<typeof getApiV1AdminResourcesTaxClassifications>["taxClassifications"][number];
export type TaxClassificationKind = TaxClassificationItem["kind"];

/** Settings, groups, regions and every region's rates. */
export type TaxConfigurationPayload = { settings: TaxSettingsRecord; classes: TaxClassRecord[]; regions: TaxRegionRecord[]; rates: TaxRateRecord[] };

export const taxConfigurationQueryOptions = () =>
  queryOptions({
    queryKey: queryKeys.settings.taxes(),
    queryFn: async (): Promise<TaxConfigurationPayload> => {
      const { taxSettings: settings, taxClasses: classes, taxRegions: regions } = await apiData(getApiV1AdminTaxes());
      return { settings, classes, regions, rates: regions.flatMap((region) => region.rates.map((rate) => ({ ...rate, taxRegionId: region.id }))) };
    },
  });

export const fetchTaxSettings = async () => (await apiData(getApiV1AdminResourcesTaxSettings())).taxSettings;

/** The settings document a card saves against (nested under the configuration key). */
export const taxSettingsQueryOptions = () =>
  queryOptions({
    queryKey: [...queryKeys.settings.taxes(), "settings"] as const,
    queryFn: fetchTaxSettings,
  });

/** One page of products or SKUs with their tax group, the latest change first. */
export const taxClassificationsQueryOptions = (input: { kind: TaxClassificationKind; cursor?: string; search?: string }) => {
  const query = { kind: input.kind, order: "newest" as const, limit: 25, ...(input.cursor ? { cursor: input.cursor } : {}), ...(input.search ? { search: input.search } : {}) };
  return queryOptions({
    queryKey: queryKeys.settings.taxClassifications(query),
    queryFn: () => apiData(getApiV1AdminResourcesTaxClassifications({ query })),
    staleTime: 15_000,
  });
};

/** The first page of products, as the taxes screen opens. */
export const firstTaxOverridesQuery = taxClassificationsQueryOptions({ kind: "product" });
