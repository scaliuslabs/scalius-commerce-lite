// Every plain phone field (`data-phone-country-choice`) on a page whose market
// is not the main market's one country: a number typed without its country code
// becomes one of the chosen country (`+33…`) before it is sent, so the API never
// has to guess. A market of several countries gets the choice in front of the
// field, preset by the visitor's own country when it is one of them; a market of
// one country asks nothing. Number rules load when a field is first used.
import { compactPhone } from "@scalius/shared/phone-input";
import { phoneCountryChoices, phoneCountryOption, phoneCountryWords, visitorCountry } from "@/lib/phone-countries";
import { pageLanguage } from "@/lib/store-time-zone";
import { loadLazyScript } from "./lazy-script";

type PhoneRules = typeof import("@/lib/checkout/phone-intl");
let rules: PhoneRules | null = null;
let loading: Promise<void> | undefined;

function loadRules(): Promise<void> {
  return loading ??= loadLazyScript(() => import("@/lib/checkout/phone-intl")).then((module) => { rules = module; }).catch(() => { loading = undefined; });
}

/** The calling code of a country the checkout's own phone field knows: one the page's market does not sell to, but another does. */
function checkoutCode(country: string): string | undefined {
  if (country === "BD") return "+880";
  try {
    return (JSON.parse(document.getElementById("customerPhone-field")?.dataset.phoneCountries ?? "{}") as Record<string, { code?: string } | undefined>)[country]?.code;
  } catch {
    return undefined;
  }
}

/** Gives one phone field its country. Safe to call twice. */
export function attachPhoneCountry(input: HTMLInputElement): void {
  const choices = phoneCountryChoices();
  if (choices.length === 0 || input.dataset.phoneCountryChoice === "on") return;
  input.dataset.phoneCountryChoice = "on";
  input.dataset.countryMissing = phoneCountryWords(pageLanguage()).missing;
  let own = choices.length === 1 ? choices[0]!.country : "";
  let picked = false;
  // At the checkout the number is of the country its address form shows, or of the visitor's own while nobody chose there.
  const address = () => {
    const checkout = document.getElementById("cartPageRoot")?.dataset;
    return checkout?.deliveryNeed === "none" || checkout?.deliveryMode === "pickup" ? null
      : input.form?.querySelector<HTMLSelectElement>("select[data-shipping-country]") ?? null;
  };
  /** What stands beside the number is what is stored: the code shown is the one it is read in, and without one the number is written out. */
  const reads = () => box ? box.value : address()?.value ?? own;
  let box: HTMLSelectElement | null = null;
  const bare = () => Boolean(reads() && input.value.trim()) && !compactPhone(input.value).startsWith("+");
  const settle = () => {
    if (!rules || !bare()) return;
    const read = rules.validateInternationalPhone(input.value, {}, reads());
    if (!read.ok) return;
    input.value = read.value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };

  if (choices.length > 1) {
    const language = pageLanguage();
    const select = document.createElement("select");
    select.className = input.className;
    select.setAttribute("aria-label", phoneCountryWords(language).label);
    for (const [value, words] of [["", "+"], ...choices.map((choice) => [choice.country, phoneCountryOption(choice, language)])] as Array<[string, string]>) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = words;
      select.append(option);
    }
    const show = (country: string) => {
      if (country && ![...select.options].some((option) => option.value === country)) {
        const code = checkoutCode(country);
        if (!code) return;
        const option = document.createElement("option");
        option.value = country;
        option.textContent = phoneCountryOption({ country, code }, language);
        select.append(option);
      }
      select.value = country;
    };
    /** The box follows the address form until the buyer picks a code himself. */
    const follow = () => {
      if (picked) return;
      const form = address();
      show(form && (form.dataset.decided !== undefined || !own) ? form.value : own);
    };
    box = select;
    follow();
    document.addEventListener("change", (event) => { if (event.target !== select && event.target !== input) follow(); });
    select.addEventListener("change", () => {
      picked = select.value !== "";
      void loadRules().then(settle);
    });
    const row = document.createElement("div");
    row.style.display = "flex";
    row.style.gap = "0.5rem";
    // The closed choice shows the code, which every option starts with.
    select.style.width = "6rem";
    select.style.flex = "none";
    input.before(row);
    row.append(select, input);
    void visitorCountry().then((visitor) => {
      if (picked || !choices.some((choice) => choice.country === visitor)) return;
      own = visitor!;
      follow();
      settle();
    });
  }

  input.addEventListener("focus", () => void loadRules());
  input.addEventListener("change", () => void loadRules().then(settle));
  // Sent before the rules arrived: they come first, then the same press again.
  input.form?.addEventListener("submit", (event) => {
    settle();
    if (rules || !bare()) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const form = event.currentTarget as HTMLFormElement;
    void loadRules().then(() => {
      if (rules) form.requestSubmit((event as SubmitEvent).submitter as HTMLElement | null);
    });
  }, { capture: true });
}

export function installPhoneCountryChoice(root: Document = document): void {
  if (phoneCountryChoices().length === 0) return;
  for (const input of root.querySelectorAll<HTMLInputElement>("input[data-phone-country-choice]")) attachPhoneCountry(input);
}
