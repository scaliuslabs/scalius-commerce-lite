// Server only (it reads the number metadata): what Layout.astro writes for lib/phone-countries.ts.
import { getCountries, getCountryCallingCode } from "@scalius/shared/customer-utils";
import type { MarketMatrix } from "@scalius/shared/markets";
import { pageMarket } from "@/lib/market-selector";

type CountryCode = Parameters<typeof getCountryCallingCode>[0];

/**
 * The page market's countries with their calling codes ("DE+49 FR+33"), or
 * undefined where the API reads a bare number as this page does: a page of the
 * main market while that sells to one country.
 */
export function pagePhoneCountriesAttribute(matrix: MarketMatrix, presence: string | null): string | undefined {
  const market = pageMarket(matrix, presence);
  if (!market || (market.isBackup && market.countries.length <= 1)) return undefined;
  const known = new Set<string>(getCountries());
  return market.countries.filter((country) => known.has(country))
    .map((country) => `${country}+${getCountryCallingCode(country as CountryCode)}`).join(" ") || undefined;
}
