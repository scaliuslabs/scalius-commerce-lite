// One sentence an app writes for whoever reads it, in as many languages as
// the app has. Kept free of zod: the SDK root and the sandbox wrapper bundle it.

/**
 * What an app says to a reader, wherever it says something: one string, in
 * English as the manifest is, or the sentence by language with English among
 * them (`{ en: "…", bn: "…" }`, BCP 47 tags). The platform picks the reader's.
 */
export type AppText = string | { readonly en: string; readonly [locale: string]: string };

/** The entry of `texts` for a language: its exact tag, else its base language (`pt-BR`, then `pt`). */
export function textByLanguage<T>(language: string | null | undefined, texts: Readonly<Record<string, T>>): T | undefined {
  if (!language) return undefined;
  const wanted = language.toLowerCase();
  for (const tag of [wanted, wanted.split("-")[0]!]) {
    const match = Object.keys(texts).find((key) => key.toLowerCase() === tag);
    if (match !== undefined) return texts[match];
  }
  return undefined;
}

/** An app's sentence as one reader reads it: the exact tag, its base language, else English. */
export function appTextIn(text: AppText, language?: string | null): string {
  return typeof text === "string" ? text : textByLanguage(language, text) ?? text.en;
}

/** The same sentence with every language passed through `change` (a mask, a cut). */
export function mapAppText(text: AppText, change: (words: string) => string): AppText {
  if (typeof text === "string") return change(text);
  const changed: { en: string; [locale: string]: string } = { en: change(text.en) };
  for (const [language, words] of Object.entries(text)) changed[language] = change(words);
  return changed;
}

/** Whether a value that crossed a boundary is an `AppText`. */
export function isAppText(value: unknown): value is AppText {
  if (typeof value === "string") return true;
  return typeof value === "object" && value !== null && "en" in value && Object.values(value).every((words) => typeof words === "string");
}
