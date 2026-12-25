/**
 * The one writer of the checkout's delivery address. Its country is the one decided last (./country-choice.ts, only in a
 * store that sells beyond Bangladesh); an address goes into the form whole and under its own country, or not at all. The ways in, and what each may
 * write, are listed in rules/markets/one-country-in-the-checkout.md.
 */
import { findNamedCheckoutControl } from "./form-controls";
import type { LocationSelection, LocationSelectsController } from "./location-select";
import { COUNTRY_ADDRESS_FIELDS, readCheckoutFormDraft, type CheckoutFormDraft } from "./session-state";
import type { DeliveryAddress } from "./shipping-methods";
import { FOREIGN_ADDRESS_FIELDS, LOCATION_COUNTRY, shippingCountryOf } from "./shipping-country";

const LOCATION_FIELDS = ["city", "cityName", "zone", "zoneName", "area", "areaName"] as const;
/** Every field of an address, whatever its country. */
export const ADDRESS_FIELDS = ["shippingAddress", ...FOREIGN_ADDRESS_FIELDS, ...LOCATION_FIELDS] as const;
export type AddressField = (typeof ADDRESS_FIELDS)[number];
export type AddressValues = Partial<Record<AddressField, string>>;

const isLocationField = (field: string) => (LOCATION_FIELDS as readonly string[]).includes(field);
/** The fields an address of `country` has: Bangladesh its city and thana, another country its own. */
const fieldsOf = (country: string) => ADDRESS_FIELDS.filter((field) =>
  field === "shippingAddress" || isLocationField(field) === (country === LOCATION_COUNTRY));

export type CheckoutAddressForm = ReturnType<typeof checkoutAddressForm>;

export function checkoutAddressForm(options: {
  /** What a store that sells beyond Bangladesh hands over; null elsewhere. */
  abroad: typeof import("./abroad") | null;
  /** The fields the buyer changed himself: nothing is filled in over them. */
  edited: Set<string>;
  /** Bangladesh's city, thana and area lists, once the page has them. */
  locations: () => LocationSelectsController | null;
  /** The country changed, and the old one's part of the address is gone; `leaving`: the page is on its way out. */
  onCountry: (leaving: boolean) => void;
  /** An address was written whole: the delivery options hear it now, its postal code too. */
  onAddress: () => void;
  /** The browser put an older form back over the page's: what was filled in is filled in again. */
  onPutBack: () => void;
  signal: AbortSignal;
}) {
  const { edited, locations, signal } = options;
  const control = (field: string) => findNamedCheckoutControl(document, field);
  /** The country as the form holds it: none on a store that sells to Bangladesh alone, which asks for none. */
  const posted = () => control("shippingCountryCode")?.value || undefined;
  const country = () => shippingCountryOf(posted());
  /** The place its lists are being read for: until they came it stands for them, or a press meanwhile would lose it. */
  let coming: AddressValues | null = null;
  /** The draft was taken over, or there was none: a guest's as the page opens, a signed-in buyer's once his account confirmed it. Till then it is his word, and not ours to change. */
  let taken = false;
  /** City, thana and area as their lists last said, cleared ones included. */
  let place: AddressValues = {};

  const empty = (fields: readonly string[]) => {
    for (const field of fields) {
      const input = isLocationField(field) ? null : control(field);
      if (input) input.value = "";
    }
  };
  const emptyPlace = () => {
    for (const field of COUNTRY_ADDRESS_FIELDS) edited.delete(field);
    empty(COUNTRY_ADDRESS_FIELDS);
    // The thana and area lists close with their city.
    if (locations()?.selection().cityId) void locations()!.forget("city");
    place = {};
    coming = null;
  };

  /** Writes an address into the form of its own country; false where the form stands in another. */
  const put = (of: string, values: AddressValues, replace: boolean): boolean => {
    if (of !== country()) return false;
    for (const field of fieldsOf(of)) {
      if (isLocationField(field)) continue;
      const input = control(field);
      if (input && (replace || (!input.value && !edited.has(field) && values[field]))) input.value = values[field] ?? "";
    }
    const city = place.city || locations()?.selection().cityId;
    // The same city chosen by hand already, and no thana yet: the rest of the address goes with it.
    if (of === LOCATION_COUNTRY && (values.city || values.cityName) && (replace || !city || (city === values.city && !place.zone))) {
      const wanted = coming = values;
      void Promise.resolve(locations()?.prefill(values)).finally(() => { if (coming === wanted) coming = null; });
    }
    options.onAddress();
    return true;
  };

  /** The buyer's country among several; null in a store that sells to Bangladesh alone, which has nothing to choose. */
  const choice = options.abroad?.countryChoice({ ...options, fields: ADDRESS_FIELDS, isLocationField, control, country, empty, emptyPlace }) ?? null;
  window.addEventListener("checkout-location-change", (event) => {
    const { cityId: city, cityName, zoneId: zone, zoneName, areaId: area, areaName } = (event as CustomEvent<LocationSelection>).detail;
    place = { city, cityName, zone, zoneName, area, areaName };
  }, { signal });

  return {
    country,
    posted,
    begin: () => choice?.begin(),
    /** A cart that ships nothing is billed in the country chosen. */
    syncBilling: () => choice?.syncBilling(),
    standsAt: () => choice?.standsAt(),

    /** Where the order goes, for the delivery options: whole, and silent about the fields of a country not chosen. */
    destination(): DeliveryAddress {
      const countryCode = country();
      const home = countryCode === LOCATION_COUNTRY;
      const of = (field: AddressField, asked: boolean) => asked ? control(field)?.value.trim() ?? "" : "";
      return {
        countryCode,
        cityId: of("city", home), zoneId: of("zone", home), areaId: of("area", home),
        adminArea: of("shippingAdminArea", !home), postalCode: of("shippingPostalCode", !home),
      };
    },

    /** The draft's address, in its own country. A street left over from another country comes without a place. */
    restoreDraft(): void {
      const draft = readCheckoutFormDraft();
      taken = true;
      if (!draft) return;
      if (draft.shippingCountryCode) choice?.restore(draft.shippingCountryCode);
      const own = draft.shippingCountryCode ? draft.shippingCountryCode === country() : !posted();
      const kept = fieldsOf(country()).filter((field) => own || !(COUNTRY_ADDRESS_FIELDS as readonly string[]).includes(field));
      put(country(), Object.fromEntries(kept.map((field) => [field, draft[field] ?? ""])), false);
    },

    // What an account's address asks of the form (./account-address.ts, loaded with the account).
    fieldsOf,
    isLocationField,
    /** The field's value, or undefined where neither the buyer nor the page put one: a field he emptied counts. */
    holds: (field: AddressField): string | undefined => {
      const now = control(field)?.value;
      return now || edited.has(field) ? now ?? "" : readCheckoutFormDraft()?.[field];
    },
    /** The buyer takes a country with an address of his; an account's address moves the form only where nobody chose. */
    choose: (code: string) => choice?.goTo(code),
    follow: (code: string) => choice?.accountGoesTo(code),
    put,
    /** The buyer's own from now on. */
    claim: (fields: readonly string[]) => { for (const field of fields) edited.add(field); },

    /** Another person's turn: every field of the address, the hidden ones too. */
    clear(): void {
      empty(["shippingAddress", ...FOREIGN_ADDRESS_FIELDS]);
      emptyPlace();
      options.onAddress();
    },

    /** What of the shared draft may stand beside this form: no place of another country, whichever tab wrote it. */
    own: (draft: CheckoutFormDraft | null): CheckoutFormDraft | null => draft && choice ? choice.own(draft) : draft,
    /**
     * City, thana and area as chosen, for the draft. A city that stands there without its thana (its list is on the way,
     * or a browser put it back before the account confirmed the draft) takes nothing from what is known of the same city.
     */
    place(): AddressValues {
      if (country() !== LOCATION_COUNTRY) return {};
      const known = coming ?? (taken ? null : readCheckoutFormDraft());
      return known?.city && !place.zone && (!place.city || place.city === known.city)
        ? { ...place, ...Object.fromEntries(LOCATION_FIELDS.flatMap((field) => known[field] ? [[field, known[field]]] : [])) } : place;
    },
    /** The country the page began in, with no address and no choice behind it: not kept, for it is nobody's wish. */
    unchosen: (values: Readonly<Record<string, string | undefined>>) => choice?.unchosen(values) ?? false,
  };
}
