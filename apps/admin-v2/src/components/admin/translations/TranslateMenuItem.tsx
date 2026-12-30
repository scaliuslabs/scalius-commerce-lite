// A product, collection or category page's "Translate" action (Shopify's
// pattern): an item in its "More actions" menu that opens Translate & adapt on
// this resource. Offered once the store has a second language. The dashboard's
// own probe (lib/store-reach-probe.tsx) already reads the store's languages
// into the query cache, so this page asks the API nothing and downloads no
// translation code; translate & adapt picks the store's first other language.
import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { DropdownMenuItem } from "~/components/ui/dropdown-menu";
import { useMessages } from "~/i18n";
import { resourceMessages } from "~/i18n/resource";
import { storeLanguagesQueryOptions } from "~/lib/api-query-options/store-languages";
import type { TranslationEditorType } from "~/lib/translation-types";

/** The menu item, or null while the store has only its default language (or the item is new). */
export function useTranslateMenuItem(type: TranslationEditorType, id: string | undefined): ReactNode {
  const r = useMessages(resourceMessages);
  const { data: hasSecondLanguage } = useQuery({
    ...storeLanguagesQueryOptions(),
    // Never fetches here: the probe fills this key. It brings the read's own function all the same: the key's one
    // query takes it from whoever asked last, so a page without one left the probe's next read with nothing to call.
    enabled: false,
    select: (languages) => languages.length > 1,
  });
  if (!id || !hasSecondLanguage) return null;
  return (
    <DropdownMenuItem key="translate" asChild>
      <Link to="/admin/translations" search={{ type, id }}>{r("translate")}</Link>
    </DropdownMenuItem>
  );
}
