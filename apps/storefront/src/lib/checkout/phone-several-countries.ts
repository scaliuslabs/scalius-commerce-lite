// What the checkout phone field (./phone-field.ts) does only where the page's
// market sells to several countries, and only such a page loads: until the
// buyer, his draft or his account decides one, none of them is his by itself.
// So the visitor's own begins, and an order without an address has no country
// until one is known or picked.
import { phoneCountryChoices, visitorCountry } from "@/lib/phone-countries";

export interface SeveralCountriesField {
  root: HTMLElement;
  input: HTMLInputElement;
  signal: AbortSignal | undefined;
  /** The country the server put first. */
  first: string;
  /** Whether somebody chose the address's country. */
  decided(): boolean;
  /** The country the address form shows. */
  address(): string | undefined;
  /** The country a new number is read in may have changed. */
  follow(): void;
}

export type SeveralCountries = ReturnType<typeof severalCountries>;

export function severalCountries(field: SeveralCountriesField) {
  const { root, input, signal } = field;
  const page = root.closest<HTMLElement>("[data-delivery-need]");
  /** Pickup and services have no address whose country a number could be of. */
  const ships = () => page?.dataset.deliveryNeed !== "none" && page?.dataset.deliveryMode !== "pickup";
  let visitor: string | null = null;

  void visitorCountry().then((own) => {
    if (!own || signal?.aborted || input.value.trim() || !phoneCountryChoices().some((choice) => choice.country === own)) return;
    visitor = own;
    field.follow();
  });
  // Decided as the order changes, never when the field is used: a browser fills a phone without focusing it.
  if (page) {
    const order = new MutationObserver(() => field.follow());
    order.observe(page, { attributes: true, attributeFilter: ["data-delivery-need", "data-delivery-mode"] });
    signal?.addEventListener("abort", () => order.disconnect());
  }

  return {
    /** The country a new number is read in: the one decided, else the visitor's own, else the page's; "" without an address. */
    begins: (): string => field.decided() && field.address() ? field.address()!
      : visitor ?? (ships() ? field.address() ?? field.first : ""),
  };
}
