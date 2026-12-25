// A template's words land in every store that applies it, as if the merchant
// had said them. A customer's words or stars that no customer gave are
// refused; a number of customers, a year or a phone number is asked about,
// because words alone cannot tell a claim from a plain sentence.

import { toLatinDigits } from "../phone-input";
import { isStorefrontSampleQuote } from "../storefront-theme/section-samples";

export interface StorefrontClaim {
  level: "fail" | "warn";
  rule: "buyer_claim";
  message: string;
}

// Whole names: `min_rating` is a filter and `request_quote` a button.
const QUOTE = /^(?:(?:customer|buyer|review)_)?(?:quote|testimonial)$/;
const QUOTES = /(?:^|_)(?:quotes|testimonials|reviews)$/;
const QUOTED_WORDS = /^(?:text|body|words|comment|message|review)$/;
const STARS = /^(?:(?:customer|buyer|review|average|star)_)?(?:rating|stars)$/;
const STAR_VALUE = /^(?:[★☆⭐\s]+|[1-5](?:[.,]\d+)?(?:\s*\/\s*5)?)$/u;

const PEOPLE = "customers?|buyers?|clients?|shoppers?|orders?|reviews?|families|people|followers?|ক্রেতা|গ্রাহক|কাস্টমার|অর্ডার|রিভিউ|পরিবার|মানুষ";
const CLAIMS: ReadonlyArray<readonly [what: string, pattern: RegExp]> = [
  ["a phone number", /(?:wa\.me\/|(?<![\p{L}\d])(?:\+|0))\d(?:[\s-]?\d){7,13}(?![\p{L}\d])/u],
  ["a star rating", /[★⭐]{3,}|(?<![\d.])[345](?:\.\d)?\s*(?:\/\s*5(?!\d)|★|⭐)/u],
  ["a number of customers or orders", new RegExp(`\\d(?:[\\d,.]*\\d)?\\s*(?:k|m|lakh|হাজার|লাখ)?\\s*\\+?\\s*(?:(?!over|above|on)[\\p{L}\\p{M}]+\\s+){0,2}(?:${PEOPLE})`, "iu")],
  ["a year", /(?:since|established|founded(?:\s+in)?|est\.?|©|copyright)\s*(?:19|20)\d\d|(?:19|20)\d\d\s*(?:সাল|থেকে)|\d+\+?\s*(?:years of|বছর ধরে)/iu],
];

/** What `value`, at `path` in a template, a preset or a setting's default, says to buyers that no other store can stand behind. */
export function storefrontClaim(path: readonly string[], value: string | number): StorefrontClaim | null {
  const names = path.filter((name) => !/^\d+$/.test(name));
  const key = names.at(-1) ?? "";
  const text = toLatinDigits(String(value)).trim();
  if (text === "" || isStorefrontSampleQuote(value)) return null;
  if (typeof value === "string" && (QUOTE.test(key) || (QUOTED_WORDS.test(key) && QUOTES.test(names.at(-2) ?? "")))) {
    return { level: "fail", rule: "buyer_claim", message: `fills in ${key} with a customer's words ("${shown(value)}"): on every other store no customer said them. Leave it empty and draw nothing for buyers until the merchant adds a real one.` };
  }
  if (STARS.test(key) && STAR_VALUE.test(text)) {
    return { level: "fail", rule: "buyer_claim", message: `fills in ${key} with ${value}: stars no customer gave. Leave it empty; product.rating holds the stars a store's own reviews add up to.` };
  }
  if (typeof value === "number") return null;
  const claim = CLAIMS.find(([, pattern]) => pattern.test(text));
  return claim ? { level: "warn", rule: "buyer_claim", message: `says ${claim[0]} ("${shown(value)}"): it is untrue on most stores, and buyers read it as the store's own words. Leave it for the merchant to write.` } : null;
}

const shown = (text: string) => (text.length > 60 ? `${text.slice(0, 57)}...` : text);
