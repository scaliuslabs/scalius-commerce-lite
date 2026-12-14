import { getApiV1AdminAuthLanguage, putApiV1AdminAuthLanguage } from "@scalius/api-client/sdk";
import { BUILD_LOCALE, getLocale, setLocale, type Locale } from "~/i18n";
import { apiData } from "~/lib/api";

/*
 * The dashboard language follows the staff member, not the browser. This
 * browser's last language is the first paint (`~/i18n` reads it before the
 * first render); the account's choice, once read, replaces it. A choice made
 * here (store menu, search palette: `chooseAccountLocale`) is saved to the
 * account, so every other browser follows on its next load.
 * Loaded after the shell's first render, and by those choices.
 */

/** Saves the language the staff member just chose. A failed save leaves this browser in it; the next choice saves again. */
export function saveAccountLocale(locale: Locale): Promise<void> {
  return putApiV1AdminAuthLanguage({ body: { language: locale } }).then(() => undefined, () => undefined);
}

/** How long a language switch waits for its save before it reloads anyway. */
const SAVE_BEFORE_RELOAD_MS = 4000;

/**
 * The staff member's choice: saved to the account and shown. A dashboard build
 * carries one language, so showing the other reloads; the save goes first, or
 * the reloaded dashboard would follow the account's old language back.
 */
export async function chooseAccountLocale(locale: Locale): Promise<void> {
  const saving = saveAccountLocale(locale);
  if (BUILD_LOCALE !== null && locale !== BUILD_LOCALE) {
    await Promise.race([saving, new Promise((resolve) => setTimeout(resolve, SAVE_BEFORE_RELOAD_MS))]);
  }
  setLocale(locale);
}

/** Once per dashboard load: the account's language, when the staff member chose one, replaces this browser's. */
export async function followAccountLocale(): Promise<void> {
  const shown = getLocale();
  const { language } = await apiData(getApiV1AdminAuthLanguage()).catch(() => ({ language: null }));
  // A choice made here while the read was in flight is newer than the account's answer.
  if (language && getLocale() === shown) setLocale(language);
}
