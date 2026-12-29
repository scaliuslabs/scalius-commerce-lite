// The built-in themes as data, frozen: token values, one variant per block and
// a homepage, all on one foundation (tokens.ts). A start (starts.ts, "What do
// you sell?") adds only what its goods need. Choosing one copies it into the
// document, whose `template` and `start` then only say what it came from.
import {
  storefrontBlockDefault,
  type StorefrontBlockSlot,
  type StorefrontListingFilters,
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

interface BlocksSpec {
  header: [string, Record<string, unknown>?];
  navigation?: StorefrontNavigation;
  mobileNav?: [string, Record<string, unknown>?];
  card: Record<string, unknown>;
  listing: { layout?: string; filters: StorefrontListingFilters };
  product: {
    gallery: [string, Record<string, unknown>?];
    buyBox: Record<string, unknown>;
    below: StorefrontProductModule[];
  };
  footer: [string, Record<string, unknown>?];
}

function blocks(spec: BlocksSpec): StorefrontThemeBlocks {
  return {
    topBar: pick("topBar", "announcement"),
    header: pick("header", ...spec.header),
    navigation: spec.navigation ?? { source: "auto" },
    mobileNav: pick("mobileNav", ...(spec.mobileNav ?? ["menu"] as [string])),
    card: pick("card", "standard", spec.card),
    listing: { layout: pick("listing", spec.listing.layout ?? "pictures"), filters: spec.listing.filters },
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

/**
 * Market: many kinds of goods, a hundred to a hundred thousand. The buyer
 * searches, filters and compares: a search field always open, the filters in
 * a column, facts and price on a card with a thin line round it.
 */
const MARKET: Look = {
  tokens: { typography: "plain", radius: "soft", grid: "shelf", cardSize: "normal", imageRatio: "auto", headerTone: "light" },
  blocks: {
    header: ["search-first"],
    card: { line: "facts", action: "add" },
    listing: { layout: "auto", filters: "left" },
    product: {
      gallery: ["thumbs-left"],
      buyBox: { cta: "row", features: true },
      below: ["key_attributes", "spec_table", "description", "content_blocks", "reviews", "compare_similar", "related", "recently_viewed"],
    },
    footer: ["columns"],
  },
  home: [
    home("category_tiles", "categories", { style: "round" }),
    home("hero", "hero", { layout: "strip" }),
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
    header: ["search-first"],
    mobileNav: ["bottom-tabs"],
    card: { line: "pack", action: "add" },
    listing: { filters: "above" },
    product: { gallery: ["thumbs-below"], buyBox: { cta: "row" }, below: ["description", "spec_table", "reviews", "related", "recently_viewed"] },
    footer: ["columns"],
  },
  home: [
    home("usp_strip", "delivery", { style: "line" }),
    home("category_tiles", "categories", { style: "tiles" }),
    home("recently_viewed", "recent"),
    home("product_grid", "offers", { source: { kind: "on-sale" }, columns: 6, rows: 1 }),
    home("hero", "hero", { layout: "strip" }),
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
    header: ["inline-nav", { talk: "ask" }],
    navigation: { source: "none" },
    card: { line: "words", action: "add" },
    listing: { layout: "one-page", filters: "above" },
    product: { gallery: ["thumbs-below"], buyBox: { cta: "stack", details: "buy-box", whatsapp: true }, below: ["content_blocks", "reviews", "related"] },
    footer: ["compact"],
  },
  home: [
    home("endless_grid", "shop", { pageSize: 60 }),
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
    header: ["centered-logo"],
    card: { line: "colours", action: "none" },
    listing: { filters: "above" },
    product: { gallery: ["image-grid"], buyBox: { cta: "stack", details: "buy-box" }, below: ["spec_table", "content_blocks", "policies", "reviews", "related"] },
    footer: ["columns"],
  },
  home: [
    home("hero", "hero", { layout: "cover" }),
    home("product_grid", "newest", { source: { kind: "newest" }, columns: 4, rows: 2 }),
    home("category_tiles", "categories", { style: "tall" }),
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
    header: ["inline-nav", { talk: "call" }],
    navigation: { source: "menu" },
    card: { line: "pack", action: "none" },
    listing: { filters: "above" },
    product: { gallery: ["thumbs-below"], buyBox: { cta: "stack", features: true, whatsapp: true }, below: ["content_blocks", "reviews", "description", "spec_table", "policies", "related"] },
    footer: ["compact"],
  },
  homeMode: { kind: "product", productId: null },
  // Shown when the merchant chooses sections, and while no product is public.
  home: [
    home("hero", "hero", { layout: "beside" }),
    home("usp_strip", "promise"),
    home("product_grid", "featured", { columns: 3, rows: 2 }),
    home("editorial", "feature", { layout: "image-with-text", heading: "", body: "", mediaId: null, imageSide: "end" }),
    home("editorial", "testimonials", { layout: "testimonial", quotes: [] }),
    home("faq", "faq"),
  ],
};

const LOOKS: Readonly<Record<StorefrontTemplateId, Look>> = { market: MARKET, daily: DAILY, simple: SIMPLE, boutique: BOUTIQUE, "one-product": ONE_PRODUCT };

/** Goods told apart by facts stand in rows. */
const IN_ROWS = { listing: { layout: "rows", filters: "left" } } as const satisfies Partial<BlocksSpec>;
const STARTS: Readonly<Record<StorefrontStartId, StartChange>> = {
  general: {},
  electronics: {
    tokens: { headerTone: "dark" },
    blocks: {
      ...IN_ROWS,
      product: { ...MARKET.blocks.product, buyBox: { cta: "row", features: true, emi: true } },
    },
    home: [
      home("category_tiles", "categories", { style: "round" }),
      home("hero", "hero", { layout: "strip" }),
      home("brand_wall", "brands", { style: "rail" }),
      home("product_rail", "offers", { source: { kind: "on-sale" } }),
      home("product_grid", "newest", { source: { kind: "newest" }, columns: 5, rows: 2 }),
      home("collections", "collections", { carousel: "compact" }),
      home("usp_strip", "delivery"),
      home("recently_viewed", "recent"),
    ],
  },
  parts: { blocks: IN_ROWS },
  books: { tokens: { imageRatio: "phone" }, blocks: { card: { line: "brand", action: "add" } } },
  wholesale: { blocks: { ...IN_ROWS, product: { ...MARKET.blocks.product, buyBox: { cta: "row", features: true, whatsapp: true } } } },
  grocery: {},
  pharmacy: { blocks: { product: { ...DAILY.blocks.product, buyBox: { cta: "row", whatsapp: true } } } },
  household: { tokens: { imageRatio: "square" } },
  small: {},
  food: { blocks: { product: { ...SIMPLE.blocks.product, below: ["reviews", "related"] } } },
  services: { blocks: { card: { line: "words", action: "none" } } },
  codes: { tokens: { grid: "basket" }, blocks: { card: { line: "words", action: "none" } } },
  tickets: { blocks: { card: { line: "facts", action: "none" } } },
  clothes: { tokens: { imageRatio: "phone" } },
  shoes: { tokens: { imageRatio: "square" } },
  beauty: { tokens: { imageRatio: "portrait" }, blocks: { card: { line: "colours", action: "add" } } },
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
