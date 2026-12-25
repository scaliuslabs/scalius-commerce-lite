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

/** Gives one phone field its country. Safe to call twice. */
export function attachPhoneCountry(input: HTMLInputElement): void {
  const choices = phoneCountryChoices();
  if (choices.length === 0 || input.dataset.phoneCountryChoice === "on") return;
  input.dataset.phoneCountryChoice = "on";
  input.dataset.countryMissing = phoneCountryWords(pageLanguage()).missing;
  let country = choices.length === 1 ? choices[0]!.country : "";
  const bare = () => Boolean(country && input.value.trim()) && !compactPhone(input.value).startsWith("+");
  const settle = () => {
    if (!rules || !bare()) return;
    const read = rules.validateInternationalPhone(input.value, {}, country);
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
    select.addEventListener("change", () => {
      country = select.value;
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
    void visitorCountry().then((own) => {
      if (country || !choices.some((choice) => choice.country === own)) return;
      country = own!;
      select.value = own!;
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
