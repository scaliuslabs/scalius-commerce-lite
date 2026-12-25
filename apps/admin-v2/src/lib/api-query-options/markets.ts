// Settings › Markets (docs/MARKETS-DESIGN.md D4): the list, one market's
// reads and writes. An edit can change the backup market's price increment,
// which every money field reads through the currency settings query, so an
// edit refreshes that query too.
import { queryOptions, useQueryClient } from "@tanstack/react-query";
import {
  deleteApiV1AdminSettingsMarketsById,
  getApiV1AdminSettingsMarkets,
  getApiV1AdminSettingsMarketsById,
  getApiV1AdminSettingsMarketsByIdCurrencyPreview,
  getApiV1AdminSettingsMarketsCurrencies,
  patchApiV1AdminSettingsMarketsById,
  postApiV1AdminSettingsMarkets,
} from "@scalius/api-client/sdk";
import { apiData, type ApiBody, type ApiResult } from "../api";
import { queryKeys } from "../query-keys";
import { useCommand } from "~/lib/use-command";

export type Market = ApiResult<typeof getApiV1AdminSettingsMarkets>["items"][number];
export type CreateMarketBody = ApiBody<typeof postApiV1AdminSettingsMarkets>;
export type UpdateMarketBody = ApiBody<typeof patchApiV1AdminSettingsMarketsById>;

export const marketKeys = {
  all: ["settings", "markets"] as const,
  list: () => [...marketKeys.all, "list"] as const,
  detail: (id: string) => [...marketKeys.all, "detail", id] as const,
};

/** Every market, the backup first. */
export const marketsQueryOptions = () =>
  queryOptions({
    queryKey: marketKeys.list(),
    queryFn: async () => (await apiData(getApiV1AdminSettingsMarkets())).items,
    staleTime: 30_000,
  });

export type MarketCurrencies = ApiResult<typeof getApiV1AdminSettingsMarketsCurrencies>;

/**
 * The currencies a market can sell in (MARKETS-DESIGN step 6): the shop
 * currency, what the active payment methods charge, and the currencies
 * markets sell in now (a store with none shows no currency detail).
 */
export const marketCurrenciesQueryOptions = () =>
  queryOptions({
    queryKey: [...marketKeys.all, "currencies"] as const,
    queryFn: async (): Promise<MarketCurrencies> => apiData(getApiV1AdminSettingsMarketsCurrencies()),
    staleTime: 30_000,
  });

export async function fetchMarket(id: string): Promise<Market> {
  return (await apiData(getApiV1AdminSettingsMarketsById({ path: { id } }))).market;
}

export async function saveMarket(id: string, body: UpdateMarketBody): Promise<Market> {
  return (await apiData(patchApiV1AdminSettingsMarketsById({ path: { id }, body }))).market;
}

export type MarketCurrencyPreview = ApiResult<typeof getApiV1AdminSettingsMarketsByIdCurrencyPreview>;
type PreviewQuery = NonNullable<Parameters<typeof getApiV1AdminSettingsMarketsByIdCurrencyPreview>[0]["query"]>;

/** What a new currency makes of the market's price lists; `query` is the request as JSON, so it is its own key. */
export const marketCurrencyPreviewQueryOptions = (id: string, revision: number, query: string) =>
  queryOptions({
    queryKey: [...marketKeys.detail(id), "currency-preview", revision, query] as const,
    queryFn: () => apiData(getApiV1AdminSettingsMarketsByIdCurrencyPreview({ path: { id }, query: JSON.parse(query) as PreviewQuery })),
    staleTime: 0,
    retry: false,
  });

/**
 * The queries a market edit can change: the list, and the price increment
 * every money field reads (currency settings). The editor keeps its own
 * market's values from the save's answer.
 */
export function marketWriteInvalidations(): Array<readonly unknown[]> {
  // Checkout readiness names the countries no delivery charge serves.
  return [marketKeys.list(), [...marketKeys.all, "currencies"], queryKeys.settings.currency(), queryKeys.settings.checkoutReadiness()];
}

/** After a create or delete: the list (a deleted market's page is left, not reloaded). */
function useRefreshMarketList() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: marketKeys.list() });
}

export function useCreateMarket() {
  const refresh = useRefreshMarketList();
  return useCommand({
    mutationFn: async (body: CreateMarketBody) => (await apiData(postApiV1AdminSettingsMarkets({ body }))).market,
    onSettled: refresh,
  });
}

export function useDeleteMarket() {
  const refresh = useRefreshMarketList();
  return useCommand({
    mutationFn: (market: Pick<Market, "id" | "revision">) =>
      apiData(deleteApiV1AdminSettingsMarketsById({ path: { id: market.id }, query: { expectedRevision: market.revision } })),
    onSettled: refresh,
  });
}
