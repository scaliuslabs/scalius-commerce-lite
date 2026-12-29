/**
 * The settings of what is selected: a section, a block, an app section or
 * a fixed part. The editor opens with nothing selected, so it loads this
 * module (and the generated forms under it) after its first render, not in
 * it; the settings are there before a merchant's first click.
 */
import { DynamicSourcePicker } from "../schema-form/DynamicSourcePicker";
import { Suspense, useState, type FocusEvent, type ReactNode } from "react";
import { ChevronRight, Plus } from "lucide-react";
import {
  STOREFRONT_READY_LAYOUTS,
  storefrontSectionBlockLists,
  storefrontSettingAt,
  type ResolvedStorefrontTheme,
  type StorefrontPlatformSection,
  type StorefrontSkinRef,
} from "@scalius/shared/storefront-theme";
import { Button } from "~/components/ui/button";
import { translate, useMessages } from "~/i18n";
import { themeSettingMessages } from "~/i18n/theme-settings";
import { sectionLabelScope } from "../schema-form/label-keys";
import { settingLabelKey } from "../schema-form/labels";
import { settingFieldId } from "../schema-form/SchemaSettingsForm";
import { appSkinsByKey } from "../theme-settings";
import type { ThemeApp } from "~/lib/api-query-options/online-store";
import { lazy } from "~/lib/lazy";
import type { MediaPreviews } from "../schema-form/media-previews";
import { BlockSettingsForm, HeroAddSlides, SectionSettingsForm, sectionFieldPrefix, undrawnWords, useSectionErrors } from "../SectionSettings";
import { blockId } from "./editor-selection";
import { blockListSpec } from "./editor-state";
import { useBlockName } from "./use-editor-tree";
import type { SetTheme, Theme } from "../theme-fields";
import { EDITOR_PARTS, isResourcePage, selectedModule, type EditorPage } from "./editor-pages";
import { ListingFilterSettings, ListingGridSettings, ListingToolbarSettings } from "./ListingPanels";
import { CartContent, CmsPageContent, HomePageSettings, LandingPageSettings } from "./PagePanels";
import { ProductAppBlocksSettings } from "./ProductAppBlocks";
import { ProductMainSettings, ProductModuleSettings } from "./ProductPanels";
import { AnnouncementSettings, FooterSettings, HeaderSettings } from "./ThemeSettingsPanel";
import { AppSkinSettings, SectionSkinSettings } from "./AppSkinSettings";

export { AppSectionSettings } from "./AppSectionSettings";
export { LayoutPane } from "./LayoutPane";
export { ThemeTranslations } from "./ThemeTranslations";
export { SectionLeftOutNotice, WordsContrastNotice } from "./SectionLeftOutNotice";
export { addBlock, newSection } from "./new-content";
export { knownSectionSamples, warmSectionSamples } from "./use-section-samples";
export { SectionStyleSettings } from "./SectionStyleSettings";

// The buyer's pages' choices load only when one of those parts is selected.
const PrivatePagePanel = lazy(() => import("./PrivatePagePanels"));
export { ThemeSettingsPanel } from "./ThemeSettingsPanel";

type Settings = StorefrontPlatformSection["settings"];

/**
 * A section's errors as the merchant has met them: a field's error shows
 * once its field was left (or everything when the editor asks, from
 * "1 setting to fix"), never on a field nobody has touched yet.
 */
function useShownErrors(section: StorefrontPlatformSection, reveal: boolean) {
  const all = useSectionErrors(section);
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const prefix = sectionFieldPrefix(section.id);
  const errors = reveal ? all : new Map([...all].filter(([path]) => {
    const id = settingFieldId(prefix, path);
    for (const field of left) if (field === id || field.startsWith(`${id}-`)) return true;
    return false;
  }));
  const onBlur = (event: FocusEvent<HTMLElement>) => {
    const field = (event.target as HTMLElement).closest("[id]")?.id;
    if (field && !left.has(field)) setLeft((current) => new Set(current).add(field));
  };
  return { errors, onBlur };
}

/** A platform section setting's label, for the text edited on the canvas; null when it has none. */
export function settingName(type: string, field: string): string | null {
  const key = settingLabelKey(sectionLabelScope(type), field);
  return key ? translate(themeSettingMessages, key) : null;
}

/**
 * A platform section's own settings, with its blocks listed to open (they
 * are rows of the tree too); a hero adds slides from Files here. Where an
 * active app offers a design (skin) of the section type, the choice of
 * design comes first.
 */
export function SectionPane({ section, media, apps, canEdit, reveal, onSelectBlock, onAddBlock, onChange, onSkinChange }: {
  section: StorefrontPlatformSection;
  media: MediaPreviews;
  apps: readonly ThemeApp[];
  canEdit: boolean;
  /** Show every error at once (the merchant asked where the problem is). */
  reveal: boolean;
  onSelectBlock: (id: string) => void;
  /** Adds one more block to a list (a question, a card) and opens it. */
  onAddBlock: (path: string) => void;
  onChange: (settings: Settings) => void;
  onSkinChange: (update: (current: StorefrontSkinRef | null) => StorefrontSkinRef | null) => void;
}) {
  const { errors, onBlur } = useShownErrors(section, reveal);
  return (
    <div className="space-y-4" onBlurCapture={onBlur}>
      <SectionSkinSettings section={section} apps={apps} media={media} onChange={onSkinChange}>
        {/* What is in the section comes first: its slides, questions or cards, then its words and choices. */}
        <BlockLinks
          section={section}
          onSelectBlock={onSelectBlock}
          onAddBlock={canEdit ? onAddBlock : null}
          // A hero's slides come from Files, several at once.
          addSlides={section.type === "hero" && canEdit ? <HeroAddSlides slides={section.settings.slides} media={media} onChange={(slides) => onChange({ ...section.settings, slides })} /> : null}
        />
        <SectionSettingsForm key={section.id} section={section} undrawn={undrawnWords(section, appSkinsByKey(apps))} media={media} errors={errors} onChange={onChange} />
      </SectionSkinSettings>
    </div>
  );
}

/** A section's blocks (slides, questions, cards) as links to their own settings. */
function BlockLinks({ section, onSelectBlock, onAddBlock, addSlides }: { section: StorefrontPlatformSection; onSelectBlock: (id: string) => void; onAddBlock: ((path: string) => void) | null; addSlides: ReactNode }) {
  const labels = useMessages(themeSettingMessages);
  const blockName = useBlockName();
  const lists = storefrontSectionBlockLists(section.type)
    // A list the layout has but nobody filled yet (a hero's side banners) is empty, not absent.
    .flatMap((list) => {
      const spec = blockListSpec(section.type, list.path, section.settings);
      const items = storefrontSettingAt(section.settings, list.path);
      if (!spec || (section.type === "hero" && list.path === "sideBanners" && section.settings.layout !== "contained-banners")) return [];
      return [{ ...list, max: spec.max, items: Array.isArray(items) ? items as unknown[] : [] }];
    });
  if (lists.length === 0) return null;
  return (
    <>
      {lists.map((list) => {
        const key = settingLabelKey(sectionLabelScope(section.type), list.path);
        return (
          <section key={list.path} className="relative space-y-1.5" data-block-links={list.path}>
            <h3 className="text-body font-medium">{key ? labels(key) : list.path}</h3>
            <DynamicSourcePicker id={`${sectionFieldPrefix(section.id)}-${list.path}`} path={list.path} type="list" label={key ? labels(key) : list.path} />
            {list.items.length > 0 ? <ul className="divide-y divide-border rounded-lg border border-border">
              {list.items.map((item, index) => (
                <li key={index}>
                  <button
                    type="button"
                    onClick={() => onSelectBlock(blockId({ sectionId: section.id, path: list.path, index }))}
                    className="flex h-10 w-full items-center gap-2 px-3 text-start text-body hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="min-w-0 flex-1 truncate">{blockName(section, list.path, index, item)}</span>
                    <ChevronRight className="size-4 shrink-0 text-muted-foreground rtl:rotate-180" aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul> : null}
            {list.path === "slides" ? addSlides : null}
            {onAddBlock && list.path !== "slides" && (list.max === null || list.items.length < list.max) ? (
              <Button type="button" variant="outline" size="sm" onClick={() => onAddBlock(list.path)}>
                <Plus aria-hidden="true" />
                {labels(settingLabelKey(sectionLabelScope(section.type), list.path, "add") ?? "f.add")}
              </Button>
            ) : null}
          </section>
        );
      })}
    </>
  );
}

/** One block of a section on its own. */
export function BlockPane({ section, apps, path, index, media, reveal, onChange }: {
  section: StorefrontPlatformSection;
  apps: readonly ThemeApp[];
  path: string;
  index: number;
  media: MediaPreviews;
  reveal: boolean;
  onChange: (settings: Settings) => void;
}) {
  const { errors, onBlur } = useShownErrors(section, reveal);
  return (
    <div onBlurCapture={onBlur}>
      <BlockSettingsForm key={`${section.id}/${path}/${index}`} section={section} undrawn={undrawnWords(section, appSkinsByKey(apps))} path={path} index={index} media={media} errors={errors} onChange={onChange} />
    </div>
  );
}

/** The settings of a selected part that is not a section (partHasSettings says which have some). */
export function PartSettings({ selected, page, theme, resolved, media, apps, cmsPageId, setDraft, onRemoveLanding }: {
  selected: string;
  page: EditorPage;
  theme: Theme;
  resolved: ResolvedStorefrontTheme;
  media: MediaPreviews;
  apps: readonly ThemeApp[];
  /** The CMS page the preview shows, for its edit link. */
  cmsPageId: string | null;
  setDraft: SetTheme;
  onRemoveLanding: (slug: string) => void;
}): ReactNode {
  const shared = { theme, resolved, media, apps, setDraft };
  const module = selectedModule(selected);
  if (module) return <ProductModuleSettings theme={theme} module={module} setDraft={setDraft} />;
  switch (selected) {
    case EDITOR_PARTS.announcement: return <AnnouncementSettings theme={theme} resolved={resolved} media={media} setDraft={setDraft} />;
    case EDITOR_PARTS.header: return <HeaderSettings {...shared} />;
    case EDITOR_PARTS.footer: return <FooterSettings {...shared} />;
    case EDITOR_PARTS.page:
      if (page.kind === "home") return <HomePageSettings theme={theme} setDraft={setDraft} />;
      if (page.kind === "landing") return <LandingPageSettings theme={theme} slug={page.slug} setDraft={setDraft} onRemove={() => onRemoveLanding(page.slug)} />;
      return null;
    case EDITOR_PARTS.pageContent: return <CmsPageContent theme={theme} setDraft={setDraft} media={media} post={page.kind === "post"} pageId={cmsPageId} />;
    case EDITOR_PARTS.cart:
      return (
        <div className="space-y-6">
          <Suspense fallback={null}><PrivatePagePanel part="cart" theme={theme} setDraft={setDraft} /></Suspense>
          <CartContent />
        </div>
      );
    case EDITOR_PARTS.checkout: return <Suspense fallback={null}><PrivatePagePanel part="checkout" theme={theme} setDraft={setDraft} /></Suspense>;
    case EDITOR_PARTS.receipt: return <Suspense fallback={null}><PrivatePagePanel part="receipt" theme={theme} setDraft={setDraft} /></Suspense>;
    case EDITOR_PARTS.account: return <Suspense fallback={null}><PrivatePagePanel part="account" theme={theme} setDraft={setDraft} /></Suspense>;
    case EDITOR_PARTS.productMain:
      return (
        <AppSkinSettings unit="product_main" theme={theme} apps={apps} media={media} setDraft={setDraft}>
          {() => <ProductMainSettings {...shared} fixedLayout={isResourcePage(page) && STOREFRONT_READY_LAYOUTS.some(({ id }) => id === page.layout)} />}
        </AppSkinSettings>
      );
    case EDITOR_PARTS.productApps: return <ProductAppBlocksSettings theme={theme} apps={apps} media={media} setDraft={setDraft} />;
    case EDITOR_PARTS.listing:
      return (
        <AppSkinSettings unit="listing_main" theme={theme} apps={apps} media={media} setDraft={setDraft}>
          {() => <ListingGridSettings theme={theme} setDraft={setDraft} media={media} search={page.kind === "search"} />}
        </AppSkinSettings>
      );
    case EDITOR_PARTS.listingToolbar: return <ListingToolbarSettings theme={theme} setDraft={setDraft} />;
    case EDITOR_PARTS.listingFilters: return <ListingFilterSettings theme={theme} setDraft={setDraft} search={page.kind === "search"} />;
    default: return null;
  }
}
