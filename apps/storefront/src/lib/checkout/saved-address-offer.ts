// The page the buyer opened decides the country of the address form. A saved
// address in another country never moves it: it is offered under the country,
// and only the buyer's press fills it in. Loaded when there is one to offer.
import { storefrontLanguage } from "@/lib/storefront-language";
import { pageLanguage } from "@/lib/store-time-zone";
import { FOREIGN_ADDRESS_FIELDS, FOREIGN_FIELD_RULE, savedAddressCountry, shippingCountryName } from "./shipping-country";

export interface SavedAddress {
  countryCode?: string | null;
  line1?: string | null;
  city?: string | null;
  cityName?: string | null;
  [field: string]: unknown;
}

const COPY = {
  en: { elsewhere: (country: string) => `Your saved address is in another country: ${country}.`, use: "Use that address" },
  bn: { elsewhere: (country: string) => `আপনার সংরক্ষিত ঠিকানাটি অন্য দেশের: ${country}।`, use: "ওই ঠিকানা ব্যবহার করুন" },
};
const OFFER_ID = "savedAddressOffer";
const LOCATION_FIELDS = ["city", "zone", "area", "cityName", "zoneName", "areaName"];

/**
 * Offers `saved` under the country select, unless the form already stands in
 * its country or cannot ship there. A press chooses its country, fills its
 * lines and notes them in `edited`: the buyer's own choice from then on.
 */
export function offerSavedAddress(saved: SavedAddress, edited: Set<string>, keep: () => void): void {
  document.getElementById(OFFER_ID)?.remove();
  const select = document.querySelector<HTMLSelectElement>("select[data-shipping-country]");
  const country = select && savedAddressCountry(saved, [...select.options].map((option) => option.value));
  if (!select || !country || select.value === country) return;

  // The country is named in the sentence's language: a German page of an English store reads "Germany".
  const language = storefrontLanguage(pageLanguage());
  const copy = COPY[language];
  const offer = document.createElement("p");
  offer.id = OFFER_ID;
  offer.className = "mt-1 flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground";
  offer.setAttribute("role", "status");
  const use = document.createElement("button");
  use.type = "button";
  use.className = "min-h-11 font-medium text-foreground underline underline-offset-2 sm:min-h-0";
  use.textContent = copy.use;
  const sentence = document.createElement("span");
  sentence.textContent = copy.elsewhere(shippingCountryName(country, language));
  offer.append(sentence, " ", use);
  // It names the account's address: gone with the account, and once the form stands there.
  const done = new AbortController();
  const close = () => {
    done.abort();
    offer.remove();
  };
  window.addEventListener("customer-logout", close, { signal: done.signal });
  select.addEventListener("change", () => { if (select.value === country) close(); }, { signal: done.signal });

  use.addEventListener("click", () => {
    const set = (name: string, value: unknown) => {
      edited.add(name);
      const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`);
      if (field) field.value = typeof value === "string" ? value : "";
    };
    set("shippingAddress", saved.line1);
    for (const field of FOREIGN_ADDRESS_FIELDS) set(field, saved[FOREIGN_FIELD_RULE[field]]);
    edited.add("shippingCountryCode");
    select.value = country;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    if (saved.city || saved.cityName) {
      window.dispatchEvent(new CustomEvent("location-prefill", { detail: Object.fromEntries(LOCATION_FIELDS.map((field) => [field, saved[field]])) }));
    }
    keep();
    select.focus();
  });
  select.after(offer);
}
