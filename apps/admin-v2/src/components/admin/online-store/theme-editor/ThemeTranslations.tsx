/**
 * The words of the part being edited in the language the preview shows:
 * each of the store's own words with its translation under it. A
 * translation follows its words through moves, copies and template
 * switches; an empty one shows the store's own words.
 */
import { useId } from "react";
import { storefrontThemeWords, withStorefrontThemeTranslation } from "@scalius/shared/storefront-theme";
import { Field } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { useMessages } from "~/i18n";
import { themeEditorFull } from "~/i18n/theme-editor-panes";
import type { SetTheme, Theme } from "../theme-fields";

export function ThemeTranslations({ theme, part, locale, language, setDraft }: {
  theme: Theme;
  /** The part being edited: its own words are listed. */
  part: Parameters<typeof storefrontThemeWords>[1];
  locale: string;
  /** The language's name, for the heading. */
  language: string;
  setDraft: SetTheme;
}) {
  const t = useMessages(themeEditorFull);
  const id = useId();
  const words = storefrontThemeWords(theme, part);
  const translated = theme.translations?.find((row) => row.locale === locale && row.marketId === null)?.fields ?? {};
  return (
    <section className="mb-4 space-y-3 border-b border-border pb-4" aria-labelledby={`${id}-title`} data-theme-translations={locale}>
      <h3 id={`${id}-title`} className="text-heading-sm">{t("translationsTitle", { language })}</h3>
      {words.length === 0 ? <p className="text-body text-muted-foreground">{t("translationsNone")}</p> : words.map((word, index) => {
        const Control = word.length > 80 ? Textarea : Input;
        return (
          // Keyed by the words: a translation's field stays while it is typed, and another part's words are new fields.
          <Field key={word} id={`${id}-${index}`} label={word}>
            <Control
              id={`${id}-${index}`}
              lang={locale}
              dir="auto"
              value={translated[word] ?? ""}
              onChange={(event: { target: { value: string } }) => setDraft((current) => withStorefrontThemeTranslation(current, locale, word, event.target.value))}
            />
          </Field>
        );
      })}
    </section>
  );
}
