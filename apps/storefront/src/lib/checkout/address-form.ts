/**
 * The one state of the checkout's country, and the one writer of its delivery address. The country is the one decided
 * last; an address goes into the form whole and under its own country, or not at all. The ways in, and what each may
 * write, are listed in rules/markets/one-country-in-the-checkout.md.
 */
import { readMarketSelectionCookie } from "@scalius/shared/market-selection";
import { currentPresence } from "@/lib/presence-url";
import { readCheckoutDeliveryMode } from "./delivery-mode";
import { findNamedCheckoutControl } from "./form-controls";
import type { LocationSelection, LocationSelectsController } from "./location-select";
import { COUNTRY_ADDRESS_FIELDS, forgetDraftAddress, readCheckoutFormDraft, type CheckoutFormDraft } from "./session-state";
import type { DeliveryAddress } from "./shipping-methods";
import { FOREIGN_ADDRESS_FIELDS, LOCATION_COUNTRY, shippingCountryOf } from "./shipping-country";

const LOCATION_FIELDS = ["city", "cityName", "zone", "zoneName", "area", "areaName"] as const;
/** Every field of an address, whatever its country. */
export const ADDRESS_FIELDS = ["shippingAddress", ...FOREIGN_ADDRESS_FIELDS, ...LOCATION_FIELDS] as const;
export type AddressField = (typeof ADDRESS_FIELDS)[number];
export type AddressValues = Partial<Record<AddressField, string>>;

const BILLING_PLACE_FIELDS = ["billingDependentLocality", "billingLocality", "billingAdminArea", "billingPostalCode"] as const;

const isLocationField = (field: string) => (LOCATION_FIELDS as readonly string[]).includes(field);
/** The fields an address of `country` has: Bangladesh its city and thana, another country its own. */
const fieldsOf = (country: string) => ADDRESS_FIELDS.filter((field) =>
  field === "shippingAddress" || isLocationField(field) === (country === LOCATION_COUNTRY));

export type CheckoutAddressForm = ReturnType<typeof checkoutAddressForm>;

export function checkoutAddressForm(options: {
  /** The fields the buyer changed himself: nothing is filled in over them. */
  edited: Set<string>;
  /** Bangladesh's city, thana and area lists, once the page has them. */
  locations: () => LocationSelectsController | null;
  /** The countries of the page's market an account's address may move the form to. */
  market: () => readonly string[];
  /** The country changed, and the old one's part of the address is gone. */
  onCountry: () => void;
  /** An address was written whole: the delivery options hear it now, its postal code too. */
  onAddress: () => void;
  /** The browser put an older form back over the page's: what was filled in is filled in again. */
  onPutBack: () => void;
  signal: AbortSignal;
}) {
  const { edited, locations, signal } = options;
  const select = () => document.querySelector<HTMLSelectElement>("select[data-shipping-country]");
  const control = (field: string) => findNamedCheckoutControl(document, field);
  /** The country as the form holds it: none on a store that sells to Bangladesh alone, which asks for none. */
  const posted = () => control("shippingCountryCode")?.value || undefined;
  const country = () => shippingCountryOf(posted());
  /** The country a cart with nothing to ship is billed in: the same one, in its own field. */
  const billing = () => document.querySelector<HTMLSelectElement>("select[data-billing-country]");
  const offers = (field: HTMLSelectElement, code: string) => [...field.options].some((option) => option.value === code);
  /** The buyer chose the country: here, by the market selector, or in the draft he left. No account's address moves it. */
  let chosen = false;
  /** Here, since the page opened: a draft that comes later (the account had to confirm it) is the older decision. */
  let chosenHere = false;
  /** Where this page stands: its own country and the last press in the market selector. A draft chosen elsewhere is older. */
  let standsAt: string | undefined;
  /** The country decided last, whatever a browser writes into the field without a word. */
  let decidedOn = country();
  let filling = false;
  /** A place in Bangladesh, before its lists are here (`locationsReady`). */
  let waiting: AddressValues | null = null;
  /** City, thana and area as their lists last said, cleared ones included. */
  let place: AddressValues = {};

  const goTo = (code: string) => {
    const field = select();
    if (!field || field.value === code || !offers(field, code)) return;
    field.value = code;
    field.dispatchEvent(new Event("change", { bubbles: true }));
  };
  /** Moves the form to an address's country, which is not the buyer choosing one. */
  const follow = (code: string) => {
    filling = true;
    try {
      goTo(code);
    } finally {
      filling = false;
    }
  };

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
    waiting = null;
  };

  /** Writes an address into the form of its own country; false where the form stands in another. */
  const put = (of: string, values: AddressValues, replace: boolean): boolean => {
    if (of !== country()) return false;
    for (const field of fieldsOf(of)) {
      if (isLocationField(field)) continue;
      const input = control(field);
      if (input && (replace || (!input.value && !edited.has(field) && values[field]))) input.value = values[field] ?? "";
    }
    if (of === LOCATION_COUNTRY && (values.city || values.cityName) && (replace || !(place.city || locations()?.selection().cityId))) {
      if (locations()) void locations()!.prefill(values);
      else waiting = values;
    }
    options.onAddress();
    return true;
  };

  /** Nothing ships: the billing country says what the state says. A shipped order's separate billing address is its own. */
  const syncBilling = () => {
    const field = billing();
    const code = select()?.value;
    if (!field || !code || field.value === code || !offers(field, code) || readCheckoutDeliveryMode() !== "none") return;
    empty(BILLING_PLACE_FIELDS);
    field.value = code;
    field.dispatchEvent(new Event("change", { bubbles: true }));
  };

  select()?.addEventListener("change", () => {
    if (!filling) chosen = chosenHere = true;
    decidedOn = select()!.value;
    // The phone field reads it: a number typed from now on is this country's.
    select()!.dataset.decided = "form";
    emptyPlace();
    forgetDraftAddress();
    syncBilling();
    options.onCountry();
  }, { signal });
  billing()?.addEventListener("change", () => {
    const code = billing()!.value;
    if (readCheckoutDeliveryMode() !== "none" || code === select()?.value) return;
    empty(BILLING_PLACE_FIELDS);
    goTo(code);
  }, { signal });
  // Back and reload: a browser puts the form of last time back after the page's script ran, and tells nobody.
  window.addEventListener("pageshow", () => {
    const field = select();
    if (!field) return;
    if (field.value !== decidedOn) {
      field.value = decidedOn;
      empty(COUNTRY_ADDRESS_FIELDS);
      options.onPutBack();
    }
    syncBilling();
    options.onAddress();
  }, { signal });
  window.addEventListener("checkout-location-change", (event) => {
    const { cityId: city, cityName, zoneId: zone, zoneName, areaId: area, areaName } = (event as CustomEvent<LocationSelection>).detail;
    place = { city, cityName, zone, zoneName, area, areaName };
  }, { signal });

  return {
    country,
    posted,
    /** The buyer chooses a country (the market selector above the form). */
    choose: goTo,
    syncBilling,
    standsAt: () => standsAt,

    /**
     * The country the form begins in, before anything is filled. The cart page is one page for every buyer, stored
     * without their cookies, so the browser reads the pick in the market selector; a pick counts by its press, not by its
     * country, so the same country picked again wins over what was chosen in between. The draft's country stands where
     * it was chosen on this very page and after that press; else the pick's or the page's is the later decision.
     */
    begin(): void {
      const field = select();
      const page = field?.dataset.pageCountry;
      if (!field || !page) return;
      const sold = (document.getElementById("checkout-meta")?.dataset.marketCountries ?? "").split(" ");
      const cookie = readMarketSelectionCookie(document.cookie);
      const pick = cookie?.stamp && cookie.presence === (currentPresence() ?? "") && sold.includes(cookie.country) ? cookie : null;
      standsAt = pick ? `${page}:${pick.stamp}` : page;
      const draft = readCheckoutFormDraft();
      let opens = pick?.country ?? page;
      const kept = draft?.shippingCountryCode;
      if (kept && draft.shippingCountryPage === standsAt && offers(field, kept)) opens = kept;
      // Nobody chose there either: the delivery of that page's country is in the draft and the hand-off all the same.
      else if (draft && (kept ?? draft.shippingCountryPage?.split(":")[0] ?? opens) !== opens) forgetDraftAddress(true);
      chosen = Boolean(pick) || kept === opens;
      if (chosen) field.dataset.decided = kept === opens ? "form" : "pick";
      if (!offers(field, opens)) return;
      decidedOn = opens;
      if (field.value === opens) return;
      // The browser put its own back, from before that decision.
      empty(COUNTRY_ADDRESS_FIELDS);
      field.value = opens;
    },

    /** The city, thana and area lists came: they take what waited for them, else the city the buyer chose meanwhile. */
    locationsReady(): void {
      const chosenCity = control("city")?.value;
      const values = chosenCity && chosenCity !== waiting?.city ? { city: chosenCity } : waiting;
      waiting = null;
      if (country() === LOCATION_COUNTRY && (values?.city || values?.cityName)) void locations()?.prefill(values);
    },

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
      if (!draft) return;
      if (draft.shippingCountryCode && !chosenHere) follow(draft.shippingCountryCode);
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
    /** Nobody chose a country, here or in the draft: an account's address may move the form to its own, in the page's market. */
    follow: (code: string) => {
      if (!chosen && !readCheckoutFormDraft()?.shippingCountryCode && options.market().includes(code)) follow(code);
    },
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
    own(draft: CheckoutFormDraft | null): CheckoutFormDraft | null {
      if (!draft) return null;
      const here = country();
      const same = (draft.shippingCountryCode ?? here) === here;
      return Object.fromEntries(Object.entries(draft).filter(([field]) => !(COUNTRY_ADDRESS_FIELDS as readonly string[]).includes(field)
        || (same && isLocationField(field) === (here === LOCATION_COUNTRY))));
    },
    /** City, thana and area as chosen, for the draft. */
    place: (): AddressValues => country() === LOCATION_COUNTRY ? place : {},
    /** The country the page began in, with no address and no choice behind it: not kept, for it is nobody's wish. */
    unchosen: (values: Readonly<Record<string, string | undefined>>) =>
      Boolean(standsAt) && !chosen && values.shippingCountryCode === select()?.dataset.pageCountry && !ADDRESS_FIELDS.some((field) => values[field]),
  };
}
