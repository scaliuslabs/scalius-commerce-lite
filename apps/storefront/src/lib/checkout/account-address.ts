/**
 * The default address of a signed-in buyer's account, at the checkout. Only an account loads this.
 *
 * It fills the form whole, where the form stands in its country; it moves the form there only where nobody chose a
 * country. Else nothing of it is written: it is offered under the country, and the buyer's press takes it.
 */
import { addressCountry } from "@scalius/shared/place-fields";
import { builtInWords, countryName } from "@/lib/country-name";
import type { AddressField, AddressValues, CheckoutAddressForm } from "./address-form";
import { FOREIGN_FIELD_RULE, savedAddressCountry } from "./shipping-country";

export interface SavedAddress {
  countryCode?: string | null;
  line1?: string | null;
  city?: string | null;
  cityName?: string | null;
  [field: string]: unknown;
}

const valuesOf = (form: CheckoutAddressForm, saved: SavedAddress, country: string): AddressValues =>
  Object.fromEntries(form.fieldsOf(country).map((field) => {
    const value = saved[field === "shippingAddress" ? "line1" : field in FOREIGN_FIELD_RULE ? FOREIGN_FIELD_RULE[field as keyof typeof FOREIGN_FIELD_RULE] : field];
    return [field, typeof value === "string" ? value : ""];
  }));

/** Whether the form or its draft holds another address than this one: an address is never made of two. */
const holdsAnother = (form: CheckoutAddressForm, values: AddressValues) => (Object.keys(values) as AddressField[]).some((field) => {
  // A saved place may have a name alone; the names follow the ids.
  if (form.isLocationField(field) && (!values[field] || field.endsWith("Name"))) return false;
  const held = form.holds(field);
  // A thana still to be chosen says nothing against the saved one: its list empties with every city.
  if (form.isLocationField(field) && !held) return false;
  return held !== undefined && held !== values[field];
});

/** `keep`: writes the draft, once the address stands in the form. */
export function fillFromAccount(form: CheckoutAddressForm, saved: SavedAddress, keep: () => void): void {
  const country = addressCountry(saved.countryCode);
  const values = valuesOf(form, saved, country);
  if (!holdsAnother(form, values)) {
    form.follow(country);
    if (form.put(country, values, false)) return keep();
  }
  if (country !== form.country()) offer(form, saved, country, values, keep);
}

const COPY = {
  en: { elsewhere: (country: string) => `Your saved address is in another country: ${country}.`, use: "Use that address" },
  bn: { elsewhere: (country: string) => `আপনার সংরক্ষিত ঠিকানাটি অন্য দেশের: ${country}।`, use: "ওই ঠিকানা ব্যবহার করুন" },
};
const OFFER_ID = "savedAddressOffer";

/** Offers `saved` under the country select, unless the form cannot ship there. */
function offer(form: CheckoutAddressForm, saved: SavedAddress, country: string, values: AddressValues, keep: () => void): void {
  document.getElementById(OFFER_ID)?.remove();
  const select = document.querySelector<HTMLSelectElement>("select[data-shipping-country]");
  if (!select || !savedAddressCountry(saved, [...select.options].map((option) => option.value))) return;

  const language = builtInWords();
  const copy = COPY[language];
  const offer = document.createElement("p");
  offer.id = OFFER_ID;
  offer.className = "mt-1 flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground";
  offer.setAttribute("role", "status");
  const use = document.createElement("button");
  use.type = "button";
  use.className = "min-h-11 font-normal text-foreground underline underline-offset-2 sm:min-h-0";
  use.textContent = copy.use;
  const sentence = document.createElement("span");
  sentence.textContent = copy.elsewhere(countryName(country, language));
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
    form.choose(country);
    if (form.put(country, values, true)) form.claim(["shippingCountryCode", ...form.fieldsOf(country)]);
    keep();
    select.focus();
  });
  select.after(offer);
}
