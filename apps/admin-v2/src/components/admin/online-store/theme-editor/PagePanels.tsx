/**
 * A page's own settings: what the homepage shows (its sections, or one
 * product's page), a landing page's search engine listing (title,
 * description, address, hidden from search engines), and where a CMS page's
 * words are edited.
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  STOREFRONT_LANDING_DESCRIPTION_MAX,
  STOREFRONT_LANDING_TITLE_MAX,
} from "@scalius/shared/storefront-theme";
import { SearchListingCard } from "~/components/admin/search-listing/SearchListingCard";
import { Button } from "~/components/ui/button";
import { RadioGroup, RadioGroupItem } from "~/components/ui/radio-group";
import { useMessages } from "~/i18n";
import { onlineStoreMessages } from "~/i18n/online-store";
import { themeEditorFull } from "~/i18n/theme-editor-panes";
import { productsByIdsQueryOptions } from "~/lib/api-query-options/products";
import type { MediaPreviews } from "../schema-form/media-previews";
import { READING_LABEL_SCOPE, readingSettingSpec } from "../schema-form/registry-forms";
import { ProductSelect } from "../schema-form/resource-fields";
import { SchemaSettingsForm } from "../schema-form/SchemaSettingsForm";
import { Field } from "../shared";
import type { SetTheme, Theme } from "../theme-fields";
import { THEME_FIELD_IDS } from "../theme-settings";

/**
 * What `/` shows: the homepage sections, or one product's page (a store that
 * sells one product). A one-product homepage cannot be saved without its product.
 */
export function HomePageSettings({ theme, setDraft }: { theme: Theme; setDraft: SetTheme }) {
  const t = useMessages(onlineStoreMessages);
  const mode = theme.pages.homeMode;
  const productId = (mode.kind === "product" ? mode.productId : null) ?? "";
  // Switching to sections and back keeps the product chosen before.
  const [lastProduct, setLastProduct] = useState(productId);
  const { data } = useQuery(productsByIdsQueryOptions(productId ? [productId] : []));
  const productName = data?.products.find((product) => product.id === productId)?.name;
  const setMode = (homeMode: Theme["pages"]["homeMode"]) =>
    setDraft((current) => ({ ...current, pages: { ...current.pages, homeMode } }));
  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <p className="text-body font-medium">{t("homeMode")}</p>
        <p className="text-body text-muted-foreground">{t("homeModeHelp")}</p>
      </div>
      <RadioGroup
        value={mode.kind}
        aria-label={t("homeMode")}
        onValueChange={(kind) => setMode(kind === "product" ? { kind: "product", productId: productId || lastProduct || null } : { kind: "sections" })}
      >
        {(["sections", "product"] as const).map((value) => (
          <label key={value} className="flex min-h-11 items-start gap-2 py-1 text-body">
            <span className="flex h-lh items-center"><RadioGroupItem value={value}/></span>
            <span>
              <span className="block font-medium">{t(`homeMode_${value}`)}</span>
              <span className="block text-muted-foreground">{t(`homeMode_${value}Help`)}</span>
            </span>
          </label>
        ))}
      </RadioGroup>
      {mode.kind === "product" ? (
        <Field id={THEME_FIELD_IDS.homeProduct} label={t("homeProduct")} help={t("homeProductHelp")}>
          <ProductSelect
            id={THEME_FIELD_IDS.homeProduct}
            value={productId}
            name={productName}
            onChange={(value) => {
              setLastProduct(value);
              setMode({ kind: "product", productId: value });
            }}
          />
        </Field>
      ) : null}
    </div>
  );
}

/**
 * A landing page's search engine listing (the shared card every resource
 * uses): its title (the page's `<title>` and heading), description, address
 * and whether search engines may list it; and removing the page. Its handle
 * is fixed once created: a new address is a new page.
 */
export function LandingPageSettings({ theme, slug, setDraft, onRemove }: {
  theme: Theme;
  slug: string;
  setDraft: SetTheme;
  onRemove: () => void;
}) {
  const t = useMessages(themeEditorFull);
  const page = theme.pages.landing[slug];
  if (!page) return null;
  const update = (patch: Partial<typeof page>) => setDraft((current) => {
    const existing = current.pages.landing[slug];
    return existing ? { ...current, pages: { ...current.pages, landing: { ...current.pages.landing, [slug]: { ...existing, ...patch } } } } : current;
  });
  return (
    <div className="space-y-4">
      <SearchListingCard
        resource="page"
        path={`/pages/${slug}`}
        value={{ title: page.title, description: page.description, hidden: page.noIndex === true }}
        fallbackTitle=""
        errors={{
          title: page.title.trim() === "" ? t("landingTitleRequired") : undefined,
          description: page.description.length > STOREFRONT_LANDING_DESCRIPTION_MAX ? t("landingDescriptionTooLong", { max: STOREFRONT_LANDING_DESCRIPTION_MAX }) : undefined,
        }}
        onChange={(next) => update({
          ...(next.title !== undefined ? { title: next.title.slice(0, STOREFRONT_LANDING_TITLE_MAX) } : {}),
          ...(next.description !== undefined ? { description: next.description } : {}),
          // Hiding a page from search engines also leaves the sitemap; showing it again keeps the stored sitemap choice.
          ...(next.hidden !== undefined ? { noIndex: next.hidden || undefined } : {}),
        })}
      />
      <Button type="button" variant="destructive" size="sm" onClick={onRemove}>{t("removeLanding")}</Button>
    </div>
  );
}

/** The cart and checkout form: their fields and words follow the checkout settings; the template adds sections around them. */
export function CartContent() {
  const t = useMessages(themeEditorFull);
  return (
    <div className="space-y-3">
      <p className="text-body text-muted-foreground">{t("cartMainHelp")}</p>
      <Button asChild variant="outline">
        <Link to="/admin/settings/checkout">{t("editCheckout")}</Link>
      </Button>
    </div>
  );
}

/** How a page's or a post's words and photo are set, and where the words themselves are written (Content). */
export function CmsPageContent({ theme, setDraft, media, pageId, post }: { theme: Theme; setDraft: SetTheme; media: MediaPreviews; pageId: string | null; post: boolean }) {
  const t = useMessages(themeEditorFull);
  const kind = post ? "post" : "page";
  return (
    <div className="space-y-4">
      <SchemaSettingsForm
        idPrefix="theme-reading"
        scope={READING_LABEL_SCOPE}
        spec={readingSettingSpec(kind)}
        value={theme.blocks[kind]}
        onChange={(settings) => setDraft((current) => ({ ...current, blocks: { ...current.blocks, [kind]: settings } }))}
        media={media}
      />
      <p className="text-body text-muted-foreground">{t("pageContentHelp")}</p>
      {pageId ? (
        <Button asChild variant="outline">
          {post
            ? <Link to="/admin/articles/$articleId/edit" params={{ articleId: pageId }}>{t("editPostContent")}</Link>
            : <Link to="/admin/pages/$pageId/edit" params={{ pageId }}>{t("editPageContent")}</Link>}
        </Button>
      ) : null}
    </div>
  );
}
