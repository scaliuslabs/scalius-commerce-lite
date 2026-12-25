// What the checkout phone field (./phone-field.ts) does only where the page's
// market sells to several countries, and only such a page loads: none of them
// is the buyer's by itself, so the visitor's own begins, digits that are a
// number in both the shown and the address's country are the address's, and an
// order without an address has no country until one is known or picked.
import { compactPhone } from "@scalius/shared/phone-input";
import { phoneCountryChoices, visitorCountry } from "@/lib/phone-countries";
import type { CheckoutPhoneResult } from "./phone-field";

export interface SeveralCountriesField {
  root: HTMLElement;
  input: HTMLInputElement;
  signal: AbortSignal | undefined;
  /** The country the server put first. */
  first: string;
  /** The country shown; "" while none is known. */
  country(): string;
  chosen(): "phone" | "address" | null;
  show(country: string): void;
  /** Moves to an address's country as the field's own rules allow. */
  follow(country: string): void;
  readIn(country: string): CheckoutPhoneResult;
  /** Loads the international rules; null when they did not come. */
  loadRules(): Promise<unknown>;
}

export type SeveralCountries = ReturnType<typeof severalCountries>;

export function severalCountries(field: SeveralCountriesField) {
  const { root, input, signal } = field;
  // Nothing yet says which one: only an address's country may stand in.
  let guessed = true;
  const page = root.closest<HTMLElement>("[data-delivery-need]");
  /** The address's country; pickup and services have no address whose country a number could be of. */
  const addressCountry = () => page?.dataset.deliveryNeed === "none" || page?.dataset.deliveryMode === "pickup" ? undefined
    : document.querySelector<HTMLSelectElement>("select[data-shipping-country]")?.value;

  // Decided as the order changes, never when the field is used: a browser fills a phone without focusing it.
  const settleGuess = () => {
    if (!guessed || field.chosen() === "phone") return;
    const address = addressCountry();
    if (address === undefined) {
      if (field.country()) field.show("");
    } else if (!field.country()) field.follow(address);
  };

  return {
    begin() {
      if (field.chosen() !== "phone") field.show(field.first);
      settleGuess();
      // A browser may restore the country select before the page's script runs.
      const address = addressCountry();
      if (address !== undefined) field.follow(address);
      void visitorCountry().then((own) => {
        if (!own || field.chosen() || signal?.aborted || !phoneCountryChoices().some((choice) => choice.country === own)) return;
        if (input.value.trim()) return;
        guessed = false;
        field.follow(own);
      });
      if (!page) return;
      const order = new MutationObserver(settleGuess);
      order.observe(page, { attributes: true, attributeFilter: ["data-delivery-need", "data-delivery-mode"] });
      signal?.addEventListener("abort", () => order.disconnect());
    },
    /** Whether the digits typed, a number in the country shown, are one in `next` too: then they are that one's. */
    isNumberIn(next: string, typed: CheckoutPhoneResult): boolean {
      if (compactPhone(input.value).startsWith("+")) return false;
      const there = field.readIn(next);
      if (typed.pending || there.pending) {
        void field.loadRules().then((ready) => {
          if (ready && !signal?.aborted) field.follow(next);
        });
        return false;
      }
      return there.ok;
    },
  };
}
