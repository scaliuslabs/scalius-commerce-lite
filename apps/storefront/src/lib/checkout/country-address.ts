/**
 * Browser side of the address country (components/checkout/
 * ShippingCountryField.astro and ForeignAddressFields.astro): when the buyer
 * picks another country, its rules (read once per country from the public,
 * cached `/address-rules/{countryCode}`) hide the fields it doesn't use, mark
 * the ones it requires, show a postal code example and offer its regions.
 * The form already works without this; the API checks every address.
 */
import type { AddressRules } from "@scalius/shared/address";
import { browserApiUrl } from "@/lib/api/browser-url";
import { unwrapEnvelope } from "@/lib/api/unwrap";
import { loadLazyScript } from "@/scripts/lazy-script";
import { formBillingAsked } from "./billing-address";
import type { CheckoutDeliveryMode } from "./delivery-mode";
import { LOCATION_COUNTRY, shippingCountryOf } from "./shipping-country";

/** A country's rules and the check of an address with them, which load together after the first paint. */
export interface AddressCheck {
  rules: AddressRules;
  problems: typeof import("./address-problems");
}

/** The countries read so far, and the reads on their way. */
const checks = new Map<string, AddressCheck>();
const reading = new Map<string, Promise<AddressRules | null>>();
/** How long a country's rules may take before the form goes on without them. */
const RULES_TIMEOUT_MS = 5_000;
/** On `window` when a country's check arrived: what the buyer typed is checked with it. */
export const ADDRESS_RULES_EVENT = "address-rules-read";

/** A country's address check when this page has it already. */
export function knownAddressCheck(countryCode: string): AddressCheck | null {
  return checks.get(countryCode) ?? null;
}

/** One country's rules, read once per page; null when they can't be read (the fields stay as they are, the next call asks again). */
export function loadAddressRules(countryCode: string): Promise<AddressRules | null> {
  const known = knownAddressCheck(countryCode);
  if (known) return Promise.resolve(known.rules);
  let pending = reading.get(countryCode);
  if (!pending) {
    // A plain fetch: the generated SDK client would ride along on the cart page (the buyer-page budget).
    pending = Promise.resolve()
      .then(() => fetch(browserApiUrl(`/address-rules/${encodeURIComponent(countryCode)}`), { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(RULES_TIMEOUT_MS) }))
      .then(async (response) => (response.ok ? unwrapEnvelope<AddressRules>(await response.json()) : null))
      .catch(() => null)
      .then(async (rules) => {
        const problems = rules && await loadLazyScript(() => import("./address-problems"), { needed: false }).catch(() => null);
        reading.delete(countryCode);
        if (rules && problems) {
          checks.set(countryCode, { rules, problems });
          window.dispatchEvent(new Event(ADDRESS_RULES_EVENT));
        }
        return rules;
      });
    reading.set(countryCode, pending);
  }
  return pending;
}

/** The rules this form's addresses are checked with and the page does not have yet, on their way; null when nothing is missing. */
export function missingAddressRules(form: ParentNode, path: CheckoutDeliveryMode): Promise<unknown> | null {
  const shipping = readShippingCountry(form);
  const billing = form.querySelector<HTMLInputElement | HTMLSelectElement>('[name="billingCountryCode"]')?.value;
  const missing = [
    // Bangladesh delivers by City and Thana: its form needs no rules.
    path === "delivery" && shipping !== LOCATION_COUNTRY ? shipping : null,
    formBillingAsked(form, path).asked ? billing : null,
  ].filter((country): country is string => Boolean(country) && !knownAddressCheck(country!));
  return missing.length > 0 ? Promise.all(missing.map(loadAddressRules)) : null;
}

/** The country the form posts: its select or hidden field, else Bangladesh. */
function readShippingCountry(root: ParentNode): string {
  const control = root.querySelector<HTMLInputElement | HTMLSelectElement>('[name="shippingCountryCode"]');
  return shippingCountryOf(control?.value);
}

/** Shows a country's fields as its rules describe them. */
export function applyAddressRules(block: HTMLElement, rules: AddressRules): void {
  const allowed = new Set<string>(rules.allowedFields);
  const required = new Set<string>(rules.requiredFields);
  for (const wrapper of block.querySelectorAll<HTMLElement>("[data-address-rule]")) {
    const rule = wrapper.dataset.addressRule ?? "";
    wrapper.hidden = !allowed.has(rule);
    const input = wrapper.querySelector<HTMLInputElement>("input");
    wrapper.querySelector<HTMLElement>("[data-required-mark]")?.classList.toggle("hidden", !required.has(rule));
    if (!input) continue;
    if (required.has(rule)) input.setAttribute("aria-required", "true");
    else input.removeAttribute("aria-required");
    if (rule === "postalCode") input.placeholder = rules.postalCodeExamples[0] ?? "";
    if (rule === "adminArea" && input.list) {
      input.list.replaceChildren(...rules.adminAreas.map((area) => {
        const option = document.createElement("option");
        option.value = area.name;
        return option;
      }));
    }
  }
}

/**
 * Follows the country choice: applies the chosen country's rules and tells
 * the page (`onChange`), e.g. to refresh delivery options.
 */
export function enhanceShippingCountry(
  root: ParentNode,
  options: { onChange?: (countryCode: string) => void; signal?: AbortSignal } = {},
): void {
  const block = root.querySelector<HTMLElement>("[data-foreign-address]");
  const select = root.querySelector<HTMLSelectElement>("select[data-shipping-country]");
  const apply = async (countryCode: string) => {
    if (!block || countryCode === LOCATION_COUNTRY) return;
    const rules = await loadAddressRules(countryCode);
    // The buyer may have moved on while the rules loaded.
    if (rules && readShippingCountry(root) === countryCode) applyAddressRules(block, rules);
  };
  if (!block && !select) return;
  select?.addEventListener("change", () => {
    const countryCode = readShippingCountry(root);
    void apply(countryCode);
    options.onChange?.(countryCode);
  }, { signal: options.signal });
  void apply(readShippingCountry(root));
}
