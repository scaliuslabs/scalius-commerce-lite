/**
 * Where a signed-in buyer of a service was billed last: an order with nothing to deliver asks for the country, region
 * and postal code its tax needs, and a buyer who comes every month typed them every month. They are taken from the
 * account's own address, else from this browser's last such order of that account, and stand as one line with "change".
 */
import type { CheckoutLanguageData } from "@scalius/shared/checkout-language";
import { builtInWords, countryName } from "@/lib/country-name";

const KEY = "scalius_last_billing";
const FIELDS = { country: "billingCountryCode", adminArea: "billingAdminArea", postalCode: "billingPostalCode" } as const;
type Place = Record<keyof typeof FIELDS, string>;

const control = (form: ParentNode, field: keyof typeof FIELDS) => form.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-billing-section] [name="${FIELDS[field]}"]`);

/** Kept as the order goes, for the account that placed it; forgotten when it signs out. */
export function rememberBilling(form: ParentNode, owner: string | null): void {
  const place = Object.fromEntries((Object.keys(FIELDS) as Array<keyof Place>).map((field) => [field, control(form, field)?.value.trim() ?? ""])) as Place;
  if (!owner || !place.adminArea && !place.postalCode) return;
  try {
    localStorage.setItem(KEY, JSON.stringify({ owner, ...place }));
  } catch {
    // Storage is off: the next order asks again.
  }
}

export function forgetBilling(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Storage is off: nothing was kept.
  }
}

function lastPlace(owner: string, saved: { countryCode?: string | null; adminArea?: string | null; postalCode?: string | null } | null): Place | null {
  if (saved?.countryCode && (saved.adminArea || saved.postalCode)) return { country: saved.countryCode, adminArea: saved.adminArea ?? "", postalCode: saved.postalCode ?? "" };
  try {
    const kept = JSON.parse(localStorage.getItem(KEY) ?? "null") as (Partial<Place> & { owner?: string }) | null;
    if (kept?.owner !== owner) return null;
    return { country: String(kept.country ?? ""), adminArea: String(kept.adminArea ?? ""), postalCode: String(kept.postalCode ?? "") };
  } catch {
    return null;
  }
}

/** Fills the empty billing place and folds it to its one line. Nothing is written over, nor in a country not offered. */
export function takeLastBilling(form: HTMLFormElement, owner: string, saved: Parameters<typeof lastPlace>[1], copy: Pick<CheckoutLanguageData, "changeText" | "billingHeadingText">): boolean {
  const fields = form.querySelector<HTMLElement>("[data-billing-section] [data-billing-fields]");
  const [country, adminArea, postalCode] = [control(form, "country"), control(form, "adminArea"), control(form, "postalCode")];
  const place = lastPlace(owner, saved);
  if (!fields || !country || !place || adminArea?.value || postalCode?.value) return false;
  if (country instanceof HTMLSelectElement ? ![...country.options].some(({ value }) => value === place.country) : country.value !== place.country) return false;
  if (country.value !== place.country) {
    country.value = place.country;
    country.dispatchEvent(new Event("change", { bubbles: true }));
  }
  if (adminArea) adminArea.value = place.adminArea;
  if (postalCode) postalCode.value = place.postalCode;

  const line = document.createElement("p");
  line.className = "text-base text-foreground";
  line.dataset.billingLast = "";
  const change = document.createElement("button");
  change.type = "button";
  change.className = "link press-area ms-pair text-sm";
  change.textContent = copy.changeText;
  change.setAttribute("aria-label", `${copy.changeText}: ${copy.billingHeadingText}`);
  line.append([place.adminArea, place.postalCode, countryName(place.country, builtInWords())].filter(Boolean).join(", "), change);
  fields.hidden = true;
  fields.dataset.folded = "";
  fields.before(line);
  change.addEventListener("click", () => {
    line.remove();
    fields.hidden = false;
    delete fields.dataset.folded;
    (adminArea ?? postalCode)?.focus();
  });
  return true;
}
