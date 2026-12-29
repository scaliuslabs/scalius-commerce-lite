/**
 * The page's layers as the tree shows them: what is shared on every page
 * (announcement bar and header; the footer), the page's own settings, its
 * sections and a template's fixed part in their order (each section with its
 * blocks), and the ways to add. Rows carry their notes (hidden, nothing to
 * show yet, does not fit this store, an app that is not active, a setting
 * to fix, an AI draft) and their actions.
 */
import {
  CreditCard,
  FileText,
  Image,
  LayoutGrid,
  ListFilter,
  Megaphone,
  PanelBottom,
  PanelTop,
  Puzzle,
  ReceiptText,
  Settings2,
  ShoppingBag,
  ShoppingCart,
  SlidersHorizontal,
  Type,
  UserRound,
  Video,
  type LucideIcon,
} from "lucide-react";
import {
  STOREFRONT_SECTION_REGISTRY,
  failedFitConditions,
  isStorefrontAppSection,
  storefrontSectionBlockLists,
  storefrontSectionNeedsContent,
  type ResolvedStorefrontTheme,
  type StorefrontSection,
  type StorefrontSectionType,
  type StorefrontThemeDocument,
} from "@scalius/shared/storefront-theme";
import { messageKeys, useMessages } from "~/i18n";
import { onlineStoreCommonMessages } from "~/i18n/online-store-common";
import { themeEditorMessages } from "~/i18n/theme-editor";
import { themeRowMessages } from "~/i18n/theme-setting-rows";
import { labelKeyIn, sectionLabelScope } from "../schema-form/label-keys";
import { appValuesInvalid } from "../schema-form/app-settings";
import { useFitReason } from "../use-fit-reason";
import { EDITOR_PARTS, PRODUCT_MODULES, isSamplePage, moduleId, pageMain, pageSections, pageShowsSharedParts, pageTemplate, type EditorPage } from "./editor-pages";
import { blockId } from "./editor-selection";
import { goneFromApp } from "~/components/admin/apps/theme-app-parts";
import type { ThemeApp } from "~/lib/api-query-options/online-store";
import type { AppSectionEntry } from "./section-names";
import { blockList, canAddBlock, canRemoveBlock, pageItems } from "./editor-state";
import { useSectionName } from "./section-names";
import type { TreeGroupModel, TreeItemModel } from "./LayerTree";

type Theme = StorefrontThemeDocument;
type Section = StorefrontSection;
type MessageKey = keyof (typeof onlineStoreCommonMessages)["en"];

const SECTION_ICONS: Partial<Record<StorefrontSectionType, LucideIcon>> = {
  hero: Image,
  banner: Image,
  "banner_mosaic": Image,
  "shop_by": Image,
  lookbook: Image,
  video: Video,
  editorial: Type,
  faq: Type,
  "seo_text": Type,
  newsletter: Type,
  "usp_strip": Type,
  "utility_cards": Type,
};

export interface TreeHandlers {
  toggleSection: (id: string) => void;
  duplicateSection: (id: string) => void;
  removeSection: (id: string) => void;
  /** Opens the library to add a section at this place among the page's items. */
  addSectionAt: (index: number) => void;
  toggleBlock: (sectionId: string, path: string, index: number) => void;
  duplicateBlock: (sectionId: string, path: string, index: number) => void;
  removeBlock: (sectionId: string, path: string, index: number) => void;
  addBlock: (sectionId: string, path: string) => void;
  toggleModule: (module: (typeof PRODUCT_MODULES)[number]) => void;
}

const ROW_KEYS = new Set<string>(messageKeys(themeRowMessages));
/** What a block of this list is called, or the words that add one; null when the list has none of its own. */
const rowLabelKey = (type: string, path: string, suffix: "item" | "add") =>
  labelKeyIn(ROW_KEYS, sectionLabelScope(type), path, suffix) as keyof (typeof themeRowMessages)["en"] | null;

/** The first words of a block (its heading, title, question), for its row. */
function blockSummary(item: unknown): string {
  if (typeof item !== "object" || item === null) return "";
  const record = item as Record<string, unknown>;
  for (const key of ["heading", "title", "question", "label", "quote", "alt", "text"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, 60);
  }
  return "";
}

export function useBlockName() {
  const labels = useMessages(themeRowMessages);
  return (section: Section, path: string, index: number, block: unknown): string => {
    const key = section.type === "app" ? null : rowLabelKey(section.type, path, "item");
    const name = key ? labels(key, { number: index + 1 }) : labels("f.item", { number: index + 1 });
    const summary = blockSummary(block);
    return summary ? `${name}: ${summary}` : name;
  };
}

export function useEditorTree({ theme, page, pageName, layoutName, resolved, appSections, apps, heldSections, templateName, readOnly, handlers }: {
  theme: Theme;
  page: EditorPage;
  pageName: string;
  /** The named layout being edited; null: the theme's default, or a page without layouts. */
  layoutName: string | null;
  resolved: ResolvedStorefrontTheme;
  appSections: ReadonlyMap<string, AppSectionEntry>;
  /** The running apps the theme may draw with. */
  apps: readonly ThemeApp[];
  /** Sections with a setting to fix (their saved value is what saves meanwhile), with the first problem. */
  heldSections: ReadonlyMap<string, string>;
  /** A template's name from its key (a section a theme switch kept names where it came from). */
  templateName: (key: string) => string;
  readOnly: boolean;
  handlers: TreeHandlers;
}): TreeGroupModel[] {
  const t = useMessages(themeEditorMessages);
  const store = useMessages(onlineStoreCommonMessages);
  const labels = useMessages(themeRowMessages);
  const fitReason = useFitReason(resolved.facts);
  const sectionName = useSectionName(appSections);
  const blockName = useBlockName();
  const editable = !readOnly;

  const sectionNote = (section: Section): Pick<TreeItemModel, "note" | "noteTone"> => {
    const held = heldSections.get(section.id);
    if (held) return { note: held, noteTone: "critical" };
    if (section.hidden === true && section.keptFrom) return { note: t("sectionKeptFrom", { theme: templateName(section.keptFrom) }) };
    if (isStorefrontAppSection(section)) {
      const entry = appSections.get(section.settings.app);
      if (!entry) {
        const app = goneFromApp(apps, section.settings.app);
        return { note: app ? t("partGone", { app }) : t("appInactive") };
      }
      if (appValuesInvalid(entry.section.settings, section.settings.values)) return { note: t("appSettingsInvalid"), noteTone: "critical" };
      return { note: t("appFrom", { app: entry.app.name }) };
    }
    const fallback = resolved.fallbacks.find((each) => each.kind === "section" && each.key === section.id);
    if (fallback) return { note: store("sectionHidden", { reason: fitReason(fallback) }) };
    const failed = failedFitConditions(STOREFRONT_SECTION_REGISTRY[section.type].requires, { facts: resolved.facts, blocks: {} });
    if (failed.length > 0) return { note: store("sectionHidden", { reason: fitReason({ failed }) }) };
    if (storefrontSectionNeedsContent(section)) return { note: store("sectionNeedsContent") };
    return {};
  };

  const blockRows = (section: Section): TreeItemModel[] => {
    if (isStorefrontAppSection(section)) return [];
    return storefrontSectionBlockLists(section.type)
      // A hero's side promotions show with the contained layout only.
      .filter((list) => !(section.type === "hero" && list.path === "sideBanners" && (section.settings as { layout?: string }).layout !== "contained-banners"))
      .filter((list) => Array.isArray(blockList(section, list.path)) && (blockList(section, list.path).length > 0 || canAddBlock(section, list.path)))
      .flatMap((list) => {
        const blocks = blockList(section, list.path);
        const removable = canRemoveBlock(section, list.path);
        const rows: TreeItemModel[] = blocks.map((block, index) => {
          const hidden = (block as { hidden?: unknown } | null)?.hidden === true;
          return {
            id: blockId({ sectionId: section.id, path: list.path, index }),
            name: blockName(section, list.path, index, block),
            hidden,
            move: editable ? { list: `blocks:${section.id}:${list.path}`, index, count: blocks.length } : undefined,
            onToggleHidden: editable ? () => handlers.toggleBlock(section.id, list.path, index) : undefined,
            onDuplicate: editable && canAddBlock(section, list.path) ? () => handlers.duplicateBlock(section.id, list.path, index) : undefined,
            onRemove: editable && removable ? () => handlers.removeBlock(section.id, list.path, index) : undefined,
          };
        });
        const addKey = rowLabelKey(section.type, list.path, "add");
        if (editable && canAddBlock(section, list.path)) {
          rows.push({
            id: `${section.id}/${list.path}/add`,
            name: addKey ? labels(addKey) : labels("f.add"),
            add: () => handlers.addBlock(section.id, list.path),
          });
        }
        return rows;
      });
  };

  const sectionRow = (section: Section, index: number, count: number): TreeItemModel => ({
    id: section.id,
    name: sectionName(section),
    icon: isStorefrontAppSection(section) ? Puzzle : SECTION_ICONS[section.type] ?? ShoppingBag,
    hidden: section.hidden === true,
    badge: section.aiDraft ? "ai" : isStorefrontAppSection(section) ? "app" : undefined,
    ...sectionNote(section),
    children: blockRows(section),
    move: editable ? { list: "page", index, count } : undefined,
    onToggleHidden: editable ? () => handlers.toggleSection(section.id) : undefined,
    onDuplicate: editable ? () => handlers.duplicateSection(section.id) : undefined,
    onRemove: editable ? () => handlers.removeSection(section.id) : undefined,
    onAddAfter: editable ? () => handlers.addSectionAt(index + 1) : undefined,
  });

  const part = (id: string, icon: LucideIcon, name: string, extra: Partial<TreeItemModel> = {}): TreeItemModel => ({ id, icon, name, ...extra });

  const fixedRow = (index: number, count: number): TreeItemModel => {
    const move = editable && count > 1 ? { list: "page", index, count } : undefined;
    switch (page.kind) {
      case "product": {
        const below = theme.blocks.product.below;
        const modules: TreeItemModel[] = [
          ...below.map((module, at) => ({
            id: moduleId(module),
            name: t(`module_${module}`),
            move: editable ? { list: "modules", index: at, count: below.length } : undefined,
            onToggleHidden: editable ? () => handlers.toggleModule(module) : undefined,
          })),
        ];
        const hiddenModules = PRODUCT_MODULES.filter((module) => !below.includes(module)).map((module) => ({
          id: moduleId(module),
          name: t(`module_${module}`),
          hidden: true,
          onToggleHidden: editable ? () => handlers.toggleModule(module) : undefined,
        }));
        // Modules that are off sit in one closed group: the list stays short.
        if (hiddenModules.length > 0) modules.push({ id: "modules-hidden", name: t("hiddenModules", { count: hiddenModules.length }), hidden: true, children: hiddenModules });
        return part(EDITOR_PARTS.productMain, ShoppingBag, t("productMain"), {
          move,
          children: [...modules, part(EDITOR_PARTS.productApps, Puzzle, t("appBlocks"))],
        });
      }
      case "collection":
      case "category":
      case "search":
        return part(EDITOR_PARTS.listing, LayoutGrid, t("listingMain"), {
          move,
          children: [
            part(EDITOR_PARTS.listingToolbar, SlidersHorizontal, t("listingToolbar")),
            part(EDITOR_PARTS.listingFilters, ListFilter, t("listingFilters")),
          ],
        });
      case "cart":
        return part(EDITOR_PARTS.cart, ShoppingCart, t("cartMain"), { move });
      case "checkout":
        return part(EDITOR_PARTS.checkout, CreditCard, t("checkoutMain"));
      case "receipt":
        return part(EDITOR_PARTS.receipt, ReceiptText, t("receiptMain"));
      case "account":
        return part(EDITOR_PARTS.account, UserRound, t("accountMain"));
      default:
        return part(EDITOR_PARTS.pageContent, FileText, t("pageContent"), { move });
    }
  };

  const sections = pageSections(theme, page);
  const main = pageMain(theme, page);
  const items = sections ? pageItems(sections, main) : [];
  const pageRows: TreeItemModel[] = [];
  items.forEach((item, index) => {
    pageRows.push(item.kind === "fixed" ? fixedRow(index, items.length) : sectionRow(item.section, index, items.length));
  });
  if (page.kind === "search" || page.kind === "cart" || isSamplePage(page)) pageRows.push(fixedRow(0, 1));
  if (sections && editable) {
    pageRows.push({ id: "add-section", name: t("addSection"), add: () => handlers.addSectionAt(items.length) });
  }
  // Set once, if ever: after what the merchant came for.
  if (page.kind === "home" || page.kind === "landing" || layoutName !== null) {
    pageRows.push(part(EDITOR_PARTS.page, Settings2, t(page.kind === "home" ? "homeSettings" : page.kind === "landing" ? "pageSettings" : "layoutSettings")));
  }

  const shared = pageShowsSharedParts(page);
  const template = pageTemplate(page);
  const homeIsProduct = page.kind === "home" && theme.pages.homeMode.kind === "product";
  return [
    // The cart and the payment page show neither header nor footer: nothing is listed that is not on the page.
    ...(shared ? [{
      id: "header",
      label: t("groupShared"),
      shared: true,
      items: [
        part(EDITOR_PARTS.announcement, Megaphone, t("announcement"), theme.blocks.topBar.variant === "none" ? { note: t("off") } : {}),
        part(EDITOR_PARTS.header, PanelTop, t("headerRow")),
      ],
    }] : []),
    {
      id: "page",
      // A layout's sections are on every product (collection, page) that has it: the heading says so before the first edit.
      label: layoutName !== null ? t("groupLayout", { name: layoutName }) : template ? t(`groupTemplate_${template}`) : t("groupPage"),
      treeLabel: t("treeSections", { page: pageName }),
      note: homeIsProduct ? t("homeIsProduct") : page.kind === "search" ? t("searchNoSections") : isSamplePage(page) ? t("sampleNote") : undefined,
      items: pageRows,
    },
    ...(shared ? [{
      id: "footer",
      label: t("groupShared"),
      shared: true,
      items: [part(EDITOR_PARTS.footer, PanelBottom, t("footerRow"))],
    }] : []),
  ];
}

