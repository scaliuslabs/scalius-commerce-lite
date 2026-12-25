// The country of a phone typed on a page without its country code: the page's
// market's, when it sells to one. A market of several countries is never
// guessed at: the field asks (scripts/phone-country-choice.ts, the sign-in
// window, checkout's picker), preset by the visitor's own country, and a number
// without a country is refused. Server renders read the market from the
// request's layout payload; browser code reads the `data-phone-countries`
// Layout.astro writes on <html> ("DE+49 FR+33") for every page whose bare
// numbers the API would not read the same way by itself.
import { baseLanguage } from "@scalius/shared/locale-format";
import { getRuntimePhoneCountries } from "./api/runtime";
import { storeRegion } from "./store-time-zone";

export interface PhoneCountryChoice {
  country: string;
  /** `+33` */
  code: string;
}

/** The countries the page states, in the browser; empty on a page of the main market's one country. */
export function phoneCountryChoices(): PhoneCountryChoice[] {
  const stated = typeof document === "undefined" ? undefined : document.documentElement.dataset.phoneCountries;
  return (stated ?? "").split(" ").flatMap((entry) => {
    const [, country, code] = /^([A-Z]{2})(\+\d{1,4})$/.exec(entry) ?? [];
    return country && code ? [{ country, code }] : [];
  });
}

function pagePhoneCountries(): string[] {
  const server = getRuntimePhoneCountries();
  if (server) return server;
  const stated = phoneCountryChoices().map((choice) => choice.country);
  return stated.length > 0 ? stated : [storeRegion()];
}

/** The one country a bare number typed on this page is read in; null where the page's market has several. */
export function pagePhoneCountry(): string | null {
  const countries = pagePhoneCountries();
  return countries.length === 1 ? countries[0]! : null;
}

let asked: Promise<string | null> | undefined;

/** The visitor's own country (their connection's), asked once and only where a field needs it; null when unknown. */
export function visitorCountry(): Promise<string | null> {
  return asked ??= fetch("/api/market-suggestion", { credentials: "same-origin", headers: { Accept: "application/json" } })
    .then(async (response) => response.ok ? ((await response.json()) as { country?: string | null }).country ?? null : null)
    .catch(() => null);
}

const WORDS = {
  en: { label: "Country code", missing: "Choose your number's country, or start it with + and the country code." },
  bn: { label: "দেশের কোড", missing: "নম্বরের দেশ বেছে নিন, বা + আর দেশের কোড দিয়ে শুরু করুন।" },
} as const;

export function phoneCountryWords(language: string): { label: string; missing: string } {
  return WORDS[baseLanguage(language) === "bn" ? "bn" : "en"];
}

/** "+33 France": the code first, so a closed choice always shows it. */
export function phoneCountryOption({ country, code }: PhoneCountryChoice, language: string): string {
  try {
    return `${code} ${new Intl.DisplayNames([language, "en"], { type: "region" }).of(country) ?? country}`;
  } catch {
    return `${code} ${country}`;
  }
}
