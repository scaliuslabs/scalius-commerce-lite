// One sentence an app writes for whoever reads it, in as many languages as
// the app has, and the one way it is read. Kept free of zod: the SDK root and
// the sandbox wrapper bundle it.
import { currencyExponent } from "../currency-policy";
import { formatNumber, numberLocale } from "../locale-format";
import { moneyText } from "../money-format";
import { isRecord } from "../record";

/** A sentence by language (BCP 47 tags), English among them: `{ en: "Points", bn: "পয়েন্ট" }`. */
export type AppSentence = { readonly en: string; readonly [locale: string]: string };

/** Words without values, in English or by language: a name, a label, a storefront part's default. */
export type AppWords = string | AppSentence;

/**
 * What a sentence's `{mark}` stands for: a number or an amount (integer minor
 * units), which each reader sees in their own digits and format; a string as
 * it is (a courier's name, an order number); or words of their own language.
 */
export type AppTextValue = number | { readonly amountMinor: number; readonly currency: string } | string | AppSentence;

/**
 * What an app says to a reader, wherever it says something: one string, in
 * English as the manifest is; the sentence by language; or that with values:
 *
 *   { words: { en: "Use {points} points (−{off})", bn: "{points} পয়েন্ট ব্যবহার করুন (−{off})" },
 *     values: { points: 250, off: { amountMinor: 25_000, currency: "BDT" } } }
 *
 * The platform picks the words of the reader's language and writes the values as
 * the reader's pages do, also where the words fall back to English.
 */
export type AppText = string | AppSentence | { readonly words: string | AppSentence; readonly values: Readonly<Record<string, AppTextValue>> };

/** Who reads: a language tag, with the store's country where numbers follow it. */
export type TextReader = string | null | undefined | { readonly language: string | null | undefined; readonly region?: string | null };

/** A `{mark}` of a sentence, as word packs write it. */
const MARK = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;

/** The names of a sentence's marks. */
export function textMarks(words: string): Set<string> {
  return new Set(Array.from(words.matchAll(MARK), (match) => match[1]!));
}

/** The entry of `texts` for a language: its exact tag, else its base language (`pt-BR`, then `pt`); an empty text is none. */
export function textByLanguage<T>(language: string | null | undefined, texts: Readonly<Record<string, T>>): T | undefined {
  if (!language) return undefined;
  const wanted = language.toLowerCase();
  for (const tag of [wanted, wanted.split("-")[0]!]) {
    const match = Object.keys(texts).find((key) => key.toLowerCase() === tag);
    if (match !== undefined && texts[match] !== "") return texts[match];
  }
  return undefined;
}

/** Words as a page shows them: in the first of `languages` they have (the page's, then the store's), else English. */
export function wordsIn(words: AppWords, ...languages: ReadonlyArray<string | null | undefined>): string {
  if (typeof words === "string") return words;
  for (const language of languages) {
    const own = textByLanguage(language, words);
    if (own !== undefined) return own;
  }
  return words.en;
}

const readerIn = (reader: TextReader) => {
  const { language, region = null } = typeof reader === "object" && reader !== null ? reader : { language: reader };
  return { language: language || "en", region };
};

/** An amount as the store writes money for a reader: ৳1,250, ৳১,২৫০, "18,99 €". */
export function moneyIn(money: { readonly amountMinor: number; readonly currency: string }, reader?: TextReader): string {
  const digits = currencyExponent(money.currency);
  return moneyText(money.amountMinor / 10 ** digits, money.currency, digits, readerIn(reader));
}

type Valued = Exclude<AppText, string | AppSentence>;
const isValued = (text: AppText): text is Valued => typeof text === "object" && "values" in text;

/** An app's sentence as one reader reads it: the exact tag, its base language, else English, with its values written as the reader's pages write them. */
export function appTextIn(text: AppText, reader?: TextReader): string {
  if (typeof text === "string") return text;
  const own = readerIn(reader);
  if (!isValued(text)) return textByLanguage(own.language, text) ?? text.en;
  const words = typeof text.words === "string" ? text.words : textByLanguage(own.language, text.words) ?? text.words.en;
  return words.replace(MARK, (mark, name: string) => {
    const value = Object.hasOwn(text.values, name) ? text.values[name] : undefined;
    if (value === undefined) return mark;
    if (typeof value === "number") return formatNumber(value, numberLocale(own.language, own.region));
    if (typeof value === "object" && typeof value.amountMinor === "number") {
      return moneyIn(value as { amountMinor: number; currency: string }, own);
    }
    return appTextIn(value as string | AppSentence, own);
  });
}

/** The English words alone, `{marks}` unfilled: writing values takes the currency table, which no app need carry for a refusal. */
export function englishWords(text: AppText): string {
  const words = typeof text === "object" && isValued(text) ? text.words : text;
  return typeof words === "string" ? words : words.en;
}

function mapSentence<T extends string | AppSentence>(text: T, change: (words: string) => string): string | AppSentence {
  if (typeof text === "string") return change(text);
  const changed: { en: string; [locale: string]: string } = { en: change(text.en) };
  for (const [language, words] of Object.entries(text)) changed[language] = change(words);
  return changed;
}

/** The same sentence with its words, and its values that are words, passed through `change` in every language (a mask, a cut). */
export function mapAppText(text: AppText, change: (words: string) => string): AppText {
  if (typeof text === "string" || !isValued(text)) return mapSentence(text, change);
  const values = Object.entries(text.values).map(([name, value]) =>
    [name, typeof value === "number" || (typeof value === "object" && "amountMinor" in value) ? value : mapSentence(value as string | AppSentence, change)] as const);
  return { words: mapSentence(text.words, change), values: Object.fromEntries(values) };
}

const isSentence = (value: unknown): value is string | AppSentence =>
  typeof value === "string" || (isRecord(value) && "en" in value && Object.values(value).every((words) => typeof words === "string"));
const isValue = (value: unknown): value is AppTextValue =>
  isSentence(value) || Number.isFinite(value) || (isRecord(value) && Number.isSafeInteger(value.amountMinor) && typeof value.currency === "string");

/** Whether a value that crossed a boundary is an `AppText`. */
export function isAppText(value: unknown): value is AppText {
  return isSentence(value) || (isRecord(value) && isSentence(value.words) && isRecord(value.values) && Object.values(value.values).every(isValue));
}

/** Whether a text has words of its own for a language (a plain string has only English). */
export function saysIn(text: AppText, language: string): boolean {
  const words = typeof text === "object" && isValued(text) ? text.words : text;
  return typeof words === "string" ? language === "en" : Boolean((textByLanguage(language, words) as string | undefined)?.trim());
}

/**
 * What is wrong with a sentence's marks, in the author's words: a mark no
 * value fills, a value one language leaves out, or (words without values,
 * `defineWords`) a mark only some languages have. Empty when all fit.
 */
export function textMarkProblems(text: AppText): string[] {
  const valued = typeof text === "object" && isValued(text) ? text : null;
  const words = valued ? valued.words : text as string | AppSentence;
  const sentences = typeof words === "string" ? { en: words } : words;
  const expected = valued ? new Set(Object.keys(valued.values)) : textMarks(sentences.en);
  return Object.entries(sentences).flatMap(([language, sentence]) => {
    const marks = textMarks(sentence);
    return [
      ...[...marks].filter((mark) => !expected.has(mark)).map((mark) => `${language}: {${mark}} ${valued ? "has no value" : "is not in the English words"}`),
      ...[...expected].filter((mark) => !marks.has(mark)).map((mark) => `${language}: ${valued ? "the value " : ""}{${mark}} is left out`),
    ];
  });
}
