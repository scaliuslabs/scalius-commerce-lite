import { collectObjectBindingRequests, type SettingBindings } from "./bindings";
// What the homepage sections read: product lists by source, media by id
// (hero slides included), the category tiles' categories, the collections
// section's collections, the brand wall's brands, the deal countdowns'
// promotions and the product a product homepage opens on, derived from the
// page. The API reads exactly these, for the published theme in the homepage
// batch part and for a preview's stored draft on the token-verified preview
// route; callers never name reads. The storefront looks each section's data
// up by the same keys, so the two cannot drift apart.
import type { PluginSettingValue } from "../plugins/settings-schema";
import { PLUGIN_HOME_SECTIONS_MAX, parsePluginSurfaceKey } from "../plugins/storefront";
import type { StorefrontHomeMode } from "./document";
import type { StorefrontProductAppBlock } from "./apps";
import { storefrontSectionMedia } from "./section-media";
import { STOREFRONT_PAGE_SLIDE_PRODUCTS_LIMIT, storefrontVisibleSection, type StorefrontProductSource, type StorefrontSection } from "./sections";

/** Most products one source feeds (a 6x6 grid). */
export const HOME_PRODUCT_LIST_LIMIT = 36;
/** Distinct product sources one homepage reads; later sources render nothing. */
export const HOME_MAX_PRODUCT_LISTS = 8;
/** Images (hero slides, banners, lookbook and editorial photos, side banners, cards, mosaic tiles) one homepage reads. */
export const HOME_MAX_MEDIA = 40;
/** Categories the category tiles of one homepage read, all sections together. */
export const HOME_MAX_CATEGORIES = 24;
/** The store's own top categories that category tiles show while the merchant picked none. */
export const HOME_TOP_CATEGORIES = 8;
/** The newest products an app's design of a hero gets while the hero has no slide. */
export const HOME_OPENING_PRODUCTS = 3;
/** Collections the collections sections of one homepage read, all sections together. */
export const HOME_MAX_COLLECTIONS = 8;
/** A deal block's cards (Daraz shows 6 per row). */
export const HOME_DEAL_LIMIT = 12;
/** A lookbook's thumbnails: 4x2 at most, the last one "View more" when there is more (Fabrilife). */
export const HOME_LOOKBOOK_LIMIT = 8;
/** New arrivals a collections section shows when the store has no homepage collection. */
export const HOME_COLLECTIONS_FALLBACK_LIMIT = 8;
/** Brands a brand wall shows (Apple Gadgets' rail, eBay's grid). */
export const HOME_BRAND_LIMIT = 24;
/** Promotions whose end times the deal countdowns read. */
export const HOME_MAX_PROMOTIONS = 4;
/** Object content types the Objects sections of one page read. */
export const HOME_MAX_OBJECT_TYPES = 4;
/** Products the sections of one page name by id (hero slides), all sections together: a document past it is refused. */
export const HOME_MAX_PICKED_PRODUCTS = STOREFRONT_PAGE_SLIDE_PRODUCTS_LIMIT;
/** The key of the one list that holds the products sections name by id. */
export const HOME_PICKED_PRODUCTS_KEY = "picked";
/**
 * The key a popular list comes back under while nothing is sold yet: the
 * newest products, which a section shows under their own name.
 */
export const HOME_NOTHING_SOLD_KEY = "popular:nothing-sold";

export interface HomeProductListRequest {
  /** `storefrontProductSourceKey(source)`, or `HOME_PICKED_PRODUCTS_KEY`. */
  key: string;
  source: StorefrontProductSource;
  limit: number;
}

export interface HomeSectionRequests {
  lists: HomeProductListRequest[];
  mediaIds: string[];
  /** The category tiles' categories, in document order. */
  categoryIds: string[];
  /** How many of the store's own top categories tiles without a pick show (absent: none). */
  topCategories?: number;
  /** The collections sections' collections, in document order. */
  collectionIds: string[];
  /** How many brands the brand wall reads (0: no brand wall). */
  brandLimit: number;
  /** The promotions whose real end times deal countdowns count to. */
  promotionIds: string[];
  /** The product a product homepage opens on (null: the sections). */
  homeProductId: string | null;
  /** App sections in document order (`PLUGIN_HOME_SECTIONS_MAX` at most); the API asks each app to draw its own. */
  apps?: HomeAppSectionRequest[];
  /** The Objects sections' content types, each with the most entries any of its sections shows. */
  objects?: HomeObjectRequest[];
  bindingObjects?: ReturnType<typeof collectObjectBindingRequests>;
}

/** One content type a Objects section shows, and how many entries. */
export interface HomeObjectRequest {
  typeId: string;
  limit: number;
}

/** One app section the homepage shows: which app and type, and the merchant's values. */
export interface HomeAppSectionRequest {
  sectionId: string;
  pluginId: string;
  type: string;
  values: Record<string, PluginSettingValue>;
  bindings?: SettingBindings;
  /**
   * A product page's app component (`blocks.product.apps`, `sectionId` its
   * block id) rather than a section: only its object reads are read.
   */
  component?: true;
}

/**
 * A product page's placed app components, as requests of the product
 * template's part: those whose component declares object reads get their
 * records for the product shown there (the API skips the others).
 */
export function productComponentRequests(blocks: readonly StorefrontProductAppBlock[] | undefined): HomeAppSectionRequest[] {
  return (blocks ?? []).flatMap((block) => {
    const key = parsePluginSurfaceKey(block.app);
    return key ? [{ sectionId: block.id, pluginId: key.pluginId, type: key.type, values: block.values, ...(block.bindings ? { bindings: block.bindings } : {}), component: true as const }] : [];
  });
}

/** One key per source: `newest`, `on-sale`, `popular`, `collection:<id>`, `category:<id>`, `products:<id>,<id>` (hand-picked). */
export function storefrontProductSourceKey(source: StorefrontProductSource): string {
  if (source.kind === "collection") return `collection:${source.collectionId}`;
  if (source.kind === "category") return `category:${source.categoryId}`;
  if (source.kind === "products") return `products:${source.productIds.join(",")}`;
  return source.kind;
}

/** The source an app's `products` setting value names, in the key's form; null for anything else (hand-picked products too: an app's setting has no picker for them). */
export function parseStorefrontProductSourceKey(key: string): StorefrontProductSource | null {
  if (key === "newest" || key === "on-sale" || key === "popular") return { kind: key };
  const match = /^(collection|category):([A-Za-z0-9_-]{1,64})$/.exec(key);
  if (!match) return null;
  return match[1] === "collection" ? { kind: "collection", collectionId: match[2]! } : { kind: "category", categoryId: match[2]! };
}

/** The product lists a section shows (a tabbed block has one per tab), with how many products each needs. */
export function homeSectionProductLists(section: StorefrontSection): Array<{ source: StorefrontProductSource; limit: number }> {
  switch (section.type) {
    case "product_rail":
      return [{ source: section.settings.source, limit: section.settings.limit }];
    case "product_grid":
      return [{ source: section.settings.source, limit: section.settings.columns * section.settings.rows }];
    case "deal_block":
      return [{ source: section.settings.source, limit: HOME_DEAL_LIMIT }];
    case "product_tabs":
      return section.settings.tabs.map((tab) => ({ source: tab.source, limit: section.settings.limit }));
    case "lookbook":
      return [{ source: section.settings.source, limit: HOME_LOOKBOOK_LIMIT }];
    // Daraz "Just For You": the newest products, the listing continues them.
    case "endless_grid":
      return [{ source: { kind: "newest" }, limit: section.settings.pageSize }];
    // A hero without a slide to show: the newest product with a photo, or an app's design beside the newest products.
    case "hero":
      return section.settings.slides.some((slide) => !slide.hidden) ? [] : [{ source: { kind: "newest" }, limit: section.skin ? HOME_OPENING_PRODUCTS : HOME_COLLECTIONS_FALLBACK_LIMIT }];
    // A store without homepage collections shows its newest products instead.
    case "collections":
      return [{ source: { kind: "newest" }, limit: HOME_COLLECTIONS_FALLBACK_LIMIT }];
    default:
      return [];
  }
}

/** The products a section names by id (a hero slide's product), in order. */
export function homeSectionProductIds(section: StorefrontSection): string[] {
  return section.type === "hero" ? section.settings.slides.flatMap((slide) => slide.product ? [slide.product] : []) : [];
}

/** The files a section shows, by media id (side banners only beside the hero that draws them). */
export function homeSectionMediaIds(section: StorefrontSection): string[] {
  const unseen = section.type === "hero" && section.settings.layout !== "contained-banners" ? "settings.sideBanners." : null;
  return storefrontSectionMedia(section).flatMap(({ path, mediaId }) => unseen && path.startsWith(unseen) ? [] : [mediaId]);
}

/**
 * Whether the sections show the store's delivery facts (a delivery-facts
 * strip), so the storefront reads shipping and checkout settings only when
 * one does.
 */
export function homeSectionsShowDeliveryFacts(sections: readonly StorefrontSection[]): boolean {
  return sections.some((section) => !section.hidden && section.type === "usp_strip" && section.settings.source.kind === "delivery-facts");
}

/**
 * Everything the page reads, in document order: one list per source (the
 * largest limit any section asks of it), each image, category and
 * collection once, the brand wall's brands, the deal promotions and a
 * product homepage's product, all capped so a homepage costs the same
 * bounded batch however it is built.
 */
export function homeSectionRequests(
  sections: readonly StorefrontSection[],
  homeMode: StorefrontHomeMode = { kind: "sections" },
): HomeSectionRequests {
  return readPage(sections, homeMode).requests;
}

/** What a page reads at most of each kind, and so what a section past it goes without. */
export type HomeSectionLimit = "products" | "images" | "categories" | "collections" | "deals" | "objects" | "apps";
export const HOME_SECTION_LIMITS: Readonly<Record<HomeSectionLimit, number>> = {
  products: HOME_MAX_PRODUCT_LISTS,
  images: HOME_MAX_MEDIA,
  categories: HOME_MAX_CATEGORIES,
  collections: HOME_MAX_COLLECTIONS,
  deals: HOME_MAX_PROMOTIONS,
  objects: HOME_MAX_OBJECT_TYPES,
  apps: PLUGIN_HOME_SECTIONS_MAX,
};

/** The sections (by id) that show less than they ask, because the page reads no more of something: the editor says so. */
export function homeSectionsLeftOut(sections: readonly StorefrontSection[]): Map<string, HomeSectionLimit> {
  return readPage(sections, { kind: "sections" }).leftOut;
}

function readPage(sections: readonly StorefrontSection[], homeMode: StorefrontHomeMode): { requests: HomeSectionRequests; leftOut: Map<string, HomeSectionLimit> } {
  const leftOut = new Map<string, HomeSectionLimit>();
  /** Whether one more key fits; one already read always does. */
  const fits = (sectionId: string, kind: HomeSectionLimit, read: { size: number; has(key: string): boolean }, key: string) => {
    if (read.has(key) || read.size < HOME_SECTION_LIMITS[kind]) return true;
    if (!leftOut.has(sectionId)) leftOut.set(sectionId, kind);
    return false;
  };
  const lists = new Map<string, HomeProductListRequest>();
  const mediaIds = new Set<string>();
  const categoryIds = new Set<string>();
  const collectionIds = new Set<string>();
  const promotionIds = new Set<string>();
  const apps: HomeAppSectionRequest[] = [];
  const objects = new Map<string, HomeObjectRequest>();
  const pickedIds = new Set<string>();
  let brandLimit = 0;
  // A product homepage that names no product opens on the newest that can be bought.
  if (homeMode.kind === "product" && homeMode.productId === null) lists.set("newest", { key: "newest", source: { kind: "newest" }, limit: HOME_COLLECTIONS_FALLBACK_LIMIT });
  let topCategories = 0;
  for (const shown of sections) {
    if (shown.hidden) continue;
    // Hidden blocks read nothing (a hidden slide's image, a hidden tab's products).
    const section = storefrontVisibleSection(shown);
    if (section.type === "app") {
      const key = parsePluginSurfaceKey(section.settings.app);
      if (key && fits(section.id, "apps", { size: apps.length, has: () => false }, section.id)) {
        apps.push({ sectionId: section.id, pluginId: key.pluginId, type: key.type, values: section.settings.values, bindings: section.bindings });
      }
    }
    for (const list of homeSectionProductLists(section)) {
      if (list.source.kind === "products" && list.source.productIds.length === 0) continue;
      const key = storefrontProductSourceKey(list.source);
      const limit = Math.min(list.limit, HOME_PRODUCT_LIST_LIMIT);
      const existing = lists.get(key);
      if (existing) existing.limit = Math.max(existing.limit, limit);
      else if (fits(section.id, "products", lists, key)) lists.set(key, { key, source: list.source, limit });
    }
    for (const id of homeSectionMediaIds(section)) {
      if (fits(section.id, "images", mediaIds, id)) mediaIds.add(id);
    }
    for (const id of homeSectionProductIds(section)) {
      if (pickedIds.size < HOME_MAX_PICKED_PRODUCTS) pickedIds.add(id);
    }
    if (section.type === "category_tiles") {
      if (section.settings.categoryIds.length === 0) topCategories = HOME_TOP_CATEGORIES;
      for (const id of section.settings.categoryIds) if (fits(section.id, "categories", categoryIds, id)) categoryIds.add(id);
    }
    if (section.type === "collections") {
      for (const id of section.settings.collectionIds) if (fits(section.id, "collections", collectionIds, id)) collectionIds.add(id);
    }
    if (section.type === "brand_wall") brandLimit = HOME_BRAND_LIMIT;
    if (section.type === "objects" && section.settings.typeId) {
      const existing = objects.get(section.settings.typeId);
      if (existing) existing.limit = Math.max(existing.limit, section.settings.limit);
      else if (fits(section.id, "objects", objects, section.settings.typeId)) {
        objects.set(section.settings.typeId, { typeId: section.settings.typeId, limit: section.settings.limit });
      }
    }
    if (section.type === "deal_block" && section.settings.promotionId && fits(section.id, "deals", promotionIds, section.settings.promotionId)) {
      promotionIds.add(section.settings.promotionId);
    }
  }
  // The products sections name by id: one list beside the sources, read with them.
  const picked: HomeProductListRequest[] = pickedIds.size > 0
    ? [{ key: HOME_PICKED_PRODUCTS_KEY, source: { kind: "products", productIds: [...pickedIds] }, limit: pickedIds.size }]
    : [];
  const requests: HomeSectionRequests = {
    lists: [...lists.values(), ...picked],
    mediaIds: [...mediaIds],
    categoryIds: [...categoryIds],
    ...(topCategories > 0 ? { topCategories } : {}),
    collectionIds: [...collectionIds],
    brandLimit,
    promotionIds: [...promotionIds],
    homeProductId: homeMode.kind === "product" ? homeMode.productId : null,
    apps,
    objects: [...objects.values()],
    bindingObjects: collectObjectBindingRequests(sections.filter((section) => !section.hidden)),
  };
  return { requests, leftOut };
}

/** Whether the page reads anything at all (a preview with none skips the database). */
export function homeSectionRequestsEmpty(requests: HomeSectionRequests): boolean {
  return requests.lists.length === 0 && requests.mediaIds.length === 0
    && requests.categoryIds.length === 0 && !requests.topCategories && requests.collectionIds.length === 0
    && requests.brandLimit === 0 && requests.promotionIds.length === 0
    && requests.homeProductId === null && (requests.apps ?? []).length === 0
    && (requests.objects ?? []).length === 0 && (requests.bindingObjects ?? []).length === 0;
}
