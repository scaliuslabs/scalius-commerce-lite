/** The layouts of a page kind as choices of the dashboard's select: the theme's default, the merchant's, the ready-made ones. */
import { storefrontLayoutList, storefrontLayoutName, type StorefrontPageTemplate } from "@scalius/shared/storefront-theme";
import { wordsIn } from "@scalius/shared/plugins/reader-text";
import type { SearchableSelectOption } from "~/components/ui/searchable-select";
import { getLocale } from "~/i18n";
import type { Theme } from "../theme-fields";

export function layoutOptions(theme: Theme, kind: StorefrontPageTemplate, t: (key: "layoutGroup_own" | "layoutGroup_ready") => string): SearchableSelectOption[] {
  return storefrontLayoutList(theme, kind).map((layout) => ({
    value: layout.id,
    label: storefrontLayoutName(layout, getLocale()),
    ...(layout.for ? { description: wordsIn(layout.for, getLocale()) } : {}),
    ...(layout.source === "default" ? {} : { group: t(`layoutGroup_${layout.source}`) }),
  }));
}
