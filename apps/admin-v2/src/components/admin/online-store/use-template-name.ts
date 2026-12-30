import { STOREFRONT_TEMPLATE_WORDS, type StorefrontTemplateId } from "@scalius/shared/storefront-theme";
import { getLocale, useMessages } from "~/i18n";
import { onlineStoreCommonMessages } from "~/i18n/online-store-common";
import type { ThemeApp } from "~/lib/api-query-options/online-store";

/** A template's name from its key: a built-in template's in the dashboard's language, an app's as the app names it. */
export function useTemplateName(apps: readonly ThemeApp[]): (key: string) => string {
  const t = useMessages(onlineStoreCommonMessages);
  return (key) => {
    if (Object.hasOwn(STOREFRONT_TEMPLATE_WORDS, key)) return STOREFRONT_TEMPLATE_WORDS[key as StorefrontTemplateId].name[getLocale() === "bn" ? "bn" : "en"];
    // An app's template the API no longer lists has no name here: it reads as an app's template, never as its key.
    for (const app of apps) {
      const template = app.templates.find((each) => each.key === key);
      if (template) return template.name;
    }
    return t("templateUnknown");
  };
}
