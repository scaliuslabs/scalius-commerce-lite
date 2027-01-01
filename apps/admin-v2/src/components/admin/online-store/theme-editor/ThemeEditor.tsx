/**
 * The theme editor (Online store → Themes → Customize), built to the rules
 * of the leading site builders:
 *
 * - a 48 px top bar: back, the theme's state and one autosave status, the
 *   page switcher, the previewed market and language, the device and the
 *   frame's size, undo, redo, history and Publish;
 * - a 320 px sidebar with the page's layers and Theme settings; below
 *   1600 px a selection's settings take the tree's place in the same
 *   column, from 1600 px they sit in a right column that is always there;
 *   below 1024 px the sidebar is a drawer, below 768 px a bottom sheet with
 *   a bottom bar;
 * - the real storefront at a true device width, scaled to fit, with hover
 *   and selection drawn above it. Nothing selected, hovered, saved or opened
 *   ever changes the frame's box, and edits show in it before they are
 *   saved (use-preview-sync.ts).
 */
import { seededName } from "~/lib/seeded-names";
import { storeLanguagesQueryOptions } from "~/lib/api-query-options/store-languages";
import { DynamicSourceResource, SettingBindingScope } from "../schema-form/binding-context";
import { PresenceSlot } from "~/lib/realtime/store";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { Plus, Rows3, SlidersHorizontal } from "lucide-react";
import {
  STOREFRONT_DEFAULT_LAYOUT,
  STOREFRONT_SECTION_REGISTRY,
  STOREFRONT_SECTION_RENDERERS,
  failedFitConditions,
  isStorefrontAppSection,
  storefrontSectionBlockLists,
  storefrontSettingAt,
  storefrontThemeInLook,
  storefrontThemeSectionLists,
  withStorefrontPartTranslations,
  type StorefrontPlatformSection,
  type StorefrontSection,
  type StorefrontThemeColorSet,
  type StorefrontThemeDocument,
  type StorefrontTemplateChoice,
} from "@scalius/shared/storefront-theme";
import { presencePath as presencePathOf } from "@scalius/shared/markets";
import { PLUGIN_HOME_SECTIONS_MAX } from "@scalius/shared/plugins/storefront";
import { cn } from "@scalius/shared/utils";
import { toast } from "~/lib/toast";
import { useToastsAboveBar } from "~/lib/toast-lift";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/components/ui/tabs";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import { useActorText } from "~/components/admin/shared/ActorName";
import { UnsavedChangesGuard } from "~/components/admin/shared/UnsavedChangesGuard";
import { typingIn } from "~/components/admin/layout/shortcuts";
import { useHasPermission } from "~/contexts/PermissionContext";
import { useMediaQuery } from "~/hooks/use-media-query";
import { useOpenedOnce } from "~/hooks/use-opened-once";
import { formatDateTime, getLocale, useMessages } from "~/i18n";
import type { ThemePreviewPart, ThemePreviewRect, ThemeTextField } from "@scalius/shared/theme-editor-bridge";
import { CanvasTextEditor, type CanvasTextHandle, type CanvasTextSession } from "./CanvasTextEditor";
import { canvasTextControlId, canvasTextField, commitCanvasText, type CanvasTextResult } from "./canvas-text";
import { themeEditorMessages } from "~/i18n/theme-editor";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import type { NavigationResourceOption } from "~/lib/api-query-options/navigation";
import { themeLayoutsQueryOptions } from "~/lib/api-query-options/layouts";
import { marketsQueryOptions } from "~/lib/api-query-options/markets";
import { goneFromApp } from "~/components/admin/apps/theme-app-parts";
import { themePartsNotShown } from "~/components/admin/apps/theme-parts-not-shown";
import { themeWorkspaceQueryOptions, type ThemeWorkspaceDocument } from "~/lib/api-query-options/online-store";
import { languageName } from "~/lib/language-name";
import { ahead } from "~/lib/ahead";
import { lazy } from "~/lib/lazy";
import { appSectionFieldPrefix, appSettingDefaults, appSettingFieldId, appSettingFixes } from "../schema-form/app-settings";
import { useMediaPreviews } from "../schema-form/media-previews";
import { LandingPageLinks } from "../landing-page-links";
import { StarterLanguage } from "./starter-language";
import { settingErrors } from "../schema-form/errors";
import { useFitReason } from "../use-fit-reason";
import { appBlocksByKey, appSkinsByKey, resolveThemeForStore, themeColorSets, toggleProductModule, withSectionSkin } from "../theme-settings";
import { actionErrorText } from "../action-error";
import { useTemplateName } from "../use-template-name";
import { useLogo } from "../logo-color";
import { appTemplates } from "../theme-library";
import type { DesignView } from "./DesignPanel";
import { ThemeFormContext } from "../pictures/form-context";
import { PreviewColorSetContext, ShowPreviewDeviceContext, ShowPreviewPartContext, themeProblemTarget, type ThemeRevealRequest } from "../theme-reveal";
import type { SetTheme } from "../theme-fields";
import { useOpenThemePreview } from "../theme-preview";
import type { AiPage } from "./AiDraftDialog";
import { DESKTOP_WIDTHS, type DesktopWidth, type FrameBox, type PreviewDevice, type PreviewZoom } from "./canvas-geometry";
import { CanvasStructure } from "./CanvasStructure";
import { EditorCanvas, type SelectionActions, type PreviewNotice } from "./EditorCanvas";
import {
  EDITOR_PARTS,
  editPageView,
  isResourcePage,
  isSamplePage,
  moduleId,
  pageExists,
  pageFixedPart,
  pageLayout,
  pageMain,
  pageOfPlace,
  pageSections,
  pageTemplate,
  pageView,
  previewPath,
  samePage,
  selectedModule,
  withPageSections,
  type EditorPage,
  type ResourcePageKind,
} from "./editor-pages";
import { parseBlockId, selectionMark } from "./editor-selection";
import { appSectionsByKey } from "./section-names";
import {
  addBlockedReason,
  draftedSections,
  duplicateBlock,
  duplicateSection,
  fromPageItems,
  insertItem,
  mapSection,
  moveBlock,
  moveItem,
  newAppSection,
  pageItems,
  removeBlock,
  removeSection,
  toggleBlockHidden,
  unopenedAiSections,
  withSectionStyle,
  type PageItem,
} from "./editor-state";
import { EditorTopBar, MarketSwitcher, TopBarButton } from "./EditorTopBar";
import { ShortcutsDialog, matchesEditorShortcut } from "./EditorShortcuts";
import { landingPresetSections, landingPresets } from "./landing-presets";
import { CreateLandingDialog, PageHeadPlace, PagePicker, layoutName, useDefaultResources, usePageName } from "./PagePicker";
import type { LibraryChoice, LibraryOption } from "./SectionLibrary";
import { SettingsEmpty, SettingsPane, partHasSettings, usePartTitle, type PaneActions } from "./SettingsPanel";
import { themeVersionDocumentQuery } from "./theme-history-queries";
import { useSectionName } from "./section-names";
import { useBlockName, useEditorTree } from "./use-editor-tree";
import { previewPagesMax, usePreview } from "./use-preview";
import { usePreviewSync } from "./use-preview-sync";
import { THEME_PRESENCE_KEY, useThemeDraft } from "./use-theme-draft";
import { heldSettingCount } from "./saveable-draft";

type Section = StorefrontSection;

/**
 * What the first render does not need loads after it (research P13): the
 * selection's settings (the editor opens with nothing selected), Theme
 * settings, the library, publishing, history and Draft with AI. The panes
 * load on idle right after the first render, so they are there by the first
 * click, and with them what adding a section or a block needs (its sample
 * content); a dialog loads when it first opens.
 */
let panes: typeof import("./SelectionPanes") | null = null;
const loadPanes = ahead(async () => (panes = await import("./SelectionPanes")));
// The editor opens on the Design tab: the tree of sections, with drag and drop, is behind the other one.
const loadTree = ahead(() => import("./LayerTree"));
const LayerTree = lazy(() => loadTree().then((module) => ({ default: module.LayerTree })));
// The editor opens on the home page, which has no layouts.
const loadPageHead = ahead(() => import("./PageHead"));
const PageHead = lazy(() => loadPageHead().then((module) => ({ default: module.PageHead })));
const SectionPane = lazy(() => loadPanes().then((module) => ({ default: module.SectionPane })));
const BlockPane = lazy(() => loadPanes().then((module) => ({ default: module.BlockPane })));
const PartSettings = lazy(() => loadPanes().then((module) => ({ default: module.PartSettings })));
const AppSectionSettings = lazy(() => loadPanes().then((module) => ({ default: module.AppSectionSettings })));
const SectionLeftOutNotice = lazy(() => loadPanes().then((module) => ({ default: module.SectionLeftOutNotice })));
const LayoutPane = lazy(() => loadPanes().then((module) => ({ default: module.LayoutPane })));
const NewLayoutDialog = lazy(() => import("./LayoutDialogs").then((module) => ({ default: module.NewLayoutDialog })));
const RemoveLayoutDialog = lazy(() => import("./LayoutDialogs").then((module) => ({ default: module.RemoveLayoutDialog })));
const ThemeTranslations = lazy(() => loadPanes().then((module) => ({ default: module.ThemeTranslations })));
const WordsContrastNotice = lazy(() => loadPanes().then((module) => ({ default: module.WordsContrastNotice })));
const SectionStyleSettings = lazy(() => loadPanes().then((module) => ({ default: module.SectionStyleSettings })));
const DesignPanel = lazy(() => loadPanes().then((module) => ({ default: module.DesignPanel })));
const SectionLibrary = lazy(() => import("./SampledSectionLibrary").then((module) => ({ default: module.SampledSectionLibrary })));
const PublishDialog = lazy(() => import("./PublishDialog").then((module) => ({ default: module.PublishDialog })));
const ThemeHistory = lazy(() => import("./ThemeHistory").then((module) => ({ default: module.ThemeHistory })));
const AiDraftDialog = lazy(() => import("./AiDraftDialog").then((module) => ({ default: module.AiDraftDialog })));

/** The first problem's data path in a platform section's settings ("slides.0.alt"), or null. */
function firstSettingError(section: StorefrontPlatformSection): string | null {
  return settingErrors(STOREFRONT_SECTION_REGISTRY[section.type].settings, section.settings).keys().next().value ?? null;
}

/** The phone's Layers / Theme / Add bar; toasts (removed, undo) sit above it, never over it. */
function PhoneBottomBar({ label, children }: { label: string; children: ReactNode }) {
  const bar = useRef<HTMLElement>(null);
  useToastsAboveBar(bar);
  return <nav ref={bar} aria-label={label} className="z-40 flex h-14 gap-1 border-t border-border bg-card px-2">{children}</nav>;
}

/** The section a document path points into (`pages.home.3.settings.app`), if it is one. */
function sectionAtPath(theme: StorefrontThemeDocument, path: string): StorefrontSection | null {
  const list = storefrontThemeSectionLists(theme).find((each) => path.startsWith(`${each.path}.`));
  return list?.sections[Number(path.slice(list.path.length + 1).split(".")[0])] ?? null;
}

/** Puts the cursor in a field once the (lazy) pane draws it: its code may take a few seconds on a slow connection. */
function focusWhenShown(id: string, focus = true, expand?: string) {
  const until = Date.now() + 8000;
  let frame = 0;
  // The merchant moved on (clicked or typed elsewhere): never take the cursor back.
  const stop = () => {
    cancelAnimationFrame(frame);
    window.removeEventListener("pointerdown", stop, true);
    window.removeEventListener("keydown", stop, true);
  };
  const attempt = () => {
    const field = document.getElementById(id);
    const target = field?.matches("input, textarea, button, select") ? field : field?.querySelector<HTMLElement>("input, textarea, button, select");
    if (target) {
      stop();
      if (focus) target.focus();
      target.scrollIntoView({ block: "center" });
      return;
    }
    // A collapsed list item holds the field: open it (a click, not the merchant's own pointer).
    if (expand) document.querySelector<HTMLElement>(expand)?.click();
    if (Date.now() < until) frame = requestAnimationFrame(attempt);
    else stop();
  };
  // Capture: the click or key that asked for this has already passed the window.
  window.addEventListener("pointerdown", stop, true);
  window.addEventListener("keydown", stop, true);
  frame = requestAnimationFrame(attempt);
}

/** How long the canvas and the draft stand still before other pages are drawn ahead. */
const PAGES_AHEAD_DELAY_MS = 1_200;
/** The pages merchants spend their time on, the likeliest first. */
const LIKELY_PAGES = ["home", "product", "collection", "cart"] as const;
/** On a line that saves data only what is asked for is drawn. */
const savesData = () => (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData === true;

/** Per-browser view choices (research P3: the zoom is remembered). */
const VIEW_KEY = "scalius.themeEditor.view";
type EditorTab = "design" | "sections";
interface ViewChoices { zoom: PreviewZoom; desktopWidth: DesktopWidth; sidebar: boolean; tab: EditorTab }
function readView(): ViewChoices {
  try {
    const value = JSON.parse(localStorage.getItem(VIEW_KEY) ?? "null") as Partial<ViewChoices> | null;
    return {
      zoom: value?.zoom === "actual" ? "actual" : "fit",
      desktopWidth: DESKTOP_WIDTHS.includes(value?.desktopWidth as DesktopWidth) ? value!.desktopWidth! : "fill",
      sidebar: value?.sidebar !== false,
      // A shop is given its look first; from then on the tab the merchant worked in opens.
      tab: value?.tab === "sections" ? "sections" : "design",
    };
  } catch {
    return { zoom: "fit", desktopWidth: "fill", sidebar: true, tab: "design" };
  }
}
function writeView(view: ViewChoices) {
  try {
    localStorage.setItem(VIEW_KEY, JSON.stringify(view));
  } catch {
    // A private window keeps the defaults.
  }
}

/** Sections with a setting to fix (what saves meanwhile is their saved value), for their rows. */
function useHeldSections(held: readonly string[]) {
  const t = useMessages(themeEditorMessages);
  return useMemo(() => {
    const map = new Map<string, string>();
    for (const part of held) {
      if (part.startsWith("section:")) map.set(part.slice(part.lastIndexOf(":") + 1), t("sectionNeedsFix"));
    }
    return map;
  }, [held, t]);
}

export function ThemeEditor({ workspace, refetch, staffId = null }: {
  workspace: ThemeWorkspaceDocument;
  refetch: () => Promise<{ data?: ThemeWorkspaceDocument }>;
  /** The signed-in staff member, whose unsaved edits this browser keeps. */
  staffId?: string | null;
}) {
  const t = useMessages(themeEditorMessages);
  const canEdit = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_THEME_EDIT);
  const canConnectAgent = useHasPermission(ADMIN_PERMISSIONS.AGENT_ACCESS_MANAGE);
  const media = useMediaPreviews(workspace.media);
  const appSections = useMemo(() => appSectionsByKey(workspace.apps), [workspace.apps]);
  const templateName = useTemplateName(workspace.apps);
  const presets = useMemo(() => landingPresets(workspace.apps), [workspace.apps]);
  const draftApps = useMemo(() => ({
    sections: appSections,
    blocks: appBlocksByKey(workspace.apps),
    skins: appSkinsByKey(workspace.apps),
  }), [appSections, workspace.apps]);
  const draft = useThemeDraft({ workspace, refetch, canEdit, apps: draftApps, staffId });
  const conflictActorText = useActorText(draft.conflict?.by);
  const whole = draft.working;
  const [page, setPageState] = useState<EditorPage>({ kind: "home" });
  // What everything below edits and shows: the document as this page sees it, a named layout in the default's place.
  const theme = useMemo(() => pageView(whole, page), [whole, page]);
  const storeShape = workspace.storeShape;
  const resolved = useMemo(() => resolveThemeForStore(theme, storeShape as Parameters<typeof resolveThemeForStore>[1]), [theme, storeShape]);
  const sectionName = useSectionName(appSections);
  const logo = useLogo(whole.brand.logo ? media.previews.get(whole.brand.logo)?.url : null);
  const blockName = useBlockName();
  const pageNameOf = usePageName();
  const partTitle = usePartTitle();
  const openPreviewTab = useOpenThemePreview();

  // ── Layout (research §5) ─────────────────────────────────────────────────
  const wide = useMediaQuery("(min-width: 1600px)");
  const desktop = useMediaQuery("(min-width: 1024px)");
  const phone = !useMediaQuery("(min-width: 768px)");
  const [textSession, setTextSession] = useState<CanvasTextSession | null>(null);
  const [textDirty, setTextDirty] = useState(false);
  const textControl = useRef<CanvasTextHandle>(null);
  const textNonce = useRef(0);
  const afterText = (action: () => void) => textControl.current ? textControl.current.finish(action) : action();
  const [view, setViewState] = useState<ViewChoices>(readView);
  const setView = (next: Partial<ViewChoices>) => afterText(() => setViewState((current) => {
    const value = { ...current, ...next };
    writeView(value);
    return value;
  }));
  /** The panel slides only after a toggle the merchant made, never on load (P14). */
  const [animated, setAnimated] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [sheet, setSheet] = useState<"half" | "full">("half");
  const [deviceChoice, setDevice] = useState<PreviewDevice>("desktop");
  /** A setting only one device shows is seen on that one; the next setting comes back to the merchant's own. */
  const [settingDevice, setSettingDevice] = useState<PreviewDevice | null>(null);
  const device: PreviewDevice = phone ? "phone" : settingDevice ?? deviceChoice;
  const [inspector, setInspector] = useState(true);
  const [scale, setScale] = useState(1);
  const sidebarShown = desktop ? view.sidebar : drawerOpen;

  // ── Page, resource and market ────────────────────────────────────────────
  const [resources, setResources] = useState<Partial<Record<ResourcePageKind, NavigationResourceOption>>>({});
  const resourceKind = isResourcePage(page) ? page.kind : null;
  const [canvasUp, setCanvasUp] = useState(false);
  const defaults = useDefaultResources(resourceKind, canvasUp);
  const resource = resourceKind ? resources[resourceKind] ?? defaults[resourceKind].resource : null;
  const markets = useQuery(marketsQueryOptions());
  const queryClient = useQueryClient();
  const languages = useQuery(storeLanguagesQueryOptions());
  const marketOptions = useMemo(() => {
    const own = (markets.data ?? [])
    .filter((market) => market.status === "active" && market.presence)
    .map((market) => {
      const presence = market.presence!;
      const country = market.countries[0] ?? "";
      return {
        value: presence.value,
        locale: presence.locale,
        short: `${country}${country ? " · " : ""}${presence.locale.toUpperCase()}`,
        label: `${seededName(market)} · ${languageName(presence.locale, getLocale())}`,
        backup: market.isBackup,
      };
    });
    // Each other published language has its own address (`/bn`) on the backup market.
    const others = (languages.data ?? []).filter((each) => each.published).flatMap((each) => each.presences
      .filter((address) => !own.some((option) => option.value === address))
      .map((address) => ({
        value: address,
        locale: each.locale,
        short: address.toUpperCase(),
        label: languageName(each.locale, getLocale()),
        backup: false,
      })));
    return [...own, ...others];
  }, [markets.data, languages.data]);
  const [presence, setPresence] = useState("");
  const defaultLocale = marketOptions.find((option) => option.backup)?.locale ?? null;
  const previewLocale = marketOptions.find((option) => option.value === presence)?.locale ?? defaultLocale;
  const [previewRevision, setPreviewRevision] = useState<number | null>(null);
  // An older version on the canvas is read-only: the panes show it and take no edits until "Current draft".
  const editable = canEdit && previewRevision === null;
  const versionDocument = useQuery(themeVersionDocumentQuery(page.kind === "landing" ? previewRevision : null));
  const versionLacksPage = page.kind === "landing" && previewRevision !== null && versionDocument.data !== undefined && !versionDocument.data.pages.landing[page.slug];
  /** Where the preview opens a page in the market it shows; null while its product (collection, page) is not known. */
  const addressOf = (target: EditorPage) => {
    const base = previewPath(target, isResourcePage(target) ? (resources[target.kind] ?? defaults[target.kind].resource)?.url ?? null : null);
    return base === null ? null : presencePathOf(presence || null, base);
  };
  const path = versionLacksPage ? presencePathOf(presence || null, "/") : addressOf(page);

  // ── Selection ────────────────────────────────────────────────────────────
  const tab = view.tab;
  const setTab = (next: EditorTab) => setViewState((current) => {
    if (current.tab === next) return current;
    const value = { ...current, tab: next };
    writeView(value);
    return value;
  });
  const [selectedField, setSelectedField] = useState<ThemeTextField | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const sections = pageSections(theme, page);
  const main = pageMain(theme, page);
  const items = useMemo(() => (sections ? pageItems(sections, main) : []), [sections, main]);
  const block = parseBlockId(selected);
  const selectedSection = sections?.find((section) => section.id === (block?.sectionId ?? selected)) ?? null;

  const setPage = (next: EditorPage) => afterText(() => {
    setPageState(next);
    setSelected(null);
    setSelectedField(null);
  });
  // A landing page undone or restored away: back to the homepage; a layout: back to the theme's default.
  useEffect(() => {
    if (!pageExists(whole, page)) setPage(isResourcePage(page) ? { kind: page.kind } : { kind: "home" });
  }, [page, whole]); // eslint-disable-line react-hooks/exhaustive-deps -- setPage is stable in effect
  // A selection that is gone (undo, a removal elsewhere) is dropped.
  useEffect(() => {
    if (!selected) return;
    const sectionId = block?.sectionId ?? selected;
    const isSection = sections?.some((section) => section.id === sectionId);
    const isPart = Object.values(EDITOR_PARTS).includes(selected as never) || selectedModule(selected) !== null;
    if (!isSection && !isPart) setSelected(null);
    if (block && selectedSection && block.index >= ((storefrontSettingAt(selectedSection.settings, block.path) as unknown[] | undefined)?.length ?? 0)) setSelected(block.sectionId);
  }, [theme, selected]); // eslint-disable-line react-hooks/exhaustive-deps -- re-checked per document

  // ── Preview ──────────────────────────────────────────────────────────────
  const [revealErrors, setRevealErrors] = useState(false);
  const [themeReveal, setThemeReveal] = useState<ThemeRevealRequest | null>(null);
  // The colours the canvas shows are always ones buyers see: the set asked for (the one a group edits), else the one the shop opens in.
  const [askedColorSet, setPreviewColorSet] = useState<StorefrontThemeColorSet | null>(null);
  const previewColorSet: StorefrontThemeColorSet = askedColorSet && themeColorSets(theme).includes(askedColorSet) ? askedColorSet
    : themeColorSets(theme)[0]!;
  const previewColors = useMemo(() => ({ set: previewColorSet, setSet: setPreviewColorSet }), [previewColorSet]);
  const select = useCallback((id: string | null, from: "tree" | "preview" | "other" = "other") => {
    setSelected(id);
    setSelectedField(null);
    setRevealErrors(false);
    setThemeReveal(null);
    if (!id) return;
    setTab("sections");
    const sectionId = parseBlockId(id)?.sectionId ?? id;
    if (sections?.find((section) => section.id === sectionId)?.aiDraft) draft.dispatch({ type: "opened", id: sectionId });
    if (!desktop) {
      setDrawerOpen(true);
      if (from === "preview") setSheet("half");
    }
  }, [sections, draft, desktop]);
  // A landing page or a layout the merchant just made is the storefront's to draw
  // once the draft that holds it is saved: the preview waits for that.
  const pageSaved = previewRevision !== null || !draft.saved.theme || pageExists(draft.saved.theme, page);
  const preview = usePreview({
    draftRevision: draft.saved.revision,
    sourceRevision: previewRevision,
    path: draft.saved.revision > 0 && pageSaved ? path : null,
    inspector,
    onSelect: (id, field) => afterText(() => {
      select(id, "preview");
      const section = sections?.find((entry) => entry.id === id);
      if (field && section && canvasTextField(section, field, appSections)) {
        setSelectedField(field);
        // Selection reveals the exact setting without moving keyboard focus.
        focusWhenShown(canvasTextControlId(section, field), false);
      }
    }),
    onEditText: (id, field, rect) => startText(id, field, rect),
    onKey: (press) => handleKey(press, null),
  });
  // While another page is on its way up, the canvas shows the last one: it is not this page's to select or edit.
  const onCanvas = preview.shown !== null && preview.shown.path === path ? preview.shown : null;
  usePreviewSync({
    send: preview.send,
    reload: preview.reload,
    spoil: preview.spoil,
    shown: previewRevision === null && onCanvas?.shows.kind === "draft" ? onCanvas : null,
    resyncAt: preview.resyncAt,
    fieldsEnabled: preview.fieldsEnabled,
    working: whole,
    sendable: draft.pending,
    savedTheme: draft.saved.theme,
    draftAt: draft.draftAt,
    page,
    presence: presence || null,
    marks: preview.marks,
    appSections,
    colorSet: previewColorSet,
    onNeedSave: draft.saveSoon,
  });
  useEffect(() => setCanvasUp(preview.shown !== null), [preview.shown]);
  // The pages a merchant is likely to open next are drawn while this one stands still under his eyes, on a machine and a line that carry it.
  const reachPage = (target: EditorPage) => {
    const address = addressOf(target);
    if (address && pageExists(draft.saved.theme, target)) preview.prepare([address]);
  };
  const ahead = LIKELY_PAGES.filter((kind) => kind !== page.kind).slice(0, previewPagesMax() - 2).flatMap((kind) => addressOf({ kind }) ?? []).join("\n");
  /** The store has nothing of this page's kind yet: the canvas says what to add, not another page. */
  const missing = resourceKind && !resource && !defaults[resourceKind].loading
    ? t(defaults[resourceKind].failed ? "resourceFailed" : `resourceNone_${resourceKind}`) : null;
  const { prepare } = preview;
  const resting = onCanvas !== null && !preview.loading && !phone && previewPagesMax() > 2 && !savesData();
  useEffect(() => {
    if (!resting) return;
    const timer = window.setTimeout(() => {
      if (!document.hidden) prepare(ahead.split("\n").filter(Boolean));
    }, PAGES_AHEAD_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [resting, ahead, prepare, theme]);
  // Selecting from the tree brings the part into view only when it is outside it (P8).
  const mark = selectionMark(selected);
  // A section just added is not drawn yet: it is brought into view once it is.
  const slide = block?.path === "slides" ? block.index : undefined;
  const markShown = mark !== null && preview.marks.includes(mark);
  const unseen = useRef<string | null>(null);
  useEffect(() => {
    unseen.current = markShown ? null : mark;
    if (mark) preview.send({ type: "reveal", id: mark, ...(slide === undefined ? {} : { slide }) });
  }, [mark, slide]); // eslint-disable-line react-hooks/exhaustive-deps -- once per selection
  useEffect(() => {
    if (!markShown || unseen.current !== mark) return;
    unseen.current = null;
    preview.send({ type: "reveal", id: mark!, ...(slide === undefined ? {} : { slide }) });
  }, [markShown]); // eslint-disable-line react-hooks/exhaustive-deps -- once the new section is drawn

  /** Where a setting is seen: the canvas goes there, up or down, and opens what has to be open. A page drawn anew shows it again. */
  const seenOn = useRef<ThemePreviewPart | null>(null);
  const showPart = (part: ThemePreviewPart | null, chosen?: string | number | boolean) => {
    // "Go to the cart" is seen by going there, and the other ways on the page one adds from.
    if (part === "added" && (chosen === "page") !== (page.kind === "cart")) setPage({ kind: chosen === "page" ? "cart" : "home" });
    seenOn.current = part === "menu" || part === "added" ? part : null;
    preview.send({ type: "show", part });
  };
  const drawnPage = preview.shown;
  useEffect(() => {
    if (seenOn.current) preview.send({ type: "show", part: seenOn.current });
  }, [drawnPage]); // eslint-disable-line react-hooks/exhaustive-deps -- once per page that comes up

  /** The preview goes to where a group of the design is seen. */
  const showDesign = (group: DesignView) => {
    setSettingDevice(null);
    if (group === "product" && page.kind !== "product") setPage({ kind: "product" });
    else if (group === "category" && !["collection", "category", "search"].includes(page.kind)) setPage({ kind: "category" });
    else showPart(group === "cards" ? "cards" : group === "product" ? "photos" : group === "category" || group === "header" ? "top" : null);
  };
  /** The whole shop in another look, as one step to undo; the homepage's sections stay (`storefrontThemeInLook`). */
  const chooseLook = (choice: StorefrontTemplateChoice) => afterText(() => {
    const fromKey = whole.apps?.template;
    const fromTheme = fromKey ? appTemplates(workspace.apps).find((each) => each.key === fromKey)?.theme ?? null : undefined;
    setDocument((current) => storefrontThemeInLook(current, choice, { fromTheme, logo: logo.drawing }));
    setPreviewColorSet(null);
  });

  const canStartText = canEdit && previewRevision === null && !draft.busy && !draft.conflict
    && inspector && preview.fieldsEnabled && onCanvas !== null && onCanvas.at === path;
  const sourceLanguage = previewLocale === defaultLocale;
  function startText(id: string, field: ThemeTextField, gestureRect?: ThemePreviewRect) {
    if (!canStartText) return;
    const section = sections?.find((entry) => entry.id === id);
    const spec = section && canvasTextField(section, field, appSections);
    if (!section || !spec) return;
    // A translated preview edits source-language copy in the existing pane,
    // whose notice explains the distinction. Never overlay source onto a translation.
    if (phone || !sourceLanguage) {
      const control = document.getElementById(canvasTextControlId(section, field));
      if (control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement) {
        control.focus(); control.scrollIntoView({ block: "center" });
      }
      return;
    }
    const measured = preview.visuals.getSnapshot().layout.field;
    const rect = gestureRect ?? (measured?.id === id && measured.field === field ? measured.rect : undefined);
    if (!rect) return;
    afterText(() => {
      // An app's setting is named by its app (plain text); the platform's by the setting catalog.
      setTextDirty(false);
      setTextSession({ nonce: ++textNonce.current, target: { page, id, type: section.type, field, layout: spec.layout, baseline: spec.value },
        label: spec.label ?? panes?.settingName(section.type, field) ?? t("canvasTextEdit"), multiline: spec.multiline, maxLength: spec.maxLength, rect });
    });
  }
  const textState = useRef({ draft, canEdit, previewRevision, textSession, appSections });
  textState.current = { draft, canEdit, previewRevision, textSession, appSections };
  function commitText(value: string, baseline: string): CanvasTextResult {
    // A deferred composition completion uses the latest rendered authority,
    // not the theme/permissions captured when blur or navigation occurred.
    const current = textState.current;
    if (!current.textSession || !current.canEdit || current.previewRevision !== null || current.draft.busy || current.draft.conflict) return { ok: false, reason: "missing" };
    const target = current.textSession.target;
    const result = commitCanvasText(current.draft.working, target, value, baseline, current.appSections);
    if (result.ok && result.theme !== current.draft.working) current.draft.dispatch({ type: "edit", discrete: true, at: Date.now(), update: (document) => {
      const checked = commitCanvasText(document, target, value, baseline, current.appSections);
      return checked.ok ? checked.theme : document;
    } });
    return result;
  }
  useEffect(() => {
    if (preview.fieldsEnabled) preview.send({ type: "field", target: inspector && selected && selectedField ? { id: selected, field: selectedField } : null });
  }, [selected, selectedField, inspector, onCanvas, preview.fieldsEnabled]); // eslint-disable-line react-hooks/exhaustive-deps -- exact selected field per connection
  // A spontaneous frame/viewport change cannot unmount a composing native control.
  // Finish once composition settles; captured-page CAS protects the destination.
  useEffect(() => { textControl.current?.finish(); }, [preview.activeId, phone]);

  // ── Edits ────────────────────────────────────────────────────────────────
  const { setDraft: setDocument } = draft;
  // Every panel's edit is made on the page's view and goes back where it came from: the layout's parts to it, the rest to the theme.
  const setDraft = useCallback<SetTheme>((next) => setDocument((current) => editPageView(current, page, (view) => (typeof next === "function" ? next(view) : next))), [setDocument, page]);
  const editItems = useCallback((update: (items: PageItem[]) => PageItem[]) => setDraft((current) => {
    const now = pageSections(current, page);
    if (!now) return current;
    const next = fromPageItems(update(pageItems(now, pageMain(current, page))));
    return withPageSections(current, page, next.sections, next.main ?? undefined);
  }), [setDraft, page]);
  // One press adds one thing: a second one while the first still waits for the code does nothing.
  const addingNow = useRef(false);
  const adding = (add: (panes: Awaited<ReturnType<typeof loadPanes>>) => void) => {
    if (addingNow.current) return;
    addingNow.current = true;
    // In its own moment, also when the code is there: a double press is one press.
    void Promise.resolve(loadPanes()).then(add, (error: unknown) => toast.error(actionErrorText(error))).finally(() => { addingNow.current = false; });
  };
  const editSection = (id: string, update: (section: Section) => Section) => editItems((current) => mapSection(current, id, update));

  const remove = (id: string) => {
    const result = removeSection(items, id);
    if (!result) return;
    editItems(() => result.items);
    if (selectionMark(selected) === id) setSelected(null);
    toast.success(t("removed"), {
      duration: 10_000,
      action: { label: t("undoRemove"), onClick: () => editItems((current) => current.some((item) => item.kind === "section" && item.section.id === id) ? current : insertItem(current, result.removed, result.index)) },
    });
  };
  const duplicate = (id: string) => {
    const result = duplicateSection(items, id);
    if (result) {
      editItems(() => result.items);
      select(result.id);
    } else toast.error(t("cannotDuplicate"));
  };
  // Showing a section a theme switch kept hidden makes it the merchant's own here: its note goes.
  const toggle = (id: string) => editSection(id, ({ keptFrom: _kept, ...section }) => ({ ...section, hidden: !section.hidden }) as Section);
  const moveSelected = (delta: -1 | 1) => {
    const id = selectionMark(selected);
    const from = items.findIndex((item) => (item.kind === "section" ? item.section.id : pageFixedPart(page)) === id);
    if (from >= 0) editItems((current) => moveItem(current, from, from + delta));
  };

  const handlers = {
    toggleSection: toggle,
    duplicateSection: duplicate,
    removeSection: remove,
    addSectionAt: (index: number) => setLibraryAt(index),
    toggleBlock: (sectionId: string, path: string, index: number) => editSection(sectionId, (section) => toggleBlockHidden(section, path, index)),
    duplicateBlock: (sectionId: string, path: string, index: number) => {
      const section = sections?.find((each) => each.id === sectionId);
      const result = section ? duplicateBlock(section, path, index) : null;
      if (result) editSection(sectionId, () => result);
      else toast.error(t("cannotDuplicate"));
    },
    removeBlock: (sectionId: string, path: string, index: number) => {
      editSection(sectionId, (section) => removeBlock(section, path, index));
      setSelected(sectionId);
    },
    addBlock: (sectionId: string, path: string) => {
      const section = sections?.find((each) => each.id === sectionId);
      if (!section) return;
      // A hero's slides come from Files: its settings offer that.
      if (section.type === "hero" && path === "slides") {
        select(sectionId, "tree");
        return;
      }
      adding(({ addBlock, knownSectionSamples }) => {
        const { samples } = knownSectionSamples(queryClient, defaultLocale);
        const next = addBlock(section, path, samples);
        if (!next) return;
        editSection(sectionId, (current) => addBlock(current, path, samples) ?? current);
        select(`${sectionId}/${path}/${(storefrontSettingAt(next.settings, path) as unknown[]).length - 1}`, "tree");
      });
    },
    toggleModule: (module: Parameters<typeof toggleProductModule>[1]) => setDraft((current) => ({
      ...current,
      blocks: { ...current.blocks, product: { ...current.blocks.product, below: toggleProductModule(current.blocks.product.below, module, !current.blocks.product.below.includes(module)) } },
    })),
  };
  const onTreeMove = (list: string, from: number, to: number) => {
    if (list === "page") editItems((current) => moveItem(current, from, to));
    else if (list === "modules") setDraft((current) => ({ ...current, blocks: { ...current.blocks, product: { ...current.blocks.product, below: moveItem(current.blocks.product.below, from, to) } } }));
    else if (list.startsWith("blocks:")) {
      const [, sectionId, path] = list.split(":");
      editSection(sectionId!, (section) => moveBlock(section, path!, from, to));
    }
  };

  // ── Library and AI ───────────────────────────────────────────────────────
  const [libraryAnchor, setLibraryAnchor] = useState<{ before: PageItem | null } | null>(null);
  const landingPages = useMemo(() => Object.entries(theme.pages.landing).map(([slug, page]) => ({ slug, title: page.title })), [theme.pages.landing]);
  // What a new section or block starts with (the store's own pictures and records) is read ahead of the press that adds one.
  const mayAdd = libraryAnchor !== null || selectedSection !== null;
  useEffect(() => {
    if (mayAdd) void loadPanes().then(({ warmSectionSamples }) => warmSectionSamples(queryClient), () => undefined);
  }, [mayAdd, queryClient]);
  const setLibraryAt = (at: number | null) => setLibraryAnchor(at === null ? null : { before: items[at] ?? null });
  // Undo or a refreshed draft can move the insertion point while the library is open.
  const libraryAt = libraryAnchor === null ? null : (() => {
    const before = libraryAnchor.before;
    const index = before ? items.findIndex((item) => before.kind === "fixed"
      ? item.kind === "fixed" : item.kind === "section" && item.section.id === before.section.id) : -1;
    return index < 0 ? items.length : index;
  })();
  const [aiOpen, setAiOpen] = useState(false);
  // Always offered to editors: without an AI app or agent, the dialog says what to turn on.
  const aiAvailable = canEdit;
  const template = pageTemplate(page);
  const fitReason = useFitReason(resolved.facts);
  const libraryOptions: LibraryOption[] = useMemo(() => {
    const current = sections ?? [];
    const reason = (blocked: ReturnType<typeof addBlockedReason>) => blocked === "limit" ? t("sectionLimit", { count: 24 })
      : blocked === "one-hero" ? t("onePerPage")
        : blocked === "app-limit" ? t("appSectionLimit", { count: PLUGIN_HOME_SECTIONS_MAX })
          : null;
    return [
      ...STOREFRONT_SECTION_RENDERERS.map((type) => {
        const failed = failedFitConditions(STOREFRONT_SECTION_REGISTRY[type].requires, resolved.facts);
        const deliveryOnly = type === "usp_strip" && template !== null && template !== "product";
        return {
          choice: { type } as LibraryChoice,
          blocked: reason(addBlockedReason(current, type)),
          note: deliveryOnly ? t("deliveryFactsNote") : failed.length > 0 ? fitReason({ failed }) : undefined,
        };
      }),
      ...workspace.apps.flatMap((app) => app.sections.map((section) => ({ choice: { app: section.key } as LibraryChoice, blocked: reason(addBlockedReason(current, "app")) }))),
    ];
  }, [sections, resolved.facts, workspace.apps, template, t, fitReason]);
  const addFromLibrary = (choice: LibraryChoice) => adding(({ knownSectionSamples, newSection }) => {
    const current = sections ?? [];
    const { samples, pictures } = knownSectionSamples(queryClient, defaultLocale);
    const section = "type" in choice
      ? newSection(choice.type, current, samples)
      : "products" in choice ? newSection(choice.products, current, samples)
      : newAppSection(choice.app, appSettingDefaults(appSections.get(choice.app)?.section.settings ?? []), current);
    const at = libraryAt ?? items.length;
    // Its sample pictures show in its settings at once.
    pictures.forEach((picture) => media.remember(picture));
    editItems((now) => insertItem(now, section, at));
    setLibraryAt(null);
    select(section.id, "other");
  });
  // The cart and the sample checkout, receipt and account hold no sections (a buyer's private page takes none), so Draft with AI never opens on them.
  const aiPage: AiPage | null = page.kind === "category" || page.kind === "search" ? "collection" : page.kind === "cart" || isSamplePage(page) ? null : page.kind;
  const onDrafted = (drafted: Section[], note: string | null, rejected: number) => {
    const added = draftedSections(drafted, sections ?? []);
    const at = libraryAt ?? items.length;
    editItems((now) => added.reduce((list, section, offset) => insertItem(list, section, at + offset), now));
    setAiOpen(false);
    setLibraryAt(null);
    toast.success(added.length === 1 ? t("aiDraftedOne") : t("aiDrafted", { count: added.length }), {
      description: [note, rejected === 1 ? t("aiRejectedOne") : rejected > 1 ? t("aiRejected", { count: rejected }) : null].filter(Boolean).join(" ") || undefined,
    });
    if (added[0]) setSelected(null);
  };

  // ── Dialogs ──────────────────────────────────────────────────────────────
  const [publishOpen, setPublishOpen] = useState(false);
  // The themes page leads straight to the versions (`?history=true`).
  const [historyOpen, setHistoryOpen] = useState(() => typeof window !== "undefined" && new URLSearchParams(window.location.search).has("history"));
  const libraryMounted = useOpenedOnce(libraryAt !== null);
  const publishMounted = useOpenedOnce(publishOpen);
  const historyMounted = useOpenedOnce(historyOpen);
  // The settings panes load right after the first render (nothing is selected yet).
  useEffect(() => {
    const idle = window.requestIdleCallback ?? ((task: () => void) => window.setTimeout(task, 200));
    idle(() => void Promise.allSettled([loadPanes(), loadPageHead(), loadTree()]));
  }, []);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [creatingLanding, setCreatingLanding] = useState(false);
  const [addingLayout, setAddingLayout] = useState(false);
  const [removingLayout, setRemovingLayout] = useState(false);
  const [removingLanding, setRemovingLanding] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [pendingRestore, setPendingRestore] = useState<{ version: number } | { point: string } | null>(null);
  const [restoreMissing, setRestoreMissing] = useState<{ source: { version: number } | { point: string }; images: number } | null>(null);
  const restore = async (source: { version: number } | { point: string }, withoutMissing = false) => {
    setSelected(null);
    setPreviewRevision(null);
    const missing = await draft.replaceDraft(source, withoutMissing);
    if (missing) setRestoreMissing({ source, images: missing.missingImages });
  };

  /**
   * "1 setting to fix": opens the first part that is held back, on its page,
   * at the block that holds the problem, and puts the cursor in the field.
   */
  const showProblem = () => {
    const part = draft.held[0];
    if (!part) return;
    const heldLayout = part.startsWith("layout:") ? storefrontThemeSectionLists(whole).find((each) => each.key === `layout/${part.slice("layout:".length)}`) : undefined;
    if (heldLayout) {
      const where = pageOfPlace(heldLayout.place);
      setPageState(where);
      return select(pageFixedPart(where), "tree");
    }
    if (!part.startsWith("section:")) {
      const target = themeProblemTarget(theme, part);
      if (target.kind === "part") {
        if (target.part === "page" && page.kind !== "home") setPageState({ kind: "home" });
        select(EDITOR_PARTS[target.part], "tree");
        setRevealErrors(true);
      } else {
        setSelected(null);
        setTab("design");
        if (!desktop) setDrawerOpen(true);
        if (target.kind === "group") setThemeReveal({ group: target.group, colorSet: target.colorSet, nonce: Date.now() });
      }
      if (target.kind !== "theme" && target.fieldId) focusWhenShown(target.fieldId);
      return;
    }
    const rest = part.slice("section:".length);
    const sectionId = rest.slice(rest.lastIndexOf(":") + 1);
    const list = storefrontThemeSectionLists(whole).find((each) => each.key === rest.slice(0, rest.lastIndexOf(":")));
    const section = list?.sections.find((each) => each.id === sectionId);
    if (!list || !section) return;
    const where = pageOfPlace(list.place);
    if (!samePage(where, page)) setPageState(where);
    if (isStorefrontAppSection(section)) {
      // An app's section: its first setting the app would refuse (the form marks every one).
      select(section.id, "tree");
      const entry = appSections.get(section.settings.app);
      const fix = entry ? appSettingFixes(entry.section.settings, section.settings.values)[0] : undefined;
      const fieldId = fix ? appSettingFieldId(appSectionFieldPrefix(section.id), fix.key) : null;
      // A list's item opens first, then its failing field takes the cursor (the list's own ids: AppSettingFields).
      if (fieldId && fix?.item) {
        focusWhenShown(appSettingFieldId(`${fieldId}-${fix.item.index}`, fix.item.key), true,
          `#${CSS.escape(fieldId)} [data-app-list-item="${fix.item.index}"] button[aria-expanded="false"]`);
      } else if (fieldId) focusWhenShown(fieldId);
      return;
    }
    const path = firstSettingError(section);
    const inBlock = path ? storefrontSectionBlockLists(section.type).find((each) => path.startsWith(`${each.path}.`)) : undefined;
    const index = inBlock && path ? Number(path.slice(inBlock.path.length + 1).split(".")[0]) : -1;
    select(inBlock && index >= 0 ? `${section.id}/${inBlock.path}/${index}` : section.id, "tree");
    setRevealErrors(true);
    // The settings forms' field ids (SectionSettings, SchemaSettingsForm): `theme-section-<id>-<path with dashes>`.
    if (path) focusWhenShown(`theme-section-${section.id}-${path.replace(/\./g, "-")}`);
  };

  // ── Keyboard (research P18) ──────────────────────────────────────────────
  const handleKey = (press: { key: string; mod: boolean; shift: boolean; alt: boolean }, event: KeyboardEvent | null) => {
    const handled = () => event?.preventDefault();
    if (event === null && press.key === "Enter" && !press.mod && !press.alt && selected && selectedField) { handled(); startText(selected, selectedField); }
    else if (matchesEditorShortcut("undo", press)) { handled(); afterText(() => draft.dispatch({ type: "undo" })); }
    else if (matchesEditorShortcut("redo", press)) { handled(); afterText(() => draft.dispatch({ type: "redo" })); }
    else if (matchesEditorShortcut("save", press)) { handled(); void draft.save(); }
    else if (matchesEditorShortcut("shortcuts", press)) { handled(); setShortcutsOpen(true); }
    else if (matchesEditorShortcut("sidebar", press)) { handled(); toggleSidebar(); }
    else if (matchesEditorShortcut("back", press)) { if (selected) { handled(); setSelected(block ? block.sectionId : null); } }
    else if (matchesEditorShortcut("previous", press) || matchesEditorShortcut("next", press)) {
      handled();
      const ids = items.map((item) => (item.kind === "section" ? item.section.id : pageFixedPart(page)!));
      const at = ids.indexOf(selectionMark(selected) ?? "");
      const next = ids[matchesEditorShortcut("previous", press) ? Math.max(0, at - 1) : Math.min(ids.length - 1, at + 1)];
      if (next) select(next, "tree");
    } else if (editable && selectedSection && block === null) {
      if (matchesEditorShortcut("duplicate", press)) { handled(); duplicate(selectedSection.id); }
      else if (matchesEditorShortcut("hide", press)) { handled(); toggle(selectedSection.id); }
      else if (matchesEditorShortcut("remove", press)) { handled(); remove(selectedSection.id); }
    }
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (typingIn(event.target)) return;
      // The tree's own keys stay the tree's.
      if ((event.target as HTMLElement | null)?.closest?.("[role=tree]") && !event.metaKey && !event.ctrlKey && event.key !== "\\") return;
      handleKey({ key: event.key, mod: event.metaKey || event.ctrlKey, shift: event.shiftKey, alt: event.altKey }, event);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  function toggleSidebar() {
    setAnimated(true);
    if (desktop) setView({ sidebar: !view.sidebar });
    else setDrawerOpen((open) => !open);
  }

  // ── The tree, the selection's settings and the canvas' chrome ───────────
  const pageName = pageNameOf(page, whole);
  const shownLayout = layoutName(whole, page);
  const named = shownLayout !== null;
  // Who uses it is there by the time its settings open.
  useEffect(() => {
    if (named) void queryClient.prefetchQuery(themeLayoutsQueryOptions());
  }, [named, queryClient]);
  const heldSections = useHeldSections(draft.held);
  const groups = useEditorTree({ theme, page, pageName, layoutName: shownLayout, resolved, appSections, apps: workspace.apps, heldSections, templateName, readOnly: !editable, handlers });
  const expandTo = block ? [block.sectionId] : selectedModule(selected) ? [EDITOR_PARTS.productMain] : selected === EDITOR_PARTS.listingFilters ? [EDITOR_PARTS.listing] : [];

  const names = useMemo(() => {
    const entries: Record<string, { name: string; shared?: boolean }> = {
      [EDITOR_PARTS.announcement]: { name: t("announcement"), shared: true },
      [EDITOR_PARTS.header]: { name: t("headerRow"), shared: true },
      [EDITOR_PARTS.footer]: { name: t("footerRow"), shared: true },
    };
    for (const section of sections ?? []) entries[section.id] = { name: sectionName(section) };
    const fixed = pageFixedPart(page);
    if (fixed) entries[fixed] = { name: partTitle(fixed, page) ?? "" };
    for (const module of theme.blocks.product.below) entries[moduleId(module)] = { name: t(`module_${module}`) };
    entries[EDITOR_PARTS.productApps] = { name: t("appBlocks") };
    entries[EDITOR_PARTS.listingFilters] = { name: t("listingFilters") };
    return entries;
  }, [sections, page, theme.blocks.product.below, sectionName, partTitle, t]);

  const sectionIndex = items.findIndex((item) => item.kind === "section" && item.section.id === selectionMark(selected));
  const fixedIndex = items.findIndex((item) => item.kind === "fixed");
  const canvasActions: SelectionActions | null = (() => {
    const markId = selectionMark(selected);
    if (!markId) return null;
    const shared = markId === EDITOR_PARTS.header || markId === EDITOR_PARTS.footer || markId === EDITOR_PARTS.announcement;
    const name = names[markId]?.name ?? "";
    if (!canEdit || previewRevision !== null) return { name, shared };
    if (sectionIndex >= 0) {
      const section = (items[sectionIndex] as { section: Section }).section;
      const canPlaceText = phone || !sourceLanguage
        || (preview.fieldTarget?.id === section.id && preview.fieldTarget.field === selectedField);
      return {
        name,
        onEditText: canStartText && canPlaceText && selectedField && canvasTextField(section, selectedField, appSections) ? () => startText(section.id, selectedField) : undefined,
        canMoveUp: sectionIndex > 0,
        canMoveDown: sectionIndex < items.length - 1,
        onMoveUp: () => moveSelected(-1),
        onMoveDown: () => moveSelected(1),
        onDuplicate: () => duplicate(section.id),
        hidden: section.hidden === true,
        onToggleHidden: () => toggle(section.id),
        onRemove: () => remove(section.id),
        onAddAbove: () => setLibraryAt(sectionIndex),
        onAddBelow: () => setLibraryAt(sectionIndex + 1),
      };
    }
    if (markId === pageFixedPart(page) && fixedIndex >= 0 && items.length > 1) {
      return { name, canMoveUp: fixedIndex > 0, canMoveDown: fixedIndex < items.length - 1, onMoveUp: () => moveSelected(-1), onMoveDown: () => moveSelected(1) };
    }
    return { name, shared };
  })();

  const sharedSelected = selected === EDITOR_PARTS.header || selected === EDITOR_PARTS.footer || selected === EDITOR_PARTS.announcement;
  // A shared part is on every page: its place is "All pages", not the page being previewed.
  const crumbs = [sharedSelected ? t("allPages") : pageName, ...(block && selectedSection ? [sectionName(selectedSection)] : [])];
  const paneTitle = !selected ? ""
    : block && selectedSection ? blockName(selectedSection, block.path, block.index, (storefrontSettingAt(selectedSection.settings, block.path) as unknown[] | undefined)?.[block.index])
      : selectedSection ? sectionName(selectedSection)
        : partTitle(selected, page) ?? "";
  const landingSelected = selected === EDITOR_PARTS.page && page.kind === "landing";
  const translatable = previewLocale !== null && defaultLocale !== null && previewLocale !== defaultLocale && (selectedSection !== null || sharedSelected || landingSelected);
  const notices: ReactNode = (
    <>
      {sharedSelected ? <Alert variant="info"><AlertDescription>{t("sharedNotice")}</AlertDescription></Alert> : null}
      {selectedSection && !block && selectedSection.hidden === true && selectedSection.keptFrom ? (
        <Alert variant="info" data-kept-section-notice><AlertDescription>{t("sectionKeptNotice", { theme: templateName(selectedSection.keptFrom) })}</AlertDescription></Alert>
      ) : null}
      {selectedSection && !block ? <Suspense fallback={null}><SectionLeftOutNotice section={selectedSection} sections={sections ?? []} /></Suspense> : null}
      {selectedSection && preview.wordsContrast[selectedSection.id] !== undefined ? <Suspense fallback={null}><WordsContrastNotice ratio={preview.wordsContrast[selectedSection.id]} /></Suspense> : null}
      {translatable ? (
        <Alert variant="info">
          <AlertDescription>
            {t("translationNotice", { language: languageName(defaultLocale!, getLocale()), shown: languageName(previewLocale!, getLocale()) })}{" "}
            <a href="/admin/settings/languages" className="text-link underline">{t("manageLanguages")}</a>
          </AlertDescription>
        </Alert>
      ) : null}
    </>
  );
  let paneContent: ReactNode = null;
  let paneActions: PaneActions | undefined;
  if (selectedSection && block && !isStorefrontAppSection(selectedSection)) {
    const list = (storefrontSettingAt(selectedSection.settings, block.path) as unknown[] | undefined) ?? [];
    const item = list[block.index] as { hidden?: boolean } | undefined;
    paneContent = (
      <BlockPane
        apps={workspace.apps}
        section={selectedSection}
        path={block.path}
        index={block.index}
        media={media}
        reveal={revealErrors}
        onChange={(settings) => editSection(selectedSection.id, (section) => ({ ...section, settings } as Section))}
      />
    );
    paneActions = {
      hidden: item?.hidden === true,
      onToggleHidden: () => handlers.toggleBlock(selectedSection.id, block.path, block.index),
      onDuplicate: () => handlers.duplicateBlock(selectedSection.id, block.path, block.index),
      onRemove: () => handlers.removeBlock(selectedSection.id, block.path, block.index),
    };
  } else if (selectedSection) {
    paneContent = isStorefrontAppSection(selectedSection) ? (
      <AppSectionSettings
        key={selectedSection.id}
        section={selectedSection}
        entry={appSections.get(selectedSection.settings.app)}
        goneFrom={goneFromApp(workspace.apps, selectedSection.settings.app)}
        media={media}
        onChange={(values) => editSection(selectedSection.id, (section) => (section.type === "app" ? { ...section, settings: { ...section.settings, values } } : section))}
      />
    ) : (
      <SectionPane
        section={selectedSection}
        media={media}
        apps={workspace.apps}
        canEdit={editable}
        reveal={revealErrors}
        onSelectBlock={(id) => select(id, "tree")}
        onAddBlock={(path) => handlers.addBlock(selectedSection.id, path)}
        onChange={(settings) => editSection(selectedSection.id, (section) => ({ ...section, settings } as Section))}
        onSkinChange={(update) => editSection(selectedSection.id, (section) => withSectionSkin(section, update))}
      />
    );
    paneActions = {
      hidden: selectedSection.hidden === true,
      onToggleHidden: () => toggle(selectedSection.id),
      onDuplicate: () => duplicate(selectedSection.id),
      onRemove: () => remove(selectedSection.id),
    };
  } else if (selected === EDITOR_PARTS.page && isResourcePage(page) && page.layout) {
    paneContent = (
      <LayoutPane
        key={page.layout}
        theme={whole}
        kind={pageTemplate(page)!}
        id={page.layout}
        published={pageExists(draft.published.theme, page)}
        onTheme={setDocument}
        onRemove={() => setRemovingLayout(true)}
      />
    );
  } else if (selected && partHasSettings(selected, page)) {
    paneContent = (
      <PartSettings
        selected={selected}
        page={page}
        theme={theme}
        resolved={resolved}
        media={media}
        apps={workspace.apps}
        cmsPageId={page.kind === "page" || page.kind === "post" ? resource?.id ?? null : null}
        setDraft={setDraft}
        onRemoveLanding={setRemovingLanding}
      />
    );
  }
  if (selectedSection && !block && paneContent) {
    paneContent = <SettingBindingScope bindings={selectedSection.bindings} onChange={(bindings) => editSection(selectedSection.id, (section) => ({ ...section, bindings }))}>{paneContent}</SettingBindingScope>;
    paneContent = (
      <div key={selectedSection.id}>
        {paneContent}
        <SectionStyleSettings section={selectedSection} media={media} onChange={(style) => editSection(selectedSection.id, (section) => withSectionStyle(section, style))} />
      </div>
    );
  }
  // The preview shows another language: its words for this part come first.
  if (translatable && paneContent && !(selectedSection && isStorefrontAppSection(selectedSection))) {
    const part = selectedSection ? { section: selectedSection }
      : landingSelected ? { landing: page.slug }
        : { block: selected === EDITOR_PARTS.announcement ? "topBar" as const : selected === EDITOR_PARTS.footer ? "footer" as const : "mobileNav" as const };
    paneContent = (
      <>
        <ThemeTranslations key={`${selectionMark(selected)}-${previewLocale}`} theme={theme} part={part} locale={previewLocale!} language={languageName(previewLocale!, getLocale())} setDraft={setDraft} />
        {paneContent}
      </>
    );
  }
  const pane = selected && paneContent !== null ? (
    <SettingsPane
      title={paneTitle}
      crumbs={crumbs}
      notices={notices}
      onBack={() => setSelected(wide || !block ? null : block.sectionId)}
      closes={wide}
      actions={paneActions}
      readOnly={!editable}
    >
      <StarterLanguage.Provider value={defaultLocale ?? "en"}>
        <LandingPageLinks.Provider value={landingPages}>
          <DynamicSourceResource.Provider value={resourceKind === "post" ? "page" : resourceKind}><Suspense fallback={null}>{paneContent}</Suspense></DynamicSourceResource.Provider>
        </LandingPageLinks.Provider>
      </StarterLanguage.Provider>
    </SettingsPane>
  ) : null;

  const tree = (
    <div className="flex h-full min-h-0 flex-col">
      {pageLayout(whole, page) ? (
        <Suspense fallback={<PageHeadPlace page={page} />}>
          <PageHead
            theme={whole}
            page={page}
            shown={resourceKind ? { ...defaults[resourceKind], resource } : null}
            onLayout={(id) => setPage({ kind: resourceKind!, ...(id ? { layout: id } : {}) })}
            onTheme={setDocument}
            onNewLayout={editable ? () => afterText(() => setAddingLayout(true)) : undefined}
            onResource={(next) => afterText(() => setResources((current) => ({ ...current, [next.contentType === "article" ? "post" : resourceKind!]: next })))}
          />
        </Suspense>
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-6">
        <Suspense fallback={null}>
          <LayerTree groups={groups} selected={selected} onSelect={(id) => select(id, "tree")} onHover={(id) => setHovered(id)} onMove={onTreeMove} expandTo={expandTo} />
        </Suspense>
      </div>
    </div>
  );

  const sidebar = (
    <Tabs value={tab} onValueChange={(value) => setTab(value as EditorTab)} className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 border-b border-border px-2 py-1.5">
        <TabsList className="w-full">
          <TabsTrigger value="design" className="flex-1">{t("tabDesign")}</TabsTrigger>
          <TabsTrigger value="sections" className="flex-1">{t("tabSections")}</TabsTrigger>
        </TabsList>
      </div>
      <TabsContent value="sections" className="mt-0 min-h-0 flex-1">{tree}</TabsContent>
      <TabsContent value="design" className="mt-0 min-h-0 flex-1 overflow-y-auto">
        <fieldset disabled={!editable} className="min-w-0">
          <Suspense fallback={null}>
            <PreviewColorSetContext.Provider value={previewColors}>
              <DesignPanel theme={theme} media={media} apps={workspace.apps} setDraft={setDraft} reveal={themeReveal} onLook={chooseLook} onView={showDesign} />
            </PreviewColorSetContext.Provider>
          </Suspense>
        </fieldset>
      </TabsContent>
    </Tabs>
  );

  // Hover from the tree outlines the part in the preview; the preview's own hover too.
  const outlined = hovered ? selectionMark(hovered) : null;
  const settleConflict = () => void draft.settleConflict(async (clashes) => (await import("./settle-clashes"))
    .settleClashes(clashes, [whole, ...(draft.conflict?.theirs ? [draft.conflict.theirs] : [])], sectionName));
  const notice: PreviewNotice | null = draft.conflict ? {
    id: JSON.stringify(["conflict", draft.conflict]), tone: "warning", content: (
      <Alert variant="warning">
        <AlertDescription className="me-6">
          {!draft.conflict.theirs ? t("conflictUnread") : draft.conflict.by
            ? t("conflictNamed", { name: conflictActorText(draft.conflict.by), time: draft.conflict.at ? formatDateTime(new Date(draft.conflict.at), { timeStyle: "short" }) : "" })
            : t("conflictSomeone")}
          <span className="mt-2 flex">
            <Button type="button" variant="outline" size="sm" loading={draft.busy} onClick={settleConflict}>{t(draft.conflict.theirs ? "conflictChoose" : "conflictRetry")}</Button>
          </span>
        </AlertDescription>
      </Alert>
  ) } : draft.failureMessage ? {
    id: JSON.stringify(["save", draft.failureMessage]), tone: "warning", content: (
      <Alert variant="warning">
        <AlertDescription className="me-6">
          {t("saveFailed", { reason: draft.failureMessage })}
          <span className="mt-2 flex"><Button type="button" variant="outline" size="sm" onClick={() => void draft.save()}>{t("retry")}</Button></span>
        </AlertDescription>
      </Alert>
  ) } : preview.failed ? {
    id: JSON.stringify(["preview-failed", path, previewRevision]), tone: "warning", content: (
      <Alert variant="warning">
        <AlertDescription className="me-6">
          {t("previewFailed")}
          <span className="mt-2 flex flex-wrap gap-2">
            <Button type="button" variant="outline" size="sm" onClick={preview.retry}>{t("previewRetry")}</Button>
            {previewRevision !== null ? <Button type="button" variant="outline" size="sm" onClick={() => setPreviewRevision(null)}>{t("currentDraft")}</Button> : null}
          </span>
        </AlertDescription>
      </Alert>
  ) } : previewRevision !== null ? {
    id: JSON.stringify(["version", previewRevision, versionLacksPage]), tone: "info", content: (
      <Alert variant="info">
        <AlertDescription className="me-6">
          {t(versionLacksPage ? "previewingVersionHome" : "previewingVersion", { revision: previewRevision })}
          <span className="mt-2 flex flex-wrap gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => setPreviewRevision(null)}>{t("currentDraft")}</Button>
            {previewRevision !== draft.published.revision && canEdit ? (
              <Button type="button" size="sm" disabled={draft.busy} onClick={() => setPendingRestore({ version: previewRevision })}>{t("restore")}</Button>
            ) : null}
          </span>
        </AlertDescription>
      </Alert>
  ) } : path && onCanvas && !preview.loading && onCanvas.at !== path.split("?")[0] ? {
    id: JSON.stringify(["path", path, onCanvas.at]), tone: "info", content: (
      <Alert variant="info">
        <AlertDescription className="me-6">
          {t("viewingPath", { path: onCanvas.at })}
          <span className="mt-2 flex"><Button type="button" variant="outline" size="sm" onClick={() => preview.reload(false)}>{t("backToPage", { page: pageName })}</Button></span>
        </AlertDescription>
      </Alert>
  ) } : null;

  const [collapsedNotice, setCollapsedNotice] = useState<string | null>(null);
  const noticeId = notice?.id ?? null;
  useEffect(() => {
    // Hidden-frame refreshes temporarily suppress route notices; keep their collapse state.
    if (noticeId !== null || !preview.loading) setCollapsedNotice((current) => current === noticeId ? current : null);
  }, [noticeId, preview.loading]);

  const unopened = useMemo(() => unopenedAiSections(whole), [whole]);
  // With a setting to fix, Publish still opens: its dialog says what waits and links to it.
  const publishable = canEdit && draft.differsFromLive && !draft.conflict && !draft.busy;
  const themeForm = useMemo(() => ({ theme, setDraft, sections: sections ?? [] }), [theme, setDraft, sections]);
  const heldCount = useMemo(() => Math.max(1, heldSettingCount(whole, draft.held, draftApps)), [whole, draft.held, draftApps]);

  return (
    <ShowPreviewDeviceContext.Provider value={setSettingDevice}>
    <ShowPreviewPartContext.Provider value={showPart}>
    <ThemeFormContext.Provider value={themeForm}>
    <div className="grid h-svh grid-rows-[auto_minmax(0,1fr)_auto] bg-background text-foreground" data-theme-editor>
      <h1 className="sr-only">{t("title")}</h1>
      <EditorTopBar
        status={draft.status}
        heldCount={heldCount}
        onShowProblem={showProblem}
        onRetry={() => void draft.save()}
        live={!draft.differsFromLive}
        canEdit={canEdit}
        darkPreview={themeColorSets(theme).length > 1 ? previewColorSet === "darkColors" : null}
        onDarkPreview={(dark) => setPreviewColorSet(dark ? "darkColors" : "colors")}
        sidebarOpen={sidebarShown}
        onToggleSidebar={toggleSidebar}
        pagePicker={(
          <PagePicker
            theme={whole}
            page={page}
            onPage={setPage}
            onReach={reachPage}
            onCreate={canEdit ? () => setCreatingLanding(true) : undefined}
            className={phone ? "w-full" : "w-44"}
          />
        )}
        market={(
          <>
            {phone ? null : (
              <div data-slot="presence" className="flex h-7 shrink-0 items-center">
                <PresenceSlot
                  presenceKey={THEME_PRESENCE_KEY}
                  revision={draft.saved.revision}
                  dirty={draft.unsavedEdits}
                  notices={false}
                  // Another person's save loads at once while this editor has nothing unsaved (with
                  // unsaved edits, the next autosave meets their revision and the conflict names them).
                  onRemoteSave={() => {
                    if (!draft.unsavedEdits && !textSession && !draft.busy) void draft.reload();
                  }}
                />
              </div>
            )}
            <MarketSwitcher options={marketOptions} value={presence} onChange={(next) => afterText(() => setPresence(next))} />
          </>
        )}
        device={device}
        onDevice={(next) => afterText(() => { setSettingDevice(null); setDevice(next); })}
        desktopWidth={view.desktopWidth}
        onDesktopWidth={(desktopWidth) => setView({ desktopWidth })}
        zoom={view.zoom}
        onZoom={(zoom) => setView({ zoom })}
        scale={scale}
        inspector={inspector}
        onInspector={(next) => afterText(() => setInspector(next))}
        canUndo={draft.history.past.length > 0}
        canRedo={draft.history.future.length > 0}
        onUndo={() => afterText(() => draft.dispatch({ type: "undo" }))}
        onRedo={() => afterText(() => draft.dispatch({ type: "redo" }))}
        onHistory={() => afterText(() => setHistoryOpen(true))}
        onShortcuts={() => setShortcutsOpen(true)}
        onDraftWithAi={aiAvailable ? () => setAiOpen(true) : null}
        draftHere={sections !== null}
        onOpenPreview={path && draft.saved.revision > 0 ? () => {
          void openPreviewTab(draft.saved.revision, path, "full", previewRevision ?? undefined).then((result) => {
            // A blocked pop-up or a failed hand-over says so (it never does nothing).
            if (result !== "opened") toast.error(t(result === "path" ? "previewTabPath" : "previewTabFailed"));
          });
        } : null}
        canDiscard={canEdit && draft.differsFromLive && !draft.busy}
        onDiscard={() => afterText(() => setConfirmDiscard(true))}
        canPublish={publishable}
        publishing={draft.publishing}
        // Opening the summary saves what can be saved now; a setting to fix is named in it.
        onPublish={() => afterText(() => {
          setPublishOpen(true);
          if (draft.dirty) void draft.save();
        })}
        phone={phone}
      />

      <div
        className={cn(
          "relative grid min-h-0 min-w-0",
          desktop ? (wide ? "grid-cols-[auto_minmax(0,1fr)_320px]" : "grid-cols-[auto_minmax(0,1fr)]") : "grid-cols-1",
        )}
      >
        {desktop ? (
          <aside
            aria-label={t("sidebar")}
            inert={draft.busy || !view.sidebar}
            className={cn(
              "relative min-h-0 overflow-hidden border-e border-border bg-card",
              view.sidebar ? "w-80" : "w-0 border-e-0",
              animated && "transition-[width] duration-200 motion-reduce:transition-none",
            )}
          >
            <div className="absolute inset-y-0 start-0 w-80">
              {/* Under an open settings pane the tree is out of reach (Tab and screen readers too). */}
              <div inert={!wide && pane !== null} className="h-full">{sidebar}</div>
              {!wide ? (
                <div inert={!pane} className={cn("absolute inset-0 bg-card", !pane && "invisible")}>
                  {pane}
                </div>
              ) : null}
            </div>
          </aside>
        ) : null}

        <EditorCanvas
          device={device}
          desktopWidth={view.desktopWidth}
          zoom={phone ? "fit" : view.zoom}
          phase={preview.phase}
          frames={preview.frames}
          activeId={preview.activeId}
          picture={preview.picture}
          structure={<CanvasStructure theme={theme} page={page} />}
          loading={preview.loading || (path === null && missing === null)}
          missing={missing}
          leaving={preview.activeId !== null && onCanvas === null}
          onFrameLoad={preview.onFrameLoad}
          register={preview.register}
          visuals={preview.visuals}
          inspector={inspector}
          hovered={inspector ? outlined : null}
          selected={selectionMark(selected)}
          names={names}
          actions={canvasActions}
          textEditor={textSession ? (box, layout) => <CanvasTextEditor key={textSession.nonce} session={textSession} box={box} controlRef={textControl}
            rect={layout.field?.id === textSession.target.id && layout.field.field === textSession.target.field ? layout.field.rect : undefined}
            onCommit={commitText} onDirtyChange={setTextDirty} onClose={(restoreFocus) => {
              setTextSession(null);
              setTextDirty(false);
              if (restoreFocus) requestAnimationFrame(() => document.querySelector<HTMLButtonElement>("[data-canvas-edit-text]")?.focus());
            }} /> : undefined}
          notice={notice}
          noticeCollapsed={noticeId !== null && collapsedNotice === noticeId}
          onToggleNotice={() => setCollapsedNotice(collapsedNotice === noticeId ? null : noticeId)}
          behind={preview.behind}
          onRetry={preview.retry}
          onScaleChange={(box: FrameBox) => setScale(box.scale)}
        />

        {wide ? (
          <aside aria-label={t("settingsColumn")} inert={draft.busy} className="min-h-0 border-s border-border bg-card">
            {pane ?? <SettingsEmpty />}
          </aside>
        ) : null}

        {!desktop ? (
          <aside
            aria-label={t("sidebar")}
            inert={!drawerOpen}
            className={cn(
              "fixed z-30 flex flex-col bg-card shadow-modal",
              phone
                ? cn("inset-x-0 bottom-14 rounded-t-2xl", sheet === "full" ? "top-16" : "h-[48dvh]", !drawerOpen && "invisible translate-y-full")
                : cn("inset-y-12 start-0 w-80", !drawerOpen && "invisible -translate-x-full rtl:translate-x-full"),
              "transition-transform duration-200 motion-reduce:transition-none",
            )}
          >
            {phone ? (
              <button
                type="button"
                aria-label={t(sheet === "full" ? "sheetHalf" : "sheetFull")}
                onClick={() => setSheet((current) => (current === "full" ? "half" : "full"))}
                className="flex h-5 w-full shrink-0 items-center justify-center rounded-t-2xl"
              >
                <span className="h-1 w-9 rounded-full bg-border" aria-hidden="true" />
              </button>
            ) : null}
            <div className="relative min-h-0 flex-1">
              {pane ?? sidebar}
            </div>
          </aside>
        ) : null}
      </div>

      {phone ? (
        <PhoneBottomBar label={t("editorBar")}>
          {([
            ["layers", Rows3, () => { setTab("sections"); setSelected(null); setDrawerOpen((open) => !(open && tab === "sections" && !selected)); }],
            ["design", SlidersHorizontal, () => { setTab("design"); setSelected(null); setDrawerOpen((open) => !(open && tab === "design")); }],
            ["add", Plus, () => setLibraryAt(items.length)],
          ] as const).map(([key, Icon, onClick]) => (
            <TopBarButton key={key} label={t(`bar_${key}`)} tip={false} onClick={onClick} disabled={key === "add" && (!sections || !editable)} className="flex h-auto w-auto flex-1 flex-col gap-0.5 text-foreground hover:bg-accent">
              <Icon aria-hidden="true" />
              <span className="text-caption">{t(`bar_${key}`)}</span>
            </TopBarButton>
          ))}
        </PhoneBottomBar>
      ) : <span />}

      <UnsavedChangesGuard isDirty={draft.unsavedEdits || textDirty} isSubmitting={false} description={t("leaveHint")} />
      {libraryMounted ? (
        <Suspense fallback={null}>
          <SectionLibrary
            open={libraryAt !== null}
            onOpenChange={(open) => { if (!open) setLibraryAt(null); }}
            theme={theme}
            language={defaultLocale}
            options={libraryOptions}
            preview={{ origin: preview.origin, ready: preview.phase === "ready", path: path?.split("?")[0] ?? null, revision: draft.saved.revision, retry: preview.retry }}
            apps={workspace.apps}
            aiAvailable={aiAvailable}
            onAdd={addFromLibrary}
            onDraftWithAi={() => setAiOpen(true)}
          />
        </Suspense>
      ) : null}
      {aiOpen && aiPage ? (
        <Suspense fallback={null}>
          <AiDraftDialog
            open={aiOpen}
            onOpenChange={setAiOpen}
            page={aiPage}
            locale={previewLocale ?? "en"}
            canConnectAgent={canConnectAgent}
            onDrafted={onDrafted}
          />
        </Suspense>
      ) : null}
      {publishMounted ? (
        <Suspense fallback={null}>
          <PublishDialog
            open={publishOpen}
            onOpenChange={(next) => {
              setPublishOpen(next);
              if (!next) draft.clearAppsProblem();
            }}
            live={draft.published.theme}
            draft={draft.pending ?? draft.saved.theme}
            held={draft.held.length > 0 || draft.pending === null ? heldCount : 0}
            keptHere={draft.unsavedEdits}
            unopenedAi={unopened}
            sectionName={sectionName}
            publishing={draft.publishing}
            notShown={themePartsNotShown(whole, workspace, sectionName)}
            settingsMissing={draft.settingsMissing?.map((path) => ({ path, section: sectionAtPath(draft.saved.theme, path) })) ?? null}
            onOpenSection={(id) => {
              setPublishOpen(false);
              const list = storefrontThemeSectionLists(whole).find((each) => each.sections.some((section) => section.id === id));
              const where = list ? pageOfPlace(list.place) : page;
              if (!samePage(where, page)) setPageState(where);
              select(id);
            }}
            onShowProblem={() => {
              setPublishOpen(false);
              showProblem();
            }}
            onPublish={(note) => void draft.publish(note).then((done) => { if (done) setPublishOpen(false); })}
          />
        </Suspense>
      ) : null}
      {historyMounted ? (
        <Suspense fallback={null}>
          <ThemeHistory
            open={historyOpen}
            onOpenChange={setHistoryOpen}
            draft={whole}
            liveRevision={draft.published.revision}
            previewRevision={previewRevision}
            busy={draft.busy || !canEdit}
            sectionName={sectionName}
            templateName={templateName}
            onPreview={(revision) => afterText(() => {
              setPreviewRevision(revision);
              setHistoryOpen(false);
            })}
            onRestore={(revision) => setPendingRestore({ version: revision })}
            onRestorePoint={(id) => setPendingRestore({ point: id })}
          />
        </Suspense>
      ) : null}
      <ShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
      <CreateLandingDialog
        open={creatingLanding}
        onOpenChange={setCreatingLanding}
        theme={theme}
        presets={presets}
        onCreate={(slug, title, start) => {
          const sections = start ? landingPresetSections(start.preset, workspace.apps, start.productId) : [];
          const translations = start?.preset.translations;
          setDocument((current) => ({
            ...current,
            ...(translations?.length ? { translations: withStorefrontPartTranslations(current.translations, translations) } : {}),
            pages: { ...current.pages, landing: { ...current.pages.landing, [slug]: { title, description: "", sections } } },
          }));
          // Saved at once, so the new page's preview shows it without waiting for the next pause.
          draft.saveSoon();
          setCreatingLanding(false);
          setTab("sections");
          setPage({ kind: "landing", slug });
        }}
      />
      {addingLayout && isResourcePage(page) ? (
        <Suspense fallback={null}>
          <NewLayoutDialog
            theme={whole}
            kind={pageTemplate(page)!}
            from={page.layout ?? STOREFRONT_DEFAULT_LAYOUT}
            onClose={() => setAddingLayout(false)}
            onCreate={(added) => {
              setAddingLayout(false);
              setDocument(() => added.theme);
              // Saved at once, so the storefront draws the new layout without waiting for the next pause.
              draft.saveSoon();
              setPage({ kind: page.kind, layout: added.id });
              select(EDITOR_PARTS.page, "tree");
            }}
          />
        </Suspense>
      ) : null}
      {removingLayout && isResourcePage(page) && page.layout ? (
        <Suspense fallback={null}>
          <RemoveLayoutDialog
            theme={whole}
            kind={pageTemplate(page)!}
            id={page.layout}
            onClose={() => setRemovingLayout(false)}
            onRemove={(update) => {
              setRemovingLayout(false);
              setDocument(update);
            }}
          />
        </Suspense>
      ) : null}
      <ConfirmDialog
        open={confirmDiscard}
        onOpenChange={setConfirmDiscard}
        title={t("discardTitle")}
        // A live theme the store cannot read is the default theme here: discarding writes that into the draft.
        description={t(workspace.published.unreadable ? "discardBodyUnreadable" : "discardBody")}
        confirmLabel={t("discard")}
        onConfirm={() => {
          setConfirmDiscard(false);
          setSelected(null);
          void draft.replaceDraft(null);
        }}
      />
      <ConfirmDialog
        open={pendingRestore !== null}
        onOpenChange={(open) => { if (!open) setPendingRestore(null); }}
        title={pendingRestore && "version" in pendingRestore ? t("restoreTitle", { revision: pendingRestore.version }) : t("restorePointTitle")}
        description={t("restoreBody")}
        confirmLabel={t("restore")}
        variant="default"
        onConfirm={() => {
          const source = pendingRestore;
          setPendingRestore(null);
          if (source) void restore(source);
        }}
      />
      <ConfirmDialog
        open={restoreMissing !== null}
        onOpenChange={(open) => { if (!open) setRestoreMissing(null); }}
        title={t("restoreMissingTitle")}
        description={t("restoreMissingBody", { count: restoreMissing?.images ?? 1 })}
        confirmLabel={t("restoreWithoutImages")}
        variant="default"
        onConfirm={() => {
          const missing = restoreMissing;
          setRestoreMissing(null);
          if (missing) void restore(missing.source, true);
        }}
      />
      <ConfirmDialog
        open={removingLanding !== null}
        onOpenChange={(open) => { if (!open) setRemovingLanding(null); }}
        title={t("removeLandingTitle", { name: removingLanding ? theme.pages.landing[removingLanding]?.title ?? removingLanding : "" })}
        description={t("removeLandingBody")}
        confirmLabel={t("removeLanding")}
        onConfirm={() => {
          const slug = removingLanding;
          setRemovingLanding(null);
          if (!slug) return;
          setDocument((current) => {
            const { [slug]: _removed, ...landing } = current.pages.landing;
            return { ...current, pages: { ...current.pages, landing } };
          });
          if (samePage(page, { kind: "landing", slug })) setPage({ kind: "home" });
        }}
      />
    </div>
    </ThemeFormContext.Provider>
    </ShowPreviewPartContext.Provider>
    </ShowPreviewDeviceContext.Provider>
  );
}

export function ThemeEditorPage() {
  const { data: workspace, refetch } = useSuspenseQuery(themeWorkspaceQueryOptions());
  const staffId = useRouteContext({ from: "/admin", select: (context) => context.user?.id ?? null });
  return <ThemeEditor workspace={workspace} refetch={refetch} staffId={staffId} />;
}
