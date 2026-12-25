import { HOME_SECTION_LIMITS, homeSectionsLeftOut } from "@scalius/shared/storefront-theme/home-data";
import { STOREFRONT_THEME_MIN_CONTRAST, type StorefrontSection } from "@scalius/shared/storefront-theme";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { useMessages } from "~/i18n";
import { themeEditorFull } from "~/i18n/theme-editor-panes";

/** Said when this section needs more reads than one page may make, so the store leaves it out. */
export function SectionLeftOutNotice({ section, sections }: { section: StorefrontSection; sections: readonly StorefrontSection[] }) {
  const t = useMessages(themeEditorFull);
  const limit = homeSectionsLeftOut(sections).get(section.id);
  return limit === undefined ? null : (
    <Alert variant="warning" data-section-left-out>
      <AlertDescription>{t(`leftOut.${limit}`, { count: HOME_SECTION_LIMITS[limit] })}</AlertDescription>
    </Alert>
  );
}

/** Said when a banner has no shade and its words are hard to read on the photo the preview shows; the merchant's choice stands. */
export function WordsContrastNotice({ ratio }: { ratio: number | undefined }) {
  const t = useMessages(themeEditorFull);
  return ratio === undefined || ratio >= STOREFRONT_THEME_MIN_CONTRAST ? null : (
    <Alert variant="warning" data-words-contrast>
      <AlertDescription>{t("wordsContrast", { ratio, min: STOREFRONT_THEME_MIN_CONTRAST })}</AlertDescription>
    </Alert>
  );
}
