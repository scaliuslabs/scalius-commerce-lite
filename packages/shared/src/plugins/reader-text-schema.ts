// The one schema of a sentence an app gives for a reader (`AppText`), apart
// from the type so that code which only reads one carries no zod.
import { z } from "zod";
import type { AppText } from "./reader-text";

/** The BCP 47 tags an app may write words in: `bn`, `pt-BR`, `zh-Hant-TW`. */
export const LANGUAGE_TAG = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|[0-9]{3}))?$/;

/** An `AppText` of 1 to `max` characters in each language; by language, English is among them. */
export function readerTextSchema(max: number): z.ZodType<AppText> {
  const words = z.string().min(1).max(max);
  return z.union([words, z.object({ en: words }).catchall(words).superRefine((texts, context) => {
    for (const tag of Object.keys(texts)) {
      if (!LANGUAGE_TAG.test(tag)) context.addIssue({ code: "custom", path: [tag], message: "Use a BCP 47 language tag such as bn or pt-BR." });
    }
  })]);
}
