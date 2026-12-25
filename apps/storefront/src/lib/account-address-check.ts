import { LOCATION_COUNTRY } from "./checkout/shipping-country";
import { sayInvalid, sayInvalidInPageWords } from "./invalid-in-page-words";

/**
 * An account address missing what the server would refuse is stopped before it
 * is sent, each problem under its own field in the words the form carries, so
 * the buyer's dialog stays open with what they typed. The server keeps the
 * last word (and is the only check without JavaScript).
 */
export function checkAddressBeforeSending(form: HTMLFormElement): void {
  sayInvalidInPageWords();
  form.addEventListener("submit", (event) => {
    const control = <T extends Element>(selector: string) => form.querySelector<T>(selector);
    const bangladesh = (control<HTMLSelectElement>('[name="shippingCountryCode"]')?.value || LOCATION_COUNTRY) === LOCATION_COUNTRY;
    const words = form.dataset;
    const problems: Array<[HTMLInputElement | null | undefined, string | undefined]> = [];
    const address = control<HTMLInputElement>('[name="address"]');
    const typed = address?.value.trim() ?? "";
    if (!typed) problems.push([address, bangladesh ? words.addressText : words.addressAbroadText]);
    else if (bangladesh && typed.length < Number(words.addressMin)) problems.push([address, words.addressShortText]);
    if (bangladesh) {
      // The picker drawn over a list takes its place (location-combobox.ts).
      const missing = (["city", "zone"] as const).find((name) => !control<HTMLSelectElement>(`select[name="${name}"]`)?.value);
      if (missing) problems.push([control<HTMLInputElement>(`[data-invalid-anchor]:has(select[name="${missing}"]) > input`), missing === "city" ? words.cityText : words.zoneText]);
    }
    const said = problems.filter((entry): entry is [HTMLInputElement, string] => Boolean(entry[0] && entry[1]));
    if (said.length === 0) return;
    event.preventDefault();
    form.querySelectorAll("[data-server-error]").forEach((message) => message.remove());
    said.forEach(([field, text]) => sayInvalid(field, text));
  });
}
