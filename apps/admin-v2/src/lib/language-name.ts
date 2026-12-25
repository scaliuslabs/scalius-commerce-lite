/** A language's name in the dashboard's language ("Bangla" / "বাংলা"), else its code. */
export function languageName(locale: string, uiLocale: string): string {
  try {
    const name = new Intl.DisplayNames([uiLocale], { type: "language" }).of(locale);
    return name && name !== locale ? name : locale.toUpperCase();
  } catch {
    return locale.toUpperCase();
  }
}

/** The language's own name ("বাংলা" for bn), for a second line. */
export function nativeLanguageName(locale: string): string {
  return languageName(locale, locale);
}
