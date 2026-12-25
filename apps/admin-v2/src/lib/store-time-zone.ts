/**
 * The store's time zone and country in the dashboard (Settings → Store
 * details → Store defaults; the country is the backup market's). Every staff
 * date, report day and file name is store time, as in Shopify, never the
 * viewer's device zone; numbers and dates are written, and weeks start, as in
 * the store's country (CLDR, `@scalius/shared/locale-format`). The dashboard
 * serves one store, so one value per tab. The session read every signed-in
 * page waits for brings both (`readDashboardSession`, the scanner's own), and
 * the store-defaults read keeps them current: no page shows or reads a time
 * before the zone is known, so there is no zone to fall back to. Components
 * re-render through `useStoreDefaultsVersion` (and every `useMessages` catalog).
 */
import { useSyncExternalStore } from "react";
// The small defaults module, not the calendar math: this file is in the first chunk.
import { DEFAULT_STORE_COUNTRY, isValidTimeZone } from "@scalius/shared/store-defaults";

const listeners = new Set<() => void>();
let version = 0;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Re-renders when the store's zone or country changes (`useMessages` and the date picker use it). */
export function useStoreDefaultsVersion(): number {
  return useSyncExternalStore(subscribe, () => version, () => 0);
}

/** Unknown until the session read; unit tests run in the zone scripts/vitest-setup.mjs names. */
let timeZone = Reflect.get(globalThis, Symbol.for("scalius.test.storeTimeZone")) as string | undefined;
/** Before sign-in only the grouping of a number ("Wait 12 minutes") follows it. */
let region: string = DEFAULT_STORE_COUNTRY;

function changed(): void {
  version += 1;
  for (const listener of listeners) listener();
}

export function getStoreTimeZone(): string {
  if (timeZone === undefined) throw new Error("The store's time zone was asked for before the session was read.");
  return timeZone;
}

export function setStoreTimeZone(zone: string | null | undefined): void {
  if (!isValidTimeZone(zone) || zone === timeZone) return;
  timeZone = zone;
  changed();
}

/** The store's country (ISO 3166-1 alpha-2). */
export const getStoreRegion = (): string => region;

/** The countries the store's main market sells to: a phone typed in the dashboard can be of these (`AdminPhoneInput` asks when there are several). */
let phoneCountries: readonly string[] = [DEFAULT_STORE_COUNTRY];
export const getPhoneCountries = (): readonly string[] => phoneCountries;
/** The one country a phone typed without its country code is read in; null when there are several: nobody guesses. */
export const getPhoneCountry = (): string | null => (phoneCountries.length === 1 ? phoneCountries[0]! : null);

/** The store's country, and the countries a typed phone can be of (its own alone unless named). */
export function setStoreRegion(country: string | null | undefined, phones: readonly string[] = country ? [country] : []): void {
  const known = [country ?? "", ...phones].every((code) => /^[A-Z]{2}$/.test(code));
  if (!country || !known || (country === region && phones.join() === phoneCountries.join())) return;
  region = country;
  phoneCountries = phones;
  changed();
}

export interface StoreFormatting { timeZone: string; countryCode: string | null; phoneCountries: readonly string[] }

/** All of them, as a session read or the store defaults carry them. */
export function setStoreFormatting(store: StoreFormatting | undefined): void {
  setStoreTimeZone(store?.timeZone);
  setStoreRegion(store?.countryCode, store?.phoneCountries);
}
