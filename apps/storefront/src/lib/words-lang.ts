import { pageLanguage } from "@/lib/store-time-zone";

/** Letters only: a number or a price in Bangla digits says nothing of the words. */
const BENGALI = /[\u0985-\u09B9\u09CE\u09DC-\u09E1\u09F0\u09F1]/gu;
const OTHER_LETTERS = /^(?:bn|hi|ne|mr|ta|te|ar|ur|fa|he)\b/i;
const LATIN = /\p{Script=Latin}/gu;

/**
 * `lang` for the merchant's or a buyer's own words: "bn" where they are
 * mostly in Bangla letters, whatever language the page is in. Bangla then has
 * the room between lines and the weight its letters need (theme-foundation.css)
 * and is read aloud as Bangla. On a page whose own language is not written in
 * Latin letters "en" where they mostly are: a brand or "Smartphones" is then
 * read and divided as English. Undefined leaves the page's language.
 */
export function wordsLang(words: string | null | undefined): "bn" | "en" | undefined {
  if (!words) return undefined;
  const bengali = words.match(BENGALI)?.length ?? 0;
  const latin = words.match(LATIN)?.length ?? 0;
  if (bengali > 0 && bengali >= latin) return "bn";
  return latin > 0 && OTHER_LETTERS.test(pageLanguage()) ? "en" : undefined;
}
