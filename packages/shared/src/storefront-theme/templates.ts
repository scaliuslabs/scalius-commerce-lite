// The looks and their styles: frozen data, one variant per block plus token
// values and a default homepage, all on one design system. A look states what
// its styles share; a style adds its colours and what it changes. Choosing one
// copies it into the document, whose `template` and `style` then only say what
// it started from.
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
import {
  STOREFRONT_TEMPLATE_IDS,
  STOREFRONT_TEMPLATE_STYLES,
  STOREFRONT_THEME_DOCUMENT_VERSION,
  storefrontStyleTemplate,
  type StorefrontStyleId,
  type StorefrontTemplateId,
  type StorefrontHomeMode,
  type StorefrontThemeDocument,
} from "./document";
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

type StyleTokens = Readonly<Omit<StorefrontThemeTokens, "colors" | "colorScheme" | "darkColors" | "colorSchemeToggle">>;

export interface StorefrontTemplate {
  readonly id: StorefrontTemplateId;
  readonly style: StorefrontStyleId;
  readonly tokens: StyleTokens;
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
  tokens: StyleTokens;
  blocks: BlocksSpec;
  home: StorefrontSection[];
  homeMode?: StorefrontHomeMode;
}
/** What a style changes in its look: any token, whole blocks, or the homepage. */
type StyleChange = { tokens?: Partial<StyleTokens>; blocks?: Partial<BlocksSpec>; home?: StorefrontSection[] };

/**
 * Department: many kinds of goods. Search first, the facts on the card, the
 * filters always there, the calm order of a good shelf.
 */
const DEPARTMENT: Look = {
  tokens: {
    typography: "retail", typeScale: "standard", headingCase: "sentence", density: "compact",
    radius: "subtle", buttonShape: "radius", surface: "hairline", imageRatio: "auto", imageFit: "contain", headerTone: "light",
  },
  blocks: {
    topBar: "utility",
    header: ["search-first", { search: "scoped", cartTotal: true }],
    navigation: { source: "menu+tree", maxTopItems: 8 },
    desktopNav: ["mega-panel"],
    mobileNav: ["accordion-drawer"],
    card: { facts: "none", action: "full" },
    listing: {
      filters: { style: "sidebar-dense", openByDefault: true, column: 262, rowPitch: 24, label: 14 },
      toolbar: ["breadcrumb", "result-count", "sort", "applied-chips"],
    },
    // "Recently viewed" is this browser's own list: hidden until the buyer has seen another product.
    product: { gallery: ["classic"], buyBox: { cta: "row", features: true }, below: ["description", "spec_table", "content_blocks", "reviews", "related", "recently_viewed"] },
    footer: ["columns"],
  },
  home: [
    home("hero", "hero", { layout: "contained-banners" }),
    home("category_tiles", "categories", { style: "photo" }),
    home("collections", "collections"),
    home("product_grid", "offers", { source: { kind: "on-sale" }, columns: 5, rows: 1 }),
    home("recently_viewed", "recent"),
    home("usp_strip", "delivery"),
  ],
};

/**
 * Boutique: one brand (clothes, sarees, jewellery, beauty). Large photos edge
 * to edge, one large face used only large, colour dots, white space, no
 * button on a card.
 */
const BOUTIQUE: Look = {
  tokens: {
    typography: "editorial", typeScale: "display", headingCase: "sentence", density: "airy",
    radius: "square", buttonShape: "radius", surface: "flat", imageRatio: "auto", imageFit: "contain", headerTone: "light",
  },
  blocks: {
    topBar: "announcement",
    header: ["inline-nav"],
    navigation: { source: "menu", maxTopItems: 6 },
    desktopNav: ["dropdown"],
    mobileNav: ["accordion-drawer"],
    card: { facts: "swatches", action: "none", hoverImage: true },
    // The page colour behind the grid, the title alone, then the count and sort on one line over the filters.
    listing: {
      filters: { style: "bar-dropdowns", openByDefault: false },
      toolbar: ["breadcrumb", "result-count", "sort", "applied-chips"],
      surface: "page", band: "inline",
    },
    product: { gallery: ["portrait"], buyBox: { cta: "stack", details: "buy-box" }, below: ["spec_table", "content_blocks", "policies", "reviews", "related"] },
    footer: ["columns"],
  },
  home: [
    home("hero", "hero", { layout: "full-bleed" }),
    home("editorial", "intro"),
    home("product_grid", "featured", { columns: 4, rows: 2 }),
    home("category_tiles", "categories", { style: "photo-grid" }),
    home("editorial", "values", { layout: "multicolumn", heading: "", columns: [] }),
    home("editorial", "testimonials", { layout: "testimonial", quotes: [] }),
    home("newsletter", "newsletter"),
  ],
};

/**
 * One product: a seller with one to ten. The product is the home page (the
 * newest, until the merchant names one), then proof, use and questions, with
 * the order button in reach all the way down.
 */
const ONE_PRODUCT: Look = {
  tokens: {
    typography: "bilingual", typeScale: "display", headingCase: "sentence", density: "comfortable",
    radius: "rounded", buttonShape: "radius", surface: "flat", imageRatio: "auto", imageFit: "contain", headerTone: "light",
  },
  blocks: {
    topBar: "announcement",
    header: ["inline-nav"],
    navigation: { source: "menu", maxTopItems: 6 },
    desktopNav: ["dropdown"],
    mobileNav: ["accordion-drawer"],
    card: { facts: "none", action: "full" },
    listing: {
      filters: { style: "drawer", openByDefault: false },
      toolbar: ["result-count", "sort", "applied-chips"],
      surface: "page",
    },
    product: { gallery: ["thumbs-below"], buyBox: { cta: "stack", features: true, whatsapp: true }, below: ["content_blocks", "description", "spec_table", "reviews", "policies", "related"] },
    footer: ["columns"],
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

const LOOKS: Readonly<Record<StorefrontTemplateId, Look>> = { department: DEPARTMENT, boutique: BOUTIQUE, "one-product": ONE_PRODUCT };

const STYLES: Readonly<Record<StorefrontStyleId, StyleChange>> = {
  // A general store.
  ink: {},
  // Groceries: photos shown whole, one tap adds, and a bar under the thumb with the cart in it.
  grocer: {
    tokens: { typography: "fresh", radius: "rounded", surface: "flat" },
    blocks: {
      navigation: { source: "menu+tree", maxTopItems: 12 },
      desktopNav: ["sticky-category-bar", { flyouts: "cascading" }],
      mobileNav: ["bottom-tabs", { tabs: [{ kind: "home" }, { kind: "categories" }, { kind: "offers" }, { kind: "cart" }, { kind: "account" }], drawer: "drill-in" }],
      card: { facts: "none", action: "quick-add" },
    },
    home: [
      home("hero", "hero", { layout: "contained-banners" }),
      home("category_tiles", "categories", { style: "round-row" }),
      home("product_grid", "offers", { source: { kind: "on-sale" }, columns: 5, rows: 1 }),
      home("product_grid", "popular", { source: { kind: "popular" }, columns: 5, rows: 2 }),
      home("usp_strip", "delivery"),
    ],
  },
  // Electronics: a dark header, the key facts on the card and in a table, instalments and models side by side.
  signal: {
    tokens: { typography: "market", headerTone: "dark" },
    blocks: {
      header: ["search-first", { search: "scoped", rowTone: "header", cartTotal: false }],
      card: { facts: "key-specs", action: "full" },
      product: { gallery: ["thumbs-below"], buyBox: { cta: "row", features: true, emi: true }, below: ["key_attributes", "spec_table", "description", "content_blocks", "reviews", "compare_similar", "related"] },
    },
    home: [
      home("hero", "hero", { layout: "contained-banners" }),
      home("category_tiles", "categories", { style: "icons" }),
      home("product_grid", "newest", { source: { kind: "newest" }, columns: 5, rows: 1 }),
      home("deal_block", "deals"),
      home("brand_wall", "brands", { style: "rail" }),
      home("usp_strip", "delivery"),
    ],
  },
  // A quiet brand: a thin serif over linen.
  linen: {},
  // Beauty: a soft display serif, round buttons.
  blush: { tokens: { typography: "beauty", radius: "rounded", buttonShape: "pill" } },
  // Craft: a Garamond over hand-made paper.
  loom: { tokens: { typography: "heritage", radius: "subtle" } },
  // After dark: one precise grotesque, large.
  midnight: { tokens: { typography: "tech" } },
  // A sheet of paper: one book face for Bangla and English.
  paper: {},
  // Loud and plain.
  bold: { tokens: { typography: "market", radius: "subtle" } },
};

function template(style: StorefrontStyleId): StorefrontTemplate {
  const id = storefrontStyleTemplate(style);
  const [look, change] = [LOOKS[id], STYLES[style]];
  return {
    id,
    style,
    tokens: { ...look.tokens, ...change.tokens },
    blocks: blocks({ ...look.blocks, ...change.blocks }),
    home: change.home ?? look.home,
    homeMode: look.homeMode ?? { kind: "sections" },
  };
}

/** Every look in every style, frozen: a look's default style first. */
export const STOREFRONT_TEMPLATES: readonly StorefrontTemplate[] = deepFreeze(
  STOREFRONT_TEMPLATE_IDS.flatMap((id) => STOREFRONT_TEMPLATE_STYLES[id].map(template)),
);

export function storefrontTemplate(id: StorefrontTemplateId, style: StorefrontStyleId = STOREFRONT_TEMPLATE_STYLES[id][0]): StorefrontTemplate {
  return STOREFRONT_TEMPLATES.find((each) => each.id === id && each.style === style) ?? storefrontTemplate(id);
}

/** The complete document a look stands for, in one of its styles (its first by default; a style of another look reads as that). */
export function storefrontTemplateTheme(id: StorefrontTemplateId, style?: StorefrontStyleId): StorefrontThemeDocument {
  const chosen = storefrontTemplate(id, style);
  return {
    version: STOREFRONT_THEME_DOCUMENT_VERSION,
    template: id,
    style: chosen.style,
    tokens: {
      ...structuredClone(chosen.tokens),
      colors: { ...STOREFRONT_THEME_PALETTES[chosen.style] },
      ...STOREFRONT_LIGHT_COLOR_SCHEME,
    } as StorefrontThemeTokens,
    brand: { ...DEFAULT_STOREFRONT_THEME_BRAND },
    blocks: structuredClone(chosen.blocks) as StorefrontThemeBlocks,
    pages: { home: structuredClone(chosen.home) as StorefrontSection[], homeMode: { ...chosen.homeMode }, landing: {}, templates: emptyStorefrontPageTemplates() },
    // Every look draws the cart page and the drawer as the host does.
    privatePages: storefrontPrivatePagesDefault(),
  };
}

/** Every store without a saved theme renders this: Department in Ink. */
export const DEFAULT_STOREFRONT_TEMPLATE: StorefrontTemplateId = "department";
export const DEFAULT_STOREFRONT_THEME: StorefrontThemeDocument = deepFreeze(storefrontTemplateTheme(DEFAULT_STOREFRONT_TEMPLATE));
