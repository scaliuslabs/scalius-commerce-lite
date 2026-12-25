/**
 * The shipping country at checkout and in the account address book
 * (MARKETS-DESIGN D7, step 3a). The store sells to the countries of its
 * active markets; a store that sells only to Bangladesh shows no country
 * field and keeps its City → Thana → Area form unchanged.
 *
 * Another country's address uses the generic fields (`FOREIGN_ADDRESS_FIELDS`),
 * server-rendered so the form works without JavaScript; with it, the
 * country's rules (`/address-rules/{countryCode}`) hide the fields it does
 * not use and mark the ones it requires. The API checks every address
 * against its country's rules. Until shipping zones by country (step 3b),
 * only Bangladesh has delivery rates: another country fails closed with
 * "we don't deliver there yet".
 */
import type { MarketSelection } from "@scalius/shared/market-selection";
import { presenceMarketCountry, type MarketMatrix } from "@scalius/shared/markets";
import { addressCountry, homeCountry } from "@scalius/shared/place-fields";

/** Bangladesh: City → Thana → Area, the delivery locations couriers book with. */
export const LOCATION_COUNTRY = "BD";

/** The order fields another country's address fills, in form order. */
export const FOREIGN_ADDRESS_FIELDS = [
  "shippingAddressLine2",
  "shippingDependentLocality",
  "shippingLocality",
  "shippingAdminArea",
  "shippingPostalCode",
] as const;
export type ForeignAddressField = (typeof FOREIGN_ADDRESS_FIELDS)[number];

/** The canonical address field each form field fills (the rules name these). */
export const FOREIGN_FIELD_RULE = {
  shippingAddressLine2: "line2",
  shippingDependentLocality: "dependentLocality",
  shippingLocality: "locality",
  shippingAdminArea: "adminArea",
  shippingPostalCode: "postalCode",
} as const satisfies Readonly<Record<ForeignAddressField, string>>;

const COUNTRY_PATTERN = /^[A-Z]{2}$/;

/** A posted or stored country: an ISO alpha-2 code, else Bangladesh. */
export function shippingCountryOf(value: unknown): string {
  const code = typeof value === "string" ? value.trim().toUpperCase() : "";
  return COUNTRY_PATTERN.test(code) ? code : LOCATION_COUNTRY;
}

export function isLocationCountry(countryCode: string | null | undefined): boolean {
  return shippingCountryOf(countryCode) === LOCATION_COUNTRY;
}

/** The countries the store's active markets sell to, sorted; Bangladesh alone when none is listed. */
export function storeShippingCountries(matrix: MarketMatrix | null | undefined): string[] {
  const countries = new Set<string>();
  for (const market of matrix?.markets ?? []) {
    for (const country of market.countries) if (COUNTRY_PATTERN.test(country)) countries.add(country);
  }
  return countries.size > 0 ? [...countries].sort() : [LOCATION_COUNTRY];
}

/**
 * The countries a page's market sells to (the root page: the backup
 * market's), sorted: what its delivery facts, Product JSON-LD and catalog
 * feeds may claim shipping to. Bangladesh alone without a matrix.
 */
export function presenceMarketCountries(
  matrix: MarketMatrix | null | undefined,
  presence: string | null | undefined,
): string[] {
  const markets = matrix?.markets ?? [];
  const market = presence
    ? markets.find((candidate) => candidate.presences.some((entry) => entry.value === presence))
    : markets.find((candidate) => candidate.isBackup);
  const countries = (market?.countries ?? []).filter((country) => COUNTRY_PATTERN.test(country));
  return countries.length > 0 ? [...new Set(countries)].sort() : [LOCATION_COUNTRY];
}

/**
 * The country a form starts on, of those the store sells to: on a presence
 * page the one its subfolder names, else its market's first; at the root the
 * backup market's (Bangladesh when it sells there, else its first). A country
 * only another market sells to is never the start: a store whose main market
 * is the United States and that also sells to Bangladesh starts in `US`.
 * `chosen`: the country the buyer picked in the market selector, which stands
 * where one address serves several countries of its market.
 */
export function defaultShippingCountry(
  matrix: MarketMatrix | null | undefined,
  presence: string | null | undefined,
  countries: readonly string[],
  chosen: MarketSelection | null = null,
): string {
  const markets = matrix?.markets ?? [];
  const market = (presence ? markets.find((candidate) => candidate.presences.some((entry) => entry.value === presence)) : null)
    ?? markets.find((candidate) => candidate.isBackup);
  const sold = market?.countries.filter((country) => countries.includes(country)) ?? [];
  if (chosen && chosen.presence === (presence ?? "") && sold.includes(chosen.country)) return chosen.country;
  if (market && sold.length > 0) {
    return market.isBackup ? homeCountry(sold)! : presenceMarketCountry({ ...market, countries: sold }, presence)!;
  }
  return homeCountry(countries) ?? LOCATION_COUNTRY;
}

/**
 * The country a buyer's saved address chooses on a checkout form: null (the
 * page's own country stays) without a saved address, and for one outside the
 * countries the page's market delivers to.
 */
export function savedAddressCountry(
  saved: { countryCode?: string | null } | null | undefined,
  delivered: readonly string[],
): string | null {
  if (!saved) return null;
  const country = addressCountry(saved.countryCode);
  return delivered.includes(country) ? country : null;
}

const text = (value: unknown, max = 500): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim().slice(0, max);
  return trimmed ? trimmed : null;
};

/** Another country's posted fields, trimmed (empty ones as null). */
export function readForeignAddressFields(read: (name: ForeignAddressField) => unknown): Record<ForeignAddressField, string | null> {
  return Object.fromEntries(FOREIGN_ADDRESS_FIELDS.map((field) => [field, text(read(field), 200)])) as Record<ForeignAddressField, string | null>;
}
