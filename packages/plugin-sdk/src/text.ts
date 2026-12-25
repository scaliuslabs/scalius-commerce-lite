import { appTextIn, moneyIn, type AppSentence, type AppText, type TextReader } from "@scalius/shared/plugins/reader-text";

/**
 * Who a text is read by, from what you have at hand: a storefront render's or
 * a handler's context (`context`, `ctx`: the page's or the store's language),
 * a checkout function's or extension's input (the buyer's), an admin screen's
 * `adminContext(request)` (the staff member's), or a language tag.
 */
export type TextWhere =
  | string | null | undefined
  | { readonly store: { readonly language?: string; readonly locale: string } }
  | { readonly language?: string | null }
  | { readonly locale: string };

/** The language `where` names, and the store's country where it names one ("BD" of "bn-BD"). */
function readerOf(where: TextWhere): TextReader {
  if (typeof where !== "object" || where === null) return where;
  if ("store" in where) return { language: where.store.language ?? where.store.locale, region: /-([A-Z]{2})(?:-|$)/.exec(where.store.locale)?.[1] };
  return "locale" in where ? where.locale : where.language;
}

/**
 * An `AppText` as a plain string, for the place that needs one (your own
 * markup, a log, an address). Wherever the contract asks for a sentence, hand
 * the `AppText` over instead: the platform reads it for each reader.
 *
 *   t(context, { en: "Save", bn: "সংরক্ষণ করুন" })
 *   t(input, { words: { en: "{n} letters", bn: "{n}টি অক্ষর" }, values: { n: 12 } })   // "১২টি অক্ষর"
 */
export function t(where: TextWhere, text: AppText): string {
  return appTextIn(text, readerOf(where));
}

/**
 * Your app's sentences by name, for an app others may translate: they stay
 * `AppText`, and a word pack names them by these keys, so a key never changes
 * its meaning. A sentence with `{marks}` gets its values where it is used:
 *
 *   const words = defineWords({ points: { en: "{n} points", bn: "{n} পয়েন্ট" } });
 *   ui.text(t(ctx, { words: words.points, values: { n: 250 } }))
 */
export function defineWords<const Words extends Readonly<Record<string, AppSentence>>>(words: Words): Words {
  return words;
}

/**
 * An amount (integer minor units of its ISO currency) in a reader's language,
 * as the store writes money on its pages: whole amounts without decimals.
 * In a storefront extension pass `input.language` and money in `input.currency`.
 *
 *   moneyFor("en", { amountMinor: 35_000, currency: "BDT" })  // "৳350"
 *   moneyFor("bn", { amountMinor: 35_000, currency: "BDT" })  // "৳৩৫০"
 *   moneyFor("en", { amountMinor: 35_050, currency: "BDT" })  // "৳350.50"
 *   moneyFor("en", { amountMinor: 287, currency: "USD" })     // "$2.87"
 */
export function moneyFor(language: string | null | undefined, money: { amountMinor: number; currency: string }): string {
  return moneyIn(money, language);
}
