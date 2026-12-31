// The built-in themes as data, frozen: token values, one variant per block and
// a homepage, all on one foundation (tokens.ts). A start (starts.ts, "What do
// you sell?") adds only what its goods need. Choosing one copies it into the
// document, whose `template` and `start` then only say what it came from.
import {
  storefrontBlockDefault,
  type StorefrontBlockSlot,
  type StorefrontNavigation,
  type StorefrontProductModule,
  type StorefrontThemeBlocks,
} from "./blocks";
import { STOREFRONT_PRODUCT_CHOICES } from "./product-layouts";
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
  STOREFRONT_THEME_PALETTES,
  type StorefrontThemePaletteKey,
  type StorefrontThemeTokens,
} from "./tokens";

type LookTokens = Readonly<Omit<StorefrontThemeTokens, "colors" | "colorScheme" | "darkColors" | "colorSchemeToggle">>;

export interface StorefrontTemplate {
  /** Its colours (STOREFRONT_THEME_PALETTES), and whether it starts in the dark ones. */
  readonly palette: StorefrontThemePaletteKey;
  readonly dark: boolean;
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

/**
 * The rows under the buying part, then the shelves. "Recently viewed" is this
 * browser's own list: hidden until the buyer has seen another product.
 */
const PRODUCT_ROWS: StorefrontProductModule[] = ["description", "spec_table", "content_blocks", "policies", "reviews", "related", "recently_viewed"];

interface BlocksSpec {
  header: [string, Record<string, unknown>?];
  navigation?: StorefrontNavigation;
  mobileNav?: [string, Record<string, unknown>?];
  card: Record<string, unknown>;
  listing: { layout?: string } & Partial<Omit<StorefrontThemeBlocks["listing"], "layout">>;
  product: Partial<StorefrontThemeBlocks["product"]>;
  cart?: StorefrontThemeBlocks["cart"];
  footer: [string, Record<string, unknown>?];
}

function blocks(spec: BlocksSpec): StorefrontThemeBlocks {
  const { layout = "pictures", ...listing } = spec.listing;
  return {
    topBar: pick("topBar", "announcement"),
    header: pick("header", ...spec.header),
    navigation: spec.navigation ?? { source: "auto" },
    mobileNav: pick("mobileNav", ...(spec.mobileNav ?? ["menu"] as [string])),
    card: pick("card", "standard", spec.card),
    listing: { layout: pick("listing", layout), filters: "left", head: "words", groups: "pills", more: "button", ...listing },
    product: { ...STOREFRONT_PRODUCT_CHOICES, emi: false, whatsapp: false, below: PRODUCT_ROWS, ...spec.product },
    cart: spec.cart ?? { after: "drawer" },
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
  palette: StorefrontThemePaletteKey;
  dark?: true;
  tokens: LookTokens;
  blocks: BlocksSpec;
  home: StorefrontSection[];
}

const story = (id: string, imageSide: "start" | "end" = "end") => home("editorial", id, { layout: "image-with-text", heading: "", body: "", mediaId: null, imageSide });

// ─── The four themes ──────────────────────────────────────────────────────

/** Many goods and offers. The buyer searches, compares and counts: white boxes on a pale page, all facts on the card. */
const BAZAAR: Look = {
  palette: "bazaar",
  tokens: {
    typography: "plain", titles: "medium", titleSide: "start", capitals: false, radius: "round", room: "close",
    buttonShape: "soft", buttonEffect: "shade", secondButton: "line",
    across: 5, acrossPhone: 2, gap: "close", imageRatio: "square", photoFit: "whole", photoGround: "none", headerTone: "brand", cartSign: "cart",
  },
  blocks: {
    header: ["search-first", { menu: "side", phoneMenu: "words" }],
    mobileNav: ["bottom-tabs"],
    card: { shape: "box", line: "facts", price: "loud", button: "full" },
    listing: { filters: "left", groups: "pictures", more: "button" },
    product: {
      photos: "below", width: "half", phonePhotos: "small", optionWords: "soft", optionColours: "named", facts: "table",
      details: "tabs", detailsAt: "below", buttons: "side", amount: "above", bar: "phone", emi: true,
      below: ["description", "spec_table", "content_blocks", "policies", "reviews", "compare_similar", "related", "recently_viewed"],
    },
    footer: ["columns", { tone: "dark" }],
  },
  home: [
    home("hero", "hero", { layout: "trio" }),
    home("category_tiles", "categories", { style: "round" }),
    home("product_rail", "offers", { source: { kind: "on-sale" } }),
    home("product_grid", "newest", { source: { kind: "newest" }, columns: 5, rows: 2 }),
    home("usp_strip", "delivery"),
    home("collections", "collections", { carousel: "compact" }),
    home("brand_wall", "brands", { style: "rail" }),
    home("recently_viewed", "recent"),
  ],
};

/** Chosen by the eye. Photo to photo from edge to edge; words, prices and buttons stand back. */
const STUDIO: Look = {
  palette: "studio",
  tokens: {
    typography: "line", titles: "small", titleSide: "middle", capitals: true, radius: "sharp", room: "medium",
    buttonShape: "square", buttonEffect: "swap", secondButton: "line",
    across: 4, acrossPhone: 2, gap: "touching", imageRatio: "tall", photoFit: "fill", photoGround: "soft", headerTone: "light", iconLine: "fine",
  },
  blocks: {
    header: ["centered-logo", { over: true, menu: "panel", phoneMenu: "large" }],
    card: { shape: "plain", line: "colours", price: "quiet", button: "strip" },
    listing: { filters: "drawer", head: "words", groups: "words", more: "scroll" },
    product: {
      photos: "grid", width: "edge", phonePhotos: "number", optionWords: "joined", optionColours: "dots", facts: "none",
      details: "folds", detailsAt: "beside", buttons: "one", amount: "cart", bar: "phone",
    },
    footer: ["compact", { tone: "page" }],
  },
  home: [
    home("hero", "hero", { layout: "cover", tall: true, words: "middle" }),
    home("product_grid", "newest", { source: { kind: "newest" }, columns: 4, rows: 2 }),
    home("category_tiles", "categories", { style: "tall" }),
    story("house"),
    home("product_rail", "loved", { source: { kind: "popular" } }),
    home("newsletter", "newsletter"),
  ],
};

/** Chosen by feeling. A cream page, a soft serif, round corners and room round everything. */
const NEST: Look = {
  palette: "nest",
  tokens: {
    typography: "soft", titles: "large", titleSide: "start", capitals: false, radius: "round", room: "airy",
    buttonShape: "pill", buttonEffect: "shade", secondButton: "soft",
    across: 3, acrossPhone: 2, gap: "wide", imageRatio: "tall", photoFit: "whole", photoGround: "soft", headerTone: "light",
  },
  blocks: {
    header: ["inline-nav", { menu: "panel", phoneMenu: "pictures" }],
    card: { shape: "plain", line: "none", price: "quiet", button: "plus" },
    listing: { filters: "above", head: "half", groups: "pills", more: "button" },
    product: {
      photos: "left", width: "half", phonePhotos: "peek", optionWords: "pills", optionColours: "dots", facts: "line",
      details: "folds", detailsAt: "beside", buttons: "one", amount: "beside", sum: true, bar: "phone",
    },
    footer: ["large", { tone: "brand" }],
  },
  home: [
    home("hero", "hero", { layout: "inset", tall: true, words: "start" }),
    home("category_tiles", "categories", { style: "wide" }),
    home("product_grid", "newest", { source: { kind: "newest" }, columns: 3, rows: 2 }),
    story("house", "start"),
    home("product_rail", "loved", { source: { kind: "popular" } }),
    home("usp_strip", "delivery"),
    home("newsletter", "newsletter"),
  ],
};

/** One strong thing, or few. Nearly black, cards one step lighter, one lime; its day look is white. */
const VOLT: Look = {
  palette: "volt", dark: true,
  tokens: {
    typography: "wide", titles: "large", titleSide: "start", capitals: false, radius: "round", room: "medium",
    buttonShape: "pill", buttonEffect: "slide", secondButton: "soft",
    across: 3, acrossPhone: 1, gap: "close", imageRatio: "square", photoFit: "whole", photoGround: "soft", headerTone: "light",
  },
  blocks: {
    header: ["inline-nav", { menu: "list", phoneMenu: "large" }],
    card: { shape: "tile", line: "facts", price: "quiet", button: "plus" },
    listing: { filters: "drawer", head: "half", groups: "pills", more: "scroll" },
    product: {
      photos: "slider", width: "large", phonePhotos: "dots", optionWords: "soft", optionColours: "dots", facts: "signs",
      details: "open", detailsAt: "below", buttons: "one", amount: "cart", bar: "both",
    },
    cart: { after: "note" },
    footer: ["compact", { tone: "page" }],
  },
  home: [
    home("hero", "hero", { layout: "half", ground: "dark" }),
    home("product_grid", "newest", { source: { kind: "newest" }, columns: 3, rows: 2 }),
    story("house"),
    home("category_tiles", "categories", { style: "tiles" }),
    home("usp_strip", "delivery"),
    home("faq", "faq"),
  ],
};

// ─── Their other looks ────────────────────────────────────────────────────

type Change = Partial<Pick<Look, "palette" | "home">> & { dark?: boolean; tokens?: Partial<LookTokens>; blocks?: Partial<BlocksSpec> };
/** A look over its theme: blocks are laid over by their settings, so it states only what differs. */
function over(theme: Look, change: Change): Look {
  const { dark = theme.dark, ...rest } = change;
  const own = theme.blocks;
  const with_ = change.blocks ?? {};
  return {
    ...theme, ...rest, dark: dark || undefined,
    tokens: { ...theme.tokens, ...change.tokens },
    blocks: {
      ...own, ...with_,
      card: { ...own.card, ...with_.card }, listing: { ...own.listing, ...with_.listing }, product: { ...own.product, ...with_.product },
    },
  };
}

const LOOKS: Readonly<Record<StorefrontStartId, Look>> = {
  bazaar: BAZAAR,
  studio: STUDIO,
  nest: NEST,
  volt: VOLT,
  fresh: over(BAZAAR, {
    palette: "fresh",
    tokens: { typography: "round", radius: "round", buttonShape: "pill", secondButton: "soft", across: 6, imageRatio: "wide", photoGround: "soft", headerTone: "brand", cartSign: "basket", iconLine: "bold" },
    blocks: {
      card: { shape: "plain", line: "pack", price: "loud", button: "plus" },
      listing: { filters: "above", groups: "pictures" },
      product: { photos: "left", optionWords: "pills", facts: "line", details: "more", detailsAt: "beside", buttons: "one", amount: "beside", emi: false, below: PRODUCT_ROWS },
      cart: { after: "bar" },
      footer: ["columns", { tone: "light" }],
    },
    home: [
      home("category_tiles", "categories", { style: "tiles" }),
      home("hero", "hero", { layout: "strip" }),
      home("product_grid", "offers", { source: { kind: "on-sale" }, columns: 6, rows: 1 }),
      home("product_grid", "popular", { source: { kind: "popular" }, columns: 6, rows: 2 }),
      home("usp_strip", "delivery", { style: "line" }),
      home("recently_viewed", "recent"),
    ],
  }),
  shelf: over(BAZAAR, {
    palette: "shelf",
    tokens: { typography: "book", radius: "sharp", buttonShape: "square", across: 6, imageRatio: "tall", photoGround: "soft", headerTone: "light", room: "medium", cartSign: "bag" },
    blocks: {
      header: ["search-first", { menu: "list" }],
      mobileNav: ["menu"],
      card: { shape: "plain", line: "brand", price: "loud", button: "none" },
      listing: { layout: "rows", filters: "left", groups: "words", more: "numbers" },
      product: { photos: "stack", optionWords: "list", optionColours: "words", details: "open", detailsAt: "below", buttons: "stacked" },
      footer: ["columns", { tone: "light" }],
    },
    home: [home("hero", "hero", { layout: "half", ground: "accent" }), ...BAZAAR.home.slice(1)],
  }),
  street: over(STUDIO, {
    palette: "street",
    tokens: { typography: "poster", titles: "large", titleSide: "start", buttonEffect: "slide", gap: "close", imageRatio: "square", photoFit: "whole", headerTone: "dark", iconLine: "bold" },
    blocks: {
      header: ["inline-nav", { menu: "panel", phoneMenu: "large" }],
      card: { shape: "plain", price: "loud", button: "strip" },
      listing: { filters: "above", groups: "pills" },
      product: { photos: "stack", width: "large", optionWords: "soft", optionColours: "photos", details: "tabs", detailsAt: "beside", bar: "both" },
      footer: ["large", { tone: "dark" }],
    },
    home: [home("hero", "hero", { layout: "cover", tall: true, words: "start" }), ...STUDIO.home.slice(1)],
  }),
  atelier: over(STUDIO, {
    palette: "atelier",
    tokens: { typography: "book", titles: "medium", capitals: false, room: "airy", across: 3, gap: "wide", imageRatio: "tall", photoFit: "whole" },
    blocks: {
      header: ["two-rows", { menu: "panel", phoneMenu: "words" }],
      card: { shape: "plain", words: "middle", line: "none", button: "none" },
      listing: { filters: "above", head: "half", groups: "words", more: "button" },
      product: { photos: "slider", width: "half", phonePhotos: "dots", optionWords: "soft", details: "open", detailsAt: "beside", whatsapp: true },
      footer: ["columns", { tone: "light" }],
    },
    home: [home("hero", "hero", { layout: "half", words: "middle", ground: "soft" }), home("category_tiles", "categories", { style: "tall" }), home("product_grid", "newest", { source: { kind: "newest" }, columns: 3, rows: 2 }), story("house"), home("newsletter", "newsletter")],
  }),
  glow: over(NEST, {
    palette: "glow",
    tokens: { typography: "modern", titles: "medium", titleSide: "middle", radius: "round", buttonShape: "soft", buttonEffect: "swap", across: 4, gap: "close", photoFit: "fill", iconLine: "fine" },
    blocks: {
      header: ["two-rows", { menu: "panel", phoneMenu: "pictures" }],
      card: { shape: "plain", words: "middle", line: "words", button: "full" },
      listing: { filters: "drawer", head: "words", groups: "pictures" },
      product: { photos: "below", phonePhotos: "dots", optionWords: "soft", optionColours: "photos", details: "more", detailsAt: "beside", amount: "beside", sum: false },
      footer: ["columns", { tone: "light" }],
    },
    home: [home("hero", "hero", { layout: "half", words: "middle", ground: "accent" }), home("category_tiles", "categories", { style: "round" }), ...NEST.home.slice(2)],
  }),
  pantry: over(NEST, {
    palette: "pantry",
    tokens: { typography: "round", titles: "large", titleSide: "middle", buttonEffect: "slide", across: 4, gap: "close", imageRatio: "square", photoGround: "tints", cartSign: "basket", iconLine: "bold" },
    blocks: {
      header: ["centered-logo", { menu: "list", phoneMenu: "large" }],
      card: { shape: "tile", words: "middle", line: "pack", price: "loud", button: "full" },
      listing: { filters: "above", head: "words", groups: "pills" },
      product: { photos: "stack", optionWords: "pills", details: "open", detailsAt: "beside", amount: "beside" },
      footer: ["large", { tone: "brand" }],
    },
    home: [home("hero", "hero", { layout: "half", ground: "brand" }), home("product_grid", "newest", { source: { kind: "newest" }, columns: 4, rows: 2 }), home("category_tiles", "categories", { style: "wide" }), ...NEST.home.slice(3)],
  }),
  day: over(VOLT, {
    dark: false,
    tokens: { titles: "large", buttonEffect: "slide", photoGround: "soft" },
    blocks: {
      header: ["inline-nav", { menu: "list", phoneMenu: "large", over: true }],
      card: { shape: "plain", price: "quiet", button: "none" },
      product: { photos: "grid", width: "large", facts: "table", details: "more", detailsAt: "beside" },
      footer: ["large", { tone: "dark" }],
    },
    home: [home("hero", "hero", { layout: "cover", tall: true, words: "start" }), ...VOLT.home.slice(1)],
  }),
  arcade: over(VOLT, {
    palette: "arcade",
    tokens: { typography: "poster", titles: "medium", radius: "round", buttonShape: "soft", buttonEffect: "shade", across: 5, acrossPhone: 2, imageRatio: "tall", photoFit: "fill", cartSign: "cart", iconLine: "bold" },
    blocks: {
      card: { shape: "box", line: "none", price: "loud", button: "none" },
      listing: { filters: "left", head: "words" },
      product: { photos: "left", width: "half", optionWords: "soft", facts: "line", details: "folds", detailsAt: "beside", buttons: "one", buyNow: true, sum: true },
      cart: { after: "drawer" },
    },
    home: [home("hero", "hero", { layout: "inset", words: "start" }), home("category_tiles", "categories", { style: "tiles" }), ...VOLT.home.slice(1, 2), ...VOLT.home.slice(4)],
  }),
};

function template(start: StorefrontStartId): StorefrontTemplate {
  const look = LOOKS[start];
  return {
    id: storefrontStartTemplate(start),
    start,
    palette: look.palette,
    dark: look.dark === true,
    tokens: look.tokens,
    blocks: blocks(look.blocks),
    home: look.home,
    homeMode: { kind: "sections" },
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
      colors: { ...STOREFRONT_THEME_PALETTES[chosen.palette].light },
      darkColors: { ...STOREFRONT_THEME_PALETTES[chosen.palette].dark },
      colorScheme: chosen.dark ? "dark" : "light",
      colorSchemeToggle: false,
    } as StorefrontThemeTokens,
    brand: { ...DEFAULT_STOREFRONT_THEME_BRAND },
    blocks: structuredClone(chosen.blocks) as StorefrontThemeBlocks,
    pages: { home: structuredClone(chosen.home) as StorefrontSection[], homeMode: { ...chosen.homeMode }, landing: {}, templates: emptyStorefrontPageTemplates() },
    // Every theme draws the cart page and the drawer as the host does.
    privatePages: storefrontPrivatePagesDefault(),
  };
}

/** Every store without a saved theme renders this. */
export const DEFAULT_STOREFRONT_TEMPLATE: StorefrontTemplateId = "bazaar";
export const DEFAULT_STOREFRONT_THEME: StorefrontThemeDocument = deepFreeze(storefrontTemplateTheme(DEFAULT_STOREFRONT_TEMPLATE));
