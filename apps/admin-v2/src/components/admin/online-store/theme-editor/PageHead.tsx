import { Plus } from "lucide-react";
import { STOREFRONT_DEFAULT_LAYOUT, STOREFRONT_OWN_LAYOUTS_MAX, setStorefrontSearchLayout, storefrontOwnLayoutCount } from "@scalius/shared/storefront-theme";
import { Button } from "~/components/ui/button";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { useMessages } from "~/i18n";
import { themeEditorFull } from "~/i18n/theme-editor-panes";
import type { NavigationResourceOption } from "~/lib/api-query-options/navigation";
import { NavigationResourcePicker } from "../NavigationResourcePicker";
import type { Theme } from "../theme-fields";
import { isResourcePage, pageLayout, type EditorPage } from "./editor-pages";
import { layoutOptions } from "./layout-options";
import { pageHeadClassName, resourceList, type DefaultResource } from "./PagePicker";

/**
 * Above the tree of a page kind that has layouts: which one is edited (and
 * making another), and which of the store's own the canvas shows it with.
 * Search results are a listing with nothing of the store's to choose: their
 * layout is chosen for them here.
 */
export function PageHead({ theme, page, shown, onLayout, onTheme, onNewLayout, onResource }: {
  theme: Theme;
  page: EditorPage;
  /** What the canvas shows it with; null for search results. */
  shown: DefaultResource | null;
  /** The layout to edit; null: the theme's default. */
  onLayout: (id: string | null) => void;
  /** Search results take their layout from the theme itself. */
  onTheme: (update: (theme: Theme) => Theme) => void;
  /** Absent for staff who may only view the theme. */
  onNewLayout?: () => void;
  onResource: (resource: NavigationResourceOption) => void;
}) {
  const t = useMessages(themeEditorFull);
  const layout = pageLayout(theme, page);
  if (!layout) return null;
  const full = storefrontOwnLayoutCount(theme) >= STOREFRONT_OWN_LAYOUTS_MAX;
  return (
    <div className={pageHeadClassName} data-page-head={page.kind}>
      <label htmlFor="theme-page-layout" className="text-muted-foreground">{t("layout")}</label>
      <div className="flex min-w-0 items-center gap-1">
        <SearchableSelect
          id="theme-page-layout"
          value={layout.id ?? STOREFRONT_DEFAULT_LAYOUT}
          onValueChange={(value) => {
            const id = value === STOREFRONT_DEFAULT_LAYOUT ? null : value;
            if (page.kind === "search") onTheme((current) => setStorefrontSearchLayout(current, id));
            else onLayout(id);
          }}
          options={layoutOptions(theme, layout.kind, t)}
          disabled={page.kind === "search" && !onNewLayout}
          triggerClassName="min-w-0 flex-1"
        />
        {onNewLayout && page.kind !== "search" ? (
          <Button type="button" variant="ghost" size="icon" aria-label={t("layoutNew")} title={full ? t("layoutLimit", { count: STOREFRONT_OWN_LAYOUTS_MAX }) : t("layoutNew")} disabled={full} onClick={onNewLayout}>
            <Plus aria-hidden="true" />
          </Button>
        ) : null}
      </div>
      {shown && isResourcePage(page) ? (
        <>
          <label htmlFor={`theme-preview-${page.kind}`} className="text-muted-foreground">{t("previewedWith")}</label>
          <NavigationResourcePicker
            id={`theme-preview-${page.kind}`}
            {...resourceList(page.kind)}
            value={shown.resource?.id ?? ""}
            fallbackLabel={shown.resource?.name ?? (shown.loading ? "…" : t(shown.failed ? "resourceFailed" : "previewedNone"))}
            onValueChange={onResource}
          />
        </>
      ) : null}
    </div>
  );
}
