import { HOME_SECTION_LIMITS, homeSectionsLeftOut } from "@scalius/shared/storefront-theme/home-data";
import type { StorefrontSection } from "@scalius/shared/storefront-theme";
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
