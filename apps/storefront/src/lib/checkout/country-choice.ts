/**
 * The one state of the checkout's country, where the store sells to several: the one decided last. The ways it is decided
 * are listed in rules/markets/one-country-in-the-checkout.md; what it does to the address is ./address-form.ts's.
 */
import { readMarketSelectionCookie } from "@scalius/shared/market-selection";
import { checkoutText } from "@/lib/checkout-text";
import { currentPresence } from "@/lib/presence-url";
import { readCheckoutDeliveryMode } from "./delivery-mode";
import type { findNamedCheckoutControl } from "./form-controls";
import { COUNTRY_ADDRESS_FIELDS, forgetDraftAddress, readCheckoutFormDraft, type CheckoutFormDraft } from "./session-state";
import { LOCATION_COUNTRY } from "./shipping-country";

const BILLING_PLACE_FIELDS = ["billingDependentLocality", "billingLocality", "billingAdminArea", "billingPostalCode"] as const;

/** The countries some shipping zone serves, from the store's rates on the page; null when they can't be read. */
let served: Set<string> | null | undefined;
function zoneCountries(): Set<string> | null {
  if (served !== undefined) return served;
  try {
    const rates = JSON.parse(document.querySelector("script[data-shipping-rates]")?.textContent || "[]") as Array<{ kind?: string; countries?: Array<{ code?: unknown }> }>;
    served = new Set((Array.isArray(rates) ? rates : []).filter((rate) => rate.kind !== "pickup")
      .flatMap((rate) => (rate.countries ?? []).flatMap((entry) => typeof entry.code === "string" ? [entry.code] : [])));
  } catch {
    // Unreadable: no country is named as unserved.
    served = null;
  }
  return served;
}

/** The country's name as the server wrote it into the form: in its list, or beside the one country such a store sells to. */
function nameOf(country: string): string {
  const field = document.querySelector<HTMLSelectElement | HTMLInputElement>('[name="shippingCountryCode"]');
  return (field instanceof HTMLSelectElement ? [...field.options].find((option) => option.value === country)?.text.trim() : field?.dataset.countryName) || country;
}

/** A country no shipping zone serves says so by name (MARKETS-DESIGN step 3b); null where one does. */
export function noDeliveryReason(country: string, text: string): string | null {
  const zones = zoneCountries();
  return country === LOCATION_COUNTRY || !zones || zones.has(country) ? null : checkoutText(text, { country: nameOf(country) });
}

export function countryChoice(form: {
  /** Every field of an address, and which of them are Bangladesh's own. */
  fields: readonly string[];
  isLocationField: (field: string) => boolean;
  control: (field: string) => ReturnType<typeof findNamedCheckoutControl>;
  country: () => string;
  empty: (fields: readonly string[]) => void;
  emptyPlace: () => void;
  onCountry: (leaving: boolean) => void;
  onAddress: () => void;
  onPutBack: () => void;
  signal: AbortSignal;
}) {
  const { country, empty, signal } = form;
  served = undefined;
  const select = () => document.querySelector<HTMLSelectElement>("select[data-shipping-country]");
  /** The country a cart with nothing to ship is billed in: the same one, in its own field. */
  const billing = () => document.querySelector<HTMLSelectElement>("select[data-billing-country]");
  const offers = (field: HTMLSelectElement, code: string) => [...field.options].some((option) => option.value === code);
  /** The countries of the page's own market. */
  const sold = () => (document.getElementById("checkout-meta")?.dataset.marketCountries ?? "").split(" ");
  /** The buyer chose the country: here, by the market selector, or in the draft he left. No account's address moves it. */
  let chosen = false;
  /** Here, since the page opened: a draft that comes later (the account had to confirm it) is the older decision. */
  let chosenHere = false;
  /** Where this page stands: its own country and the last press in the market selector. A draft chosen elsewhere is older. */
  let standsAt: string | undefined;
  /** The country decided last, whatever a browser writes into the field without a word. */
  let decidedOn = country();
  let filling = false;
  let leaving = false;

  /** The market selector on the page says the form's country. */
  const showAbove = () => {
    const code = select()?.value;
    for (const above of code ? document.querySelectorAll<HTMLSelectElement>('select[name="country_code"]') : []) if (offers(above, code!)) above.value = code!;
  };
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
    form.emptyPlace();
    forgetDraftAddress();
    syncBilling();
    showAbove();
    form.onCountry(leaving);
  }, { signal });
  billing()?.addEventListener("change", () => {
    const code = billing()!.value;
    if (readCheckoutDeliveryMode() !== "none" || code === select()?.value) return;
    empty(BILLING_PLACE_FIELDS);
    goTo(code);
  }, { signal });
  // Choosing in the market selector chooses here; the page then leaves for that country's own.
  document.addEventListener("submit", (event) => {
    const market = event.target;
    if (!(market instanceof HTMLFormElement) || !market.querySelector('[name="country_code"]') || market.querySelector('[name="locale_code"]')) return;
    leaving = true;
    goTo(market.querySelector<HTMLInputElement | HTMLSelectElement>('[name="country_code"]')!.value);
  }, { signal });
  // Back and reload: a browser puts the form of last time back after the page's script ran, and tells nobody. A page it
  // kept alive is not on its way out any more.
  window.addEventListener("pageshow", () => {
    leaving = false;
    const field = select();
    if (!field) return;
    if (field.value !== decidedOn) {
      field.value = decidedOn;
      form.emptyPlace();
      showAbove();
      form.onPutBack();
    }
    syncBilling();
    form.onAddress();
  }, { signal });

  return {
    goTo,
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
      if (field && page) {
        const cookie = readMarketSelectionCookie(document.cookie);
        const pick = cookie?.stamp && cookie.presence === (currentPresence() ?? "") && sold().includes(cookie.country) ? cookie : null;
        standsAt = pick ? `${page}:${pick.stamp}` : page;
        const draft = readCheckoutFormDraft();
        let opens = pick?.country ?? page;
        const kept = draft?.shippingCountryCode;
        if (kept && draft.shippingCountryPage === standsAt && offers(field, kept)) opens = kept;
        // Nobody chose there either: the delivery of that page's country is in the draft and the hand-off all the same.
        else if (draft && (kept ?? draft.shippingCountryPage?.split(":")[0] ?? opens) !== opens) forgetDraftAddress(true);
        chosen = Boolean(pick) || kept === opens;
        if (chosen) field.dataset.decided = kept === opens ? "form" : "pick";
        if (offers(field, opens)) {
          decidedOn = opens;
          // The browser put its own back, from before that decision.
          if (field.value !== opens) empty(COUNTRY_ADDRESS_FIELDS);
          field.value = opens;
        }
      }
      showAbove();
    },

    /** The draft's country, unless the buyer chose one since the page opened. */
    restore(code: string): void {
      if (!chosenHere) follow(code);
    },

    /** An account's address, where nobody chose a country: to its own, if the page's market sells and delivers there. */
    accountGoesTo(code: string): void {
      const zones = zoneCountries();
      if (!chosen && !readCheckoutFormDraft()?.shippingCountryCode && sold().includes(code) && (code === LOCATION_COUNTRY || !zones || zones.has(code))) follow(code);
    },

    own(draft: CheckoutFormDraft): CheckoutFormDraft {
      const here = country();
      const same = (draft.shippingCountryCode ?? here) === here;
      return Object.fromEntries(Object.entries(draft).filter(([field]) => !(COUNTRY_ADDRESS_FIELDS as readonly string[]).includes(field)
        || (same && form.isLocationField(field) === (here === LOCATION_COUNTRY))));
    },

    unchosen: (values: Readonly<Record<string, string | undefined>>): boolean =>
      Boolean(standsAt) && !chosen && values.shippingCountryCode === select()?.dataset.pageCountry && !form.fields.some((field) => values[field]),
  };
}
