// The built-in themes as data, frozen: token values, one variant per block and
// a homepage, all on one foundation (tokens.ts). A start (starts.ts, "What do
// you sell?") adds only what its goods need. Choosing one copies it into the
// document, whose `template` and `start` then only say what it came from.
import {
  STOREFRONT_NAVIGATION_LINK_BUDGET,
  storefrontBlockDefault,
  type StorefrontBlockSlot,
  type StorefrontListingFilters,
  type StorefrontListingToolbarPiece,
  type StorefrontNavigation,
  type StorefrontProductModule,
  type StorefrontThemeBlocks,
} from "./blocks";
import { STOREFRONT_PAGE_BLOCK_DEFAULT, STOREFRONT_POST_BLOCK_DEFAULT } from "./content-blocks";
import { DEFAULT_STOREFRONT_THEME_BRAND } from "./brand";
import { storefrontPrivatePageDefaults } from "./private-pages";
import { storefrontPrivatePagesDefault } from "./private-schema";
import { emptyStorefrontPageTemplates } from "./pages";
import { STOREFRONT_THEME_DOCUMENT_VERSION, type StorefrontHomeMode, type StorefrontThemeDocument } from "./document";
import { STOREFRONT_START_IDS, storefrontStartTemplate, storefrontTemplateStarts, type StorefrontStartId, type StorefrontTemplateId } from "./starts";
import {
  STOREFRONT_SECTION_REGISTRY,
  type StorefrontSection,
  type StorefrontSectionType,
} from "./sections";
import {
  STOREFRONT_LIGHT_COLOR_SCHEME,
  STOREFRONT_THEME_PALETTES,
  type StorefrontThemeTokens,
} from "./tokens";

type LookTokens = Readonly<Omit<StorefrontThemeTokens, "colors" | "colorScheme" | "darkColors" | "colorSchemeToggle">>;

export interface StorefrontTemplate {
  readonly id: StorefrontTemplateId;
  readonly start: StorefrontStartId;
  readonly tokens: LookTokens;
  readonly blocks: StorefrontThemeBlocks;
  readonly home: readonly StorefrontSection[];
  readonly homeMode: StorefrontHomeMode;
}

/** A block value: the variant's defaults with these settings on top. */
function pick(slot: StorefrontBlockSlot, id: string, settings: Record<string, unknown> = {}) {
  const block = storefrontBlockDefault(slot, id);
  return { variant: id, settings: { ...block.settings, ...settings } };
}

/** A section with its default settings and these on top. */
function home(type: StorefrontSectionType, id: string, settings: Record<string, unknown> = {}): StorefrontSection {
  const defaults = STOREFRONT_SECTION_REGISTRY[type].defaults as Record<string, unknown>;
  // Editorial settings are one shape per layout: another layout replaces them whole.
  const whole = "layout" in settings && type === "editorial";
  return { id, type, version: 1, settings: whole ? settings : { ...structuredClone(defaults), ...settings } } as StorefrontSection;
}

type Listing = StorefrontThemeBlocks["listing"];

/** What the looks' listings share; each states only where it departs. */
const LISTING_DEFAULTS = {
  searchLayout: "same",
  descriptionPlacement: "above",
  phoneLayout: "grid",
  paging: "numbered",
  surface: "page",
  band: "standard",
  links: "chips",
  phoneBanner: true,
  maxColumns: null,
} as const satisfies Partial<Listing>;
const FILTER_DEFAULTS = { searchPlacement: "same", ruled: false } as const satisfies Partial<StorefrontListingFilters>;

interface BlocksSpec {
  topBar: string;
  header: [string, Record<string, unknown>?];
  navigation: Omit<StorefrontNavigation, "linkBudget"> & { linkBudget?: number };
  desktopNav: [string, Record<string, unknown>?];
  mobileNav: [string, Record<string, unknown>?];
  card: Record<string, unknown>;
  listing: Partial<Omit<Listing, "layout" | "filters" | "toolbar">> & {
    filters: Omit<StorefrontListingFilters, keyof typeof FILTER_DEFAULTS> & Partial<Pick<StorefrontListingFilters, keyof typeof FILTER_DEFAULTS>>;
    toolbar: StorefrontListingToolbarPiece[];
  };
  product: {
    gallery: [string, Record<string, unknown>?];
    buyBox: Record<string, unknown>;
    below: StorefrontProductModule[];
  };
  footer: [string, Record<string, unknown>?];
}

function blocks(spec: BlocksSpec): StorefrontThemeBlocks {
  return {
    topBar: pick("topBar", spec.topBar),
    header: pick("header", ...spec.header),
    navigation: { linkBudget: STOREFRONT_NAVIGATION_LINK_BUDGET, ...spec.navigation },
    desktopNav: pick("desktopNav", ...spec.desktopNav),
    mobileNav: pick("mobileNav", ...spec.mobileNav),
    card: pick("card", "standard", spec.card),
    listing: {
      ...LISTING_DEFAULTS,
      ...spec.listing,
      layout: pick("listing", "grid"),
      filters: { ...FILTER_DEFAULTS, ...spec.listing.filters },
    },
    product: {
      gallery: pick("gallery", ...spec.product.gallery),
      buyBox: pick("buyBox", "classic", { details: "below", ...spec.product.buyBox }),
      below: spec.product.below,
      // Every phone keeps the price and the button in view.
      sticky: { phone: "buy-bar", desktop: "none" },
    },
    footer: pick("footer", ...spec.footer),
    page: { ...STOREFRONT_PAGE_BLOCK_DEFAULT },
    post: { ...STOREFRONT_POST_BLOCK_DEFAULT },
    // Every look draws the buyer's private pages alike.
    ...storefrontPrivatePageDefaults(),
  } as StorefrontThemeBlocks;
}

function deepFreeze<Value>(value: Value): Value {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

interface Look {
  tokens: LookTokens;
  blocks: BlocksSpec;
  home: StorefrontSection[];
  homeMode?: StorefrontHomeMode;
}
/** What a start changes in its theme: a token, whole blocks, or the homepage. */
interface StartChange { tokens?: Partial<LookTokens>; blocks?: Partial<BlocksSpec>; home?: StorefrontSection[] }

const LOAD_MORE = { paging: "load-more" } as const;
/** A listing's own controls: the path, how many, the order, and what the buyer chose. */
const TOOLBAR: StorefrontListingToolbarPiece[] = ["breadcrumb", "result-count", "sort", "applied-chips"];

/**
 * Market: many kinds of goods, a hundred to a hundred thousand. The buyer
 * searches, filters and compares: a search field always open, the filters in
 * a column, facts and price on a card with a thin line round it.
 */
const MARKET: Look = {
  tokens: { typography: "plain", radius: "soft", grid: "shelf", cardSize: "normal", imageRatio: "auto", headerTone: "light" },
  blocks: {
    topBar: "announcement",
    header: ["search-first", { search: "scoped", cartTotal: true }],
    navigation: { source: "menu+tree", maxTopItems: 8 },
    desktopNav: ["departments-rail"],
    mobileNav: ["drill-in-drawer"],
    card: { facts: "key-specs", action: "quick-add", hoverImage: true },
    listing: { ...LOAD_MORE, filters: { style: "sidebar-dense", openByDefault: true, column: 256 }, toolbar: TOOLBAR },
    product: {
      gallery: ["thumbs-left"],
      buyBox: { cta: "row", features: true },
      below: ["key_attributes", "spec_table", "description", "content_blocks", "reviews", "compare_similar", "related", "recently_viewed"],
    },
    footer: ["directory"],
  },
  home: [
    home("category_tiles", "categories", { style: "round-row" }),
    home("hero", "hero", { layout: "contained-banners" }),
    home("product_rail", "offers", { source: { kind: "on-sale" } }),
    home("product_grid", "newest", { source: { kind: "newest" }, columns: 5, rows: 2 }),
    home("collections", "collections", { carousel: "compact" }),
    home("brand_wall", "brands", { style: "rail" }),
    home("usp_strip", "delivery"),
    home("recently_viewed", "recent"),
  ],
};

/**
 * Daily: the same things every week. The buyer adds, adds, adds and pays:
 * the most goods on a screen, a press adds without leaving the list, and the
 * cart under the thumb.
 */
const DAILY: Look = {
  tokens: { typography: "plain", radius: "round", grid: "basket", cardSize: "normal", imageRatio: "landscape", headerTone: "brand" },
  blocks: {
    topBar: "announcement",
    header: ["search-first", { search: "field", rowTone: "header", cartTotal: true }],
    navigation: { source: "category-tree", maxTopItems: 8 },
    desktopNav: ["departments-rail"],
    mobileNav: ["bottom-tabs", { tabs: [{ kind: "home" }, { kind: "categories" }, { kind: "offers" }, { kind: "cart" }], drawer: "drill-in" }],
    card: { facts: "none", action: "quick-add", hoverImage: true },
    listing: { ...LOAD_MORE, filters: { style: "bar-dropdowns", openByDefault: false }, toolbar: TOOLBAR },
    product: { gallery: ["thumbs-below"], buyBox: { cta: "row" }, below: ["description", "spec_table", "reviews", "related", "recently_viewed"] },
    footer: ["columns"],
  },
  home: [
    home("usp_strip", "delivery"),
    home("category_tiles", "categories", { style: "square" }),
    home("recently_viewed", "recent"),
    home("product_grid", "offers", { source: { kind: "on-sale" }, columns: 6, rows: 1 }),
    home("hero", "hero", { layout: "contained-banners" }),
    home("product_grid", "popular", { source: { kind: "popular" }, columns: 6, rows: 2 }),
    home("collections", "collections", { carousel: "compact" }),
  ],
};

/**
 * Simple: up to about sixty things, a first shop. The whole shop is one page
 * read like a menu, words first; no categories, no filters.
 */
const SIMPLE: Look = {
  tokens: { typography: "plain", radius: "soft", grid: "menu", cardSize: "normal", imageRatio: "square", headerTone: "light" },
  blocks: {
    topBar: "announcement",
    header: ["inline-nav"],
    navigation: { source: "menu", maxTopItems: 6 },
    desktopNav: ["dropdown"],
    mobileNav: ["accordion-drawer"],
    card: { facts: "none", action: "quick-add", hoverImage: false },
    listing: { ...LOAD_MORE, filters: { style: "drawer", openByDefault: false }, toolbar: ["result-count", "sort", "applied-chips"] },
    product: { gallery: ["thumbs-below"], buyBox: { cta: "stack", details: "buy-box", whatsapp: true }, below: ["content_blocks", "reviews", "related"] },
    footer: ["centered-compact", { tone: "page" }],
  },
  home: [
    home("endless_grid", "shop"),
    home("usp_strip", "delivery"),
    home("editorial", "about", { layout: "image-with-text", heading: "", body: "", mediaId: null, imageSide: "end" }),
    home("faq", "faq"),
  ],
};

/**
 * Boutique: things chosen by looks. The buyer looks, takes a size and pays:
 * photo to photo, edge to edge, colours on the card and no button there.
 */
const BOUTIQUE: Look = {
  tokens: { typography: "modern", radius: "sharp", grid: "wall", cardSize: "normal", imageRatio: "auto", headerTone: "light" },
  blocks: {
    topBar: "announcement",
    header: ["centered-logo"],
    navigation: { source: "menu", maxTopItems: 7 },
    desktopNav: ["mega-panel"],
    mobileNav: ["accordion-drawer"],
    card: { facts: "swatches", action: "none", hoverImage: true },
    listing: { ...LOAD_MORE, filters: { style: "bar-dropdowns", openByDefault: false }, toolbar: TOOLBAR, band: "inline" },
    product: { gallery: ["image-grid"], buyBox: { cta: "stack", details: "buy-box" }, below: ["spec_table", "content_blocks", "policies", "reviews", "related"] },
    footer: ["columns"],
  },
  home: [
    home("hero", "hero", { layout: "full-bleed" }),
    home("product_grid", "newest", { source: { kind: "newest" }, columns: 4, rows: 2 }),
    home("category_tiles", "categories", { style: "photo-grid" }),
    home("editorial", "house", { layout: "image-with-text", heading: "", body: "", mediaId: null, imageSide: "end" }),
    home("product_grid", "loved", { source: { kind: "popular" }, columns: 4, rows: 1 }),
    home("usp_strip", "delivery"),
    home("newsletter", "newsletter"),
  ],
};

/**
 * One product: one thing and an advertisement. The product is the home page
 * (the newest, until the merchant names one), and the order button stays in
 * reach all the way down.
 */
const ONE_PRODUCT: Look = {
  tokens: { typography: "poster", radius: "soft", grid: "shelf", cardSize: "normal", imageRatio: "auto", headerTone: "light" },
  blocks: {
    topBar: "announcement",
    header: ["inline-nav"],
    navigation: { source: "menu", maxTopItems: 4 },
    desktopNav: ["dropdown"],
    mobileNav: ["accordion-drawer"],
    card: { facts: "none", action: "none", hoverImage: true },
    listing: { ...LOAD_MORE, filters: { style: "drawer", openByDefault: false }, toolbar: ["result-count", "sort", "applied-chips"] },
    product: { gallery: ["thumbs-below"], buyBox: { cta: "stack", features: true, whatsapp: true }, below: ["content_blocks", "reviews", "description", "spec_table", "policies", "related"] },
    footer: ["centered-compact", { tone: "page" }],
  },
  homeMode: { kind: "product", productId: null },
  // Shown when the merchant chooses sections, and while no product is public.
  home: [
    home("hero", "hero", { layout: "wide-editorial" }),
    home("usp_strip", "promise"),
    home("product_grid", "featured", { columns: 3, rows: 2 }),
    home("editorial", "feature", { layout: "image-with-text", heading: "", body: "", mediaId: null, imageSide: "end" }),
    home("editorial", "testimonials", { layout: "testimonial", quotes: [] }),
    home("faq", "faq"),
  ],
};

const LOOKS: Readonly<Record<StorefrontTemplateId, Look>> = { market: MARKET, daily: DAILY, simple: SIMPLE, boutique: BOUTIQUE, "one-product": ONE_PRODUCT };

/** Goods told apart by facts stand in rows. */
const IN_ROWS = { tokens: { grid: "rows" } } as const satisfies StartChange;
const STARTS: Readonly<Record<StorefrontStartId, StartChange>> = {
  general: {},
  electronics: {
    tokens: { ...IN_ROWS.tokens, headerTone: "dark" },
    blocks: {
      header: ["search-first", { search: "scoped", rowTone: "header", cartTotal: true }],
      product: { ...MARKET.blocks.product, buyBox: { cta: "row", features: true, emi: true } },
    },
    home: [
      home("category_tiles", "categories", { style: "round-row" }),
      home("hero", "hero", { layout: "contained-banners" }),
      home("brand_wall", "brands", { style: "rail" }),
      home("product_rail", "offers", { source: { kind: "on-sale" } }),
      home("product_grid", "newest", { source: { kind: "newest" }, columns: 5, rows: 2 }),
      home("collections", "collections", { carousel: "compact" }),
      home("usp_strip", "delivery"),
      home("recently_viewed", "recent"),
    ],
  },
  parts: { ...IN_ROWS },
  books: { tokens: { imageRatio: "phone" }, blocks: { card: { facts: "none", action: "quick-add", hoverImage: false } } },
  wholesale: { ...IN_ROWS, blocks: { product: { ...MARKET.blocks.product, buyBox: { cta: "row", features: true, whatsapp: true } } } },
  grocery: {},
  pharmacy: { blocks: { product: { ...DAILY.blocks.product, buyBox: { cta: "row", whatsapp: true } } } },
  household: { tokens: { imageRatio: "square" } },
  small: {},
  food: { blocks: { product: { ...SIMPLE.blocks.product, below: ["reviews", "related"] } } },
  services: { blocks: { card: { facts: "none", action: "none", hoverImage: false } } },
  codes: { tokens: { grid: "basket" }, blocks: { card: { facts: "none", action: "none", hoverImage: false } } },
  tickets: { blocks: { card: { facts: "key-specs", action: "none", hoverImage: false } } },
  clothes: { tokens: { imageRatio: "phone" } },
  shoes: { tokens: { imageRatio: "square" } },
  beauty: { tokens: { imageRatio: "portrait" }, blocks: { card: { facts: "swatches", action: "quick-add", hoverImage: true } } },
  baby: { tokens: { imageRatio: "square", radius: "round" } },
  single: {},
};

function template(start: StorefrontStartId): StorefrontTemplate {
  const id = storefrontStartTemplate(start);
  const [look, change] = [LOOKS[id], STARTS[start]];
  return {
    id,
    start,
    tokens: { ...look.tokens, ...change.tokens },
    blocks: blocks({ ...look.blocks, ...change.blocks }),
    home: change.home ?? look.home,
    homeMode: look.homeMode ?? { kind: "sections" },
  };
}

/** Every theme in every start, frozen: a theme's own values are its first start's. */
export const STOREFRONT_TEMPLATES: readonly StorefrontTemplate[] = deepFreeze(STOREFRONT_START_IDS.map(template));

export function storefrontTemplate(id: StorefrontTemplateId, start: StorefrontStartId = storefrontTemplateStarts(id)[0]!): StorefrontTemplate {
  return STOREFRONT_TEMPLATES.find((each) => each.id === id && each.start === start) ?? STOREFRONT_TEMPLATES.find((each) => each.id === id)!;
}

/** The complete document a theme stands for, in one of its starts (its own by default; a start of another theme reads as that). */
export function storefrontTemplateTheme(id: StorefrontTemplateId, start?: StorefrontStartId): StorefrontThemeDocument {
  const chosen = storefrontTemplate(id, start);
  return {
    version: STOREFRONT_THEME_DOCUMENT_VERSION,
    template: id,
    start: chosen.start,
    tokens: {
      ...structuredClone(chosen.tokens),
      colors: { ...STOREFRONT_THEME_PALETTES[id] },
      ...STOREFRONT_LIGHT_COLOR_SCHEME,
    } as StorefrontThemeTokens,
    brand: { ...DEFAULT_STOREFRONT_THEME_BRAND },
    blocks: structuredClone(chosen.blocks) as StorefrontThemeBlocks,
    pages: { home: structuredClone(chosen.home) as StorefrontSection[], homeMode: { ...chosen.homeMode }, landing: {}, templates: emptyStorefrontPageTemplates() },
    // Every theme draws the cart page and the drawer as the host does.
    privatePages: storefrontPrivatePagesDefault(),
  };
}

/** Every store without a saved theme renders this. */
export const DEFAULT_STOREFRONT_TEMPLATE: StorefrontTemplateId = "market";
export const DEFAULT_STOREFRONT_THEME: StorefrontThemeDocument = deepFreeze(storefrontTemplateTheme(DEFAULT_STOREFRONT_TEMPLATE));
