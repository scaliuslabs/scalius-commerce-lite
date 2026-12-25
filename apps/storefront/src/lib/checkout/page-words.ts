import type { CheckoutLanguageData } from "@scalius/shared/checkout-language";
import { PAGE_PHRASES } from "./page-phrases.gen";

/** A checkout language with only the phrases the page's own scripts read (the server draws the rest). */
export function pageWords<Language extends { languageData: CheckoutLanguageData }>(page: keyof typeof PAGE_PHRASES, language: Language): Language {
  const words = language.languageData;
  return { ...language, languageData: Object.fromEntries(PAGE_PHRASES[page].map((key) => [key, words[key]])) as CheckoutLanguageData };
}
