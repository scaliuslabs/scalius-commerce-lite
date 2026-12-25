// The checkout phone field's countries (./phone-field.ts), in a store that sells beyond Bangladesh: which one a new number
// is read in, whose code stands beside it, and whose a number is that was typed before anybody chose a country.
import { compactPhone, toLatinDigits } from "@scalius/shared/phone-input";
import type { PhoneCountryMeta } from "@scalius/shared/phone-example";
import { loadLazyScript } from "@/scripts/lazy-script";
import type { CheckoutPhoneResult, lazyPart } from "./phone-field";
import type { PhoneHintLanguage } from "./phone-hint";
import type { SeveralCountries } from "./phone-several-countries";

export interface PhoneState {
  /** The country digits without a code are read in; "" while there is none ("+": a number names its own). */
  country: string;
  /** The number the field holds, once known: whole, and as it is shown after its code. */
  known: { value: string; shown: string } | null;
  /** The digits were typed before the buyer chose a country in the form. */
  typedUndecided: boolean;
  /** The buyer picked a code himself: it sticks. */
  picked: boolean;
}

export type PhoneAbroad = ReturnType<typeof phoneAbroad>;

/** The calling code and example of each country the store sells abroad, as the server wrote them. */
function readSoldCountries(value: string | undefined): Record<string, PhoneCountryMeta> {
  try {
    const parsed = JSON.parse(value || "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, PhoneCountryMeta>)
      : {};
  } catch {
    return {};
  }
}

/** Only a page whose market sells to several countries asks for these rules, once. */
let severalRules: ReturnType<typeof lazyPart<typeof import("./phone-several-countries")>> | undefined;

export function phoneAbroad(field: {
  root: HTMLElement;
  input: HTMLInputElement;
  signal: AbortSignal | undefined;
  state: PhoneState;
  copy: PhoneHintLanguage | undefined;
  /** Whether the store takes numbers of the country. */
  allowed: (country: string) => boolean;
  lazyPart: typeof lazyPart;
  holdsKnown: () => boolean;
  result: () => CheckoutPhoneResult;
  syncCanonical: () => CheckoutPhoneResult;
  persist: (value: string) => void;
}) {
  const { root, input, signal, state } = field;
  const soldCountries = readSoldCountries(root.dataset.phoneCountries);
  const shippingSelect = document.querySelector<HTMLSelectElement>("select[data-shipping-country]");
  let addressCountryChosen = false;
  const codeOf = (country: string) => country === "BD" ? "+880" : soldCountries[country]?.code;

  /** Shows and reads in `next`. */
  const show = (next: string) => {
    state.country = next;
    const meta = next === "BD" ? null : soldCountries[next] ?? null;
    const code = root.querySelector("[data-phone-code]");
    // Bangladesh is typed locally (01…), so it shows the country, not +880.
    if (code) code.textContent = next === "BD" ? "BD" : meta?.code ?? "+";
    // The hint and the example follow a moment later: few buyers ever change the code.
    const { copy } = field;
    if (copy) void loadLazyScript(() => import("./phone-hint"), { needed: false }).then(({ showPhoneHints }) => {
      if (!signal?.aborted && state.country === next) showPhoneHints(input, copy, next, meta);
    }, () => undefined);
    const current = field.syncCanonical();
    if (input.value.trim()) field.persist(current.ok ? current.value : "");
  };

  /** The address's country as the buyer, his draft or his account decided it, never the page's own beginning. */
  const decided = () => addressCountryChosen || shippingSelect?.dataset.decided !== undefined;
  /** In the form, now or on his last visit; the market selector alone is no choice of an address. */
  const chosenInForm = () => !shippingSelect || addressCountryChosen || shippingSelect.dataset.decided === "form";
  const severalPart = root.dataset.askCountry === undefined ? null
    : severalRules ??= field.lazyPart(() => import("./phone-several-countries"));
  let several: SeveralCountries | undefined;
  const loadSeveral = async () => {
    const part = await severalPart?.load();
    if (!part || several || signal?.aborted) return;
    several = part.severalCountries({
      root, input, signal, decided, follow,
      first: root.dataset.defaultCountry ?? "",
      address: () => shippingSelect?.value,
    });
    follow();
    if (!state.country) show("");
  };
  /** The country a new number is read in; "" where an order without an address names none. */
  const newNumberCountry = (): string | undefined => {
    const next = severalPart ? several?.begins() : shippingSelect?.value;
    if (next === undefined || next === "") return next;
    return field.allowed(next) && (next === "BD" || soldCountries[next]) ? next : undefined;
  };

  /** The first choice of a country, the number typed before it: whose is it? */
  const settleTyped = (next: string) => {
    const typed = toLatinDigits(input.value);
    if (typed.trim().startsWith("+")) return;
    void loadLazyScript(() => import("@scalius/shared/mobile-number"), { needed: false }).then(({ isMobileNumber }) => {
      if (signal?.aborted || !state.typedUndecided || state.picked || toLatinDigits(input.value) !== typed || newNumberCountry() !== next) return;
      state.typedUndecided = false;
      if (isMobileNumber(typed, next) && !isMobileNumber(typed, state.country)) show(next);
    }, () => undefined);
  };

  /**
   * The country a new number is read in changed. The number in the field stays as it was typed; only one typed while
   * nobody had chosen a country may go along with the first choice.
   */
  function follow(): void {
    const next = newNumberCountry();
    if (state.picked || next === undefined || next === state.country || field.holdsKnown()) return;
    const typed = field.result();
    // Under no country yet ("") the digits are nobody's: the first one known takes them.
    if (state.country && input.value.trim() && (typed.ok || typed.pending)) {
      if (state.typedUndecided && chosenInForm()) settleTyped(next);
      return;
    }
    if (chosenInForm()) state.typedUndecided = false;
    show(next);
  }

  return {
    codeOf,
    /** With several countries a bare number is nobody's until their rules are here. */
    waits: () => severalPart && !several && !compactPhone(input.value).startsWith("+") ? severalPart : null,
    load: loadSeveral,
    sold: (country: string): PhoneCountryMeta | null => soldCountries[country] ?? null,
    follow,

    /** The buyer begins a number: in the country the form shows. */
    newNumber(): void {
      state.typedUndecided = !chosenInForm();
      const next = newNumberCountry();
      if (!state.picked && next !== undefined && next !== state.country) show(next);
    },

    /** A whole number names its country: its code stands beside it, the address's where several share it ("+1"). */
    toOwnCountry(value: string): void {
      if (state.picked || value.startsWith(codeOf(state.country) ?? " ")) return;
      const named = ["BD", ...Object.keys(soldCountries)].filter((each) => field.allowed(each) && value.startsWith(codeOf(each)!));
      const preferred = newNumberCountry() ?? "";
      const own = named.includes(preferred) ? preferred : named[0];
      if (!own) return;
      input.value = "";
      show(own);
    },

    /** Once a kept number stands in the field: the country it begins in, and every choice from now on. */
    start(): void {
      document.addEventListener("change", (event) => {
        if (!(event.target as Element | null)?.matches?.("select[data-shipping-country]")) return;
        addressCountryChosen = true;
        follow();
      }, { signal });
      if (severalPart) void loadSeveral();
      else follow();
    },
  };
}
