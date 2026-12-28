import { queryOptions } from "@tanstack/react-query";
import {
  getApiV1AdminSettingsCurrency,
  type postApiV1AdminSettingsCurrency,
} from "@scalius/api-client/sdk";
import { normalizeSupportedCurrencyCode } from "@scalius/shared/currency";
import { defaultPriceIncrementMinor } from "@scalius/shared/currency-policy";
import { DEFAULT_STORE_CURRENCY, DEFAULT_STORE_CURRENCY_SYMBOL } from "@scalius/shared/store-defaults";
import { apiData, type ApiBody, type ApiResult } from "../api";
import { AdminApiResponseError } from "../admin-api-error";
import { queryKeys } from "../query-keys";

const CONFIG_STALE_TIME_MS = 1000 * 60 * 30;

export type CurrencySettingsPayload = ApiResult<typeof getApiV1AdminSettingsCurrency>;
type UpdateCurrencySettingsInput = ApiBody<typeof postApiV1AdminSettingsCurrency>;

/** Rejects an unsupported code before it reaches the API. */
export function normalizeCurrencySettingsInput(
  input: Record<string, unknown>,
): UpdateCurrencySettingsInput {
  if (!("currencyCode" in input)) return input as UpdateCurrencySettingsInput;
  const currencyCode = normalizeSupportedCurrencyCode(input.currencyCode);
  if (!currencyCode) {
    throw new Error("Select a supported three-letter currency code.");
  }
  return { ...input, currencyCode } as UpdateCurrencySettingsInput;
}

/** The launch market's, for staff whose whole access is an app's: the API refuses them the store's, and their app pages still open. */
const LAUNCH_CURRENCY: CurrencySettingsPayload = {
  currencyCode: DEFAULT_STORE_CURRENCY,
  currencySymbol: DEFAULT_STORE_CURRENCY_SYMBOL,
  priceIncrementMinor: defaultPriceIncrementMinor(DEFAULT_STORE_CURRENCY),
  currencyCodeLocked: true,
  revision: 0,
};

async function readCurrencySettings(): Promise<CurrencySettingsPayload> {
  try {
    return await apiData(getApiV1AdminSettingsCurrency());
  } catch (error) {
    if (error instanceof AdminApiResponseError && error.status === 403) return LAUNCH_CURRENCY;
    throw error;
  }
}

export const currencySettingsQueryOptions = () =>
  queryOptions({
    queryKey: queryKeys.settings.currency(),
    queryFn: readCurrencySettings,
    staleTime: CONFIG_STALE_TIME_MS,
    // Kept while the tab is open: dropped, the next dialog with an amount would hide the page while it is read again.
    gcTime: Infinity,
  });
