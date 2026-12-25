// Countries and currencies by name (Intl, CLDR). A name is a word: it takes the
// language of the words it stands among, never the page's. On a German page whose
// words fall back to English the banner reads "Shopping from Bangladesh?" and the
// country form, labelled "Country/region", offers "Germany". `words` is that language:
// the checkout copy's code where the copy is the merchant's checkout language, else
// `builtInWords()`.
import { pageLanguage } from "./store-time-zone";
import { storefrontLanguage } from "./storefront-language";

/** The language of the storefront's own words on this page: Bangla on a Bangla page, else English. */
export const builtInWords = () => storefrontLanguage(pageLanguage());

function nameOf(type: "region" | "currency", code: string, words: string): string {
  try {
    return new Intl.DisplayNames([words, "en"], { type }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** A country's name in the language of the words around it, else its code. */
export const countryName = (code: string, words: string) => nameOf("region", code, words);

/** Countries to choose from, by name. */
export function countryChoices(codes: Iterable<string>, words: string): Array<{ code: string; name: string }> {
  return Array.from(codes, (code) => ({ code, name: countryName(code, words) }))
    .sort((left, right) => left.name.localeCompare(right.name, words));
}

/** "British Pound (GBP)": a currency by name, else its code. */
export function currencyName(code: string, words: string): string {
  const name = nameOf("currency", code, words);
  return name === code ? code : `${name} (${code})`;
}
