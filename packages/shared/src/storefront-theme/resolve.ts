// One resolver for the storefront and the dashboard: a document plus the
// store's shape give the variants that actually render (after fit
// fallbacks), the navigation source and filter style that apply, the
// card's settings, the sections that have data to show, and the facts
// today's storefront components read. The dashboard preview and the live
// store run this same function on the same inputs, so they always agree.
import {
  STOREFRONT_BLOCK_SLOTS,
  STOREFRONT_FILTER_MIN_RESULTS,
  STOREFRONT_PRODUCT_MODULES,
  storefrontBlockSwitch,
  storefrontBlockValue,
  storefrontVariantSpec,
  type StorefrontBlockSlot,
  type StorefrontCardRenderer,
  type StorefrontBuyBoxRenderer,
  type StorefrontGalleryRenderer,
  type StorefrontHeaderRenderer,
  type StorefrontListingFilters,
  type StorefrontMobileNavigationRenderer,
  type StorefrontNavigation,
  type StorefrontProductModule,
  type StorefrontThemeBlocks,
} from "./blocks";
import type { StorefrontThemeBrand } from "./brand";
import type { StorefrontThemeDocument, StorefrontThemePages } from "./document";
import type { StorefrontStartId, StorefrontTemplateId } from "./starts";
import {
  atLeast,
  failedFitConditions,
  type FitCondition,
  type StoreShape,
} from "./fit";
import { STOREFRONT_SECTION_REGISTRY, storefrontVisibleSection, type StorefrontSection } from "./sections";
import { STOREFRONT_PAGE_TEMPLATES, type StorefrontPageTemplateValue } from "./pages";
import {
  storefrontThemePhotoFrame,
  type StorefrontCardSize,
  type StorefrontGridId,
  type StorefrontThemeTokens,
} from "./tokens";
import type { StorefrontPhotoFrame } from "./photo-frame";

export interface ResolvedStorefrontBlock {
  /** The variant that renders for this store. */
  variant: string;
  settings: Record<string, unknown>;
  /** The variant the document chose (differs when it did not fit). */
  requested: string;
}

/** A choice that does not render as chosen on this store, and why. */
export interface StorefrontThemeFallback {
  kind: "block" | "module" | "section" | "filters";
  /** Block slot, module, section id or "listing". */
  key: string;
  requested: string;
  /** What renders instead; null when it is left out. */
  resolved: string | null;
  /** The conditions the store did not meet. */
  failed: FitCondition[];
}

/** The listing's filters as they render on this store. */
export interface ResolvedStorefrontListingFilters {
  placement: StorefrontListingFilters;
  /**
   * False when the whole store has fewer products than the small-catalogue
   * threshold, so no listing can show filters; each listing still applies
   * `storefrontListingFiltersShown` to its own results.
   */
  shown: boolean;
}

/**
 * What today's storefront components render (the v3 renderers), derived
 * from the resolved variants' `renders`. Each block's own renderer replaces
 * its entry in the phase that builds it.
 */
export interface ResolvedStorefrontThemeLayout {
  topBar: boolean;
  header: StorefrontHeaderRenderer;
  mobileNavigation: StorefrontMobileNavigationRenderer;
  /** The card's settings with the frame it draws its photo in. */
  productCard: StorefrontCardRenderer & {
    imageRatio: StorefrontPhotoFrame;
  };
  /** How products stand (tokens.ts `STOREFRONT_GRIDS`) and the merchant's size for them. */
  grid: StorefrontGridId;
  cardSize: StorefrontCardSize;
  productPage: StorefrontGalleryRenderer;
  /** The buy box's look (null: today's classic) and its EMI and WhatsApp strips. */
  buyBox: StorefrontBuyBoxRenderer;
}

/** The card as renderers read it: its settings and the tokens it draws with. */
export type ResolvedStorefrontCard = ResolvedStorefrontThemeLayout["productCard"];

export interface ResolvedStorefrontTheme {
  template: StorefrontTemplateId;
  start: StorefrontStartId;
  tokens: StorefrontThemeTokens;
  /** The facts every fit rule was judged on. */
  facts: StoreShape;
  blocks: {
    topBar: ResolvedStorefrontBlock;
    header: ResolvedStorefrontBlock;
    navigation: StorefrontNavigation;
    mobileNav: ResolvedStorefrontBlock;
    card: ResolvedStorefrontBlock;
    listing: { layout: ResolvedStorefrontBlock; filters: ResolvedStorefrontListingFilters };
    product: {
      gallery: ResolvedStorefrontBlock;
      buyBox: ResolvedStorefrontBlock;
      below: StorefrontProductModule[];
      sticky: StorefrontThemeBlocks["product"]["sticky"];
    };
    footer: ResolvedStorefrontBlock;
    /** How a content page and a blog post set their words, as the document states them. */
    page: StorefrontThemeBlocks["page"];
    post: StorefrontThemeBlocks["post"];
    /** The private pages' presentation, as the document states it (no fit rule applies). */
    checkout: StorefrontThemeBlocks["checkout"];
    receipt: StorefrontThemeBlocks["receipt"];
    account: StorefrontThemeBlocks["account"];
  };
  /** The logo, footer logo and tab icon (media ids) and the logo width, as the document states them. */
  brand: StorefrontThemeBrand;
  /** The sections that fit the store, and what `/` shows. */
  pages: StorefrontThemePages;
  fallbacks: StorefrontThemeFallback[];
  layout: ResolvedStorefrontThemeLayout;
}

function resolveBlock(
  slot: StorefrontBlockSlot,
  chosen: { variant: string; settings: Record<string, unknown> },
  facts: StoreShape,
  fallbacks: StorefrontThemeFallback[],
): ResolvedStorefrontBlock {
  let current = chosen;
  const failed: FitCondition[] = [];
  const seen = new Set<string>();
  for (;;) {
    seen.add(current.variant);
    const spec = storefrontVariantSpec(slot, current.variant);
    const failing = failedFitConditions(spec.requires, facts);
    if (failing.length === 0 || spec.fallback === null || seen.has(spec.fallback)) break;
    failed.push(...failing);
    // The fallback keeps the settings it shares (a footer's words survive a directory that does not fit).
    current = storefrontBlockSwitch(slot, current, spec.fallback);
  }
  if (current.variant !== chosen.variant) {
    fallbacks.push({ kind: "block", key: slot, requested: chosen.variant, resolved: current.variant, failed });
  }
  return { variant: current.variant, settings: current.settings, requested: chosen.variant };
}

/** Filters need a store with enough products for one listing to reach the small-catalogue threshold. */
export const STOREFRONT_FILTERS_REQUIRE: readonly FitCondition[] = [atLeast("productCount", STOREFRONT_FILTER_MIN_RESULTS)];

function resolveFilters(
  filters: StorefrontThemeBlocks["listing"]["filters"],
  facts: StoreShape,
  fallbacks: StorefrontThemeFallback[],
): ResolvedStorefrontListingFilters {
  const failed = failedFitConditions(STOREFRONT_FILTERS_REQUIRE, facts);
  if (failed.length > 0) fallbacks.push({ kind: "filters", key: "listing", requested: filters, resolved: null, failed });
  return { placement: filters, shown: failed.length === 0 };
}

function keepFitting<Item extends string>(
  kind: "module",
  items: readonly Item[],
  registry: Record<string, { requires: readonly FitCondition[] }>,
  facts: StoreShape,
  fallbacks: StorefrontThemeFallback[],
): Item[] {
  return items.filter((item) => {
    const failed = failedFitConditions(registry[item]!.requires, facts);
    if (failed.length > 0) fallbacks.push({ kind, key: item, requested: item, resolved: null, failed });
    return failed.length === 0;
  });
}

function fittingSections(
  sections: readonly StorefrontSection[],
  facts: StoreShape,
  fallbacks: StorefrontThemeFallback[],
): StorefrontSection[] {
  return sections.filter((each) => {
    if (each.hidden) return false;
    // An app section fits whenever its app renders it (the API decides).
    if (each.type === "app") return true;
    const failed = failedFitConditions(STOREFRONT_SECTION_REGISTRY[each.type].requires, facts);
    if (failed.length > 0) fallbacks.push({ kind: "section", key: each.id, requested: each.type, resolved: null, failed });
    return failed.length === 0;
  }).map(storefrontVisibleSection);
}

/**
 * A template's sections that fit, with its fixed part moved to keep its
 * place among them: `main` counts the shown sections before it.
 */
function resolveTemplate(
  template: StorefrontPageTemplateValue,
  facts: StoreShape,
  fallbacks: StorefrontThemeFallback[],
): StorefrontPageTemplateValue {
  const before = fittingSections(template.sections.slice(0, template.main), facts, fallbacks);
  const after = fittingSections(template.sections.slice(template.main), facts, fallbacks);
  return { sections: [...before, ...after], main: before.length };
}

function renders<Render>(slot: StorefrontBlockSlot, block: ResolvedStorefrontBlock): Render {
  return (storefrontVariantSpec(slot, block.variant).renders as (settings: unknown) => Render)(block.settings);
}

/**
 * Resolve a valid document against the store's shape. A page with a layout of
 * its own resolves the document as that layout's pages see it (layouts.ts).
 */
export function resolveStorefrontTheme(document: StorefrontThemeDocument, shape: StoreShape): ResolvedStorefrontTheme {
  const fallbacks: StorefrontThemeFallback[] = [];
  const facts = shape;
  // A menu of the merchant's own that holds nothing yet is no menu: the categories stand in for it.
  const { source } = document.blocks.navigation;
  const navigation = { source: source === "menu" && shape.menuTopItems === 0 ? "auto" as const : source };
  const resolved = {} as Record<StorefrontBlockSlot, ResolvedStorefrontBlock>;
  for (const slot of STOREFRONT_BLOCK_SLOTS) resolved[slot] = resolveBlock(slot, storefrontBlockValue(document.blocks, slot), facts, fallbacks);
  const { listing, product } = document.blocks;
  const filters = resolveFilters(listing.filters, facts, fallbacks);
  const below = keepFitting("module", product.below, STOREFRONT_PRODUCT_MODULES, facts, fallbacks);
  const home = fittingSections(document.pages.home, facts, fallbacks);

  const { tokens } = document;
  const card = renders<StorefrontCardRenderer>("card", resolved.card);
  const buyBox = renders<StorefrontBuyBoxRenderer>("buyBox", resolved.buyBox);
  return {
    // A label only: what the theme is based on. Nothing below reads it.
    template: document.template,
    start: document.start,
    tokens,
    facts,
    blocks: {
      topBar: resolved.topBar,
      header: resolved.header,
      navigation,
      mobileNav: resolved.mobileNav,
      card: resolved.card,
      listing: { layout: resolved.listing, filters },
      product: { gallery: resolved.gallery, buyBox: resolved.buyBox, below, sticky: product.sticky },
      footer: resolved.footer,
      page: document.blocks.page,
      post: document.blocks.post,
      checkout: document.blocks.checkout,
      receipt: document.blocks.receipt,
      account: document.blocks.account,
    },
    brand: document.brand,
    pages: {
      ...document.pages,
      home,
      landing: Object.fromEntries(Object.entries(document.pages.landing).map(([slug, page]) => [
        slug, { ...page, sections: fittingSections(page.sections, facts, fallbacks) },
      ])),
      templates: Object.fromEntries(STOREFRONT_PAGE_TEMPLATES.map((kind) => [
        kind, resolveTemplate(document.pages.templates[kind], facts, fallbacks),
      ])) as StorefrontThemePages["templates"],
    },
    fallbacks,
    layout: {
      topBar: renders<boolean>("topBar", resolved.topBar),
      header: renders<StorefrontHeaderRenderer>("header", resolved.header),
      mobileNavigation: renders<StorefrontMobileNavigationRenderer>("mobileNav", resolved.mobileNav),
      productCard: { ...card, imageRatio: storefrontThemePhotoFrame(tokens) },
      grid: tokens.grid,
      cardSize: tokens.cardSize,
      productPage: renders<StorefrontGalleryRenderer>("gallery", resolved.gallery),
      // The EMI line needs the store's EMI plans (Settings -> EMI).
      buyBox: { ...buyBox, emi: buyBox.emi && facts.hasEmiPlans },
    },
  };
}
