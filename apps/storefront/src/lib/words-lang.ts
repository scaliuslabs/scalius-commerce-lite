/** Letters only: a number or a price in Bangla digits says nothing of the words. */
const BENGALI = /[\u0985-\u09B9\u09CE\u09DC-\u09E1\u09F0\u09F1]/gu;
const LATIN = /\p{Script=Latin}/gu;

/**
 * `lang` for the merchant's or a buyer's own words: "bn" where they are
 * mostly in Bangla letters, whatever language the page is in. Bangla then has
 * the room between lines and the weight its letters need (theme-foundation.css)
 * and is read aloud as Bangla. Undefined leaves the page's language.
 */
export function wordsLang(words: string | null | undefined): "bn" | undefined {
  if (!words) return undefined;
  const bengali = words.match(BENGALI)?.length ?? 0;
  return bengali > 0 && bengali >= (words.match(LATIN)?.length ?? 0) ? "bn" : undefined;
}
