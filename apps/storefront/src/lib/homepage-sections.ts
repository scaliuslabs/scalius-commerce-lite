/**
 * The homepage section library's data rules: what each section shows from
 * the homepage read (one batch part; the API reads what
 * `homeSectionRequests` names), whether it has anything to show, which
 * section leads the page, and how consecutive banners share a row. A
 * section without data renders nothing: no placeholders, no zero states.
 * An app section (`type: "app"`) shows what its app drew into the same
 * read, and nothing when the app drew nothing.
 */
import { productCardModel, type ProductCardProduct } from "@/components/cards/card-model";
import { STOREFRONT_CATEGORY_TILES_LIMIT, HOME_COLLECTIONS_FALLBACK_LIMIT, HOME_NOTHING_SOLD_KEY, HOME_PICKED_PRODUCTS_KEY, homeSectionProductLists, storefrontCategoryTilesMinimum, storefrontProductSourceKey, storefrontSectionHeaded, storefrontSectionNeedsContent, storefrontSectionRenderer, type StorefrontProductSource, type StorefrontSection, type StorefrontSectionOf } from "@scalius/shared/storefront-theme";
import { storefrontCanonicalJson } from "@scalius/shared/storefront-theme/fingerprint";
import type { CollectionWithProducts, Product } from "@/lib/api";
import type {
  HomepageBrand,
  HomepageCategory,
  HomepageMediaAsset,
  HomepageObject,
  HomepageProduct,
  HomepageProductList,
  HomepageSectionData,
} from "@/lib/api/storefront";
import type { DeliveryFact } from "@/lib/delivery-facts";
import { resolveHomepageHero, type ResolvedHomepageHero } from "@/lib/homepage-hero";
import { readHomepageAppSurfaces, type HomepageAppComponent, type HomepageAppSurface } from "@/lib/app-surfaces";
import type { AutomaticContent } from "@/lib/storefront-theme-context";
import { storefrontCopy, type StorefrontLanguage } from "@/lib/storefront-copy";

/**
 * Everything the homepage sections draw from, looked up by source key,
 * media id, category id, collection id and promotion id.
 */
export interface HomepageContent {
  bindingObjects?: import("@scalius/shared/storefront-theme/bindings").BindingObjects;
  resourceFields?: import("@scalius/shared/storefront-theme/bindings").BindingResource["customFields"];
  deliveryFacts: DeliveryFact[];
  /** A section of the page lists the newest products (assumed while unsaid): a popular list with nothing sold does not repeat them. */
  newestListed?: boolean;
  lists: ReadonlyMap<string, HomepageProductList>;
  media: ReadonlyMap<string, HomepageMediaAsset>;
  /** The category tiles' published categories, by id. */
  categories: ReadonlyMap<string, HomepageCategory>;
  /** The store's own top categories, for tiles whose merchant picked none. */
  topCategories?: readonly HomepageCategory[];
  /** The collections sections' active collections, by id. */
  collections: ReadonlyMap<string, CollectionWithProducts>;
  brands: readonly HomepageBrand[];
  /** Running promotions' end times, by promotion id. */
  promotionEnds: ReadonlyMap<string, string>;
  /** The product a product homepage opens on, while it is public. */
  homeProduct: HomepageProduct | null;
  /** What app sections drew (sanitized by the API), by section id; absent or missing: nothing. */
  apps?: ReadonlyMap<string, HomepageAppSurface>;
  /** The Objects sections' content types, by definition id; absent or missing: nothing. */
  objects?: ReadonlyMap<string, HomepageObject>;
  /** What an empty hero and empty category tiles fill themselves from (the store's name, its main categories). */
  automatic?: AutomaticContent;
  /** The store's language for default titles (English when absent). */
  language?: StorefrontLanguage;
}

export const EMPTY_HOMEPAGE_SECTION_DATA: HomepageSectionData = {
  lists: [],
  media: [],
  brands: [],
  promotions: [],
  categories: [],
  collections: [],
  homeProduct: null,
};

/** The section data (published, or a preview's draft) keyed for the sections, with the store's delivery facts. */
export function homepageContent(
  data: Partial<HomepageSectionData> | null | undefined,
  deliveryFacts: DeliveryFact[],
  automatic?: AutomaticContent,
  /** The page's sections: they tell whether one of them lists the newest products (an automatic banner reads them and shows one). */
  sections?: readonly StorefrontSection[],
): HomepageContent {
  return {
    automatic,
    newestListed: !sections || sections.some((section) => section.type !== "hero" && homeSectionProductLists(section).some(({ source }) => source.kind === "newest")),
    bindingObjects: data?.bindingObjects,
    deliveryFacts,
    lists: new Map((data?.lists ?? []).map((list) => [list.key, list])),
    media: new Map((data?.media ?? []).map((asset) => [asset.id, asset])),
    categories: new Map((data?.categories ?? []).map((category) => [category.id, category])),
    topCategories: (data?.categories ?? []).filter((category) => category.top),
    collections: new Map((data?.collections ?? []).map((collection) => [collection.id, collection])),
    brands: data?.brands ?? [],
    promotionEnds: new Map((data?.promotions ?? []).map((promotion) => [promotion.id, promotion.endsAt])),
    homeProduct: data?.homeProduct ?? null,
    apps: readHomepageAppSurfaces(data?.apps),
    objects: new Map((data?.objects ?? []).map((type) => [type.id, type])),
  };
}

/** What an app section was given, or null when its app gave nothing (the section then renders nothing). */
export function homepageAppSurface(
  section: StorefrontSection,
  content: Pick<HomepageContent, "apps">,
): HomepageAppSurface | null {
  return section.type === "app" ? content.apps?.get(section.id) ?? null : null;
}

/**
 * A Objects section's content type and the entries it shows (the first
 * `limit`), or null when the type is unset, private, gone or has no entries
 * (the section then renders nothing).
 */
export function homepageObject(
  section: StorefrontSection,
  content: Pick<HomepageContent, "objects">,
): HomepageObject | null {
  if (section.type !== "objects" || !section.settings.typeId) return null;
  const type = content.objects?.get(section.settings.typeId);
  const entries = type?.entries.slice(0, section.settings.limit) ?? [];
  return type && entries.length > 0 ? { ...type, entries } : null;
}

/**
 * A hero section's slides per viewport (slides whose image did not resolve
 * are left out), each named product's price in the page's money through the
 * card model (one rule with product cards).
 */
export function homepageHero(
  section: StorefrontSectionOf<"hero">,
  content: HomepageContent,
  money?: { currencySymbol: string; currencyCode: string },
): ResolvedHomepageHero {
  const language = content.language ?? "en";
  return resolveHomepageHero(section.settings.slides, (id) => homepageMedia(content, id), (id) => {
    const product = money ? homepagePickedProduct(content, id) : null;
    if (!product || !money) return null;
    const card = productCardModel(product as ProductCardProduct, { ...money, hoverImage: false, ratings: false, language });
    return {
      name: card.name,
      href: card.href,
      price: { current: card.price.current, regular: card.price.regular, soldOut: card.soldOut ? storefrontCopy(language).badge.soldOut : null },
    };
  });
}

/** A hero without a slide to show: the store's name and one way in, beside its newest product with a photo. */
export interface AutomaticHero {
  heading: string;
  buttonLabel: string;
  link: string;
  imageUrl: string;
  product: { name: string; href: string };
}

/** What an empty hero shows (null: it has slides, or the store has no product with a photo yet). */
export function homepageAutomaticHero(section: StorefrontSectionOf<"hero">, content: HomepageContent): AutomaticHero | null {
  if (section.skin || section.settings.slides.some((slide) => !slide.hidden)) return null;
  const product = (content.lists.get("newest")?.products ?? []).find((each) => each.imageUrl) as Product | undefined;
  if (!product?.imageUrl) return null;
  const copy = storefrontCopy(content.language ?? "en").home;
  return {
    heading: content.automatic?.storeName || product.name,
    buttonLabel: copy.shopAll,
    link: "/search",
    imageUrl: product.imageUrl,
    product: { name: product.name, href: `/products/${encodeURIComponent(product.slug)}` },
  };
}

/** The title category tiles show: the section's own, else "Shop by category". */
export function homepageCategoryTilesTitle(section: StorefrontSectionOf<"category_tiles">, language: StorefrontLanguage = "en"): string {
  return section.settings.title.trim() || storefrontCopy(language).home.shopByCategory;
}

/**
 * Columns for a grid of `count` tiles that leaves no stranded row: the
 * widest count in `min`..`max` that divides evenly, else the one whose last
 * row is fullest (12 tiles: 6 or 4 across, never 8 + 4; 7 tiles: 7).
 */
export function balancedColumns(count: number, max: number, min = 2): number {
  const widest = Math.max(1, Math.min(max, count));
  let best = widest;
  let bestFill = -1;
  for (let columns = widest; columns >= Math.min(min, widest); columns -= 1) {
    const fill = (count % columns || columns) / columns;
    if (fill > bestFill + 1e-9) {
      best = columns;
      bestFill = fill;
    }
  }
  return best;
}

/** The categories tiles show: the picked ones in their order (ones that are not public are skipped), or the store's own top ones when none is picked. */
export function homepageCategoryTiles(ids: readonly string[], content: HomepageContent): HomepageCategory[] {
  if (ids.length === 0) return [...content.topCategories ?? []];
  return ids.flatMap((id) => {
    const category = content.categories.get(id);
    return category ? [category] : [];
  });
}

/** Whether a homepage collection renders (a grid needs products or its featured product). */
export function collectionShowsProducts(collection: CollectionWithProducts): boolean {
  const products = collection.products?.length ?? 0;
  if (collection.presentation === "carousel") return products > 0;
  if (collection.presentation === "grid") return products > 0 || Boolean(collection.featuredProduct);
  return false;
}

/** A plain-text body as paragraphs: blank lines separate them. */
export function richTextParagraphs(body: string): string[] {
  return body
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
}

/**
 * Long SEO copy as blocks (heading + paragraph pairs): a paragraph whose
 * first line starts with "## " or "### " opens with that line as a
 * subheading. Markdown markers never print.
 */
export function seoTextBlocks(body: string): Array<{ heading: string | null; text: string }> {
  return richTextParagraphs(body).map((paragraph) => {
    const [first = "", ...rest] = paragraph.split("\n");
    const marker = /^#{2,3}(?:\s|$)/.exec(first);
    if (!marker) return { heading: null, text: paragraph };
    return { heading: first.slice(marker[0].length).trim() || null, text: rest.join("\n").trim() };
  }).filter((block) => block.heading || block.text);
}

/** A product list as a section shows it: its cards, title and "View all" link. */
export interface HomepageSectionProducts {
  products: Product[];
  /** The merchant's title, else one that says what the list is. */
  title: string;
  /** Where the whole list lives, when a listing shows it. */
  href: string | null;
}

function sourceTitleAndHref(
  source: StorefrontProductSource,
  list: HomepageProductList | undefined,
  language: StorefrontLanguage,
): { title: string; href: string | null } | null {
  const copy = storefrontCopy(language).home;
  switch (source.kind) {
    case "newest":
      return { title: copy.newArrivals, href: "/search" };
    case "on-sale":
      return { title: copy.onSale, href: "/search?hasDiscount=true" };
    // The search page in the same order continues the list.
    case "popular":
      return { title: copy.popular, href: "/search?sortBy=popular" };
    case "collection":
      return list?.collection
        ? { title: list.collection.title, href: `/collections/${encodeURIComponent(list.collection.id)}` }
        : null;
    case "category":
      return list?.category
        ? {
            title: list.category.name,
            href: list.category.canonicalPath || `/categories/${encodeURIComponent(list.category.slug)}`,
          }
        : null;
    // The merchant's own picks: no listing continues them.
    case "products":
      return { title: copy.featured, href: null };
  }
}

/**
 * A product source as a section shows it: its first `limit` products, title
 * and listing link; null without products. A popular source of a store that
 * has sold nothing yet is its newest products (`nothingSold`), named and
 * linked as such whatever the section calls itself, and nothing on a page
 * that shows its newest products already.
 */
export function homepageSourceProducts(
  source: StorefrontProductSource,
  limit: number,
  content: HomepageContent,
): { products: Product[]; title: string; href: string | null; nothingSold?: true } | null {
  const unsold = source.kind === "popular" ? (content.lists.get(HOME_NOTHING_SOLD_KEY)?.products ?? []).slice(0, limit) as Product[] : [];
  if (unsold.length > 0) {
    const named = sourceTitleAndHref({ kind: "newest" }, undefined, content.language ?? "en");
    return named && !(content.newestListed !== false && content.lists.get("newest")?.products.length) ? { products: unsold, ...named, nothingSold: true } : null;
  }
  const list = content.lists.get(storefrontProductSourceKey(source));
  const named = sourceTitleAndHref(source, list, content.language ?? "en");
  const found = (list?.products ?? []) as Product[];
  // Hand-picked products keep the merchant's order; one that is not public is left out.
  const products = (source.kind === "products"
    ? source.productIds.flatMap((id) => found.find((product) => product.id === id) ?? [])
    : found).slice(0, limit);
  return named && products.length > 0 ? { products, ...named } : null;
}

/** A product a section names by id (a hero slide's), from the page's one list of named products; null when it is not public. */
export function homepagePickedProduct(content: Pick<HomepageContent, "lists">, productId: string): Product | null {
  return (content.lists.get(HOME_PICKED_PRODUCTS_KEY)?.products.find((product) => product.id === productId) as Product | undefined) ?? null;
}

/** Products a single-list section shows from its source (its first N), or null when it has none. */
export function homepageSectionProducts(
  section: StorefrontSection,
  content: HomepageContent,
): HomepageSectionProducts | null {
  if (section.type === "collections" || section.type === "product_tabs" || section.type === "hero") return null;
  const [request] = homeSectionProductLists(section);
  if (!request) return null;
  const shown = homepageSourceProducts(request.source, request.limit, content);
  if (!shown) return null;
  const title = "title" in section.settings ? section.settings.title.trim() : "";
  return { products: shown.products, title: shown.nothingSold ? shown.title : title || shown.title, href: shown.href };
}

/** One tab of a tabbed product block: its label, cards and "View all". */
export interface HomepageProductTab extends HomepageSectionProducts {
  key: string;
}

/** The tabs that have products, in order; a tab without a label is named after its source. */
export function homepageSectionTabs(
  section: StorefrontSectionOf<"product_tabs">,
  content: HomepageContent,
): HomepageProductTab[] {
  const seen = new Set<string>();
  return section.settings.tabs.flatMap((tab) => {
    const key = storefrontProductSourceKey(tab.source);
    if (seen.has(key)) return [];
    seen.add(key);
    const shown = homepageSourceProducts(tab.source, section.settings.limit, content);
    return shown ? [{ key, products: shown.products, title: shown.nothingSold ? shown.title : tab.label.trim() || shown.title, href: shown.href }] : [];
  });
}

/** A collections section's collections that show products, in the section's order. */
export function homepageCollections(
  section: StorefrontSectionOf<"collections">,
  content: HomepageContent,
): CollectionWithProducts[] {
  return section.settings.collectionIds.flatMap((id) => {
    const collection = content.collections.get(id);
    return collection && collectionShowsProducts(collection) ? [collection] : [];
  });
}

/** The newest products a collections section shows when none of its collections shows products. */
export function homepageCollectionsFallback(
  section: StorefrontSectionOf<"collections">,
  content: HomepageContent,
): Product[] {
  if (homepageCollections(section, content).length > 0) return [];
  return (content.lists.get("newest")?.products ?? []).slice(0, HOME_COLLECTIONS_FALLBACK_LIMIT) as Product[];
}

export function homepageMedia(content: HomepageContent, id: string | null | undefined): HomepageMediaAsset | null {
  return id ? content.media.get(id) ?? null : null;
}

/**
 * A deal's end: its promotion's stored end time while that promotion runs
 * and the end is still ahead. A countdown only ever counts to a real end.
 */
export function dealEndsAt(
  section: StorefrontSectionOf<"deal_block">,
  content: Pick<HomepageContent, "promotionEnds">,
  now = Date.now(),
): string | null {
  const id = section.settings.promotionId;
  const endsAt = id ? content.promotionEnds.get(id) : undefined;
  return endsAt && Date.parse(endsAt) > now ? endsAt : null;
}

/** Where a brand-wall brand links: its canonical path, else its brand page. */
export function homepageBrandHref(brand: Pick<HomepageBrand, "slug" | "canonicalPath">): string {
  return brand.canonicalPath || `/brands/${encodeURIComponent(brand.slug)}`;
}

/** The delivery-facts strip needs two facts to be a strip. */
export const HOME_USP_MIN_FACTS = 2;

/** A brand wall needs four brands to be a wall (the section's fit rule reads the same count). */
const HOME_BRAND_WALL_MIN = 4;

function textPresent(...values: Array<string | null | undefined>): boolean {
  return values.some((value) => Boolean(value?.trim()));
}

/** A "shop by" section's cards whose photos exist, each with its photo. */
export function homepageShopByCards(section: StorefrontSectionOf<"shop_by">, content: HomepageContent) {
  return section.settings.cards.flatMap((card) => {
    const photo = homepageMedia(content, card.mediaId);
    return photo ? [{ ...card, photo }] : [];
  });
}

/** A banner mosaic's tiles whose photos exist, each with its photo. */
export function homepageMosaicTiles(section: StorefrontSectionOf<"banner_mosaic">, content: HomepageContent) {
  return section.settings.tiles.flatMap((tile) => {
    const photo = homepageMedia(content, tile.mediaId);
    return photo ? [{ ...tile, photo }] : [];
  });
}

/** Whether a section has anything to show on this store (sections without data render nothing). */
export function homepageSectionRenders(saved: StorefrontSection, content: HomepageContent): boolean {
  const section = storefrontSectionHeaded(saved);
  if (section.hidden) return false;
  // An app section has no platform renderer: it shows what its app drew.
  if (section.type === "app") return homepageAppSurface(section, content) !== null;
  if (storefrontSectionRenderer(section) === null || storefrontSectionNeedsContent(section)) return false;
  switch (section.type) {
    case "product_tabs":
      return homepageSectionTabs(section, content).length > 0;
    case "shop_by":
      return homepageShopByCards(section, content).length > 0;
    case "banner_mosaic":
      return homepageMosaicTiles(section, content).length > 0;
    case "brand_wall":
      return content.brands.length >= HOME_BRAND_WALL_MIN;
    // A client island: it fills itself from this browser's own history
    // before it paints, and stays hidden (no box) for a first visit.
    case "recently_viewed":
      return true;
    // An app's design may open the page without a photo; the store's own hero is its photos.
    case "hero":
      return Boolean(section.skin) || homepageHero(section, content).desktop.length > 0 || homepageAutomaticHero(section, content) !== null;
    case "usp_strip":
      return section.settings.source.kind === "delivery-facts"
        ? content.deliveryFacts.length >= HOME_USP_MIN_FACTS
        : section.settings.source.items.length > 0;
    case "category_tiles":
      // Photo tiles are a rail (one category is enough there); the denser
      // styles need two to be a choice at all.
      return homepageCategoryTiles(section.settings.categoryIds, content).length >= storefrontCategoryTilesMinimum(section.settings.style);
    case "collections":
      return homepageCollections(section, content).length > 0 || homepageCollectionsFallback(section, content).length > 0;
    case "product_rail":
    case "product_grid":
    case "deal_block":
    case "lookbook":
    case "endless_grid":
      return homepageSectionProducts(section, content) !== null;
    case "banner":
      return homepageMedia(content, section.settings.mediaId) !== null
        || textPresent(section.settings.heading, section.settings.text);
    case "editorial":
      switch (section.settings.layout) {
        case "rich-text":
          return textPresent(section.settings.heading) || richTextParagraphs(section.settings.body).length > 0;
        case "image-with-text":
          return homepageMedia(content, section.settings.mediaId) !== null
            || textPresent(section.settings.heading, section.settings.body);
        case "multicolumn":
          return section.settings.columns.some((column) => textPresent(column.title, column.text));
        case "testimonial":
          return section.settings.quotes.length > 0;
        default:
          return false;
      }
    case "faq":
      return section.settings.items.length > 0;
    case "specifications":
      return Boolean(content.resourceFields?.some((field) => field.type === "object_reference"
        && `${field.namespace}.${field.key}` === section.settings.objectField && field.object?.fields.length))
        || section.settings.rows.some((row) => textPresent(row.label) && textPresent(row.value));
    case "utility_cards":
      return section.settings.cards.length > 0;
    case "video":
      return section.settings.video !== "";
    case "seo_text":
      return seoTextBlocks(section.settings.body).length > 0;
    case "objects":
      return homepageObject(section, content) !== null;
    // The signup form reads no store data: it always has its form and words.
    case "newsletter":
      return true;
    default:
      return false;
  }
}

/** Why a section the buyer page draws nothing for is empty (the theme editor's placeholder says it). */
export type HomepageSectionEmptyReason = "hero" | "content" | "products" | "categories" | "brands" | "delivery" | "data";

/**
 * Why a visible section draws nothing, or null while it draws: the
 * merchant's own content for it is missing ("hero", "content": its settings
 * leave it nothing, or the photos and words they name are gone or blank),
 * or the store data it reads has nothing for it yet (a new store's product
 * lists, unpublished categories, no delivery method for a delivery-facts
 * strip). The theme editor's preview draws a placeholder saying so; the
 * buyer page draws nothing. App sections draw what their app drew.
 */
export function homepageSectionEmptyReason(section: StorefrontSection, content: HomepageContent): HomepageSectionEmptyReason | null {
  if (section.hidden || section.type === "app" || homepageSectionRenders(section, content)) return null;
  if (storefrontSectionNeedsContent(section)) return "content";
  if (section.type === "hero" && section.settings.slides.length === 0) return "hero";
  switch (section.type) {
    // Settings that name the merchant's own photos and words, which are gone
    // (a deleted photo) or blank: the merchant's content is missing, not the store's data.
    case "hero":
    case "banner":
    case "banner_mosaic":
    case "shop_by":
    case "editorial":
    case "faq":
    case "utility_cards":
    case "video":
    case "seo_text":
    case "specifications":
      return "content";
    case "collections":
    case "product_rail":
    case "product_grid":
    case "deal_block":
    case "product_tabs":
    case "lookbook":
    case "endless_grid":
      return "products";
    case "category_tiles":
      return "categories";
    case "brand_wall":
      return "brands";
    case "usp_strip":
      return "delivery";
    default:
      return "data";
  }
}

/**
 * What a homepage on which no section shows anything says instead of a blank
 * band: null while any section shows something; "no-products" when the
 * product lists its sections read all came back empty (a new store); else
 * "browse" (sections hidden or empty while the catalog may hold products).
 * The recently-viewed island is not something the page shows: it ships
 * hidden and stays so on a first visit (the default theme has one, so a new
 * store's home would otherwise be a blank band). While the empty state shows,
 * the island is left out ({@link homepageSectionsBesideEmptyState}): a
 * returning buyer never sees their history beside "no products yet".
 */
export function homepageEmptyState(
  sections: readonly StorefrontSection[],
  content: HomepageContent,
): "no-products" | "browse" | null {
  const drawn = sections.filter((section) => section.type !== "recently_viewed" && homepageSectionRenders(section, content));
  // Delivery facts and a newsletter around no products are still a shop with nothing to show.
  if (drawn.some((section) => section.type !== "usp_strip" && section.type !== "newsletter")) return null;
  const lists = [...content.lists.values()];
  const anyProduct = content.homeProduct !== null
    || lists.some((list) => list.products.length > 0)
    || [...content.collections.values()].some((collection) => (collection.products?.length ?? 0) > 0);
  if (lists.length > 0 && !anyProduct) return "no-products";
  return drawn.length > 0 ? null : "browse";
}

/**
 * The sections the homepage draws beside its empty state: all of them while
 * there is none; with one, every section but the recently-viewed island (the
 * empty state wins, so the page never says "no products yet" under a buyer's
 * recently viewed products).
 */
export function homepageSectionsBesideEmptyState<T extends StorefrontSection>(
  sections: readonly T[],
  emptyState: ReturnType<typeof homepageEmptyState>,
): T[] {
  return emptyState ? sections.filter((section) => section.type !== "recently_viewed") : [...sections];
}

/**
 * Whether the section opens with a large photo that can be the page's
 * largest paint. Text strips, category thumbnails and the FAQ sit above
 * such a photo without pushing it below the fold, so they never lead.
 */
function leadsWithPhoto(section: StorefrontSection, content: HomepageContent): boolean {
  switch (section.type) {
    case "hero":
    case "collections":
    case "product_rail":
    case "product_grid":
    case "deal_block":
    case "product_tabs":
    case "lookbook":
    case "endless_grid":
    case "shop_by":
    case "banner_mosaic":
      return true;
    case "banner":
      return homepageMedia(content, section.settings.mediaId) !== null;
    case "editorial":
      return section.settings.layout === "image-with-text" && homepageMedia(content, section.settings.mediaId) !== null;
    default:
      return false;
  }
}

/**
 * The section holding the first large photo buyers see. Only a leading hero
 * is preloaded; a leading product list or banner loads its first photos
 * eagerly instead. Sections without data never lead, nor does one a phone or
 * a computer leaves out: the page's first photo is one every buyer sees.
 */
export function homepageLeadSection(
  sections: readonly StorefrontSection[],
  content: HomepageContent,
  categoryTilesLead = false,
): StorefrontSection | null {
  return sections.find((section) =>
    !section.style?.hideOn && homepageSectionRenders(section, content) &&
    (leadsWithPhoto(section, content) || (categoryTilesLead && section.type === "category_tiles" && homepageCategoryTiles(section.settings.categoryIds, content).some((category) => Boolean(category.imageUrl))))
  ) ?? null;
}

/** Move a saved hero after the first visible category tiles on phones, if requested. */
export function homepagePhoneSections(
  sections: readonly StorefrontSection[],
  content: HomepageContent,
): readonly StorefrontSection[] {
  const heroIndex = sections.findIndex((section) => section.type === "hero" && section.settings.phonePlacement === "after-categories" && homepageSectionRenders(section, content));
  const categoryIndex = sections.findIndex((section) => section.type === "category_tiles" && homepageSectionRenders(section, content));
  if (heroIndex < 0 || categoryIndex <= heroIndex) return sections;
  const ordered = [...sections];
  const [hero] = ordered.splice(heroIndex, 1);
  ordered.splice(categoryIndex, 0, hero!);
  return ordered;
}

/**
 * How a banner row draws: a lone banner fills the row, and a short run of
 * four-up banners spreads over the row instead of leaving it part empty.
 */
export function bannerRowLayout(layout: "two-up" | "four-up", count: number): "full" | "two-up" | "three-up" | "four-up" {
  if (count <= 1) return "full";
  if (layout === "two-up" || count === 2) return "two-up";
  return count === 3 ? "three-up" : "four-up";
}

/** What renders, in order: one entry per section, consecutive two-up / four-up banners in one row. */
export type HomepageRenderUnit =
  | { kind: "section"; section: StorefrontSection }
  | { kind: "banners"; layout: "two-up" | "four-up"; sections: Array<StorefrontSectionOf<"banner">> };

/** Internal lead data from the homepage read; headerPageData restricts it to the receiving app. */
export type HomepageHeaderLead =
  | { kind: "core"; type: string; skin?: { app: string; values: Record<string, unknown> } }
  | {
      kind: "app";
      pluginId: string;
      type: string;
      instanceId: string;
      values: HomepageAppComponent["values"];
      media: HomepageAppComponent["media"];
    }
  | null;

/** The actual first unit, including text. A viewport-dependent order has no shared lead. */
export function homepageLead(
  sections: readonly StorefrontSection[],
  phoneSections: readonly StorefrontSection[],
  content: HomepageContent,
): HomepageHeaderLead {
  const desktop = homepageRenderUnits(sections, content)[0];
  const phone = homepageRenderUnits(phoneSections, content)[0];
  const ids = (unit: HomepageRenderUnit) => unit.kind === "banners"
    ? unit.sections.map((section) => section.id).join("\0")
    : unit.section.id;
  if (!desktop || !phone || desktop.kind !== phone.kind || ids(desktop) !== ids(phone)) return null;
  // Another section leads on the screens this one leaves out.
  if ((desktop.kind === "banners" ? desktop.sections[0]! : desktop.section).style?.hideOn) return null;
  if (desktop.kind === "banners") return { kind: "core", type: "banner" };
  const section = desktop.section;
  const component = homepageAppSurface(section, content)?.component;
  return component
    ? { kind: "app", pluginId: component.pluginId, type: component.type, instanceId: section.id, values: component.values, media: component.media }
    // A hero without a slide is no photo a header could lie on.
    : section.type === "hero" && section.settings.slides.length === 0 ? null
    : { kind: "core", type: section.type, ...("skin" in section && section.skin ? { skin: { app: section.skin.app, values: section.skin.values } } : {}) };
}

export function homepageRenderUnits(
  sections: readonly StorefrontSection[],
  content: HomepageContent,
): HomepageRenderUnit[] {
  const units: HomepageRenderUnit[] = [];
  for (const section of sections) {
    if (!homepageSectionRenders(section, content)) continue;
    // A skinned banner is a unit of its own: its skin draws it whole.
    if (section.type === "banner" && section.settings.layout !== "full" && !section.skin) {
      const last = units.at(-1);
      const size = section.settings.layout === "two-up" ? 2 : 4;
      // One frame holds a row, so a banner with another style starts its own: each keeps its colours and its screens.
      if (last?.kind === "banners" && last.layout === section.settings.layout && last.sections.length < size
        && storefrontCanonicalJson(last.sections[0]!.style ?? {}) === storefrontCanonicalJson(section.style ?? {})) {
        last.sections.push(section);
      } else {
        units.push({ kind: "banners", layout: section.settings.layout, sections: [section] });
      }
      continue;
    }
    units.push({ kind: "section", section });
  }
  return units;
}
