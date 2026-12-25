// The countries' address rules this page has read. On their own: the form's checks read them in the first load, and what
// reads them from the store (./country-address.ts) loads only where it is needed.
import type { AddressRules } from "@scalius/shared/address";

/** A country's rules and the check of an address with them, which load together after the first paint. */
export interface AddressCheck {
  rules: AddressRules;
  problems: typeof import("./address-problems");
}

const checks = new Map<string, AddressCheck>();
/** On `window` when a country's check arrived: what the buyer typed is checked with it. */
export const ADDRESS_RULES_EVENT = "address-rules-read";

/** A country's address check when this page has it already. */
export const knownAddressCheck = (countryCode: string): AddressCheck | null => checks.get(countryCode) ?? null;

export function keepAddressCheck(countryCode: string, check: AddressCheck): void {
  checks.set(countryCode, check);
  window.dispatchEvent(new Event(ADDRESS_RULES_EVENT));
}
